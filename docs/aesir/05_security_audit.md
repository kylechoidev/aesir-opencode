# Aesir — Adversarial Security & Policy Audit (Agent 3B)

**Scope audited:** `packages/server/src/aesir/**` (incl. `router.ts`, wired in
`packages/server/src/process.ts:92-108`), `packages/cli/src/commands/handlers/aesir.ts`,
`packages/cli/src/services/aesir-assets.ts`, `packages/aesir-ui/**`,
`aesir-launcher/**` (`src/{main,server,webview,job}.rs`, `Cargo.toml`, `build.rs`),
`script/aesir-pack-windows.ts`, `.github/workflows/aesir-windows-release.yml`.
Supporting core code was read only to verify semantics (`Permission`/`Wildcard`
evaluation, shell subcommand scanning, `FileAccess` external-directory checks,
localhost auth/CORS middleware).

**Method:** full-file reads of every in-scope source file; targeted greps for
dates, secret prefixes, `agent_id` flows, subprocess/env handling, and shutdown
paths; live execution of the real `agent_id` derivation, the real
`PermissionPolicy.evaluate` against `buildAesirSessionPermissions`, and Node
`copyFile` mode behaviour (Appendix A); `prompts` + `providers/config` test
files pass (56 tests).

**Snapshot caveat:** `routes.ts`/`router.ts`/`process.ts`/CLI handler were
modified by a concurrent agent at ~16:01 during this audit (real hybrid-pool
wiring landed). All citations below were re-verified against the tree as of
writing; the interim stub-only state is superseded and noted where relevant.

## Verdict: NO-GO until both P0s are fixed

| # | Severity | Finding |
|---|----------|---------|
| P0-1 | **P0** | Session `bash`/`shell` allowlist is bypassable by substring smuggling — arbitrary command execution from inside a locked-down worker session (verified by execution). |
| P0-2 | **P0** | Exported Hono routers fail **open** when no launcher token is configured — unauthenticated `/aesir/*` (config write, setup/run, worker start, shutdown) in any host composition that mounts them without the `router.ts` wrapper. |

Everything else is P1 (fix before release strongly advised) or P2.

---

## Invariant 1 — ZERO Meta Ember restrictions: **PASS** (no P0)

No cutoff date, promo timer, auto-stop, or warning modal blocking Meta Ember
exists anywhere in scope. Greps for `2026-12-15`, `2026-12-16`, `2026-12`,
`cutoff`, `promo`, `auto-stop`, `countdown`, `trial`, `subscription`,
`December`, `days left/remaining` across `packages/server/src/aesir/**`,
`packages/aesir-ui/**`, `aesir-launcher/src/**`, `aesir-assets/**` return only
explicit *absence* assertions:

- Policy is encoded as data: every preset gets `promotion: null`,
  `restrictions: []`, `cutoffDate: null`, `autoStop: false`,
  `warningModal: false` (`packages/server/src/aesir/providers.ts:31-52`), and
  the `meta_ember` preset adds "Zero cutoff / zero warning / no local spend
  cap, by policy" with `spendCap: "managed-by-user-in-meta-dashboard"`
  (`providers.ts:56-76`) — informational, never enforced locally.
- `GET /aesir/providers` hard-codes `promotion: null, restrictions: []` for
  every row (`routes.ts:839-840` in `listProviders`;
  UI fallback mirrors it at `packages/aesir-ui/app.js:788`).
- The pool module states and keeps "no Meta Ember cutoff checks, ever"
  (`hybrid_pool.ts:12-13,2083`); the prompt/permission builders encode no
  dates or model-specific limits (`prompts.ts:11-13`).
- Remaining date-like fields are unrelated and non-blocking: GitHub
  device-code pairing expiry (`pairing.ts:144,197,259-265`), coordinator
  progress timestamps, and unused type-only kit fields `grace_until` /
  `grace_active` / `grace_notice` (`types.ts:169-170,369`) — no runtime code
  reads them (grep: zero consumers in `packages/server/src/aesir/**`).
- UI: Meta is merely pre-selected with a helpful hint and a free-switch note
  (`packages/aesir-ui/index.html:121-125`, `app.js:872-873`); no timer, modal,
  or nag exists. Tests pin this (`providers_and_config.test.ts:84-112`).

Residual: **P2** — the unused `grace_*` type fields (`types.ts:169-170,369`)
are a latent footgun: a future consumer could gate kit use on
coordinator-supplied grace dates. Delete them or assert in tests that nothing
branches on them.

## Invariant 2 — Model-scoped `agent_id`: **PASS with P1s**

Core derivation is sound and was executed (Appendix A):

- Format `"<host>-<8hex tag>-w<n>"`, `tag = sha256("<providerId>:<model-lower>")[:8]`,
  host budget shrunk so total ≤ 32, hard regex assertion
  `/^[A-Za-z0-9._-]{1,32}$/` before return
  (`packages/server/src/aesir/agent_id.ts:18,57-63,87-112`).
