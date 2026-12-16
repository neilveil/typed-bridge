import { IncomingHttpHeaders, STATUS_CODES } from 'node:http'
import { Request, Response } from 'express'
import { BridgeError } from '../error'
import { getPatternSpecificity, matchesPattern } from '../helpers'

/**
 * Who is calling, as typed-bridge verified it. Handlers and middlewares read it as
 * `context.auth`. Set on MCP when `mcp.auth` is on, and inside a `tool_script` started from that
 * call. `undefined` on HTTP, where auth stays with the app's own middleware.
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
// block when a middleware returns `{ next: false }` or answers the request itself: a guard
// that only calls `res.sendStatus(401)` has refused, so nothing after it may run.
// Surface-agnostic: the HTTP path passes the real Express req/res; tool surfaces pass a
// derived req + throwing res.
// `auth` is written last, so neither a caller nor a middleware can set `context.auth`.
export const runMiddlewares = async (
    name: string,
    req: Request,
    res: Response,
    auth?: AuthIdentity
): Promise<{ blocked: boolean; context: any }> => {
    let context: any = {}

    const matching = middlewares
        .filter(m => matchesPattern(name, m.pattern))
        .sort((a, b) => getPatternSpecificity(a.pattern) - getPatternSpecificity(b.pattern))

    for (const middleware of matching) {
        const result = await middleware.handler(req, res, { auth })

        if (result?.next === false || res.headersSent) return { blocked: true, context: { ...context, auth } }

        if (result?.context) context = { ...context, ...result.context }
    }

    return { blocked: false, context: { ...context, auth } }
}

// The request a tool-surface middleware sees. With a real Express request (MCP, or an LLM loop
// that passes `req`) it is that request, so `req.get()`, `req.ip` and the rest work, with `path`
// set to the entry name and `body` to the call's arguments, as on HTTP. Without one it is a
// stand-in carrying the forwarded headers.
const createToolReq = (name: string, args: unknown, caller: ToolCaller): Request => {
    const base = caller.req ?? headerOnlyRequest(caller.headers || {})

    // `path` is a getter on Express's request prototype, so it is defined, not assigned
    return Object.create(base, {
        path: { value: name, enumerable: true },
        body: { value: args, enumerable: true, writable: true }
    })
}

const headerOnlyRequest = (headers: IncomingHttpHeaders): Request => {
    const get = (field: string) => {
        const name = field.toLowerCase()
        return name === 'referer' || name === 'referrer' ? (headers.referer ?? headers.referrer) : headers[name]
    }

    return { headers, get, header: get } as unknown as Request
}

// A stand-in for the Express response on tool surfaces (MCP / LLM), which have no real
// HTTP response. Answering the request refuses the call, as it does on HTTP: `send`, `json`,
// `end` and `sendStatus` throw a BridgeError carrying the answer and its status, so the surface
// can report *why* access was denied back to the model, instead of a meaningless silent stop. A
// denial with no status set reads as 403, since the middleware refused the call. Calls that
// answer nothing (cookies, headers) are no-ops.
//
// `getDenial` returns the first answer, which stands as it would on HTTP, even when the
// middleware's own try/catch swallowed the throw.
const createToolRes = (): { res: Response; getDenial: () => BridgeError | undefined } => {
    let status = 403
    let denial: BridgeError | undefined

    const deny = (text: string | undefined) => {
        denial ??= new BridgeError(text || (STATUS_CODES[status] ?? 'Access denied'), status)
        throw denial
    }
    const send = (body?: unknown) => deny(typeof body === 'string' ? body : JSON.stringify(body))

    const res: any = {
        locals: {},
        get headersSent() {
            return denial !== undefined
        },
        status: (code: number) => {
            status = code
            return res
        },
        send,
        json: send,
        end: (body?: unknown) => deny(typeof body === 'string' && body ? body : 'Access denied'),
        sendStatus: (code: number) => res.status(code).send(),
        cookie: () => res,
        clearCookie: () => res,
        setHeader: () => res,
        set: () => res,
        header: () => res
    }

    return { res: res as Response, getDenial: () => denial }
}

// Run the middleware chain for a tool call (MCP / LLM / `tool_script`), on the request built
// above. A middleware that answers throws its denial (caught by the caller and returned as a
// tool error); a bare `{ next: false }` with no answer throws a 403 so access is still denied.
export const runMiddlewaresForTool = async (name: string, args: unknown, caller: ToolCaller = {}): Promise<any> => {
    const req = createToolReq(name, args, caller)
    const { res, getDenial } = createToolRes()

    const { blocked, context } = await runMiddlewares(name, req, res, caller.auth)

    if (blocked) throw getDenial() ?? new BridgeError('Access denied', 403)

    return context
}
