# 01 — Server & Session Architecture (Agent 1A scout)

Repo: `/home/redking/aesir-opencode` (OpenCode **v2.5.1**, Bun workspaces, `packageManager: bun@1.4.4` root `package.json:8`).
Scope inspected: `packages/server`, `packages/cli`, `packages/core`, `packages/ai`, `packages/protocol`, `packages/schema` (wire contracts), `packages/app` (client usage).

**TL;DR decisions**

| Question | Answer |
|---|---|
| HTTP framework | **Effect HttpApi** (`effect/http-api`) on `@effect/platform-node` `NodeHttpServer`. No Hono import exists in `packages/server|cli|protocol` (root catalog pins `hono@4.13.13`, `package.json:82`, unused by these packages). |
| Boot entry | CLI `serve` command → `ServerProcess.run` (`packages/cli/src/server-process.ts`) → `ServerProcess.start` (`packages/server/src/process.ts:56`). |
| Random port | `--port 0` is a first-class value (schema `0..65535`); OS assigns ephemeral port; bound URL from `HttpServer.formatAddress(server.address)`. |
| SPA at `/` | Reuse the production **Transform** seam (`packages/cli/src/services/web-ui.ts`) that `serve` already wraps around the API dispatch. `/api/*` delegation is untouched. |
| Session/MCP/permissions | Pure HTTP API (`/api/session…`, `/api/experimental/mcp/:server`, `/api/event` SSE). No new core code needed for the Aesir flow. |
| Recommended delta | New `opencode aesir` subcommand (3 files created, 2 edited) calling `ServerProcess.start` directly, mirroring `packages/cli/test/web-ui.test.ts:31-42`. Typed protocol routes are an optional Phase 2. |

---

## 1. Boot: `opencode serve` → bind `127.0.0.1:<port>` (incl. port 0) → printed URL

### 1.1 CLI wiring (how any subcommand is added)

- Entry: `packages/cli/src/index.ts:54-116` — `Runtime.handlers(Commands, {...})` maps command names to lazy loaders; `serve: () => import("./commands/handlers/serve")` at **line 115**. Dispatched at line 147 via `Runtime.run(Commands, Handlers, …)` under `NodeRuntime.runMain` (lines 188-200).
- Command specs: `packages/cli/src/commands/commands.ts` (Effect CLI `Flag`/`Argument`, built by `Spec.make`, `packages/cli/src/framework/spec.ts:27-62`).
- `serve` spec: **`commands.ts:634-650`** — `hostname: Flag.String optional`, `port: Flag.Int` with `Schema.isBetween({minimum:0, maximum:65_535})` **optional** (line 638-641), `cors` repeatable, `service`/`stdio` booleans.
- Handler: `packages/cli/src/commands/handlers/serve.ts:6-17` — `Runtime.handler(Commands.commands.serve, …)` unwraps `Option`s and calls `ServerProcess.run({mode, hostname, port, cors})`. (`Runtime.handler` is typed identity, `packages/cli/src/framework/runtime.ts:57-62`; lazy loading/routing at lines 64-113.)
- Port-flag parsing is unit-tested incl. `0`: `packages/cli/test/serve-port.test.ts:7-36`.

### 1.2 `ServerProcess.run` (CLI) → `start` (server)

`packages/cli/src/server-process.ts`:

| Line | What |
|---|---|
| 23-30 | `Mode = "default" \| "service" \| "stdio"`, `Options {mode, hostname?, port?, cors?}` |
| 72 | `hostname = options.hostname ?? config.hostname ?? "127.0.0.1"` |
| 73 | `port = options.port ?? config.port ?? (mode==="service" ? ServiceConfig.defaultPort() : undefined)` — foreground default is **`undefined`** (see §1.3) |
| 84 | `const { start } = yield* Effect.promise(() => import("@opencode/server/process"))` |
| 91-96 | Password: service → persisted or `randomBytes(32).toString("base64url")`; foreground → `OPENCODE_PASSWORD` / `OPENCODE_SERVER_PASSWORD` (`packages/cli/src/env.ts:10-13`) else random. **Always non-empty.** |
| 99 | `const transform = yield* WebUi.handler()` (§2.3) |
| 101-176 | `start({app, hostname, port, cors, password, pty, database, models, config, instructions, windows, fs}, lifecycle?, transform, () => remote.urls)` — the full `ServerOptions` assembly to copy |
| 226-228 | `url = HttpServer.formatAddress(server.address)`; prints `server listening on ${url}` (or JSON `{"url":…}` in stdio mode); prints `server password …` only when foreground **and** no env password was set |
| 229-233 | Lifetime: service → `yield* server.shutdown`; stdio → wait stdin close; default → `Effect.never` (lives until SIGINT/SIGTERM interrupts `runMain`) |

