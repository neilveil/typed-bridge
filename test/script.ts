/**
 * Deterministic tests for the `tool_script` sandbox — no network or LLM.
 * Covers the core promise of the feature: per-call tool results are uncapped inside the
 * sandbox, only the script's final return is size-limited, and the sandbox stays inside the
 * same visibility + middleware + resource-limit boundaries as any other tool call.
 *
 * Run: `npm run test:script`
 */

import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { inspect, isDeepStrictEqual, promisify } from 'node:util'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { z } from 'zod'
import { config } from '../src/config'
import { BridgeError } from '../src/error'
import { createMiddleware } from '../src/middleware'
import { BridgeEntries, defineBridge, defineEntry, handleToolCall } from '../src/tools'
import { entries } from '../src/demo/bridge'
// Side-effect import: registers the demo's auth middleware, which runs on tool calls too.
import '../src/demo/middleware'

// tool_script is off by default since 5.0; this suite is about the sandbox, so it turns it on
config.script.enabled = true

const bridge = defineBridge(entries)
const headers = { authorization: 'Bearer 1' }
const context = { requestedAt: Date.now(), userId: 1 }

let passed = 0
let failed = 0

const test = async (name: string, fn: () => Promise<void> | void) => {
    try {
        await fn()
        passed++
        console.log(`  ✅ ${name}`)
    } catch (error: unknown) {
        failed++
        console.error(`  ❌ ${name}: ${error instanceof Error ? error.message : String(error)}`)
    }
}

// For a test whose check depends on the Node it runs on: says which check ran, above the test's result
const note = (text: string) => console.log(`     ${process.version}: ${text}`)

const NODE_MAJOR = Number(process.versions.node.split('.')[0])

const assert = (condition: boolean, message: string) => {
    if (!condition) throw new Error(message)
}

const expectReject = async (fn: () => Promise<unknown>, substring: string) => {
    try {
        await fn()
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error)
        if (substring && !message.includes(substring)) throw new Error(`Expected "${substring}", got: "${message}"`)
        return
    }
    throw new Error('Expected a rejection, but the call resolved successfully')
}

// Run a tool_script through the full public dispatch path.
const runScriptTool = (code: string, options?: { surface?: 'llm' | 'mcp'; headers?: Record<string, string> }) =>
    handleToolCall(
        bridge,
        entries,
        { name: 'tool_script', arguments: { code } },
        { context, surface: options?.surface || 'llm', headers: options?.headers ?? headers }
    )

// Run a script over entries of the test's own
const runOver = (scriptEntries: BridgeEntries, code: string, surface: 'llm' | 'mcp' = 'llm'): Promise<unknown> =>
    handleToolCall(
        defineBridge(scriptEntries),
        scriptEntries,
        { name: 'tool_script', arguments: { code } },
        { surface }
    )

const withLimits = async <T>(limits: Partial<typeof config.script>, run: () => Promise<T>): Promise<T> => {
    const original = { ...config.script }
    Object.assign(config.script, limits)
    try {
        return await run()
    } finally {
        Object.assign(config.script, original)
    }
}

// What the caller of a script that has to fail is told, and how long it waited for that
const failureOf = async (run: () => Promise<unknown>): Promise<{ message: string; elapsedMs: number }> => {
    const startedAt = Date.now()
    const result = await run().catch((error: unknown) => error)
    assert(result instanceof Error, `Expected a failure, got ${JSON.stringify(result)}`)

    return { message: result instanceof Error ? result.message : '', elapsedMs: Date.now() - startedAt }
}

// The same for a script that gets a whole process, with the memory that process took. `tsx/cjs` loads
// the sandbox as a published build does; plain `tsx` takes a few turns of the event loop for it.
const costOf = async (
    code: string,
    { scripts = 1, timeoutMs = config.script.timeoutMs } = {}
): Promise<{ message: string; elapsedMs: number; peakMB: number }> => {
    const { stdout } = await promisify(execFile)(process.execPath, [
        '--require',
        'tsx/cjs',
        join(__dirname, 'script-process.ts'),
        code,
        String(scripts),
        String(timeoutMs)
    ])
    return JSON.parse(stdout)
}

// Rejections nobody listened for while `run` ran. Node ends the whole process over one.
const unhandledDuring = async (run: () => Promise<unknown>): Promise<string> => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => void unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    try {
        await run()

        // Node looks for such rejections once the current work is done
        await wait(0)
    } finally {
        process.off('unhandledRejection', onUnhandled)
    }
    return unhandled.join(', ')
}

// How often a promise that had already settled was rejected again while `run` ran. Up to Node 24, Node
// answers each time with code of its own, and on a stack a script has used up, that code overflows and
// Node prints the server's stack trace to stderr. Node tells a program only through a deprecated event,
// so a probe checks first that it still does. Where it doesn't, the count is `undefined`, not a 0 that
// would pass without looking. Node 25 removed the event (DEP0160).
const rejectedAgainDuring = async (run: () => Promise<unknown>): Promise<number | undefined> => {
    let rejectedAgain = 0
    const onSettledAgain = (type: string) => {
        if (type === 'reject') rejectedAgain++
    }

    // Node would warn about the event in the output of every run of this suite
    const noDeprecation: unknown = Reflect.get(process, 'noDeprecation')
    Reflect.set(process, 'noDeprecation', true)
    process.on('multipleResolves', onSettledAgain)
    try {
        const probe = Promise.withResolvers<never>()
        probe.promise.catch(() => {})
        probe.reject(new Error('first'))
        probe.reject(new Error('again'))

        await run()

        // Node sends the event once the current work is done
        await wait(0)
    } finally {
        process.off('multipleResolves', onSettledAgain)
        Reflect.set(process, 'noDeprecation', noDeprecation)
    }

    // Not even the probe was reported
    if (rejectedAgain === 0) return undefined
    return rejectedAgain - 1
}

// An entry a script may call, returning whatever the test needs
const readEntry = (handler: (args: { count?: number }) => Promise<unknown>) =>
    defineEntry({
        annotations: { readOnlyHint: true },
        args: z.object({ count: z.number().optional() }),
        res: z.any(),
        handler
    })

