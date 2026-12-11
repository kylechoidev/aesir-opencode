# R5 — Live Coordinator Protocol Compatibility & Fork Hygiene Gate

| Item | Value |
|---|---|
| Auditor role | Release Auditor R5 |
| Fork under audit | `/home/redking/aesir-opencode`, branch `aesir`, tag `aesir-v0.1.0` |
| HEAD / tag | `cad1a5ebf719be66547e4852377985c1db339879` == `aesir-v0.1.0` (verified `git rev-parse HEAD aesir-v0.1.0`) |
| Coordinator under audit | `/home/redking/Neverwinter-Nights-2-Reverse-Engineering/tools/aesir_coord/` (`api.py`, `auth.py`, `accounts.py`, `mcp_gateway.py`) + `scripts/nwn2check.py` |
| Client files audited | `packages/server/src/aesir/coord_client.ts`, `hybrid_pool.ts`, `kit_setup.ts`, `pairing.ts`, `prompts.ts`, `routes.ts`, `types.ts`, `agent_id.ts` |
| Method | Line-by-line request/response field comparison of every client call against server handler + MCP gateway tool schemas. No source edited. No live network calls made (static audit against the server tree above). |
| Working tree at audit | Clean except untracked `docs/aesir/release_check/` (this audit series). |

**Bottom line:** the REST wire protocol is compatible almost everywhere, and the fork diff is surgical. Two defects in the live happy path block release: the model prompt directs every session to call an MCP `attempt` tool that the live gateway does not expose (P0-1), and the pool's safety-net REST `submit` can never succeed because the required checker `verdict` is never captured or sent (P0-2). Both are small, well-localized fixes. Full verdict and severity list at the end.

---

## 1. Endpoint-by-endpoint field audit

Server error envelope for all tools: `{"error": "<code>", "message": "<text>"}` (`api.py:155-161` `ApiError.body`). Client `extractErrorCode`/`extractErrorMessage` (`coord_client.ts:64-81`) handle both this string spelling and a nested `{error:{code,message}}` spelling, so error codes used below (`slow_down`, `agent_busy`, `agent_model`, …) survive intact.

Auth model (server): `POST /api/v1/<tool>` requires a Bearer key (`_auth`, `api.py:1339`), is rate-budgeted unless the tool is in `NEVER_LIMITED = ("giveup","status","flag","release","release_tu","standards","explain_rule","list_units")` (`accounts.py:177`; charged at `api.py:556`), and honours `Idempotency-Key` only for `("claim","claim_tu","submit","submit_tu")` (`api.py:94,565`). Client sends `Authorization: Bearer <key>` on all authenticated calls and refuses to call without a key (`coord_client.ts:275-278`). Consistent.

### 1.1 `GET /api/v1/progress` — PASS

| Direction | Server (`api.py:621-622` → `progress()` `:4261-4272`) | Client | Result |
|---|---|---|---|
| Request | Unauthenticated GET; optional `/progress/<binary>` sub-path | `fetchProgress()` GET, `auth:false` (`coord_client.ts:371-372`) | Match |
| Response | `{binaries:[{binary,units,bytes,verified,verified_bytes,pending,claimed,open}], at}` | `CoordProgress` is untyped `{[k:string]:unknown}` (`types.ts:358-360`); `routes.ts:1990-1992` aggregates dynamically | Wire OK; type carries no contract (P2-6) |

### 1.2 `GET /api/v1/kit/latest` — PASS

| Direction | Server (`api.py:643-645` → `kit_latest()` `:1881`, return `:1907-1928`) | Client | Result |
|---|---|---|---|
| Request | Unauthenticated GET, optional `?version=` | `fetchKitLatest()` GET, `auth:false` (`coord_client.ts:376-377`); `kit_setup.ensureKit` fetches `${base}/api/v1/kit/latest` directly (`kit_setup.ts:1237`) when no client injected | Match |
| Response | `kit_version, standards_version, min_supported_kit, effective_at, grace_until, grace_active, newly_enforced_rules, released_at, kit_sha256, artifacts[], artifacts_sha256, tarball_artifact, download_urls{latest_manifest,manifest,tarball}, mcp_download_available, install_steps, human_update_message` | `KitManifest` (`types.ts:164-173`, `kit_setup.ts:50-57`) models `kit_version, kit_sha256, artifacts[{name,url,sha256}], standards_version, grace_until, grace_active, install_steps` + index signature | Subset is sufficient |
| Download | Artifact entries carry `name/url/sha256` (map built at `api.py:366-382`) | `ensureKit` picks the `aesir-kit*.tar.gz` artifact, **requires** a SHA-256 and refuses unverified downloads (`kit_setup.ts:1304-1318`), same-origin pins the URL (`:1321`), streams with a byte cap (`:1352-1353`; cap const `kit_setup.ts:18`) | Match, fail-closed |

