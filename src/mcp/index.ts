import { AsyncLocalStorage } from 'node:async_hooks'
import { posix } from 'node:path'
import { Application, json, NextFunction, Request, RequestHandler, Response } from 'express'
import { hostHeaderValidation, originValidation } from '@modelcontextprotocol/express'
import { toNodeHandler } from '@modelcontextprotocol/node'
import {
    AuthInfo,
    CacheHint,
    CallToolResult,
    createMcpHandler,
    Icon,
    Implementation,
    ProtocolError,
    ProtocolErrorCode,
    Server,
    Tool
} from '@modelcontextprotocol/server'
import { config } from '../config'
import { bodyErrorStatus, BridgeError, toOneLine } from '../error'
import { DEFAULT_BODY_LIMIT_BYTES, trimTrailingSlashes } from '../helpers'
import { AuthIdentity } from '../middleware'
import { MCPAuth, mcpAuthGate, MCPResource, mountMCPAuthRoutes, resolveMCPResource } from './auth'
import {
    Bridge,
    BridgeEntries,
    BridgeEntry,
    handleToolCall,
    isEntryVisible,
    isMetaToolName,
    MetaToolDef,
    metaToolDefs,
    ToolMode,
    ToolNotFoundError,
    toPublicToolError,
    toToolInputSchema,
    toToolOutputSchema,
    toWireName,
    visibleEntry
} from '../tools'

/**
 * The MCP endpoint's options: `createBridge`'s `mcp` object, and `mountMCP`'s last argument.
 */
export type MCPOptions = {
    // Where the endpoint is served. Under `createBridge` it is relative to the bridge path
    // ('/mcp' → '/bridge/mcp'); `mountMCP` mounts it as given. Default '/mcp'.
    path?: string
    // serverInfo returned in `initialize` and `server/discover`. Default 'typed-bridge' and
    // typed-bridge's own version.
    name?: string
    version?: string
    title?: string
    icons?: Icon[]
    // How to use this server, returned in `initialize` and `server/discover`
    instructions?: string
    // 'attach_all' (default) lists every visible entry; 'on_demand' lists the discovery
    // meta-tools instead
    toolMode?: ToolMode
    // This server's own hostnames. Set, a request whose Host is not listed gets a 403.
    allowedHosts?: string[]
    // Origins allowed to call this server from a browser ('https://app.example.com'). Set, a
    // request from an unlisted Origin gets a 403; a request with no Origin still passes.
    allowedOrigins?: string[]
    // Require a token: `mcpOAuth()` from 'typed-bridge/oauth', or any MCPAuth. Unset, the
    // endpoint is open, as in 4.x.
    auth?: MCPAuth
}

const DEFAULT_PATH = '/mcp'

// JSON-RPC error codes for failures answered before any Server sees the request. -32000 is
// the spec's "implementation-defined server error" slot, which the SDK also uses for a 413 and a 405.
const PARSE_ERROR = -32700
const INVALID_REQUEST = -32600
const BODY_TOO_LARGE = -32000
const METHOD_NOT_ALLOWED = -32000
const UNSUPPORTED_MEDIA_TYPE = -32000

// The tool list only changes on deploy, so a client may reuse it for a while. 'private':
// it is fetched with the caller's own credentials, so no shared cache should keep it.
const TOOLS_LIST_CACHE_HINT: CacheHint = { ttlMs: 300_000, cacheScope: 'private' }

// The package's own version, shown to MCP clients in the initialize handshake. The same path works
// from src (tsx) and from the published dist build, and a bundler inlines a `require`, where it
// would leave a file read looking for a package.json that isn't deployed.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { version: packageVersion } = require('../../package.json') as { version: string }

// The Express request being served, for the duration of its MCP call. The SDK hands tool
// handlers a web-standard Request it built itself; the middleware chain needs the real one.
const expressRequestStore = new AsyncLocalStorage<Request>()

/**
 * Mount an MCP endpoint on an existing Express app. `options.path` is mounted as given
 * (default '/mcp'). Bodies the app's parser already read are reused, so `express.json({ limit })`
 * ahead of this call sets the limit; otherwise the endpoint reads the request itself, up to 256 KB.
 */
export function mountMCP(app: Application, bridge: Bridge, entries: BridgeEntries, options: MCPOptions = {}): void {
    // 4.x took the path here. A string has no `path`, so it would mount at '/mcp' without a word.
    if (typeof options !== 'object' || options === null)
        throw new Error('mountMCP: pass { path, toolMode } instead of a path string')

    const mountPath = trimTrailingSlashes(options.path ?? DEFAULT_PATH)

    if (options.auth) mountMCPAuth(app, mountPath, options)
    mountMCPEndpoint(app, bridge, entries, mountPath, options, DEFAULT_BODY_LIMIT_BYTES)
}

