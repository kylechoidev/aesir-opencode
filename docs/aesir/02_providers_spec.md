# Aesir Spec 02 — Providers, Models & API Keys

**Agent:** 1B (Provider & Auth Scout) · **Status:** spec only, no code changed by this document ·
**Scope:** `packages/ai`, `packages/core`, `packages/server`, `packages/app` (+ the
`packages/protocol` / `packages/schema` / `packages/util` contracts they depend on) ·
**Deliverable prescribed here:** a minimal-delta design to (1) preserve OpenCode's existing
provider loading, (2) add **Meta AI — Ember 1.1** as a first-class Aesir preset with
**zero restrictions**, (3) expose free provider/model switching in the Aesir UI via
`GET /aesir/providers`, `GET|POST /aesir/config` and `POST /aesir/providers/test`, and
(4) pin down the exact model-reference formats for programmatic sessions and for
Project Aesir's coordinator (`provider_id:model`).

All line numbers below were verified against the working tree at time of writing.
Paths are repo-relative to `/home/redking/aesir-opencode`.

---

## 0. Decision summary (TL;DR)

| # | Decision | Rationale in one line |
|---|---|---|
| D1 | **Do not fork a new `@opencode/ai` provider package for Meta Ember.** Reuse the already-built-in `meta` provider (`packages/ai/src/providers/meta.ts:70-87`) via the config-layer alias `meta_ember` (`canonical: "meta"`, package `@opencode/ai/providers/meta/chat`). | `meta` already ships, is already in Core's builtin map (`packages/core/src/provider.ts:120-124`), and the catalog already lists `meta/muse-ember-1.1` at `https://api.meta.ai/v1`. A new package would need regenerated exports (`packages/ai/script/providers.ts:36-63`) and a hand-added Core builtin entry for zero wire benefit. |
| D2 | `meta_ember` is a **direct-to-Meta, key-billed** provider. It must never be routed through `opencode` / `opencode-go` free models (`muse-ember-1.1-free`), must carry **no `experimental.promotion`**, and Aesir must render **no upsell/warning/cutoff UI** for it. The user's spend cap lives in Meta's own dashboard (e.g. their own $1 cap); Aesir enforces nothing. | Free-model machinery is provider-id-based (`opencode`/`opencode-go` only), so a distinct `meta_ember` id that is neither free nor Console-billed automatically gets payer `"key"` and bypasses every nag path — if we keep it that way deliberately (see §2.4 checklist). |
| D3 | Provider/model **definitions** live in the user's global config (`providers.*`); **secrets** live in the SQLite credential store (or env vars at runtime); **session choice** lives on the session. Never put a key in `opencode.jsonc`. | That is already OpenCode's clean separation (§1.5–1.8); Aesir must reuse it, not invent a second store. |
| D4 | Aesir adds **one new protocol group** (`/aesir/*`) implemented in `packages/protocol` + `packages/server`, reusing Core services (`Provider`, `Model`, `Integration`, `Credential`, `Config`). No new storage, no new resolver. | Handlers are thin today (`packages/server/src/handlers/provider.ts:8-32` is 32 lines); the new group follows the same pattern and inherits server auth automatically. |
| D5 | Switching providers/models is a **session-state change**, not a config rewrite: `POST /api/session` (create, with `model`) or `POST /api/session/:id/model` (switch) using a `Model.Ref` JSON object. Prompts carry no model field. | Verified in the protocol (§4.2); rewriting global config on every picker click would be wrong and slow. |
| D6 | Coordinator canonical string is **`provider_id:model_id[#variant]`** (colon), converted to OpenCode's slash form / JSON `Ref` at the boundary by a single normalize function (§4.3). Split on the **first** separator only — model IDs may contain `/` and `:`. | Mirrors the app's existing internal keys (`packages/app/src/providers/models/models.tsx:16-18`, `paint.ts:13-20`) and OpenCode's own `Ref.parse` (first `/`). |

---

## 1. How OpenCode works today (verified)

### 1.1 The four layers

```
packages/app (Solid UI)          packages/app/src/providers/catalog/providers.ts
        │  generated client            syncs provider.list + model.list per Location
        ▼
packages/protocol (HttpApi)      packages/protocol/src/groups/{provider,model,session,config,integration,credential}.ts
        │  "server" Api            packages/protocol/src/api.ts:169-211
        ▼
packages/server (handlers)       packages/server/src/handlers/{provider,model,config,credential,integration,...}.ts
        │  Core services           packages/server/src/handlers.ts:38-72 merges all groups
        ▼
packages/core                    Provider / Model / ModelResolver / Integration / Credential / Config / ModelsDev
        │  loads package by specifier, injects credential
        ▼
packages/ai (@opencode/ai)       Provider.make(...)(settings).model(modelID) — wire protocols only, no sessions/auth store
```

`packages/ai/AGENTS.md` states the boundary explicitly: *"Independent of Session. Auth,
permissions, plugins, and orchestration belong in Core."* Everything in this spec respects that.

### 1.2 Built-in providers in `packages/ai` (the wire layer)

Every provider is a `Provider.make({ id, baseURL, auth, apis, catalog? })` call
(`packages/ai/src/provider.ts:237-258`). `Provider.apiKey(env)` (`provider.ts:26`,
delegating to `Auth.apiKey`) means "read this env var at request time, send as
`Authorization: Bearer` unless the API says otherwise" (`provider.ts:25-26`,
`packages/ai/src/auth-source.ts:12-16` — env sources are resolved when a request is sent,
not when the provider is constructed). Settings accepted per provider:
`{ apiKey?, baseURL?, headers?, body?, native?, authToken? }` (`provider.ts:167-175`).

The providers relevant to Aesir:

| Provider ID | Definition file | Base URL | Auth (env) | Language APIs |
|---|---|---|---|---|
| `openai` | `packages/ai/src/providers/openai.ts:73-76` | `https://api.openai.com/v1` | `OPENAI_API_KEY` | Responses (default), Chat (`openai.ts:79-89`) |
| `anthropic` | `packages/ai/src/providers/anthropic.ts:13-19` | `AnthropicMessages.DEFAULT_BASE_URL` | `ANTHROPIC_API_KEY`, header `x-api-key`, also accepts bearer `authToken` (`anthropic.ts:17`) | Messages |
| `google` | `packages/ai/src/providers/google.ts:24-29` | `Gemini.DEFAULT_BASE_URL` | `GOOGLE_GENERATIVE_AI_API_KEY` \| `GEMINI_API_KEY` \| `GOOGLE_API_KEY`, header `x-goog-api-key` (`google.ts:27-29`) | Gemini, Google Interactions |
| `openrouter` | `packages/ai/src/providers/openrouter.ts:200-203` | `https://openrouter.ai/api/v1` | `OPENROUTER_API_KEY` | chat-completions (default), responses (`openrouter.ts:205-221`) |
| `opencode` | `packages/ai/src/providers/opencode.ts:40-45` | `https://opencode.ai/inference/openai/v1` | `OPENCODE_API_KEY` | OpenAI-compat chat (default) + per-format sub-paths with matching auth headers/native keys (`opencode.ts:24-58`) |
| `opencode-go` | **No `@opencode/ai` package.** It is a catalog provider (see §1.3) whose models point at existing packages (`anthropic`, `openai/responses`, `openai-compatible`, …) with `base_url` under `https://opencode.ai/inference/go/...`. Env: `OPENCODE_API_KEY`. | (per-model, in catalog) | `OPENCODE_API_KEY` | (per-model, in catalog) |
| `deepseek` | `packages/ai/src/providers/deepseek.ts:5-11` | `https://api.deepseek.com/v1` | `DEEPSEEK_API_KEY` | OpenAI Chat with `maxTokensField: "max_tokens"` |
| `meta` | `packages/ai/src/providers/meta.ts:70-87` | `https://api.meta.ai/v1` (`meta.ts:72`) | `META_API_KEY` (`meta.ts:73`) — **see env mismatch note §2.3** | Responses (default), Chat (`max_completion_tokens`, cache affinity), Messages (`meta.ts:75-84`) |
| `openai-compatible` (custom) | `packages/ai/src/providers/openai-compatible.ts:11-33` | **required from settings** (`requireBaseURL: true`, `:22`) | none built in (`apiKey([])`, `:23`) — key must be injected | OpenAI-compat Chat + images/embeddings/speech/transcription/decision (`:24-32`) |

Key mechanics an Aesir implementer must know:

* **`idFromSettings`** (`provider.ts:199-200, 262-269`): for `openai-compatible` only, a
  string `provider` setting renames the runtime provider id (`identify()` strips `provider`
  from the options either way). This is how a generic host reports the user's chosen id.
  The catalog path does the same injection for compatible packages
  (`packages/core/src/models-dev.ts:763`, `packages/core/src/model-resolver.ts:397`).
