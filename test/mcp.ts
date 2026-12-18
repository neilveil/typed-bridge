/**
 * Deterministic tests for tool modes, surfaces, and visibility — no network or LLM.
 * Covers the matrix that the MCP server and consumer LLM loops both rely on:
 *   - getTools: 'on_demand' → 3 discovery tools, 'attach_all' → one tool per visible entry
 *   - handleToolCall: meta-flow vs direct-call dispatch, in both surfaces
 *   - visibility: `mcp: false` hides an entry from the 'mcp' surface only
 *   - the output cap: enforced on both dispatch paths, with an error naming a real recourse
 *   - MCP transport: stateless request handling over a real HTTP listener
 *   - tool_script, which 5.0 removed: no surface lists it or runs code for it, and an entry may take its name
 *
 * Run: `npm run test:mcp`
 */

import compression from 'compression'
import express from 'express'
import { request as httpRequest, Server } from 'node:http'
import { createReadStream, readFileSync } from 'node:fs'
import { connect, Socket } from 'node:net'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { format, isDeepStrictEqual } from 'node:util'
import { gzipSync } from 'node:zlib'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/client/validators/ajv'
import { AuthInfo, OAuthError, OAuthErrorCode } from '@modelcontextprotocol/server'
import { z } from 'zod'
import { createBridge, CreateBridgeOptions } from '../src/bridge'
import { config } from '../src/config'
import { BridgeError } from '../src/error'
import { MCPOptions, mountMCP } from '../src/mcp'
import { MCPAuth } from '../src/mcp/auth'
import { createMiddleware } from '../src/middleware'
import { mcpOAuth, memoryStore } from '../src/oauth'
import {
    defineBridge,
    defineEntry,
    getTools,
    handleToolCall,
    TOOL_MODES,
    ToolMode,
    toolSearch,
    toToolInputSchema,
    toToolOutputSchema
} from '../src/tools'
import { entries } from '../src/demo/bridge'
// Side-effect import: registers the demo's auth middleware (user.* / product.* / order.*),
// which now runs on tool calls — mirrors how the real server wires it in demo/index.ts.
import '../src/demo/middleware'

const bridge = defineBridge(entries)
const ctx = { requestedAt: Date.now(), userId: 1 }

// Middleware now runs on tool calls too, so executing an entry needs the same headers the
// demo's auth middleware reads over HTTP. user.remove additionally requires the admin header.
const headers = { authorization: 'Bearer 1' }
const adminHeaders = { authorization: 'Bearer 1', 'x-admin': 'true' }

type MCPResponse = {
    status: number
    contentType: string | null
    sessionId: string | null
    body?: {
        result?: {
            tools?: ListedTool[]
            serverInfo?: { name?: string; version?: string; title?: string; icons?: unknown[] }
            instructions?: string
            supportedVersions?: string[]
            resultType?: string
            content?: { type: string; text: string }[]
            structuredContent?: Record<string, unknown>
            isError?: boolean
            cacheScope?: string
            _meta?: Record<string, { name?: string; version?: string; title?: string }>
        }
        error?: { code: number; message: string }
    }
}

type ListedSchema = {
    type: string
    properties: Record<string, unknown>
    required?: string[]
    $defs?: Record<string, unknown>
}

type ListedTool = {
    name: string
    title?: string
    annotations?: { readOnlyHint?: boolean }
    inputSchema: ListedSchema
    outputSchema?: { type?: string }
}

// The per-request envelope a 2026-07-28 client puts in every request's `_meta`
const MODERN_ENVELOPE = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientInfo': { name: 'test', version: '0.0.0' },
    'io.modelcontextprotocol/clientCapabilities': {}
}

// A 2025-11-25 client's opening request
const INITIALIZE = {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '0.0.0' } }
}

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

const expectReject = async (fn: () => Promise<unknown>, substring: string) => {
    let resolved = false
    try {
        await fn()
        resolved = true
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error)
        if (!message.includes(substring)) throw new Error(`Expected "${substring}", got: "${message}"`)
        return
    }
    // Thrown outside the catch so the sentinel can't be swallowed, and worded generically so
    // it never accidentally contains the expected substring (which would mask a real failure).
    if (resolved) throw new Error('Expected a rejection, but the call resolved successfully')
}

const totalEntries = Object.keys(entries).length

// on_demand lists (and so allows) the discovery tools; attach_all, the default, refuses them
const onDemand = { toolMode: 'on_demand' as const }

async function main() {
    console.log('\n--- Tool mode / surface / visibility ---\n')

    // --- getTools: defaults ---

    await test('the default mode is attach_all: every entry, by its wire name', () => {
        const tools = getTools(entries, { format: 'openai' }) as { function: { name: string } }[]
        const names = tools.map(t => t.function.name)
        assert(tools.length === totalEntries, `Expected ${totalEntries} tools, got ${tools.length}`)
        assert(names.includes('user_fetch'), `Expected "user_fetch", got ${names.join(', ')}`)
        assert(!names.some(name => name.includes('.')), `A dotted name leaked: ${names.join(', ')}`)
    })

    // --- getTools: on_demand ---

    await test('on_demand returns the 3 discovery tools', () => {
        const tools = getTools(entries, { toolMode: 'on_demand', format: 'openai' }) as { function: { name: string } }[]
        const names = tools.map(t => t.function.name).sort()
        assert(
            JSON.stringify(names) === JSON.stringify(['tool_describe', 'tool_search', 'tool_use']),
            `Unexpected meta-tool names: ${names.join(', ')}`
        )
    })

    await test('the LLM formats carry no MCP-only fields (title, annotations)', () => {
        const openai = getTools(entries, { toolMode: 'on_demand', format: 'openai' }) as {
            function: Record<string, unknown>
        }[]
        const anthropic = getTools(entries, { toolMode: 'on_demand', format: 'anthropic' }) as Record<string, unknown>[]
        assert(
            openai.every(t => !('title' in t.function) && !('annotations' in t.function)),
            'OpenAI tools must not carry title/annotations'
        )
        assert(
            anthropic.every(t => !('title' in t) && !('annotations' in t)),
            'Anthropic tools must not carry title/annotations'
        )
    })

    // The OpenAI and Anthropic APIs answer a field they don't know with a 400, so the whole request fails.
    // `includeResponse` added one to each tool.
    await test('the openai and anthropic formats carry only the keys their APIs document', async () => {
        const hasOnly = (value: object, keys: string[]) => Object.keys(value).every(key => keys.includes(key))

        const openai = getTools(entries, { format: 'openai' }) as { function: object }[]
        for (const tool of openai) {
            assert(hasOnly(tool, ['type', 'function']), `openai: ${Object.keys(tool).join(', ')}`)
            const { function: definition } = tool
            assert(
                hasOnly(definition, ['name', 'description', 'parameters']),
                `openai function: ${Object.keys(definition).join(', ')}`
            )
        }

        const anthropic = getTools(entries, { format: 'anthropic' }) as object[]
        for (const tool of anthropic)
            assert(hasOnly(tool, ['name', 'description', 'input_schema']), `anthropic: ${Object.keys(tool).join(', ')}`)

        for (const format of ['openai', 'anthropic'] as const)
            await expectReject(
                async () => getTools(entries, { format, includeResponse: true }),
                "includeResponse is only for format 'json-schema'"
            )

        const described = getTools(entries, { format: 'json-schema', includeResponse: true }) as { response?: object }[]
        assert(
            described.every(tool => !!tool.response),
            'json-schema lost the response schema'
        )
    })

    // --- getTools: attach_all + surface visibility ---

    await test('attach_all (llm surface) attaches every entry as a tool', () => {
        const tools = getTools(entries, { toolMode: 'attach_all', format: 'openai' }) as {
            function: { name: string }
        }[]
        assert(tools.length === totalEntries, `Expected ${totalEntries} tools, got ${tools.length}`)
        assert(
            tools.some(t => t.function.name === 'user_remove'),
            'user_remove is an LLM tool (llm not disabled)'
        )
    })

    await test('attach_all (mcp surface) hides mcp:false entries', () => {
        const tools = getTools(entries, {
            toolMode: 'attach_all',
            format: 'openai',
            surface: 'mcp'
        }) as { function: { name: string } }[]
        assert(tools.length === totalEntries - 1, `Expected ${totalEntries - 1} mcp tools, got ${tools.length}`)
        assert(!tools.some(t => t.function.name === 'user_remove'), 'user_remove must be hidden from MCP')
    })

    // --- toolSearch surface filtering ---

    await test('toolSearch hides user_remove from mcp but not llm', () => {
        const llmHit = toolSearch(entries, 'user.remove', 'llm')
        const mcpHit = toolSearch(entries, 'user.remove', 'mcp')
        assert(
            llmHit.some(r => r.name === 'user_remove'),
            'user_remove should be searchable on llm surface'
        )
        assert(!mcpHit.some(r => r.name === 'user_remove'), 'user_remove must NOT be searchable on mcp surface')
    })

    // Each token is matched against every tool, and no middleware runs on discovery, so a query of many
    // distinct tokens held the event loop for over a second on an app with a few hundred tools
    await test('toolSearch reads the first 32 distinct tokens of a query', () => {
        const unmatched = Array.from({ length: 32 }, (_, index) => `zz${index}`)
        const finds = (query: string) => toolSearch(entries, query).some(tool => tool.name === 'user_fetch')

        assert(!finds(`${unmatched.join(' ')} user`), 'A 33rd token was read')
        assert(finds(`${unmatched.slice(1).join(' ')} user`), 'The 32nd token was not read')
        assert(finds(`${'zz0 '.repeat(40)} user`), 'A repeated token was counted more than once')
        // A single character is no token: it would match almost every tool
        const singles = [...'abcdefghijklmnopqrstuvwxyz0123456789'].join(' ')
        assert(finds(`${singles} user`), 'A single character was counted')
    })

    // --- handleToolCall: on_demand (meta) dispatch ---

    await test('on_demand: tool_search → tool_use executes the entry', async () => {
        const search = (await handleToolCall(
            bridge,
            entries,
            { name: 'tool_search', arguments: { query: 'user' } },
            onDemand
        )) as { name: string }[]
        assert(
            search.some(r => r.name === 'user_fetch'),
            'tool_search should find user_fetch'
        )

        const result = (await handleToolCall(
            bridge,
            entries,
            { name: 'tool_use', arguments: { name: 'user_fetch', arguments: { id: 1 } } },
            { context: ctx, headers, ...onDemand }
        )) as { id: number }
        assert(result.id === 1, `Expected user id 1, got ${result.id}`)
    })

    await test('on_demand: tool_describe returns args and response schema', async () => {
        const described = (await handleToolCall(
            bridge,
            entries,
            { name: 'tool_describe', arguments: { name: 'product.create' } },
            onDemand
        )) as {
            name: string
            args: { properties?: Record<string, unknown> }
            response: { properties?: Record<string, unknown> }
        }

        assert(described.name === 'product_create', 'Expected described tool name product_create')
        assert(
            !!described.args.properties?.name && !!described.args.properties?.price,
            'Expected name & price in args schema'
        )
        assert(!!described.response.properties?.createdAt, 'Expected createdAt in response schema')
    })

    await test('on_demand (mcp surface): tool_describe hides mcp:false entry', async () => {
        await expectReject(
            () =>
                handleToolCall(
                    bridge,
                    entries,
                    { name: 'tool_describe', arguments: { name: 'user.remove' } },
                    { surface: 'mcp', ...onDemand }
                ),
            'Tool not found'
        )
    })

    await test('on_demand (mcp surface): tool_use on mcp:false entry is blocked', async () => {
        await expectReject(
            () =>
                handleToolCall(
                    bridge,
                    entries,
                    { name: 'tool_use', arguments: { name: 'user.remove', arguments: { id: 1 } } },
                    { context: ctx, surface: 'mcp', ...onDemand }
                ),
            'Tool not found'
        )
    })

    await test('on_demand (llm surface): tool_use on mcp:false entry is allowed', async () => {
        const created = (await handleToolCall(
            bridge,
            entries,
            { name: 'tool_use', arguments: { name: 'user.create', arguments: { name: 'Temp', email: 't@t.com' } } },
            { context: ctx, headers, ...onDemand }
        )) as { id: number }

        const removed = (await handleToolCall(
            bridge,
            entries,
            { name: 'tool_use', arguments: { name: 'user.remove', arguments: { id: created.id } } },
            { context: ctx, surface: 'llm', headers: adminHeaders, ...onDemand }
        )) as { success: boolean }
        assert(removed.success === true, 'user.remove should succeed on llm surface')
    })

    // --- handleToolCall: attach_all (direct) dispatch ---

    await test('attach_all: a direct call works by wire name and by entry key', async () => {
        for (const name of ['product_fetch', 'product.fetch']) {
            const result = (await handleToolCall(
                bridge,
                entries,
                { name, arguments: { id: 1 } },
                { context: ctx, headers }
            )) as { id: number }
            assert(result.id === 1, `${name}: expected product id 1, got ${result.id}`)
        }
    })

    // attach_all already lists every entry; tool_use there would be a second, unlisted way in
    await test('attach_all refuses tool_use, tool_search and tool_describe', async () => {
        for (const name of ['tool_use', 'tool_search', 'tool_describe'])
            await expectReject(
                () =>
                    handleToolCall(
                        bridge,
                        entries,
                        { name, arguments: { name: 'product_fetch', arguments: { id: 1 } } },
                        { context: ctx, headers }
                    ),
                `Tool not found: ${name}`
            )
    })

    await test('defineBridge throws when two entries share a wire name', () => {
        let message = ''
        try {
            defineBridge({ 'user.fetch': entries['user.fetch'], user_fetch: entries['user.fetch'] })
        } catch (error: unknown) {
            message = error instanceof Error ? error.message : String(error)
        }
        assert(message.includes('user_fetch'), `Expected a collision error naming user_fetch, got "${message}"`)
    })

    // Anthropic and OpenAI refuse a whole request when one name has anything but these characters
    await test('a character the model APIs refuse in a name is listed as an underscore, and both names work', async () => {
        const named = (value: string) => defineEntry({ res: z.string(), handler: async () => value })
        const names = {
            'order:fetch': 'order_fetch',
            'usu\u00e1rio.buscar': 'usu_rio_buscar',
            'report/run now': 'report_run_now',
            'team-list_all.v2': 'team-list_all_v2'
        }
        const nameEntries = Object.fromEntries(Object.keys(names).map(key => [key, named(key)]))
        const nameBridge = defineBridge(nameEntries)

        const listed = (getTools(nameEntries, { format: 'json-schema' }) as { name: string }[]).map(tool => tool.name)
        assert(isDeepStrictEqual(listed, Object.values(names)), `Listed ${listed.join(', ')}`)

        for (const [key, wireName] of Object.entries(names))
            for (const name of [key, wireName]) {
                const ran = await handleToolCall(nameBridge, nameEntries, { name, arguments: {} })
                assert(ran === key, `${name} ran ${ran}`)
            }

        let message = ''
        try {
            defineBridge({ 'order:fetch': named(''), 'order.fetch': named('') })
        } catch (error: unknown) {
            message = String(error)
        }
        assert(
            message.includes('"order:fetch" and "order.fetch" are both listed as the tool "order_fetch"'),
            `Expected a collision error, got "${message}"`
        )
    })

    await test('attach_all (mcp surface): direct call to mcp:false entry is blocked', async () => {
        await expectReject(
            () =>
                handleToolCall(
                    bridge,
                    entries,
                    { name: 'user.remove', arguments: { id: 1 } },
                    { context: ctx, surface: 'mcp' }
                ),
            'Tool not found'
        )
    })

    // --- output cap: enforced on both paths, and the error names a real way out ---

    await test('attach_all: the output cap fires on a direct entry call', async () => {
        const original = config.maxToolOutputChars
        config.maxToolOutputChars = 50
        try {
            await expectReject(
                () =>
                    handleToolCall(
                        bridge,
                        entries,
                        { name: 'analytics.events', arguments: {} },
                        { context: ctx, headers }
                    ),
                'too large'
            )
        } finally {
            config.maxToolOutputChars = original
        }
    })

    await test('cap error says an args-less entry cannot be narrowed', async () => {
        const original = config.maxToolOutputChars
        config.maxToolOutputChars = 50
        try {
            // analytics.events declares no args, so "narrow the query" would be an instruction
            // the model cannot follow — the error must route to the operator instead.
            await expectReject(
                () =>
                    handleToolCall(
                        bridge,
                        entries,
                        { name: 'analytics.events', arguments: {} },
                        { context: ctx, headers }
                    ),
                'cannot be narrowed'
            )
        } finally {
            config.maxToolOutputChars = original
        }
    })

    await test('cap error never tells the model to call a write entry again', async () => {
        const original = config.maxToolOutputChars
        config.maxToolOutputChars = 20
        try {
            const error = await rejectionOf(() =>
                handleToolCall(
                    bridge,
                    entries,
                    { name: 'user.create', arguments: { name: 'Cap', email: 'cap@example.com' } },
                    { context: ctx, headers }
                )
            )
            const message = (error as Error).message
            // "Narrow the query" would have the model create the user again
            assert(!message.includes('Narrow the query'), `Told the model to call again: ${message}`)
            assert(message.includes('read it with a narrower query'), `Expected a way to the data, got ${message}`)
        } finally {
            config.maxToolOutputChars = original
        }
    })

    await test('cap error still says "narrow the query" for an entry that declares args', async () => {
        const original = config.maxToolOutputChars
        config.maxToolOutputChars = 20
        try {
            await expectReject(
                () =>
                    handleToolCall(
                        bridge,
                        entries,
                        { name: 'product.fetch', arguments: { id: 1 } },
                        { context: ctx, headers }
                    ),
                'Narrow the query'
            )
        } finally {
            config.maxToolOutputChars = original
        }
    })

    // --- execution parity: same validation regardless of path ---

    await test('validation error is identical via direct call and meta tool_use', async () => {
        await expectReject(
            () =>
                handleToolCall(
                    bridge,
                    entries,
                    { name: 'user.fetch', arguments: { id: 0 } },
                    { context: ctx, headers }
                ),
            ''
        )
        await expectReject(
            () =>
                handleToolCall(
                    bridge,
                    entries,
                    { name: 'tool_use', arguments: { name: 'user.fetch', arguments: { id: 0 } } },
                    { context: ctx, headers, ...onDemand }
                ),
            ''
        )
    })

    // --- middleware applies to tool calls ---

    await test('tool call without headers is denied by auth middleware', async () => {
        await expectReject(
            () =>
                handleToolCall(
                    bridge,
                    entries,
                    { name: 'tool_use', arguments: { name: 'user.fetch', arguments: { id: 1 } } },
                    onDemand
                ),
            'Unauthorized'
        )
    })

    await test('direct tool call without headers is denied by auth middleware', async () => {
        await expectReject(
            () => handleToolCall(bridge, entries, { name: 'product.fetch', arguments: { id: 1 } }),
            'Unauthorized'
        )
    })

    await test('user.remove tool call without admin header is denied', async () => {
        const created = (await handleToolCall(
            bridge,
            entries,
            { name: 'user.create', arguments: { name: 'NoAdmin', email: 'na@t.com' } },
            { headers }
        )) as { id: number }

        await expectReject(
            () =>
                handleToolCall(
                    bridge,
                    entries,
                    { name: 'user.remove', arguments: { id: created.id } },
                    { surface: 'llm', headers }
                ),
            'Admin access required'
        )
    })

    await test('admin header allows user.remove tool call', async () => {
        const created = (await handleToolCall(
            bridge,
            entries,
            { name: 'user.create', arguments: { name: 'WithAdmin', email: 'wa@t.com' } },
            { headers }
        )) as { id: number }

        const removed = (await handleToolCall(
            bridge,
            entries,
            { name: 'user.remove', arguments: { id: created.id } },
            { surface: 'llm', headers: adminHeaders }
        )) as { success: boolean }
        assert(removed.success === true, 'user.remove should succeed with admin header')
    })

    // Path-based middleware must work on tool surfaces: the synthetic request exposes the
    // matched entry name as `req.path` (so `req.path.split('/').pop()` resolves it), exactly
    // as it would over HTTP. Without this, path-deriving middlewares would crash on tool calls.
    await test('req.path exposes the entry name to middleware on tool calls', async () => {
        let seenKey: string | undefined
        createMiddleware('product.list', async (req: any) => {
            seenKey = (req.path || '').split('/').pop()
            return {}
        })

        await handleToolCall(bridge, entries, { name: 'product.list', arguments: {} }, { headers })
        assert(seenKey === 'product.list', `Expected req.path-derived key "product.list", got "${seenKey}"`)
    })

    await runSafetyAndSchemaTests()

    await runErrorTests()

    await runDenialTests()
    await runResponseTests()

    await runSurfaceTests()

    await runResultTests()

    await runIdentityTests()

    await runMountTests()

    await runOptionTests()

    await runResourceServerTests()

    await runRemovedScriptTests()

    // --- MCP transport: stateless, no sessions ---

    console.log('\n--- MCP transport (stateless) ---\n')

    const { server: httpServer, url } = await startMCPServer()

    // An inherited Object.prototype member used to resolve as an entry: `constructor` ran
    // `Object(args)` and echoed the arguments back as a successful result.
    await test('tools/call with a prototype name is a -32602 "Tool not found", not an inherited function', async () => {
        for (const name of PROTOTYPE_NAMES) {
            const response = await mcpPost(url, {
                jsonrpc: '2.0',
                id: 1,
                method: 'tools/call',
                params: { name, arguments: {} }
            })
            assert(
                response.body?.error?.code === -32602,
                `${name}: expected -32602, got ${JSON.stringify(response.body)}`
            )
            assert(
                response.body?.error?.message === `Tool not found: ${name}`,
                `${name}: got "${response.body?.error?.message}"`
            )
        }
    })

    await test('an unhandled throw reaches an MCP client as "Internal server error" with status 500', async () => {
        const response = await mcpPost(url, {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'user.refuse', arguments: { as: 'unhandled' } }
        })
        const toolError = toolErrorOf(response)
        assert(toolError.error === 'Internal server error', `Leaked or wrong text: ${toolError.error}`)
        assert(toolError.status === 500, `Expected status 500, got ${toolError.status}`)
    })

    await test('a BridgeError reaches an MCP client with its own text and status', async () => {
        const response = await mcpPost(url, {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'user.refuse', arguments: { as: 'forbidden' } }
        })
        const toolError = toolErrorOf(response)
        assert(toolError.error === 'Not yours', `Expected "Not yours", got ${toolError.error}`)
        assert(toolError.status === 403, `Expected status 403, got ${toolError.status}`)
    })

    await test('POST lists tools with no session handshake', async () => {
        const response = await mcpPost(url, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
        assert(response.status === 200, `Expected 200, got ${response.status}`)
        assert(!!response.body?.result?.tools?.length, 'Expected a non-empty tool list')
        assert(!response.sessionId, `Stateless mode must not return a session id, got "${response.sessionId}"`)
    })

    await test('initialize reports the real package version, not a hardcoded one', async () => {
        const packageVersion = JSON.parse(readFileSync(join(__dirname, '../package.json'), 'utf8')).version
        const response = await mcpPost(url, {
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '0.0.0' } }
        })
        assert(
            response.body?.result?.serverInfo?.name === 'typed-bridge',
            `Expected the default name "typed-bridge", got "${response.body?.result?.serverInfo?.name}"`
        )
        assert(
            response.body?.result?.serverInfo?.version === packageVersion,
            `Expected server version "${packageVersion}", got "${response.body?.result?.serverInfo?.version}"`
        )
    })

    const { server: namedServer, url: namedUrl } = await startMCPServer({
        name: 'hellodb',
        version: '1.4.0',
        title: 'HelloDB',
        instructions: 'Call db_list first.'
    })

    await test('initialize on 2025-11-25 returns the configured serverInfo and instructions', async () => {
        const response = await mcpPost(namedUrl, {
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '0.0.0' } }
        })
        const result = response.body?.result
        assert(response.status === 200, `Expected 200, got ${response.status}`)
        assert(
            result?.serverInfo?.name === 'hellodb' &&
                result.serverInfo.version === '1.4.0' &&
                result.serverInfo.title === 'HelloDB',
            `Unexpected serverInfo ${JSON.stringify(result?.serverInfo)}`
        )
        assert(result?.instructions === 'Call db_list first.', `Unexpected instructions "${result?.instructions}"`)
    })

    await test('server/discover on 2026-07-28 returns serverInfo and instructions', async () => {
        const response = await mcpPost(
            namedUrl,
            { jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: MODERN_ENVELOPE } },
            { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'server/discover' }
        )
        const result = response.body?.result
        assert(response.status === 200, `Expected 200, got ${response.status}`)
        assert(!!result?.supportedVersions?.includes('2026-07-28'), 'Expected 2026-07-28 among supportedVersions')
        assert(result?.instructions === 'Call db_list first.', `Unexpected instructions "${result?.instructions}"`)
        assert(
            result?._meta?.['io.modelcontextprotocol/serverInfo']?.name === 'hellodb',
            `Unexpected serverInfo ${JSON.stringify(result?._meta)}`
        )
    })

    const callProductOn2026 = () =>
        mcpPost(
            namedUrl,
            {
                jsonrpc: '2.0',
                id: 1,
                method: 'tools/call',
                params: { name: 'product.fetch', arguments: { id: 1 }, _meta: MODERN_ENVELOPE }
            },
            { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': 'product.fetch' }
        )

    await test('tools/call on 2026-07-28 returns resultType "complete"', async () => {
        const response = await callProductOn2026()
        const result = response.body?.result
        assert(response.status === 200, `Expected 200, got ${response.status}: ${JSON.stringify(response.body)}`)
        assert(result?.resultType === 'complete', `Expected resultType "complete", got "${result?.resultType}"`)
        assert(JSON.parse(result?.content?.[0]?.text || '{}').id === 1, 'Expected product 1 in the result')
    })

    // Only a stream gets keepalives. Claude Code gives up on a tool that sent nothing for 60 seconds,
    // and the model then runs a write again that did finish.
    await test('tools/call on 2026-07-28 is answered as an event stream', async () => {
        const { contentType } = await callProductOn2026()
        assert(contentType === 'text/event-stream', `Expected text/event-stream, got ${contentType}`)
    })

    await test('a 2026-07-28 request without Mcp-Method gets 400 -32020', async () => {
        const response = await mcpPost(
            namedUrl,
            { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: MODERN_ENVELOPE } },
            { 'mcp-protocol-version': '2026-07-28' }
        )
        assert(response.status === 400, `Expected 400, got ${response.status}`)
        assert(response.body?.error?.code === -32020, `Expected -32020, got ${response.body?.error?.code}`)
    })

    namedServer.close()

    const { server: guardedServer, url: guardedUrl } = await startMCPServer({
        allowedHosts: ['127.0.0.1'],
        allowedOrigins: ['https://app.example.com']
    })
    const listTools = { jsonrpc: '2.0', id: 1, method: 'tools/list' }

    await test('a request from a listed Origin, or with no Origin, passes', async () => {
        const listed = await mcpPost(guardedUrl, listTools, { origin: 'https://app.example.com' })
        const noOrigin = await mcpPost(guardedUrl, listTools)
        assert(listed.status === 200, `Listed origin: expected 200, got ${listed.status}`)
        assert(noOrigin.status === 200, `No origin: expected 200, got ${noOrigin.status}`)
    })

    await test('a request from an Origin outside allowedOrigins gets 403', async () => {
        const response = await mcpPost(guardedUrl, listTools, { origin: 'https://evil.example.com' })
        assert(response.status === 403, `Expected 403, got ${response.status}`)
    })

    // A desktop app's pages can have a random host under a scheme of their own
    await test('allowedOrigins takes a whole scheme, and nothing outside it', async () => {
        const { server, url } = await startMCPServer({ allowedOrigins: ['vscode-webview://*'] })
        try {
            const webview = await mcpPost(url, listTools, { origin: 'vscode-webview://1f2e3d' })
            const website = await mcpPost(url, listTools, { origin: 'https://1f2e3d' })
            assert(webview.status === 200, `The scheme's own origin: expected 200, got ${webview.status}`)
            assert(website.status === 403, `Another scheme: expected 403, got ${website.status}`)
        } finally {
            server.close()
        }
    })

    await test('a request whose Host is outside allowedHosts gets 403', async () => {
        // fetch() drops a custom Host header, so this goes through node:http
        const { status } = await postWithHost(guardedUrl, 'attacker.example.com', listTools)
        assert(status === 403, `Expected 403, got ${status}`)
        assert((await postWithHost(guardedUrl, '127.0.0.1', listTools)).status === 200, 'A listed Host should pass')
    })

    guardedServer.close()

    await test('createBridge exposes WWW-Authenticate and Mcp-Protocol-Version to browsers', async () => {
        const { server, origin } = await startBridgeServer(bridge, entries, true)
        try {
            const response = await fetch(`${origin}/bridge/health`, { headers: { origin: 'https://app.example.com' } })
            const exposed = (response.headers.get('access-control-expose-headers') || '').toLowerCase()
            assert(exposed.includes('www-authenticate'), `WWW-Authenticate not exposed: "${exposed}"`)
            assert(exposed.includes('mcp-protocol-version'), `Mcp-Protocol-Version not exposed: "${exposed}"`)
        } finally {
            server.close()
        }
    })

    // 4.x skipped the mount silently, leaving an app with no MCP endpoint and no hint why
    await test('createBridge with mcp but no entries throws at startup', () => {
        let message = ''
        try {
            createBridge(bridge, 0, '/bridge', { mcp: true })
        } catch (error: unknown) {
            message = error instanceof Error ? error.message : String(error)
        }
        assert(message.includes('entries'), `Expected a startup error naming entries, got "${message}"`)
    })

    // The server's attach_all listing is its own code path — getTools never runs for MCP — so
    // it gets exercised over the real transport rather than assumed to match.
    await test('the MCP server defaults to attach_all, by wire name', async () => {
        const { server: defaultServer, url: defaultUrl } = await startMCPServer({ toolMode: undefined })
        try {
            const response = await mcpPost(defaultUrl, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
            const names = (response.body?.result?.tools || []).map(tool => tool.name)

            assert(names.includes('product_fetch'), 'The default server must list the entries themselves')
            assert(!names.includes('user_remove'), 'mcp:false entry must stay hidden in attach_all')
            assert(!names.includes('tool_search'), 'attach_all must not list the discovery tools')
            assert(names.length === totalEntries - 1, `Expected ${totalEntries - 1} tools, got ${names.length}`)
        } finally {
            defaultServer.close()
        }
    })

    await test('tools/list carries title, annotations and outputSchema, leaving unset fields out', async () => {
        const { server: listServer, url: listUrl } = await startMCPServer({ toolMode: 'attach_all' })
        try {
            const response = await mcpPost(listUrl, { jsonrpc: '2.0', id: 1, method: 'tools/list' })

            const userFetch = listedTool(response, 'user_fetch')
            assert(userFetch?.title === 'Fetch user', `Expected title "Fetch user", got "${userFetch?.title}"`)
            assert(userFetch?.annotations?.readOnlyHint === true, 'Expected readOnlyHint on user_fetch')
            assert(userFetch?.outputSchema?.type === 'object', 'An object res must be listed as outputSchema')

            // order.resolve returns a union and user.fetchAll an array: no object root, no outputSchema
            const resolve = listedTool(response, 'order_resolve')
            const fetchAll = listedTool(response, 'user_fetchAll')
            assert(!!resolve && !('outputSchema' in resolve), 'A union res must not be listed as outputSchema')
            assert(!!fetchAll && !('outputSchema' in fetchAll), 'An array res must not be listed as outputSchema')

            const { server: bareServer, url: bareUrl } = await startMCPServer({ toolMode: 'attach_all' }, shapeEntries)
            try {
                const bare = listedTool(
                    await mcpPost(bareUrl, { jsonrpc: '2.0', id: 1, method: 'tools/list' }),
                    'shape_area'
                )
                assert(!!bare, 'Expected shape_area to be listed')
                assert(!('title' in bare) && !('annotations' in bare), 'Unset title/annotations must be left out')
            } finally {
                bareServer.close()
            }
        } finally {
            listServer.close()
        }
    })

    const { server: structuredServer, url: structuredUrl } = await startMCPServer(
        { toolMode: 'attach_all' },
        profileEntries
    )

    await test('a result with extra keys is stripped to res, in structuredContent and in text', async () => {
        const response = await mcpPost(structuredUrl, {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'profile_get', arguments: {} }
        })
        const result = response.body?.result
        const text = JSON.parse(result?.content?.[0]?.text || '{}')

        assert(
            JSON.stringify(result?.structuredContent) ===
                JSON.stringify({ id: 1, name: 'Neil', joinedAt: '2026-01-02T03:04:05.000Z' }),
            `Unexpected structuredContent ${JSON.stringify(result?.structuredContent)}`
        )
        assert(!('passwordHash' in text), 'An undeclared key leaked into the text content')
        assert(text.joinedAt === '2026-01-02T03:04:05.000Z', 'Text and structuredContent should carry the same JSON')
    })

    await test('a result that fails res returns the schema-mismatch tool error', async () => {
        const response = await mcpPost(structuredUrl, {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'profile_broken', arguments: {} }
        })
        assert(response.body?.result?.isError === true, 'Expected a tool error')
        assert(
            toolErrorOf(response).error === 'Result did not match the declared schema',
            `Unexpected error ${response.body?.result?.content?.[0]?.text}`
        )
    })

    await test('tools/call tool_use on an attach_all server is a -32602 "Tool not found"', async () => {
        const response = await mcpPost(structuredUrl, {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'tool_use', arguments: { name: 'profile_get', arguments: {} } }
        })
        assert(response.body?.error?.code === -32602, `Expected -32602, got ${JSON.stringify(response.body)}`)
    })

    structuredServer.close()

    // The old shared-server design would fail here: Protocol.connect() throws once a Server is
    // already bound to a transport, so a second in-flight request would collide with the first.
    await test('concurrent POSTs are each served independently', async () => {
        const responses = await Promise.all(
            [1, 2, 3, 4, 5].map(id => mcpPost(url, { jsonrpc: '2.0', id, method: 'tools/list' }))
        )

        responses.forEach((response, index) => {
            assert(response.status === 200, `Request ${index} got ${response.status}`)
            assert(!!response.body?.result?.tools?.length, `Request ${index} returned no tools`)
        })
    })

    // RFC 9110 requires a 405 to name the methods the resource does accept.
    await test('GET returns 405 with Allow — stateless mode has no standalone stream', async () => {
        const response = await fetch(url, { headers: { accept: 'text/event-stream' } })
        assert(response.status === 405, `Expected 405, got ${response.status}`)
        assert(
            response.headers.get('allow') === 'POST',
            `Expected "Allow: POST", got "${response.headers.get('allow')}"`
        )
    })

    await test('DELETE returns 405 with Allow — there is no session to tear down', async () => {
        const response = await fetch(url, { method: 'DELETE' })
        assert(response.status === 405, `Expected 405, got ${response.status}`)
        assert(
            response.headers.get('allow') === 'POST',
            `Expected "Allow: POST", got "${response.headers.get('allow')}"`
        )
    })

    httpServer.close()

    console.log(`\n--- Results: ${passed} passed, ${failed} failed ---\n`)
    process.exit(failed > 0 ? 1 : 0)
}

