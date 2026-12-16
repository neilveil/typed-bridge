/**
 * Where the sign-in flow keeps its state: registered clients, sign-ins in progress, codes,
 * grants and tokens. Values are plain JSON. Production needs one store shared by every
 * instance; `memoryStore()` only works for a single one.
 */
export type OAuthStore = {
    get: (key: string) => Promise<unknown | null>
    // `ttlSeconds` unset means no expiry
    set: (key: string, value: unknown, ttlSeconds?: number) => Promise<void>
    delete: (key: string) => Promise<void>
    // Atomic: writes only when the key is absent, and returns true only for that first writer
    setIfAbsent: (key: string, value: unknown, ttlSeconds?: number) => Promise<boolean>
}

// Every key typed-bridge writes starts with this
const PREFIX = 'oauth:'

export const storeKeys = {
    model: (model: string, id: string) => `${PREFIX}${model}:${id}`,
    consumed: (model: string, id: string) => `${PREFIX}consumed:${model}:${id}`,
    sessionUid: (uid: string) => `${PREFIX}sessionUid:${uid}`,
    decided: (requestId: string) => `${PREFIX}decided:${requestId}`,
    completion: (requestId: string) => `${PREFIX}completion:${requestId}`,
    completed: (requestId: string) => `${PREFIX}completed:${requestId}`
}

// Expired entries are swept on access, and in full every this many writes
const SWEEP_EVERY = 1000

/**
 * An OAuthStore in this process's memory, for tests and single-instance apps. Everything is
 * lost on restart, and a second instance can't see it.
 */
export function memoryStore(): OAuthStore {
    const entries = new Map<string, { value: unknown; expiresAt?: number }>()
    let writes = 0

    const isLive = (entry: { expiresAt?: number }) => entry.expiresAt === undefined || entry.expiresAt > Date.now()

    const read = (key: string) => {
        const entry = entries.get(key)
        if (!entry) return undefined
        if (isLive(entry)) return entry

        entries.delete(key)
        return undefined
    }

    // Values are copied in and out, as a real store would, so nobody shares a live object
    const write = (key: string, value: unknown, ttlSeconds?: number) => {
        entries.set(key, {
            value: structuredClone(value),
            expiresAt: ttlSeconds ? Date.now() + ttlSeconds * 1000 : undefined
        })

        if (++writes % SWEEP_EVERY === 0) for (const [k, entry] of entries) if (!isLive(entry)) entries.delete(k)
    }

    return {
        get: async key => {
            const entry = read(key)
            return entry ? structuredClone(entry.value) : null
        },
        set: async (key, value, ttlSeconds) => write(key, value, ttlSeconds),
        delete: async key => void entries.delete(key),
        setIfAbsent: async (key, value, ttlSeconds) => {
            if (read(key)) return false

            write(key, value, ttlSeconds)
            return true
        }
    }
}