* **`requireBaseURL`** (`provider.ts:193-194, 379-381`): custom hosts fail at model
  construction if no `baseURL` is configured — a feature: a keyless/misconfigured custom
  provider errors locally instead of leaking its key to a default host.
* **Entrypoint shape** (`provider.ts:310-332`): each package path exports
  `model(modelID, settings)`; `Provider.entrypoint` builds the provider from settings and
  picks the API (default = first language API, e.g. `responses` for `meta`;
  `packages/ai/src/providers/meta/chat.ts:1-4` pins the chat API instead).
* **Package paths are generated.** `packages/ai/package.json:25-159` exports and the barrel
  `packages/ai/src/providers.ts:1-40` are written by `bun packages/ai/script/providers.ts`
  (`script/providers.ts:36-63`; check mode `--check` also verifies every path named by
  Core's models.dev snapshot is exported, `script/providers.ts:105-121`). **Do not hand-edit**
  those files if a provider file is ever added (see Option C, §2.2).

### 1.3 The catalog: models.dev is the source of model lists

OpenCode does **not** hardcode most model lists in `packages/ai`. At runtime:

1. `ModelsDev` service (`packages/core/src/models-dev.ts`) fetches
   `https://models.opencode.ai/experimental/v2.0/api.json?type=chat,decision,…`
   (`models-dev.ts:842-845`), falling back to the bundled snapshot
   `packages/core/src/models-dev/snapshot.txt` (compiled to `bundled.ts` in production;
   load order + day-cache at `models-dev.ts:950-967`), then a KV cache (5‑minute TTL
   revalidation, `models-dev.ts:969-972, 1005, 1092-1140`).
2. `normalize()` (`models-dev.ts:226-361`) turns each catalog provider into a
   `Provider.Info` + `Model.Info[]`: provider `package` = most-common route package
   (`:265-276`), per-model `package`/`settings.baseURL` only when they differ from the
   provider defaults (`:759-775`), cost/limits/capabilities from the catalog, variants
   resolved from reasoning capabilities (`:287-290`).
3. `ModelsDevPlugin` (`packages/core/src/plugin/models-dev.ts:34-93`) registers those as
   **integrations** (`{type:"key"}` + `{type:"env", names:[…provider.env]}`,
   `:46-64`) and **providers** (`:65-72`), filtering out deprecated/non-text models
   (`:97-120`).
4. Only catalog APIs whose `sdk.opencodeai` entrypoint is loadable by this build survive
   (`models-dev.ts:451-457`); Core's builtin map is
   `packages/core/src/provider.ts:31-212` (`builtinPackages` at `:214-215`).

Verified catalog facts that matter for Aesir (from `snapshot.txt`, provider keys `meta`,
`opencode`, `opencode-go`, `openrouter`, …):

* **`meta`** — env `["META_MODEL_API_KEY"]`, models include `muse-ember-1.1`
  ("Muse Ember 1.1", context 1,048,576 / output 524,288, text cost input 0.07 /
  output 0.35 per 1M, cache-read 0.002; APIs `responses` (recommended), `chat-completions`,
  `messages`, all `base_url: https://api.meta.ai/v1` with packages
  `@opencode/ai/providers/meta/responses|chat|messages`).
* **`opencode`** and **`opencode-go`** — both env `["OPENCODE_API_KEY"]`; both contain
  **free** Ember variants (`muse-ember-1.1-free`, cost 0) served from
  `opencode.ai/inference/...` — these are *different products* from direct Meta (see §2.1).
* **`openrouter`** — Meta models appear as e.g. `meta/muse-ember-1.1:free` (model IDs
  containing `/` **and** `:` — see §4.3).

### 1.4 Core Provider/Model services and "availability"

* `Provider.Service` (`packages/core/src/provider.ts:369-377, 395-564`) holds provider
  definitions in a fold edited by plugins. `available` filtering (`:508-521`):
  a provider is available iff `activation === "enabled"`, **or** its integration has a
  connection, **or** it has no integration at all; `disabled` never is. A
  `sourceConnection`-bound definition disappears when the account changes (`:512-517`).
* `Model.Service` (`packages/core/src/model.ts:83-90, 137-391`) materializes enabled chat
  models only for sessions (`:290-297`); `available()` returns chat by default (`:343-353`).
  `default()` resolution: configured default → last unarchived top-level session's model
  (DB query `:364-371`) → first available text model (`:374`).
* **Free-model gating is narrow and id-based:** `OPENCODE_DISABLE_FREE_MODELS=1|true`
  deletes zero-cost models **only** for `opencode` and `opencode-go`
  (`model.ts:144, 275-279`), and the `opencode` provider plugin has the same switch
  (`packages/core/src/plugin/provider/opencode.ts:195`). Signed-out free-model
  preference ordering (`PREFERRED_FREE`, `model.ts:400-415`) likewise only fires when
  *every* available model is a free `opencode` model. **A `meta_ember` provider is
  untouched by all of this** — a property §2.4 requires preserving.

### 1.5 User config overlay (`providers.*` in `opencode.jsonc`)

Config documents are discovered from system → global → project `.opencode/` →
`OPENCODE_CONFIG_CONTENT`, merged low→high (`packages/core/src/config/discovery.ts:13`
filenames `opencode.json`, `opencode.jsonc`; `:81-193` discovery;
`packages/core/src/config.ts:423-446` load order). The schema for a provider block is
`ConfigProvider.Info` (`packages/schema/src/config/provider.ts:113-126`):
`{ canonical?, name?, env?, package?, compatibility?, settings?, headers?, body?, identity?, models? }`
where each model is `ConfigProvider.ModelConfig` (`:75-111`):
`{ modelID?, type?, family?, name?, package?, settings?, headers?, body?, capabilities?, variants?, cost?, disabled?, limit? }`.
Note `modelID` decouples the **catalog id** (the key in `models`) from the **wire id**
sent to the API — the alias mechanism §2.2 relies on.

`ConfigProviderPlugin` (`packages/core/src/config/plugin/provider.ts`) applies this late
(registered in the `post` plugin list, `packages/core/src/plugin/internal.ts:286`, after
`ModelsDevPlugin` at `:230` and all provider plugins at `:231`):

* For each configured provider it registers an integration with a `{type:"key", label:"Manually enter API Key"}`
  method if none exists, named from the config (`config/plugin/provider.ts:36-56`), and an
  `{type:"env"}` method from `provider.env` (`:49-54`).
* `overlayProvider` (`:194-221`): if `canonical` names another provider, the source
  provider's info is cloned first (preserving this provider's `id`/`integrationID`,
  `:205-209`), then **`activation` is forced to `"enabled"`** (`:211`), and
  `name/package/compatibility/settings/headers/body` overlay (`:213-218`). A configured
  `settings.baseURL` also deletes every per-model catalog `baseURL` so it wins everywhere
  (`:91-98`).
* Models: with `inherit`, the catalog base model is cloned then overlaid
  (`:79-90, 223-252`); `modelID`, `package`, `settings`, `cost`, `disabled → enabled=!disabled`
  are applied (`:239-288`). New models with no catalog base get
  `Model.Info.default(...)` (`packages/schema/src/model.ts:176-189`: tools on, text+image
  in, 200k context / 32k output) and freshly resolved variants (`config/plugin/provider.ts:140-153`).

**Patch limitation (important for §3):** the wire config-update endpoint
(`PATCH /api/experimental/config`, `packages/protocol/src/groups/config.ts:34-45`) only
accepts `Config.Patch = { shell?, agents?, experimental? }`
(`packages/schema/src/config.ts:128-140`), applied by `applyPatch`
(`packages/core/src/config.ts:639-654`) via JSONC-preserving edits (`editConfigJson`,
`:736-738`) to the highest-precedence global file (`:558-576`). Provider blocks and the
default model are **not** patchable over HTTP today — §3.5 extends this minimally.

### 1.6 Runtime resolution: how a selected model becomes a request

`ModelResolver` (`packages/core/src/model-resolver.ts`) is the only path from a catalog
selection to a wire model:

1. `prepare` (`:586-625`): identity token if the provider names one (`:592-597`), else the
   integration connection active for `provider.integrationID ?? providerID` (`:594-597`),
   resolved to credential material (`:598`); settings = provider settings overlaid with
   model settings (`:601`).
2. `nativeCredentialSettings` (`:515-525`): a stored `key` credential becomes
   `{apiKey}`, OAuth becomes `{authToken}`/`{accessToken}`/`{apiKey}` by package (`:527-536`).
   When a credential exists, any configured `apiKey/authToken/accessToken` settings are
   stripped first (`:392-396`) — **the stored credential always wins over config settings**.
