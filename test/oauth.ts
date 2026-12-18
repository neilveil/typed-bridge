/**
 * typed-bridge/oauth end to end, in process on Express 5. A demo app hosts the sign-in flow; its
 * login page is a stub that calls `oauth.request` and `oauth.decide` as a signed-in user, and a
 * small cookie-keeping browser follows the redirects in between.
 *
 * Run: npm run test:oauth
 */
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { IncomingMessage, OutgoingHttpHeaders, request as httpRequest, Server } from 'node:http'
import { createServer as createTlsServer } from 'node:https'
import { AddressInfo, createServer } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { format, isDeepStrictEqual } from 'node:util'
import { Client, StreamableHTTPClientTransport, UnauthorizedError } from '@modelcontextprotocol/client'
import express from 'express'
import ts from 'typescript'
import { z } from 'zod'
import { createBridge } from '../src/bridge'
import { config } from '../src/config'
import { BridgeError } from '../src/error'
import { mountMCP } from '../src/mcp'
import { createMiddleware } from '../src/middleware'
import { MCPOAuthOptions, mcpOAuth, memoryStore, OAuthStore } from '../src/oauth'
import { storeAdapter } from '../src/oauth/adapter'
import { serveClientMetadataInProcess } from '../src/oauth/test-fetch'
import { defineBridge, defineEntry } from '../src/tools'

let passed = 0
let failed = 0

const test = async (name: string, fn: () => Promise<void> | void) => {
    try {
        await fn()
        console.log(`  ✅ ${name}`)
        passed++
    } catch (error: unknown) {
        console.log(`  ❌ ${name}: ${error instanceof Error ? error.message : String(error)}`)
        failed++
    }
}

const assert = (condition: unknown, message: string) => {
    if (!condition) throw new Error(message)
}

// --- The demo app ---

const SECRET = 'a-test-secret-that-is-at-least-32-characters'
const LOGIN_URL = 'https://app.example.test/login'
const CALLBACK = 'http://127.0.0.1:53682/callback'
// Not the default, so the TTL test can tell the configured value from the engine's own
const REFRESH_TOKEN_TTL = 7200

// The identity each MCP call ran as, newest last
const seenAuth: any[] = []

const appEntries = {
    'account.whoami': defineEntry({
        description: 'Which account this connection is signed in as',
        res: z.object({ subject: z.string().nullable(), label: z.string().nullable() }),
        annotations: { readOnlyHint: true },
        handler: async (_args, context: any) => {
            seenAuth.push(context.auth)
            return { subject: context.auth?.subject ?? null, label: context.auth?.label ?? null }
        }
    })
}

// The app's session lives in a header, as in most apps on typed-bridge
createMiddleware('oauth.*', async req => {
    const user = req.get('x-session')
    return user ? { context: { userId: user } } : {}
})

type StoreCall = { operation: keyof OAuthStore; key: string; value?: unknown; ttlSeconds?: number }

// Wraps the store so a test can slow it down to make two requests overlap, see every call it
// gets, and make one fail
type TestStore = OAuthStore & {
    latencyMs: number
    calls: StoreCall[]
    failWhen?: (call: StoreCall) => boolean
}

const STORE_ERROR = 'connect ECONNREFUSED db.internal:5432'

function testStore(): TestStore {
    const inner = memoryStore()
    const record = (call: StoreCall) => {
        store.calls.push(call)
        if (store.failWhen?.(call)) throw new Error(STORE_ERROR)
    }
    const store: TestStore = {
        latencyMs: 0,
        calls: [],
        get: async key => {
            record({ operation: 'get', key })
            const value = await inner.get(key)
            if (store.latencyMs) await new Promise(done => setTimeout(done, store.latencyMs))
            return value
        },
        set: async (key, value, ttlSeconds) => {
            record({ operation: 'set', key, value, ttlSeconds })
            await inner.set(key, value, ttlSeconds)
        },
        delete: async key => {
            record({ operation: 'delete', key })
            await inner.delete(key)
        },
        setIfAbsent: async (key, value, ttlSeconds) => {
            record({ operation: 'setIfAbsent', key, value, ttlSeconds })
            return inner.setIfAbsent(key, value, ttlSeconds)
        }
    }
    return store
}

// A valid set of options, for what fails or is decided at startup
const baseOptions = (): MCPOAuthOptions => ({
    publicUrl: 'https://api.example.test',
    secret: SECRET,
    loginUrl: LOGIN_URL,
    subject: context => context.userId,
    store: memoryStore()
})

// Another store holding everything `source` was given
function copyOf(source: TestStore): TestStore {
    const copy = testStore()
    for (const { operation, key, value, ttlSeconds } of source.calls) {
        if (operation === 'set') void copy.set(key, value, ttlSeconds)
        if (operation === 'setIfAbsent') void copy.setIfAbsent(key, value, ttlSeconds)
        if (operation === 'delete') void copy.delete(key)
    }
    return copy
}

// The key a token or code is stored under: its hash, never the token itself
const credentialKey = (model: string, value: string) =>
    `oauth:${model}:${createHash('sha256').update(value).digest('base64url')}`

// Runs `fn` with the clock moved forward, for everything in this process
async function later<T>(seconds: number, fn: () => Promise<T>): Promise<T> {
    const realNow = Date.now
    Date.now = () => realNow() + seconds * 1000
    try {
        return await fn()
    } finally {
        Date.now = realNow
    }
}

// Runs `fn` with console.error captured, for an error the test causes on purpose. Returns what it
// logged through `logged`.
async function quietly<T>(fn: () => Promise<T>, logged: string[] = []): Promise<T> {
    const realError = console.error
    console.error = (...values: unknown[]) => void logged.push(format(...values))
    try {
        return await fn()
    } finally {
        console.error = realError
    }
}

// Every line the process logs, still printed as well. The engine prints some notices only the first
// time, so a test may need to see what an earlier one caused.
const processLog: string[] = []

function recordProcessLog(): void {
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
        const realMethod = console[method]
        console[method] = (...values: unknown[]) => {
            processLog.push(format(...values))
            realMethod(...values)
        }
    }
}

type TestApp = {
    // Where this instance listens. Not the public URL behind a proxy, or on a second instance.
    listenUrl: string
    publicUrl: string
    issuer: string
    mcpUrl: string
    store: TestStore
    metadata: Record<string, any>
    close: () => void
}

async function freePort(): Promise<number> {
    const probe = createServer().listen(0, '127.0.0.1')
    await once(probe, 'listening')
    const { port } = probe.address() as AddressInfo
    await new Promise(done => probe.close(done))
    return port
}

async function startApp({
    port: givenPort,
    ...overrides
}: Partial<MCPOAuthOptions> & { store?: TestStore; port?: number } = {}): Promise<TestApp> {
    const port = givenPort ?? (await freePort())
    const listenUrl = `http://127.0.0.1:${port}`
    const publicUrl = overrides.publicUrl ?? listenUrl
    const store = overrides.store ?? testStore()

    const oauth = mcpOAuth({
        publicUrl,
        secret: SECRET,
        loginUrl: LOGIN_URL,
        subject: context => context.userId,
        refreshTokenTtl: REFRESH_TOKEN_TTL,
        ...overrides,
        store
    })
    const entries = { ...appEntries, ...oauth.entries }
    const { server } = createBridge(defineBridge(entries), port, '/bridge', { entries, mcp: { auth: oauth } })
    if (!server.listening) await once(server, 'listening')

    const issuer = `${publicUrl}/oauth`
    const metadata = await (await fetch(`${listenUrl}/.well-known/oauth-authorization-server/oauth`)).json()

    return {
        listenUrl,
        publicUrl,
        issuer,
        mcpUrl: `${publicUrl}/bridge/mcp`,
        store,
        metadata,
        close: () => stop(server)
    }
}

// Stops an app and starts it again with other scopes, on the same URL and store
async function redeploy(running: TestApp, scopes: string[]): Promise<TestApp> {
    running.close()
    // fetch would send its next request on a connection it hasn't yet seen closed
    await new Promise(done => setTimeout(done, 50))
    return startApp({ store: running.store, port: Number(new URL(running.listenUrl).port), scopes })
}

function stop(server: Server) {
    server.closeAllConnections()
    server.close()
}

// What fetch rejects with when a host can't be reached
const networkError = () =>
    new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND client.example.test') })

// --- A loopback web server for the CIMD fetch safety test ---

// A throwaway self-signed certificate, built by hand because Node can't issue one: X.509 v1, no
// names, valid until 2049. Only a client that skips verification accepts it.
function selfSignedCertificate(): { key: string; cert: string } {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })

    const der = (tag: number, ...parts: Buffer[]) => {
        const body = Buffer.concat(parts)
        const length = body.length < 128 ? [body.length] : [0x82, body.length >> 8, body.length & 0xff]
        return Buffer.concat([Buffer.from([tag, ...length]), body])
    }
    const sequence = (...parts: Buffer[]) => der(0x30, ...parts)
    const time = (value: string) => der(0x17, Buffer.from(value))

    const ecdsaWithSha256 = sequence(der(0x06, Buffer.from('2a8648ce3d040302', 'hex')))
    const noName = sequence()
    const body = sequence(
        der(0x02, Buffer.from([1])),
        ecdsaWithSha256,
        noName,
        sequence(time('200101000000Z'), time('491231235959Z')),
        noName,
        publicKey.export({ format: 'der', type: 'spki' })
    )
    const signature = der(0x03, Buffer.from([0]), sign('sha256', body, privateKey))
    const certificate = sequence(body, ecdsaWithSha256, signature).toString('base64')

    return {
        key: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
        cert: `-----BEGIN CERTIFICATE-----\n${certificate.match(/.{1,64}/g)!.join('\n')}\n-----END CERTIFICATE-----\n`
    }
}

// An https server on one port of 127.0.0.1 and ::1. It serves every path as a valid client
// metadata document for its own URL, and records each request it gets. `hosts` are the names it
// answers on, without ::1 on a machine that has IPv6 switched off.
async function startMetadataServer() {
    const requests: string[] = []
    const hosts = ['localhost', '127.0.0.1']
    const certificate = selfSignedCertificate()
    const servers: Server[] = []
    let port = 0

    for (const address of ['127.0.0.1', '::1']) {
        const server = createTlsServer(certificate, (req, res) => {
            const clientId = `https://${req.headers.host}${req.url}`
            requests.push(clientId)
            res.setHeader('content-type', 'application/json')
            res.end(JSON.stringify({ client_id: clientId, client_name: 'Internal', redirect_uris: [CALLBACK] }))
        })
        try {
            await once(server.listen(port, address), 'listening')
        } catch (error: unknown) {
            const code = (error as { code?: string }).code
            if (address !== '::1' || (code !== 'EADDRNOTAVAIL' && code !== 'EAFNOSUPPORT')) throw error
            console.log('  ⚠️  No IPv6 loopback on this machine: https://[::1] is not tested')
            continue
        }
        port = (server.address() as AddressInfo).port
        servers.push(server)
        if (address === '::1') hosts.push('[::1]')
    }

    return { port, hosts, requests, close: () => servers.forEach(stop) }
}

// --- A browser: keeps cookies by path and follows redirects. It stops at any page or form. ---

type Cookie = { name: string; value: string; path: string }

class Browser {
    // Every cookie it was ever given
    readonly received: Cookie[] = []
    private cookies = new Map<string, Cookie>()

    async request(url: URL, init: RequestInit = {}): Promise<Response> {
        const cookie = [...this.cookies.values()]
            .filter(c => pathMatches(url.pathname, c.path))
            .map(c => `${c.name}=${c.value}`)
            .join('; ')
        const response = await fetch(url, {
            ...init,
            redirect: 'manual',
            headers: { ...(init.headers as Record<string, string>), ...(cookie && { cookie }) }
        })
        this.keep(url, response)
        return response
    }

    // Follows the browser until `stop` accepts the URL it is about to open
    async follow(start: URL, stop: (url: URL) => boolean): Promise<URL> {
        let url = start

        for (let hop = 0; hop < 25; hop++) {
            if (stop(url)) return url

            const response = await this.request(url)
            const location = response.headers.get('location')
            if (response.status < 300 || response.status >= 400 || !location)
                throw new BrowserStopped(url, response.status, await response.text())

            url = new URL(location, url)
        }

        throw new Error('Too many redirects')
    }

    // Runs a sign-in from the authorization URL to the client's redirect URI, handing the app's
    // login page to `login`, which answers with the URL to open next
    async authorize(
        start: URL,
        redirectUri: string,
        login: (requestId: string) => Promise<string>
    ): Promise<URLSearchParams> {
        const atLogin = await this.follow(start, url => isLoginPage(url) || isRedirectUri(url, redirectUri))
        if (isRedirectUri(atLogin, redirectUri)) return atLogin.searchParams

        const next = await login(atLogin.searchParams.get('request') || '')
        const done = await this.follow(new URL(next), url => isLoginPage(url) || isRedirectUri(url, redirectUri))
        if (isLoginPage(done)) throw new Error('Sent back to the login page after the answer')
        return done.searchParams
    }

    private keep(url: URL, response: Response) {
        for (const line of response.headers.getSetCookie()) {
            const [pair, ...attributes] = line.split(';').map(part => part.trim())
            const separator = pair.indexOf('=')
            const name = pair.slice(0, separator)
            const value = pair.slice(separator + 1)
            const pathAttribute = attributes.find(a => a.toLowerCase().startsWith('path='))
            const path = pathAttribute ? pathAttribute.slice(5) : url.pathname.replace(/\/[^/]*$/, '') || '/'
            const expired =
                !value ||
                attributes.some(a => /^max-age=(0|-)/i.test(a)) ||
                attributes.some(a => /^expires=/i.test(a) && Date.parse(a.slice(8)) < Date.now())

            this.received.push({ name, value, path })
            if (expired) this.cookies.delete(`${name}|${path}`)
            else this.cookies.set(`${name}|${path}`, { name, value, path })
        }
    }
}

class BrowserStopped extends Error {
    constructor(
        readonly url: URL,
        readonly status: number,
        readonly body: string
    ) {
        super(`The browser stopped at ${url.pathname}: ${status} ${body.slice(0, 200)}`)
    }
}

const pathMatches = (requestPath: string, cookiePath: string) =>
    requestPath === cookiePath ||
    (requestPath.startsWith(cookiePath) && (cookiePath.endsWith('/') || requestPath[cookiePath.length] === '/'))

const isLoginPage = (url: URL) => url.href.startsWith(`${LOGIN_URL}?`)

const isRedirectUri = (url: URL, redirectUri: string) => {
    const target = new URL(redirectUri)
    // Not `origin`, which is 'null' for every app scheme
    return url.protocol === target.protocol && url.host === target.host && url.pathname === target.pathname
}

// A GET that can send its own Host header, which fetch doesn't allow
async function httpGet(url: URL, headers: OutgoingHttpHeaders) {
    const request = httpRequest(url, { headers }).end()
    const [response] = (await once(request, 'response')) as [IncomingMessage]
    let body = ''
    for await (const chunk of response) body += chunk
    return { status: response.statusCode, headers: response.headers, body }
}

// --- The app's login page, as calls the page would make ---

type RequestDetails = {
    requestId: string
    clientName: string | null
    clientHost: string | null
    clientVerified: boolean
    redirectHost: string | null
    redirectScheme: string | null
    scopes: string[]
    accountLabel: string | null
    selectAccount: boolean
    localhostRedirect: boolean
}

