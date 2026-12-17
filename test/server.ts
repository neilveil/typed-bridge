/**
 * A server process for test/http.ts. Signals and a taken port end the process, so they can only
 * be tested from outside it. Not a test on its own.
 *
 * Prints `PORT <n>` once it listens. `APP_ERROR_LISTENER=1` adds the app's own `error` listener.
 */

import { createBridge, defineBridge, defineEntry, onShutdown, z } from '../src'

const entries = {
    'call.hang': defineEntry({ res: z.any(), handler: () => new Promise<never>(() => {}) }),
    // Says when it starts, so a test can tell a call that never reached the server from one cut off
    'call.slow': defineEntry({
        res: z.string(),
        handler: () => {
            console.log('CALL SLOW STARTED')
            return new Promise<string>(resolve => setTimeout(() => resolve('done'), 500))
        }
    })
}

const { server } = createBridge(defineBridge(entries), Number(process.env.PORT ?? 0), '/bridge', { entries, mcp: true })

if (process.env.APP_ERROR_LISTENER)
    server.on('error', error => {
        console.log(`APP LISTENER GOT ${'code' in error ? error.code : error}`)

        // What an app that handles the error itself might do: stay up and retry later
        setInterval(() => {}, 1000)
    })

server.on('listening', () => {
    const address = server.address()
    if (address && typeof address !== 'string') console.log(`PORT ${address.port}`)
})

onShutdown(() => console.log('ON SHUTDOWN RAN'))