`tarball_artifact` / `download_urls` / `min_supported_kit` are ignored client-side; selection via `artifacts[]` is equivalent because the server populates `artifacts` from the same manifest (`api.py:1886`). No finding.

### 1.3 `POST /api/v1/device/code` and `POST /api/v1/device/token` — PASS

| Direction | Server | Client | Result |
|---|---|---|---|
| Code request | Unauthenticated, body ignored (`api.py` handle, `path == "/api/v1/device/code"`) | `startDevicePairing()` POST `{}` `auth:false` (`coord_client.ts:381-382`) | Match |
| Code response | `create_device_code` (`auth.py:258-281`): `{device_code, user_code, verification_uri, verification_uri_complete, expires_in, interval}`; TTL 900 s, interval 5 s (`auth.py:27-28`) | `DeviceStart` (`types.ts:220-228`) declares exactly these six fields; `pairing.ts:143-144` uses `interval`/`expires_in` with the same defaults | Match |
| Token request | `{device_code}` required (`auth.py:321-322`) | `pollDeviceToken()` POST `{device_code}` `auth:false` (`coord_client.ts:386-396`) | Match |
| Token pending | 400 `{error:"authorization_pending", interval}` (`auth.py:348`) or `{error:"slow_down", interval:+5}` (`auth.py:346`) | `pollLoop` continues on `authorization_pending` (`pairing.ts:238`), increments own interval on `slow_down` (`pairing.ts:232-236`) | Match (client ignores server-returned interval — P2-5) |
| Token denied/expired | 400 `expired_token` (`auth.py:331`), `access_denied` (`auth.py:333`), `invalid_grant` on reuse (`auth.py:335`) | `expired_token`/`access_denied` finish failed (`pairing.ts:239-247`); other 4xx finish with generic message (`pairing.ts:249-255`); 5xx/network keep polling (`pairing.ts:248`) | Match |
| Token success | 200 `{access_token, token_type:"Bearer", handle, tier, note}` — one-time consume (`auth.py:349-362`) | Persists key, verifies via `withKey(key).status()`, surfaces only a redacted hint (`pairing.ts:208-225`) | Match |

### 1.4 `POST /api/v1/status` — request PASS, response consumption FAIL (P1-1)

Request: client `status()` POST `{}` with auth (`coord_client.ts:406-407`). Server `tool_status` (`api.py:3967-4031`) ignores the body; `status` is in `NEVER_LIMITED` so it is never budget-charged. Match.

Response (server `api.py:3993-4031`, tiers `accounts.py:50-57`, claims `accounts.py:570-573`):

- Top level: `handle, tier, paused_until, banked_quota_resets, banked_reset_progress, strikes, strikes_7d, lapsed_24h, verifications{verified,failed,refused_standards,needs_review,pending}, quotas{max_claims,active_claims,daily_submissions_cap,daily_submissions_used,banked_quota_resets,pending_cap,pending_now,claim_paused_until,submit_paused_until}, limits{…}, never_limited, tiers, claims[], problems, news, kit_version, grace_notice`.
- `strikes_7d` is an **object** `{strike_count, verdicts_7d, ratio, pause_threshold_active}` (`accounts.py:392-397`), not a number.
- There is **no top-level `verified_7d`** and no `tier_limits`; verified counts live under `verifications.verified`.
- Each claim is `{claim_id, binary, unit, lease_until, created, agent_id, pack_version, tu_id, this_key}` (`accounts.py:570-573`, `api.py:3974-3976`). There is no `state` field.

Client: `CoordStatus` declares `verified_7d?: number`, `strikes_7d?: number`, `tier_limits?` (`types.ts:408-417`) — none of which exist on the wire in that shape.
`routes.ts:166-185` (`sanitizeAccountStatus`, also `routes.ts:934-939`) whitelists `handle, tier, claims{binary,unit,agent_id,state}, verified_7d, strikes_7d, paused_until`, reading the two `_7d` fields as numbers. Against the live server both therefore always render `0`, and `claims[].state` is always `undefined` while `lease_until`/`created`/`this_key` are dropped. The pool's own stale-recovery path is unaffected because it only reads `claims[].{agent_id,binary,unit}` (`hybrid_pool.ts:1287-1292`), which do match. Dashboard account telemetry is silently wrong. → **P1-1**.

### 1.5 `POST /api/v1/list_bands` — PASS

