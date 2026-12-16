import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { Application, Request, Response } from 'express'
import Provider, { Client, errors, Interaction } from 'oidc-provider'
import { config } from '../config'
import { BridgeError } from '../error'
import { labelOfResource, MCPResource } from '../mcp/auth'
import { ENGINE_SCOPES, interactionPath, isLoopbackHttp } from './engine'
import { OAuthEntries, oauthEntries } from './entries'
import type { MCPOAuthOptions } from '.'
import { OAuthStore, storeKeys } from './store'

// How long the completion URL `oauth.decide` returns stays usable
const COMPLETION_TTL_SECONDS = 300

export type ConsentSettings = {
    publicUrl: string
    loginUrl: string
    subject: MCPOAuthOptions['subject']
    store: OAuthStore
    scopes: string[]
    resource: () => MCPResource | undefined
}

// What `oauth.decide` leaves for the completion route
type Completion = { subject: string; approve: boolean; nonceHash: string; expiresAt: number }

// Both routes carry the request ID in their URL, and the completion URL the nonce too
const NO_REFERRER = { 'Referrer-Policy': 'no-referrer' }

const NOT_FOUND = 'This sign-in request was not found or has expired. Start again from your app.'

/**
 * The routes that hand a sign-in to the app's own page and take it back. Mounted ahead of the
 * engine, which would otherwise answer every path under '/oauth'.
 */
export function mountConsentRoutes(app: Application, provider: Provider, settings: ConsentSettings): void {
    // Where the engine sends the browser when it needs the user: on to the app's page
    app.get(interactionPath(':uid'), async (req: Request, res: Response) => {
        res.set(NO_REFERRER)

        try {
            const interaction = await provider.Interaction.find(String(req.params.uid))
            if (!interaction) return void sendPage(res, 404, NOT_FOUND)

            const loginUrl = new URL(settings.loginUrl)
            loginUrl.searchParams.set('request', interaction.uid)
            res.redirect(303, loginUrl.href)
        } catch (error: unknown) {
            sendFailure(res, 'sign-in redirect', error)
        }
    })

    // Where the app's page sends the browser after `oauth.decide`. It needs the engine's cookie,
    // which only the browser that started this sign-in has, and the one-time nonce, which only
    // the user who answered got. So a leaked request ID can't finish a sign-in on its own, but it
    // does let another signed-in user answer first: the real user then gets a 409, and opening
    // that person's completion URL would connect the client to that person's account. The login
    // page is on another origin, so nothing here can tell the two users apart. The ID has to
    // stay secret instead, which is why neither route sends a referrer.
    app.get(`${interactionPath(':uid')}/complete`, async (req: Request, res: Response) => {
        res.set({ 'Content-Security-Policy': "frame-ancestors 'none'", ...NO_REFERRER })

        try {
            const uid = String(req.params.uid)
            const interaction = await provider.interactionDetails(req, res)
            if (interaction.uid !== uid) return void sendPage(res, 400, NOT_FOUND)

            const completion = (await settings.store.get(storeKeys.completion(uid))) as Completion | null
            const nonce = typeof req.query.nonce === 'string' ? req.query.nonce : ''
            if (!completion || completion.expiresAt <= Date.now() || !sameNonce(nonce, completion.nonceHash))
                return void sendPage(
                    res,
                    400,
                    'This sign-in link is invalid or has expired. Start again from your app.'
                )

            const first = await settings.store.setIfAbsent(storeKeys.completed(uid), true, COMPLETION_TTL_SECONDS)
            if (!first) return void sendPage(res, 400, 'This sign-in link was already used.')

            if (!completion.approve)
                return await provider.interactionFinished(
                    req,
                    res,
                    { error: 'access_denied', error_description: 'The user denied the request' },
                    { mergeWithLastSubmission: false }
                )

            const grantId = await saveGrant(provider, interaction, completion.subject, settings)
            await provider.interactionFinished(
                req,
                res,
                { login: { accountId: completion.subject }, consent: { grantId } },
                { mergeWithLastSubmission: false }
            )
        } catch (error: unknown) {
            // No engine cookie, or the engine no longer knows the sign-in
            if ((error as { name?: string })?.name === 'SessionNotFound') return void sendPage(res, 400, NOT_FOUND)

            sendFailure(res, 'completion', error)
        }
    })
}