// --- Phase 1: entry lookup, listed schemas, date args, error policy, blocked requests ---

const PROTOTYPE_NAMES = ['constructor', 'toString', '__proto__', 'hasOwnProperty']

// Entries exercising argument shapes the demo doesn't have. `shape.area` takes a union root;
// `event.schedule` takes dates, which JSON can only carry as strings.
const shapeEntries = {
    'shape.area': defineEntry({
        description: 'Area of a circle or a square',
        args: z.union([z.object({ radius: z.number() }), z.object({ side: z.number() })]),
        res: z.object({ area: z.number() }),
        handler: async args => ({ area: 'radius' in args ? Math.PI * args.radius ** 2 : args.side ** 2 })
    }),
    'event.schedule': defineEntry({
        description: 'Schedule an event',
        args: z.object({ at: z.date(), reminders: z.array(z.date()).optional() }),
        res: z.object({ year: z.number(), reminderCount: z.number() }),
        // getUTCFullYear throws on a string, so a passing call proves the handler got a Date
        handler: async args => ({ year: args.at.getUTCFullYear(), reminderCount: args.reminders?.length ?? 0 })
    })
}
const shapeBridge = defineBridge(shapeEntries)

const treeNode = z.object({
    value: z.string(),
    get children() {
        return z.array(treeNode)
    }
})

// Recursive, and not always an object
const condition: z.ZodType = z.union([z.string(), z.object({ and: z.array(z.lazy(() => condition)) })])

// Every args root whose JSON Schema is not an object by itself
const rootEntries = {
    'tree.save': defineEntry({
        args: z.discriminatedUnion('op', [
            z.object({ op: z.literal('put'), node: treeNode }),
            z.discriminatedUnion('op', [
                z.object({ op: z.literal('move'), to: z.string() }),
                z.object({ op: z.literal('clear') })
            ])
        ]),
        res: z.string(),
        handler: async args => args.op
    }),
    'note.add': defineEntry({
        args: z.object({ text: z.string() }).nullable(),
        res: z.string(),
        handler: async args => args?.text ?? ''
    }),
    'page.list': defineEntry({
        args: z
            .object({ cursor: z.string() })
            .and(z.union([z.object({ team: z.string() }), z.object({ user: z.string() })])),
        res: z.string(),
        handler: async args => args.cursor
    }),
    'row.filter': defineEntry({
        args: condition,
        res: z.string(),
        handler: async args => JSON.stringify(args)
    }),
    // Any keys, so Zod lists none
    'tag.set': defineEntry({
        args: z.record(z.string(), z.string()),
        res: z.string(),
        handler: async args => Object.keys(args).join()
    }),
    'score.set': defineEntry({
        args: z.record(z.string(), z.number()).nullable(),
        res: z.string(),
        handler: async args => Object.keys(args ?? {}).join()
    }),
    // Listed as a `$ref` to its own definition
    'user.save': defineEntry({
        args: z.object({ name: z.string() }).meta({ id: 'TestUser' }).optional(),
        res: z.string(),
        handler: async args => args?.name ?? ''
    })
}

// Results that don't match their own `res`: one with an undeclared key, one with a wrong type
const profileEntries = {
    'profile.get': defineEntry({
        description: 'The signed-in profile',
        res: z.object({ id: z.number(), name: z.string(), joinedAt: z.date() }),
        // The extra key is what a careless handler leaks: a whole database row, not the declared shape
        handler: async () =>
            ({ id: 1, name: 'Neil', joinedAt: new Date('2026-01-02T03:04:05Z'), passwordHash: 'x' }) as {
                id: number
                name: string
                joinedAt: Date
            }
    }),
    'profile.broken': defineEntry({
        description: 'Returns the wrong type',
        annotations: { readOnlyHint: true },
        res: z.object({ id: z.number() }),
        handler: async () => JSON.parse('{"id":"not-a-number"}')
    })
}

async function runSafetyAndSchemaTests() {
    console.log('\n--- Entry lookup, schemas, error policy ---\n')

    await test('a prototype name is never callable as a direct tool call', async () => {
        for (const name of PROTOTYPE_NAMES)
            await expectReject(
                () => handleToolCall(bridge, entries, { name, arguments: {} }, { context: ctx, headers }),
                `Tool not found: ${name}`
            )
    })

    await test('a prototype name is never callable or describable through tool_use / tool_describe', async () => {
        for (const name of PROTOTYPE_NAMES) {
            await expectReject(
                () =>
                    handleToolCall(
                        bridge,
                        entries,
                        { name: 'tool_use', arguments: { name, arguments: {} } },
                        { context: ctx, headers, ...onDemand }
                    ),
                `Tool not found: ${name}`
            )
            await expectReject(
                () => handleToolCall(bridge, entries, { name: 'tool_describe', arguments: { name } }, onDemand),
                `Tool not found: ${name}`
            )
        }
    })

    await test('defineBridge returns a handler table with no inherited members', () => {
        assert(Object.getPrototypeOf(bridge) === null, 'The bridge should be built on Object.create(null)')
    })

    // An HTTP-only entry is never a tool, so tool names can't clash with it
    await test('an entry hidden from both surfaces may use any name, also a reserved or taken one', async () => {
        const hidden = (value: string) =>
            defineEntry({ mcp: false, llm: false, res: z.string(), handler: async () => value })
        const visible = (value: string) => defineEntry({ res: z.string(), handler: async () => value })

        const nameEntries = {
            'tool.search': hidden('http-only'),
            tool_use: hidden('http-only'),
            badge_fetch: hidden('http-only'),
            'badge.fetch': visible('visible'),
            'team.fetch': visible('visible'),
            team_fetch: hidden('http-only'),
            'plan.fetch': hidden('http-only'),
            plan_fetch: hidden('http-only')
        }
        const nameBridge = defineBridge(nameEntries)

        // A hidden entry never stands in front of a visible one listed by the same name
        for (const name of ['badge_fetch', 'badge.fetch', 'team_fetch', 'team.fetch']) {
            const direct = await handleToolCall(nameBridge, nameEntries, { name, arguments: {} })
            assert(direct === 'visible', `${name}: the direct call ran the ${direct} entry`)

            const used = await handleToolCall(
                nameBridge,
                nameEntries,
                { name: 'tool_use', arguments: { name } },
                onDemand
            )
            assert(used === 'visible', `${name}: tool_use ran the ${used} entry`)
        }

        await expectReject(
            () => handleToolCall(nameBridge, nameEntries, { name: 'plan_fetch', arguments: {} }),
            'Tool not found: plan_fetch'
        )
    })

    await test('a name that two entries on one surface share, or a reserved one, still stops startup', () => {
        for (const hiddenFrom of ['llm', 'mcp']) {
            const visible = defineEntry({ [hiddenFrom]: false, res: z.string(), handler: async () => '' })

            for (const names of [['badge.fetch', 'badge_fetch'], ['tool.search']]) {
                let message = ''
                try {
                    defineBridge(Object.fromEntries(names.map(name => [name, visible])))
                } catch (error: unknown) {
                    message = String(error)
                }
                assert(message.includes(names[0]), `${hiddenFrom}: false: no error naming ${names[0]}: "${message}"`)
            }
        }
    })

    await test('a .default() field is optional in the listed schema', () => {
        const tools = getTools(entries, { toolMode: 'attach_all', format: 'json-schema' }) as {
            name: string
            parameters: { properties: { shippingAddress: { required?: string[] } } }
        }[]
        const orderCreate = tools.find(tool => tool.name === 'order_create')
        const required = orderCreate?.parameters.properties.shippingAddress.required || []
        assert(required.includes('street'), `Expected "street" to stay required, got ${required.join(', ')}`)
        assert(!required.includes('country'), 'A .default() field must not be listed as required')
    })

    await test('a union args root is listed as one flat object, requiring only what every variant requires', () => {
        const area = toToolInputSchema(shapeEntries['shape.area'].args)
        assert(
            isDeepStrictEqual(area, {
                type: 'object',
                properties: { radius: { type: 'number' }, side: { type: 'number' } }
            }),
            `Got ${JSON.stringify(area)}`
        )

        const save = toToolInputSchema(rootEntries['tree.save'].args) as ListedSchema
        assert(isDeepStrictEqual(save.required, ['op']), `Expected only "op" required, got ${save.required}`)
        assert(
            isDeepStrictEqual(save.properties.op, {
                anyOf: [
                    { type: 'string', const: 'put' },
                    { type: 'string', const: 'move' },
                    { type: 'string', const: 'clear' }
                ]
            }),
            `A key the variants disagree on: ${JSON.stringify(save.properties.op)}`
        )
        assert(isDeepStrictEqual(save.properties.to, { type: 'string' }), 'A nested union lost its fields')

        const variant = z.object({ id: z.string() })
        const agreed = toToolInputSchema(z.union([variant, variant.extend({ note: z.string() })])) as ListedSchema
        assert(
            isDeepStrictEqual(agreed.properties.id, { type: 'string' }),
            `A key the variants agree on: ${JSON.stringify(agreed.properties.id)}`
        )
    })

    await test('a nullable, reused or intersected args root is listed with its fields, not as a no-args tool', () => {
        const nullable = toToolInputSchema(rootEntries['note.add'].args) as ListedSchema
        assert(isDeepStrictEqual(nullable.required, ['text']), `nullable: got ${JSON.stringify(nullable)}`)

        const reused = toToolInputSchema(rootEntries['user.save'].args) as ListedSchema
        assert(
            isDeepStrictEqual(reused.required, ['name']) && !reused.$defs,
            `a $ref, with nothing left that refers to it: got ${JSON.stringify(reused)}`
        )

        // Zod writes the slash of an id as `~1` in a reference to it
        const named = z.object({ name: z.string() }).meta({ id: 'test/Name' })
        for (const args of [named, named.optional(), z.union([named, named.extend({ age: z.number() })])]) {
            const listed = toToolInputSchema(args) as ListedSchema
            assert(isDeepStrictEqual(listed.required, ['name']), `an id with a slash: got ${JSON.stringify(listed)}`)
        }

        const intersected = toToolInputSchema(rootEntries['page.list'].args) as ListedSchema
        assert(
            isDeepStrictEqual(Object.keys(intersected.properties), ['cursor', 'team', 'user']) &&
                isDeepStrictEqual(intersected.required, ['cursor']),
            `intersection: got ${JSON.stringify(intersected)}`
        )
    })

    // Only the objects of a union are listed, but what is recursive in it can still be any of it
    await test('a recursive union as args is listed with everything it takes further down', () => {
        const linked: z.ZodType = z.lazy(() => z.object({ next: linked }).nullable())
        const cases: [string, z.ZodType, unknown[], unknown][] = [
            ['a union', condition, [{ and: ['a', { and: ['b'] }] }], { and: [1] }],
            ['a nullable', linked, [{ next: null }, { next: { next: null } }], { next: 'a' }],
            ['z.json()', z.json(), [{ a: 1 }, { a: { b: [1, 'x', null] } }], []]
        ]
        for (const [name, args, accepted, refused] of cases) {
            const listed = toToolInputSchema(args)
            const validate = new AjvJsonSchemaValidator().getValidator(listed)
            for (const value of accepted) {
                assert(args.safeParse(value).success, `${name}: Zod refuses ${JSON.stringify(value)}`)
                const { valid, errorMessage } = validate(value)
                assert(
                    valid,
                    `${name}: ${JSON.stringify(value)} is refused: ${errorMessage} by ${JSON.stringify(listed)}`
                )
            }
            assert(!validate(refused).valid, `${name}: ${JSON.stringify(refused)} is accepted`)
        }
    })

    // A client that checks arguments, or a model API's strict mode, refused calls Zod takes: the variant that
    // takes anything was dropped, and the strict one was listed alone, with its required field
    await test('a union with a variant that takes anything is listed taking any object', () => {
        const strict = z.strictObject({ id: z.string() })
        const unions = {
            any: z.union([strict, z.any()]),
            unknown: z.union([strict, z.unknown()]),
            custom: z.union([strict, z.custom()]),
            'instanceof Object described': z.union([strict, z.instanceof(Object).describe('any object')])
        }

        for (const [kind, args] of Object.entries(unions)) {
            const listed = toToolInputSchema(args)
            const validate = new AjvJsonSchemaValidator().getValidator(listed)
            for (const value of [{ id: 'a' }, { other: 1 }, {}]) {
                assert(args.safeParse(value).success, `${kind}: Zod refuses ${JSON.stringify(value)}`)
                assert(
                    validate(value).valid,
                    `${kind}: ${JSON.stringify(value)} is refused by ${JSON.stringify(listed)}`
                )
            }
        }
    })

    // Zod lists these with no type too, but no JSON object is one of them. Taken as any object, they
    // left `id` optional, and a model that sent no `id` got its call refused.
    await test('a union with a variant that takes no object is listed as its object variant alone', () => {
        const object = z.object({ id: z.string(), note: z.undefined().optional() })
        const takeNoObject: Record<string, z.ZodType> = {
            undefined: z.undefined(),
            void: z.void(),
            'literal undefined': z.literal(undefined),
            'optional undefined': z.undefined().optional(),
            bigint: z.bigint(),
            symbol: z.symbol(),
            nan: z.nan(),
            map: z.map(z.string(), z.string()),
            set: z.set(z.string()),
            'instanceof Date': z.instanceof(Date),
            // `.describe()`, `.meta()` and `.refine()` copy a schema without the class `z.instanceof()` was given
            'instanceof Date described': z.instanceof(Date).describe('when'),
            'instanceof Date with meta': z.instanceof(Date).meta({ description: 'when' }),
            'instanceof Date refined': z.instanceof(Date).refine(date => !isNaN(date.getTime())),
            'instanceof Date described, then optional': z.instanceof(Date).describe('when').optional(),
            'instanceof Buffer with meta': z.instanceof(Buffer).meta({ title: 'file' }),
            function: z.function(),
            promise: z.promise(z.any())
        }

        const expected = toToolInputSchema(object)
        for (const [kind, variant] of Object.entries(takeNoObject)) {
            const listed = toToolInputSchema(z.union([object, variant]))
            assert(isDeepStrictEqual(listed, expected), `${kind}: got ${JSON.stringify(listed)}`)
        }

        const intersected = toToolInputSchema(z.intersection(object, z.object({ n: z.number() }).or(z.undefined())))
        assert(
            isDeepStrictEqual(intersected.required, ['id', 'n']),
            `in an intersection: got ${JSON.stringify(intersected)}`
        )
    })

    // A closed object without fields tells the model to send nothing, and a client may drop what it does send
    await test('args that can be anything are listed as an open object, and no args as a closed one', () => {
        const open = { type: 'object', properties: {} }
        const anything: Record<string, z.ZodType> = {
            any: z.any(),
            unknown: z.unknown(),
            optional: z.any().optional(),
            nullable: z.any().nullable(),
            described: z.any().describe('A filter'),
            custom: z.custom<{ id: string }>(),
            transformed: z.any().transform(value => value)
        }
        for (const [kind, args] of Object.entries(anything)) {
            const listed = toToolInputSchema(args)
            assert(isDeepStrictEqual(listed, open), `${kind}: got ${JSON.stringify(listed)}`)
        }

        for (const args of [undefined, z.strictObject({})]) {
            const listed = toToolInputSchema(args)
            assert(
                isDeepStrictEqual(listed, { ...open, additionalProperties: false }),
                `no args: got ${JSON.stringify(listed)}`
            )
        }
    })

    // The Anthropic and OpenAI APIs refuse a whole request when one tool has any of these at its
    // root, and OpenAI also when one has no `properties`
    await test('no listed tool has anyOf, oneOf or allOf at its root, all have properties, and every $ref resolves', async () => {
        const listings: Record<string, ListedSchema[]> = {
            openai: (getTools(rootEntries, { format: 'openai' }) as any[]).map(tool => tool.function.parameters),
            anthropic: (getTools(rootEntries, { format: 'anthropic' }) as any[]).map(tool => tool.input_schema),
            'json-schema': (getTools(rootEntries, { format: 'json-schema' }) as any[]).map(tool => tool.parameters)
        }
        const { server, url } = await startMCPServer({ toolMode: 'attach_all' }, rootEntries)
        try {
            const response = await mcpPost(url, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
            listings.mcp = (response.body?.result?.tools ?? []).map(tool => tool.inputSchema)
        } finally {
            server.close()
        }

        for (const [format, schemas] of Object.entries(listings)) {
            assert(schemas.length === Object.keys(rootEntries).length, `${format}: listed ${schemas.length} tools`)

            for (const schema of schemas) {
                const text = JSON.stringify(schema)
                assert(schema.type === 'object', `${format}: the root is not an object: ${text}`)
                assert(!!schema.properties, `${format}: no properties at the root: ${text}`)
                assert(
                    !('anyOf' in schema) && !('oneOf' in schema) && !('allOf' in schema),
                    `${format}: a combinator at the root: ${text}`
                )
                for (const [, name] of text.matchAll(/"\$ref":"#\/\$defs\/([^"]+)"/g))
                    assert(!!schema.$defs?.[name], `${format}: $ref to a missing $defs/${name}: ${text}`)
            }
        }
    })

    await test('every variant of a union args entry is still callable, and still checked', async () => {
        const rootBridge = defineBridge(rootEntries)
        const save = (args: Record<string, unknown>) =>
            handleToolCall(rootBridge, rootEntries, { name: 'tree_save', arguments: args })

        const node = { value: 'root', children: [{ value: 'leaf', children: [] }] }
        assert((await save({ op: 'put', node })) === 'put', 'put failed')
        assert((await save({ op: 'move', to: 'trash' })) === 'move', 'move failed')
        assert((await save({ op: 'clear' })) === 'clear', 'clear failed')
        await expectReject(() => save({ op: 'put' }), 'node: ')
    })

    await test('a union args entry is callable with either branch', async () => {
        const square = (await handleToolCall(shapeBridge, shapeEntries, {
            name: 'shape.area',
            arguments: { side: 3 }
        })) as { area: number }
        assert(square.area === 9, `Expected area 9, got ${square.area}`)
    })

    await test('a z.date() arg accepts an ISO string, nested in an array too', async () => {
        const reminders = [
            '2026-02-28T09:00:00.000Z',
            '2026-02-27',
            // Models write both: the user's own offset, and no offset at all
            '2026-02-26T09:00:00+05:30',
            '2026-02-25T09:00:00'
        ]
        const result = (await handleToolCall(shapeBridge, shapeEntries, {
            name: 'event.schedule',
            arguments: { at: '2026-03-01T10:00:00Z', reminders }
        })) as { year: number; reminderCount: number }
        assert(result.year === 2026, `Expected year 2026, got ${result.year}`)
        assert(result.reminderCount === 4, `Expected 4 reminders, got ${result.reminderCount}`)
    })

    await test('a z.date() arg accepts an ISO string inside a discriminated union, and when nullable', async () => {
        const unionEntries = {
            'event.move': defineEntry({
                args: z.object({
                    to: z.date().nullable(),
                    change: z.discriminatedUnion('kind', [
                        z.object({ kind: z.literal('once'), at: z.date() }),
                        z.object({ kind: z.literal('weekly'), from: z.date(), days: z.array(z.date()) })
                    ])
                }),
                res: z.object({ years: z.array(z.number()) }),
                handler: async ({ to, change }) => {
                    const dates = change.kind === 'weekly' ? [change.from, ...change.days] : [change.at]
                    return { years: [to, ...dates].map(date => date?.getUTCFullYear() ?? 0) }
                }
            })
        }
        const result = await handleToolCall(defineBridge(unionEntries), unionEntries, {
            name: 'event_move',
            arguments: {
                to: '2026-03-01T10:00:00Z',
                change: { kind: 'weekly', from: '2027-01-01', days: ['2028-01-01', '2029-01-01'] }
            }
        })
        assert(isDeepStrictEqual(result, { years: [2026, 2027, 2028, 2029] }), `Got ${JSON.stringify(result)}`)
    })

    // Converting dates in a plain union meant choosing a variant from the issues of all of them, which Zod
    // shares between variants: a recursive union of a few hundred bytes held up the server for seconds.
    // A discriminated union reports the issues of the variant whose tag was sent, and only those.
    await test('an ISO string becomes a date in a discriminated union, and never inside a plain union', async () => {
        const isoDay = '2026-01-01'
        const day = new Date(isoDay)

        const range = z.object({ type: z.literal('range'), from: z.date(), to: z.date() })
        const month = z.object({ type: z.literal('month'), from: z.string(), until: z.date() })
        const period = z.discriminatedUnion('type', [range, month])

        const accepted: [z.ZodType, Record<string, unknown>, unknown][] = [
            [period, { type: 'range', from: isoDay, to: isoDay }, { type: 'range', from: day, to: day }],
            [period, { type: 'month', from: isoDay, until: isoDay }, { type: 'month', from: isoDay, until: day }],
            [
                z.object({ periods: z.array(period.nullable()) }),
                { periods: [null, { type: 'month', from: isoDay, until: isoDay }] },
                { periods: [null, { type: 'month', from: isoDay, until: day }] }
            ]
        ]
        for (const [args, input, expected] of accepted) {
            const parsed = await parsedBy(args, input)
            assert(isDeepStrictEqual(parsed, expected), format('%j: got %o', input, parsed))
        }

        const refused: [z.ZodType, Record<string, unknown>, string][] = [
            [
                z.union([range, month]),
                { type: 'month', from: isoDay, until: isoDay },
                'until: Invalid input: expected date, received string'
            ],
            [z.object({ at: z.date().or(z.null()) }), { at: isoDay }, 'at: Invalid input']
        ]
        for (const [args, input, expected] of refused) {
            const { message } = (await rejectionOf(() => parsedBy(args, input))) as BridgeError
            assert(message === expected, format('%j: expected "%s", got "%s"', input, expected, message))
        }

        // What is still wrong is all that the error names
        const plan = z.discriminatedUnion('kind', [
            z.object({ kind: z.literal('once'), day: z.date() }),
            z.object({ kind: z.literal('range'), day: z.date(), end: z.date(), limit: z.number() })
        ])
        const { message } = (await rejectionOf(() =>
            parsedBy(plan, { kind: 'range', day: isoDay, end: isoDay, limit: '10' })
        )) as BridgeError
        assert(message === 'limit: Invalid input: expected number, received string', `Got "${message}"`)
    })

    // Each date used to copy the whole array it sits in: 50,000 of them blocked the server for a minute
    await test('50,000 ISO dates parse in under a second, and the caller keeps its own args', async () => {
        const bulkBridge = defineBridge({
            'event.import': defineEntry({
                args: z.object({ events: z.array(z.object({ at: z.date() })), skip: z.array(z.date()) }),
                res: z.number(),
                handler: async ({ events, skip }) =>
                    events.filter(event => event.at instanceof Date).length +
                    skip.filter(date => date instanceof Date).length
            })
        })
        const args = {
            events: Array.from({ length: 25_000 }, () => ({ at: '2026-01-01' })),
            skip: Array(25_000).fill('2026-01-02T00:00:00Z')
        }
        const before = structuredClone(args)
        const startTime = Date.now()
        // Typed for a caller in TypeScript, who passes dates; JSON can only carry strings
        const converted = await bulkBridge['event.import'](args as never, {})
        const elapsed = Date.now() - startTime

        assert(converted === 50_000, `Expected 50,000 dates, got ${converted}`)
        assert(elapsed < 1000, `Took ${elapsed} ms`)
        assert(isDeepStrictEqual(args, before), 'The caller args were changed')
    })

    await test('a z.date() arg still rejects a string that is not an ISO date', async () => {
        // JavaScript reads the second as 4 March, and the third as 2 March
        for (const at of ['next tuesday', '03/04/2026', '2026-02-30'])
            await expectReject(
                () => handleToolCall(shapeBridge, shapeEntries, { name: 'event.schedule', arguments: { at } }),
                'at: '
            )
    })

    await test('an unhandled throw becomes "Internal server error" with status 500', async () => {
        const error = await rejectionOf(() =>
            handleToolCall(bridge, entries, { name: 'user.refuse', arguments: { as: 'unhandled' } }, { headers })
        )
        assert(error instanceof BridgeError, 'Expected a BridgeError')
        assert(error.message === 'Internal server error', `Leaked the real message: "${error.message}"`)
        assert(error.status === 500, `Expected status 500, got ${error.status}`)
    })

    await test('a BridgeError keeps its text and status on a tool call', async () => {
        const error = await rejectionOf(() =>
            handleToolCall(bridge, entries, { name: 'user.refuse', arguments: { as: 'notFound' } }, { headers })
        )
        assert(error instanceof BridgeError, 'Expected a BridgeError')
        assert(error.message === 'Nothing here', `Expected "Nothing here", got "${error.message}"`)
        assert(error.status === 404, `Expected status 404, got ${error.status}`)
    })

    await test('a validation error is flattened to "path: message" with status 400', async () => {
        const error = await rejectionOf(() =>
            handleToolCall(bridge, entries, { name: 'user.fetch', arguments: { id: 0 } }, { headers })
        )
        assert(error instanceof BridgeError, 'Expected a BridgeError')
        assert(error.message.startsWith('id: '), `Expected "id: …", got "${error.message}"`)
        assert(!error.message.includes('"code"'), `Raw issue JSON leaked: ${error.message}`)
        assert(error.status === 400, `Expected status 400, got ${error.status}`)
    })

    await test('a middleware that blocks without responding gets a 403 instead of hanging', async () => {
        const silentEntries = {
            'silent.block': defineEntry({ res: z.object({ ok: z.boolean() }), handler: async () => ({ ok: true }) })
        }
        createMiddleware('silent.block', async () => ({ next: false }))

        const { server, origin } = await startBridgeServer(defineBridge(silentEntries), silentEntries)
        try {
            const response = await fetch(`${origin}/bridge/silent.block`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: '{}',
                signal: AbortSignal.timeout(3000)
            })
            assert(response.status === 403, `Expected 403, got ${response.status}`)
        } finally {
            server.close()
        }
    })
}