3. `loadCatalogPackage` (`:378-407`) loads the package by specifier
   (`Provider.loadPackage`, `packages/core/src/provider.ts:222-249`: builtin map → resolved
   module → npm install), then calls `module.model(modelID ?? id, settings)` (`:254`),
   with `settings.provider = canonical` when set (`:397`), and finally overrides the built
   model's `provider` to `canonical ?? providerID` (`:267`). **The durable `Ref` returned
   to the session layer always uses the catalog `providerID`/`id`** (`:641-647`), never the
   wire package id — so an alias provider (`meta_ember`) stays `meta_ember/…` in session
   records even though the wire model reports provider `meta`.
4. **Keyless rule** (`:630-639`): an `enabled` provider with no credential, no configured
   auth, and an API-key package is built with `apiKey: false` (keyless local hosts).
   `hasConfiguredAuth` checks `settings.apiKey|gatewayApiKey|authToken|accessToken`
   (`:705-712`).

### 1.7 API keys: where they live, precedence, UI connect flow

* **Store:** `Credential.Service` (`packages/core/src/credential.ts:43-81` interface,
  `:85-350` implementation) over the `credential` SQLite table
  (`packages/core/src/credential/sql.ts:5-14`: `id, integration_id, label, value(JSON),
  active, …`). Multiple credentials per integration are supported; `create` activates the
  new one by deactivating the rest (`credential.ts:198-216`), `activate/remove` maintain
  exactly-one-active (`:245-344`). Values are `{type:"key",key}` | `{type:"oauth",…}` |
  `{type:"external",…}` (`packages/schema/src/credential` via `credential.ts:18-28`).
* **Connections:** `Integration` (`packages/core/src/integration.ts:195-234` interface)
  projects credentials + env vars into connections (`resolveConnections`, `:420-454`:
  saved credentials first, then `{type:"env",name}` for each env-method name present in
  `process.env`, `:449-453`). `connection.active` = first resolved connection (`:795-799`);
  `connection.resolve` reads env live (`:801-804`) or refreshes OAuth (`:807-812`);
  `connection.key` validates and stores a pasted key (`:813-831`).
* **Effective key precedence at request time** (derived from §1.5–1.6):
  ephemeral/settings key < **stored active credential / env connection** (injected by the
  resolver, overriding settings) < package env fallback
  (`packages/ai/src/provider.ts:275-289` reads env vars named by the provider's `auth`
  when no explicit key was passed). Aesir's test endpoint (§3.6) must mirror the first
  two steps server-side.
* **Connect UI today:** the app's provider dialog
  (`packages/app/src/providers/connect/controller.ts`) loads the integration
  (`integration.get`), submits keys via `integration.connect.key` (`:382-405`), then
  re-syncs integrations/providers/models (`:535-547`); a provider with no integration
  description still gets a lone key method (`:298-304`). Provider ordering for the
  "Popular" lists is `popularProviders` in
  `packages/app/src/providers/catalog/order.ts:3-14`
  (`opencode-go, opencode, google-ai-plan, openai, anthropic, claude-agent, github-copilot, google, openrouter, vercel`),
  consumed in `packages/app/src/providers/catalog/providers.ts:65-80`.
* **Legacy import:** file databases import a pre-v2 `auth.json` from the data dir
  (`packages/core/src/database/migration/20260805200742_import_legacy_credentials.ts:39`) —
  one-way migration into the credential table; Aesir must not write `auth.json`.

### 1.8 Persistence paths (per-user app-data) — clean, host-provided

All roots come from `Global` (`packages/util/src/global.ts:12-27, 77-84`):

| Purpose | Path resolution | Notes |
|---|---|---|
| Config dir (`opencode.jsonc`) | `$OPENCODE_CONFIG_DIR` else `$XDG_CONFIG_HOME/opencode` else `~/.config/opencode` (`packages/util/src/global-roots.ts:5-17`, `global.ts:79`) | Embedded/desktop hosts override via `options.config.directory` → `Global.layerWith` (`packages/server/src/routes.ts:206`). **Never hardcode `~/.config`.** |
| Data dir (SQLite DB) | `$XDG_DATA_HOME/opencode` else `~/.local/share/opencode` (`global-roots.ts:5,13`) | DB file: `$OPENCODE_DB` else `opencode.db` (channel builds: `opencode-<channel>.db`) (`packages/cli/src/database-path.ts:4-13`); relative names join the data dir (`packages/core/src/database/database.ts:77`); POSIX files created `0600` (`database.ts:86-99`). |
| System config (managed) | `/etc/opencode`, `/Library/Application Support/opencode`, `C:\ProgramData\opencode` (`packages/core/src/config/discovery.ts:30-41`) | Managed policies load last/outrank (`config.ts:362-388`); Aesir writes **never** go here. |
| Per-project personal overlay | `<config>/project/<project-id>/` (`discovery.ts:71-79`, behind `project_overlay` flag) | Optional; not used by this spec. |

Aesir rule: definitions → global config file; secrets → credential table (0600 DB) or
process env; nothing secret ever into project `.opencode/opencode.jsonc` (repo-shareable).

### 1.9 Existing wire endpoints Aesir reuses (do not reinvent)

| Endpoint | Definition | Handler |
|---|---|---|
| `GET /api/provider`, `GET /api/provider/:providerID` | `packages/protocol/src/groups/provider.ts:10,25` | `packages/server/src/handlers/provider.ts:8-31` (`available()` only) |
| `GET /api/model?types=…`, `GET /api/model/default` | `packages/protocol/src/groups/model.ts:17,33` | `packages/server/src/handlers/model.ts:7-24` |
| `GET|POST /api/credential`, `POST …/:id/activate`, `DELETE …/:id` | `packages/protocol/src/groups/credential.ts:8-72` | `packages/server/src/handlers/credential.ts:14-75` — **warning:** its list response includes secret values by design (`credential.ts protocol:14`, handler `entries()` `:78-87` copies `value`). Aesir endpoints must **not** reuse that shape (§3.7). |
| `GET /api/integration`, `POST /api/integration/:id/connect/key` | `packages/protocol/src/groups/integration.ts:16,62-81` | `packages/server/src/handlers/integration.ts` |
| `GET /api/config`, `PATCH /api/experimental/config` | `packages/protocol/src/groups/config.ts:9,35` | `packages/server/src/handlers/config.ts:7-26` |
| `POST /api/session`, `POST /api/session/:id/model`, `POST /api/session/:id/prompt` | `packages/protocol/src/groups/session.ts:195,333,383` | `packages/server/src/handlers/session.ts` |

All groups are assembled in `makeApiFromGroup` (`packages/protocol/src/api.ts:169-211`)
behind `Authorization` + schema-error middleware (`:210-211`), instantiated for the
server in `packages/server/src/api.ts:6-12` and layered in
`packages/server/src/routes.ts:258-284`. Location-scoped groups take
`?directory=` (`LocationQuery`, used throughout the group files above).

### 1.10 App model-selection today (what Aesir's switcher builds on)

* `useProviders` (`packages/app/src/providers/catalog/providers.ts:17-117`) syncs
  `provider.list` + `model.list` per directory (`:36`) and derives `connected()` from the
  provider list (`:81-90`) and `popular()` from integrations∩`popularProviders` (`:65-80`).
* `useModels` (`packages/app/src/providers/models/models.tsx:50-320`) builds the picker
  list from connected providers only (`:56-63`), visibility/recent/favorite/variant stores
  (`:99-105, 160-287`). Internal keys are colon strings (`modelKey`, `:16-18`).
  **Free models are `opencode`-provider-only by definition** (`isFreeModel`, `:20-21`) and
  are kept visible regardless of release age (`:88-97, 224-236`).
* `selection.tsx` (`packages/app/src/providers/models/selection.tsx`): a selection is
  valid only if the provider exists **and is connected** (`validModel`, `:371-375`);
  fallback order configured → recent → default (`:397-414`); choosing writes local
  selection state, durable session model reconciles from server events (`:535-540, 552-579`).
* Presets/payer (`packages/app/src/providers/models/presets.ts`): `payerOf` (`:189-212`)
  returns `"go"` iff provider `opencode-go`, `"free"` iff `isFreeModel`, `"console"` iff
  `integrationID === "opencode"`, `"plan"` for subscription providers, else `"key"`.
  `offerOf` (`:69-80`) renders free/promotion badges from `model.promotion` (catalog
  promotion, gated by the `model_promotions` flag — `packages/schema/src/config/flag.ts:16-17`,
  applied in `packages/core/src/models-dev.ts:851-859`). Maker icons map by model-family
  regex (`presets.ts:226-248`; note `llama → meta` at `:237`, no `muse` entry yet).

---

## 2. Meta AI — Ember 1.1 as a first-class Aesir preset (`meta_ember`)

### 2.1 What already exists — and the three look-alikes to keep separate

