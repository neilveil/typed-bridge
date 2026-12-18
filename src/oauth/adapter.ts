import { createHash } from 'node:crypto'
import { Adapter, AdapterPayload, errors } from 'oidc-provider'
import { OAuthStore, storeKeys } from './store'

// Spent by one use, and marked as spent rather than deleted. Both are useless without their
// Grant, which the engine looks up on every use, so deleting the Grant is what ends them.
const SINGLE_USE = ['AuthorizationCode', 'RefreshToken']

// The ID of these is the credential itself. The store only ever gets its hash, so reading the
// database, a backup or a log of keys gives nobody a working sign-in.
const CREDENTIALS = ['AccessToken', ...SINGLE_USE]

// How long a spent refresh token still works. A client that sends several calls at once
// refreshes once per call when its token expires, and one whose answer got lost on the way
// tries again with the old token. Neither is theft, so neither may end the sign-in.
const REFRESH_REUSE_SECONDS = 30

// How much longer than its token a mark is kept, so a store with a fast clock can't drop the
// mark first and make the token look unused
const MARK_MARGIN_SECONDS = 60

// Anyone can register a client, and its row is kept for good. The engine allows a client metadata
// document the same size.
const MAX_CLIENT_BYTES = 5120

const epochNow = () => Math.floor(Date.now() / 1000)
const hashOf = (id: string) => createHash('sha256').update(id).digest('base64url')

// No ID the engine hands out holds NUL, and a store can fail on a key that does: Postgres text
// can't hold one. A made-up ID holding it is unknown, not a store fault and a 500.
const holdsNul = (id: string) => id.includes('\0')

/**
 * The engine's storage adapter, built on an OAuthStore. One instance per model ('Client',
 * 'Grant', 'AccessToken', …).
 */
export function storeAdapter(store: OAuthStore): new (model: string) => Adapter {
    return class OAuthStoreAdapter implements Adapter {
        private readonly isSingleUse: boolean
        private readonly isCredential: boolean

        constructor(private readonly model: string) {
            this.isSingleUse = SINGLE_USE.includes(model)
            this.isCredential = CREDENTIALS.includes(model)
        }

        async upsert(id: string, payload: AdapterPayload, expiresIn: number): Promise<void> {
            if (this.model === 'Client' && Buffer.byteLength(JSON.stringify(payload)) > MAX_CLIENT_BYTES)
                throw new errors.InvalidClientMetadata(`client metadata is larger than ${MAX_CLIENT_BYTES} bytes`)

            // Only a Client comes without a TTL. The engine saves a sign-in again with what is left
            // of its life, which is 0 in its last second and below 0 past it, and to a store no TTL
            // means kept for good.
            const ttl = expiresIn === undefined ? undefined : Math.max(expiresIn, 1)

            // `jti` repeats the ID, so a credential's stays out of the value too
            const { jti: _jti, ...withoutId } = payload
            const value = this.isCredential ? withoutId : payload
            await store.set(this.key(id), value, ttl)

            // Sessions are also looked up by uid; nothing else is
            if (this.model === 'Session' && payload.uid) await store.set(storeKeys.sessionUid(payload.uid), id, ttl)
        }

        // A spent code or refresh token is marked under its own key, so marking it never rewrites
        // the token itself. The engine answers a token returned as `consumed` by revoking its Grant.
        async find(id: string): Promise<AdapterPayload | undefined> {
            if (holdsNul(id)) return undefined

            const payload = (await store.get(this.key(id))) as AdapterPayload | null
            if (!payload) return undefined
            if (!this.isCredential) return payload

            const spentAt = this.isSingleUse ? await store.get(this.markKey(id)) : undefined
            const reusable = this.model === 'RefreshToken' && epochNow() - Number(spentAt) <= REFRESH_REUSE_SECONDS

            return { ...payload, jti: id, ...(spentAt && !reusable ? { consumed: spentAt } : undefined) }
        }

        async findByUid(uid: string): Promise<AdapterPayload | undefined> {
            if (holdsNul(uid)) return undefined

            const id = await store.get(storeKeys.sessionUid(uid))
            return typeof id === 'string' ? this.find(id) : undefined
        }

        // The device flow is off, so the engine never asks
        async findByUserCode(): Promise<undefined> {
            return undefined
        }

        // The engine ignores what this returns, so the throw is what stops a second request that
        // read the same code before the first one marked it. A refresh token needs no such stop:
        // the request's own `find` just saw it unused or inside its reuse window.
        async consume(id: string): Promise<void> {
            const payload = (await store.get(this.key(id))) as AdapterPayload | null
            if (!payload?.exp) throw new errors.InvalidGrant('grant has expired')

            const ttl = Math.max(payload.exp - epochNow(), 0) + MARK_MARGIN_SECONDS
            const first = await store.setIfAbsent(this.markKey(id), epochNow(), ttl)
            if (!first && this.model !== 'RefreshToken') throw new errors.InvalidGrant('grant already used')
        }

        // A revocation deletes the token before its Grant. Were the token gone and the Grant not,
        // because the store failed in between, the client could never finish the job by asking
        // again. An access token's own row is what revoking that token alone deletes.
        async destroy(id: string): Promise<void> {
            if (!this.isSingleUse) await store.delete(this.key(id))
        }

        // Revoking a grant destroys the Grant itself, and every code, refresh token and access
        // token check looks the Grant up, so nothing else needs deleting. A per-grant list of
        // token IDs would lose entries under concurrent writes.
        async revokeByGrantId(): Promise<void> {}

        private key(id: string): string {
            return storeKeys.model(this.model, this.isCredential ? hashOf(id) : id)
        }

        private markKey(id: string): string {
            return storeKeys.consumed(this.model, hashOf(id))
        }
    }
}
