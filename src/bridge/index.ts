import chalk from 'chalk'
import compression from 'compression'
import cors from 'cors'
import express, { Application, NextFunction, Request, Response } from 'express'
import { Server } from 'http'
import _path from 'path'
import { tbConfig } from '..'
import { bodyErrorStatus, toOneLine, toPublicError } from '../error'
import {
    DEFAULT_BODY_LIMIT_BYTES,
    formatForLog,
    getOwn,
    printStartLogs,
    printStopLogs,
    trimTrailingSlashes
} from '../helpers'
import { runMiddlewares } from '../middleware'
import { MCPOptions, mountMCPAuth, mountMCPEndpoint } from '../mcp'
import { Bridge, BridgeEntries, ToolMode } from '../tools'

export type CreateBridgeOptions = {
    entries?: BridgeEntries
    // The MCP endpoint: `true` mounts it at '<path>/mcp', a string mounts it at that exact
    // path, and an object configures it (its `path` is relative to the bridge path). Needs
    // `entries`.
    mcp?: boolean | string | MCPOptions
    // 4.x's place for the MCP tool mode, still honoured. Set `mcp.toolMode` instead.
    toolMode?: ToolMode
    // Largest request body accepted on HTTP and MCP, in body-parser's format ('1mb', '500kb')
    // or bytes. Default '256kb'; larger bodies get a 413. A body full of invalid values can take
    // about 2 GB of memory per MB to validate, so raise it only as far as the app needs.
    bodyLimit?: string | number
    // Passed to cors(). WWW-Authenticate and Mcp-Protocol-Version are always exposed, so a
    // browser-based MCP client can read the auth challenge and the negotiated version.
    cors?: CORSOptions
}

// What cors() takes. Spelled out because `cors` ships no types: importing them here would make the
// option `any` in every app without @types/cors.
type CORSOptions = {
    origin?: CORSOrigin | ((requestOrigin: string | undefined, callback: CORSOriginCallback) => void)
    methods?: string | string[]
    allowedHeaders?: string | string[]
    exposedHeaders?: string | string[]
    credentials?: boolean
    maxAge?: number
    preflightContinue?: boolean
    optionsSuccessStatus?: number
}

type CORSOrigin = boolean | string | RegExp | (boolean | string | RegExp)[]

type CORSOriginCallback = (error: Error | null, origin?: CORSOrigin) => void

const MCP_EXPOSED_HEADERS = ['WWW-Authenticate', 'Mcp-Protocol-Version']

// Docker kills a container 10 seconds after asking it to stop; this leaves the app's shutdown
// handler time to run
const SHUTDOWN_GRACE_MS = 8000

const REPEATED_SIGNAL_MS = 500

let shutdownCallback = () => {}

export const onShutdown = (fn: () => void) => (shutdownCallback = fn)