| Direction | Server (`api.py:1702-1736`) | Client | Result |
|---|---|---|---|
| Request | `{agent_id}` via `_agent_id` (`api.py:1374-1378`) | `{agent_id}` (`coord_client.ts:411-412`) | Match |
| Response | `{verified_toolchains, bands:[{binary_id, toolchain_id, size_band, open_funcs, open_bytes, unlocked}]}` (`api.py:1728-1736`); band names are V2 (`V2_SIZE_BANDS`, `api.py:86-89`) | Normalises `binary_id→binary`, `band→size_band` fallbacks (`coord_client.ts:420-449`); `CoordBand` (`types.ts:362-373`) matches | Match |

Pool consumption `pickOpenBand`/`bandKey`/`bandBinary` (`hybrid_pool.ts:3097-3140`) reads `size_band ?? band`, `binary ?? binary_id`, `unlocked`, `open_funcs` — all present. `PREFERRED_BANDS` (`hybrid_pool.ts:77`) are V2 names present in server output. Note: client discards `verified_toolchains` from this response (returns bands only); the pool does not need it. No finding.

### 1.6 `POST /api/v1/list_units` — PASS

| Direction | Server (`api.py:4036-4258`; authenticated tool but in `NEVER_LIMITED`) | Client | Result |
|---|---|---|---|
| Request | `binary\|binary_id, state (open default), band\|size_band XOR min/max_size, toolchain_id\|toolchain, format∈{compact,addresses,full}, include_paused, limit, offset` (`api.py:4043-4134`) | Pass-through + `sizeBand→size_band`, `toolchainId→toolchain_id` (`coord_client.ts:453-462`); `ListUnitsRequest` (`types.ts:510-522`) covers all server keys | Match |
| Response (compact/full) | `{binary,states,format,total,returned,offset,limit,has_more,at, units:[{binary,addr,rva,size,state,toolchain_id}]}` (+`name,flags,paused` when `full`) (`api.py:4213-4258`) | Normalises `addr→unit`, preserves wire fields (`coord_client.ts:464-501`); `CoordUnit` (`types.ts:375-388`) matches | Match |