// The routes `mcp.auth` brings besides the endpoint: protected-resource metadata and the
// authorization server's own. `createBridge` calls this ahead of its CORS and body parsers.
export function mountMCPAuth(app: Application, mountPath: string, options: MCPOptions): void {
    const { auth, title, name } = options
    if (auth) mountMCPAuthRoutes(app, auth, resourceOf(auth, mountPath, options), title ?? name)
}

const resourceOf = (auth: MCPAuth, mountPath: string, options: MCPOptions): MCPResource =>
    resolveMCPResource(auth, mountPath, posix.join('/', options.path ?? DEFAULT_PATH) !== '/')

// The shared mount behind `mountMCP` and `createBridge`. `mountPath` is absolute, and
// `maxBodyBytes` follows the app's body limit so both bounds agree.
export function mountMCPEndpoint(
    app: Application,
    bridge: Bridge,
    entries: BridgeEntries,
    mountPath: string,
    options: MCPOptions,
    maxBodyBytes: number
): void {
    // Stateless: every request is served by a throwaway Server built by this factory, so any
    // instance of the app can answer any request and nothing is retained between them.
    // `legacy: 'stateless'` serves 2025-era clients the same way, next to 2026-07-28 traffic.
    const onerror = (error: Error) => {
        if (!config.logs.error) return

        // A refusal is one line: it repeats what the client sent, and its stack would bury the real faults,
        // which keep theirs
        if (isRefusal(error)) console.error(`MCP | REFUSED :: ${toOneLine(error.message)}`)
        else console.error('MCP | request failed ::', error)
    }

    // Entries never change, so the tools are listed once: each entry in attach_all, and the three
    // discovery tools in on_demand
    const tools = options.toolMode === 'on_demand' ? metaToolDefs('on_demand').map(toMCPTool) : listEntryTools(entries)

    const handler = createMcpHandler(() => createMCPServer(bridge, entries, options, tools), {
        legacy: 'stateless',
        // Otherwise a 2026-07-28 call sends nothing until it is done, and clients and proxies give up
        // after 60 seconds. An event stream gets a keepalive every 15.
        responseMode: 'sse',
        maxRequestBodySize: maxBodyBytes,
        onerror
    })
    const nodeHandler = toNodeHandler(handler, { maxRequestBodySize: maxBodyBytes, onerror })

    // The SDK only ever gets a body the app's parser or the endpoint's own already read, as parsed, so it never
    // reads the request itself. The handler ignores Express's `next`.
    const serve = (req: Request, res: Response) => {
        if (!isRequestableHost(req))
            return void res.status(400).json(jsonRpcError(INVALID_REQUEST, 'Invalid Host header'))

        // The SDK serves only POST, and answers every other method with this. It fails as a fault on a
        // method a web-standard Request can't carry, such as TRACE.
        if (req.method !== 'POST')
            return void res
                .status(405)
                .set('Allow', 'POST')
                .json(jsonRpcError(METHOD_NOT_ALLOWED, 'Method not allowed.'))

        // A body no parser read would be read by the SDK, by its own Content-Type rules, past the checks here.
        // This is the SDK's own 415.
        if (req.body === undefined)
            return void res
                .status(415)
                .json(
                    jsonRpcError(
                        UNSUPPORTED_MEDIA_TYPE,
                        'Unsupported Media Type: Content-Type must be application/json'
                    )
                )

        // MCP 2025-06-18 removed batching, but the SDK serves a batch on every version but 2026-07-28, and
        // the caller picks the version. One small POST of tools/list calls then holds a whole tool list
        // per call, for as long as the client doesn't read it.
        if (Array.isArray(req.body))
            return void res.status(400).json(jsonRpcError(INVALID_REQUEST, 'Batch requests are not supported'))

        return expressRequestStore.run(req, () => nodeHandler(req, res, req.body))
    }

    // A body the app's own parser refused, as under createBridge, never reaches the handler; answer it in
    // JSON-RPC, which is all an MCP client can read
    app.use(mountPath, handleMCPBodyError)

    // With no parser ahead, the endpoint reads a JSON body itself, in its own route, so `serve` gets every MCP
    // message parsed, at every URL the route matches. Below an endpoint at '/' is every route of the app, which
    // reads its own bodies, with its own limits.
    const readBody = [json({ limit: maxBodyBytes }), answerBodyError]
    const guards = requestGuards(options)

    if (!options.auth) return void app.all(mountPath, ...readBody, ...guards, serve)

    // Every request, `initialize` included, needs a token for the exact URL it is sent to. An
    // account label is another URL for the same tools, so it is its own resource.
    const resource = resourceOf(options.auth, mountPath, options)
    app.all(mountPath, ...readBody, ...guards, mcpAuthGate(options.auth, resource, false), serve)

    if (resource.accountLabels) {
        app.use(`${mountPath}/:label`, handleMCPBodyError)
        app.all(`${mountPath}/:label`, ...readBody, ...guards, mcpAuthGate(options.auth, resource, true), serve)
    }
}