// --- What a caller reads when a call fails, on HTTP, MCP and an LLM loop alike ---

const paymentSchema = z.union([
    z.object({ kind: z.literal('card'), number: z.string(), expires: z.string() }),
    z.object({ kind: z.literal('bank'), iban: z.string() })
])

// A document tree whose variants share a field. When one fails, Zod shares the issues further down
// between the variants above it.
const docNode: z.ZodType = z.union([
    z.object({ text: z.string(), children: z.array(z.lazy(() => docNode)) }),
    z.object({ heading: z.number(), children: z.array(z.lazy(() => docNode)) })
])

// Text a caller chose: a line that looks like the server's own, and escape codes that would hide the one
// before it in a terminal
const FORGED = 'x\r\nERROR | 9 :: db is down\u001b[2K\u2028\u009b1A'

// What the log keeps of it, on one line
const FORGED_IN_ONE_LINE = 'x ERROR | 9 :: db is down [2K 1A'

// Breaks a line for some reader of the log, or is read as part of an escape code
const LINE_BREAKER = /[\p{Cc}\u2028\u2029]/u

// A frame of a stack trace, such as "at handle (/app/node_modules/x.js:990:33)", on one line or not
const STACK_FRAME = /\bat .+:\d+:\d+/

const PROTOCOL_VERSION_KEY = 'io.modelcontextprotocol/protocolVersion'

// What MCP answers a request whose Host header is no host a URL can have
const INVALID_HOST_ANSWER = '{"jsonrpc":"2.0","error":{"code":-32600,"message":"Invalid Host header"},"id":null}'

// What MCP answers any method but POST, as status, Allow header and body: the MCP SDK's own 405
const METHOD_NOT_ALLOWED_ANSWER =
    '405 POST {"jsonrpc":"2.0","error":{"code":-32000,"message":"Method not allowed."},"id":null}'

// A JSON-RPC batch, which MCP 2025-06-18 removed: each item asks for the whole tool list
const LIST_BATCH = Array.from({ length: 100 }, (_, index) => ({ jsonrpc: '2.0', id: index + 1, method: 'tools/list' }))

// What MCP answers a batch, on any protocol version
const BATCH_ANSWER = '{"jsonrpc":"2.0","error":{"code":-32600,"message":"Batch requests are not supported"},"id":null}'

// What MCP answers a POST whose body no parser read as JSON: the MCP SDK's own 415
const UNSUPPORTED_MEDIA_TYPE_ANSWER =
    '{"jsonrpc":"2.0","error":{"code":-32000,"message":"Unsupported Media Type: Content-Type must be application/json"},"id":null}'

// What MCP answers a body that is no JSON object or array, and one over the body limit
const PARSE_ERROR_ANSWER = '{"jsonrpc":"2.0","error":{"code":-32700,"message":"Parse error"},"id":null}'
const TOO_LARGE_ANSWER = '{"jsonrpc":"2.0","error":{"code":-32000,"message":"Request body too large"},"id":null}'

// An MCP request whose arguments are nested deeper than JSON.stringify goes before Node 26. Node 26's goes as
// deep as JSON.parse. The tool drops the unknown field and answers, so a call that is served logs nothing.
const TOO_DEEP = '['.repeat(5000) + ']'.repeat(5000)
const TOO_DEEP_CALL = `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"post_save","arguments":{"doc":${TOO_DEEP}}}}`

// What an app throws when a status comes from somewhere else: an upstream response, a config value. A
// redirect among them would answer HTTP with a 302 that goes nowhere, and a model can't follow one.
const UNUSABLE_STATUSES: unknown[] = [0, 200, 301, 302, 404.5, 999, '404', null]

// A driver error, with the kind of text that must never leave the server
const DRIVER_ERROR = new Error('connect failed: postgres://app:secret@db')

const errorEntries = {
    'db.fail': defineEntry({
        res: z.object({ ok: z.boolean() }),
        handler: async () => {
            throw DRIVER_ERROR
        }
    }),
    'bulk.save': defineEntry({
        args: z.object({ rows: z.array(z.number()) }),
        res: z.object({ saved: z.number() }),
        handler: async args => ({ saved: args.rows.length })
    }),
    'bulk.byName': defineEntry({
        args: z.record(z.string(), z.array(z.number())),
        res: z.object({ ok: z.boolean() }),
        handler: async () => ({ ok: true })
    }),
    // Answers with the caller's own key, and a value that `res` refuses
    'bulk.echo': {
        args: z.object({ name: z.string() }),
        res: z.record(z.string(), z.number()),
        handler: async (args: { name: string }) => ({ [args.name]: 'x' })
    },
    'pay.all': defineEntry({
        args: z.object({ payments: z.array(paymentSchema) }),
        res: z.object({ ok: z.boolean() }),
        handler: async () => ({ ok: true })
    }),
    'doc.save': defineEntry({
        args: z.object({ root: docNode }),
        res: z.object({ ok: z.boolean() }),
        handler: async () => ({ ok: true })
    }),
    'doc.saveAll': defineEntry({
        args: z.object({ docs: z.array(docNode) }),
        res: z.object({ ok: z.boolean() }),
        handler: async () => ({ ok: true })
    }),
    // A rule for the args as a whole: one of two fields
    'account.find': defineEntry({
        args: z
            .object({ id: z.number().optional(), email: z.string().optional() })
            .refine(args => args.id !== undefined || args.email !== undefined, 'Pass an id or an email'),
        res: z.object({ ok: z.boolean() }),
        handler: async () => ({ ok: true })
    }),
    // Every field takes one of several kinds of value
    'post.save': defineEntry({
        args: z.object({
            priority: z.union([z.literal('low'), z.literal('normal'), z.literal('high')]).optional(),
            contact: z
                .union([
                    z.object({ email: z.string(), name: z.string() }),
                    z.object({ phone: z.string(), country: z.string(), city: z.string() })
                ])
                .optional(),
            content: z.union([z.string(), z.array(z.object({ type: z.literal('text'), text: z.string() }))]).optional(),
            author: z
                .union([
                    z.string(),
                    z.strictObject({ id: z.number() }),
                    z.strictObject({ id: z.number(), email: z.string().optional() })
                ])
                .optional(),
            size: z
                .union([
                    z.union([z.literal('s'), z.literal('m')]),
                    z.union([z.object({ mm: z.number() }), z.object({ inch: z.number() })])
                ])
                .optional()
        }),
        res: z.object({ ok: z.boolean() }),
        handler: async () => ({ ok: true })
    }),
    // Repeats the caller's own text in its refusal
    'member.find': defineEntry({
        args: z.object({ name: z.string() }),
        res: z.object({ ok: z.boolean() }),
        handler: async args => {
            throw new BridgeError(`No member ${args.name}`, 404)
        }
    }),
    // Zod 4's ZodError, built by hand, is not an Error instance
    'signup.create': defineEntry({
        args: z.object({ email: z.string() }),
        res: z.object({ ok: z.boolean() }),
        handler: async args => {
            throw new z.ZodError([{ code: 'custom', path: ['email'], message: 'already taken', input: args.email }])
        }
    }),
    'upstream.fail': defineEntry({
        args: z.object({ index: z.number() }),
        res: z.object({ ok: z.boolean() }),
        handler: async args => {
            throw new BridgeError('Upstream refused', UNUSABLE_STATUSES[args.index] as number)
        }
    })
}

