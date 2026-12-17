import { readFile } from 'node:fs/promises'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { createContext, Script } from 'node:vm'
import {
    errors,
    newQuickJSWASMModule,
    newVariant,
    QuickJSContext,
    QuickJSEmscriptenModule,
    QuickJSHandle,
    QuickJSSyncVariant,
    QuickJSWASMModule,
    RELEASE_SYNC
} from 'quickjs-emscripten'
import { config } from '../config'
import { BridgeError, INTERNAL_ERROR_MESSAGE } from '../error'
import { DEFAULT_BODY_LIMIT_BYTES } from '../helpers'
import { ToolCaller } from '../middleware'
import { Bridge, BridgeEntries, enforceOutputLength, toolUse, toPublicToolError, ToolSurface, visibleEntry } from '.'

export type RunScriptContext = {
    context?: unknown
    surface: ToolSurface
    // The request and identity of the call that started the script; every callTool runs as it
    caller?: ToolCaller
}

// Guest-side bootstrap installed before the user's code. Everything crosses between the sandbox and
// the server as JSON, so the script's `callTool(name, args)` takes and returns real JS values.
//
// What the script returns becomes JSON in here too, because only in here is a failure an error:
// QuickJS's own way to hand over a value falls back to `String(value)`, '[object Object]' or ''.
const GUEST_PREAMBLE = `globalThis.callTool = async (name, args) => {
    const argsJson = JSON.stringify(args === undefined ? {} : args) ?? 'null'
    return JSON.parse(await new Promise((resolve, reject) => __callToolRaw(String(name), argsJson, resolve, reject)))
}
const __runScript = async script => {
    const value = await script()
    const json = JSON.stringify(value instanceof Error ? { name: value.name, message: value.message } : value)
    if (json === undefined && value !== undefined) throw new TypeError('A script cannot return a ' + typeof value)
    return json
}`

// What the sandbox takes before any script runs, in the pages WebAssembly counts memory in, and the
// most the QuickJS build can address
const PAGE_BYTES = 64 * 1024
const BASE_PAGES = 256
const MAX_PAGES = 32768

// Node's own stack overflows soon after this, and that ends the run instead of reaching the script
// as an error it can catch
const GUEST_STACK_BYTES = 256 * 1024

// QuickJS stops its own loops at the deadline. The watchdog comes this much later, for what's left.
const WATCHDOG_GRACE_MS = 100

// For the arguments of all the callTools a script is waiting for. A one-line script could otherwise build
// some that take more memory than the process has, and the server keeps them until the handler is done.
const MAX_ARGS_CHARS = DEFAULT_BODY_LIMIT_BYTES

// For the name of a tool, which errors repeat
const MAX_NAME_CHARS = 1000

// A thrown error goes back to the model without passing `maxToolOutputChars`
const MAX_ERROR_CHARS = 2000

// Every script takes memory of its own, so a few dozen at once could use up the server's, and one MCP
// request can carry a hundred calls
const MAX_RUNNING_SCRIPTS = 10
let runningScripts = 0

// How many turns of the event loop a script waits before it starts. Node accepts one connection in each.
const START_TURNS = 100

/**
 * Run a model-authored JS snippet in a QuickJS (WASM) sandbox. The snippet may `await
 * callTool(name, args)` to invoke visible bridge tools and should `return` a small value.
 *
 * Tool results fetched inside the script are NOT capped by `maxToolOutputChars` — the large
 * intermediate data lives in the WASM heap and never reaches the model. Only the script's
 * final return value is measured. The sandbox has no access to `fs`, `net`, `process`, or host
 * globals; its sole capability is `callTool`.
 */
export async function runScript(
    bridge: Bridge,
    entries: BridgeEntries,
    code: unknown,
    ctx: RunScriptContext
): Promise<unknown> {
    if (typeof code !== 'string' || !code.trim())
        throw new BridgeError('tool_script requires a non-empty "code" string')

    if (runningScripts >= MAX_RUNNING_SCRIPTS)
        throw new BridgeError('Too many scripts are running. Try again in a moment.', 429)

    runningScripts++
    try {
        return await runInSandbox(bridge, entries, code, ctx)
    } finally {
        runningScripts--
    }
}

