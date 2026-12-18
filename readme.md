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

Typed Bridge needs Node 22.12 or later.

```bash
npm i typed-bridge
npm i -D @types/express
```

`@types/express` gives your middleware's `req` and `res` their types. Without it they are silently `any`.

The samples import your own files without an extension, as tsx and bundlers allow. To type-check them, set `"module": "esnext"` and `"moduleResolution": "bundler"` in `tsconfig.json`. To compile with `tsc` and run with `node` instead, use `"module": "nodenext"`, set `"type": "module"` in `package.json`, and write full paths such as `'./bridge/index.js'`.

### 2. Define your contexts (optional)

Name the shapes your middleware injects, so handlers can declare what they expect. `bridge/context.ts`:

```ts
export type user = { userId: string }
export type admin = { userId: string; role: 'admin' }
export type guest = { requestedAt: number }
```

### 3. Define an entry

One self-contained object per handler — schema and logic together. `bridge/user/index.ts`:

```ts
import { z, defineEntry, notFound } from 'typed-bridge'
import { db } from '../../db' // your own data access
import * as context from '../context'

export const fetch = defineEntry({
    description: 'Fetch a user by ID',
    args: z.object({
        id: z.string().min(1).describe('Unique user identifier')
    }),
    res: z.object({
        id: z.string().describe('User ID'),
        name: z.string().describe('Full name'),
        email: z.string().describe('Primary email address')
    }),
    handler: async (args, ctx: context.user) => {
        const user = await db.users.findById(args.id) // `args` is inferred as { id: string }
        if (!user) throw notFound('No such user')
        return { id: user.id, name: user.name, email: user.email }
    }
})
```

`defineEntry` infers the handler's argument type from `args` and checks its return type against `res` — no `z.infer<typeof ...>`, no manual `.parse()`, ever.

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

`server.ts`, next to the `bridge` folder:

```ts
import { createBridge } from 'typed-bridge'
import bridge, { entries } from './bridge'

createBridge(bridge, 8080, '/bridge', { entries, mcp: true })
```

