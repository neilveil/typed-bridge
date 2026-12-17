import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { OAuthMetadata } from '@modelcontextprotocol/server'
import Provider, { Adapter, AdapterPayload, Client, ClientMetadata, errors, KoaContextWithOIDC } from 'oidc-provider'
import { config } from '../config'
import { toOneLine } from '../error'
import { labelOfResource, MCPResource } from '../mcp/auth'
import { storeAdapter } from './adapter'
import { OAuthStore } from './store'
import { clientMetadataTestFetch } from './test-fetch'

// The engine's own scopes. Its default list; typed-bridge's resource scopes ('mcp') are granted
// per resource instead, so they are not OIDC scopes.
export const ENGINE_SCOPES = ['openid', 'offline_access']

const GRANT_TYPES = ['authorization_code', 'refresh_token']

const CLIENT_AUTH_METHODS = ['none', 'client_secret_post', 'client_secret_basic']

// How long a sign-in in progress, and the engine's own browser session, may last
export const INTERACTION_TTL_SECONDS = 600

// The path the engine sends the browser to when a sign-in needs the user. The engine scopes its
// interaction cookie to this path, so the completion route must sit under it.
export const interactionPath = (uid: string) => `/oauth/interaction/${uid}`

export type EngineSettings = {
    issuer: string
    secret: string
    store: OAuthStore
    scopes: string[]
    accessTokenTtl: number
    refreshTokenTtl: number
    jwks?: { keys: object[] }
    dcr: boolean
    cimd: boolean
    // The MCP endpoint as a resource, known once it is mounted
    resource: () => MCPResource | undefined
}

/**
 * The authorization server: oidc-provider, configured and never patched. Every key below is a
 * documented option of oidc-provider 9.16.1.
 */