- Switching companies/models deterministically changes the tag — verified for
  Meta → Gemini → Anthropic → OpenAI → OpenRouter → OpenCode Go → Custom
  (Appendix A). Production layers canonicalize through presets before
  deriving (`routes.ts:1209-1212` resolvedId, `hybrid_pool.ts:1340-1361`
  `resolveProviderSelection`), and a **fresh pool is built per Start**
  (`routes.ts:1101-1128,1246-1256`), so a switch can never reuse a live
  identity. `POST /aesir/config` blocks provider switches while running
  (`routes.ts:1603-1610`).
- Stale-claim recovery releases each claim with that claim's **own** recorded
  `agent_id` (`hybrid_pool.ts:694-718`, `cid` used for both `agentId`/`agent_id`
  at 708-709) — never the recovering worker's id. Worker 0 does sibling
  recovery at startup (`hybrid_pool.ts:2106-2109`); `agent_busy` recovery is
  own-id only (`hybrid_pool.ts:1992-2007,2238-2244`).

Findings:

- **P1 — AGENT-01a: stale recovery only covers the current model's tag.**
  Worker 0 passes its own `baseId` (`hybrid_pool.ts:1971-1978`), and
  `matchesMachinePrefix` requires the exact `<host>-<tag>-w` prefix
  (`agent_id.ts:154-157`). Claims left by a crashed Meta session are **not**
  released after the user switches to Gemini and restarts — they stay held
  against the account until coordinator-side expiry. Fix: recover across all
  tags previously derived for this host (e.g. match on sanitized host prefix
  + `-w<n>` suffix shape, still releasing each with its own `agent_id`).
- **P1 — AGENT-01b: case-only model changes collide (verified).**
  `modelTag` lower-cases the model (`agent_id.ts:60`) but `claimModel`
  preserves case (`agent_id.ts:91`). `meta_ember:Muse-Ember-1.1` and
  `meta_ember:muse-ember-1.1` derive the **same** `agent_id` (Appendix A) —
  if the coordinator compares claim-model strings exactly, a case-only switch
  (easy with free-text custom models) re-triggers the very `409 agent_model`
  the derivation exists to prevent. Fix: lower-case in `claimModel` too, or
  hash the exact claim string.
- **P2 — AGENT-01c: aliases are not canonicalized inside the derivation.**
  `deriveWorkerAgentId({providerId:"google"})` and `…("gemini")` produce
  different ids for the same company (verified, Appendix A). All current
  production callers canonicalize first, but the exported helper
  (`index.ts:35`) invites misuse. Canonicalize via `getAesirProvider` inside
  `deriveIdentity`.
- **P2 — AGENT-01d: worker-count bounds rely on callers.** `workerCount`
  from config file has no upper bound at the store layer
  (`config.ts:100-103`); the pool accepts any `configured >= 1`
  (`hybrid_pool.ts:1593-1616`). Routes cap at 12 (`routes.ts:785,1214`), but a
  hand-edited `config.json` with e.g. 100000 workers makes derivation throw
  mid-start. Clamp in `normalizeConfig`/`start()`.

## Invariant 3 — Secret hygiene: **mostly PASS, four P1s**

What holds:

- `GET /aesir/config` returns only redacted views — `hasKey` + last-4 hint
  (`config.ts:146-200,460-466` in `providers.ts`), per-provider
  `{hasKey, hint}` maps (`routes.ts:664-741`). Raw keys never appear; verified
  by reading every field of `getConfigView` and the `POST /aesir/config`
  reply (same view). Provider list exposes only `connected/has_api_key`
  booleans (`routes.ts` `listProviders`).
- Pairing token is handed only to `persistKey`, never stored/logged/emitted
  (`pairing.ts:14-16,208-224`); events carry `ak_…last4` hints only. The
  routes layer does not return `device_code`
  (`routes.ts` `startPairing` field whitelist).
- `config.json` writes are atomic (tmp+rename), dir `0700`, file `0600` on
  POSIX (`config.ts:110-134`); `auth.json` gets the same treatment and
  `opencode.json` has `options.apiKey` stripped before persist
  (`config.ts:298-329`).
- The CLI handler deletes token/password from the inherited environment
  before spawning tools (`packages/cli/src/commands/handlers/aesir.ts:36-40`),
  and the launcher token is generated with BCrypt (`aesir-launcher/src/server.rs:40-63`)
  and passed to the child only via env (`server.rs:531-541`) — never argv,
  never a URL in the shipped flow.
- SSE messages from the controller are scrubbed at publish sites
  (`routes.ts:999,1144`) and error responses go through
  `jsonError`/`scrub` (`routes.ts:90-94,128-130`).

Findings:

