/**
 * Runs the one script it is given, with the default limits, in a process of its own for
 * test/script.ts: what a script costs the server can only be measured from outside it. Not a test on
 * its own.
 *
 * Prints `{ message, elapsedMs, peakMB }`, where `message` is the error the script ended in.
 */

import { defineBridge, handleToolCall, tbConfig } from '../src'

tbConfig.script.enabled = true

const run = async () => {
    const startedAt = Date.now()
    const result = await handleToolCall(
        defineBridge({}),
        {},
        { name: 'tool_script', arguments: { code: process.argv[2] } }
    ).catch((error: unknown) => error)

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