export function createEngine(settings: EngineSettings): Provider {
    const testFetch = clientMetadataTestFetch()

    const provider = new Provider(settings.issuer, {
        adapter: engineAdapter(settings),
        // Only ID tokens are signed, and MCP clients don't ask for them. Never the engine's
        // public development keys.
        jwks: settings.jwks ?? generateSigningKeys(),
        // The engine's own names and path ('_session' on '/') could overwrite a cookie of the app's.
        // Nothing is served on the session cookie's path, so the browser never sends it back and each
        // sign-in starts without the user of the last. If the engine knew that user, finishing a
        // sign-in as somebody else would end every other one still open in the browser.
        cookies: {
            keys: [settings.secret],
            names: {
                session: '_tb_oauth_session',
                interaction: '_tb_oauth_interaction',
                resume: '_tb_oauth_resume'
            },
            long: { httpOnly: true, sameSite: 'lax', path: '/oauth/session' }
        },
        scopes: ENGINE_SCOPES,
        responseTypes: ['code'],
        clientAuthMethods: CLIENT_AUTH_METHODS,
        // Every client, public or not. S256 is the only method the engine supports.
        pkce: { required: () => true },
        // Never download a client's `sector_identifier_uri`: the engine puts no size limit on it, and
        // anyone can name one. It only matters for pairwise subjects, which are refused.
        sectorIdentifierUriValidate: () => false,
        clientBasedCORS: isOriginAllowed,

        features: {
            // On by default, and its built-in form signs anyone in as any account
            devInteractions: { enabled: false },
            // On by default too. The MCP endpoint takes plain Bearer tokens and checks no proof, so a
            // token bound to a key would be accepted from anyone holding it.
            dPoP: { enabled: false },
            // On by default as well, and no MCP client uses them
            userinfo: { enabled: false },
            rpInitiatedLogout: { enabled: false },
            pushedAuthorizationRequests: { enabled: false },
            revocation: { enabled: true, allowedPolicy: isRevocationAllowed },
            // The access token would be a second row per client that never expires, and it is for
            // editing the registration, which the engine doesn't offer here
            registration: { enabled: settings.dcr, issueRegistrationAccessToken: false },
            clientIdMetadataDocument: {
                enabled: settings.cimd,
                ack: 'draft-03',
                allowFetch: async (_ctx: unknown, clientId: string) => isHttps(clientId)
            },
            resourceIndicators: {
                enabled: true,
                defaultResource: async (_ctx: unknown, _client: unknown, oneOf?: string[]) =>
                    oneOf ?? settings.resource()?.url,
                // The plain MCP URL, or '<url>/<label>'; the token's `aud` is that exact string
                getResourceServerInfo: async (ctx: KoaContextWithOIDC, resourceIndicator: string) => {
                    // The user approves one account label per sign-in, so a request naming a second
                    // resource would be granted access they were never shown
                    const requested = ctx.oidc.params?.resource
                    if (Array.isArray(requested) && requested.length > 1)
                        throw new errors.InvalidTarget('a sign-in covers one resource')

                    const resource = settings.resource()
                    if (!resource || labelOfResource(resource, resourceIndicator) === undefined)
                        throw new errors.InvalidTarget()

                    return {
                        scope: settings.scopes.join(' '),
                        accessTokenFormat: 'opaque',
                        accessTokenTTL: settings.accessTokenTtl
                    }
                },
                // A refresh keeps the resource even when the client leaves it out
                useGrantedResource: async () => true
            }
        },

        // Every sign-in asks for every configured scope, as the MCP endpoint wants them all. A client
        // may name only some, or none, or ones such as 'openid' that open nothing here, and the engine
        // only grants what a request names: the user would approve a sign-in that is then refused. The
        // engine runs this on every request, and it is the documented place for a default.
        extraParams: {
            scope: async (ctx: KoaContextWithOIDC) => {
                const { params } = ctx.oidc
                const requested = (params?.scope ?? '').split(' ').filter(Boolean)
                if (params) params.scope = [...new Set([...requested, ...settings.scopes])].join(' ')
            }
        },

        extraClientMetadata: {
            properties: [CLIENT_POLICY_PROPERTY],
            validator: applyClientPolicy
        },

        // Every sign-in mints its own Grant and goes through the app's page. Reusing the
        // session's grant would fail for a second account, and would let two labels share one.
        loadExistingGrant: async (ctx: KoaContextWithOIDC) => {
            const grantId = ctx.oidc.result?.consent?.grantId
            return grantId ? provider.Grant.find(grantId) : undefined
        },
        issueRefreshToken: async (_ctx: unknown, client: { grantTypeAllowed(type: string): boolean }) =>
            client.grantTypeAllowed('refresh_token'),
        rotateRefreshToken: true,
        // A sign-in outlives the engine's short browser session
        expiresWithSession: async () => false,

        ttl: {
            AccessToken: settings.accessTokenTtl,
            RefreshToken: settings.refreshTokenTtl,
            // Refresh tokens rotate, but the Grant is not renewed: a sign-in lasts this long
            Grant: settings.refreshTokenTtl,
            Interaction: INTERACTION_TTL_SECONDS,
            Session: INTERACTION_TTL_SECONDS,
            // The engine's default, set so it logs no notice. Only a client that asks for 'openid' gets an ID
            // token, and nothing here reads it.
            IdToken: 3600
        },

        interactions: { url: (_ctx: unknown, interaction: { uid: string }) => interactionPath(interaction.uid) },

        // The engine's own error page imports a font from Google, and the first one logs a notice that no
        // option turns off. Plain text, as on the library's other sign-in pages, so nothing from the request
        // becomes markup. The engine has set the status.
        renderError: async (ctx: KoaContextWithOIDC, out: EngineErrorOut) => {
            ctx.type = 'text/plain'
            ctx.body = errorPageText(out)
        },

        // Accounts are the app's own; the engine only carries the subject through
        findAccount: async (_ctx: unknown, accountId: string) => ({
            accountId,
            claims: async () => ({ sub: accountId })
        }),

        ...(testFetch && { fetch: testFetch })
    })

    checkClassNames(provider)

    // The engine builds its URLs, and decides whether a cookie is Secure, from X-Forwarded-Host
    // and -Proto. `mcpOAuth` sets both from publicUrl on every request, over anything sent.
    provider.proxy = true

    provider.on('server_error', (_ctx: unknown, error: unknown) => {
        if (config.logs.error) console.error('OAUTH | server error ::', error)
    })

    // The engine answers invalid_client when it can't download a client's metadata document, and a
    // client that is told so deletes its tokens: one network failure would end the sign-in. The
    // engine has set its answer by the time it emits these events, so this one replaces it.
    for (const event of ['grant.error', 'revocation.error'])
        provider.on(event, (ctx: { status: number; body: unknown }, error: EngineError) => {
            if (error.error_description !== DOCUMENT_FETCH_FAILED) return
            logFailedDocument(error)

            // Downloaded, but not JSON. Trying again won't help, so the engine's answer stands.
            if (error.cause instanceof SyntaxError) return
            ctx.status = 503
            ctx.body = { error: 'temporarily_unavailable', error_description: DOCUMENT_FETCH_FAILED }
        })

    // Anyone can register a website, so an error must not send the browser on to it: a link on this
    // domain would then lead to a stranger's page (RFC 9700 section 4.11.2). Only an app on the user's
    // own machine gets its error back. Once the user has answered, the route is 'resume' and every
    // client hears the outcome. The engine reads `allow_redirect` after this event.
    provider.on('authorization.error', (ctx: KoaContextWithOIDC, error: EngineError) => {
        if (error.error_description === DOCUMENT_FETCH_FAILED) logFailedDocument(error)

        if (ctx.oidc.route !== 'authorization' || isLoopbackHttp(ctx.oidc.params?.redirect_uri)) return
        error.allow_redirect = false
        // With `prompt=none` the engine has set a 303
        if (ctx.status < 400) ctx.status = 400
    })

    return provider
}