`packages/server/src/process.ts` `start(options, lifecycle?, transform?, remoteURLs?)` (signature **line 56-61**, `Transform = (app)=>App` line 46, `Lifecycle` lines 33-38):

- Line 62-63: **fails if `!options.password`** — password is mandatory on this path.
- Line 64-65: `hostname ?? "127.0.0.1"`; `port = Option.fromNullishOr(options.port)` (0 → `Some(0)`).
- Line 89-97: serves `(transform ? transform(app) : app)` piped through `RequestSite.middleware`, compression, CORS (`isAllowedCorsOrigin`, §2.4) via `NodeHttpServer`.
- Lines 122-160 (`boot`): builds routes (`createRoutes`, §2.1) in a forked scope, sets `status.ready` (150), returns `{ address: bound.http.address, shutdown: shutdown.await, remoteAccessDenied, updateAvailable, updated }`. With no `lifecycle`, `start` returns as soon as boot completes (line 178) — i.e. **returned ⇒ routes ready**, ideal for doing setup calls (§3) before announcing the URL.
- Pre-router gate `dispatch` (lines 213-254): 503 `service_starting` until ready (except authenticated `GET /api/info`, lines 230-233, 267-281); 401 via `unauthorizedResponse` otherwise (lines 241-250). Shutdown finalizers close scopes + `server.closeAllConnections()` (lines 103-118).

### 1.3 Port semantics (the part that bites)

`listen()`/`bind()`, `packages/server/src/process.ts:182-205`:

- Port **specified** (incl. `0`): `bind(hostname, port)` once — `NodeHttpServer.make(() => server, {port, host})` (line 197). `0` ⇒ kernel ephemeral port. Proven by tests using `port: 0` + `HttpServer.formatAddress(server.address)` then real `fetch`: `packages/cli/test/web-ui.test.ts:31-43`, `packages/server/test/process.test.ts:12-32`, fixture `packages/server/test/fixture/server.ts:5-20`.
- Port **omitted**: scan upward from **4096** on `EADDRINUSE` (lines 184-189). This is the `opencode serve` foreground default — *not* random.
- Service mode default: `ServiceConfig.defaultPort()` = `0xc0de` (49374) hashed by channel (`packages/cli/src/services/service-config.ts:56-70`) — do not use for Aesir.

**Aesir rule:** always pass explicit `port: 0` (CLI flag `--port 0` or `Flag.Int` default). Never omit.

### 1.4 Exposing the bound URL

Returned `server.address` (`NetAddress.SocketAddress`) → `HttpServer.formatAddress` → `http://127.0.0.1:<actualPort>`. Parse contract for the SETI launcher: stdout line `server listening on http://127.0.0.1:NNNNN` (existing `server-process.ts:227`). Aesir adds a `aesir scratch <abs path>` line (§5).

### 1.5 Shutdown (clean Stop)

- In-process: `start` runs inside a caller `Scope`; closing/interrupting that scope runs finalizers (connection close, app-scope close, lines 106-118). The `shutdown` latch (line 66, returned as `shutdown.await`) is the *service-registration* release mechanism (passed to `lifecycle.onListen`, lines 103-109; consumed by `ServiceRegistration.register`, `server-process.ts:155-172`) — not needed for embedded use.
- Precedent for signal→abort wiring: `packages/cli/src/commands/handlers/run.ts:15-42` — SIGINT/SIGTERM interrupt the handler fiber; an `AbortController` cancels the session+jobs and the process waits for it (comment lines 15-16). Copy this shape in the `aesir` handler: add_finalizer → loopback `POST …/interrupt` (§3.6) → close scope.
- Session-level cancel is an HTTP call, §3.6 — independent of process shutdown.

Alternative embed (no listener): `ServerFetch.make(options)` returns a web-standard `(Request)=>Promise<Response>` handler (`packages/server/src/fetch.ts:91-93`; semantics doc lines 69-90). Usable under `Bun.serve({port:0})` for tests/workerd, and `createEmbeddedRoutes` (`packages/server/src/routes.ts:152-164`) serves without Basic auth ("embedder owns access control"). **Not recommended for Aesir**: the SPA-at-`/` Transform (§2.3) only exists on the `process.ts` path, and no-password mode would need its own auth front.

---

## 2. Routes, SSE, static files

### 2.1 How routes are defined (protocol ⇄ server split)

