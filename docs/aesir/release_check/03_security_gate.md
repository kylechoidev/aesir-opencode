# Release Gate R3 — Security, Sandboxing & BYOB Compliance

**Tag audited:** `aesir-v0.1.0` (= `cad1a5eb` = working-tree HEAD at audit time; scoped tree clean)
**Auditor:** Release Auditor R3 (Security, Sandboxing & BYOB Compliance Gate)
**Scope:** `packages/server/src/aesir/`, `packages/cli/src/commands/handlers/aesir.ts`,
`packages/cli/src/services/aesir-assets.ts`, `packages/aesir-ui/`, `aesir-launcher/`,
`script/aesir-pack-windows.ts` (plus `packages/core/src/shell/*` and
`packages/server/src/middleware/authorization.ts` where the Aesir guarantees actually
terminate in engine behavior)
**Method:** read-only source audit. No source files were modified; this report is the
only artifact written.

Overall the codebase implements the intended security model thoroughly and consistently
(attack-shaped regression tests, SECRET-01…04 / P0-1 / P0-2 / AUTH-02 / KIT-01 / STATIC-01 /
PACK-01 annotations, fail-closed defaults). Two confirmed violations of the §2
"keys NEVER in SSE" rule remain in the account-status fan-out, plus one documented-vs-actual
auth-spelling mismatch. Those two P0s drive the verdict.

---

## 1. Auth & CSRF / Loopback — PASS with one P1

Verified good:

- **Fail-closed credential check.** `packages/server/src/aesir/router.ts:156-194`
  (`authorized()`): with no secret configured the Bearer/header/cookie path is skipped
  entirely (`secrets.length > 0` guard, line 159) and authorization falls through only to
  the stock password check, which itself returns `false` when no password is configured
  (lines 187-188). The Hono guard mirrors this: `routes.ts:2117-2120` denies when no token
  is configured ("a misconfigured host… must deny, not wave through").
- **`?token=` rejected on `/aesir/*`.** `router.ts:173-178`: the query token is only read
  when the request is a document load — GET/HEAD **and** pathname not starting with
  `/aesir/` (line 176). On API paths `queryToken` is `undefined` (line 178), so `?token=`
  can never authorize `/aesir/config`, `/aesir/shutdown` (`router.ts:369`), etc. The inner
  guard refuses it too (`routes.ts:2089-2105`, AUTH-02).
- **Cookie scoping.** `router.ts:203-205`: `aesir_launcher_token` is `HttpOnly`,
  `Path=/aesir/`, `SameSite=Strict`. It is minted only on an authorized document load
  (`router.ts:514-520`), never on asset subresources.
- **Constant-time compare.** `router.ts:131-134` and `routes.ts:152-158` compare SHA-256
  digests via `timingSafeEqual` (no length leak, no early-exit on mismatch).
- **No credential in URLs in launcher mode.** The launcher passes the token via env only
  (`aesir-launcher/src/server.rs`, token never in argv/URL); the CLI deletes the token env
  vars after resolution so tools never inherit them (`packages/cli/src/commands/handlers/aesir.ts:43-45`).
  Standalone `--open` is the only `?token=` emitter, and it is a one-time bootstrap that
  immediately exchanges for the HttpOnly cookie (`aesir-assets.ts:133-136`, handler lines 140-144).
- **WebView2 leak surface.** Navigation policy, download denial, and system-browser
  handoff are implemented in `aesir-launcher/src/webview.rs` (nav classification lines
  113-167; downloads denied lines 189-191; header injection re-checks loopback origin per
  request, lines 675/696). The launcher deliberately does **not** inject
  `window.__AESIR_LAUNCHER_TOKEN` (lines 390-396), and the seed cookie is
  HttpOnly/Strict scoped to `127.0.0.1` (lines 426-460).

