import type { ToolSurface } from '../tools'

// Exported along with the value, so an app that exports `tbConfig` inside something of its own can
// emit declarations for it
export interface config {
    logs: {
        request: boolean
        response: boolean
        error: boolean
        argsOnError: boolean
        contextOnError: boolean
    }
    responseDelay: number
    // Max serialized (JSON) length of a tool result returned over the MCP and LLM tool
    // surfaces. Oversized results are rejected (not truncated) so the model can narrow
    // its query instead of receiving invalid JSON. Defaults to 100_000; set 0 to disable.
    // HTTP is never capped.
    maxToolOutputChars: number
    // The `tool_script` meta-tool: lets a model run a JS snippet in a WASM sandbox that can
    // call bridge tools via `callTool(name, args)`. Tool results inside the script are NOT
    // capped by maxToolOutputChars — only the script's final return value is — so the model
    // can fetch large data, reduce it in the sandbox, and return just the small projection.
    script: {
        // Off by default. When on, the sandbox can call only entries marked
        // `annotations.readOnlyHint`, and every callTool still runs visibility + middleware.
        enabled: boolean
        // Hard wall-clock cap for a single script run (ms), the time its callTools take included.
        // Scripts run on the server's own thread, so one that only computes can hold up every
        // other request for this long.
        timeoutMs: number
        // Max memory a script may take (bytes), on top of the 16 MB every sandbox starts with. It
        // holds about a third of this in fetched data, measured as JSON: 20 MB with the default.
        memoryBytes: number
        // Max `callTool` invocations in a single run. Time and memory bound the sandbox itself;
        // this bounds what it does to the backend, since every call runs the full middleware
        // chain. Over the budget, that call rejects and the script can still return what it has.
        // Set 0 to disable.
        maxToolCalls: number
        // Which AI surfaces expose `tool_script`. Defaults to both. Independent of `toolMode` —
        // the tool is listed in `attach_all` and `on_demand` alike.
        surfaces: ToolSurface[]
    }
}

export const config: config = {
    logs: {
        request: true,
        response: true,
        error: true,
        argsOnError: true,
        contextOnError: true
    },
    responseDelay: 0,
    maxToolOutputChars: 100_000,
    script: {
        enabled: false,
        timeoutMs: 5000,
        memoryBytes: 64 * 1024 * 1024,
        maxToolCalls: 50,
        surfaces: ['llm', 'mcp']
    }
}