async function bridgeCall(app: TestApp, name: string, args: unknown, session?: string) {
    const response = await fetch(`${app.publicUrl}/bridge/${name}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(session && { 'x-session': session }) },
        body: JSON.stringify(args)
    })
    const text = await response.text()
    let body: any = text
    try {
        body = JSON.parse(text)
    } catch {
        // plain-text error
    }
    return { status: response.status, body }
}

// Signs in as `user` and answers; returns the completion URL. Records what the page was shown.
const shownRequests: RequestDetails[] = []

async function answerAs(app: TestApp, requestId: string, user: string, approve = true): Promise<string> {
    const details = await bridgeCall(app, 'oauth.request', { requestId }, user)
    assert(details.status === 200, `oauth.request: ${details.status} ${JSON.stringify(details.body)}`)
    shownRequests.push(details.body)

    const decided = await bridgeCall(app, 'oauth.decide', { requestId, approve }, user)
    assert(decided.status === 200, `oauth.decide: ${decided.status} ${JSON.stringify(decided.body)}`)
    return decided.body.redirectTo
}

// --- A hand-rolled OAuth client, for the protocol details the SDK client always gets right ---

type Registered = {
    client_id: string
    client_secret?: string
    redirect_uris: string[]
    grant_types: string[]
    application_type?: string
}

const requestRegistration = (app: TestApp, metadata: Record<string, unknown>) =>
    fetch(app.metadata.registration_endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
            client_name: 'Test client',
            redirect_uris: [CALLBACK],
            token_endpoint_auth_method: 'none',
            ...metadata
        })
    })

async function register(app: TestApp, metadata: Record<string, unknown> = {}): Promise<Registered> {
    const response = await requestRegistration(app, metadata)
    const body = await response.json()
    assert(response.status === 201, `Registration failed: ${response.status} ${JSON.stringify(body)}`)
    return body
}

// Redirects nobody may register: schemes a browser or an operating system handles itself, app
// schemes another app can claim, and plain http to another machine
const REFUSED_REDIRECTS = [
    'mailto:someone@example.test',
    'search-ms:query=x',
    'ms-msdt:/id',
    'javascript:alert(1)',
    'java\tscript:alert(1)',
    'file:///etc/passwd',
    'ftp://example.test/callback',
    'ftp://localhost/callback',
    'myapp://callback',
    'cursor://another.extension/oauth/callback',
    'cursor://user:pass@anysphere.cursor-mcp/oauth/callback',
    'claude://claude.ai.example.test/callback',
    'com.example.app://user@host/callback',
    'com.example.app:/callback#fragment',
    'http://plain.example.test/callback',
    'http://localhost.example.test/callback'
]

// Wrong types for every client metadata field typed-bridge reads before the engine validates it
const MALFORMED_METADATA: [string, unknown][] = [
    ['redirect_uris', CALLBACK],
    ['redirect_uris', 7],
    ['redirect_uris', null],
    ['redirect_uris', { 0: CALLBACK }],
    ['redirect_uris', [7]],
    ['grant_types', 'authorization_code'],
    ['grant_types', 7],
    ['grant_types', null],
    ['grant_types', [null]],
    ['grant_types', ['authorization_code', 7]],
    ['scope', 7],
    ['scope', null],
    ['scope', ['mcp']]
]

function pkce() {
    const verifier = randomBytes(32).toString('base64url')
    return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }
}

type AuthorizeOptions = {
    resource?: string | null
    scope?: string | null
    redirectUri?: string
    challenge?: string | null
    method?: string
    prompt?: string
}

function authorizeUrl(app: TestApp, client: Registered, options: AuthorizeOptions = {}): URL {
    const url = new URL(app.metadata.authorization_endpoint)
    url.searchParams.set('client_id', client.client_id)
    url.searchParams.set('redirect_uri', options.redirectUri ?? CALLBACK)
    url.searchParams.set('response_type', 'code')
    if (options.scope !== null) url.searchParams.set('scope', options.scope ?? 'mcp')
    url.searchParams.set('state', randomBytes(8).toString('hex'))
    if (options.challenge !== null) {
        url.searchParams.set('code_challenge', options.challenge ?? pkce().challenge)
        url.searchParams.set('code_challenge_method', options.method ?? 'S256')
    }
    if (options.resource !== null) url.searchParams.set('resource', options.resource ?? app.mcpUrl)
    if (options.prompt) url.searchParams.set('prompt', options.prompt)
    return url
}

type SignIn = { code: string; verifier: string; redirectUri: string; resource: string; params: URLSearchParams }

async function signIn(
    app: TestApp,
    browser: Browser,
    client: Registered,
    user: string,
    options: Omit<AuthorizeOptions, 'challenge'> = {}
): Promise<SignIn> {
    const { verifier, challenge } = pkce()
    const redirectUri = options.redirectUri ?? CALLBACK
    const resource = options.resource ?? app.mcpUrl
    const params = await browser.authorize(
        authorizeUrl(app, client, { ...options, challenge }),
        redirectUri,
        requestId => answerAs(app, requestId, user)
    )
    const code = params.get('code')
    assert(code, `No code in the callback: ${params}`)
    return { code: code!, verifier, redirectUri, resource, params }
}

async function tokenRequest(app: TestApp, form: Record<string, string>, headers: Record<string, string> = {}) {
    const response = await fetch(app.metadata.token_endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
        body: new URLSearchParams(form).toString()
    })
    return { status: response.status, headers: response.headers, body: (await response.json()) as Record<string, any> }
}

const exchangeCode = (app: TestApp, client: Registered, signedIn: SignIn, headers?: Record<string, string>) =>
    tokenRequest(
        app,
        {
            grant_type: 'authorization_code',
            code: signedIn.code,
            redirect_uri: signedIn.redirectUri,
            code_verifier: signedIn.verifier,
            client_id: client.client_id,
            resource: signedIn.resource
        },
        headers
    )

const refresh = (app: TestApp, client: Registered, refreshToken: string, resource?: string, scope?: string) =>
    tokenRequest(app, {
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: client.client_id,
        ...(resource && { resource }),
        ...(scope !== undefined && { scope })
    })

// A valid DPoP proof (RFC 9449) for one token request, signed with a key made for it
function dpopProof(tokenEndpoint: string): string {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
    const header = { typ: 'dpop+jwt', alg: 'ES256', jwk: publicKey.export({ format: 'jwk' }) }
    const claims = { jti: randomUUID(), htm: 'POST', htu: tokenEndpoint, iat: Math.floor(Date.now() / 1000) }
    const input = `${encode(header)}.${encode(claims)}`
    const signature = sign('sha256', Buffer.from(input), { key: privateKey, dsaEncoding: 'ieee-p1363' })
    return `${input}.${signature.toString('base64url')}`
}

const requestRevocation = (app: TestApp, clientId: string, token: string) =>
    fetch(app.metadata.revocation_endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token, client_id: clientId }).toString()
    })

async function revoke(app: TestApp, clientId: string, token: string) {
    const response = await requestRevocation(app, clientId, token)
    assert(response.status === 200, `Revocation failed: ${response.status}`)
}

// One tools/call of account_whoami with a bearer token
async function whoami(url: string, accessToken: string) {
    seenAuth.length = 0
    const response = await fetch(url, {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            authorization: `Bearer ${accessToken}`
        },
        body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'account_whoami', arguments: {} }
        })
    })
    await response.text()
    return { status: response.status, auth: seenAuth.at(-1) }
}

// --- The SDK's own OAuth client ---

class TestOAuthProvider {
    storedClient: any
    storedTokens: any
    verifier = ''
    discovery: any
    callbackParams?: URLSearchParams

    constructor(
        private readonly app: TestApp,
        private readonly browser: Browser,
        private readonly user: string,
        readonly clientMetadataUrl?: string
    ) {}

    get redirectUrl() {
        return CALLBACK
    }

    get clientMetadata() {
        return {
            client_name: 'SDK test client',
            redirect_uris: [CALLBACK],
            grant_types: ['authorization_code', 'refresh_token'],
            response_types: ['code'],
            token_endpoint_auth_method: 'none'
        }
    }

    clientInformation() {
        return this.storedClient
    }
    saveClientInformation(info: unknown) {
        this.storedClient = info
    }
    tokens() {
        return this.storedTokens
    }
    saveTokens(tokens: unknown) {
        this.storedTokens = tokens
    }
    saveCodeVerifier(verifier: string) {
        this.verifier = verifier
    }
    codeVerifier() {
        return this.verifier
    }
    saveDiscoveryState(state: unknown) {
        this.discovery = state
    }
    discoveryState() {
        return this.discovery
    }

    async redirectToAuthorization(authorizationUrl: URL) {
        this.callbackParams = await this.browser.authorize(authorizationUrl, CALLBACK, requestId =>
            answerAs(this.app, requestId, this.user)
        )
    }
}

// Connects once (401 → sign-in), finishes the sign-in, then calls account_whoami
async function sdkSignIn(app: TestApp, provider: TestOAuthProvider, oauthRequests: string[]) {
    const recordingFetch = async (url: string | URL | Request, init?: RequestInit) => {
        const target = new URL(url instanceof Request ? url.url : String(url))
        if (target.pathname.startsWith('/oauth/'))
            oauthRequests.push(`${init?.method ?? 'GET'} ${target.pathname} ${String(init?.body ?? '')}`)
        return fetch(url, init)
    }
    const options = { authProvider: provider as any, fetch: recordingFetch }

    const first = new StreamableHTTPClientTransport(new URL(app.mcpUrl), options)
    const connectError = await new Client({ name: 'sdk-test', version: '0.0.0' }).connect(first).then(
        () => undefined,
        (error: unknown) => error
    )
    assert(connectError instanceof UnauthorizedError, `Expected UnauthorizedError first, got ${String(connectError)}`)
    assert(provider.callbackParams?.get('code'), `No code: ${provider.callbackParams}`)
    await first.finishAuth(provider.callbackParams!)

    const client = new Client({ name: 'sdk-test', version: '0.0.0' })
    await client.connect(new StreamableHTTPClientTransport(new URL(app.mcpUrl), options))
    const result = await client.callTool({ name: 'account_whoami', arguments: {} })
    await client.close()

    return result.structuredContent as { subject: string | null; label: string | null }
}

// Type-checks a module as if it sat in this folder, and returns its errors
function checkTypes(source: string): string[] {
    const file = join(__dirname, 'type-check.ts')
    const { options } = ts.parseJsonConfigFileContent(
        ts.readConfigFile(resolve(__dirname, '../tsconfig.json'), ts.sys.readFile).config,
        ts.sys,
        resolve(__dirname, '..')
    )
    const host = ts.createCompilerHost({ ...options, noEmit: true, rootDir: undefined })
    const readSource = host.getSourceFile.bind(host)
    host.getSourceFile = (name, ...rest) =>
        name === file ? ts.createSourceFile(name, source, ts.ScriptTarget.ESNext) : readSource(name, ...rest)

    const program = ts.createProgram([file], { ...options, noEmit: true, rootDir: undefined }, host)
    return program
        .getSemanticDiagnostics(program.getSourceFile(file))
        .map(diagnostic => ts.flattenDiagnosticMessageText(diagnostic.messageText, ' '))
}

// --- Tests ---

async function main() {
    recordProcessLog()
    config.logs.request = false
    config.logs.response = false

    console.log('\n--- typed-bridge/oauth ---\n')

    await test('the main entry never loads oidc-provider', () => {
        const visited = new Set<string>()
        const reached: string[] = []
        const walk = (file: string) => {
            if (visited.has(file)) return
            visited.add(file)
            const source = readFileSync(file, 'utf8')
            for (const [, specifier] of source.matchAll(/(?:from|import\()\s*'([^']+)'/g)) {
                if (specifier === 'oidc-provider') reached.push(file)
                if (!specifier.startsWith('.')) continue
                const base = resolve(dirname(file), specifier)
                const target = [`${base}.ts`, join(base, 'index.ts')].find(path => {
                    try {
                        readFileSync(path)
                        return true
                    } catch {
                        return false
                    }
                })
                if (target) walk(target)
            }
        }
        walk(resolve(__dirname, '../src/index.ts'))
        assert(visited.size > 5, `The walk only reached ${visited.size} files`)
        assert(![...visited].some(file => file.includes('/src/oauth/')), 'The main entry reaches src/oauth')
        assert(reached.length === 0, `oidc-provider is imported by ${reached.join(', ')}`)
    })

    await test('mcpOAuth refuses options that would only fail at the first sign-in', () => {
        const { setIfAbsent: _setIfAbsent, ...incompleteStore } = memoryStore()
        for (const [override, expected] of [
            [{ secret: 'x'.repeat(31) }, 'secret must be at least 32 characters'],
            [{ secret: undefined }, 'secret must be at least 32 characters'],
            [{ publicUrl: 'https://api.example.test/api' }, 'publicUrl must be an origin'],
            [{ publicUrl: 'https://api.example.test/?tenant=1' }, 'publicUrl must be an origin'],
            [{ loginUrl: '/login' }, 'loginUrl must be an absolute URL'],
            [{ loginUrl: 'javascript:alert(1)' }, 'loginUrl must be an absolute URL'],
            [{ subject: undefined }, 'subject must be a function'],
            [{ store: undefined }, 'store needs get, set, delete and setIfAbsent'],
            [{ store: incompleteStore }, 'store needs get, set, delete and setIfAbsent'],
            [{ accessTokenTtl: 0 }, 'accessTokenTtl must be a positive whole number'],
            [{ refreshTokenTtl: 1.5 }, 'refreshTokenTtl must be a positive whole number'],
            [{ scopes: 'mcp' }, 'scopes must be a list'],
            [{ scopes: [] }, 'scopes must be a list'],
            [{ scopes: ['mcp', 7] }, 'scopes must be a list'],
            [{ scopes: ['mcp', ''] }, 'scopes must be a list'],
            [{ scopes: ['mcp admin'] }, 'scopes must be a list'],
            [{ scopes: ['mcp\n'] }, 'scopes must be a list'],
            [{ scopes: ['"mcp"'] }, 'scopes must be a list'],
            [{ scopes: ['mcp', 'offline_access'] }, "scopes can't include 'offline_access'"]
        ] as const) {
            let message = ''
            try {
                mcpOAuth({ ...baseOptions(), ...override } as MCPOAuthOptions)
            } catch (error: unknown) {
                message = (error as Error).message
            }
            assert(message.includes(expected), `${JSON.stringify(override)}: expected "${expected}", got "${message}"`)
        }
    })

    await test('a publicUrl that ends in a slash gives the same URLs as one that does not', () => {
        const [plain, slashed] = ['', '/'].map(suffix => {
            const options = baseOptions()
            const { publicUrl, authorizationServer } = mcpOAuth({ ...options, publicUrl: options.publicUrl + suffix })
            return JSON.stringify({ publicUrl, authorizationServer })
        })
        assert(slashed === plain, `Expected ${plain}, got ${slashed}`)
    })

    // It learns its resource URL when it is mounted, so a second endpoint would take over the first
    await test('one mcpOAuth() serves one MCP endpoint', () => {
        const auth = mcpOAuth(baseOptions())
        const mount = (path: string) => mountMCP(express(), defineBridge(appEntries), appEntries, { path, auth })
        mount('/one')
        mount('/one/')
        let message = ''
        try {
            mount('/two')
        } catch (error: unknown) {
            message = (error as Error).message
        }
        assert(message.includes('already serves https://api.example.test/one'), `Got "${message}"`)
    })

    await test('memoryStore() expires what is due, keeps the rest, and shares no live object', async () => {
        const store = memoryStore()
        await store.set('kept', { uses: 1 })
        await store.set('due', 'first', 5)
        assert(!(await store.setIfAbsent('due', 'second', 5)), 'Wrote over a live key')

        const copy = (await store.get('kept')) as { uses: number }
        copy.uses = 2
        await later(6, async () => {
            assert((await store.get('due')) === null, 'Read an expired key')
            assert(await store.setIfAbsent('due', 'second', 5), 'An expired key still counts as present')
            // Every 1,000 writes it drops all that has expired
            for (let key = 0; key < 1000; key++) await store.set(`filler-${key}`, key)
        })
        const kept = JSON.stringify(await store.get('kept'))
        assert(kept === '{"uses":1}', `Got ${kept}`)
    })

    // The engine signs ID tokens with RS256 unless a client says otherwise. With no such key it
    // refuses every client, long after startup.
    await test('jwks without a private RS256 key is refused at startup, and one with it registers clients', async () => {
        const jwk = (type: 'rsa' | 'ec', extra: object = {}) => {
            const { privateKey } =
                type === 'rsa'
                    ? generateKeyPairSync('rsa', { modulusLength: 2048 })
                    : generateKeyPairSync('ec', { namedCurve: 'P-256' })
            return { ...privateKey.export({ format: 'jwk' }), ...extra }
        }
        const { d: _d, p: _p, q: _q, dp: _dp, dq: _dq, qi: _qi, ...publicOnly } = jwk('rsa') as Record<string, unknown>

        const refused: [string, unknown][] = [
            ['ES256', { keys: [jwk('ec', { alg: 'ES256' })] }],
            ['RS512', { keys: [jwk('rsa', { alg: 'RS512' })] }],
            ['an encryption key', { keys: [jwk('rsa', { use: 'enc' })] }],
            ['a public key', { keys: [publicOnly] }],
            ['no keys', { keys: [] }],
            ['a bare key', jwk('rsa')]
        ]
        for (const [name, jwks] of refused) {
            let message = 'accepted'
            try {
                mcpOAuth({ ...baseOptions(), jwks: jwks as MCPOAuthOptions['jwks'] })
            } catch (error: unknown) {
                message = (error as Error).message
            }
            assert(message.startsWith('mcpOAuth: jwks needs'), `${name}: ${message}`)
        }

        for (const keys of [[jwk('rsa')], [jwk('ec', { alg: 'ES256' }), jwk('rsa', { alg: 'RS256', use: 'sig' })]]) {
            const keyedApp = await startApp({ jwks: { keys } })
            try {
                await register(keyedApp)
                const published = (await (await fetch(keyedApp.metadata.jwks_uri)).json()).keys
                const signer = keys.at(-1) as { n?: string }
                assert(
                    published.some((key: { n?: string }) => key.n === signer.n),
                    'The engine uses another key'
                )
            } finally {
                keyedApp.close()
            }
        }
    })

    await test('the subject option accepts what its docs describe: nobody signed in, and an async lookup', () => {
        const types = checkTypes(`
            import { MCPOAuthOptions } from '../src/oauth'
            export const nobody: MCPOAuthOptions['subject'] = context => context.userId as string | undefined
            export const noRow: MCPOAuthOptions['subject'] = () => null
            export const lookup: MCPOAuthOptions['subject'] = async context => context.userId as string | undefined
            // @ts-expect-error a number is not an ID the sign-in can carry
            export const wrong: MCPOAuthOptions['subject'] = () => 5
        `)
        assert(types.length === 0, types.join(' | '))
    })

    await test('the metadata follows dcr and cimd', () => {
        const flows = mcpOAuth({ ...baseOptions(), dcr: false, cimd: false })
        const metadata = flows.authorizationServer as Record<string, unknown>
        assert(metadata.issuer === 'https://api.example.test/oauth', `issuer ${metadata.issuer}`)
        assert(!('registration_endpoint' in metadata), 'A registration endpoint with DCR off')
        assert(metadata.client_id_metadata_document_supported === false, 'CIMD advertised while off')
    })

    // '/:label' there would claim every other route the app has
    await test("an MCP endpoint at '/' has no account labels, and leaves the app's routes alone", async () => {
        const port = await freePort()
        const publicUrl = `http://127.0.0.1:${port}`
        const oauth = mcpOAuth({ ...baseOptions(), publicUrl })
        const rootApp = express()
        mountMCP(rootApp, defineBridge(appEntries), appEntries, { path: '/', auth: oauth })
        rootApp.get('/health', (_req, res) => void res.send('ok'))
        const server = rootApp.listen(port, '127.0.0.1')
        await once(server, 'listening')

        try {
            const statusOf = async (path: string) => (await fetch(`${publicUrl}${path}`)).status
            assert((await statusOf('/')) === 401, `The endpoint: ${await statusOf('/')}`)
            assert((await statusOf('/health')) === 200, `/health: ${await statusOf('/health')}`)

            const metadataPath = '/.well-known/oauth-protected-resource'
            assert((await statusOf(metadataPath)) === 200, `Its metadata: ${await statusOf(metadataPath)}`)
            const labelled = await statusOf(`${metadataPath}/work`)
            assert(labelled === 404, `A label's metadata: ${labelled}`)

            // A client signs in for the resource as the metadata spells it
            const { resource } = await (await fetch(`${publicUrl}${metadataPath}`)).json()
            const instance = { publicUrl, mcpUrl: resource, metadata: oauth.authorizationServer } as TestApp
            const opened = authorizeUrl(instance, await register(instance))
            const ended = await new Browser().follow(opened, url => isLoginPage(url) || isRedirectUri(url, CALLBACK))
            assert(isLoginPage(ended), `A sign-in for ${resource} ended at ${ended}`)
        } finally {
            stop(server)
        }
    })

    await test('verifyStaticToken can refuse a key with its own status and message', async () => {
        const refusals: Record<string, Error> = {
            revoked: new BridgeError('This "key" was révoked', 401),
            suspended: new BridgeError('This account is suspended', 403),
            // What a second copy of the package throws
            foreign: Object.assign(new Error('This key expired'), { name: 'BridgeError', status: 401 }),
            misused: new BridgeError('Not a refusal of the key', 409),
            broken: new Error(STORE_ERROR)
        }
        const keyedApp = await startApp({
            verifyStaticToken: async req => {
                const refusal = refusals[String(req.headers['x-api-key'])]
                if (refusal) throw refusal
                return null
            }
        })
        const logged: string[] = []
        const call = (key: string) =>
            quietly(async () => {
                const response = await fetch(keyedApp.mcpUrl, { method: 'POST', headers: { 'x-api-key': key } })
                return { status: response.status, headers: response.headers, body: await response.json() }
            }, logged)

        try {
            const revoked = await call('revoked')
            assert(revoked.status === 401, `Revoked: ${revoked.status} ${JSON.stringify(revoked.body)}`)
            assert(revoked.body.error_description === 'This "key" was révoked', JSON.stringify(revoked.body))
            // Still says where to sign in instead
            const challenge = revoked.headers.get('www-authenticate') ?? ''
            assert(challenge.includes('resource_metadata='), `Challenge: ${challenge}`)

            const foreign = await call('foreign')
            assert(foreign.status === 401 && foreign.body.error_description === 'This key expired', `${foreign.status}`)

            const suspended = await call('suspended')
            assert(suspended.status === 403, `Suspended: ${suspended.status} ${JSON.stringify(suspended.body)}`)
            assert(suspended.body.error_description === 'This account is suspended', JSON.stringify(suspended.body))
            // A challenge would send the client off to ask for more scopes, which can't help
            assert(!suspended.headers.has('www-authenticate'), 'A challenge on a 403 the app chose')
            assert(logged.length === 0, `Logged as errors: ${logged}`)

            for (const key of ['misused', 'broken']) {
                logged.length = 0
                const failed = await call(key)
                assert(failed.status === 500, `${key}: ${failed.status}`)
                assert(!JSON.stringify(failed.body).includes(refusals[key].message), `${key}: the error leaked`)
                assert(logged.join().includes(refusals[key].message), `${key}: not logged`)
            }
        } finally {
            keyedApp.close()
        }
    })

    const app = await startApp()

    try {
        await test('authorization server metadata is served at both well-known paths', async () => {
            for (const path of [
                '/.well-known/oauth-authorization-server/oauth',
                '/.well-known/oauth-authorization-server'
            ]) {
                const response = await fetch(`${app.publicUrl}${path}`)
                const metadata = await response.json()
                assert(response.status === 200, `${path}: ${response.status}`)
                assert(metadata.issuer === app.issuer, `${path}: issuer ${metadata.issuer}`)
                assert(
                    JSON.stringify(metadata.code_challenge_methods_supported) === '["S256"]',
                    `${path}: code_challenge_methods_supported`
                )
                assert(
                    JSON.stringify(metadata.token_endpoint_auth_methods_supported) ===
                        '["none","client_secret_post","client_secret_basic"]',
                    `${path}: token_endpoint_auth_methods_supported`
                )
                assert(metadata.client_id_metadata_document_supported === true, `${path}: CIMD flag`)
                assert(metadata.authorization_response_iss_parameter_supported === true, `${path}: iss flag`)
                assert(
                    JSON.stringify(metadata.scopes_supported) === '["mcp"]',
                    `${path}: scopes_supported ${JSON.stringify(metadata.scopes_supported)}`
                )
                assert(metadata.registration_endpoint === `${app.issuer}/reg`, `${path}: registration_endpoint`)
                assert(metadata.revocation_endpoint?.startsWith(app.issuer), `${path}: revocation_endpoint`)
            }
        })

        // The path-insert form comes first for most clients, and these two are what others fall back to
        await test('the discovery documents under the issuer say the same as the well-known ones', async () => {
            for (const name of ['openid-configuration', 'oauth-authorization-server']) {
                const response = await fetch(`${app.issuer}/.well-known/${name}`)
                assert(response.headers.get('access-control-allow-origin') === '*', `${name}: not readable in a page`)
                const metadata = await response.json()
                assert(isDeepStrictEqual(metadata, app.metadata), `${name}: ${JSON.stringify(metadata)}`)
                // What OpenID Connect Discovery requires on top of RFC 8414
                assert(
                    metadata.subject_types_supported?.join() === 'public' &&
                        metadata.id_token_signing_alg_values_supported?.join() === 'RS256',
                    `${name}: not a valid openid-configuration`
                )
            }
        })

        await test('a client in a web page can read the metadata and register, but not call the authorization endpoint', async () => {
            const origin = 'http://localhost:6274'
            const preflight = (url: string, method: string) =>
                fetch(url, {
                    method: 'OPTIONS',
                    headers: {
                        origin,
                        'access-control-request-method': method,
                        'access-control-request-headers': 'content-type,mcp-protocol-version'
                    }
                })

            for (const [url, method] of [
                [`${app.publicUrl}/.well-known/oauth-authorization-server/oauth`, 'GET'],
                [`${app.publicUrl}/.well-known/oauth-authorization-server`, 'GET'],
                [app.metadata.registration_endpoint, 'POST']
            ]) {
                const { status, headers } = await preflight(url, method)
                const allowed = {
                    origin: headers.get('access-control-allow-origin'),
                    methods: headers.get('access-control-allow-methods') ?? '',
                    headers: headers.get('access-control-allow-headers') ?? ''
                }
                assert(
                    status === 204 &&
                        ['*', origin].includes(allowed.origin ?? '') &&
                        allowed.methods.split(',').includes(method) &&
                        allowed.headers.includes('mcp-protocol-version'),
                    `Preflight for ${method} ${url}: ${status} ${JSON.stringify(allowed)}`
                )
            }

            const metadata = await fetch(`${app.publicUrl}/.well-known/oauth-authorization-server/oauth`)
            assert(metadata.headers.get('access-control-allow-origin') === '*', 'The metadata is not readable')
            const registered = await requestRegistration(app, {})
            assert(registered.status === 201, `Registration: ${registered.status}`)
            assert(registered.headers.get('access-control-allow-origin') === '*', 'The registration is not readable')

            // RFC 9700 section 2.1: the browser only ever navigates there
            const client = (await registered.json()) as Registered
            for (const response of [
                await preflight(app.metadata.authorization_endpoint, 'GET'),
                await fetch(authorizeUrl(app, client), { redirect: 'manual', headers: { origin } })
            ])
                assert(!response.headers.has('access-control-allow-origin'), 'CORS on the authorization endpoint')
        })

        // Such as MCP Inspector in direct mode. An app scheme's origin is 'null', as is a sandboxed page's.
        await test('a page may call the token endpoint only for a public client, from the origin of its redirect', async () => {
            const pageOrigin = 'http://localhost:6274'
            const inPage = await register(app, { redirect_uris: [`${pageOrigin}/oauth/callback`] })
            const appScheme = await register(app, { redirect_uris: ['com.example.app:/callback'] })
            const withSecret = await register(app, {
                redirect_uris: [`${pageOrigin}/oauth/callback`],
                token_endpoint_auth_method: 'client_secret_post'
            })

            // A code that was never issued: past the origin check, the engine answers invalid_grant
            const fromPage = async (client: Registered, origin: string) => {
                const { body, headers } = await tokenRequest(
                    app,
                    {
                        grant_type: 'authorization_code',
                        code: 'never-issued',
                        redirect_uri: client.redirect_uris[0],
                        code_verifier: pkce().verifier,
                        client_id: client.client_id,
                        ...(client.client_secret && { client_secret: client.client_secret })
                    },
                    { origin }
                )
                return `${body.error} ${headers.get('access-control-allow-origin')}`
            }

            const cases: [string, Registered, string, string][] = [
                ['a public client from its redirect origin', inPage, pageOrigin, `invalid_grant ${pageOrigin}`],
                ['a public client from another origin', inPage, 'https://other.example.test', 'invalid_request null'],
                ['an app-scheme client from a sandboxed page', appScheme, 'null', 'invalid_request null'],
                ['a client with a secret, from its redirect origin', withSecret, pageOrigin, 'invalid_request null']
            ]
            for (const [what, client, origin, expected] of cases) {
                const answer = await fromPage(client, origin)
                assert(answer === expected, `${what}: got ${answer}, expected ${expected}`)
            }
        })

        await test('full flow with the MCP client: 401 → metadata → DCR → sign-in → tools/call → refresh → revoke → 401', async () => {
            const unauthenticated = await fetch(app.mcpUrl, {
                method: 'POST',
                headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
                body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
            })
            const challenge = unauthenticated.headers.get('www-authenticate') || ''
            assert(unauthenticated.status === 401, `Expected 401, got ${unauthenticated.status}`)
            const metadataUrl = challenge.match(/resource_metadata="([^"]+)"/)?.[1]
            const resourceMetadata = await (await fetch(metadataUrl!)).json()
            assert(
                JSON.stringify(resourceMetadata.authorization_servers) === JSON.stringify([app.issuer]),
                `authorization_servers: ${JSON.stringify(resourceMetadata.authorization_servers)}`
            )

            const oauthRequests: string[] = []
            const provider = new TestOAuthProvider(app, new Browser(), 'alice')
            const whoamiResult = await sdkSignIn(app, provider, oauthRequests)
            assert(whoamiResult?.subject === 'alice', `Signed in as ${JSON.stringify(whoamiResult)}`)
            assert(
                oauthRequests.some(line => line.startsWith('POST /oauth/reg')),
                `No DCR: ${oauthRequests.join(' | ')}`
            )
            const tokenCall = oauthRequests.find(line => line.startsWith('POST /oauth/token'))
            assert(
                tokenCall?.includes(`resource=${encodeURIComponent(app.mcpUrl)}`),
                `The token request carried no resource: ${tokenCall}`
            )
            assert(provider.callbackParams?.get('iss') === app.issuer, 'No iss on the callback')

            const clientId = provider.storedClient.client_id
            const client = { client_id: clientId } as Registered
            const refreshed = await refresh(app, client, provider.storedTokens.refresh_token, app.mcpUrl)
            assert(refreshed.status === 200, `Refresh failed: ${JSON.stringify(refreshed.body)}`)
            assert(
                refreshed.body.refresh_token && refreshed.body.refresh_token !== provider.storedTokens.refresh_token,
                'The refresh token did not rotate'
            )
            const afterRefresh = await whoami(app.mcpUrl, refreshed.body.access_token)
            assert(afterRefresh.status === 200, `The refreshed token failed: ${afterRefresh.status}`)
            assert(afterRefresh.auth?.via === 'oauth' && afterRefresh.auth?.clientId === clientId, 'Wrong identity')

            await revoke(app, clientId, refreshed.body.refresh_token)
            const afterRevoke = await whoami(app.mcpUrl, refreshed.body.access_token)
            assert(afterRevoke.status === 401, `Expected 401 after revocation, got ${afterRevoke.status}`)
        })

        await test('malformed client metadata gets a 400 from registration, never a 500', async () => {
            const wrong: string[] = []
            for (const [field, value] of MALFORMED_METADATA) {
                const response = await fetch(app.metadata.registration_endpoint, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({
                        redirect_uris: [CALLBACK],
                        token_endpoint_auth_method: 'none',
                        [field]: value
                    })
                })
                const body = await response.json()
                const expected = field === 'redirect_uris' ? 'invalid_redirect_uri' : 'invalid_client_metadata'
                if (response.status !== 400 || body.error !== expected || !body.error_description?.includes(field))
                    wrong.push(`${field}=${JSON.stringify(value)}: ${response.status} ${JSON.stringify(body)}`)
            }
            assert(wrong.length === 0, wrong.join(' | '))
        })

        // The engine only offers 'public', but works out a pairwise client's sector before it checks
        // any types, so a malformed field used to crash it there
        await test('malformed metadata from a pairwise client gets a 400 too', async () => {
            const wrong: string[] = []
            for (const redirect_uris of [['not a url'], [7], [CALLBACK]]) {
                const response = await fetch(app.metadata.registration_endpoint, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ redirect_uris, subject_type: 'pairwise' })
                })
                const body = await response.json()
                if (response.status !== 400 || body.error !== 'invalid_client_metadata')
                    wrong.push(`${JSON.stringify(redirect_uris)}: ${response.status} ${JSON.stringify(body)}`)
            }
            assert(wrong.length === 0, wrong.join(' | '))
        })

        await test('no dev login: a POST to /oauth/interaction/x with a login field signs nobody in', async () => {
            const browser = new Browser()
            const response = await browser.request(new URL(`${app.issuer}/interaction/x`), {
                method: 'POST',
                headers: { 'content-type': 'application/x-www-form-urlencoded' },
                body: 'prompt=login&login=alice&password=x'
            })
            const cookies = response.headers.getSetCookie().join(' ')
            assert(response.status === 404, `Expected 404, got ${response.status}`)
            assert(!cookies.includes('_session'), `A session was started: ${cookies}`)

            // A real sign-in's interaction URL goes to the app's page, never to a built-in form
            const client = await register(app)
            const atLogin = await new Browser().follow(authorizeUrl(app, client), isLoginPage)
            assert(atLogin.href.startsWith(`${LOGIN_URL}?request=`), `Ended at ${atLogin.href}`)
        })

        await test('the engine signs with its own key, never the development keystore', async () => {
            const devKeystore = readFileSync(require.resolve('oidc-provider/lib/consts/dev_keystore.js'), 'utf8')
            const { keys } = await (await fetch(app.metadata.jwks_uri)).json()
            assert(keys.length > 0, 'No signing keys published')
            for (const key of keys) assert(!devKeystore.includes(key.n), `Key ${key.kid} is a development key`)
        })

        await test('oauth.decide with no app session → 401', async () => {
            const client = await register(app)
            const atLogin = await new Browser().follow(authorizeUrl(app, client), isLoginPage)
            const requestId = atLogin.searchParams.get('request')

            const refused = await bridgeCall(app, 'oauth.decide', { requestId, approve: true })
            assert(refused.status === 401, `Expected 401, got ${refused.status} ${JSON.stringify(refused.body)}`)

            // Refusing an anonymous caller must not spend the request
            const allowed = await bridgeCall(app, 'oauth.decide', { requestId, approve: true }, 'alice')
            assert(allowed.status === 200, `The request was spent: ${allowed.status}`)
        })

        // Anything else would sign several people in as the same account
        await test('only a non-empty string from subject signs a user in', async () => {
            const subjects: Record<string, () => unknown> = {
                'a throw': () => {
                    throw new TypeError("Cannot read properties of undefined (reading 'id')")
                },
                'a number': () => 42,
                'an empty string': () => '',
                'an object': () => ({ id: 'alice' })
            }
            const subjectApp = await startApp({
                subject: context => (subjects[context.userId]?.() ?? context.userId) as string
            })
            try {
                const opened = authorizeUrl(subjectApp, await register(subjectApp))
                const requestId = (await new Browser().follow(opened, isLoginPage)).searchParams.get('request')
                for (const name of Object.keys(subjects)) {
                    const { status } = await bridgeCall(subjectApp, 'oauth.decide', { requestId, approve: true }, name)
                    assert(status === 401, `${name}: expected 401, got ${status}`)
                }
                const alice = await bridgeCall(subjectApp, 'oauth.decide', { requestId, approve: true }, 'alice')
                assert(alice.status === 200, `The request was spent: ${alice.status}`)
            } finally {
                subjectApp.close()
            }
        })

        await test('a sign-in request can be answered for 10 minutes, and an unknown one is a 404', async () => {
            const client = await register(app)
            const statusesFor = async (requestId: string | null) => [
                (await bridgeCall(app, 'oauth.request', { requestId }, 'alice')).status,
                (await bridgeCall(app, 'oauth.decide', { requestId, approve: true }, 'alice')).status
            ]
            for (const [minutes, expected] of [
                [9, '200,200'],
                [11, '404,404']
            ] as const) {
                const atLogin = await new Browser().follow(authorizeUrl(app, client), isLoginPage)
                const statuses = await later(minutes * 60, () => statusesFor(atLogin.searchParams.get('request')))
                assert(statuses.join() === expected, `After ${minutes} minutes: ${statuses}`)
            }
            const unknown = await statusesFor('unknown')
            assert(unknown.join() === '404,404', `An unknown request: ${unknown}`)
        })

        await test('PKCE: plain and a missing challenge are refused, and the error redirect carries iss', async () => {
            const client = await register(app)
            const browser = new Browser()
            const neverLogin = async () => {
                throw new Error('Reached the login page')
            }

            const plain = await browser.authorize(
                authorizeUrl(app, client, { challenge: 'a'.repeat(43), method: 'plain' }),
                CALLBACK,
                neverLogin
            )
            assert(plain.get('error') === 'invalid_request', `plain: ${plain}`)
            assert(plain.get('iss') === app.issuer, `No iss on the error redirect: ${plain}`)

            const missing = await browser.authorize(
                authorizeUrl(app, client, { challenge: null }),
                CALLBACK,
                neverLogin
            )
            assert(missing.get('error') === 'invalid_request', `missing: ${missing}`)
            assert(missing.get('iss') === app.issuer, `No iss on the error redirect: ${missing}`)

            // The engine's default only forces PKCE on public clients; here every client needs it
            const confidential = await register(app, { token_endpoint_auth_method: 'client_secret_post' })
            const withSecret = await browser.authorize(
                authorizeUrl(app, confidential, { challenge: null }),
                CALLBACK,
                neverLogin
            )
            assert(withSecret.get('error') === 'invalid_request', `confidential client: ${withSecret}`)
        })

        await test('a redirect URI that was not registered is refused', async () => {
            const client = await register(app)
            let stopped: BrowserStopped | undefined
            try {
                await new Browser().follow(
                    authorizeUrl(app, client, { redirectUri: 'https://evil.example.test/callback' }),
                    url => isLoginPage(url) || url.hostname === 'evil.example.test'
                )
            } catch (error: unknown) {
                if (error instanceof BrowserStopped) stopped = error
            }
            assert(stopped?.status === 400, `Expected a 400 error page, got ${stopped?.status}`)
            assert(stopped?.body.includes('redirect_uri'), 'The error page does not name redirect_uri')
        })

        // Anyone can register a website. Were errors sent on to it, a link on the API's own domain would
        // lead there (RFC 9700 section 4.11.2). The engine reads its flag for this after it has told its
        // listeners about the error, which its docs don't promise. The page is the library's own: the
        // engine's loads a font from Google, and the first one logs a notice that no option turns off.
        await test('a wrong authorization request ends on an error page, unless it came from an app on localhost', async () => {
            const WEBSITE = 'https://client.example.test/callback'
            // Each with the error the engine names
            const wrongRequests: [Record<string, string | null>, string][] = [
                [{ prompt: 'none' }, 'login_required'],
                [{ prompt: 'none', response_mode: 'form_post' }, 'login_required'],
                [{ prompt: 'none', response_mode: 'fragment' }, 'login_required'],
                [{ prompt: 'none', redirect_uri: null }, 'login_required'],
                [{ code_challenge: null }, 'invalid_request'],
                [{ resource: 'https://other.example.test/' }, 'invalid_target'],
                [{ response_type: 'token' }, 'unsupported_response_type'],
                [{ scope: '"' }, 'invalid_scope']
            ]
            const open = async (redirectUri: string, changes: Record<string, string | null>) => {
                const client = await register(app, { redirect_uris: [redirectUri] })
                const url = authorizeUrl(app, client, { redirectUri })
                for (const [name, value] of Object.entries(changes))
                    if (value === null) url.searchParams.delete(name)
                    else url.searchParams.set(name, value)

                const response = await fetch(url, { redirect: 'manual' })
                const location = response.headers.get('location')
                const type = response.headers.get('content-type')
                return { status: response.status, location, type, page: await response.text() }
            }

            // As an app with every log off runs: the page must log nothing either
            const appLogs = { ...config.logs }
            Object.assign(config.logs, { error: false, argsOnError: false, contextOnError: false })
            const logStart = processLog.length
            try {
                for (const redirectUri of [WEBSITE, 'com.example.app:/callback'])
                    for (const [changes, error] of wrongRequests) {
                        const { status, location, type, page } = await open(redirectUri, changes)
                        const what = `${redirectUri} ${JSON.stringify(changes)}`
                        assert(status === 400 && !location, `${what}: ${status} to ${location}`)
                        assert(page.includes(error), `${what}: the page does not name ${error}: ${page}`)
                        assert(type?.startsWith('text/plain;'), `${what}: a page of ${type}`)
                        assert(!page.includes('fonts.googleapis.com'), `${what}: the page loads a font from Google`)
                        assert(!page.includes(redirectUri), `${what}: the page leads on to the client`)
                    }

                // A form on a web page that posts to another endpoint gets the same page
                const formPost = await fetch(app.metadata.token_endpoint, {
                    method: 'POST',
                    headers: { accept: 'text/html' }
                })
                const formType = formPost.headers.get('content-type')
                const formPage = await formPost.text()
                assert(
                    formPost.status === 400 &&
                        formType?.startsWith('text/plain;') &&
                        formPage.includes('invalid_request'),
                    `A form posted to the token endpoint: ${formPost.status} ${formType}`
                )
            } finally {
                Object.assign(config.logs, appLogs)
            }
            const loggedHere = processLog.slice(logStart)
            assert(loggedHere.length === 0, `With every log off, the error pages logged: ${loggedHere.join(' | ')}`)
            // The engine prints its notice once per process, so an earlier test may have shown its page first
            const notice = processLog.find(line => line.includes('renderError'))
            assert(!notice, `The engine logged: ${notice}`)

            for (const changes of [{ prompt: 'none' }, { resource: 'https://other.example.test/' }]) {
                const { status, location } = await open(CALLBACK, changes)
                assert(
                    status === 303 && location?.startsWith(`${CALLBACK}?error=`),
                    `On localhost, ${JSON.stringify(changes)}: ${status} to ${location}`
                )
            }

            // Here the user has seen the app's own page and answered
            const denied = await new Browser().authorize(
                authorizeUrl(app, await register(app, { redirect_uris: [WEBSITE] }), { redirectUri: WEBSITE }),
                WEBSITE,
                requestId => answerAs(app, requestId, 'alice', false)
            )
            assert(denied.get('error') === 'access_denied', `After a refusal: ${denied}`)
        })

        await test('a loopback client is accepted on another port, and gets a refresh token without offline_access', async () => {
            for (const host of ['127.0.0.1', '[::1]', 'localhost']) {
                const client = await register(app, { redirect_uris: [`http://${host}:1111/callback`] })
                assert(client.application_type === 'native', `${host}: application_type ${client.application_type}`)
                assert(client.grant_types.includes('refresh_token'), `${host}: grant_types ${client.grant_types}`)

                const signedIn = await signIn(app, new Browser(), client, 'alice', {
                    redirectUri: `http://${host}:2222/callback`,
                    scope: 'mcp'
                })
                assert(signedIn.params.get('iss') === app.issuer, `${host}: no iss on the redirect ${signedIn.params}`)

                const tokens = await exchangeCode(app, client, signedIn)
                assert(tokens.status === 200, `${host}: token request failed: ${JSON.stringify(tokens.body)}`)
                assert(tokens.body.refresh_token, `${host}: no refresh token without offline_access`)
                assert(tokens.body.scope === 'mcp', `${host}: scope ${tokens.body.scope}`)
            }
        })

        const CURSOR_APP = 'cursor://anysphere.cursor-mcp/oauth/callback'
        const CURSOR_WEB = 'https://www.cursor.com/agents/mcp/oauth/callback'
        const CURSOR_LOOPBACK = 'http://localhost:8787/callback'

        await test('Cursor registers its app, web and loopback redirects together, and signs in through each', async () => {
            // As Cursor sends it: no application_type
            const client = await register(app, {
                client_name: 'Cursor',
                redirect_uris: [CURSOR_APP, CURSOR_WEB, CURSOR_LOOPBACK]
            })

            const pages: [string, Pick<RequestDetails, 'redirectHost' | 'redirectScheme' | 'localhostRedirect'>][] = [
                [CURSOR_APP, { redirectHost: null, redirectScheme: 'cursor', localhostRedirect: false }],
                [CURSOR_WEB, { redirectHost: 'www.cursor.com', redirectScheme: null, localhostRedirect: false }],
                // Another port than the registered one: the app takes whichever is free
                [
                    'http://localhost:18787/callback',
                    { redirectHost: 'localhost:18787', redirectScheme: null, localhostRedirect: true }
                ]
            ]
            for (const [redirectUri, expected] of pages) {
                shownRequests.length = 0
                const signedIn = await signIn(app, new Browser(), client, 'alice', { redirectUri })
                const tokens = await exchangeCode(app, client, signedIn)
                assert(tokens.status === 200, `${redirectUri}: ${JSON.stringify(tokens.body)}`)

                // The page has to say where this sign-in goes, not where the client could also go
                const { redirectHost, redirectScheme, localhostRedirect } = shownRequests[0]
                const shown = JSON.stringify({ redirectHost, redirectScheme, localhostRedirect })
                assert(shown === JSON.stringify(expected), `${redirectUri}: the page was told ${shown}`)
            }
        })

        await test('an app scheme is accepted with a period in it, or as one of the two known apps', async () => {
            for (const redirectUri of [
                CURSOR_APP,
                'claude://claude.ai/mcp-auth-callback/sdk',
                'com.example.app:/oauth2redirect'
            ])
                for (const application_type of [undefined, 'web', 'native']) {
                    const client = await register(app, { redirect_uris: [redirectUri], application_type })
                    const signedIn = await signIn(app, new Browser(), client, 'alice', { redirectUri })
                    assert(signedIn.code, `${redirectUri} as ${application_type}: no code`)
                }
        })

        await test('every other redirect is refused, whatever application_type says', async () => {
            const wrong: string[] = []
            for (const redirectUri of REFUSED_REDIRECTS)
                for (const application_type of [undefined, 'web', 'native']) {
                    const response = await requestRegistration(app, {
                        // Next to one that is fine, which must not let it through
                        redirect_uris: [CALLBACK, redirectUri],
                        application_type
                    })
                    const body = await response.json()
                    if (response.status !== 400 || body.error !== 'invalid_redirect_uri')
                        wrong.push(`${redirectUri} as ${application_type}: ${response.status}`)
                }
            assert(wrong.length === 0, wrong.join(' | '))
        })

        // Registration is open and a client row never expires, so each one has to stay small
        await test('a registration stores one row, and an oversized one stores nothing', async () => {
            const rowsFor = async (metadata: Record<string, unknown>) => {
                app.store.calls.length = 0
                const response = await requestRegistration(app, metadata)
                const rows = app.store.calls.filter(call => call.operation !== 'get').map(call => call.key)
                return { status: response.status, body: await response.json(), rows }
            }

            const normal = await rowsFor({})
            assert(normal.status === 201, `Registration: ${normal.status}`)
            assert(
                normal.rows.join() === `oauth:Client:${normal.body.client_id}`,
                `One registration wrote ${normal.rows}`
            )

            // The second one is under 2,000 characters, but each takes three bytes
            for (const client_name of ['x'.repeat(50_000), '\u754c'.repeat(1900)]) {
                const oversized = await rowsFor({ client_name })
                assert(
                    oversized.status === 400 && oversized.body.error === 'invalid_client_metadata',
                    `A long name: ${oversized.status} ${JSON.stringify(oversized.body).slice(0, 200)}`
                )
                assert(oversized.rows.length === 0, `A refused registration wrote ${oversized.rows}`)
            }
        })

        // The row holds more than the client sent. Were it measured again when it is read, a client
        // just under the limit would register and then be unknown.
        await test('a client just under the size limit can sign in', async () => {
            let client: Registered | undefined
            let length = 5120
            while (!client) {
                length -= 5
                const response = await requestRegistration(app, { client_name: 'x'.repeat(length) })
                if (response.status === 201) client = (await response.json()) as Registered
            }
            assert(length > 4000, `The longest name that fits has ${length} characters`)
            assert((await signIn(app, new Browser(), client, 'alice')).code, 'No code')
        })

        // claude.ai asks for jwt-bearer too, and RFC 7591 section 2 lets a server grant less
        await test('a grant type this server lacks is dropped, not refused', async () => {
            const client = await register(app, {
                grant_types: ['authorization_code', 'refresh_token', 'urn:ietf:params:oauth:grant-type:jwt-bearer']
            })
            assert(
                JSON.stringify(client.grant_types) === '["authorization_code","refresh_token"]',
                `Registered with ${client.grant_types}`
            )
            assert((await signIn(app, new Browser(), client, 'alice')).code, 'No code')

            // Without the code grant there is nothing this server can give the client
            const other = await requestRegistration(app, { grant_types: ['client_credentials'] })
            assert(other.status === 400, `client_credentials alone: ${other.status}`)
        })

        await test('only the code flow and the listed ways to authenticate can be registered', async () => {
            for (const metadata of [
                { response_types: ['id_token'], grant_types: ['implicit'] },
                { response_types: ['code id_token'], grant_types: ['authorization_code', 'implicit'] },
                { token_endpoint_auth_method: 'client_secret_jwt' },
                { token_endpoint_auth_method: 'private_key_jwt', jwks: { keys: [] } }
            ]) {
                const response = await requestRegistration(app, {
                    redirect_uris: ['https://client.example.test/callback'],
                    ...metadata
                })
                const { error } = await response.json()
                assert(
                    response.status === 400 && error === 'invalid_client_metadata',
                    `${JSON.stringify(metadata)}: ${response.status} ${error}`
                )
            }
        })

        await test('a client with a secret signs in and refreshes with it, and gets a new refresh token', async () => {
            for (const method of ['client_secret_post', 'client_secret_basic']) {
                const client = await register(app, { token_endpoint_auth_method: method })
                const signedIn = await signIn(app, new Browser(), client, 'alice')
                const request = (form: Record<string, string>, secret = client.client_secret!) =>
                    method === 'client_secret_post'
                        ? tokenRequest(app, { ...form, client_id: client.client_id, client_secret: secret })
                        : tokenRequest(app, form, {
                              authorization: `Basic ${Buffer.from(`${client.client_id}:${secret}`).toString('base64')}`
                          })

                const tokens = await request({
                    grant_type: 'authorization_code',
                    code: signedIn.code,
                    redirect_uri: CALLBACK,
                    code_verifier: signedIn.verifier
                })
                assert(tokens.status === 200, `${method}: ${JSON.stringify(tokens.body)}`)

                const refreshForm = { grant_type: 'refresh_token', refresh_token: tokens.body.refresh_token }
                const wrongSecret = await request(refreshForm, 'guess')
                assert(wrongSecret.status === 401, `${method}: a wrong secret got ${wrongSecret.status}`)
                const refreshed = await request(refreshForm)
                assert(refreshed.status === 200, `${method}: refresh got ${JSON.stringify(refreshed.body)}`)
                // The engine's default keeps a confidential client's refresh token the same for good
                assert(refreshed.body.refresh_token !== tokens.body.refresh_token, `${method}: no rotation`)
            }
        })

        await test('a client that names no resource signs in for the plain MCP URL', async () => {
            const client = await register(app)
            const { verifier, challenge } = pkce()
            const params = await new Browser().authorize(
                authorizeUrl(app, client, { resource: null, challenge }),
                CALLBACK,
                requestId => answerAs(app, requestId, 'alice')
            )
            const tokens = await tokenRequest(app, {
                grant_type: 'authorization_code',
                code: params.get('code')!,
                redirect_uri: CALLBACK,
                code_verifier: verifier,
                client_id: client.client_id
            })
            assert(tokens.status === 200, `Token request failed: ${JSON.stringify(tokens.body)}`)
            const { status, auth } = await whoami(app.mcpUrl, tokens.body.access_token)
            assert(status === 200 && auth?.resource === app.mcpUrl, `${status} for ${auth?.resource}`)
        })

        await test('a client that leaves out scope gets the configured scopes, and the page shows them', async () => {
            const client = await register(app)
            shownRequests.length = 0
            const signedIn = await signIn(app, new Browser(), client, 'alice', { scope: null })
            assert(JSON.stringify(shownRequests[0]?.scopes) === '["mcp"]', `Shown ${shownRequests[0]?.scopes}`)

            const tokens = await exchangeCode(app, client, signedIn)
            assert(tokens.body.scope === 'mcp', `Token: ${tokens.status} ${JSON.stringify(tokens.body)}`)
            const refreshed = await refresh(app, client, tokens.body.refresh_token)
            assert(refreshed.body.scope === 'mcp', `Refresh: ${refreshed.status} ${JSON.stringify(refreshed.body)}`)
            assert((await whoami(app.mcpUrl, refreshed.body.access_token)).status === 200, 'The token was refused')
        })

        await test('a client that asks for none of the configured scopes still gets a token that works', async () => {
            const client = await register(app)
            for (const [scope, prompt, shown] of [
                ['openid', undefined, 'openid mcp'],
                ['admin', undefined, 'mcp'],
                ['', undefined, 'mcp'],
                ['offline_access', undefined, 'mcp'],
                ['offline_access', 'consent', 'offline_access mcp']
            ] as const) {
                shownRequests.length = 0
                const signedIn = await signIn(app, new Browser(), client, 'alice', { scope, prompt })
                assert(shownRequests[0]?.scopes.join(' ') === shown, `${scope}: shown ${shownRequests[0]?.scopes}`)

                const tokens = await exchangeCode(app, client, signedIn)
                const access = await whoami(app.mcpUrl, tokens.body.access_token)
                assert(access.status === 200, `${scope}: ${access.status} with scope ${tokens.body.scope}`)
            }
        })

        await test('offline_access is accepted, though no longer listed', async () => {
            const client = await register(app, { scope: 'mcp offline_access' })
            for (const prompt of [undefined, 'consent']) {
                const signedIn = await signIn(app, new Browser(), client, 'alice', {
                    scope: 'mcp offline_access',
                    prompt
                })
                const tokens = await exchangeCode(app, client, signedIn)
                assert(tokens.body.refresh_token, `prompt ${prompt}: ${JSON.stringify(tokens.body)}`)
                assert((await whoami(app.mcpUrl, tokens.body.access_token)).status === 200, `prompt ${prompt}: refused`)
            }
        })

        // Some clients keep what they asked for, not what they were granted, and send it on every refresh
        await test('a client that repeats the scopes of its sign-in on a refresh gets a token that works', async () => {
            const client = await register(app)
            for (const [scope, prompt] of [
                ['mcp'],
                ['openid'],
                ['openid mcp'],
                ['admin'],
                ['admin mcp'],
                ['offline_access'],
                ['offline_access mcp'],
                ['offline_access mcp', 'consent']
            ]) {
                const signedIn = await signIn(app, new Browser(), client, 'alice', { scope, prompt })
                let tokens = await exchangeCode(app, client, signedIn)
                for (const turn of ['first', 'second']) {
                    tokens = await refresh(app, client, tokens.body.refresh_token, app.mcpUrl, scope)
                    const { status } = await whoami(app.mcpUrl, tokens.body.access_token)
                    assert(status === 200, `${scope}, ${turn} refresh: ${status} with ${JSON.stringify(tokens.body)}`)
                }
            }
        })

        // The endpoint wants every configured scope, so a token with fewer would open nothing
        await test('every sign-in gets every configured scope, whatever the client asks for', async () => {
            const scopedApp = await startApp({ scopes: ['read', 'write'] })
            try {
                const client = await register(scopedApp)
                for (const [scope, expected] of [
                    [null, 'read write'],
                    ['read', 'read write'],
                    ['write', 'write read'],
                    ['read write', 'read write'],
                    ['admin write', 'write read']
                ] as const) {
                    shownRequests.length = 0
                    const signedIn = await signIn(scopedApp, new Browser(), client, 'alice', { scope })
                    const shown = shownRequests[0]?.scopes.join(' ')
                    assert(shown === expected, `Asked for ${scope}, shown ${shown}`)

                    // Also when it keeps asking for fewer, or for one that nobody knows
                    let tokens = await exchangeCode(scopedApp, client, signedIn)
                    for (const asked of [undefined, 'read', 'write admin', undefined]) {
                        assert(tokens.body.scope === expected, `Asked for ${scope}, got ${JSON.stringify(tokens.body)}`)
                        const { status } = await whoami(scopedApp.mcpUrl, tokens.body.access_token)
                        assert(status === 200, `Asked for ${scope}, and the endpoint answered ${status}`)
                        tokens = await refresh(scopedApp, client, tokens.body.refresh_token, undefined, asked)
                    }
                }
            } finally {
                scopedApp.close()
            }
        })

        await test('a deploy keeps everyone signed in, unless it adds a scope', async () => {
            let running = await startApp({ scopes: ['mcp', 'orders'] })
            try {
                const client = await register(running)
                let tokens = await exchangeCode(
                    running,
                    client,
                    await signIn(running, new Browser(), client, 'alice', { scope: 'mcp' })
                )

                for (const [what, scopes, oldAccess] of [
                    ['nothing changed', ['mcp', 'orders'], 200],
                    ['another order', ['orders', 'mcp'], 200],
                    ['one removed', ['mcp'], 200],
                    // An access token from in between lacks it, and a refresh puts that right
                    ['that one back again', ['mcp', 'orders'], 403]
                ] as const) {
                    running = await redeploy(running, [...scopes])
                    const old = await whoami(running.mcpUrl, tokens.body.access_token)
                    assert(old.status === oldAccess, `${what}: the old access token got a ${old.status}`)

                    // Several calls at once refresh with the same token, and each reads it before any is done
                    running.store.latencyMs = 50
                    const refreshed = await Promise.all(
                        ['mcp', undefined, 'mcp orders'].map(scope =>
                            refresh(running, client, tokens.body.refresh_token, running.mcpUrl, scope)
                        )
                    )
                    running.store.latencyMs = 0
                    for (const { status, body } of refreshed) {
                        assert(status === 200, `${what}: the refresh failed: ${JSON.stringify(body)}`)
                        const access = await whoami(running.mcpUrl, body.access_token)
                        assert(access.status === 200, `${what}: the new token got a ${access.status}`)
                        const next = await refresh(running, client, body.refresh_token)
                        assert(next.status === 200, `${what}: the next refresh failed: ${JSON.stringify(next.body)}`)
                        tokens = next
                    }
                }

                // The endpoint refuses the old tokens. Were they renewed as they are, the client would
                // come back with one like it forever, and never ask the user.
                running = await redeploy(running, ['mcp', 'orders', 'files'])
                const refused = await whoami(running.mcpUrl, tokens.body.access_token)
                assert(refused.status === 403, `The old access token: ${refused.status}`)
                const renewed = await refresh(running, client, tokens.body.refresh_token)
                assert(renewed.body.error === 'invalid_grant', `The old refresh token: ${JSON.stringify(renewed.body)}`)

                const again = await exchangeCode(
                    running,
                    client,
                    await signIn(running, new Browser(), client, 'alice', { scope: 'mcp' })
                )
                const access = await whoami(running.mcpUrl, again.body.access_token)
                assert(access.status === 200, `After a new sign-in: ${access.status} with ${again.body.scope}`)
            } finally {
                running.close()
            }
        })

        await test('a sign-in refused over a new scope can be revoked, and works again if that scope goes', async () => {
            let running = await startApp()
            try {
                const client = await register(running)
                const [alice, bob] = [
                    await exchangeCode(running, client, await signIn(running, new Browser(), client, 'alice')),
                    await exchangeCode(running, client, await signIn(running, new Browser(), client, 'bob'))
                ]

                running = await redeploy(running, ['mcp', 'orders'])
                for (const { body } of [alice, bob]) {
                    const refused = await refresh(running, client, body.refresh_token)
                    assert(refused.body.error === 'invalid_grant', `With a new scope: ${JSON.stringify(refused.body)}`)
                }
                await revoke(running, client.client_id, alice.body.refresh_token)

                running = await redeploy(running, ['mcp'])
                const revoked = await refresh(running, client, alice.body.refresh_token)
                assert(revoked.body.error === 'invalid_grant', `Revoked: ${JSON.stringify(revoked.body)}`)
                const closed = await whoami(running.mcpUrl, alice.body.access_token)
                assert(closed.status === 401, `Revoked, and its access token got a ${closed.status}`)

                const kept = await refresh(running, client, bob.body.refresh_token)
                assert(kept.status === 200, `Not revoked: ${JSON.stringify(kept.body)}`)
            } finally {
                running.close()
            }
        })

        await test('the page shows only the scopes that will be granted', async () => {
            const client = await register(app)
            shownRequests.length = 0
            const signedIn = await signIn(app, new Browser(), client, 'alice', { scope: 'mcp admin' })
            const tokens = await exchangeCode(app, client, signedIn)

            assert(JSON.stringify(shownRequests[0]?.scopes) === '["mcp"]', `Shown ${shownRequests[0]?.scopes}`)
            assert(tokens.body.scope === 'mcp', `Granted ${tokens.body.scope}`)
        })

        await test('a wrong resource → invalid_target', async () => {
            const client = await register(app)
            for (const resource of [
                'https://evil.example.test/mcp',
                `${app.mcpUrl}/Not_A_Label`,
                `${app.mcpUrl}2work`,
                `${app.publicUrl}/bridge`
            ]) {
                const params = await new Browser().authorize(
                    authorizeUrl(app, client, { resource }),
                    CALLBACK,
                    async () => {
                        throw new Error(`${resource} reached the login page`)
                    }
                )
                assert(params.get('error') === 'invalid_target', `${resource}: ${params}`)
            }
        })

        await test('one sign-in covers one resource: a second one → invalid_target, and no token for either', async () => {
            const client = await register(app)
            const workUrl = `${app.mcpUrl}/work`
            const { verifier, challenge } = pkce()
            const url = authorizeUrl(app, client, { challenge })
            url.searchParams.append('resource', workUrl)
            assert(url.searchParams.getAll('resource').length === 2, 'The request names one resource')

            // Approves if the page is ever reached, so a failure shows what the tokens would open
            const params = await new Browser().authorize(url, CALLBACK, requestId => answerAs(app, requestId, 'alice'))
            const opened: string[] = []
            for (const resource of params.get('code') ? [app.mcpUrl, workUrl] : []) {
                const signedIn = { code: params.get('code')!, verifier, redirectUri: CALLBACK, resource, params }
                const tokens = await exchangeCode(app, client, signedIn)
                if (tokens.status === 200) opened.push(resource)
            }
            assert(opened.length === 0, `Got a token for ${opened}`)
            assert(params.get('error') === 'invalid_target', `Got ${params}`)
        })

        await test('a code is refused the second time', async () => {
            const client = await register(app)
            const signedIn = await signIn(app, new Browser(), client, 'alice')

            const first = await exchangeCode(app, client, signedIn)
            const second = await exchangeCode(app, client, signedIn)
            assert(first.status === 200, `First exchange failed: ${JSON.stringify(first.body)}`)
            assert(second.body.error === 'invalid_grant', `Replay was not refused: ${JSON.stringify(second.body)}`)

            // A replayed code revokes what it minted
            const afterReplay = await whoami(app.mcpUrl, first.body.access_token)
            assert(afterReplay.status === 401, `Expected 401 after a replay, got ${afterReplay.status}`)
        })

        await test('two token requests racing on one code: exactly one wins, through setIfAbsent', async () => {
            const client = await register(app)
            const signedIn = await signIn(app, new Browser(), client, 'alice')

            // Both requests read the code before either marks it used
            app.store.latencyMs = 50
            const results = await Promise.all([
                exchangeCode(app, client, signedIn),
                exchangeCode(app, client, signedIn)
            ])
            app.store.latencyMs = 0

            const winners = results.filter(result => result.status === 200)
            const losers = results.filter(result => result.body.error === 'invalid_grant')
            assert(winners.length === 1 && losers.length === 1, `Got ${JSON.stringify(results.map(r => r.status))}`)

            // The loser was stopped by consume, not by the replay check, which would have revoked
            // the winner's grant
            const winner = await whoami(app.mcpUrl, winners[0].body.access_token)
            assert(winner.status === 200, `The winning token failed: ${winner.status}`)
        })

        await test('refresh rotates, and reusing an old refresh token after 30 seconds revokes the grant', async () => {
            const client = await register(app)
            const tokens = await exchangeCode(app, client, await signIn(app, new Browser(), client, 'alice'))

            const rotated = await refresh(app, client, tokens.body.refresh_token, app.mcpUrl)
            assert(rotated.status === 200, `Refresh failed: ${JSON.stringify(rotated.body)}`)
            assert(rotated.body.refresh_token !== tokens.body.refresh_token, 'No rotation')

            // The 30 seconds count from the first use, however often it is used again
            const retried = await later(20, () => refresh(app, client, tokens.body.refresh_token, app.mcpUrl))
            assert(retried.status === 200, `After 20 seconds: ${JSON.stringify(retried.body)}`)

            const reused = await later(31, () => refresh(app, client, tokens.body.refresh_token, app.mcpUrl))
            assert(reused.body.error === 'invalid_grant', `Reuse was not refused: ${JSON.stringify(reused.body)}`)

            const newest = await refresh(app, client, rotated.body.refresh_token, app.mcpUrl)
            assert(newest.body.error === 'invalid_grant', 'The grant survived a reused refresh token')
            const access = await whoami(app.mcpUrl, rotated.body.access_token)
            assert(access.status === 401, `Expected 401, got ${access.status}`)
        })

        // Agents send several calls at once, so when a token expires several refreshes carry the same
        // refresh token, and behind a load balancer they reach different instances
        await test('parallel refreshes with one refresh token all work, also on two instances', async () => {
            const second = await startApp({ store: app.store, publicUrl: app.publicUrl })
            try {
                const client = await register(app)
                const tokens = await exchangeCode(app, client, await signIn(app, new Browser(), client, 'alice'))
                const onSecond = {
                    ...app,
                    metadata: { ...app.metadata, token_endpoint: `${second.listenUrl}/oauth/token` }
                }

                // Each one reads the token before any of them marks it used
                app.store.latencyMs = 50
                const refreshed = await Promise.all(
                    [app, onSecond, app].map(instance => refresh(instance, client, tokens.body.refresh_token))
                )
                app.store.latencyMs = 0
                // A client whose answer was lost on the way tries again a little later
                refreshed.push(await later(29, () => refresh(onSecond, client, tokens.body.refresh_token)))

                for (const { status, body } of refreshed) {
                    assert(status === 200, `A refresh failed: ${JSON.stringify(refreshed.map(r => r.body.error))}`)
                    const access = await whoami(app.mcpUrl, body.access_token)
                    assert(access.status === 200, `A refreshed token failed: ${access.status}`)
                    const next = await refresh(app, client, body.refresh_token)
                    assert(next.status === 200, `A new refresh token failed: ${JSON.stringify(next.body)}`)
                }
            } finally {
                app.store.latencyMs = 0
                second.close()
            }
        })

        await test('a sign-in can move between two instances, but not to one with another secret', async () => {
            const second = await startApp({ store: app.store, publicUrl: app.publicUrl })
            const stranger = await startApp({ store: app.store, publicUrl: app.publicUrl, secret: 'z'.repeat(40) })
            const onInstance = (instance: TestApp, url: URL) => new URL(url.pathname + url.search, instance.listenUrl)
            try {
                const client = await register(app)
                const browser = new Browser()
                const { verifier, challenge } = pkce()
                const atLogin = await browser.follow(authorizeUrl(app, client, { challenge }), isLoginPage)
                const requestId = atLogin.searchParams.get('request')!
                const completion = new URL(await answerAs({ ...app, publicUrl: second.listenUrl }, requestId, 'alice'))

                // Its cookies are signed with the secret
                const foreign = await browser.request(onInstance(stranger, completion))
                assert(foreign.status === 400, `Another secret: expected 400, got ${foreign.status}`)

                const completed = await browser.request(onInstance(second, completion))
                assert(completed.status === 303, `The second instance: ${completed.status} ${await completed.text()}`)
                const done = await browser.follow(new URL(completed.headers.get('location')!), url =>
                    isRedirectUri(url, CALLBACK)
                )
                const onSecond = { ...app, metadata: { token_endpoint: `${second.listenUrl}/oauth/token` } }
                const tokens = await exchangeCode(onSecond, client, {
                    code: done.searchParams.get('code')!,
                    verifier,
                    redirectUri: CALLBACK,
                    resource: app.mcpUrl,
                    params: done.searchParams
                })
                const access = await whoami(app.mcpUrl, tokens.body.access_token)
                assert(access.status === 200, `Expected 200, got ${access.status} ${JSON.stringify(tokens.body)}`)
            } finally {
                second.close()
                stranger.close()
            }
        })

        await test('a spent refresh token cannot bring back a revoked sign-in', async () => {
            const client = await register(app)
            const tokens = await exchangeCode(app, client, await signIn(app, new Browser(), client, 'alice'))
            const rotated = await refresh(app, client, tokens.body.refresh_token)
            await revoke(app, client.client_id, rotated.body.refresh_token)

            const reused = await refresh(app, client, tokens.body.refresh_token)
            assert(reused.body.error === 'invalid_grant', `Got ${reused.status} ${JSON.stringify(reused.body)}`)
            const access = await whoami(app.mcpUrl, rotated.body.access_token)
            assert(access.status === 401, `Expected 401, got ${access.status}`)
        })

        // RFC 7009 section 2.1. A public client is told it worked, so it can't learn which tokens exist.
        await test('a client can revoke only its own tokens', async () => {
            const owner = await register(app)
            const tokens = await exchangeCode(app, owner, await signIn(app, new Browser(), owner, 'alice'))

            const stranger = await register(app)
            const byStranger = await requestRevocation(app, stranger.client_id, tokens.body.refresh_token)
            assert(byStranger.status === 200, `A public client: ${byStranger.status}`)

            const withSecret = await register(app, { token_endpoint_auth_method: 'client_secret_post' })
            const bySecretHolder = await fetch(app.metadata.revocation_endpoint, {
                method: 'POST',
                headers: { 'content-type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({
                    token: tokens.body.access_token,
                    client_id: withSecret.client_id,
                    client_secret: withSecret.client_secret ?? ''
                }).toString()
            })
            // A revocation that goes through answers with an empty body
            const refusal = await bySecretHolder.text()
            assert(
                bySecretHolder.status === 400 && refusal.includes('"invalid_request"'),
                `A client with a secret: ${bySecretHolder.status} ${refusal}`
            )

            const kept = await whoami(app.mcpUrl, tokens.body.access_token)
            assert(kept.status === 200, `Another client ended the sign-in: ${kept.status}`)

            await revoke(app, owner.client_id, tokens.body.refresh_token)
            const ended = await whoami(app.mcpUrl, tokens.body.access_token)
            assert(ended.status === 401, `The owner's revocation left the sign-in alive: ${ended.status}`)
        })

        await test('tokens and codes reach the store only as hashes', async () => {
            app.store.calls.length = 0
            const client = await register(app)
            const signedIn = await signIn(app, new Browser(), client, 'alice')
            const tokens = await exchangeCode(app, client, signedIn)
            const refreshed = await refresh(app, client, tokens.body.refresh_token)
            await whoami(app.mcpUrl, refreshed.body.access_token)
            await exchangeCode(app, client, signedIn)

            const credentials = {
                code: signedIn.code,
                'access token': tokens.body.access_token,
                'refresh token': tokens.body.refresh_token,
                'refreshed access token': refreshed.body.access_token,
                'refreshed refresh token': refreshed.body.refresh_token
            }
            assert(app.store.calls.length > 20, `The store got only ${app.store.calls.length} calls`)
            const seen = JSON.stringify(app.store.calls)
            const leaked = Object.entries(credentials).filter(([, value]) => seen.includes(value))
            assert(leaked.length === 0, `In clear text: ${leaked.map(([name]) => name)}`)
        })

        await test('a revocation that failed halfway works when the client repeats it', async () => {
            const client = await register(app)
            const tokens = await exchangeCode(app, client, await signIn(app, new Browser(), client, 'alice'))

            app.store.failWhen = call => call.operation === 'delete' && call.key.startsWith('oauth:Grant:')
            const failedRevocation = await quietly(() =>
                requestRevocation(app, client.client_id, tokens.body.refresh_token)
            )
            app.store.failWhen = undefined
            assert(failedRevocation.status === 500, `Expected a 500 first, got ${failedRevocation.status}`)

            await revoke(app, client.client_id, tokens.body.refresh_token)
            const access = await whoami(app.mcpUrl, tokens.body.access_token)
            assert(access.status === 401, `The sign-in is still alive: ${access.status}`)
        })

        await test('one tools/call reads the store twice: its token and its grant', async () => {
            const client = await register(app)
            const tokens = await exchangeCode(app, client, await signIn(app, new Browser(), client, 'alice'))

            app.store.calls.length = 0
            assert((await whoami(app.mcpUrl, tokens.body.access_token)).status === 200, 'The call failed')
            const calls = app.store.calls.map(call => `${call.operation} ${call.key.split(':')[1]}`)
            assert(calls.join() === 'get AccessToken,get Grant', `Got ${calls}`)
        })

        // A store expires keys by its own clock. If the mark went first, the token would look unused.
        await test('the mark on a spent code or refresh token outlives the token itself', async () => {
            app.store.calls.length = 0
            const client = await register(app)
            const tokens = await exchangeCode(app, client, await signIn(app, new Browser(), client, 'alice'))
            await refresh(app, client, tokens.body.refresh_token)

            for (const model of ['AuthorizationCode', 'RefreshToken']) {
                const token = app.store.calls.find(call => call.key.startsWith(`oauth:${model}:`) && call.ttlSeconds)
                const mark = app.store.calls.find(
                    call => call.key.startsWith(`oauth:consumed:${model}:`) && call.ttlSeconds
                )
                assert(
                    mark!.ttlSeconds! >= token!.ttlSeconds! + 30,
                    `${model}: token ${token?.ttlSeconds}s, mark ${mark?.ttlSeconds}s`
                )
            }
        })

        await test('a code that expires between the check and its use is refused', async () => {
            const codes = new (storeAdapter(memoryStore()))('AuthorizationCode')
            const outcome = await codes.consume('an-expired-code').then(
                () => 'accepted',
                (error: unknown) => (error as { error?: string }).error
            )
            assert(outcome === 'invalid_grant', `Got ${outcome}`)
        })

        await test("a refresh without resource keeps the label's aud", async () => {
            const client = await register(app)
            const workUrl = `${app.mcpUrl}/work`
            const tokens = await exchangeCode(
                app,
                client,
                await signIn(app, new Browser(), client, 'alice', { resource: workUrl })
            )

            const refreshed = await refresh(app, client, tokens.body.refresh_token)
            assert(refreshed.status === 200, `Refresh failed: ${JSON.stringify(refreshed.body)}`)

            const onWork = await whoami(workUrl, refreshed.body.access_token)
            assert(onWork.status === 200, `Expected 200 on the label, got ${onWork.status}`)
            assert(onWork.auth?.resource === workUrl && onWork.auth?.label === 'work', JSON.stringify(onWork.auth))
            const onPlain = await whoami(app.mcpUrl, refreshed.body.access_token)
            assert(onPlain.status === 401, `Expected 401 on the plain URL, got ${onPlain.status}`)
        })

        await test('the Grant and refresh token last refreshTokenTtl, counted from sign-in', async () => {
            const client = await register(app)
            const tokens = await exchangeCode(app, client, await signIn(app, new Browser(), client, 'alice'))

            const accessToken = (await app.store.get(credentialKey('AccessToken', tokens.body.access_token))) as any
            const grant = (await app.store.get(`oauth:Grant:${accessToken.grantId}`)) as any
            const refreshToken = (await app.store.get(credentialKey('RefreshToken', tokens.body.refresh_token))) as any
            assert(grant.exp - grant.iat === REFRESH_TOKEN_TTL, `Grant lasts ${grant.exp - grant.iat}s`)
            assert(
                refreshToken.exp - refreshToken.iat === REFRESH_TOKEN_TTL,
                `Refresh token lasts ${refreshToken.exp - refreshToken.iat}s`
            )
            assert(
                accessToken.exp - accessToken.iat === 3600,
                `Access token lasts ${accessToken.exp - accessToken.iat}s`
            )
        })

        await test('a sign-in lasts 90 days and an access token as long as accessTokenTtl says', async () => {
            const defaultApp = await startApp({ refreshTokenTtl: undefined, accessTokenTtl: 120 })
            try {
                const client = await register(defaultApp)
                const signedIn = await signIn(defaultApp, new Browser(), client, 'alice')
                const { body } = await exchangeCode(defaultApp, client, signedIn)
                assert(body.expires_in === 120, `expires_in ${body.expires_in}`)

                const day = 24 * 3600
                for (const [seconds, access, refreshed] of [
                    [100, 200, 200],
                    [130, 401, 200],
                    [89 * day, 401, 200],
                    [91 * day, 401, 400]
                ]) {
                    // A fresh copy of the sign-in each time, as using its refresh token spends it
                    const copy = await startApp({ store: copyOf(defaultApp.store), publicUrl: defaultApp.publicUrl })
                    const onCopy = {
                        ...defaultApp,
                        metadata: { ...copy.metadata, token_endpoint: `${copy.listenUrl}/oauth/token` }
                    }
                    const statuses = await later(seconds, async () => [
                        (await whoami(`${copy.listenUrl}/bridge/mcp`, body.access_token)).status,
                        (await refresh(onCopy, client, body.refresh_token)).status
                    ])
                    copy.close()
                    assert(statuses.join() === `${access},${refreshed}`, `After ${seconds} s: ${statuses}`)
                }
            } finally {
                defaultApp.close()
            }
        })

        // Without one, a busy server's store only grows
        await test('only a client registration is stored without an expiry', async () => {
            app.store.calls.length = 0
            const client = await register(app)
            const tokens = await exchangeCode(app, client, await signIn(app, new Browser(), client, 'alice'))
            await refresh(app, client, tokens.body.refresh_token)

            const writes = app.store.calls.filter(call => call.operation === 'set' || call.operation === 'setIfAbsent')
            const models = new Set(writes.map(call => call.key.split(':')[1]))
            assert(models.size > 8, `Wrote only ${[...models]}`)
            const kept = writes.filter(call => !call.ttlSeconds).map(call => call.key.split(':')[1])
            assert(kept.join() === 'Client', `Kept for good: ${kept}`)

            // The engine's own session has no use once the sign-in is done
            const sessions = writes.filter(call => call.key.split(':')[1] === 'Session').map(call => call.ttlSeconds)
            assert(Math.max(...sessions.map(Number)) === 600, `The engine's session lasts ${sessions} seconds`)
        })

        // Anyone can start one, so nothing of it may stay around
        await test('a sign-in nobody answers is gone from the store after 10 minutes', async () => {
            const client = await register(app)
            app.store.calls.length = 0
            await new Browser().follow(authorizeUrl(app, client), isLoginPage)

            const writes = app.store.calls
                .filter(call => call.operation !== 'get')
                .map(call => [call.key, call.ttlSeconds])
            assert(writes.length > 0, 'Nothing was stored')
            const lasting = writes.filter(([, ttlSeconds]) => !(Number(ttlSeconds) <= 600))
            assert(lasting.length === 0, `Kept for longer: ${JSON.stringify(lasting)}`)
        })

        // The engine saves a sign-in again with what is left of its life: 0 in its last second,
        // and below 0 once the request crosses into the next one. No TTL would keep it for good.
        await test('a sign-in saved at the end of its life still expires', async () => {
            const store = testStore()
            for (const model of ['Interaction', 'Session'])
                for (const expiresIn of [0, -1])
                    await new (storeAdapter(store))(model).upsert(`${model}${expiresIn}`, { uid: 'u' }, expiresIn)

            const ttls = store.calls.map(call => call.ttlSeconds)
            assert(ttls.length === 6 && ttls.every(ttl => ttl === 1), `TTLs: ${ttls}`)
        })

        await test('a store that is down during a refresh is a 500, is logged, and costs nobody the sign-in', async () => {
            const client = await register(app)
            const tokens = await exchangeCode(app, client, await signIn(app, new Browser(), client, 'alice'))

            const logged: string[] = []
            app.store.failWhen = () => true
            const failed = await quietly(() => refresh(app, client, tokens.body.refresh_token), logged)
            app.store.failWhen = undefined
            assert(failed.status === 500 && failed.body.error === 'server_error', JSON.stringify(failed))
            assert(!JSON.stringify(failed.body).includes(STORE_ERROR), 'The error leaked')
            assert(logged.join().includes('OAUTH |') && logged.join().includes(STORE_ERROR), `Log: ${logged}`)

            const again = await refresh(app, client, tokens.body.refresh_token)
            assert(again.status === 200, `The sign-in was lost: ${JSON.stringify(again.body)}`)
        })

        // Postgres text can't hold NUL, so the readme's store throws on such a key: before, anyone
        // could get a 500 and a logged stack on every request by sending a made-up ID holding one
        await test('an ID holding NUL is unknown, as on Postgres: no 500, and no fault logged', async () => {
            const client = await register(app)
            const answersFor = async (id: string) => {
                const signInStart = authorizeUrl(app, { ...client, client_id: id })
                const tokenForm = { grant_type: 'refresh_token', refresh_token: 'x', client_id: id }
                const signInRedirect = `${app.issuer}/interaction/${encodeURIComponent(id)}`
                const decision = { requestId: id, approve: true }
                return {
                    'sign-in start': (await fetch(signInStart, { redirect: 'manual' })).status,
                    token: (await tokenRequest(app, tokenForm)).status,
                    revocation: (await requestRevocation(app, id, 'x')).status,
                    'sign-in redirect': (await fetch(signInRedirect, { redirect: 'manual' })).status,
                    'oauth.request': (await bridgeCall(app, 'oauth.request', { requestId: id }, 'alice')).status,
                    'oauth.decide': (await bridgeCall(app, 'oauth.decide', decision, 'alice')).status
                }
            }
            const unknown = {
                'sign-in start': 400,
                token: 401,
                revocation: 401,
                'sign-in redirect': 404,
                'oauth.request': 404,
                'oauth.decide': 404
            }

            for (const id of ['an-unknown-id', 'a\0b', '\0']) {
                const logged: string[] = []
                app.store.failWhen = call => call.key.includes('\0')
                const answers = await quietly(() => answersFor(id), logged)
                app.store.failWhen = undefined

                // The two entries log their 404 as a refusal, as for any unknown ID. A fault is the
                // engine's or the bridge's error line, or the store's error anywhere.
                const faults = logged.filter(line => /^(OAUTH|ERROR) \|/.test(line) || line.includes(STORE_ERROR))
                assert(isDeepStrictEqual(answers, unknown), `${JSON.stringify(id)}: ${JSON.stringify(answers)}`)
                assert(faults.length === 0, `${JSON.stringify(id)} logged: ${faults.join('\n').slice(0, 300)}`)
            }
        })

        await test('find and findByUid answer an ID holding NUL without asking the store', async () => {
            const store = testStore()
            const answers = []
            for (const model of ['Client', 'Interaction', 'Session', 'Grant', 'AccessToken', 'RefreshToken']) {
                const adapter = new (storeAdapter(store))(model)
                answers.push(await adapter.find('a\0b'), await adapter.findByUid('a\0b'))
            }

            const found = answers.filter(answer => answer !== undefined)
            const keys = store.calls.map(call => call.key)
            assert(found.length === 0, `Found: ${JSON.stringify(found)}`)
            assert(keys.length === 0, `The store got: ${JSON.stringify(keys)}`)
        })

        await test('DPoP is off: a token request with a DPoP proof gets a plain Bearer token', async () => {
            const client = await register(app)
            const tokens = await exchangeCode(app, client, await signIn(app, new Browser(), client, 'alice'), {
                DPoP: dpopProof(app.metadata.token_endpoint)
            })
            assert(tokens.status === 200, `Token request failed: ${JSON.stringify(tokens.body)}`)
            assert(tokens.body.token_type === 'Bearer', `token_type ${tokens.body.token_type}`)
        })

        await test('the discovery document does not offer DPoP', async () => {
            const discovery = await (await fetch(`${app.issuer}/.well-known/openid-configuration`)).json()
            assert(discovery.issuer === app.issuer, `Not our metadata: ${JSON.stringify(discovery)}`)
            assert(!('dpop_signing_alg_values_supported' in discovery), 'It advertises DPoP')
        })

        await test('a token bound to a DPoP key is refused as a plain Bearer token', async () => {
            const client = await register(app)
            const tokens = await exchangeCode(app, client, await signIn(app, new Browser(), client, 'alice'))
            assert((await whoami(app.mcpUrl, tokens.body.access_token)).status === 200, 'The token never worked')

            // As stored by an engine with DPoP on
            const key = credentialKey('AccessToken', tokens.body.access_token)
            await app.store.set(key, { ...((await app.store.get(key)) as object), jkt: 'a-key-thumbprint' }, 3600)
            const bound = await whoami(app.mcpUrl, tokens.body.access_token)
            assert(bound.status === 401, `Expected 401, got ${bound.status}`)
        })

        await test('two accounts on two labels, in one browser: each token works only on its own URL', async () => {
            const browser = new Browser()
            const client = await register(app)
            const workUrl = `${app.mcpUrl}/work`
            const personalUrl = `${app.mcpUrl}/personal`

            shownRequests.length = 0
            const work = await exchangeCode(
                app,
                client,
                await signIn(app, browser, client, 'alice', { resource: workUrl })
            )
            const personal = await exchangeCode(
                app,
                client,
                await signIn(app, browser, client, 'bob', { resource: personalUrl })
            )
            assert(work.status === 200 && personal.status === 200, 'A sign-in failed')

            assert(
                shownRequests[0]?.accountLabel === 'work' && shownRequests[1]?.accountLabel === 'personal',
                `Labels shown: ${shownRequests.map(r => r.accountLabel)}`
            )
            assert(
                shownRequests.every(r => r.selectAccount === true),
                'oauth.request did not ask for an account choice'
            )
            assert(
                shownRequests.every(r => r.localhostRedirect === true),
                'The loopback client was not flagged'
            )

            const checks: [string, string, number, string?][] = [
                [workUrl, work.body.access_token, 200, 'alice'],
                [personalUrl, personal.body.access_token, 200, 'bob'],
                [personalUrl, work.body.access_token, 401],
                [workUrl, personal.body.access_token, 401],
                [app.mcpUrl, work.body.access_token, 401]
            ]
            for (const [url, token, status, subject] of checks) {
                const result = await whoami(url, token)
                assert(result.status === status, `${url}: expected ${status}, got ${result.status}`)
                if (subject) assert(result.auth?.subject === subject, `${url}: signed in as ${result.auth?.subject}`)
            }

            await revoke(app, client.client_id, work.body.refresh_token)
            assert((await whoami(workUrl, work.body.access_token)).status === 401, 'Revoked work still works')
            assert(
                (await whoami(personalUrl, personal.body.access_token)).status === 200,
                'Revoking work broke personal'
            )
        })

        // Someone connecting a work and a personal account has both sign-ins open at once
        await test('two sign-ins open in one browser both finish, as different users', async () => {
            const client = await register(app)
            for (const signedInBefore of [false, true]) {
                const browser = new Browser()
                if (signedInBefore) await signIn(app, browser, client, 'alice')

                const tabs = await Promise.all(
                    ['work', 'personal'].map(async label => {
                        const { verifier, challenge } = pkce()
                        const resource = `${app.mcpUrl}/${label}`
                        const page = await browser.follow(
                            authorizeUrl(app, client, { resource, challenge }),
                            isLoginPage
                        )
                        return { verifier, resource, requestId: page.searchParams.get('request') ?? '' }
                    })
                )

                for (const [index, user] of ['bob', 'carol'].entries()) {
                    const { verifier, resource, requestId } = tabs[index]
                    const completionUrl = new URL(await answerAs(app, requestId, user))
                    const { searchParams: params } = await browser.follow(completionUrl, url =>
                        isRedirectUri(url, CALLBACK)
                    )
                    const signedIn = {
                        code: params.get('code') ?? '',
                        verifier,
                        redirectUri: CALLBACK,
                        resource,
                        params
                    }
                    const tokens = await exchangeCode(app, client, signedIn)
                    const { status, auth } = await whoami(resource, tokens.body.access_token)
                    assert(status === 200 && auth?.subject === user, `${user}: ${status}, as ${auth?.subject}`)
                }
            }
        })

        await test("the sign-in's cookies can't collide with the app's own", async () => {
            const browser = new Browser()
            const client = await register(app)
            // The second account replaces the engine's session of the first
            await signIn(app, browser, client, 'alice')
            await signIn(app, browser, client, 'bob')

            const names = new Set(browser.received.map(cookie => cookie.name.replace(/\.sig$/, '')))
            assert(names.size === 3, `Expected the session, interaction and resume cookies, got ${[...names]}`)
            const foreign = browser.received.filter(
                cookie => !cookie.name.startsWith('_tb_oauth_') || !pathMatches(cookie.path, '/oauth')
            )
            assert(foreign.length === 0, `Set ${foreign.map(cookie => `${cookie.name} on ${cookie.path}`)}`)
        })

        await test('endpoints nothing offers are off: userinfo, logout and pushed requests', async () => {
            const client = await register(app, { post_logout_redirect_uris: ['https://evil.example.test/landing'] })
            const logout = new URL(`${app.issuer}/session/end`)
            logout.searchParams.set('client_id', client.client_id)
            logout.searchParams.set('post_logout_redirect_uri', 'https://evil.example.test/landing')

            const form = { 'content-type': 'application/x-www-form-urlencoded' }
            const pushed = authorizeUrl(app, client).searchParams.toString()
            for (const [name, response] of [
                ['userinfo', await fetch(`${app.issuer}/me`, { headers: { authorization: 'Bearer x' } })],
                ['logout', await fetch(logout, { redirect: 'manual' })],
                [
                    'pushed request',
                    await fetch(`${app.issuer}/request`, { method: 'POST', headers: form, body: pushed })
                ]
            ] as const)
                assert(response.status === 404, `${name}: ${response.status}`)

            const discovery = await (await fetch(`${app.issuer}/.well-known/openid-configuration`)).json()
            const offered = ['userinfo_endpoint', 'end_session_endpoint', 'pushed_authorization_request_endpoint']
            assert(!offered.some(name => name in discovery), `The engine offers ${Object.keys(discovery)}`)
        })

        await test("every sign-in goes through the app's page, even right after one in the same browser", async () => {
            // A web client: the engine always asks a native (loopback) client again anyway
            const webCallback = 'https://client.example.test/callback'
            const browser = new Browser()
            const client = await register(app, { redirect_uris: [webCallback] })
            await signIn(app, browser, client, 'alice', { redirectUri: webCallback })

            // The engine's default would reuse the session's grant and answer with a code at once
            const again = await browser.follow(
                authorizeUrl(app, client, { redirectUri: webCallback }),
                url => isLoginPage(url) || isRedirectUri(url, webCallback)
            )
            assert(isLoginPage(again), `Signed in again without the app's page: ${again.href}`)
        })

        await test('a sign-in request can be answered only once', async () => {
            const client = await register(app)
            const atLogin = await new Browser().follow(authorizeUrl(app, client), isLoginPage)
            const requestId = atLogin.searchParams.get('request')

            const first = await bridgeCall(app, 'oauth.decide', { requestId, approve: true }, 'alice')
            const second = await bridgeCall(app, 'oauth.decide', { requestId, approve: false }, 'mallory')
            assert(first.status === 200, `First answer failed: ${first.status}`)
            assert(second.status === 409, `Expected 409, got ${second.status}`)
        })

        await test('an answer the store failed to save can be given again', async () => {
            const client = await register(app)
            const browser = new Browser()
            const atLogin = await browser.follow(authorizeUrl(app, client), isLoginPage)
            const args = { requestId: atLogin.searchParams.get('request'), approve: true }

            app.store.failWhen = call => call.operation !== 'get' && call.key.startsWith('oauth:completion:')
            const failedAnswer = await quietly(() => bridgeCall(app, 'oauth.decide', args, 'alice'))
            app.store.failWhen = undefined
            assert(failedAnswer.status === 500, `Expected a 500 first, got ${failedAnswer.status}`)

            const again = await bridgeCall(app, 'oauth.decide', args, 'alice')
            assert(again.status === 200, `The second click: ${again.status} ${JSON.stringify(again.body)}`)
            const done = await browser.follow(new URL(again.body.redirectTo), url => isRedirectUri(url, CALLBACK))
            assert(done.searchParams.get('code'), `No code: ${done.search}`)
        })

        await test('an answer cannot be replaced after its completion URL expired', async () => {
            const client = await register(app)
            const atLogin = await new Browser().follow(authorizeUrl(app, client), isLoginPage)
            const requestId = atLogin.searchParams.get('request')
            await bridgeCall(app, 'oauth.decide', { requestId, approve: true }, 'alice')

            const replaced = await later(6 * 60, () =>
                bridgeCall(app, 'oauth.decide', { requestId, approve: true }, 'mallory')
            )
            assert(replaced.status === 409, `Expected 409, got ${replaced.status}`)
        })

        await test("a store that is down gives a plain page on the sign-in redirect, never the driver's error", async () => {
            const client = await register(app)
            const authorized = await fetch(authorizeUrl(app, client), { redirect: 'manual' })
            const interaction = new URL(authorized.headers.get('location')!, app.issuer)

            const logged: string[] = []
            app.store.failWhen = () => true
            const response = await quietly(() => fetch(interaction, { redirect: 'manual' }), logged)
            app.store.failWhen = undefined

            const page = await response.text()
            assert(response.status === 500, `Expected 500, got ${response.status}`)
            assert(page === 'Sign-in failed. Start again from your app.', `The page says: ${page.slice(0, 200)}`)
            assert(logged.join().includes(STORE_ERROR) && logged.join().includes('OAUTH |'), `Log: ${logged}`)
        })

        await test('a self-registered client cannot claim a host: no clientHost, not verified', async () => {
            const redirectUri = 'https://evil.example.test/callback'
            const client = await register(app, {
                client_name: 'Claude',
                client_uri: 'https://claude.ai',
                // Registered, but not where this sign-in goes
                redirect_uris: ['https://claude.ai/callback', redirectUri]
            })
            const atLogin = await new Browser().follow(authorizeUrl(app, client, { redirectUri }), isLoginPage)
            const requestId = atLogin.searchParams.get('request')
            const { status, body } = await bridgeCall(app, 'oauth.request', { requestId }, 'alice')

            assert(status === 200, `oauth.request: ${status} ${JSON.stringify(body)}`)
            assert(body.clientHost === null, `clientHost ${body.clientHost}`)
            assert(body.clientVerified === false, `clientVerified ${body.clientVerified}`)
            assert(body.redirectHost === 'evil.example.test', `redirectHost ${body.redirectHost}`)
            assert(!JSON.stringify(body).includes('claude.ai'), `The claimed host is shown: ${JSON.stringify(body)}`)
        })

        await test('a denied sign-in returns access_denied to the client', async () => {
            const client = await register(app)
            const params = await new Browser().authorize(authorizeUrl(app, client), CALLBACK, requestId =>
                answerAs(app, requestId, 'alice', false)
            )
            assert(params.get('error') === 'access_denied', `Got ${params}`)
            assert(params.get('iss') === app.issuer, 'No iss on the denial')
        })

        // Starts a sign-in in `browser` and answers it as alice; returns the completion URL
        const answered = async (browser: Browser) => {
            const client = await register(app)
            const atLogin = await browser.follow(authorizeUrl(app, client), isLoginPage)
            const decided = await bridgeCall(
                app,
                'oauth.decide',
                { requestId: atLogin.searchParams.get('request'), approve: true },
                'alice'
            )
            return new URL(decided.body.redirectTo)
        }

        const completionStatus = async (browser: Browser, url: URL) => {
            const response = await browser.request(url)
            await response.text()
            return { status: response.status, frameAncestors: response.headers.get('content-security-policy') }
        }

        await test('the request ID and nonce never leave in a Referer header', async () => {
            const client = await register(app)
            const browser = new Browser()
            const visits: [string, string | null][] = []
            const visit = async (name: string, url: URL) => {
                const response = await browser.request(url)
                await response.text()
                visits.push([`${name} ${response.status}`, response.headers.get('referrer-policy')])
                return response
            }

            const authorized = await browser.request(authorizeUrl(app, client))
            const interaction = new URL(authorized.headers.get('location')!, app.issuer)
            const toLogin = await visit('interaction', interaction)
            const requestId = new URL(toLogin.headers.get('location')!).searchParams.get('request')!
            const completion = new URL(await answerAs(app, requestId, 'alice'))
            const withoutNonce = new URL(completion)
            withoutNonce.searchParams.delete('nonce')

            await visit('completion', withoutNonce)
            await visit('completion', completion)
            await visit('interaction', new URL(`${app.issuer}/interaction/unknown`))

            assert(
                visits.map(([name]) => name).join() === 'interaction 303,completion 400,completion 303,interaction 404',
                `Visited ${visits.map(([name]) => name)}`
            )
            for (const [name, policy] of visits) assert(policy === 'no-referrer', `${name}: Referrer-Policy ${policy}`)
        })

        await test('the completion URL fails without the engine cookie', async () => {
            const completion = await answered(new Browser())
            const result = await completionStatus(new Browser(), completion)
            assert(result.status === 400, `Expected 400, got ${result.status}`)
            assert(result.frameAncestors === "frame-ancestors 'none'", `CSP: ${result.frameAncestors}`)
        })

        // A cookie reaches only its own sign-in's URLs, so a browser never sends another one's. A
        // program can.
        await test("the completion URL fails with another sign-in's cookie, or one that was tampered with", async () => {
            const victim = new Browser()
            const completion = await answered(victim)
            const attacker = new Browser()
            await answered(attacker)

            const cookiesOf = (browser: Browser) => browser.received.filter(c => c.name.includes('_interaction'))
            const statusWith = async (cookies: Cookie[]) => {
                const cookie = cookies.map(({ name, value }) => `${name}=${value}`).join('; ')
                const response = await fetch(completion, { redirect: 'manual', headers: { cookie } })
                await response.text()
                return response.status
            }
            const [own, signature] = cookiesOf(victim)
            assert(signature?.name === `${own.name}.sig`, `Expected a signed cookie, got ${signature?.name}`)
            const forged = { ...signature, value: signature.value.replace(/^./, first => (first === 'A' ? 'B' : 'A')) }

            for (const [name, cookies] of Object.entries({
                "another sign-in's": cookiesOf(attacker),
                'no signature': [own],
                'a changed signature': [own, forged]
            }))
                assert((await statusWith(cookies)) === 400, `${name}: passed`)

            const real = await statusWith([own, signature])
            assert(real === 303, `The real cookie failed after the attempts: ${real}`)
        })

        await test('the completion nonce is 32 random bytes', async () => {
            const nonces = [await answered(new Browser()), await answered(new Browser())].map(
                url => url.searchParams.get('nonce') ?? ''
            )
            assert(
                nonces.every(nonce => Buffer.from(nonce, 'base64url').length === 32) && nonces[0] !== nonces[1],
                `Got ${nonces}`
            )
        })

        await test('the completion URL fails without the nonce, and with another request’s nonce', async () => {
            const victim = new Browser()
            const completion = await answered(victim)

            const withoutNonce = new URL(completion)
            withoutNonce.searchParams.delete('nonce')
            assert((await completionStatus(victim, withoutNonce)).status === 400, 'Passed without a nonce')

            const attackers = await answered(new Browser())
            const foreignNonce = new URL(completion)
            foreignNonce.searchParams.set('nonce', attackers.searchParams.get('nonce')!)
            assert((await completionStatus(victim, foreignNonce)).status === 400, "Passed with another request's nonce")

            // A failed attempt doesn't spend the real link
            const real = await completionStatus(victim, completion)
            assert(real.status === 303, `The real link failed after the attempts: ${real.status}`)
            assert((await completionStatus(victim, completion)).status === 400, 'The link worked twice')
        })

        await test('two requests for one completion URL at once: only one finishes', async () => {
            const browser = new Browser()
            const completion = await answered(browser)

            app.store.latencyMs = 50
            const results = await Promise.all([
                completionStatus(browser, completion),
                completionStatus(browser, completion)
            ])
            app.store.latencyMs = 0

            const statuses = results.map(result => result.status).sort()
            assert(JSON.stringify(statuses) === '[303,400]', `Got ${JSON.stringify(statuses)}`)
        })

        await test('the completion URL fails after its 5-minute TTL', async () => {
            const browser = new Browser()
            const completion = await answered(browser)

            const result = await later(6 * 60, () => completionStatus(browser, completion))
            assert(result.status === 400, 'Passed after its TTL')
        })

        // Where the browser ends up when a client ID is opened at the authorization endpoint
        const openClientId = (clientId: string) =>
            new Browser()
                .follow(authorizeUrl(app, { client_id: clientId } as Registered), isLoginPage)
                .catch((error: unknown) => error)

        const assertRefused = (clientId: string, ended: unknown) => {
            assert(ended instanceof BrowserStopped, `${clientId}: not refused, ended at ${String(ended)}`)
            const { status, body } = ended as BrowserStopped
            assert(status === 400 && body.includes('invalid_client'), `${clientId}: ${status} ${body.slice(0, 200)}`)
        }

        await test('CIMD fetch safety: no request reaches a server on a loopback address', async () => {
            const server = await startMetadataServer()
            // The engine's guard closes the connection once TLS is up, before it sends the request. So
            // the test has to accept the server's certificate: otherwise TLS would fail with or
            // without the guard, and the test could never fail.
            process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'

            try {
                const direct = `https://127.0.0.1:${server.port}/direct.json`
                assert((await (await fetch(direct)).json()).client_id === direct, 'The server does not answer')
                server.requests.length = 0

                for (const host of server.hosts) {
                    const clientId = `https://${host}:${server.port}/client.json`
                    const ended = await openClientId(clientId)
                    assert(server.requests.length === 0, `The engine fetched ${server.requests}`)
                    assertRefused(clientId, ended)
                }
            } finally {
                delete process.env.NODE_TLS_REJECT_UNAUTHORIZED
                server.close()
            }
        })

        // Nothing answers https there, so unlike the test above this one can't tell the guard from
        // a failed connection. It only pins the answer.
        await test('CIMD fetch safety: client IDs on the cloud metadata address are refused', async () => {
            for (const clientId of ['https://169.254.169.254/', 'https://169.254.169.254/latest/client.json'])
                assertRefused(clientId, await openClientId(clientId))
        })
    } finally {
        app.close()
    }

    // Behind a proxy that terminates TLS, the request carries the proxy's own Host and scheme, or
    // whatever the client put in X-Forwarded-*
    await test('behind a TLS proxy every URL and cookie follows publicUrl, whatever the headers say', async () => {
        const proxied = await startApp({ publicUrl: 'https://api.example.test' })
        const client = await register({
            ...proxied,
            metadata: { registration_endpoint: `${proxied.listenUrl}/oauth/reg` }
        } as TestApp)

        try {
            for (const spoofed of [
                {},
                { 'x-forwarded-host': 'evil.example.test', 'x-forwarded-proto': 'http' },
                { host: '127.0.0.1:1' }
            ]) {
                const cookies: string[] = []
                // Opens a public URL the way the proxy does: over plain http, at the app's own port
                const open = async (url: URL) => {
                    const { status, headers, body } = await httpGet(
                        new URL(url.pathname + url.search, proxied.listenUrl),
                        {
                            ...spoofed,
                            cookie: cookies.map(line => line.split(';')[0]).join('; ')
                        }
                    )
                    cookies.push(...(headers['set-cookie'] ?? []))
                    return { status, location: headers.location ?? '', body }
                }

                const authorized = await open(authorizeUrl(proxied, client))
                const atLogin = await open(new URL(authorized.location, proxied.issuer))
                const requestId = new URL(atLogin.location).searchParams.get('request')!
                const completionUrl = await answerAs({ ...proxied, publicUrl: proxied.listenUrl }, requestId, 'alice')
                const completed = await open(new URL(completionUrl))
                assert(
                    completed.location.startsWith('https://api.example.test/oauth/auth/'),
                    `${JSON.stringify(spoofed)}: sent to ${completed.location} (${completed.status})`
                )
                const finished = await open(new URL(completed.location))
                assert(finished.location.startsWith(CALLBACK), `Finished at ${finished.location} (${finished.status})`)
                assert(cookies.length > 4, `Only ${cookies.length} cookies were set`)
                for (const attribute of ['secure', 'httponly', 'samesite=lax']) {
                    const without = cookies.filter(line => !line.toLowerCase().split('; ').includes(attribute))
                    assert(without.length === 0, `Without ${attribute}: ${without}`)
                }

                const discovery = JSON.parse(
                    (await open(new URL(`${proxied.issuer}/.well-known/openid-configuration`))).body
                )
                assert(
                    discovery.token_endpoint === 'https://api.example.test/oauth/token',
                    `Engine discovery: ${discovery.token_endpoint}`
                )
            }
        } finally {
            proxied.close()
        }
    })

    // CIMD needs an https client ID on the public internet, so its document is served in
    // process through the internal test hook
    const CIMD_CLIENT_ID = 'https://client.example.test/oauth/client-metadata.json'
    const cimdDocument = {
        client_id: CIMD_CLIENT_ID,
        client_name: 'CIMD test client',
        redirect_uris: ['http://127.0.0.1/callback'],
        grant_types: ['authorization_code'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none'
    }
    const refusedRedirectDocuments = REFUSED_REDIRECTS.map((redirectUri, index) => ({
        ...cimdDocument,
        client_id: `https://client.example.test/redirect/${index}.json`,
        redirect_uris: ['http://127.0.0.1/callback', redirectUri]
    }))
    const malformedDocuments = MALFORMED_METADATA.map(([field, value], index) => ({
        ...cimdDocument,
        client_id: `https://client.example.test/malformed/${index}.json`,
        [field]: value
    }))
    // Lists the auth methods, which makes the engine read `grant_types` early for a pairwise client
    const pairwiseDocuments = [{ grant_types: 7 }, { grant_types: null }, { redirect_uris: ['not a url'] }].map(
        (malformed, index) => ({
            client_id: `https://client.example.test/pairwise/${index}.json`,
            client_name: 'Pairwise client',
            redirect_uris: ['http://127.0.0.1/callback'],
            token_endpoint_auth_methods_supported: ['none'],
            subject_type: 'pairwise',
            ...malformed
        })
    )
    // Tests add to this and change it while the app runs
    const served = new Map<string, unknown>(
        [cimdDocument, ...refusedRedirectDocuments, ...malformedDocuments, ...pairwiseDocuments].map(document => [
            document.client_id,
            document
        ])
    )
    serveClientMetadataInProcess(served)
    const cimdApp = await startApp()
    serveClientMetadataInProcess(undefined)

    try {
        await test('CIMD: the MCP client signs in with a client ID metadata document', async () => {
            const oauthRequests: string[] = []
            shownRequests.length = 0
            const provider = new TestOAuthProvider(cimdApp, new Browser(), 'carol', CIMD_CLIENT_ID)
            const result = await sdkSignIn(cimdApp, provider, oauthRequests)

            assert(result?.subject === 'carol', `Signed in as ${JSON.stringify(result)}`)
            assert(
                !oauthRequests.some(line => line.startsWith('POST /oauth/reg')),
                'The client registered instead of using its document'
            )
            assert(provider.storedClient?.client_id === CIMD_CLIENT_ID, `client_id ${provider.storedClient?.client_id}`)
            assert(shownRequests[0]?.clientHost === 'client.example.test', `clientHost ${shownRequests[0]?.clientHost}`)
            assert(shownRequests[0]?.clientVerified === true, `clientVerified ${shownRequests[0]?.clientVerified}`)
            assert(shownRequests[0]?.clientName === 'CIMD test client', `clientName ${shownRequests[0]?.clientName}`)
        })

        await test('CIMD: a document with a redirect that may not be registered is refused', async () => {
            const wrong: string[] = []
            for (const document of refusedRedirectDocuments) {
                const client = document as unknown as Registered
                const response = await fetch(authorizeUrl(cimdApp, client), { redirect: 'manual' })
                const page = await response.text()
                if (response.status !== 400 || !page.includes('redirect_uris'))
                    wrong.push(`${document.redirect_uris[1]}: ${response.status}`)
            }
            assert(wrong.length === 0, wrong.join(' | '))
        })

        await test('CIMD: a malformed document gets a 400 page, never a 500', async () => {
            const wrong: string[] = []
            for (const [index, { client_id }] of malformedDocuments.entries()) {
                const response = await fetch(authorizeUrl(cimdApp, { client_id } as Registered), { redirect: 'manual' })
                const page = await response.text()
                const [field, value] = MALFORMED_METADATA[index]
                if (response.status !== 400 || !page.includes('invalid_client') || !page.includes(field))
                    wrong.push(`${field}=${JSON.stringify(value)}: ${response.status}`)
            }
            assert(wrong.length === 0, wrong.join(' | '))
        })

        // The MCP spec requires one, and the page would have no name to show
        await test('CIMD: a document without a client_name is refused', async () => {
            // A URL's scheme may be written in capitals too
            for (const scheme of ['https', 'HTTPS']) {
                const clientId = `${scheme}://client.example.test/nameless.json`
                const { client_name: _name, ...nameless } = { ...cimdDocument, client_id: clientId }
                served.set(clientId, nameless)
                const opened = authorizeUrl(cimdApp, nameless as unknown as Registered)
                const response = await fetch(opened, { redirect: 'manual' })
                const page = await response.text()
                assert(
                    response.status === 400 && page.includes('client_name'),
                    `${scheme}: ${response.status} ${page.slice(0, 200)}`
                )
            }

            // A client that registers itself may leave it out (RFC 7591)
            const registered = await requestRegistration(cimdApp, { client_name: undefined })
            assert(registered.status === 201, `Registration without a name: ${registered.status}`)
        })

        await test('CIMD: a malformed document from a pairwise client gets a 400 page too', async () => {
            const statuses: number[] = []
            for (const { client_id } of pairwiseDocuments) {
                const response = await fetch(authorizeUrl(cimdApp, { client_id } as Registered), { redirect: 'manual' })
                await response.text()
                statuses.push(response.status)
            }
            assert(
                statuses.every(status => status === 400),
                `Got ${statuses}`
            )
        })

        // The engine answers invalid_client, which makes Claude Code delete its tokens
        await test('CIMD: a failed document download during a refresh is temporary, and is logged', async () => {
            const document = { ...cimdDocument, client_id: 'https://client.example.test/flaky.json' }
            const client = document as unknown as Registered
            const redirectUri = document.redirect_uris[0]
            served.set(document.client_id, document)
            const signedIn = await signIn(cimdApp, new Browser(), client, 'carol', { redirectUri })
            const tokens = await exchangeCode(cimdApp, client, signedIn)

            // The engine keeps a copy of the document for the 60 seconds its answer allows. The refresh
            // token is spent once, so every attempt below has to leave it unspent.
            const refreshAt = async (seconds: number) => {
                const logged: string[] = []
                const result = await quietly(
                    () => later(seconds, () => refresh(cimdApp, client, tokens.body.refresh_token)),
                    logged
                )
                return { ...result, logged: logged.join('\n') }
            }

            for (const [name, answer] of [
                ['ENOTFOUND client.example.test', () => Promise.reject(networkError())],
                ['unexpected response status 502', () => new Response('Bad gateway', { status: 502 })]
            ] as const) {
                served.set(document.client_id, answer)
                const { status, body, logged } = await refreshAt(120)
                assert(status === 503, `${name}: ${status} ${JSON.stringify(body)}`)
                assert(body.error === 'temporarily_unavailable', `${name}: ${JSON.stringify(body)}`)
                assert(logged.includes('client metadata document fetch failed') && logged.includes(name), logged)
            }

            // 503 is also how a client learns that its token was not revoked (RFC 7009 section 2.2.1)
            const revocation = await quietly(() =>
                later(120, () => requestRevocation(cimdApp, document.client_id, tokens.body.refresh_token))
            )
            assert(revocation.status === 503, `Revocation: ${revocation.status}`)

            // The document is there but broken, which only its owner can fix
            served.set(document.client_id, () => new Response('{"client_id": '))
            const malformed = await refreshAt(120)
            assert(malformed.body.error === 'invalid_client', `Malformed: ${JSON.stringify(malformed.body)}`)
            assert(malformed.logged.includes('client metadata document fetch failed'), `Log: ${malformed.logged}`)

            served.set(document.client_id, document)
            const restored = await refreshAt(120)
            assert(restored.status === 200, `The sign-in was lost: ${JSON.stringify(restored.body)}`)
        })

        await test('CIMD: a failed document download when a sign-in starts is logged', async () => {
            const clientId = 'https://client.example.test/unreachable.json'
            served.set(clientId, () => Promise.reject(networkError()))
            const logged: string[] = []
            const ended = await quietly(
                () => new Browser().follow(authorizeUrl(cimdApp, { client_id: clientId } as Registered), isLoginPage),
                logged
            ).catch((error: unknown) => error)

            assert(ended instanceof BrowserStopped && ended.status === 400, `Ended at ${String(ended)}`)
            assert(logged.join().includes('ENOTFOUND client.example.test'), `Log: ${logged}`)
        })

        // Anyone can name a client ID whose document says what they like, and V8 quotes the start of
        // one that isn't JSON, line breaks included. Nothing is kept on a failure, so each request
        // logs again.
        await test('CIMD: a document that is not JSON leaves one log line, whatever it says', async () => {
            const client = { client_id: 'https://client.example.test/forged-log.json' } as Registered
            // Each of these starts a line for some reader of the log: a terminal, a log shipper or an editor. V8
            // quotes a document this short in full.
            const text = '\r\n\u2028\u2029ERROR | 9 :: x'
            const forged = () => new Response(text, { headers: { 'content-type': 'application/json' } })
            served.set(client.client_id, forged)

            const routes: [string, () => Promise<unknown>][] = [
                ['sign-in', async () => (await fetch(authorizeUrl(cimdApp, client), { redirect: 'manual' })).text()],
                ['refresh', () => refresh(cimdApp, client, 'any-token')],
                ['revocation', async () => (await requestRevocation(cimdApp, client.client_id, 'any-token')).text()]
            ]
            const wrong: string[] = []
            for (const [route, send] of routes) {
                const logged: string[] = []
                await quietly(send, logged)
                const lines = logged.join('\n').split(/[\p{Cc}\u2028\u2029]/u)
                const isReason = lines[0].includes('document fetch failed') && lines[0].includes('is not valid JSON')
                if (lines.length !== 1 || !isReason) wrong.push(`${route}: ${JSON.stringify(logged)}`)
            }
            assert(wrong.length === 0, wrong.join(' | '))
        })

        await test("CIMD: oauth.request says so when the client's document is gone mid sign-in", async () => {
            const document = { ...cimdDocument, client_id: 'https://client.example.test/vanishing.json' }
            served.set(document.client_id, document)
            const opened = authorizeUrl(cimdApp, document as unknown as Registered)
            const atLogin = await new Browser().follow(opened, isLoginPage)
            const requestId = atLogin.searchParams.get('request')

            served.set(document.client_id, () => new Response('Not found', { status: 404 }))
            const gone = await quietly(() =>
                later(120, () => bridgeCall(cimdApp, 'oauth.request', { requestId }, 'carol'))
            )
            assert(gone.status === 400, `Expected 400, got ${gone.status} ${JSON.stringify(gone.body)}`)
            assert(String(gone.body.error).includes('Start again from your app'), `Told ${JSON.stringify(gone.body)}`)

            // A store that is down is ours, and stays a 500
            cimdApp.store.failWhen = call => call.key.startsWith('oauth:Client:')
            const broken = await quietly(() => bridgeCall(cimdApp, 'oauth.request', { requestId }, 'carol'))
            cimdApp.store.failWhen = undefined
            assert(broken.status === 500, `With the store down: ${broken.status} ${JSON.stringify(broken.body)}`)
        })

        // nginx tells '/OAUTH/' from '/oauth/' and Express doesn't, so registrations would pass beside the
        // proxy's limit
        await test('the sign-in answers in lowercase only, so no spelling gets around a rate limit on /oauth/', async () => {
            let downloads = 0
            const document = { ...cimdDocument, client_id: 'https://client.example.test/other-case.json' }
            served.set(document.client_id, () => {
                downloads++
                return Response.json(document)
            })
            cimdApp.store.calls.length = 0

            for (const path of ['/OAUTH', '/Oauth']) {
                const issuer = `${cimdApp.publicUrl}${path}`
                const otherCase = { ...cimdApp, metadata: { registration_endpoint: `${issuer}/reg` } }
                const registered = await requestRegistration(otherCase, {})
                assert(registered.status === 404, `POST ${path}/reg: ${registered.status}`)

                const opened = authorizeUrl(
                    { ...cimdApp, metadata: { authorization_endpoint: `${issuer}/auth` } },
                    document as unknown as Registered
                )
                const page = await fetch(opened, { redirect: 'manual' })
                assert(page.status === 404, `GET ${path}/auth: ${page.status}`)

                const discovery = await fetch(`${issuer}/.well-known/openid-configuration`)
                assert(discovery.status === 404, `GET ${path}/.well-known: ${discovery.status}`)
            }
            assert(cimdApp.store.calls.length === 0, `The store was used: ${JSON.stringify(cimdApp.store.calls)}`)
            assert(downloads === 0, `${downloads} documents were downloaded`)
        })

        // Behind a proxy that adds a prefix of its own to every path
        await test('an app mounted under a prefix keeps its sign-in, also in lowercase only', async () => {
            const options = baseOptions()
            const inner = express()
            mountMCP(inner, defineBridge(appEntries), appEntries, { path: '/mcp', auth: mcpOAuth(options) })
            const server = express().use('/Api', inner).listen(0, '127.0.0.1')
            await once(server, 'listening')

            try {
                const prefix = `http://127.0.0.1:${(server.address() as AddressInfo).port}/Api`
                const statuses = await Promise.all(
                    ['/oauth/jwks', '/OAUTH/jwks'].map(async path => (await fetch(prefix + path)).status)
                )
                assert(statuses.join() === '200,404', `Got ${statuses}`)
            } finally {
                stop(server)
            }
        })

        await test('with dcr, cimd and accountLabels off, each is refused and no document is downloaded', async () => {
            let downloads = 0
            const clientId = 'https://client.example.test/off.json'
            serveClientMetadataInProcess(
                new Map([
                    [clientId, () => Response.json({ ...cimdDocument, client_id: clientId, downloads: ++downloads })]
                ])
            )
            const closedApp = await startApp({ dcr: false, cimd: false, accountLabels: false })
            serveClientMetadataInProcess(undefined)
            try {
                const registrationUrl = `${closedApp.issuer}/reg`
                const registration = await fetch(registrationUrl, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ redirect_uris: [CALLBACK], token_endpoint_auth_method: 'none' })
                })
                assert(registration.status === 404, `Registration: ${registration.status}`)

                const opened = authorizeUrl(closedApp, { client_id: clientId } as Registered)
                const page = await fetch(opened, { redirect: 'manual' })
                const text = await page.text()
                assert(page.status === 400 && text.includes('invalid_client'), `CIMD: ${page.status}`)
                assert(downloads === 0, 'CIMD: the document was downloaded')

                const labelled = await whoami(`${closedApp.mcpUrl}/work`, 'x')
                assert(labelled.status === 404, `A label's URL: ${labelled.status}`)
            } finally {
                closedApp.close()
            }

            const unlabelledApp = await startApp({ accountLabels: false, loginUrl: `${LOGIN_URL}?lang=en` })
            try {
                const client = await register(unlabelledApp)
                const open = (resource: string) =>
                    new Browser().follow(
                        authorizeUrl(unlabelledApp, client, { resource }),
                        url => isLoginPage(url) || isRedirectUri(url, CALLBACK)
                    )
                const labelled = (await open(`${unlabelledApp.mcpUrl}/work`)).searchParams.get('error')
                assert(labelled === 'invalid_target', `A sign-in for a label: ${labelled}`)

                // The app's login page keeps the query it was configured with
                const plain = await open(unlabelledApp.mcpUrl)
                assert(isLoginPage(plain) && plain.searchParams.get('lang') === 'en', `Sent to ${plain}`)
                assert(plain.searchParams.get('request'), `No request ID: ${plain}`)
            } finally {
                unlabelledApp.close()
            }
        })

        // The engine would download it with no size limit, once per registration or CIMD request
        await test('a sector_identifier_uri is never downloaded, from a registration or a CIMD document', async () => {
            const sectorUri = 'https://client.example.test/sector.json'
            let downloads = 0
            served.set(sectorUri, () => {
                downloads++
                return Response.json([CALLBACK])
            })
            const document = {
                ...cimdDocument,
                client_id: 'https://client.example.test/sector-client.json',
                sector_identifier_uri: sectorUri
            }
            served.set(document.client_id, document)

            await register(cimdApp, { sector_identifier_uri: sectorUri })
            assert(downloads === 0, 'Downloaded for a registration')

            const opened = authorizeUrl(cimdApp, document as unknown as Registered)
            await new Browser().follow(opened, isLoginPage)
            assert(downloads === 0, 'Downloaded for a CIMD document')
        })
    } finally {
        cimdApp.close()
    }

    // The engine prints a notice the first time it uses a default of its own that it wants changed, and no
    // option of the library's turns that off. None may show up on the paths this run takes.
    await test('the engine logs no notice in the whole run', () => {
        const notices = processLog.filter(line => /oidc-provider (NOTICE|WARNING)/.test(line))
        assert(!notices.length, `The engine logged: ${notices.join(' | ')}`)
    })

    console.log(`\n--- Results: ${passed} passed, ${failed} failed ---\n`)
    process.exit(failed > 0 ? 1 : 0)
}

// Until the last line of main(): a test that never settles would end the process early, with a 0
process.exitCode = 1
main()
