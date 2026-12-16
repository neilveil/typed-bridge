/**
 * Tests for the HTTP bridge: error logs and results.
 * Each one starts its own server on a port the OS assigns, so unlike `test:bridge` it needs no
 * demo server.
 *
 * Run: `npm run test:http`
 */

import { once } from 'node:events'
import { Server as HttpServer } from 'node:http'
import { Server } from 'node:net'
import { createBridge, createMiddleware, defineBridge, defineEntry, notFound, tbConfig, z } from '../src'

const entries = {
    'log.notFound': defineEntry({
        args: z.object({ id: z.number() }),
        res: z.any(),
        handler: async args => {
            throw notFound(`No record ${args.id}`)
        }
    }),
    'log.broken': defineEntry({
        res: z.any(),
        handler: async () => {
            throw new Error('connection refused by db-1')
        }
    }),
    // Outside `log.*`, so its context stays plain and only the args are unusual
    'args.strict': defineEntry({
        args: z.object({ id: z.number() }),
        res: z.any(),
        handler: async args => args
    }),
    'result.false': defineEntry({ res: z.boolean(), handler: async () => false }),
    'result.zero': defineEntry({ res: z.number(), handler: async () => 0 }),
    'result.emptyText': defineEntry({ res: z.string(), handler: async () => '' }),
    'result.null': defineEntry({ res: z.null(), handler: async () => null }),
    'result.undefined': defineEntry({ res: z.void(), handler: async () => undefined })
}

// What an app that puts a database row or a socket in its context ends up with: a value
// JSON.stringify refuses twice over
createMiddleware('log.*', async () => {
    const context: Record<string, unknown> = { tenant: 'acme', balance: 10n }
    context.self = context
    return { context }
})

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

const assert = (condition: boolean, message: string) => {
    if (!condition) throw new Error(message)
}

async function main() {
    tbConfig.logs.request = false
    tbConfig.logs.response = false

    const { server, origin } = await startBridge()
    const call = (entry: string, body: unknown) => post(`${origin}/bridge/${entry}`, JSON.stringify(body))

    console.log('\n--- Logs of a failed call ---\n')

    // Indented JSON grows with the square of the depth: this 5 KB body used to log 12 MB
    await test('a deeply nested body that fails logs little and answers fast', async () => {
        const body = `{"id":${'['.repeat(2500)}${']'.repeat(2500)}}`
        const startTime = Date.now()
        const { result, logs } = await captureLogs(() => post(`${origin}/bridge/args.strict`, body))
        const logSize = logs.join('\n').length

        assert(result.status === 400, `Expected 400, got ${result.status}`)
        assert(logSize < 20_000, `Expected under 20,000 characters of log, got ${logSize}`)
        assert(Date.now() - startTime < 1000, `Took ${Date.now() - startTime} ms`)
    })

    await test('a long log line says how much was cut', async () => {
        const { logs } = await captureLogs(() => call('args.strict', { id: 'x'.repeat(50_000) }))
        const argsLine = logs.find(line => line.startsWith('ARGS'))

        // {"id":"…"} is 9 characters around the value
        assert(!!argsLine?.endsWith('… 40009 more characters'), `Got "…${argsLine?.slice(-60)}"`)
    })

    await test('a refusal keeps its status when the context has a cycle and a BigInt', async () => {
        const { result, logs } = await captureLogs(() => call('log.notFound', { id: 7 }))

        assert(result.status === 404, `Expected 404, got ${result.status}`)
        assert(JSON.parse(result.text).error === 'No record 7', `Got ${result.text.slice(0, 200)}`)
        assert(logs[0]?.startsWith('REFUSED') && logs[0].includes('404 No record 7'), `Got "${logs[0]}"`)
        assert(
            logs.some(line => line.startsWith('CONTEXT') && line.includes('acme')),
            `The context is missing: ${logs.join('\n')}`
        )
    })

    await test('a validation error keeps its 400 with the same context', async () => {
        const { result, logs } = await captureLogs(() => call('log.notFound', { id: 'seven' }))

        assert(result.status === 400, `Expected 400, got ${result.status}`)
        assert(result.text.startsWith('id: '), `Got ${result.text.slice(0, 200)}`)
        assert(!!logs[0]?.startsWith('REFUSED'), `Got "${logs[0]}"`)
    })

    await test('a real fault is logged in full, before the args and context', async () => {
        const { result, logs } = await captureLogs(() => call('log.broken', {}))

        assert(result.status === 500, `Expected 500, got ${result.status}`)
        assert(JSON.parse(result.text).error === 'Internal server error', `Got ${result.text.slice(0, 200)}`)
        assert(logs[0]?.startsWith('ERROR') && logs[0].includes('connection refused by db-1'), `Got "${logs[0]}"`)
        assert(!!logs[1]?.startsWith('ARGS') && !!logs[2]?.startsWith('CONTEXT'), `Got ${logs.join('\n')}`)
    })

    console.log('\n--- Results ---\n')

    for (const [entry, expected] of [
        ['result.false', 'false'],
        ['result.zero', '0'],
        ['result.emptyText', '""'],
        ['result.null', 'null'],
        // Nothing to send, and `response.json()` in the client fails on an empty body
        ['result.undefined', '{}']
    ])
        await test(`${entry} arrives as ${expected}`, async () => {
            const { status, text } = await call(entry, {})
            assert(status === 200, `Expected 200, got ${status}`)
            assert(text === expected, `Expected ${expected}, got ${text}`)
        })

    stop(server)

    console.log(`\n--- Results: ${passed} passed, ${failed} failed ---\n`)
    process.exit(failed > 0 ? 1 : 0)
}

// --- Helpers ---

async function startBridge() {
    // The start banner is noise here
    const { result } = await captureLogs(async () => {
        const { server } = createBridge(defineBridge(entries), 0, '/bridge', { entries, mcp: true })
        await once(server, 'listening')
        return { server, origin: `http://127.0.0.1:${await portOf(server)}` }
    })

    return result
}

async function portOf(server: Server): Promise<number> {
    if (!server.listening) await once(server, 'listening')

    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Expected an assigned TCP port')

    return address.port
}

function stop(server: HttpServer) {
    server.closeAllConnections()
    server.close()
}

async function post(url: string, body: string): Promise<{ status: number; text: string }> {
    const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body
    })

    return { status: response.status, text: await response.text() }
}

// Everything console prints while `fn` runs, one string per call
async function captureLogs<T>(fn: () => Promise<T>): Promise<{ result: T; logs: string[] }> {
    const { log, error } = console
    const logs: string[] = []
    const capture = (...parts: unknown[]) =>
        void logs.push(parts.map(part => (part instanceof Error ? (part.stack ?? '') : String(part))).join(' '))

    console.log = capture
    console.error = capture

    try {
        return { result: await fn(), logs }
    } finally {
        console.log = log
        console.error = error
    }
}

main()
