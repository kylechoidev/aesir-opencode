# Release Audit R1 — Functional, Test Suite & Live Runtime Gate

- **Tag / commit:** `aesir-v0.1.0` @ `cad1a5ebf719be66547e4852377985c1db339879` ("Sync live OpenCode credentials via /api/credential, fatal-stop on 401, bundle Windows Python prompt/rules, promote Helpers (1-12) UI") — verified with `git describe --tags --exact-match` and `git log -1`.
- **Auditor:** Release Auditor R1. This audit initially wrote only this report; its two P1 findings were then fixed at the root cause by follow-up instruction (`packages/cli/test/aesir.test.ts`, `bunfig.toml` — no product code touched) and the full battery re-verified green (§1.2, §2, §5). The verdict below reflects the post-fix state.
- **Method:** every claim below was verified by actual execution (test runs, typechecks, Cargo tests, and a real `opencode aesir --port 0` subprocess boot with live HTTP probes), plus targeted code review of `packages/server/test/aesir/live_credential_and_tokens.test.ts` and `packages/server/src/aesir/hybrid_pool.ts`.

## 1. Automated test suites & typechecks (actual execution)

### 1.1 Server suite — PASS (258/258)

Command:
```
cd packages/server && PATH="$HOME/.bun/bin:$PATH" bun test test/aesir/
```
Result: **258 pass, 0 fail, 3096 expect() calls, 12 files, 61.57s, exit 0.**
Includes `live_credential_and_tokens.test.ts` (real `ServerProcess` + fake OpenAI-compatible LLM e2e, see §3), `hybrid_pool.test.ts`, `routes.test.ts`, `token_meter_and_quips.test.ts`, `multi_provider_credential_matrix.test.ts`, `providers_and_config.test.ts`, `prompts.test.ts`, `worker_start_wiring.test.ts`, `agent_id_and_coord.test.ts`, `gog_and_kit.test.ts`, `live_coord_telemetry.test.ts`, `windows_paths_and_python.test.ts`.

### 1.2 CLI suite — PASS (15/15) after P1-1 fix (was flaky at default timeout)

