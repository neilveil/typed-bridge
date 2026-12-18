/**
 * Tests for the HTTP bridge: error logs, results, the body limit, /health, startup and shutdown.
 * Each one starts its own server on a port the OS assigns, so unlike `test:bridge` it needs no
 * demo server.
 *
 * Run: `npm run test:http`
 */

import express from 'express'
import { ChildProcess, spawn } from 'node:child_process'
import { once } from 'node:events'
import { Agent, request as httpRequest, Server as HttpServer } from 'node:http'
import { connect, createServer, Server } from 'node:net'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { inspect } from 'node:util'
import { gzipSync } from 'node:zlib'
import { createBridge, createMiddleware, defineBridge, defineEntry, mountMCP, notFound, tbConfig, z } from '../src'
import { formatForLog } from '../src/helpers'

// How often the handler of `admin.remove` ran
let adminRemovals = 0

// How often the handler of `session.endAll` ran, and its guard
let sessionEnds = 0
let sessionChecks = 0

// How often the handler of `left.remove` ran, and whether its guard has returned
let leftRemovals = 0
let hasLeftGuardReturned = false

// How often the handler of `piped.remove` ran, how many of its guards have started and returned, and what
// the guard does while it runs
let pipedRemovals = 0
let pipedGuardsStarted = 0
let pipedGuardsReturned = 0
let pipedGuard: (req: express.Request, res: express.Response) => Promise<unknown> = async () => {}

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
    // Both name the caller's own key when they refuse it
    'args.record': defineEntry({
        args: z.object({ counts: z.record(z.string(), z.number()) }),
        res: z.any(),
        handler: async args => args
    }),
    'args.noExtras': defineEntry({
        args: z.strictObject({ id: z.number().optional() }),
        res: z.any(),
        handler: async args => args
    }),
    'result.false': defineEntry({ res: z.boolean(), handler: async () => false }),
    'result.zero': defineEntry({ res: z.number(), handler: async () => 0 }),
    'result.emptyText': defineEntry({ res: z.string(), handler: async () => '' }),
    'result.null': defineEntry({ res: z.null(), handler: async () => null }),
    'result.undefined': defineEntry({ res: z.void(), handler: async () => undefined }),
    // Over the size compression() starts at
    'result.large': defineEntry({
        res: z.object({ text: z.string() }),
        handler: async () => ({ text: 'x'.repeat(5000) })
    }),
    'body.length': defineEntry({
        args: z.object({ text: z.string() }),
        res: z.number(),
        handler: async args => args.text.length
    }),
    'admin.remove': defineEntry({
        res: z.any(),
        handler: async () => {
            adminRemovals++
            return { removed: true }
        }
    }),
    // A write without arguments, such as signing a user out everywhere
    'session.endAll': defineEntry({
        res: z.any(),
        handler: async () => {
            sessionEnds++
            return { ended: true }
        }
    }),
    'left.remove': defineEntry({
        res: z.any(),
        handler: async () => {
            leftRemovals++
            return { removed: true }
        }
    }),
    'piped.remove': defineEntry({
        res: z.any(),
        handler: async () => {
            pipedRemovals++
            return { removed: true }
        }
    }),
    'call.hang': defineEntry({ res: z.any(), handler: () => new Promise<never>(() => {}) }),
    'call.slow': defineEntry({
        res: z.string(),
        handler: () => sleep(200, 'done')
    })
}

// What an app that puts a database row or a socket in its context ends up with: a value
// JSON.stringify refuses twice over
createMiddleware('log.*', async () => {
    const context: Record<string, unknown> = { tenant: 'acme', balance: 10n }
    context.self = context
    return { context }
})

// A guard that tells entries apart by the last part of the path, as the readme allows
createMiddleware('admin.*', async req => {
    if (req.path.split('/').pop() === 'admin.remove') return { next: false }
})

// A guard with work of its own, such as one that refreshes the session's cookie or logs who called
createMiddleware('session.*', async () => void sessionChecks++)