async function runInSandbox(
    bridge: Bridge,
    entries: BridgeEntries,
    code: string,
    ctx: RunScriptContext
): Promise<unknown> {
    const { timeoutMs, memoryBytes } = config.script

    // Scripts run one at a time, and each holds up the server while it computes. So the time starts
    // first, and the script only once the requests that arrived with it are in. Theirs then share that
    // time or are refused, instead of adding up.
    const deadline = Date.now() + timeoutMs
    for (let turn = 0; turn < START_TURNS; turn++) await nextTurn()

    const vm = (await loadQuickJS(memoryBytes)).newContext()
    vm.runtime.setMaxStackSize(GUEST_STACK_BYTES)
    vm.runtime.setInterruptHandler(() => Date.now() > deadline)

    // Ends a run whose script can't end it: one parked on a slow callTool at the deadline, or one
    // whose sandbox broke while a tool result was handed over
    const cutOff = Promise.withResolvers<never>()
    let failed = false

    // A script can break its sandbox and then run into its timeout, and nobody listens to this one by
    // then. Node ends the whole process over such a rejection.
    cutOff.promise.catch(() => {})

    const run: ScriptRun = {
        vm,
        deadline,
        waiting: new Map(),
        enterGuest: work => {
            const timeLeft = deadline - Date.now()
            if (timeLeft < 0) throw timeoutError(timeoutMs)

            const result = runWatched(timeLeft + WATCHDOG_GRACE_MS, work)

            // An interrupted script doesn't always throw, and then the result isn't what it made
            if (Date.now() > deadline) throw timeoutError(timeoutMs)

            return result
        },
        // Only the first failure counts: a broken sandbox fails again on every callTool the script goes
        // on to make. Node answers each reject of a settled promise with code of its own, and on a stack
        // the script has used up, that code overflows and prints the server's stack trace to stderr.
        fail: error => {
            if (failed) return
            failed = true

            run.waiting.clear()
            cutOff.reject(error)
        }
    }

    // The deadline ends the run the same way, so whichever comes first is the only one
    const timer = setTimeout(() => run.fail(timeoutError(timeoutMs)), deadline - Date.now())

    try {
        installCallTool(run, bridge, entries, ctx)

        const scriptPromise = run.enterGuest(() => {
            // Wrap in an async function so both top-level `await` and a bare `return` work. The trailing
            // newline before `})` ensures a final line comment in the user code can't swallow it.
            const promiseHandle = vm.unwrapResult(
                vm.evalCode(`${GUEST_PREAMBLE}\n__runScript(async () => { ${code}\n})`)
            )

            // Convert the guest promise to a native one, then pump the job queue so it can settle:
            // a script that never waits for a callTool has nothing else to drive the queue
            const nativePromise = vm.resolvePromise(promiseHandle)

            // The same goes for a script that is cut off in there, because the code below then throws
            nativePromise.catch(() => {})

            vm.unwrapResult(vm.runtime.executePendingJobs())

            return nativePromise
        })

        const result = await Promise.race([scriptPromise, cutOff.promise])

        const json = run.enterGuest(() => {
            const handle = vm.unwrapResult(result)
            if (vm.typeof(handle) === 'undefined') return undefined

            enforceOutputLength(lengthOf(vm, handle), { surface: ctx.surface, fromScript: true })
            return copyString(vm, handle)
        })

        return json === undefined ? undefined : parseReturned(json)
    } catch (error: unknown) {
        // Whatever an interrupted script ends in, time is what it ran out of
        throw Date.now() > deadline ? timeoutError(timeoutMs) : toScriptError(error)
    } finally {
        // Nothing is disposed: the sandbox is this run's own, so it goes as a whole once nothing
        // refers to it
        clearTimeout(timer)
        run.waiting.clear()
    }
}

const timeoutError = (timeoutMs: number): BridgeError => new BridgeError(`Script timed out after ${timeoutMs} ms`)

// The script made this text itself, with a JSON.stringify or a Promise it can replace, so it can be anything
const parseReturned = (json: string): unknown => {
    let value: unknown
    try {
        value = JSON.parse(json)
    } catch (error: unknown) {
        throw error instanceof SyntaxError ? new BridgeError('The script returned a value that is not JSON') : error
    }

    // Node reads JSON of any depth but can't write it back, and every surface sends the value on as JSON.
    // Writing it here makes one too deep the script's recursion, rather than a fault of the server.
    JSON.stringify(value)

    return value
}