Start it with `npx tsx server.ts`. That is it. You now have a typed HTTP API and an MCP endpoint at `/bridge/mcp`. From one function. Both are open to anyone until you add [auth](#auth-that-actually-works).

---

## Superpower 1: The typed client

Generate a standalone client file for your frontend. Run it from the folder that holds `server.ts`:

```bash
npx typed-bridge gen-typed-bridge-client --src ./bridge/index.ts --dest ../web/src/bridge.ts
```

Point `--dest` at your frontend's source. A `bridge.ts` next to the server's `bridge` folder takes that folder's place in `import ... from './bridge'`, which breaks `server.ts`.

In your frontend, call your backend like it lives in the same file:

```ts
import bridge, { typedBridgeConfig } from './bridge'

typedBridgeConfig.host = 'http://localhost:8080/bridge'

const user = await bridge['user.fetch']({ id: 'u_1' })
```

Results travel as JSON. `null` and `false` arrive as they are, and a handler that returns nothing gives `{}`. A `Date` arrives as an ISO string although the client's type says `Date`, so declare it in `res` as `z.iso.datetime()` and return `date.toISOString()`. A refused or failed call throws an `Error` whose message is the response body, see [Errors](#errors).

The client's argument types are the values your handler receives. With a `.transform()`, a codec or `z.stringbool()` in `args`, the client asks for the converted value and the server refuses it, so convert inside the handler instead. The client also requires fields that have a `.default()`, so pass them. A `z.date()` argument works: pass a `Date`. Inside a plain `z.union` the server refuses it, so use `z.discriminatedUnion` there, see [What a tool returns](#what-a-tool-returns).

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

Typed Bridge is a **remote (HTTP) MCP server**, and a **stateless** one: every tool call is a self-contained request with no session handshake, so it scales horizontally and holds no per-client memory. It serves both current protocol versions, `2025-11-25` and `2026-07-28`, on the same endpoint. The trade-off is no server-initiated notifications (progress updates, pushed tool-list changes). A call that runs long gets a keepalive every 15 seconds, so clients and proxies that give up after 60 silent seconds keep waiting. Clients still cap a call: Claude Code stops waiting after 5 minutes without progress (raise it with the server's `timeout` in ms, or `CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT`), and Codex after `tool_timeout_sec` (300 s in current versions). The call still finishes on your server, but the model is told it failed. For work that can take longer, start a job and give it a status tool.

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
| `allowedHosts` | unset, no check | This server's own hostnames. A request with any other `Host` gets a 403, so a proxy in front must pass the original one on |
| `allowedOrigins` | unset, no check | Origins allowed to call from a browser, compared by hostname; `'vscode-webview://*'` allows a whole scheme. A request from any other `Origin` gets a 403; a request with no `Origin` passes |
| `auth` | unset, open | Require a sign-in, see [Sign-in with OAuth](#sign-in-with-oauth) |

Set `allowedHosts` and `allowedOrigins` in production: they stop a web page from reaching your server through a browser or DNS rebinding. `mcp: '/custom/mcp'` still mounts the endpoint at that exact path, and `mcp` without `entries` throws at startup. With `attach_all`, so does an entry whose schema can't be listed, and the error names it.

To add the endpoint to an Express app of your own, call `mountMCP(app, bridge, entries, { path: '/mcp', ... })` with the same options. It reads bodies up to 256 KB; put `express.json({ limit })` ahead of it to allow more. With `auth`, see [In an Express app of your own](#in-an-express-app-of-your-own).

### Tool names, titles and hints

Each entry becomes a tool named after its key, with every character other than `a-z`, `A-Z`, `0-9`, `_` and `-` turned into an underscore: `user.fetch` is the tool `user_fetch`, and `order:fetch` is `order_fetch`. Model APIs refuse any other character in a tool name, so the same name is used on MCP and in `getTools`. They also limit its length: OpenAI to 64 characters, Anthropic to 128. HTTP routes and middleware patterns keep the key as it is, and `handleToolCall` accepts either form. Over HTTP, a key must use only characters a URL keeps as they are (ASCII letters, digits, `.`, `_`, `-` and `:`). Any other key, such as one with `á` or a space, gets a 404 there, so keep it for MCP and LLM. Two keys that map to one name (`user.fetch` and `user_fetch`, or `order:fetch` and `order.fetch`) throw at startup, and so does a name that belongs to a built-in tool (`tool_search`, `tool_describe`, `tool_use`). An entry hidden from both MCP and LLM may use any name.

Give an entry a `title` and `annotations`. Clients show the title, and use the hints to decide which calls need the user's approval:

```ts
export const list = defineEntry({
    title: 'List orders',
    description: 'List the orders of the signed-in user, newest first',
    annotations: { readOnlyHint: true },
    args: z.object({ limit: z.number().min(1).max(100) }),
    res: z.object({ orders: z.array(z.object({ id: z.number(), total: z.number() })) }),
    handler: async (args, ctx: context.user) => ({ orders: await db.orders.list(ctx.userId, args.limit) })
})
```

| Hint | Means |
| --- | --- |
| `readOnlyHint` | The tool changes nothing |
| `destructiveHint` | A write may delete or overwrite data |
| `idempotentHint` | Repeating a call with the same arguments has no further effect |
| `openWorldHint` | The tool reaches outside your app, such as the web or a third-party API |

Set `readOnlyHint` on every entry that changes nothing, and only on those: a client may run them without asking the user. An entry without it is treated as a write, so when its result can't be returned, the model is told that the call completed and must not be retried.

### What a tool returns

When `res` is a `z.object`, the tool gets it as its `outputSchema`, and the handler's result is parsed with `res` before it goes out over MCP, on a direct call and through `tool_use` alike. Keys you didn't declare are stripped, so they never reach the client. A result that doesn't match `res` is logged and returned as the tool error "Result did not match the declared schema". Parsing also applies what `res` does to a value: `.default()` and `.catch()` fill one in, and `.overwrite()` changes one, as `.trim()` and `.toLowerCase()` do. HTTP and LLM calls skip that, so return finished values and make such changes in the handler.

Everything else goes out as the handler returned it, undeclared keys included, so return only what the caller may see:

- **Other shapes on MCP.** A `res` that is an array, a union, nullable or optional, or that holds a transform, a pipe or a codec, has no `outputSchema` and is not parsed.
- **HTTP responses and LLM tool calls.** They are never parsed with `res`.

`outputSchema` leaves out rules that clients check differently from Zod, such as patterns, string formats, `minLength` and `multipleOf`. Your server still checks `res` in full. A union or an intersection as `args` is listed as one flat object, because model APIs refuse anything else, and Zod still checks the real schema on each call. Give union variants a tag and use `z.discriminatedUnion`, above all when a variant holds a `z.date()`. An ISO string becomes a date for a `z.date()` argument, also in a discriminated union and when it is `.nullable()` or `.optional()`, but never inside a plain `z.union` or `.or()`: the call is refused. Where no tag fits, take `z.iso.datetime()` and convert the string in the handler. Don't put `.catch()` on a `z.date()` argument: the ISO string counts as invalid, so the handler always gets the fallback.

### Auth that actually works

Your `createMiddleware` chain runs on MCP tool calls automatically: the same pattern-matched middleware that guards HTTP, with no separate config. On a tool call a middleware gets the HTTP request the call came in on, with `req.path` set to the entry name and `req.body` to the tool's arguments, so one middleware serves both. Guard an entry by its name in the pattern, never by comparing `req.path`, see [Middleware](#middleware-when-you-need-it):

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

The resolved context lands in every handler as the second argument, the same for a browser request and an agent's tool call: one security model for humans and AI. It says who is calling; what that user may see is for the handler to check, as `list` does above by reading only the orders of `ctx.userId`. When a middleware blocks a tool call, the model gets its message and status as JSON (`{ "error": "Unauthorized", "status": 401 }`), so it knows why it was denied.

Without `mcp.auth` anyone can connect and list the tools, and your middleware reads whatever header the client sends. Most clients can send a fixed one. In Claude Code, `.mcp.json` in the project folder takes it from an environment variable, so no key is committed:

```json
{
    "mcpServers": {
        "acme": {
            "type": "http",
            "url": "https://api.acme.com/bridge/mcp",
            "headers": { "Authorization": "Bearer ${ACME_API_KEY}" }
        }
    }
}
```

Other clients have their own file and field names, so check their docs.

### Sign-in with OAuth

MCP clients such as Claude Code, Codex, claude.ai and Antigravity expect a remote server to offer an OAuth sign-in: the user adds the URL, clicks Authorize, signs in on your site, and the client gets a token. `typed-bridge/oauth` hosts that whole flow. The sign-in page is yours, so users sign in exactly as they do in your app, and every tool call then runs as that user.

Install the OAuth engine next to Typed Bridge. It's an optional peer dependency, needed only by `typed-bridge/oauth`, and it works with this exact version:

```bash
npm i --save-exact oidc-provider@9.16.1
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
    subject: context => context.userId, // the user ID your oauth.* middleware resolved
    store: postgresStore(pool)
})
```

Make the secret with `openssl rand -base64 32`. Without one, `mcpOAuth` throws as soon as this file is imported, so tests and CI that import the bridge need a dummy of 32 characters or more.

`subject` must return a non-empty string, or nothing when nobody is signed in. If your user IDs are numbers, convert them with `context.userId ? String(context.userId) : null`: a bare `String()` turns a visitor who isn't signed in into the user `'undefined'`.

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
import { db } from './db'
import { sessions } from './sessions' // your app's own sessions

// The sign-in page calls oauth.request and oauth.decide with your app's own session.
// Don't block here: oauth.decide refuses with a 401 when `subject` returns no user.
createMiddleware('oauth.*', async req => {
    const session = await sessions.find(req.get('authorization'))
    return { context: { userId: session?.userId } }
})

createMiddleware('user.*', async (req, res, { auth }) => {
    // On MCP the user comes from the verified token, on HTTP from your session as before
    const userId = auth?.subject ?? (await sessions.find(req.get('authorization')))?.userId

    // Loaded on every call, so a user you remove or disable loses access at once
    const user = userId ? await db.users.findById(userId) : null
    if (!user?.active) {
        res.status(401).send('Unauthorized')
        return { next: false }
    }
    return { context: { userId: user.id } }
})

createBridge(bridge, 8080, '/bridge', { entries, mcp: { auth: oauth } })
```

**Keep the user lookup.** Removing or disabling a user in your app doesn't end their MCP sign-ins: their client keeps a working token until the sign-in runs out, 90 days by default. The lookup is what stops them on the next call. Guard every other group of entries the same way, because an entry no middleware matches runs for anyone who can sign in, and over HTTP for anyone at all.

**4. Build the sign-in page** at `loginUrl`. The client opens it in the browser with `?request=<id>`. It signs the user in, shows what is asking for access, and sends the answer, using the generated client:

```ts
import bridge, { typedBridgeConfig } from './bridge'

typedBridgeConfig.host = 'https://api.acme.com/bridge'

const requestId = new URLSearchParams(location.search).get('request') ?? ''

try {
    // Sign in as your app always does, with an account chooser (such as Google's
    // prompt=select_account), so a second connection can pick a different account
    typedBridgeConfig.headers.Authorization = `Bearer ${await signIn({ selectAccount: true })}`

    const request = await bridge['oauth.request']({ requestId })

    // Any client can register any name, so never show the name alone
    const clientName = request.clientName ?? 'An unnamed app'

    const approve = await askUser({
        client: `${clientName} (${request.clientVerified ? request.clientHost : 'unverified'})`,
        // Where the sign-in goes once approved: a website, or an app such as 'cursor'
        sendsTo: request.redirectHost ?? `the app "${request.redirectScheme}" on this device`,
        // True when it goes to a program on this computer, such as an IDE or a CLI.
        // Say so: any local program can ask.
        localProgram: request.localhostRedirect,
        scopes: request.scopes,
        accountLabel: request.accountLabel
    })

    const { redirectTo } = await bridge['oauth.decide']({ requestId, approve })
    location.assign(redirectTo)
} catch {
    showMessage('This sign-in has expired or could not be finished. Start again from your app.')
}
```

- **A request lasts 10 minutes and can be answered once.** After that `oauth.request` and `oauth.decide` fail with a 404 or a 409, so always show a message like the one above.
- **Keep `request` through your login.** If signing in redirects the user away and back, carry the ID along, for example in `sessionStorage`.
- **Show who is asking, and what was checked.** `clientName` is the client's own claim. `clientHost` is the host that publishes the client's details, and it's proven: `clientVerified` is `true` only then. A client that registered itself (DCR) has `clientHost: null` and `clientVerified: false`, so mark its name as unverified.
- **Always show where the sign-in goes.** `redirectHost` is the host that gets it. `localhost` or `127.0.0.1` there means a program on this computer, and `localhostRedirect` is then `true`. When it opens an app instead, `redirectHost` is `null` and `redirectScheme` names the app's URL scheme.
- **Open `redirectTo` with a full-page navigation,** never `fetch`. It lands on Typed Bridge, which checks a cookie it set in this browser when the sign-in started.
- **Don't let another site frame the page.** Send it with the header `Content-Security-Policy: frame-ancestors 'none'`, so nobody can trick a user into clicking Approve.
- **If the page signs in with a cookie, let only its own origin call `oauth.request` and `oauth.decide`.** Never reflect any origin with credentials there: a site that can call `oauth.decide` with the user's cookie and read the answer connects its own client to that account.
- **Keep the request ID private.** Don't log the page's URL, and don't load third-party scripts that can read it. Anyone signed in to your app who gets the ID can answer the request before the real user does.

**5. Give it a store.** Registered clients, pending sign-ins, codes and tokens live in a store you provide, so every instance of your app sees the same state. A store is four functions:

```ts
type OAuthStore = {
    get: (key: string) => Promise<unknown | null>
    set: (key: string, value: unknown, ttlSeconds?: number) => Promise<void>
    delete: (key: string) => Promise<void>
    setIfAbsent: (key: string, value: unknown, ttlSeconds?: number) => Promise<boolean>
}
```

- **A key stays for exactly its TTL,** or for good without one. Past its TTL it must read as absent. A store that evicts keys early breaks sign-ins.
- **`get` must see every write that has finished,** so run all four functions on the primary. A read replica that lags even 20 ms fails every sign-in.
- **A finished write must survive a restart and a failover.** Turn on Redis persistence (AOF). On MongoDB, use a replica set with no arbiter, such as three data-bearing members, where writes default to `w: "majority"`. A primary-secondary-arbiter set can't keep this. With its default `w: 1`, a failover loses the last writes. With `w: "majority"`, every sign-in and refresh waits for as long as the secondary is down, and once those writes hold all the driver's connections, every tool call waits too. MongoDB advises against `w: "majority"` on such a set. A store that restarts empty signs every user out and forgets every registered client. A Redis failover, or a MongoDB failover with `w: 1`, signs out whoever refreshed in its last moments. Neither is logged.
- **`setIfAbsent` must be atomic** and return `true` only for the first writer: it is what stops two racing requests from both using one code, or both answering one sign-in.

`memoryStore()` from `typed-bridge/oauth` works for tests and a single instance, and loses everything on restart.

Access tokens, refresh tokens and codes reach the store only as SHA-256 hashes, so a copy of it holds no working token.

With Postgres, one table holds it all. Add it as a migration, with `value` as `json`: `jsonb` refuses a string that holds NUL, which any caller can send in a sign-in, and that request then fails with a 500.

```sql
create table oauth_store (key text primary key, value json not null, expires_at timestamptz);
```

`bridge/oauth-store.ts`, with the `pg` driver (`npm i pg` and `npm i -D @types/pg`):

```ts
import { Pool } from 'pg'
import type { OAuthStore } from 'typed-bridge/oauth'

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

With an ORM, add the table as a model, with `value` as `json`, and run the same four queries through its raw SQL call. Don't build `setIfAbsent` from a read and then a write: two requests can both read before either writes.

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

Use a Redis that never evicts and keeps its data through a restart (persistence on): `maxmemory-policy noeviction`, with room for [the rows each refresh keeps](#with-the-sign-in). When it is full, sign-ins and refreshes fail with a logged error until it has room again, and nothing saved is lost. Managed Redis (ElastiCache, Azure Cache, Memorystore) defaults to `volatile-lru`, which drops sign-in rows when memory fills: users are signed out with nothing logged, and a spent refresh token can work again. Don't share it with a cache.

**Options**

| Option | Default | What it does |
| --- | --- | --- |
| `publicUrl` | required | The origin this server is reached at, such as `https://api.acme.com`. Must be https, except on localhost. Every URL and cookie of the sign-in is built from it, whatever the proxy sends |
| `secret` | required | At least 32 characters, the same on every instance. Signs the sign-in cookies |
| `loginUrl` | required | Your sign-in and consent page. Gets `?request=<id>` |
| `subject` | required | Maps your `oauth.*` middleware context to a stable user ID, a non-empty string. Return nothing when nobody is signed in. May be async |
| `store` | required | Where sign-in state lives, see above |
| `scopes` | `['mcp']` | The scopes an MCP token carries. Every sign-in gets all of them, whatever the client asks for, and your sign-in page shows them. Adding or renaming a scope makes every user sign in again; removing one doesn't. Claude Code then asks for the new sign-in under `/mcp`. Codex only shows the server as unavailable with `HTTP 403 Forbidden` until the user runs `codex mcp login <name>`. Leave `offline_access` out: clients get a refresh token without it, and the server refuses to start with it |
| `accessTokenTtl` | `3600` (1 hour) | Seconds an access token lives. Clients refresh it on their own |
| `refreshTokenTtl` | 90 days | Seconds one sign-in lasts, see below |
| `dcr` | `true` | Dynamic Client Registration: a client registers itself. Some clients support only this. It is open to anyone, see [Run it in production](#run-it-in-production) |
| `cimd` | `true` | Client ID Metadata Documents: a client's ID is an https URL that describes it. The server downloads that document, so set `false` if it has no outbound https |
| `accountLabels` | `true` | Serve labelled URLs, see [Connect two accounts](#connect-two-accounts). Always off when the MCP path is `'/'` |
| `verifyStaticToken` | unset | Lets existing API keys in, see [below](#keep-api-keys-working) |
| `jwks` | one key per instance | Signing keys, at least one of them a private RS256 key, checked at startup. Only ID tokens use them, and MCP clients don't ask for those |

**How long a sign-in lasts.** A sign-in lasts `refreshTokenTtl`, counted from when the user authorized. Clients refresh their access token on their own, but that doesn't extend the sign-in, and once it ends the client asks the user to authorize again. Each refresh also replaces the refresh token. The old one keeps working for 30 seconds, because clients refresh in parallel and retry lost answers; using it after that ends the sign-in, as someone may have copied it.

**Where a sign-in may go.** A client can only register a redirect that is https, http on this computer (`localhost`, `127.0.0.1`, `[::1]`), or an app's own URL scheme with a period in it (`com.example.app:`), plus the ones Cursor and Claude use. Plain http to any other host is refused, as the MCP spec requires, so a client such as n8n or LibreChat on your network needs TLS before it can connect.

An authorization request with a mistake in it, or with `prompt=none`, ends on a plain-text error page on your domain that loads nothing from another site, and goes back to the client only when its redirect is http on this computer. So nobody can use a link on your domain to send people to a site of their own. A user who declines on your sign-in page is still sent back to the client.

**What it serves.** `mcpOAuth` answers under `/oauth` and serves its discovery documents under `/.well-known/`, so keep both free. Its cookies are named `_tb_oauth_*` and are sent only to `/oauth`.

**Before you go live,** read [Run it in production](#run-it-in-production).

### Keep API keys working

`verifyStaticToken` runs before the token check on every MCP request, so clients and scripts that send a fixed header keep working, on any URL. Pass it to `mcpOAuth({ verifyStaticToken })`. `bridge/api-keys.ts`:

```ts
import { BridgeError, type Request } from 'typed-bridge'
import { apiKeys } from '../api-keys' // your app's own keys

export const verifyStaticToken = async (req: Request) => {
    const key = req.get('authorization')?.replace(/^Bearer /, '')
    if (!key?.startsWith('acme_')) return null // not an API key: on to the OAuth check

    const apiKey = await apiKeys.find(key)
    if (!apiKey || apiKey.revoked) throw new BridgeError('This API key was revoked', 401)

    // A key may be narrower than its owner. Its limit travels in `scopes`.
    return {
        subject: apiKey.ownerId,
        scopes: apiKey.projectId ? ['mcp', `project:${apiKey.projectId}`] : ['mcp']
    }
}
```

Return `null` for anything that isn't your key. To refuse a key with your own message, throw a `BridgeError` with status 401 or 403; any other error is a logged 500.

The call runs with `context.auth.via` set to `'static'`, and with the scopes you return (default: `scopes`). Typed Bridge doesn't check a key's scopes, so a limit only holds if your middleware enforces it. `auth.subject` is the key's owner, who may reach more than the key does, so look at the key first. `'*'` runs before every other middleware:

```ts
createMiddleware('*', async (req, res, { auth }) => {
    if (auth?.via !== 'static') return

    // A key limited to one project reaches that project's calls and nothing else
    const limit = auth.scopes.find(scope => scope.startsWith('project:'))
    if (limit && limit !== `project:${req.body?.projectId}`) {
        res.status(403).send('This API key is limited to one project')
        return { next: false }
    }
})
```

This guards MCP. Over HTTP `auth` is `undefined`, and your own key check applies there as before.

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
| Antigravity | Add the entry below to `~/.gemini/config/mcp_config.json`. In the IDE: **… → MCP Servers → Manage MCP Servers → View raw config** | In **Customizations → Installed**, click **Authenticate** next to the server, sign in, then paste the code it shows back into Antigravity (CLI: `/mcp`, then **Authenticate**) |

Codex can also take the server in `~/.codex/config.toml`:

```toml
[mcp_servers.acme]
url = "https://api.acme.com/bridge/mcp"
```

Antigravity's `mcp_config.json`:

```json
{
    "mcpServers": {
        "acme": { "serverUrl": "https://api.acme.com/bridge/mcp" }
    }
}
```

claude.ai connects from Anthropic's servers, not from your browser, so the URL must be reachable from the public internet over https, on port 443: claude.ai can't connect to a URL with another port.

### Connect two accounts

A user with a work and a personal account can connect both to one client. Every MCP URL also answers at `<url>/<label>`, and each label is a separate connection with its own sign-in:

```bash
claude mcp add --transport http acme-work https://api.acme.com/bridge/mcp/work
claude mcp add --transport http acme-personal https://api.acme.com/bridge/mcp/personal
```

Authorize each one and pick a different account on your sign-in page; `oauth.request` returns the label as `accountLabel`, so the page can show it. A label is 1 to 32 lowercase letters, digits or dashes, and only names the connection: any user can use any label. A token issued for one label is refused on another label and on the plain URL.

Labels need a client that sends the MCP URL as the `resource` when it asks for a token (RFC 8707). The MCP spec requires this. A client that leaves it out gets a token for the plain URL, which a labelled URL refuses, so use the plain URL with that client. They also need an MCP path of their own, such as the default `/mcp`: with `mcp.path: '/'` they are off.

Add a read-only "who am I" entry, so an agent can tell which account each connection is on. Put it next to `fetch` in `bridge/user/index.ts` and register it as `user.whoami`; the middleware from step 3 covers it:

```ts
import type { AuthIdentity } from 'typed-bridge'

export const whoami = defineEntry({
    title: 'Who am I',
    description: 'The account this connection is signed in as',
    annotations: { readOnlyHint: true },
    res: z.object({ email: z.string(), label: z.string().nullable() }),
    handler: async (_args, ctx: context.user & { auth?: AuthIdentity }) => {
        const user = await db.users.findById(ctx.userId)
        if (!user) throw notFound('No such user')
        return { email: user.email, label: ctx.auth?.label ?? null }
    }
})
```

### In an Express app of your own

`createBridge` returns its Express `app`, so most apps can add their own routes to that. To add the MCP endpoint and its sign-in to an app you already have, use `mountMCP`:

```ts
import { BridgeError, express, mountMCP } from 'typed-bridge'
import bridge, { entries } from './bridge'
import { oauth } from './bridge/oauth'
import { sessions } from './sessions'

const app = express()

// On the root app, with the full path, before any body parser: it also answers
// under /oauth and /.well-known, and reads those bodies itself
mountMCP(app, bridge, entries, { path: '/bridge/mcp', auth: oauth })

// The two calls your sign-in page makes, and no other entry. The page is on another
// origin, so allow only that page's origin on this route.
app.post(['/bridge/oauth.request', '/bridge/oauth.decide'], express.json(), async (req, res) => {
    const name = req.path.endsWith('decide') ? 'oauth.decide' : 'oauth.request'
    const session = await sessions.find(req.get('authorization'))

    try {
        res.json(await bridge[name](req.body, { userId: session?.userId }))
    } catch (error) {
        if (!(error instanceof BridgeError)) return res.status(500).json({ error: 'Internal server error' })
        res.status(error.status).json({ error: error.message })
    }
})
```

Tool calls still run your `createMiddleware` chain, so keep the `user.*` middleware from step 3. The route calls its two entries directly, which skips that chain, so it passes the context itself. To allow MCP bodies over 256 KB, add `app.use('/bridge/mcp', express.json({ limit: '1mb' }))` above `mountMCP`.

### Control how many tools the client sees

`toolMode` decides how the server lists tools. The default, `attach_all`, lists every exposed entry as its own tool, with its title, hints and schemas. For a large API behind one connection, list three discovery tools instead:

```ts
createBridge(bridge, 8080, '/bridge', { entries, mcp: { toolMode: 'on_demand' } })
```

In `on_demand` the server lists just `tool_search`, `tool_describe`, and `tool_use`, and the client discovers the rest as it needs them. Entries stay callable by their own names too. In `attach_all` the discovery tools are refused, since every entry is already listed. The same two modes power direct LLM tool calling, see [Superpower 3](#superpower-3-llm-tool-calling).

`toolMode` controls **what's listed**, not what's reachable. The hard boundary is the `mcp` / `llm` visibility flags: a hidden entry is never listed, discoverable, or callable.

### Choose what each surface can touch

MCP and LLM tools are independent surfaces. Every entry is exposed to both by default, and two flags — set right on the entry via `defineEntry` — hide a handler from either one while it stays fully callable over HTTP:

- `mcp: false` keeps a handler off the MCP server.
- `llm: false` keeps it out of `getTools` and tool search.

<!-- fragment -->
```ts
// Your LLM app can call it, external MCP clients cannot
export const remove = defineEntry({
    description: 'Remove a user',
    args: z.object({ id: z.string().min(1) }),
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

You choose per call, right where you build the tool list. No global state. With OpenAI:

```ts
import OpenAI from 'openai'
import { getTools, handleToolCall, type Request } from 'typed-bridge'
import bridge, { entries } from './bridge'

const openai = new OpenAI()

// openai | anthropic | json-schema. Omit toolMode to use the default, attach_all.
// getTools returns unknown[], so give the list the SDK's own type.
const tools = getTools(entries, { format: 'openai' }) as OpenAI.Chat.ChatCompletionTool[]

// One turn of the assistant, inside the request of the user it answers
export const turn = async (req: Request, messages: OpenAI.Chat.ChatCompletionMessageParam[]) => {
    const message = (await openai.chat.completions.create({ model: 'gpt-5', messages, tools })).choices[0]?.message
    if (!message) return
    messages.push(message)

    for (const call of message.tool_calls ?? []) {
        if (call.type !== 'function') continue

        // OpenAI sends the arguments as a JSON string. Pass the request, so your middleware runs here too.
        const toolCall = { name: call.function.name, arguments: JSON.parse(call.function.arguments) }
        const result = await handleToolCall(bridge, entries, toolCall, { req }).catch(error => ({
            error: error.message
        }))
        messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) })
    }
}
```

With Anthropic, the tool list has another type, and a call comes as a `tool_use` block:

```ts
import Anthropic from '@anthropic-ai/sdk'
import { getTools, handleToolCall, type Request } from 'typed-bridge'
import bridge, { entries } from './bridge'

const anthropic = new Anthropic()
const tools = getTools(entries, { format: 'anthropic' }) as Anthropic.Tool[]

export const turn = async (req: Request, messages: Anthropic.MessageParam[]) => {
    const { content } = await anthropic.messages.create({
        model: 'claude-sonnet-5-5',
        max_tokens: 4096,
        messages,
        tools
    })
    messages.push({ role: 'assistant', content })

    const results: Anthropic.ToolResultBlockParam[] = []
    for (const block of content) {
        if (block.type !== 'tool_use') continue

        const toolCall = { name: block.name, arguments: block.input as Record<string, unknown> }
        const result = await handleToolCall(bridge, entries, toolCall, { req }).catch(error => ({
            error: error.message
        }))
        results.push({ type: 'tool_result', tool_use_id: block.id, content: JSON.stringify(result) })
    }
    if (results.length) messages.push({ role: 'user', content: results })
}
```

`handleToolCall` dispatches on the tool name, and runs only what the mode lists: in `attach_all` it refuses the discovery tools. A loop that uses `on_demand` passes it to both calls, `getTools(entries, { toolMode: 'on_demand', format })` and `handleToolCall(bridge, entries, toolCall, { req, toolMode: 'on_demand' })`. A single process can run one assistant in each mode.

Your `createMiddleware` chain runs on these tool calls just like it does on HTTP and MCP. An LLM loop is your own code, so you pass the request in: `req` gives middleware the real request, with `req.path` set to the entry name and `req.body` to the tool's arguments. Pass `headers` alone only when you have no request: middleware then gets Express's own request with those headers, as a POST, but with no address and no URL, so a rate limiter that keys on the address needs a `keyGenerator` that reads one of those headers, such as one that names the user. Without one, `express-rate-limit` counts all such calls as one caller, and with `standardHeaders: 'draft-8'` fails every one with a 500. The middleware-derived context is merged on top of any `context` you also pass. A failed call throws a `BridgeError` with the message and status your middleware or handler chose; anything else becomes `Internal server error` and is logged. Send the message back to the model as the tool result; the original error is on `error.cause`, for your own logs. See [Errors](#errors).

### `attach_all` — every tool, up front (default)

```ts
const tools = getTools(entries, { format: 'openai' })
// → one tool per entry: user_fetch, product_create, ...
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
// 3. tool_use({ name: "user_fetch", arguments: { id: "u_1" } }) → { id: "u_1", name: "Alice", ... }
```

The model calls `tool_search` to discover what exists (names and descriptions only), `tool_describe` to get the full schema for the tool it needs, then `tool_use` to run it. Your token bill stays flat as your API grows.

> Two functions cover every case: `getTools` to build the tool list and `handleToolCall` to run whatever the model picks — in either mode.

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

Pattern based middleware runs before handlers and can inject context. The **same chain runs on all three surfaces** — HTTP requests, MCP tool calls, and LLM tool calls — matched by entry name (e.g. `user.fetch` matches `user.*`). On a tool call a middleware gets the HTTP request the call came in on (or the one an LLM loop passes in), with `req.path` set to the entry name and `req.body` to the tool's arguments:

```ts
import { createMiddleware } from 'typed-bridge'

createMiddleware('user.*', async (req, res) => {
    const user = await verifyToken(req.get('authorization'))
    if (!user) {
        res.status(401).send('Unauthorized')
        return { next: false }
    }
    return { context: { userId: user.id } } // shape matches `context.user` from bridge/context.ts
})
```

To guard one entry, use its name as the pattern. Don't compare `req.path` with a fixed string: it is `/user.remove` over HTTP and `user.remove` on a tool call. A middleware that must tell entries apart can use `req.path.split('/').pop()`, which is the entry name everywhere.

An app that signs users in with a cookie needs CSRF protection beyond `SameSite=Lax`, for example a `'*'` middleware that refuses an HTTP call that isn't JSON. Tell an HTTP call by its `req.path`, which starts with `/`: a tool call's path is the bare entry name, and a headers-only LLM call may carry no `content-type`.

```ts
createMiddleware('*', async (req, res) => {
    if (req.path.startsWith('/') && !req.is('application/json')) {
        res.status(415).send('Send JSON')
        return { next: false }
    }
})
```

A middleware returns one of:

- `{ context }` — merge these values into the context and continue.
- `{ next: false }` — stop here. Send a response first (`res.status(...).send(...)`); without one the caller gets a 403. The handler never runs.
- nothing — continue with no context change.

**Sending a response blocks the call too**, even without `{ next: false }`, whichever way the middleware sends it. So does ending the connection, such as `res.destroy(err)`, `res.socket.destroy()` or a `pipeline` whose source fails: over HTTP the caller gets no answer, and the handler never runs. The same goes for an HTTP caller that leaves while a middleware runs. A tool call goes on when its caller leaves: MCP doesn't treat leaving as cancelling, and the handler's result goes nowhere. On a tool call, one connection carries many calls (an LLM loop's, for example), so ending it through `req.socket` doesn't refuse the call: return `{ next: false }` or answer as well. A middleware gets Express's own response on every surface, so every response method works. On a tool call nothing is sent. The answer becomes the tool error `{ "error": "Unauthorized", "status": 401 }`, so the model learns why, and cookies and headers go nowhere. There, an answer that is no 4xx or 5xx, a redirect included, reads as a 403, and so does ending the connection through `res`. `res.on('finish')` fires when the call is done, with `res.statusCode` set to the status the call ended with. An error a middleware throws after it answered is logged and doesn't change the answer. If a response finishes later, such as `sendFile` or a stream, await it before you return, or the handler runs meanwhile.

An Express middleware that decides before the handler runs, such as a rate limiter or a token check, works on every surface too. Wrap it in a promise that ends when it calls `next`:

```ts
import { STATUS_CODES } from 'node:http'
import { rateLimit } from 'express-rate-limit'
import { BridgeError, createMiddleware, statusOf, type NextFunction, type Request, type Response } from 'typed-bridge'

type ExpressMiddleware = (req: Request, res: Response, next: NextFunction) => unknown

// An error passed to `next` with a 4xx status, such as express-jwt's 401, refuses the call
// with that status. Anything else stays a fault.
const toRefusal = (error: unknown) => {
    const status = statusOf(error)
    return status && status < 500 ? new BridgeError(STATUS_CODES[status] ?? 'Refused', status) : error
}

// When the middleware answers instead of calling `next`, its answer refuses the call: a 429 here.
// As in Express 5, an error it throws, also from an async function, goes to `next`.
const fromExpress = (middleware: ExpressMiddleware) => (req: Request, res: Response) =>
    new Promise<void>((resolve, reject) => {
        const next = (error?: unknown) => (error ? reject(toRefusal(error)) : resolve())
        Promise.resolve()
            .then(() => middleware(req, res, next))
            .catch(error => next(error || new Error('Rejected promise')))
    })

createMiddleware('*', fromExpress(rateLimit({ windowMs: 60_000, limit: 100 })))
```

An Express middleware that calls `next` again later, such as `connect-timeout`, has no effect here; limit the time at your proxy or inside the handler.

Behind a proxy, every caller arrives from the proxy's address, so all of them share this one limit until you tell Express which proxy to trust, see [Run it in production](#run-it-in-production).

The third argument is `{ auth }`, the verified MCP caller, see [Who is calling](#who-is-calling-contextauth).

### Middlewares stack, broad to specific

Every middleware whose pattern matches the route runs, ordered from least to most specific (a literal segment counts as more specific than `*`). Each one's context is merged on top of the previous, so the handler receives the combined result:

```ts
createMiddleware('*', async () => {
    return { context: { requestedAt: Date.now() } } // runs first, for every route
})

createMiddleware('user.*', async (req, res) => {
    const user = await verifyToken(req.get('authorization'))
    if (!user) {
        res.status(401).send('Unauthorized')
        return { next: false }
    }
    return { context: { userId: user.id } }
})

createMiddleware('user.remove', async (req, res) => {
    const user = await verifyToken(req.get('authorization'))
    if (user?.role !== 'admin') {
        res.status(403).send('Admin access required')
        return { next: false }
    }
    return { context: { role: 'admin' } }
})
```

A call to `user.remove` runs all three in order — `*` → `user.*` → `user.remove` — and the handler's `ctx` is the merged `{ requestedAt, userId, role }`. A call to `user.fetch` runs only the first two and gets `{ requestedAt, userId }`. If any middleware blocks, the chain stops immediately and the rest never run.

### Reusing logic across middlewares

The pattern stacking above is automatic. When you instead want one middleware to *build on* another's logic, extract a plain function and call it — full control over order and short-circuiting:

```ts
import { createMiddleware, type Request, type Response } from 'typed-bridge'

const auth = async (req: Request, res: Response) => {
    const user = await verifyToken(req.get('authorization'))
    if (!user) {
        res.status(401).send('Unauthorized')
        return { next: false as const }
    }
    return { next: true as const, context: { userId: user.id, role: user.role } }
}

createMiddleware('admin.*', async (req, res) => {
    const authRes = await auth(req, res)
    if (authRes.next === false) return authRes // 401 already sent

    if (authRes.context.role !== 'admin') {
        res.status(403).send('Forbidden')
        return { next: false }
    }

    return authRes // passes the authenticated user through as context
})
```

---

## Errors

Throw a `BridgeError` from a handler to refuse a call with your own message and status. `badRequest` (400), `forbidden` (403) and `notFound` (404) make the common ones:

<!-- fragment -->
```ts
const order = await db.orders.findById(args.id)
if (!order) throw notFound('No such order')
if (order.ownerId !== ctx.userId) throw forbidden('This order belongs to another account')
if (order.paid) throw new BridgeError('This order is already paid', 409)
```

| What went wrong | What the caller gets |
| --- | --- |
| A `BridgeError` | Its message and status |
| Arguments that fail validation | 400 and `path: message` for the first 20 problems, then a count of the rest. For a union, what is wrong in the variant that came closest, or `Invalid input` when every variant refuses the value as a whole |
| A body that can't be read, or is too large | 400 or 415, or a 413 |
| Anything else: a bug, a driver error, a library's message | `Internal server error`, 500. The real error is logged in full and never sent |

- **HTTP** answers with `{ "error": "<message>" }` and the status. A validation error is the plain text alone, sent as `text/plain`.
- **MCP** returns a tool error holding `{ "error": "<message>", "status": 404 }`, for the model to read. A tool that doesn't exist, or is hidden, is a JSON-RPC error instead (`-32602`).
- **`handleToolCall`** throws a `BridgeError` with the message and status, and the original error on `cause`.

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
```

Args and context are logged on every failed call, cut at 10,000 characters each. Turn those two off if they can hold anything your logs shouldn't.

> Tool exposure (`attach_all` vs `on_demand`) is **not** global — you pass `toolMode` to `getTools` and `handleToolCall` for your own loop, and as `mcp.toolMode` for the MCP server.

`createBridge` also takes:

- **`bodyLimit`** — the largest request body on HTTP and MCP, default `'256kb'`. A larger one gets a 413. An app that takes long texts or files sets its own, only as high as it needs: checking a body full of invalid values can take about 2 GB of memory per MB, and holds up every other request meanwhile, for up to 2 seconds at the default limit. On a server with 512 MB of memory, use `'100kb'`. Every body also stays in memory until its call is done, so many large calls to a slow entry add up: 180 calls of 250 KB to an entry that takes 30 seconds used up a server with 1 GB of memory. Limit requests per caller at your proxy, which has a body limit of its own too, 1 MB in nginx by default.
- **`cors`** — passed to [`cors()`](https://github.com/expressjs/cors). `WWW-Authenticate` and `Mcp-Protocol-Version` are always exposed.

It returns the underlying Express `app` and `server`, so you can add routes and serve static files. Middleware you add with `app.use` runs only for routes you add after it, never for entries, MCP or the sign-in, which `createBridge` has already mounted. To run one on entries, use `createMiddleware`, wrapping an Express middleware with `fromExpress` (see [Middleware](#middleware-when-you-need-it)). If the port is taken, the process ends with the error; listen with `server.on('error', ...)` to handle it yourself.

On SIGINT or SIGTERM the server stops taking connections, and each connection closes once its running call is answered, so a busy server stops about when its running calls end. A call sent on a connection at the moment it closes gets a connection error and never runs, so it is safe to send again. Calls still running after 8 seconds are cut off. Then the function you passed to `onShutdown` runs. A second signal ends the process at once.

The process ends only once nothing else keeps it open, such as a database pool, so close yours there:

```ts
onShutdown(() => {
    pool.end()
})
```

### Guarding tool output size

The same function can serve a data-heavy response over HTTP and as an AI tool. A frontend handles a large payload fine, but feeding it to a model wastes tokens or overflows the context window. So by default Typed Bridge caps tool results at **100,000 characters** on the **MCP and LLM tool surfaces only** (HTTP is never limited). Oversized results are **rejected, not truncated** — the caller gets an error telling it to narrow the query, so the model never receives invalid JSON:

```ts
tbConfig.maxToolOutputChars = 250_000 // raise it
tbConfig.maxToolOutputChars = 0 // or disable the cap entirely
```

The error names the recourse that actually exists for that call, rather than assuming one:

| Situation | What the model is told |
| --- | --- |
| The entry declares `args` | Read-only: narrow the query with filters or pagination. Any other: read the data with a narrower query, and don't repeat this call |
| The entry declares no `args` | This tool cannot be narrowed — ask the operator to raise the cap |

An entry without `readOnlyHint` may have written something by the time its result turns out too large. Its error starts by saying that the call completed and must not be retried, so the model doesn't write twice.

That leaves one dead end, by design: an entry with **no narrowing arguments**. Typed Bridge cannot invent a filter your handler never defined, so it says so plainly and points at the operator instead of sending the model round the loop again. Give data-heavy entries a way to be narrowed, such as filters or pagination.

---

## Run it in production

### Every app

- **Close the app's port to everything but the proxy,** with a firewall rule or a container port that isn't published. `createBridge` listens on every interface, so otherwise a caller can skip the proxy's limits, and with a `trust proxy` hop count choose its own address.
- **Tell Express which proxy to trust.** Behind a proxy, every caller arrives from the proxy's address, so a rate limiter that keys on the address gives all of them one limit, and the `REQ` log line shows that address for each. Have the proxy send `X-Forwarded-For`, as the nginx sample below does, and set the number of proxies in front of the app on the `app` that `createBridge` returns: `app.set('trust proxy', 1)` for one, as in the sample. That is safe only when nothing but the proxy can reach the app's port, as the bullet above says; otherwise a caller chooses its own address. Check it: the `REQ` lines should show your callers' different addresses. If every line shows the same address, the setting is wrong. Set both or neither: trusting the proxy without that header lets a caller choose its own address.
- **Pass the original `Host` on** when you set `allowedHosts`, which checks it. nginx sends its own by default.
- **Behind a load balancer that reuses connections,** such as AWS ALB (60 s idle by default), Google Cloud's (600 s) or ingress-nginx, set `server.keepAliveTimeout` above its idle timeout on the `server` that `createBridge` returns, for example `server.keepAliveTimeout = 65_000` for ALB. Otherwise a call that arrives as Node closes an idle connection gets a 502. The nginx sample below opens a new connection for each request and doesn't need it.

### With the sign-in

- **Limit requests to `/oauth/` at your proxy.** Registration at `/oauth/reg` is open to anyone, and a registered client (up to 5 KB) is kept for good, because some clients remember their ID and never register again. Give it the strictest limit, or set `dcr: false` if all your clients support CIMD. A sign-in makes 4 requests under `/oauth/` from the user's browser, and people behind one office address share a limit, so size the rest of `/oauth/` for how many sign in at once. A limit hit after the user approves shows the proxy's error page, and the sign-in never finishes. Token refreshes from hosted clients such as claude.ai and ChatGPT, or from one office, arrive from a few addresses, so give `/oauth/token` a looser limit of its own. A limiter you add to the `app` that `createBridge` returns runs too late, and a caller that reaches the app's port directly skips the proxy's, so [close that port](#every-app).
- **Allow outbound https** for `cimd`. When a client's document can't be downloaded, the client gets a temporary 503 and your log says `OAUTH | client metadata document fetch failed`.
- **Share the store and the `secret`** between instances.
- **Keep class names if you bundle.** A minifier that renames `oidc-provider`'s classes breaks every sign-in, so `mcpOAuth` refuses to start. Use `esbuild --keep-names` or terser's `keep_classnames`, or leave `oidc-provider` out of the bundle.
- **Size the store for refreshes.** Each refresh keeps two rows, about 1 KB in Postgres or 700 bytes of Redis memory, for `refreshTokenTtl` after that refresh, also after a revoke, so the cleanup below doesn't remove them. A client that refreshes every hour keeps about 2,000 refreshes' worth, about 2 MB in Postgres for each user who stays connected. A shorter `refreshTokenTtl` lowers this.
- **Delete expired rows now and then** in SQL: `delete from oauth_store where expires_at <= now()`. Client rows have no expiry; leave them.

With nginx:

```nginx
limit_req_zone $binary_remote_addr zone=oauth_reg:10m rate=1r/s;
limit_req_zone $binary_remote_addr zone=oauth:10m rate=5r/s;
limit_req_zone $binary_remote_addr zone=oauth_token:10m rate=20r/s;
limit_req_status 429;

server {
    listen 443 ssl;
    server_name api.acme.com;
    ssl_certificate /etc/ssl/acme.pem;
    ssl_certificate_key /etc/ssl/acme.key;

    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;

    location / {
        proxy_pass http://127.0.0.1:8080;
    }

    location /oauth/ {
        limit_req zone=oauth burst=50 nodelay;
        proxy_pass http://127.0.0.1:8080;
    }

    # Case-insensitive and a prefix, because /oauth/REG and /oauth/reg/ register too
    location ~* ^/oauth/reg {
        limit_req zone=oauth_reg burst=20 nodelay;
        proxy_pass http://127.0.0.1:8080;
    }

    location = /oauth/token {
        limit_req zone=oauth_token burst=100 nodelay;
        proxy_pass http://127.0.0.1:8080;
    }
}
```

---

## Adding a new route

1. Define the entry with `defineEntry` in `bridge/<module>/index.ts` (description, args, res, handler, plus `title`, `annotations` and any `mcp`/`llm` flags).
2. Register it in `bridge/index.ts` with a direct mapping: `export const entries = { 'module.action': module.action }` then `export default defineBridge(entries)`.
3. Add middleware and import it in your server entry. An entry that no middleware matches is open.
4. Regenerate the client.

---

## Migrating from 4.x

5.0 moves to MCP SDK v2 and adds the [OAuth sign-in](#sign-in-with-oauth). These changes can break a 4.x app.

**Setup**

| Change in 5.0 | What to do |
| --- | --- |
| **Node 22.12 or later** is required | Upgrade Node |
| **Zod 4.6.6 and compression 1.8.2 are the lowest versions accepted**, because older ones have high-severity advisories | If your app pins an older Zod, update it. Zod's types differ between minor versions, so passing your own schemas gives type errors until you do. It still runs |
| **No deep imports.** The package has an `exports` map, so `typed-bridge/dist/...` no longer resolves | Import from `typed-bridge` and `typed-bridge/oauth` |
| **`mountMCP` takes an options object.** `mountMCP(app, bridge, entries, path, toolMode)` is now `mountMCP(app, bridge, entries, { path, toolMode })`, and the old call throws | Move the arguments into the object |
| **`mcp` without `entries` throws** at startup, instead of mounting nothing | Pass `entries` |
| **Colliding names throw** at startup: two entries with the same tool name (`user.fetch` and `user_fetch`, or `order:fetch` and `order.fetch`), or one that reads as a built-in tool (`tool.search`) | Rename one, or hide it from both MCP and LLM |
| **A taken port ends the process** with `EADDRINUSE`. 4.x printed "Server started" and exited with 0 | Nothing, or handle it with `server.on('error', ...)` |

**MCP and LLM tools**

| Change in 5.0 | What to do |
| --- | --- |
| **`toolMode` defaults to `attach_all`**, on MCP and in `getTools`. `handleToolCall` takes a `toolMode` option too, default `attach_all`, and refuses `tool_search`, `tool_describe` and `tool_use` in that mode | Set `mcp: { toolMode: 'on_demand' }` to keep the 4.x MCP list. A loop that uses `on_demand` passes it to both `getTools` and `handleToolCall`. The top-level `toolMode` option of `createBridge` still works |
| **Tool names use underscores** on MCP and LLM tools: any character other than `a-z`, `A-Z`, `0-9`, `_` and `-` becomes `_`, so `user.fetch` is `user_fetch` | Update prompts, allowlists and evals that name tools. HTTP routes and middleware patterns keep the entry key, and `handleToolCall` accepts both forms |
| **`tool_script` is removed**, with `tbConfig.script`. It ran the model's code on your server's own thread, so one caller who kept sending scripts held up every other request. A call to it is now an unknown tool, and a result over `maxToolOutputChars` no longer points the model at it | Delete your `tbConfig.script` settings. A leftover line such as `tbConfig.script.enabled = false` throws a `TypeError` at startup (a type error under `tsc`). Give data-heavy entries arguments that narrow what they return |
| **MCP results are parsed with `res`** when it is a `z.object`. Undeclared keys are stripped, and a result that doesn't match becomes a tool error. The tool gets an `outputSchema`, and its result comes as `structuredContent` next to the text | Make `res` match what the handler returns |
| **Listed input schemas describe what the caller sends.** A field with a default is no longer required, `additionalProperties: false` is gone, and a union lists its fields instead of none | Update tests and snapshots of the schemas |
| **An unknown or hidden MCP tool is a JSON-RPC error** (`-32602`), which clients throw. It was a result with `isError` | Update code that reads it |
| **Malformed MCP requests get the JSON-RPC spec's error codes.** Params that don't match the method's schema get `-32602` (Invalid params) on `initialize`, `tools/list` and `tools/call`, where 4.x answered `-32603` (Internal error). A JSON object that isn't a JSON-RPC message gets `-32600` (Invalid Request), where 4.x answered `-32700` (Parse error). A body that isn't a JSON object or array gets `-32700`, where 4.x's `createBridge` answered plain text | Update code that reads the codes |
| **An MCP batch, an array of requests in one POST, gets 400** (`-32600`). MCP 2025-06-18 removed batching, and 4.x served it | Send one request per POST, as MCP SDK clients do |
| **MCP tool errors carry the status**: `{ "error": "...", "status": 401 }`, was `{ "error": "..." }` | Update anything that parses them |
| **`handleToolCall` throws a filtered error**, with the original on `error.cause` | Log `error.cause` |

A connected client keeps the tool list it fetched until it reconnects. During a rolling upgrade, a client that listed tools on a 5.0 instance gets "Tool not found" from a 4.x one, so move MCP traffic over at once (blue-green) or expect failed calls until the rollout ends. If you let `toolMode` change to `attach_all`, a client that listed `tool_search` before the upgrade gets `-32602` until it reconnects.

**Middleware and errors**

| Change in 5.0 | What to do |
| --- | --- |
| **Error text is filtered** on every surface. A `BridgeError` and a validation failure keep their text and status. Anything else, including an error that only carries a `status` property, becomes `Internal server error` with a 500 and is logged in full | Throw `BridgeError` (or `notFound`, `forbidden`, `badRequest`) for any message a caller should see |
| **Validation errors list the first 20 issues** as `path: message`, joined with `; `, and count the rest. HTTP gave the first one, as `text/html` where it is now `text/plain`, and tools gave Zod's JSON | Update anything that parses them |
| **A middleware that sends a response or ends the connection through `res` blocks the call**, also without `{ next: false }`, whichever way it does it. In 4.x the handler still ran over HTTP, also for a caller that left during a middleware, and `end` and `sendStatus` didn't exist on tool calls | Don't send a response in a middleware that should let the call through |
| **A middleware that blocks without responding** gets a 403 (`Access denied`) on HTTP. In 4.x the request hung | Nothing |
| **Middleware on tool calls gets the real request and Express's own response.** `req.path` is the entry name (`user.remove`, where HTTP has `/user.remove`), `req.body` the arguments, and the response sends nothing. An LLM loop that passes only `headers` gets Express's own request with them. It was a stand-in with headers only | Check code that relied on an empty body on tool calls, or that compares `req.path` with a fixed string |
| **`Middleware['handler']` takes a third argument**, `{ auth }` | Pass it on where you call a typed handler yourself |
| **`context.auth` is reserved.** Typed Bridge writes it after the middleware chain, so a value from a middleware, or in the `context` you pass to `handleToolCall`, is replaced, with `undefined` on HTTP | Rename your own `auth` context key |

**HTTP and logs**

| Change in 5.0 | What to do |
| --- | --- |
| **Entries answer only POST.** Any other method gets 405 with `Allow: POST` | Call entries with POST, as the generated client does |
| **HTTP returns `false`, `0`, `''` and `null` as they are.** They used to arrive as `{}`. A handler that returns nothing still gives `{}` | Check callers that rely on `{}` for `null` |
| **The body limit is 256 KB** on HTTP and MCP, was 100 KB, and a larger body gets a 413 | Set [`bodyLimit`](#configuration) if your app takes larger ones |
| **A body the server can't read gets JSON**: `{ "error": "Can not parse request!" }` with a 400 or 415, or `{ "error": "Request body too large!" }` with a 413. Bad JSON was plain text, and the handler ran without its arguments for the rest | Update anything that reads the text |
| **CORS** always exposes `WWW-Authenticate` and `Mcp-Protocol-Version`, and `createBridge` takes a `cors` option for `cors()` | Nothing; headers you add to `exposedHeaders` are kept |
| **Nullable fields keep `\| null` in the generated client** when your `tsconfig.json` doesn't set `strict` | Regenerate the client and handle the `null`, or set `strict: false` |
| **A stopping server waits 8 seconds.** After SIGINT or SIGTERM, calls still running after that are cut off, and a second signal ends the process at once. 4.x waited for every call to finish | Move longer work into a background job, or make it safe to repeat |
| **Log lines changed.** `ERROR` or `REFUSED` comes before `ARGS` and `CONTEXT`, which are cut at 10,000 characters. A `REFUSED`, `ARGS` or `CONTEXT` line is always one line: line breaks and control characters in it become a space. An MCP request the SDK refuses as malformed logs at most one `MCP | REFUSED ::` line, without a stack. A request whose client left is logged as `aborted` | Update log parsers |
| **The `REQ` line shows `req.ip`**, the address Express's `trust proxy` setting picks. 4.x showed the first `X-Forwarded-For` entry, which any caller can set, so behind a proxy without `trust proxy` the line now shows the proxy's address | Behind a proxy, set `trust proxy` as [Run it in production](#run-it-in-production) says |

---

## Upgrading from v3

v4 unified the LLM and MCP tool paths behind two functions and a single `toolMode` option. Make these changes first, then follow [Migrating from 4.x](#migrating-from-4x).

| v3                                                  | Now                                                          |
| --------------------------------------------------- | ------------------------------------------------------------ |
| `toolsFormat` option / `GET /bridge/tools` endpoint | Build the list in code: `getTools(entries, { toolMode, format })` |
| `toLLMTools(entries, { format })`                   | `getTools(entries, { toolMode: 'attach_all', format })`      |
| `getMetaTools({ format })`                          | `getTools(entries, { toolMode: 'on_demand', format })`       |
| `handleMetaToolCall(...)` / direct `toolUse(...)`   | `handleToolCall(bridge, entries, toolCall, { toolMode: 'on_demand', req })` |
| `{ handler, ...types.fetch }` + separate `types.ts` | One `defineEntry({ ... })` object, mapped 1:1 in `entries`   |

---

## Developer

Built and maintained by [neilveil](https://github.com/neilveil). If Typed Bridge saves you a codebase, drop a star.