| Catalog ref | Wire host | Billing | Aesir treatment |
|---|---|---|---|
| `meta/muse-ember-1.1` | `https://api.meta.ai/v1` (direct Meta) | User's Meta key, per-token | **The product.** Aesir exposes it as `meta_ember/muse-ember-1.1`. |
| `opencode/muse-ember-1.1-free` | `opencode.ai` inference | Free / Console-gated | Upstream only. Never substituted for the Meta preset. |
| `opencode-go/muse-ember-1.1-free` | `opencode.ai/inference/go/…` | Go allowance | Upstream only, same rule. |
| `openrouter/meta/muse-ember-1.1:free` | `openrouter.ai` | OpenRouter credits | A normal OpenRouter model; shown under OpenRouter, not deduplicated into Meta. |

Conflating any row with the first is the main correctness risk in this feature:
different provider id, different key, different billing, different restrictions.
The coordinator normalization in §4.3 encodes the de-duplication preference explicitly
(prefer `meta_ember` for a bare `muse-ember-1.1`).

### 2.2 Minimal-delta options considered

**Option A — config-layer alias (RECOMMENDED, v1).** No `packages/ai` changes.
The global config gains one provider block (§2.5); `/aesir/config` seeds/updates it
idempotently; `/aesir/providers` merges it with live catalog data and presents it first.
Cost: one config block + the §3 endpoints. The config plugin already does the heavy
lifting (integration+key method registration, `activation:"enabled"`, base clone,
per-model `modelID`).

**Option B — Core internal plugin (only if zero-config visibility is required).**
Clone the `google-ai-plan` pattern (`packages/core/src/plugin/provider/google-ai-plan.ts:131-165`:
`editor.add` a derived provider whose models are cloned from an existing provider's with
`providerID` rewritten): new file `packages/core/src/plugin/provider/meta-ember.ts`
registered in `packages/core/src/plugin/provider.ts:39-74` (hence in the `pre` list via
`packages/core/src/plugin/internal.ts:231`), cloning `meta`'s `muse-ember-1.1`, rewriting
`providerID → meta_ember`, `canonical → meta`, deleting `experimental.promotion`, keeping
catalog cost. More code to maintain across catalog churn; justified only if the preset
must appear before any `/aesir/config` write. The Aesir handler can achieve the same
visibility virtually (§3.3, `persisted:false` rows) without forking Core's plugin system.

**Option C — new `@opencode/ai` package (REJECTED).** A duplicate
`packages/ai/src/providers/meta-ember.ts` would require: new file + generated exports
(`packages/ai/script/providers.ts` run), a hand-added entry in Core's builtin map
(`packages/core/src/provider.ts:31-212`), and a second catalog definition — all to call
the same Meta APIs. It also double-sources auth env names (see §2.3).

### 2.3 Env-var mismatch to fix or absorb (one line, optional)

Catalog `meta.env = ["META_MODEL_API_KEY"]`, but the AI package reads
`Provider.apiKey("META_API_KEY")` (`packages/ai/src/providers/meta.ts:73`). Consequences:

* Stored-credential path: unaffected — the resolver injects the key as a setting (§1.6).
* Integration-env path: the models.dev plugin advertises `META_MODEL_API_KEY`
  (`packages/core/src/plugin/models-dev.ts:55-62`), so env connections work under that name.
* Bare package fallback (`packages/ai/src/provider.ts:285-287`): only `META_API_KEY` is read.

**Prescription:** Aesir's preset lists `env: ["META_API_KEY", "META_MODEL_API_KEY"]`
(config `env` feeds the integration env method, `config/plugin/provider.ts:49-54`) —
sufficient for v1. If `packages/ai` is touched for any reason, align it in one line,
following the `google` precedent of an array (`packages/ai/src/providers/google.ts:27`):

```ts
// packages/ai/src/providers/meta.ts:73
auth: Provider.apiKey(["META_API_KEY", "META_MODEL_API_KEY"]),
```

### 2.4 ZERO-restriction checklist (normative)

For `provider_id: "meta_ember"` the implementation **MUST NOT**:

1. **No promo cutoff.** No `experimental.promotion` (`factor`/`until`,
   `packages/schema/src/model.ts:137-143`) may be attached by Aesir seeding, and the
   Aesir UI must not render `offerOf` badges for it (`presets.ts:69-80`) even if a future
   catalog adds date-scoped pricing for `meta/muse-ember-1.1` (date-cost machinery:
   `packages/core/src/models-dev.ts:615-658, 917-948`). Display-only stripping in the
   `/aesir/providers` response builder (§3.3) is the enforcement point; runtime routing
   never depended on promotion.
2. **No free-model coupling.** Never select `opencode`/`opencode-go`
   `muse-ember-1.1-free` as a fallback for `meta_ember` (missing key, test failure, or
   bare-model-name input — §4.3 preference rule). `OPENCODE_DISABLE_FREE_MODELS` must not
   affect it (it cannot: `model.ts:275-279` is id-scoped to `opencode`/`opencode-go`).
3. **No Go/Console nag.** No `go-upsell-hero`, `usage-exceeded`, or
   `chatgpt-usage-limit` surfaces (`packages/app/src/providers/connect/…`) for
   `meta_ember`; no `UsageLimits` reads (that service is Console-only:
   `packages/core/src/usage-limits.ts:35-44` short-circuits unless the active
   `opencode` integration credential carries an org). With `integrationID: "meta_ember"`
   and a non-`opencode` provider id, `payerOf` yields `"key"` (`presets.ts:197-212`) —
   keep it that way; do **not** set `integrationID: "opencode"`.
4. **No local spend cap.** Aesir implements no dollar limit, warning threshold, or
   auto-switch. The only sanctioned copy is a neutral metadata hint in the preset:
   `spend_cap: "managed-by-user-in-meta-dashboard"` (§2.6). If Meta returns 402/429, the
   connection-test/session error is surfaced verbatim-sanitized (§3.6) — as an error,
   not a nag.
5. **No availability gating beyond key presence.** Catalog filtering must keep it
   (`status:"active"`, `enabled:true`; cf. `models-dev` plugin filter
   `packages/core/src/plugin/models-dev.ts:107-116`). Pre-key, Aesir shows it
   `connected:false` and selectable-to-connect (§3.8) instead of hiding it the way some
   upstream surfaces hide `opencode-go` until a Go key exists.

### 2.5 Exact preset definition (what `/aesir/config` writes)

Global `opencode.jsonc` (path per §1.8). This is valid `ConfigProvider.Info`
(`packages/schema/src/config/provider.ts:113-126`) and exercises only documented fields:

```jsonc
{
  "providers": {
    "meta_ember": {
      "canonical": "meta",
      "name": "Meta AI — Ember 1.1",
      "env": ["META_API_KEY", "META_MODEL_API_KEY"],
      "package": "@opencode/ai/providers/meta/chat",
      "settings": { "baseURL": "https://api.meta.ai/v1" },
      "models": {
        "muse-ember-1.1": {
          "name": "Muse Ember 1.1",
          "modelID": "muse-ember-1.1"
        }
      }
    }
  },
  "model": "meta_ember/muse-ember-1.1"
}
```

Why each field:

* `canonical: "meta"` — clones the catalog `meta` provider info (package/base/integration
  source) at overlay time (`config/plugin/provider.ts:201-209`), propagates
  `model.canonical = "meta"` (`packages/core/src/model.ts:255`) so icon resolution falls
  back to the existing `meta` icon (`packages/app/src/providers/provider-icon.ts:8-15`;
  `meta` symbol at `packages/ui/src/components/provider-icons/sprite.svg:577`), and makes
  the resolver report wire provider `meta` (`model-resolver.ts:267,397`) while the durable
  ref stays `meta_ember/…` (`:643-647`).
* `package: "@opencode/ai/providers/meta/chat"` — the OpenAI Chat-Completions API of the
  `meta` provider (`packages/ai/src/providers/meta/chat.ts:1-4`):
  `OpenAIChat` with `maxTokensField:"max_completion_tokens"` and cache affinity
  (`packages/ai/src/providers/meta.ts:77-80`). This is the "OpenAI-compatible
  `https://api.meta.ai/v1`" surface the task specifies. The catalog's recommended API is
  `responses` (`@opencode/ai/providers/meta/responses`); switching is a one-line config
  change (`package` + model clone follows it) if Meta deprecates chat-completions.
  Both are already builtin paths (`packages/core/src/provider.ts:120-124`).
* `settings.baseURL` at provider level also strips per-model catalog URLs
  (`config/plugin/provider.ts:91-98`), pinning every model to direct Meta.
* `env` — both names (§2.3). The config plugin turns this into the integration's env
  method and a key method (`config/plugin/provider.ts:40-54`), so the standard
  connect dialog / `integration.connect.key` works for `meta_ember` with no new UI code.
* `models."muse-ember-1.1"` with `modelID` — the catalog-id/wire-id spelled explicitly;
  omitting `cost/limit/capabilities` inherits the cloned catalog base
  (`config/plugin/provider.ts:79-90, 234-252`), so prices/context track models.dev.
  `activation` becomes `"enabled"` automatically (`:211`) → available pre-key per
  `packages/core/src/provider.ts:518`.