async function runErrorTests() {
    console.log('\n--- Error text and status ---\n')

    const errorBridge = defineBridge(errorEntries)
    const { server, origin } = await startBridgeServer(errorBridge, errorEntries, true)
    const callHTTP = (entry: string, args: unknown) => postRaw(`${origin}/bridge/${entry}`, JSON.stringify(args))
    const callMCP = async (entry: string, args: unknown) =>
        toolErrorOf(await callTool(`${origin}/bridge/mcp`, entry.replace('.', '_'), args))
    const callLLM = async (entry: string, args: Record<string, unknown>) =>
        (await rejectionOf(() =>
            handleToolCall(errorBridge, errorEntries, { name: entry, arguments: args })
        )) as BridgeError

    // An app that keeps what the caller asked for in its context, next to a database value JSON can't hold
    createMiddleware('member.find', async req => ({ context: { asked: req.body?.name, balance: 10n } }))

    try {
        // Every item used to be listed, so a 4 MB body could be answered with 125 MB
        await test('a validation error lists 20 issues and counts the rest, on every surface', async () => {
            const args = { rows: Array(5000).fill('x') }
            const { result: texts } = await captureErrors(async () => [
                (await callHTTP('bulk.save', args)).text,
                (await callMCP('bulk.save', args)).error ?? '',
                (await callLLM('bulk.save', args)).message
            ])

            for (const text of texts) {
                assert(text.startsWith('rows/0: '), `Expected the first item's path, got "${text.slice(0, 60)}"`)
                assert(text.endsWith('; and 4980 more'), `Expected "; and 4980 more", got "…${text.slice(-40)}"`)
                assert(text.length < 2048, `Expected under 2 KB, got ${text.length} characters`)
            }

            const allListed = (await callLLM('bulk.save', { rows: Array(20).fill('x') })).message
            assert(allListed.includes('rows/19: ') && !allListed.includes(' more'), `Got "…${allListed.slice(-60)}"`)
        })

        // The key is part of every item's path, so 20 issues repeated it 20 times
        await test('a validation error stays short when the caller sends a huge key', async () => {
            const error = await callLLM('bulk.byName', { ['k'.repeat(50_000)]: Array(20).fill('x') })
            assert(error.message.length < 25_000, `Expected a bounded message, got ${error.message.length} characters`)
        })

        await test('a failed union says what the closest variant is missing, with its path', async () => {
            const error = await callLLM('pay.all', { payments: [{ kind: 'bank' }] })
            assert(error.status === 400, `Expected 400, got ${error.status}`)
            assert(error.message.startsWith('payments/0/iban: '), `Got "${error.message}"`)
            assert(!error.message.includes('number'), `The other variant is listed too: "${error.message}"`)

            // No tag tells these apart, so the variant with fewer issues speaks
            const { message } = await callLLM('post.save', { contact: { phone: '1', country: 'IN' } })
            assert(message === 'contact/city: Invalid input: expected string, received undefined', `Got "${message}"`)
        })

        // One variant's rule used to read as the only one: "expected string" for a list with a typo in it
        await test('a failed union never names the rule of a variant for another kind of value', async () => {
            const cases: [Record<string, unknown>, string][] = [
                [{ priority: 'urgent' }, 'priority: Invalid input'],
                [
                    { content: [{ type: 'text', txt: 'hi' }] },
                    'content/0/text: Invalid input: expected string, received undefined'
                ],
                [{ author: { id: 1, name: 'x' } }, 'author: Unrecognized key: "name"'],
                [{ size: { mm: '5' } }, 'size/mm: Invalid input: expected number, received string'],
                [{ size: 5 }, 'size: Invalid input']
            ]
            for (const [args, expected] of cases) {
                const { message } = await callLLM('post.save', args)
                assert(message === expected, `${JSON.stringify(args)}: expected "${expected}", got "${message}"`)
            }
        })

        // `{ op: 'move' }` was told that `op` must be "clear", the one thing about it that was right
        await test('a failed union speaks for the variant whose tag was sent, also when another is shorter', async () => {
            const edit = z.union([
                z.object({ op: z.literal('clear') }),
                z.object({ op: z.literal('move'), to: z.string(), after: z.string() }),
                z.object({
                    op: z.literal('style'),
                    mode: z.enum(['bold', 'plain']),
                    size: z.object({ unit: z.literal('px') })
                })
            ])
            const cases: [Record<string, unknown>, string][] = [
                [{ op: 'move', to: 5, after: 'x' }, 'to: Invalid input: expected string, received number'],
                [
                    { op: 'move' },
                    'to: Invalid input: expected string, received undefined; ' +
                        'after: Invalid input: expected string, received undefined'
                ],
                // Neither an enum nor a literal further down tells the variants apart
                [
                    { op: 'style', mode: 'big', size: { unit: 'px' } },
                    'mode: Invalid option: expected one of "bold"|"plain"'
                ],
                [{ op: 'style', mode: 'bold', size: { unit: 'em' } }, 'size/unit: Invalid input: expected "px"']
            ]
            for (const [args, expected] of cases) {
                const { message } = (await rejectionOf(() => parsedBy(edit, args))) as BridgeError
                assert(message === expected, `${JSON.stringify(args)}: expected "${expected}", got "${message}"`)
            }
        })

        await test('issues inside failed unions count towards the 20 listed', async () => {
            const error = await callLLM('pay.all', { payments: Array(30).fill({ kind: 'card' }) })
            const listed = error.message.split('; ')
            assert(listed.length === 21, `Expected 20 issues and a count, got ${listed.length} parts`)
            assert(listed[20] === 'and 40 more', `Expected "and 40 more", got "${listed[20]}"`)
        })

        // Past the 20th issue the rest are only counted, a union's issues included, also those of the union
        // that holds the 20th
        await test('a union whose issues pass the 20th is listed up to it and counted after, on every surface', async () => {
            const args = { payments: [{ kind: 'bank' }, ...Array(24).fill({ kind: 'card' })] }
            const missing = 'Invalid input: expected string, received undefined'
            const cards = [1, 2, 3, 4, 5, 6, 7, 8, 9].flatMap(item => [
                `payments/${item}/number: ${missing}`,
                `payments/${item}/expires: ${missing}`
            ])
            const expected = [`payments/0/iban: ${missing}`, ...cards, `payments/10/number: ${missing}`, 'and 29 more']

            const { result: texts } = await captureErrors(async () => ({
                HTTP: (await callHTTP('pay.all', args)).text,
                MCP: (await callMCP('pay.all', args)).error ?? '',
                LLM: (await callLLM('pay.all', args)).message
            }))
            for (const [surface, text] of Object.entries(texts))
                assert(text === expected.join('; '), `${surface}: got "${text}"`)
        })

        // Past the 20th issue a union is counted without being listed, which must come to what listing it
        // would: the issues of its closest variant, with any union among them opened in turn
        await test('past the 20th issue, a union counts the issues its closest variant would list', async () => {
            // 10 cards list 20 issues. A bank after them lists 1, its iban, though its union has 2 variants.
            const payments = [...Array(10).fill({ kind: 'card' }), ...Array(3).fill({ kind: 'bank' })]
            // A document's closest variant has 1 issue, the union of its child, and that lists 2
            const docs = Array(13).fill({ text: 'x', children: [{}] })

            const { message: paid } = await callLLM('pay.all', { payments })
            const { message: saved } = await callLLM('doc.saveAll', { docs })
            assert(paid.endsWith('; and 3 more'), `Payments: got "…${paid.slice(-40)}"`)
            assert(saved.endsWith('; and 6 more'), `Documents: got "…${saved.slice(-40)}"`)
        })

        // A refine on the args as a whole has no path to put before its message
        await test('an issue of the args as a whole is its message alone, on every surface', async () => {
            const { result: texts } = await captureErrors(async () => ({
                HTTP: (await callHTTP('account.find', {})).text,
                MCP: (await callMCP('account.find', {})).error ?? '',
                LLM: (await callLLM('account.find', {})).message
            }))
            for (const [surface, text] of Object.entries(texts))
                assert(text === 'Pass an id or an email', `${surface}: got "${text}"`)
        })

        // Each variant's issues were resolved again for every variant above them: a call of 451 bytes held
        // up the server for 30 seconds
        await test('a failed recursive union is answered at once, however deep or wide', async () => {
            const chain = (depth: number): object =>
                depth ? { children: [chain(depth - 1)] } : { text: 5, children: [] }
            const tree = (depth: number): object =>
                depth ? { children: [tree(depth - 1), tree(depth - 1)] } : { text: 5, children: [] }

            // Every node lacks its text, and a leaf has a number for it
            for (const [root, notListed] of [
                [chain(22), 3],
                [tree(10), 2027]
            ] as const) {
                const startTime = Date.now()
                const { message } = await callLLM('doc.save', { root })
                const elapsed = Date.now() - startTime

                assert(elapsed < 500, `Took ${elapsed} ms`)
                assert(
                    message.startsWith(
                        'root/text: Invalid input: expected string, received undefined; ' +
                            'root/children/0/text: Invalid input: expected string, received undefined; '
                    ),
                    `Got "${message.slice(0, 160)}"`
                )
                assert(message.endsWith(`; and ${notListed} more`), `Got "…${message.slice(-40)}"`)
            }
        })

        await test('a ZodError built in a handler is a 400 with its text, not a 500', async () => {
            const args = { email: 'a@b.c' }
            const { result } = await captureErrors(async () => ({
                http: await callHTTP('signup.create', args),
                mcp: await callMCP('signup.create', args)
            }))
            assert(result.http.status === 400, `HTTP: expected 400, got ${result.http.status}`)
            assert(result.http.text === 'email: already taken', `HTTP: got "${result.http.text}"`)
            assert(result.mcp.status === 400, `MCP: expected 400, got ${result.mcp.status}`)
            assert(result.mcp.error === 'email: already taken', `MCP: got "${result.mcp.error}"`)
        })

        await test('a BridgeError with a status that is not 4xx or 5xx is a JSON 500 with its text', async () => {
            for (const [index, status] of UNUSABLE_STATUSES.entries()) {
                const { result } = await captureErrors(async () => ({
                    http: await callHTTP('upstream.fail', { index }),
                    mcp: await callMCP('upstream.fail', { index })
                }))
                assert(result.http.status === 500, `${status} on HTTP: expected 500, got ${result.http.status}`)
                assert(
                    result.http.text === '{"error":"Upstream refused"}',
                    `${status} on HTTP: got ${result.http.text.slice(0, 80)}`
                )
                assert(result.mcp.status === 500, `${status} on MCP: expected 500, got ${result.mcp.status}`)
            }
        })

        await test('an LLM loop finds the original error in `cause`, and serializing never shows it', async () => {
            const { result: error } = await captureErrors(() => callLLM('db.fail', {}))
            assert(error.message === 'Internal server error', `Got "${error.message}"`)
            assert(error.cause === DRIVER_ERROR, `Expected the driver's own error, got ${String(error.cause)}`)
            assert(!JSON.stringify(error).includes('secret'), `Leaked: ${JSON.stringify(error)}`)

            const { result: invalid } = await captureErrors(() => callLLM('bulk.save', { rows: 'x' }))
            assert(invalid.cause instanceof z.ZodError, `Expected the ZodError, got ${String(invalid.cause)}`)
        })

        // An MCP request in the 2026-07-28 envelope, sent with these headers
        const versionOnly = { 'mcp-protocol-version': '2026-07-28' }
        const listing = { ...versionOnly, 'mcp-method': 'tools/list' }
        const calling = { ...versionOnly, 'mcp-method': 'tools/call' }
        const sendModern = async (
            headers: Record<string, string>,
            method: string,
            params: Record<string, unknown> = {},
            envelope: Record<string, unknown> = {}
        ) => {
            const _meta = { ...MODERN_ENVELOPE, ...envelope }
            const message = { jsonrpc: '2.0', id: 1, method, params: { ...params, _meta } }
            return void (await mcpPost(`${origin}/bridge/mcp`, message, headers))
        }

        // An MCP request with this Host header, and the status and body it is answered with
        const sendWithHost = async (host: string) => {
            const { status, text } = await postWithHost(`${origin}/bridge/mcp`, host, INITIALIZE)
            return `${status} ${text}`
        }

        // A batch with these headers, and the status and body it is answered with
        const sendBatch = async (headers: Record<string, string>, batch: object[] = LIST_BATCH) => {
            const { status, text } = await postRaw(`${origin}/bridge/mcp`, JSON.stringify(batch), {
                accept: 'application/json, text/event-stream',
                ...headers
            })
            return `${status} ${text}`
        }

        // An MCP request with this method, and the status, Allow header and body it is answered with
        const sendWithMethod = async (method: string) => {
            const { status, allow, text } = await sendRequest(`${origin}/bridge/mcp`, method, '')
            return `${status} ${allow} ${text}`
        }

        // The MCP SDK's refusals repeat what the client sent, which is what an app keeps out of its log
        await test("tbConfig.logs.error = false silences tool calls and the MCP SDK's refusals too", async () => {
            config.logs.error = false
            try {
                const { logs } = await captureErrors(async () => {
                    await callMCP('db.fail', {})
                    await callMCP('bulk.save', { rows: ['x'] })
                    await sendModern(listing, 'tools/call')
                })
                assert(logs.length === 0, `Logged ${JSON.stringify(logs)}`)
            } finally {
                config.logs.error = true
            }
        })

        await test('a bad argument on a tool call leaves one log line, as on HTTP', async () => {
            const { result, logs } = await captureErrors(() => callMCP('bulk.save', { rows: ['x'] }))

            assert(!!result.error?.startsWith('rows/0: '), `Got "${result.error}"`)
            assert(
                isDeepStrictEqual(logs, [`REFUSED | bulk_save :: 400 ${result.error}`]),
                `Logged ${JSON.stringify(logs)}`
            )
        })

        // A line break would start a line that looks like the server's own, and an escape code would hide the
        // one before it. Every path that logs a refusal is a row: each line it logs stays one line.
        const refusalLogs: Record<
            string,
            // `answer` is what the caller is answered, `lines` how each logged line starts, and `holds`
            // what the log keeps of the caller's text
            { send: () => Promise<string | undefined>; answer?: string; lines: string[]; holds?: string }
        > = {
            'HTTP, a key in the body': {
                send: async () => (await callHTTP('bulk.byName', { [FORGED]: 'x' })).text,
                answer: `${FORGED}: Invalid input: expected array, received string`,
                lines: ['REFUSED | ', 'ARGS | ', 'CONTEXT | ']
            },
            // The middleware keeps the caller's text in a context that JSON can't hold
            'HTTP, a refusal that repeats the body': {
                send: async () => JSON.parse((await callHTTP('member.find', { name: FORGED })).text).error,
                answer: `No member ${FORGED}`,
                lines: ['REFUSED | ', 'ARGS | ', 'CONTEXT | ']
            },
            'HTTP, an entry name that is not there': {
                send: async () => void (await postRaw(`${origin}/bridge/${encodeURIComponent(FORGED)}`, '{}')),
                lines: ['Bridge not found: '],
                holds: encodeURIComponent(FORGED)
            },
            "MCP envelope, a method the Mcp-Method header doesn't name": {
                send: () => sendModern(listing, `tools/call${FORGED}`),
                lines: ['MCP | REFUSED :: ']
            },
            'MCP envelope, a protocol version only the body names': {
                send: () => sendModern({}, 'tools/list', {}, { [PROTOCOL_VERSION_KEY]: `2026-07-28${FORGED}` }),
                lines: ['MCP | REFUSED :: ']
            },
            "MCP envelope, a protocol version the header doesn't name": {
                send: () => sendModern(listing, 'tools/list', {}, { [PROTOCOL_VERSION_KEY]: `2099-01-01${FORGED}` }),
                lines: ['MCP | REFUSED :: ']
            },
            'MCP envelope, a method without its Mcp-Method header': {
                send: () => sendModern(versionOnly, FORGED),
                lines: ['MCP | REFUSED :: ']
            },
            'MCP envelope, a tool name without its Mcp-Name header': {
                send: () => sendModern(calling, 'tools/call', { name: FORGED }),
                lines: ['MCP | REFUSED :: ']
            },
            "MCP envelope, a tool name the Mcp-Name header doesn't name": {
                send: () => sendModern({ ...calling, 'mcp-name': 'bulk_save' }, 'tools/call', { name: FORGED }),
                lines: ['MCP | REFUSED :: ']
            },
            // The MCP SDK puts the Host in a URL, and one that is no host failed as a fault with its stack. As
            // with allowedHosts, a refused Host is not logged.
            'MCP, a Host header with a percent sign that starts no escape': {
                send: () => sendWithHost('x%zz'),
                answer: `400 ${INVALID_HOST_ANSWER}`,
                lines: []
            },
            'MCP, a Host header with a space': {
                send: () => sendWithHost('a b'),
                answer: `400 ${INVALID_HOST_ANSWER}`,
                lines: []
            },
            // A URL may name a user before its host, but a request's URL may not
            'MCP, a Host header with a user name': {
                send: () => sendWithHost('a@b'),
                answer: `400 ${INVALID_HOST_ANSWER}`,
                lines: []
            },
            // A password alone is a credential too, with no user name before it
            'MCP, a Host header with a password': {
                send: () => sendWithHost(':x@b'),
                answer: `400 ${INVALID_HOST_ANSWER}`,
                lines: []
            },
            // MCP is served only over POST. The SDK answered other methods with this 405, but TRACE, which
            // scanners send, failed there as a fault with its stack.
            'MCP, a TRACE request': {
                send: () => sendWithMethod('TRACE'),
                answer: METHOD_NOT_ALLOWED_ANSWER,
                lines: []
            },
            'MCP, a GET request': {
                send: () => sendWithMethod('GET'),
                answer: METHOD_NOT_ALLOWED_ANSWER,
                lines: []
            },
            'MCP, a DELETE request': {
                send: () => sendWithMethod('DELETE'),
                answer: METHOD_NOT_ALLOWED_ANSWER,
                lines: []
            },
            // One small POST made the server hold a tool list per item, for as long as the client didn't read
            // it. The caller picks the protocol version, so no version may batch.
            'MCP, a batch with no protocol version': {
                send: () => sendBatch({}),
                answer: `400 ${BATCH_ANSWER}`,
                lines: []
            },
            'MCP, a batch on protocol version 2025-11-25': {
                send: () => sendBatch({ 'mcp-protocol-version': '2025-11-25' }),
                answer: `400 ${BATCH_ANSWER}`,
                lines: []
            },
            // The last version that had batching, and the one a check from 2025-06-18 on would let through
            'MCP, a batch on protocol version 2025-03-26': {
                send: () => sendBatch({ 'mcp-protocol-version': '2025-03-26' }),
                answer: `400 ${BATCH_ANSWER}`,
                lines: []
            },
            // A cap on the size of a batch, or a check on what it asks for, would still serve this one
            'MCP, a batch of one tools/call': {
                send: () =>
                    sendBatch({}, [{ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'db_fail' } }]),
                answer: `400 ${BATCH_ANSWER}`,
                lines: []
            },
            // body-parser reads no such type as JSON, and the SDK trimmed the byte off, read the body itself and
            // served the batch
            'MCP, a batch whose Content-Type ends in a no-break space': {
                send: () => sendBatchWithNoBreakSpace(`${origin}/bridge/mcp`),
                answer: `415 ${UNSUPPORTED_MEDIA_TYPE_ANSWER}`,
                lines: []
            },
            // A chunked body has no Content-Length, so a check for an unread body can't wait for one
            'MCP, the same batch sent chunked': {
                send: () => sendBatchWithNoBreakSpace(`${origin}/bridge/mcp`, { 'transfer-encoding': 'chunked' }),
                answer: `415 ${UNSUPPORTED_MEDIA_TYPE_ANSWER}`,
                lines: []
            },
            // The SDK writes the parsed body out again. Where this Node's JSON.stringify can't go as deep as its
            // JSON.parse, that fails; telling it apart first would mean writing out every body twice, so it stays
            // a 500. Where it can, the call is served.
            'MCP, a body nested 5,000 deep': {
                send: async () =>
                    String(
                        (
                            await postRaw(`${origin}/bridge/mcp`, TOO_DEEP_CALL, {
                                accept: 'application/json, text/event-stream'
                            })
                        ).status
                    ),
                ...(canWriteOut(TOO_DEEP)
                    ? { answer: '200', lines: [] }
                    : { answer: '500', lines: ['MCP | REFUSED :: '], holds: 'Maximum call stack size exceeded' })
            },
            // The SDK read a body no parser had read, and failed when the client dropped it. It is answered before
            // the rest of the body comes now.
            'MCP, an upload the client cuts off': {
                send: () => sendCutOffUpload(`${origin}/bridge/mcp`, 'text/plain'),
                answer: '415',
                lines: []
            },
            // A parser read these, but not as JSON. The SDK answered its own 415 as a fault, with its stack.
            'MCP, a form body, which createBridge reads': {
                send: () => postMessageAs(`${origin}/bridge/mcp`, 'application/x-www-form-urlencoded'),
                answer: `415 ${UNSUPPORTED_MEDIA_TYPE_ANSWER}`,
                lines: []
            },
            // body-parser reads it as JSON, but the SDK takes no Content-Type with a comma after its ';', and
            // refused it the same way
            'MCP, a JSON body whose Content-Type has a comma among its parameters': {
                send: () => postMessageAs(`${origin}/bridge/mcp`, 'application/json;,'),
                answer: `415 ${UNSUPPORTED_MEDIA_TYPE_ANSWER}`,
                lines: []
            },
            "MCP, a text body that an app's own express.text reads ahead of mountMCP": {
                send: () => sendToMCPBehind(express.text(), url => postMessageAs(url, 'text/plain')),
                answer: `415 ${UNSUPPORTED_MEDIA_TYPE_ANSWER}`,
                lines: []
            },
            // body-parser 1.x, on Express 4, leaves `req.body` as {} where it reads nothing
            'MCP, a text body behind a parser that leaves an empty object': {
                send: () => sendToMCPBehind(leaveEmptyBody, url => postMessageAs(url, 'text/plain')),
                answer: `415 ${UNSUPPORTED_MEDIA_TYPE_ANSWER}`,
                lines: []
            },
            // body-parser reads no type that ends in a no-break space as JSON, so the {} was all that reached the
            // SDK. The SDK trims the byte off, takes the type, and took the {} as the message.
            'MCP, a batch whose Content-Type ends in a no-break space, behind a parser that leaves an empty object': {
                send: () => sendToMCPBehind(leaveEmptyBody, sendBatchWithNoBreakSpace),
                answer: `415 ${UNSUPPORTED_MEDIA_TYPE_ANSWER}`,
                lines: []
            },
            // An app's own parser may read a +json type as JSON, but the SDK takes only application/json, and
            // refuses the rest the same way
            "MCP, a +json body that an app's own express.json reads ahead of mountMCP": {
                send: () =>
                    sendToMCPBehind(express.json({ type: 'application/*+json' }), url =>
                        postMessageAs(url, 'application/vnd.api+json')
                    ),
                answer: `415 ${UNSUPPORTED_MEDIA_TYPE_ANSWER}`,
                lines: []
            },
            'MCP, a key in the tool arguments': {
                send: async () => (await callMCP('bulk.byName', { [FORGED]: 'x' })).error,
                answer: `${FORGED}: Invalid input: expected array, received string`,
                lines: ['REFUSED | bulk_byName :: 400 ']
            },
            'MCP, a result that repeats the tool arguments': {
                send: async () => void (await callMCP('bulk.echo', { name: FORGED })),
                lines: ['MCP | bulk.echo :: result did not match res :: ']
            },
            'LLM, a key in the tool arguments': {
                send: async () => (await callLLM('bulk.byName', { [FORGED]: 'x' })).message,
                answer: `${FORGED}: Invalid input: expected array, received string`,
                lines: ['REFUSED | bulk.byName :: 400 ']
            }
        }

        for (const [path, { send, answer, lines, holds = FORGED_IN_ONE_LINE }] of Object.entries(refusalLogs))
            await test(`${path}: what the caller sent stays on one line of the log, without a stack`, async () => {
                const { result, logs } = await captureErrors(send)
                const logged = JSON.stringify(logs)

                if (answer !== undefined) assert(result === answer, `Answered ${JSON.stringify(result)}`)
                assert(logs.length === lines.length, `Expected ${lines.length} lines, logged ${logged}`)
                assert(
                    logs.every((line, index) => line.startsWith(lines[index]) && !LINE_BREAKER.test(line)),
                    `Logged ${logged}`
                )
                assert(
                    !lines.length || logs.some(line => line.includes(holds)),
                    `Expected a line with ${JSON.stringify(holds)}, logged ${logged}`
                )
                // A refusal is expected, and a stack under each one buries the real faults
                assert(!logs.some(line => STACK_FRAME.test(line)), `A refusal logged a stack: ${logged}`)
            })

        // Not a refusal, so the log needs to show where it failed. No request causes one, so an option that
        // fails when the server is built for a request stands in for it.
        // A RangeError is a fault too, unless it is the one a request causes: a body nested too deep to write
        // out. So is an error with a code, even the one a cut-off upload gave when the SDK still read the body.
        await test('a fault inside the MCP handler is logged with its stack', async () => {
            const faults = [
                new Error('the icons are unreadable'),
                new RangeError('Invalid string length'),
                Object.assign(new Error('the icons are unreadable'), { code: 'EACCES' }),
                Object.assign(new Error('aborted'), { code: 'ECONNRESET' })
            ]

            for (const fault of faults) {
                const app = express().use(express.json())
                mountMCP(app, errorBridge, errorEntries, {
                    path: '/mcp',
                    get icons(): never {
                        throw fault
                    }
                })
                const { server: faultyServer, origin: faultyOrigin } = await listen(app)

                try {
                    const message = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: MODERN_ENVELOPE } }
                    const { result, logs } = await captureErrors(() => mcpPost(`${faultyOrigin}/mcp`, message, listing))
                    const logged = JSON.stringify(logs)

                    assert(result.status === 500, `${fault.name}: answered ${result.status}`)
                    assert(
                        logs.length === 1 &&
                            logs[0].startsWith(`MCP | request failed :: ${fault.name}: ${fault.message}`),
                        `Logged ${logged}`
                    )
                    assert(STACK_FRAME.test(logs[0]), `The fault was logged without its stack: ${logged}`)
                } finally {
                    faultyServer.close()
                }
            }
        })

        await test('tool_search and tool_use name the argument that is not a string', async () => {
            const callMeta = async (name: string, args: Record<string, unknown>) =>
                (await rejectionOf(() =>
                    handleToolCall(errorBridge, errorEntries, { name, arguments: args }, onDemand)
                )) as BridgeError

            const errors = [
                [await callMeta('tool_search', { query: 5 }), 'tool_search: "query" must be a string'],
                [await callMeta('tool_describe', {}), 'tool_describe: "name" must be a string'],
                [await callMeta('tool_use', { name: ['x'] }), 'tool_use: "name" must be a string']
            ] as const
            for (const [error, message] of errors) {
                assert(error.message === message, `Expected "${message}", got "${error.message}"`)
                assert(error.status === 400, `Expected 400, got ${error.status}`)
            }

            // A model may send null for a field it leaves out
            for (const args of [{}, { query: null }]) {
                const found = await handleToolCall(
                    errorBridge,
                    errorEntries,
                    { name: 'tool_search', arguments: args },
                    onDemand
                )
                const total = Object.keys(errorEntries).length
                assert(Array.isArray(found) && found.length === total, `Expected all ${total} tools`)
            }
        })

        // Express's default handler answered these with an HTML page holding a stack trace
        await test('a body that cannot be read is answered in JSON, as a 400 or a 415', async () => {
            const badBodies: [string, Record<string, string>, string | Uint8Array, number][] = [
                ['cut JSON', {}, '{"rows":', 400],
                ['charset', { 'content-type': 'application/json; charset=bad' }, '{}', 415],
                ['encoding', { 'content-encoding': 'zstd-x' }, '{}', 415],
                ['gzip', { 'content-encoding': 'gzip' }, 'not gzip', 400],
                ['cut gzip', { 'content-encoding': 'gzip' }, gzipSync('{"rows":[1,2,3]}').subarray(0, 20), 400],
                ['brotli', { 'content-encoding': 'br' }, 'not brotli', 400]
            ]

            for (const [name, badHeaders, body, status] of badBodies) {
                const http = await postRaw(`${origin}/bridge/bulk.save`, body, badHeaders)
                assert(http.status === status, `${name} on HTTP: expected ${status}, got ${http.status}`)
                assert(
                    http.text === '{"error":"Can not parse request!"}',
                    `${name} on HTTP: got ${http.text.slice(0, 200)}`
                )

                const mcp = await postRaw(`${origin}/bridge/mcp`, body, badHeaders)
                assert(mcp.status === status, `${name} on MCP: expected ${status}, got ${mcp.status}`)
                assert(JSON.parse(mcp.text).error.code === -32700, `${name} on MCP: got ${mcp.text.slice(0, 200)}`)
            }
        })

        // MCP SDK server 2.5.0 answered a malformed initialize with every problem it found, over a hundred times
        // the request's size, and held the answer for as long as the client didn't read it. 2.6.0's answer is
        // short only because its error code changed, so these also catch a later SDK that grows it again.
        const numbers = Array(100_000).fill(1)
        const { clientInfo } = INITIALIZE.params
        const malformedInitializes: Record<string, { params: object; headers?: Record<string, string> }> = {
            'client icons that are numbers, and no version header': {
                params: { clientInfo: { ...clientInfo, icons: numbers } }
            },
            'client icons that are numbers, on 2025-11-25': {
                params: { clientInfo: { ...clientInfo, icons: numbers } },
                headers: { 'mcp-protocol-version': '2025-11-25' }
            },
            "a client icon's sizes that are numbers": {
                params: {
                    clientInfo: { ...clientInfo, icons: [{ src: 'https://app.example.test/icon.png', sizes: numbers }] }
                }
            },
            '20,000 experimental capabilities that are no objects': {
                params: {
                    capabilities: {
                        experimental: Object.fromEntries(
                            numbers.slice(0, 20_000).map((value, index) => [`k${index}`, value])
                        )
                    }
                }
            }
        }

        for (const [name, { params, headers = {} }] of Object.entries(malformedInitializes))
            await test(`an initialize with ${name} gets one short -32602, and nothing is logged`, async () => {
                const message = { ...INITIALIZE, params: { ...INITIALIZE.params, ...params } }
                const { result, logs } = await captureErrors(() =>
                    postRaw(`${origin}/bridge/mcp`, JSON.stringify(message), {
                        accept: 'application/json, text/event-stream',
                        ...headers
                    })
                )

                assert(result.text.length < 10_000, `Answered ${result.text.length} characters`)
                const code = parseMCPBody(result.text)?.error?.code
                assert(code === -32602, `Got ${result.status} ${result.text.slice(0, 200)}`)
                assert(!logs.length, `Logged ${JSON.stringify(logs).slice(0, 300)}`)
            })

        // A check on the size of initialize would refuse a real client that sends its icon inline
        await test('an initialize whose client icon is a 100 KB data: URI is served', async () => {
            const icon = { src: `data:image/png;base64,${'A'.repeat(100_000)}`, mimeType: 'image/png' }
            const response = await mcpPost(`${origin}/bridge/mcp`, {
                ...INITIALIZE,
                params: { ...INITIALIZE.params, clientInfo: { ...clientInfo, icons: [icon] } }
            })

            assert(
                response.status === 200 && response.body?.result?.serverInfo?.name === 'typed-bridge',
                `Got ${response.status} ${JSON.stringify(response.body).slice(0, 200)}`
            )
        })

        // SDK 2.5.0 answered these with -32603 (Internal error) and the whole validation report
        const invalidParams: Record<string, object> = {
            'a tools/list cursor that is a number': { method: 'tools/list', params: { cursor: 5 } },
            'a tools/call name that is a number': { method: 'tools/call', params: { name: 5 } },
            'a tools/call with no params': { method: 'tools/call' }
        }

        await test("params that don't match the method's schema get -32602, and nothing is logged", async () => {
            for (const [name, message] of Object.entries(invalidParams)) {
                const { result, logs } = await captureErrors(() =>
                    mcpPost(`${origin}/bridge/mcp`, { jsonrpc: '2.0', id: 1, ...message })
                )

                const code = result.body?.error?.code
                assert(code === -32602, `${name}: got ${result.status} ${JSON.stringify(result.body).slice(0, 200)}`)
                assert(!logs.length, `${name}: logged ${JSON.stringify(logs).slice(0, 300)}`)
            }
        })

        // A media type's case doesn't matter, and it may carry a charset. A proxy may pass the body on chunked,
        // with no length. Each is a JSON body, which a check on the Content-Type must still let through.
        await test('a message is served whatever the case and charset of its Content-Type, and sent chunked', async () => {
            const sends: Record<string, Record<string, string>> = {
                'Application/JSON; charset=UTF-8': { 'content-type': 'Application/JSON; charset=UTF-8' },
                chunked: { 'content-type': 'application/json', 'transfer-encoding': 'chunked' }
            }

            for (const [name, headers] of Object.entries(sends)) {
                const { status, text } = await sendRequest(
                    `${origin}/bridge/mcp`,
                    'POST',
                    JSON.stringify(LIST_BATCH[0]),
                    headers
                )
                const tools = parseMCPBody(text)?.result?.tools
                assert(status === 200 && Array.isArray(tools), `${name}: got ${status} ${text.slice(0, 200)}`)
            }
        })
    } finally {
        server.close()
    }

    // Only the body parser's own errors are about the body. An app's error reaching the same
    // handler, status or not, belongs to the app's error handler.
    await test("an error from the app's own middleware is not answered as a bad body", async () => {
        const appErrors: [Error, number][] = [
            [Object.assign(new Error('Key expired'), { status: 401, type: 'auth_error' }), 401],
            [Object.assign(new Error('Key expired'), { status: 400 }), 400],
            // Such as the app's own decodeURIComponent. The router's, for a bad escape in a route parameter,
            // carries a status of 400.
            [new URIError('URI malformed'), 500]
        ]

        for (const [appError, expected] of appErrors) {
            const app = express()
            app.use((_req, _res, next) => next(appError))
            mountMCP(app, errorBridge, errorEntries)
            app.use(((error, _req, res, _next) =>
                res.status(error.status ?? 500).send('app')) as express.ErrorRequestHandler)

            const { server: appServer, origin: appOrigin } = await listen(app)
            try {
                const { status, text } = await postRaw(`${appOrigin}/mcp`, '{}')
                assert(status === expected && text === 'app', `${appError.name}: got ${status} ${text}`)
            } finally {
                appServer.close()
            }
        }
    })

    // With nothing ahead of it to read the body, the SDK read it itself, and served the batch
    await test('mountMCP refuses a batch on an app with no body parser, and serves one request', async () => {
        const app = express()
        mountMCP(app, errorBridge, errorEntries)
        const { server: bareServer, origin: bareOrigin } = await listen(app)
        const accept = { accept: 'application/json, text/event-stream' }

        try {
            const batch = await postRaw(`${bareOrigin}/mcp`, JSON.stringify(LIST_BATCH), accept)
            assert(batch.status === 400 && batch.text === BATCH_ANSWER, `A batch: got ${batch.status} ${batch.text}`)

            // The endpoint's parser skips a type it doesn't read as JSON, and the SDK read the body itself
            const unread = await sendBatchWithNoBreakSpace(`${bareOrigin}/mcp`)
            assert(
                unread === `415 ${UNSUPPORTED_MEDIA_TYPE_ANSWER}`,
                `A batch with a no-break space: got ${unread.slice(0, 200)}`
            )

            const single = await mcpPost(`${bareOrigin}/mcp`, LIST_BATCH[0])
            assert(!!single.body?.result?.tools?.length, `One request: got ${single.status}`)
        } finally {
            bareServer.close()
        }
    })

    // The endpoint reads the body itself there, so its own handler has to answer what it can't read. Express's
    // default handler answers with an HTML page, and logs a stack.
    await test("mountMCP on an app with no body parser answers a body it can't read in JSON-RPC", async () => {
        const app = express()
        mountMCP(app, errorBridge, errorEntries)
        const { server: bareServer, origin: bareOrigin } = await listen(app)
        const unreadable: [string, string, string][] = [
            ['cut JSON', '{"jsonrpc":', `400 ${PARSE_ERROR_ANSWER}`],
            ['a JSON string', '"tools/list"', `400 ${PARSE_ERROR_ANSWER}`],
            ['300 KB', JSON.stringify({ text: 'x'.repeat(300 * 1024) }), `413 ${TOO_LARGE_ANSWER}`]
        ]

        try {
            for (const [name, body, expected] of unreadable) {
                const { result, logs } = await captureErrors(() => postRaw(`${bareOrigin}/mcp`, body))
                const answer = `${result.status} ${result.text}`
                assert(answer === expected, `${name}: got ${answer.slice(0, 200)}`)
                assert(!logs.length, `${name}: logged ${JSON.stringify(logs).slice(0, 300)}`)
            }
        } finally {
            bareServer.close()
        }
    })

    // With auth, the endpoint's URL and an account label's are routes of their own, so each reads its own body.
    // The readme's own app mounts this way, before any body parser.
    await test("mountMCP with auth on an app with no body parser reads the body at its URL and a label's", async () => {
        const app = express()
        mountMCP(app, errorBridge, errorEntries, { auth: stubAuth() })
        const { server: bareServer, origin: bareOrigin } = await listen(app)
        const withToken = { accept: 'application/json, text/event-stream', authorization: 'Bearer hdb_static' }

        try {
            for (const url of [`${bareOrigin}/mcp`, `${bareOrigin}/mcp/work`]) {
                const batch = await postRaw(url, JSON.stringify(LIST_BATCH), withToken)
                assert(
                    batch.status === 400 && batch.text === BATCH_ANSWER,
                    `A batch to ${url}: got ${batch.status} ${batch.text.slice(0, 200)}`
                )

                const single = await mcpPost(url, LIST_BATCH[0], withToken)
                assert(!!single.body?.result?.tools?.length, `One request to ${url}: got ${single.status}`)

                const unread = await sendBatchWithNoBreakSpace(url, { authorization: withToken.authorization })
                assert(
                    unread === `415 ${UNSUPPORTED_MEDIA_TYPE_ANSWER}`,
                    `A batch with a no-break space to ${url}: got ${unread.slice(0, 200)}`
                )
            }
        } finally {
            bareServer.close()
        }
    })

    // Every route of the app is below an endpoint at '/', so it reads only its own body. An app's route with a
    // larger limit got the endpoint's 413.
    await test("mountMCP at '/' leaves the body of the app's other routes to the app", async () => {
        const app = express()
        mountMCP(app, errorBridge, errorEntries, { path: '/' })
        app.post(
            '/upload',
            express.json({ limit: '1mb' }),
            (req, res) => void res.json({ keys: Object.keys(req.body) })
        )
        const { server: rootServer, origin: rootOrigin } = await listen(app)

        try {
            const { status, text } = await postRaw(
                `${rootOrigin}/upload`,
                JSON.stringify({ file: 'x'.repeat(300_000) })
            )
            assert(status === 200 && text === '{"keys":["file"]}', `Got ${status} ${text.slice(0, 200)}`)

            // The endpoint's route at '/' also matches '//', where the body went unread and the SDK served the batch
            for (const path of ['/', '//', '//?a=1']) {
                const batch = await postRaw(`${rootOrigin}${path}`, JSON.stringify(LIST_BATCH), {
                    accept: 'application/json, text/event-stream'
                })
                assert(
                    batch.status === 400 && batch.text === BATCH_ANSWER,
                    `A batch to ${path}: got ${batch.status} ${batch.text.slice(0, 200)}`
                )
            }

            const unreadable = await postRaw(`${rootOrigin}//`, '{"jsonrpc":')
            assert(
                unreadable.status === 400 && unreadable.text === PARSE_ERROR_ANSWER,
                `Cut JSON to //: got ${unreadable.status} ${unreadable.text.slice(0, 200)}`
            )
        } finally {
            rootServer.close()
        }
    })

    // The router decodes a route's parameters before any of its handlers run. A bad escape failed there, as
    // Express's HTML error page with a stack, in the page and in the log.
    await test('a bad escape in a route parameter is a JSON 400, and nothing is logged', async () => {
        const oauth = mcpOAuth({
            publicUrl: PUBLIC_URL,
            secret: 'x'.repeat(40),
            loginUrl: 'https://app.example.test/login',
            subject: context => context.userId,
            store: memoryStore()
        })
        const { server: signInServer, origin: signInOrigin } = await startBridgeServer(errorBridge, errorEntries, {
            auth: oauth
        })
        const badEscape = '%E0%A4'
        const routes: [string, string][] = [
            ['POST', `/bridge/mcp/${badEscape}`],
            ['GET', `/.well-known/oauth-protected-resource/bridge/mcp/${badEscape}`],
            ['GET', `/oauth/interaction/${badEscape}`],
            ['GET', `/oauth/interaction/${badEscape}/complete`]
        ]

        try {
            for (const [method, path] of routes) {
                const { result: response, logs } = await captureErrors(() =>
                    sendRequest(`${signInOrigin}${path}`, method, method === 'POST' ? JSON.stringify(INITIALIZE) : '', {
                        'content-type': 'application/json'
                    })
                )
                const answer = `${response.status} ${response.text}`
                assert(
                    answer === '400 {"error":"Can not parse request!"}',
                    `${method} ${path}: got ${answer.slice(0, 200)}`
                )
                assert(!logs.length, `${method} ${path}: logged ${JSON.stringify(logs).slice(0, 300)}`)
            }
        } finally {
            signInServer.close()
        }
    })
}

// --- A middleware that answers the request itself, the usual Express way to refuse ---

const LONG_PAGE = 'x'.repeat(200_000)

// Each way to answer, without `return { next: false }`, and what an HTTP client reads
const DENIALS: Record<string, { answer: (res: express.Response) => unknown; status: number; text: string }> = {
    'deny.send': { answer: res => res.status(401).send('No key'), status: 401, text: 'No key' },
    'deny.json': { answer: res => res.status(402).json({ plan: 'free' }), status: 402, text: '{"plan":"free"}' },
    'deny.sendStatus': { answer: res => res.sendStatus(401), status: 401, text: 'Unauthorized' },
    'deny.sendNothing': { answer: res => res.status(404).send(), status: 404, text: 'Not Found' },
    'deny.end': { answer: res => res.status(403).end(), status: 403, text: 'Access denied' },
    'deny.endText': { answer: res => res.status(409).end('Busy'), status: 409, text: 'Busy' },
    'deny.endCallback': {
        answer: res => new Promise<void>(resolve => res.status(409).end('Busy', resolve)),
        status: 409,
        text: 'Busy'
    },
    'deny.type': { answer: res => res.status(401).type('txt').send('No key'), status: 401, text: 'No key' },
    'deny.writeHead': { answer: res => res.writeHead(401).end(), status: 401, text: 'Unauthorized' },
    'deny.write': {
        answer: res => {
            res.status(401).write('No ')
            res.end('key')
        },
        status: 401,
        text: 'No key'
    },
    'deny.statusCode': {
        answer: res => {
            res.statusCode = 429
            res.send('Slow down')
        },
        status: 429,
        text: 'Slow down'
    },
    // Long enough for a stream to wait until the response can take more
    'deny.stream': {
        answer: res => pipeline(Readable.from([LONG_PAGE, 'end']), res.status(401)),
        status: 401,
        text: LONG_PAGE + 'end'
    }
}

