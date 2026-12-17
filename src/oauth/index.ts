import cors from 'cors'
import { Application, Request, RequestHandler, Response } from 'express'
import { AuthInfo, OAuthError, OAuthErrorCode, OAuthMetadata } from '@modelcontextprotocol/server'
import { MCPAuth, MCPResource } from '../mcp/auth'
import { consentEntries, mountConsentRoutes } from './consent'
import { authorizationServerMetadata, createEngine, EngineSettings } from './engine'
import { OAuthEntries } from './entries'
import { OAuthStore } from './store'

export { memoryStore } from './store'
export type { OAuthStore } from './store'
export type { OAuthEntries, OAuthRequestDetails } from './entries'
// What `oauth.entries` is made of, for an app that exports it and emits declarations
export type { ToolAnnotations } from '../tools'

export type MCPOAuthOptions = {
    // The app's public origin, e.g. 'https://api.example.com'. The issuer is '<publicUrl>/oauth'.
    publicUrl: string
    // At least 32 characters, the same on every instance. Signs the sign-in cookies.
    secret: string
    // The app's page that signs the user in and asks for consent. Gets '?request=<id>'.
    loginUrl: string
    // Maps the app's middleware context to a stable user ID, as a non-empty string. Return nothing
    // when nobody is signed in.
    subject: (context: any) => string | null | undefined | Promise<string | null | undefined>
    store: OAuthStore
    // The scopes an MCP token carries. Default ['mcp']. Every sign-in gets all of them, so adding or
    // renaming one makes every user sign in again. 'offline_access' can't be one of them: clients get
    // a refresh token without it.
    scopes?: string[]
    // Seconds. Default 3600.
    accessTokenTtl?: number
    // Seconds. How long one sign-in lasts, counted from sign-in: refresh tokens rotate on every
    // use, but don't extend it. Default 90 days.
    refreshTokenTtl?: number
    // Signing keys, at least one of them a private RS256 key. Only ID tokens use them, and MCP
    // clients don't ask for those. Unset, one RS256 key is generated per instance at startup.
    jwks?: { keys: object[] }
    // Dynamic Client Registration. Default true; Cursor and claude.ai's fallback need it.
    dcr?: boolean
    // Client ID Metadata Documents. Default true.
    cimd?: boolean
    // Serve '<mcp path>/:label', each label its own resource and sign-in. Default true, and always
    // off when the path is '/'.
    accountLabels?: boolean
    // Checked before the bearer check on every MCP request. A hit lets the request in as
    // `via: 'static'`, so existing API keys keep working. `null` moves on to the bearer check;
    // throw a BridgeError with status 401 or 403 to refuse a key with your own message.
    verifyStaticToken?: (req: Request) => Promise<{ subject: string; scopes?: string[] } | null>
}

/**
 * The sign-in flow for an MCP endpoint, as `mcp.auth`. Spread `entries` into the bridge, so
 * the app's login page can call `oauth.request` and `oauth.decide`.
 */
export type MCPOAuth = MCPAuth & { entries: OAuthEntries }

const DEFAULT_SCOPES = ['mcp']
const DEFAULT_ACCESS_TOKEN_TTL = 3600
const DEFAULT_REFRESH_TOKEN_TTL = 90 * 24 * 60 * 60

/**
 * Host the OAuth sign-in flow MCP clients expect: click Authorize, sign in on the app's own
 * page, done. Pass the result as `createBridge`'s `mcp.auth`, and spread its `entries` into
 * the bridge.
 */
export function mcpOAuth(options: MCPOAuthOptions): MCPOAuth {
    const publicUrl = checkOptions(options)
    const scopes = options.scopes ?? DEFAULT_SCOPES
    const accessTokenTtl = options.accessTokenTtl ?? DEFAULT_ACCESS_TOKEN_TTL
    const accountLabels = options.accountLabels ?? true

    // Set when the MCP endpoint mounts this, which is when its URL is known
    let resource: MCPResource | undefined
    const currentResource = () => resource

    const settings: EngineSettings = {
        issuer: `${publicUrl}/oauth`,
        secret: options.secret,
        store: options.store,
        scopes,
        accessTokenTtl,
        refreshTokenTtl: options.refreshTokenTtl ?? DEFAULT_REFRESH_TOKEN_TTL,
        jwks: options.jwks,
        dcr: options.dcr ?? true,
        cimd: options.cimd ?? true,
        resource: currentResource
    }

    const provider = createEngine(settings)
    const metadata = authorizationServerMetadata(provider, settings)
    const consent = {
        publicUrl,
        loginUrl: options.loginUrl,
        subject: options.subject,
        store: options.store,
        scopes,
        resource: currentResource
    }

    return {
        publicUrl,
        authorizationServer: metadata,
        scopes,
        accountLabels,

        // An opaque token is only as good as its Grant: revoking a sign-in destroys the Grant,
        // so every token minted from it stops here too
        verifyAccessToken: async (token: string): Promise<AuthInfo> => {
            const accessToken = await provider.AccessToken.find(token)
            if (!accessToken) throw new OAuthError(OAuthErrorCode.InvalidToken, 'Unknown or expired access token')

            // DPoP is off, so no token should be bound to a key. One that is was never meant to
            // work without its proof, which nothing here checks.
            if (accessToken.jkt)
                throw new OAuthError(OAuthErrorCode.InvalidToken, 'This access token needs a DPoP proof')

            const grant = await provider.Grant.find(accessToken.grantId)
            if (!grant) throw new OAuthError(OAuthErrorCode.InvalidToken, 'The sign-in was revoked or has expired')

            return {
                token,
                clientId: accessToken.clientId,
                scopes: accessToken.scope ? accessToken.scope.split(' ') : [],
                expiresAt: accessToken.exp,
                ...(typeof accessToken.aud === 'string' && { resource: new URL(accessToken.aud) }),
                extra: { subject: accessToken.accountId }
            }
        },

        ...(options.verifyStaticToken && { verifyStaticToken: options.verifyStaticToken }),

        mount: (app: Application, mcpResource: MCPResource) => {
            if (resource && resource.url !== mcpResource.url)
                throw new Error(
                    `mcpOAuth: this sign-in flow already serves ${resource.url}; create one per MCP endpoint`
                )
            resource = mcpResource

            // Express ignores letter case and a proxy doesn't, so '/OAUTH/reg' would get around a rate
            // limit on '/oauth/'. An app may mount this under a prefix, hence only the end.
            app.use('/oauth', (req, res, next) => {
                if (req.baseUrl.endsWith('/oauth')) return next()
                res.status(404).json({ error: 'Not found' })
            })

            // Public, and read from no cookie, so a client running in any web page may use them. The
            // engine sends CORS headers for its token and revocation endpoints itself, and the
            // authorization endpoint must have none (RFC 9700 section 2.1).
            app.use(['/.well-known/oauth-authorization-server', '/oauth/.well-known', '/oauth/reg'], cors())

            mountAuthorizationServerMetadata(app, metadata)
            app.use('/oauth', forwardedFrom(publicUrl))
            mountConsentRoutes(app, provider, consent)
            app.use('/oauth', provider.callback())
        },

        entries: consentEntries(provider, consent)
    }
}