Dependency direction: `@opencode/schema <- @opencode/protocol <- @opencode/server <- @opencode/cli`.

1. **Protocol** (`packages/protocol/src/`): endpoint contracts. `api.ts:169-211` (`makeApiFromGroup`) builds `HttpApi.make("server")` and `.add(...)`s one `HttpApiGroup` per domain; `makeDefaultApi` (lines 242-267) is what server uses. Each group file follows one pattern, e.g. `packages/protocol/src/groups/server.ts:43-81`: `HttpApiGroup.make("server.server").add(HttpApiEndpoint.get("server.info", "/api/info", {success: ServerInfo})…)`.
2. **Server wiring**: `packages/server/src/api.ts:6-12` — `Api = makeDefaultApi({locationMiddleware, formLocationMiddleware, sessionLocationMiddleware})`.
3. **Handlers** (`packages/server/src/handlers/*.ts`): `HttpApiBuilder.group(Api, "server.session", handlers => …)` with `.handle("session.create", ctx => …)` / `.handleRaw(…)` for SSE/WebSocket. All groups merged in `packages/server/src/handlers.ts:38-72` (`Layer.mergeAll(…)`), with `EventHandler` provided the `EventFeed` (line 64).
4. **Router assembly**: `packages/server/src/routes.ts:258-284` — `HttpApiBuilder.layer(Api, {openapiPath: "/openapi.json"})`, provided with middleware layers (location `layer`, `authorizationLayer`, schema-error, auth `ServerAuth.Config.configLayer({password})` line 173), `HttpRouter` with `maxParamLength: 512` (lines 270-273, so long MCP server names route).

### 2.2 Adding a custom route — pick by need

| Option | Files | When |
|---|---|---|
| **A. Transform interception (recommended for Aesir)** | New transform in CLI (like `web-ui.ts`); zero protocol/server changes | SPA assets, `/aesir/*` health/config GETs, token-injected `index.html`. Path-whitelist only; delegate everything else. |
| **B. Typed HttpApi group** | New `packages/protocol/src/groups/aesir.ts`; `.add(makeAesirGroup(…))` in `packages/protocol/src/api.ts` beside line 181 (mcp); new `packages/server/src/handlers/aesir.ts` (`HttpApiBuilder.group(Api,"server.aesir",…)`, cf. `handlers/mcp.ts:25`); add to `Layer.mergeAll` in `packages/server/src/handlers.ts:38-72` | Server-side orchestration endpoints needing typed client/schema (e.g. `POST /api/aesir/run`). Note location-middleware variant pattern `makeMcpGroup(locationMiddleware)` (`protocol/src/groups/mcp.ts:24-27`) vs plain `ServerGroup` (`groups/server.ts:43`). |
| C. Raw handlers via `handleRaw` | Inside an existing/new group | SSE/WebSocket upgrades (see §2.3). |

### 2.3 SSE event stream (`GET /api/event`)

- Contract: `packages/protocol/src/groups/event.ts:67-82` — `GET /api/event`, `success: HttpApiSchema.StreamSse({data: EventSchema})`; query `types` (lines 46-61) is `ArrayEnsure` of **known event-type literals** (plus `rpc.*` template) — omit `types` for the full firehose and filter client-side.
- Handler: `packages/server/src/handlers/event.ts:8-43` — `handleRaw("event.subscribe", …)`; first frame is synthetic `server.connected` with `data: {stream: <subscription-id>}` (lines 18-24); heartbeat `: heartbeat\n\n` every 15 s (line 28); headers `text/event-stream`, `Cache-Control: no-cache, no-transform`, `X-Accel-Buffering: no`.
- Feed: `packages/server/src/event-feed.ts` — `Interface.subscribe(types?)` (lines 23-28), frame format `data: ${JSON}\n\n` (lines 43-45), per-subscriber queue capacity **4096**, overflow fails that stream (lines 8, 66-70). Contract is volatile: "events during disconnection are missed" (`protocol/src/groups/event.ts:76-77`) → after reconnect, re-read state (§3.5), never trust SSE alone.
- Envelope (all events): `{id: "evt_…", type, created, data, location?, metadata?}` (+ `durable:{aggregateID,seq,version}` on durable ones) — `packages/schema/src/event.ts:67-78,90-150`. Public types = `EventManifest.ServerDefinitions` (`packages/schema/src/event-manifest.ts:78-89`), which includes session (`…/session-event.ts:681-735`), `session.status` (`session-status-event.ts:35-43`), `permission.asked/replied` (`schema/permission.ts:45-54`), `mcp.status.changed`/`mcp.tools.changed` (`schema/mcp-event.ts:6-27`, manifest lines 86-88).
- Browser auth: `EventSource` cannot set headers. Accepted alternatives: (a) `?auth_token=` query — `packages/server/src/middleware/authorization.ts:20,56-62` decodes `auth_token` as base64 `user:password` (the stock app strips it from the URL, `packages/app/src/entry.tsx:47-48`); (b) **preferred**: fetch + `ReadableStream` reader with `Authorization` header (how the stock app consumes it via `@opencode/client`, `packages/app/src/runtime/server/client.tsx:88-145`). Loopback + header avoids token-in-URL.

