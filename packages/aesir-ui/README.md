# Project Aesir — Contributor UI (`packages/aesir-ui/`)

A friendly, SETI@home-style, one-button helper for non-programmers. Vanilla ES modules —
**zero build step, zero framework dependencies** — so the local server can serve these
files directly (or embed them cleanly). Visual language matches
`aesir-assets/aesir.css`: dark fantasy slate + warm gold, glow accents, pill badges.

## Files

| File | Purpose |
|---|---|
| `index.html` | Single page: community progress, 3 setup cards, Start/Stop, impact tiles, live graph, activity feed, Technical Log drawer. |
| `styles.css` | Scoped design system (same tokens as `aesir-assets/aesir.css`). |
| `graph.js` | `createProgressGraph(canvas)` — Canvas 2D live graph of bytes matched (gold) & functions matched (emerald) over session time. Plus a teal live-activity heartbeat that breathes while helpers run (even before the first match), check pulses, and a reassuring overlay while bytes = 0. HiDPI-aware, responsive resize (window + `ResizeObserver`), reduced-motion aware, ring-buffered series. Also exports `formatBytes`. |
| `app.js` | All page logic: REST calls, SSE subscription with auto-reconnect, provider switching, pairing, setup, start/stop. |

## Experience contract (strict SETI@home mode)

- **One prominent button:** `▶ Start Helping` / `■ Stop Helping`, with the
  **Helpers (1–12)** selector right beside it ("Parallel helpers (1–12, up to your
  account tier cap)") — so nobody has to dig into a collapsed drawer to discover
  they can run more than one helper. Both inputs share one synced `workerCount`
  value (persisted via `POST /aesir/config {workers}`) and are disabled while
  running. Everything else is setup.
- **Loud fatal error banner:** a pool-wide SSE `error` (e.g. `401 invalid_api_key`
  / `provider.auth`) or `pool.fatal` in a status/snapshot immediately shows a
  high-contrast red, dismissible banner inside the Start Helping card (above the
  graph) explaining why helpers stopped. It clears automatically when the user
  presses Start Helping or Test Connection succeeds; dismissing it hides only
  that exact message (the Technical Log keeps the detail, and a new fatal still
  breaks through).
