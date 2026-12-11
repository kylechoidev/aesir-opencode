# 06 — Live End-to-End UI ↔ Backend ↔ Launcher Contract Audit

**Auditor:** Agent 3C · **Date:** 2026-12-11 · **Scope:** `packages/aesir-ui/{app.js,index.html,graph.js}` ↔ `packages/server/src/aesir/{routes.ts,router.ts}` (+ `providers.ts`, `config.ts`, `types.ts`, `process.ts`, CLI `aesir-assets.ts`/`handlers/aesir.ts`) ↔ `aesir-launcher/src/{server.rs,webview.rs,main.rs}`.
**Method:** full source cross-check of every fetch URL/method/header/JSON field/SSE kind, plus **three live boots** of the real server (`PATH="$HOME/.bun/bin:$PATH" bun run --cwd packages/cli src/index.ts aesir --port 0`, isolated `AESIR_DATA_DIR`, `AESIR_LAUNCHER_TOKEN=testtok123`, ports 43651 / 43885 / 45465 / 35725) with curl + raw-socket probes of every endpoint. No code files were edited; this report is the only deliverable. Note: `routes.ts`/`router.ts`/`process.ts` were being actively edited by other agents during the audit — findings reflect the final state re-read at report time; line numbers are approximate.

**Severity key:** **P0** = breaks the shipped launcher flow or a core UI feature for real users. **P1** = broken/misleading field or flow, workaround exists or impact is degraded. **P2** = cosmetic, dead-but-harmless contract, or latent trap.

---

## 0. Verdict summary