- **P1 — SECRET-01: scrub coverage is inconsistent across layers.**
  `redactSecret` covers `LLM_`, `oc_sk_`, `sk-`, `AIza`, `ak_`, `Bearer`
  (`providers.ts:441-457`), but coordinator scrubbing
  (`coord_client.ts:46-53`) misses `LLM_…`, `oc_sk_…`, `AIza…`, and bare
  `token=`/`x-aesir-token:` values, and hybrid-pool tech/error events rely on
  it alone (`hybrid_pool.ts:1513-1518`). The UI scrubber has the same holes
  (`packages/aesir-ui/app.js:42-49`). Any provider key echoed in a
  coordinator error or kit-python stderr can therefore reach SSE/tech-log
  via the pool path. Fix: one shared secret-scrub pattern set used by all
  three layers, including `token\s*[:=]`, URL userinfo, and the exact
  configured secrets.
- **P1 — SECRET-02: kit/toolchain subprocesses inherit the full server env.**
  `runCommand` spawns with `{...process.env, ...}` (`kit_setup.ts:413-418`)
  for downloaded-kit Python (`setup_toolchain.py`, doctor, report-caps,
  checker — `kit_setup.ts:1351-1383,1435-1459`). The three launcher vars are
  deleted by the handler, but user-exported provider keys (`LLM_*`,
  `*_API_KEY`), a host-set `AESIR_API_KEY` (`hybrid_pool.ts:1373-1377`), and
  CI's `GH_TOKEN` (pack smoke spawns the server with inherited env,
  `script/aesir-pack-windows.ts:209-214`) all flow into kit code and its
  `cl.exe` grandchildren. Fix: allowlist env for kit subprocesses
  (PATH/SystemRoot/TEMP + explicit opt-ins), never `*_API_KEY`/`*_TOKEN`/`GH_*`.
- **P1 — SECRET-03: Windows config files get no ACL hardening.**
  All `chmod` calls are skipped on `win32` (`config.ts:112-114,124,133`);
  protection is whatever `%LOCALAPPDATA%` inherits — and nothing stops an
  `AESIR_DATA_DIR` override pointing at a shared folder. Also `config.json.bak`
  is created by `copyFile` without a follow-up `chmod`
  (`config.ts:127-133`): verified a *new* `.bak` inherits `0600` on POSIX,
  but a pre-existing loose `.bak` keeps its mode while receiving secrets.
  Fix: on Windows set/explicitly verify a user-only DACL (or document the
  requirement and warn), and `chmod 0600` the `.bak` after copy on POSIX.
  Related footgun: `syncToOpenCodeAuth` *returns* `providerConfig` containing
  the raw key in `auth` (`config.ts:331-341`, `providers.ts:430-432`). The
  current prod caller discards it (`routes.ts:1250`), but the API invites a
  future caller to log/return it. Strip `auth` from the return value.
- **P1 — SECRET-04: raw coordinator objects are broadcast on SSE and returned
  verbatim.** `hub.publish` itself never scrubs (`routes.ts:323-336`);
  account events forward the coordinator's raw `status_data`
  (`routes.ts:1078,1138`; pool-side `hybrid_pool.ts:1985,2685`), doctor JSON
  is spread raw into snapshots (`routes.ts:646`), `setup.message` is stored
  unscrubbed (`routes.ts:998`) while the progress twin is scrubbed, and
  `saveManualKey` returns the raw status object to the client
  (`routes.ts:1072-1090`). `CoordStatus` is an open index-signature type
  (`types.ts:351-360`), so any extra field a coordinator (or MITM at a
  misconfigured base URL) adds — including echoed keys — flows straight to
  the UI. Fix: whitelist-extract account/doctor fields (as
  `applyAccountStatus` already does at `routes.ts:608-617`) and scrub
  centrally in `publish`.
- **P2** — `CoordError.payload` retains the unsanitized body
  (`coord_client.ts:91-104,262-270`); only `message` is scrubbed. Callers
  must never serialize `payload`. Also `GET /aesir/config` leaks the local
  data-dir path (`routes.ts:700`) and `/health` in the Hono layer returns
  `pid` (`routes.ts:1585`; prod router returns version only,
  `router.ts:258-263` — PASS there).
- **P2** — `PairingManager.start()` returns the raw `DeviceStart` including
  `device_code` to its caller (`pairing.ts:123-167`); the routes layer
  whitelists fields, but the manager's own return is a leak waiting for a
  careless host.

## Invariant 4 — Filesystem, tar & network safety: **one P0, several P1s**

### P0-1 — bash allowlist substring bypass (verified by execution)

The session ruleset intends "shell only for nwn2check/nwn2lint", but adds
suffix patterns `` `*${script}` `` and `` `*${script} *` ``
(`prompts.ts:276-284`, esp. 281-282) on top of the exact-prefix allows.
`Wildcard.match` anchors `*` to `.*` over the whole subcommand resource
(`packages/core/src/util/wildcard.ts:4-15`), and `PermissionPolicy.evaluate`
takes the last match (`packages/core/src/permission/policy.ts:104-112`).
Evaluated live against the real ruleset (Appendix A):

```
python3 -c "import os;os.system('id')" scripts/nwn2check.py x   -> allow   (arbitrary code)
cp work/evil.py scripts/nwn2check.py                            -> allow   (overwrites the checker)
echo hi scripts/nwn2check.py                                    -> allow   (substring anywhere)
curl https://evil.example/x                                     -> deny    (controls behave)
```

