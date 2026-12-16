import chalk from 'chalk'
import compression from 'compression'
import cors from 'cors'
import express, { Application, NextFunction, Request, Response } from 'express'
import { Server } from 'http'
import _path from 'path'
import { tbConfig } from '..'
import { bodyErrorStatus, toPublicError } from '../error'
import { getOwn, printStartLogs, printStopLogs } from '../helpers'
import { runMiddlewares } from '../middleware'
import { mountMCP } from '../mcp'
import { Bridge, BridgeEntries, ToolMode } from '../tools'

interface CreateBridgeOptions {
    entries?: BridgeEntries
    // How the MCP server presents tools. 'on_demand' (default) exposes the 3 meta-tools;
    // 'attach_all' lists every visible entry as its own tool.
    toolMode?: ToolMode
    mcp?: boolean | string
    // Largest request body accepted on HTTP and MCP, in body-parser's format ('4mb', '500kb')
    // or bytes. Larger bodies get a 413.
    bodyLimit?: string | number
}

const DEFAULT_BODY_LIMIT = '4mb'

let shutdownCallback = () => {}

export const onShutdown = (fn: () => void) => (shutdownCallback = fn)

export const createBridge = (
    bridge: Bridge,
    port: number,
    path: string = '/bridge',
    options?: CreateBridgeOptions
): { app: Application; server: Server } => {
    const app = express()

    // cors
    app.use(cors())

    // Compression
    app.use(compression())

    // Body parser
    const bodyLimit = options?.bodyLimit ?? DEFAULT_BODY_LIMIT
    app.use(express.json({ limit: bodyLimit }))
    app.use(express.urlencoded({ extended: true, limit: bodyLimit }))

    // A bad body on the MCP path is answered by the MCP endpoint itself, as JSON-RPC
    const mcpPath = options?.mcp ? resolveMCPPath(path, options.mcp) : null
    app.use(handleBodyError(mcpPath))

    // Typed bridge middleware
    let requestId = 0
    let activeRequests = 0
    app.use((req, res, next) => {
        const _req: any = req

        const xForwardedFor = req.headers['x-forwarded-for']

        let ip = Array.isArray(xForwardedFor)
            ? xForwardedFor[0]
            : (xForwardedFor || '').split(', ')[0] || req.socket.remoteAddress || ''

        if (ip === '::1') ip = '127.0.0.1'

        // Set typed bridge header
        res.setHeader('X-Powered-By', 'typed-bridge')

        requestId++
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

        // Log response
        const startTime = Date.now()
        res.on('finish', () => {
            activeRequests--
            const log = `RES | ${new Date().toISOString()} | ${requestId} :: ${res.statusCode} | ${Date.now() - startTime}ms`
            if (tbConfig.logs.response) console.log(res.statusCode < 400 ? chalk.green(log) : chalk.red(log))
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
            totalRequests: requestId,
            timestamp: new Date().toISOString()
        })
    })

    // MCP endpoint
    if (mcpPath && options?.entries) mountMCP(app, bridge, options.entries, mcpPath, options.toolMode || 'on_demand')

    app.use(path, bridgeHandler(bridge))

    const server = app.listen(port, () => printStartLogs(port))

    let shuttingDown = false
    const shutdown = () => {
        if (shuttingDown) return
        shuttingDown = true

        // Server.close waits for all active connections to be completed & stops accepting new connections
        server.close(() => {
            printStopLogs()
            shutdownCallback()
        })
    }

    process.on('SIGINT', () => shutdown())
    process.on('SIGTERM', () => shutdown())

    return { app, server }
}

const bridgeHandler =
    (bridge: Bridge): any =>
    async (req: Request, res: Response) => {
        let args: any = {}
        let context: any = {}

        try {
            const path = req.path.split('/').pop() || ''
            args = req.body

            if (!path) throw new Error('Bridge not found!')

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

            res.json((await serverFunction(args, context)) || {})
        } catch (error: any) {
            const id = (req as any).bind?.id

            if (tbConfig.logs.argsOnError) console.error(`ARGS | ${id} ::`, JSON.stringify(args, null, 2))
            if (tbConfig.logs.contextOnError) console.error(`CONTEXT | ${id} ::`, JSON.stringify(context, null, 2))

            const publicError = toPublicError(error)

            // A real fault: logged in full here, and the caller sees only the fixed message
            if (publicError.kind === 'internal') {
                if (tbConfig.logs.error) console.error(`ERROR | ${id} ::`, error)

                return res.status(publicError.status).json({ error: publicError.message })
            }

            // A refusal the handler chose — not found, forbidden, invalid — or a validation
            // failure. Logged as one line rather than a stack trace: it is expected
            // behaviour, and burying real faults under it is how error logs stop being read.
            if (tbConfig.logs.error) console.error(`REFUSED | ${id} :: ${publicError.status} ${publicError.message}`)

            // Validation failures stay plain text, as they always have on HTTP
            if (publicError.kind === 'validation') return res.status(400).send(publicError.message)

            return res.status(publicError.status).json({ error: publicError.message })
        }
    }

const resolveMCPPath = (bridgePath: string, mcp: boolean | string): string =>
    typeof mcp === 'string' ? mcp : _path.join(bridgePath, 'mcp')

// Body-parser failures the caller can fix: malformed JSON (400) and an oversized body (413).
// Everything else body-parser raises (unsupported charset or encoding, an aborted upload)
// carries its own status, so it goes on to Express's error handler. Requests under the MCP
// path are left to the MCP endpoint, which answers in JSON-RPC.
const handleBodyError =
    (mcpPath: string | null) =>
    (error: unknown, req: Request, res: Response, next: NextFunction): void => {
        const status = bodyErrorStatus(error)

        if (!status || (mcpPath && isUnderPath(req.path, mcpPath))) return next(error)

        res.status(status).send(status === 413 ? 'Request body too large!' : 'Can not parse request!')
    }

const isUnderPath = (requestPath: string, basePath: string): boolean =>
    requestPath === basePath || requestPath.startsWith(basePath.endsWith('/') ? basePath : basePath + '/')
