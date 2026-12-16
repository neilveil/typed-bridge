// Test-only: lets test:oauth serve Client ID Metadata Documents in process, since a real CIMD
// URL is an https URL on the public internet. Not exported from the package. An mcpOAuth()
// built while no documents are set keeps the engine's own fetcher untouched.

type FetchLike = (url: string | URL, options: RequestInit) => Promise<Response>

let documents: ReadonlyMap<string, unknown> | undefined

// A document is served as JSON. A function is called on every fetch and answers it itself.
export function serveClientMetadataInProcess(served: ReadonlyMap<string, unknown> | undefined): void {
    documents = served
}

// Answers the served URLs itself and hands everything else, with the engine's own options and
// its SSRF-checking dispatcher, to the fetch the engine would have used
export function clientMetadataTestFetch(): FetchLike | undefined {
    const served = documents
    if (!served) return undefined

    return async (url, options) => {
        const document = served.get(String(url))
        if (document === undefined) return globalThis.fetch(url, options)
        if (typeof document === 'function') return document()

        return Response.json(document, { headers: { 'cache-control': 'max-age=60' } })
    }
}