// A slow check, such as a token lookup, whose caller gives up before it returns
createMiddleware('left.*', async (_req, res) => {
    await once(res, 'close')
    hasLeftGuardReturned = true
})

createMiddleware('piped.*', async (req, res) => {
    pipedGuardsStarted++
    await pipedGuard(req, res)
    pipedGuardsReturned++
})

const FORM = { 'content-type': 'application/x-www-form-urlencoded' }

// One call to piped.remove, written as it goes on the wire, so a test can send several at once
const PIPED_CALL =
    'POST /bridge/piped.remove HTTP/1.1\r\nhost: localhost\r\ncontent-type: application/json\r\ncontent-length: 2\r\n\r\n{}'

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

    const { server, app, origin } = await startBridge()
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

    await test('a value that refuses to be printed still gets a log line', () => {
        const value = {
            balance: 10n,
            [inspect.custom]: () => {
                throw new Error('this always fails')
            }
        }
        assert(formatForLog(value) === '[unprintable value]', `Got ${formatForLog(value)}`)
    })

    // Scanners post here all day, and each one read as a server fault
    await test('a call without an entry name is a 404, not a fault', async () => {
        const { result, logs } = await captureLogs(() => post(`${origin}/bridge/`, '{}'))

        assert(result.status === 404, `Expected 404, got ${result.status} ${result.text}`)
        assert(!logs.some(line => line.startsWith('ERROR')), `Logged ${logs.join('\n').slice(0, 200)}`)
    })

    // Decoded, the name would find `admin.remove` while the guard still read the encoded one and let it pass
    await test('a percent-encoded entry name is a 404, and its handler never runs', async () => {
        adminRemovals = 0
        const guarded = await post(`${origin}/bridge/admin.remove`, '{}')
        assert(guarded.status === 403 && adminRemovals === 0, `admin.remove: the guard let ${guarded.status} through`)

        for (const name of ['admin%2Eremove', 'admin%2eremove', 'admin%2Eremov%65']) {
            const { result } = await captureLogs(() => post(`${origin}/bridge/${name}`, '{}'))

            assert(result.status === 404, `${name}: expected 404, got ${result.status} ${result.text}`)
            assert(adminRemovals === 0, `${name}: the handler ran`)
        }
    })

    // A link on another site opens an entry with a GET, and the browser sends the user's cookies along. The
    // client always POSTs.
    await test('an entry answers only POST, and any other method gets a 405', async () => {
        // The method is checked before anything else: a cross-site GET would run the guard as the user too, and
        // a scanner's GET of a name that isn't there would log an error
        const { logs } = await captureLogs(async () => {
            for (const [method, entry] of [
                ['GET', 'session.endAll'],
                ['HEAD', 'session.endAll'],
                ['PUT', 'session.endAll'],
                ['DELETE', 'session.endAll'],
                ['GET', 'session.nope']
            ]) {
                const response = await fetch(`${origin}/bridge/${entry}`, { method })
                const text = await response.text()
                const what = `${method} ${entry}`

                assert(response.status === 405, `${what}: expected 405, got ${response.status} ${text}`)
                assert(response.headers.get('allow') === 'POST', `${what}: Allow is ${response.headers.get('allow')}`)
                if (method !== 'HEAD') assert(text === '{"error":"Method not allowed"}', `${what}: got ${text}`)
            }
        })
        assert(
            sessionEnds === 0 && sessionChecks === 0,
            `The guard ran ${sessionChecks} times, the handler ${sessionEnds}`
        )
        assert(logs.length === 0, `Logged ${logs.join('\n').slice(0, 200)}`)

        const health = await fetch(`${origin}/bridge/health`)
        assert(health.status === 200, `GET /health: expected 200, got ${health.status}`)

        const { status } = await call('session.endAll', {})
        assert(status === 200 && sessionEnds === 1, `POST: got ${status}, and the handler ran ${sessionEnds} times`)
        assert(sessionChecks === 1, `POST: the guard ran ${sessionChecks} times`)
    })

    // Args hold what users typed, so an app turns them off on their own
    await test('argsOnError and contextOnError each hide only their own line', async () => {
        for (const [hidden, kept] of [
            ['argsOnError', 'CONTEXT'],
            ['contextOnError', 'ARGS']
        ] as const) {
            tbConfig.logs[hidden] = false
            const { logs } = await captureLogs(() => call('log.broken', {})).finally(
                () => (tbConfig.logs[hidden] = true)
            )
            const lines = logs.map(line => line.split(' ')[0]).join()
            assert(lines === `ERROR,${kept}`, `${hidden} off: logged ${lines}`)
        }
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

    // Gzip holds back what it is given until it has enough, so the keepalives of a long MCP call would
    // never reach the client, which then gives up after 60 seconds
    await test('an MCP answer is an event stream that is never gzipped, on both protocol versions', async () => {
        const http = await post(`${origin}/bridge/result.large`, '{}', GZIP)
        assert(http.contentEncoding === 'gzip', `HTTP: expected gzip, got ${http.contentEncoding}`)

        for (const version of ['2025-11-25', '2026-07-28']) {
            const { contentType, contentEncoding, text } = await post(
                `${origin}/bridge/mcp`,
                mcpToolCall('result_large', {}, version),
                {
                    ...GZIP,
                    ...MCP_ACCEPT,
                    'mcp-protocol-version': version,
                    'mcp-method': 'tools/call',
                    'mcp-name': 'result_large'
                }
            )
            assert(text.includes('x'.repeat(5000)), `${version}: no result in ${text.slice(0, 200)}`)
            assert(
                contentType === 'text/event-stream' && !contentEncoding,
                `${version}: got ${contentType} in ${contentEncoding}`
            )
        }
    })

    console.log('\n--- Refused arguments ---\n')

    // As HTML, a form on any other site could post a script that the browser runs on the API's origin
    const script = '<img src=x onerror=alert(1)>'
    for (const [entry, field] of [
        ['args.record', `counts[${script}]`],
        ['args.noExtras', script]
    ])
        await test(`${entry}: an error that repeats the caller's key is plain text, never HTML`, async () => {
            const form = new URLSearchParams([[field, 'x']]).toString()
            const { status, contentType, text } = await post(`${origin}/bridge/${entry}`, form, FORM)

            assert(status === 400, `Expected 400, got ${status}`)
            assert(!!contentType?.startsWith('text/plain'), `Expected text/plain, got ${contentType}`)
            assert(text.includes(script), `Expected the key as it was sent, got ${text}`)
        })

    console.log('\n--- Body limit ---\n')

    await test('the default takes a 200 KB body and refuses a 300 KB one with a 413', async () => {
        const accepted = await call('body.length', { text: 'x'.repeat(200 * 1024) })
        const refused = await call('body.length', { text: 'x'.repeat(300 * 1024) })

        assert(accepted.status === 200, `Expected 200 for 200 KB, got ${accepted.status}`)
        assert(refused.status === 413, `Expected 413 for 300 KB, got ${refused.status}`)
        assert(refused.text === '{"error":"Request body too large!"}', `Got ${refused.text.slice(0, 200)}`)
    })

    await test('the limit counts the unzipped size', async () => {
        const body = gzipSync(JSON.stringify({ text: 'x'.repeat(300 * 1024) }))
        const { status } = await post(`${origin}/bridge/body.length`, body, { 'content-encoding': 'gzip' })
        assert(status === 413, `Expected 413 for ${body.length} bytes of gzip, got ${status}`)
    })

    await test('the MCP endpoint has the same default', async () => {
        const accepted = await callMCPTool(`${origin}/bridge/mcp`, 200 * 1024)
        const refused = await callMCPTool(`${origin}/bridge/mcp`, 300 * 1024)

        assert(accepted.status === 200, `Expected 200 for 200 KB, got ${accepted.status}`)
        assert(refused.status === 413, `Expected 413 for 300 KB, got ${refused.status}`)
    })

    await test('mountMCP on an app without a body parser has the same default', async () => {
        const app = express()
        mountMCP(app, defineBridge(entries), entries)
        const standalone = app.listen(0, '127.0.0.1')
        const url = `http://127.0.0.1:${await portOf(standalone)}/mcp`

        const accepted = await callMCPTool(url, 200 * 1024)
        const refused = await callMCPTool(url, 300 * 1024)
        stop(standalone)

        assert(accepted.status === 200, `Expected 200 for 200 KB, got ${accepted.status}`)
        assert(refused.status === 413, `Expected 413 for 300 KB, got ${refused.status}`)
    })

    await test("an app's own parser ahead of mountMCP raises it", async () => {
        const app = express()
        app.use(express.json({ limit: '1mb' }))
        mountMCP(app, defineBridge(entries), entries)
        const standalone = app.listen(0, '127.0.0.1')
        const { status } = await callMCPTool(`http://127.0.0.1:${await portOf(standalone)}/mcp`, 300 * 1024)
        stop(standalone)

        assert(status === 200, `Expected 200, got ${status}`)
    })

    await test('bodyLimit raises it on HTTP and MCP', async () => {
        const larger = await startBridge({ bodyLimit: '1mb' })
        const http = await post(`${larger.origin}/bridge/body.length`, JSON.stringify({ text: 'x'.repeat(300 * 1024) }))
        const mcp = await callMCPTool(`${larger.origin}/bridge/mcp`, 300 * 1024)
        stop(larger.server)

        assert(http.status === 200 && mcp.status === 200, `Expected 200 twice, got ${http.status} and ${mcp.status}`)
    })

    await test('bodyLimit lowers it on HTTP, forms and MCP', async () => {
        for (const bodyLimit of ['1.5kb', 1536]) {
            const smaller = await startBridge({ bodyLimit })
            const statusesFor = async (size: number) => {
                const text = 'x'.repeat(size)
                const http = await post(`${smaller.origin}/bridge/body.length`, JSON.stringify({ text }))
                const asForm = await post(`${smaller.origin}/bridge/body.length`, `text=${text}`, FORM)
                const mcp = await callMCPTool(`${smaller.origin}/bridge/mcp`, size)
                return [http.status, asForm.status, mcp.status].join()
            }
            const accepted = await statusesFor(1200)
            const refused = await statusesFor(1600)
            stop(smaller.server)

            assert(accepted === '200,200,200', `${bodyLimit}: 1,200 characters got ${accepted}`)
            assert(refused === '413,413,413', `${bodyLimit}: 1,600 characters got ${refused}`)
        }
    })

    // The body parser reads a limit it doesn't understand as no limit at all
    await test('a bodyLimit that is not a size stops startup', () => {
        for (const bodyLimit of ['1 megabyte', '', '-1kb']) {
            let message = ''
            try {
                stop(createBridge(defineBridge(entries), 0, '/bridge', { bodyLimit }).server)
            } catch (error: unknown) {
                message = String(error)
            }
            assert(message.includes(`invalid bodyLimit "${bodyLimit}"`), `"${bodyLimit}": got "${message}"`)
        }
    })

    await test('a form the parser refuses is answered in JSON', async () => {
        const { status, text } = await post(`${origin}/bridge/body.length`, 'a=1&'.repeat(1001), FORM)
        assert(status === 413 && text === '{"error":"Request body too large!"}', `Got ${status} ${text.slice(0, 200)}`)
    })

    console.log('\n--- Requests in progress ---\n')

    const activeRequests = async (): Promise<number> =>
        (await (await fetch(`${origin}/bridge/health`)).json()).activeRequests

    await test('a client that disconnects no longer counts as active', async () => {
        // The health check doesn't count itself
        await until(async () => (await activeRequests()) === 0, 'the earlier calls to end')
        const clients = Array.from({ length: 3 }, () => hangingCall(`${origin}/bridge/call.hang`))
        await until(async () => (await activeRequests()) === 3, 'the three calls to count as active')

        clients.forEach(client => client.destroy())
        await until(async () => (await activeRequests()) === 0, 'the count to go back down')
    })

    // Nobody is left to read the result, so a write must not run for nobody
    await test('a caller that leaves while a middleware runs never reaches the handler', async () => {
        const client = hangingCall(`${origin}/bridge/left.remove`)
        await sleep(50)
        client.destroy()

        await until(() => hasLeftGuardReturned, 'the guard to return')
        await sleep(20)
        assert(leftRemovals === 0, `The handler ran ${leftRemovals} times`)
    })

    // A client may send its next calls before the first is answered. Their answers wait their turn, so they
    // have no connection of their own yet, but they would go out on the one that is gone.
    await test('calls pipelined on a connection that is gone never reach the handler', async () => {
        const port = await portOf(server)
        const ends: Record<string, { guard: typeof pipedGuard; callerLeaves: boolean }> = {
            // A guard that bans a caller after a lookup
            'a guard that runs req.socket.destroy() after an await': {
                guard: async req => {
                    await sleep(5)
                    req.socket.destroy()
                },
                callerLeaves: false
            },
            'a guard that runs req.socket.end() after an await': {
                guard: async req => {
                    await sleep(5)
                    req.socket.end()
                },
                callerLeaves: false
            },
            'a caller that leaves while the guard runs': {
                guard: req => once(req.socket, 'close'),
                callerLeaves: true
            },
            // A guard that drops a caller by ending the response, on the queued calls while the first still
            // holds the connection. Only the response itself shows that those are gone.
            'a guard that runs res.destroy() on the queued calls first': {
                guard: async (_req, res) => {
                    if (res.socket) await until(() => pipedGuardsReturned === 2, 'the queued guards to return')
                    res.destroy()
                },
                callerLeaves: false
            }
        }

        for (const [end, { guard, callerLeaves }] of Object.entries(ends)) {
            pipedRemovals = 0
            pipedGuardsStarted = 0
            pipedGuardsReturned = 0
            pipedGuard = guard

            const client = connect(port, '127.0.0.1')
            let answer = ''
            client.on('data', chunk => (answer += chunk)).on('error', () => {})
            client.write(PIPED_CALL.repeat(3))

            await until(() => pipedGuardsStarted === 3, `${end}: the three guards to start`)
            if (callerLeaves) client.destroy()
            await until(() => pipedGuardsReturned === 3, `${end}: the three guards to return`)
            // The handler would run right after its guard, so give it that moment
            await sleep(20)
            client.destroy()

            assert(pipedRemovals === 0, `${end}: the handler ran ${pipedRemovals} times`)
            assert(answer === '', `${end}: the caller got "${answer}"`)
        }
    })

    await test('the RES line has its own request ID, and says when the client left', async () => {
        tbConfig.logs.request = true
        tbConfig.logs.response = true

        const { logs } = await captureLogs(async () => {
            const slow = call('call.slow', {})
            const aborted = hangingCall(`${origin}/bridge/call.hang`)
            await sleep(50)
            aborted.destroy()
            await call('result.zero', {})
            await slow
            await sleep(50)
        }).finally(() => {
            tbConfig.logs.request = false
            tbConfig.logs.response = false
        })

        const idOf = (entry: string) =>
            / (\d+) :: POST/.exec(logs.find(line => line.startsWith('REQ') && line.includes(entry)) ?? '')?.[1]
        const answerTo = (entry: string) =>
            logs.find(line => line.startsWith('RES') && line.includes(`| ${idOf(entry)} ::`))

        for (const entry of ['call.slow', 'result.zero'])
            assert(!!answerTo(entry)?.includes(':: 200 |'), `${entry}: got "${answerTo(entry)}"\n${logs.join('\n')}`)
        assert(!!answerTo('call.hang')?.includes(':: aborted |'), `call.hang: got "${answerTo('call.hang')}"`)
    })

    // A caller can put anything in X-Forwarded-For, field separators included, so the log shows the
    // address Express trusts, the same one a rate limiter keys on
    await test('the REQ line shows the address Express trusts, not one the caller sent', async () => {
        const forged = '10.9.8.7 | /bridge/user.delete | 203.0.113.5'
        const loggedAddress = async (forwardedFor: string) => {
            tbConfig.logs.request = true
            const { logs } = await captureLogs(() =>
                post(`${origin}/bridge/result.zero`, '{}', { 'x-forwarded-for': forwardedFor })
            ).finally(() => (tbConfig.logs.request = false))

            return logs.find(line => line.startsWith('REQ'))?.split(' | /bridge/result.zero | ')[1]
        }

        // Without `trust proxy`, the address of the connection, which is this test's own
        const direct = await loggedAddress(forged)
        assert(['127.0.0.1', '::ffff:127.0.0.1'].includes(direct ?? ''), `Without trust proxy: logged "${direct}"`)

        // With the readme's setting, behind its nginx block, which adds the address it saw after the
        // caller's own value
        app.set('trust proxy', 'loopback')
        const proxied = await loggedAddress(`${forged}, 192.0.2.44`).finally(() => app.set('trust proxy', false))
        assert(proxied === '192.0.2.44', `With trust proxy: logged "${proxied}"`)
    })

    stop(server)

    console.log('\n--- A taken port ---\n')

    const blocker = createServer().listen(0)
    const takenPort = await portOf(blocker)

    await test('the process fails with EADDRINUSE instead of reporting a start', async () => {
        const child = startServerProcess({ PORT: String(takenPort) })
        const exitCode = await exitOf(child, 10_000)

        assert(exitCode !== 0 && exitCode !== null, `Expected a failing exit code, got ${exitCode}`)
        assert(child.output().includes('EADDRINUSE'), `Got ${child.output()}`)
        assert(!child.output().includes('Server started'), `Printed the start banner: ${child.output()}`)
    })

    await test("the app's own error listener takes over", async () => {
        const child = startServerProcess({ PORT: String(takenPort), APP_ERROR_LISTENER: '1' })
        await until(() => child.output().includes('APP LISTENER GOT EADDRINUSE'), 'the listener to get the error')
        await sleep(200)
        const exitCode = child.process.exitCode
        child.process.kill('SIGKILL')

        assert(exitCode === null, `The process exited with ${exitCode}`)
        assert(!child.output().includes('Server started'), `Printed the start banner: ${child.output()}`)
    })

    blocker.close()

    console.log('\n--- Shutdown ---\n')

    // These wait on real time, so they run side by side
    await Promise.all([
        test('SIGTERM lets a running call finish, then runs onShutdown', async () => {
            const child = startServerProcess()
            const url = `http://127.0.0.1:${await listeningPortOf(child)}/bridge/call.slow`
            const slow = post(url, '{}')
            await sleep(100)
            child.process.kill('SIGTERM')

            assert((await slow).text === '"done"', `Got ${(await slow).text}`)
            assert((await exitOf(child, 7000)) === 0, `Exit code ${child.process.exitCode}`)
            assert(child.output().includes('ON SHUTDOWN RAN'), `Got ${child.output()}`)
        }),

        // Docker kills a container 10 seconds after asking it to stop
        test('a call that never ends holds up shutdown for less than 10 seconds', async () => {
            const child = startServerProcess()
            hangingCall(`http://127.0.0.1:${await listeningPortOf(child)}/bridge/call.hang`)
            await sleep(100)
            child.process.kill('SIGTERM')

            assert((await exitOf(child, 10_000)) === 0, `Exit code ${child.process.exitCode}`)
            assert(child.output().includes('ON SHUTDOWN RAN'), `Got ${child.output()}`)
        }),

        // A proxy keeps its connections open and goes on sending calls over them. The server then never
        // ran out of calls, and cut off whatever ran after 8 seconds, on each deploy.
        test('a busy server stops as soon as the running calls are answered, and cuts off none', async () => {
            const child = startServerProcess()
            const url = `http://127.0.0.1:${await listeningPortOf(child)}/bridge`
            const clients = [
                callOverAndOver(`${url}/call.slow`, '{}'),
                callOverAndOver(`${url}/mcp`, mcpToolCall('call_slow', {}))
            ]
            // Well into a later call of each
            await until(() => clients.every(({ answers }) => answers.length), 'the first answers')
            await sleep(100)
            const answersBefore = clients.map(({ answers }) => answers.length)
            child.process.kill('SIGTERM')
            const stoppedAt = Date.now()

            assert((await exitOf(child, 10_000)) === 0, `Exit code ${child.process.exitCode}`)
            assert(Date.now() - stoppedAt < 2000, `Still running ${Date.now() - stoppedAt} ms after the signal`)

            const started = child.output().split('CALL SLOW STARTED').length - 1
            const answered = clients.reduce((total, { answers }) => total + answers.length, 0)
            assert(started === answered, `${started} calls started and ${answered} were answered`)

            // The running call is the last one on each connection. Over HTTP its answer says so. An MCP
            // stream sent its headers when its call started, so its connection is closed as it ends, and
            // a call sent on it at that moment never reaches the server.
            const lastCalls = [
                { connections: /^(keep-alive,)+close$/, nextCallErrors: ['ECONNREFUSED'] },
                { connections: /^(keep-alive,)+keep-alive$/, nextCallErrors: ['ECONNREFUSED', 'ECONNRESET'] }
            ]
            for (const [index, { connections, nextCallErrors }] of lastCalls.entries()) {
                const { answers, firstError } = clients[index]
                const error = await firstError
                assert(nextCallErrors.includes(error), `The next call failed with ${error}`)
                assert(connections.test(answers.join()), `Got connections ${answers.join()}`)
                const afterSignal = answers.length - answersBefore[index]
                assert(afterSignal === 1, `${afterSignal} answers after the signal`)
            }
        }),

        test('a second signal ends the process at once', async () => {
            const child = startServerProcess()
            hangingCall(`http://127.0.0.1:${await listeningPortOf(child)}/bridge/call.hang`)
            await sleep(100)
            child.process.kill('SIGINT')
            await sleep(1500)
            child.process.kill('SIGINT')

            assert((await exitOf(child, 2000)) === 1, `Exit code ${child.process.exitCode}`)
        }),

        // Under `npm start`, one Ctrl-C reaches the server twice: from the terminal and from npm
        test('the same Ctrl-C arriving twice still shuts down cleanly', async () => {
            const child = startServerProcess()
            const slow = post(`http://127.0.0.1:${await listeningPortOf(child)}/bridge/call.slow`, '{}')
            await sleep(100)
            child.process.kill('SIGINT')
            await sleep(20)
            child.process.kill('SIGINT')

            assert((await slow).text === '"done"', `Got ${(await slow).text}`)
            assert((await exitOf(child, 7000)) === 0, `Exit code ${child.process.exitCode}`)
            assert(child.output().includes('ON SHUTDOWN RAN'), `Got ${child.output()}`)
        })
    ])

    console.log(`\n--- Results: ${passed} passed, ${failed} failed ---\n`)
    process.exit(failed > 0 ? 1 : 0)
}

// --- Helpers ---

async function startBridge(options: Parameters<typeof createBridge>[3] = {}) {
    // The start banner is noise here
    const { result } = await captureLogs(async () => {
        const { app, server } = createBridge(defineBridge(entries), 0, '/bridge', { entries, mcp: true, ...options })
        await once(server, 'listening')
        return { server, app, origin: `http://127.0.0.1:${await portOf(server)}` }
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

async function post(
    url: string,
    body: BodyInit,
    headers: Record<string, string> = {}
): Promise<{ status: number; contentType: string | null; contentEncoding: string | null; text: string }> {
    const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body
    })

    return {
        status: response.status,
        contentType: response.headers.get('content-type'),
        contentEncoding: response.headers.get('content-encoding'),
        text: await response.text()
    }
}

const MCP_ACCEPT = { accept: 'application/json, text/event-stream' }

const GZIP = { 'accept-encoding': 'gzip' }

// A 2026-07-28 request carries the protocol version, the client and its capabilities in each `_meta`
const mcpToolCall = (name: string, args: unknown, version = '2025-11-25') => {
    const _meta = {
        'io.modelcontextprotocol/protocolVersion': version,
        'io.modelcontextprotocol/clientInfo': { name: 'test', version: '0.0.0' },
        'io.modelcontextprotocol/clientCapabilities': {}
    }
    const params = version === '2025-11-25' ? { name, arguments: args } : { name, arguments: args, _meta }

    return JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params })
}

