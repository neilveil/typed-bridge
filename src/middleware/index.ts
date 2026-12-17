import { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http'
import { Socket } from 'node:net'
import { Writable } from 'node:stream'
import express, { Request, Response } from 'express'
import { config } from '../config'
import { BridgeError, statusOf, toPublicError } from '../error'
import { getPatternSpecificity, matchesPattern } from '../helpers'

/**
 * Who is calling, as typed-bridge verified it. Handlers and middlewares read it as
 * `context.auth`. Set on MCP when `mcp.auth` is on. `undefined` on HTTP, where auth stays with the
 * app's own middleware.
 */
export type AuthIdentity = {
    via: 'oauth' | 'static'
    subject: string
    clientId?: string
    scopes: string[]
    // Seconds since the epoch
    expiresAt?: number
    // The MCP URL the token was issued for
    resource?: string
    // The account label in the MCP URL ('<mcp path>/work' → 'work')
    label?: string
}

export type Middleware = {
    pattern: string
    // `context` carries `auth`, the verified caller, so a middleware can map it to the app's
    // own user. It is read-only: whatever a middleware returns as `auth` is ignored.
    handler: (
        req: Request,
        res: Response,
        context: { auth?: AuthIdentity }
    ) => Promise<{ next?: boolean; context?: any } | void>
}

/**
 * What a tool call carries in from its surface: the Express request it arrived on (MCP has one,
 * an app's own LLM loop may pass its own), the headers to use when there is no request, and the
 * verified identity.
 */
export type ToolCaller = {
    req?: Request
    headers?: IncomingHttpHeaders
    auth?: AuthIdentity
}

const middlewares: Middleware[] = []

export const createMiddleware = (pattern: string, handler: Middleware['handler']) =>
    middlewares.push({ pattern, handler })

// Run every middleware whose pattern matches `name`, ordered broad → specific. Each
// middleware's returned context is shallow-merged on top of the previous (so a more
// specific middleware wins on a shared key). Returns the merged context, or signals a
// block when a middleware returns `{ next: false }`, answers the request itself or ends its
// connection: a guard that only calls `res.sendStatus(401)` or drops the caller has refused,
// so nothing after it may run.
// Surface-agnostic: the HTTP path passes the real Express req/res; tool surfaces pass a
// derived req and a response that goes nowhere, with the request the call came in on, if any,
// as `callerReq`.
// `auth` is written last, so neither a caller nor a middleware can set `context.auth`.
export const runMiddlewares = async (
    name: string,
    req: Request,
    res: Response,
    callerReq: Request | undefined,
    auth?: AuthIdentity
): Promise<{ blocked: boolean; context: any }> => {
    let context: any = {}

    const matching = middlewares
        .filter(m => matchesPattern(name, m.pattern))
        .sort((a, b) => getPatternSpecificity(a.pattern) - getPatternSpecificity(b.pattern))

    for (const middleware of matching) {
        // On a tool call the response goes nowhere, but a real request still holds the caller's connection,
        // and a middleware can end it there. Only a loss during the middleware counts: an LLM loop may go on
        // after its caller has left.
        const hadLostCaller = hasLostCaller(callerReq)
        const result = await middleware.handler(req, res, { auth })

        const dropped = !hadLostCaller && hasLostCaller(callerReq)
        if (result?.next === false || res.headersSent || isClosed(res) || dropped)
            return { blocked: true, context: { ...context, auth } }

        if (result?.context) context = { ...context, ...result.context }
    }

    return { blocked: false, context: { ...context, auth } }
}

// The request a tool-surface middleware sees. With a real Express request (MCP, or an LLM loop
// that passes `req`) it is that request, so `req.get()`, `req.ip` and the rest work, with `path`
// set to the entry name and `body` to the call's arguments, as on HTTP. Without one it is
// Express's own request, carrying the forwarded headers.
const createToolReq = (name: string, args: unknown, caller: ToolCaller): Request => {
    const base = caller.req ?? headerOnlyRequest(caller.headers || {})

    // Each call gets its own headers, as on HTTP, so a middleware that rewrites one in place changes
    // it for this call only, also in a batch of calls on one MCP request. The answer is read back as
    // text and never sent, so the call accepts it only uncompressed.
    const headers = { ...base.headers, 'accept-encoding': 'identity' }

    // `path` is a getter on Express's request prototype, so it is defined, not assigned
    return Object.create(base, {
        path: { value: name, enumerable: true },
        body: { value: args, enumerable: true, writable: true },
        headers: { value: headers, enumerable: true, writable: true }
    })
}

// The request of a call that came in without one, from an LLM loop that passes only headers. It is
// Express's own, as the response is, so every method and event an Express middleware uses works. There
// is no connection behind it, so it has no address, no body and no URL.
const headerOnlyRequest = (headers: IncomingHttpHeaders): Request => {
    // An app makes its own copy of Express's request, which @types/express leaves out
    const { request } = standInApp as unknown as { request: object }
    const req: Request = Object.setPrototypeOf(new IncomingMessage(new Socket().destroy()), request)
    req.headers = headers
    // A call is a POST on every other surface, and a token check may refuse a request without a method
    req.method = 'POST'

    return req
}

// Gives its settings to the request and response of a call that came in without an Express request
const standInApp = express()

/**
 * The response a tool-surface middleware sees: Express's own, written to memory instead of a
 * connection. Every method, event and callback then works as on HTTP, also for an Express
 * middleware the app wraps in its own.
 */
const createToolRes = (
    req: Request
): {
    res: Response
    closed: Promise<void>
    finish: (status?: number) => Promise<void>
    toDenial: () => BridgeError
} => {
    const sent: Buffer[] = []
    const memory = Object.assign(
        new Writable({
            // Never full, so nothing that streams an answer waits for a `drain`
            highWaterMark: Number.MAX_SAFE_INTEGER,
            write: (chunk: Buffer, _encoding, done) => {
                sent.push(chunk)
                done()
            }
        }),
        // `res.setTimeout` passes this on to the connection, and memory is never idle
        { setTimeout: () => {} }
    )

    // A middleware can destroy the response with an error, as `stream.pipeline` does when its source
    // fails. Over HTTP the server listens for errors on the connection and closes it; here nothing else
    // listens, so the process would end. Closed, the response refuses the call.
    memory.on('error', () => memory.destroy())

    // An app makes its own copy of Express's response, which @types/express leaves out
    const { response } = (req.app ?? standInApp) as unknown as { response: object }
    const res: Response = Object.setPrototypeOf(new ServerResponse(req), response)
    res.locals = {}
    // Otherwise the body would be cut into chunks, with their sizes in between
    res.useChunkedEncodingByDefault = false
    res.assignSocket(memory as unknown as Socket)
    // On MCP the request would still name the response of the MCP request itself
    req.res = res

    const closed = new Promise<void>(resolve => res.once('close', resolve))
    res.once('finish', () => res.destroy())

    // Ends the response with the status the call ended with, unless a middleware has answered it
    const finish = (status = res.statusCode) => {
        if (!res.headersSent) res.statusCode = status
        if (!res.writableEnded) res.end()
        return closed
    }

    // Read from what was written, so a status set after the answer changes nothing. An answer that
    // is no 4xx or 5xx reads as a 403, since the middleware refused the call.
    const toDenial = () => {
        const answer = Buffer.concat(sent).toString()
        const [, code, reason] = /^HTTP\/1\.1 (\d+) (.*)/.exec(answer) ?? []
        const body = answer.slice(answer.indexOf('\r\n\r\n') + 4)
        const status = statusOf({ status: Number(code) }) ?? 403

        return new BridgeError(body || (status === 403 ? 'Access denied' : reason), status)
    }

    return { res, closed, finish, toDenial }
}

/**
 * Run the middleware chain for a tool call (MCP / LLM), on the request and response
 * built above. A middleware that answers refuses the call, with its text and status, so the model
 * learns *why*. So does a bare `{ next: false }`, as a 403.
 *
 * The caller has to call `finish` once the call is done, with the status of its error if it failed:
 * what a middleware releases or counts when a response ends must also happen on a tool call.
 */
export const runMiddlewaresForTool = async (
    name: string,
    args: unknown,
    caller: ToolCaller = {}
): Promise<{ context: any; finish: (status?: number) => Promise<void> }> => {
    const req = createToolReq(name, args, caller)
    const { res, closed, finish, toDenial } = createToolRes(req)

    // Where Express hands on what it can't answer, such as a file that isn't there. The `next` of
    // the MCP request would end that request instead of this call.
    const failed = new Promise<never>((_resolve, reject) => {
        req.next = error => reject(error ?? new BridgeError('Not found', 404))
    })

    try {
        // An answer counts as soon as it is out, as on HTTP. An Express middleware never calls
        // `next` after it, so one wrapped in a promise would hold up the call forever.
        const chain = runMiddlewares(name, req, res, caller.req, caller.auth)
        const result = await Promise.race([chain, closed, failed])

        if (result && !result.blocked) return { context: result.context, finish }
    } catch (error: unknown) {
        if (!res.headersSent) {
            await finish(toPublicError(error).status)
            throw error
        }

        // As on HTTP, an answer stands whatever goes wrong after it. The caller never hears of this
        // fault, so the log is the only place it shows up.
        if (config.logs.error) console.error(`TOOL | ${name} ::`, error)
    }

    await finish(403)
    throw toDenial()
}

// The connection the answer would go out on is gone or closing, so nobody is left to take a result.
// A response still queued behind an earlier one on its connection has no socket yet.
const isClosed = (res: Response): boolean => res.destroyed || res.socket?.writable === false

// The caller's connection is gone or closing while its request still waits for its answer. Once the
// request is answered, the connection is no longer its own: under keep-alive it idles until it closes, or
// carries the caller's next request. A call that came in without a request has no connection to lose.
const hasLostCaller = (req: Request | undefined): boolean => req?.socket?.writable === false && !req.res?.writableEnded
