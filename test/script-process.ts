/**
 * Runs the one script it is given in a process of its own for test/script.ts: what a script costs the
 * server can only be measured from outside it. Not a test on its own.
 *
 * Arguments: the code, how many times to run it at once, and `timeoutMs`. Prints
 * `{ message, elapsedMs, peakMB }`, where `message` is the error the last one ended in.
 */

import { defineBridge, handleToolCall, tbConfig } from '../src'

const [, , code, scripts, timeoutMs] = process.argv

tbConfig.script.enabled = true

const runScript = (code: string) =>
    handleToolCall(defineBridge({}), {}, { name: 'tool_script', arguments: { code } }).catch((error: unknown) => error)

const run = async () => {
    // Loads the sandbox, which only the first script of a server waits for
    await runScript('return 1')
    tbConfig.script.timeoutMs = Number(timeoutMs)

    const startedAt = Date.now()
    const results = await Promise.all(
        Array.from({ length: Number(scripts) }, async (_, index) => {
            // As requests on connections of their own: Node accepts one in each turn of its event loop
            for (let turn = 0; turn <= index; turn++) await new Promise(resolve => setImmediate(resolve))
            return runScript(code)
        })
    )
    const result = results.at(-1)

    // Work the script left behind holds up the server as much as the script itself
    await new Promise(resolve => setImmediate(resolve))

    console.log(
        JSON.stringify({
            message: result instanceof Error ? result.message : '',
            elapsedMs: Date.now() - startedAt,
            peakMB: Math.round(process.resourceUsage().maxRSS / 1024)
        })
    )
}

void run()
