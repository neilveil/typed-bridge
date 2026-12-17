// Minimal declarations for the parts of oidc-provider 9.16.1 that typed-bridge uses. The engine
// ships no types. None of these leave src/oauth: the public API is typed-bridge's own.
declare module 'oidc-provider' {
    import { IncomingMessage, ServerResponse } from 'node:http'

    export type AdapterPayload = {
        uid?: string
        exp?: number
        consumed?: unknown
        [key: string]: unknown
    }

    export interface Adapter {
        upsert(id: string, payload: AdapterPayload, expiresIn: number): Promise<void>
        find(id: string): Promise<AdapterPayload | undefined>
        findByUserCode(userCode: string): Promise<AdapterPayload | undefined>
        findByUid(uid: string): Promise<AdapterPayload | undefined>
        consume(id: string): Promise<void>
        destroy(id: string): Promise<void>
        revokeByGrantId(grantId: string): Promise<void>
    }

    // What the client sent, over the engine's defaults. `extraClientMetadata.validator` gets it
    // before the engine validates any types.
    export type ClientMetadata = Record<string, unknown>

    export interface Client {
        clientId: string
        clientName?: string
        // How the client authenticates; 'none' for a public client
        clientAuthMethod: string
        redirectUris: string[]
        grantTypeAllowed(type: string): boolean
    }

    export interface Interaction {
        uid: string
        exp: number
        returnTo: string
        params: Record<string, unknown>
        session?: { uid?: string; accountId?: string }
    }

    export interface AccessToken {
        accountId: string
        clientId: string
        grantId: string
        scope?: string
        exp: number
        aud?: string | string[]
        // The key a DPoP token is bound to
        jkt?: string
    }

    export interface GrantInstance {
        addOIDCScope(scope: string): void
        addResourceScope(resource: string, scope: string): void
        save(ttl?: number): Promise<string>
    }

    export interface GrantModel {
        new (init: { accountId: string; clientId: string }): GrantInstance
        find(id: string): Promise<GrantInstance | undefined>
    }

    export interface InteractionResult {
        login?: { accountId: string }
        consent?: { grantId: string }
        error?: string
        error_description?: string
    }

    // The parts typed-bridge uses of the context the engine passes its configuration callbacks and
    // event listeners
    export type KoaContextWithOIDC = {
        status: number
        // The answer's content type and body, which `renderError` sets
        type: string
        body: unknown
        oidc: {
            // The endpoint's name, such as 'authorization' or 'resume'
            route: string
            params?: { grant_type?: string; redirect_uri?: string; resource?: string | string[]; scope?: string }
            result?: { consent?: { grantId?: string } }
        }
    }

    export default class Provider {
        constructor(issuer: string, configuration: Record<string, unknown>)
        // The request being handled, for code the engine passes no context to, such as the adapter
        static readonly ctx: KoaContextWithOIDC | undefined
        readonly issuer: string
        proxy: boolean
        callback(): (req: IncomingMessage, res: ServerResponse) => void
        urlFor(name: string): string
        on(event: string, listener: (...args: any[]) => void): this
        interactionDetails(req: IncomingMessage, res: ServerResponse): Promise<Interaction>
        interactionFinished(
            req: IncomingMessage,
            res: ServerResponse,
            result: InteractionResult,
            options?: { mergeWithLastSubmission?: boolean }
        ): Promise<void>
        readonly Interaction: { find(uid: string): Promise<Interaction | undefined> }
        readonly Grant: GrantModel
        readonly AccessToken: { name: string; find(token: string): Promise<AccessToken | undefined> }
        readonly Client: { find(id: string): Promise<Client | undefined> }
    }

    type OAuthErrorClass = new (description?: string) => Error

    export const errors: {
        InvalidClient: OAuthErrorClass
        InvalidRequest: OAuthErrorClass
        InvalidGrant: OAuthErrorClass
        InvalidTarget: OAuthErrorClass
        InvalidClientMetadata: OAuthErrorClass
    }
}