* `"model": "meta_ember/muse-ember-1.1"` — the default-model short form
  (`ConfigModel.Short`, `packages/schema/src/config/model.ts:18-20`); written only when
  the user asks to persist a default (§3.5), otherwise omitted.

**Generic custom OpenAI-compatible** (the last entry in the switcher) uses the same
machinery with the generic package; `settings.provider` is mandatory so the runtime id
matches the catalog id (`packages/ai/src/providers/openai-compatible.ts:19-23`,
`packages/ai/src/provider.ts:262-269`; pattern precedent:
`packages/core/src/plugin/provider/local.ts:67-76`):

```jsonc
{
  "providers": {
    "custom-openai": {
      "name": "Custom (OpenAI-compatible)",
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": { "baseURL": "https://my-host.example/v1", "provider": "custom-openai" },
      "models": { "my-model": { "name": "my-model", "modelID": "my-model" } }
    }
  }
}
```

### 2.6 Aesir curated-preset shape (the `/aesir/providers` row for Meta)

```jsonc
{
  "id": "meta_ember",
  "name": "Meta AI — Ember 1.1",
  "company": "Meta",
  "provider_id": "meta_ember",
  "canonical_provider_id": "meta",
  "protocol": "openai-compatible",
  "package": "@opencode/ai/providers/meta/chat",
  "base_url": "https://api.meta.ai/v1",
  "env_vars": ["META_API_KEY", "META_MODEL_API_KEY"],
  "auth": { "type": "key", "header": "Authorization: Bearer" },
  "default_model": "muse-ember-1.1",
  "models": [ /* live catalog models for this provider, §3.3 */ ],
  "connected": false,
  "promotion": null,
  "restrictions": [],
  "spend_cap": "managed-by-user-in-meta-dashboard",
  "custom": { "base_url_editable": false, "model_input": true }
}
```

`model_input: true` means the UI offers the free-text custom-model field under this
provider too (adds a `models.<id>` config entry, §3.8) — it does not imply a custom host.

---

## 3. Aesir API: `/aesir/providers`, `/aesir/config`, connection test

### 3.1 File-by-file minimal delta

| File | Change |
|---|---|
| `packages/protocol/src/groups/aesir.ts` (**new**) | `AesirGroup` with the four endpoints below; schemas defined inline (precedent: inline `PublicSessionInfo` in `packages/protocol/src/groups/session.ts:49-52`). Exported types for the app. |
| `packages/protocol/src/api.ts` | Add `AesirGroup` to `ApiGroups` union (`:90-115`) and `.add(AesirGroup)` in `makeApiFromGroup` (`:169-198`, e.g. after `ConfigGroup` `:202`). Inherits `Authorization` middleware (`:210`). |
| `packages/server/src/handlers/aesir.ts` (**new**) | Handler group; curated-preset table + merge/redaction/test logic (§3.3–3.7). |
| `packages/server/src/handlers.ts` | Import + add `AesirHandler` to `Layer.mergeAll` (`:38-72`). |
| `packages/schema/src/config.ts` + `packages/core/src/config.ts` (only if config-writing via `/aesir/config` is approved) | Extend `Config.Patch` with `model` + `providers` (`schema/config.ts:132-140`) and teach `applyPatch` (`core/config.ts:639-654`) to `editConfigJson` `["model"]` / `["providers", id]` (helper at `:736-738`). See §3.5 alternative. |
| `packages/ai/src/providers/meta.ts:73` (optional, §2.3) | Env list alignment. One line; skip if avoiding `packages/ai` churn. |
| `packages/app/src/providers/catalog/order.ts:3-14` | Prepend `"meta_ember"` to `popularProviders` so Settings/connect lists surface it first. |
| `packages/app/src/providers/models/presets.ts:227-242` (optional) | Add `[/^muse/, "meta"]` to `MAKERS` so Ember models get the Meta maker icon on gateway providers too. |
| `packages/app/src/aesir/provider-switcher.tsx` + `provider-switcher-machine.ts` (**new**, UI) | Company chips + model dropdown + custom model input + key field + test button, per §3.8. Pure transition machine per `packages/app/AGENTS.md` (state machines section): one discriminated union, no I/O in `transition`. |

No changes to `packages/core/src/provider.ts`, `model.ts`, `model-resolver.ts`,
`credential.ts`, or `integration.ts` are required. That is the point of the design:
Aesir is a presentation/transport veneer over existing services.

### 3.2 Endpoints (normative)

| Method & path | Purpose | Location-scoped? |
|---|---|---|
| `GET /aesir/providers?directory=` | Curated, ordered provider list merged with live availability (§3.3) | Yes (`LocationQuery` pattern) |
| `GET /aesir/config?directory=` | Effective Aesir config: selected/default model, persisted custom providers, redacted connection state (§3.4) | Yes |
| `POST /aesir/config?directory=` | Persist default model and/or upsert a custom provider; optionally save a key (§3.5) | Yes |
| `POST /aesir/providers/test` | Connection test without creating a session (§3.6) | Optional `directory` (credentials are global, `packages/core/src/credential.ts:350`) |

Success/error envelopes follow the existing Api conventions (`Location.response(...)`
wrapping for location-scoped reads, typed errors from `packages/protocol/src/errors.ts`).

### 3.3 `GET /aesir/providers` — merge algorithm

Handler pseudocode (services: `Provider.Service`, `Model.Service`,
`Integration.Service`, `Config.Service`):

1. Load live snapshot: `providers.available()` + `models.available()` (chat) grouped by
   `providerID`; integrations list for connection projection (redacted, §3.7).
2. Walk the **curated order constant** (single source of truth, in the handler file):
   `meta_ember → google → anthropic → openrouter → opencode-go → openai → deepseek → custom`.
   For each row emit `{preset fields (§2.6/Appendix B), models, connected, default_model}`:
   * `models`: live chat models whose `providerID` equals the row's `provider_id`
     (for `meta_ember`, models registered under `meta_ember`; if the config block of
     §2.5 has not been persisted yet, synthesize the row from the upstream `meta`
     catalog models filtered to `muse-ember-1.1`, `persisted:false` — the UI then
     offers "Save" which posts §3.5).
   * `default_model`: curated pin if present in the live list, else the first live
     model, else `null`. Only hard pin: `meta_ember → muse-ember-1.1`. (Pinning other
     providers' model ids in code rots as the catalog churns daily; §1.3.)
   * `connected`: integration projection has ≥1 connection (credential or env) for
     `integrationID ?? provider_id`, mirroring `Provider.snapshot` availability
     (`packages/core/src/provider.ts:508-521`) and the app's `connected()` derivation
     (`packages/app/src/providers/catalog/providers.ts:81-90`).
   * `promotion`: **always `null` for `meta_ember`** (§2.4.1); for other rows pass the
     live model's promotion through unchanged (respecting the global
     `model_promotions` view already applied by `ModelsDev.view`,
     `packages/core/src/models-dev.ts:851-859`).
3. Append any **non-curated live providers** after the curated block (so switching to,
   e.g., `groq` via native config still works in Aesir), then the synthetic
   `custom` row (`id:"custom"`, `custom:{base_url_editable:true, model_input:true}`,
   models = user-defined custom providers from config).
4. **De-duplication:** when `meta_ember` is present, suppress the duplicate upstream
   `meta` row *in the Aesir list only* if it would show the same wire model
   (`muse-ember-1.1` at the same base URL). Native `/api/provider` output is untouched.

Response (abridged):

```jsonc
{
  "data": {
    "providers": [ /* §2.6 row, …, custom row */ ],
    "selected": { "provider_id": "meta_ember", "model_id": "muse-ember-1.1" }
  }
}
```

`selected` resolution: config default (`Config.Info.model`,
`packages/schema/src/config.ts:34-36`) → agent model → `models.default()`
(`packages/core/src/model.ts:354-376`) → `null`.

### 3.4 `GET /aesir/config` — effective, redacted view

Returns, for the requested Location:

```jsonc
{
  "data": {
    "directory": "/abs/project",
    "default_model": { "provider_id": "google", "model_id": "gemini-3.7-flash", "variant": null },
    "providers": {
      "meta_ember": {
        "name": "Meta AI — Ember 1.1", "canonical": "meta",
        "package": "@opencode/ai/providers/meta/chat",
        "base_url": "https://api.meta.ai/v1",
        "env_vars": ["META_API_KEY", "META_MODEL_API_KEY"],
        "models": { "muse-ember-1.1": { "name": "Muse Ember 1.1" } },
        "has_api_key": true,          // redacted: never the value (§3.7)
        "configured": true
      }
    }
  }
}
```

Source: `Config.Service.entries()` merged low→high (`packages/core/src/config.ts:51-53`
interface doc; load order `:423-446`), taking each `providers.<id>` block with
highest-precedence-wins per field (the same overlay semantics as
`config/plugin/provider.ts:204-218`), then redacting
`settings.apiKey|authToken|accessToken|gatewayApiKey` → `has_api_key`. Connection state
comes from the integration projection, exactly as §3.3 step 2.