// The engine's own rule. Left to its default, the engine logs a notice that no option turns off. A client
// revokes only its own tokens (RFC 7009 section 2.1), and a public client is told it worked, so it can't
// learn which tokens exist.
async function isRevocationAllowed(_ctx: unknown, client: Client, token: { clientId: string }): Promise<boolean> {
    if (token.clientId === client.clientId) return true
    if (client.clientAuthMethod === 'none') return false
    throw new errors.InvalidRequest('client is not authorized to revoke the presented token')
}

// The engine's own rule, set for the same reason. A web page may call the token and revocation endpoints
// only for a public client, from the origin of one of its redirects. An app scheme's origin is 'null', as is a
// sandboxed page's, so 'null' never matches. The default also covers userinfo, which is off here.
function isOriginAllowed(_ctx: unknown, origin: string, client: Client): boolean {
    if (origin === 'null' || client.clientAuthMethod !== 'none') return false
    return client.redirectUris.some(uri => URL.parse(uri)?.origin === origin)
}

// The engine stores each token under the name of its class. With those names shortened, everything works
// until the last step of a sign-in, where it refuses every code and blames the client.
function checkClassNames(provider: Provider): void {
    if (provider.AccessToken.name === 'AccessToken') return

    const message =
        "mcpOAuth: the bundler renamed oidc-provider's classes, which breaks every sign-in. Keep class names " +
        '(esbuild --keep-names, terser keep_classnames), or leave oidc-provider out of the bundle.'

    // Before the message of an uncaught error, Node prints the line of code that threw it. In a minified
    // bundle that is most of the file, and a container's log is cut off before the message.
    console.error(message)
    throw new Error(message)
}

// The store, plus two rules for a refresh that the engine has no option for:
// - It gets what its sign-in was granted, whatever scopes it names. Some clients repeat what they first
//   asked for, such as 'openid', and the engine would refuse that or issue a token that opens nothing.
// - It fails when its sign-in lacks a scope that was configured since. The MCP endpoint refuses such a
//   token, and a client only sends the user to sign in again once its refresh fails.
// The engine reads the refresh token right before it checks the scopes, and lets an adapter at the request.
function engineAdapter({ store, scopes }: EngineSettings): new (model: string) => Adapter {
    return class EngineAdapter extends storeAdapter(store) {
        constructor(private readonly modelName: string) {
            super(modelName)
        }

        async find(id: string): Promise<AdapterPayload | undefined> {
            const payload = await super.find(id)

            // A revocation looks the token up too, and must find it whatever its scopes
            const params = this.modelName === 'RefreshToken' ? Provider.ctx?.oidc.params : undefined
            if (params?.grant_type !== 'refresh_token') return payload

            params.scope = undefined
            const granted = String(payload?.scope ?? '').split(' ')
            return scopes.every(scope => granted.includes(scope)) ? payload : undefined
        }
    }
}

// What the engine's errors carry. A failed download keeps the reason in `cause.cause`.
type EngineError = Error & {
    error_description?: string
    error_detail?: string
    // Whether an authorization error goes back to the client's redirect URI
    allow_redirect?: boolean
    cause?: { cause?: { message?: string } }
}

// What the engine hands its error page. It also passes the request's `state`, which the page leaves out.
type EngineErrorOut = { error: string; error_description?: string }

function errorPageText({ error, error_description: description }: EngineErrorOut): string {
    const reason = description ? `${error}: ${description}` : error
    return `This sign-in request failed (${reason}). Start again from your app.`
}

const DOCUMENT_FETCH_FAILED = 'client_id metadata document fetch failed'

function logFailedDocument(error: EngineError): void {
    if (!config.logs.error) return

    // Anyone can name a client ID, and a document that isn't JSON is quoted in the reason, line
    // breaks included, so it gets one line
    const reason = error.cause?.cause?.message ?? error.error_detail
    console.error(`OAUTH | client metadata document fetch failed :: ${toOneLine(String(reason))}`)
}

/**
 * RFC 8414 metadata, built here rather than by the engine: the engine derives endpoint URLs from the
 * request path, which for the well-known paths would drop '/oauth', and always lists its own scopes.
 */