The shell *scanner* does split chained commands into subcommands
(`packages/core/src/shell/permissions.ts:28-62`), so `rm x; python3
scripts/nwn2check.py` is denied — but a **single** invocation that merely
contains the script path as a later argument is allowed. A prompt-injected
worker session (pack/coordinator content is model-visible input) gets
arbitrary code execution as the user, can overwrite
`scripts/nwn2check.py` so the *next* checker run executes attacker Python,
and can read `config.json`/`auth.json` (all provider keys + `ak_…`) from the
child process. The fallback ruleset has the identical flaw
(`hybrid_pool.ts:442-446`). **Fix:** delete both `*`-prefixed patterns;
allow only anchored forms (`<resolved-python> -I <script>` / `<script> *`
with the program head verified), for both `bash` and `shell` actions, in
both builders. Add regression tests evaluating the smuggled commands above.

What holds in the same ruleset: `webfetch`/`websearch`/`external_directory`/
`question`/`task`/`skill`/`execute` deny-`*`
(`prompts.ts:288-299`), edit confined to the unit dir with a trailing
`*..*` deny (`prompts.ts:256-265`), and tool-layer external-directory
authorization backstops the permissive `read "*"` allow
(`packages/core/src/file-access.ts:439-446`).

- **P1 — PERM-02: weaker fallback + unvalidated injected rules.**
  If `prompts.ts` fails to load, the pool silently falls back to
  `defaultBuildAesirSessionPermissions` (`hybrid_pool.ts:1864-1873`), which
  lacks the `task`/`execute`/`skill`/`doom_loop` denies and uses only the
  `shell` spelling (`hybrid_pool.ts:421-455`). Injected/host builders are
  accepted verbatim with no lockdown validation (`hybrid_pool.ts:1835-1862`).
  Fix: validate any resolved ruleset contains the mandatory denies and no
  `*`-prefixed shell allows; fail closed to the prompts builder.
- **P1 — PACK-01: coordinator-supplied `source_path` can escape the unit dir.**
  Absolute/relative `pack.source_path` is accepted anywhere under the
  workspace (`hybrid_pool.ts:2401-2414`), and that exact file gets an edit
  allow (`prompts.ts:263`). A claim pointing at `scripts/nwn2check.py`
  hands the session a legitimate edit target that is the checker itself.
  Pack *file* paths are lexically contained (`hybrid_pool.ts:230-235,2386-2392`)
  but symlink components are followed on write. Fix: confine `sourcePath`
  to `workDir`, `lstat`-check pack parents like the kit extractor does.

### Static UI serving

Containment against `../` is correct in both static routers
(`router.ts:368-377`, `routes.ts:1516-1523`).

- **P1 — STATIC-01:** the production static router
  (`router.ts:348-390`) serves the UI with **no authorization at all** (only
  `/api`, `/auth`, `/openapi.json`, `/aesir/*` delegate to the auth-gated
  app) and follows symlinks — `stat`/`readFile` with no `realpath` check
  (`router.ts:331-338,380-386`; same in `routes.ts:1526-1531`). Impact today
  is limited to public UI files (no secrets in `aesir-ui/**`), but any
  symlink planted in `uiDir` escapes the root, and unauthenticated loopback
  file serving invites port-scanning/DNS-rebinding annoyance (the
  `RequestSite` cross-site guard only covers `/api/*`,
  `packages/server/src/request-site.ts:15-24`). The routes-layer static
  router additionally throws on malformed percent-encoding
  (`decodeURIComponent` uncaught, `routes.ts:1562`). Fix: require the same
  credential as `/aesir/*` (or explicitly document public-static), resolve
  `realpath` and re-check containment, catch decode errors.
- **P2 — CSP is loose:** `connect-src * data: blob:` plus
  `frame-src 'self' blob:` / `object-src 'self' blob:` (`router.ts:89-92`)
  let any future XSS in the UI exfiltrate anywhere. Tighten `connect-src`
  to `'self'`. Static JS/CSS are cached `public, max-age=3600`
  (`router.ts:318-329`) despite per-run token'd sessions — harmless here,
  wrong on principle for a loopback app.
- **P2 — CORS:** any `http://localhost:*` / `http://127.0.0.1:*` origin is
  CORS-allowed (`packages/server/src/cors.ts:11-20`). A hostile local web
  app on another port gets preflight approval for `/aesir/*`; it still
  lacks the token, but combined with AUTH-02 below this widens the surface.

### Kit download & tar extraction — mostly PASS, three P1s

PASS: origin pinning compares full `scheme://host:port` origin and rejects
credentials (`kit_setup.ts:930-950`); SHA-256 is mandatory
(`kit_setup.ts:1187-1190`) and verified over the streamed download
(`kit_setup.ts:1018-1073,1244-1247`); download is size-capped while
streaming (`kit_setup.ts:1037-1042`); extraction is two-pass with
member/file/total limits (5000 / 200 MiB / 500 MiB), absolute/traversal
rejection, symlink/hardlink/device rejection, and per-component `lstat`
checks with final-symlink unlink (`kit_setup.ts:584-602,738-758,798-820,841-895`).