### 3.5 `POST /aesir/config` — writes (three intents, one endpoint)

Request (all fields optional; at least one intent required):

```jsonc
{
  "default_model": { "provider_id": "meta_ember", "model_id": "muse-ember-1.1", "variant": null },
  "provider": {
    "id": "meta_ember",               // or a custom slug, §2.5
    "name": "Meta AI — Ember 1.1",
    "canonical": "meta",
    "package": "@opencode/ai/providers/meta/chat",
    "base_url": "https://api.meta.ai/v1",
    "env_vars": ["META_API_KEY", "META_MODEL_API_KEY"],
    "models": { "muse-ember-1.1": { "name": "Muse Ember 1.1", "model_id": "muse-ember-1.1" } }
  },
  "api_key": "…"                      // write-only; never echoed, never logged, never put in config file
}
```

Semantics, in order:

1. **Provider definition:** translate Aesir field names → `ConfigProvider.Info`
   (`base_url → settings.baseURL`, `model_id → models.<id>.modelID`, §2.5) and persist as
   a **whole-object replace** of `providers.<id>` in the global config file.
   *Preferred implementation:* extend `Config.Patch` (§3.1) and reuse
   `Config.Service.update` (`packages/core/src/config.ts:558-576`), which preserves JSONC
   formatting/comments and triggers the normal reload (watcher + `Config.Event.Updated`,
   `:487-499`). *Alternative if Patch extension is rejected:* handler writes via the same
   `editConfigJson` helper — acceptable only inside `packages/core/src/config.ts`, never
   ad-hoc `fs.writeFile` in the server handler (race with the config watcher).
   Validation: `id` matches `^[^/#:]+$` (mirror `packages/schema/src/config/model.ts:8`)
   and the `Provider.ID` brand (`packages/schema/src/provider.ts:9-26`); `base_url`
   must parse as http(s) (precedent: `resolveBaseURL`,
   `packages/core/src/plugin/provider/openrouter.ts:129-135`); custom `package` defaults
   to `@opencode/ai/providers/openai-compatible` with `settings.provider = id` (§2.5).
2. **Default model:** encode as short string `"<provider_id>/<model_id>[#<variant>]"`
   (`ConfigModel.Short`, `schema/config/model.ts:18-20`; decode path `:32-39`).
3. **Key:** after the config reload makes the provider/integration exist (await the
   reload — subscribe to `config.updated` / poll `Provider.snapshot()` revision with a
   bounded timeout, cf. plugin reload pattern
   `packages/core/src/plugin/models-dev.ts:73-82`), store via
   `Integration.connection.key({integrationID: id, key})`
   (`packages/core/src/integration.ts:813-831`), which lands in the credential table
   (§1.7). **Never** serialize `api_key` into the config file or any response.
   *Frontend two-step alternative:* UI posts definition, re-syncs catalogs (as the
   connect dialog does, `controller.ts:535-547`), then posts the key to the existing
   `POST /api/integration/:id/connect/key`. Either way the key's only resting place is
   the credential store.

Response: the §3.4 effective view (redacted), `200`.

### 3.6 `POST /aesir/providers/test` — connection test (no session, no prompt cost by default)

Request:

```jsonc
{
  "provider_id": "meta_ember",        // curated id or custom id
  "model_id": "muse-ember-1.1",       // optional; chat-probe only
  "base_url": "https://api.meta.ai/v1", // optional override (custom providers / pre-save testing)
  "api_key": "…",                     // optional, ephemeral — tested, never persisted by this endpoint
  "probe": "models"                   // "models" (default, cheap) | "chat" (1-token ping)
}
```

Algorithm (server-side only — browsers must never call provider hosts directly):

1. Resolve target: curated row (§3.3) or config provider; `base_url` = request override
   → config `settings.baseURL` → provider default; normalize by stripping trailing `/`
   (precedent `packages/core/src/plugin/provider/local.ts:232-238`) and, for chat probe,
   appending `/chat/completions` to the OpenAI-compatible base.
2. Resolve key: request `api_key` → `Integration.connection.active/resolve` for the
   provider's integration (`integration.ts:795-812`) → `foldSettings` config
   `settings.apiKey` (precedent `packages/core/src/plugin/provider/openrouter.ts:30-44`;
   helper in `packages/core/src/plugin/provider/configured.ts`) → env vars from the
   preset's `env_vars` (read server-side, mirroring `integration.ts:801-804`).
3. Probe `models`: `GET {base_url}/models` with the provider's auth header
   (`Authorization: Bearer` for openai/openrouter/deepseek/meta/custom;
   `x-api-key` for anthropic per `anthropic.ts:17`; `x-goog-api-key` for google per
   `google.ts:27-29`), `Accept: application/json`, **10s timeout, single attempt**
   (precedent: `fetchUserModels` timeout, `openrouter.ts:92-118`). If the provider
   doesn't expose `/models`, fall back to the `chat` probe automatically and report
   `probe_used`.
4. Probe `chat` (explicit or fallback): `POST …/chat/completions`
   `{model, messages:[{role:"user",content:"ping"}], max_tokens:1, stream:false}`
   (Anthropic/Google use their native package paths — reuse `ModelResolver` with a
   throwaway Resolved model rather than hand-rolling protocols where possible;
   `packages/core/src/model-resolver.ts:563-568` `resolveModel`).

Response (never echoes the key or full upstream body):

```jsonc
{ "ok": true, "provider_id": "meta_ember", "model_id": "muse-ember-1.1",
  "probe_used": "models", "status": 200, "latency_ms": 213, "models_seen": 9 }
{ "ok": false, "provider_id": "meta_ember", "status": 401, "error_code": "auth_failed",
  "message": "Meta rejected the API key (401).", "latency_ms": 180 }
```

`error_code` mapping: `401→auth_failed`, `402|403→billing_or_forbidden`,
`404→model_not_found` (chat probe only), `429→rate_limited`, timeout/network→
`network_error`. Truncate/sanitize upstream messages (precedent:
`ErrorSummary`, `packages/core/src/util/error-summary.ts`, used in
`credential.ts:132-140`).

### 3.7 Security requirements for the Aesir endpoints

* **Redaction is mandatory.** `GET /aesir/*` must never return credential values.
  (The pre-existing `credential.list` returns values —
  `packages/protocol/src/groups/credential.ts:14` says so explicitly; do not copy it.)
  Return `{connected, source:"credential"|"env"|"config", label?, active}` only.
* `api_key` in any Aesir request is write-only: no logging (server request tracing
  already redacts named params), no echo, no persistence except §3.5 step 3.
* The group inherits `Authorization` middleware (`packages/protocol/src/api.ts:210`) and
  the server password layer (`packages/server/src/routes.ts:166-173, 265`); do not add
  the Aesir group outside `makeApiFromGroup`.
* Validate `provider_id`/`model_id` with the same patterns as core
  (`schema/config/model.ts:8-10`: provider `^[^/#]+$`, model `^[^#]+$`) before using
  them in URLs or config paths — no path traversal via `../`, no `#` smuggling.

### 3.8 Aesir UI switching flow (companies freely, incl. custom URL + custom model)

Reuse, don't fork, the existing machinery: `useProviders`/`useModels` catalogs
(§1.10), the connect dialog's key submission
(`packages/app/src/providers/connect/controller.ts:382-405`), and session switching
(§4.2). New UI surface is one switcher component (§3.1) with this flow:

1. **Company chips** render in curated order from `GET /aesir/providers`
   (Meta Ember first, then Gemini/Google, Anthropic, OpenRouter, OpenCode Go, OpenAI,
   DeepSeek, … , Custom). Clicking a chip selects the provider and loads its
   `models[]` into the dropdown. Unconnected providers are shown (no hiding, §2.4.5)
   with a key/status affordance instead of a promo/upsell.
2. **Model dropdown** = live models for that provider; selecting one calls
   `model.set({providerID, modelID})` on the existing selection
   (`selection.tsx:535-540`) for drafts, or
   `POST /api/session/:id/model {model:{providerID,id}}` for a live session
   (`session.ts:333-345`) — effective from the next model call, no restart, no config
   rewrite. Recent/favorite/variant memory continues to work via `useModels`
   (`models.tsx:160-287`) because keys are the same `{providerID, modelID}` pairs.
3. **Custom model input** (text field under the dropdown): on submit,
   `POST /aesir/config` with `provider.models = {<typed>:{model_id:<typed>}}`
   (catalog-id = wire-id for curated providers; for `custom`, also set `base_url`),
   then re-sync catalogs (pattern `controller.ts:535-547`) and auto-select it.
   Unknown ids get `Model.Info.default` capabilities (`schema/model.ts:176-189`) —
   acceptable, and the tooltip/detail surfaces already tolerate it.
