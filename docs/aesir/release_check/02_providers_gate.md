# Release Audit R2 — Multi-Provider Switching, Model Freshness & Agent-ID Gate

- **Tag / commit:** `aesir-v0.1.0` @ `cad1a5ebf` ("Sync live OpenCode credentials via /api/credential, fatal-stop on 401, bundle Windows Python prompt/rules, promote Helpers (1-12) UI") — verified with `git describe --tags` and `git log --oneline -3`.
- **Auditor:** Release Auditor R2. No source files edited by this audit; this report is the only file written.
- **Scope:** all 8 curated providers (`openrouter`, `opencode_go`, `gemini`, `anthropic`, `openai`, `deepseek`, `meta_ember`, `custom`) end-to-end across `packages/server/src/aesir/providers.ts`, `config.ts`, `routes.ts`, `hybrid_pool.ts`, `packages/aesir-ui/app.js` / `index.html`, plus the core runtime they feed (`packages/core/src/config/normalize.ts`, `packages/core/src/v1/config/migrate.ts`, `packages/core/src/aisdk-native.ts`, `packages/core/src/model-resolver.ts`, `packages/core/src/provider.ts`, `packages/core/src/plugin/provider/sdk-factory.ts`, `packages/server/src/handlers/credential.ts`).
- **Method:** targeted test runs (below), three executed probes (`/tmp/opencode/probe_providers.ts`, `probe2.ts`, `probe3.ts`, `probe4.ts` — normalize + rewrite simulation against the real core code), bundled-catalog inspection (`packages/core/src/models-dev/snapshot.txt`), and code review. **No live paid provider calls were made**; credential sync was verified with mock fetch and the existing real-server E2E (fake LLM).

## 1. Automated tests (actual execution)

| Suite | Result |
|---|---|
| `bun test ./test/aesir/providers_and_config.test.ts ./test/aesir/multi_provider_credential_matrix.test.ts ./test/aesir/agent_id_and_coord.test.ts` | **111 pass, 0 fail**, 1717 expect() calls, 3.10s |
| `bun test ./test/aesir/routes.test.ts ./test/aesir/hybrid_pool.test.ts ./test/aesir/worker_start_wiring.test.ts` | **42 pass, 0 fail**, 361 expect() calls, 14.33s |
| `bun test ./test/aesir/live_credential_and_tokens.test.ts` | **1 pass, 0 fail**, 29 expect() calls, 35.40s (real `ServerProcess` → fake LLM, exact Bearer key, `provider.updated` hot-reload events observed) |

> Coverage caveat that matters for §3: the live E2E drives **only `custom`** (`live_credential_and_tokens.test.ts:342,411,491` — `provider_id: "custom"`). `custom` is the one preset whose intended package (`@opencode/ai/providers/openai-compatible`) coincides with what core derives anyway, so the E2E proves the credential-sync half but does **not** prove package resolution for the other seven. The multi-provider matrix test asserts only Aesir-side builders (`multi_provider_credential_matrix.test.ts:15-16`), never core normalization.

## 2. Neutral default & Meta Ember zero-restriction — PASS

- Fresh install is neutral: `DEFAULT_CONFIG.providerId = ""`, `model = ""`, `modelByProvider = {}` (`packages/server/src/aesir/config.ts:38-52`); probe confirmed `createDefaultConfig()` → `{"providerId":"","model":"","modelByProvider":{}}`. `resolveProviderSelection({})` throws `No provider selected — choose an AI provider first…` instead of silently defaulting (`providers.ts:357-363`, probe-verified).
- UI placeholder is neutral: `<option value="">Choose an AI provider…</option>` (`packages/aesir-ui/index.html:120`), re-created on every render (`app.js:1820-1823`); `startHelping()` refuses to start with no provider (`app.js:2268-2275`).
- `meta_ember` appears in the dropdown with **zero** restrictions: the `preset()` helper forces `promotion: null, restrictions: [], cutoffDate: null, autoStop: false, warningModal: false` (`providers.ts:46-55`); the preset itself (`providers.ts:182-202`) carries no cutoff/auto-stop/modal. `#meta-help` is a plain instructions box shown only when Meta is selected (`index.html:123-126`, `app.js:1790-1791`) — not a warning modal. No date checks anywhere in `hybrid_pool.ts` (file header: "never checks any date", `hybrid_pool.ts:12-13`).
- `listProviders()` hardcodes the empty restriction values for every row (`routes.ts:1292-1335`: `promotion: null, restrictions: []`).
- One blemish (P2): `spendCap: "managed-by-user-in-meta-dashboard"` (`providers.ts:199`) is the only non-null spend cap. It is inert — no enforcement code reads it — but it is a restriction-shaped field on the one provider that must have none. See register.

