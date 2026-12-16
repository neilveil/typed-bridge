import { Adapter, AdapterPayload, errors } from 'oidc-provider'
import { OAuthStore, storeKeys } from './store'

const epochNow = () => Math.floor(Date.now() / 1000)

/**
 * The engine's storage adapter, built on an OAuthStore. One instance per model ('Client',
 * 'Grant', 'AccessToken', …).
 */
export function storeAdapter(store: OAuthStore): new (model: string) => Adapter {
    return class OAuthStoreAdapter implements Adapter {
        constructor(private readonly model: string) {}

        async upsert(id: string, payload: AdapterPayload, expiresIn: number): Promise<void> {
            await store.set(storeKeys.model(this.model, id), payload, expiresIn || undefined)

            // Sessions are also looked up by uid; nothing else is
            if (this.model === 'Session' && payload.uid)
                await store.set(storeKeys.sessionUid(payload.uid), id, expiresIn || undefined)
        }

        // A consumed code or refresh token is marked under its own key, so marking it never
        // rewrites the token itself
        async find(id: string): Promise<AdapterPayload | undefined> {
            const payload = (await store.get(storeKeys.model(this.model, id))) as AdapterPayload | null
            if (!payload) return undefined

            const consumed = await store.get(storeKeys.consumed(this.model, id))
            return consumed ? { ...payload, consumed } : payload
        }

        async findByUid(uid: string): Promise<AdapterPayload | undefined> {
            const id = await store.get(storeKeys.sessionUid(uid))
            return typeof id === 'string' ? this.find(id) : undefined
        }

        // The device flow is off, so the engine never asks
        async findByUserCode(): Promise<undefined> {
            return undefined
        }

        // The engine ignores what this returns, so a second consumer is stopped by the throw: two
        // racing requests can't both spend one code or refresh token
        async consume(id: string): Promise<void> {
            const payload = (await store.get(storeKeys.model(this.model, id))) as AdapterPayload | null
            const remaining = typeof payload?.exp === 'number' ? Math.max(payload.exp - epochNow(), 1) : undefined

            const first = await store.setIfAbsent(storeKeys.consumed(this.model, id), epochNow(), remaining)
            if (!first) throw new errors.InvalidGrant('grant already used')
        }

        async destroy(id: string): Promise<void> {
            await store.delete(storeKeys.model(this.model, id))
            await store.delete(storeKeys.consumed(this.model, id))
        }

        // Revoking a grant destroys the Grant itself, and every code, refresh token and access
        // token check looks the Grant up, so nothing else needs deleting. A per-grant list of
        // token IDs would lose entries under concurrent writes.
        async revokeByGrantId(): Promise<void> {}
    }
}
