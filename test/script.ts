/**
 * `tool_script` is not part of 5.0. It ran model-written code on the server's own thread, so one
 * caller who kept sending scripts held up every other request. These tests check that no surface
 * lists it or runs code for it, also in an app that still sets the 4.x option that turned it on.
 *
 * Run: `npm run test:script`
 */

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import express from 'express'
import { once } from 'node:events'
import {
    BridgeError,
    defineBridge,
    defineEntry,
    getTools,
    handleToolCall,
    mountMCP,
    tbConfig,
    TOOL_MODES,
    ToolMode,
    z
} from '../src'

// How often the entry a script would call ran
let reads = 0

const entries = {
    'report.get': defineEntry({
        description: 'Every row of the report',
        annotations: { readOnlyHint: true },
        res: z.object({ rows: z.array(z.number()) }),
        handler: async () => {
            reads++
            // Over `maxToolOutputChars` as JSON, which 4.x told the model to fetch with a script
            return { rows: Array.from({ length: 50_000 }, (_, index) => index) }
        }
    })
}

const bridge = defineBridge(entries)

const SCRIPT_CALL = {
    name: 'tool_script',
    arguments: { code: "return (await callTool('report_get', {})).rows.length" }
}

// What a 4.x app set to turn the sandbox on
Object.assign(tbConfig, {
    script: {
        enabled: true,
        timeoutMs: 5000,
        memoryBytes: 64 * 1024 * 1024,
        maxToolCalls: 50,
        surfaces: ['llm', 'mcp']
    }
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
    tbConfig.logs.error = false

    console.log('\n--- tool_script is gone ---\n')

    await test('no tool list has tool_script, in either mode, on either surface', () => {
        for (const toolMode of TOOL_MODES)
            for (const surface of ['llm', 'mcp'] as const) {
                const names = getTools(entries, { toolMode, surface, format: 'anthropic' }).map(nameOf)
                assert(!names.includes('tool_script'), `${toolMode} on ${surface} lists ${names.join(', ')}`)
            }
    })

    await test('an LLM loop is told tool_script is not found, and nothing runs', async () => {
        reads = 0
        for (const toolMode of TOOL_MODES) {
            const error = await handleToolCall(bridge, entries, SCRIPT_CALL, { toolMode }).catch(error => error)
            assert(
                error instanceof BridgeError && error.status === 404 && error.message === 'Tool not found: tool_script',
                `${toolMode}: got ${error instanceof Error ? error.message : JSON.stringify(error)}`
            )
        }
        assert(reads === 0, `The entry ran ${reads} times`)
    })

    await test('the MCP server lists no tool_script, refuses a call to it, and runs nothing', async () => {
        reads = 0
        for (const toolMode of TOOL_MODES)
            await withMCPClient(toolMode, async client => {
                const { tools } = await client.listTools()
                assert(!tools.some(tool => tool.name === 'tool_script'), `${toolMode} lists tool_script`)

                const error = await client.callTool(SCRIPT_CALL).catch(error => error)
                assert(
                    error instanceof Error && error.message.includes('Tool not found: tool_script'),
                    `${toolMode}: got ${error instanceof Error ? error.message : JSON.stringify(error)}`
                )
            })
        assert(reads === 0, `The entry ran ${reads} times`)
    })

    await test('a result over the cap never sends the model to tool_script', async () => {
        const error: unknown = await handleToolCall(bridge, entries, { name: 'report_get', arguments: {} }).catch(
            (error: unknown) => error
        )
        const message = error instanceof BridgeError ? error.message : String(error)
        assert(message.startsWith('Result too large'), `Got ${message}`)
        assert(!message.includes('tool_script'), `Got ${message}`)
    })

    console.log(`\n--- Results: ${passed} passed, ${failed} failed ---\n`)
    process.exit(failed > 0 ? 1 : 0)
}

// --- Helpers ---

// The name of a tool listed in Anthropic's format
const nameOf = (tool: unknown): unknown =>
    typeof tool === 'object' && tool !== null && 'name' in tool ? tool.name : undefined

// The official MCP client, connected to a server on an OS-assigned port
async function withMCPClient(toolMode: ToolMode, run: (client: Client) => Promise<void>): Promise<void> {
    const app = express()
    app.use(express.json())
    mountMCP(app, bridge, entries, { path: '/mcp', toolMode })

    const server = app.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Expected an assigned TCP port')
    const client = new Client({ name: 'test', version: '0.0.0' })

    try {
        await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`)))
        await run(client)
    } finally {
        await client.close()
        server.close()
    }
}

void main()