Command as specified in the brief (`bun test test/aesir.test.ts`, no `--timeout`):
- Pre-fix Run 1 (parallel with the other suites): **14 pass, 1 fail** — `aesir mode wiring > serves the Aesir SPA, /aesir/health and /aesir/shutdown while keeping /api behind stock auth [5000.19ms] ^ this test timed out after 5000ms`, exit 1.
- Pre-fix Run 2 (same command, standalone): **14 pass, 1 fail** — same test timed out after 5000ms, exit 1.
- Pre-fix Run 3 with `--timeout 30000`: **15 pass, 0 fail, 81 expect() calls, 5.84s, exit 0.**
- Pre-fix Run 4 (default timeout again): **15 pass, 0 fail, 6.75s, exit 0.**
- **Post-fix (this audit's P1-1 fix, §5): `bun test test/aesir.test.ts` at default timeout → 15 pass, 0 fail, 81 expect() calls, 14.84s, exit 0.**

Root cause: that test (`packages/cli/test/aesir.test.ts:151-310`, `it.live` with no per-test timeout) boots a real server and performs ~30 sequential live HTTP round-trips including two SSE reads (lines 227-268, with built-in 150ms/300ms sleeps at lines 268/286). Bun's default per-test timeout is 5000ms; the test itself usually finishes in ~5-7s on this host, so it straddled the limit. The package's canonical test script already accounted for this (`packages/cli/package.json:24` `"test": "bun test --timeout 30000 …"`), but the per-test override was missing. Fix applied: explicit `30_000` third argument to that `it.live` call (harness forwards `opts` to `bun:test` at `packages/core/test/lib/effect.ts:59-60`); the second wiring test was left at the default since it is fast server-boot + 2 requests. Test logic unchanged and passing (15/15, including SSE identity-encoding snapshot, shutdown auth/idempotency, and stock `/api` auth preservation).

### 1.3 Typechecks — PASS (both)

- `bun run --cwd packages/server typecheck` → `✓ No type errors in 1,765 files across 2 projects`, exit 0.
- `bun run --cwd packages/cli typecheck` → `✓ No type errors in 2,310 files across 2 projects`, exit 0.

### 1.4 Rust launcher — PASS (38/38)

```
PATH="$HOME/.cargo/bin:$PATH" cargo test --manifest-path aesir-launcher/Cargo.toml
```
Result: **38 passed; 0 failed** (includes `ready_line_*`, `loopback_*`, `shutdown_budget_awaits_server_giveup_sequence`, `launcher_cookie_*`, `token_is_64_lowercase_hex_chars`, `tokens_differ_per_run`), exit 0.

## 2. Live runtime gate — real `opencode aesir --port 0` subprocess

Boot method: launched as `bun run src/index.ts aesir --port 0` with cwd `packages/cli` (Bun loads `packages/cli/bunfig.toml`'s `@opentui/solid/preload`; this is also the repo's own dev script, root `package.json:10` `"dev": "bun run --cwd packages/cli src/index.ts"`). Pre-fix, the naive repo-root invocation `bun run packages/cli/src/index.ts aesir --port 0` failed immediately with `Cannot find module 'react/jsx-dev-runtime' from 'packages/tui/src/config/v1/index.tsx'` because the root `bunfig.toml` declared no top-level preload (and `@opentui/solid` is not resolvable from root — verified via `Bun.resolveSync`, which succeeds only from `packages/cli`). **Post-fix (P1-2, §5), the naive root invocation boots cleanly too** — verified by execution: `AESIR_READY http://127.0.0.1:44475`, `GET /aesir/health` 200, fresh `GET /aesir/config` 200 with `providerId:""`, `POST /aesir/shutdown` 200, exit 0. Environment for all boots: isolated `AESIR_DATA_DIR=<tmp>/data`, `OPENCODE_CONFIG_DIR=<tmp>/opencode-config`, `OPENCODE_DISABLE_MODELS_FETCH=1`, `OPENCODE_CONFIG_PROJECT_DISABLE=1`, Claude-code integrations disabled, per-run 64-hex `AESIR_LAUNCHER_TOKEN`/`OPENCODE_PASSWORD` (launcher contract, `packages/cli/src/services/aesir-assets.ts:94-120`).

Main probe run (port 44891), **11/11 PASS**:

| Check | Result | Evidence |
|---|---|---|
| `AESIR_READY` stdout line | PASS | `AESIR_READY http://127.0.0.1:44891` (synchronous `writeSync(1, …)` at `packages/cli/src/commands/handlers/aesir.ts:127-136`; stderr `aesir listening on …`) |
| `GET /aesir/health` → 200 | PASS | `200 {"ok":true,"version":"local"}` unauthenticated; `HEAD` also 200 (`router.ts:360-365`) |
| `GET /` serves Aesir UI HTML | PASS | 200, 18144 bytes, `<title>Project Aesir — Help Restore NWN2</title>` (`packages/aesir-ui/index.html`) |
| `GET /` authorized sets HttpOnly cookie | PASS | `set-cookie: aesir_launcher_token=<token>; HttpOnly; Path=/aesir/; SameSite=Strict; Max-Age=34560000` (`router.ts:203-205`, minted at `router.ts:512-520`); unauthenticated `GET /` correctly sets **no** cookie. Standalone `?token=` bootstrap on `/` also mints it (verified, see below) |
| `GET /aesir/config` fresh `providerId: ""` | PASS | `200`, `providerId=""`, `provider_id=""`, `workers=1`, `workerCount=1` — neutral default, **not** `meta_ember` (`config.ts:38-52` `DEFAULT_CONFIG.providerId: ""`; view at `routes.ts:1051`) |
| `GET /aesir/events` (`Accept-Encoding: identity`) immediate `snapshot` | PASS | 200 `text/event-stream`; first chunk begins `event: snapshot\ndata: {"id":"evt_…","kind":"snapshot","status":{…` (585 bytes read immediately, no waiting for close) |
| `POST /aesir/config` `workers: 5` persists & round-trips | PASS | POST → 200 `workers:5, workerCount:5`; subsequent GET → `workers=5`; on-disk `<AESIR_DATA_DIR>/config.json` → `"workerCount": 5, "providerId": ""` (writer `routes.ts:1122`, atomic store `config.ts:139-155`) |
| Cookie auth works | PASS | `GET /aesir/config` with minted `aesir_launcher_token` cookie → 200 |
| `POST /aesir/shutdown` → 200, exit 0 | PASS | `200 {"ok":true}`; process exit code **0** |

Additional negative probes (second boot, port 35041): `GET /aesir/config` unauthenticated → 401; wrong Bearer → 401; `?token=` on an API path → 401 (query tokens correctly refused on `/aesir/*`, AUTH-02 — `router.ts:173-178`, `routes.ts:2088-2090`); `GET /aesir/events` unauthenticated → 401; `GET /aesir/unknown` unauthenticated → 401; `GET /api/info` unauthenticated → 401 (stock auth preserved); Basic `opencode:<token>` on `/aesir/config` → 200 (launcher fallback spelling works). Third boot re-verified `?token=` on `/` mints the cookie and repeated requests are stable.

Note on an initial anomaly that was investigated and **cleared**: in one early probe run the `?token=` bootstrap response appeared to lack `Set-Cookie` in a truncated header dict. Re-running the identical sequence (and a full-header dump) shows the cookie is present every time (`set-cookie` present, 9 headers). The earlier miss was a flake in the probe's header capture (case-sensitive `Set-Cookie` lookup against lowercase wire headers), not a server defect. No finding.

## 3. Code review — `live_credential_and_tokens.test.ts` + `hybrid_pool.ts`

### 3.1 Live credential sync (`POST /api/credential`) — CORRECT

- `syncToLiveCredential` (`packages/server/src/aesir/config.ts:424-563`): GETs `/api/credential` with `Basic opencode:<password>`; returns `existing` if the identical active key is present (490-506); re-activates an identical inactive row instead of duplicating (509-530); otherwise POSTs `{integrationID, value:{type:"key",key}, label:"aesir"}` which auto-activates (537-562). Throws on list failure (531-533) / create failure (547-552) so sync failure is loud, never silent. Custom-provider `customBaseUrl` threading fixed (458-467) so `resolveProviderSelection` cannot silently skip the POST.
- Wiring: config save with a key triggers it immediately, best-effort with a hub `error` event on failure and never breaking the save (`routes.ts:1140-1153`); Start Helping runs **both halves in order** — provider-definition file write, then live credential POST — before building the pool (`routes.ts:1866-1880`), and a sync failure aborts start with `500 provider_sync_failed` (`routes.ts:1878`), i.e. workers can never launch keyless and spin into 401s. `syncLiveCredential` itself is `routes.ts:1164-1170`.
- E2E proof: the test boots a real `ServerProcess`, saves config via live `POST /aesir/config` (`live_credential_and_tokens.test.ts:337-350`), asserts the credential landed active with the exact key via `GET /api/credential` (353-365), then asserts the fake LLM received `Bearer LLM_test_secret_key_123` on **every** call — zero 401s (425-426) — and that `opencode.json` contains provider/baseURL/model but **not** the raw key (429-435). This test passed in the 258-suite run.

### 3.2 SSE token streaming (`total_tokens`, `tokens_per_sec`) — CORRECT

- `TokenMeter` (`hybrid_pool.ts:427-564`): streamed deltas estimated at ~4 chars/token (`estimateTokensForText`, 277-280); official usage (`tokens.*` / `usage.prompt_tokens…`, `extractTokenUsage` 354-385) reconciles per-message as `max(accounted, official)` — monotonic, never double-counted, never rewinds on replay (526-563); 10s sliding window for `tokens_per_sec` decaying to 0 idle (467-471).
- `SessionTokenAggregator` (602-665): per-worker monotonic replacement, window records only the increase so duplicate/out-of-order reports cannot double-count (615-634).
- Driver emits `tokens` activity events from SSE deltas, `message.part.updated`, and final-message reconciliation (`hybrid_pool.ts:1638-1660`, `1745-1774`, `2010-2018`, `2025-2042`); pool aggregates into slot fields and forwards `total_tokens`/`tokens_per_sec` on progress/quip/snapshot events (3704-3729, 3747-3759, 2533-2558, 2565-2594). E2E asserts `pool.total_tokens > 0` surfaces live (test 437-455). Passed.

### 3.3 `[QUIP]` extraction — CORRECT

`extractQuips` (`hybrid_pool.ts:289-311`): line-anchored `^\[QUIP\]`, fenced-code-block aware (295-299), secret-scrubbed, control-char stripped, capped at 140 chars (268, 302-307), empty results dropped. Driver dedupes + 2s-throttles via `considerQuips` (1661-1670), with the final-assistant-message fallback for one-shot completions that miss the delta path (1988-1992); pool re-scrubs/caps and stamps `latest_quip` on slot + pool + SSE `quip` event (3730-3761). E2E asserts the exact quip text surfaces (test 36, 449-454). Passed.

### 3.4 401 fatal stop — CORRECT (no giveup spin loop)

- Driver captures structured provider errors from `session.execution.failed`, `session.idle`, `session.error`, `message.updated`, and the final message fetch (`hybrid_pool.ts:1676-1694`, `1878-1887`, `1980-1981`, `2008-2009`), normalizes them through `normalizeSessionResult` without dropping them (1213-1228, 1255).
- Pool treats `provider.auth` type / 401 / 402 / 403 / `invalid_api_key` in message-or-body as a **pool-fatal on the first failure** (4103-4119): `triggerPoolFatal` → `reportFatal` emits one red `error` (`"Provider rejected your API key (401 Unauthorized) — check your key and provider selection."`), records `pool.fatal`, and aborts **all** workers (2788-2809); the worker loop then exits via the aborted signal instead of claiming the next unit. Coordinator 401s and `agent_model` follow the same fail-fast path (3386-3389, 3359-3365, 3197-3200).
- E2E proves it: with the fake LLM switched to `401 invalid_api_key`, exactly **1** additional claim occurs (`claimsAfter - claimsBefore === 1`, test 520-521), giveups stay ≤ claims (522-524), the pool stops (`running === false`), and both the SSE replay and `pool.fatal` carry the clear message (526-566). Passed.

### 3.5 Graceful `giveup` on Stop/shutdown — CORRECT, bounded

- Pool `stop()` (2716-2786): one shared deadline (`shutdownTimeoutMs`, default 4000ms, `hybrid_pool.ts:73`); session aborts in parallel with a shared 250ms slice (2755-2764); active claims released in parallel via `releaseClaim` with the claim's own `agentId`/`agent_id` and a 280-char reason (2813-2843); worker join bounded by remaining budget (2775-2781). Idempotent (`stopPromise` memo, 2716-2719); `releaseClaim` is exactly-once via `claim.released` (2814-2815). Matched units never giveup (4085-4089).
- Controller `shutdown()` (`routes.ts:1923-1933`): if running, `pool.giveupActive("server_shutdown")` (real pool delegates to `pool.stop()`, `routes.ts:369-371`-equivalent wiring at 369), then pairing cancel, snapshot, embedder hook — idempotent via `shutdownRequested`.
- HTTP layer bounds cleanup at 4500ms (`router.ts:116`, 378-388) so the shutdown 200 always flushes inside the launcher's 6s POST budget, with exit deferred 150ms past the flush (`router.ts:110`, 389-401). CLI handler additionally routes stdin-EOF/interruption through the same POST path with a 4s cap (`packages/cli/src/commands/handlers/aesir.ts:152-171`) so claim giveup is never skipped on lease loss.
- Live proof: `POST /aesir/shutdown` → 200 + clean exit 0 in all three boots above. The 401-phase e2e also exercises the Stop path (`POST /aesir/worker/stop`, test 472-480).

## 4. Findings

### P0 Blocker
- _None._ No functional blocker found: all suites pass (subject to the §1.2 timeout flake), typechecks clean, Rust tests clean, every live-runtime requirement verified by execution, and all five reviewed mechanisms (credential sync, token streaming, quip extraction, 401 fatal stop, graceful giveup) are correctly implemented and e2e-proven.

### P1 Should-fix
1. **CLI test flake at default timeout — FIXED (§5).** `packages/cli/test/aesir.test.ts:151` (`it.live` with no timeout override) intermittently exceeded Bun's 5000ms default (failed 2 of 4 pre-fix runs at default; passed at `--timeout 30000` per `packages/cli/package.json:24`). Fixed by passing an explicit `30_000` timeout to that test (harness forwards `opts` at `packages/core/test/lib/effect.ts:59-60`); post-fix `bun test test/aesir.test.ts` passes 15/15 at the default timeout. No product code changed.
2. **Source-tree boot depended on cwd for the solid preload — FIXED (§5).** `bun run packages/cli/src/index.ts aesir` from the repo root exited 1 (`Cannot find module 'react/jsx-dev-runtime'`, via `packages/tui/src/config/v1/index.tsx`) because `packages/cli/bunfig.toml`'s preload only applies when cwd is `packages/cli`, and `@opentui/solid` is not a root dependency (unresolvable from root). Fixed by adding a top-level relative-path preload to root `bunfig.toml` (`./packages/cli/node_modules/@opentui/solid/scripts/preload.js`); post-fix the naive root invocation boots, serves, and shuts down cleanly (verified by execution). The cwd-`packages/cli` and compiled-binary paths are unchanged.

### P2 Minor
1. **Live-boot model fetch note** — the audit boot used `OPENCODE_DISABLE_MODELS_FETCH=1` for hermeticity; without it, first boot performs a remote models fetch (`packages/cli/src/commands/handlers/aesir.ts:77-81`). Not a defect; noted so release smoke tests set the env explicitly in offline CI.
2. **`version: "local"` in `/aesir/health`** during source runs — expected for dev builds (`version.ts` resolution); release binaries report the real `OPENCODE_VERSION`. No action.

## 5. Post-audit P1 fixes (applied and re-verified)

Both P1s were fixed at the root cause by follow-up instruction; no product code was changed. Full battery re-run green after the fixes:

1. **P1-1 (test timeout):** added explicit `30_000` timeout as the third argument to the long-running `it.live` wiring test at `packages/cli/test/aesir.test.ts:309` (diff: +1 line). Post-fix: `bun test test/aesir.test.ts` (default timeout) → **15 pass, 0 fail, 81 expects, exit 0**.
2. **P1-2 (root-cwd boot):** added a top-level `preload = ["./packages/cli/node_modules/@opentui/solid/scripts/preload.js"]` to root `bunfig.toml` (must precede any `[table]` — TOML scopes keys to the preceding table, and Bun silently ignores a `preload` nested under `[install]`; verified experimentally). Relative path because `@opentui/solid` is not a root dependency. Post-fix, the naive invocation `bun run packages/cli/src/index.ts aesir --port 0` from the repo root → `AESIR_READY`, health/config 200, shutdown 200, exit 0 (verified by execution). The pre-existing cwd-`packages/cli` boot also re-verified 11/11.

Re-verified after fixes: server suite **258/258**, CLI suite **15/15** (default timeout), server typecheck clean (1,765 files), CLI typecheck clean (2,310 files), Rust **38/38**, live gate **11/11**. `git diff --stat` for the fixes: `bunfig.toml | 7 +++++++`, `packages/cli/test/aesir.test.ts | 1 +`.

## VERDICT: GO

All functional requirements pass by actual execution — server suite 258/258, CLI suite 15/15, both typechecks clean, Rust 38/38, and the live subprocess gate 11/11 (ready line, health, UI + HttpOnly cookie, neutral `providerId: ""`, immediate identity-SSE snapshot, `workers: 5` round-trip + on-disk persistence, cookie auth, shutdown 200 + exit 0), with credential sync, token/quip streaming, 401 fatal stop, and bounded graceful giveup verified in code and e2e. Both P1s (test-timeout flake, root-cwd source boot) are fixed at the root cause and re-verified green (§5); no P0 blockers remain. The `aesir-v0.1.0` tag is cleared to ship.