export const createBridge = (
    bridge: Bridge,
    port: number,
    path: string = '/bridge',
    options?: CreateBridgeOptions
): { app: Application; server: Server } => {
    const app = express()

    // Resolved first, so a misconfiguration fails at startup rather than on the first request
    const mcpMount = resolveMCPMount(path, options)
    const bodyLimit = options?.bodyLimit ?? DEFAULT_BODY_LIMIT_BYTES
    const bodyLimitBytes = toBytes(bodyLimit)

    // Once the server is stopping, each connection ends with its answer. A proxy keeps its connections
    // open and would go on sending calls over them, so the server would never run out of calls.
    let shutdownStartedAt = 0
    app.use((_req, res, next) => {
        // An answer that starts from now on says so, and the client opens a new connection for its next
        // call. Added first, so it runs last, right before Node writes the headers. The MCP SDK passes
        // its own 'keep-alive' to `writeHead`, and compression() below has made that a set header by
        // then, which this one replaces.
        const writeHead = res.writeHead.bind(res) as (...args: unknown[]) => Response
        res.writeHead = (...args: unknown[]) => {
            if (shutdownStartedAt) res.setHeader('Connection', 'close')
            return writeHead(...args)
        }

        // An MCP stream sent its headers when its call started, too early to say so. Its connection is
        // closed as soon as it ends, like the idle ones `server.close` closed at the signal. A call the
        // client sends on it at that moment is refused before it runs.
        res.on('finish', () => {
            if (shutdownStartedAt) server.closeIdleConnections()
        })

        next()
    })

    // MCP auth routes (resource metadata, the authorization server) go first: they answer their
    // own preflights and read their own bodies
    if (mcpMount) mountMCPAuth(app, mcpMount.path, mcpMount.options)

    // cors
    app.use(cors(withMCPExposedHeaders(options?.cors)))

    // Compression
    app.use(compression())

    // Body parser
    app.use(express.json({ limit: bodyLimit }))
    app.use(express.urlencoded({ extended: true, limit: bodyLimit }))

    // Typed bridge middleware
    let totalRequests = 0
    let activeRequests = 0
    app.use((req, res, next) => {
        const _req: any = req

        // The caller writes X-Forwarded-For, so only Express's `trust proxy` decides which entry is
        // real. Without it, this is the connection's own address
        let ip = req.ip ?? ''

        if (ip === '::1') ip = '127.0.0.1'

        // Set typed bridge header
        res.setHeader('X-Powered-By', 'typed-bridge')

        const requestId = ++totalRequests
        activeRequests++

        // Bind data
        _req.bind = {
            id: requestId,
            ts: Date.now(),
            args: {},
            ip
        }

        // Log request
        if (tbConfig.logs.request) {
            console.log(
                chalk.blueBright(
                    `REQ | ${new Date().toISOString()} | ${requestId} :: ${req.method} | ${req.path} | ${ip}`
                )
            )
        }

        // Log response. `close` fires once for every request, `finish` only for an answered one, so
        // a client that disconnected would count as active forever
        const startTime = Date.now()
        res.on('close', () => {
            activeRequests--

            const status = res.writableFinished ? res.statusCode : 'aborted'
            const log = `RES | ${new Date().toISOString()} | ${requestId} :: ${status} | ${Date.now() - startTime}ms`
            const isSuccess = res.writableFinished && res.statusCode < 400
            if (tbConfig.logs.response) console.log(isSuccess ? chalk.green(log) : chalk.red(log))
        })

        next()
    })

    // Custom responseDelay
    if (tbConfig.responseDelay)
        app.use((req, res, next) => {
            setTimeout(next, tbConfig.responseDelay)
        })

    // Server health
    app.get(_path.join(path, 'health'), (req: Request, res: Response) => {
        res.status(200).json({
            status: 'OK',
            activeRequests: activeRequests - 1,
            totalRequests,
            timestamp: new Date().toISOString()
        })
    })

    // MCP endpoint
    if (mcpMount) mountMCPEndpoint(app, bridge, mcpMount.entries, mcpMount.path, mcpMount.options, bodyLimitBytes)

    // After the MCP endpoint, which answers a bad body sent to its own URLs in JSON-RPC
    app.use(handleBodyError)

    app.use(path, bridgeHandler(bridge))

    const server = app.listen(port, error => {
        if (!error) return printStartLogs(port)

        // Express passes a listen error (a taken port) here, which hides it from Node. Keep Node's
        // own rule: it ends the process unless the app listens for it.
        if (!server.listenerCount('error')) throw error
    })

    const shutdown = () => {
        // A second signal means "don't wait". One that follows at once is the same Ctrl-C: npm
        // passes it on to a server that already got it from the terminal.
        if (shutdownStartedAt) {
            if (Date.now() - shutdownStartedAt > REPEATED_SIGNAL_MS) process.exit(1)
            return
        }
        shutdownStartedAt = Date.now()

        // Server.close waits for all active connections to be completed & stops accepting new connections
        server.close(() => {
            printStopLogs()
            shutdownCallback()
        })

        // One call that never ends would hold that up forever, so cut off what is still open
        setTimeout(() => server.closeAllConnections(), SHUTDOWN_GRACE_MS).unref()
    }

    process.on('SIGINT', () => shutdown())
    process.on('SIGTERM', () => shutdown())

    return { app, server }
}