| Area | Verdict |
|---|---|
| Static serving (`/`, `/styles.css`, `/app.js`, `/graph.js`) | ✅ 200, non-empty, correct MIME (12,727 / 17,030 / 62,744 / 9,385 bytes), traversal-safe |
| `AESIR_READY` line + health poll + shutdown (launcher `server.rs`) | ✅ Exact match; unauth 401, Bearer **and** Basic 200, clean exit 0 |
| God-mode key memory (Meta→Gemini→Meta) | ✅ Both dummy keys remembered, redacted (`••••1111`/`••••2222`), no raw-key leak in any response |
| Providers list (Meta #1, unrestricted) | ✅ `meta_ember` first, `promotion:null`, `restrictions:[]`; Gemini/Anthropic/OpenAI/OpenRouter/OpenCode Go/DeepSeek/Custom all present |
| **WebView2 authentication of `fetch()` + `EventSource`** | 🔴 **P0** — works only via one fragile native mechanism; the documented cookie bootstrap is dead (see F-01) |
| **`/aesir/progress` shape vs UI** | 🔴 **P0/P1** — server returns `{at, binaries[]}`; UI reads flat counters → community bar stuck at "Underway", helpers always "—" (F-03) |
| **`/aesir/events` SSE delivery** | 🔴 **P1** — snapshot arrives only when a compression codec is negotiated; identity/no-Accept-Encoding clients get **0 bytes forever** (F-02) |
| Standalone (no-token) mode | 🔴 **P1** — page loads, **every** API call 401s, shutdown unreachable; UI shows only the built-in fallback provider list (F-05) |
| Pairing (`/pair/start` live hit!) | ✅ Real coordinator call returned a real device code; `opened:false` so UI `window.open` path works |
| Folder picker IPC (`pick-folder` ↔ `__aesirFolderPicked`) | ✅ Contract matches both shapes (plain string + JSON); needs live WebView2 to confirm end-to-end |
| Caps/workers drift | 🟡 **P2** — config saves 500/7, `pool.caps` keeps reporting 200/50 and overwrites UI inputs (F-08) |

---

## 1. Live verification log (what was actually probed)

Boot: `AESIR_READY http://127.0.0.1:<port>` on stdout, `aesir listening on …` on stderr — exactly what `server.rs::parse_ready_line` tolerates (also normalises `0.0.0.0`/`[::1]`/`localhost`).

| Probe | Result |
|---|---|
| `GET /`, `/index.html`, `/styles.css`, `/app.js`, `/graph.js` (no auth **and** Bearer) | **200, non-empty**, `text/html`/`text/css`/`text/javascript` |
| `GET /nonexistent.js`, `--path-as-is /../…`, `/%2e%2e%2fetc%2fpasswd`, `/..%2faesir%2froutes.ts` | **404, 0 bytes** — traversal containment holds (plain `curl /../etc/passwd` normalises client-side to `/etc/passwd` → SPA fallback 200 HTML, no leak) |
| `GET /aesir/health` no auth / wrong Bearer / HEAD | 200 `{"ok":true,"version":"local"}` / 200 empty / public as designed; `POST` → `405 method_not_allowed` |
| `GET /aesir/{providers,config,status,worker/status,setup/status,gog/detect,events,progress}` unauthenticated | **401** `{"ok":false,"error":"unauthorized"}` + `www-authenticate: Basic` |
| Auth variants on `/aesir/providers` | Bearer ✅200 · Basic `opencode:tok` ✅200 · `X-Aesir-Launcher-Token` ✅200 · `X-Aesir-Token` ❌401 · `?token=` ❌401 · cookie `aesir_launcher_token=` ❌401 · `?auth_token=base64(opencode:tok)` ✅200 · wrong Bearer ❌401 |
| `GET /aesir/providers` | 8 rows in curated order; `selected` = Meta/muse-ember-1.1; `promotion:null`, `restrictions:[]`, Meta `spend_cap:"managed-by-user-in-meta-dashboard"` |
| Config key-memory flow (UI `persistSelection` shapes) | Meta+key saved → Gemini+key saved → back to Meta **without** key ⇒ both `has_api_key:true`, hints `••••1111`/`••••2222`, `modelByProvider` keeps both models; raw dummy keys **absent** from every response; on-disk `config.json` (0600) holds both |
| Custom-provider POST (`provider:{id,base_url,models}` + key) | ✅ `custom` row shows saved `base_url`/`connected:true`; free-text model for Meta also remembered and re-offered first |
| `api_key`-only POST (no provider/model) | ⚠️ **Silently dropped** — response `has_api_key:false` (see F-07) |
| `POST /aesir/providers/test` (dummy Meta key) | `ok:false, status:401, error_code:"auth_failed"` — exactly the UI's `TEST_ERRORS.auth_failed` string |
| `POST /aesir/setup/auto-detect {}` | 200 `{ok:true,found:null,candidates:[]}` (no GoG install on this host) — UI handles |
| `POST /aesir/setup/browse-game {folder}` / `{path}` / `{}` | 200 verify-result / 200 same / 400 `missing_folder` — all UI branches reachable |
| `POST /aesir/pick-folder` (Linux) | 200 `{path:null,folder:null,cancelled:true}` — UI falls back to manual path |
| `POST /aesir/setup/key {api_key:ak_dummy…}` | 200 `{pairing:{state:"paired",key_hint:"ak_…3456"}}` — UI renders Connected (coordinator unreachable-key account refresh is best-effort, `account:null`) |
| `POST /aesir/worker/start` (no setup) | **409 `setup_incomplete`** with "step 1/step 2" wording — matches UI's `/setup/i` 409 branch |
| `POST /aesir/worker/stop` (idle) | 200 `{ok:true,pool:{…paused…}}` |
| `POST /aesir/setup/run {}` | 200 `{started:true,stage:"resolving-python"}` then `/setup/status` shows `running`/`downloading-kit` — async + SSE/poll progression works |
| `GET /aesir/pair/status`, `POST /pair/cancel`, **`POST /pair/start` (live)** | 200 idle / 200 / **200 real device code** `AESIR-H2T6`, `verification_url`, `opened:false`, `interval:5` — full pairing-start contract verified against the production coordinator |
| `GET /aesir/progress` | 200 but shape `{at, binaries[]}` — see F-03 |
| `GET /api/v1/progress` (UI fallback) | **401** both authed-unauthed (stock API auth) — fallback never usable; see F-03 |
| `GET /aesir/events` | Unauth 401 ✅. Bearer+gzip/br: snapshot chunk ~0.1 s ✅. Bearer+identity / no-Accept-Encoding / raw socket: **0 bytes, empty reply** 🔴 (F-02) |
| `POST /aesir/shutdown` unauth → 401 (**server stays up**) ✅; Bearer → 200 ✅; Basic → 200 ✅; process **exits 0** ✅ (both spellings) |
| Standalone boot, **no** `AESIR_LAUNCHER_TOKEN`/`OPENCODE_PASSWORD` | Static 200, health 200, **every `/aesir/*` 401 including shutdown** 🔴 (F-05) |

---

## 2. Endpoint-by-endpoint contract matrix

UI = `app.js` `api()`/`apiAny()`/`EventSource` calls. Server = outer `router.ts` transform → Hono controller in `routes.ts`. Auth column = what the **outer** router accepts before delegation (the inner Hono guard is bypassed by re-presented Bearer — see F-01).

| UI call | Method/headers/body | Server route | Response fields UI reads | Verdict |
|---|---|---|---|---|
| `GET /aesir/status` (`loadStatus`, setup poll 3 s) | GET, `Accept: application/json` | `GET /status` + `/worker/status` | `setup{stage,pct,percent?,message,toolchain_ok,doctor,game}`, `pairing{state,user_code,verification_url,key_hint}`, `account{handle,tier,claims,verified_7d,paused_until}`, `pool{running,phase,matches,bytes,assists,caps}`, `identity{provider_id,model_id}` | ✅ All fields present (values verified live) |
| `GET /aesir/progress` → `/api/v1/progress` | GET 15 s timeout | `GET /progress` → `CoordClient.fetchProgress()` | flat `functions_matched/total`, `bytes_matched/total`, `active_helpers`, `pct` | 🔴 **Server returns `{at,binaries[]}`** — none of the flat fields exist (F-03) |
| `POST /aesir/setup/auto-detect` | POST `{}` 180 s | alias → `detectGog` | `found{ok,folder,verified_files,core_count,…,message}`, `candidates[]` | ✅ (also `GET /gog/detect` same shape) |
| `POST /aesir/setup/browse-game` | POST `{folder}` 120 s; 404-retry `{path}` | `verifyHandler` accepts `folder‖path‖game_dir‖gameDir` | `ok,folder,verified_count,core_count,is_wrong_version,locked_files,mismatched_files,message` | ✅ Server accepts both spellings on first try; the UI's 404-retry is dead code (harmless). Note verify failures return **HTTP 200** with `ok:false` — UI relies on that; consistent |
| `POST /aesir/setup/run` → `/aesir/setup` | POST `{game_dir?}` 60 s | both aliases | fire-and-forget; progress via SSE `setup_progress` + 3 s `/status` poll | ✅ |
| `POST /aesir/setup/pair/start` → `/aesir/pair/start` | POST `{}` | both aliases | `user_code‖code`, `verification_uri_complete‖verification_url‖verification_uri‖url`, `opened` | ✅ All spellings sent; live-verified |
| `POST /aesir/setup/pair/cancel` → `/aesir/pair/cancel` | POST `{}` | both aliases | — | ✅ |
| `POST /aesir/setup/key` → `/aesir/pair/key` | POST `{api_key}` | both aliases; accepts `api_key‖apiKey‖key` | `pairing/account` or refetch status | ✅ |
| `GET /aesir/providers` | GET 20 s | `listProviders` | `providers[].{id‖provider_id,name,company,base_url,env_vars,default_model,models[].{id,name},connected‖has_api_key,custom{base_url_editable,model_input},promotion,restrictions}`, `selected{provider_id,model_id}` | ✅ Full match; Meta #1 ✓ |
| `GET /aesir/config` | GET 15 s | `getConfigView` | `providers[id].{has_api_key,configured,hint}`, flat redacted fields | ✅ (superset: also `hasKey/hint/key_hint/model/base_url`, camelCase mirrors) |
| `POST /aesir/config` | POST `{default_model{provider_id,model_id,variant}, provider?{id,name,package,base_url,models}, game_dir?, api_key?}` | `saveConfig`; 409 if switching while running | redacted view, `applyConfigView` | ✅ for UI shapes; ⚠️ `api_key`-only silently dropped (F-07); caps drift (F-08) |
| `POST /aesir/providers/test` | POST `{provider_id,probe:"models",model_id?,base_url?,api_key?}` | `testProvider` → `testProviderConnection` | `ok,status,latency_ms,models_seen,probe_used,error_code,message` | ✅ All fields incl. both snake+camel aliases; error codes map 1:1 to UI `TEST_ERRORS` |
| `POST /aesir/worker/start` | POST `{workers,max_api_calls_session,max_matches_session,provider_id,model_id,base_url?}` 60 s | `startWorker` (setup gate → 409 `setup_incomplete`; busy → 409 `already_running`) | UI only checks HTTP/error message | ✅ 409 branches match UI regexes (`/setup/i`, generic) |
| `POST /aesir/worker/stop` | POST `{}` | `stopWorker` | — | ✅ |
| `GET /aesir/events` | `new EventSource("/aesir/events")` — **no headers possible** | `streamSSE`; outer router delegates `text/event-stream` raw | kinds: `setup_progress,setup_done,pair_code,pair_done,status,info,tech,error,progress,match,assist,account,snapshot`; fields `id,ts,kind,message,pct,ok,code,url,state,fn_name,unit_size,…,status` | ⚠️ Kinds/fields match 1:1, but **auth + delivery are the problem** (F-01, F-02) |
| `POST /aesir/pick-folder` (browser fallback) | POST `{title,defaultPath}` 120 s | `pickFolder` (Windows PS dialog; null elsewhere) | `path‖folder` | ✅ (Linux → `cancelled:true`, UI prompts manual path) |
| — (launcher only) `POST /aesir/shutdown` | launcher `server.rs`: Bearer then Basic, 6 s | outer router answers directly (never reaches Hono) | `{ok:true}` | ✅ Live: 401 unauth, 200 Bearer, 200 Basic, exit 0 |
| — (launcher only) `GET /aesir/health` | launcher poll 250 ms | outer router (public) | `{ok:true,version}` (+Hono adds `running,pid` on the dead inner copy) | ✅ |

**Dead-but-harmless server surface** (exists, UI never calls): `GET /aesir/gog/detect?folder=`, `POST /aesir/gog/verify`, `GET /aesir/setup/status`, `GET /aesir/pair/status`, aliases `/aesir/start|stop`, `/aesir/setup/pair/status`. All verified live where probed; keep — they are the documented fallback/spec surface.

---

## 3. Findings

### F-01 🔴 P0 — WebView2 `fetch()`/`EventSource` authentication depends on exactly one fragile mechanism; the documented cookie bootstrap is dead code

**The chain as shipped:**

1. `webview.rs::navigate_with_auth` loads the initial document with `Authorization: Basic base64(opencode:<token>)` + `X-Aesir-Launcher-Token: <token>`. The outer static router (`router.ts::createAesirStaticRouter`) **does not check auth at all** — static files are served to anyone (live-verified: 200 with no credentials). So the initial page load needs no credential; the headers only matter for setting up browser state.
2. **`createAesirStaticRouter` (routes.ts) contains a `?token=` → `aesir_launcher_token` cookie bootstrap** (HttpOnly, SameSite=Strict) explicitly written "so EventSource/fetch work". **That router is never mounted in the live server**: `process.ts` uses `createAesirTransform` from `router.ts`, whose static router has no cookie logic, no `?token=` handling, and delegates `/aesir/*` onward. Live proof: `GET /?token=testtok123` → 200 HTML with **no `Set-Cookie`**; cookie-only API requests → **401**; `?token=` API requests → **401**.
3. `webview.rs::install_auth_header_injection` registers a WebView2 `WebResourceRequested` handler that injects `Authorization: Basic …` + `X-Aesir-Launcher-Token` into every same-origin request lacking an Authorization header. **This is the only thing that authenticates `app.js`**: `api()` sends only `Accept`/`Content-Type` (verified: no token reading anywhere in `app.js` — `window.__AESIR_LAUNCHER_TOKEN` is set by `token_initialization_script` but **never read by the UI**), and `EventSource` cannot set headers at all.
4. The injection is **best-effort**: `main.rs` logs a warning and continues on failure ("initial-document headers and the token global still cover the fallback paths" — they do not: document headers don't persist to fetch/EventSource, and the global is unread). If `AddWebResourceRequestedFilter`/`add_WebResourceRequested` fails, the entire UI degrades to permanent 401s with no in-page recovery.
5. The inner Hono guard (`routes.ts::launcherAuthMiddleware` — Bearer/`X-Aesir-Token`/`?token=`/cookie) is **unreachable in production**: `router.ts::delegateToController` re-presents the configured token as Bearer after the outer check, and the Hono app is only ever invoked through that adapter. Its cookie/`?token=` spellings give a false impression of a working bootstrap (they pass Hono-level unit tests, e.g. `routes.test.ts`, while failing live — verified above).

**Additional quirk:** the injected credential is **Basic**, so every subresource/fetch/EventSource passes the outer router via `authorizedRequest` (password = token, since `AESIR_LAUNCHER_TOKEN` doubles as `OPENCODE_PASSWORD` via `aesir-assets.ts`). That path also accepts `?auth_token=base64(opencode:<token>)` ✅200 (stock spelling) — the one query auth that actually works live, and the natural `EventSource` fallback if injection ever fails.

**Impact:** launcher flow works *today* only if WebResourceRequested injection registers. Any wry/WebView2 API change, filter misuse, or future refactor silently bricks all API + SSE for end users (UI shows fallback providers and "Reconnecting…" forever; every button fails with scrubbed 401 messages).

**Fix direction (one of):** (a) UI reads `window.__AESIR_LAUNCHER_TOKEN` in `api()` and appends `?auth_token=<base64>` to the `EventSource` URL; (b) mount the routes.ts cookie bootstrap in the live static router (initial navigation to `origin/?token=<token>`, then strip the query); (c) treat injection failure in `main.rs` as fatal instead of warn-and-continue. Ideally (a)+(c). Also delete or wire-up the dead Hono cookie/`?token=` code so tests stop certifying a fiction.

### F-02 🔴 P1 — `GET /aesir/events` delivers bytes only when compression is negotiated; identity clients hang at 0 bytes

Live matrix (raw sockets + curl, token mode):

| Client | Result |
|---|---|
| Bearer + `Accept-Encoding: gzip` | 200, `content-encoding: gzip`, first byte ~0.09 s, snapshot chunk ✅ |
| Basic + gzip; Bearer + `--compressed` (curl negotiates br) | 200, snapshot ✅ (474-byte chunk verified) |
| Bearer + `Accept-Encoding: identity` | **0 bytes, connection hangs** (8 s socket timeout; curl exit 52 "Empty reply" in one run) |
| Bearer, no Accept-Encoding header | **0 bytes** |
| Raw socket, either credential | **0 bytes** |

So the SSE snapshot+live stream only flows when `HttpMiddleware.compression()` (applied in `process.ts` around the whole served app) decides to compress — evidently the delegated raw `ReadableStream` is buffered by the compression transform until a codec flushes it, and with identity/no-encoding nothing ever flushes. Browser `EventSource` always sends `Accept-Encoding: gzip, deflate, br`, so WebView2 users likely see the stream — but this is luck, not contract: any non-browser client, proxy, or future Chromium encoding change hangs silently, and the UI's reconnect loop will spin at "Reconnecting…" with zero diagnostics. The snapshot event itself is well-formed (`event: snapshot`, `data:{id,ts,kind:"snapshot",status:{…}}`, matching `id:` field) and every kind/field the UI routes on exists server-side.

**Fix direction:** exclude `text/event-stream` from the compression middleware (or flush SSE chunks uncompressed), and/or add an explicit `stream.flush()`/padding comment on connect. Verify with an identity-encoding client in CI.

### F-03 🔴 P1 — `/aesir/progress` shape mismatch: community bar can never render numbers; helpers tile permanently "—"

`AesirController.getProgress()` returns the coordinator's raw payload verbatim. Live response top-level keys: **`at`, `binaries[]`** (per-binary `{binary,units,bytes,verified,verified_bytes,pending,claimed,open}`). The UI parses flat fields — `functions_matched/functions_total`, `bytes_matched/bytes_total`, `active_helpers`, `pct` — **none of which exist**. Summed live: 75,999 units / 64,227 verified (84.5%), 16.29 MB / 7.45 MB bytes (45.7%) — but the UI computes `pct=NaN` and shows "Underway", detail text static, and `state.helpers` stays `null` → tile "—" forever. The UI's fallback `GET /api/v1/progress` is **401 in both auth states** (stock API), so `apiAny` never falls through to it — it only falls through on 404, and it gets 401.

The cached-failure branch of `getProgress()` *does* emit the flat shape (zeros + `cached:true`), so the bug is masked whenever the coordinator is unreachable — the happy path is the broken one.

**Fix direction:** either aggregate in `getProgress()` (sum units/bytes across binaries → `functions_matched`, `bytes_matched`, totals, `active_helpers` from coordinator if present) or teach `loadProgress()` to sum `binaries[]`. Server-side aggregation is preferable (single shape for all clients; also fixes the `cached` branch to reuse the same aggregator).

### F-04 🟡 P1 — Caps drift: saved caps never reach `pool.caps`; UI inputs get overwritten back to 200/50

`POST /aesir/config {max_api_calls_session:500, max_matches_session:7}` → saved ✅ (`maxApiCalls:500` in view). But `GET /aesir/status` still reports `pool.caps {200, 50}`, and `renderPool` writes those values into the caps inputs whenever they aren't focused — so a user who set 500/7 sees the fields snap back to 200/50 on the next snapshot/SSE tick, and `startWorker` sends 200/50 (its own defaults) regardless. Defaults also disagree across the stack: config store defaults **100/20**, pool/caps UI defaults **200/50**, `workers` config default **4** vs UI default **1**. Not data loss (config retains the values; `startWorker` reads body fields), but the displayed effective caps are fiction.

**Fix direction:** seed `pool.caps` from config on status render (or have `getStatus` overlay configured caps), and align the three default sets.

### F-05 🔴 P1 — Standalone mode (`opencode aesir` without launcher env) is a dead shell

With neither `AESIR_LAUNCHER_TOKEN` nor `OPENCODE_PASSWORD` set, `aesir-assets.ts` generates a random server password — but the outer router's `secretsOf` then contains only that password, and **nothing ever reveals it**: no header, cookie, query, stdout line, or UI global carries it (`AESIR_READY` prints only the URL). Live-verified: static + health 200, **every `/aesir/*` 401** (including shutdown — the process cannot be stopped via API), `EventSource` 401s, UI silently uses the built-in fallback provider list and every action errors. The `routes.ts` Hono guard alone would have allowed this mode (`expected=""` → pass-through), but the outer transform in front of it does not — the "no token ⇒ open" behaviour the Hono layer implements is shadowed.

This mode is the documented manual/dev path (`--open`, direct `opencode aesir`). **Fix direction:** decide one contract — either (a) no-token ⇒ aesir routes open (loopback-only trust, matching Hono intent), or (b) print/emit the generated credential (e.g. `?auth_token=` in the ready line / `--open` URL) and have the static router set a cookie. Today it is neither: locked *and* keyless.

### F-06 🟡 P2 — `GET /aesir/health` version field mismatch (launcher ignores it; harmless but confusing)

Outer router: `{ok:true, version}` where version is the app version (`"local"` in dev, `OPENCODE_VERSION` in prod). Inner Hono copy (dead in prod): `{ok, version, running, pid}`. Launcher `wait_for_health` checks only HTTP 200 — fine. Documented contract in `routes.ts` header promises `running`/`pid`; anyone integrating against the doc gets neither from the live server. Align docs or drop the dead handler.

### F-07 🟡 P2 — `POST /aesir/config` silently drops `api_key` when no provider/model accompanies it

Live: `POST {api_key:"orphan-key-…"}` → 200, key **not stored** (`apiKeyByProvider:{}`), no warning. `saveConfig` only persists a key when `effectiveProviderId` resolves (from `default_model`/`provider_id`/`provider.id`). The UI always sends a selection alongside, so end users are unaffected; direct API callers/tests sending key-only updates lose data silently. Return 400 or persist under the currently configured provider.

### F-08 🟡 P2 — Error-envelope asymmetry

Outer-router errors: `{ok:false,error:"unauthorized"|"method_not_allowed"}` (string error). Inner/Hono errors: `{error:{code,message}}`. The UI's `api()` handles both (`json.error ?? json`, `errObj.message||errObj.error`), so users see sane messages — but `ApiError.code` is empty for all outer-router 401/405s, and any non-UI client must handle two envelopes. Standardise on `{error:{code,message}}` at the outer layer too. (Also: bare `GET /aesir` and unknown `/aesir/*` return Effect's plain `404 Not Found` text — UI `apiAny` treats non-404… it *is* 404, falls through correctly; fine.)

### F-09 🟡 P2 — Dead/duplicate contract surface that misleads maintainers (and tests)

- `routes.ts::createAesirStaticRouter` (cookie bootstrap, Hono auth) — **never mounted** in prod (`process.ts` uses `router.ts`); its unit tests pass against a fiction (F-01).
- `routes.ts::launcherAuthMiddleware` spellings (`X-Aesir-Token`, `?token=`, cookie) — all **401 live**; only Bearer/Basic/`X-Aesir-Launcher-Token`/`?auth_token=` work.
- UI fallback chains that can never trigger: `/api/v1/progress` (401, not 404), browse-game `{path}` retry (server accepts `{folder}` first try), `/aesir/setup/pair/*` etc. are fine aliases — keep those, prune the unreachable ones or make the server actually 404.
- `graph.js`, `index.html` element IDs, and `styles.css` references: all IDs referenced by `app.js` exist in `index.html` (cross-checked); `graph.js` exports (`createProgressGraph`, `formatBytes`) match imports. No mismatch. CSP (`router.ts`) allows `'self'` scripts + `connect-src *` — SSE/fetch to same origin unaffected; `wasm-unsafe-eval` unnecessary for this UI but harmless.

### F-10 ✅ Verified-good contracts (no action)

- **Folder-picker IPC:** UI sends `window.ipc.postMessage("pick-folder")`, falls back after 1.5 s to JSON `{type:"aesir:pick-folder",id,title,defaultPath}`; launcher `parse_pick_folder_message` accepts **both**; reply script calls `window.__aesirFolderPicked(id,path)` (arity-aware) + `aesir:folder-picked` CustomEvent + `window.__AESIR_PICKED_FOLDER`; UI's `__aesirFolderPicked` handles `(id,path)`, single-path, and null/cancel. ✅ (End-to-end needs a Windows WebView2 run; the pure logic is unit-tested both sides. One nit: launcher replies to the *plain-string* form with `id:""` while the UI's pending resolver ignores the id — a second Browse click while a picker is open gets `null` from `main.rs` — acceptable.)
- **External links:** UI `target=_blank` + launcher `classify_navigation` (same-origin stays, external http/https/mailto → system browser, wrong-port loopback/`data:`/`javascript:` denied). `window.open` fallback for `opened:false` verified live (pair-start sends `opened:false` on this headless host) — in WebView2 the new-window handler routes it out. ✅
- **Shutdown contract:** launcher sends Bearer+`X-Aesir-Launcher-Token`, falls back to Basic on 401/403; server accepts both spellings (and header-only) ✅; unauthenticated 401 leaves server running ✅; authenticated 200 then exit 0 ✅; 150 ms delayed `requestExit` flush works live.
- **Provider test contract:** request/response fields and all error codes (`auth_failed`, `billing_or_forbidden`, `model_not_found`, `rate_limited`, `network_error`, `timeout`) match UI `TEST_ERRORS` exactly; dummy-key live probe returned `auth_failed` with scrubbed message. ✅
- **SSE kind/field contract:** all 13 UI kinds exist server-side with the fields the UI reads; server adds `apiCalls` camel alias on `progress` (UI ignores — harmless). Heartbeat `: heartbeat` comments every 15 s keep intermediaries alive. ✅ (modulo F-01/F-02 delivery)

