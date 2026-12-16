import chalk from 'chalk'
import os from 'os'
import { inspect } from 'util'

const getLocalIPList = () => {
    const interfaces = os.networkInterfaces()
    const ipList: string[] = []

    Object.values(interfaces).forEach(ifaceArr => {
        ifaceArr?.forEach(iface => {
            if (iface.family === 'IPv4' && !iface.internal) {
                ipList.push(iface.address)
            }
        })
    })

    // Always include localhost for convenience
    if (!ipList.includes('127.0.0.1')) ipList.unshift('localhost')
    else ipList.unshift('localhost')

    return ipList
}

// The largest request body read when the app sets no limit: HTTP, MCP and a script's callTool alike.
// Validating a body full of invalid values takes about 2 GB of memory per MB.
export const DEFAULT_BODY_LIMIT_BYTES = 256 * 1024

const seperator = '\n-x-x-x-x-x-\n'

export const printStartLogs = (port: number) => {
    const ipList = getLocalIPList()

    console.log(seperator)
    console.log(chalk.bgWhite.black('  Typed Bridge  '))
    console.log(seperator)
    console.log(chalk.green(`Server started at: ` + new Date().toISOString() + '\n'))
    ipList.map(ip => console.log(`Server running on: ` + chalk.blueBright(`${`http://${ip}:${port}`}`)))
    console.log(seperator)
}

export const printStopLogs = () => {
    console.log(seperator)
    console.log(chalk.red(`Server stopped at: ` + new Date().toISOString()))
    console.log(seperator)
}

const MAX_LOG_VALUE_CHARS = 10_000

// A call's args or context as one bounded log line. Never throws: it runs while an error is being
// handled, and a throw here would hide that error and break its answer.
export const formatForLog = (value: unknown): string => {
    const text = toLogText(value)
    const hiddenChars = text.length - MAX_LOG_VALUE_CHARS

    return hiddenChars > 0 ? `${text.slice(0, MAX_LOG_VALUE_CHARS)}… ${hiddenChars} more characters` : text
}

const toLogText = (value: unknown): string => {
    // No indentation: it grows with depth, so a small nested body would log megabytes
    try {
        return JSON.stringify(value) ?? String(value)
    } catch {
        // A cycle or a BigInt, such as a socket or an ORM row in the context
    }

    try {
        return inspect(value, { depth: 4, maxArrayLength: 50, maxStringLength: 1000, breakLength: Infinity })
    } catch {
        return '[unprintable value]'
    }
}

// Entry tables are plain objects keyed by caller-supplied names. A bare `record[name]` also
// finds inherited members, so `constructor` or `toString` would resolve to Object.prototype's
// functions and run as if they were entries.
export const getOwn = <T>(record: Readonly<Record<string, T>>, key: string): T | undefined =>
    Object.hasOwn(record, key) ? record[key] : undefined

// Express serves '/mcp' and '/mcp/' alike, so a configured path is kept in one form to compare it with
// a request's and to build others from it
export const trimTrailingSlashes = (path: string): string => path.replace(/\/+$/, '') || '/'

export const getPatternSpecificity = (pattern: string): number => {
    return pattern.split('.').reduce((score, part) => score + (part === '*' ? 1 : 2), 0)
}

export const matchesPattern = (str: string, pattern: string) => {
    // Escape regex special chars except "*"
    const escaped = pattern.replace(/[-\\^$+?.()|[\]{}]/g, '\\$&')
    // Replace "*" with ".*" for wildcard matching
    const regexStr = '^' + escaped.replace(/\*/g, '.*') + '$'
    return new RegExp(regexStr).test(str)
}