// What the parts of one run share
type ScriptRun = {
    vm: QuickJSContext
    deadline: number
    // Takes the answer of each callTool the script has made and not heard back from
    waiting: Map<number, (answer: ToolAnswer) => void>
    // The only way to touch `vm` once the script's code is in it. Almost anything can run guest code
    // (a getter, a `toJSON`, a replaced builtin), so everything needs the watchdog.
    enterGuest: <T>(work: () => T) => T
    fail: (error: unknown) => void
}

// The result as JSON, or the message of the error
type ToolAnswer = { ok: boolean; text: string }

/**
 * A QuickJS of its own for each run, which costs about 2 ms and makes the limits hold:
 *
 * - QuickJS's own memory limit is not used: it counts little of what a script allocates. The cap
 *   on memory is the size its WebAssembly memory can grow to.
 * - A script that breaks the sandbox, or was cut off in the middle of it, breaks only its own.
 */
async function loadQuickJS(memoryBytes: number): Promise<QuickJSWASMModule> {
    const wasmModule = (compiledQuickJS ??= await compileQuickJS())
    const maximum = Math.min(MAX_PAGES, BASE_PAGES + Math.ceil(memoryBytes / PAGE_BYTES))

    const variant: QuickJSSyncVariant = {
        ...newVariant(RELEASE_SYNC, {
            emscriptenModule: {
                wasmMemory: new WebAssembly.Memory({ initial: BASE_PAGES, maximum }),
                instantiateWasm: (imports, onSuccess) => {
                    const instance = new WebAssembly.Instance(wasmModule, imports)
                    onSuccess(instance)
                    return instance.exports
                }
            }
        }),
        importFFI: async () => {
            const FFI = await RELEASE_SYNC.importFFI()

            return class extends FFI {
                constructor(module: QuickJSEmscriptenModule) {
                    checkAllocations(module)
                    super(module)
                }
            }
        }
    }

    return newQuickJSWASMModule(variant)
}

// Compiled on the first script and shared by all: compiling it again would cost each run far more
// than the rest of it does
let compiledQuickJS: object | undefined

async function compileQuickJS(): Promise<object> {
    // Only the library knows where its .wasm file is, and it says so while it loads one
    let wasmPath = ''
    const locateFile = (fileName: string, folder: string) => (wasmPath = folder + fileName)
    await newQuickJSWASMModule(newVariant(RELEASE_SYNC, { locateFile }))

    return WebAssembly.compile(await readFile(wasmPath))
}

// The types the project compiles with don't include WebAssembly
declare const WebAssembly: {
    Memory: new (descriptor: { initial: number; maximum: number }) => object
    Instance: new (module: object, imports: object) => { exports: object }
    compile: (bytes: Uint8Array) => Promise<object>
}

// quickjs-emscripten copies a string into the sandbox without checking that there was room for it.
// With none, it overwrites the sandbox from address 0, and the script spins until its timeout.
function checkAllocations(module: QuickJSEmscriptenModule): void {
    const allocate = module._malloc

    module._malloc = size => {
        const address = allocate(size)
        if (!address) throw new BridgeError('InternalError: out of memory')

        return address
    }
}

/**
 * Call `work`, and cut it off after `timeoutMs`.
 *
 * QuickJS checks the clock between its own instructions, and a script can keep it busy inside one
 * for hours: `[].includes.call({ length: 2 ** 53 }, 1)`. Node can stop whatever a vm.Script has
 * called, WebAssembly included, so `work` is called from one.
 */
function runWatched<T>(timeoutMs: number, work: () => T): T {
    watchdog.work = work
    try {
        return watchdogScript.runInContext(watchdog, { timeout: Math.ceil(timeoutMs), displayErrors: false })
    } finally {
        watchdog.work = null
    }
}

// Its own context, because the one Node calls "this context" isn't the app's under Jest. One is
// enough: `work` is synchronous, and never starts a second run.
const watchdog = createContext({ work: null })
const watchdogScript = new Script('work()')

// The length of a string in the sandbox, without copying it. Anything but a string would become one
// while it is copied, of any length.
function lengthOf(vm: QuickJSContext, handle: QuickJSHandle): number {
    if (vm.typeof(handle) !== 'string') throw new BridgeError('Only text can leave the sandbox')

    return vm.getProp(handle, 'length').consume(length => vm.getNumber(length))
}