### 2.4 Static SPA at `/` without breaking `/api`

Production mechanism — `packages/cli/src/services/web-ui.ts` `WebUi.handler(options?)` (lines 7-33) returns a `Transform` `(api) => Effect`:

- **Bypass list (lines 20-30):** `/api`, `/api/…`, `/auth/…`, `/openapi.json` (and malformed `//…`) delegate to the API app untouched; `RouteNotFound` → clean 404. Everything else is served **before authentication** (comment line 19) from the asset map, with SPA fallback to `index.html` (`serveUI`, lines 35-70: `_assets/`/`icons/` miss → 404 `no-store`; unknown paths → index; non-GET/HEAD → 405; immutable 1-year cache except html/`sw.js`; fixed CSP lines 88-97 — note `connect-src * data: blob:` permits same-origin fetch/SSE, but inline `<script>` is blocked except the hashed theme script, so ship JS as external files).
- Assets: `packages/cli/src/app-assets.ts:12-24` (`load()`) — embedded archive (`virtual:opencode-app-assets`, baked by `packages/cli/script/build.ts:78-95`) else, in local dev, `packages/app/dist` from disk (lines 26-42). Injection seam: `WebUi.handler({assets, brotli})` accepts a custom `AssetMap` — proven in `packages/cli/test/web-ui.test.ts:21-42` where a fake SPA + `port: 0` server assert `/` 200 pre-auth and `/api/*` 401 pre-auth / 200 with Basic auth.
- Already wired into `serve`: `server-process.ts:99` → `start(…, transform, …)` (line 174).