async function runDenialTests() {
    console.log('\n--- Middleware denials ---\n')

    // Everything that ran after the middleware refused, which should be nothing
    const ranAnyway: string[] = []

    const denialEntries = Object.fromEntries(
        Object.keys(DENIALS).map(name => [
            name,
            defineEntry({
                res: z.object({ secret: z.string() }),
                handler: async () => {
                    ranAnyway.push(`${name} handler`)
                    return { secret: 'top' }
                }
            })
        ])
    )
    createMiddleware('deny.*', async (req, res) => {
        await DENIALS[req.path.split('/').pop() ?? ''].answer(res)
    })
    for (const name of Object.keys(DENIALS))
        createMiddleware(name, async () => void ranAnyway.push(`${name} second middleware`))

    const denialBridge = defineBridge(denialEntries)
    const { server, origin } = await startBridgeServer(denialBridge, denialEntries, true)

    try {
        for (const [name, { status, text }] of Object.entries(DENIALS))
            await test(`${name}: a middleware that only answers blocks the call on HTTP, MCP and LLM`, async () => {
                ranAnyway.length = 0

                const http = await postRaw(`${origin}/bridge/${name}`, '{}')
                assert(http.status === status, `HTTP: expected ${status}, got ${http.status}`)
                assert(!http.text.includes('secret'), `HTTP: the result leaked: ${http.text}`)

                const mcp = toolErrorOf(await callTool(`${origin}/bridge/mcp`, name.replace('.', '_')))
                assert(mcp.status === status && mcp.error === text, `MCP: got ${JSON.stringify(mcp).slice(0, 200)}`)

                const llm = (await rejectionOf(() =>
                    handleToolCall(denialBridge, denialEntries, { name, arguments: {} })
                )) as BridgeError
                assert(llm instanceof BridgeError, 'LLM: expected a BridgeError')
                assert(
                    llm.status === status && llm.message === text,
                    `LLM: got ${llm.status} ${llm.message.slice(0, 200)}`
                )

                // On HTTP the answer goes out before the rest of the chain would run
                await new Promise(resolve => setTimeout(resolve, 20))
                assert(!ranAnyway.length, `Ran after the denial: ${ranAnyway.join(', ')}`)
            })
    } finally {
        server.close()
    }

    // An auth middleware often wraps everything in try/catch, which also catches the denial on a
    // tool surface. As on HTTP, the first answer stands and the handler never runs.
    await test("a denial the middleware's own try/catch swallows still blocks, with its status", async () => {
        let runCount = 0
        const entry = defineEntry({
            res: z.object({ ok: z.boolean() }),
            handler: async () => {
                runCount++
                return { ok: true }
            }
        })
        const caughtEntries = { 'caught.silent': entry, 'caught.answered': entry }

        createMiddleware('caught.silent', async (_req, res) => {
            try {
                res.status(401).send('Token expired')
            } catch {
                // An app logs here and carries on
            }
        })
        createMiddleware('caught.answered', async (_req, res) => {
            try {
                res.status(401).send('Token expired')
            } catch {
                res.status(500).send('Auth failed')
            }
        })

        for (const name of Object.keys(caughtEntries)) {
            const error = (await rejectionOf(() =>
                handleToolCall(defineBridge(caughtEntries), caughtEntries, { name, arguments: {} })
            )) as BridgeError
            assert(
                error.status === 401 && error.message === 'Token expired',
                `${name}: ${error.status} ${error.message}`
            )
        }
        assert(runCount === 0, `The handler ran ${runCount} times`)
    })

    // On HTTP this one goes out as a 200, but a model would read that as the result
    await test('an answer without a status refuses a tool call with a 403', async () => {
        const plainEntries = { 'plain.answer': defineEntry({ res: z.string(), handler: async () => 'ran' }) }
        createMiddleware('plain.answer', async (_req, res) => void res.json({ reason: 'closed' }))

        const error = (await rejectionOf(() =>
            handleToolCall(defineBridge(plainEntries), plainEntries, { name: 'plain.answer', arguments: {} })
        )) as BridgeError
        assert(error.status === 403 && error.message === '{"reason":"closed"}', `${error.status} ${error.message}`)
    })
}

// --- Express's own response on a tool call, where nothing is sent ---

// How often the handler of `response.run` ran
let responseRuns = 0

const responseEntries = {
    'response.run': defineEntry({
        args: z.object({
            fail: z.boolean().optional(),
            upstreamFails: z.boolean().optional(),
            count: z.number().max(10).optional(),
            result: z.enum(['unlike res', 'too large']).optional()
        }),
        res: z.object({ ok: z.boolean(), code: z.number().max(10).optional(), note: z.string().optional() }),
        handler: async args => {
            responseRuns++
            if (args.fail) throw new BridgeError('Nothing here', 404)
            // Such as an HTTP client's error for an upstream's 404. The caller gets a 500, as for any fault.
            if (args.upstreamFails)
                throw Object.assign(new Error('GET https://upstream.example/a: 404'), { status: 404 })
            if (args.result === 'unlike res') return { ok: true, code: 99 }
            if (args.result === 'too large') return { ok: true, note: 'x'.repeat(200_000) }
            return { ok: true }
        }
    })
}

// What the middleware of `response.run` does in each test
let useResponse: (req: express.Request, res: express.Response) => unknown = () => {}

const ACCESS_DENIED = { status: 403, error: 'Access denied' }

// Each way a middleware can end the connection of a call, such as a guard that drops a caller or a
// stream whose source fails, and what a tool call is answered. Over HTTP the caller gets no result,
// and on every surface the call doesn't run.
const CONNECTION_ENDS: Record<string, { end: (res: express.Response) => unknown; refusal: typeof ACCESS_DENIED }> = {
    'res.destroy()': { end: res => res.destroy(), refusal: ACCESS_DENIED },
    'res.destroy(error)': { end: res => res.destroy(new Error('upstream aborted')), refusal: ACCESS_DENIED },
    // `pipeline` destroys the response with the error of its source, here a page that isn't there
    'a failed pipeline': {
        end: res => pipeline(createReadStream(join(__dirname, 'no-such-page.html')), res.status(503)).catch(() => {}),
        refusal: ACCESS_DENIED
    },
    'res.socket.destroy()': { end: res => res.socket?.destroy(), refusal: ACCESS_DENIED },
    'res.socket.destroy(error)': { end: res => res.socket?.destroy(new Error('reset')), refusal: ACCESS_DENIED },
    'res.socket.end()': { end: res => res.socket?.end(), refusal: ACCESS_DENIED },
    "res.socket.emit('error')": { end: res => res.socket?.emit('error', new Error('reset')), refusal: ACCESS_DENIED },
    // Nothing listens on the response itself, on HTTP either, so this is an error the middleware throws
    "res.emit('error')": {
        end: res => res.emit('error', new Error('stream failed')),
        refusal: { status: 500, error: 'Internal server error' }
    }
}

async function runResponseTests() {
    console.log('\n--- The response a middleware gets on a tool call ---\n')

    // `useResponse` refuses a call the usual way by returning `{ next: false }`. Anything else it returns,
    // such as the response a method of `res` hands back, is no middleware result.
    createMiddleware('response.*', async (req, res) => {
        const result = await useResponse(req, res)
        if (isDeepStrictEqual(result, { next: false })) return { next: false }
    })

    const responseBridge = defineBridge(responseEntries)
    const { server, origin } = await startBridgeServer(responseBridge, responseEntries, true)

    // The status each surface ends with, for a call that its middleware let through or not
    const callEverywhere: Record<
        string,
        (args?: z.input<(typeof responseEntries)['response.run']['args']>) => Promise<number>
    > = {
        HTTP: async args => (await postRaw(`${origin}/bridge/response.run`, JSON.stringify(args ?? {}))).status,
        MCP: async args => toolErrorOf(await callTool(`${origin}/bridge/mcp`, 'response_run', args)).status ?? 200,
        LLM: async args => {
            try {
                await handleToolCall(responseBridge, responseEntries, { name: 'response_run', arguments: args ?? {} })
                return 200
            } catch (error: unknown) {
                return (error as BridgeError).status
            }
        }
    }

    // The error each surface answers a refused call with
    const answerEverywhere: Record<string, () => Promise<{ status?: number; error?: string }>> = {
        HTTP: async () => {
            const { status, text } = await postRaw(`${origin}/bridge/response.run`, '{}')
            return { status, error: JSON.parse(text).error }
        },
        MCP: async () => toolErrorOf(await callTool(`${origin}/bridge/mcp`, 'response_run')),
        LLM: async () => {
            const error = await rejectionOf(() =>
                handleToolCall(responseBridge, responseEntries, { name: 'response_run', arguments: {} })
            )
            return error instanceof BridgeError ? { status: error.status, error: error.message } : {}
        }
    }

    try {
        await test('a middleware may call anything that answers nothing', async () => {
            useResponse = (req, res) => {
                res.vary('Authorization').append('x-a', '1').type('json').links({ next: '/2' }).location('/1')
                res.removeHeader('x-powered-by')
                res.setTimeout(60_000)
                if (res.get('x-a') !== '1' || res.headersSent) throw new Error('Not an Express response')
                if (req.app && res.app !== req.app) throw new Error("Not the app's own settings")
            }
            for (const [surface, call] of Object.entries(callEverywhere))
                assert((await call()) === 200, `${surface}: refused`)
        })

        // A limit on calls at a time is released on `finish`, and one on failed calls reads the status
        await test('every call ends its response once, with the status the call ended with', async () => {
            let active = 0
            let endCount = 0
            let statuses: number[] = []
            const watch = (res: express.Response) => {
                active++
                res.on('finish', () => {
                    active--
                    statuses.push(res.statusCode)
                })
                const end = res.end.bind(res) as (...args: unknown[]) => express.Response
                res.end = (...args: unknown[]) => {
                    endCount++
                    return end(...args)
                }
            }
            // A failed validation is the caller's mistake and a fault is the server's, whatever status the
            // fault's own error carries, as the caller is told
            const outcomes: [
                (res: express.Response) => unknown,
                z.input<(typeof responseEntries)['response.run']['args']>
            ][] = [
                [() => {}, {}],
                [() => {}, { fail: true }],
                [res => res.status(429).send('Slow down'), {}],
                [() => Promise.reject(new BridgeError('No plan', 402)), {}],
                [() => {}, { count: 11 }],
                [() => {}, { upstreamFails: true }]
            ]

            for (const [surface, call] of Object.entries(callEverywhere)) {
                endCount = 0
                statuses = []
                for (const [answer, args] of outcomes) {
                    useResponse = (_req, res) => {
                        watch(res)
                        return answer(res)
                    }
                    // A fault is logged with its stack, which is not what this test reads
                    await captureErrors(() => call(args))
                    // By now, so an LLM loop's next call isn't refused as one too many
                    assert(active === 0, `${surface}: ${active} calls still count as active`)
                }
                assert(statuses.join() === '200,404,429,402,400,500', `${surface}: finished with ${statuses.join()}`)
                assert(endCount === 6, `${surface}: 6 calls called end ${endCount} times`)
            }
        })

        // Such as a timeout that nothing cancelled. Node ends the process when a write fails on a
        // response that is still open.
        await test('an answer that comes after the call is over does nothing', async () => {
            useResponse = (_req, res) => void setTimeout(() => res.end('Too slow'), 20)
            for (const [surface, call] of Object.entries(callEverywhere))
                assert((await call()) === 200, `${surface}: refused`)
            await new Promise(resolve => setTimeout(resolve, 50))
        })

        // An Express middleware answers and then never calls `next`, so a promise around it never ends
        await test('an answer refuses the call at once, also when the middleware never ends', async () => {
            useResponse = (_req, res) => {
                res.status(429).send('Slow down')
                return new Promise(() => {})
            }
            for (const [surface, call] of Object.entries(callEverywhere)) {
                const timeout = new Promise<string>(resolve => setTimeout(resolve, 2000, 'no answer in 2 seconds'))
                const status = await Promise.race([call(), timeout])
                assert(status === 429, `${surface}: got ${status}`)
            }
        })

        // On HTTP `send` returns and the middleware goes on, to log or count the refusal. On a tool call it
        // used to throw.
        await test('code after an answer still runs, and the answer refuses the call', async () => {
            for (const [surface, call] of Object.entries(callEverywhere)) {
                let ranAfter = false
                useResponse = (_req, res) => {
                    res.status(401).send('No key')
                    ranAfter = true
                }
                const status = await call()
                assert(
                    status === 401 && ranAfter,
                    `${surface}: got ${status}, and code after the answer ran: ${ranAfter}`
                )
            }
        })

        // A guard that refuses by throwing, or an auth service that is down
        await test('an error a middleware throws reaches the caller as one from the handler would', async () => {
            const thrown: [Error, { status: number; error: string }][] = [
                [new BridgeError('No plan', 402), { status: 402, error: 'No plan' }],
                [new Error('auth service is down'), { status: 500, error: 'Internal server error' }]
            ]

            for (const [error, expected] of thrown) {
                useResponse = () => {
                    throw error
                }
                for (const [surface, answer] of Object.entries(answerEverywhere)) {
                    const { result, logs } = await captureErrors(answer)
                    assert(isDeepStrictEqual(result, expected), `${surface}: got ${JSON.stringify(result)}`)

                    // The caller sees only the fixed text, so the log is the one place the fault shows up
                    if (expected.status === 500)
                        assert(logs.join().includes('auth service is down'), `${surface}: logged ${logs}`)
                }
            }
        })

        await test('the first answer stands, whatever the middleware does after it', async () => {
            const afterwards: ((res: express.Response) => void)[] = [
                res => res.send('Second answer'),
                res => (res.statusCode = 500),
                () => {
                    throw new Error('connection refused by db-1')
                }
            ]
            for (const [index, after] of afterwards.entries()) {
                useResponse = (_req, res) => {
                    res.status(401).send('No key')
                    after(res)
                }
                const error = toolErrorOf(await callTool(`${origin}/bridge/mcp`, 'response_run'))
                assert(error.status === 401 && error.error === 'No key', `${index}: got ${JSON.stringify(error)}`)
            }
        })

        // The caller already has its answer, so the log is the only place the fault shows up, and an
        // attempt to answer once more would only hide it under a second stack. On a tool call the answer
        // settles the call at once, so a fault after an await came too late for it, and went unlogged.
        await test('an error a middleware throws after it answered is logged, and causes no other', async () => {
            const throwsAfterAnswer: Record<string, typeof useResponse> = {
                'at once': (_req, res) => {
                    res.status(401).send('No key')
                    throw new Error('connection refused by db-1')
                },
                'after an await': async (_req, res) => {
                    res.status(401).send('No key')
                    await new Promise(resolve => setTimeout(resolve, 5))
                    throw new Error('connection refused by db-1')
                },
                // Where Express hands on an error. On a tool call the chain never sees it.
                'through req.next': (req, res) => {
                    res.status(401).send('No key')
                    req.next?.(new Error('connection refused by db-1'))
                }
            }

            // An app's own route that runs a tool call of its LLM loop with its request, and answers its status
            const loopApp = express()
            loopApp.post('/chat', async (req, res) => {
                const outcome = await handleToolCall(
                    responseBridge,
                    responseEntries,
                    { name: 'response_run', arguments: {} },
                    { req }
                ).catch((error: unknown) => error)
                res.json({ status: outcome instanceof BridgeError ? outcome.status : 200 })
            })
            const loop = await listen(loopApp)
            const surfaces = {
                ...callEverywhere,
                'LLM with req': async () => JSON.parse((await postRaw(`${loop.origin}/chat`, '{}')).text).status
            }

            try {
                for (const [when, throwing] of Object.entries(throwsAfterAnswer))
                    for (const [surface, call] of Object.entries(surfaces)) {
                        useResponse = throwing
                        responseRuns = 0
                        const { result: status, logs } = await captureErrors(async () => {
                            const status = await call()
                            // Express logs what a handler throws after the caller has its answer
                            await new Promise(resolve => setTimeout(resolve, 20))
                            return status
                        })

                        const what = `${surface}, ${when}`
                        assert(status === 401, `${what}: got ${status}`)
                        assert(responseRuns === 0, `${what}: the handler ran ${responseRuns} times`)
                        const errors = logs.filter(line => /^(ERROR|TOOL) \|/.test(line) || line.includes('Error'))
                        assert(
                            errors.length === 1 && errors[0].includes('connection refused by db-1'),
                            `${what}: logged ${JSON.stringify(logs)}`
                        )
                    }

                // The app turns this log off with the others. Over HTTP it is Express's own.
                config.logs.error = false
                for (const [when, throwing] of Object.entries(throwsAfterAnswer))
                    for (const surface of ['MCP', 'LLM', 'LLM with req'] as const) {
                        useResponse = throwing
                        const { logs } = await captureErrors(async () => {
                            await surfaces[surface]()
                            await new Promise(resolve => setTimeout(resolve, 20))
                        })
                        assert(!logs.length, `${surface}, ${when}, with logs.error off: logged ${JSON.stringify(logs)}`)
                    }
            } finally {
                config.logs.error = true
                loop.server.close()
            }
        })

        // What express-session does: it saves the session before the last byte goes out
        await test('an answer that a middleware holds back for a moment arrives in full', async () => {
            useResponse = (_req, res) => {
                const end = res.end.bind(res) as (chunk: unknown) => express.Response
                let isEnding = false
                res.end = ((chunk: unknown) => {
                    if (isEnding) return
                    isEnding = true
                    res.write('No ')
                    setTimeout(() => end(chunk), 20)
                }) as typeof res.end
                res.status(401).type('txt').end('key')
            }
            const error = toolErrorOf(await callTool(`${origin}/bridge/mcp`, 'response_run'))
            assert(error.status === 401 && error.error === 'No key', `Got ${JSON.stringify(error)}`)
        })

        // On HTTP this caller gets nothing, so it must not get the result of a tool call either. Nothing
        // listens for an error on a tool call's connection but the library, so a fault there ended the process.
        for (const [way, { end, refusal }] of Object.entries(CONNECTION_ENDS))
            await test(`${way} in a middleware refuses a tool call, and the next call works`, async () => {
                for (const surface of ['MCP', 'LLM']) {
                    responseRuns = 0
                    useResponse = (_req, res) => end(res)
                    const { result: call } = await captureErrors(() => callWithoutCrash(answerEverywhere[surface]))

                    assert(!call.crashes.length, `${surface}: the process would have ended: ${String(call.crashes[0])}`)
                    assert(isDeepStrictEqual(call.answer, refusal), `${surface}: got ${JSON.stringify(call.answer)}`)
                    assert(responseRuns === 0, `${surface}: the handler ran`)

                    useResponse = () => {}
                    assert((await callEverywhere[surface]()) === 200, `${surface}: the next call failed`)
                }

                responseRuns = 0
                useResponse = (_req, res) => end(res)
                const { result: http } = await captureErrors(() =>
                    callWithoutCrash(() => postRaw(`${origin}/bridge/response.run`, '{}').catch(() => undefined))
                )
                assert(!http.crashes.length, `HTTP: the process would have ended: ${String(http.crashes[0])}`)
                assert(!http.answer?.text.includes('"ok":true'), 'HTTP: the result arrived')
                // A guard that drops an abusive caller this way must stop a write on HTTP as well
                assert(responseRuns === 0, 'HTTP: the handler ran')
            })

        // A guard can drop a caller through the request too. Over HTTP the call has that connection to itself, so
        // it never runs. On a tool call one connection carries many calls, such as an LLM loop's, so
        // ending it refuses none of them: a guard refuses with `{ next: false }`, an answer or a throw.
        await test("ending the caller's connection through req doesn't refuse a tool call; { next: false } after it does", async () => {
            // An app's own route that runs a tool call of its LLM loop with its request, as the readme shows
            let loopAnswer: Promise<{ status?: number; error?: string }> = Promise.resolve({})
            const chatApp = express()
            chatApp.post('/chat', async (req, res) => {
                loopAnswer = handleToolCall(
                    responseBridge,
                    responseEntries,
                    { name: 'response_run', arguments: {} },
                    { req }
                ).then(
                    () => ({ status: 200 }),
                    (error: unknown) =>
                        error instanceof BridgeError ? { status: error.status, error: error.message } : {}
                )
                res.json(await loopAnswer)
            })
            const chat = await listen(chatApp)

            const mcpCall = { jsonrpc: '2.0', id: 1, method: 'tools/call' }
            const surfaces: Record<string, () => Promise<unknown>> = {
                HTTP: () => postRaw(`${origin}/bridge/response.run`, '{}'),
                'MCP 2025-11-25': () =>
                    mcpPost(
                        `${origin}/bridge/mcp`,
                        { ...mcpCall, params: { name: 'response_run', arguments: {} } },
                        { 'mcp-protocol-version': '2025-11-25' }
                    ),
                'MCP 2026-07-28': () =>
                    mcpPost(
                        `${origin}/bridge/mcp`,
                        { ...mcpCall, params: { name: 'response_run', arguments: {}, _meta: MODERN_ENVELOPE } },
                        { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': 'response_run' }
                    ),
                'LLM loop': () => postRaw(`${chat.origin}/chat`, '{}')
            }
            const drops: Record<string, (req: express.Request) => unknown> = {
                'req.socket.destroy()': req => req.socket.destroy(),
                'req.socket.end()': req => req.socket.end()
            }
            // What the guard does after the drop, and how often a tool call's handler then runs. Waiting on
            // anything, such as an audit log, gives the MCP SDK time to end its response.
            const guards: Record<string, { after: () => unknown; toolRuns: number }> = {
                'returns at once': { after: () => {}, toolRuns: 1 },
                'awaits, then returns': { after: () => new Promise(resolve => setTimeout(resolve, 5)), toolRuns: 1 },
                'awaits, then returns { next: false }': {
                    after: () => new Promise(resolve => setTimeout(resolve, 5, { next: false })),
                    toolRuns: 0
                }
            }

            try {
                for (const [way, drop] of Object.entries(drops))
                    for (const [guard, { after, toolRuns }] of Object.entries(guards))
                        for (const [surface, call] of Object.entries(surfaces)) {
                            responseRuns = 0
                            useResponse = req => {
                                drop(req)
                                return after()
                            }
                            const { result: outcome } = await captureErrors(() =>
                                callWithoutCrash(async () => {
                                    const answer = await call().then(
                                        () => 'an answer',
                                        () => 'no answer'
                                    )
                                    // The handler would run right after the middleware, so give it that moment
                                    await new Promise(resolve => setTimeout(resolve, 50))
                                    return answer
                                })
                            )

                            const what = `${surface}, ${way} and ${guard}`
                            const runs = surface === 'HTTP' ? 0 : toolRuns
                            assert(!outcome.crashes.length, `${what}: the process would have ended`)
                            assert(responseRuns === runs, `${what}: the handler ran ${responseRuns} times`)
                            if (surface === 'HTTP')
                                assert(
                                    outcome.answer === 'no answer',
                                    `${what}: the dropped caller got ${outcome.answer}`
                                )
                            if (surface === 'LLM loop') {
                                const loopOutcome = await loopAnswer
                                const expected = toolRuns ? { status: 200 } : ACCESS_DENIED
                                assert(
                                    isDeepStrictEqual(loopOutcome, expected),
                                    `${what}: got ${JSON.stringify(loopOutcome)}`
                                )
                            }

                            useResponse = () => {}
                            responseRuns = 0
                            await call()
                            assert(responseRuns === 1, `${what}: the next call did not run`)
                        }
            } finally {
                chat.server.close()
            }
        })

        // Such as a loop that answers at once and works on
        await test("an LLM loop's call runs after the loop's own request has closed", async () => {
            const loopApp = express()
            const closedRequest = new Promise<express.Request>(resolve =>
                loopApp.post('/start', (req, res) => {
                    req.socket.once('close', () => resolve(req))
                    res.set('connection', 'close').json({ started: true })
                })
            )
            const loop = await listen(loopApp)

            try {
                await postRaw(`${loop.origin}/start`, '{}')
                const req = await closedRequest

                responseRuns = 0
                useResponse = () => {}
                const outcome = await handleToolCall(
                    responseBridge,
                    responseEntries,
                    { name: 'response_run', arguments: {} },
                    { req }
                ).catch((error: unknown) => error)
                assert(responseRuns === 1, `The handler ran ${responseRuns} times: ${String(outcome)}`)
            } finally {
                loop.server.close()
            }
        })

        // Under keep-alive, which fetch and every HTTP/1.1 client use, the connection of an answered request
        // idles for a few seconds and then closes. A call whose middleware runs at that moment is no drop, and
        // neither is one whose loop answers its request meanwhile and lets the connection close.
        await test("an LLM loop's call runs when its answered request's connection closes during a middleware", async () => {
            const loopApp = express()
            let started: (req: express.Request) => void = () => {}
            loopApp.post('/start', req => started(req))
            const loop = await listen(loopApp)

            try {
                for (const when of ['before the call', 'while the middleware runs']) {
                    const request = new Promise<express.Request>(resolve => (started = resolve))
                    const answered = postRaw(`${loop.origin}/start`, '{}')
                    const req = await request
                    if (when === 'before the call') {
                        req.res?.json({ started: true })
                        await answered
                    }

                    responseRuns = 0
                    // While the middleware waits on something, the idle connection's timeout closes it, or the
                    // answer does
                    useResponse = () =>
                        new Promise(resolve => {
                            req.socket.once('close', resolve)
                            if (when === 'before the call') loop.server.closeIdleConnections()
                            else req.res?.set('connection', 'close').json({ started: true })
                        })
                    const { answer } = await callWithoutCrash(() =>
                        handleToolCall(
                            responseBridge,
                            responseEntries,
                            { name: 'response_run', arguments: {} },
                            { req }
                        ).catch((error: unknown) => error)
                    )
                    assert(responseRuns === 1, `Answered ${when}: the handler ran ${responseRuns} times: ${answer}`)
                    await answered
                }
            } finally {
                useResponse = () => {}
                loop.server.close()
            }
        })

        // Express passes these to `req.next`, which on MCP ended the MCP request itself
        await test('an answer Express has no way to send refuses the call', async () => {
            const { result: statuses } = await captureErrors(async () => {
                // Nothing here takes a PNG
                useResponse = (_req, res) => res.status(401).format({ png: () => res.end() })
                const mcp = await callTool(`${origin}/bridge/mcp`, 'response_run')

                useResponse = (_req, res) => {
                    res.status(403).sendFile('/no/such/page.html')
                    return new Promise(() => {})
                }
                const llm = await callEverywhere.LLM()
                return [mcp.status, toolErrorOf(mcp).status, llm]
            })
            assert(statuses.join() === '200,500,500', `Got ${statuses.join()}`)
        })

        // Express hands a folder on to `next()` with no error, and on HTTP the request ends in a 404
        await test('a folder sent as a file refuses the call with a 404', async () => {
            useResponse = (_req, res) => {
                // Without `dotfiles`, a folder under a hidden one, such as a copy in .tmp/, is "not found"
                res.status(401).sendFile(__dirname, { dotfiles: 'allow' })
                return new Promise(() => {})
            }
            for (const [surface, call] of Object.entries(callEverywhere)) {
                const status = await call()
                assert(status === 404, `${surface}: got ${status}`)
            }
        })

        // What a middleware that counts failed calls reads, such as a rate limit that skips successful ones
        await test('a call whose result cannot be returned ends its response with that status', async () => {
            const statuses: number[] = []
            useResponse = (_req, res) => void res.on('finish', () => statuses.push(res.statusCode))

            await callEverywhere.MCP({ result: 'unlike res' })
            await callEverywhere.MCP({ result: 'too large' })
            await callEverywhere.LLM({ result: 'too large' })
            assert(statuses.join() === '500,400,400', `Finished with ${statuses.join()}`)
        })

        await test('req.res is the response of the call, not that of the MCP request', async () => {
            useResponse = req => req.res?.status(401).send('No key')
            for (const [surface, call] of Object.entries(callEverywhere)) {
                const status = await call()
                assert(status === 401, `${surface}: got ${status}`)
            }
        })

        // What popular Express middleware does with a request: express-oauth2-jwt-bearer reads its type and
        // query, a rate limiter its address, and connect-timeout listens on it and emits on it later, when the
        // call may be over. An LLM loop that passes only headers has no request, so it gets one with nothing
        // behind it: no body, no query and no address.
        await test("a middleware gets Express's own request, also in an LLM loop that passes only headers", async () => {
            const seen: unknown[] = []
            useResponse = req => {
                seen.push([req.is('urlencoded'), req.query, req.ip])
                req.on('timeout', () => {})
                setTimeout(() => req.emit('timeout'), 10)
            }
            responseRuns = 0

            const { answer: statuses, crashes } = await callWithoutCrash(async () => {
                const statuses: number[] = []
                for (const call of Object.values(callEverywhere)) statuses.push(await call())
                // Until the timers above have fired
                await new Promise(resolve => setTimeout(resolve, 50))
                return statuses
            })
            assert(!crashes.length, `The process would have ended: ${crashes.join()}`)
            assert(statuses?.join() === '200,200,200', `Got ${statuses?.join()}`)
            assert(responseRuns === 3, `The handler ran ${responseRuns} times`)
            const [type, query, address] = seen.at(-1) as [unknown, object, unknown]
            const isEmpty = type === null && Object.keys(query).length === 0 && address === undefined
            assert(isEmpty, `LLM: got ${format(seen.at(-1))}`)
        })

        // Such as a guard that sends a browser to sign in. A model can't follow it, so it reads as a refusal.
        await test('a redirect from a middleware goes out on HTTP, and refuses a tool call with a 403', async () => {
            responseRuns = 0
            useResponse = (_req, res) => res.redirect('/login')

            const http = await fetch(`${origin}/bridge/response.run`, {
                method: 'POST',
                redirect: 'manual',
                headers: { 'content-type': 'application/json' },
                body: '{}'
            })
            const location = http.headers.get('location')
            assert(http.status === 302 && location === '/login', `HTTP: got ${http.status} to ${location}`)

            const mcp = toolErrorOf(await callTool(`${origin}/bridge/mcp`, 'response_run'))
            assert(isDeepStrictEqual(mcp, ACCESS_DENIED), `MCP: got ${JSON.stringify(mcp)}`)
            // Express words a redirect from the request, which an LLM loop that passes only headers gets too.
            // Without an Accept header that is text, and the text is the refusal.
            const llm = await answerEverywhere.LLM()
            assert(llm.status === 403, `LLM: got ${JSON.stringify(llm)}`)
            assert(responseRuns === 0, `The handler ran ${responseRuns} times`)
        })

        // Some auth middleware rewrites a header in place, such as one that strips "Bearer ". The calls of an LLM
        // loop share its request, and each must still see the header as the client sent it.
        await test('a header a middleware changes stays changed for its own call only, also in an LLM loop', async () => {
            const seen: unknown[] = []
            useResponse = (req, res) => {
                const authorization = req.headers.authorization
                seen.push(authorization)
                if (!authorization?.startsWith('Bearer ')) return res.status(401).send('No token')
                req.headers.authorization = authorization.slice('Bearer '.length)
            }
            responseRuns = 0

            // An app's own route that runs three tool calls of its LLM loop with its request
            const loopApp = express()
            loopApp.post('/chat', async (req, res) => {
                for (let turn = 1; turn <= 3; turn++)
                    await handleToolCall(
                        responseBridge,
                        responseEntries,
                        { name: 'response_run', arguments: {} },
                        { req }
                    ).catch(() => undefined)
                res.json({ done: true })
            })
            const loop = await listen(loopApp)

            try {
                await postRaw(`${loop.origin}/chat`, '{}', { authorization: 'Bearer 1' })
            } finally {
                loop.server.close()
            }

            assert(seen.join() === 'Bearer 1,Bearer 1,Bearer 1', `The middleware saw ${seen.join()}`)
            assert(responseRuns === 3, `The handler ran ${responseRuns} times`)
        })

        // compression() answers in gzip when the request allows it, and a tool call reads the answer back as text
        await test('a refusal reaches the model as text from behind a middleware that compresses', async () => {
            useResponse = async (req, res) => {
                await new Promise<void>((resolve, reject) =>
                    compression({ threshold: 0 })(req, res, error => (error ? reject(error) : resolve()))
                )
                res.status(401).send('Login required')
            }
            const gzip = { 'accept-encoding': 'gzip' }

            const http = await postRaw(`${origin}/bridge/response.run`, '{}', gzip)
            const mcp = toolErrorOf(
                await mcpPost(
                    `${origin}/bridge/mcp`,
                    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'response_run', arguments: {} } },
                    gzip
                )
            )
            const llm = await rejectionOf(() =>
                handleToolCall(
                    responseBridge,
                    responseEntries,
                    { name: 'response_run', arguments: {} },
                    { headers: gzip }
                )
            )
            const answers = {
                HTTP: { status: http.status, error: http.text },
                MCP: mcp,
                LLM: llm instanceof BridgeError ? { status: llm.status, error: llm.message } : {}
            }

            for (const [surface, answer] of Object.entries(answers))
                assert(
                    isDeepStrictEqual(answer, { status: 401, error: 'Login required' }),
                    `${surface}: got ${JSON.stringify(answer)}`
                )
        })
    } finally {
        server.close()
    }
}