// Copies a string out of the sandbox into the server's own memory, which the sandbox's limits don't
// cover. So check its length first.
function copyString(vm: QuickJSContext, handle: QuickJSHandle): string {
    const text = vm.getString(handle)

    // The library's answer when the sandbox has no room for the bytes it copies them from
    if (!text && lengthOf(vm, handle)) throw new BridgeError('InternalError: out of memory')

    return text
}

// Install `__callToolRaw(name, argsJson, resolve, reject)` on the sandbox global. It settles the
// guest promise those two belong to with the JSON of the tool result, or with an error. The guest
// makes that promise itself: `vm.newPromise` fails whenever it has to grow the sandbox's memory.
function installCallTool(run: ScriptRun, bridge: Bridge, entries: BridgeEntries, ctx: RunScriptContext): void {
    const { vm, deadline, waiting } = run
    const { maxToolCalls } = config.script
    let callCount = 0
    let waitingArgsChars = 0

    // Throws in the script, where callTool turns it into a rejection. A sandbox without room for that
    // error is done for. The library would log it, for each call a script can make in its time.
    const refuse = (message: string) => {
        try {
            return { error: vm.newError(message) }
        } catch (error: unknown) {
            run.fail(error)
            return undefined
        }
    }

    const startCall = (...[nameHandle, argsHandle, resolveHandle, rejectHandle]: QuickJSHandle[]) => {
        // A script can make calls for as long as it runs without ever waiting for one, and whatever is
        // accepted here stays in the server's memory until it does. So every limit on a call is
        // checked before anything of it is copied or kept.

        // The sandbox's own limits bound time and memory; this one bounds what a script does to the
        // backend, since every call runs the full middleware chain. Rejecting the call rather than
        // interrupting the run lets the script catch it and return what it has already gathered.
        if (maxToolCalls > 0 && callCount >= maxToolCalls)
            return refuse(
                `Script exceeded maxToolCalls (${maxToolCalls}). Batch or narrow the work, then return what you have.`
            )
        const callNumber = ++callCount

        const nameLength = lengthOf(vm, nameHandle)
        if (nameLength > MAX_NAME_CHARS)
            return refuse(`callTool got a tool name of ${nameLength} characters (limit ${MAX_NAME_CHARS})`)
        const name = copyString(vm, nameHandle)

        const argsLength = lengthOf(vm, argsHandle)
        const argsLimit = MAX_ARGS_CHARS - waitingArgsChars
        if (argsLength > argsLimit)
            return refuse(
                `callTool("${name}") arguments are too large (${argsLength} characters, limit ${argsLimit}${
                    waitingArgsChars ? ' until other calls finish' : ''
                })`
            )
        const argsJson = copyString(vm, argsHandle)
        waitingArgsChars += argsLength

        // The guest's own references end when this function returns
        const resolve = resolveHandle.dup()
        const reject = rejectHandle.dup()

        waiting.set(callNumber, answer => {
            waiting.delete(callNumber)
            waitingArgsChars -= argsLength
            try {
                run.enterGuest(() => {
                    // Reject with a guest Error, not a bare string, so the idiomatic
                    // `catch (error) { error.message }` works inside the sandbox. Recovering
                    // from a failed call is the whole point of rejecting one (the call budget
                    // relies on it), and a string rejection makes `.message` undefined.
                    const settle = answer.ok ? resolve : reject
                    const value = answer.ok ? vm.newString(answer.text) : vm.newError(answer.text)
                    value.consume(handle => vm.unwrapResult(vm.callFunction(settle, vm.undefined, handle)))

                    // Each of them still holds the whole result
                    resolve.dispose()
                    reject.dispose()

                    // A settled promise needs the guest job queue pumped so awaiting code resumes
                    vm.unwrapResult(vm.runtime.executePendingJobs())
                })
            } catch (error: unknown) {
                run.fail(error)
            }
        })

        void answerToolCall(waiting, bridge, entries, { name, argsJson, callNumber, deadline }, ctx)
        return undefined
    }

    const callToolRaw = vm.newFunction('__callToolRaw', (...handles) => {
        try {
            return startCall(...handles)
        } catch (error: unknown) {
            return refuse(error instanceof Error ? error.message : String(error))
        }
    })

    vm.setProp(vm.global, '__callToolRaw', callToolRaw)
    callToolRaw.dispose()
}

type ScriptToolCall = { name: string; argsJson: string; callNumber: number; deadline: number }