// The MCP SDK builds a web-standard Request from the Host header and the path. A Host that is no host, or
// names a user, failed there as a fault: a 500, and a stack in the log for every such request.
const isRequestableHost = (req: Request): boolean => {
    const url = URL.parse(`http://${req.headers.host ?? 'localhost'}${req.url}`)
    return !!url && !url.username && !url.password
}

// The SDK's refusals of a malformed request, and a request it can't read: a body nested deeper than
// JSON.stringify goes
const isRefusal = (error: Error): boolean =>
    error instanceof ProtocolError ||
    error.message.startsWith('Rejected ') ||
    (error instanceof RangeError && error.message === 'Maximum call stack size exceeded')

// DNS-rebinding and cross-site protection, each off until the app names what it trusts
function requestGuards(options: MCPOptions): RequestHandler[] {
    const guards: RequestHandler[] = []

    if (options.allowedHosts) guards.push(hostHeaderValidation(options.allowedHosts))
    if (options.allowedOrigins) guards.push(originValidation(options.allowedOrigins.map(toOriginHostname)))

    return guards
}

// The SDK compares origins by hostname only, port-agnostic. Apps think in origins
// ('https://app.example.com'), so convert; a `<scheme>://*` wildcard passes through as is.
function toOriginHostname(origin: string): string {
    if (/^[a-z][a-z0-9+.-]*:\/\/\*$/.test(origin)) return origin

    try {
        return new URL(origin).hostname
    } catch {
        return origin.toLowerCase()
    }
}

// One Server per request. Built from the low-level `Server` rather than `McpServer`, because
// `McpServer.registerTool` would validate our generated JSON Schema a second time.
function createMCPServer(bridge: Bridge, entries: BridgeEntries, options: MCPOptions, tools: Tool[]): Server {
    const toolMode = options.toolMode || 'attach_all'

    const server = new Server(serverInfo(options), {
        capabilities: { tools: {} },
        instructions: options.instructions,
        cacheHints: { 'tools/list': TOOLS_LIST_CACHE_HINT }
    })

    // SDK 2.5.0 answers a malformed initialize with every Zod issue, a hundred times the request's size, held
    // for as long as the client doesn't read it. 2.6.0 throws a short ProtocolError already, which passes as
    // it is: remove this once the floor is 2.6.0.
    server.use('initialize', (request, ctx, next) =>
        next(request, ctx).catch((error: unknown) => {
            if (error instanceof ProtocolError) throw error
            throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Invalid initialize params')
        })
    )

    server.setRequestHandler('tools/list', async () => ({ tools }))

    server.setRequestHandler('tools/call', async (request, ctx) => {
        const { name, arguments: args } = request.params
        const req = expressRequestStore.getStore()
        const auth = toAuthIdentity(ctx.http?.authInfo)

        try {
            // Dispatch on the name: the meta-tools this mode lists run their flow, anything else
            // runs the entry it names. The client's request drives the middleware chain, which
            // builds the handler context, and the verified caller becomes `context.auth`.
            // Visibility (`mcp: false`) and the output limit are enforced inside.
            const result = await handleToolCall(
                bridge,
                entries,
                { name, arguments: args || {} },
                { surface: 'mcp', req, auth, toolMode }
            )

            return toCallToolResult(server, directOutputSchema(entries, name), result)
        } catch (error: unknown) {
            // Calling a tool that doesn't exist is a protocol error, not a failed tool run
            if (error instanceof ToolNotFoundError && error.toolName === name)
                throw new ProtocolError(ProtocolErrorCode.InvalidParams, error.message)

            return toolErrorResult(toPublicToolError(name, error))
        }
    })

    return server
}