Finding (P1 — see register): the `?auth_token=` spelling is **not** SSE-only in practice.
`router.ts:189-192` falls back to the stock `authorizedRequest()`, whose
`credentialFromRequest()` accepts `?auth_token=<base64 opencode:password>` on **any** path
(`packages/server/src/middleware/authorization.ts:56-58`), contradicting the router's own
doc comment (`router.ts:142-144`, "for the `/aesir/events` SSE feed only"). The UI no longer
needs it (EventSource authenticates via the minted cookie: `packages/aesir-ui/app.js:2659`
opens plain `/aesir/events`; `api()` uses `credentials: "same-origin"`, line 123). Impact is
bounded — loopback bind, real password still required, `request-tracing.ts` redacts the
param — but a base64 password in a URL is accepted on every `/aesir/*` endpoint including
state-changing POSTs, and the code/comment mismatch means future maintainers will reason
from a false premise.

CSRF note (no finding): the Aesir layer adds no Origin check, but cookie auth is
`SameSite=Strict` + `Path=/aesir/`, header/Bearer auth cannot be produced cross-origin
without a CORS preflight (no CORS headers are emitted), and the stock session-cookie path
does enforce same-origin (`authorization.ts:101-104`). Residual DNS-rebinding exposure is
limited to the intentionally pre-auth static shell (see §4).

## 2. Secret Redaction — FAIL (two P0s)

Verified good:

- **`/aesir/config` never returns raw keys.** `routes.ts:1001-1019` builds the provider
  view exclusively from `getRedactedConfig()` (`hasKey` + `••••last4` hint); flat fields at
  lines 1058-1060 are likewise redacted. `config.ts:192-216` ("NEVER returns raw API keys").
- **Config file permissions.** `config.ts:128-154`: atomic write via 0600 tmp file, dir
  0700, `.bak` snapshot **re-locked to 0600** (line 149 — covers the loose-pre-existing-bak
  case), final chmod 0600. Raw key written only to `auth.json` (0600) via
  `syncToOpenCodeAuth` (`config.ts:326-362`); the live sync returns a secret-free summary.
- **Pattern coverage.** `providers.ts:495-513` `redactSecret` covers `Bearer …`, URL
  userinfo, `LLM_…`, `oc_sk_…`, `sk-ant-…`, `sk-or-v1-…`, `AIza…`, `ak_…`, `gh[pousr]_…`,
  generic `sk-…`, and `api_key=`/`token=`/`x-aesir-token:` assignments.
- **Hub scrubbing for the main kinds.** `routes.ts:468-496`: `progress`, `quip`, `account`,
  `info`/`tech`/`error` are scrubbed centrally; `account` additionally passes through the
  `sanitizeAccountStatus` whitelist (`routes.ts:166-185`). The HTTP return of the
  manual-key save is sanitized too (`routes.ts:1648`, with the SECRET-04 comment at 1647).
- **Child processes.** The only Python/toolchain spawns in scope use the allowlist env
  `scrubbedKitEnv` (`kit_setup.ts:442-467`): PATH-family + locale/temp only, and any
  key-shaped name (`*_API_KEY`, `*_TOKEN`, `GH_*`, `LLM_*`, …) is dropped even if allowlisted.
  `hybrid_pool.ts` spawns no Python child (grep: no `spawn`/`execFile`/`shell:` in that file);
  the session driver talks HTTP to the same server. The one `execFile` in scope
  (`gog_detect.ts:633`, registry query) passes no env and no secrets.
- **UI side.** `app.js:147-151` scrubs server error messages before display; all server
  strings render via `textContent` (79 matches, zero `innerHTML`).

Failures (the release blockers):