- **P1 — KIT-01: pinning/SPoF gaps.** `fetch` follows cross-origin redirects
  with no revalidation or `redirect:"manual"` (manifest
  `kit_setup.ts:1126-1142`, artifact `kit_setup.ts:1204-1218`);
  `http:` is accepted whenever the configured coordinator base is `http:`
  (`kit_setup.ts:938`, base resolution `902-919`); and the expected SHA
  comes from the *same* manifest as the artifact URL (`kit_setup.ts:1187`),
  so SHA-256 is integrity-only against a TLS-terminating or plain-HTTP
  origin compromise. The up-to-date shortcut even accepts a missing SHA on
  either side (`shaOk = !latestSha || !localSha || …`,
  `kit_setup.ts:1159-1172`) and keys off the version string alone. Fix:
  require `https:` for non-loopback coordinators, disable/revalidate
  redirects, and require SHA equality (fail closed) in the shortcut.
- **P1 — KIT-02: timeouts stop at response headers.** Both kit fetches call
  `cleanup()` on the timeout signal immediately after headers arrive,
  *before* reading the body (`kit_setup.ts:1139-1143,1214,1222-1241`); with
  no caller `timeoutMs` there is no timer at all (`kit_setup.ts:954-975`).
  `CoordClient` likewise clears its timer before `response.text()`
  (`coord_client.ts:194-223`) — and its 4 MiB cap is enforced only *after*
  the whole body is in memory (`coord_client.ts:223-231`). A slow-drip
  coordinator hangs setup/worker calls indefinitely. Fix: keep the signal
  armed through body consumption; stream-cap coordinator bodies like
  `readResponseBytesCapped` (`kit_setup.ts:977-1016`, which does this right).
- **P1 — TAR-01: pseudo-entry (zip-bomb) bypass.** GNU-longname (`L`) and
  PAX (`x`) members are `readExact(size)`-ed into memory with no limit
  (`kit_setup.ts:716-727`), and `GunzipChunkReader.fill` concatenates
  unboundedly (`kit_setup.ts:604-636,621`). The member/file/total limits
  only count real members (`kit_setup.ts:738-758`). A crafted kit with a
  multi-GB `L` entry OOMs the server during setup. Fix: cap pseudo-entry
  size (e.g. 1 MiB) before reading; stream-skip instead of buffering.
- **P2** — tar header checksums are never verified (`kit_setup.ts:703-709`);
  Windows reserved device names (`CON`, `NUL`, trailing dots/spaces) are not
  rejected as member components (`kit_setup.ts:584-602`); extraction
  overwrites anything under the workspace by design (SHA-trusted, but note
  a kit member `python/python.exe` becomes the *bundled interpreter* on the
  next run via `resolvePythonCommand`'s cwd fallbacks,
  `kit_setup.ts:242-252,327-336` — a planted binary there is probe-executed).

### WebView2 navigation & token injection — PASS with P1s

PASS: navigation classification allowlists only the exact loopback origin+
port in-webview, sends external http/https/mailto to the system browser via
`ShellExecuteW` (no `cmd /c start`), and *denies* wrong-port loopback,
`data:`, `javascript:`, `file:` outright (`webview.rs:113-167,173-226`).
Auth-header injection is origin-locked twice (filter
`http://127.0.0.1:<port>/*` at `webview.rs:496` + exact
`is_loopback_origin` re-check at `webview.rs:517-532`), and the initial
navigation carries headers, not a query token (`webview.rs:453-476`). The
token is therefore never sent to external hosts by the launcher; external
links in the UI are `rel="noopener"` (`index.html:105,115,123,244-245`) and
pairing URLs pass an http/https-only sanitizer (`app.js:647-654,725-727`).

- **P1 — WV-01: downloads are ungated and auto-opened.**
  `with_download_started_handler` allows every download (`webview.rs:431`)
  and the completed handler `ShellExecuteW`-opens the file
  (`webview.rs:192-194,432-443`). Any page that can trigger a download
  (compromised UI asset, future feature) gets a downloaded `.exe`/`.scr`
  executed on completion. Fix: deny downloads outright, or gate to
  loopback origin + never auto-open executables.
- **P1 — AUTH-03 (see Invariant 5/3): the token is exposed to page JS**
  (`window.__AESIR_LAUNCHER_TOKEN`, `webview.rs:334-340,373`) although the
  UI never reads it (no reference in `app.js`/`graph.js`). Remove the
  initialization script; header injection alone suffices. Same secret is
  also the stock server password (`server.rs:535-536`), so the webview
  token silently equals full OpenCode API credentials (sessions, tools) on
  the same port — separate the two secrets.
- **P2 —** external/blocked navigation URLs are logged verbatim
  (`webview.rs:379,384,404`), including coordinator pairing URLs carrying
  `?code=` device codes (short-lived, but disk-logged to
  `%LOCALAPPDATA%\AesirContributor\launcher.log`, `main.rs:49-92`).
  Redact query strings in nav logs. `open_external_url` re-classifies with
  port `0` (`webview.rs:177-187`) — safe today, fragile if classification
  changes.