export function authorizationServerMetadata(provider: Provider, settings: EngineSettings): OAuthMetadata {
    return {
        issuer: provider.issuer,
        authorization_endpoint: provider.urlFor('authorization'),
        token_endpoint: provider.urlFor('token'),
        ...(settings.dcr && { registration_endpoint: provider.urlFor('registration') }),
        revocation_endpoint: provider.urlFor('revocation'),
        jwks_uri: provider.urlFor('jwks'),
        // Not offline_access, though it is accepted: a refresh token comes without it
        scopes_supported: settings.scopes,
        response_types_supported: ['code'],
        grant_types_supported: GRANT_TYPES,
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: CLIENT_AUTH_METHODS,
        revocation_endpoint_auth_methods_supported: CLIENT_AUTH_METHODS,
        client_id_metadata_document_supported: settings.cimd,
        authorization_response_iss_parameter_supported: true,
        // Only an 'openid-configuration' needs these two
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256']
    }
}

// One client metadata property whose validator adjusts every DCR and CIMD client. Its own value
// is never read. It runs before the engine checks any types, so a field of the wrong type is left
// as it came, for the engine to refuse.
const CLIENT_POLICY_PROPERTY = 'typed_bridge_client_policy'

function applyClientPolicy(_ctx: unknown, key: string, _value: unknown, metadata: ClientMetadata): void {
    if (key !== CLIENT_POLICY_PROPERTY) return

    // The engine refuses these too, as only 'public' is on offer, but it reads their redirect_uris
    // and grant_types before it checks the types, and crashes on a malformed one
    if (metadata.subject_type === 'pairwise') throw new errors.InvalidClientMetadata("subject_type must be 'public'")

    // Only a CIMD client's ID is a URL. The MCP spec requires a name in its document, and without
    // one the sign-in page could not say who is asking.
    if (isHttps(String(metadata.client_id)) && !metadata.client_name)
        throw new errors.InvalidClientMetadata('client_name is missing from the client metadata document')

    const redirects = (Array.isArray(metadata.redirect_uris) ? metadata.redirect_uris : []).map(uri =>
        typeof uri === 'string' ? URL.parse(uri) : null
    )
    if (redirects.some(url => url && !isAllowedRedirect(url)))
        throw new errors.InvalidClientMetadata(
            'redirect_uris must use https, http on localhost, or an app scheme that contains a period'
        )

    // DCR and CIMD clients default to 'web', which refuses app schemes and needs the exact port.
    // Only an app on the user's machine redirects to anything but https, and it picks a port per
    // run. Cursor lists its app, its website and loopback together and sends no type.
    if (redirects.some(url => url && url.protocol !== 'https:')) metadata.application_type = 'native'

    // The engine fills in ['authorization_code'] when a client names none, which would leave it
    // without a refresh token and send the user back through sign-in each hour. It also refuses a
    // client over a grant type it lacks; RFC 7591 lets it register the client without that one.
    const grantTypes = metadata.grant_types
    if (Array.isArray(grantTypes) && grantTypes.every(type => typeof type === 'string'))
        metadata.grant_types = grantTypes.includes('authorization_code')
            ? [...GRANT_TYPES]
            : [...new Set([...grantTypes, 'refresh_token'])]

    // MCP clients ask to register the resource's scopes ('mcp'), which the engine would refuse
    // as unknown OIDC scopes. They are granted per resource, so keep only the engine's own.
    if (typeof metadata.scope === 'string') {
        const known = metadata.scope.split(' ').filter(scope => ENGINE_SCOPES.includes(scope))
        if (known.length) metadata.scope = known.join(' ')
        else delete metadata.scope
    }
}

// Apps whose scheme has no period in it. The host is part of the match: in an editor, it names the
// extension that receives the code.
const KNOWN_APPS = ['cursor://anysphere.cursor-mcp', 'claude://claude.ai']

// Where a client may have its codes sent. An app scheme needs a period (RFC 8252 section 8.4): it is
// then a domain name turned around, which another app has no reason to claim, and never one that a
// browser or an operating system acts on itself, such as mailto: or search-ms:.
function isAllowedRedirect(url: URL): boolean {
    if (url.protocol === 'https:' || isLoopbackHttp(url.href)) return true

    const isApp = url.protocol.includes('.') || KNOWN_APPS.includes(`${url.protocol}//${url.host}`)
    return isApp && !url.username && !url.password
}

// Parsed, because a scheme may be written in capitals
const isHttps = (url: string): boolean => URL.parse(url)?.protocol === 'https:'

export function isLoopbackHttp(uri: unknown): boolean {
    const url = typeof uri === 'string' ? URL.parse(uri) : null
    return url?.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
}

function generateSigningKeys(): { keys: object[] } {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    return { keys: [{ ...privateKey.export({ format: 'jwk' }), kid: randomUUID(), alg: 'RS256', use: 'sig' }] }
}
