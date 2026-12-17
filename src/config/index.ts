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
    maxToolOutputChars: 100_000
}