4. **Custom OpenAI-compatible URL:** the custom row exposes `base_url` + model + key
   fields; Save → `POST /aesir/config` (§3.5 whole-object replace, package
   `openai-compatible`, `settings.provider=<id>`), Test → §3.6, then select.
5. **Key field:** shown inline when `connected:false`; Save → §3.5 `api_key` intent
   (or existing `integration.connect.key`), then auto-run §3.6 test and show the
   sanitized result. For `meta_ember`, the only adjacent copy allowed is the neutral
   preset hint (§2.4.4) — no warning styling, no countdown, no "switch to free" prompt.
6. **Pre-key selectability:** upstream `validModel` requires `connected`
   (`selection.tsx:371-375`). The Aesir switcher owns its picker state, so it may
   stage a `meta_ember` selection pre-key and resolve it through the key field in
   step 5; it must not silently fall back to a free `opencode` model the way
   `selection.tsx:414` fallback would. Once connected, the staged selection flows
   into the normal selection/session-switch path unchanged.

---

## 4. Exact model-ID formats

### 4.1 The three representations (all equivalent, different layers)

| Representation | Form | Authority |
|---|---|---|
| **JSON Ref** (wire, durable) | `{"providerID":"meta_ember","id":"muse-ember-1.1","variant":"high"?}` | `Model.Ref` struct, `packages/schema/src/model.ts:20-25` |
| **Slash string** (config, CLI, URLs in text) | `"<providerID>/<modelID>[#<variant>]"` | `Model.Ref.parse`, `schema/model.ts:28-42`; `ConfigModel.Short` pattern, `schema/config/model.ts:18-20`; `Model.parse` (no variant) `packages/core/src/model.ts:430-436` |
| **Colon string** (Aesir coordinator, app-internal keys) | `"<provider_id>:<model_id>[#<variant>]"` | App precedent: `modelKey` `packages/app/src/providers/models/models.tsx:16-18`; paint keys split on first `:` with the note *"Provider IDs have no colon; model IDs may (`llama3:8b`)"* `packages/app/src/providers/models/paint.ts:13-20` |

Parsing rules (from `Ref.parse`, `schema/model.ts:28-42`):

* Provider = up to the **first** `/`; model = the rest up to the first `#` after it;
  variant = the rest after `#`. Model IDs may contain `/` and `:` freely
  (e.g. `openrouter/meta/muse-ember-1.1:free`, Bedrock `…:0` ids in
  `packages/core/src/plugin/models-dev.ts:12-32`).
* Invalid: empty provider, empty model, `#` in provider, empty/`#`-containing variant.
* Validation against the live catalog is a separate step:
  `Model.resolveRef` (`packages/core/src/model.ts:102-130`) checks the ref is an
  *available chat model* (and that the variant exists), with user-facing errors —
  reuse its messages/behavior in the coordinator (§4.3 step 4).

### 4.2 Creating / running a session programmatically (exact payloads)

**Create** — `POST /api/session`
(`packages/protocol/src/groups/session.ts:195-228`):

```jsonc
{
  "model": { "providerID": "meta_ember", "id": "muse-ember-1.1" },
  "location": { "directory": "/abs/project" },
  "title": "optional",
  "agent": "build",               // optional Agent.ID
  "metadata": { /* opaque, optional */ }
}
```

`model` is a `Model.Ref` **object**, not a string (`session.ts:206`). Omit it to inherit
agent/config/default resolution (`model.ts:354-376`).

**Switch model on a live session** — `POST /api/session/:sessionID/model`
(`session.ts:332-345`): `{ "model": { "providerID": "…", "id": "…", "variant": "…" } }`.
Takes effect from the next model call; no restart.

