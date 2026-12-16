import { readFile } from 'node:fs/promises'
import { createContext, Script } from 'node:vm'
import {
    errors,
    newQuickJSWASMModule,
    newVariant,
    QuickJSContext,
    QuickJSEmscriptenModule,
    QuickJSSyncVariant,
    QuickJSWASMModule,
    RELEASE_SYNC
} from 'quickjs-emscripten'
import { config } from '../config'
import { BridgeError } from '../error'
import { ToolCaller } from '../middleware'
import { Bridge, BridgeEntries, toolUse, toPublicToolError, ToolSurface, visibleEntry } from '.'

export type RunScriptContext = {
    context?: unknown
    surface: ToolSurface
    // The request and identity of the call that started the script; every callTool runs as it
    caller?: ToolCaller
}

// Guest-side bootstrap installed before the user's code. It wraps the raw string bridge
// (`__callToolRaw`) so the sandbox sees a clean `callTool(name, args)` that takes/returns
// real JS values — all host<->guest marshaling happens as JSON behind the scenes.
const GUEST_PREAMBLE = `globalThis.callTool = async (name, args) => {
    const argsJson = JSON.stringify(args === undefined ? {} : args)
    return JSON.parse(await new Promise((resolve, reject) => __callToolRaw(name, argsJson, resolve, reject)))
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

// The default body limit of a direct call. Zod makes an object for every bad item, so a one-line
// script could otherwise build arguments that take more memory than the process has.
const MAX_ARGS_CHARS = 256 * 1024

// A thrown error goes back to the model without passing `maxToolOutputChars`
const MAX_ERROR_CHARS = 2000

/**
 * Run a model-authored JS snippet in a QuickJS (WASM) sandbox. The snippet may `await
 * callTool(name, args)` to invoke visible bridge tools and should `return` a small value.
 *
 * Tool results fetched inside the script are NOT capped by `maxToolOutputChars` — the large
 * intermediate data lives in the WASM heap and never reaches the model. Only the script's
 * final return value is measured (by the caller). The sandbox has no access to `fs`, `net`,
 * `process`, or host globals; its sole capability is `callTool`.
 */
export async function runScript(
    bridge: Bridge,
    entries: BridgeEntries,
    code: unknown,
    ctx: RunScriptContext
): Promise<unknown> {
    if (typeof code !== 'string' || !code.trim())
        throw new BridgeError('tool_script requires a non-empty "code" string')

    const { timeoutMs, memoryBytes } = config.script

    const vm = (await loadQuickJS(memoryBytes)).newContext()
    vm.runtime.setMemoryLimit(memoryBytes)
    vm.runtime.setMaxStackSize(GUEST_STACK_BYTES)

    const deadline = Date.now() + timeoutMs
    vm.runtime.setInterruptHandler(() => Date.now() > deadline)

    // Ends a run whose script can't end it: one parked on a slow callTool at the deadline, or one
    // whose sandbox broke while a tool result was handed over
    const cutOff = Promise.withResolvers<never>()
    const timer = setTimeout(() => cutOff.reject(timeoutError(timeoutMs)), timeoutMs)

    const run: ScriptRun = {
        vm,
        waiting: new Map(),
        enterGuest: work => {
            const timeLeft = deadline - Date.now()
            if (timeLeft < 0) throw timeoutError(timeoutMs)

            return runWatched(timeLeft + WATCHDOG_GRACE_MS, work)
        },
        fail: error => {
            run.waiting.clear()
            cutOff.reject(error)
        }
    }

    try {
        installCallTool(run, bridge, entries, ctx)

        const scriptPromise = run.enterGuest(() => {
            // Wrap in an async IIFE so both top-level `await` and a bare `return` work. The trailing
            // newline before `})()` ensures a final line comment in the user code can't swallow it.
            const promiseHandle = vm.unwrapResult(vm.evalCode(`${GUEST_PREAMBLE}\n(async () => { ${code}\n})()`))

            // Convert the guest promise to a native one, then pump the job queue so it can settle:
            // a script that never waits for a callTool has nothing else to drive the queue
            const nativePromise = vm.resolvePromise(promiseHandle)
            vm.unwrapResult(vm.runtime.executePendingJobs())

            return nativePromise
        })

        const result = await Promise.race([scriptPromise, cutOff.promise])
        const value: unknown = run.enterGuest(() => vm.dump(vm.unwrapResult(result)))

        // Reading the value may have been interrupted, and then it isn't what the script returned
        if (Date.now() > deadline) throw timeoutError(timeoutMs)

        return value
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

// What the parts of one run share
type ScriptRun = {
    vm: QuickJSContext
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
 * - QuickJS counts little of what a script allocates, so the real cap on memory is the size its
 *   WebAssembly memory can grow to.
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

// Install `__callToolRaw(name, argsJson, resolve, reject)` on the sandbox global. It settles the
// guest promise those two belong to with the JSON of the tool result, or with an error. The guest
// makes that promise itself: `vm.newPromise` fails whenever it has to grow the sandbox's memory.
function installCallTool(run: ScriptRun, bridge: Bridge, entries: BridgeEntries, ctx: RunScriptContext): void {
    const { vm, waiting } = run
    let callCount = 0

    const callToolRaw = vm.newFunction('__callToolRaw', (nameHandle, argsHandle, resolveHandle, rejectHandle) => {
        const name = vm.getString(nameHandle)
        const argsJson = vm.getString(argsHandle)

        // The guest's own references end when this function returns
        const resolve = resolveHandle.dup()
        const reject = rejectHandle.dup()
        const callNumber = ++callCount

        waiting.set(callNumber, answer => {
            waiting.delete(callNumber)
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

        void answerToolCall(waiting, bridge, entries, { name, argsJson, callNumber }, ctx)
    })

    vm.setProp(vm.global, '__callToolRaw', callToolRaw)
    callToolRaw.dispose()
}

type ScriptToolCall = { name: string; argsJson: string; callNumber: number }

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
    // and would cut off the app's handler too.
    await null

    let answer: ToolAnswer
    try {
        // The output is intentionally not limited here: only the script's return value is capped.
        // It becomes JSON inside the `try`, so a result JSON can't hold rejects the call.
        answer = { ok: true, text: JSON.stringify(await runToolCall(bridge, entries, call, ctx)) ?? 'null' }
    } catch (error: unknown) {
        // Filtered like any tool error: the script sees what a direct call would
        answer = { ok: false, text: toPublicToolError(call.name, error).message }
    }

    waiting.get(call.callNumber)?.(answer)
}

// Check the call budget and visibility, parse args, then execute through the same boundary as
// any tool call (middleware + handler run), with the output limit disabled for the individual
// call.
async function runToolCall(
    bridge: Bridge,
    entries: BridgeEntries,
    { name, argsJson, callNumber }: ScriptToolCall,
    ctx: RunScriptContext
): Promise<unknown> {
    // The sandbox's own limits bound time and memory; this bounds what a script does to the
    // backend, since every call runs the full middleware chain. Rejecting the call rather than
    // interrupting the run lets the script catch it and return what it has already gathered.
    const { maxToolCalls } = config.script

    if (maxToolCalls > 0 && callNumber > maxToolCalls)
        throw new BridgeError(
            `Script exceeded maxToolCalls (${maxToolCalls}). Batch or narrow the work, then return what you have.`
        )

    const { entryKey, entry } = visibleEntry(entries, name, ctx.surface)

    // tool_script is listed as read-only, and a client may auto-approve it on that promise, so
    // it can never reach an entry that writes
    if (entry.annotations?.readOnlyHint !== true)
        throw new BridgeError(
            `callTool can only call read-only tools; "${name}" is not marked annotations.readOnlyHint.`,
            403
        )

    if (argsJson.length > MAX_ARGS_CHARS)
        throw new BridgeError(
            `callTool("${name}") arguments are too large (${argsJson.length} characters, limit ${MAX_ARGS_CHARS})`,
            413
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

    if (!(error instanceof errors.QuickJSUnwrapError)) return error

    const guestError: unknown = error.cause
    // With no memory left for an error object, QuickJS throws null
    if (guestError === null) return new BridgeError('Script threw null, or ran out of memory')

    const name = isNamedError(guestError) ? guestError.name : ''
    const message = isNamedError(guestError) ? guestError.message : error.message

    return new BridgeError((name && name !== 'Error' ? `${name}: ${message}` : message).slice(0, MAX_ERROR_CHARS))
}

const isNamedError = (value: unknown): value is { name: string; message: string } =>
    typeof value === 'object' &&
    value !== null &&
    typeof Reflect.get(value, 'name') === 'string' &&
    typeof Reflect.get(value, 'message') === 'string'