// The handlers behind `oauth.request` and `oauth.decide`
export function consentEntries(provider: Provider, settings: ConsentSettings): OAuthEntries {
    return oauthEntries({
        request: async ({ requestId }) => {
            const interaction = await findInteraction(provider, requestId)
            const params = interaction.params
            const clientId = String(params.client_id ?? '')
            const client = await findClient(provider, clientId)
            const resource = settings.resource()
            const requested = requestedResource(interaction, settings)

            // A CIMD client's ID is the https URL the engine fetched its metadata from, so that
            // host is proven. A DCR client's ID is random, and all it says about itself,
            // `client_uri` included, is its own claim.
            const clientHost = hostOf(clientId)

            return {
                requestId: interaction.uid,
                clientName: client.clientName ?? null,
                clientHost,
                clientVerified: clientHost !== null,
                redirectHost: hostOf(params.redirect_uri),
                redirectScheme: appSchemeOf(params.redirect_uri),
                scopes: grantableScopes(interaction, settings),
                accountLabel: (resource && requested && labelOfResource(resource, requested)) ?? null,
                selectAccount: true,
                localhostRedirect: isLoopbackHttp(params.redirect_uri)
            }
        },

        decide: async ({ requestId, approve }, context) => {
            // Only a signed-in user can answer. A missing `oauth.*` middleware must never make
            // every visitor the same user, so a `subject` that throws refuses too.
            const subject = await Promise.resolve()
                .then(() => settings.subject(context))
                .catch(() => undefined)
            if (typeof subject !== 'string' || !subject) throw new BridgeError('Sign in to answer this request', 401)

            const interaction = await findInteraction(provider, requestId)
            const remaining = Math.max(interaction.exp - Math.floor(Date.now() / 1000), 1)

            const nonce = randomBytes(32).toString('base64url')
            const completion: Completion = {
                subject,
                approve,
                nonceHash: hashNonce(nonce),
                expiresAt: Date.now() + COMPLETION_TTL_SECONDS * 1000
            }

            // One write, so a store that fails here leaves the request unanswered and the user can
            // click again. Kept as long as the request, so nobody can answer it a second time.
            const first = await settings.store.setIfAbsent(storeKeys.completion(interaction.uid), completion, remaining)
            if (!first) throw new BridgeError('This sign-in request was already answered', 409)

            const completeUrl = new URL(`${interactionPath(interaction.uid)}/complete`, settings.publicUrl)
            completeUrl.searchParams.set('nonce', nonce)
            return { redirectTo: completeUrl.href }
        }
    })
}

// Loaded by ID: these entries arrive by fetch from the app's page, without the engine's cookie
async function findInteraction(provider: Provider, requestId: string): Promise<Interaction> {
    const interaction = await provider.Interaction.find(requestId)
    if (!interaction) throw new BridgeError(NOT_FOUND, 404)
    return interaction
}

// A registered client, or one described by the document its ID points at. The engine keeps a copy
// of that document only for a while, so it can be gone before the user answers; the sign-in could
// not finish then either.
async function findClient(provider: Provider, clientId: string): Promise<Client> {
    let client: Client | undefined
    try {
        client = await provider.Client.find(clientId)
    } catch (error: unknown) {
        // The engine's word for a document it can't get or use. Any other error is ours.
        if (!(error instanceof errors.InvalidClient)) throw error
    }

    if (!client)
        throw new BridgeError('The app asking for this sign-in could not be checked. Start again from your app.')
    return client
}

// The grant the user approved: the resource scopes they were asked for, on the one resource
// asked for, plus the engine's own scopes such as offline_access
async function saveGrant(
    provider: Provider,
    interaction: Interaction,
    subject: string,
    settings: ConsentSettings
): Promise<string> {
    const grant = new provider.Grant({ accountId: subject, clientId: String(interaction.params.client_id) })
    const scopes = grantableScopes(interaction, settings)

    const engineScopes = scopes.filter(scope => ENGINE_SCOPES.includes(scope))
    if (engineScopes.length) grant.addOIDCScope(engineScopes.join(' '))

    const resourceScopes = scopes.filter(scope => settings.scopes.includes(scope))
    const resource = requestedResource(interaction, settings)
    if (resource && resourceScopes.length) grant.addResourceScope(resource, resourceScopes.join(' '))

    return grant.save()
}

// The requested scopes an approval grants. Both the page and the grant use this, so the user sees
// exactly what they approve; a scope this server doesn't know is never granted.
const grantableScopes = (interaction: Interaction, settings: ConsentSettings): string[] =>
    String(interaction.params.scope ?? '')
        .split(' ')
        .filter(scope => settings.scopes.includes(scope) || ENGINE_SCOPES.includes(scope))

// The resource the client asked for, or the plain MCP URL the engine defaults to. The engine
// refuses a request that names more than one before it gets here.
function requestedResource(interaction: Interaction, settings: ConsentSettings): string | undefined {
    const requested = [interaction.params.resource].flat()[0]
    return typeof requested === 'string' ? requested : settings.resource()?.url
}

const hostOf = (value: unknown): string | null => {
    const url = typeof value === 'string' ? URL.parse(value) : null
    return url && isWeb(url) ? url.host : null
}

const appSchemeOf = (value: unknown): string | null => {
    const url = typeof value === 'string' ? URL.parse(value) : null
    return url && !isWeb(url) ? url.protocol.slice(0, -1) : null
}

const isWeb = (url: URL) => url.protocol === 'https:' || url.protocol === 'http:'

const hashNonce = (nonce: string) => createHash('sha256').update(nonce).digest('base64url')

function sameNonce(nonce: string, expectedHash: string): boolean {
    const given = Buffer.from(hashNonce(nonce))
    const expected = Buffer.from(expectedHash)
    return given.length === expected.length && timingSafeEqual(given, expected)
}

// An error of ours. The page never shows it: a driver's message can name hosts and credentials.
function sendFailure(res: Response, step: string, error: unknown): void {
    if (config.logs.error) console.error(`OAUTH | ${step} failed ::`, error)
    sendPage(res, 500, 'Sign-in failed. Start again from your app.')
}

// A plain page for the browser, which may be framed by nobody
function sendPage(res: Response, status: number, message: string): void {
    res.status(status).type('text/plain').send(message)
}