Pool call (`hybrid_pool.ts:3266-3277`) sends `{binary, band, sizeBand, size_band, toolchainId, toolchain_id:"vc8_sp1", state:"open", format:"full", limit:80}`. Sending both `band` and `size_band` is accepted (server only rejects band+min/max together, `api.py:4083-4084`, and accepts either map's names, `:4086-4099`); `format:"full"` is valid (`:4114-4121`). Two pool filters are dead against the real shape — `u.state === "paused"` (`hybrid_pool.ts:3288`; server never emits a `paused` *state*, it is a separate boolean only in `full` format) and `failed_attempts >= 3` (`hybrid_pool.ts:3290`; server units have no such field). Harmless but misleading. → P2-4.

### 1.7 `POST /api/v1/claim` and the `_packet` response — PASS (wire), one dead request field (P2-1)

Request (server `tool_claim`, `api.py:2862-2982`): `binary|binary_id` (`_binary`, `:1349-1355`), `agent_id` (regex `accounts.py:180`, 1–64 chars; error text at `api.py:1377` says 1–32 — client enforces ≤32, `agent_id.ts:18`, safely stricter), `model` 1–64 chars default `"unstated"` (`api.py:2865-2867`; client `claimModel` is `${provider}:${model}` truncated to 64, `agent_id.ts:72-73`), `lane`, and either `unit|rva` XOR `band|size_band|min_size|max_size` (`api.py:2872-2874`). Client `claim()` (`coord_client.ts:509-517`) maps `agentId→agent_id`, `sizeBand→size_band`, and sends a fresh-UUID `Idempotency-Key` header (`:529`) which the server honours for `claim` (`api.py:94,565`). Pool sends explicit-unit candidates then a band fallback (`hybrid_pool.ts:3300-3323`), matching the server's XOR rule.

Response `_packet` (`api.py:1593-1625`): `{binary, binary_id, unit, va, rva, toolchain_id, resumed, cowork_slot, region_board, starting_draft, standards_version, claimed_kit_version, kit_sha256, artifacts_sha256, grace_notice, claim{claim_id,agent_id,model,cowork_slot,created,lease_until}, unit_facts, history, giveups, best_attempts, leads, flags, pack{version,dir,files-dict}, source_path, steps{…}, done_when}`. Client `normalizeClaimResponse` (`coord_client.ts:122-169`) backfills `binary/binary_id/unit/addr` and `claim.{binary,binary_id,unit}`, lifts `size` from `unit_facts`, and preserves the `pack.files` **dict** verbatim (type `ClaimPack.files?: ClaimPackFile[] | Record<string,string>`, `types.ts:444`; both shapes stage). `CoordClaimResponse` (`types.ts:449-463`) covers the wire fields. Match.

Dead field: pool band-claim also sends `exclude_units` (`hybrid_pool.ts:3319-3320`, mapped at `coord_client.ts:513`). The server has no `exclude_units` handling anywhere in the claim path (`_pick`, `api.py:2984-3006`, reads only band/size/min/max/lane) — unknown keys are silently ignored, so the pool's tried-unit exclusion does nothing server-side. The pool self-heals by immediately giveup-ing a re-claimed tried unit (`hybrid_pool.ts:3417-3430`), at the cost of a wasted claim+giveup cycle. → P2-1.

### 1.8 `POST /api/v1/attempt` (REST) — client PASS, effectively unreachable in the live loop (see P0-1)

Server `tool_attempt` (`api.py:3064-3088`): `{binary, unit|rva, agent_id, verdict}` where `_verdict` (`api.py:1390-1404`) requires `verdict.verdict ∈ VERDICTS` and `verdict.{binary,unit}` equal to the claim; optional `source` (≤256 KiB, `MAX_SOURCE` `api.py:71`) must hash to `verdict.src_sha256` (`api.py:3072-3073`). Response `{attempt_id,binary,unit,verdict,counts_against_unit,pack_version,state}`.

Client `attempt()` (`coord_client.ts:535-552`) passes `verdict`/`source` through untouched (wire-correct if the caller supplies the checker object) and additionally flattens `verdict_sha256/source_sha256/match_pct/diff_bytes` to top level, which the server ignores (it reads `verdict.diff_bytes`). Harmless.

However, **no production call site uses it**: `grep coordClient.attempt` over `hybrid_pool.ts`/`routes.ts` returns nothing. Attempt telemetry in a live session therefore depends entirely on the model calling MCP `attempt` — which does not exist (§2). → P0-1.

### 1.9 `POST /api/v1/submit` — REST method PASS; pool call site FAIL (P0-2)

Server `tool_submit` (`api.py:3229-3296`): `{binary, unit, agent_id, verdict, source|source_code}` — `_verdict` as above, `verdict.verdict` must be `MATCH-BYTES` (`:3238-3239`), `sha256(source)` must equal `verdict.src_sha256` (`:3241-3242`), source ≤256 KiB. Optional `model_name/harness_name/local_check`. Idempotent (`api.py:94`). Response `{attempt_id,submission_id,binary,binary_id,unit,rva,src_sha256,source_blob_sha256,state,verdicts}`.

Client `submit()` (`coord_client.ts:556-568`) preserves `verdict` from `...rest` and forces `source_code` when absent — wire-correct. `SubmitRequest.verdict` exists (`types.ts:567`).

The pool's only REST submit call site — the "safety-net" submit at `hybrid_pool.ts:4058-4071` — sends `{binary,unit,agentId,agent_id,source,sourceCode,modelName,model_name,harnessName,harness_name}` and **no `verdict`**. Against the live server this is a guaranteed `400 bad_request` ("verdict must be the checker's JSON"). The verdict is lost before that: `SessionRunResult.verdict` is declared (`hybrid_pool.ts:1135`) but `normalizeSessionResult` drops it (return object `hybrid_pool.ts:1242-1262` has no `verdict`), and `OpenCodeSessionDriver` never extracts checker JSON — it only regex-detects the text `MATCH-BYTES` / a `/submit/` tool name (`hybrid_pool.ts:1806,1993`). When the safety net fires (matched, not MCP-submitted, driver returned source), the failed submit is swallowed (`:4072-4074`) and the claim is marked released without submit or giveup (`:4086-4089`), leaving the server claim to lapse on lease expiry and the matched source uncredited; the pool only recovers on its next claim via `agent_busy` handling. → **P0-2**.

Related prompt gap: `prompts.ts:173` tells the model to "call submit with binary …, unit …, agent_id … and the matched source" — it never mentions the required `verdict` argument (MCP schema requires `verdict`, §2). A literal-minded model submits without it and gets a 400. → P1-3.

### 1.10 `POST /api/v1/giveup` — PASS

Server `tool_giveup` (`api.py:3298-3353`): `{binary, unit, agent_id, reason}` with `_text(…,300,one_line)` (`:3302`), optional `best_attempt_id` (must be the caller's own attempt, `:3315-3318`), `closest_source_code` (≤256 KiB, `:3306-3312`), `closest_match_pct` (stored only together with a closest source, `:3338-3352`). Response `{giveup_id,binary,unit,tooling_refusal,state}`. `giveup` is never rate-limited (`accounts.py:177`).

Client `giveup()` (`coord_client.ts:577-611`): truncates `reason` to 280 (stricter than server's 300 — safe), sends `closest_source_code` only when non-empty, passes `closest_match_pct` through. Pool call sites (`hybrid_pool.ts:2819-2826`, stale recovery `:1294-1300`, already-tried `:3418-3425`) send only `{binary,unit,agent_id,reason}` — wire-correct, but never `best_attempt_id`/`closest_*`, because the pool captures no attempt ids (consequence of P0-1). Giveup handoff drafts are therefore never shared from the pool. → P2-7.

### 1.11 `POST /api/v1/save_draft` and `POST /api/v1/flag` (REST) — PASS, unused by pool

- `save_draft` (server `api.py:3090-3120`): `{binary,unit,agent_id,source_code|source (required), share?, overall_match_pct|match_pct?, region_updates?, notes?}`. Client `saveDraft()` (`coord_client.ts:614-631`) forces `source_code` when absent and passes `match_pct`. Wire-correct. No pool call site (model-MCP only, §2, where the tool exists).
- `flag` (server `api.py:3914-3926`): `{binary,unit,kind|flag_type ∈ FLAG_KINDS (accounts.py:43-47), detail|evidence ≤1000}`; never rate-limited. Client `flag()` (`coord_client.ts:638-645`) is a faithful pass-through. No pool call site — the pool never auto-flags e.g. `wrong_opt_flag` despite the client capability existing. Opportunity loss only. → P2-7.

### 1.12 `POST /api/v1/start_here` attestation — real-kit path PASS; type + fallback FAIL (P1-2)

Server `tool_start_here` (`api.py:1628-1700`) requires: `agent_id` (`_agent_id`), **`kit_version`** (`_text`, 32, one-line, `:1630`), `host_os ∈ {windows,linux_wine,macos_wine}` default `linux_wine` (`:1631-1633`), **`detected_toolchains` array** with items `{toolchain_id, compiler_sha256, backend_sha256?}` matched against DB pins (`:1634-1655`), **`detected_binaries` array** with items `{binary_id, pe_sha256}` (`:1656-1668`); optional `harness`, `model_family` stored on the session (`:1673`). Response `{session_caps:{verified_toolchains,verified_binaries,rejected_hashes}, kit_manifest(+update_required), grace_notice, multi_tu_workflow}` (`:1679-1700`). History shape `session_caps` is also what later gates claims (`verified_binaries`/`verified_toolchains` checks in `tool_claim`, `api.py:2896-2911`).

Client reality check:

- Wire path is correct **when a real kit is installed**: `kit_setup.runReportCaps` runs `nwn2check.py --report-caps --agent-id …` (`kit_setup.ts:1567-1576`), whose `report_caps()` returns exactly `{agent_id,harness,model_family,host_os,kit_version,detected_toolchains,detected_binaries}` (`nwn2check.py:289-300`) with detected entries `{toolchain_id,compiler_sha256,backend_sha256?}` (`nwn2check.py:179-181`) and `{binary_id,pe_sha256}` (`nwn2check.py:209`), `host_os` from `detect_host_os()` (`nwn2check.py:69-75`). `stampCaps` (`hybrid_pool.ts:3034-3040`) spreads those keys through and forces `harness`/`model_family`. This matches the server contract field-for-field.
- But the declared request type is the **response** shape: `SessionCaps` (`types.ts:349-356`) is `{agent_id?, verified_binaries?: string[], verified_toolchains?: string[], harness?, model_family?}` — it has no `detected_toolchains`/`detected_binaries`/`kit_version`/`host_os` (runtime survives only via the index signature). `coord_client.startHere(caps)` (`coord_client.ts:401-402`) ships whatever object it is given.
- The fallback is broken: when no kit/python is found, `obtainCaps` synthesises `{}` + stamps (`hybrid_pool.ts:3028-3040`), i.e. `{agent_id,harness,model_family}` only. The live server rejects that (`kit_version`/`detected_*` required), the worker logs an error and exits (`hybrid_pool.ts:3194-3202`). The comment claiming externally-attested hosts "can still start_here" (`hybrid_pool.ts:3000-3002`) is false against this server.
- Post-hoc check reads the wrong object: `caps.verified_toolchains` / `caps.verified_binaries` (`hybrid_pool.ts:3204-3205`) are read from the **request** caps (report-caps output contains `detected_*`, never `verified_*`), so the "empty verified caps" warning fires on every healthy start and the response `session_caps` (discarded at `:3195`) is never validated. Claims remain server-gated regardless. → P1-2 (fallback + type conflation), P2-2 (dead check).

---

## 2. Streamable-HTTP MCP (`https://nwn2.dnd35tools.top/mcp`)

### 2.1 How the driver attaches — PASS

`OpenCodeSessionDriver.run` (`hybrid_pool.ts:1512-1577`) builds a remote MCP config `{serverName:"nwn2" (default, hybrid_pool.ts:69,1400), type:"remote", url:"https://nwn2.dnd35tools.top/mcp" (hybrid_pool.ts:66,1399), headers:{Authorization:"Bearer <key>"}, oauth:false, protocol:"auto"}` (pool construction at `hybrid_pool.ts:3671-3680`) and attaches it via `PUT /api/experimental/mcp/:server?location[directory]=<cwd>` with body `{config:{…}}` (`hybrid_pool.ts:1536-1549`), then polls `GET /api/mcp` until `status==="connected"` or timeout (default 30 s, `hybrid_pool.ts:1555-1576,1402`).

Verified against the fork's own upstream protocol definitions (unmodified by Aesir): `PUT /api/experimental/mcp/:server` payload is `Schema.Struct({config: Mcp.ServerConfig})` (`packages/protocol/src/groups/mcp.ts:43-54`) and `GET /api/mcp` lists servers (`:29-31`); `RemoteConfig` is `{type:"remote", url, headers?, oauth?: OAuthConfig|false, protocol?: "legacy"|"auto"|"2026-07-28"}` (`packages/schema/src/mcp.ts:58-83`). The driver's body (`oauth:false`, `protocol:"auto"`, string headers) is schema-valid. Attach is skipped only when no Authorization header is configured (unauthenticated pool, `hybrid_pool.ts:1534-1535,3671-3673`) — by design, but note the model then has **no** coordinator MCP tools at all and depends entirely on the broken safety-net submit (P0-2). The poll reads `.data` envelope (`hybrid_pool.ts:1561`), consistent with the driver's other calls (`:1582,1612`); if that envelope assumption were wrong the driver still proceeds after timeout (`:1574-1575`). No `DELETE`/disconnect cleanup exists — the `nwn2` registration persists per OpenCode server and is replaced on each session's PUT. Tool naming: OpenCode namespaces MCP tools as `<server>_<tool>` (`packages/core/src/tool/mcp.ts:28-30`), so with server `nwn2` the model sees `nwn2_submit` etc.; session permissions allow `<server>_`, `aesir_` and `nwn2_` spellings (`prompts.ts:307-310`, `hybrid_pool.ts:950-954`). Match.

### 2.2 Tool-name parity: prompt vs gateway — FAIL (P0-1)

Gateway `MCP_TOOLS` (`mcp_gateway.py:30-463`) exposes exactly: `device_code_start, device_code_poll, toolchain_info, kit_latest, kit_download, kit_publish, admin_account, use_banked_reset, gift_banked_reset, start_here, status, list_bands, list_units, claim, packet, submit, giveup, claim_tu, submit_tu, release_tu, release, flag, lead, standards, explain_rule, submissions, verdicts, save_draft, region_board, debt_board`. Dispatch rejects anything else with JSON-RPC `-32601 Unknown tool` (`mcp_gateway.py:593-594`); authenticated tools are forwarded generically to `POST /api/v1/{name}` with the caller's `Authorization` header (`mcp_gateway.py:610-613`), and `list_units` maps to unauthenticated `GET /api/v1/units` (`mcp_gateway.py:466-473`).

Primary prompt (`prompts.ts:170-173`) instructs the model to use, verbatim:

- `attempt` — **not an MCP tool**. There is no `attempt` entry in `MCP_TOOLS`. `POST /api/v1/attempt` exists server-side (`api.py:3064`, REST `TOOLS` at `api.py:80-84`) and the REST client implements it (`coord_client.ts:535`), but it is unreachable via MCP `tools/call`. Every live session is told to make a call the gateway will reject.
- `save_draft` — exists (`mcp_gateway.py:401`). Match.
- `submit` — exists (`mcp_gateway.py:256`, required `{binary,unit,source,verdict}`). Name matches; arguments underspecified (P1-3).

The fallback prompt (`hybrid_pool.ts:876`) correctly says only "call the MCP submit tool". The primary builder is the one used live (`hybrid_pool.ts:2885-2888` loads `prompts.buildUnitSolvePrompt`, falling back only on error), so the broken instruction is on the default path. Tests currently lock the bug in: `prompts.test.ts:86-91` asserts the prompt contains `attempt`, and `:258-262` asserts `aesir_attempt`/`nwn2_attempt` permissions (harmless allows for actions that can never fire). Impact: wasted model turns on a guaranteed error, no attempt telemetry recorded (§1.8), and giveup `best_attempt_id` linkage impossible (§1.10). Submit itself is unaffected. → **P0-1** (per brief: prompt tool names must match the gateway exactly).

---

## 3. Fork hygiene (`dev..HEAD`, tag `aesir-v0.1.0`)

Evidence: `git status` clean (except untracked `docs/aesir/release_check/`); branch `aesir`; remotes `origin=kylechoidev/aesir-opencode`, `upstream=anomalyco/opencode`; `git diff --stat dev..HEAD` = **60 files, +39,388 / −3** over 8 commits (`075f03a3..cad1a5eb`).

**Modified upstream files (the entire non-additive surface):**

| File | Change | Assessment |
|---|---|---|
| `packages/server/package.json` (+2/−1) | adds `"hono": "catalog:"` dep (+ comma) | Surgical; lockstep `bun.lock` +1 line |
| `packages/server/src/options.ts` (+9/−0) | adds optional `aesir` server option (`Schema.declare`, absent in normal `serve`) | Additive, feature-gated |
| `packages/server/src/process.ts` (+42/−2) | wraps app with Aesir transform only when `options.aesir` set; restructures compression so SSE bypasses it | Aesir branch is gated; the SSE/compression restructure touches **every** serve's request path (see P2-8) |
| `packages/cli/src/commands/commands.ts` (+24/−0) | adds `aesir` subcommand spec | Additive |
| `packages/cli/src/index.ts` (+1/−0) | registers `aesir` handler | Additive |
| `bun.lock` (+1/−0) | `hono` workspace entry | Lockstep with package.json |

Everything else is a new file (`A` in `git diff --name-status`) under Aesir-owned paths: `packages/server/src/aesir/`, `packages/server/test/aesir/`, `packages/aesir-ui/`, `aesir-launcher/`, `aesir-assets/`, `docs/aesir/`, `packages/cli/src/commands/handlers/aesir.ts`, `packages/cli/src/services/aesir-assets.ts`, `script/aesir-pack-windows.ts`, `.github/workflows/aesir-windows-release.yml`. This matches the conflict policy declared in `docs/aesir/README.md:97-101`. Upstream changes are minimal and surgical. **Pass**, with the `process.ts` watch item below.

**Secrets:** full added-lines scan of `dev..HEAD` (excluding lockfiles) matched only test fixtures with obviously synthetic values (e.g. `ak_live_secret_test`, `sk-ephemeral-secret-9999`, `"live-e2e-password"` in test harnesses). A narrow re-scan of `packages/server/src/aesir/`, `packages/cli/src/`, `aesir-launcher/src/`, `script/` found no private keys, real API keys, or bearer tokens. No committed credentials. (Fixture naming like `live-e2e-password` is unfortunate but test-only — P2-9.)

**Large / build artifacts:** `git ls-files` contains no `target/`, `dist/`, `node_modules/`, `*.zip`, `*.exe`, `*.dll`, `*.pyd` paths. Largest Aesir-added files are legitimate source/assets: `aesir-launcher/Cargo.lock` (2,990 lines, normal for Rust), `packages/aesir-ui/app.js` (2,876 lines), `aesir-assets/AesirContributor.ico` (67,666 bytes, intentional launcher icon). Bundled Python (`python/`) is correctly not in git (`docs/aesir/README.md:16`). The largest tracked files overall are pre-existing upstream files, untouched. **Pass.**

**License/docs:** `LICENSE` is the intact upstream MIT text (21 lines, © 2025 opencode) — not replaced or narrowed. `docs/aesir/README.md` (124 lines) accurately describes the fork origin (`:7-9`), the four Aesir pieces (`:11-16`), layout (`:36-44`), rebase policy and release triggers, matching the tree audited. One stale number: it claims 97 server Aesir tests (`README.md:40,55`); the tree contains 241 `test(`/`it(` occurrences across 12 files in `packages/server/test/aesir/`. → P2-3.

---

## 4. Findings summary

### P0 — Blocker

- **P0-1 · Prompt instructs a nonexistent MCP tool (`attempt`).** `prompts.ts:171` vs `MCP_TOOLS` (`mcp_gateway.py:30-463`, no `attempt`); gateway rejects unknown tools `-32601` (`mcp_gateway.py:593-594`). REST `POST /api/v1/attempt` exists (`api.py:3064-3088`, `coord_client.ts:535-552`) but is unreachable via MCP and never called by the pool (no `coordClient.attempt` call site). Tests enshrine the bug (`prompts.test.ts:86-91,258-262`). Fix: remove/retarget the `attempt` bullet in `prompts.ts` (or have the coordinator add an `attempt` MCP tool), optionally record attempts from the pool via REST using observed checker output; update tests.
- **P0-2 · Pool safety-net REST submit can never succeed (missing required `verdict`).** Call site `hybrid_pool.ts:4060-4071` sends no `verdict`; server `_verdict` requires the checker JSON object (`api.py:1390-1404`) and `MATCH-BYTES` (`api.py:3238-3239`). The verdict is dropped in `normalizeSessionResult` (`hybrid_pool.ts:1242-1262`, despite `SessionRunResult.verdict` at `:1135`) and never extracted by the driver (text/tool-name heuristics only, `hybrid_pool.ts:1806,1993`). On the matched-but-not-MCP-submitted path the submit 400s, is swallowed (`:4072-4074`), and the claim is marked released without submit/giveup (`:4086-4089`). Fix: capture the `nwn2check --json` verdict from the checker tool output, preserve it through normalization, and include it in the safety-net submit (or delete the safety net and rely on MCP submit).

### P1 — Should-fix

- **P1-1 · `status` response fields mis-modeled; dashboard telemetry always zero.** Server `strikes_7d` is an object (`accounts.py:392-397`), counts live under `verifications` (`api.py:3998`), claims have no `state` (`accounts.py:570-573`). Client type (`types.ts:408-417`) and sanitizer (`routes.ts:166-185,934-939`) read nonexistent numeric `verified_7d`/`strikes_7d` → always `0`; `lease_until` dropped. Fix types + sanitizer to the real shape.
- **P1-2 · `start_here` request type is the response shape; minimal-caps fallback cannot attest.** `SessionCaps` (`types.ts:349-356`) lacks `detected_toolchains/detected_binaries/kit_version/host_os` required by `api.py:1630,1636-1637`. Real-kit path works because `report_caps()` emits them (`nwn2check.py:289-300`) and `stampCaps` spreads through (`hybrid_pool.ts:3034-3040`); the `{}` fallback (`hybrid_pool.ts:3028-3031`) is rejected live and kills the worker (`:3194-3202`). Fix the type to the request shape; make fallback fail loudly with an actionable message instead of a doomed call.
- **P1-3 · Prompt's submit instruction omits required `verdict`.** `prompts.ts:173` lists only binary/unit/agent_id/source; gateway schema requires `{binary,unit,source,verdict}` (`mcp_gateway.py:256`) and server enforces hash/verdict equality (`api.py:3238-3242`). Fix: instruct the model to pass the exact checker `--json` object as `verdict`.

### P2 — Minor

- **P2-1 · Dead `exclude_units` claim field.** Sent at `hybrid_pool.ts:3319-3320` (`coord_client.ts:513`); server `_pick` ignores it (`api.py:2984-3006`). Self-healed by post-claim giveup (`hybrid_pool.ts:3417-3430`). Remove or implement client-side only.
- **P2-2 · Dead caps check reads request instead of response.** `hybrid_pool.ts:3204-3205` reads `verified_*` from request caps (always empty on the real path); `startHere` response discarded at `:3195`. Validate `session_caps` from the response or drop the check.
- **P2-3 · Stale test count in README.** `docs/aesir/README.md:40,55` claims 97 tests; tree has 241 `test(`/`it(` in `packages/server/test/aesir/`.
- **P2-4 · Dead `list_units` filters.** `state==="paused"` (`hybrid_pool.ts:3288`) and `failed_attempts` (`:3290`) never match the server unit shape (`api.py:4244-4255`).
- **P2-5 · Pairing ignores server `slow_down` interval.** Server returns authoritative `interval` (`auth.py:346,348`); client increments its own (`pairing.ts:232-234`). Converges, but prefer the server value.
- **P2-6 · Untyped progress contract.** `CoordProgress` is an index-signature stub (`types.ts:358-360`) against the fully-shaped server response (`api.py:4269-4272`).
- **P2-7 · Pool never uses `attempt`/`save_draft`/`flag`/`closest_*` giveup handoff.** Client methods are wire-correct (§1.8–1.11) with zero pool call sites; near-miss drafts and opt-flag issues are never reported by the pool itself.
- **P2-8 · `process.ts` touches the upstream serve path.** SSE compression bypass (`packages/server/src/process.ts`, +42/−2) wraps all requests even without `options.aesir`. Behavior for non-SSE is preserved; keep upstream tests in the rebase gate.
- **P2-9 · Test fixture secret-looking strings.** Synthetic-only values in tests (e.g. `"live-e2e-password"`, `sk-ephemeral-secret-9999`); no real credentials committed. Rename to `…-fixture` to keep scanners quiet.

---

## VERDICT: NO-GO

**NO-GO for tag `aesir-v0.1.0` as-is**, solely on P0-1 and P0-2. Everything else — all REST request/response fields for progress, kit, device pairing, status (request), list_bands, list_units, claim/`_packet`, giveup, save_draft, flag, and the real-kit `start_here` attestation; MCP attach mechanics and permission naming; fork hygiene, secrets, artifacts, license — passes audit. Both blockers are narrow: (1) fix the `attempt` instruction in `prompts.ts:171` (and its tests), (2) capture and forward the checker `verdict` in the pool safety-net submit (`hybrid_pool.ts:4058-4071`), with the P1-3 prompt wording fix done alongside. Re-audit scope after fixes: §2.2 prompt/gateway parity, §1.9 submit verdict flow, and `prompts.test.ts` assertions. No other changes are required for GO.