// Calls body.length over MCP with a text of `size` characters
const callMCPTool = (url: string, size: number) =>
    post(url, mcpToolCall('body_length', { text: 'x'.repeat(size) }), MCP_ACCEPT)

// What a proxy does: one call after the other, over a connection it keeps open. `answers` gets the
// Connection header of each answer, and `firstError` the code of the error that ended it.
function callOverAndOver(url: string, body: string): { answers: string[]; firstError: Promise<string> } {
    const agent = new Agent({ keepAlive: true, maxSockets: 1 })
    const headers = { 'content-type': 'application/json', ...MCP_ACCEPT }
    const answers: string[] = []

    const firstError = new Promise<string>(resolve => {
        const fail = (error: NodeJS.ErrnoException) => resolve(error.code ?? error.message)
        const call = () => {
            const client = httpRequest(url, { method: 'POST', agent, headers }, response => {
                response.on('error', fail).on('end', () => {
                    answers.push(response.headers.connection ?? 'none')
                    call()
                })
                response.resume()
            })
            client.on('error', fail).end(body)
        }
        call()
    })

    return { answers, firstError }
}

// A call on its own connection that never gets an answer. Its socket error is the test's doing.
const hangingCall = (url: string) => {
    const client = httpRequest(url, {
        method: 'POST',
        agent: false,
        headers: { 'content-type': 'application/json' }
    })
    client.on('error', () => {})
    client.end('{}')

    return client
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

async function until(condition: () => Promise<boolean> | boolean, what: string): Promise<void> {
    const deadline = Date.now() + 5000

    while (!(await condition())) {
        if (Date.now() > deadline) throw new Error(`Waited 5 seconds for ${what}`)
        await sleep(25)
    }
}

type ServerProcess = { process: ChildProcess; output: () => string }

function startServerProcess(env: Record<string, string> = {}): ServerProcess {
    const child = spawn(process.execPath, ['--import', 'tsx', join(__dirname, 'server.ts')], {
        env: { ...process.env, ...env },
        stdio: ['ignore', 'pipe', 'pipe']
    })
    let output = ''
    child.stdout.on('data', chunk => (output += chunk))
    child.stderr.on('data', chunk => (output += chunk))

    return { process: child, output: () => output }
}

async function listeningPortOf(child: ServerProcess): Promise<number> {
    await until(() => /PORT \d+/.test(child.output()), 'the server process to listen')
    return Number(/PORT (\d+)/.exec(child.output())?.[1])
}

// The exit code, or a failure if the process is still up after `timeoutMs`
async function exitOf(child: ServerProcess, timeoutMs: number): Promise<number | null> {
    if (child.process.exitCode !== null) return child.process.exitCode

    const timer = setTimeout(() => child.process.kill('SIGKILL'), timeoutMs)
    const [exitCode, signal] = await once(child.process, 'close')
    clearTimeout(timer)

    if (signal === 'SIGKILL') throw new Error(`Still running after ${timeoutMs} ms`)
    return exitCode
}

// Until the last line of main(): a test that never settles would end the process early, with a 0
process.exitCode = 1
main()
