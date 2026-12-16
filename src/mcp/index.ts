import { AsyncLocalStorage } from 'node:async_hooks'
import { Application, NextFunction, Request, RequestHandler, Response } from 'express'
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
import { bodyErrorStatus, BridgeError } from '../error'
import { AuthIdentity } from '../middleware'
import { MCPAuth, mcpAuthGate, mountMCPAuthRoutes, resolveMCPResource } from './auth'
import {
    Bridge,
    BridgeEntries,
    BridgeEntry,
    getEntry,
    handleToolCall,
    isEntryVisible,
    isMetaToolName,
    MetaToolDef,
    metaToolDefs,
    resolveEntryKey,
    ToolMode,
    ToolNotFoundError,
    toToolInputSchema,
    toToolOutputSchema,
    toWireName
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

// JSON-RPC error codes for failures answered before any Server sees the request. -32000 is
// the spec's "implementation-defined server error" slot, which the SDK also uses for a 413.
const PARSE_ERROR = -32700
const BODY_TOO_LARGE = -32000

// The tool list only changes on deploy, so a client may reuse it for a while. 'private':
// it is fetched with the caller's own credentials, so no shared cache should keep it.
const TOOLS_LIST_CACHE_HINT: CacheHint = { ttlMs: 300_000, cacheScope: 'private' }

// createBridge's own default, for an app that mounts the endpoint itself
export const DEFAULT_MCP_BODY_LIMIT_BYTES = 256 * 1024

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
    const mountPath = options.path ?? '/mcp'

    if (options.auth) mountMCPAuth(app, mountPath, options)
    mountMCPEndpoint(app, bridge, entries, mountPath, options, DEFAULT_MCP_BODY_LIMIT_BYTES)
}

// The routes `mcp.auth` brings besides the endpoint: protected-resource metadata and the
// authorization server's own. `createBridge` calls this ahead of its CORS and body parsers.
export function mountMCPAuth(app: Application, mountPath: string, options: MCPOptions): void {
    if (options.auth) mountMCPAuthRoutes(app, options.auth, mountPath, options.title ?? options.name)
}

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
        if (config.logs.error) console.error('MCP | request failed ::', error)
    }

    const handler = createMcpHandler(() => createMCPServer(bridge, entries, options), {
        legacy: 'stateless',
        maxRequestBodySize: maxBodyBytes,
        onerror
    })
    const nodeHandler = toNodeHandler(handler, { maxRequestBodySize: maxBodyBytes, onerror })

    // `express.json()` has already drained the request stream, so the parsed body is handed
    // over as-is. The handler ignores Express's `next`.
    const serve = (req: Request, res: Response) => expressRequestStore.run(req, () => nodeHandler(req, res, req.body))

    // A body the app's parser refused never reaches the handler; answer it in JSON-RPC, which
    // is all an MCP client can read.
    app.use(mountPath, handleMCPBodyError)

    const guards = requestGuards(options)

    if (!options.auth) return void app.all(mountPath, ...guards, serve)

    // Every request, `initialize` included, needs a token for the exact URL it is sent to. An
    // account label is another URL for the same tools, so it is its own resource.
    const resource = resolveMCPResource(options.auth, mountPath)
    app.all(mountPath, ...guards, mcpAuthGate(options.auth, resource, false), serve)

    if (resource.accountLabels)
        app.all(`${mountPath}/:label`, ...guards, mcpAuthGate(options.auth, resource, true), serve)
}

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
function createMCPServer(bridge: Bridge, entries: BridgeEntries, options: MCPOptions): Server {
    const toolMode = options.toolMode || 'attach_all'

    const server = new Server(serverInfo(options), {
        capabilities: { tools: {} },
        instructions: options.instructions,
        cacheHints: { 'tools/list': TOOLS_LIST_CACHE_HINT }
    })

    server.setRequestHandler('tools/list', async () => ({ tools: listTools(entries, toolMode) }))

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

            return toCallToolResult(server, structuredEntryFor(entries, name), name, result)
        } catch (error: unknown) {
            // Calling a tool that doesn't exist is a protocol error, not a failed tool run
            if (error instanceof ToolNotFoundError && error.toolName === name)
                throw new ProtocolError(ProtocolErrorCode.InvalidParams, error.message)

            return toolErrorResult(error)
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

function listTools(entries: BridgeEntries, toolMode: ToolMode): Tool[] {
    const metaTools = metaToolDefs('mcp', toolMode).map(toMCPTool)

    // on_demand: hand the model the meta-tools and let it discover the rest
    if (toolMode === 'on_demand') return metaTools

    // attach_all: one tool per entry visible to MCP (respects `mcp: false`), plus tool_script
    // when enabled. The output cap applies to these entries exactly as it does in on_demand,
    // and the sandbox is the only way past it.
    const entryTools = Object.entries(entries)
        .filter(([, entry]) => isEntryVisible(entry, 'mcp'))
        .map(([key, entry]) => entryToMCPTool(key, entry))

    return [...entryTools, ...metaTools]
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

// The entry a direct call names, when its result is listed with an outputSchema. Meta-tools
// return whatever they ran, so their results stay text.
function structuredEntryFor(entries: BridgeEntries, name: string): BridgeEntry | undefined {
    if (isMetaToolName(name)) return undefined

    const entryKey = resolveEntryKey(entries, name)
    const entry = entryKey ? getEntry(entries, entryKey) : undefined

    return entry && toToolOutputSchema(entry.res) ? entry : undefined
}

// A result with a declared object schema goes out as `structuredContent`, parsed with `res` so
// it carries exactly the declared fields, and as the same JSON in text for clients that read
// only text. The SDK projects it to whatever the negotiated protocol version expects.
function toCallToolResult(
    server: Server,
    entry: BridgeEntry | undefined,
    name: string,
    result: unknown
): CallToolResult {
    if (!entry) return { content: [{ type: 'text', text: JSON.stringify(result) ?? '' }] }

    const parsed = entry.res.safeParse(result)

    // The handler broke its own contract; a client validating against outputSchema would
    // reject the result anyway, so say so instead of sending it
    if (!parsed.success) {
        if (config.logs.error) console.error(`MCP | ${name} :: result did not match res ::`, parsed.error)
        return toolErrorResult(new BridgeError('Result did not match the declared schema', 500))
    }

    // Through JSON once, so dates and other class instances arrive as the strings the
    // outputSchema describes
    const text = JSON.stringify(parsed.data) ?? '{}'
    const structuredContent: Record<string, unknown> = JSON.parse(text)

    return server.projectCallToolResult(
        { content: [{ type: 'text', text }], structuredContent },
        toToolOutputSchema(entry.res)
    )
}

// The error as JSON, so the model knows *why* a call was denied (e.g. an auth middleware's
// message and status) instead of seeing an opaque stop. handleToolCall has already filtered
// it down to what a caller may see.
function toolErrorResult(error: unknown): CallToolResult {
    const { message, status } = error instanceof BridgeError ? error : new BridgeError(String(error), 500)

    return { content: [{ type: 'text', text: JSON.stringify({ error: message, status }) }], isError: true }
}

const handleMCPBodyError = (error: unknown, _req: Request, res: Response, next: NextFunction): void => {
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
