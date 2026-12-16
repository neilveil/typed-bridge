// The status a handler meant.
//
// Without this, every throw from a handler becomes a 500 — so "you cannot see
// this" is indistinguishable from "the server fell over", to the caller, to the
// logs, and to whatever is watching the error rate. Refusing a request is
// normal behaviour, not a fault, and it should not read as one.
export class BridgeError extends Error {
    readonly status: number

    constructor(message: string, status = 400) {
        super(message)
        this.name = 'BridgeError'
        this.status = status
    }
}

// The three refusals almost every bridge needs, named so a handler reads as the
// decision it is making rather than as a number.
export const notFound = (message = 'Not found') => new BridgeError(message, 404)
export const forbidden = (message = 'Forbidden') => new BridgeError(message, 403)
export const badRequest = (message = 'Bad request') => new BridgeError(message, 400)

// Anything carrying a usable HTTP status, whether or not it came from this
// class — a handler may throw an error from a library that already has one.
export const statusOf = (error: unknown): number | null => {
    const status = (error as { status?: unknown } | null)?.status

    return typeof status === 'number' && status >= 400 && status <= 599 ? status : null
}

// What a caller is allowed to see of an error. `kind` tells the surface that caught it
// how to log it: an internal error's real text was withheld, so it is logged in full.
export type PublicError = {
    status: number
    message: string
    kind: 'refusal' | 'validation' | 'internal'
}

export const INTERNAL_ERROR_MESSAGE = 'Internal server error'

/**
 * The one error policy, shared by HTTP, MCP, LLM tools and `tool_script`'s `callTool`.
 *
 * A refusal the app chose (a `BridgeError`) and a validation failure keep their text and
 * status, because the caller needs both to correct the call. Anything else — a driver
 * error, a bug, a library's message — can carry connection strings, file paths or other
 * users' data, so it becomes a fixed message and the full error stays in the server log.
 */
export const toPublicError = (error: unknown): PublicError => {
    if (isBridgeError(error)) return { status: error.status, message: error.message, kind: 'refusal' }

    const issues = validationIssuesOf(error)
    if (issues) return { status: 400, message: flattenIssues(issues), kind: 'validation' }

    return { status: 500, message: INTERNAL_ERROR_MESSAGE, kind: 'internal' }
}

// `instanceof` alone misses a BridgeError thrown by a second copy of this package (two
// versions side by side in node_modules), so a named Error carrying a status counts too.
const isBridgeError = (error: unknown): error is BridgeError =>
    error instanceof BridgeError || (error instanceof Error && error.name === 'BridgeError' && statusOf(error) !== null)

type ValidationIssue = { path: PropertyKey[]; message: string }

// Duck-typed rather than `instanceof ZodError`: an app may validate with its own copy of
// Zod, and its errors must read the same as ours.
const validationIssuesOf = (error: unknown): ValidationIssue[] | null => {
    if (!(error instanceof Error)) return null

    const issues: unknown = Reflect.get(error, 'issues')
    if (!Array.isArray(issues)) return null

    const validationIssues = issues.filter(isValidationIssue)
    return validationIssues.length ? validationIssues : null
}

const isValidationIssue = (issue: unknown): issue is ValidationIssue =>
    typeof issue === 'object' &&
    issue !== null &&
    Array.isArray(Reflect.get(issue, 'path')) &&
    typeof Reflect.get(issue, 'message') === 'string'

// `path: message` per issue, so the caller sees which field to fix without the raw issue JSON
const flattenIssues = (issues: ValidationIssue[]): string =>
    issues
        .map(issue => {
            const keyPath = issue.path.map(String).join('/')
            return (keyPath ? keyPath + ': ' : '') + issue.message
        })
        .join('; ')

// Body-parser failures the caller can fix: malformed JSON (400) and an oversized body (413)
export const bodyErrorStatus = (error: unknown): 400 | 413 | null => {
    const type: unknown = typeof error === 'object' && error !== null ? Reflect.get(error, 'type') : undefined

    if (type === 'entity.parse.failed') return 400
    if (type === 'entity.too.large') return 413

    return null
}