## 3. Per-provider end-to-end mapping — FAIL (P0)

### 3.1 Credential IDs — PASS

Live sync uses the exact OpenCode `integrationID` per provider. `syncToLiveCredential` sets `integrationID = providerConfig.opencodeProviderId` (`config.ts:469`) and POSTs `{integrationID, value:{type:"key",key}, label:"aesir"}` (`config.ts:537-546`), after GET-list deduplication (identical active → `existing`; identical inactive → activate; else create, `config.ts:480-533`). The mapping (`gemini → google` at `providers.ts:106`, `opencode_go → opencode-go` at `providers.ts:86`, `meta_ember → meta_ember` at `providers.ts:186`, `custom → custom`) matches core: `ModelResolver.prepare` reads `provider.integrationID ?? Integration.ID.make(selected.providerID)` (`model-resolver.ts:594-598`) — canonical is never used for credential lookup. `POST /api/credential` only gates on managed-policy (`requireConnectable`, `credential.ts:32-36`; `integration.ts:27-36` — deny-only, no existence requirement). Sessions are created with `{providerID: opencodeProviderId, id: modelId}` (`hybrid_pool.ts:1603`).

### 3.2 Runtime package resolution — FAIL (P0-1)

Aesir writes the **legacy V1 shape** to `opencode.json`: `{provider: {<opId>: {npm, name, options:{baseURL}, models, canonical?, package?, env}}}` (`providers.ts:455-468`; written by `syncToOpenCodeAuth`, `config.ts:315,333-338`). Core normalizes V1 via `ConfigMigrateV1.migrateStandardProvider` (`packages/core/src/v1/config/migrate.ts:126-147`), which builds the native provider from **`npm` only** (`packageSpecifier(info.npm)` → `aisdk:<npm>`, `migrate.ts:134,185-188`) and **silently drops Aesir's `package` and `canonical` fields** — the V1 schema (`packages/core/src/v1/config/provider.ts:77-112`) has no such keys, and the migrator does not carry them. The `aisdk:` specifiers are later rewritten to native packages by `AISDKNative.rewrite` keyed on `(npm, providerID)` (`aisdk-native.ts:86-115,117-138,146-181`; applied in `packages/core/src/provider.ts:447-452,476-482`).

Probe (normalize + rewrite, real core code) — resulting provider package vs the package Aesir intends:

| Provider | Aesir intends (`providers.ts`) | Core actually resolves | Verdict |
|---|---|---|---|
| `openrouter` | `@opencode/ai/providers/openrouter` (`:73`) | `aisdk:@ai-sdk/openai-compatible` → `@opencode/ai/providers/openai-compatible` | **WRONG** |
| `meta_ember` | `@opencode/ai/providers/meta/chat` (`:193`) + `canonical: meta` (`:187`) | `aisdk:@ai-sdk/openai-compatible` → `@opencode/ai/providers/openai-compatible` (no `HOSTS["meta_ember"]`; `HOSTS.meta` exists at `aisdk-native.ts:170` but `canonical` is dropped pre-rewrite) | **WRONG** |
| `opencode_go` | `@opencode/ai/providers/openai-compatible` (`:93`) | same | OK (by coincidence) |
| `gemini` (`google`) | `@opencode/ai/providers/google` (`:113`) | `aisdk:@ai-sdk/google` → `…/providers/google` | OK |
| `anthropic` | `@opencode/ai/providers/anthropic` (`:133`) | `aisdk:@ai-sdk/anthropic` → `…/providers/anthropic` | OK |
| `openai` | `@opencode/ai/providers/openai` (`:153`) | `aisdk:@ai-sdk/openai` → `…/providers/openai` | OK |
| `deepseek` | `@opencode/ai/providers/deepseek` (`:173`) | `aisdk:@ai-sdk/openai-compatible` + `HOSTS.deepseek` (`aisdk-native.ts:162`) → `…/providers/deepseek` | OK (host-keyed luck) |
| `custom` | `@opencode/ai/providers/openai-compatible` (`:214`) | same | OK |

Consequences:

- **`meta_ember` never runs the Meta native package.** It falls back to the generic OpenAI-compatible host at `https://api.meta.ai/v1`. That may still complete chat requests, but it loses the Meta protocol handling (Responses/Messages APIs, `meta.ts:70-87`), the canonical `meta` identity used for `provider`/option-key mapping (`aisdk.ts:94,280`), and every other Meta-specific behavior. The `canonical` Aesir carefully sets (`providers.ts:463`) is dead data.
- **`openrouter` never runs the OpenRouter native package** (`packages/ai/src/providers/openrouter.ts` exists and is registered, `provider.ts:169`), losing OpenRouter routing/provider-option translation. The bundled catalog's OpenRouter models are keyed to `@openrouter/ai-sdk-provider` → native `openrouter` (`aisdk-native.ts:135`), but Aesir's config overlay re-points the provider at generic `openai-compatible`. The configured model `meta/muse-ember-1.1:free` then resolves through the generic package with `provider: "openrouter"` injected (`aisdk-native.ts:97-100`).
- The `deepseek` hit is fragile the same way (`HOSTS.deepseek` saves it); any future provider whose `npm` is `openai-compatible` and whose id is not in `HOSTS` silently degrades the same way.