---

## 4. Auth matrix (live, token mode) — who can authenticate how

| Credential | Static pages | `/aesir/health` | `/aesir/*` API | `/aesir/events` | `/aesir/shutdown` |
|---|---|---|---|---|---|
| none | ✅ (no check) | ✅ | ❌401 | ❌401 | ❌401 |
| `Bearer <tok>` | ✅ | ✅ | ✅ | ✅* | ✅ |
| `X-Aesir-Launcher-Token: <tok>` | ✅ | ✅ | ✅ | ✅* | ✅ |
| `Basic opencode:<tok>` | ✅ | ✅ | ✅ | ✅* | ✅ |
| `?auth_token=base64(opencode:<tok>)` | ✅ | ✅ | ✅ | ✅* (usable by EventSource!) | ✅ |
| `X-Aesir-Token: <tok>` (Hono alias) | ✅ | ✅ | ❌401 | ❌401 | ❌401 |
| `?token=<tok>` (Hono/bootstrap) | ✅ | ✅ | ❌401 | ❌401 | ❌401 |
| Cookie `aesir_launcher_token=<tok>` | ✅ | ✅ | ❌401 | ❌401 | ❌401 |
| Session cookie (pairing, stock) | ✅ | ✅ | ✅ via `authorizedRequest` if password matches | ✅* | ✅ |