**Run** — `POST /api/session/:sessionID/prompt` (`session.ts:382-414`) spreads
`PromptInput.Prompt` = `{text, files?, agents?, skills?}`
(`packages/schema/src/prompt-input.ts:28-33`). **There is no per-prompt model field.**
The coordinator must create/switch first, then prompt. (The endpoint returns once the
message is queued, `session.ts:411`; wait via the experimental wait endpoint / events,
then read messages — outside this spec's scope.)

Low-level alternative (only for embedders calling `@opencode/ai` directly, **not** for
sessions): `Provider.make({id, baseURL, auth, apis})(settings).model(modelID)`
(`packages/ai/src/provider.ts:237-258`) or a package entrypoint
`model(modelID, settings)` (`provider.ts:310-332`). Session/coordinator code must use
the HTTP/Ref path above so catalog, credentials, and plugins apply.

### 4.3 Coordinator normalization: `provider_id:model` → canonical Ref

Single function, owned by the coordinator (spec here; implement once, test with the
table below). Inputs accepted: string in colon form, slash form, bare provider,
bare model, or a `{providerID|provider_id, id|model_id|model, variant}` object.

```
normalize(input, catalog) -> { providerID, modelID, variant? }   // throws CoordinatorModelError
1. Trim. If object: read provider/model/variant aliases above; go to 4.
2. Variant: split at the first '#' that occurs AFTER the provider separator (step 3);
   variant must be non-empty and contain no '#', else error.
3. Separator: let c = indexOf(':'), s = indexOf('/'). Choose the EARLIER existing one
   as the provider/model separator (provider ids contain neither ':' nor '/').
   - "meta_ember:muse-ember-1.1"            -> sep ':' (only)
   - "openrouter/meta/muse-ember-1.1:free"  -> sep '/' (earlier; model keeps ":free")
   - "openrouter:meta/muse-ember-1.1:free"  -> sep ':' (earlier; model keeps "/…:free")
   - no separator: bare token -> step 5.
4. Validate: provider /^[^\/#:]+$/, model non-empty, no '#' in model (post-split).
   Lowercase the provider for lookup (curated ids are lowercase-snake); preserve model
   case exactly. Apply provider ALIASES (lookup only, model unchanged):
     meta | metai | meta-ai | meta_ai | ember  -> meta_ember   (only when model is a
        muse-ember* id present under meta_ember; otherwise keep meta)
     gemini -> google        claude -> anthropic        gpt -> openai
     go -> opencode-go       zen -> opencode            openai-compatible|custom -> custom row id
5. Bare token:
   - if it matches a known provider id/alias -> that provider + its default_model (§3.3).
   - else treat as model_id: search curated providers in ORDER (meta_ember first) for
     an exact model id match; first hit wins. This is what makes bare
     "muse-ember-1.1" resolve to meta_ember and NEVER to the free opencode/go variants
     or openrouter ":free" twin (§2.1/§2.4.2).
6. Validate against the live available catalog exactly as Model.resolveRef does
   (core/src/model.ts:102-130): provider+model must be an available chat model;
   variant must exist. On failure return a structured error listing the providers
   that DO serve that model id — never silently substitute another provider/model.
Outputs:
   canonical object  { providerID, modelID, variant? }
   coordinator str   `${providerID}:${modelID}` + (variant ? `#${variant}` : ``)
   opencode str      `${providerID}/${modelID}` + (variant ? `#${variant}` : ``)
   wire JSON         { "providerID": …, "id": …, "variant"? }   // for §4.2 payloads
```

Worked examples (must all pass in unit tests):

| Input | Canonical object | Coordinator str | OpenCode str |
|---|---|---|---|
| `meta_ember:muse-ember-1.1` | `{meta_ember, muse-ember-1.1}` | `meta_ember:muse-ember-1.1` | `meta_ember/muse-ember-1.1` |
| `meta/muse-ember-1.1` | `{meta_ember, muse-ember-1.1}` (alias, §4.3.4) | `meta_ember:muse-ember-1.1` | `meta_ember/muse-ember-1.1` |
| `muse-ember-1.1` | `{meta_ember, muse-ember-1.1}` (bare-model search) | `meta_ember:muse-ember-1.1` | `meta_ember/muse-ember-1.1` |
| `openrouter:meta/muse-ember-1.1:free` | `{openrouter, meta/muse-ember-1.1:free}` | `openrouter:meta/muse-ember-1.1:free` | `openrouter/meta/muse-ember-1.1:free` |
| `google:gemini-3.7-flash#high` | `{google, gemini-3.7-flash, high}` | `google:gemini-3.7-flash#high` | `google/gemini-3.7-flash#high` |
| `meta_ember` | `{meta_ember, <default_model>}` | per default | per default |
| `{provider_id:"Meta_Ember", model_id:"muse-ember-1.1"}` | `{meta_ember, muse-ember-1.1}` | `meta_ember:muse-ember-1.1` | `meta_ember/muse-ember-1.1` |

Session creation from the coordinator is then exactly §4.2: create (or switch) with the
wire JSON, then prompt. The coordinator persists/registers only the **canonical colon
string**; conversion to slash/JSON happens at the API boundary via the outputs above.

---

## 5. Persistence & security checklist

| Data | Lives in | Never in |
|---|---|---|
| Provider definitions (incl. `meta_ember`, custom hosts/models) | Global `opencode.jsonc` `providers.*` (§1.8, §3.5) | Project `.opencode/` (unless user explicitly scopes it there), Aesir-local files |
| API keys / OAuth | SQLite `credential` table in `<data>/opencode.db` (0600); env vars read live | `opencode.jsonc`, Aesir responses/logs, coordination payloads |
| Default model | Global config `model` short string (§3.5) | — |
| Session's current model | Session record (durable Ref; read back by `Model.default`, `model.ts:364-371`) | Config file (only via explicit "set default" intent) |
| Picker memory (recent/favorites/variants/visibility) | App global models store (`models.tsx:52-54, 99-287`) | Server config |

---

## 6. Implementation plan (checklist, in order)

1. **Protocol:** add `packages/protocol/src/groups/aesir.ts` (§3.2 schemas + endpoints);
   register in `packages/protocol/src/api.ts` (union `:90-115`, `.add` in
   `makeApiFromGroup` `:169-198`).
2. **Server:** add `packages/server/src/handlers/aesir.ts` (§3.3–3.7) + merge in
   `packages/server/src/handlers.ts:38-72`.
3. **Config writes:** extend `Config.Patch` (`packages/schema/src/config.ts:132-140`) with
   `model`/`providers`; extend `applyPatch` (`packages/core/src/config.ts:639-654`) using
   `editConfigJson` (`:736-738`). (Gate: if reviewers reject Patch growth, fall back to a
   Core-internal helper in `config.ts` — still not handler-side file writes.)
4. **Seed-on-first-use:** `GET /aesir/providers` synthesizes `meta_ember`
   (`persisted:false`, §3.3.2) until `POST /aesir/config` persists §2.5. No migration,
   no plugin needed (Option A, §2.2).
5. **App:** prepend `"meta_ember"` in `order.ts:3-14`; optional `muse → meta` maker
   (`presets.ts:227-242`); build switcher per §3.8 as a machine-module pair.
6. **(Optional)** one-line env alignment in `packages/ai/src/providers/meta.ts:73` (§2.3).
7. **Tests** per §7 before calling the preset done.

## 7. Acceptance tests (must all pass)

**Unit — normalization (§4.3):** every row of the §4.3 table; error cases (empty model,
`a/b#c#d`, unknown provider, unavailable variant) assert structured errors naming the
serving providers. Model-only `muse-ember-1.1` resolves to `meta_ember` even when
`opencode`/`opencode-go`/`openrouter` free twins are in the catalog fixture.

**Unit — handler merge/redaction (§3.3–3.4, §3.7):** curated order preserved;
`meta_ember` row has `promotion:null`, `restrictions:[]`, correct `base_url`/`env_vars`;
no response body (success or error) contains a stored key substring; config-sourced
`settings.apiKey` surfaces only as `has_api_key:true`.

**Integration — config round-trip (§3.5):** `POST /aesir/config` with §2.5 writes a
parseable global config; after reload, `Provider.Service.get("meta_ember")` exists with
`activation:"enabled"`, package `@opencode/ai/providers/meta/chat`,
`settings.baseURL === "https://api.meta.ai/v1"`, and
`Model.Service.get("meta_ember","muse-ember-1.1")` has wire `modelID "muse-ember-1.1"`.
Saving a key lands a `credential` row with `integration_id "meta_ember"` and **no key
material in the config file**. Re-posting the same config is idempotent.

**Integration — runtime (§1.6, §4.2):** with a fixture credential, `ModelResolver`
builds a language model whose API baseURL is `https://api.meta.ai/v1`, provider reports
`meta`, durable ref is `{meta_ember, muse-ember-1.1}`; `POST /api/session` with that Ref
then `POST …/model` switching to `google/…` then back succeeds; prompt endpoint payload
contains no model field (contract test against `PromptInput`). Repeat with
`OPENCODE_DISABLE_FREE_MODELS=1`: `meta_ember` model still available, free
`opencode` models gone (§2.4.2).

**Connection test (§3.6):** against a local fixture HTTP server — `models` probe 200,
401 → `auth_failed`, chat probe fallback when `/models` 404s, timeout → `network_error`;
assert the ephemeral request key is not persisted anywhere (no credential row created).

**UI (§3.8):** chip order = curated order; selecting Meta Ember pre-key stages the
selection without substituting a free model; custom URL + custom model round-trips
through `/aesir/config` and appears in the dropdown; no upsell/warning component
renders for `meta_ember` in any state (key missing, key invalid, test failed).

**Existing suites to re-run:** `packages/ai` provider tests for `meta`
(cassette replay, per `packages/ai/AGENTS.md` Tests section),
`packages/core/test/model-resolver.test.ts`, `packages/core/test/plugin/models-dev.test.ts`,
`packages/app/src/providers/models/presets.test.ts` + `models.test.ts`.

## 8. Risks & open questions

1. **Chat vs Responses for Meta.** Catalog recommends `responses`; §2.5 chooses `chat`
   per the task's "OpenAI-compatible" requirement. If Meta's chat endpoint drops
   tool/streaming fidelity for Ember, flip `package` to
   `@opencode/ai/providers/meta/responses` — one config value, models unchanged.
2. **Env naming (§2.3).** Until the optional one-line AI-package fix lands, rely on the
   preset's dual `env` list; document `META_MODEL_API_KEY` (catalog) vs `META_API_KEY`
   (package) in the key-field help text.
3. **Config-write ownership.** Extending `Config.Patch` touches a shared contract
   (`packages/schema`); reviewers may prefer Option B (§2.2) to avoid it. Either way,
   handler-side raw file writes are prohibited (§3.5).
4. **`opencode-go` integration wiring** is Console-driven (remote config in
   `packages/core/src/plugin/provider/opencode.ts:230-259ff`); Aesir must treat
   `opencode-go` as a normal curated row (key = `OPENCODE_API_KEY`) and not depend on
   Console sign-in state for its visibility.
5. **Location scoping of custom providers.** §3 writes go to the *global* config file
   regardless of `?directory=` (definitions are per-user, §1.8). If a future requirement
   wants per-project customs, that is a deliberate scope change to §3.5, not a default.

---

## Appendix A — Curated provider rows (defaults; models always live-merged, §3.3)

| Order | `provider_id` | Name | Package (catalog/Aesir) | Base URL fallback | Env vars | Auth header | Default-model rule |
|---|---|---|---|---|---|---|---|
| 1 | `meta_ember` | Meta AI — Ember 1.1 | `@opencode/ai/providers/meta/chat` | `https://api.meta.ai/v1` | `META_API_KEY`, `META_MODEL_API_KEY` | Bearer | **pin `muse-ember-1.1`** |
| 2 | `google` | Gemini (Google) | catalog (`@opencode/ai/providers/google…`) | `Gemini.DEFAULT_BASE_URL` | `GOOGLE_GENERATIVE_AI_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_API_KEY` | `x-goog-api-key` | first live |
| 3 | `anthropic` | Anthropic | `@opencode/ai/providers/anthropic` | catalog | `ANTHROPIC_API_KEY` (+ OAuth bearer opt.) | `x-api-key` | first live |
| 4 | `openrouter` | OpenRouter | `@opencode/ai/providers/openrouter` | `https://openrouter.ai/api/v1` | `OPENROUTER_API_KEY` | Bearer | first live |
| 5 | `opencode-go` | OpenCode Go | catalog (per-model) | `https://opencode.ai/inference/go/…` | `OPENCODE_API_KEY` | Bearer | first live |
| 6 | `openai` | OpenAI | `@opencode/ai/providers/openai` | `https://api.openai.com/v1` | `OPENAI_API_KEY` | Bearer | first live |
| 7 | `deepseek` | DeepSeek | `@opencode/ai/providers/deepseek` | `https://api.deepseek.com/v1` (pkg) / catalog URL wins live | `DEEPSEEK_API_KEY` | Bearer | first live |
| 8 | `custom` | Custom (OpenAI-compatible) | `@opencode/ai/providers/openai-compatible` | user-entered, required | user-entered (optional) | Bearer | user-entered model |

Sources: AI-package rows §1.2; catalog rows §1.3. `opencode` (pay-as-you-go) remains
available via native UI/API and appears in Aesir's non-curated tail (§3.3 step 3).

## Appendix B — `/aesir/providers/test` auth-header quick reference

| Provider | Models probe | Chat probe |
|---|---|---|
| `meta_ember`, `openai`, `openrouter`, `deepseek`, `custom`, `opencode-go` | `GET {base}/models`, `Authorization: Bearer …` | `POST {base}/chat/completions` Bearer |
| `anthropic` | `GET {base}/models`, `x-api-key: …` (+ `anthropic-version` per Messages API) | via resolver/native package |
| `google` | `GET {base}/models`, `x-goog-api-key: …` | via resolver/native package |