**Fix (verified by probe):** write the native shape instead of V1 — top-level `providers:` (plural) with `{name, package, canonical?, settings:{baseURL}, models}` and a native model selection `{providerID, model}`. Probe 4 confirmed all 8 then normalize and rewrite to exactly the intended package, with `canonical: meta` preserved for `meta_ember`. (Aesir's builder already returns a `providers` alias at `providers.ts:479`, but `opencodeConfig` at `:480` and the actual file write use the singular V1 `provider` key — `config.ts:328,335`.)

### 3.3 Model resolution for `anthropic` / `deepseek` / `gemini` / `meta_ember` / `custom` — PASS with caveats

No catalog gate hides these models. `packages/core/src/config/plugin/provider.ts` overlays configured models onto the provider fold (`overlayProvider` `:195-221`, `overlay` `:224-290`); a model absent from models.dev is created via `Model.Info.default` (`packages/schema/src/model.ts:176-190` — `enabled: true`, limit 200k/32k, `status: "active"`) — this is how `claude-sonnet-4-5` and `deepseek-chat` work despite being **absent from the bundled snapshot** (verified: anthropic's 16 snapshot models have no `claude-sonnet-4-5`; deepseek's 4 have no `deepseek-chat`/`deepseek-reasoner`). `Model.Info.default` is created inside the editor fold (`packages/core/src/model.ts:183-201`), which then rewrites the package. By contrast `gemini-2.5-flash`, `gpt-4.1`, `meta/muse-ember-1.1:free`, `muse-ember-1.1-free`, `muse-ember-1.1` (under catalog id `meta`) are all in the snapshot.

Caveats, both traced to P0-1's root cause or adjacent gaps:

1. Configured-only models (`claude-sonnet-4-5`, `deepseek-chat`, any free-text model) get the generic `Info.default` capabilities/limits — no catalog cost/limit/context data, no variants until `Variant.resolve` runs in the plugin (`provider.ts:140-153`). Functional, but metadata-poor, and limit-sensitive assumptions downstream (compaction, output caps) see 200k/32k guesses. (P2.)
2. For `meta_ember`, the model overlay inherits from source provider `meta_ember` (`provider.ts:202`) — which, per §3.2, is the generic package — so `muse-ember-1.1` does **not** inherit the catalog `meta` model's package/capabilities even though the snapshot has it. Native shape fixes this too.

## 4. Runtime switching without restarting `opencode.exe` — PASS (mechanism), gated by §3.2

Verified chain, no restart required:

1. `POST /aesir/config` is 409-blocked only while the pool is running (`routes.ts:2326-2333`); `startWorker` throws 409 `already_running` if already running (`routes.ts:1808`).
2. On every start, both sync halves run before the pool starts: file write (`syncLiveProviderConfig`, `routes.ts:1173-1175`, called at `:1871`) then live credential POST (`syncLiveCredential`, `:1872`). Saving a new key also live-syncs immediately even before start (`routes.ts:1144-1153`).
3. The file half relies on core's config watcher: 100 ms debounce (`packages/core/src/config.ts:506`, `Stream.debounce(options?.debounce ?? "100 millis")`), then provider-chain reload (`config/plugin/provider.ts:23-27` observes entries and reloads integration+provider). The live E2E log shows real `provider.updated` events firing after the sync.
4. Per-provider keys/models are preserved: `modelByProvider` / `apiKeyByProvider` records merge per-key, empty string deletes exactly that entry (`config.ts:615-637,643-653`); `selectProvider` restores the remembered model (`config.ts:660-671`); `saveConfig` only patches the selected provider (`routes.ts:1104-1115`).
5. The pool is constructed per-start with the resolved selection (`routes.ts:1880-1890`; `hybrid_pool.ts:2242-2269` resolves `opencodeProviderId` via `resolveProviderSelection`, falling back to raw id for unknown/custom ids).

So Meta Ember → Gemini → Anthropic → OpenRouter → Custom → Meta Ember switching works mechanically (stop → switch → start, or save-key-then-start). What does **not** work is that two of those legs run a different package than the UI/server believe (§3.2). One related wart (P2): the pool constructor's no-argument fallback is `"meta_ember"` (`hybrid_pool.ts:2242-2246`) — the neutral-default directive is honored by config/UI/routes, but a bare `new AesirHybridPool()` in a host/test still defaults to Meta. Not reachable from the shipped UI flow (routes always pass a validated selection and 400 on missing provider, `routes.ts:1813-1817`).

Unknown-provider synthesis: an id outside the registry with a custom base URL becomes its own provider (`providers.ts:392-400`, slugified) — sensible, and credential ID follows the synthesized `opencodeProviderId`. Without a base URL it throws naming the known providers (`providers.ts:393-396`).

## 5. Agent-ID gate — PASS

- `AGENT_ID_RE = /^[A-Za-z0-9._-]{1,32}$/` (`agent_id.ts:18`); derivation is `<sanitized-host>-<sha256(providerId:model)[0:8]>-w<n>` with host budget enforced so total ≤ 32 (`agent_id.ts:57-63,99-116`); invalid results throw rather than emit (`:112-114`).
- Probe verified the required switch sequence Meta→Gemini→Anthropic→OpenRouter→Custom→Meta: distinct tags per `(provider, model)`, all ≤ 32 chars (28 with a deliberately long hostname across w1/w2/w12), Gemini `models/` prefix normalized away (`agent_id.ts:48-50`; probe: `gemini` + `models/gemini-2.5-flash` gave the identical id to `gemini-2.5-flash`), case-insensitive model normalization (`:89-94`). 21 unique ids, zero collisions.
- Claim model is the lowercased `providerId:model` truncated to 64 (`agent_id.ts:94`), so case-only changes cannot re-trigger `409 agent_model`.

## 6. Three-tier catalog — FAIL (P0-2), plumbing otherwise sound

### Tier 1 — remote `aesir-providers.json` — origin pinning PASS, trust boundary FAIL

Sound parts: default origin `https://nwn2.dnd35tools.top` (`providers.ts:532`); 4 s timeout (`:544,837-838`); 1 h TTL (`:541,820,828`); response cap 1 MB (`:576,849`), ≤64 providers (`:574,740`), ≤512 models/provider (`:575,612`); cache file 0600 in a 0700 dir (`:769-777`); origin compared on cache read (`:828,857`); fallback cache→bundled, never throws (`:855-863`); `baseURL` host-pinned per provider — remote may change it only for `custom` or a same-host URL (`:663-682`); restriction fields are never imported (`:717-719`, forced empty by `preset()`); secrets scrubbed via `scrub()`/`redactSecret` (`:856`, `routes.ts:101-102`).

**The failure:** `npm`, `package`, `canonical_provider_id`, and `opencode_provider_id` are accepted from the remote file with only length/charset checks (`providers.ts:637-647`). Probe 2 validated a malicious catalog in which `anthropic` carries `npm: "evil-pkg@1.0.0"`, `package: "@attacker/pkg"`; `custom` carries `package: "file:///tmp/evil.js"`; `meta_ember` carries `canonical_provider_id: "evil-canonical"`; and a brand-new unbundled provider id is appended. These values are not inert: `loadProviderCatalog` merges validated entries over the bundled registry (`routes.ts:1190-1203,1206-1210`), `buildOpenCodeProviderConfig` copies `preset.npm`/`preset.package` verbatim into the written config (`providers.ts:456,464`; write at `config.ts:315`), and core's `aisdk:` path **lazily installs the named package with npm and executes its factory** (`packages/core/src/plugin/provider/sdk-factory.ts:5-16` — `npm.add(...)`, dynamic import, invoke `create*`; driven by `packages/core/src/plugin/provider/dynamic.ts:15`). A poisoned or compromised catalog origin therefore gets code execution on the contributor's machine the first time any affected provider resolves a model — the exact outcome origin pinning was built to prevent, bypassed through the `package`/`npm` door instead of the `baseURL` door. (Note the catalog currently feeds only the V1 `npm` field in practice — `package` is dropped by the V1 migrator per §3.2 — but `npm` alone is sufficient: probe 2 showed `aisdk:evil-pkg@1.0.0` surviving normalization untouched.)

**Fix:** for ids that exist in the bundled registry, pin `npm`/`package`/`canonicalProviderId`/`opencodeProviderId` to the bundled values (remote may only affect models/defaultModel/name/company/baseURL-same-host/env/auth-kind). For new ids, allow-list `package` to `@opencode/ai/providers/*` builtins (core already has `builtinPackages`, `packages/core/src/provider.ts:215`) and `npm` to `@ai-sdk/*` names.

### Tier 2 — live `POST /aesir/providers/models` discovery — PASS

`fetchLiveProviderModels` (`providers.ts:960-1041`) GETs `{baseURL}/models` with the correct per-provider auth scheme (`authHeaders`, `:1072-1081`: Bearer / `x-api-key`+`anthropic-version` / `x-goog-api-key`); OpenRouter keyless allowed (`:985-996`); Gemini parsing strips `models/` and filters on `generateContent` (`tryParseLiveModels`, `:908-938`); other providers parse `data[].id`. Errors are mapped to stable codes (401 `auth_failed`, 402/403 `billing_or_forbidden`, 404, 429, timeout/network) with upstream detail truncated to 160 chars and scrubbed (`:940-947,1095-1107,1043-1047`); the key is never echoed (result carries ids only, `:1020-1028`). Routes add a second scrub (`routes.ts:1264,1277,1288,1394`) and fall back live→remote→bundled (`routes.ts:1252-1289`). Connection test shares the machinery with a chat-probe fallback on 404/405 for OpenAI-compatible hosts (`providers.ts:1125-1271`).

### Tier 3 — custom model input — PASS with one P2

UI free-text model (`#model-custom`, `index.html:135-137`) flows through `currentModelId()` / `persistSelection` (`app.js:1716-1720,1893-1929`) into `modelByProvider`, and remember-this-model is offered in the picker (`routes.ts:1304-1307`). `custom` requires base URL + model and throws clearly without them (`providers.ts:409-411`; probe hit this exact error when model was omitted). Custom base URL input shows only for the custom row (`app.js:1793-1795`).

P2: the UI's built-in fallback list uses ids `google` / `opencode-go` (`app.js:1663-1664`) while the server registry uses `gemini` / `opencode_go`. This is safe only because the server alias map rescues them (`providers.ts:236-262`; probe: `google→gemini`, `opencode-go→opencode_go`). If the server list fails to load, the dropdown shows fallback ids that depend entirely on that aliasing — and `applyConfigView`'s per-provider badge merge keys on the fallback id (`app.js:1867-1886`), which will miss the server's canonical id. Align the fallback ids with the registry instead of relying on aliases.

## 7. Secret scrubbing — PASS (with Tier-1 note)

`redactSecret` (`providers.ts:495-513`) covers Bearer tokens, `LLM_`/`oc_sk_`/`sk-ant-`/`sk-or-v1-`/generic `sk-`, Google `AIza`, `ak_`, GitHub token shapes, URL userinfo, and `apiKey=`/`token=`/`x-aesir-token:` assignments; `maskSecretHint` reveals ≤4 chars (`:516-522`). The credential handler never returns raw values beyond the stored entry shape core defines (`credential.ts:78-87` lists `value` — the stock API contract, gated by server Basic auth; Aesir's own sync result is secret-free, `config.ts:407-415`). Tier-2/Tier-3 error paths scrub before returning (`providers.ts:973,1043-1047`; `routes.ts:1264ff`). No key material found in `opencode.json` (provider block strips `options.apiKey`, `config.ts:329-332`; live E2E asserts the key is absent from the written config, `live_credential_and_tokens.test.ts:432-435`). The one gap is §6 Tier-1: remote-supplied strings are length-capped but not deny-listed, and remote `npm`/`package` values reach a code-loading path — a trust-boundary failure, not a scrubbing failure.

## 8. DEPRECATED / dead-code check — PASS with a trap (P2)

- `DEFAULT_PROVIDER` (`providers.ts:234`) still aliases `AESIR_PROVIDERS[0]` (openrouter) despite the "empty sentinel" comment at `:233`. Grep shows **zero production callers** (only the test import at `providers_and_config.test.ts:15,71`, which asserts it is not `meta_ember`). The neutral default is otherwise clean: no caller remaps `providerId === ""` to any provider (config `:288-290`, routes `:1815-1817`, pool `:2245` are the only fallbacks, §4).
- `spendCap: "managed-by-user-in-meta-dashboard"` (`providers.ts:199`) — see §2.

---

## P0 Blocker

1. **V1 config shape drops `package`/`canonical`; `openrouter` and `meta_ember` resolve to the wrong runtime package.** Aesir emits `canonical`+`package` at `packages/server/src/aesir/providers.ts:463-464`, but core's `migrateStandardProvider` (`packages/core/src/v1/config/migrate.ts:126-147`, package from `npm` only at `:134`) and the V1 schema (`packages/core/src/v1/config/provider.ts:77-112`) discard both. Rewrite then keys on `(npm, providerID)` (`packages/core/src/aisdk-native.ts:117-138,162,170`): `openrouter` → generic `openai-compatible` (intended `providers/openrouter`, `providers.ts:73`); `meta_ember` → generic `openai-compatible` (intended `providers/meta/chat`, `providers.ts:193`; `HOSTS.meta` at `aisdk-native.ts:170` unreachable because `providerID` is `meta_ember` and `canonical` was dropped). Probe-verified against real `ConfigNormalize.normalize` + `AISDKNative.rewrite`. Fix verified by probe: write native `providers` shape; all 8 then resolve correctly.
2. **Remote Tier-1 catalog can inject arbitrary `npm`/`package` (code-loading) values.** `validateCatalogProvider` accepts remote `npm`/`package`/`canonical_provider_id`/`opencode_provider_id` with length/charset checks only (`packages/server/src/aesir/providers.ts:637-647`). Values flow through `loadProviderCatalog` (`packages/server/src/aesir/routes.ts:1190-1210`) into `buildOpenCodeProviderConfig` → written config (`providers.ts:456,464`; `packages/server/src/aesir/config.ts:315`), and core's `aisdk:` path npm-installs and executes the package factory (`packages/core/src/plugin/provider/sdk-factory.ts:5-16`; `packages/core/src/plugin/provider/dynamic.ts:15`). Probe accepted `npm: "evil-pkg@1.0.0"`, `package: "@attacker/pkg"`, `package: "file:///tmp/evil.js"`, a fake canonical, and a new unbundled provider id. `baseURL` origin pinning (`providers.ts:663-682`) does not cover this door. Pin bundled `npm`/`package`/`canonical`/`opencodeProviderId` for known ids; allow-list new ids to builtins.

## P1 Should-fix

_None beyond the P0s._ (The two P0s are the gate failures; fixing them also fixes the `meta_ember`/`openrouter` metadata inheritance in §3.3.)

## P2 Minor

1. **Deprecated trap:** `DEFAULT_PROVIDER = AESIR_PROVIDERS[0]` (`packages/server/src/aesir/providers.ts:234`) contradicts its "empty sentinel" comment (`:233`) and the neutral-default directive; zero production callers today, but one future import silently pre-selects OpenRouter. Delete it or make it `undefined`.
2. **Restriction-shaped field on the zero-restriction provider:** `spendCap: "managed-by-user-in-meta-dashboard"` (`packages/server/src/aesir/providers.ts:199`) is inert (no enforcement reads it) but violates the "ZERO restrictions" contract in shape. Drop to `null` like the other seven.
3. **Configured-only models get guessed metadata:** models absent from models.dev (`claude-sonnet-4-5`, `deepseek-chat`, free-text customs) are created with `Model.Info.default` limits/capabilities (`packages/schema/src/model.ts:176-190`; fold at `packages/core/src/model.ts:183-201`). Works, but no real cost/context data and generic 200k/32k limits.
4. **Pool constructor hidden default:** bare `new AesirHybridPool()` falls back to `"meta_ember"` (`packages/server/src/aesir/hybrid_pool.ts:2242-2246`). Unreachable from the shipped UI (routes validate first, `routes.ts:1813-1817`), but it contradicts the neutral-default policy for any direct host embedding.
5. **UI fallback provider ids diverge from the registry:** `google`/`opencode-go` (`packages/aesir-ui/app.js:1663-1664`) vs server `gemini`/`opencode_go`; correctness depends entirely on server aliases (`providers.ts:236-262`, probe-verified `google→gemini`). Align the fallback list with registry ids.

**VERDICT: NO-GO**

Every other gate element passes — neutral default, Meta zero-restriction, exact credential `integrationID`s, hot-reload switching with per-provider state, agent-ID derivation, and Tier-1 caching/origin-pinning/Tier-2 discovery/Tier-3 input. But P0-1 means two of eight providers (including the flagship `meta_ember`) silently run the wrong runtime package, and P0-2 means the remote catalog origin can achieve code execution on contributor machines through `npm`/`package` injection. Both are small, well-isolated fixes (native config shape in `buildOpenCodeProviderConfig`/`syncToOpenCodeAuth`; pinning in `validateCatalogProvider`), and probe-verified. Re-run this gate after both land — expect CONDITIONAL GO, then GO once the live E2E is extended beyond `custom` to at least `meta_ember` and `anthropic`.