## Invariant 3/4 cross-cutting — authentication coherence

### P0-2 — fail-open Hono auth middleware

`launcherAuthMiddleware` calls `next()` unconditionally when the expected
token is empty (`routes.ts:1419-1431`, esp. 1424-1425), and it is the only
guard in the exported `createAesirRouter(controller)` / `createAesirStaticRouter`
compositions (`routes.ts:1511-1514,1580-1582`, re-exported `index.ts:9-21`).
Token absence is a *normal* standalone state: the CLI resolves
`token = env.AESIR_LAUNCHER_TOKEN` (possibly `undefined`,
`aesir-assets.ts:87-107`) and then **deletes** that env var
(`handlers/aesir.ts:38`), so the middleware's per-request env re-read sees
`""` and waves everything through — config writes with keys, `POST
/aesir/setup/run` (kit download + Python execution), worker start/stop,
folder verify oracle, shutdown. The shipped launcher composition is saved
only because `router.ts` fails closed in front of it
(`router.ts:118-134`: no credential ⇒ unauthorized; timing-safe hashed
compare at `router.ts:108-112`) and re-presents the token internally
(`router.ts:189-190`). Any host/test/manual mount of the exported routers
without that wrapper is unauthenticated. **Fix:** fail closed in
`launcherAuthMiddleware` (500/401 when no token is configured), and delete
the `?token=` acceptance below.

- **P1 — AUTH-02: token-in-URL acceptance.** `presentedToken` accepts
  `?token=` for every route (`routes.ts:1406-1417`), and the routes-layer
  static router mints a cookie from it (`routes.ts:1545-1552`). The name
  `token` is absent from `REDACTED_URL_PARAMS`
  (`packages/server/src/request-tracing.ts:11-15`), so Effect request logs
  for ≥400 responses (`packages/server/src/process.ts:49-55`) can persist
  it; browser history/referrers apply to any non-WebView client. (The stock
  `?auth_token=<base64>` path is at least redacted:
  `middleware/authorization.ts:56-62` + `request-tracing.ts:13`.) Fix:
  drop query-token support in both layers; rely on headers/cookie only.
- **P1 — auth UX coherence.** The UI sends **no** credential itself
  (`app.js:97-105` fetch without `Authorization`; `EventSource` at
  `app.js:1490`) and depends entirely on WebView2 header injection;
  injection failure is logged-and-continued (`main.rs:616-620`), and the
  standalone `--open` browser flow (`handlers/aesir.ts:132`) has no working
  credential path at all (router gate requires the random password the
  browser page never receives). Either wire the token global the UI
  ignores, a HttpOnly cookie set by the *production* static router, or
  document WebView-only operation and remove `--open`. Note the
  Hono-layer cookie reader also throws on malformed encoding
  (`routes.ts:1401`, uncaught `decodeURIComponent`) — **P2**.
- **P2 — `timingSafeEqual` length leak** (`routes.ts:144-149` returns early
  on length mismatch); `router.ts:108-112` and `auth.ts:36` already do
  hashed compares — reuse them. Request bodies are buffered unbounded in
  delegation (`router.ts:194`) and `readJsonBody` has no cap — **P2**
  (authenticated loopback only, but trivial to fix with a 1 MiB cap).

## Invariant 5 — Process lifecycle & Windows Job Object: **mostly PASS, P1s**

PASS: `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` is set correctly
(`aesir-launcher/src/job.rs:34-47`); the child is assigned before readiness
is awaited (`server.rs:551-580`); window-close performs POST
`/aesir/shutdown` (6 s) → stdin-lease EOF → 3 s exit wait → direct-child
kill → job drop (`main.rs:364-397`); startup-failure paths kill + drop
(`main.rs:423-432`). On the POST path the controller now genuinely gives up
claims: router → `controller.shutdown()` → adapter `giveupActive` →
`pool.stop()` → per-claim `releaseClaim` with each claim's own `agent_id`
(`router.ts:265-291`, `routes.ts:1299-1315`, `routes.ts:252-281`,
`hybrid_pool.ts:1717-1723,1754-1784`).

- **P1 — PROC-01: shutdown can abandon in-flight giveups.** `stopInternal`
  aborts sessions *serially* with a 250 ms race each (up to ~3 s for 12
  workers, `hybrid_pool.ts:1692-1714`), then races giveups at 5 s and worker
  join at another 5 s (`hybrid_pool.ts:1717-1731`) — worst case ~13 s,
  while the launcher's POST budget is 6 s (`server.rs:27,488-490`) plus 3 s
  wait, then kill (`main.rs:378-391`). Raced-off giveup HTTP requests die
  with the process (router exits 150 ms after the 200,
  `router.ts:95,277-288`); the router's "bounded" shutdown await is in fact
  unbounded (`router.ts:268-276`). Fix: parallelize session aborts, budget
  the whole sequence inside ~5 s with per-claim deadlines, and only flush
  the 200/exit after giveups settle or time out *per claim*.
