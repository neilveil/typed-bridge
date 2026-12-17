// The status a handler meant.
//
// Without this, every throw from a handler becomes a 500 — so "you cannot see
// this" is indistinguishable from "the server fell over", to the caller, to the
// logs, and to whatever is watching the error rate. Refusing a request is
// normal behaviour, not a fault, and it should not read as one.
export class BridgeError extends Error {
    readonly status: number

    // `options.cause` keeps the error behind this one, for the app's own logs
    constructor(message: string, status = 400, options?: ErrorOptions) {
        super(message, options)
        this.name = 'BridgeError'
        // Anything but a 4xx or 5xx would answer a failed call as a success, or make Express throw
        this.status = statusOf({ status }) ?? 500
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

    return typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599 ? status : null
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
    if (isBridgeError(error)) return { status: statusOf(error) ?? 500, message: error.message, kind: 'refusal' }

    const issues = validationIssuesOf(error)
    if (issues) return { status: 400, message: flattenIssues(issues), kind: 'validation' }

    return { status: 500, message: INTERNAL_ERROR_MESSAGE, kind: 'internal' }
}

// For a log entry of one line. A message can repeat what the caller sent, and a line break in it
// would start a line that looks like the server's own.
export const toOneLine = (message: string): string => message.replace(/[\p{Cc}\u2028\u2029]+/gu, ' ')

// `instanceof` alone misses a BridgeError thrown by a second copy of this package (two
// versions side by side in node_modules), so a named Error carrying a status counts too.
const isBridgeError = (error: unknown): error is BridgeError =>
    error instanceof BridgeError || (error instanceof Error && error.name === 'BridgeError' && statusOf(error) !== null)

type ValidationIssue = { path: PropertyKey[]; message: string }

// Duck-typed rather than `instanceof ZodError`: an app may validate with its own copy of
// Zod, and its errors must read the same as ours. Nor `instanceof Error`, which a ZodError
// built by hand (`new z.ZodError([…])`) is not.
const validationIssuesOf = (error: unknown): ValidationIssue[] | null => {
    if (typeof error !== 'object' || error === null) return null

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

// Zod lists every bad item and repeats the caller's own keys in each path, so without a bound a
// small request gets a reply, and a log line, many times its size
const MAX_LISTED_ISSUES = 20
const MAX_ISSUE_CHARS = 1000

// `path: message` per issue, so the caller sees which field to fix without the raw issue JSON
const flattenIssues = (issues: ValidationIssue[]): string => {
    const specificIssues = issues.flatMap(toSpecificIssues)
    const hiddenCount = specificIssues.length - MAX_LISTED_ISSUES

    const listed = specificIssues.slice(0, MAX_LISTED_ISSUES).map(issue => {
        const keyPath = issue.path.map(String).join('/')
        return ((keyPath ? keyPath + ': ' : '') + issue.message).slice(0, MAX_ISSUE_CHARS)
    })

    return listed.join('; ') + (hiddenCount > 0 ? `; and ${hiddenCount} more` : '')
}

// A failed union says only "Invalid input". What the caller can act on is why each variant
// refused the value, so the variant that came closest speaks for it. One that takes another kind
// of value altogether never does: its rule would read as the only one there is.
const toSpecificIssues = (issue: ValidationIssue): ValidationIssue[] => {
    const variants: unknown = Reflect.get(issue, 'errors')
    if (!Array.isArray(variants)) return [issue]

    const [closest] = variants
        .map(variantIssues => (Array.isArray(variantIssues) ? variantIssues.filter(isValidationIssue) : []))
        .map(variantIssues => variantIssues.flatMap(toSpecificIssues))
        .filter(variantIssues => variantIssues.length && !variantIssues.some(isWrongKind))
        .sort((a, b) => Number(hasWrongTag(a)) - Number(hasWrongTag(b)) || a.length - b.length)
    if (!closest) return [issue]

    return closest.map(nested => ({ ...nested, path: [...issue.path, ...nested.path] }))
}

// What Zod answers when the value as a whole is not what a variant takes. A nested union still
// among them has no variant left to speak for it.
const WRONG_KIND_CODES: unknown[] = ['invalid_type', 'invalid_value', 'invalid_union']

const isWrongKind = (issue: ValidationIssue): boolean =>
    !issue.path.length && WRONG_KIND_CODES.includes(Reflect.get(issue, 'code'))

// Whether a literal field, such as `kind: 'card'`, refused what was sent. It tells the variants
// apart, so the caller means another one, however little else is wrong with this one.
export const hasWrongTag = (issues: readonly ValidationIssue[]): boolean =>
    issues.some(issue => {
        const values: unknown = Reflect.get(issue, 'values')
        return issue.path.length === 1 && Array.isArray(values) && values.length === 1
    })

// The `type` body-parser gives its errors ('entity.too.large', 'charset.unsupported', …)
const BODY_ERROR_TYPE = /^(entity|charset|encoding|request|parameters|querystring)\./

/**
 * The status of a body-parser failure the caller can fix, or `null` for any other error:
 * malformed JSON or broken compression (400), an oversized body (413), an unsupported charset or
 * encoding (415). An error the app's own middleware raised is not about the body, even with a
 * 4xx status.
 */
export const bodyErrorStatus = (error: unknown): number | null => {
    const status = statusOf(error)
    if (!status || status >= 500) return null

    const { type, errno } = error as { type?: unknown; errno?: unknown }

    // Broken compression is zlib's own error, which has an errno instead of a `type`
    const isBodyError = typeof type === 'string' ? BODY_ERROR_TYPE.test(type) : status === 400 && errno !== undefined

    return isBodyError ? status : null
}