// --- The middleware chain and visibility, whichever surface a call comes from ---

// Every handler that ran below, and the context it got
const handlerRuns: { name: string; context: any }[] = []

const recordingEntry = (name: string, flags: { llm?: boolean } = {}) =>
    defineEntry({
        description: `Records a run of ${name}`,
        args: z.object({}),
        res: z.object({ ok: z.boolean() }),
        ...flags,
        handler: async (_args, context: any) => {
            handlerRuns.push({ name, context })
            return { ok: true }
        }
    })

const surfaceEntries = {
    ...Object.fromEntries(
        ['chain.edit', 'chain.editAll', 'superchain.edit', 'chainXedit', 'request.seen', 'a.deep.nested.name'].map(
            name => [name, recordingEntry(name)]
        )
    ),
    'private.sync': recordingEntry('private.sync', { llm: false }),
    // What a database driver or an HTTP client throws: its own status, a list that only looks like
    // Zod's, and a text nobody should see
    'library.fail': defineEntry({
        args: z.object({}),
        res: z.object({}),
        handler: async () => {
            throw Object.assign(new Error(DRIVER_ERROR.message), { status: 418, issues: ['SSL off'] })
        }
    })
}

async function runSurfaceTests() {
    console.log('\n--- Middleware order, patterns and visibility ---\n')

    const surfaceBridge = defineBridge(surfaceEntries)
    const { server, origin } = await startBridgeServer(surfaceBridge, surfaceEntries, true)
    const callLLM = (name: string, options: Parameters<typeof handleToolCall>[3] = {}) =>
        handleToolCall(surfaceBridge, surfaceEntries, { name, arguments: {} }, options)
    const callEverywhere: Record<string, (name: string) => Promise<unknown>> = {
        HTTP: name => postRaw(`${origin}/bridge/${name}`, '{}'),
        MCP: name => callTool(`${origin}/bridge/mcp`, name),
        LLM: name => callLLM(name)
    }

    // The specific one is registered first, so only sorting can make it run last
    const order: string[] = []
    createMiddleware('chain.edit', async () => {
        order.push('specific')
        return { context: { role: 'editor', canEdit: true } }
    })
    createMiddleware('chain.*', async () => {
        order.push('broad')
        return { context: { role: 'member', team: 'acme' } }
    })

    const contextOf = async (surface: string, name: string) => {
        handlerRuns.length = 0
        await callEverywhere[surface](name)
        assert(handlerRuns[0]?.name === name, `${surface}: ${name} did not run`)
        const { role, team, canEdit } = handlerRuns[0].context
        return { role, team, canEdit }
    }

    try {
        await test('a broad middleware runs before a specific one, which wins a key they share', async () => {
            for (const surface of Object.keys(callEverywhere)) {
                order.length = 0
                const context = await contextOf(surface, 'chain.edit')
                assert(order.join() === 'broad,specific', `${surface}: ran ${order.join()}`)
                assert(
                    isDeepStrictEqual(context, { role: 'editor', team: 'acme', canEdit: true }),
                    `${surface}: got ${JSON.stringify(context)}`
                )
            }
        })

        // A pattern that also matched a longer name would hand one entry the rights of another
        await test('a pattern matches a whole entry name, and its dot only a dot', async () => {
            const none = { role: undefined, team: undefined, canEdit: undefined }
            for (const [name, expected] of [
                ['chain.editAll', { role: 'member', team: 'acme', canEdit: undefined }],
                ['superchain.edit', none],
                ['chainXedit', none]
            ] as const) {
                const context = await contextOf('LLM', name)
                assert(isDeepStrictEqual(context, expected), `${name}: got ${JSON.stringify(context)}`)
            }
        })

        await test("a library error's own status and text stay private on every surface", async () => {
            const { result: answers } = await captureErrors(async () => {
                const http = await postRaw(`${origin}/bridge/library.fail`, '{}')
                const llm = (await rejectionOf(() => callLLM('library.fail'))) as BridgeError
                return {
                    HTTP: { status: http.status, error: JSON.parse(http.text).error },
                    MCP: toolErrorOf(await callTool(`${origin}/bridge/mcp`, 'library_fail')),
                    LLM: { status: llm.status, error: llm.message }
                }
            })
            for (const [surface, { status, error }] of Object.entries(answers))
                assert(status === 500 && error === 'Internal server error', `${surface}: got ${status} ${error}`)
        })

        // `req.path` is '/a.deep.nested.name' over HTTP and 'a.deep.nested.name' on a tool call, so the readme
        // tells a middleware that serves several entries to take its last part
        await test("req.path.split('/').pop() is the entry's name on HTTP, MCP and LLM", async () => {
            const named: string[] = []
            let isRecording = true
            createMiddleware('*', async req => {
                if (isRecording) named.push(req.path.split('/').pop() ?? '')
            })

            try {
                for (const call of Object.values(callEverywhere)) await call('a.deep.nested.name')
                await postRaw(`${origin}/bridge/x/a.deep.nested.name`, '{}')
            } finally {
                isRecording = false
            }
            assert(named.join() === Array(4).fill('a.deep.nested.name').join(), `Got ${named.join()}`)
        })

        await test('a middleware gets the real request on MCP, and get() ignores case without one', async () => {
            const seen: unknown[] = []
            createMiddleware('request.seen', async req => {
                seen.push([req.method, req.get('X-Tenant'), req.get('Referrer')])
            })

            await mcpPost(
                `${origin}/bridge/mcp`,
                { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'request_seen', arguments: {} } },
                { 'x-tenant': 'acme', referer: 'https://app.example.com/' }
            )
            // An LLM loop has no request of its own, only the headers it was given. Its call is a POST too.
            await callLLM('request.seen', { headers: { 'x-tenant': 'globex', referer: 'https://app.example.com/' } })

            assert(
                isDeepStrictEqual(seen, [
                    ['POST', 'acme', 'https://app.example.com/'],
                    ['POST', 'globex', 'https://app.example.com/']
                ]),
                `Got ${JSON.stringify(seen)}`
            )
        })

        await test('a middleware may set cookies, headers and locals on a tool call, which answers nothing', async () => {
            createMiddleware('a.deep.*', async (_req, res) => {
                res.locals.seen = true
                res.cookie('session', 'renewed').clearCookie('old').set('x-a', '1').header('x-b', '2')
                res.setHeader('x-c', '3')
            })
            handlerRuns.length = 0
            await callLLM('a.deep.nested.name')
            assert(handlerRuns.length === 1, 'The call was refused')
        })

        await test('every dot of a nested entry name is replaced, and the tool is callable by that name', async () => {
            const names = (getTools(surfaceEntries, { format: 'json-schema' }) as { name: string }[]).map(t => t.name)
            assert(names.includes('a_deep_nested_name'), `Listed ${names.join(', ')}`)
            handlerRuns.length = 0
            await callLLM('a_deep_nested_name')
            assert(handlerRuns[0]?.name === 'a.deep.nested.name', 'Not callable by its wire name')
        })

        await test('llm: false hides an entry from every LLM tool, by either name, but not from MCP', async () => {
            const listed = JSON.stringify(getTools(surfaceEntries))
            assert(!listed.includes('private_sync'), 'Listed for an LLM')

            const metaCall = (name: string, args: Record<string, unknown>) =>
                handleToolCall(surfaceBridge, surfaceEntries, { name, arguments: args }, onDemand)
            const found = await metaCall('tool_search', { query: 'private sync' })
            assert(!JSON.stringify(found).includes('private_sync'), `Found: ${JSON.stringify(found)}`)

            handlerRuns.length = 0
            for (const name of ['private.sync', 'private_sync'])
                for (const call of [
                    () => callLLM(name),
                    () => metaCall('tool_describe', { name }),
                    () => metaCall('tool_use', { name, arguments: {} })
                ])
                    await expectReject(call, `Tool not found: ${name}`)
            assert(handlerRuns.length === 0, 'A hidden entry ran')

            await callTool(`${origin}/bridge/mcp`, 'private_sync')
            assert(handlerRuns.length === 1, 'Hidden from MCP too')
        })
    } finally {
        server.close()
    }

    await test('on MCP, a missing tool named inside tool_use is a tool error the model can read', async () => {
        const { server: onDemandServer, url } = await startMCPServer({ toolMode: 'on_demand' }, surfaceEntries)
        try {
            const missing = await callTool(url, 'tool_use', { name: 'nope' })
            assert(missing.body?.result?.isError === true, `Got ${JSON.stringify(missing.body)}`)
            assert(
                isDeepStrictEqual(toolErrorOf(missing), { error: 'Tool not found: nope', status: 404 }),
                `Got ${JSON.stringify(toolErrorOf(missing))}`
            )
        } finally {
            onDemandServer.close()
        }
    })

    // A client may run a read-only tool without asking, and tool_use can run any write
    await test('only the discovery tools that read are listed as read-only', async () => {
        const { server: onDemandServer, url } = await startMCPServer({ toolMode: 'on_demand' }, surfaceEntries)
        try {
            const response = await mcpPost(url, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
            const readOnlyHints = (response.body?.result?.tools ?? []).map(tool => [
                tool.name,
                tool.annotations?.readOnlyHint
            ])
            assert(
                isDeepStrictEqual(readOnlyHints, [
                    ['tool_search', true],
                    ['tool_describe', true],
                    ['tool_use', false]
                ]),
                `Got ${JSON.stringify(readOnlyHints)}`
            )
        } finally {
            onDemandServer.close()
        }
    })
}

// --- Results: what outputSchema promises, and what leaves the server ---

type ResultCase = { res: z.ZodType; value: unknown }

// Results Zod accepts and a client's own JSON Schema validator (Ajv, in the official SDK) would
// refuse, or whose schema it can't even compile, if outputSchema said everything Zod knows
const STRUCTURED_CASES: Record<string, ResultCase> = {
    'an escape Ajv cannot compile': { res: z.string().regex(new RegExp('^\\d{3}\\-\\d{4}$')), value: '555-1234' },
    'two patterns': {
        res: z.string().regex(new RegExp('^\\w+\\-\\w+$')).regex(/a/),
        value: 'a-b'
    },
    'a case-insensitive pattern': { res: z.string().regex(/^[a-z]+$/i), value: 'ABC' },
    'a template literal': { res: z.templateLiteral([z.string().regex(new RegExp('a\\-')), z.number()]), value: 'a-1' },
    'a URL with a space': { res: z.url(), value: 'https://example.com/a b.png' },
    'a local date-time': { res: z.iso.datetime({ local: true }), value: '2026-01-01T10:00:00' },
    // How Zod below 4.5 reads `min(2)`, and so an app that brings its own copy of it
    'an emoji as two characters': {
        res: z
            .string()
            .refine(text => text.length >= 2)
            .meta({ minLength: 2 }),
        value: '\u{1F600}'
    },
    'a decimal step': { res: z.number().multipleOf(0.01), value: 19.99 },
    'a tuple holding undefined': { res: z.tuple([z.string(), z.string().optional()]), value: ['a', undefined] },
    'an any that is undefined': { res: z.any(), value: undefined },
    'a list holding undefined': { res: z.array(z.string().optional()), value: ['a', undefined] },
    'an enum-keyed record with a key missing': {
        res: z.record(z.enum(['a', 'b']), z.number().optional()),
        value: { a: 1 }
    },
    'a number-keyed record': { res: z.record(z.number(), z.string()), value: { 1: 'one' } },
    'a pattern-keyed record': {
        res: z.looseRecord(z.string().regex(new RegExp('^x\\-')), z.number()),
        value: { 'x-1': 1 }
    },
    'an intersection': {
        res: z.object({ a: z.string() }).and(z.object({ b: z.string() })),
        value: { a: '1', b: '2' }
    },
    'an exclusive union of two strings': { res: z.xor([z.email(), z.uuid()]), value: 'a@example.com' },
    'a schema with an id': { res: z.object({ id: z.number() }).meta({ id: 'TestOwner' }), value: { id: 1 } },
    'a nullable date': { res: z.date().nullable(), value: new Date('2026-01-02T03:04:05Z') }
}

// Results no outputSchema can describe: a transform has already run in the handler, so checking
// its result against `res` would run it twice
const TEXT_CASES: Record<string, ResultCase> = {
    'a transform to a string': {
        res: z.object({ at: z.date().transform(date => date.toISOString()) }),
        value: { at: '2026-01-01T00:00:00.000Z' }
    },
    'a transform to a number': { res: z.object({ count: z.string().transform(Number) }), value: { count: 4 } },
    'a codec': {
        res: z.object({
            at: z.codec(z.iso.datetime(), z.date(), {
                decode: text => new Date(text),
                encode: date => date.toISOString()
            })
        }),
        value: { at: new Date(0) }
    },
    'a transform that can run twice': {
        res: z.object({ cents: z.number().transform(dollars => dollars * 100) }),
        value: { cents: 500 }
    },
    'a transform of the whole result': {
        res: z.object({ id: z.number() }).transform(({ id }) => ({ id, big: id > 10 })),
        value: { id: 1, big: false }
    },
    'an optional result': { res: z.object({ id: z.number() }).optional(), value: undefined }
}

async function runResultTests() {
    console.log('\n--- Results on MCP ---\n')

    const toEntries = (cases: Record<string, ResultCase>, wrap: (resultCase: ResultCase) => ResultCase) =>
        Object.fromEntries(
            Object.values(cases).map((resultCase, index) => {
                const { res, value } = wrap(resultCase)
                return [`case.${index}`, defineEntry({ res, handler: async () => value })]
            })
        )

    // Every case is a field, so its entry has the object root outputSchema needs
    const structuredEntries = toEntries(STRUCTURED_CASES, ({ res, value }) => ({
        res: z.object({ field: res }),
        value: { field: value }
    }))
    const textEntries = toEntries(TEXT_CASES, resultCase => resultCase)

    await withMCPClient(structuredEntries, async client => {
        const { tools } = await client.listTools()

        for (const [index, [name, { value }]] of Object.entries(STRUCTURED_CASES).entries())
            await test(`the official client accepts ${name} in a result`, async () => {
                const toolName = `case_${index}`
                const tool = tools.find(listed => listed.name === toolName)
                assert(tool?.outputSchema?.type === 'object', 'Expected an outputSchema')

                // Throws when the result doesn't match the outputSchema the client was given
                const result = await client.callTool({ name: toolName, arguments: {} })
                const expected = JSON.parse(JSON.stringify({ field: value }))
                assert(!result.isError, `Got an error: ${JSON.stringify(result.content)}`)
                assert(
                    isDeepStrictEqual(result.structuredContent, expected),
                    `Got ${JSON.stringify(result.structuredContent)}`
                )
            })
    })

    await withMCPClient(textEntries, async client => {
        const { tools } = await client.listTools()

        for (const [index, [name, { value }]] of Object.entries(TEXT_CASES).entries())
            await test(`${name} arrives as the handler returned it, as text`, async () => {
                const toolName = `case_${index}`
                const tool = tools.find(listed => listed.name === toolName)
                assert(!!tool && !tool.outputSchema, `Listed with outputSchema ${JSON.stringify(tool?.outputSchema)}`)

                const result = await client.callTool({ name: toolName, arguments: {} })
                assert(!result.isError, `Got an error: ${JSON.stringify(result.content)}`)
                assert(
                    isDeepStrictEqual(result.content, [{ type: 'text', text: JSON.stringify(value) ?? '' }]),
                    `Got ${JSON.stringify(result.content)}`
                )
            })
    })

    await test('outputSchema still tells the model the fields, their types and their limits', () => {
        const schema = toToolOutputSchema(
            z.object({
                email: z.email().max(100).describe('Primary email'),
                age: z.int().min(0),
                joinedAt: z.date().optional(),
                tags: z.array(z.string())
            })
        )
        const expected = {
            type: 'object',
            properties: {
                email: { type: 'string', maxLength: 100, description: 'Primary email' },
                age: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
                joinedAt: { type: 'string', format: 'date-time' },
                tags: { type: 'array', items: { type: 'string' } }
            },
            required: ['email', 'age', 'tags']
        }
        assert(isDeepStrictEqual(schema, expected), `Got ${JSON.stringify(schema)}`)
    })

    await test('a res with an id is listed with its fields at the root, and every reference still resolves', () => {
        const folder = z
            .object({
                name: z.string(),
                get folders() {
                    return z.array(folder)
                }
            })
            .meta({ id: 'test/Folder' })
        const row = z.object({ id: z.number() }).meta({ id: 'test/Row' })
        const cases: [z.ZodType, unknown, unknown][] = [
            [row.describe('A row'), { id: 1 }, { id: 'x' }],
            // Listed as a reference to a reference
            [row.meta({ id: 'test/Line' }), { id: 1 }, { id: 'x' }],
            // Zod writes the `~` as `~0` in a reference to it
            [z.object({ id: z.number() }).meta({ id: 'test~Row' }), { id: 1 }, { id: 'x' }],
            [
                folder,
                { name: 'a', folders: [{ name: 'b', folders: [] }] },
                { name: 'a', folders: [{ name: 5, folders: [] }] }
            ]
        ]
        for (const [res, valid, invalid] of cases) {
            const schema = toToolOutputSchema(res)
            assert(schema?.type === 'object' && !!schema.properties, `Got ${JSON.stringify(schema)}`)

            const validate = new AjvJsonSchemaValidator().getValidator(schema)
            assert(validate(valid).valid, `${JSON.stringify(valid)} is refused by ${JSON.stringify(schema)}`)
            assert(!validate(invalid).valid, `${JSON.stringify(invalid)} is accepted by ${JSON.stringify(schema)}`)
        }
    })

    await runReturnedResultTests()
}

const accountSchema = z.object({ id: z.number() })

// What a careless handler returns: a whole database row, not the declared shape
const rowWithHash = (passwordHash: string): z.infer<typeof accountSchema> =>
    JSON.parse(JSON.stringify({ id: 1, passwordHash }))

const accountRow = rowWithHash('secret')
const largeRow = rowWithHash('x'.repeat(config.maxToolOutputChars))

const refuseToRun = () => {
    throw DRIVER_ERROR
}

// Zod reads this one when it is listed, not when it is defined
const brokenLazy = z.lazy((): z.ZodNumber => {
    throw new Error('Not defined yet')
})

let writes = 0
const write = async (result: unknown): Promise<any> => {
    writes++
    return result
}

const readOnly = { annotations: { readOnlyHint: true } }

// A value that writes out as `first` once, and as `later()` every time after
const changesOnSecondWrite = (first: unknown, later: () => unknown) => {
    let timesWritten = 0
    return { toJSON: () => (timesWritten++ ? later() : first) }
}

const failToWrite = () => {
    throw new Error('Written out a second time')
}

const accountEntries = {
    'account.get': defineEntry({ ...readOnly, res: accountSchema, handler: async () => accountRow }),
    'account.large': defineEntry({ ...readOnly, res: accountSchema, handler: async () => largeRow }),
    // Zod lists a schema with an id as a reference to it, also where it is the whole of `res`
    'account.named': defineEntry({
        ...readOnly,
        res: accountSchema.meta({ id: 'test/Account' }),
        handler: async () => accountRow
    }),
    'account.described': defineEntry({
        ...readOnly,
        res: accountSchema.meta({ id: 'test/OtherAccount' }).describe('An account'),
        handler: async () => accountRow
    }),
    // Zod builds these on `.overwrite()`, which a result is parsed with too
    'account.tidied': defineEntry({
        ...readOnly,
        res: accountSchema.extend({ email: z.string().trim().toLowerCase() }),
        handler: async () => ({ ...accountRow, email: 'neil@example.test' })
    }),
    'account.verify': defineEntry({
        ...readOnly,
        res: accountSchema.refine(async account => account.id === 1),
        handler: async () => accountRow
    }),
    'account.check': defineEntry({
        ...readOnly,
        res: accountSchema.refine(refuseToRun),
        handler: async () => accountRow
    }),
    'account.rows': {
        ...readOnly,
        res: z.object({ rows: z.array(accountSchema) }),
        handler: async () => ({ rows: Array(5000).fill({ id: 'one' }) })
    },
    'account.export': defineEntry({ ...readOnly, args: z.object({}), res: z.any(), handler: async () => largeRow }),
    // Writes that succeed and then return something that can't be sent
    'save.large': defineEntry({ args: z.object({}), res: z.any(), handler: () => write(largeRow) }),
    'save.mismatch': defineEntry({ res: accountSchema, handler: () => write({ id: 'one' }) }),
    'save.bigint': defineEntry({ res: z.any(), handler: () => write({ id: 1n }) }),
    // `res` accepts it, but its `toJSON` writes it out as nothing, where an outputSchema promises an object
    'save.unwritten': defineEntry({
        res: z.object({ toJSON: z.any() }),
        handler: () => write({ toJSON: () => undefined })
    }),
    'save.check': defineEntry({ res: accountSchema.refine(refuseToRun), handler: () => write(accountRow) }),
    'save.unlisted': defineEntry({
        res: z.object({ id: brokenLazy }),
        handler: () => write(accountRow)
    }),
    // Writes whose result `res` passes through as it is, and which write out differently the second time
    'save.throwsLater': defineEntry({
        res: z.object({ id: z.any() }),
        handler: () => write({ id: changesOnSecondWrite(1, failToWrite) })
    }),
    'save.growsLater': defineEntry({
        res: z.object({ id: z.any() }),
        handler: () => write({ id: changesOnSecondWrite(1, () => 'x'.repeat(config.maxToolOutputChars)) })
    }),
    // No outputSchema, so the result goes out as text alone
    'save.textThrowsLater': defineEntry({
        res: z.unknown(),
        handler: () => write(changesOnSecondWrite({ id: 1 }, failToWrite))
    })
}