// RFC 8414, at the path-insert form for the '/oauth' issuer and at the root, which some clients
// try first. Others fall back to the two under the issuer, where the engine would list scopes a
// client has no use for.
function mountAuthorizationServerMetadata(app: Application, metadata: OAuthMetadata): void {
    const paths = [
        '/.well-known/oauth-authorization-server/oauth',
        '/.well-known/oauth-authorization-server',
        '/oauth/.well-known/openid-configuration',
        '/oauth/.well-known/oauth-authorization-server'
    ]

    app.get(paths, (_req: Request, res: Response) => void res.json(metadata))
}

// The engine takes its host and scheme from these two headers. Behind a proxy the request itself
// says neither, and a client can send anything, so they always come from publicUrl.
function forwardedFrom(publicUrl: string): RequestHandler {
    const { host, protocol } = new URL(publicUrl)

    return (req, _res, next) => {
        req.headers['x-forwarded-host'] = host
        req.headers['x-forwarded-proto'] = protocol.slice(0, -1)
        next()
    }
}

// Fails at startup on anything that would only break on a user's first sign-in. Returns the
// public origin.
function checkOptions(options: MCPOAuthOptions): string {
    const publicUrl = URL.parse(options.publicUrl)
    if (!publicUrl || publicUrl.pathname !== '/' || publicUrl.search || publicUrl.hash)
        throw new Error(
            `mcpOAuth: publicUrl must be an origin like 'https://api.example.com', got '${options.publicUrl}'`
        )

    if (typeof options.secret !== 'string' || options.secret.length < 32)
        throw new Error('mcpOAuth: secret must be at least 32 characters, and the same on every instance')

    const loginUrl = URL.parse(options.loginUrl)
    if (!loginUrl || !['https:', 'http:'].includes(loginUrl.protocol))
        throw new Error(`mcpOAuth: loginUrl must be an absolute URL, got '${options.loginUrl}'`)

    if (typeof options.subject !== 'function') throw new Error('mcpOAuth: subject must be a function')

    if (options.jwks && !(Array.isArray(options.jwks.keys) && options.jwks.keys.some(canSignRS256)))
        throw new Error('mcpOAuth: jwks needs a private RSA key for RS256, the algorithm ID tokens are signed with')

    const store = options.store as Partial<OAuthStore> | undefined
    if (
        !store ||
        !['get', 'set', 'delete', 'setIfAbsent'].every(name => typeof store[name as keyof OAuthStore] === 'function')
    )
        throw new Error('mcpOAuth: store needs get, set, delete and setIfAbsent')

    const scopes: unknown = options.scopes ?? DEFAULT_SCOPES
    if (!(Array.isArray(scopes) && scopes.length && scopes.every(isScopeName)))
        throw new Error("mcpOAuth: scopes must be a list of scope names like ['mcp'], without spaces or quotes")

    // The engine only grants it to a client that sends `prompt=consent`, and the endpoint refuses a
    // token that lacks any of the configured scopes
    if (scopes.includes('offline_access'))
        throw new Error("mcpOAuth: scopes can't include 'offline_access'. Clients get a refresh token without it.")

    for (const name of ['accessTokenTtl', 'refreshTokenTtl'] as const) {
        const ttl = options[name]
        if (ttl !== undefined && !(Number.isInteger(ttl) && ttl > 0))
            throw new Error(`mcpOAuth: ${name} must be a positive whole number of seconds`)
    }

    return publicUrl.origin
}

// The characters RFC 6749 section 3.3 allows
const isScopeName = (scope: unknown): boolean => typeof scope === 'string' && /^[\x21\x23-\x5B\x5D-\x7E]+$/.test(scope)

// The engine's default algorithm for ID tokens. Without a key for it, it refuses every client.
function canSignRS256(key: { kty?: string; d?: string; alg?: string; use?: string }): boolean {
    return key.kty === 'RSA' && Boolean(key.d) && (key.alg ?? 'RS256') === 'RS256' && key.use !== 'enc'
}
