<div align="center">

<img src="assets/default.png" alt="Typed Bridge" width="380" />

# Typed Bridge

### Let AI talk to your API. Natively.

[![Downloads](https://img.shields.io/npm/dm/typed-bridge.svg)](https://www.npmjs.com/package/typed-bridge)
[![Version](https://img.shields.io/npm/v/typed-bridge.svg)](https://www.npmjs.com/package/typed-bridge)
[![License](https://img.shields.io/npm/l/typed-bridge.svg)](https://github.com/neilveil/typed-bridge/blob/main/license.txt)

**Write one TypeScript function. Get a typed client, OpenAI & Anthropic tools, and an MCP server — from a single Zod schema.**

</div>

---

## Stop maintaining two backends

Most backends now ship twice. Once for your app — then again for AI: tool schemas, an MCP server, agent integrations, all kept in sync by hand for months.

Typed Bridge kills the duplication. Write a TypeScript function once, describe it with Zod, and instantly get:

- A **fully typed API client** for your frontend — React, Vue, Angular, React Native, anything.
- **OpenAI & Anthropic tools** so your agents can call your backend.
- An **MCP server** for Claude, Codex, Cursor and any other MCP client, with the OAuth sign-in they expect.

And auth is not an afterthought: **agents inherit the exact same auth context and permissions as your users** — an agent can never reach something the signed-in user can't. One function. One schema. Every surface, secured the same way.

> Your backend just became AI-native.

---

## One function, three superpowers

```mermaid
flowchart LR
    A[Your TypeScript functions] --> B[defineBridge]
    B --> C[Typed client for your frontend]
    B --> D[MCP server for AI tools]
    B --> E[LLM tool definitions]
    C --> H[React, Vue, Angular, React Native]
    D --> F[Cursor, Claude, Windsurf]
    E --> G[OpenAI, Anthropic, your agents]
```

You describe a function once with a Zod schema. Typed Bridge derives the client types, the MCP tool schema, and the LLM tool schema from that single source. They can never fall out of sync, because there is only one truth.

### What that unlocks

Point Claude or Cursor at your backend and it works across your real functions, with your real auth:

> **You:** "Email the invoice for order #1234 to the customer."
>
> The agent picks `order_fetch`, `invoice_create`, and `email_send` from your tools and calls them in turn — running as the signed-in user, blocked from anything that user can't touch.

No glue code. No tool schemas written by hand. No second backend. Just your functions.

---

## Quick start

### 1. Install

```bash
npm i typed-bridge
```

### 2. Define your contexts (optional)

Name the shapes your middleware injects, so handlers can declare what they expect. `bridge/context.ts`:

```ts
export type user = { id: number }
export type admin = { id: number; role: 'admin' }
export type guest = { requestedAt: number }
```

### 3. Define an entry

One self-contained object per handler — schema and logic together. `bridge/user/index.ts`:

```ts
import { z, defineEntry } from 'typed-bridge'
import * as context from '../context'

export const fetch = defineEntry({
    description: 'Fetch a user by ID',
    args: z.object({
        id: z.number().min(1).describe('Unique user identifier')
    }),
    res: z.object({
        id: z.number().describe('User ID'),
        name: z.string().describe('Full name'),
        email: z.string().describe('Primary email address')
    }),
    handler: async (args, ctx: context.user) => {
        return db.users.findById(args.id) // `args` is inferred as { id: number }
    }
})
```

`defineEntry` infers the handler's argument type from `args` and checks its return against `res` — no `z.infer<typeof ...>`, no manual `.parse()`, ever.

`.describe()` your `res` fields too, not just `args`. When `res` is an object, MCP clients get it as the tool's `outputSchema`, and in `on_demand` mode the model reads it through `tool_describe`, so those descriptions help the model use the output correctly.

### 4. Register your entries

Map each route name straight to its entry. `bridge/index.ts`:

```ts
import { defineBridge } from 'typed-bridge'
import * as user from './user'

export const entries = {
    'user.fetch': user.fetch
}

export default defineBridge(entries)
```

A clean 1:1 mapping — `user.fetch` → `fetch`. No spreads, no schema copying. (Need to keep a handler off MCP or LLM? Add `mcp: false` / `llm: false` to its entry — covered in [Superpower 2](#choose-what-each-surface-can-touch).)

### 5. Boot the server, AI included

```ts
import { createBridge } from 'typed-bridge'
import bridge, { entries } from './bridge'

createBridge(bridge, 8080, '/bridge', { entries, mcp: true })
```

That is it. You now have a typed HTTP API and an MCP endpoint at `/bridge/mcp`. From one function.

---

## Superpower 1: The typed client

Generate a standalone client file for your frontend:

```bash
typed-bridge gen-typed-bridge-client --src ./src/bridge/index.ts --dest ./bridge.ts
```

Call your backend like it lives in the same file:

```ts
import bridge, { typedBridgeConfig } from './bridge'

typedBridgeConfig.host = 'http://localhost:8080/bridge'

const user = await bridge['user.fetch']({ id: 1 })
```

### Sending headers (auth and more)

Every request sends `typedBridgeConfig.headers`. Set them once after login, or update a single header any time — the change applies to all subsequent calls:

```ts
// Set the full header set (e.g. right after sign-in)
typedBridgeConfig.headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`
}

// Or add / change one header on the fly
typedBridgeConfig.headers['X-Tenant'] = 'acme'

// Clear it on logout
delete typedBridgeConfig.headers['Authorization']
```

These headers are exactly what your `createMiddleware` chain reads on the server — and that same chain runs on HTTP, MCP, and LLM tool calls — so one token drives auth across every surface. You can also tap every response with `typedBridgeConfig.onResponse`:

```ts
typedBridgeConfig.onResponse = res => {
    if (res.status === 401) redirectToLogin()
}
```

Full autocomplete, full type safety, from server to screen. Your frontend never imports Zod and never sees your backend code. It is one generated file you can drop into React, Vue, Angular, React Native, or anything else.

---

## Superpower 2: The MCP server (the headline act)

Flip one flag and your backend becomes a [Model Context Protocol](https://modelcontextprotocol.io) server. AI tools connect to it and call your real functions, with your real validation.

```ts
createBridge(bridge, 8080, '/bridge', { entries, mcp: true })
```

Typed Bridge is a **remote (HTTP) MCP server**, and a **stateless** one: every tool call is a self-contained request with no session handshake, so it scales horizontally and holds no per-client memory. It serves both current protocol versions, `2025-11-25` and `2026-07-28`, on the same endpoint. The trade-off is no server-initiated notifications (progress updates, pushed tool-list changes); for request/response tool calling, nothing is lost.

### Configure the server

Pass an object instead of `true` to name the server and lock it down:

```ts
createBridge(bridge, 8080, '/bridge', {
    entries,
    mcp: {
        name: 'acme',
        version: '1.4.0',
        title: 'Acme',
        instructions: 'Orders, invoices and customers of the signed-in Acme user.',
        allowedHosts: ['api.acme.com'],
        allowedOrigins: ['https://acme.com']
    }
})
```

| Option | Default | What it does |
| --- | --- | --- |
| `path` | `'/mcp'` | Where the endpoint is served, relative to the bridge path |
| `name`, `version` | `'typed-bridge'` and its version | The server name and version clients see |
| `title`, `icons` | unset | A display name and icons, for clients that show them |
| `instructions` | unset | How to use this server, sent to the client when it connects |
| `toolMode` | `'attach_all'` | How tools are listed, see [below](#control-how-many-tools-the-client-sees) |
| `allowedHosts` | unset, no check | This server's own hostnames. A request with any other `Host` gets a 403 |
| `allowedOrigins` | unset, no check | Origins allowed to call from a browser. A request from any other `Origin` gets a 403; a request with no `Origin` passes |
| `auth` | unset, open | Require a sign-in, see [Sign-in with OAuth](#sign-in-with-oauth) |

Set `allowedHosts` and `allowedOrigins` in production: they stop a web page from reaching your server through a browser or DNS rebinding. `mcp: '/custom/mcp'` still mounts the endpoint at that exact path, and `mcp` without `entries` throws at startup. To add the endpoint to an Express app of your own, call `mountMCP(app, bridge, entries, { path: '/mcp', ... })` with the same options.

### Tool names, titles and hints

Each entry becomes a tool named after its key, with dots turned into underscores: `user.fetch` is the tool `user_fetch`. Some model APIs reject dots in tool names, so the same name is used on MCP and in `getTools`. HTTP routes and middleware patterns keep the dots, and `handleToolCall` accepts either form. Two keys that map to one name (`user.fetch` and `user_fetch`) throw at startup.

Give an entry a `title` and `annotations`. Clients show the title, and use the hints to decide which calls need the user's approval:

```ts
export const list = defineEntry({
    title: 'List orders',
    description: 'List the orders of the signed-in user, newest first',
    annotations: { readOnlyHint: true },
    args: z.object({ limit: z.number().min(1).max(100) }),
    res: z.object({ orders: z.array(z.object({ id: z.number(), total: z.number() })) }),
    handler: async (args, ctx: context.user) => ({ orders: await db.orders.list(ctx.id, args.limit) })
})
```

| Hint | Means |
| --- | --- |
| `readOnlyHint` | The tool changes nothing. Only these entries are callable from [`tool_script`](#tool_script--run-code-across-tools-in-one-step) |
| `destructiveHint` | A write may delete or overwrite data |
| `idempotentHint` | Repeating a call with the same arguments has no further effect |
| `openWorldHint` | The tool reaches outside your app, such as the web or a third-party API |

Set `readOnlyHint` only on entries that change nothing: a client may run them without asking the user.

When `res` is a `z.object`, the tool gets it as its `outputSchema`, and the handler's result is parsed with `res` before it goes out. Keys you didn't declare are stripped, so they never reach the client. A result that doesn't match `res` is logged and returned as the tool error "Result did not match the declared schema". HTTP responses are not parsed.

### Auth that actually works

Your `createMiddleware` chain runs on MCP tool calls automatically: the same pattern-matched middleware that guards HTTP, with no separate config. On a tool call a middleware gets the HTTP request the call came in on, with `req.path` set to the entry name and `req.body` to the tool's arguments, so one middleware serves both:

```ts
createMiddleware('user.*', async (req, res) => {
    const user = await verifyToken(req.get('authorization'))
    if (!user) {
        res.status(401).send('Unauthorized')
        return { next: false }
    }
    return { context: { userId: user.id, role: user.role } }
})
```

The resolved context lands in every handler as the second argument, the same for a browser request and an agent's tool call: one security model for humans and AI. When a middleware blocks a tool call, the model gets its message and status as JSON (`{ "error": "Unauthorized", "status": 401 }`), so it knows why it was denied.

Without `mcp.auth` the endpoint is open, and your middleware reads whatever header the client sends. Most clients can send a fixed header:

```json
{
    "mcpServers": {
        "acme": {
            "url": "https://api.acme.com/bridge/mcp",
            "headers": { "Authorization": "Bearer your-api-key" }
        }
    }
}
```

### Sign-in with OAuth

MCP clients such as Claude Code, Codex, claude.ai and Antigravity expect a remote server to offer an OAuth sign-in: the user adds the URL, clicks Authorize, signs in on your site, and the client gets a token. `typed-bridge/oauth` hosts that whole flow. The sign-in page is yours, so users sign in exactly as they do in your app, and every tool call then runs as that user.

Install the OAuth engine next to Typed Bridge. It's an optional peer dependency, needed only by `typed-bridge/oauth`:

```bash
npm i oidc-provider@9.16.1
```

**1. Create the sign-in flow.** `bridge/oauth.ts`:

```ts
import { mcpOAuth } from 'typed-bridge/oauth'
import { pool } from '../db'
import { postgresStore } from './oauth-store'

export const oauth = mcpOAuth({
    publicUrl: 'https://api.acme.com', // the origin this server is reached at
    secret: process.env.OAUTH_SECRET ?? '', // 32+ characters, the same on every instance
    loginUrl: 'https://acme.com/connect', // your sign-in and consent page
    subject: context => context.userId, // the user ID your oauth.* middleware resolved, as a string
    store: postgresStore(pool)
})
```

**2. Add its entries to the bridge.** They are `oauth.request` and `oauth.decide`, called by your sign-in page. Both stay off MCP and LLM tools. `bridge/index.ts`:

```ts
import { defineBridge } from 'typed-bridge'
import { oauth } from './oauth'
import * as user from './user'

export const entries = {
    'user.fetch': user.fetch,
    ...oauth.entries
}

export default defineBridge(entries)
```

**3. Map the caller in middleware, and turn it on.** `server.ts`:

```ts
import { createBridge, createMiddleware } from 'typed-bridge'
import bridge, { entries } from './bridge'
import { oauth } from './bridge/oauth'

// The sign-in page calls oauth.request and oauth.decide with your app's own session.
// Don't block here: oauth.decide refuses with a 401 when `subject` returns no user.
createMiddleware('oauth.*', async req => {
    const session = await sessions.find(req.get('authorization'))
    return { context: { userId: session?.userId } }
})

// On MCP the user comes from the verified token, on HTTP from your session as before
createMiddleware('user.*', async (req, res, { auth }) => {
    const userId = auth?.subject ?? (await sessions.find(req.get('authorization')))?.userId
    if (!userId) {
        res.status(401).send('Unauthorized')
        return { next: false }
    }
    return { context: { userId } }
})

createBridge(bridge, 8080, '/bridge', { entries, mcp: { auth: oauth } })
```

**4. Build the sign-in page** at `loginUrl`. The client opens it in the browser with `?request=<id>`. It signs the user in, shows what is asking for access, and sends the answer, using the generated client:

```ts
import bridge, { typedBridgeConfig } from './bridge'

typedBridgeConfig.host = 'https://api.acme.com/bridge'

const requestId = new URLSearchParams(location.search).get('request') ?? ''

// Sign in as your app always does, with an account chooser (such as Google's
// prompt=select_account), so a second connection can pick a different account
typedBridgeConfig.headers.Authorization = `Bearer ${await signIn({ selectAccount: true })}`

const request = await bridge['oauth.request']({ requestId })

// Any client can register any name, so never show the name alone
const clientName = request.clientName ?? 'An unnamed app'

const approve = await askUser({
    client: `${clientName} (${request.clientVerified ? request.clientHost : 'unverified'})`,
    // Where the sign-in goes once approved
    sendsTo: request.redirectHost ?? 'an app on this device',
    // True when the client only ever sends sign-ins to this computer, as an IDE or a CLI does.
    // Say so: any local app can ask.
    localAppOnly: request.localhostRedirect,
    scopes: request.scopes,
    account: request.accountLabel
})

const { redirectTo } = await bridge['oauth.decide']({ requestId, approve })
location.assign(redirectTo)
```

**Show who is asking, and what was checked.** `clientName` is the client's own claim. `clientHost` is the host that publishes the client's details, and it's proven: `clientVerified` is `true` only then. A client that registered itself (DCR) has `clientHost: null` and `clientVerified: false`, so mark its name as unverified. Always show `redirectHost`, because that is where the sign-in really goes. `localhost` or `127.0.0.1` there means an app on this computer, and `null` means an app with its own URL scheme.

Open `redirectTo` with a full-page navigation, never `fetch`. It lands on Typed Bridge, which checks a cookie it set in this browser when the sign-in started. Each request can be answered once.

**Keep the request ID private.** The sign-in page must not leak `request`: don't log the page's URL, and don't load third-party scripts that can read it. Anyone signed in to your app who gets the ID can answer the request before the real user does.

**5. Give it a store.** Registered clients, pending sign-ins, codes and tokens live in a store you provide, so every instance of your app sees the same state. A store is four functions:

```ts
type OAuthStore = {
    get: (key: string) => Promise<unknown | null>
    set: (key: string, value: unknown, ttlSeconds?: number) => Promise<void>
    delete: (key: string) => Promise<void>
    setIfAbsent: (key: string, value: unknown, ttlSeconds?: number) => Promise<boolean>
}
```

A key past its TTL must read as absent. `setIfAbsent` must be atomic and return `true` only for the first writer: it is what stops two racing requests from both using one code or refresh token. `memoryStore()` from `typed-bridge/oauth` works for tests and a single instance, and loses everything on restart.

With Postgres, one table holds it all:

```sql
create table oauth_store (key text primary key, value jsonb not null, expires_at timestamptz);
```

`bridge/oauth-store.ts`:

```ts
import { Pool } from 'pg'
import { OAuthStore } from 'typed-bridge/oauth'

const expiry = (ttlSeconds?: number) => (ttlSeconds ? new Date(Date.now() + ttlSeconds * 1000) : null)

export const postgresStore = (pool: Pool): OAuthStore => ({
    async get(key) {
        const { rows } = await pool.query(
            'select value from oauth_store where key = $1 and (expires_at is null or expires_at > now())',
            [key]
        )
        return rows[0]?.value ?? null
    },
    async set(key, value, ttlSeconds) {
        await pool.query(
            `insert into oauth_store (key, value, expires_at) values ($1, $2, $3)
             on conflict (key) do update set value = excluded.value, expires_at = excluded.expires_at`,
            [key, JSON.stringify(value), expiry(ttlSeconds)]
        )
    },
    async delete(key) {
        await pool.query('delete from oauth_store where key = $1', [key])
    },
    async setIfAbsent(key, value, ttlSeconds) {
        // An expired row counts as absent, so clear it first
        await pool.query('delete from oauth_store where key = $1 and expires_at <= now()', [key])
        const { rowCount } = await pool.query(
            'insert into oauth_store (key, value, expires_at) values ($1, $2, $3) on conflict (key) do nothing',
            [key, JSON.stringify(value), expiry(ttlSeconds)]
        )
        return rowCount === 1
    }
})
```

Clear expired rows now and then: `delete from oauth_store where expires_at <= now()`.

With MongoDB, store `{ _id: key, value, expiresAt }` and let the unique `_id` decide who wrote first. A TTL index (`{ expiresAt: 1 }, { expireAfterSeconds: 0 }`) removes old documents, but it runs only once a minute, so `get` must still check `expiresAt`:

<!-- fragment -->
```ts
async setIfAbsent(key, value, ttlSeconds) {
    await oauthStore.deleteOne({ _id: key, expiresAt: { $lte: new Date() } })
    try {
        await oauthStore.insertOne({ _id: key, value, expiresAt: expiry(ttlSeconds) })
        return true
    } catch (error) {
        if ((error as { code?: number }).code === 11000) return false // duplicate key: another writer was first
        throw error
    }
}
```

With Redis, `SET NX` is atomic and expires keys on its own:

<!-- fragment -->
```ts
async setIfAbsent(key, value, ttlSeconds) {
    const options = ttlSeconds ? { NX: true, EX: ttlSeconds } : { NX: true }
    return (await redis.set(key, JSON.stringify(value), options)) === 'OK'
}
```

**Options**

| Option | Default | What it does |
| --- | --- | --- |
| `publicUrl` | required | The origin this server is reached at, such as `https://api.acme.com`. Must be https, except on localhost |
| `secret` | required | At least 32 characters, the same on every instance. Signs the sign-in cookies |
| `loginUrl` | required | Your sign-in and consent page. Gets `?request=<id>` |
| `subject` | required | Maps your `oauth.*` middleware context to a stable user ID. Return nothing when nobody is signed in |
| `store` | required | Where sign-in state lives, see above |
| `scopes` | `['mcp']` | The scopes an MCP token carries |
| `accessTokenTtl` | `3600` (1 hour) | Seconds an access token lives. Clients refresh it on their own |
| `refreshTokenTtl` | 90 days | Seconds one sign-in lasts, see below |
| `dcr` | `true` | Dynamic Client Registration: a client registers itself. Some clients support only this |
| `cimd` | `true` | Client ID Metadata Documents: a client's ID is an https URL that describes it |
| `accountLabels` | `true` | Serve labelled URLs, see [Connect two accounts](#connect-two-accounts) |
| `trustProxy` | `false` | Set behind a proxy that terminates TLS, so the engine reads `X-Forwarded-Proto`. Only when the proxy sets that header itself |
| `verifyStaticToken` | unset | Lets existing API keys in, see [below](#keep-api-keys-working) |
| `jwks` | one key per instance | Signing keys. Only ID tokens use them, and MCP clients don't ask for those |

**How long a sign-in lasts.** A sign-in lasts `refreshTokenTtl`, counted from when the user authorized. Clients refresh their access token on their own, and refresh tokens rotate on every use, but refreshing doesn't extend the sign-in. Once it ends, the client asks the user to authorize again.

`mcpOAuth` serves the engine under `/oauth`, plus the discovery documents under `/.well-known/`, so keep `/oauth` free for it.

### Keep API keys working

`verifyStaticToken` runs before the token check on every MCP request. Return the user for a key you recognize, or `null` to fall through to OAuth, and pass the function to `mcpOAuth({ verifyStaticToken })`:

```ts
import { Request } from 'typed-bridge'

export const verifyStaticToken = async (req: Request) => {
    const key = req.get('authorization')?.replace(/^Bearer /, '')
    const owner = key?.startsWith('acme_') ? await apiKeys.findOwner(key) : null
    return owner ? { subject: owner.userId } : null
}
```

Clients and scripts that send a fixed header keep working, on any URL. The call runs with `context.auth.via` set to `'static'`, and the scopes you return (default: `scopes`).

### Who is calling: `context.auth`

On MCP, the verified caller reaches every middleware as the third argument (`{ auth }`, as in step 3 above) and every handler as `context.auth`:

```ts
type AuthIdentity = {
    via: 'oauth' | 'static'
    subject: string // the user ID: `subject` at sign-in, or what verifyStaticToken returned
    clientId?: string // the MCP client the user authorized (OAuth only)
    scopes: string[]
    expiresAt?: number // when the access token expires, in seconds since the epoch (OAuth only)
    resource?: string // the MCP URL the token was issued for (OAuth only)
    label?: string // the account label in the URL, if any
}
```

Typed Bridge writes `context.auth` after your middleware chain runs, so neither a middleware nor a caller can set it. It is `undefined` on HTTP routes, which keep their own auth. An OAuth token is issued for the MCP URL only.

### Connect a client

With `mcp.auth` set, a client needs only the URL. It finds the sign-in on its own, opens your sign-in page in the browser, and refreshes the token as needed.

| Client | Add the server | Sign in |
| --- | --- | --- |
| Claude Code | `claude mcp add --transport http acme https://api.acme.com/bridge/mcp` | In Claude Code, run `/mcp`, pick `acme`, choose **Authenticate** |
| Codex | `codex mcp add acme --url https://api.acme.com/bridge/mcp` | Starts by itself when Codex detects the sign-in; otherwise run `codex mcp login acme` |
| claude.ai | **Customize → Connectors**, then **Add → Add custom connector**, and paste the URL. Keep the detected OAuth sign-in | Click **Connect**. On Team and Enterprise plans an owner adds the connector under **Organization settings → Connectors**, then each member connects |
| Antigravity | In the agent panel, **… → MCP Servers → Manage MCP Servers → View raw config**, and add the entry below | Antigravity runs the sign-in itself |

Codex can also take the server in `~/.codex/config.toml`:

```toml
[mcp_servers.acme]
url = "https://api.acme.com/bridge/mcp"
```

Antigravity's raw config:

```json
{
    "mcpServers": {
        "acme": { "serverUrl": "https://api.acme.com/bridge/mcp" }
    }
}
```

claude.ai connects from Anthropic's servers, not from your browser, so the URL must be reachable from the public internet over https.

### Connect two accounts

A user with a work and a personal account can connect both to one client. Every MCP URL also answers at `<url>/<label>`, and each label is a separate connection with its own sign-in:

```bash
claude mcp add --transport http acme-work https://api.acme.com/bridge/mcp/work
claude mcp add --transport http acme-personal https://api.acme.com/bridge/mcp/personal
```

Authorize each one and pick a different account on your sign-in page; `oauth.request` returns the label as `accountLabel`, so the page can show it. A label is 1 to 32 lowercase letters, digits or dashes, and only names the connection: any user can use any label. A token issued for one label is refused on another label and on the plain URL.

Labels need a client that sends the MCP URL as the `resource` when it asks for a token (RFC 8707). The MCP spec requires this. A client that leaves it out gets a token for the plain URL, which a labelled URL refuses, so use the plain URL with that client.

Add a read-only "who am I" entry, so an agent can tell which account each connection is on:

```ts
export const whoami = defineEntry({
    title: 'Who am I',
    description: 'The account this connection is signed in as',
    annotations: { readOnlyHint: true },
    res: z.object({ email: z.string(), label: z.string().nullable() }),
    handler: async (_args, ctx: { userId: string; auth?: AuthIdentity }) => ({
        email: (await db.users.findById(ctx.userId)).email,
        label: ctx.auth?.label ?? null
    })
})
```

### Control how many tools the client sees

`toolMode` decides how the server lists tools. The default, `attach_all`, lists every exposed entry as its own tool, with its title, hints and schemas. For a large API behind one connection, list three discovery tools instead:

```ts
createBridge(bridge, 8080, '/bridge', { entries, mcp: { toolMode: 'on_demand' } })
```

In `on_demand` the server lists just `tool_search`, `tool_describe`, and `tool_use`, and the client discovers the rest as it needs them. Entries stay callable by their own names too. In `attach_all` the discovery tools are refused, since every entry is already listed. The same two modes power direct LLM tool calling, see [Superpower 3](#superpower-3-llm-tool-calling).

`toolMode` controls **what's listed**, not what's reachable. The hard boundary is the `mcp` / `llm` visibility flags: a hidden entry is never listed, discoverable, or callable.

[`tool_script`](#tool_script--run-code-across-tools-in-one-step) is listed in both modes once you turn it on with `tbConfig.script.enabled`. It isn't a discovery tool: it's the way past `maxToolOutputChars`, which applies in both modes alike.

### Choose what each surface can touch

MCP and LLM tools are independent surfaces. Every entry is exposed to both by default, and two flags — set right on the entry via `defineEntry` — hide a handler from either one while it stays fully callable over HTTP:

- `mcp: false` keeps a handler off the MCP server.
- `llm: false` keeps it out of `getTools` and tool search.

<!-- fragment -->
```ts
// Your LLM app can call it, external MCP clients cannot
export const remove = defineEntry({
    description: 'Remove a user',
    args: z.object({ id: z.number().min(1) }),
    res: z.object({ ok: z.boolean() }),
    mcp: false,
    handler: async (args, ctx: context.admin) => { ... }
})

// HTTP and MCP only, never an LLM tool
export const sync = defineEntry({
    description: 'Sync admin records',
    args: z.object({}),
    res: z.object({ synced: z.number() }),
    llm: false,
    handler: async (args, ctx: context.admin) => { ... }
})
```

Each flag governs its surface in **both modes** — under `attach_all` and `on_demand` alike, a hidden entry is neither attached directly nor discoverable through `tool_search`, and it is rejected if called by name. A model cannot reach it even by guessing.

---

## Superpower 3: LLM tool calling

Skip MCP and talk to models directly. Typed Bridge speaks OpenAI, Anthropic, and raw JSON Schema — and one option decides **how** your tools reach the model.

### Two modes, set with `toolMode`

- **`attach_all`** (default) — every eligible entry is attached as its own tool.
- **`on_demand`** — the model gets three discovery meta-tools and finds the rest as it needs them.

[`tool_script`](#tool_script--run-code-across-tools-in-one-step) is added to whichever list you build once you turn it on with `tbConfig.script.enabled`.

You choose per call, right where you build the tool list. No global state:

```ts
import { getTools, handleToolCall } from 'typed-bridge'

// Build the tool list (openai | anthropic | json-schema). Omit toolMode to use the default, attach_all.
const tools = getTools(entries, { format: 'openai' })

// Execute whatever the model called. Pass the incoming request so your middleware chain
// (auth, context) runs here too.
const result = await handleToolCall(bridge, entries, toolCall, { req })
```

`handleToolCall` dispatches on the tool name, and runs only what the mode lists: in `attach_all` it refuses the discovery tools. A loop that uses `on_demand` passes it to both calls, `getTools(entries, { toolMode: 'on_demand', format })` and `handleToolCall(bridge, entries, toolCall, { req, toolMode: 'on_demand' })`. A single process can run one assistant in each mode.

Your `createMiddleware` chain runs on these tool calls just like it does on HTTP and MCP. An LLM loop is your own code, so you pass the request in: `req` gives middleware the real request, with `req.path` set to the entry name and `req.body` to the tool's arguments, and `headers` alone works when you have no request. The middleware-derived context is merged on top of any `context` you also pass. A failed call throws a `BridgeError` with the message and status your middleware or handler chose; anything else becomes `Internal server error` and is logged. Send the message back to the model as the tool result.

### `attach_all` — every tool, up front (default)

```ts
const tools = getTools(entries, { format: 'openai' })
// → one tool per entry: user_fetch, product_create, ... plus tool_script when it is on
// Pass `tools` straight into openai.chat.completions.create()
```

Best when the model should see all your endpoints at once.

### `on_demand` — three tools, discovered as needed

When an API has more endpoints than a model should see at once, give it three tools instead of two hundred:

```ts
const tools = getTools(entries, { toolMode: 'on_demand', format: 'openai' })
// → tool_search, tool_describe, tool_use

// The model discovers, inspects, then calls:
// 1. tool_search({ query: "user" })       → [{ name: "user_fetch", description: "..." }, ...]
// 2. tool_describe({ name: "user_fetch" }) → { name, description, args, response }
// 3. tool_use({ name: "user_fetch", arguments: { id: 1 } }) → { id: 1, name: "Alice" }
```

The model calls `tool_search` to discover what exists (names and descriptions only), `tool_describe` to get the full schema for the tool it needs, then `tool_use` to run it. Your token bill stays flat as your API grows.

> Two functions cover every case: `getTools` to build the tool list and `handleToolCall` to run whatever the model picks — in either mode.

### `tool_script` — run code across tools in one step

A meta-tool, off by default, that lets the model write a small JavaScript snippet that runs server-side in a WASM sandbox and calls your **read-only** tools via `await callTool(name, args)`:

<!-- fragment -->
```ts
// The model emits:
tool_script({
    code: `
        const events = await callTool('analytics_events', {})
        const purchases = events.filter(e => e.type === 'purchase')
        return { total: events.length, purchases: purchases.length }
    `
})
```

Why it matters: tool results fetched **inside** the script are not size-limited, so the model can pull a large dataset, reduce it in the sandbox, and return only the small projection it actually needs. Just the returned value counts against `maxToolOutputChars` — the raw data never enters the context window. This turns a query that would fail with _"Result too large"_ into a one-shot aggregate.

It stays inside the same boundaries as every other tool call: each `callTool` runs your middleware/auth chain, as the same caller, and respects `mcp` / `llm` visibility. It can only call entries marked `annotations: { readOnlyHint: true }`, so a script can read and aggregate but never write. The sandbox has no access to `fs`, `net`, `process`, or host globals — its only capability is `callTool`. Runaway scripts are stopped by a wall-clock timeout, a memory cap, and a per-run limit on how many tools one script may call.

Turn it on and configure it via `tbConfig.script`:

```ts
tbConfig.script.enabled = true // off by default; true lists tool_script
tbConfig.script.timeoutMs = 5000 // hard wall-clock cap per run
tbConfig.script.memoryBytes = 64 * 1024 * 1024 // sandbox memory ceiling
tbConfig.script.maxToolCalls = 50 // callTool invocations per run; 0 disables the limit
tbConfig.script.surfaces = ['llm', 'mcp'] // which surfaces expose it
```

`maxToolCalls` bounds what a script does to your backend, since every `callTool` runs the full middleware chain. Crossing it rejects that one call rather than killing the run, so a script can catch the error and return what it already gathered.

> Requires the `quickjs-emscripten` dependency (installed automatically). It's loaded lazily on the first script run, so it adds no startup cost.

---

## Why Typed Bridge

You could wire all of this by hand. Here is what you skip.

### vs hand-rolled REST + Express

|                     | **Typed Bridge**                          | **Hand-rolled REST**                          |
| ------------------- | ----------------------------------------- | --------------------------------------------- |
| Endpoints           | Plain functions, auto-routed              | Routes, controllers, and handlers wired by hand |
| Request validation  | Built in with Zod, automatic              | Added and maintained per route                |
| Client + types      | One generated file, always in sync        | Hand-written fetch calls and types, or none   |
| AI tooling          | MCP and LLM tools included                 | Build the whole AI layer yourself             |

### vs writing AI tools by hand

|                          | **Typed Bridge**                          | **DIY tool calling**                         |
| ------------------------ | ----------------------------------------- | -------------------------------------------- |
| Tool schemas             | Derived from your Zod types               | Hand written and kept in sync manually       |
| MCP server               | One flag                                  | A separate service to build and maintain     |
| Validation               | Shared with your API                      | Re-implemented for the AI path               |
| Drift between code and AI | Impossible, single source                | Constant, two sources                        |

### vs tRPC

|                        | **Typed Bridge**                              | **tRPC**                            |
| ---------------------- | --------------------------------------------- | ----------------------------------- |
| Setup                  | Plain functions, generate a client, done      | Routers, procedures, adapters       |
| Monorepo required      | No, the client is a standalone file           | Practically yes for type inference  |
| Frontend framework     | Any                                           | React first, adapters for others    |
| AI tooling             | Built in (MCP and LLM)                         | Not included                        |

tRPC has a deeper React/inference ecosystem and richer client features. Reach for Typed Bridge when you also want AI surfaces and a framework-agnostic, standalone client.

### vs GraphQL

|                    | **Typed Bridge**                          | **GraphQL**                                  |
| ------------------ | ----------------------------------------- | -------------------------------------------- |
| Setup              | Define functions, generate client         | Schema, resolvers, codegen                   |
| Type safety        | Automatic from signatures                 | Requires a codegen toolchain                 |
| Learning curve     | Minimal, plain TypeScript                 | SDL, resolvers, fragments, queries           |
| AI tooling         | Built in                                  | Roll your own                                |

GraphQL is unmatched when clients need to shape their own queries across a complex graph. Typed Bridge is the simpler choice when you want typed RPC plus native AI access, not a query language.

---

## Middleware when you need it

Pattern based middleware runs before handlers and can inject context. The **same chain runs on all three surfaces** — HTTP requests, MCP tool calls, and LLM tool calls — matched by entry name (e.g. `user.fetch` matches `user.*`). On a tool call a middleware gets the HTTP request the call came in on (or the one an LLM loop passes in), with `req.path` set to the entry name and `req.body` to the tool's arguments. Over HTTP a middleware blocks by writing to `res`; on a tool call, `res.status(code).send(msg)` becomes the tool error `{ "error": msg, "status": code }`, so the model learns why. Other writes to `res` on a tool call, such as cookies and headers, do nothing:

```ts
import { createMiddleware } from 'typed-bridge'

createMiddleware('user.*', async (req, res) => {
    if (!req.headers.authorization) {
        res.status(401).send('Unauthorized')
        return { next: false }
    }
    return { context: { id: 1 } } // shape matches `context.user` from bridge/context.ts
})
```

A middleware returns one of:

- `{ context }` — merge these values into the context and continue.
- `{ next: false }` — stop here. Send a response first (`res.status(...).send(...)`); without one the caller gets a 403. The handler never runs.
- nothing — continue with no context change.

The third argument is `{ auth }`, the verified MCP caller, see [Who is calling](#who-is-calling-contextauth).

### Middlewares stack, broad to specific

Every middleware whose pattern matches the route runs, ordered from least to most specific (a literal segment counts as more specific than `*`). Each one's context is merged on top of the previous, so the handler receives the combined result:

```ts
createMiddleware('*', async () => {
    return { context: { requestedAt: Date.now() } } // runs first, for every route
})

createMiddleware('user.*', async (req, res) => {
    const token = req.headers.authorization
    if (!token?.startsWith('Bearer ')) {
        res.status(401).send('Unauthorized')
        return { next: false }
    }
    return { context: { userId: Number(token.split(' ')[1]) } }
})

createMiddleware('user.remove', async (req, res) => {
    if (req.headers['x-admin'] !== 'true') {
        res.status(403).send('Admin access required')
        return { next: false }
    }
    return { context: { isAdmin: true } }
})
```

A call to `user.remove` runs all three in order — `*` → `user.*` → `user.remove` — and the handler's `ctx` is the merged `{ requestedAt, userId, isAdmin }`. A call to `user.fetch` runs only the first two and gets `{ requestedAt, userId }`. If any middleware returns `{ next: false }`, the chain stops immediately and the rest never run.

### Reusing logic across middlewares

The pattern stacking above is automatic. When you instead want one middleware to *build on* another's logic, extract a plain function and call it — full control over order and short-circuiting:

```ts
const auth = async (req: Request, res: Response) => {
    const user = verifyToken(req.headers['x-auth-token'] || '')
    if (!user) {
        res.status(401).send('Unauthorized')
        return { next: false as const }
    }
    return { next: true as const, context: user }
}

createMiddleware('admin.*', async (req, res) => {
    const authRes = await auth(req, res)
    if (authRes.next === false) return authRes // 401 already sent

    if (!authRes.context.role.includes('admin')) {
        res.status(403).send('Forbidden')
        return { next: false }
    }

    return authRes // passes the authenticated user through as context
})
```

---

## Configuration

```ts
import { tbConfig } from 'typed-bridge'

tbConfig.logs.request = true
tbConfig.logs.response = true
tbConfig.logs.error = true
tbConfig.logs.argsOnError = true // Include handler args in error logs
tbConfig.logs.contextOnError = true // Include resolved context in error logs
tbConfig.responseDelay = 0 // Artificial delay in ms for testing loading states
tbConfig.maxToolOutputChars = 100_000 // Cap MCP/LLM tool results (chars of JSON); default 100_000, set 0 to disable
tbConfig.script.enabled = false // Expose the tool_script sandbox meta-tool (default false)
tbConfig.script.timeoutMs = 5000 // Per-run wall-clock cap for tool_script
tbConfig.script.memoryBytes = 64 * 1024 * 1024 // tool_script sandbox memory ceiling
tbConfig.script.surfaces = ['llm', 'mcp'] // Surfaces that expose tool_script
```

> Tool exposure (`attach_all` vs `on_demand`) is **not** global — you pass `toolMode` to `getTools` and `handleToolCall` for your own loop, and as `mcp.toolMode` for the MCP server.

`createBridge` also takes `bodyLimit`, the largest request body on HTTP and MCP (default `'4mb'`; a larger body gets a 413), and `cors`, passed to [`cors()`](https://github.com/expressjs/cors) (`WWW-Authenticate` and `Mcp-Protocol-Version` are always exposed). It returns the underlying Express `app` and `server`, so you can add routes, serve static files, or attach any Express middleware.

### Guarding tool output size

The same function can serve a data-heavy response over HTTP and as an AI tool. A frontend handles a large payload fine, but feeding it to a model wastes tokens or overflows the context window. So by default Typed Bridge caps tool results at **100,000 characters** on the **MCP and LLM tool surfaces only** (HTTP is never limited). Oversized results are **rejected, not truncated** — the caller gets an error telling it to narrow the query, so the model never receives invalid JSON:

```ts
tbConfig.maxToolOutputChars = 250_000 // raise it
tbConfig.maxToolOutputChars = 0       // or disable the cap entirely
```

The error names the recourse that actually exists for that call, rather than assuming one:

| Situation | What the model is told |
| --- | --- |
| `tool_script` is on for this surface and the entry is read-only | Retry with `tool_script` — fetch it in the sandbox, return only the reduced value |
| Otherwise, the entry declares `args` | Narrow the query with filters or pagination |
| Otherwise, the entry declares no `args` | This tool cannot be narrowed — ask the operator to raise the cap (or to enable `tool_script`, for a read-only entry) |
| The oversized value is a `tool_script` return | Reduce it further inside the script |

[`tool_script`](#tool_script--run-code-across-tools-in-one-step) is the general way through: it fetches the data in the sandbox (uncapped), reduces it, and returns only the aggregate, so the cap protects the context window without blocking the work. It is off by default and calls only read-only entries, so turn it on with `tbConfig.script.enabled` and mark data-heavy entries `readOnlyHint: true`.

That leaves one dead end, by design: an entry with **no narrowing arguments** that `tool_script` can't reach, because the script is off on that surface or the entry isn't read-only. Typed Bridge cannot invent a filter your handler never defined, so it says so plainly and points at the operator instead of sending the model round the loop again. Give data-heavy entries that `tool_script` can't reach a way to be narrowed.

---

## Adding a new route

1. Define the entry with `defineEntry` in `bridge/<module>/index.ts` (description, args, res, handler, plus `title`, `annotations` and any `mcp`/`llm` flags).
2. Register it in `bridge/index.ts` with a direct mapping: `export const entries = { 'module.action': module.action }` then `export default defineBridge(entries)`.
3. Add middleware if needed and import it in your server entry.
4. Regenerate the client.

---

## Migrating from 4.x

5.0 moves to MCP SDK v2 and adds the [OAuth sign-in](#sign-in-with-oauth). These changes can break a 4.x app:

| Change in 5.0 | What to do |
| --- | --- |
| **`mountMCP` takes an options object.** `mountMCP(app, bridge, entries, path, toolMode)` is now `mountMCP(app, bridge, entries, { path, toolMode })` | Move the arguments into the object |
| **`toolMode` defaults to `attach_all`**, on MCP and in `getTools`. `handleToolCall` takes a `toolMode` option too, default `attach_all`, and refuses `tool_search`, `tool_describe` and `tool_use` in that mode | Set `mcp: { toolMode: 'on_demand' }` to keep the 4.x MCP list. A loop that uses `on_demand` passes it to both `getTools` and `handleToolCall`. The top-level `toolMode` option of `createBridge` still works |
| **`tool_script` is off by default**, and calls only entries marked `annotations: { readOnlyHint: true }` | Set `tbConfig.script.enabled = true`, and mark the entries scripts should read |
| **Tool names use underscores** on MCP and LLM tools: `user.fetch` is `user_fetch` | Update prompts, allowlists and evals that name tools. HTTP routes and middleware patterns keep the dots, and `handleToolCall` and `callTool` accept both forms |
| **Error text is filtered** on every surface. A `BridgeError` and a validation failure keep their text and status. Anything else, including an error that only carries a `status` property, becomes `Internal server error` with a 500 and is logged in full. Validation errors list every issue as `path: message`, joined with `; ` | Throw `BridgeError` (or `notFound`, `forbidden`, `badRequest`) for any message a caller should see |
| **MCP tool errors carry the status**: `{ "error": "...", "status": 401 }`, was `{ "error": "..." }` | Update anything that parses them |
| **MCP results are parsed with `res`** when it is a `z.object`. Undeclared keys are stripped, and a result that doesn't match becomes a tool error | Make `res` match what the handler returns |
| **CORS** always exposes `WWW-Authenticate` and `Mcp-Protocol-Version`, and `createBridge` takes a `cors` option for `cors()` | Nothing; headers you add to `exposedHeaders` are kept |
| **The body limit is 4 MB** on HTTP and MCP, was 100 KB | Set `bodyLimit` to keep a lower one |
| **`mcp` without `entries` throws** at startup, instead of mounting nothing | Pass `entries` |
| **`context.auth` is reserved.** Typed Bridge writes it after the middleware chain, so a value a middleware puts there is replaced, with `undefined` on HTTP | Rename your own `auth` context key |
| **Middleware on tool calls gets the real request**, with `req.path` set to the entry name and `req.body` to the arguments. It was a stand-in with headers only | Check code that relied on an empty body on tool calls |
| **A middleware that blocks without responding** gets a 403 (`Access denied`) on HTTP. In 4.x the request hung | Nothing |
| **Node 22.12 or later** is required | Upgrade Node |
| **No deep imports.** The package has an `exports` map, so `typed-bridge/dist/...` no longer resolves | Import from `typed-bridge` and `typed-bridge/oauth` |

---

## Upgrading from v3

v4 unifies the LLM and MCP tool paths behind two functions and a single `toolMode` option. The MCP server itself is unchanged — `mcp: true` still mounts `/bridge/mcp` — but `toolMode` now defaults to `on_demand`.

| v3                                                  | v4                                                            |
| --------------------------------------------------- | ------------------------------------------------------------ |
| `toolsFormat` option / `GET /bridge/tools` endpoint | Build the list in code: `getTools(entries, { toolMode, format })` |
| `toLLMTools(entries, { format })`                   | `getTools(entries, { toolMode: 'attach_all', format })`      |
| `getMetaTools({ format })`                          | `getTools(entries, { toolMode: 'on_demand', format })`       |
| `handleMetaToolCall(...)` / direct `toolUse(...)`   | `handleToolCall(bridge, entries, toolCall, { context, surface })` |
| `{ handler, ...types.fetch }` + separate `types.ts` | One `defineEntry({ ... })` object, mapped 1:1 in `entries`   |

`handleToolCall` is mode-agnostic: it dispatches on the tool name, so the same loop runs whether you chose `attach_all` or `on_demand`.

---

## Developer

Built and maintained by [neilveil](https://github.com/neilveil). If Typed Bridge saves you a codebase, drop a star.