// The result as it leaves the server, through both ways an on_demand server runs an entry
async function runReturnedResultTests() {
    const accountBridge = defineBridge(accountEntries)
    const { server, url } = await startMCPServer({ toolMode: 'on_demand' }, accountEntries)

    const callBothWays = async (name: string) => {
        const direct = await captureErrors(() => callTool(url, name))
        const viaToolUse = await captureErrors(() => callTool(url, 'tool_use', { name }))

        return [direct, viaToolUse].map(({ result, logs }) => ({
            isError: result.body?.result?.isError === true,
            json: JSON.parse(result.body?.result?.content?.[0]?.text || 'null'),
            logs
        }))
    }

    try {
        await test('a field res does not declare is stripped, on a direct call and through tool_use', async () => {
            for (const name of ['account_get', 'account_named', 'account_described'])
                for (const { json } of await callBothWays(name))
                    assert(isDeepStrictEqual(json, { id: 1 }), `${name}: got ${JSON.stringify(json)}`)
        })

        // Treating every `.overwrite()` as a transform would leave such a `res` unparsed, so the
        // undeclared field would leak
        await test('a res that trims or lowercases a string still strips undeclared fields', async () => {
            for (const { json } of await callBothWays('account_tidied'))
                assert(isDeepStrictEqual(json, { id: 1, email: 'neil@example.test' }), `Got ${JSON.stringify(json)}`)
        })

        // Only MCP promises a client the shape of `res`
        await test("an LLM loop gets the handler's result as it is", async () => {
            const result = await handleToolCall(accountBridge, accountEntries, { name: 'account_get' })
            assert(isDeepStrictEqual(result, accountRow), `Got ${JSON.stringify(result)}`)
        })

        await test('a stripped field does not count towards the output cap', async () => {
            for (const { json } of await callBothWays('account_large'))
                assert(isDeepStrictEqual(json, { id: 1 }), `Got ${JSON.stringify(json).slice(0, 200)}`)
        })

        await test('an async refinement in res is awaited', async () => {
            for (const { json } of await callBothWays('account_verify'))
                assert(isDeepStrictEqual(json, { id: 1 }), `Got ${JSON.stringify(json).slice(0, 100)}`)
        })

        await test('a refinement that throws is "Internal server error", and logged', async () => {
            for (const { json, logs } of await callBothWays('account_check')) {
                assert(
                    isDeepStrictEqual(json, { error: 'Internal server error', status: 500 }),
                    `Got ${JSON.stringify(json).slice(0, 200)}`
                )
                assert(logs.length === 1 && logs[0].includes(DRIVER_ERROR.message), `Logged ${JSON.stringify(logs)}`)
            }
        })

        // Zod keeps every bad item, and logging them all wrote 19 MB for 50,000 rows
        await test('a large result that does not match res logs little', async () => {
            for (const { json, logs } of await callBothWays('account_rows')) {
                assert(json.error === 'Result did not match the declared schema', `Got "${json.error}"`)
                assert(logs.length === 1 && logs[0].includes('rows/0/id: '), `Logged ${logs.join().slice(0, 200)}`)
                assert(logs[0].length < 5000, `Logged ${logs[0].length} characters`)
            }
        })

        // An agent retries what it reads as a failure, and so writes twice
        await test('a write whose result cannot be returned says that it completed', async () => {
            const completed = "The call completed and must not be retried, but its result can't be returned: "
            const reasons: [string, number, string][] = [
                ['save_large', 400, 'Result too large'],
                ['save_mismatch', 500, 'Result did not match the declared schema'],
                ['save_bigint', 500, 'Internal server error'],
                ['save_unwritten', 500, 'Internal server error'],
                ['save_check', 500, 'Internal server error']
            ]

            for (const [name, status, reason] of reasons) {
                writes = 0
                for (const { isError, json, logs } of await callBothWays(name)) {
                    assert(isError, `${name}: expected a tool error`)
                    assert(json.error.startsWith(completed + reason), `${name}: got "${json.error}"`)
                    assert(json.status === status, `${name}: expected ${status}, got ${json.status}`)
                    assert(logs.length === (status === 500 ? 1 : 0), `${name}: logged ${JSON.stringify(logs)}`)
                }
                assert(writes === 2, `${name}: expected one write per call, got ${writes} for 2`)
            }

            const { result: error } = await captureErrors(() =>
                rejectionOf(() => handleToolCall(accountBridge, accountEntries, { name: 'save_bigint', arguments: {} }))
            )
            assert(error instanceof BridgeError && error.message.startsWith(completed), `LLM: got ${String(error)}`)
            assert(error.cause instanceof TypeError, `LLM: expected the original error, got ${String(error.cause)}`)
        })

        // MCP wrote the result out again to send it. A `toJSON` that ran again failed a completed write
        // without saying so, or sent 4 MB past the cap.
        await test('a result is written out once on MCP, and what goes out is what was checked', async () => {
            for (const name of ['save_throwsLater', 'save_growsLater', 'save_textThrowsLater']) {
                writes = 0
                for (const { isError, json, logs } of await callBothWays(name)) {
                    assert(!isError, `${name}: got the error ${JSON.stringify(json)}`)
                    assert(isDeepStrictEqual(json, { id: 1 }), `${name}: got ${JSON.stringify(json).slice(0, 200)}`)
                    assert(logs.length === 0, `${name}: logged ${JSON.stringify(logs)}`)
                }
                assert(writes === 2, `${name}: expected one write per call, got ${writes} for 2`)
            }
        })

        await test('a read-only entry over the cap may be called again', async () => {
            for (const { json } of await callBothWays('account_export'))
                assert(
                    /^Result too large .* Narrow the query with filters or pagination\.$/.test(json.error),
                    `Got "${json.error}"`
                )
        })

        await test('a res that cannot be converted fails the call before the handler writes', async () => {
            writes = 0
            for (const { json } of await callBothWays('save_unlisted'))
                assert(
                    isDeepStrictEqual(json, { error: 'Internal server error', status: 500 }),
                    `Got ${JSON.stringify(json)}`
                )
            assert(writes === 0, `The handler ran ${writes} times`)
        })
    } finally {
        server.close()
    }
}

// The official SDK's client, connected to a server for `testEntries`, in attach_all unless told otherwise
async function withMCPClient(
    testEntries: Parameters<typeof defineBridge>[0],
    run: (client: Client) => Promise<void>,
    toolMode: ToolMode = 'attach_all'
): Promise<void> {
    const { server, url } = await startMCPServer({ toolMode }, testEntries)
    const client = new Client({ name: 'test', version: '0.0.0' })

    try {
        await client.connect(new StreamableHTTPClientTransport(new URL(url)))
        await run(client)
    } finally {
        await client.close()
        server.close()
    }
}

// --- Phase 4: one identity on MCP ---

// What the bearer gate leaves on the request once it accepts a token; the SDK hands it to tool
// handlers as ctx.http.authInfo
const SIGNED_IN = {
    token: 'opaque-token',
    clientId: 'client-1',
    scopes: ['mcp'],
    expiresAt: 2_000_000_000,
    resource: new URL('http://127.0.0.1/mcp/work'),
    extra: { subject: 'user-42', via: 'oauth', label: 'work' }
}

const SIGNED_IN_IDENTITY = {
    via: 'oauth',
    subject: 'user-42',
    clientId: 'client-1',
    scopes: ['mcp'],
    expiresAt: 2_000_000_000,
    resource: 'http://127.0.0.1/mcp/work',
    label: 'work'
}

// Every context identity.whoami ran with, newest last
const seenContexts: any[] = []

const identityEntries = {
    'identity.whoami': defineEntry({
        description: 'Who the call runs as',
        args: z.object({ note: z.string().optional() }),
        res: z.object({ ok: z.boolean() }),
        annotations: { readOnlyHint: true },
        handler: async (_args, context: any) => {
            seenContexts.push(context)
            return { ok: true }
        }
    }),
    'identity.guarded': defineEntry({
        description: 'Refused by its middleware',
        res: z.object({ ok: z.boolean() }),
        handler: async () => ({ ok: true })
    })
}

const identityBridge = defineBridge(identityEntries)

// Stands in for the bearer gate: marks every request as signed in
const signIn: express.RequestHandler = (req, _res, next) => {
    ;(req as any).auth = SIGNED_IN
    next()
}

async function runIdentityTests() {
    console.log('\n--- Identity: context.auth on MCP ---\n')

    // Tries to claim another identity, and records what a middleware sees on a tool surface
    createMiddleware('identity.*', async (req, _res, { auth }) => ({
        context: {
            auth: { via: 'static', subject: 'spoofed', scopes: [] },
            authSeenByMiddleware: auth ?? null,
            tenant: req.get('x-tenant') ?? null,
            path: req.path,
            body: req.body
        }
    }))
    createMiddleware('identity.guarded', async (_req, res) => {
        res.status(403).send('Tenant suspended')
        return { next: false }
    })

    const { server, url } = await startMCPServer({ toolMode: 'attach_all' }, identityEntries, signIn)
    const callWhoami = (extraHeaders: Record<string, string> = {}) =>
        mcpPost(
            url,
            {
                jsonrpc: '2.0',
                id: 1,
                method: 'tools/call',
                params: { name: 'identity_whoami', arguments: { note: 'hi' } }
            },
            extraHeaders
        )

    try {
        await test('context.auth is the verified caller on MCP, and middlewares see it', async () => {
            seenContexts.length = 0
            const response = await callWhoami()
            assert(response.body?.result?.isError !== true, `Call failed: ${JSON.stringify(response.body)}`)

            const context = seenContexts.at(-1)
            assert(
                isDeepStrictEqual(context?.auth, SIGNED_IN_IDENTITY),
                `Expected the signed-in identity, got ${JSON.stringify(context?.auth)}`
            )
            assert(
                isDeepStrictEqual(context?.authSeenByMiddleware, SIGNED_IN_IDENTITY),
                `Middleware saw ${JSON.stringify(context?.authSeenByMiddleware)}`
            )
        })

        await test('a middleware cannot overwrite context.auth, nor can the caller context', async () => {
            // The identity.* middleware above returns a spoofed `auth` on every call
            seenContexts.length = 0
            await callWhoami()
            assert(seenContexts.at(-1)?.auth?.subject === 'user-42', 'A middleware overwrote context.auth')

            seenContexts.length = 0
            await handleToolCall(
                identityBridge,
                identityEntries,
                { name: 'identity_whoami', arguments: {} },
                { context: { auth: { via: 'oauth', subject: 'caller-claimed', scopes: [] } } }
            )
            const llmAuth = seenContexts.at(-1)?.auth
            assert(llmAuth === undefined, `The caller context set context.auth: ${JSON.stringify(llmAuth)}`)
        })

        await test("req.get('x-tenant') works in a tool-surface middleware, with path and body set", async () => {
            seenContexts.length = 0
            await callWhoami({ 'x-tenant': 'acme' })
            const context = seenContexts.at(-1)
            assert(context?.tenant === 'acme', `Expected tenant "acme", got ${JSON.stringify(context?.tenant)}`)
            assert(context?.path === 'identity.whoami', `Expected path "identity.whoami", got ${context?.path}`)
            assert(isDeepStrictEqual(context?.body, { note: 'hi' }), `Expected the args as body: ${context?.body}`)

            // An LLM loop that passes only headers gets a stand-in request with the same `get`
            seenContexts.length = 0
            await handleToolCall(
                identityBridge,
                identityEntries,
                { name: 'identity_whoami', arguments: {} },
                { headers: { 'x-tenant': 'globex' } }
            )
            assert(seenContexts.at(-1)?.tenant === 'globex', 'req.get() failed on a headers-only call')
        })

        await test('a 403 from a middleware reaches an MCP client as a tool error with that status and text', async () => {
            const response = await mcpPost(url, {
                jsonrpc: '2.0',
                id: 1,
                method: 'tools/call',
                params: { name: 'identity_guarded', arguments: {} }
            })
            assert(response.body?.result?.isError === true, `Expected a tool error: ${JSON.stringify(response.body)}`)
            const toolError = toolErrorOf(response)
            assert(toolError.error === 'Tenant suspended', `Expected "Tenant suspended", got ${toolError.error}`)
            assert(toolError.status === 403, `Expected status 403, got ${toolError.status}`)
        })
    } finally {
        server.close()
    }

    await test('context.auth is undefined on HTTP, whatever a middleware returns', async () => {
        const { server: bridgeServer, origin } = await startBridgeServer(identityBridge, identityEntries)
        try {
            seenContexts.length = 0
            const response = await fetch(`${origin}/bridge/identity.whoami`, {
                method: 'POST',
                headers: { 'content-type': 'application/json', 'x-tenant': 'acme' },
                body: '{}'
            })
            assert(response.status === 200, `Expected 200, got ${response.status}`)
            const context = seenContexts.at(-1)
            assert(context && context.auth === undefined, `Expected undefined, got ${JSON.stringify(context?.auth)}`)
            assert(context.tenant === 'acme', 'The HTTP middleware lost its own context')
        } finally {
            bridgeServer.close()
        }
    })
}

// --- Phase 5: the 401 gate and account labels ---

// Resource URLs come from publicUrl, never from the request, so the test server's own port
// doesn't matter
const PUBLIC_URL = 'https://mcp.example.test'
const ISSUER = `${PUBLIC_URL}/oauth`
const FAR_FUTURE = 4_000_000_000

const stubToken = (resource: string, overrides: Partial<AuthInfo> = {}): AuthInfo => ({
    token: 'opaque',
    clientId: 'client-1',
    scopes: ['mcp'],
    expiresAt: FAR_FUTURE,
    resource: new URL(resource),
    extra: { subject: 'alice' },
    ...overrides
})

// The access-token lookup phase 6's engine will supply, as a table
const stubTokens: Record<string, AuthInfo> = {
    plain: stubToken(`${PUBLIC_URL}/mcp`),
    work: stubToken(`${PUBLIC_URL}/mcp/work`),
    expired: stubToken(`${PUBLIC_URL}/mcp/work`, { expiresAt: 1_000_000 }),
    unscoped: stubToken(`${PUBLIC_URL}/mcp/work`, { scopes: [] })
}

const stubAuth = (overrides: Partial<MCPAuth> = {}): MCPAuth => ({
    publicUrl: PUBLIC_URL,
    authorizationServer: {
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/auth`,
        token_endpoint: `${ISSUER}/token`,
        response_types_supported: ['code']
    },
    scopes: ['mcp'],
    accountLabels: true,
    verifyAccessToken: async token => {
        if (!Object.hasOwn(stubTokens, token)) throw new OAuthError(OAuthErrorCode.InvalidToken, 'Unknown token')
        return stubTokens[token]
    },
    // hellodb-style API keys travel as a bearer token with their own prefix
    verifyStaticToken: async req =>
        req.headers.authorization === 'Bearer hdb_static' ? { subject: 'service-bot' } : null,
    ...overrides
})

// --- Mounting: what stops startup, and what is worked out once ---

async function runMountTests() {
    console.log('\n--- Mounting the MCP endpoint ---\n')

    const mount = (options: unknown, mountEntries: Parameters<typeof defineBridge>[0] = identityEntries) => {
        const app = express()
        mountMCP(app, defineBridge(mountEntries), mountEntries, options as MCPOptions)
        return app
    }

    const mountErrorOf = (...args: Parameters<typeof mount>): unknown => {
        try {
            mount(...args)
        } catch (error: unknown) {
            return error
        }
        return undefined
    }

    await test('the 4.x call with a path string is refused, not mounted at /mcp', () => {
        for (const options of ['/custom', null]) {
            const error = mountErrorOf(options)
            assert(
                error instanceof Error &&
                    error.message === 'mountMCP: pass { path, toolMode } instead of a path string',
                `${options}: got ${String(error)}`
            )
        }
    })

    await test('a schema that cannot be listed stops startup, and the error names its entry', () => {
        const badSchemas = {
            args: defineEntry({ args: z.object({ size: brokenLazy }), res: z.any(), handler: async () => 1 }),
            res: defineEntry({ res: z.object({ size: brokenLazy }), handler: async () => ({ size: 1 }) })
        }

        for (const [side, entry] of Object.entries(badSchemas)) {
            const error = mountErrorOf({}, { 'report.get': entry })
            assert(error instanceof Error && error.message.includes('"report.get"'), `${side}: got ${String(error)}`)
            assert(error.cause instanceof Error, `${side}: expected the conversion error in cause`)
        }

        // Nothing is listed here, so the entry stays callable
        const hidden = { 'report.get': { ...badSchemas.args, mcp: false } }
        assert(mountErrorOf({}, hidden) === undefined, 'A hidden entry stopped startup')
        assert(
            mountErrorOf({ toolMode: 'on_demand' }, { 'report.get': badSchemas.args }) === undefined,
            'on_demand lists no entry, but startup stopped'
        )
    })

    await test('entries are converted once, at startup', async () => {
        let conversions = 0
        const countedCatch = z.number().catch(() => {
            conversions++
            return 0
        })
        const { server, url } = await startMCPServer(
            { toolMode: 'attach_all' },
            {
                'report.get': defineEntry({
                    args: z.object({ size: countedCatch }),
                    res: z.object({ size: countedCatch }),
                    handler: async () => ({ size: 1 })
                })
            }
        )

        try {
            const listNames = async () => {
                const response = await mcpPost(url, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
                return (response.body?.result?.tools ?? []).map(tool => tool.name).join()
            }

            const atStartup = conversions
            assert(atStartup > 0, 'Expected the entry to be converted at startup')
            assert((await listNames()) === 'report_get', `Listed ${await listNames()}`)
            await callTool(url, 'report_get', { size: 1 })
            assert(conversions === atStartup, `Converted ${conversions - atStartup} more times while serving`)
        } finally {
            server.close()
        }
    })

    await test('a path with a trailing slash serves its account labels', async () => {
        const { server, url } = await startMCPServer({ path: '/mcp/', auth: stubAuth() }, identityEntries)
        try {
            for (const path of ['', '/', '/work']) {
                const response = await postRaw(`${url}${path}`, JSON.stringify(INITIALIZE), { authorization: '' })
                assert(response.status === 401, `/mcp${path}: expected 401, got ${response.status}`)
            }

            const response = await fetch(`${url}/work`, { method: 'POST' })
            const challenge = response.headers.get('www-authenticate') ?? ''
            assert(
                challenge.includes(`resource_metadata="${metadataUrlOf('/mcp/work')}"`),
                `The challenge names the wrong metadata: ${challenge}`
            )
        } finally {
            server.close()
        }
    })

    // Served at the bridge's own path, '<path>/:label' would be every entry's URL
    await test("at createBridge's own path the endpoint has no account labels, and the entries still work", async () => {
        const { server, origin } = await startBridgeServer(identityBridge, identityEntries, {
            path: '/',
            auth: stubAuth()
        })
        try {
            const endpoint = await postRaw(`${origin}/bridge`, JSON.stringify(INITIALIZE))
            assert(endpoint.status === 401, `The endpoint: expected 401, got ${endpoint.status}`)

            const entry = await postRaw(`${origin}/bridge/identity.whoami`, '{}')
            assert(entry.status === 200, `An entry: expected 200, got ${entry.status} ${entry.text}`)

            const metadata = await fetch(`${origin}/.well-known/oauth-protected-resource/bridge`)
            const { resource } = (await metadata.json()) as { resource?: string }
            assert(resource === `${PUBLIC_URL}/bridge`, `Its metadata names ${resource}`)

            const labelled = await fetch(`${origin}/.well-known/oauth-protected-resource/bridge/work`)
            assert(labelled.status === 404, `A label's metadata: expected 404, got ${labelled.status}`)
        } finally {
            server.close()
        }
    })

    // Every entry's URL is then under the endpoint's
    await test("at or above the bridge's path, the endpoint leaves a bad body sent to an entry to HTTP", async () => {
        const mounts: [string | MCPOptions, string][] = [
            [{ path: '/' }, '/bridge'],
            ['/bridge', '/bridge'],
            ['/', '/']
        ]
        for (const [mcp, endpoint] of mounts) {
            const { server, origin } = await startBridgeServer(identityBridge, identityEntries, mcp)
            try {
                const name = JSON.stringify(mcp)
                const cut = await postRaw(`${origin}/bridge/identity.whoami`, '{"rows":')
                assert(
                    cut.status === 400 && cut.text === '{"error":"Can not parse request!"}',
                    `${name}, an entry: got ${cut.status} ${cut.text}`
                )

                const large = await postRaw(`${origin}/bridge/identity.whoami`, `"${'x'.repeat(300_000)}"`)
                assert(
                    large.status === 413 && large.text === '{"error":"Request body too large!"}',
                    `${name}, an entry: got ${large.status} ${large.text}`
                )

                const rpc = await postRaw(`${origin}${endpoint}`, '{"jsonrpc":')
                assert(rpc.status === 400 && rpc.text.includes('-32700'), `${name}: got ${rpc.status} ${rpc.text}`)
            } finally {
                server.close()
            }
        }
    })

    await test('a bad body gets JSON-RPC on an account label, and not on what is under it', async () => {
        const { server, origin } = await startBridgeServer(identityBridge, identityEntries, { auth: stubAuth() })
        try {
            for (const path of ['/bridge/mcp/work', '/bridge/mcp/work/']) {
                const { status, text } = await postRaw(`${origin}${path}`, '{"jsonrpc":')
                assert(status === 400 && text.includes('-32700'), `${path}: got ${status} ${text}`)
            }
            const { status, text } = await postRaw(`${origin}/bridge/mcp/work/more`, '{"jsonrpc":')
            assert(status === 400 && text === '{"error":"Can not parse request!"}', `Under it: got ${status} ${text}`)
        } finally {
            server.close()
        }
    })

    await test('with a trailing slash in its path, the endpoint still answers a bad body in JSON-RPC', async () => {
        const { server, origin } = await startBridgeServer(identityBridge, identityEntries, { path: '/mcp/' })
        try {
            for (const path of ['/bridge/mcp', '/bridge/mcp/']) {
                const { status, text } = await postRaw(`${origin}${path}`, '{"jsonrpc":')
                assert(status === 400, `${path}: expected 400, got ${status}`)
                assert(/"code":-32700/.test(text), `${path}: got ${text.slice(0, 200)}`)
            }
        } finally {
            server.close()
        }
    })
}