const bridgeHandler =
    (bridge: Bridge): any =>
    async (req: Request, res: Response) => {
        // The client always POSTs. A GET from a link on another site carries the user's cookies, and would run
        // an entry that takes no arguments.
        if (req.method !== 'POST') return res.status(405).set('Allow', 'POST').json({ error: 'Method not allowed' })

        let args: any = {}
        let context: any = {}

        try {
            const path = req.path.split('/').pop() || ''
            args = req.body

            const serverFunction = getOwn(bridge, path)
            if (!serverFunction) {
                const error = 'Bridge not found: ' + path
                if (tbConfig.logs.error) console.error(error)
                return res.status(404).json({ error })
            }

            const { blocked, context: middlewareContext } = await runMiddlewares(path, req, res)

            // A middleware that blocks without writing a response would leave the request
            // hanging until the client gives up
            if (blocked) {
                if (!res.headersSent) res.status(403).json({ error: 'Access denied' })
                return
            }

            context = middlewareContext

            const result = await serverFunction(args, context)

            // `undefined` has no JSON form, and the client can't parse an empty body
            res.json(result === undefined ? {} : result)
        } catch (error: any) {
            const id = (req as any).bind?.id
            const publicError = toPublicError(error)

            // A real fault is logged in full, because the caller sees only the fixed message. A
            // refusal the handler chose — not found, forbidden, invalid — or a validation failure
            // is one line rather than a stack trace: it is expected behaviour, and burying real
            // faults under it is how error logs stop being read.
            if (tbConfig.logs.error) {
                if (publicError.kind === 'internal') console.error(`ERROR | ${id} ::`, error)
                else console.error(`REFUSED | ${id} :: ${publicError.status} ${toOneLine(publicError.message)}`)
            }

            // Both can hold what the caller sent, and neither JSON nor `inspect` escapes every line break
            if (tbConfig.logs.argsOnError) console.error(`ARGS | ${id} :: ${toOneLine(formatForLog(args))}`)
            if (tbConfig.logs.contextOnError) console.error(`CONTEXT | ${id} :: ${toOneLine(formatForLog(context))}`)

            // A middleware that answered and then failed: its answer stands, and a second one would
            // only throw again
            if (res.headersSent) return

            // Validation failures stay plain text, as they always have on HTTP. `send` alone calls it
            // HTML, and the text can repeat a key the caller sent.
            if (publicError.kind === 'validation') return res.status(400).type('text/plain').send(publicError.message)

            return res.status(publicError.status).json({ error: publicError.message })
        }
    }

type MCPMount = { path: string; entries: BridgeEntries; options: MCPOptions }

// Where the MCP endpoint goes and how it is configured, from any of the `mcp` shorthands
function resolveMCPMount(bridgePath: string, options?: CreateBridgeOptions): MCPMount | null {
    const mcp = options?.mcp
    if (!mcp) return null

    // Silently skipping the mount left apps without an MCP endpoint and no hint why
    if (!options.entries) throw new Error('createBridge: `mcp` needs `entries` to know which tools to serve.')

    const legacyToolMode = options.toolMode

    if (mcp === true)
        return {
            path: _path.posix.join(bridgePath, 'mcp'),
            entries: options.entries,
            options: { toolMode: legacyToolMode }
        }

    if (typeof mcp === 'string')
        return { path: trimTrailingSlashes(mcp), entries: options.entries, options: { toolMode: legacyToolMode } }

    return {
        path: trimTrailingSlashes(_path.posix.join(bridgePath, mcp.path ?? '/mcp')),
        entries: options.entries,
        options: { ...mcp, toolMode: mcp.toolMode ?? legacyToolMode }
    }
}

const withMCPExposedHeaders = (corsOptions: CORSOptions = {}): CORSOptions => {
    const appHeaders = corsOptions.exposedHeaders ?? []

    return {
        ...corsOptions,
        exposedHeaders: [
            ...(typeof appHeaders === 'string' ? appHeaders.split(',') : appHeaders),
            ...MCP_EXPOSED_HEADERS
        ]
    }
}

// The body limit in bytes, for the MCP handler's own bound. Accepts body-parser's format.
const BYTE_UNITS: Record<string, number> = { b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3 }

function toBytes(limit: string | number): number {
    if (typeof limit === 'number') return limit

    const match = /^\s*(\d+(?:\.\d+)?)\s*(b|kb|mb|gb)?\s*$/i.exec(limit)
    if (!match) throw new Error(`createBridge: invalid bodyLimit "${limit}". Use bytes or a size like '1mb'.`)

    return Math.floor(Number(match[1]) * BYTE_UNITS[(match[2] || 'b').toLowerCase()])
}

// A body the parser refused is the caller's to fix, so it is answered like any other refusal
const handleBodyError = (error: unknown, _req: Request, res: Response, next: NextFunction): void => {
    const status = bodyErrorStatus(error)
    if (!status) return next(error)

    res.status(status).json({ error: status === 413 ? 'Request body too large!' : 'Can not parse request!' })
}