- **3 clean setup cards, in order:**
  1. **GoG NWN2 1.23 folder** — auto-detected status badge + verified-files count,
     Browse (native picker), manual path + Verify, "Find it for me" auto-detect.
  2. **Local Compiler & Checker Kit** — readiness badge + progress bar +
     **Set Up Automatically**.
  3. **Connect & Pick AI Provider** — GitHub device-code pairing ("Connect with
     GitHub" → shows user code + approval link that opens in the system browser),
     provider dropdown, model selector + custom-model input, masked API-key field
     with a `Saved ✓` badge (the raw key is **never echoed back**), Test Connection,
     optional Custom Base URL (only for the custom provider), and a session-limits
     drawer (max API calls, max matches). The **Helpers (1–12)** count lives next
     to **Start Helping** (see below), not inside this collapsed drawer.
- **Neutral provider default:** no provider is pre-selected for fresh users —
  the dropdown starts on a "Choose an AI provider…" placeholder and the user
  picks freely (OpenRouter, OpenCode Go, Google Gemini, Anthropic Claude,
  OpenAI, DeepSeek, Meta AI Ember, Custom OpenAI-compatible). Meta AI Ember 1.1
  (with a helpful link to [dev.meta.ai](https://dev.meta.ai) when selected) has
  **zero restrictions** in this UI — no promo cutoff countdown, no auto-stop
  warning, no nag modal, no upsell. Users can switch freely between providers
  with remembered per-provider keys and models. The provider list is rendered
  from `GET /aesir/providers` in that neutral order; a built-in fallback list
  with the same order — and the same registry ids (`gemini`, `opencode_go`, …) — is
  used only if the server hasn't answered yet.
- **Live session impact tiles:** Functions Matched, Bytes Matched, Near-Miss Assists,
  Active Helpers — driven by SSE `snapshot`/`match`/`assist` events and the community
  progress endpoint.
- **Live graph + friendly activity feed + collapsible Technical Log drawer**
  (detailed events for troubleshooting; server strings are rendered via `textContent`
  and key-shaped values are scrubbed before display).

## Endpoints used

Local server (`/aesir/*`), per specs `02_providers_spec.md` §3,
`03_hybrid_loop_spec.md` §6 (REST + SSE contract), and `04_launcher_ci_spec.md`
§2.9–2.12 (launcher auth, external links, native folder picker):

| Method & path | Used for |
|---|---|
| `GET /aesir/status` | Initial snapshot: setup badges, pairing, account, pool counters. |
| `GET /aesir/progress` → fallback `GET /api/v1/progress` | Global community progress bar + Active Helpers tile. |
| `POST /aesir/setup/auto-detect` | Find the GoG NWN2 1.23 folder automatically. |
| `POST /aesir/setup/browse-game` `{folder}` | Server-side folder verification (result rendered verbatim). |
| `POST /aesir/setup/run` `{game_dir?}` (fallback `POST /aesir/setup`) | One-click kit + toolchain setup; progress via SSE `setup_progress`. |
| `POST /aesir/setup/pair/start` / `…/pair/cancel` | GitHub device-code pairing (`user_code`, approval URL). |
| `POST /aesir/setup/key` `{api_key}` | Manual Aesir-key fallback (validated + stored server-side). |
| `POST /aesir/pick-folder` | Folder-picker fallback when not inside the launcher. |
| `GET /aesir/providers` | Curated, ordered providers with live models + `selected`. |
| `POST /aesir/providers/models` `{provider_id, api_key?}` | **↻ Refresh**: live → remote catalog → built-in model discovery (typed-but-unsaved key is ephemeral). |
| `GET /aesir/config` | Redacted effective config (`has_api_key` only — never key values). |
| `POST /aesir/config` | Persist default model / provider definition / key (write-only). |
| `POST /aesir/providers/test` | Cheap `models` probe (typed key is ephemeral here). |
| `POST /aesir/worker/start` / `POST /aesir/worker/stop` | Start/Stop Helping. |
| `GET /aesir/events` | SSE stream with auto-reconnect (backoff) + `snapshot` resync. |

Fallback chains (only on 404) keep the UI working across server builds; the primary
path is always the first one listed.

### SSE events handled

`setup_progress`, `setup_done`, `pair_code`, `pair_done`, `status`, `info`, `tech`,
`error`, `progress`, `match`, `assist`, `account`, `snapshot`, `quip` — routed by `kind`
(named SSE events and plain `message` events both work; duplicate `id`s are ignored).
Token-meter fields (`total_tokens`, `tokens_input`, `tokens_output`,
`tokens_reasoning`, `tokens_per_sec`) and `latest_quip` are ingested from
`status.pool`, SSE `snapshot` (pool), and SSE `progress`/`quip` events alike.

### Launcher integration (WebView2)

- **Folder picker:** when `window.ipc` exists, Browse calls
  `window.ipc.postMessage("pick-folder")` (the JSON form is offered next if
  unanswered) and the launcher replies via
  `window.__aesirFolderPicked(id, path)` — registered in `app.js`. Outside the
  launcher it falls back to `POST /aesir/pick-folder`, then to the manual path field.
- **External links:** all use `target="_blank" rel="noopener"` so the launcher hands
  them to the system browser (GitHub approval, dev.meta.ai, community account).
- Auth is handled by the launcher's origin-locked header injection / bootstrap cookie
  (spec 04 §2.9) — this UI sends no credentials of its own.

## Privacy notes

- GoG binaries are verified **locally**; only the folder path is sent to the local
  server for verification. Provider/company keys live in the server credential store;
  this UI never displays a saved key, never logs one (responses are scrubbed), and
  clears key fields immediately after saving. The connection-test key is ephemeral
  (tested, not persisted by the test endpoint).

## Verify

```bash
node --check packages/aesir-ui/app.js && node --check packages/aesir-ui/graph.js
```