- **P1 — PROC-02: SIGINT/stdin-EOF exits skip giveup entirely.** The CLI
  races `bound.shutdown` against stdin-close/interruption
  (`handlers/aesir.ts:133-136`); only the POST path calls
  `controller.shutdown()`. If the launcher's POST times out (PROC-01) it
  drops stdin next (`main.rs:382-384`), winning the race and exiting the
  server mid-giveup; a standalone Ctrl-C never attempts giveup at all.
  Fix: route EOF/interruption through the same `controller.shutdown()`
  (with a hard deadline) before scope close.
- **P1 — PROC-03: Job-Object failure is fail-open.** Assign/create failure
  is logged and tolerated (`server.rs:561-580`); on assign failure the held
  job protects nothing (the child — and its Python/`cl.exe` grandchildren —
  are outside it), yet startup proceeds. `runCommand` timeout/abort kills
  only the direct child (`kit_setup.ts:452-470`), so a timed-out
  `setup_toolchain.py` leaves its `cl.exe` installer orphaned inside (or
  outside) the job. Fix: refuse to start without a confirmed assignment
  (or kill-tree via `taskkill /T` / `TerminateJobObject` on timeout paths);
  document the nested-job sandbox case explicitly if tolerated.

- **P1 — CAPS-01: user session caps never reach the real pool.** The
  adapter's `start(startOpts)` ignores `workers`, `maxApiCallsSession`,
  `maxMatchesSession` (`routes.ts:264-267`), and neither the factory
  (`routes.ts:252-262`) nor `buildRealPool` (`routes.ts:1116-1121`) forwards
  them — the pool auto-sizes by cores/tier and uses defaults 50/200
  (`hybrid_pool.ts:1383-1390,1593-1616`). A user who sets "Max AI calls: 1"
  in the UI gets 200. API-call accounting also undercounts (driver result
  defaults to 1/unit, `hybrid_pool.ts:668,2631`), so even forwarded caps
  would be soft. Fix: pass caps/workers through construction; count from
  session events.

## Remaining surfaces

- **P1 — GOG-01:** the known-binaries SHA table can be overridden by an
  unsigned `aesir-assets/known_binaries.json` found via cwd/env
  (`gog_detect.ts:175-184,236-262`), key-by-key over the embedded table.
  A planted file in a writable cwd redefines what "verified GoG 1.23"
  means for binaries later staged next to the toolchain. Ships in the
  bundle dir by design (pack script copies it,
  `script/aesir-pack-windows.ts:46,385`) — sign/pin it, or restrict
  overrides to the install dir + `AESIR_KNOWN_BINARIES_JSON`.
- **P2 — SSRF-ish provider test:** `POST /providers/test` accepts an
  arbitrary `base_url` for *any* provider (`routes.ts:860-869`) and sends
  the stored/ephemeral key there over plain `http:` with userinfo allowed
  (`providers.ts:289-300`); the chat fallback spends a real 1-token call
  (`providers.ts:641-650`). Restrict overrides to the `custom` preset and
  require https (or loopback). Same for `POST /config`'s `base_url`
  acceptance regardless of `customBaseUrlEditable`
  (`routes.ts:756` in `saveConfig`, `routes.ts:1213` in `startWorker`).
- **P2 — PACK-01 (build):** `script/aesir-pack-windows.ts` downloads
  Python with no timeout/redirect control (SHA-256 pinned at `:28-30,135-138`
  — integrity OK), extracts via `Expand-Archive`/`tar` fallback
  (`:148-158`), and the smoke server inherits the full CI env including
  `GH_TOKEN` (`:209-214`; handler deletes only three vars). `tar -a -cf`
  zip fallback (`:302`) is fine. No code signing anywhere (acknowledged in
  release notes, workflow `:171-175`).
- **P2 — CI workflow:** `inputs.version` is interpolated directly into a
  `run:` shell script (`aesir-windows-release.yml:88`) — command-substitution
  injection by anyone who can dispatch the workflow; move to `env:`.
  `GH_TOKEN` is passed to build/pack steps (`:106,138`). Positives:
  top-level `contents: read` (`:25-26`), SHA-pinned actions
  (`:47,141,159`), `--locked` cargo (`:68,125`), gating test job (`:41-68`).
  No provenance/attestation on the published zip (P2).
- **P2 — launcher binary resolution:** `AESIR_OPENCODE_BIN` env override
  and the sibling `opencode.exe` are executed with no signature/hash check
  (`server.rs:320-343`, `main.rs:485-495`) — standard for unsigned bundles,
  but a writable install dir ⇒ code execution. Dependencies are exactly
  pinned (`aesir-launcher/Cargo.toml:25-57`) — PASS. The non-Windows
  token RNG fallback is a time/pid splitmix (`server.rs:71-91`) —
  Windows-only ship binary unaffected; keep it test-only.