// Runs one callTool and hands its answer to the script, if it is still there. A handler can go on
// for minutes after its script was cut off, so this holds only `waiting`, which is empty by then,
// and not the sandbox with all its memory.
async function answerToolCall(
    waiting: ScriptRun['waiting'],
    bridge: Bridge,
    entries: BridgeEntries,
    call: ScriptToolCall,
    ctx: RunScriptContext
): Promise<void> {
    // The guest code that made the call has to return first. Until then its watchdog is running,
    // and would cut off the app's handler too. Each call gets a turn of its own, because in a shared one
    // all of them would pass the check below before the first has done its work.
    await nextTurn()

    // Its script is over, or out of time, so nobody is there for the answer
    if (!waiting.has(call.callNumber) || Date.now() > call.deadline) return

    let answer: ToolAnswer
    try {
        // The output is intentionally not limited here: only the script's return value is capped.
        // It becomes JSON inside the `try`, so a result JSON can't hold rejects the call.
        answer = { ok: true, text: JSON.stringify(await runToolCall(bridge, entries, call, ctx)) ?? 'null' }
    } catch (error: unknown) {
        answer = { ok: false, text: publicTextOf(call.name, error) }
    }

    waiting.get(call.callNumber)?.(answer)
}

// Filtered like any tool error: the script sees what a direct call would. An app can throw what can't even
// be read or logged, such as a revoked proxy. Nobody listens to a callTool that fails over that, and Node
// ends the process then.
function publicTextOf(name: string, error: unknown): string {
    try {
        return toPublicToolError(name, error).message
    } catch {
        return INTERNAL_ERROR_MESSAGE
    }
}

// Check visibility, parse args, then execute through the same boundary as any tool call
// (middleware + handler run), with the output limit disabled for the individual call.
async function runToolCall(
    bridge: Bridge,
    entries: BridgeEntries,
    { name, argsJson }: ScriptToolCall,
    ctx: RunScriptContext
): Promise<unknown> {
    const { entryKey, entry } = visibleEntry(entries, name, ctx.surface)

    // tool_script is listed as read-only, and a client may auto-approve it on that promise, so
    // it can never reach an entry that writes
    if (entry.annotations?.readOnlyHint !== true)
        throw new BridgeError(
            `callTool can only call read-only tools; "${name}" is not marked annotations.readOnlyHint.`,
            403
        )

    let args: unknown
    try {
        args = argsJson ? JSON.parse(argsJson) : {}
    } catch {
        throw new BridgeError(`callTool("${name}") received invalid JSON arguments`)
    }

    return toolUse(bridge, entryKey, args, ctx.context, ctx.caller, {
        entry,
        surface: ctx.surface,
        enforceLimit: false
    })
}

// An error raised inside the sandbox: a syntax error, a throw in the script, or a callTool
// rejection the script didn't catch. Everything the guest can see is already public (the model's
// own code, and tool results and errors that passed the policy), so its text goes back to the model
// as a refusal it can act on.
function toScriptError(error: unknown): unknown {
    // Node's stack can end before QuickJS's own limit, for example in JSON.parse of a million
    // nested arrays. It is the script's recursion all the same.
    if (error instanceof RangeError && error.message === 'Maximum call stack size exceeded')
        return new BridgeError('InternalError: stack overflow')

    // WebAssembly stops a sandbox that writes outside its memory, and only a full one has been seen to
    if (error instanceof Error && error.name === 'RuntimeError')
        return new BridgeError('Script broke its sandbox, most likely because it ran out of memory')

    // The library gives the rest an error of its own, and copies what the script threw onto it. With a
    // `__proto__` in that, it is no Error any more.
    if (error instanceof Error && !(error instanceof errors.QuickJSUnwrapError)) return error

    const guestError: unknown = Object(error).cause
    const { name, message } = isNamedError(guestError) ? guestError : { name: '', message: String(guestError) }

    // With no memory left for the error, or for its text, QuickJS gives one of these. A script can
    // also throw them, `throw undefined` for one.
    if (['', 'null', 'undefined', '[object Object]'].includes(message))
        return new BridgeError('Script threw something without a message, or ran out of memory')

    return new BridgeError((name && name !== 'Error' ? `${name}: ${message}` : message).slice(0, MAX_ERROR_CHARS))
}

const isNamedError = (value: unknown): value is { name: string; message: string } =>
    typeof value === 'object' &&
    value !== null &&
    typeof Reflect.get(value, 'name') === 'string' &&
    typeof Reflect.get(value, 'message') === 'string'