const SECOND_MS = 1000
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

const stuckCalls: ((value: unknown) => void)[] = []

const limitEntries = {
    ok: readEntry(async () => 'ok'),
    rows: readEntry(async ({ count = 0 }) =>
        Array.from({ length: count }, (_, id) => ({
            id,
            name: `Customer ${id}`,
            email: `c${id}@example.com`,
            total: id * 1.5,
            status: 'active'
        }))
    ),
    text: readEntry(async ({ count = 0 }) => 'x'.repeat(count)),
    // Rows of 8 KB
    wide: readEntry(async ({ count = 0 }) =>
        Array.from({ length: count }, (_, id) => ({ id, text: 'x'.repeat(8000) }))
    ),
    bigint: readEntry(async () => ({ total: 10n })),
    // A driver waiting for an answer holds on to its promise, so this does too
    stuck: readEntry(() => new Promise(resolve => stuckCalls.push(resolve)))
}

async function main() {
    console.log('\n--- tool_script sandbox ---\n')

    // First, because a sandbox that earlier scripts have grown already has the room
    await test('a large tool result works on the first run', async () => {
        const count = await runOver(limitEntries, `return (await callTool('rows', { count: 40000 })).length`)
        assert(count === 40000, `Expected 40000 rows, got ${JSON.stringify(count)}`)
    })

    // --- core: callTool returns real objects, script returns a projection ---

    await test('script fetches a tool and returns a computed projection', async () => {
        const result = (await runScriptTool(`
            const events = await callTool('analytics.events', {})
            const purchases = events.filter(e => e.type === 'purchase')
            return { total: events.length, purchases: purchases.length }
        `)) as { total: number; purchases: number }

        assert(result.total === 600, `Expected 600 events, got ${result.total}`)
        assert(result.purchases === 200, `Expected 200 purchases, got ${result.purchases}`)
    })

    await test('script can call multiple tools and join their results', async () => {
        const result = (await runScriptTool(`
            const products = await callTool('product.list', {})
            const events = await callTool('analytics.events', {})
            const revenue = events.filter(e => e.type === 'purchase').reduce((sum, e) => sum + e.amount, 0)
            return { productCount: products.length, revenue }
        `)) as { productCount: number; revenue: number }

        assert(result.productCount >= 3, `Expected at least 3 products, got ${result.productCount}`)
        assert(result.revenue > 0, `Expected positive revenue, got ${result.revenue}`)
    })

    // --- the whole point: per-call results are uncapped, only the return is capped ---

    await test('a large tool result exceeds the limit via tool_use but is usable inside tool_script', async () => {
        const original = config.maxToolOutputChars
        config.maxToolOutputChars = 5000
        try {
            // Direct fetch of the big dataset is rejected — it blows the (lowered) cap.
            await expectReject(
                () =>
                    handleToolCall(bridge, entries, { name: 'analytics.events', arguments: {} }, { context, headers }),
                'too large'
            )

            // The same fetch inside a script is fine — only the small return is measured.
            const count = (await runScriptTool(`
                const events = await callTool('analytics.events', {})
                return events.length
            `)) as number
            assert(count === 600, `Expected 600 events from inside the sandbox, got ${count}`)
        } finally {
            config.maxToolOutputChars = original
        }
    })

    await test('an oversized script return value is still rejected by the output limit', async () => {
        const original = config.maxToolOutputChars
        config.maxToolOutputChars = 5000
        try {
            await expectReject(() => runScriptTool(`return await callTool('analytics.events', {})`), 'too large')
        } finally {
            config.maxToolOutputChars = original
        }
    })

    await test('an oversized script return says to reduce inside the script, not to retry with tool_script', async () => {
        const original = config.maxToolOutputChars
        config.maxToolOutputChars = 5000
        try {
            // The model is already in the sandbox; sending it back to tool_script would loop.
            await expectReject(
                () => runScriptTool(`return await callTool('analytics.events', {})`),
                'Reduce it further inside the script'
            )
        } finally {
            config.maxToolOutputChars = original
        }
    })

    // --- call budget ---

    await test('a script exceeding maxToolCalls is rejected on the call that crosses the budget', async () => {
        const original = config.script.maxToolCalls
        config.script.maxToolCalls = 3
        try {
            await expectReject(
                () =>
                    runScriptTool(`
                        for (let index = 0; index < 10; index++) await callTool('product.fetch', { id: 1 })
                        return 'never reached'
                    `),
                'exceeded maxToolCalls'
            )
        } finally {
            config.script.maxToolCalls = original
        }
    })

    await test('a script can catch the budget error and still return what it gathered', async () => {
        const original = config.script.maxToolCalls
        config.script.maxToolCalls = 3
        try {
            // Rejecting the offending call rather than killing the run is what makes this
            // possible — the script keeps the results it already has.
            const fetched = (await runScriptTool(`
                const products = []
                try {
                    for (let index = 0; index < 10; index++) {
                        products.push(await callTool('product.fetch', { id: 1 }))
                    }
                } catch (error) {
                    return products.length
                }
                return products.length
            `)) as number
            assert(fetched === 3, `Expected 3 products before the budget tripped, got ${fetched}`)
        } finally {
            config.script.maxToolCalls = original
        }
    })

    await test('a failed callTool rejects with a real Error, so error.message works in the sandbox', async () => {
        // Recovering from a failed call is the point of rejecting one rather than killing the
        // run. A bare string rejection would leave the idiomatic `error.message` undefined.
        const message = (await runScriptTool(`
            try {
                await callTool('product.fetch', { id: 'not-a-number' })
                return 'no rejection'
            } catch (error) {
                return { isError: error instanceof Error, message: error.message }
            }
        `)) as { isError: boolean; message: string }
        assert(message.isError, 'callTool should reject with an Error instance')
        assert(typeof message.message === 'string' && message.message.length > 0, 'error.message must be readable')
    })

    await test('maxToolCalls set to 0 disables the budget', async () => {
        const original = config.script.maxToolCalls
        config.script.maxToolCalls = 0
        try {
            const count = (await runScriptTool(`
                let calls = 0
                for (let index = 0; index < 8; index++) {
                    await callTool('product.fetch', { id: 1 })
                    calls++
                }
                return calls
            `)) as number
            assert(count === 8, `Expected 8 uncapped calls, got ${count}`)
        } finally {
            config.script.maxToolCalls = original
        }
    })

    // --- visibility + middleware still apply to callTool ---

    await test('callTool cannot reach an mcp:false entry on the mcp surface', async () => {
        await expectReject(
            () => runScriptTool(`return await callTool('user.remove', { id: 1 })`, { surface: 'mcp' }),
            'Tool not found: user.remove'
        )
    })

    // An inherited Object.prototype member used to resolve as an entry, so `constructor`
    // ran `Object(args)` from inside the sandbox.
    await test('callTool cannot reach an inherited prototype member by name', async () => {
        for (const name of ['constructor', 'toString', '__proto__'])
            await expectReject(
                () => runScriptTool(`return await callTool('${name}', {})`, { surface: 'mcp' }),
                `Tool not found: ${name}`
            )
    })

    await test('an internal error inside callTool reaches the script as "Internal server error"', async () => {
        const message = (await runScriptTool(`
            try {
                await callTool('user.refuse', { as: 'unhandled' })
                return 'no rejection'
            } catch (error) {
                return error.message
            }
        `)) as string
        assert(message === 'Internal server error', `Leaked or wrong text: "${message}"`)
    })

    // tool_script is listed as read-only, so a client may auto-approve it; a write through it
    // would break that promise
    await test('callTool refuses an entry not marked readOnlyHint, by either name', async () => {
        for (const name of ['user.create', 'user_create'])
            await expectReject(
                () => runScriptTool(`return await callTool('${name}', { name: 'X', email: 'x@x.com' })`),
                'can only call read-only tools'
            )
    })

    // Most entries that write, such as a delete or a payment, carry no annotations at all. A check for
    // `readOnlyHint === false` reads the same, and would let a script call every one of them.
    await test('callTool refuses an entry with no readOnlyHint, and its handler never runs', async () => {
        let writes = 0
        const write = {
            args: z.object({}),
            res: z.any(),
            handler: async () => {
                writes++
                return 'done'
            }
        }
        const unmarkedEntries = {
            'account.delete': defineEntry(write),
            'account.wipe': defineEntry({ ...write, annotations: {} })
        }

        for (const name of Object.keys(unmarkedEntries))
            await expectReject(
                () => runOver(unmarkedEntries, `return await callTool('${name}', {})`),
                'can only call read-only tools'
            )
        assert(writes === 0, `A handler ran ${writes} times`)
    })

    // Reading or logging one of these throws again
    await test('an error that cannot be read or logged fails its callTool, and the process goes on', async () => {
        const revoked = Proxy.revocable({}, {})
        revoked.revoke()
        const unreadable = {
            [inspect.custom]: () => {
                throw new Error('no text today')
            }
        }
        const unhandled = await unhandledDuring(async () => {
            for (const thrown of [revoked.proxy, unreadable]) {
                const failing = readEntry(async () => {
                    throw thrown
                })
                const { message } = await failureOf(() =>
                    withLimits({ timeoutMs: 500 }, () => runOver({ failing }, `return await callTool('failing')`))
                )
                assert(message === 'Internal server error', `Unexpected message "${message}"`)
            }
        })
        assert(!unhandled, `Nobody listened for: ${unhandled}`)
    })

    await test('callTool accepts a read-only entry by its wire name', async () => {
        const product = (await runScriptTool(`return await callTool('product_fetch', { id: 1 })`)) as { id: number }
        assert(product.id === 1, `Expected product 1, got ${JSON.stringify(product)}`)
    })

    await test('callTool is denied by auth middleware when headers are missing', async () => {
        await expectReject(
            () => runScriptTool(`return await callTool('user.fetch', { id: 1 })`, { headers: {} }),
            'Unauthorized'
        )
    })

    await test('a Zod validation error inside callTool surfaces to the script', async () => {
        await expectReject(() => runScriptTool(`return await callTool('user.fetch', { id: 0 })`), '')
    })

    // --- resource limits ---

    await test('an infinite loop is stopped by the timeout', async () => {
        const original = config.script.timeoutMs
        config.script.timeoutMs = 200
        try {
            await expectReject(() => runScriptTool(`while (true) {}`), '')
        } finally {
            config.script.timeoutMs = original
        }
    })

    // The interrupt handler only runs while guest code executes, so a script parked on a slow
    // callTool used to outlive its deadline until the call came back
    await test('the timeout also covers time spent awaiting callTool', async () => {
        const slowEntries = {
            'slow.wait': defineEntry({
                annotations: { readOnlyHint: true },
                res: z.object({ done: z.boolean() }),
                handler: async () => {
                    await new Promise(resolve => setTimeout(resolve, 1500))
                    return { done: true }
                }
            })
        }
        const original = config.script.timeoutMs
        config.script.timeoutMs = 200
        const startedAt = Date.now()
        try {
            await expectReject(
                () =>
                    handleToolCall(
                        defineBridge(slowEntries),
                        slowEntries,
                        { name: 'tool_script', arguments: { code: `return await callTool('slow_wait', {})` } },
                        { context, headers }
                    ),
                'timed out'
            )
            assert(Date.now() - startedAt < 1000, `The run took ${Date.now() - startedAt} ms, past its deadline`)
        } finally {
            config.script.timeoutMs = original
        }
    })

    await test('runaway memory allocation is stopped by the memory limit', async () => {
        const original = config.script.memoryBytes
        config.script.memoryBytes = 2 * 1024 * 1024
        try {
            await expectReject(() => runScriptTool(`let s = 'x'; while (true) { s += s }`), '')
        } finally {
            config.script.memoryBytes = original
        }
    })

    // One builtin call can run for hours without QuickJS ever looking at the clock. This one takes
    // seconds, so without a timeout around it the test fails instead of hanging.
    const SLOW_BUILTIN = `[].includes.call({ length: 2 ** 28 }, 1)`
    const SLOW_SCRIPTS: Record<string, string> = {
        'in the script': `return ${SLOW_BUILTIN}`,
        'after a callTool': `await callTool('ok', {}); return ${SLOW_BUILTIN}`,
        'in a getter of the thrown error': `throw { get message() { return ${SLOW_BUILTIN} } }`,
        'in toJSON of the returned value': `return { toJSON: () => ${SLOW_BUILTIN} }`,
        'in Promise.resolve': `Promise.resolve = () => ${SLOW_BUILTIN}; return 1`,
        'in a setter callTool errors go through': `
            Object.defineProperty(Error.prototype, 'message', { set() { ${SLOW_BUILTIN} } })
            return await callTool('missing', {})
        `
    }
    for (const [place, code] of Object.entries(SLOW_SCRIPTS))
        await test(`a builtin that never checks the clock is cut off: ${place}`, async () => {
            const { message, elapsedMs } = await failureOf(() =>
                withLimits({ timeoutMs: 200 }, () => runOver(limitEntries, code))
            )
            assert(message === 'Script timed out after 200 ms', `Unexpected message "${message}"`)
            assert(elapsedMs < SECOND_MS, `The script held the server for ${elapsedMs} ms`)
        })

    await test('a script interrupted while the server asks for its result leaves the process running', async () => {
        const unhandled = await unhandledDuring(async () => {
            const { message } = await failureOf(() =>
                withLimits({ timeoutMs: 200 }, () =>
                    runOver(limitEntries, `Promise.prototype.then = () => { while (true) {} }; return 1`)
                )
            )
            assert(message === 'Script timed out after 200 ms', `Unexpected message "${message}"`)
        })
        assert(!unhandled, `Nobody listened for: ${unhandled}`)
    })

    await test('a return value cut short by the timeout is a timeout, not "[object Object]"', async () => {
        const { message } = await failureOf(() =>
            withLimits({ timeoutMs: 200 }, () =>
                runOver(limitEntries, `return { rows: 1, toJSON() { while (true) {} } }`)
            )
        )
        assert(message === 'Script timed out after 200 ms', `Unexpected message "${message}"`)
    })

    await test("the timeout never cuts off the app's own code, also when it blocks", async () => {
        const finished: string[] = []
        const block = (place: string) => {
            const startedAt = Date.now()
            while (Date.now() - startedAt < 500);
            finished.push(place)
        }
        createMiddleware('blocking.*', async () => block('middleware'))
        const entry = {
            ...readEntry(async () => block('handler')),
            // The first code of the app a callTool reaches, before anything is awaited
            get annotations() {
                if (!finished.length) block('entry')
                return { readOnlyHint: true }
            }
        }
        await expectReject(
            () =>
                withLimits({ timeoutMs: 200 }, () =>
                    runOver({ 'blocking.read': entry }, `return await callTool('blocking_read', {})`)
                ),
            'timed out'
        )
        assert(finished.join() === 'entry,middleware,handler', `Only these ran to their end: "${finished.join()}"`)
    })

    await test('memory a script takes in typed arrays and strings counts towards memoryBytes', async () => {
        for (const block of ['new Uint8Array(2 ** 20).fill(1)', `'x'.repeat(2 ** 20) + blocks.length`])
            await expectReject(
                () =>
                    runOver(
                        limitEntries,
                        `const blocks = []; while (blocks.length < 1500) blocks.push(${block}); return blocks.length`
                    ),
                'out of memory'
            )
    })

    // What a script passes to callTool is copied into the server's own memory, which memoryBytes doesn't
    // cover, and a call it made is work for the server, which timeoutMs can't stop
    const BIG = `const big = 'x'.repeat(2e7);`
    const FLOODS: Record<string, string> = {
        'names of 20 MB': `${BIG} for (let call = 0; call < 50; call++) callTool(big, {}).catch(() => 0); return 1`,
        'arguments of 20 MB': `${BIG} for (let call = 0; call < 50; call++) __callToolRaw('a', big, () => 0, () => 0)`,
        'names that only become 20 MB of text when read': `
            ${BIG} for (let call = 0; call < 50; call++) __callToolRaw({ toString: () => big + call }, '{}')
        `,
        'calls without end': `for (;;) { try { __callToolRaw('a', '{}', () => 0, () => 0) } catch {} }`
    }
    for (const [flood, code] of Object.entries(FLOODS))
        await test(`a script can't flood the server with ${flood}`, async () => {
            const { message, elapsedMs, peakMB } = await costOf(code)
            assert(peakMB < 500, `The server took ${peakMB} MB (${message})`)
            assert(elapsedMs < 6 * SECOND_MS, `The server was held up for ${elapsedMs} ms (${message})`)
        })

    await test('without a call budget, calls that still wait at the timeout are never made', async () => {
        let runs = 0
        const counted = {
            counted: defineEntry({ annotations: { readOnlyHint: true }, res: z.any(), handler: async () => ++runs })
        }
        const { message } = await failureOf(() =>
            withLimits({ timeoutMs: 200, maxToolCalls: 0 }, () => runOver(counted, `for (;;) callTool('counted')`))
        )
        assert(message === 'Script timed out after 200 ms', `Unexpected message "${message}"`)

        await wait(50)
        assert(runs === 0, `The script was over, and ${runs} of its calls still ran`)
    })

    // The timer that ends a script can't fire while the server works through the calls it made, and
    // checking their arguments is such work too
    await test('calls made at once stop at the timeout, however long each one blocks', async () => {
        let runs = 0
        const block = () => {
            const startedAt = Date.now()
            while (Date.now() - startedAt < 100);
            runs++
        }
        const handlers = [
            async () => block(),
            // No answer yet when the next call starts, as with a query after some work. Then only the clock
            // stops the calls, as their script doesn't hear back from any of them in time.
            async () => {
                block()
                await wait(5)
            }
        ]

        for (const [index, handler] of handlers.entries()) {
            runs = 0
            const { message, elapsedMs } = await failureOf(() =>
                withLimits({ timeoutMs: 300 }, () =>
                    runOver(
                        { blocking: readEntry(handler) },
                        `await Promise.all(Array.from({ length: 12 }, () => callTool('blocking')))`
                    )
                )
            )
            assert(message === 'Script timed out after 300 ms', `${index}: unexpected message "${message}"`)
            assert(
                elapsedMs < 700 && runs < 5,
                `${index}: ${runs} calls ran, and held up the server for ${elapsedMs} ms`
            )
        }
    })

    // A sandbox addresses sizes with 32 bits, in which 4 GB is 0
    await test('a memoryBytes larger than a sandbox can get still runs scripts', async () => {
        for (const memoryBytes of [4 * 2 ** 30, Infinity]) {
            const result = await withLimits({ memoryBytes }, () =>
                runOver(limitEntries, `return await callTool('ok', {})`)
            )
            assert(result === 'ok', `${memoryBytes}: got ${JSON.stringify(result)}`)
        }
    })

    await test('a tool result the sandbox has no room for is "out of memory", at once', async () => {
        const { message, elapsedMs } = await failureOf(() =>
            runOver(
                limitEntries,
                `const held = 'x'.repeat(40e6); return (await callTool('text', { count: 50e6 })).length + held.length`
            )
        )
        assert(message.includes('out of memory'), `Unexpected message "${message}"`)
        assert(elapsedMs < 4 * SECOND_MS, `It took ${elapsedMs} ms, so only the timeout ended it`)
    })

    // Refused calls fill the sandbox with their errors, and then the library breaks off in the middle of
    // making the next one
    await test('a script that broke its own sandbox is told so, not that the server failed', async () => {
        for (const call of [`callTool('a')`, `callTool('a', {})`, `callTool('abc', { a: 1 })`]) {
            const { message } = await failureOf(() => runScriptTool(`for (;;) ${call}.catch(() => 0)`))
            assert(/out of memory|timed out/.test(message), `${call}: unexpected message "${message}"`)
        }
    })

    // Each script takes memory of its own, so a few dozen at once used to end the process
    await test('ten scripts run at once, the next is refused, and their places come free again', async () => {
        const gate = Promise.withResolvers<string>()
        const gated = { gated: readEntry(() => gate.promise) }
        const running = Array.from({ length: 10 }, () => runOver(gated, `return await callTool('gated', {})`))

        const refused: unknown = await Promise.race([
            runOver(gated, `return 'ran'`).catch((error: unknown) => error),
            wait(SECOND_MS)
        ])
        gate.resolve('open')
        const results = await Promise.all(running)

        assert(refused instanceof BridgeError, `The eleventh was not refused: ${JSON.stringify(refused)}`)
        const { status, message } = refused as BridgeError
        assert(
            status === 429 && message === 'Too many scripts are running. Try again in a moment.',
            `Unexpected refusal ${status} "${message}"`
        )
        assert(
            results.every(result => result === 'open'),
            `The ten running scripts gave ${JSON.stringify(results)}`
        )

        // However a script ends, its place is free again
        for (let run = 0; run < 11; run++) await expectReject(() => runOver(gated, `throw new Error('boom')`), 'boom')
        assert((await runOver(gated, `return 'ran'`)) === 'ran', 'No script runs after the ten have ended')
    })

    await test('ten endless scripts started together are over after one timeout, not ten', async () => {
        const startedAt = Date.now()
        await withLimits({ timeoutMs: 300 }, () =>
            Promise.all(
                Array.from({ length: 10 }, () => expectReject(() => runOver(limitEntries, `for (;;);`), 'timed out'))
            )
        )
        const elapsedMs = Date.now() - startedAt
        assert(elapsedMs < SECOND_MS, `They held up the server for ${elapsedMs} ms`)
    })

    // Forty small requests used to hold up the server for 200 seconds, and none of them was refused
    await test('endless scripts in requests of their own are over after one timeout as well', async () => {
        const { message, elapsedMs } = await costOf(`for (;;);`, { scripts: 6, timeoutMs: 300 })
        assert(message === 'Script timed out after 300 ms', `Unexpected message "${message}"`)
        assert(elapsedMs < SECOND_MS, `They held up the server for ${elapsedMs} ms`)
    })

    await test('a script that had to wait for another one gets no extra time', async () => {
        const { message, elapsedMs } = await withLimits({ timeoutMs: 500 }, async () => {
            const busy = runOver(limitEntries, `const end = Date.now() + 400; while (Date.now() < end); return 'done'`)
            const waiting = failureOf(() => runOver(limitEntries, `return await callTool('stuck', {})`))
            assert((await busy) === 'done', 'The first script did not finish')
            return waiting
        })
        assert(message === 'Script timed out after 500 ms', `Unexpected message "${message}"`)
        assert(elapsedMs < 700, `It ended after ${elapsedMs} ms`)
    })

    // Fills the sandbox, then calls until its time is up. Past the first calls, there is no room left even
    // for the error that refuses one.
    const callsFromFullSandbox = `
        const held = []
        for (const length of [5000, 50, 1])
            try { for (;;) held.push('x'.repeat(length) + held.length) } catch {}
        for (;;) try { __callToolRaw('ok', '{}', 1, 1) } catch {}
    `

    // With no room left even for the error, the library logged one for each call: 27 MB in five seconds
    await test("a script with a full sandbox can't flood the server's log", async () => {
        const logged: unknown[][] = []
        const { error: logError } = console
        console.error = (...values: unknown[]) => void logged.push(values)
        try {
            const unhandled = await unhandledDuring(() =>
                withLimits({ timeoutMs: 1000, memoryBytes: 2 ** 20 }, () =>
                    failureOf(() => runOver(limitEntries, callsFromFullSandbox))
                )
            )
            assert(!unhandled, `Nobody listened for: ${unhandled}`)
        } finally {
            console.error = logError
        }
        assert(logged.length === 0, `It logged ${logged.length} errors, the first one "${logged[0]?.join(' ')}"`)
    })

    // Each of those calls ended the run again. Once a script had used up the stack, Node printed the
    // server's stack trace to stderr for it, past `tbConfig.logs`: "Exception in PromiseRejectCallback".
    await test('a run that fails on every call is ended once', async () => {
        const rejectedAgain = await rejectedAgainDuring(() =>
            withLimits({ timeoutMs: 300, memoryBytes: 2 ** 20 }, () =>
                failureOf(() => runOver(limitEntries, callsFromFullSandbox))
            )
        )
        if (rejectedAgain === undefined) {
            // Up to Node 24 the event is there, so a probe it never reported is broken, and would skip the count
            assert(NODE_MAJOR >= 25, 'Node reports a promise rejected after it settled, but not the probe')
            note('runs no code for a promise rejected after it settled, so there is nothing to count')
            return
        }

        note('runs code for a promise rejected after it settled, so each time is counted')
        assert(rejectedAgain === 0, `The run was ended ${rejectedAgain} more times`)
    })

    await test('runaway recursion is a "stack overflow" the script can catch', async () => {
        const caught = await runOver(
            limitEntries,
            `const down = depth => down(depth + 1); try { return down(0) } catch (error) { return error.message }`
        )
        assert(caught === 'stack overflow', `Expected "stack overflow", got ${JSON.stringify(caught)}`)
    })

    await test('scripts with runaway recursion leave the sandbox working for everyone else', async () => {
        for (let run = 0; run < 20; run++)
            await expectReject(() => runScriptTool(`const down = depth => down(depth + 1); return down(0)`), '')

        const sum = await runScriptTool(`return 1 + 1`)
        assert(sum === 2, `Expected 2, got ${JSON.stringify(sum)}`)
    })

    await test("recursion too deep for Node itself is the script's error, not a server error", async () => {
        await expectReject(
            () => runOver(limitEntries, `return JSON.parse('['.repeat(1e6) + ']'.repeat(1e6)).length`),
            'stack overflow'
        )
    })

    // A handler can go on long after its script was cut off, and must not hold that script's memory
    await test('a script that timed out gives its memory back while its callTool still runs', async () => {
        const before = process.memoryUsage().rss
        const code = `globalThis.held = 'x'.repeat(40e6); await callTool('stuck', {})`
        await withLimits({ timeoutMs: 1000 }, () =>
            Promise.all(Array.from({ length: 10 }, () => expectReject(() => runOver(limitEntries, code), 'timed out')))
        )
        collectGarbage()
        // Freed memory goes back to the system a moment later
        await wait(200)
        const grownMB = (process.memoryUsage().rss - before) / 2 ** 20
        assert(grownMB < 200, `10 ended scripts still hold ${Math.round(grownMB)} MB`)
    })

    // 30,000 calls fill the sandbox in small steps, so some of them are what makes its memory grow
    await test('a callTool made while the memory of the sandbox grows is not lost', async () => {
        const failed = await withLimits({ maxToolCalls: 0 }, () =>
            runOver(
                limitEntries,
                `
                const failed = []
                for (let call = 0; call < 30000; call++)
                    callTool('stuck', {}).catch(error => failed.push(error.message))
                for (let turn = 0; turn < 100; turn++) await null
                return failed
            `
            )
        )
        assert(JSON.stringify(failed) === '[]', `Calls failed with ${JSON.stringify(failed)}`)
    })

    await test('a result JSON cannot hold rejects its callTool, and the script can go on', async () => {
        const { message, elapsedMs } = (await runOver(
            limitEntries,
            `
            const startedAt = Date.now()
            try { await callTool('bigint', {}) } catch (error) {
                return { message: error.message, elapsedMs: Date.now() - startedAt }
            }
        `
        )) as { message: string; elapsedMs: number }
        assert(message === 'Internal server error', `Unexpected message "${message}"`)
        assert(elapsedMs < SECOND_MS, `The call took ${elapsedMs} ms to reject`)
    })

    // Zod makes an object for every bad item, so arguments of a few MB, which a one-line script can
    // build, used to take more memory than the process has
    await test('callTool refuses arguments a direct call could not send', async () => {
        const countEntry = readEntry(async () => 'ran')
        const message = await runOver(
            { count: countEntry },
            `try { return await callTool('count', { list: 'x'.repeat(300000) }) } catch (error) { return error.message }`
        )
        assert(
            message === 'callTool("count") arguments are too large (300011 characters, limit 262144)',
            `Unexpected message ${JSON.stringify(message)}`
        )
    })

    // The server keeps the arguments of a call until its handler is done. Fifty calls with the largest
    // ones, in each of ten scripts, used to take more memory than the process has.
    await test('calls still running share one limit on their arguments, which comes free again', async () => {
        const gate = Promise.withResolvers<string>()
        const gated = { gated: readEntry(() => gate.promise), quick: readEntry(async () => gate.resolve('ran')) }
        const outcomes = await runOver(
            gated,
            `
            const text = 'x'.repeat(100000)
            const large = () => callTool('gated', { text }).catch(error => error.message)
            const first = [large(), large()]
            const refused = await Promise.race([large(), callTool('quick')])
            return [refused, ...await Promise.all(first), await large()]
        `
        )
        const expected = [
            'callTool("gated") arguments are too large (100011 characters, limit 62122 until other calls finish)',
            'ran',
            'ran',
            'ran'
        ]
        assert(isDeepStrictEqual(outcomes, expected), `Got ${JSON.stringify(outcomes)}`)
    })

    // Copying text out of a full sandbox gives an empty one, which is no arguments at all
    await test('callTool never runs with arguments the sandbox had no room to pass on', async () => {
        const lost: unknown[] = []
        const echo = defineEntry({
            annotations: { readOnlyHint: true },
            args: z.object({ text: z.string().optional() }),
            res: z.any(),
            handler: async args => {
                if (args.text?.length !== 80000) lost.push(args)
                return 'ran'
            }
        })
        const outcomes = new Set<unknown>()
        for (const freed of [0, 16, 20, 24, 28, 32, 36, 60])
            outcomes.add(
                await runOver(
                    { echo },
                    `
                    const text = '\u4e00'.repeat(80000)
                    const held = []
                    try { for (;;) held.push('y'.repeat(10000) + held.length) } catch {}
                    held.length -= ${freed}
                    try { return await callTool('echo', { text }) } catch (error) { return error.message }
                `
                )
            )
        assert(lost.length === 0, `The handler got ${JSON.stringify(lost)}`)
        assert(outcomes.has('ran') && outcomes.has('out of memory'), `Got only ${[...outcomes]}`)
    })

    await test('a thrown error is cut, so it is no way around the output limit', async () => {
        const { message } = await failureOf(() => runScriptTool(`throw new Error('x'.repeat(1e6))`))
        assert(message.length <= 2000, `The error has ${message.length} characters`)
    })

    await test('an error without a message still says that the script threw', async () => {
        for (const thrown of [
            'new Error()',
            `''`,
            `new Error('x'.repeat(3e7))`,
            '{ code: 5 }',
            'null',
            'undefined',
            // Runs out of memory inside the builtin
            `'a'.repeat(1e7).localeCompare('b'.repeat(1e7))`
        ]) {
            const { message } = await failureOf(() => runScriptTool(`throw ${thrown}`))
            assert(message.startsWith('Script threw'), `${thrown}: unexpected message "${message}"`)
        }
    })

    // The library copies what a script threw onto an error of its own, and with it the prototype
    await test("a thrown value can't pass for a fault of the server", async () => {
        const thrown: unknown = await runOver(
            limitEntries,
            `throw JSON.parse('{ "name": "Oops", "message": "boom", "__proto__": {} }')`
        ).catch((error: unknown) => error)
        assert(
            thrown instanceof BridgeError && thrown.status === 400 && thrown.message === 'Oops: boom',
            `Expected a 400 "Oops: boom", got ${String(thrown)}`
        )
    })

    // --- what a script returns ---

    // QuickJS's own way to read a value falls back to String(value) when it can't make JSON of it, and
    // that came back as the script's answer: '' or '[object Object],[object Object],…'
    await test('a return value too large to turn into JSON is an error, never another value', async () => {
        for (const rows of [2500, 3000, 3500, 4000, 4500, 5000])
            for (const source of [
                `Array.from({ length: ${rows} }, (_, id) => ({ id, text: 'x'.repeat(8000) + id }))`,
                `await callTool('wide', { count: ${rows} })`
            ]) {
                const { message } = await failureOf(() => runOver(limitEntries, `return ${source}`))
                assert(/too large|out of memory/.test(message), `${source}: ${message}`)
            }
    })

    await test('a return value JSON cannot hold is an error that says why', async () => {
        for (const [value, expected] of [
            ['{ total: 10n }', 'BigInt'],
            ['10n', 'BigInt'],
            ['[1n, { a: 1 }]', 'BigInt'],
            ['(() => { const loop = {}; loop.self = loop; return loop })()', 'circular'],
            [`{ toJSON() { throw new Error('no JSON today') } }`, 'no JSON today'],
            ['() => 1', 'function'],
            [`Symbol('a')`, 'symbol']
        ])
            await expectReject(() => runOver(limitEntries, `return ${value}`), expected)
    })

    // The script turns its value into JSON with its own JSON.stringify, which it can replace. Reading that
    // text failed with a 500, and logged a stack that carried the script's line breaks.
    await test("a return value that isn't JSON when it leaves the sandbox is refused, and nothing is logged", async () => {
        const logged: unknown[][] = []
        const { error: logError } = console
        console.error = (...values: unknown[]) => void logged.push(values)
        let thrown: unknown
        try {
            thrown = await runOver(limitEntries, `JSON.stringify = () => 'x\\nERROR | forged'; return 1`).catch(
                (error: unknown) => error
            )
        } finally {
            console.error = logError
        }
        assert(
            thrown instanceof BridgeError &&
                thrown.status === 400 &&
                thrown.message === 'The script returned a value that is not JSON',
            `Expected a 400 that says why, got ${String(thrown)}`
        )
        assert(logged.length === 0, `It logged "${logged[0]?.join(' ')}"`)
    })

    // Node reads JSON of any depth. Up to Node 24 it can't write it back: the surface that sent such a value
    // on failed with a 500, and logged it as a fault of the server. Node 26 writes it, so the value comes back.
    await test("a return value too deep for the server to send on is the script's recursion", async () => {
        const depth = 40000
        const result = await runOver(
            limitEntries,
            `JSON.stringify = () => '['.repeat(${depth}) + ']'.repeat(${depth}); return 1`
        ).catch((error: unknown) => error)

        if (writesJsonNested(depth)) {
            note(`writes JSON ${depth} arrays deep, so the value comes back whole`)
            assert(
                nestedArraysIn(result) === depth,
                `Expected ${depth} nested arrays, got ${result instanceof Error ? result.message : 'another value'}`
            )
        } else {
            note(`can't write JSON ${depth} arrays deep, so the script is told it recursed too deep`)
            assert(
                result instanceof BridgeError &&
                    result.status === 400 &&
                    result.message === 'InternalError: stack overflow',
                `Expected a 400 "stack overflow", got ${result instanceof Error ? result.message : 'a value'}`
            )
        }

        const sum = await runOver(limitEntries, `return 1 + 1`)
        assert(sum === 2, `The next script got ${JSON.stringify(sum)}, not 2`)
    })

    await test('every value JSON can hold is returned as it is', async () => {
        const values: [string, unknown][] = [
            [`'text'`, 'text'],
            [`''`, ''],
            ['0', 0],
            ['false', false],
            ['null', null],
            ['undefined', undefined],
            ['[1, [2, { a: null }]]', [1, [2, { a: null }]]],
            [`'\u4e00 \u{1f600} \0 "'`, '\u4e00 \u{1f600} \0 "'],
            ['new Date(0)', '1970-01-01T00:00:00.000Z']
        ]
        for (const [source, expected] of values) {
            const result = await runOver(limitEntries, `return ${source}`)
            assert(isDeepStrictEqual(result, expected), `${source}: got ${JSON.stringify(result)}`)
        }
    })

    // `catch (error) { return error }` is how a model reports what went wrong
    await test('a returned error keeps its name and message', async () => {
        const result = await runOver(limitEntries, `try { null.x } catch (error) { return error }`)
        const { name, message } = result as { name: string; message: string }
        assert(name === 'TypeError' && message.includes('null'), `Got ${JSON.stringify(result)}`)
    })

    // --- res and visibility, as on a direct call ---

    await test('a field res does not declare never reaches a script on MCP', async () => {
        const account = defineEntry({
            annotations: { readOnlyHint: true },
            res: z.object({ id: z.number() }),
            // What a careless handler returns: a whole database row
            handler: async (): Promise<{ id: number }> => JSON.parse('{"id":1,"passwordHash":"secret"}')
        })
        const seen = await runOver({ account }, `return await callTool('account', {})`, 'mcp')
        assert(JSON.stringify(seen) === '{"id":1}', `The script saw ${JSON.stringify(seen)}`)
    })

    await test('a result that fails res rejects the callTool on MCP', async () => {
        const broken = defineEntry({
            annotations: { readOnlyHint: true },
            res: z.object({ id: z.number() }),
            handler: async () => JSON.parse('{"id":"not-a-number"}')
        })
        await expectReject(
            () => runOver({ broken }, `return await callTool('broken', {})`, 'mcp'),
            'Result did not match the declared schema'
        )
    })

    await test('a hidden entry never stands in front of a visible one with the same wire name', async () => {
        const hidden = { ...readEntry(async () => 'hidden'), mcp: false, llm: false }
        const visible = readEntry(async () => 'visible')
        const answer = await runOver(
            { 'stock.item_list': hidden, 'stock_item.list': visible },
            `return await callTool('stock_item_list', {})`
        )
        assert(answer === 'visible', `Expected the visible entry, got ${JSON.stringify(answer)}`)
    })

    // --- gating ---

    await test('tool_script call is rejected when disabled', async () => {
        config.script.enabled = false
        try {
            await expectReject(() => runScriptTool(`return 1`), 'Tool not found: tool_script')
        } finally {
            config.script.enabled = true
        }
    })

    await test('tool_script call is rejected on a surface not in config.script.surfaces', async () => {
        config.script.surfaces = ['llm']
        try {
            await expectReject(() => runScriptTool(`return 1`, { surface: 'mcp' }), 'Tool not found: tool_script')
        } finally {
            config.script.surfaces = ['llm', 'mcp']
        }
    })

    // --- input validation ---

    await test('empty code is rejected', async () => {
        await expectReject(() => runScriptTool(`   `), 'non-empty')
    })

    await test('a thrown error inside the script surfaces to the caller, with its name', async () => {
        await expectReject(() => runScriptTool(`throw new Error('boom')`), 'boom')
        // Without the name, the text of this one says too little to fix the script
        await expectReject(() => runScriptTool(`return missing.length`), 'ReferenceError: ')
    })

    await test('callTool needs no arguments, and a tool that returns nothing gives null', async () => {
        const nothing = { 'cache.warm': readEntry(async () => undefined) }
        const result = await runOver(nothing, `return { warmed: await callTool('cache_warm') }`)
        assert(JSON.stringify(result) === '{"warmed":null}', `Got ${JSON.stringify(result)}`)
    })

    // --- regressions ---

    await test('a fire-and-forget callTool that outlives the script does not crash', async () => {
        // The script starts a tool call but never awaits it and returns immediately, so the
        // context is disposed while the host call is still in flight. Its late settlement must
        // not touch the disposed VM (which would throw an unhandled rejection).
        const result = (await runScriptTool(`callTool('analytics.events', {}); return 'done'`)) as string
        assert(result === 'done', `Expected "done", got ${result}`)
        // Give the leaked host promise time to settle against the now-disposed context.
        await new Promise(resolve => setTimeout(resolve, 50))
    })

    await test('code ending in a line comment still runs', async () => {
        const result = (await runScriptTool(`return 42 // the answer`)) as number
        assert(result === 42, `Expected 42, got ${result}`)
    })

    // --- reserved name ---

    await test('defineBridge rejects an entry named tool_script', () => {
        let threw = false
        try {
            defineBridge({
                tool_script: entries['analytics.events']
            })
        } catch (error: unknown) {
            threw = true
            const message = error instanceof Error ? error.message : String(error)
            assert(message.includes('reserved'), `Expected a "reserved" error, got: ${message}`)
        }
        assert(threw, 'Expected defineBridge to reject the reserved name')
    })

    console.log(`\n--- Results: ${passed} passed, ${failed} failed ---\n`)
    process.exit(failed > 0 ? 1 : 0)
}

// Garbage goes when V8 likes, so the test asks for it. The flag makes `gc` exist in contexts made later.
function collectGarbage(): void {
    setFlagsFromString('--expose-gc')
    runInNewContext('gc')()
}

// Whether this Node can write JSON of arrays nested this deep. Up to Node 24 it runs out of stack a few
// thousand deep; Node 26 has no such limit.
function writesJsonNested(depth: number): boolean {
    try {
        JSON.stringify(JSON.parse('['.repeat(depth) + ']'.repeat(depth)))
        return true
    } catch (error: unknown) {
        if (error instanceof RangeError) return false
        throw error
    }
}

// How many arrays a value holds, each the only item of the one before, down to an empty one; -1 for any
// other shape. A loop, since a recursive walk would overflow on the depth it checks.
function nestedArraysIn(value: unknown): number {
    let depth = 0
    let current: unknown = value
    while (Array.isArray(current) && current.length === 1) {
        depth++
        current = current[0]
    }
    return Array.isArray(current) && current.length === 0 ? depth + 1 : -1
}

// Until the last line of main(): a test that never settles would end the process early, with a 0
process.exitCode = 1
main()
