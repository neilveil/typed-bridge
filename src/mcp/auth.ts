import { Application, NextFunction, Request, RequestHandler, Response } from 'express'
import {
    AuthInfo,
    bearerAuthChallengeResponse,
    buildOAuthProtectedResourceMetadata,
    getOAuthProtectedResourceMetadataUrl,
    OAuthError,
    OAuthErrorCode,
    OAuthMetadata,
    OAuthProtectedResourceMetadata,
    verifyBearerToken
} from '@modelcontextprotocol/server'
import { config } from '../config'
import { toPublicError } from '../error'

/**
 * What `mcp.auth` takes: the authorization server an MCP endpoint trusts, and how to check its
 * tokens. `mcpOAuth()` from 'typed-bridge/oauth' returns one.
 */
export type MCPAuth = {
    // The app's public origin ('https://api.example.com'). Resource URLs are built from it, never
    // from the request, so a TLS proxy or a query string can't change them.
    publicUrl: string
    // RFC 8414 metadata of the authorization server. Its issuer is named in every resource's
    // protected-resource metadata.
    authorizationServer: OAuthMetadata
    // Scopes every token must carry. A token without one gets 403 insufficient_scope.
    scopes: string[]
    // Serve '<mcp path>/:label' too, each label its own resource with its own sign-in. Needs a
    // path other than '/'.
    accountLabels: boolean
    // Looks up an access token. Throw an OAuthError (InvalidToken) for one that is unknown or
    // revoked. Must fill `resource` with the URL the token was issued for, `expiresAt`, and
    // `extra.subject`.
    verifyAccessToken: (token: string) => Promise<AuthInfo>
    // Checked first, on every request. A hit lets the request in as `via: 'static'` without the
    // bearer check, so existing API keys keep working. `null` means there is no such key here;
    // throw a BridgeError with status 401 or 403 to refuse one with your own message.
    verifyStaticToken?: (req: Request) => Promise<{ subject: string; scopes?: string[] } | null>
    // Mounts the authorization server's own routes. Called once, before the app's CORS and body
    // parsers when `createBridge` mounts it.
    mount?: (app: Application, resource: MCPResource) => void
}

// The MCP endpoint as an OAuth resource: its plain URL, and whether '<url>/<label>' is one too
export type MCPResource = {
    url: string
    accountLabels: boolean
}

type RequestWithAuth = Request & { auth?: AuthInfo }

const LABEL_PATTERN = /^[a-z0-9-]{1,32}$/

export const isAccountLabel = (label: unknown): label is string =>
    typeof label === 'string' && LABEL_PATTERN.test(label)

/**
 * The label a resource URL names: `null` for the plain MCP URL, the label for '<url>/<label>'
 * when labels are on, and `undefined` for anything else.
 */
export function labelOfResource(resource: MCPResource, value: string): string | null | undefined {
    if (value === resource.url) return null
    if (!resource.accountLabels || !value.startsWith(`${resource.url}/`)) return undefined

    const label = value.slice(resource.url.length + 1)
    return isAccountLabel(label) ? label : undefined
}

// publicUrl + the absolute mount path. publicUrl must be a bare origin, so the URL a token is
// bound to is the one rule the plan names, with nothing in it that varies per deploy.
// `hasOwnPath` is false when the endpoint is served at '/', or at the bridge's own path.
export function resolveMCPResource(auth: MCPAuth, mountPath: string, hasOwnPath: boolean): MCPResource {
    let origin: URL
    try {
        origin = new URL(auth.publicUrl)
    } catch {
        throw new Error(`mcp.auth: publicUrl '${auth.publicUrl}' is not a URL`)
    }

    if (origin.pathname !== '/' || origin.search || origin.hash)
        throw new Error(`mcp.auth: publicUrl must be an origin like 'https://api.example.com', got '${auth.publicUrl}'`)

    // A label is one more segment. Without a path of the endpoint's own, that would claim the routes
    // next to it, '/health' or every entry of the bridge, so there are none.
    return { url: `${origin.origin}${mountPath}`, accountLabels: auth.accountLabels && hasOwnPath }
}

/**
 * The routes an authenticated MCP endpoint needs besides itself: each resource's RFC 9728
 * metadata, and the authorization server's own routes. `createBridge` mounts them above its
 * CORS and body parsers.
 */