- **P2 — pool result integrity:** prose `MATCH-BYTES` sets
  `submitted=true` (`hybrid_pool.ts:638-649`, driver `1128`), which
  suppresses the safety-net REST submit and marks the claim released
  without giveup/submit (`hybrid_pool.ts:2661-2694`). A hallucinating
  session can silently drop a unit the coordinator believes is still
  claimed. Require an actual MCP submit observation for `submitted`.
- **P2 — MCP identity is bearer-only:** all workers share the user's
  `ak_…` MCP credential (`hybrid_pool.ts:2476-2487`, driver `:871`);
  `agent_id` separation is prompt-level convention (predictable `-w<n>`
  suffixes). A hijacked session can giveup/submit as a sibling worker.
  Coordinator-side binding is out of scope here; note the trust assumption.
- **P2 — folder-picker PS fallback:** title/default-path single-quote
  escaping (`routes.ts:1440-1441`, spawn at `:1452`) looks correct;
  the 120 s kill is direct-child only. Native launcher IPC is
  JSON-encoded safely (`webview.rs:297-312`) — PASS.
- **P2 — `stageGameBinaries`** (unused in prod paths; tested only) accepts
  caller-supplied absolute sources and hardlinks them into the workspace
  (`gog_detect.ts:834-932`); rel-path containment itself is correct
  (`:851-860`). Exported via module but not the barrel — keep it that way
  or validate sources against `verified_files` from `scanFolder`.
- **UI/PASS notes:** no `innerHTML`/`eval`/`localStorage` anywhere in
  `aesir-ui/**` (all server strings render via `textContent`/
  `createElement`: `app.js:239-294,847-910`); typed keys are cleared after
  save (`app.js:763,1086,1232`); `graph.js` is canvas-only. SSE reconnect
  (`app.js:1478-1537`) and the 256-event ring buffer with replay
  (`routes.ts:308-358`) are sane; replay intentionally re-sends scrubbed
  events only to authenticated subscribers (router gate) — subject to
  SECRET-04.

## Appendix A — Live verification (executed during audit)

`agent_id` matrix (host `Test-PC_01.example`, worker 1 unless noted):

```
meta_ember | muse-ember-1.1        -> test-pc_01.examp-a18ac643-w1  (28)
gemini     | gemini-2.5-flash      -> test-pc_01.examp-b1ac9187-w1  (28)
google     | gemini-2.5-flash      -> test-pc_01.examp-c905a451-w1  (28)  <- alias diverges (AGENT-01c)
anthropic  | claude-sonnet-4-5     -> test-pc_01.examp-d829815d-w1  (28)
openai     | gpt-4.1               -> test-pc_01.examp-37846307-w1  (28)
openrouter | meta/muse-ember-1.1:free -> ...5b1837af-w1             (28)
opencode_go| muse-ember-1.1-free   -> ...ce467b65-w1                (28)
custom     | my/model:v2           -> ...d9894a0b-w1                (28)
meta_ember | Muse-Ember-1.1        -> SAME as muse-ember-1.1        (AGENT-01b collision)
worker12 + 40-char hostname         -> a-very-long-host-a18ac643-w12 (29)
```

Permission evaluation (`PermissionPolicy.evaluate` over the real
`buildAesirSessionPermissions` ruleset): legit checker command `allow`;
`python3 -c "…" scripts/nwn2check.py x` **`allow`**;
`cp work/evil.py scripts/nwn2check.py` **`allow`**;
`curl https://evil.example/x` `deny`; `rm -rf /ws/x` `deny`;
`webfetch`/`external_directory` `deny`; `read C:/Users/victim/secret.txt`
`allow` at the read-action layer (backstopped by the tool's
external-directory check, `file-access.ts:439-446`).

`copyFile` mode test: a fresh `.bak` copy of a `0600` file is `0600` on
POSIX (pre-existing loose destinations are the residual risk in SECRET-03).

Tests: `bun run --cwd packages/server test test/aesir/prompts.test.ts
test/aesir/providers_and_config.test.ts` — 56 pass, 0 fail (these files
were unchanged by the concurrent edit).

## Appendix B — Severity summary

- **P0 (2):** PERM-01 bash suffix-wildcard bypass; AUTH-01 fail-open Hono
  auth middleware in exported compositions.
- **P1 (13):** AGENT-01a/01b, SECRET-01…04, KIT-01/KIT-02/TAR-01,
  STATIC-01, PERM-02/PACK-01, WV-01, AUTH-02/AUTH-03, PROC-01/02/03,
  CAPS-01, GOG-01, auth-coherence (UI credentials).
- **P2 (~14):** items marked P2 above (grace fields, alias canonicalization,
  worker-count clamps, `device_code` return, payload retention, config
  path/`pid` leaks, CSP/CORS, cookie-decode throw, unbounded bodies,
  length-leak compare, tar checksum/reserved names, python-probe exec,
  workflow input interpolation + token scoping, unsigned artifacts,
  binary-resolution trust, prose-MATCH integrity, MCP bearer sharing,
  SSRF-ish test endpoint, download logging).