**Aesir implications:** serve the 1-page SPA via a custom `Transform` of the same shape (or `WebUi.handler({assets: aesirAssets})` directly), with two hard rules: (1) never intercept `/api`, `/auth`, `/openapi.json` prefixes — delegate byte-for-byte, including the `RouteNotFound`→404 mapping; (2) whitelist Aesir asset prefixes in the transform and 404 (don't index-fallback) unknown asset-looking paths, otherwise typos silently return HTML (stock behavior `web-ui.test.ts:234-240`).

### 2.5 Cross-cutting gates (affect every Aesir call)

- **Auth:** Basic `opencode:<password>` (username fixed, `packages/server/src/auth.ts:20-23`; enforcement `packages/server/src/middleware/authorization.ts:107-158`). Also accepts pairing session cookie / `?auth_token=` (§2.3). Loopback SPA must carry the per-launch password (§5 token injection); HTML itself is public pre-auth by design.
- **CORS:** `packages/server/src/cors.ts:11-20` — `http://localhost:*` and `http://127.0.0.1:*` always allowed; extra origins via `options.cors` (`--cors` flag). Same-origin SPA needs nothing. Preflight handled by middleware (`packages/server/test/process.test.ts:31-44`).
- **Location routing:** location-scoped routes (model, mcp) resolve the directory from `?location[directory]=<abs>` or `x-opencode-directory: <encodeURIComponent(abs)>` header, else server cwd (`packages/server/src/location.ts:57-65`; query schema `packages/protocol/src/groups/location.ts:6-15`). **Session-scoped routes derive location from the session row and ignore the caller's location** (`packages/server/test/fetch.test.ts:564-566` comment; prompt carries `.middleware(sessionLocationMiddleware)`, `protocol/src/groups/session.ts:405`). Directory must exist when first location-scoped call boots it, else `404 LocationNotFoundError` (`fetch.test.ts:56-61`).
- **Readiness:** `GET /api/info` → `{version,pid,hostname?,urls,paths:{tmp},capabilities}` (`protocol/src/groups/server.ts:5-22,45-54`; handler `packages/server/src/handlers/server.ts:24-36`). Use as SPA readiness/audit probe.

---

## 3. Programmatic flow: session + NWN2 MCP + locked-down permissions + events + abort

All calls below are plain HTTP against the §1 server. `BASE` = bound URL, `AUTH = "Basic " + b64("opencode:" + password)`, `SCRATCH` = absolute scratch dir (created before step 2; becomes the session location). Location-scoped calls carry `?location[directory]=encodeURIComponent(SCRATCH)`.

### 3.1 Pick a model (validate before creating the session)

`GET /api/model?location[directory]=…` → `{location, data: Model.Info[]}` (`packages/protocol/src/groups/model.ts:17-31`; `Model.Info` fields `id/modelID/providerID/…`, `packages/schema/src/model.ts:145-191`). Also `GET /api/model/default` (lines 33-46). The snapshot "may precede initial plugin settlement" (line 28) → poll until the desired `providerID/id` appears (retry pattern `packages/server/test/fetch.test.ts:193-197`). Wire format for a model ref is `{providerID, id, variant?}` (`schema/model.ts:20-45`, parser for `"provider/model#variant"` at lines 28-42). Provider credentials are server-global config (`OPENCODE_CONFIG_DIR` etc., `server-process.ts:122-134`) — Aesir performs no provider auth itself; a missing provider surfaces as `session.execution.failed`.

### 3.2 Attach the NWN2 Streamable-HTTP MCP server (before prompting)

Attach it from the **CLI handler process** (loopback, after `start` returns) — the Bearer token never enters the SPA (§5):

```http
PUT /api/experimental/mcp/nwn2?location[directory]=<SCRATCH>
Authorization: Basic …
Content-Type: application/json

{"config":{"type":"remote","url":"https://nwn2.dnd35tools.top/mcp",
 "headers":{"Authorization":"Bearer <AESIR_NWN2_MCP_TOKEN>"},"oauth":false,"protocol":"auto"}}
```

- Contract: `packages/protocol/src/groups/mcp.ts:42-59` (`PUT /api/experimental/mcp/:server`, payload `{config: Mcp.ServerConfig}`); handler `packages/server/src/handlers/mcp.ts:40-47` → `Mcp.Service.add` "connecting it immediately".
- Schema: `RemoteConfig` `packages/schema/src/mcp.ts:57-76` — `{type:"remote", url, headers?:Record<string,string>, oauth?:…|false, disabled?, codemode?, timeout?, protocol?, pool?}`. `protocol:"auto"` (default, lines 19-24) probes MCP `2026-07-28` then falls back to legacy.
- Transport proof: remote targets dial with **`StreamableHTTPClientTransport`** and pass `config.headers` verbatim as `requestInit.headers` (`packages/core/src/mcp/client.ts:604-608`; import line 14). The Bearer header therefore reaches `https://nwn2.dnd35tools.top/mcp` unchanged on every request. `oauth:false` skips OAuth-integration registration (`packages/core/src/mcp/index.ts:595`) so no `needs_auth` detour occurs for a static token.
- Quirk: unless `codemode:false`, the dial URL gains `?codemode=false` with one retry at the bare URL on 400/404 (`packages/core/src/mcp/target.ts:63-68`; `client.ts:634-639`). Harmless; don't be surprised by it in logs.
- Wait for ready: poll `GET /api/mcp?location[directory]=…` (`protocol/src/groups/mcp.ts:28-41`; `handlers/mcp.ts:33-39`) until `data[]` contains `{name:"nwn2", status:{status:"connected"}}` (status union `schema/mcp.ts:81-128`), or watch SSE `mcp.status.changed`/`mcp.tools.changed`. Tool discovery is async — prompting before `connected` risks a first step without NWN2 tools (only a 2 s startup grace exists, `packages/core/src/mcp/index.ts:167-168`). Reconnect if needed: `POST /api/experimental/mcp/:server/connect` (`protocol/src/groups/mcp.ts:77-91`); remove: `DELETE …/mcp/:server` (lines 61-75).

### 3.3 Create the session (location = scratch, model, permissions)

```http
POST /api/session
{"title":"Aesir NWN2 run","model":{"providerID":"<provider>","id":"<model>"},
 "location":{"directory":"<SCRATCH>"},"permissions":[ …§3.4… ]}
→ 200 {"data": { "id":"ses_…", "model":{…}, "location":{…}, "permissions":[…], … }}
```

Contract `packages/protocol/src/groups/session.ts:194-228` (payload fields lines 196-217: optional `id` — idempotent return if exists, `parentID`, `title`, `agent`, `model`, `location`, `metadata`, `permissions`); handler `packages/server/src/handlers/session.ts:126-145` (defaults location to server cwd only when omitted — **always send it**). Response shape `packages/schema/src/session.ts:32-63`. Later adjustments: `POST /api/session/:id/model` `{model}` (protocol lines 332-345), `PATCH /api/session/:id` `{permissions|title|metadata|archived}` (lines 346-367; handler `handlers/session.ts:288-291`).

### 3.4 Permission lockdown (`Permission.Ruleset` at session create)

Schema `packages/schema/src/permission.ts:56-67`: `Rule = {action: string, resource: string, effect: "allow"|"deny"|"ask"}`, `Ruleset = Rule[]`. Semantics (`packages/core/src/permission/policy.ts`): session rules layer **after** agent rules, **last matching rule wins** (lines 104-135; session note `schema/session.ts:60-61`); wildcard `*`→`.*`, `?`→`.`, trailing `" *"` also matches the bare prefix (`packages/core/src/util/wildcard.ts:4-15`); unmatched ⇒ **`ask`** (policy line 134) — anything not explicitly allowed will stall on a permission prompt unless the SPA rejects it (§3.5). Session `deny` beats saved approvals (fallback layer never overrides deny/allow, policy lines 97-102,125-129).

Concrete Aesir ruleset (order matters per-action; `shell` deny must follow the two allows):

```json
[
  {"action":"edit","resource":"*","effect":"allow"},
  {"action":"read","resource":"*","effect":"allow"},
  {"action":"grep","resource":"*","effect":"allow"},
  {"action":"glob","resource":"*","effect":"allow"},
  {"action":"shell","resource":"nwn2check *","effect":"allow"},
  {"action":"shell","resource":"nwn2lint *","effect":"allow"},
  {"action":"shell","resource":"*","effect":"deny"},
  {"action":"webfetch","resource":"*","effect":"deny"},
  {"action":"websearch","resource":"*","effect":"deny"},
  {"action":"external_directory","resource":"*","effect":"deny"},
  {"action":"question","resource":"*","effect":"deny"},
  {"action":"nwn2_*","resource":"*","effect":"allow"}
]
```

Why this exact shape (all verified in core):

- **Shell action is `shell`, not `bash`** (tool registered as `"shell"`, `packages/core/src/tool/plugin/shell.ts:33`). Each subcommand is permission-checked separately with resource = its full command text (`packages/core/src/shell/permissions.ts:52-58`), so `nwn2check a.nss && rm x` still denies on `rm`. `"nwn2check *"` also matches bare `nwn2check` (wildcard trailing-`" *"` rule). Unscannable commands (eval etc.) are **denied** when any shell deny exists (`permissions.ts:35-38`). Residual risk: the allow is prefix-based — argument content/redirects are not constrained beyond the external-directory check on directory arguments; `nwn2check`/`nwn2lint` must be trusted binaries.
- **Edit confinement = location + external deny, not path patterns.** File tools ask `external_directory` *before* `edit` for outside paths (`packages/core/src/tool/plugin/write.ts:3-5`; `edit`/`patch` share permission action `"edit"`, `write.ts:50-52`, `packages/core/src/tool/plugin/patch.ts:70-72`). Paths inside the session cwd resolve to *relative* resources with **no** external request (`packages/core/src/file-access.ts:264-281`); outside paths produce an `external_directory` resource `<abs-dir>/*` (lines 287-297, 322-336) which the blanket deny kills first. Hence: session `location = SCRATCH` + `edit:"*"` allow is confined. (If location were the repo root instead, edit resources would be scratch-relative and you'd need `"SCRATCH_REL/*"` allows + `"*"` deny — don't do that.) Note resolution is lexical (`file-access.ts:94-102`) — symlink escapes are a residual risk.
- `read` allowed `"*"` is still confined by the preceding `external_directory` deny for outside paths; `question` denied so the agent can never block awaiting a human (`packages/core/src/plugin/agent.ts:76` precedent).
- `webfetch`/`websearch` deny also covers Code-Mode `fetch` (same action, `packages/core/src/codemode/fetch.ts:48-60`).
- **MCP tools:** permission action = `<normalizedServer>_<normalizedTool>` (`packages/core/src/tool/mcp.ts:28-30,105-111`; name normalization `packages/core/src/tool/runtime.ts:403-408`). Server `nwn2` ⇒ prefix `nwn2_*`. Verify against the first `permission.asked`/`session.tool.input.started` (§3.5) and adjust if the server name normalizes differently.
- Leave full Code Mode off (default): its `execute` action is not allowlisted here and would `ask`-stall (`packages/core/src/plugin/agent.ts:101-104`).

### 3.5 Send prompt, observe, complete

```http
POST /api/session/:sessionID/prompt     {"text":"…NWN2 task…","metadata":{"aesirRunId":"…"}}
→ 200 {"data": <SessionInbox.User>}   ← queued ack ONLY, agent still running
```

Contract `packages/protocol/src/groups/session.ts:382-414` (payload `:390 PromptInput` = `{text, files?, agents?, skills?}`, `packages/schema/src/prompt-input.ts:28-33`; description line 411 warns ack≠finish; `resume:false` queues without starting, lines 397-400; handler `packages/server/src/handlers/session.ts:323-361`).

Completion = first of (recommended: **wait endpoint + message fetch**, SSE for live UI):

1. `POST /api/experimental/session/:sessionID/wait` — blocks until idle in this process (`protocol/src/groups/session.ts:530-543`; handler `handlers/session.ts:482-488`). Abort with the fetch `AbortController`.
2. SSE (§2.3) terminal events filtered by `data.sessionID`: `session.execution.succeeded|failed|interrupted` (`packages/schema/src/session-event.ts:244-264`), `session.status` idle (`session-status-event.ts:35-43`). Live text: `session.text.delta` (ephemeral) / `session.text.ended` (durable full text, `session-event.ts:420-443`); tools: `session.tool.input.started {name}` → `session.tool.called` → `session.tool.success|failed` (lines 493-597); steps `session.step.*` (lines 333-406). **Permission prompts:** `permission.asked` (`schema/permission.ts:45-54`) — SPA must auto-reply `POST /api/session/:id/permission/:requestID/reply {"decision":"reject"}` (`protocol/src/groups/permission.ts:145-163`; handler `packages/server/src/handlers/permission.ts:86-95`) for any action outside §3.4 auto-allows, or the run hangs.
3. Result text: `GET /api/session/:sessionID/message?type=assistant&limit=1` (desc newest-first default, `packages/protocol/src/groups/message.ts:100-118`; handler `packages/server/src/handlers/message.ts:31-82`) or poll `GET /api/session/active` until the id disappears (`protocol/src/groups/session.ts:265-276`). After any SSE reconnect, re-run the wait/message fetch (volatile stream, §2.3).

### 3.6 Abort on Stop (clean)

```http
POST /api/session/:sessionID/interrupt        → 200 {"interrupted": true|false}
```

Contract `packages/protocol/src/groups/session.ts:801-824` (``interrupted:false`` = nothing was running in this process; `?resume=true` continues steer items — **omit it for Stop**); handler `handlers/session.ts:680-686` → `Session.interrupt` (accepts asynchronously; cleanup settles in the execution fiber, `packages/core/src/session/execution.ts:36-41`). Sequence for the SPA Stop button: (1) `AbortController.abort()` the wait/SSE fetch, (2) `POST …/interrupt`, (3) await `session.execution.interrupted {reason:"user"}` (`session-event.ts:258-263`) or a fresh `…/wait` return before starting another run. Still-queued (undelivered) input: `DELETE /api/session/:id/inbox/:inboxID` (`protocol/src/groups/session.ts:677-689`). Process exit additionally interrupts via scope close (§1.5).

---

## 4. Build & test (`bun`, workspaces)

Root `package.json`: `dev` → `bun run --cwd packages/cli src/index.ts` (line 10); `typecheck` via turbo (line 23); root `test` deliberately fails — *"do not run tests from root"* (line 34). Turbo: `build`/`typecheck`/`test` tasks depend on `transit` (`turbo.json:14-59`); workspace packages export `./src/*.ts` directly (`packages/server/package.json:18-20`), so tests need no prior build.

| Task | Command |
|---|---|
| Install | `bun install` (repo root) |
| Dev server (stock) | `bun run dev serve --port 0` (args pass through to CLI `src/index.ts`) |
| Dev (Aesir, proposed) | `bun run dev aesir --port 0` |
| Typecheck (all) | `bun run typecheck` · per-package: `bun run --cwd packages/server typecheck` (= `bun check --no-script -b`, `packages/server/package.json:25`), `…/typecheck:tsc` (= `tsc -b`, line 26); same pair in `packages/cli/package.json:25-26` |
| Server tests | `bun run --cwd packages/server test` → delegates to `packages/core/script/test.ts` (`packages/server/package.json:24`): isolated `HOME`/tmp per shard, `--timeout=30000 --only-failures`, sharded unless a file arg is given (then single-process) — e.g. `bun run --cwd packages/server test test/process.test.ts` |
| CLI tests | `bun run --cwd packages/cli test` (direct `bun test --timeout 30000 --only-failures --parallel=2 --no-isolate`, `packages/cli/package.json:24`); single file: `bun test --timeout 30000 test/web-ui.test.ts` from `packages/cli/` |
| Server build | `bun run --cwd packages/server build` → `packages/server/script/build.ts`: `tsc -p tsconfig.build.json` then `Bun.build` all `src/**/*.ts`, target node/esm/external/splitting → `dist/` |
| CLI binary (dev, host only) | `cd packages/cli && bun run script/build.ts --single [--skip-web-ui]` → `dist/cli-<os>-<arch>/bin/opencode` (`packages/cli/script/build.ts:31-37,66-72,199-252`; default without `--single` cross-compiles all targets) |
| Smoke | `curl -s -u opencode:<pw> $URL/api/info` → 200 JSON; `curl -s $URL/` → SPA HTML unauthenticated |

Relevant existing suites to extend/run for Aesir changes: `packages/cli/test/serve-port.test.ts` (flag parsing), `packages/cli/test/web-ui.test.ts` (transform/port 0), `packages/server/test/process.test.ts` (auth/CORS/SSE behind transform), `packages/server/test/fetch.test.ts` (embedded handler), `packages/server/test/fixture/server.ts` (boot fixture to copy).

Note on `packages/ai`: provider/model runtime only ("Independent of Session", `packages/ai/AGENTS.md`). Aesir touches it not at all — model availability/auth is whatever the server's existing provider config provides (§3.1).

---

## 5. Minimal-delta punch list for `opencode aesir`

**Create**

1. `packages/cli/src/commands/handlers/aesir.ts` — `Runtime.handler(Commands.commands.aesir, …)` mirroring `handlers/serve.ts:6-17`, but calling `ServerProcess.start` **directly** (test pattern `web-ui.test.ts:31-42`): generate password (`randomBytes(32).toString("base64url")`, cf. `server-process.ts:96`), `hostname:"127.0.0.1"`, `port: <flag ?? 0>`, copy the options assembly from `server-process.ts:101-151` (app/db/models/config env toggles), `databasePath(global.data)`. Run inside `Effect.scoped`; addFinalizer → loopback interrupt (§3.6) → (scope close stops listener). After `start` returns (boot complete): `mkdir scratch` (flag or `mkdtemp(os.tmpdir()/aesir-)`), loopback `PUT …/mcp/nwn2` with Bearer from env `AESIR_NWN2_MCP_TOKEN` (§3.2; skip+warn if unset — token is **not** a CLI arg, cf. secret-redaction precedent `packages/cli/src/index.ts:47-52`), poll until `connected`, then print `server listening on <url>` + `aesir scratch <dir>`. No service registration, tunnel, or retained-image logic.
2. `packages/cli/src/services/aesir-ui.ts` — `Transform` cloned from `web-ui.ts:15-32`: delegate `/api`, `/api/…`, `/auth/…`, `/openapi.json`; serve Aesir assets (whitelist, SPA fallback to its `index.html`, GET/HEAD only); replace a `__AESIR_CONFIG__` placeholder in the served HTML with `{token, scratchDir, mcpServer:"nwn2"}` (JSON). Threat model: loopback bind only — token-in-HTML equals the stock server's printed-password exposure (`server-process.ts:228`); never bind non-loopback.
3. `packages/cli/src/services/aesir-assets.ts` — the 1-page SPA as an `AssetMap` (`{"index.html": …, "aesir.js": …}`; external JS file because of the CSP in `web-ui.ts:88-90`), or a `load()` walking a source dir mirroring `app-assets.ts:26-42` for dev. It compiles into the CLI bundle automatically (single-file executable, `packages/cli/script/build.ts:201-252`) — no separate packaging step.

**Edit**

4. `packages/cli/src/commands/commands.ts` — add `Spec.make("aesir", {description:"…", params:{hostname?, port? (0..65535, as serve lines 637-641), scratch?, model?}})` beside `serve` (line 634).
5. `packages/cli/src/index.ts` — add `aesir: () => import("./commands/handlers/aesir")` beside line 115.

**Test (new)** `packages/cli/test/aesir.test.ts` — boot with `port:0` + fake MCP-less config, assert `/` 200 pre-auth, `/api/info` 200 with auth, session create echoes the §3.4 ruleset, shell allow/deny evaluates as §3.4 (via `Permission.evaluate`, cf. `packages/core/test/permission.test.ts:256-263`).

SPA runtime contract (for the frontend agent): fetch model list → ensure MCP `connected` (poll §3.2) → `POST /api/session` (§3.3) → `POST …/prompt` (§3.5) → render SSE `session.text.delta` + `session.tool.*`, auto-reject stray `permission.asked`, Stop → `POST …/interrupt` (§3.6). Auth header on every fetch; SSE via fetch+reader (§2.3).