export function mountMCPAuthRoutes(
    app: Application,
    auth: MCPAuth,
    resource: MCPResource,
    resourceName?: string
): void {
    const documentFor = (url: string): OAuthProtectedResourceMetadata =>
        buildOAuthProtectedResourceMetadata({
            oauthMetadata: auth.authorizationServer,
            resourceServerUrl: new URL(url),
            scopesSupported: auth.scopes,
            ...(resourceName && { resourceName })
        })

    // Built once now, so a bad issuer fails at startup rather than on a client's first visit
    documentFor(resource.url)

    const metadataPath = new URL(getOAuthProtectedResourceMetadataUrl(new URL(resource.url))).pathname

    app.options(metadataPath, metadataPreflight)
    app.get(metadataPath, (_req, res) => sendMetadata(res, documentFor(resource.url)))

    if (resource.accountLabels) {
        app.options(`${metadataPath}/:label`, metadataPreflight)
        app.get(`${metadataPath}/:label`, (req, res) => {
            const label = req.params.label
            if (!isAccountLabel(label)) return void res.status(404).json({ error: 'Not found' })

            sendMetadata(res, documentFor(`${resource.url}/${label}`))
        })
    }

    auth.mount?.(app, resource)
}

// Metadata is public and read by browser-based clients from any origin
function sendMetadata(res: Response, document: OAuthProtectedResourceMetadata): void {
    res.set('Access-Control-Allow-Origin', '*').json(document)
}

function metadataPreflight(req: Request, res: Response): void {
    res.set({
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
        ...(req.headers['access-control-request-headers'] && {
            'Access-Control-Allow-Headers': req.headers['access-control-request-headers']
        })
    })
    res.status(204).end()
}

/**
 * The gate in front of the MCP handler, for the plain URL (`label` unset) or for
 * '<url>/:label'. A request passes on a static key or on a bearer token issued for this exact
 * URL, and leaves the verified token on `req.auth`, which the handler hands to tools as
 * `ctx.http.authInfo`.
 */
export function mcpAuthGate(auth: MCPAuth, resource: MCPResource, labelled: boolean): RequestHandler {
    const verifier = { verifyAccessToken: (token: string) => auth.verifyAccessToken(token) }

    return async (req: Request, res: Response, next: NextFunction) => {
        const label = labelled ? req.params.label : undefined
        if (labelled && !isAccountLabel(label)) return void res.status(404).json({ error: 'Not found' })

        const resourceUrl = new URL(label ? `${resource.url}/${label}` : resource.url)
        const resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(resourceUrl)

        try {
            const staticKey = auth.verifyStaticToken ? await auth.verifyStaticToken(req) : null

            if (staticKey && typeof staticKey.subject === 'string' && staticKey.subject) {
                ;(req as RequestWithAuth).auth = {
                    token: '',
                    clientId: 'static',
                    scopes: staticKey.scopes ?? auth.scopes,
                    extra: { subject: staticKey.subject, via: 'static', ...(label && { label }) }
                }
                return next()
            }

            const authInfo = await verifyBearerToken(req.headers.authorization, {
                verifier,
                expectedResource: resourceUrl,
                requiredScopes: auth.scopes,
                resourceMetadataUrl
            })

            ;(req as RequestWithAuth).auth = {
                ...authInfo,
                extra: { ...authInfo.extra, via: 'oauth', ...(label && { label }) }
            }
            next()
        } catch (error: unknown) {
            const { kind, status, message } = toPublicError(error)

            // No challenge on a 403 the app chose: it would send the client off to ask for more
            // scopes, which can't help
            if (kind === 'refusal' && status === 403)
                return void res
                    .status(403)
                    .json(new OAuthError(OAuthErrorCode.AccessDenied, message).toResponseObject())

            const refusal =
                kind === 'refusal' && status === 401 ? new OAuthError(OAuthErrorCode.InvalidToken, message) : error

            // An OAuthError is the client's problem and is answered as such; anything else is
            // ours, so it is logged and answered as a plain 500
            if (!(refusal instanceof OAuthError) && config.logs.error) console.error('MCP | auth failed ::', error)

            await sendWebResponse(
                res,
                bearerAuthChallengeResponse(refusal, { requiredScopes: auth.scopes, resourceMetadataUrl })
            )
        }
    }
}

async function sendWebResponse(res: Response, response: globalThis.Response): Promise<void> {
    res.status(response.status)
    response.headers.forEach((value, key) => res.setHeader(key, value))
    res.send(await response.text())
}