// The SDK's AuthInfo as the bearer gate fills it: `subject`, `via` and `label` ride in `extra`.
// Without a subject there is no one to name, so the call carries no identity.
function toAuthIdentity(authInfo: AuthInfo | undefined): AuthIdentity | undefined {
    const extra = authInfo?.extra
    const subject = extra?.subject
    if (!authInfo || typeof subject !== 'string' || !subject) return undefined

    const via = extra?.via === 'static' ? 'static' : 'oauth'
    const label = typeof extra?.label === 'string' ? extra.label : undefined

    return {
        via,
        subject,
        ...(via === 'oauth' && { clientId: authInfo.clientId }),
        scopes: authInfo.scopes,
        ...(authInfo.expiresAt !== undefined && { expiresAt: authInfo.expiresAt }),
        ...(authInfo.resource && { resource: authInfo.resource.href }),
        ...(label && { label })
    }
}

// Leaves out what the app didn't set, so clients see no empty fields
function serverInfo(options: MCPOptions): Implementation {
    return {
        name: options.name ?? 'typed-bridge',
        version: options.version ?? packageVersion,
        ...(options.title ? { title: options.title } : {}),
        ...(options.icons ? { icons: options.icons } : {})
    }
}

// One tool per entry visible to MCP (respects `mcp: false`). One schema that can't be converted
// would fail the whole list for every client, so it stops startup instead.
function listEntryTools(entries: BridgeEntries): Tool[] {
    return Object.entries(entries)
        .filter(([, entry]) => isEntryVisible(entry, 'mcp'))
        .map(([key, entry]) => {
            try {
                return entryToMCPTool(key, entry)
            } catch (error: unknown) {
                const reason = error instanceof Error ? error.message : String(error)
                throw new Error(`Entry "${key}" can't be listed as an MCP tool: ${reason}`, { cause: error })
            }
        })
}

// Fields the app didn't set are left out rather than sent empty
function entryToMCPTool(key: string, entry: BridgeEntry): Tool {
    const outputSchema = toToolOutputSchema(entry.res)

    return {
        name: toWireName(key),
        ...(entry.title ? { title: entry.title } : {}),
        description: entry.description,
        inputSchema: toToolInputSchema(entry.args),
        ...(outputSchema ? { outputSchema } : {}),
        ...(entry.annotations ? { annotations: entry.annotations } : {})
    }
}

const toMCPTool = (tool: MetaToolDef): Tool => ({
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: tool.parameters,
    annotations: tool.annotations
})

// The outputSchema a direct call's result is listed with. Meta-tools return whatever they ran,
// so their results stay text.
const directOutputSchema = (entries: BridgeEntries, name: string): Tool['outputSchema'] =>
    isMetaToolName(name) ? undefined : toToolOutputSchema(visibleEntry(entries, name, 'mcp').entry.res)

// A result with an outputSchema goes out as `structuredContent`, and as the same JSON in text
// for clients that read only text. handleToolCall has already stripped it to what `res` declares.
// The SDK projects it to whatever the negotiated protocol version expects.
function toCallToolResult(server: Server, outputSchema: Tool['outputSchema'], result: unknown): CallToolResult {
    const text = JSON.stringify(result) ?? ''
    const content: CallToolResult['content'] = [{ type: 'text', text }]
    if (!outputSchema) return { content }

    // Read back from the text, so dates and other class instances arrive as the strings the
    // outputSchema describes
    return server.projectCallToolResult({ content, structuredContent: JSON.parse(text) }, outputSchema)
}

// The error as JSON, so the model knows *why* a call was denied (e.g. an auth middleware's
// message and status) instead of seeing an opaque stop
const toolErrorResult = ({ message, status }: BridgeError): CallToolResult => ({
    content: [{ type: 'text', text: JSON.stringify({ error: message, status }) }],
    isError: true
})

// `app.use` also sends what is only under the endpoint's path here, which can be every entry of the bridge.
// `req.path` is what comes after that path.
const handleMCPBodyError = (error: unknown, req: Request, res: Response, next: NextFunction): void =>
    req.path === '/' ? answerBodyError(error, req, res, next) : next(error)

// In the endpoint's own route, every request is the endpoint's
const answerBodyError = (error: unknown, _req: Request, res: Response, next: NextFunction): void => {
    const status = bodyErrorStatus(error)
    if (!status) return next(error)

    const rpcError =
        status === 413
            ? jsonRpcError(BODY_TOO_LARGE, 'Request body too large')
            : jsonRpcError(PARSE_ERROR, 'Parse error')

    res.status(status).json(rpcError)
}

const jsonRpcError = (code: number, message: string) => ({
    jsonrpc: '2.0',
    error: { code, message },
    id: null
})
