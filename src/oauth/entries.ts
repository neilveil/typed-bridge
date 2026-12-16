import { z } from 'zod'
import { defineEntry } from '../tools'

// The two built-in entries' shapes, apart from the engine, so no public type names it

const requestArgs = z.object({ requestId: z.string().min(1).max(256) })

const requestDetails = z.object({
    requestId: z.string(),
    // What the client calls itself. Anyone can register any name.
    clientName: z.string().nullable(),
    // The host that publishes the client's metadata document, or null for a client that
    // registered itself
    clientHost: z.string().nullable(),
    // Whether `clientHost` is proven. False means nothing about who the client is was checked.
    clientVerified: z.boolean(),
    // The web host this sign-in goes to once approved, localhost included, or null when it opens
    // an app instead
    redirectHost: z.string().nullable(),
    // The URL scheme of the app it opens, such as 'cursor', or null when it goes to a host
    redirectScheme: z.string().nullable(),
    scopes: z.array(z.string()),
    accountLabel: z.string().nullable(),
    // Offer an account choice, so a second sign-in can pick a different account
    selectAccount: z.literal(true),
    // This sign-in goes to a program on the user's own machine, such as an IDE or a CLI
    localhostRedirect: z.boolean()
})

const decideArgs = z.object({ requestId: z.string().min(1).max(256), approve: z.boolean() })

const decideResult = z.object({ redirectTo: z.string() })

export type OAuthRequestDetails = z.infer<typeof requestDetails>

type EntryHandlers = {
    request: (args: z.infer<typeof requestArgs>) => Promise<OAuthRequestDetails>
    decide: (args: z.infer<typeof decideArgs>, context: any) => Promise<z.infer<typeof decideResult>>
}

/**
 * `oauth.request` and `oauth.decide`, behind the app's login and consent page. Both are
 * `mcp: false, llm: false`, and run the app's own `oauth.*` middleware like any other entry.
 */
export function oauthEntries(handlers: EntryHandlers) {
    return {
        'oauth.request': defineEntry({
            description: 'Describe a pending MCP sign-in, for the consent page',
            args: requestArgs,
            res: requestDetails,
            mcp: false,
            llm: false,
            handler: handlers.request
        }),
        'oauth.decide': defineEntry({
            description: "Record the signed-in user's answer to a pending MCP sign-in",
            args: decideArgs,
            res: decideResult,
            mcp: false,
            llm: false,
            handler: handlers.decide
        })
    }
}

export type OAuthEntries = ReturnType<typeof oauthEntries>