- **P0 — `pair_done.status_data` forwarded raw over SSE.**
  `routes.ts:915-921` publishes `{ kind: "pair_done", …, status_data: event.status_data }`
  with **no** `sanitizeAccountStatus()` call, and the hub's else-branch (`routes.ts:493-495`)
  passes `pair_done` through untouched. The producer is `pairing.ts:211-222`, which sets
  `status_data: st` where `st` is the raw coordinator `CoordStatus` from
  `coord_client.ts:406-408` (`status()` returns the parsed body verbatim — `request()`
  returns `payload as T` at `coord_client.ts:365` with no scrubbing of successful bodies).
  Contrast with the `account` kind in the very same function (line 488) and the HTTP path
  (line 1648), both of which sanitize. This directly violates the project's own SECRET-04
  invariant stated at `routes.ts:161-165` ("forwarding them verbatim on SSE/HTTP would leak
  any extra field a coordinator adds — including echoed keys"). Every successful GitHub
  pairing emits this event.
- **P0 — `snapshot.account.claims` copied verbatim, then broadcast on every snapshot.**
  `applyAccountStatus()` (`routes.ts:932-941`) copies `raw.claims` wholesale via cast
  (line 936) instead of the whitelisted/scrubbed mapping used by `sanitizeAccountStatus`
  (`routes.ts:169-176`). `getStatus()` embeds it as `account: this.account`
  (`routes.ts:993`), and that object is sent (a) as the first SSE frame on every connect
  (`routes.ts:2548-2553`), (b) on every `snapshot` publish (lines 838, 925, 1497, 1567,
  1598, 1624, 1643, 1694, 1902, 1919, 1937), and (c) verbatim on `GET /aesir/status`
  (`routes.ts:2530-2534`). Any extra claim field a coordinator emits — including an echoed
  key-shaped string — reaches the browser unscrubbed. This is squarely the enumerated
  "`snapshot`" sink in the gate criteria.

Lower-severity gaps in the same channel:

- Hub else-branch pass-through (`routes.ts:493-495`) also covers `setup_done`, `status`,
  `match`, `assist`, `setup_progress`. Producers currently pre-scrub (`routes.ts:1517`,
  `1562`; `hybrid_pool.ts:2437`, `3731-3740`), **except** `match`/`assist`, whose
  `message`/`fn_name` are built from coordinator/agent-supplied strings with no scrub call
  (`hybrid_pool.ts:4038-4055`). Low likelihood of secret-shaped content; P2 defense-in-depth.
- Root cause contributor: `coord_client.ts:365` returns success bodies unscrubbed; only
  error paths are scrubbed (lines 318, 331, 348, 361). P2.

## 3. Agent Sandbox — PASS (with residuals noted)

Verified in `prompts.ts:219-313` (`buildAesirSessionPermissions`), mirrored with
validation in `hybrid_pool.ts` (fallback ruleset lines 903-958; PERM-02 lockdown check
rejecting wildcard-prefixed shell allows, lines 2899-2915):

- **Read confinement.** `read`/`glob`/`grep`: `*` allow followed by `/*`, `?:/*`, `*..*`
  denies (`prompts.ts:251-256`), with the blanket `external_directory` deny
  (lines 294-305) as the resolved-path gate.
- **Edit confinement.** Deny-first (`*` deny, line 265), then unit-dir-scoped allows
  (lines 261-268), traversal deny last (line 269).
- **Shell allowlist.** For both `bash` and `shell`: universal `*` deny **first**, then only
  the anchored forms `${py} ${script}` and `${py} ${script} *` for `nwn2check.py` /
  `nwn2lint.py` (lines 283-288), then `*>*` deny last (line 289). No `*${script}` suffix
  pattern exists (P0-1) — the comment at lines 272-276 explains exactly why.
- **Tool blocks.** `webfetch`, `websearch`, `external_directory`, `doom_loop`, `skill`,
  `question`, `task`, `execute` all denied `*` (lines 294-305).
- **Pack confinement.** `hybrid_pool.ts:3531-3569`: staged files via `safeJoinUnder`
  (line 3532) + `assertNoSymlinkParents` (lines 689, 3537 — symlinked parents rejected);
  coordinator-supplied `pack.source_path` clamped into the unit `workDir` (lines 3552-3563).
- **Metacharacter handling in the engine (the key open question — resolved).** The
  permission layer does **not** evaluate the raw compound string. `ShellParse.scan`
  (`packages/core/src/shell/parse.ts:159-165, 235-238`) splits the command into
  subcommands — `;`, `&&`, `|`, `$()`, backticks, and nested substitutions each become
  separate permission resources (scanner descends into subshells, `scan.ts:893`; nested
  substitutions remain resources even inside declarations, `parse.ts:166`) — and
  `evaluateAll` (`packages/core/src/permission/policy.ts:138-148`) denies if **any**
  subcommand is denied (`deny > ask > allow`). `>` redirects stay attached to their
  subcommand resource (handled at `parse.ts:168-173`), so the last-match `*>*` deny catches
  `python3 … > file`. Unanalyzable commands fail closed when a shell deny exists
  (`packages/core/src/shell/permissions.ts:35-38`). Regression tests pin the P0-1 smuggles
  (`packages/server/test/aesir/prompts.test.ts:343-372`), including the explicit note that
  a checker-first compound is safe because the second subcommand is denied by the scanner.

Residuals (P2, accepted or monitor):

- Input redirection (`< file`) on an allowed checker invocation is not denied by `*>*`;
  the checker would receive the file on stdin. No evidence the kit checkers read stdin,
  but the sandbox does not formally close it.
- PowerShell dialect scanning (`parse.ts:159-161`) is a separate code path from POSIX;
  not re-verified end-to-end in this audit. The deny-first + anchored-allow structure is
  dialect-independent, which bounds the risk.
- The checker/linter scripts themselves are trusted kit code executed with the agent's
  privileges by design; their integrity rests on §4 SHA-256 verification.

## 4. Kit & Static — PASS

- **Redirect revalidation every hop.** `kit_setup.ts:1013-1030` (`fetchPinned`): manual
  redirect handling, max 5 hops, `validateKitUrl(location, baseUrl)` called on **each**
  hop before following (line 1027).
- **Origin + HTTPS enforcement.** `kit_setup.ts:1038-1061`: exact `scheme+host+port`
  origin equality with the coordinator (line 1055), HTTPS required except loopback hosts
  (line 1048), URL userinfo rejected.
- **SHA-256 fail-closed.** Missing SHA refuses the download (`kit_setup.ts:1318`);
  download is streamed with incremental hashing and the digest compared before use
  (lines 1337, 1378); mismatch throws.
- **Tar caps.** `MAX_KIT_MEMBERS=5000`, `MAX_KIT_FILE_BYTES=200MiB`,
  `MAX_KIT_TOTAL_BYTES=500MiB` (`kit_setup.ts:17-19`), enforced during streamed read
  (line 695) under a two-pass validate-then-extract with symlink/hardlink/device entries
  rejected and symlinked path components refused/unlinked.
- **Static UI containment.** Doubled defense: lexical `path.resolve` containment
  (`router.ts:508-510`) **and** `realpath` containment against the real UI root
  (`router.ts:449-461`), so planted symlinks cannot escape `uiDir`. CSP +
  `nosniff` on static responses (`router.ts:430-442`). Static assets are served pre-auth
  by design (unauthenticated shell; UI files contain no secrets) while the session cookie
  is minted only for authorized document loads (`router.ts:475-477, 514-524`).

## 5. Launcher & Process — PASS

- **Strict Windows Job Object.** `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`
  (`aesir-launcher/src/job.rs:39`); child create/assign failure kills the child and
  refuses to start (`aesir-launcher/src/server.rs:608-626`) — no orphaned server process
  on the failure path.
- **Token hygiene.** 32-byte token from BCrypt/`/dev/urandom`, passed to the child via
  env only, never argv or URL (`server.rs:45-109`); CLI deletes it from the inherited env
  (above).
- **Graceful shutdown within budget.** Launcher budget 8 s (`server.rs:32`); server-side
  cleanup is capped at 4500 ms with timeout-tolerant logging, then the 200 flushes before
  the deferred exit (`router.ts:367-402`). The stdin-EOF/signal path in the CLI handler
  also routes through `POST /aesir/shutdown` with a 4 s best-effort bound
  (`handlers/aesir.ts:152-171`) so claim giveup runs on every termination path.
- **WebView2 policy.** External http/https/mailto → system browser; downloads denied
  outright including loopback (see §1). No credential is exposed to external origins:
  the token is never placed in page JS, and nav away from the loopback origin hands off
  to the system browser without headers.

## 6. BYOB & Copyright — PASS

- **Repo scan:** `git ls-files` contains **zero** `.exe`/`.dll` (and no NWN2 data
  extensions `.hak/.erf/.tlk/.2da/.nss/.ncs/.bik/.m3d/.flt/.asi`) anywhere in the tree.
  The only shipped binary-adjacent asset is `aesir-assets/AesirContributor.ico`. NWN2 GoG
  1.23 knowledge is limited to SHA-256 hashes in `aesir-assets/known_binaries.json`
  (hash table only — no binaries, no headers).
- **Bundle staging:** `script/aesir-pack-windows.ts` stages only its own artifacts —
  `AesirContributor.exe` (launcher), `opencode.exe`, the UI directory,
  `known_binaries.json` + icon (lines 392-395), the pinned Python 3.12.10 embeddable
  (SHA-256 pinned), and optionally top-level `*.py` from an explicit external `--tools-dir`
  ("tool sources live outside this repo", line 407). **No NWN2 game binaries, data, or
  headers are staged.**
- **Runtime staging is local-only by construction:** `gog_detect.ts` reads/hashes the
  user's own GoG install and hardlinks/copies verified files into the local workspace;
  nothing is uploaded (header comment lines 1-5; `stageGameBinaries` re-verifies hashes
  post-stage).

---

## Findings register

### P0 Blocker

1. **Raw coordinator status forwarded on SSE `pair_done`.**
   `packages/server/src/aesir/routes.ts:920` publishes `status_data: event.status_data`
   verbatim (hub pass-through at `routes.ts:493-495`); source is the unscrubbed coordinator
   body (`pairing.ts:211-222` ← `coord_client.ts:406-408, 365`). Violates gate §2 and the
   codebase's own SECRET-04 invariant (`routes.ts:161-165`). Minimal fix: pass
   `sanitizeAccountStatus(event.status_data)` at line 920 (the sanitizer already exists
   and is used for the identical payload on the `account` kind, line 488).
2. **Verbatim `claims` in every `snapshot` / `GET /status`.**
   `routes.ts:936` copies coordinator `claims` by cast instead of the whitelisted mapping
   (`routes.ts:169-176`); the result is broadcast at `routes.ts:993` → SSE first frame
   (`2552`) and `GET /aesir/status` (`2531`). Violates gate §2 ("snapshot" sink). Minimal
   fix: derive `this.account` via `sanitizeAccountStatus(raw)`.

### P1 Should-fix

3. **`?auth_token=` accepted on all `/aesir/*` paths, not SSE-only.**
   `router.ts:189-192` → `middleware/authorization.ts:56-58`, contradicting the documented
   intent at `router.ts:142-144`. The UI authenticates SSE via cookie (`app.js:2659`), so
   the spelling can be scoped to `GET /aesir/events` (or dropped from the Aesir fallback)
   without breaking the shipped UI. Also remove/adjust the now-misleading
   `aesirLocalAuthToken` helper contract (`aesir-assets.ts:138-145`).

### P2 Minor

4. Hub else-branch (`routes.ts:493-495`) trusts producers for `match`/`assist`/`status`/
   `setup_done`; `match`/`assist` messages (`hybrid_pool.ts:4038-4055`) are unscrubbed
   coordinator/agent strings despite the "scrub centrally, whatever the producer handed
   us" claim (`routes.ts:469`). Scrub `fn_name`/`message` there or in the hub.
5. `coord_client.ts:365` returns successful coordinator bodies unscrubbed (root cause
   feeding P0-1/P0-2); consider scrubbing/whitelisting at `status()` specifically.
6. Input redirection (`<`) on allowed checker commands is not sandbox-denied (§3 residual).
7. `app.js:119,126` still reads `window.__AESIR_LAUNCHER_TOKEN` if a host ever injects it;
   the launcher does not (§1), so this is dead code — delete to remove the footgun.
8. PowerShell-dialect shell scanning (`parse.ts:159-161`) was not verified end-to-end;
   POSIX path is proven by scanner + tests (§3).

---

**VERDICT: NO-GO**

Blockers P0-1 and P0-2 are confirmed, reachable on the normal pairing/status flows, and
violate the explicit gate requirement that keys/shaped secrets NEVER appear raw in SSE
`account`/`snapshot` traffic (and the project's own SECRET-04 invariant). Both fixes are
one-liners reusing the existing `sanitizeAccountStatus` whitelist; once applied (and the
P1 `?auth_token=` scope corrected or explicitly accepted with the doc comment fixed),
this gate can be re-run to a CONDITIONAL GO. All other gate sections (§1 modulo P1, §3,
§4, §5, §6) pass on the evidence above.