async function runOptionTests() {
    console.log('\n--- createBridge options ---\n')

    const toolNames = async (url: string) =>
        (await mcpPost(url, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).body?.result?.tools?.map(t => t.name)

    await test("mcp: '/path' is served there, not under the bridge path", async () => {
        for (const path of ['/agents/mcp', '/agents/mcp/']) {
            const { server, origin } = await startBridgeServer(identityBridge, identityEntries, path)
            try {
                const names = await toolNames(`${origin}/agents/mcp`)
                assert(names?.length === 2, `${path}: listed ${names}`)
                const { status, text } = await postRaw(`${origin}/agents/mcp`, '{"jsonrpc":')
                assert(status === 400 && text.includes('-32700'), `${path}: a bad body got ${status} ${text}`)
                const underBridge = await postRaw(`${origin}/bridge/agents/mcp`, '{}')
                assert(underBridge.status === 404, `${path}: also under the bridge path: ${underBridge.status}`)
            } finally {
                server.close()
            }
        }
    })

    await test("4.x's toolMode option works in every form of mcp, and mcp.toolMode wins over it", async () => {
        const forms: [boolean | string | MCPOptions, string, string][] = [
            [true, '/bridge/mcp', 'tool_search'],
            ['/agents', '/agents', 'tool_search'],
            [{}, '/bridge/mcp', 'tool_search'],
            [{ toolMode: 'attach_all' }, '/bridge/mcp', 'identity_whoami']
        ]
        for (const [mcp, path, expected] of forms) {
            const { server, origin } = await startBridgeServer(identityBridge, identityEntries, mcp, {
                toolMode: 'on_demand'
            })
            try {
                const names = await toolNames(`${origin}${path}`)
                assert(names?.[0] === expected, `${JSON.stringify(mcp)}: listed ${names}`)
            } finally {
                server.close()
            }
        }
    })

    await test("the cors option applies, and keeps the app's exposed headers next to ours", async () => {
        for (const exposedHeaders of [['X-Total', 'X-Page'], 'X-Total,X-Page']) {
            const { server, origin } = await startBridgeServer(identityBridge, identityEntries, true, {
                cors: { origin: 'https://app.example.com', exposedHeaders }
            })
            try {
                const { headers: answered } = await fetch(`${origin}/bridge/health`)
                const allowed = answered.get('access-control-allow-origin')
                assert(allowed === 'https://app.example.com', `Allowed ${allowed}`)
                const exposed = answered.get('access-control-expose-headers')
                assert(exposed === 'X-Total,X-Page,WWW-Authenticate,Mcp-Protocol-Version', `Exposed ${exposed}`)
            } finally {
                server.close()
            }
        }
    })

    await test("an entry whose name starts like the MCP path gets HTTP's answer to a bad body", async () => {
        const { server, origin } = await startBridgeServer(identityBridge, identityEntries, true)
        try {
            const { status, text } = await postRaw(`${origin}/bridge/mcpServers.list`, '{"rows":')
            assert(status === 400 && text === '{"error":"Can not parse request!"}', `Got ${status} ${text}`)
        } finally {
            server.close()
        }
    })

    // The list depends on nothing but the app, yet it is fetched with one caller's credentials
    await test('only the client itself may cache tools/list, and icons reach serverInfo', async () => {
        const icons = [{ src: 'https://app.example.com/icon.png' }]
        const { server, url } = await startMCPServer({ icons }, identityEntries)
        try {
            const listed = await mcpPost(
                url,
                { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: MODERN_ENVELOPE } },
                { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/list' }
            )
            assert(listed.body?.result?.cacheScope === 'private', `Got ${JSON.stringify(listed.body).slice(0, 200)}`)

            const { serverInfo } = (await mcpPost(url, INITIALIZE)).body?.result ?? {}
            assert(isDeepStrictEqual(serverInfo?.icons, icons), `Got ${JSON.stringify(serverInfo)}`)
        } finally {
            server.close()
        }
    })
}

const metadataUrlOf = (resourcePath: string) => `${PUBLIC_URL}/.well-known/oauth-protected-resource${resourcePath}`

async function runResourceServerTests() {
    console.log('\n--- Resource server: 401 gate, labels, metadata ---\n')

    const { server, url } = await startMCPServer({ toolMode: 'attach_all', auth: stubAuth() }, identityEntries)
    const origin = new URL(url).origin
    const listTools = (path: string, authorization: string) =>
        mcpPost(`${origin}${path}`, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { authorization })
    const whoami = async (path: string, authorization: string) => {
        seenContexts.length = 0
        const response = await mcpPost(
            `${origin}${path}`,
            { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'identity_whoami', arguments: {} } },
            { authorization }
        )
        return { response, auth: seenContexts.at(-1)?.auth }
    }

    try {
        await test('no token → 401 naming that URL\'s metadata and scope "mcp", on every method', async () => {
            const requests: [string, Record<string, unknown>, Record<string, string>][] = [
                ['/mcp', INITIALIZE, {}],
                ['/mcp/work', INITIALIZE, {}],
                ['/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, {}],
                [
                    '/mcp/work',
                    { jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: MODERN_ENVELOPE } },
                    { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'server/discover' }
                ]
            ]

            for (const [path, payload, extraHeaders] of requests) {
                const response = await fetch(`${origin}${path}`, {
                    method: 'POST',
                    headers: {
                        'content-type': 'application/json',
                        accept: 'application/json, text/event-stream',
                        ...extraHeaders
                    },
                    body: JSON.stringify(payload)
                })
                const challenge = response.headers.get('www-authenticate') || ''
                assert(response.status === 401, `${path} ${payload.method}: expected 401, got ${response.status}`)
                assert(challenge.startsWith('Bearer '), `${path}: not a Bearer challenge: ${challenge}`)
                assert(
                    challenge.includes(`resource_metadata="${metadataUrlOf(path)}"`),
                    `${path}: challenge names the wrong metadata: ${challenge}`
                )
                assert(challenge.includes('scope="mcp"'), `${path}: challenge has no scope: ${challenge}`)
            }
        })

        await test('a token for /mcp/work works there, and gets 401 on /mcp/personal and on /mcp', async () => {
            const ok = await listTools('/mcp/work', 'Bearer work')
            assert(ok.status === 200, `Expected 200 on /mcp/work, got ${ok.status}`)

            for (const path of ['/mcp/personal', '/mcp']) {
                const refused = await listTools(path, 'Bearer work')
                assert(refused.status === 401, `${path}: expected 401, got ${refused.status}`)
            }

            const plain = await listTools('/mcp', 'Bearer plain')
            assert(plain.status === 200, `A token for /mcp should work there, got ${plain.status}`)
        })

        await test('an expired token → 401, an unknown one → 401', async () => {
            for (const token of ['expired', 'nope']) {
                const response = await listTools('/mcp/work', `Bearer ${token}`)
                assert(response.status === 401, `${token}: expected 401, got ${response.status}`)
            }
        })

        await test('a token without the scope → 403 insufficient_scope', async () => {
            const response = await fetch(`${origin}/mcp/work`, {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    accept: 'application/json, text/event-stream',
                    authorization: 'Bearer unscoped'
                },
                body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
            })
            const challenge = response.headers.get('www-authenticate') || ''
            assert(response.status === 403, `Expected 403, got ${response.status}`)
            assert(challenge.includes('error="insufficient_scope"'), `Challenge: ${challenge}`)
        })

        await test('an OAuth token reaches context.auth with its label', async () => {
            const { auth } = await whoami('/mcp/work', 'Bearer work')
            assert(
                isDeepStrictEqual(auth, {
                    via: 'oauth',
                    subject: 'alice',
                    clientId: 'client-1',
                    scopes: ['mcp'],
                    expiresAt: FAR_FUTURE,
                    resource: `${PUBLIC_URL}/mcp/work`,
                    label: 'work'
                }),
                `Got ${JSON.stringify(auth)}`
            )

            const plain = await whoami('/mcp', 'Bearer plain')
            assert(plain.auth?.label === undefined, `The plain URL has no label, got ${plain.auth?.label}`)
        })

        await test("a static key passes as via 'static', on a label too", async () => {
            for (const [path, label] of [
                ['/mcp', undefined],
                ['/mcp/work', 'work'],
                ['/mcp/personal', 'personal']
            ]) {
                const { response, auth } = await whoami(path as string, 'Bearer hdb_static')
                assert(response.status === 200, `${path}: expected 200, got ${response.status}`)
                assert(
                    isDeepStrictEqual(auth, {
                        via: 'static',
                        subject: 'service-bot',
                        scopes: ['mcp'],
                        ...(label && { label })
                    }),
                    `${path}: got ${JSON.stringify(auth)}`
                )
            }
        })

        await test("each label's metadata names its own resource", async () => {
            for (const path of ['/mcp', '/mcp/work', '/mcp/personal']) {
                const response = await fetch(`${origin}/.well-known/oauth-protected-resource${path}`)
                const document = await response.json()
                assert(response.status === 200, `${path}: expected 200, got ${response.status}`)
                assert(document.resource === `${PUBLIC_URL}${path}`, `${path}: resource is ${document.resource}`)
                assert(
                    isDeepStrictEqual(document.authorization_servers, [ISSUER]),
                    `${path}: authorization_servers ${JSON.stringify(document.authorization_servers)}`
                )
                assert(isDeepStrictEqual(document.scopes_supported, ['mcp']), `${path}: scopes_supported`)
                assert(response.headers.get('access-control-allow-origin') === '*', `${path}: no CORS header`)
            }
        })

        await test('an invalid label → 404, on the endpoint and its metadata', async () => {
            for (const label of ['Work!', 'UPPER', 'a'.repeat(33), 'under_score']) {
                const response = await listTools(`/mcp/${encodeURIComponent(label)}`, 'Bearer hdb_static')
                assert(response.status === 404, `${label}: expected 404, got ${response.status}`)

                const metadata = await fetch(`${origin}/.well-known/oauth-protected-resource/mcp/${label}`)
                assert(metadata.status === 404, `${label} metadata: expected 404, got ${metadata.status}`)
            }
        })
    } finally {
        server.close()
    }

    await test('with accountLabels off, a label URL is not served', async () => {
        const { server: unlabelled, url: unlabelledUrl } = await startMCPServer(
            { auth: stubAuth({ accountLabels: false }) },
            identityEntries
        )
        try {
            const response = await mcpPost(`${unlabelledUrl}/work`, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
            assert(response.status === 404, `Expected 404, got ${response.status}`)
        } finally {
            unlabelled.close()
        }
    })

    await test('without mcp.auth, an unauthenticated initialize still returns 200', async () => {
        const { server: open, url: openUrl } = await startMCPServer({}, identityEntries)
        try {
            const response = await fetch(openUrl, {
                method: 'POST',
                headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
                body: JSON.stringify(INITIALIZE)
            })
            assert(response.status === 200, `Expected 200, got ${response.status}`)
        } finally {
            open.close()
        }
    })

    await test('createBridge serves the metadata at the bridge path, ahead of its own routes', async () => {
        config.logs.request = false
        config.logs.response = false
        const { server: bridgeServer } = createBridge(identityBridge, 0, '/bridge', {
            entries: identityEntries,
            mcp: { auth: stubAuth() }
        })
        if (!bridgeServer.listening) await new Promise<void>(resolve => bridgeServer.once('listening', () => resolve()))
        const address = bridgeServer.address()
        if (!address || typeof address === 'string') throw new Error('Expected an assigned TCP port')
        const bridgeOrigin = `http://127.0.0.1:${address.port}`

        try {
            const refused = await fetch(`${bridgeOrigin}/bridge/mcp/work`, {
                method: 'POST',
                headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
                body: JSON.stringify(INITIALIZE)
            })
            const challenge = refused.headers.get('www-authenticate') || ''
            assert(refused.status === 401, `Expected 401, got ${refused.status}`)
            assert(
                challenge.includes(`resource_metadata="${metadataUrlOf('/bridge/mcp/work')}"`),
                `Challenge: ${challenge}`
            )

            const metadata = await fetch(`${bridgeOrigin}/.well-known/oauth-protected-resource/bridge/mcp/work`)
            const document = await metadata.json()
            assert(document.resource === `${PUBLIC_URL}/bridge/mcp/work`, `resource is ${document.resource}`)
        } finally {
            bridgeServer.close()
        }
    })

    await test('a publicUrl with a path, a query or a hash is refused at startup', () => {
        for (const suffix of ['/api', '/?tenant=1', '/#top']) {
            const app = express()
            let message = ''
            try {
                mountMCP(app, identityBridge, identityEntries, { auth: stubAuth({ publicUrl: PUBLIC_URL + suffix }) })
            } catch (error: unknown) {
                message = (error as Error).message
            }
            assert(message.includes('must be an origin'), `${suffix}: expected a startup error, got "${message}"`)
        }
    })

    await test('a publicUrl that ends in a slash names the same resource as one that does not', async () => {
        const { server, url } = await startMCPServer({ auth: stubAuth({ publicUrl: `${PUBLIC_URL}/` }) })
        try {
            const challenge = (await fetch(url, { method: 'POST' })).headers.get('www-authenticate') || ''
            assert(challenge.includes(`resource_metadata="${metadataUrlOf('/mcp')}"`), `Challenge: ${challenge}`)

            const metadata = await fetch(`${new URL(url).origin}/.well-known/oauth-protected-resource/mcp`)
            const { resource } = (await metadata.json()) as { resource: string }
            assert(resource === `${PUBLIC_URL}/mcp`, `resource is ${resource}`)
        } finally {
            server.close()
        }
    })

    await runGateTests()
}

async function runGateTests() {
    const callWhoami = async (url: string, name: string, args: object, extraHeaders: Record<string, string>) => {
        seenContexts.length = 0
        const params = { name, arguments: args }
        const response = await mcpPost(url, { jsonrpc: '2.0', id: 1, method: 'tools/call', params }, extraHeaders)
        return { response, auth: seenContexts.at(-1)?.auth }
    }

    await test('the Host and Origin checks also guard an endpoint with sign-in, labels included', async () => {
        const { server, url } = await startMCPServer(
            { auth: stubAuth(), allowedHosts: ['127.0.0.1'], allowedOrigins: ['https://app.example.com'] },
            identityEntries
        )
        try {
            for (const path of ['', '/work']) {
                const { status: foreignHost } = await postWithHost(`${url}${path}`, 'attacker.example.com', INITIALIZE)
                assert(foreignHost === 403, `/mcp${path}: a foreign Host got ${foreignHost}`)
                const foreignOrigin = await mcpPost(`${url}${path}`, INITIALIZE, { origin: 'https://evil.example.com' })
                assert(foreignOrigin.status === 403, `/mcp${path}: a foreign Origin got ${foreignOrigin.status}`)
                const ours = await mcpPost(`${url}${path}`, INITIALIZE, { origin: 'https://app.example.com' })
                assert(ours.status === 401, `/mcp${path}: our own Origin got ${ours.status}`)
            }
        } finally {
            server.close()
        }
    })

    // A client answers a 401 by throwing its tokens away, so an outage would sign everyone out
    await test('a token store that is down is a 500 without a challenge, and is logged', async () => {
        const { server, url } = await startMCPServer(
            {
                auth: stubAuth({
                    verifyAccessToken: async () => {
                        throw DRIVER_ERROR
                    }
                })
            },
            identityEntries
        )
        try {
            const { result, logs } = await captureErrors(async () => {
                const response = await fetch(url, { method: 'POST', headers: { authorization: 'Bearer plain' } })
                return { status: response.status, headers: response.headers, text: await response.text() }
            })
            assert(result.status === 500, `Expected 500, got ${result.status}`)
            assert(!result.headers.has('www-authenticate'), 'A challenge on a 500')
            assert(!result.text.includes('postgres'), `The error leaked: ${result.text}`)
            assert(logs.length === 1 && logs[0].includes(DRIVER_ERROR.message), `Logged ${JSON.stringify(logs)}`)

            // A missing or wrong token is the client's everyday answer, not a fault
            const { logs: refusalLogs } = await captureErrors(() => mcpPost(url, INITIALIZE, { authorization: '' }))
            assert(refusalLogs.length === 0, `Logged a plain 401: ${refusalLogs}`)
        } finally {
            server.close()
        }
    })

    await test('context.auth holds only what the gate checked', async () => {
        const staticCallers: Record<string, { subject: string; scopes?: string[] }> = {
            reader: { subject: 'report-bot', scopes: ['read'] },
            nobody: { subject: '' }
        }
        const { server, url } = await startMCPServer(
            {
                auth: stubAuth({
                    // A verifier that passes the token's own claims along
                    verifyAccessToken: async () =>
                        stubToken(`${PUBLIC_URL}/mcp/work`, {
                            extra: { subject: 'alice', via: 'static', label: 'personal' }
                        }),
                    verifyStaticToken: async req => staticCallers[String(req.headers['x-api-key'])] ?? null
                })
            },
            identityEntries
        )
        try {
            const reader = await callWhoami(url, 'identity_whoami', {}, { 'x-api-key': 'reader', authorization: '' })
            assert(
                isDeepStrictEqual(reader.auth, { via: 'static', subject: 'report-bot', scopes: ['read'] }),
                `A key with scopes of its own: ${JSON.stringify(reader.auth)}`
            )

            const nobody = await callWhoami(url, 'identity_whoami', {}, { 'x-api-key': 'nobody', authorization: '' })
            assert(nobody.response.status === 401, `A key that names nobody: ${nobody.response.status}`)

            const { auth } = await callWhoami(`${url}/work`, 'identity_whoami', {}, { authorization: 'Bearer x' })
            assert(auth?.via === 'oauth' && auth.label === 'work', `The token's own claims: ${JSON.stringify(auth)}`)
        } finally {
            server.close()
        }
    })

    await test('tool_use runs the entry as the caller the gate let in', async () => {
        const { server, url } = await startMCPServer({ auth: stubAuth(), toolMode: 'on_demand' }, identityEntries)
        try {
            const { auth } = await callWhoami(
                `${url}/work`,
                'tool_use',
                { name: 'identity_whoami', arguments: {} },
                { authorization: 'Bearer work' }
            )
            assert(auth?.subject === 'alice' && auth.label === 'work', `Ran as ${JSON.stringify(auth)}`)
        } finally {
            server.close()
        }
    })

    await test("a client in a web page can read each resource's metadata, which names the server", async () => {
        for (const [options, expectedName] of [
            [{ name: 'acme', title: 'Acme' }, 'Acme'],
            [{ name: 'acme' }, 'acme'],
            [{}, undefined]
        ] as const) {
            const { server, url } = await startMCPServer({ ...options, auth: stubAuth() }, identityEntries)
            try {
                for (const path of ['/mcp', '/mcp/work']) {
                    const metadataUrl = `${new URL(url).origin}/.well-known/oauth-protected-resource${path}`
                    const preflight = await fetch(metadataUrl, {
                        method: 'OPTIONS',
                        headers: {
                            origin: 'http://localhost:6274',
                            'access-control-request-method': 'GET',
                            'access-control-request-headers': 'mcp-protocol-version'
                        }
                    })
                    assert(
                        preflight.status === 204 &&
                            preflight.headers.get('access-control-allow-origin') === '*' &&
                            preflight.headers.get('access-control-allow-headers') === 'mcp-protocol-version',
                        `${path}: preflight ${preflight.status} ${JSON.stringify([...preflight.headers])}`
                    )

                    const { resource_name: name } = (await (await fetch(metadataUrl)).json()) as {
                        resource_name?: string
                    }
                    assert(name === expectedName, `${path}: resource_name ${name}, expected ${expectedName}`)
                }
            } finally {
                server.close()
            }
        }
    })
}

// --- tool_script, which 5.0 removed ---

// How often the entry a script would call ran
let reportReads = 0

const reportEntries = {
    'report.get': defineEntry({
        description: 'Every row of the report',
        annotations: { readOnlyHint: true },
        res: z.object({ rows: z.array(z.number()) }),
        handler: async () => {
            reportReads++
            // Over `maxToolOutputChars` as JSON, which 4.x told the model to fetch with a script
            return { rows: Array.from({ length: 50_000 }, (_, index) => index) }
        }
    })
}

const SCRIPT_CALL = {
    name: 'tool_script',
    arguments: { code: "return (await callTool('report_get', {})).rows.length" }
}

// `tool_script` ran model-written code on the server's own thread, so one caller who kept sending scripts held
// up every other request. No surface lists it or runs code for it, also in an app that still sets the 4.x
// option that turned it on.
async function runRemovedScriptTests() {
    console.log('\n--- tool_script is gone ---\n')

    const reportBridge = defineBridge(reportEntries)

    // What a 4.x app set to turn the sandbox on
    Object.assign(config, {
        script: {
            enabled: true,
            timeoutMs: 5000,
            memoryBytes: 64 * 1024 * 1024,
            maxToolCalls: 50,
            surfaces: ['llm', 'mcp']
        }
    })

    try {
        await test('no tool list has tool_script, in either mode, on either surface', () => {
            for (const toolMode of TOOL_MODES)
                for (const surface of ['llm', 'mcp'] as const) {
                    const names = getTools(reportEntries, { toolMode, surface, format: 'anthropic' }).map(nameOf)
                    assert(!names.includes('tool_script'), `${toolMode} on ${surface} lists ${names.join(', ')}`)
                }
        })

        await test('an LLM loop is told tool_script is not found, and nothing runs', async () => {
            reportReads = 0
            for (const toolMode of TOOL_MODES) {
                const error = await rejectionOf(() =>
                    handleToolCall(reportBridge, reportEntries, SCRIPT_CALL, { toolMode })
                )
                assert(
                    error instanceof BridgeError &&
                        error.status === 404 &&
                        error.message === 'Tool not found: tool_script',
                    `${toolMode}: got ${error instanceof Error ? error.message : JSON.stringify(error)}`
                )
            }
            assert(reportReads === 0, `The entry ran ${reportReads} times`)
        })

        await test('the MCP server lists no tool_script, refuses a call to it, and runs nothing', async () => {
            reportReads = 0
            for (const toolMode of TOOL_MODES)
                await withMCPClient(
                    reportEntries,
                    async client => {
                        const { tools } = await client.listTools()
                        assert(!tools.some(tool => tool.name === 'tool_script'), `${toolMode} lists tool_script`)

                        const error = await rejectionOf(() => client.callTool(SCRIPT_CALL))
                        assert(
                            error instanceof Error && error.message.includes('Tool not found: tool_script'),
                            `${toolMode}: got ${error instanceof Error ? error.message : JSON.stringify(error)}`
                        )
                    },
                    toolMode
                )
            assert(reportReads === 0, `The entry ran ${reportReads} times`)
        })

        await test('a result over the cap never sends the model to tool_script', async () => {
            const error = await rejectionOf(() =>
                handleToolCall(reportBridge, reportEntries, { name: 'report_get', arguments: {} })
            )
            const message = error instanceof BridgeError ? error.message : String(error)
            assert(message.startsWith('Result too large'), `Got ${message}`)
            assert(!message.includes('tool_script'), `Got ${message}`)
        })

        // While it was a meta-tool, an entry of that name stopped startup
        await test('tool_script is no longer reserved: an entry of that name is listed and runs', async () => {
            const scriptEntries = { 'tool.script': defineEntry({ res: z.string(), handler: async () => 'ran' }) }
            const scriptBridge = defineBridge(scriptEntries)

            const names = getTools(scriptEntries, { format: 'anthropic' }).map(nameOf)
            assert(names.join() === 'tool_script', `LLM lists ${names.join(', ')}`)
            const ran = await handleToolCall(scriptBridge, scriptEntries, { name: 'tool_script', arguments: {} })
            assert(ran === 'ran', `LLM: got ${JSON.stringify(ran)}`)

            await withMCPClient(scriptEntries, async client => {
                const result = await client.callTool({ name: 'tool_script', arguments: {} })
                assert(
                    !result.isError && JSON.stringify(result.content).includes('ran'),
                    `MCP: got ${JSON.stringify(result)}`
                )
            })
        })
    } finally {
        Reflect.deleteProperty(config, 'script')
    }
}

// The name of a tool listed in Anthropic's format
const nameOf = (tool: unknown): unknown =>
    typeof tool === 'object' && tool !== null && 'name' in tool ? tool.name : undefined

// The error a call rejected with, or a failure if it resolved
async function rejectionOf(fn: () => Promise<unknown>): Promise<unknown> {
    try {
        await fn()
    } catch (error: unknown) {
        return error
    }
    throw new Error('Expected a rejection, but the call resolved successfully')
}

// The arguments a handler gets for what a caller sent
function parsedBy(args: z.ZodType, input: Record<string, unknown>): Promise<unknown> {
    const testEntries = { 'args.parse': defineEntry({ args, res: z.any(), handler: async parsed => parsed }) }

    return handleToolCall(defineBridge(testEntries), testEntries, { name: 'args.parse', arguments: input })
}

// One tool from a tools/list response, by name
function listedTool(response: MCPResponse, name: string): ListedTool | undefined {
    return response.body?.result?.tools?.find(tool => tool.name === name)
}

// Runs `fn` with console.error collected instead of printed, one string per call
async function captureErrors<T>(fn: () => Promise<T>): Promise<{ result: T; logs: string[] }> {
    const original = console.error
    const logs: string[] = []
    console.error = (...values: unknown[]) => void logs.push(format(...values))

    try {
        return { result: await fn(), logs }
    } finally {
        console.error = original
    }
}

// Runs a call with the errors that would end the process collected instead, and stops waiting after two
// seconds, since a response that never closes holds up its call for good. A crash or a hang then fails
// one test, where it would stop the whole suite.
async function callWithoutCrash<T>(call: () => Promise<T>): Promise<{ answer?: T; crashes: unknown[] }> {
    const crashes: unknown[] = []
    const collect = (error: unknown) => void crashes.push(error)
    process.on('uncaughtException', collect)

    let timer: NodeJS.Timeout | undefined
    const noAnswer = new Promise<undefined>(resolve => (timer = setTimeout(() => resolve(undefined), 2000)))

    try {
        const answer = await Promise.race([call(), noAnswer])
        // Node throws an 'error' event that nothing listens for on a later tick
        await new Promise(resolve => setImmediate(resolve))
        return { answer, crashes }
    } finally {
        clearTimeout(timer)
        process.off('uncaughtException', collect)
    }
}

// The JSON a tools/call error carries in its text content
function toolErrorOf(response: MCPResponse): { error?: string; status?: number } {
    const text = response.body?.result?.content?.[0]?.text || '{}'
    return JSON.parse(text)
}

// A full createBridge app on an OS-assigned port, with request logs off so test output stays readable
async function startBridgeServer(
    testBridge: ReturnType<typeof defineBridge>,
    testEntries: Parameters<typeof defineBridge>[0],
    mcp?: CreateBridgeOptions['mcp'],
    options: Pick<CreateBridgeOptions, 'toolMode' | 'cors'> = {}
): Promise<{ server: Server; origin: string }> {
    config.logs.request = false
    config.logs.response = false

    const { server } = createBridge(testBridge, 0, '/bridge', { entries: testEntries, mcp, ...options })
    if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()))

    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Expected an assigned TCP port')

    return { server, origin: `http://127.0.0.1:${address.port}` }
}

// Boots a bare express app carrying only the MCP endpoint, on an OS-assigned port so parallel
// test runs never collide.
async function startMCPServer(
    options: MCPOptions = {},
    serverEntries: Parameters<typeof defineBridge>[0] = entries,
    beforeMCP?: express.RequestHandler
) {
    const app = express()
    app.use(express.json())
    if (beforeMCP) app.use(beforeMCP)
    const serverBridge = serverEntries === entries ? bridge : defineBridge(serverEntries)
    mountMCP(app, serverBridge, serverEntries, { path: '/mcp', toolMode: 'on_demand', ...options })

    const { server, origin } = await listen(app)
    return { server, url: `${origin}/mcp` }
}

// A bare express app on an OS-assigned port
async function listen(app: express.Express): Promise<{ server: Server; origin: string }> {
    const server = app.listen(0, '127.0.0.1')
    await new Promise<void>(resolve => server.once('listening', () => resolve()))

    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Expected an assigned TCP port')

    return { server, origin: `http://127.0.0.1:${address.port}` }
}

// Whether this Node's JSON.stringify writes out again what its JSON.parse read. V8 before Node 26 stops
// thousands of levels short.
function canWriteOut(json: string): boolean {
    try {
        JSON.stringify(JSON.parse(json))
        return true
    } catch {
        return false
    }
}

// A POST with the body as given, for bodies that are not valid JSON
async function postRaw(
    url: string,
    body: string | Uint8Array,
    extraHeaders: Record<string, string> = {}
): Promise<{ status: number; text: string }> {
    const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...extraHeaders },
        body
    })

    return { status: response.status, text: await response.text() }
}

const callTool = (url: string, name: string, args: unknown = {}): Promise<MCPResponse> =>
    mcpPost(url, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })

async function mcpPost(
    url: string,
    payload: Record<string, unknown>,
    extraHeaders: Record<string, string> = {}
): Promise<MCPResponse> {
    const response = await fetch(url, {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            // The spec requires both types on POST; the transport answers 406 without them.
            accept: 'application/json, text/event-stream',
            authorization: 'Bearer 1',
            ...extraHeaders
        },
        body: JSON.stringify(payload)
    })

    return {
        status: response.status,
        contentType: response.headers.get('content-type'),
        sessionId: response.headers.get('mcp-session-id'),
        body: parseMCPBody(await response.text())
    }
}

// POSTs with an explicit Host header and resolves with the answer
function postWithHost(
    url: string,
    host: string,
    payload: Record<string, unknown>
): Promise<{ status: number; text: string }> {
    return sendRequest(url, 'POST', JSON.stringify(payload), { host, 'content-type': 'application/json' })
}

// A batch whose Content-Type ends in a no-break space, and the status and body it is answered with. With a
// Buffer body Node writes the head apart, as latin1, so the byte goes out as 0xA0 and not as UTF-8.
async function sendBatchWithNoBreakSpace(url: string, extraHeaders: Record<string, string> = {}): Promise<string> {
    const { status, text } = await sendRequest(url, 'POST', Buffer.from(JSON.stringify(LIST_BATCH)), {
        'content-type': 'application/json\u00a0',
        ...extraHeaders
    })
    return `${status} ${text}`
}

// One tools/list sent as `contentType`, as a client that names the wrong type would, and the status and body
// it is answered with
async function postMessageAs(url: string, contentType: string): Promise<string> {
    const { status, text } = await postRaw(url, JSON.stringify(LIST_BATCH[0]), {
        'content-type': contentType,
        accept: 'application/json, text/event-stream'
    })
    return `${status} ${text}`
}

// Sends `send` to a mountMCP app that runs `beforeMCP` between express.json and the endpoint, and resolves
// with what it resolves with
async function sendToMCPBehind(
    beforeMCP: express.RequestHandler,
    send: (url: string) => Promise<string>
): Promise<string> {
    const { server, url } = await startMCPServer({}, errorEntries, beforeMCP)

    try {
        return await send(url)
    } finally {
        server.close()
    }
}

// What body-parser 1.x does with a body of a type it doesn't read
function leaveEmptyBody(req: express.Request, _res: express.Response, next: express.NextFunction): void {
    req.body ??= {}
    next()
}

// Sends a request the way `fetch` won't, with a Host of its own, a method such as TRACE or a header byte
// `fetch` refuses, and resolves with the answer
function sendRequest(
    url: string,
    method: string,
    body: string | Uint8Array,
    headers: Record<string, string> = {}
): Promise<{ status: number; allow?: string; text: string }> {
    return new Promise((resolve, reject) => {
        const request = httpRequest(
            url,
            {
                method,
                headers: {
                    // A chunked body carries no length
                    ...(!headers['transfer-encoding'] && { 'content-length': Buffer.byteLength(body) }),
                    accept: 'application/json, text/event-stream',
                    ...headers
                }
            },
            response => {
                let text = ''
                response.setEncoding('utf8')
                response.on('data', (chunk: string) => (text += chunk))
                response.on('end', () =>
                    resolve({ status: response.statusCode ?? 0, allow: response.headers.allow, text })
                )
            }
        )
        request.on('error', reject)
        request.end(body)
    })
}

// Sends the start of a body and drops the connection, then waits for the line the server logs once it
// notices, or for a second if it logs nothing. Resolves with the status the server answered before the rest
// of the body, if it did within a second.
async function sendCutOffUpload(url: string, contentType: string): Promise<string | undefined> {
    const { hostname, port, pathname } = new URL(url)
    const socket = connect(Number(port), hostname)
    const head = `POST ${pathname} HTTP/1.1\r\nHost: ${hostname}\r\nContent-Type: ${contentType}\r\n`

    socket.write(`${head}Content-Length: 100000\r\n\r\n0123456789`)
    const status = await firstStatusOn(socket, 1000)

    const logged = nextErrorLog(1000)
    socket.destroy()
    await logged
    return status
}

// The status of the first answer on a raw connection, or undefined if none comes within `waitMs`
function firstStatusOn(socket: Socket, waitMs: number): Promise<string | undefined> {
    return new Promise(resolve => {
        const timer = setTimeout(() => resolve(undefined), waitMs)

        socket.once('data', (chunk: Buffer) => {
            clearTimeout(timer)
            resolve(/^HTTP\/1\.1 (\d{3}) /.exec(chunk.toString('latin1'))?.[1])
        })
    })
}

// Resolves at the next console.error call, or after `waitMs` if there is none
function nextErrorLog(waitMs: number): Promise<void> {
    const original = console.error

    return new Promise(resolve => {
        const done = () => {
            clearTimeout(timer)
            console.error = original
            resolve()
        }
        const timer = setTimeout(done, waitMs)

        console.error = (...values: unknown[]) => {
            original(...values)
            done()
        }
    })
}

// The transport replies over SSE unless JSON-only mode is enabled, so the JSON-RPC payload
// arrives as a `data:` frame rather than a bare body.
function parseMCPBody(raw: string): MCPResponse['body'] {
    const dataLine = raw.split('\n').find(line => line.startsWith('data:'))
    const json = dataLine ? dataLine.slice('data:'.length).trim() : raw.trim()

    try {
        return JSON.parse(json)
    } catch {
        return undefined
    }
}

// Until the last line of main(): a test that never settles would end the process early, with a 0
process.exitCode = 1
main()