\* …provided a compression codec was negotiated (F-02), and provided the credential actually arrives — for `fetch()`/`EventSource` from the page, arrival depends entirely on WebView2 header injection (F-01) or on a query credential the UI does not currently send.

**Launcher process credentials (`server.rs` child env):** `AESIR_LAUNCHER_TOKEN` **and** `OPENCODE_PASSWORD` both = same 64-hex token; CLI deletes both from `process.env` after capture (good hygiene) and passes them explicitly as router `token`+`password`. Token generation (BCrypt/urandom, 32 bytes hex) matches the ≥-length assumptions server-side (timing-safe compare via SHA-256 digests in `router.ts::secretEqual`). ✅

---

## 5. Recommended fix order

1. **F-01** — make page authentication self-sufficient: UI sends Bearer from `window.__AESIR_LAUNCHER_TOKEN` on `fetch()` and `?auth_token=` on `EventSource`; keep injection as belt-and-braces; make injection failure fatal in `main.rs`. Delete or actually mount the routes.ts static-router cookie bootstrap.
2. **F-02** — exclude SSE from compression (or flush uncompressed); add an identity-encoding SSE regression test.
3. **F-03** — aggregate `binaries[]` → flat progress counters server-side in `getProgress()` (one shape, cached branch included).
4. **F-05** — pick a standalone-mode contract (open-on-loopback or emit credential) and implement it in the outer router.
5. **F-04 / F-06 / F-07 / F-08** — caps single-source-of-truth + aligned defaults; health doc/shape alignment; key-only config POST must not silently drop; unify error envelope.

---

## Appendix — reproduction

```bash
export PATH="$HOME/.bun/bin:$PATH"
export AESIR_DATA_DIR=$(mktemp -d) AESIR_LAUNCHER_TOKEN=testtok123
bun run --cwd packages/cli src/index.ts aesir --port 0   # → AESIR_READY http://127.0.0.1:<port>
curl -H "Authorization: Bearer testtok123" $URL/aesir/providers
curl -H "Authorization: Bearer testtok123" -H "Content-Type: application/json" -X POST $URL/aesir/config \
  -d '{"default_model":{"provider_id":"gemini","model_id":"gemini-2.5-flash","variant":null},"api_key":"dummy"}'
curl -H "Authorization: Bearer testtok123" -H "Accept-Encoding: identity" $URL/aesir/events   # → hangs, 0 bytes (F-02)
curl -X POST $URL/aesir/shutdown   # → 401; add Bearer → 200, process exits 0
```

Audit scripts/logs (not committed): `/tmp/opencode/aesir_e2e_audit{,2,3}.sh`, live data dirs `/tmp/opencode/aesir-data*/`. No source files were modified by this audit (`git status` unchanged apart from other agents' work).
