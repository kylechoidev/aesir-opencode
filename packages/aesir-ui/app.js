/* ==========================================================================
   Project Aesir — Contributor UI logic (packages/aesir-ui/app.js)
   Vanilla ES module, zero build step, zero framework dependencies.
   The server serves this file (and graph.js / styles.css) directly.

   Strict SETI@home mode: friendly, clean, one Start/Stop button for
   non-programmers. NO provider is pre-selected by default: fresh users
   see a "Choose an AI provider…" placeholder and pick freely (Meta AI
   Ember stays in the neutral list with zero restrictions, just not
   promoted). Per-provider keys & models are remembered independently —
   completely free, simple, and welcoming for everyone.

   Endpoints (specs 02 §3, 03 §6, 04 §2.9–2.12):
     GET  /aesir/status            snapshot (setup / pairing / account / pool)
     GET  /aesir/progress          community progress (fallback: /api/v1/progress)
     POST /aesir/setup/auto-detect find the GoG NWN2 1.23 folder
     POST /aesir/setup/browse-game verify a folder server-side
     POST /aesir/setup/run         one-click kit + toolchain (fallback: /aesir/setup)
     POST /aesir/setup/pair/start  GitHub device-code pairing
     POST /aesir/setup/pair/cancel cancel pairing
     POST /aesir/setup/key         manual Aesir key fallback
     POST /aesir/pick-folder       folder picker fallback (plain browser)
     GET  /aesir/providers         curated providers + live models
     GET|POST /aesir/config        selection, provider defs, keys (write-only)
     POST /aesir/providers/test    cheap connection probe (+ live models)
     POST /aesir/providers/models  live model discovery (Tier 2)
     POST /aesir/worker/start      Start Helping
     POST /aesir/worker/stop       Stop Helping
     GET  /aesir/events            SSE stream (auto-reconnect)
   Keys are write-only here: typed keys are sent once, never echoed back,
   never logged, and the field is cleared immediately after saving.
   ========================================================================== */

import { createProgressGraph, formatBytes } from "./graph.js";

const $ = (id) => document.getElementById(id);

/* ------------------------------------------------------------------ utils */

const intFmt = new Intl.NumberFormat();
const fmtInt = (n) => intFmt.format(Math.max(0, Math.round(Number(n) || 0)));

/**
 * Redact anything key-shaped before it reaches the screen or log.
 * Mirrors the server-side shared pattern set (SECRET-01): `LLM_`, `oc_sk_`,
 * `sk-ant-`, `sk-or-v1-`, `sk-`, `AIza`, `ak_`, `Bearer …`, `token=` /
 * `x-aesir-token:` values, and URL userinfo.
 */
export function scrub(text) {
  return String(text ?? "")
    .replace(/Bearer\s+[A-Za-z0-9._\-~+/=]{4,}/gi, "Bearer …")
    .replace(/([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^\s/@:]+(?::[^\s/@]*)?@/g, "$1…@")
    .replace(/LLM_[A-Za-z0-9_\-]{4,}/g, "…")
    .replace(/oc_sk_[A-Za-z0-9_\-]{4,}/g, "…")
    .replace(/sk-ant-[A-Za-z0-9_\-]{4,}/g, "…")
    .replace(/sk-or-v1-[A-Za-z0-9_\-]{4,}/g, "…")
    .replace(/AIza[A-Za-z0-9_\-]{4,}/g, "…")
    .replace(/\bak_[A-Za-z0-9_\-]{4,}/g, "ak_…")
    .replace(/\bgh[pousr]_[A-Za-z0-9]{8,}/g, "…")
    .replace(/sk-[A-Za-z0-9_\-]{4,}/g, "sk-…")
    .replace(
      /(api[_-]?key|apikey|auth[_-]?token|access[_-]?token|x-api-key|x-goog-api-key|token|x-aesir-token|x-aesir-launcher-token)\s*[:=]\s*("[^"]*"|'[^']*'|[^\s,;]+)/gi,
      "$1=…",
    )
    .replace(/(authorization\s*[:=]\s*)\S+/gi, "$1…");
}

function clock(ts) {
  // SSE ts may be seconds or ms; normalise into a sane Date.
  const t = typeof ts === "number" && Number.isFinite(ts) ? ts : Date.now();
  const ms = t > 1e12 ? t : t * 1000;
  return new Date(ms > 0 && ms < 8.64e12 ? ms : Date.now()).toLocaleTimeString([], { hour12: false });
}

/** Unwrap {data:{…}} / {result:{…}} envelopes; pass anything else through. */
function unwrap(payload) {
  if (payload && typeof payload === "object") {
    if (payload.data && typeof payload.data === "object") return payload.data;
    if (payload.result && typeof payload.result === "object") return payload.result;
  }
  return payload ?? {};
}

function pick(obj, names) {
  for (const n of names) {
    if (obj && obj[n] !== undefined && obj[n] !== null && obj[n] !== "") return obj[n];
  }
  return undefined;
}

class ApiError extends Error {
  constructor(message, status, code) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

/**
 * Small JSON fetch with timeout. Throws ApiError with the server's friendly
 * message ({error:{code,message}} or {message}) when available.
 */
async function api(path, { method = "GET", body, timeoutMs = 30000, cache } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res;
  try {
    // F-01: the initial authorized navigation mints an HttpOnly session
    // cookie (see router.ts), so same-origin fetch authenticates via the
    // cookie alone; `credentials: "same-origin"` makes that explicit and
    // works even where WebView2 header injection is unavailable. The
    // launcher deliberately never exposes the token to page script.
    res = await fetch(path, {
      method,
      signal: ctrl.signal,
      credentials: "same-origin",
      ...(cache ? { cache } : {}),
      headers: {
        Accept: "application/json",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    clearTimeout(timer);
    throw new ApiError(
      e && e.name === "AbortError" ? "That took too long — please try again." : "Couldn't reach the local helper — is Project Aesir running?",
      0,
      e && e.name === "AbortError" ? "timeout" : "network_error",
    );
  }
  clearTimeout(timer);

  const text = await res.text().catch(() => "");
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }

  if (!res.ok) {
    const errObj = json && typeof json === "object" ? (json.error ?? json) : null;
    const message = scrub(
      (errObj && (errObj.message || errObj.error)) ||
      json?.message ||
      `Request failed (${res.status})`,
    );
    const code = (errObj && (errObj.code || errObj.error_code)) || "";
    throw new ApiError(message, res.status, code);
  }
  return json;
}

/** Try paths in order; only a 404 falls through to the next candidate. */
async function apiAny(paths, opts) {
  let lastErr;
  for (const p of paths) {
    try {
      return await api(p, opts);
    } catch (e) {
      lastErr = e;
      if (!(e instanceof ApiError) || e.status !== 404) throw e;
    }
  }
  throw lastErr;
}

/* --------------------------------------------------------------- DOM refs */

const els = {
  sseStatus: $("sse-status"),
  communityPct: $("community-pct"),
  communityBar: $("community-bar"),
  communityFill: $("community-fill"),
  communityDetail: $("community-detail"),
  communityHelpers: $("community-helpers"),
  progressUpdated: $("progress-updated"),

  gameBadge: $("game-badge"),
  gamePath: $("game-path"),
  browseGame: $("browse-game"),
  verifyGame: $("verify-game"),
  autodetectGame: $("autodetect-game"),
  gameDetail: $("game-detail"),
  gameMsg: $("game-msg"),

  kitBadge: $("kit-badge"),
  kitPct: $("kit-pct"),
  kitBar: $("kit-bar"),
  kitFill: $("kit-fill"),
  kitMsg: $("kit-msg"),
  setupKit: $("setup-kit"),
  manualInstallersDetails: $("manual-installers-details"),
  downloadsDirPath: $("downloads-dir-path"),
  copyDownloadsPath: $("copy-downloads-path"),
  installerList: $("installer-list"),
  importInstallerFile: $("import-installer-file"),
  importInstallerTarget: $("import-installer-target"),
  importInstallerFileBtn: $("import-installer-file-btn"),
  importInstallerPath: $("import-installer-path"),
  importInstallerPathBtn: $("import-installer-path-btn"),
  importInstallerMsg: $("import-installer-msg"),

  pairBadge: $("pair-badge"),
  pairStart: $("pair-start"),
  pairBox: $("pair-box"),
  pairCode: $("pair-code"),
  pairLink: $("pair-link"),
  pairCancel: $("pair-cancel"),
  pairMsg: $("pair-msg"),
  aesirKey: $("aesir-key"),
  saveAesirKey: $("save-aesir-key"),

  providerSelect: $("provider-select"),
  providerGuide: $("provider-guide"),
  providerHelp: $("provider-help"),
  modelSelect: $("model-select"),
  btnRefreshModels: $("btn-refresh-models"),
  modelHint: $("model-hint"),
  modelCustom: $("model-custom"),
  customBaseRow: $("custom-base-row"),
  customBaseUrl: $("custom-base-url"),
  apiKey: $("api-key"),
  keySavedBadge: $("key-saved-badge"),
  saveKey: $("save-key"),
  testProvider: $("test-provider"),
  providerMsg: $("provider-msg"),

  // Promoted Helpers (1–12) selector in the Start Helping bar is the visible
  // control; workerCount (hidden, inside the drawer) is the canonical mirror.
  // Both stay synced via syncWorkerCountInputs() — one workerCount value.
  helpersCount: $("helpers-count"),
  helpersHint: $("helpers-hint"),
  workerCount: $("worker-count"),
  capApiCalls: $("cap-api-calls"),
  capMatches: $("cap-matches"),

  // Loud fatal error banner inside the Start Helping card (above the graph).
  fatalBanner: $("fatal-banner"),
  fatalTitle: $("fatal-title"),
  fatalMessage: $("fatal-message"),
  fatalHint: $("fatal-hint"),
  fatalDismiss: $("fatal-dismiss"),

  startStop: $("start-stop"),
  poolBadge: $("pool-badge"),
  startHint: $("start-hint"),
  liveStatus: $("live-status"),
  liveStatusText: $("live-status-text"),
  liveElapsed: $("live-elapsed"),
  graphLiveStatus: $("graph-live-status"),
  graphLiveText: $("graph-live-text"),
  graphLiveElapsed: $("graph-live-elapsed"),
  helperCards: $("helper-cards"),
  helperEmpty: $("helper-empty"),

  tokenMeter: $("token-meter"),
  tokenTotal: $("token-total"),
  tokenBreakdown: $("token-breakdown"),
  tokenSpeed: $("token-speed"),
  tokenPhaseNote: $("token-phase-note"),
  tokenGaugeTrack: $("token-gauge-track"),
  tokenGaugeFill: $("token-gauge-fill"),
  tokenCommentary: $("token-commentary"),
  quipBubble: $("quip-bubble"),
  quipModel: $("quip-model"),
  quipText: $("quip-text"),

  tileFunctions: $("tile-functions"),
  tileFunctionsSub: $("tile-functions-sub"),
  tileBytes: $("tile-bytes"),
  tileBytesSub: $("tile-bytes-sub"),
  tileAssists: $("tile-assists"),
  tileAssistsSub: $("tile-assists-sub"),
  tileHelpers: $("tile-helpers"),
  accountRecordBar: $("account-record-bar"),
  accountRecordSummary: $("account-record-summary"),

  graphCanvas: $("progress-graph"),
  activityFeed: $("activity-feed"),
  techDrawer: $("tech-drawer"),
  techLog: $("tech-log"),
  clearTech: $("clear-tech"),
};

let graph = null;

/* ------------------------------------------------------------------ state */

const state = globalThis.__aesirTokenMeterState || {
  providers: [],               // normalised rows from /aesir/providers
  running: false,
  phase: "idle",               // running | pausing | paused | idle
  counters: { matches: 0, bytes: 0, assists: 0 },
  helpers: null,               // community active helpers (from progress)
  serverHelpers: null,         // server_active_helpers (null = server omitted it)
  localHelpers: 0,             // local_active_helpers (this device's running workers)
  progressUpdatedAt: 0,        // wall-clock of the last successful /aesir/progress load
  progressTimer: null,         // single 15s/30s community-progress polling timer
  progressDebounce: null,      // debounced loadProgress() after a match event
  gameFolder: "",              // last verified folder (if any)
  gameOk: false,
  account: null,               // last sanitized coordinator account snapshot
  accountSig: "",
  stopReason: "",              // non-fatal pause/stop reason (e.g. session cap hit)
  setupPoll: null,
  seenEvents: new Set(),       // SSE id dedupe
  applyingRemote: false,       // guards persist-on-change loops
  persistTimer: 0,
  lastFeedMsg: "",
  lastFeedAt: 0,
  pendingStart: false,
  // Live UI state (status pill, helper cards, graph activity series).
  sessionAccumMs: 0,           // elapsed banked from earlier run segments
  sessionStartAt: 0,           // wall-clock start of the current run segment
  workerSlots: [],             // normalised per-helper cards (position = helper #)
  workersKnown: false,         // true once a real pool.workers snapshot landed
  helperSig: "",               // signature to skip needless card re-renders
  checksTotal: 0,              // pool attempts (compiler checks) this session
  apiCallsTotal: 0,            // pool api_calls this session
  stepsTotal: 0,               // extra activity steps reported by progress events
  // Token meter: session totals, live velocity, decay + quip bubble state.
  tokensTotal: 0,
  tokensInput: 0,
  tokensOutput: 0,
  tokensReasoning: 0,
  tokensRate: 0,               // last server-reported tok/s (decays locally)
  tokensLastAt: 0,             // wall-clock of the last token update
  tokensLastSeenTotal: 0,      // last total_tokens seen (activity detection)
  tokenPhase: "",              // latest server phase hint (claiming/thinking/…)
  tokenMeterSig: "",           // last rendered meter signature (skip no-ops)
  matchFlashUntil: 0,          // "100% BYTE MATCH!" commentary grace window
  assistFlashUntil: 0,         // "So close! … assist …" commentary grace window
  lastMatchCount: 0,
  lastAssistCount: 0,
  quip: null,                  // { text, model, at } latest AI quip
  quipUntil: 0,                // bubble stays prominent until this timestamp
  quipSig: "",                 // last rendered quip signature
  quipTimer: 0,
  fatalText: "",               // message currently in the fatal banner (if any)
  fatalDismissedText: "",      // message the user dismissed (don't resurrect it)
};
try { globalThis.__aesirTokenMeterState = state; } catch { /* non-fatal */ }

/* ------------------------------------------------------------- tiny views */

function setPill(el, text, kind = "") {
  if (!el) return;
  el.textContent = text;
  el.className = `pill${kind ? ` pill-${kind}` : ""}`;
}

function setMsg(el, text, kind = "") {
  if (!el) return;
  el.textContent = text ? scrub(text) : "";
  el.className = `small msg${kind ? ` ${kind}` : ""}`;
}

function setBar(barEl, fillEl, pct) {
  const p = Math.max(0, Math.min(100, Number(pct) || 0));
  if (fillEl) fillEl.style.width = `${p}%`;
  if (barEl) barEl.setAttribute("aria-valuenow", String(Math.round(p)));
}

function logTech(kind, message) {
  if (!els.techLog) return;
  const li = document.createElement("li");
  if (kind === "error") li.className = "t-error";
  const t = document.createElement("span");
  t.className = "t-time";
  t.textContent = `${clock(Date.now())} `;
  const k = document.createElement("span");
  k.className = "t-kind";
  k.textContent = `[${kind}] `;
  li.append(t, k, document.createTextNode(scrub(message)));
  els.techLog.appendChild(li);
  while (els.techLog.children.length > 200) els.techLog.firstElementChild.remove();
  if (els.techDrawer && els.techDrawer.open) els.techLog.scrollTop = els.techLog.scrollHeight;
}

/** Friendly live feed (newest first). Server strings go through textContent. */
function addActivity(message, kind = "") {
  if (!els.activityFeed) return;
  const text = scrub(message).trim();
  if (!text) return;
  const now = Date.now();
  if (text === state.lastFeedMsg && now - state.lastFeedAt < 2500) return;
  state.lastFeedMsg = text;
  state.lastFeedAt = now;

  const empty = els.activityFeed.querySelector(".activity-empty");
  if (empty) empty.remove();

  const li = document.createElement("li");
  if (kind) li.className = `kind-${kind}`;
  const icon = document.createElement("span");
  icon.className = "act-icon";
  icon.setAttribute("aria-hidden", "true");
  icon.textContent =
    kind === "match" ? "✓" :
    kind === "assist" ? "◆" :
    kind === "error" ? "✕" :
    kind === "quip" ? "💬" :
    kind === "check" ? "●" :
    kind === "progress" ? "●" : "ℹ";
  const body = document.createElement("span");
  body.className = "act-text";
  body.textContent = text;
  const when = document.createElement("span");
  when.className = "when";
  when.textContent = clock(now);
  li.append(icon, body, when);
  els.activityFeed.prepend(li);
  // Always-visible compact feed: keep only the latest 8 lines on screen
  // (the raw Technical Log below keeps the full history for debugging).
  while (els.activityFeed.children.length > 8) els.activityFeed.lastElementChild.remove();
}

/* --------------------------------------------------- fatal error banner */

/**
 * Show the loud, dismissible banner when the pool dies from a fatal auth /
 * provider error (SSE `error` event, or `pool.fatal` in status/snapshot).
 * Rendered via textContent only, and scrubbed like every other server string.
 */
function showFatalBanner(message, { title = "Helpers stopped — action needed" } = {}) {
  const text = scrub(String(message ?? "")).trim();
  if (!text || !els.fatalBanner) return;
  // Don't resurrect the exact error the user just dismissed (snapshots repeat
  // pool.fatal); a NEW fatal message still breaks through immediately.
  if (text === state.fatalDismissedText && els.fatalBanner.hidden) return;
  state.fatalText = text;
  state.fatalDismissedText = "";
  if (els.fatalTitle) els.fatalTitle.textContent = title;
  if (els.fatalMessage) els.fatalMessage.textContent = text;
  // Auth-flavoured failures get the key-specific recovery hint; anything else
  // keeps the generic one already in the markup.
  // Auth-flavoured failures get the key-specific recovery hint; use word boundary
  // on 401 so NWN2 function addresses like 0x00401230 never false-match.
  const isAuth = /\b401\b|invalid_api_key|provider\.auth|unauthori[sz]ed|auth failed|rejected your api key/i.test(text);
  if (els.fatalHint) {
    els.fatalHint.textContent = isAuth
      ? "Your API key was rejected — re-check the key and provider above, press Test Connection, then Start Helping again."
      : "Helpers have stopped. Check the setup above, then press Start Helping again.";
  }
  els.fatalBanner.hidden = false;
  els.fatalBanner.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
  logTech("error", `Fatal error banner: ${text}`);
}

function hideFatalBanner() {
  if (state.fatalText) state.fatalDismissedText = state.fatalText;
  state.fatalText = "";
  if (els.fatalBanner) els.fatalBanner.hidden = true;
}

/** True when an SSE error event is pool-wide/fatal rather than per-worker noise. */
function isFatalErrorEvent(ev, message) {
  if (ev?.fatal === true) return true;
  if (typeof ev?.worker === "number") return false;
  const blob = `${message} ${String(ev?.code ?? "")} ${String(ev?.error_code ?? "")}`;
  if (/\b401\b|invalid_api_key|provider\.auth|unauthori[sz]ed|auth failed|rejected your api key|account_paused|agent_model|coordinator auth failed/i.test(blob)) {
    return true;
  }
  return false;
}

/** Local running helper count this device is responsible for (never 0-fakes). */
function localRunningCount() {
  if (state.running) {
    return Math.max(state.workerSlots.length || 0, readWorkerCount() || 0, 1);
  }
  return Math.max(0, Math.round(Number(state.localHelpers) || 0));
}

/**
 * ACTIVE HELPERS tile value. `state.helpers` is the server's max(community,
 * local) aggregate when it answers; while we're running we never show less
 * than our own local worker count, and before any progress has loaded we
 * keep "—" rather than faking a "0".
 */
function displayedHelpers() {
  const server = typeof state.helpers === "number" && Number.isFinite(state.helpers)
    ? Math.max(0, Math.round(state.helpers))
    : null;
  const local = localRunningCount();
  if (server === null) return state.running ? local : null;
  return Math.max(server, local);
}

function updateTiles() {
  if (els.tileFunctions) els.tileFunctions.textContent = fmtInt(state.counters.matches);
  if (els.tileBytes) els.tileBytes.textContent = formatBytes(state.counters.bytes);
  if (els.tileAssists) els.tileAssists.textContent = fmtInt(state.counters.assists);
  const acct = state.account && typeof state.account === "object" ? state.account : null;
  if (els.tileFunctionsSub) {
    const allFuncs = acct && typeof acct.verified_7d === "number" && Number.isFinite(acct.verified_7d)
      ? Math.max(0, Math.round(acct.verified_7d))
      : null;
    els.tileFunctionsSub.textContent = allFuncs !== null
      ? `this session · ${fmtInt(allFuncs)} all-time on server`
      : "byte-perfect this session";
  }
  if (els.tileBytesSub) {
    const allBytes = acct && typeof acct.verified_bytes === "number" && Number.isFinite(acct.verified_bytes)
      ? Math.max(0, Math.round(acct.verified_bytes))
      : null;
    els.tileBytesSub.textContent = allBytes !== null
      ? `this session · ${formatBytes(allBytes)} all-time on server`
      : "of original code recovered";
  }
  if (els.tileAssistsSub) {
    const allCo = acct && typeof acct.co_credited === "number" && Number.isFinite(acct.co_credited)
      ? Math.max(0, Math.round(acct.co_credited))
      : null;
    els.tileAssistsSub.textContent = allCo !== null
      ? `this session · ${fmtInt(allCo)} co-credits all-time`
      : "close drafts shared to help others";
  }
  if (els.tileHelpers) {
    const shown = displayedHelpers();
    els.tileHelpers.textContent = shown === null ? "—" : fmtInt(shown);
    els.tileHelpers.title = "Active helper workers across the community (15-min window) + your local running helpers";
  }
  updateProgressFreshness();
  updateLiveStatus();
}

function updateHelpersHint() {
  if (!els.helpersHint) return;
  const acct = state.account && typeof state.account === "object" ? state.account : null;
  const maxClaims = acct && typeof acct.max_claims === "number" && Number.isFinite(acct.max_claims) && acct.max_claims > 0
    ? Math.round(acct.max_claims)
    : null;
  const tier = acct && acct.tier ? String(acct.tier) : "";
  const chosen = readWorkerCount();
  if (maxClaims !== null) {
    const tierLabel = tier ? ` (${tier} tier)` : "";
    if (chosen > maxClaims) {
      els.helpersHint.textContent = `Up to ${maxClaims} active at once${tierLabel} — extra helpers will wait for slots`;
    } else {
      els.helpersHint.textContent = `Parallel helpers (1–12; your account${tierLabel} allows up to ${maxClaims} active claims)`;
    }
  } else {
    els.helpersHint.textContent = "Parallel helpers (1–12, up to your account tier cap)";
  }
}

function pushGraph() {
  if (!graph) return;
  try {
    graph.push({
      bytes: state.counters.bytes,
      functions: state.counters.matches,
      activity: currentActivity(),
      checks: state.checksTotal,
      api_calls: state.apiCallsTotal,
      steps: state.stepsTotal,
      running: state.running,
    });
  } catch {
    /* graph is decorative — never break the app */
  }
}

/* ---------------------------------------------------------- live helpers UI */

/** Elapsed as 02:14 (or 1:02:14 past an hour). */
function fmtElapsed(ms) {
  const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(sec).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function sessionElapsedMs() {
  return state.sessionAccumMs + (state.sessionStartAt ? Date.now() - state.sessionStartAt : 0);
}

function currentActivity() {
  return (state.checksTotal || 0) + (state.apiCallsTotal || 0) + (state.stepsTotal || 0);
}

/** best_pct may arrive as 0–1 or 0–100 depending on the hop; show a percent. */
function fmtPct(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return null;
  const pct = n <= 1 ? n * 100 : n;
  return `${Math.round(Math.min(100, pct))}%`;
}

function emptySlot(num) {
  return {
    num,
    state: "idle",
    binary: "",
    unit: "",
    size: 0,
    fnName: "",
    checks: 0,
    bestPct: 0,
    since: Date.now(),
    action: "",
    actionKind: "",
    lastEventAt: 0,
  };
}

/** Merge a real pool.workers snapshot, preserving per-function timers. */
function mergeWorkerSlots(workers) {
  const prev = state.workerSlots;
  return workers.map((w, idx) => {
    const before = prev[idx] || emptySlot(idx + 1);
    const cur = w && w.current && typeof w.current === "object" ? w.current : null;
    const slotState = String((w && w.state) || before.state || "idle");
    const binary = cur ? String(cur.binary ?? "") : "";
    const unit = cur ? String(cur.unit ?? "") : "";
    const sameTarget = Boolean(unit) && unit === before.unit && binary === before.binary;
    if (!cur || !unit) {
      // No active claim: keep the slot shell, drop the finished target.
      const fresh = before.unit || binary ? Date.now() : before.since || Date.now();
      return {
        ...before,
        num: idx + 1,
        state: slotState,
        binary: "",
        unit: "",
        size: 0,
        fnName: "",
        checks: 0,
        bestPct: 0,
        since: fresh,
        action: slotState === "idle" && before.state === "submitting" ? "" : before.action,
        actionKind: slotState === "idle" && before.state === "submitting" ? "" : before.actionKind,
      };
    }
    return {
      ...before,
      num: idx + 1,
      state: slotState,
      binary,
      unit,
      size: Number(cur.size) || 0,
      fnName: String(cur.fn_name ?? ""),
      checks: Number(cur.attempt) || (sameTarget ? before.checks : 0),
      bestPct: Number(cur.best_pct) || (sameTarget ? before.bestPct : 0),
      since: sameTarget && before.since ? before.since : Date.now(),
      // A live SSE action ("Compiling with VC++ 2005…") beats the generic
      // state text until the target changes.
      action: (sameTarget && before.action) ? before.action : String(w.current_action ?? w.action ?? ""),
      actionKind: sameTarget ? before.actionKind : "",
    };
  });
}

function ensureWorkerSlots(count) {
  const wanted = Math.max(1, Math.round(Number(count) || 0) || state.workerSlots.length || 1);
  while (state.workerSlots.length < wanted) {
    state.workerSlots.push(emptySlot(state.workerSlots.length + 1));
  }
  state.helperSig = "";
  renderHelperCards();
}

/** Position-based slot for an SSE worker number (server indexes are 0-based). */
function slotForWorker(worker, { create = true } = {}) {
  if (typeof worker !== "number" || !Number.isFinite(worker)) return null;
  const pos = Math.trunc(worker);
  if (pos < 0) return null;
  if (pos >= state.workerSlots.length) {
    if (!create) return null;
    while (state.workerSlots.length <= pos) {
      state.workerSlots.push(emptySlot(state.workerSlots.length + 1));
    }
  }
  return state.workerSlots[pos];
}

function setSlotAction(slot, action, kind) {
  if (!slot) return;
  slot.action = scrub(action);
  slot.actionKind = kind || "";
  slot.lastEventAt = Date.now();
  state.helperSig = "";
}

function slotTargetText(slot) {
  if (slot.binary && slot.unit) {
    const size = slot.size > 0 ? ` · ${fmtInt(slot.size)} B` : "";
    const fn = slot.fnName && slot.fnName !== slot.unit ? ` (${slot.fnName})` : "";
    return `${slot.binary} ${slot.unit}${size}${fn}`;
  }
  if (slot.unit) return slot.unit;
  return "";
}

/** Phase badge + plain-English action for one helper card. */
function describeSlot(slot) {
  if (!state.running) {
    return { phase: "Paused", phaseClass: "phase-paused", action: "Paused — press Start Helping anytime" };
  }
  const target = slotTargetText(slot);
  const recent = slot.lastEventAt && Date.now() - slot.lastEventAt < 30000;
  if (slot.state === "error" || slot.state === "stopped") {
    return { phase: "Stopped", phaseClass: "phase-paused", action: slot.action || "Helper stopped — check setup or technical log" };
  }
  if (slot.actionKind === "error" && recent && slot.action) {
    return { phase: "Retrying", phaseClass: "phase-claiming", action: slot.action };
  }
  switch (slot.state) {
    case "picking":
      return { phase: "Claiming", phaseClass: "phase-claiming", action: "Searching for next open function…" };
    case "claimed":
      return {
        phase: "Claiming",
        phaseClass: "phase-claiming",
        action: slot.action || `Claimed ${target || "a function"} — AI is reading the assembly…`,
      };
    case "solving": {
      if (slot.actionKind === "compiling" && recent) {
        return { phase: "Compiling", phaseClass: "phase-compiling", action: slot.action || "Compiling with VC++ 2005 & comparing bytes…" };
      }
      if (slot.actionKind === "assist" && recent && slot.action) {
        return { phase: "Compiling", phaseClass: "phase-compiling", action: slot.action };
      }
      if (slot.checks > 0) {
        return { phase: "Compiling", phaseClass: "phase-compiling", action: "Compiling with VC++ 2005 & comparing bytes…" };
      }
      return {
        phase: "AI Thinking",
        phaseClass: "phase-thinking",
        action: slot.action || "AI is reading assembly & writing C++…",
      };
    }
    case "submitting":
      return {
        phase: "Submitting",
        phaseClass: "phase-submitting",
        action: slot.action || "100% match verified — submitting byte-perfect source ✓",
      };
    case "releasing":
      return {
        phase: "Submitting",
        phaseClass: "phase-submitting",
        action: slot.action || "Handing this function back cleanly — picking the next one…",
      };
    case "idle":
    default:
      return {
        phase: "Starting",
        phaseClass: "phase-starting",
        action: slot.action || "Starting helper — claiming your first function…",
      };
  }
}

function renderHelperCards() {
  const wrap = els.helperCards;
  if (!wrap) return;
  const slots = state.workerSlots;
  const sig = slots
    .map((s) => {
      const d = describeSlot(s);
      return [s.num, s.state, s.binary, s.unit, s.size, s.checks, s.bestPct, d.phase, d.action, state.running ? 1 : 0].join("|");
    })
    .join(";;");
  if (sig === state.helperSig && wrap.children.length > 0) return;
  state.helperSig = sig;
  wrap.replaceChildren();

  if (slots.length === 0) {
    const empty = document.createElement("div");
    empty.id = "helper-empty";
    empty.className = "helper-empty";
    empty.textContent = state.running
      ? "Helpers are starting up — your first live helper card appears in a moment…"
      : "No helpers active right now — press Start Helping above and your live helper cards appear here the instant work begins.";
    wrap.appendChild(empty);
    return;
  }

  for (const slot of slots) {
    const d = describeSlot(slot);
    const card = document.createElement("div");
    card.className = `helper-card ${state.running ? "is-active" : "is-paused"}`;
    card.dataset.helperIdx = String(slot.num - 1);

    const top = document.createElement("div");
    top.className = "helper-top";
    const dot = document.createElement("span");
    dot.className = "helper-dot";
    dot.setAttribute("aria-hidden", "true");
    const name = document.createElement("span");
    name.className = "helper-name";
    name.textContent = `Helper ${slot.num}`;
    const badge = document.createElement("span");
    badge.className = `phase-badge ${d.phaseClass}`;
    badge.textContent = d.phase;
    const timer = document.createElement("span");
    timer.className = "helper-timer mono";
    timer.dataset.since = String(slot.since || Date.now());
    timer.textContent = fmtElapsed(Date.now() - (slot.since || Date.now()));
    top.append(dot, name, badge, timer);

    const target = document.createElement("div");
    target.className = "helper-target mono";
    target.textContent = slotTargetText(slot) || (state.running ? "Searching for next open function…" : "No active function");

    const action = document.createElement("div");
    action.className = "helper-action";
    action.textContent = scrub(d.action);

    card.append(top, target, action);
    const metaParts = [];
    if (slot.checks > 0) metaParts.push(`Checks: ${fmtInt(slot.checks)}`);
    const best = fmtPct(slot.bestPct);
    if (best) metaParts.push(`Best: ${best}`);
    if (metaParts.length) {
      const meta = document.createElement("div");
      meta.className = "helper-meta mono";
      meta.textContent = metaParts.join(" · ");
      card.appendChild(meta);
    }
    wrap.appendChild(card);
  }
}

/** The unmistakable live status pill(s) next to Start/Stop and the graph. */
function updateLiveStatus() {
  const pausing = state.phase === "pausing";
  const runningNow = state.running && !pausing;
  const n = state.workerSlots.length || (state.running ? readWorkerCount() : 0);
  const text = pausing
    ? "Pausing — handing work back cleanly…"
    : runningNow
      ? `Active · ${n} helper${n === 1 ? "" : "s"} working`
      : "Paused — press Start Helping anytime";
  const mod = pausing ? "is-pausing" : runningNow ? "is-running" : "is-paused";
  for (const [box, label, clockEl] of [
    [els.liveStatus, els.liveStatusText, els.liveElapsed],
    [els.graphLiveStatus, els.graphLiveText, els.graphLiveElapsed],
  ]) {
    if (box) box.className = box === els.graphLiveStatus ? `live-status live-status-sm ${mod}` : `live-status ${mod}`;
    if (label) label.textContent = text;
    if (clockEl) {
      clockEl.hidden = !state.running;
      clockEl.textContent = fmtElapsed(sessionElapsedMs());
    }
  }
  // The canvas-drawn overlay note (graph.js) covers running && bytes === 0.
}

/* ------------------------------------------------- workers (Helpers 1–12) */

/** Clamp any raw workers value into the supported 1–12 range. */
function clampWorkerCount(value, fallback = 1) {
  const n = Math.trunc(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.min(12, n));
}

/** The one workers value every reader (start body, slots, live pill) uses. */
function readWorkerCount() {
  const visible = els.helpersCount && els.helpersCount.value !== "" ? els.helpersCount.value : undefined;
  const hidden = els.workerCount && els.workerCount.value !== "" ? els.workerCount.value : undefined;
  return clampWorkerCount(visible ?? hidden ?? 1, 1);
}

/** Keep the visible Start-bar selector and the hidden drawer mirror in sync. */
function syncWorkerCountInputs(sourceEl) {
  const value = clampWorkerCount(
    sourceEl && sourceEl.value !== "" ? sourceEl.value : readWorkerCount(),
    1,
  );
  const text = String(value);
  if (els.helpersCount && els.helpersCount.value !== text) els.helpersCount.value = text;
  if (els.workerCount && els.workerCount.value !== text) els.workerCount.value = text;
  // Disabled while running (the server fixes the count at start): reflect
  // that on BOTH inputs so the visible one can never be edited mid-session.
  const disabled = Boolean(state.running || state.phase === "pausing" || state.pendingStart);
  if (els.helpersCount) els.helpersCount.disabled = disabled;
  if (els.workerCount) els.workerCount.disabled = disabled;
  updateHelpersHint();
  return value;
}

/** 1-second ticker: session clock + per-helper timers, no full re-render. */
function tickLiveClocks() {
  const elapsed = fmtElapsed(sessionElapsedMs());
  if (els.liveElapsed) els.liveElapsed.textContent = elapsed;
  if (els.graphLiveElapsed) els.graphLiveElapsed.textContent = elapsed;
  updateProgressFreshness();
  if (els.helperCards) {
    for (const t of els.helperCards.querySelectorAll(".helper-timer")) {
      const since = Number(t.dataset.since) || Date.now();
      t.textContent = fmtElapsed(Date.now() - since);
    }
  }
  // Token meter: decay the gauge when tokens stop arriving, and return
  // from a stale match/assist flash back to velocity commentary.
  renderTokenMeter();
}

/** Optimistic instant-alive UI the moment Start Helping is pressed. */
function beginSessionUI(workers) {
  state.sessionAccumMs = 0;
  state.sessionStartAt = Date.now();
  state.running = true;
  state.phase = "running";
  state.checksTotal = 0;
  state.apiCallsTotal = 0;
  state.stepsTotal = 0;
  const count = Math.max(1, Math.round(Number(workers) || 1));
  state.workerSlots = Array.from({ length: count }, (_, i) => ({
    ...emptySlot(i + 1),
    action: "Starting helper — claiming your first function…",
    actionKind: "starting",
  }));
  state.helperSig = "";
  state.counters = { matches: 0, bytes: 0, assists: 0 };
  // Fresh session → fresh token meter (optimistic; server totals confirm).
  state.tokensTotal = 0;
  state.tokensInput = 0;
  state.tokensOutput = 0;
  state.tokensReasoning = 0;
  state.tokensRate = 0;
  state.tokensLastAt = 0;
  state.tokensLastSeenTotal = 0;
  state.tokenPhase = "";
  state.tokenMeterSig = "";
  state.lastQuipKey = "";
  state.matchFlashUntil = 0;
  state.assistFlashUntil = 0;
  state.lastMatchCount = 0;
  state.lastAssistCount = 0;
  updateTiles();
  renderTokenMeter();
  if (graph) {
    try { graph.reset(); graph.setRunning(true); } catch { /* decorative */ }
  }
  pushGraph();
  updateLiveStatus();
  renderHelperCards();
  syncWorkerCountInputs();
}

/* ------------------------------------------------------------ token meter */

/** 0 → "0", 1400 → "1.4K", 48200 → "48.2K", 1.2e6 → "1.2M". */
function fmtTokens(n) {
  const v = Math.max(0, Number(n) || 0);
  if (v < 1000) return String(Math.round(v));
  if (v < 1e6) {
    const k = v / 1e3;
    return `${k >= 100 ? Math.round(k) : k.toFixed(1).replace(/\.0$/, "")}K`;
  }
  if (v < 1e9) {
    const m = v / 1e6;
    return `${m >= 100 ? Math.round(m) : m.toFixed(1).replace(/\.0$/, "")}M`;
  }
  const b = v / 1e9;
  return `${b >= 100 ? Math.round(b) : b.toFixed(1).replace(/\.0$/, "")}B`;
}

function meterNum(...vals) {
  for (const v of vals) {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

/** Coerce a quip value (string | {text, model, …}) into {text, model} or null. */
function normaliseQuip(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === "string") {
    const text = scrub(raw).trim();
    return text ? { text: text.slice(0, 400), model: "" } : null;
  }
  if (typeof raw === "object") {
    const text = scrub(String(pick(raw, ["text", "quip", "content", "message"]) ?? "")).trim();
    if (!text) return null;
    const model = scrub(String(pick(raw, ["model", "model_id", "modelId", "author", "source"]) ?? "")).trim();
    return { text: text.slice(0, 400), model: model.slice(0, 80) };
  }
  return null;
}

function workerPhaseNow() {
  // Prefer the most active helper phase; fall back to any helper's phase.
  let fallback = "";
  for (const slot of state.workerSlots || []) {
    const d = describeSlot(slot);
    const key =
      d.phaseClass === "phase-claiming" ? "claiming" :
      d.phaseClass === "phase-thinking" ? "thinking" :
      d.phaseClass === "phase-compiling" ? "compiling" :
      d.phaseClass === "phase-submitting" ? "match" :
      d.phaseClass === "phase-starting" ? "claiming" : "";
    if (!key) continue;
    if (key === "compiling" || key === "thinking" || key === "match") return key;
    fallback = key;
  }
  return fallback;
}

/** Smoothly decay the displayed tok/s when no new generation rate arrives (>3s). */
function decayedRate(now) {
  const rate = Math.max(0, Number(state.tokensRate) || 0);
  const last = state.tokensLastAt || 0;
  if (!last || !state.running) return 0;
  const idleMs = now - last;
  if (idleMs <= 3000) return rate;
  const over = (idleMs - 3000) / 1000;
  return Math.max(0, rate * Math.exp(-over / 4));
}

function velocityBand(rate) {
  if (rate >= 120) return "warp";
  if (rate >= 40) return "fast";
  if (rate >= 1) return "steady";
  return "calm";
}

function phaseLabelNow() {
  const now = Date.now();
  if (now < state.assistFlashUntil && state.assistFlashUntil >= state.matchFlashUntil) return "Assist saved";
  if (now < state.matchFlashUntil) return "Match!";
  if (now < state.assistFlashUntil) return "Assist saved";
  const p = state.tokenPhase || workerPhaseNow();
  if (!state.running) return "Engines idling";
  if (p === "compiling") return "Compiling…";
  if (p === "match") return "Match!";
  if (p === "assist") return "Assist saved";
  const r = decayedRate(now);
  if (r >= 1) return "Streaming";
  if (p === "claiming" || p === "starting") return "Claiming…";
  if (p === "thinking") return "Thinking…";
  return "Working";
}

/** Programmed velocity commentary (baseline caption inside the meter). */
function pickCommentary(now) {
  // The most recent flash wins (a fresh assist supersedes an older match).
  const matchActive = now < state.matchFlashUntil;
  const assistActive = now < state.assistFlashUntil;
  if (assistActive && state.assistFlashUntil >= state.matchFlashUntil) {
    return "So close! Saved a near-miss assist for the community!";
  }
  if (matchActive) return "100% BYTE MATCH! Another piece of Neverwinter Nights 2 rebuilt!";
  if (assistActive) return "So close! Saved a near-miss assist for the community!";
  if (!state.running) return "Engines idling — press Start Helping whenever you're ready.";
  const phase = state.tokenPhase || workerPhaseNow();
  const rate = decayedRate(now);
  // Compiling is a distinct phase caption — but a strong token stream means
  // the helper is back to drafting code, so velocity wins when it's flowing.
  if (phase === "compiling" && rate < 25) return "Testing C++ bytes against the 2005 compiler…";
  if (rate >= 180) return "Warp speed — tokens are flying off the charts!";
  if (rate >= 75) return "Tokens are flying! Your AI helper is cooking!";
  if (rate >= 25) return "Tokens are flowing nicely — drafting VC++ 2005 code!";
  if (rate >= 1) return "Steady stream — carefully reading x86 disassembly…";
  if (phase === "thinking") return "Steady stream — carefully reading x86 disassembly…";
  return "Warming up the arcane engines and claiming a fresh NWN2 function…";
}

function renderTokenMeter() {
  if (!els.tokenMeter || !els.tokenTotal) return;
  const now = Date.now();
  const rate = decayedRate(now);
  const band = velocityBand(rate);
  const commentary = pickCommentary(now);
  const phaseNote = phaseLabelNow();
  const breakdownParts = [];
  if (state.tokensInput > 0) breakdownParts.push(`in ${fmtTokens(state.tokensInput)}`);
  if (state.tokensOutput > 0) breakdownParts.push(`out ${fmtTokens(state.tokensOutput)}`);
  if (state.tokensReasoning > 0) breakdownParts.push(`reasoning ${fmtTokens(state.tokensReasoning)}`);
  const breakdown = breakdownParts.length
    ? breakdownParts.join(" · ")
    : "input · output · reasoning appear here live";
  const totalText = fmtTokens(state.tokensTotal);
  const speedText = String(Math.round(rate));
  const gaugePct = Math.min(100, (rate / 250) * 100);
  const sig = [totalText, speedText, band, commentary, phaseNote, breakdown, state.running ? 1 : 0].join("|");
  if (sig === state.tokenMeterSig) return;
  state.tokenMeterSig = sig;

  els.tokenTotal.textContent = totalText;
  els.tokenTotal.title = `${fmtInt(state.tokensTotal)} tokens this session`;
  if (els.tokenBreakdown) els.tokenBreakdown.textContent = breakdown;
  if (els.tokenSpeed) els.tokenSpeed.textContent = speedText;
  if (els.tokenPhaseNote) els.tokenPhaseNote.textContent = phaseNote;
  if (els.tokenGaugeFill) els.tokenGaugeFill.style.width = `${gaugePct}%`;
  if (els.tokenGaugeTrack) els.tokenGaugeTrack.setAttribute("aria-valuenow", String(Math.round(rate)));
  if (els.tokenCommentary) els.tokenCommentary.textContent = commentary;
  els.tokenMeter.className = `token-meter vel-${band}`;
}

function scheduleQuipRender() {
  renderTokenMeter();
  const q = state.quip;
  if (!els.quipBubble || !els.quipText) return;
  if (!q || !q.text) {
    els.quipBubble.hidden = true;
    els.quipModel.textContent = "your AI helper";
    els.quipText.textContent = "";
    state.quipSig = "";
    return;
  }
  const sig = `${q.model}|${q.text}`;
  if (sig !== state.quipSig) {
    state.quipSig = sig;
    els.quipModel.textContent = q.model || "your AI helper";
    els.quipText.textContent = `"${q.text}"`;
    els.quipBubble.hidden = false;
    els.quipBubble.classList.remove("quip-pop");
    void els.quipBubble.offsetWidth;
    els.quipBubble.classList.add("quip-pop");
  } else {
    els.quipBubble.hidden = false;
  }
}

/** Show a live AI quip prominently for ~25s (superseded by any newer quip). */
function showQuip(raw, { appendFeed = false, modelHint = "" } = {}) {
  const q = normaliseQuip(raw);
  if (!q) return;
  const model = (q.model || modelHint || "").slice(0, 80);
  state.quip = { text: q.text, model, at: Date.now() };
  state.quipUntil = Date.now() + 25000;
  if (state.quipTimer) clearTimeout(state.quipTimer);
  state.quipTimer = setTimeout(() => {
    state.quipTimer = 0;
    if (Date.now() >= state.quipUntil) {
      state.quip = null;
      state.quipSig = "";
      if (els.quipBubble) els.quipBubble.hidden = true;
      renderTokenMeter();
    }
  }, 26000);
  scheduleQuipRender();
  if (appendFeed) {
    addActivity(`${model ? `${model}: ` : ""}“${q.text}”`, "quip");
  }
}

/**
 * Ingest token/phase/quip fields from any pool-shaped source (status.pool,
 * SSE snapshot pool, progress / quip events). Both snake_case wire names and
 * camelCase spellings are accepted; totals never shrink within a session.
 *
 * Server wire contract (hybrid_pool.ts / types.ts WorkerPoolState):
 *   total_tokens, tokens_input, tokens_output, tokens_reasoning,
 *   tokens_per_sec — aggregated pool-wide, present on status.pool, SSE
 *   `snapshot` (status.pool) and SSE `progress`/`quip` events.
 *   latest_quip — { text, model, worker, … } on status.pool / snapshot pool /
 *   quip events (also nested as `quip` / `last_quip` on slots & events).
 * Every source is funnelled through here so the meter + quip bubble behave
 * identically no matter which transport delivered the numbers.
 */
function ingestTokens(src, { phaseHint = "" } = {}) {
  if (!src || typeof src !== "object") return;
  // Some transports nest the pool one level deeper (snapshot.status.pool,
  // event.pool). Descend so those shapes feed the meter too — but only when
  // the outer object itself carries no token fields of its own.
  const hasOwnTokenFields =
    src.total_tokens !== undefined || src.totalTokens !== undefined ||
    src.tokens_input !== undefined || src.tokens_output !== undefined ||
    src.tokens_reasoning !== undefined || src.tokens_per_sec !== undefined ||
    src.tokensPerSec !== undefined;
  const pool = !hasOwnTokenFields && src.pool && typeof src.pool === "object" ? src.pool : null;
  const status = !hasOwnTokenFields && src.status && typeof src.status === "object" ? src.status : null;
  const nested =
    (pool && pool.total_tokens !== undefined ? pool : null) ||
    (status && status.pool && typeof status.pool === "object" ? status.pool : null) ||
    pool ||
    status;
  if (nested && nested !== src) ingestTokens(nested, { phaseHint });
  const now = Date.now();

  const total = meterNum(src.total_tokens, src.totalTokens, src.tokens_total, src.total);
  const input = meterNum(src.tokens_input, src.tokensInput, src.input_tokens, src.inputTokens, src.tokens_in);
  const output = meterNum(src.tokens_output, src.tokensOutput, src.output_tokens, src.outputTokens, src.tokens_out);
  const reasoning = meterNum(
    src.tokens_reasoning, src.tokensReasoning, src.reasoning_tokens, src.reasoningTokens, src.reasoning,
  );
  const rate = meterNum(src.tokens_per_sec, src.tokensPerSec, src.tok_per_sec, src.tokens_per_second);

  let touched = false;
  if (total !== undefined) {
    const next = Math.max(state.tokensTotal, total);
    if (next !== state.tokensTotal || state.tokensLastSeenTotal === 0) touched = true;
    state.tokensLastSeenTotal = total;
    state.tokensTotal = next;
  } else if (input !== undefined || output !== undefined || reasoning !== undefined) {
    const derived = (input ?? state.tokensInput) + (output ?? state.tokensOutput) + (reasoning ?? state.tokensReasoning);
    state.tokensTotal = Math.max(state.tokensTotal, derived);
    touched = true;
  }
  if (input !== undefined) { state.tokensInput = Math.max(state.tokensInput, input); touched = true; }
  if (output !== undefined) { state.tokensOutput = Math.max(state.tokensOutput, output); touched = true; }
  if (reasoning !== undefined) { state.tokensReasoning = Math.max(state.tokensReasoning, reasoning); touched = true; }
  if (rate !== undefined) {
    state.tokensRate = Math.max(0, rate);
    if (rate > 0) state.tokensLastAt = now;
    touched = true;
  }
  // Latest quip: deduplicate by stable (worker, ts, text) key so an expired
  // quip carried on periodic snapshots never pops back forever.
  const quipRaw = src.latest_quip ?? src.latestQuip ?? src.last_quip ?? src.lastQuip ?? src.quip;
  const quipObj = normaliseQuip(quipRaw);
  const qKey = quipObj
    ? (quipRaw && typeof quipRaw === "object"
      ? `${quipRaw.worker ?? ""}|${quipRaw.ts ?? ""}|${quipObj.text}`
      : quipObj.text)
    : "";
  if (quipObj && qKey && qKey !== state.lastQuipKey) {
    state.lastQuipKey = qKey;
    showQuip(quipObj, { appendFeed: false, modelHint: quipObj.model });
  }
  if (phaseHint) {
    const ph = String(phaseHint).toLowerCase();
    state.tokenPhase =
      ph === "picking" || ph === "claimed" ? "claiming" :
      ph === "solving" ? "thinking" :
      ph === "idle" ? "" : ph;
    // Fresh work supersedes a lingering match/assist flash.
    if (state.tokenPhase === "thinking" || state.tokenPhase === "compiling") {
      state.matchFlashUntil = 0;
      state.assistFlashUntil = 0;
    }
  }
  if (touched || rate !== undefined || phaseHint) renderTokenMeter();
}

/** Turn raw server progress strings into friendly feed lines + slot facts. */
function friendlyWorkerProgress(ev, message) {
  const num = typeof ev.worker === "number" ? ev.worker + 1 : null;
  const who = num ? `Helper ${num}` : "Helper";
  const attempt = message.match(/attempt\s+(\d+)\s+on\s+(\S+)/i);
  if (attempt) {
    return {
      text: `${who}: compiling ${attempt[2]} with VC++ 2005 — check ${attempt[1]}`,
      kind: "check",
      actionKind: "compiling",
      action: "Compiling with VC++ 2005 & comparing bytes…",
      unit: attempt[2],
      checks: Number(attempt[1]) || 0,
    };
  }
  const solving = message.match(/solving\s+(\S+)(?:\s*\(([^)]+)\))?/i);
  if (solving) {
    return {
      text: `${who}: AI is analyzing ${solving[1]}${solving[2] ? ` (${solving[2]})` : ""} — reading assembly, writing C++…`,
      kind: "progress",
      actionKind: "thinking",
      action: "AI is reading assembly & writing C++…",
      unit: solving[1],
      binary: solving[2] || "",
      checks: 0,
    };
  }
  return { text: message, kind: "progress", actionKind: "", action: "", unit: "", checks: 0 };
}

/* -------------------------------------------------------- community progress */

/**
 * First finite numeric value among `keys` on `obj` (or undefined).
 * Unlike `Number(pick(...)) || …`, a legitimate `0` is a real answer and
 * must NOT fall through to the next candidate or to NaN.
 */
function pickFinite(obj, keys) {
  for (const k of keys) {
    const v = obj && typeof obj === "object" ? obj[k] : undefined;
    if (typeof v === "number" && Number.isFinite(v)) return v;
  }
  return undefined;
}

/** Freshness badge text ("Live · updated just now" / "Updated 15s ago"). */
function updateProgressFreshness() {
  const el = els.progressUpdated;
  if (!el) return;
  const at = state.progressUpdatedAt;
  if (!at) {
    el.textContent = "Live · loading…";
    return;
  }
  const secs = Math.max(0, Math.round((Date.now() - at) / 1000));
  el.textContent = secs < 5
    ? "Live · updated just now"
    : secs < 90
      ? `Updated ${secs}s ago`
      : `Updated ${clock(at)}`;
}

/** Debounced progress refresh (match events can arrive in bursts). */
function scheduleProgressRefresh() {
  clearTimeout(state.progressDebounce);
  state.progressDebounce = setTimeout(() => {
    state.progressDebounce = null;
    loadProgress().catch(() => {});
  }, 1500);
}

/**
 * Single community-progress polling timer: 15s while helping, 30s while
 * idle. Re-armed whenever `state.running` flips (see renderPool) so there
 * is never more than one outstanding timer.
 */
function armProgressPoll() {
  if (state.progressTimer) clearTimeout(state.progressTimer);
  state.progressTimer = null;
  const delay = state.running ? 15000 : 30000;
  state.progressTimer = setTimeout(async () => {
    state.progressTimer = null;
    await loadProgress().catch(() => {});
    armProgressPoll();
  }, delay);
}

function renderCommunity(src, binaries) {
  const sumBinaries = (keys) =>
    binaries
      ? binaries.reduce((acc, b) => {
          for (const k of keys) {
            const v = b && typeof b === "object" ? b[k] : undefined;
            if (typeof v === "number" && Number.isFinite(v)) return acc + v;
          }
          return acc;
        }, 0)
      : NaN;

  const funcsMatched = pickFinite(src, ["functions_matched", "matched_functions", "functionsMatched", "funcs_matched", "matched"])
    ?? sumBinaries(["verified", "units_verified", "functions_matched"]);
  const funcsTotal = pickFinite(src, ["functions_total", "total_functions", "functionsTotal", "funcs_total", "total"])
    ?? sumBinaries(["units", "functions_total", "total"]);
  const bytesMatched = pickFinite(src, ["bytes_matched", "matched_bytes", "bytesMatched"])
    ?? sumBinaries(["verified_bytes", "bytes", "bytes_matched"]);
  const bytesTotal = pickFinite(src, ["bytes_total", "total_bytes", "bytesTotal"])
    ?? sumBinaries(["bytes_total", "bytes"]);

  let pct = pickFinite(src, ["pct", "percent", "percentage", "progress_pct", "completion_pct", "progress_percent"]);
  if (pct === undefined) {
    if (Number.isFinite(bytesTotal) && bytesTotal > 0 && Number.isFinite(bytesMatched)) pct = (bytesMatched / bytesTotal) * 100;
    else if (Number.isFinite(funcsTotal) && funcsTotal > 0 && Number.isFinite(funcsMatched)) pct = (funcsMatched / funcsTotal) * 100;
    else pct = NaN;
  }

  if (Number.isFinite(pct)) {
    const shown = pct >= 99.95 ? "100%" : `${pct.toFixed(1).replace(/\.0$/, "")}%`;
    els.communityPct.textContent = shown;
    setBar(els.communityBar, els.communityFill, pct);
    const parts = [];
    if (Number.isFinite(funcsTotal) && funcsTotal > 0) parts.push(`${fmtInt(funcsMatched)} of ${fmtInt(funcsTotal)} functions`);
    if (Number.isFinite(bytesTotal) && bytesTotal > 0) parts.push(`${formatBytes(bytesMatched)} of ${formatBytes(bytesTotal)} recovered`);
    els.communityDetail.textContent = parts.length ? parts.join(" · ") : "Recovery in progress — thank you, helpers!";
  } else {
    els.communityPct.textContent = "Underway";
    els.communityDetail.textContent = "The community is restoring NWN2 function by function.";
  }
}

async function loadProgress() {
  try {
    const payload = await apiAny(["/aesir/progress", "/api/v1/progress"], { timeoutMs: 15000, cache: "no-store" });
    const d = unwrap(payload);
    const src = (d && typeof d === "object" && (d.progress ?? d.community ?? d.stats)) || d;

    // F-03 defence in depth: the server now aggregates `binaries[]` into the
    // flat counters, but if a raw coordinator shape ever reaches the UI
    // again, sum it here instead of rendering NaN/"Underway".
    const binaries = Array.isArray(src && src.binaries) ? src.binaries : null;

    const helpers = pickFinite(src, ["active_helpers", "helpers_online", "online_helpers", "activeHelpers", "helpers", "contributors_online"]);
    const serverHelpers = pickFinite(src, ["server_active_helpers"]);
    const localHelpers = pickFinite(src, ["local_active_helpers"]);
    if (serverHelpers !== undefined) state.serverHelpers = Math.max(0, Math.round(serverHelpers));
    if (localHelpers !== undefined) state.localHelpers = Math.max(0, Math.round(localHelpers));
    if (helpers !== undefined) state.helpers = Math.max(0, Math.round(helpers));
    else if (serverHelpers !== undefined) state.helpers = serverHelpers;
    else if (state.helpers === null && state.running) state.helpers = 0; // displayedHelpers() floors at local count

    state.progressUpdatedAt = Date.now();

    renderCommunity(src, binaries);
    if (helpers !== undefined || serverHelpers !== undefined) {
      const shown = displayedHelpers();
      els.communityHelpers.textContent = shown === null ? "" : `${fmtInt(shown)} helpers online now`;
    }
    updateTiles();
  } catch (e) {
    // Keep "—" rather than a fake "0" until the first successful load lands.
    if (!state.progressUpdatedAt) {
      els.communityDetail.textContent = "Community progress will appear when the helper connects.";
    }
    updateProgressFreshness();
    logTech("info", `Community progress unavailable: ${e.message}`);
  }
}

/* ------------------------------------------------------------- game folder */

function renderGame(result) {
  if (!result || typeof result !== "object") {
    if (!state.gameOk) setPill(els.gameBadge, "Not found yet", "warn");
    return;
  }
  const verified = result.verified_files;
  const count = Array.isArray(verified)
    ? verified.length
    : verified && typeof verified === "object"
      ? Object.keys(verified).length
      : Number(result.verified_count ?? result.verified_files_count ?? 0) || 0;
  const core = Number(result.core_count ?? 0) || 0;

  if (result.ok) {
    state.gameOk = true;
    if (result.folder) {
      state.gameFolder = String(result.folder);
      if (document.activeElement !== els.gamePath) els.gamePath.value = state.gameFolder;
    }
    setPill(els.gameBadge, `Verified ✓ ${count} files`, "ok");
    const base = state.gameFolder ? state.gameFolder.replace(/[\\/]+$/, "").split(/[\\/]/).pop() : "";
    els.gameDetail.textContent = `${base ? `${base} · ` : ""}GoG 1.23 matched · ${core}/8 core binaries ready`;
    if (result.message) setMsg(els.gameMsg, result.message, "ok");
  } else {
    state.gameOk = false;
    if (result.is_wrong_version) {
      setPill(els.gameBadge, "Different edition", "err");
    } else if (Array.isArray(result.locked_files) && result.locked_files.length > 0) {
      setPill(els.gameBadge, "Files in use", "warn");
    } else if (Array.isArray(result.mismatched_files) && result.mismatched_files.length > 0) {
      setPill(els.gameBadge, "Files don't match", "err");
    } else {
      setPill(els.gameBadge, "Not verified yet", "warn");
    }
    els.gameDetail.textContent = count > 0 ? `${count} files matched so far` : "";
    setMsg(els.gameMsg, result.message || "Pick the folder that contains nwn2main.exe, then press Verify.", "warn");
  }
}

async function verifyGame(folder) {
  const path = (folder ?? els.gamePath.value ?? "").trim().replace(/^["']+|["']+$/g, "");
  if (!path) {
    setMsg(els.gameMsg, "Paste or browse to your NWN2 folder first.", "warn");
    els.gamePath.focus();
    return null;
  }
  setMsg(els.gameMsg, "Checking your game folder locally…");
  try {
    const payload = await apiAny(["/aesir/setup/browse-game"], {
      method: "POST",
      body: { folder: path },
      timeoutMs: 120000,
    });
    const result = unwrap(payload);
    renderGame(result);
    logTech("info", `Game folder check: ${result.ok ? "verified" : "not verified"} (${result.message || path})`);
    return result;
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) {
      try {
        const payload = await api("/aesir/setup/browse-game", {
          method: "POST",
          body: { path },
          timeoutMs: 120000,
        });
        const result = unwrap(payload);
        renderGame(result);
        return result;
      } catch (e2) {
        setMsg(els.gameMsg, e2.message, "err");
        logTech("error", `Game folder check failed: ${e2.message}`);
        return null;
      }
    }
    setMsg(els.gameMsg, e.message, "err");
    logTech("error", `Game folder check failed: ${e.message}`);
    return null;
  }
}

async function autoDetect({ quiet = false } = {}) {
  if (!quiet) setMsg(els.gameMsg, "Looking for your GoG NWN2 install…");
  try {
    const payload = await api("/aesir/setup/auto-detect", {
      method: "POST",
      body: {},
      timeoutMs: 180000,
    });
    const d = unwrap(payload);
    const found = d.found ?? d.result ?? null;
    if (found && found.ok) {
      renderGame(found);
      if (els.gamePath.value !== state.gameFolder) els.gamePath.value = state.gameFolder;
      addActivity("Found your GoG NWN2 1.23 folder automatically ✓", "match");
      return found;
    }
    if (found) renderGame(found);
    const cands = Array.isArray(d.candidates) ? d.candidates.slice(0, 5) : [];
    if (cands.length) logTech("info", `Auto-detect candidates checked: ${cands.map((c) => String(c).split(/[\\/]/).pop()).join(", ")}`);
    if (!quiet) {
      setPill(els.gameBadge, "Not found yet", "warn");
      setMsg(els.gameMsg, "Couldn't find it automatically — press Browse and pick the folder containing nwn2main.exe.", "warn");
    }
    return null;
  } catch (e) {
    logTech("info", `Auto-detect unavailable: ${e.message}`);
    if (!quiet) setMsg(els.gameMsg, "Automatic search isn't available — press Browse to pick your folder.", "warn");
    return null;
  }
}

/* Native folder picker: WebView2 IPC first (launcher), server endpoint
   second (plain browser), manual path always available as the fallback. */
let pendingPick = null;

function pickFolderNative(currentPath) {
  return new Promise((resolve) => {
    let done = false;
    let t1 = 0;
    let t2 = 0;
    const pickId = `pick-${Date.now().toString(36)}`;
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(t1);
      clearTimeout(t2);
      if (pendingPick === finish) pendingPick = null;
      resolve(value || null);
    };
    pendingPick = finish;

    // Send ONE plain-string message (matches aesir-launcher webview.rs); do
    // NOT fire a second JSON message while the native OS dialog is still open
    // (sending both caused a second folder picker to pop up right after close).
    try {
      window.ipc.postMessage("pick-folder");
    } catch {
      finish(null);
      return;
    }
    t1 = setTimeout(() => finish(null), 120000);
  });
}

/* Launcher replies: window.__aesirFolderPicked("<id>", "<path or null>") */
window.__aesirFolderPicked = (...args) => {
  let path = null;
  if (args.length >= 2) path = args[1];
  else if (args.length === 1 && typeof args[0] === "string" && /[\\/]/.test(args[0])) path = args[0];
  if (pendingPick) pendingPick(path ? String(path) : null);
};

async function browseForGame() {
  const current = els.gamePath.value.trim();
  if (window.ipc && typeof window.ipc.postMessage === "function") {
    setMsg(els.gameMsg, "Choose your NWN2 folder in the dialog…");
    const path = await pickFolderNative(current);
    if (path) {
      els.gamePath.value = path;
      await verifyGame(path);
      return;
    }
    setMsg(els.gameMsg, "No folder chosen — you can paste the path above and press Verify.", "warn");
    els.gamePath.focus();
    return;
  }
  // Plain-browser fallback: ask the local server to open the dialog.
  try {
    const payload = await api("/aesir/pick-folder", {
      method: "POST",
      body: { title: "Browse NWN2 Folder", defaultPath: current || undefined },
      timeoutMs: 120000,
    });
    const d = unwrap(payload);
    const path = d.path ?? d.folder ?? null;
    if (path) {
      els.gamePath.value = String(path);
      await verifyGame(String(path));
      return;
    }
  } catch (e) {
    logTech("info", `Server folder picker unavailable: ${e.message}`);
  }
  setMsg(els.gameMsg, "Type or paste your NWN2 folder path above, then press Verify.", "warn");
  els.gamePath.focus();
}

/* ------------------------------------------------------------- kit setup */

/** Which required pieces are still missing (“VC8 compiler (cl.exe)”). */
function missingKitPieces(setup) {
  const missing = [];
  if (setup.cl_ready === false) missing.push("VC8 compiler (cl.exe)");
  return missing;
}

function renderKit(setup) {
  if (!setup || typeof setup !== "object") return;
  const pct = Number(setup.pct ?? setup.percent ?? 0) || 0;
  const stage = String(setup.stage ?? "idle");
  const toolchainOk = setup.toolchain_ok === true;

  // Accent the downloads path whenever the server tells us where it is.
  if (setup.downloads_dir) setDownloadsDir(setup.downloads_dir);

  if (stage === "running") {
    setPill(els.kitBadge, "Setting up…", "gold");
    setBar(els.kitBar, els.kitFill, pct);
    els.kitPct.textContent = `${Math.round(pct)}%`;
    if (setup.message) setMsg(els.kitMsg, setup.message);
    return;
  }
  if (stage === "failed") {
    setPill(els.kitBadge, "Setup hit a snag", "err");
    setBar(els.kitBar, els.kitFill, pct);
    els.kitPct.textContent = `${Math.round(pct)}%`;
    setMsg(els.kitMsg, setup.message || "Setup didn't finish — press Set Up Automatically to try again (partial downloads resume automatically), or open the manual import panel below.", "err");
    // Downloads that time out deserve the manual panel up front.
    const msg = String(setup.message || "");
    if (/download|timed?\s*out|throttl|archive\.org|ECONN|network|fetch/i.test(msg)) openManualInstallers();
    stopSetupPoll();
    return;
  }
  if (stage === "done") {
    // "Ready ✓" is only honest when the toolchain genuinely verifies —
    // a leftover kit_version with toolchain_ok=false is still incomplete.
    const ok = toolchainOk;
    if (ok) {
      setPill(els.kitBadge, "Ready ✓", "ok");
      setBar(els.kitBar, els.kitFill, 100);
      els.kitPct.textContent = "100%";
      setMsg(els.kitMsg, setup.message || "Compiler & checker kit ready.", "ok");
    } else {
      const missing = missingKitPieces(setup);
      setPill(els.kitBadge, "Incomplete", "warn");
      setBar(els.kitBar, els.kitFill, pct);
      els.kitPct.textContent = pct > 0 ? `${Math.round(pct)}%` : "—";
      const hint = missing.length
        ? `Still missing: ${missing.join(" + ")}. Press “Set Up Automatically” below to finish — partial downloads resume automatically.`
        : "Setup finished but the toolchain isn't verified yet — press “Set Up Automatically” to finish.";
      setMsg(els.kitMsg, setup.message ? `${setup.message} ${hint}` : hint, "warn");
    }
    stopSetupPoll();
    return;
  }
  // idle — toolchain_ok (not kit presence) decides readiness.
  if (toolchainOk) {
    setPill(els.kitBadge, "Ready ✓", "ok");
    setBar(els.kitBar, els.kitFill, 100);
    els.kitPct.textContent = "100%";
    if (setup.message) setMsg(els.kitMsg, setup.message, "ok");
  } else if (!els.kitBadge.textContent.includes("Setting up")) {
    setPill(els.kitBadge, "Not set up", "");
    if (!state.setupPoll) {
      setBar(els.kitBar, els.kitFill, pct);
      els.kitPct.textContent = pct > 0 ? `${Math.round(pct)}%` : "—";
    }
    const missing = missingKitPieces(setup);
    if (missing.length) {
      setMsg(els.kitMsg, `Still missing: ${missing.join(" + ")}. Press “Set Up Automatically” to download & finish — or open “Slow download? Resume or import installers manually” below.`, "warn");
    } else if (!els.kitMsg.textContent) {
      setMsg(els.kitMsg, "Press “Set Up Automatically” and we’ll take care of the rest.");
    }
  }
}

function startSetupPoll() {
  stopSetupPoll();
  state.setupPoll = setInterval(async () => {
    try {
      const st = unwrap(await api("/aesir/status", { timeoutMs: 10000 }));
      if (st && st.setup) renderKit(st.setup);
    } catch { /* SSE is primary; polling is a safety net */ }
  }, 3000);
}

function stopSetupPoll() {
  if (state.setupPoll) {
    clearInterval(state.setupPoll);
    state.setupPoll = null;
  }
}

function openManualInstallers() {
  if (els.manualInstallersDetails) els.manualInstallersDetails.open = true;
}

/* ------------------------------------------------ manual installer import */

/** The three pinned toolchain installers (mirrors the server manifest). */
const TOOLCHAIN_INSTALLER_NAMES = ["VC.iso", "VS80sp1-KB926748-X86-INTL.exe", "dxsdk_apr2006.exe"];
const DXSDK_ARCHIVE_URL = "https://archive.org/details/dxsdk_apr2006";

function safeInstallerUrl(u) {
  try {
    const url = new URL(String(u));
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : "";
  } catch {
    return "";
  }
}

function setDownloadsDir(dir) {
  const text = String(dir ?? "").trim();
  if (!text || !els.downloadsDirPath) return;
  els.downloadsDirPath.value = scrub(text);
}

function installerStatusBadge(row) {
  const ready = row.ready === true;
  const part = Number(row.part_bytes) || 0;
  const bytes = Number(row.bytes) || 0;
  if (ready) return `<span class="pill pill-ok">Ready ✓</span>`;
  if (part > 0) return `<span class="pill pill-warn">Partial ${formatBytes(part)}</span>`;
  if (bytes > 0) return `<span class="pill pill-warn">Partial ${formatBytes(bytes)}</span>`;
  return `<span class="pill">Missing</span>`;
}

function renderDownloads(payload) {
  const d = unwrap(payload);
  if (d.downloads_dir) setDownloadsDir(d.downloads_dir);
  const rows = Array.isArray(d.installers) ? d.installers : [];
  if (!els.installerList) return;
  els.installerList.replaceChildren();
  if (rows.length === 0) {
    const li = document.createElement("li");
    li.className = "installer-row";
    li.textContent = "Installer status unavailable right now — press Set Up Automatically, or check back shortly.";
    els.installerList.appendChild(li);
    return;
  }
  for (const row of rows) {
    if (!row || typeof row !== "object" || !row.name) continue;
    const li = document.createElement("li");
    li.className = "installer-row";
    const name = document.createElement("span");
    name.className = "installer-name";
    name.textContent = scrub(String(row.name));
    const badge = document.createElement("span");
    badge.innerHTML = installerStatusBadge(row);
    li.append(name, badge);
    const url = safeInstallerUrl(row.url);
    if (url) {
      const a = document.createElement("a");
      a.href = url;
      a.target = "_blank";
      a.rel = "noopener";
      a.className = "installer-link";
      a.textContent = "Download ↗";
      li.appendChild(a);
    }
    if (String(row.name).toLowerCase() === "dxsdk_apr2006.exe") {
      const a = document.createElement("a");
      a.href = DXSDK_ARCHIVE_URL;
      a.target = "_blank";
      a.rel = "noopener";
      a.className = "installer-link";
      a.textContent = "Archive.org page ↗";
      li.appendChild(a);
    }
    els.installerList.appendChild(li);
  }
}

/** GET /aesir/setup/downloads — best-effort; never blocks the page. */
async function loadDownloads() {
  try {
    const payload = await api("/aesir/setup/downloads", { timeoutMs: 15000, cache: "no-store" });
    renderDownloads(payload);
    return payload;
  } catch (e) {
    logTech("info", `Installer status unavailable: ${e.message}`);
    return null;
  }
}

function setImportMsg(text, kind = "") {
  setMsg(els.importInstallerMsg, text, kind);
}

/** Map a user-chosen file onto a pinned installer name. */
function resolveImportTarget(fileName, chosen) {
  const target = (chosen || "").trim();
  if (target) return target;
  const name = String(fileName || "").trim();
  if (!name) return "";
  if (TOOLCHAIN_INSTALLER_NAMES.includes(name)) return name;
  const lower = name.toLowerCase();
  // Browser-renamed Archive.org downloads, e.g.
  // "vs80sp1-VC-kb926748-x86-intl_8b9a0172….exe" → VS80sp1-KB926748-X86-INTL.exe.
  if (lower.includes("kb926748")) return "VS80sp1-KB926748-X86-INTL.exe";
  if (lower.includes("dxsdk")) return "dxsdk_apr2006.exe";
  if (lower.endsWith(".iso")) return "VC.iso";
  return "";
}

function importSuccessMsg(name) {
  return `Imported ${name} ✓ — now press “Set Up Automatically” to finish unpacking.`;
}

/**
 * Stream a picked file to the server in 512 KiB chunks (the server enforces
 * a 1 MiB body limit), then refresh the installer list on the verified copy.
 */
async function importFileChunked(file) {
  const target = resolveImportTarget(file ? file.name : "", els.importInstallerTarget.value);
  if (!file) throw new Error("Choose a file first (Choose File… above).");
  if (!target) {
    throw new Error("Couldn't tell which installer that is — pick the target installer above, then try again.");
  }
  const CHUNK = 512 * 1024;
  const total = file.size;
  if (!Number.isFinite(total) || total <= 0) throw new Error("That file looks empty — pick the full installer file.");

  setImportMsg(`Importing ${target}: 0%…`);
  let offset = 0;
  while (offset < total) {
    const end = Math.min(total, offset + CHUNK);
    const finish = end >= total ? 1 : 0;
    const slice = file.slice(offset, end);
    const qs = new URLSearchParams({
      filename: target,
      offset: String(offset),
      total: String(total),
      finish: String(finish),
    });
    let res;
    try {
      res = await fetch(`/aesir/setup/import-installer?${qs.toString()}`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/octet-stream" },
        body: slice,
      });
    } catch {
      throw new Error("Couldn't reach the local helper to import — is Project Aesir running?");
    }
    const text = await res.text().catch(() => "");
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    if (!res.ok) {
      const errObj = json && typeof json === "object" ? (json.error ?? json) : null;
      const serverMsg = scrub((errObj && (errObj.message || errObj.error)) || json?.message || `Import failed (${res.status})`);
      const code = (errObj && (errObj.code || errObj.error_code)) || "";
      if (code === "hash_mismatch" || /mismatch/i.test(serverMsg)) {
        throw new Error(`Hash mismatch for ${target} — the file changed or downloaded incompletely. Please download it again and import the fresh copy.`);
      }
      throw new Error(serverMsg);
    }
    offset = end;
    setImportMsg(`Importing ${target}: ${Math.round((offset / total) * 100)}%…`);
  }
  await loadDownloads();
  setMsg(els.importInstallerMsg, importSuccessMsg(target), "ok");
  addActivity(`Installer imported: ${target} ✓`, "match");
  logTech("info", `Installer ${target} imported via chunked upload (${formatBytes(total)})`);
}

/** Instant server-side copy of a file already on this disk (JSON body). */
async function importPathLocal() {
  const rawPath = (els.importInstallerPath.value || "").trim();
  if (!rawPath) {
    setImportMsg("Paste the full path to the installer on this computer first.", "warn");
    els.importInstallerPath.focus();
    return;
  }
  const chosen = (els.importInstallerTarget.value || "").trim();
  const body = { path: rawPath };
  if (chosen) body.filename = chosen;
  setImportMsg("Importing from disk…");
  try {
    const payload = await api("/aesir/setup/import-installer", { method: "POST", body, timeoutMs: 120000 });
    const d = unwrap(payload);
    const name = scrub(String(d.name || chosen || rawPath.split(/[\\/]/).pop() || "installer"));
    await loadDownloads();
    setMsg(
      els.importInstallerMsg,
      `${importSuccessMsg(name)} (copied in under a second ✓)`,
      "ok",
    );
    addActivity(`Installer imported from disk: ${name} ✓`, "match");
    logTech("info", `Installer ${name} imported by local path`);
  } catch (e) {
    const msgText = String(e.message || "");
    if ((e instanceof ApiError && e.code === "hash_mismatch") || /mismatch/i.test(msgText)) {
      setImportMsg(`Hash mismatch — that file isn't the exact pinned installer. Download it again (or pick the right target above) and import the fresh copy.`, "err");
    } else {
      setImportMsg(msgText, "err");
    }
    logTech("error", `Local-path import failed: ${msgText}`);
  }
}

async function startSetup() {
  els.setupKit.disabled = true;
  setPill(els.kitBadge, "Setting up…", "gold");
  setMsg(els.kitMsg, "Starting one-click setup…");
  els.setupKit.textContent = "Setting up…";
  const body = {};
  const folder = (state.gameFolder || els.gamePath.value || "").trim();
  if (folder) body.game_dir = folder;
  try {
    await apiAny(["/aesir/setup/run", "/aesir/setup"], { method: "POST", body, timeoutMs: 60000 });
    startSetupPoll();
    setMsg(els.kitMsg, "Working… progress appears here live. This can take a few minutes the first time.");
    addActivity("One-click setup started — compiler & checker kit downloading…", "progress");
    logTech("info", "Kit setup requested (POST /aesir/setup/run)");
  } catch (e) {
    setPill(els.kitBadge, "Setup didn't start", "err");
    setMsg(els.kitMsg, e.message, "err");
    logTech("error", `Setup request failed: ${e.message}`);
    els.setupKit.disabled = false;
    els.setupKit.textContent = "Set Up Automatically";
  }
}

/* --------------------------------------------------------------- pairing */

function safeHttpUrl(u) {
  try {
    const url = new URL(String(u));
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : "";
  } catch {
    return "";
  }
}

function renderPairCode(code, url) {
  const u = safeHttpUrl(url);
  if (code) {
    els.pairCode.textContent = String(code);
    els.pairBox.hidden = false;
  }
  if (u) els.pairLink.href = u;
  if (code || u) els.pairBox.hidden = false;
}

function renderPairing(pairing, account) {
  const acct = account && typeof account === "object" ? account : null;
  const handle = acct && acct.handle ? ` @${acct.handle}` : "";
  const st = pairing && typeof pairing === "object" ? String(pairing.state ?? "idle") : "idle";

  if (st === "paired" || (acct && acct.handle)) {
    setPill(els.pairBadge, `Connected ✓${handle}`, "ok");
    els.pairBox.hidden = true;
    if (acct && acct.paused_until) {
      setMsg(els.pairMsg, `Your community account is paused until ${acct.paused_until}. Helpers can check details in their account page.`, "warn");
    } else if (pairing && pairing.key_hint) {
      setMsg(els.pairMsg, `Signed in${handle} · key ${pairing.key_hint}`, "ok");
    } else {
      setMsg(els.pairMsg, `Signed in${handle} — thank you!`, "ok");
    }
    return;
  }
  if (st === "awaiting") {
    setPill(els.pairBadge, "Waiting for approval…", "gold");
    if (pairing.user_code || pairing.verification_url) {
      renderPairCode(pairing.user_code || "", pairing.verification_url || pairing.verification_uri_complete || "");
    }
    setMsg(els.pairMsg, "Approve the code in your browser, then this page updates by itself.");
    return;
  }
  if (st === "failed") {
    setPill(els.pairBadge, "Pairing failed", "err");
    els.pairBox.hidden = true;
    setMsg(els.pairMsg, "That pairing attempt didn't complete — press Connect with GitHub for a fresh code.", "warn");
    return;
  }
  // idle
  if (pairing && pairing.key_hint) {
    setPill(els.pairBadge, "Connected ✓", "ok");
    setMsg(els.pairMsg, `Key ${pairing.key_hint} on file.`, "ok");
  } else {
    setPill(els.pairBadge, "Not connected", "");
  }
}

async function pairStart() {
  els.pairStart.disabled = true;
  setMsg(els.pairMsg, "Starting GitHub pairing…");
  try {
    const payload = await apiAny(["/aesir/setup/pair/start", "/aesir/pair/start"], {
      method: "POST",
      body: {},
      timeoutMs: 30000,
    });
    const d = unwrap(payload);
    const code = d.user_code ?? d.code ?? "";
    const url = d.verification_uri_complete ?? d.verification_url ?? d.verification_uri ?? d.url ?? "";
    renderPairCode(code, url);
    setPill(els.pairBadge, "Waiting for approval…", "gold");
    setMsg(els.pairMsg, "Enter the code on the approval page — the link opens in your system browser.");
    // The server tries to open the approval page itself; if it couldn't
    // (e.g. headless), open it from here (the click is the user gesture).
    // Inside the launcher WebView2, target=_blank links are handed to the
    // system browser by the native side.
    if (d.opened === false && safeHttpUrl(url)) {
      try { window.open(safeHttpUrl(url), "_blank", "noopener"); } catch { /* link is shown anyway */ }
    }
    logTech("info", `Pairing started${code ? `, code ${code}` : ""}`);
  } catch (e) {
    setMsg(els.pairMsg, e.message, "err");
    logTech("error", `Pairing start failed: ${e.message}`);
  } finally {
    els.pairStart.disabled = false;
  }
}

async function pairCancel() {
  els.pairBox.hidden = true;
  setPill(els.pairBadge, "Not connected", "");
  setMsg(els.pairMsg, "Pairing cancelled.");
  try {
    await apiAny(["/aesir/setup/pair/cancel", "/aesir/pair/cancel"], { method: "POST", body: {}, timeoutMs: 10000 });
  } catch (e) {
    logTech("info", `Pairing cancel: ${e.message}`);
  }
}

async function saveManualKey() {
  const key = els.aesirKey.value.trim();
  if (!key) {
    setMsg(els.pairMsg, "Paste your Aesir key first (ak_…).", "warn");
    els.aesirKey.focus();
    return;
  }
  els.saveAesirKey.disabled = true;
  setMsg(els.pairMsg, "Checking and saving your key…");
  try {
    const payload = await apiAny(["/aesir/setup/key", "/aesir/pair/key"], {
      method: "POST",
      body: { api_key: key },
      timeoutMs: 30000,
    });
    els.aesirKey.value = "";
    const st = unwrap(payload);
    if (st && (st.pairing || st.account)) renderSnapshot(st);
    else await loadStatus();
    setPill(els.pairBadge, "Connected ✓", "ok");
    setMsg(els.pairMsg, "Key saved ✓ — you're connected. Thank you!", "ok");
    addActivity("Community account connected ✓", "match");
    logTech("info", "Manual Aesir key saved");
  } catch (e) {
    setMsg(els.pairMsg, e.message, "err");
    logTech("error", `Saving Aesir key failed: ${e.message}`);
  } finally {
    els.saveAesirKey.disabled = false;
  }
}

/* -------------------------------------------------------------- providers */

/* Built-in fallback (neutral curated order, spec 02 §3.3) used only if the
   local server hasn't answered /aesir/providers yet. OpenRouter first,
   Meta Ember in its neutral position — nothing is pre-selected. Ids MUST
   match the server registry (providers.ts `AESIR_PROVIDERS[].id`) so the
   per-provider badge merge in applyConfigView keys correctly without
   relying on the server's alias map. */
const FALLBACK_PROVIDERS = [
  { id: "openrouter", provider_id: "openrouter", name: "OpenRouter", company: "OpenRouter", env_vars: ["OPENROUTER_API_KEY"], models: [], connected: false, custom: { base_url_editable: false, model_input: true } },
  { id: "opencode_go", provider_id: "opencode_go", name: "OpenCode Go", company: "OpenCode", env_vars: ["OPENCODE_API_KEY"], models: [], connected: false, custom: { base_url_editable: false, model_input: true } },
  { id: "gemini", provider_id: "gemini", name: "Google Gemini", company: "Google", env_vars: ["GOOGLE_GENERATIVE_AI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY"], models: [], connected: false, custom: { base_url_editable: false, model_input: true } },
  { id: "anthropic", provider_id: "anthropic", name: "Anthropic Claude", company: "Anthropic", env_vars: ["ANTHROPIC_API_KEY"], models: [{ id: "claude-sonnet-4-5", name: "claude-sonnet-4-5" }], connected: false, custom: { base_url_editable: false, model_input: true } },
  { id: "openai", provider_id: "openai", name: "OpenAI", company: "OpenAI", env_vars: ["OPENAI_API_KEY"], models: [], connected: false, custom: { base_url_editable: false, model_input: true } },
  { id: "deepseek", provider_id: "deepseek", name: "DeepSeek", company: "DeepSeek", env_vars: ["DEEPSEEK_API_KEY"], models: [], connected: false, custom: { base_url_editable: false, model_input: true } },
  {
    id: "meta_ember", provider_id: "meta_ember", name: "Meta AI — Ember 1.1", company: "Meta",
    base_url: "https://api.meta.ai/v1", env_vars: ["META_API_KEY", "META_MODEL_API_KEY"],
    default_model: "muse-ember-1.1", models: [{ id: "muse-ember-1.1", name: "Muse Ember 1.1" }],
    connected: false, promotion: null, restrictions: [], custom: { base_url_editable: false, model_input: true },
  },
  { id: "custom", provider_id: "custom", name: "Custom (OpenAI-compatible)", company: "Custom", models: [], connected: false, custom: { base_url_editable: true, model_input: true } },
];

function normaliseModels(row) {
  const raw = Array.isArray(row.models) ? row.models : [];
  const out = [];
  for (const m of raw) {
    if (typeof m === "string" && m.trim()) {
      out.push({ id: m.trim(), label: m.trim() });
    } else if (m && typeof m === "object") {
      const id = String(pick(m, ["id", "model_id", "modelID", "model"]) ?? "").trim();
      if (!id) continue;
      out.push({ id, label: String(pick(m, ["name", "label", "title"]) ?? id) });
    }
  }
  return out;
}

function normaliseProvider(row) {
  const id = String(row.provider_id ?? row.id ?? "").trim();
  if (!id) return null;
  return {
    id,
    name: String(row.name ?? id),
    company: String(row.company ?? ""),
    base_url: String(row.base_url ?? row.baseURL ?? ""),
    env_vars: Array.isArray(row.env_vars) ? row.env_vars.map(String) : [],
    default_model: row.default_model ? String(row.default_model) : "",
    models: normaliseModels(row),
    connected: Boolean(row.connected ?? row.has_api_key ?? row.hasApiKey),
    custom: {
      base_url_editable: Boolean(row.custom && row.custom.base_url_editable),
      model_input: !(row.custom && row.custom.model_input === false),
    },
    raw: row,
  };
}

function currentProvider() {
  return state.providers.find((p) => p.id === els.providerSelect.value) || null;
}

function currentModelId() {
  const custom = els.modelCustom.value.trim();
  if (custom) return custom;
  return els.modelSelect.value || "";
}

/** Subtle status line under the model picker (Tier 2/3). */
function setModelHint(text) {
  if (els.modelHint) els.modelHint.textContent = text ? scrub(text) : "";
}

/** Default hint for the current provider (built-in list posture). */
function defaultModelHint(provider) {
  if (!provider) return "Choose an AI provider above, then pick a model — or type any model id below.";
  const n = Array.isArray(provider.models) ? provider.models.length : 0;
  if (n > 0) return `Using built-in list (${n} model${n === 1 ? "" : "s"}) — enter a key & press ↻ Refresh for live models.`;
  return "No built-in models yet — enter a key & press ↻ Refresh, or type any model id below.";
}

function renderModels(provider, preferredModel = "", source = "") {
  const models = provider ? provider.models : [];
  const prev = preferredModel || currentModelId();
  els.modelSelect.replaceChildren();
  if (!provider) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "Choose an AI provider first…";
    els.modelSelect.appendChild(opt);
    els.modelSelect.value = "";
    setModelHint("");
    return;
  }
  if (models.length === 0) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "Models load from your provider — or type one below";
    els.modelSelect.appendChild(opt);
    els.modelSelect.value = "";
    setModelHint(defaultModelHint(provider));
    return;
  }
  for (const m of models) {
    const opt = document.createElement("option");
    opt.value = m.id;
    opt.textContent = m.label;
    if (m.id === prev) opt.selected = true;
    els.modelSelect.appendChild(opt);
  }
  const valid = models.some((m) => m.id === prev);
  const fallback = provider && provider.default_model && models.some((m) => m.id === provider.default_model)
    ? provider.default_model
    : models[0].id;
  els.modelSelect.value = valid ? prev : fallback;
  if (source === "live") {
    setModelHint(`${models.length} live model${models.length === 1 ? "" : "s"} loaded from endpoint`);
  } else if (source === "remote") {
    setModelHint(`${models.length} models loaded from the Project Aesir catalog — press ↻ Refresh for live models`);
  } else {
    setModelHint(defaultModelHint(provider));
  }
}

/** Replace a provider's model list with live ids and re-render the picker. */
function applyLiveModels(provider, ids, source = "live") {
  if (!provider || !Array.isArray(ids) || ids.length === 0) return false;
  const wanted = currentModelId();
  provider.models = ids.map((id) => ({ id: String(id), label: String(id) }));
  renderModels(provider, wanted, source);
  return true;
}

/**
 * Per-provider onboarding guide (neutral, signup links + expected prefix).
 * Rendered whenever ANY provider is selected; no provider is promoted.
 */
const PROVIDER_GUIDES = {
  openrouter: {
    url: "https://openrouter.ai/keys", label: "openrouter.ai/keys",
    text: "One account for many models (both free & paid options). Your key starts with sk-or-… — paste it below, then press Test Key to load live models.",
  },
  opencode_go: {
    url: "https://opencode.ai", label: "opencode.ai",
    text: "Use your OpenCode Go subscription API key from your OpenCode workspace — paste it below, then press Test Key.",
  },
  gemini: {
    url: "https://aistudio.google.com/app/apikey", label: "Google AI Studio",
    text: "Free key from Google AI Studio (starts with AIza…) — paste it below and press Test Key to load live Gemini models (including gemini-3.8-flash), or type any model in Custom model.",
  },
  anthropic: {
    url: "https://console.anthropic.com/settings/keys", label: "Anthropic Console",
    text: "Anthropic Console API key (starts with sk-ant-…, needs API credits) — paste it below, then press Test Key.",
  },
  openai: {
    url: "https://platform.openai.com/api-keys", label: "OpenAI Platform",
    text: "OpenAI Platform API key (starts with sk-…, needs API credits) — paste it below, then press Test Key.",
  },
  deepseek: {
    url: "https://platform.deepseek.com/api_keys", label: "DeepSeek Platform",
    text: "DeepSeek API key (starts with sk-…) from the DeepSeek API platform — paste it below, then press Test Key.",
  },
  meta_ember: {
    url: "https://dev.meta.ai", label: "dev.meta.ai",
    text: "Paste your Meta API key below when you're ready, then press Test Key to confirm it works.",
  },
  custom: {
    url: "http://127.0.0.1:11434/v1", label: "your endpoint",
    text: "Any OpenAI-compatible endpoint (e.g. Ollama http://127.0.0.1:11434/v1, LM Studio, vLLM, or a proxy) — enter the Base URL + Model name below, then press Test Key.",
  },
};

function renderProviderGuide(p) {
  const box = els.providerGuide;
  if (!box) return;
  if (!p) {
    box.hidden = true;
    box.replaceChildren();
    return;
  }
  const guide = PROVIDER_GUIDES[p.id] || null;
  box.hidden = false;
  box.replaceChildren();
  const lead = document.createElement("span");
  lead.textContent = guide
    ? `${p.name}: ${guide.text} Get a key at `
    : `${p.name} — paste your API key below (saved securely on this computer, never sent to Project Aesir), then press Test Key. Get a key at `;
  box.appendChild(lead);
  if (guide) {
    const a = document.createElement("a");
    a.href = guide.url;
    a.target = "_blank";
    a.rel = "noopener";
    a.textContent = `${guide.label} ↗`;
    box.appendChild(a);
  }
}

function updateProviderChrome() {
  const p = currentProvider();
  // Per-provider guide ONLY when that provider is selected (neutral box).
  renderProviderGuide(p);

  const showBase = Boolean(p && (p.custom.base_url_editable || p.id === "custom"));
  els.customBaseRow.hidden = !showBase;
  if (showBase && p.base_url && !els.customBaseUrl.value) els.customBaseUrl.value = p.base_url;

  const saved = Boolean(p && p.connected);
  els.keySavedBadge.hidden = !saved;

  if (!p) {
    els.providerHelp.textContent = "Pick any provider above — your key and models are remembered per provider, so you can switch freely anytime.";
    return;
  }
  if (saved) {
    els.providerHelp.textContent = `✓ ${p.name} is connected — your saved key is used automatically. Type a new key only to replace it.`;
  } else if (p.env_vars.length) {
    els.providerHelp.textContent = `Paste a ${p.name} key (${p.env_vars.join(" / ")}) — saved securely on this computer, never shown again.`;
  } else {
    els.providerHelp.textContent = `Paste your ${p.name} key — saved securely on this computer, never shown again.`;
  }
}

function renderProviders(rows, selected) {
  state.providers = rows;
  const prevId = els.providerSelect.value;
  els.providerSelect.replaceChildren();
  // Neutral placeholder: NO provider is pre-selected by default. This only
  // shows as the active choice when no provider is configured yet; saved
  // selections (any provider, incl. meta_ember) still load normally below.
  const placeholder = document.createElement("option");
  placeholder.value = "";
  placeholder.textContent = "Choose an AI provider…";
  els.providerSelect.appendChild(placeholder);
  for (const p of rows) {
    const opt = document.createElement("option");
    opt.value = p.id;
    opt.textContent = p.connected ? `${p.name} ✓` : p.name;
    els.providerSelect.appendChild(opt);
  }
  const wanted = (selected && selected.provider_id) || prevId || "";
  els.providerSelect.value = rows.some((p) => p.id === wanted) ? wanted : "";
  const provider = currentProvider();
  renderModels(provider, provider && selected && selected.model_id ? String(selected.model_id) : "");
  updateProviderChrome();
}

async function loadProviders() {
  try {
    const payload = await api("/aesir/providers", { timeoutMs: 20000 });
    const d = unwrap(payload);
    const rawRows = Array.isArray(d.providers) ? d.providers : Array.isArray(d) ? d : [];
    const rows = rawRows.map(normaliseProvider).filter(Boolean);
    if (rows.length === 0) throw new Error("empty provider list");
    renderProviders(rows, d.selected ?? null);
    logTech("info", `Loaded ${rows.length} AI providers`);
  } catch (e) {
    logTech("info", `Provider list from server unavailable (${e.message}) — showing built-in list.`);
    renderProviders(FALLBACK_PROVIDERS.map(normaliseProvider).filter(Boolean), { provider_id: "", model_id: "" });
  }
  // Merge redacted saved-state (has_api_key) from /aesir/config.
  await refreshConfigState({ quiet: true });
}

/** GET /aesir/config — redacted effective config; updates "Saved ✓" only. */
async function refreshConfigState({ quiet = false } = {}) {
  try {
    const payload = await api("/aesir/config", { timeoutMs: 15000 });
    const d = unwrap(payload);
    applyConfigView(d);
    return d;
  } catch (e) {
    if (!quiet) logTech("info", `Saved config unavailable: ${e.message}`);
    return null;
  }
}

function applyConfigView(d) {
  if (!d || typeof d !== "object") return;
  const provMap = d.providers && typeof d.providers === "object" ? d.providers : null;
  if (provMap) {
    for (const p of state.providers) {
      const entry = provMap[p.id];
      if (entry && (entry.has_api_key === true || entry.configured === true && entry.has_api_key !== false)) {
        if (entry.has_api_key === true) p.connected = true;
      }
    }
    // Refresh option labels with ✓ for connected providers.
    const current = els.providerSelect.value;
    for (const opt of els.providerSelect.options) {
      const row = state.providers.find((p) => p.id === opt.value);
      if (row) opt.textContent = row.connected ? `${row.name} ✓` : row.name;
    }
    els.providerSelect.value = current;
  }
  updateProviderChrome();
}

/**
 * Persist the current selection (and optionally a freshly typed key).
 * Key material goes only into this request body — never into the page,
 * logs, or the config file (the server stores it in its credential store).
 */
async function persistSelection({ apiKey = "" } = {}) {
  const provider = currentProvider();
  const pid = provider ? provider.id : els.providerSelect.value;
  const mid = currentModelId();
  if (!pid) return null;

  const body = {};
  if (pid && mid) body.default_model = { provider_id: pid, model_id: mid, variant: null };

  const baseUrl = els.customBaseUrl.value.trim();
  const customModel = els.modelCustom.value.trim();
  const isCustomRow = Boolean(provider && (provider.custom.base_url_editable || provider.id === "custom"));

  if (isCustomRow && (baseUrl || mid)) {
    body.provider = {
      id: pid,
      name: provider ? provider.name : "Custom (OpenAI-compatible)",
      package: "@opencode/ai/providers/openai-compatible",
      ...(baseUrl ? { base_url: baseUrl } : {}),
      ...(mid ? { models: { [mid]: { name: mid, model_id: mid } } } : {}),
    };
  } else if (customModel) {
    body.provider = {
      id: pid,
      models: { [customModel]: { name: customModel, model_id: customModel } },
    };
  }

  if (state.gameFolder) body.game_dir = state.gameFolder;
  if (apiKey) body.api_key = apiKey;

  const payload = await api("/aesir/config", { method: "POST", body, timeoutMs: 30000 });
  const d = unwrap(payload);
  // The field is cleared by the caller after success; never echo the key.
  applyConfigView(d);
  return d;
}

function persistSoon() {
  if (state.applyingRemote) return;
  clearTimeout(state.persistTimer);
  state.persistTimer = setTimeout(async () => {
    if (state.running) return; // switch after stopping (server enforces this too)
    try {
      await persistSelection();
    } catch (e) {
      logTech("info", `Saving your choice for next time: ${e.message}`);
    }
  }, 400);
}

const TEST_ERRORS = {
  auth_failed: "That key wasn't accepted — double-check you pasted the whole key.",
  billing_or_forbidden: "The provider refused the request (billing or permission) — check their dashboard.",
  model_not_found: "That model id wasn't found at this provider — try another model.",
  rate_limited: "Rate limited — wait a moment and try again.",
  network_error: "Couldn't reach the provider — check the base URL and your connection.",
  timeout: "That took too long — please try again.",
};

// __AESIR_PROVIDER_STALE_BEGIN__
/** Stale-guard for provider/model requests (model refresh + connection test). */
function providerSelectionSnapshot() {
  return [
    els.providerSelect ? els.providerSelect.value : '',
    currentModelId(),
    els.customBaseUrl ? els.customBaseUrl.value.trim() : '',
    els.apiKey ? els.apiKey.value.trim() : ''
  ].join(String.fromCharCode(0));
}
function providerRequestGenKey(kind) {
  return kind === 'models' ? 'modelsRequestGen' : 'testRequestGen';
}
function beginProviderRequest(kind) {
  const genKey = providerRequestGenKey(kind);
  state[genKey] = (state[genKey] || 0) + 1;
  return { gen: state[genKey], selection: providerSelectionSnapshot() };
}
function ownsProviderRequest(kind, token) {
  if (!token) return false;
  return state[providerRequestGenKey(kind)] === token.gen;
}
function isCurrentProviderRequest(kind, token) {
  return ownsProviderRequest(kind, token) && providerSelectionSnapshot() === token.selection;
}
// __AESIR_PROVIDER_STALE_END__
/** Tier 2/3: ask the server for the live model list and repaint the picker. */
async function refreshLiveModels({ quiet = false } = {}) {
  const provider = currentProvider();
  const pid = provider ? provider.id : els.providerSelect.value;
  if (!pid) {
    if (!quiet) setMsg(els.providerMsg, "Pick a provider first, then press ↻ Refresh.", "warn");
    return null;
  }
  const body = { provider_id: pid };
  const baseUrl = els.customBaseUrl.value.trim();
  if (!els.customBaseRow.hidden && baseUrl) body.base_url = baseUrl;
  const typedKey = els.apiKey.value.trim();
  if (typedKey) body.api_key = typedKey; // ephemeral: used server-side, never stored here
  const requestToken = beginProviderRequest('models');
  if (els.btnRefreshModels) els.btnRefreshModels.disabled = true;
  try {
    const payload = await api("/aesir/providers/models", { method: "POST", body, timeoutMs: 30000 });
    if (!isCurrentProviderRequest('models', requestToken)) return null;
    const d = unwrap(payload);
    const ids = Array.isArray(d.models) ? d.models.map((m) => String(m)).filter(Boolean) : [];
    const source = d.source === "live" || d.source === "remote" ? d.source : "bundled";
    if (provider && ids.length > 0 && applyLiveModels(provider, ids, source)) {
      setModelHint(
        source === "live"
          ? `${ids.length} live model${ids.length === 1 ? "" : "s"} loaded from endpoint`
          : `${ids.length} model${ids.length === 1 ? "" : "s"} loaded`,
      );
      logTech("info", `Refreshed ${ids.length} models for ${pid} (${source})`);
      return d;
    }
    if (!quiet && d.message) setModelHint(scrub(d.message));
    return d;
  } catch (e) {
    if (!isCurrentProviderRequest('models', requestToken)) return null;
    if (!quiet) setModelHint(`Live refresh unavailable: ${e.message} — type any model id below.`);
    logTech("info", `Live model refresh unavailable for ${pid}: ${e.message}`);
    return null;
  } finally {
    if (els.btnRefreshModels && ownsProviderRequest('models', requestToken)) els.btnRefreshModels.disabled = false;
  }
}

async function testConnection() {
  const provider = currentProvider();
  const pid = provider ? provider.id : els.providerSelect.value;
  if (!pid) {
    setMsg(els.providerMsg, "Pick a provider first.", "warn");
    return;
  }
  const requestToken = beginProviderRequest('test');
  els.testProvider.disabled = true;
  setMsg(els.providerMsg, "Testing your connection…");
  const body = { provider_id: pid, probe: "models" };
  const mid = currentModelId();
  if (mid) body.model_id = mid;
  const baseUrl = els.customBaseUrl.value.trim();
  if (!els.customBaseRow.hidden && baseUrl) body.base_url = baseUrl;
  const typedKey = els.apiKey.value.trim();
  if (typedKey) body.api_key = typedKey; // ephemeral: tested, not persisted here

  try {
    const payload = await apiAny(["/aesir/providers/test"], { method: "POST", body, timeoutMs: 30000 });
    if (!isCurrentProviderRequest('test', requestToken)) return;
    const d = unwrap(payload);
    if (d.ok) {
      // Tier 2: the models probe hands back the live ids — paint them now.
      const discovered = Array.isArray(d.models) ? d.models.map((m) => String(m)).filter(Boolean) : [];
      if (provider && discovered.length > 0) applyLiveModels(provider, discovered, "live");
      const bits = [];
      if (d.status) bits.push(`HTTP ${d.status}`);
      if (typeof d.latency_ms === "number") bits.push(`${Math.round(d.latency_ms)} ms`);
      if (typeof d.models_seen === "number") bits.push(`${d.models_seen} models seen`);
      if (d.probe_used) bits.push(`via ${d.probe_used}`);
      setMsg(els.providerMsg, `Connected ✓${bits.length ? ` (${bits.join(" · ")})` : ""} — you're all set.`, "ok");
      // A passing test means the (possibly replaced) key works — the fatal
      // banner from an earlier rejection no longer applies.
      hideFatalBanner();
      logTech("info", `Connection test OK for ${pid}${bits.length ? ` (${bits.join(", ")})` : ""}`);
      // Auto-refresh the full list (no-op quietly if the endpoint is down).
      void refreshLiveModels({ quiet: true });
    } else {
      const friendly = TEST_ERRORS[d.error_code] || d.message || "The test didn't pass.";
      setMsg(els.providerMsg, friendly, "err");
      logTech("error", `Connection test failed for ${pid}: ${scrub(friendly)}`);
    }
  } catch (e) {
    if (!isCurrentProviderRequest('test', requestToken)) return;
    const friendly = TEST_ERRORS[e.code] || e.message;
    setMsg(els.providerMsg, friendly, "err");
    logTech("error", `Connection test failed for ${pid}: ${friendly}`);
  } finally {
    if (ownsProviderRequest('test', requestToken)) els.testProvider.disabled = false;
  }
}

async function saveKeyFlow() {
  const key = els.apiKey.value.trim();
  const provider = currentProvider();
  if (!key) {
    if (provider && provider.connected) {
      setMsg(els.providerMsg, "A key is already saved ✓ — type a new one only to replace it.", "ok");
    } else {
      setMsg(els.providerMsg, "Paste your API key first, then press Save key.", "warn");
      els.apiKey.focus();
    }
    return;
  }
  els.saveKey.disabled = true;
  setMsg(els.providerMsg, "Saving your key securely…");
  try {
    await persistSelection({ apiKey: key });
    els.apiKey.value = "";
    els.keySavedBadge.hidden = false;
    if (provider) provider.connected = true;
    updateProviderChrome();
    setMsg(els.providerMsg, "Key saved ✓ — now testing it…");
    logTech("info", `API key saved for ${provider ? provider.id : "provider"} (value not shown)`);
    await testConnection();
    // Auto-refresh models with the freshly saved key (quiet on failure).
    await refreshLiveModels({ quiet: true });
  } catch (e) {
    setMsg(els.providerMsg, e.message, "err");
    logTech("error", `Saving your key failed: ${e.message}`);
  } finally {
    els.saveKey.disabled = false;
  }
}

/* ----------------------------------------------------------- status/snapshot */

function renderPool(pool, identity) {
  const p = pool && typeof pool === "object" ? pool : {};
  if (p.phase === "pausing" || p.phase === "paused") {
    state.matchFlashUntil = 0;
    state.assistFlashUntil = 0;
  }
  const running = p.running === true || p.phase === "running";
  const phase = String(p.phase ?? (running ? "running" : "paused"));
  const wasRunning = state.running;
  state.running = running;
  state.phase = running ? "running" : phase === "pausing" ? "pausing" : phase;
  // Session clock: start on the false→true edge, bank elapsed on true→false.
  if (running && !wasRunning) {
    state.sessionStartAt = Date.now();
  } else if (!running && wasRunning) {
    if (state.sessionStartAt) state.sessionAccumMs += Date.now() - state.sessionStartAt;
    state.sessionStartAt = 0;
  }
  // Community polling cadence + ACTIVE HELPERS floor follow the run edge:
  // 15s while helping / 30s idle, and the tile refreshes the very moment
  // Start/Stop flips so it never disagrees with what we just did.
  if (running !== wasRunning) {
    armProgressPoll();
    updateTiles();
  }

  if (typeof p.matches === "number") state.counters.matches = p.matches;
  if (typeof p.bytes === "number") state.counters.bytes = p.bytes;
  if (typeof p.assists === "number") state.counters.assists = p.assists;
  if (typeof p.attempts === "number" && Number.isFinite(p.attempts)) {
    state.checksTotal = Math.max(state.checksTotal, p.attempts);
  }
  if (typeof p.api_calls === "number" && Number.isFinite(p.api_calls)) {
    state.apiCallsTotal = Math.max(state.apiCallsTotal, p.api_calls);
  }
  // Token meter + latest quip (status.pool / SSE snapshot contract).
  // ingestTokens also unwraps nested pool/status shapes and surfaces
  // latest_quip from status.pool, SSE snapshot and SSE progress/quip alike.
  ingestTokens(p);
  // Pool-wide fatal (e.g. rejected API key) rides along on the pool in
  // status/snapshot too — surface it in the loud banner, not just zeros.
  const poolFatal = typeof p.fatal === "string" ? p.fatal : "";
  if (poolFatal.trim()) showFatalBanner(poolFatal);
  if (running) {
    state.stopReason = "";
  } else if (typeof p.stop_reason === "string" && p.stop_reason.trim()) {
    state.stopReason = p.stop_reason.trim();
  }
  // "Just matched / just assisted" flashes for the velocity commentary.
  if (typeof p.matches === "number") {
    if (p.matches > state.lastMatchCount) state.matchFlashUntil = Date.now() + 8000;
    state.lastMatchCount = Math.max(state.lastMatchCount, p.matches);
  }
  if (typeof p.assists === "number") {
    if (p.assists > state.lastAssistCount) state.assistFlashUntil = Date.now() + 8000;
    state.lastAssistCount = Math.max(state.lastAssistCount, p.assists);
  }
  // Live helper cards from the real worker slots when the snapshot has them;
  // otherwise keep the optimistic/existing cards (never blank out while running).
  if (Array.isArray(p.workers)) {
    if (p.workers.length > 0) {
      state.workerSlots = mergeWorkerSlots(p.workers);
      state.workersKnown = true;
    } else if (!running) {
      state.workerSlots = [];
      state.workersKnown = false;
    }
  }
  if (running && state.workerSlots.length === 0) {
    state.workerSlots = Array.from(
      { length: readWorkerCount() },
      (_, i) => emptySlot(i + 1),
    );
  }
  // Keep the promoted Helpers selector disabled while the pool runs (server
  // fixes the count at start) and re-enable it the moment the pool stops.
  syncWorkerCountInputs();
  updateTiles();
  renderTokenMeter();
  renderHelperCards();
  pushGraph();
  if (graph) {
    try { graph.setRunning(running && state.phase !== "pausing"); } catch { /* decorative */ }
  }

  // F-04: only adopt server caps when they differ from the inputs' current
  // values AND the user hasn't just typed a new value (activeElement guard
  // above covers focus; while running, caps are read-only context). The
  // server now seeds pool.caps from the persisted config when idle, so
  // saved values round-trip instead of snapping back to 200/50.
  const caps = p.caps && typeof p.caps === "object" ? p.caps : null;
  if (caps) {
    if (Number.isFinite(caps.max_api_calls_session) && document.activeElement !== els.capApiCalls) {
      if (els.capApiCalls.value !== String(caps.max_api_calls_session)) {
        els.capApiCalls.value = String(caps.max_api_calls_session);
      }
    }
    if (Number.isFinite(caps.max_matches_session) && document.activeElement !== els.capMatches) {
      if (els.capMatches.value !== String(caps.max_matches_session)) {
        els.capMatches.value = String(caps.max_matches_session);
      }
    }
  }

  if (state.phase === "pausing") {
    setPill(els.poolBadge, "Pausing…", "warn");
    els.startStop.disabled = true;
    els.startStop.textContent = "Stopping…";
    els.startStop.className = "btn btn-primary btn-xl";
  } else if (running) {
    setPill(els.poolBadge, "● Helping now", "ok");
    els.startStop.disabled = false;
    els.startStop.textContent = "■ Stop Helping";
    els.startStop.className = "btn btn-danger btn-xl";
    const who = identity && identity.provider_id ? ` with ${identity.provider_id}` : "";
    els.startHint.textContent = `Helping now${who} — thank you! Unfinished work is always handed back cleanly when you stop.`;
  } else {
    setPill(els.poolBadge, state.phase === "paused" ? "Paused" : "Idle", "");
    els.startStop.disabled = false;
    els.startStop.textContent = "▶ Start Helping";
    els.startStop.className = "btn btn-primary btn-xl";
    els.startHint.textContent = state.stopReason
      ? state.stopReason
      : "One button does the rest. You can stop anytime — unfinished work is always handed back cleanly, no penalty.";
  }

  // Sync provider/model selects from the running identity (without persisting).
  if (identity && identity.provider_id && !state.running) {
    const row = state.providers.find((r) => r.id === identity.provider_id);
    if (row && els.providerSelect.value !== row.id) {
      state.applyingRemote = true;
      els.providerSelect.value = row.id;
      renderModels(row, identity.model_id ? String(identity.model_id) : "");
      updateProviderChrome();
      state.applyingRemote = false;
    }
  }
}

function renderAccount(account) {
  if (!account || typeof account !== "object") return;
  state.account = account;
  const claims = Array.isArray(account.claims) ? account.claims.length : 0;
  const verifiedTotal = Number(account.verified_7d ?? 0) || 0;
  const verifiedBytes = typeof account.verified_bytes === "number" && Number.isFinite(account.verified_bytes)
    ? Math.max(0, Math.round(account.verified_bytes))
    : null;
  const coCredited = typeof account.co_credited === "number" && Number.isFinite(account.co_credited)
    ? Math.max(0, Math.round(account.co_credited))
    : null;
  if (els.accountRecordBar && (account.handle || account.tier)) {
    const parts = [];
    if (account.handle) parts.push(`@${account.handle}`);
    if (account.tier) {
      const cap = typeof account.max_claims === "number" && account.max_claims > 0
        ? ` (up to ${account.max_claims} helpers)`
        : "";
      parts.push(`${account.tier} tier${cap}`);
    }
    const totals = [`${fmtInt(verifiedTotal)} verified`];
    if (verifiedBytes !== null) totals.push(formatBytes(verifiedBytes));
    if (coCredited !== null && coCredited > 0) totals.push(`${fmtInt(coCredited)} co-credits`);
    if (els.accountRecordSummary) {
      els.accountRecordSummary.textContent = `${parts.join(" · ")} — All-time on server: ${totals.join(" · ")}`;
    }
    els.accountRecordBar.hidden = false;
  }
  updateTiles();
  updateHelpersHint();
  const sig = [account.handle, account.tier, claims, account.paused_until, verifiedTotal, verifiedBytes, coCredited].join("|");
  if (sig !== state.accountSig) {
    state.accountSig = sig;
    const bits = [];
    if (account.handle) bits.push(`@${account.handle}`);
    if (account.tier) bits.push(String(account.tier));
    if (verifiedTotal > 0) bits.push(`${fmtInt(verifiedTotal)} verified all-time`);
    if (verifiedBytes !== null && verifiedBytes > 0) bits.push(formatBytes(verifiedBytes));
    if (coCredited !== null && coCredited > 0) bits.push(`${fmtInt(coCredited)} co-credits`);
    if (bits.length) logTech("info", `Community account: ${bits.join(" · ")}`);
  }
}

function renderSnapshot(status) {
  if (!status || typeof status !== "object") return;
  if (status.setup) {
    // /aesir/setup/status carries cl_ready / dxsdk_ready / downloads_dir at
    // the top level; merge them onto the nested setup view when present so
    // renderKit's missing-piece hints stay accurate on every path.
    const merged = { ...status.setup };
    for (const k of ["cl_ready", "dxsdk_ready", "downloads_dir", "toolchain_ok"]) {
      if (merged[k] === undefined && status[k] !== undefined) merged[k] = status[k];
    }
    if (merged.downloads_dir === undefined && status.setup.downloads_dir !== undefined) merged.downloads_dir = status.setup.downloads_dir;
    if (merged.toolchain_ok === undefined && status.setup.toolchainOk !== undefined) merged.toolchain_ok = status.setup.toolchainOk;
    if (merged.toolchain_ok === undefined && merged.ok !== undefined) merged.toolchain_ok = merged.ok === true && merged.stage === "done";
    renderKit(merged);
    if (status.setup.game) renderGame(status.setup.game);
  }
  if (status.pairing || status.account) renderPairing(status.pairing, status.account);
  renderAccount(status.account);
  if (status.pool || status.identity) renderPool(status.pool, status.identity);
  const pairHeld = status.pairing && (status.pairing.state === "paired" || status.pairing.key_hint);
  if (pairHeld && status.pairing.state !== "awaiting") {
    els.pairBox.hidden = true;
    els.setupKit.textContent = "Set Up Automatically";
    els.setupKit.disabled = false;
  }
}

async function loadStatus() {
  try {
    const payload = await api("/aesir/status", { timeoutMs: 20000 });
    const st = unwrap(payload);
    if (st && typeof st === "object" && (st.setup || st.pool || st.pairing)) {
      renderSnapshot(st);
      return st;
    }
  } catch (e) {
    logTech("info", `Status snapshot unavailable: ${e.message}`);
  }
  return null;
}

/* --------------------------------------------------------------- start/stop */

function parseCount(input, fallback, min, max) {
  const n = parseInt(input && input.value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

async function startHelping() {
  if (state.pendingStart) return;
  // Pressing Start Helping is a fresh attempt — any fatal banner from a
  // previous session is stale the moment the user retries.
  hideFatalBanner();
  state.pendingStart = true;
  els.startStop.disabled = true;
  els.startStop.textContent = "Starting…";
  syncWorkerCountInputs();

  // Neutral default: with no provider chosen there is nothing to start —
  // ask the user to pick one instead of silently assuming Meta Ember.
  if (!els.providerSelect.value) {
    state.pendingStart = false;
    els.startStop.disabled = false;
    els.startStop.textContent = "▶ Start Helping";
    setMsg(els.providerMsg, "Choose an AI provider first, then press Start Helping.", "warn");
    els.providerSelect.focus();
    return;
  }

  const provider = currentProvider();
  const pid = provider ? provider.id : els.providerSelect.value;
  const mid = currentModelId();
  const workers = readWorkerCount();
  // Instantly alive: cards, pill, graph heartbeat and feed respond to the
  // click itself — before the server snapshot / first SSE event arrives.
  state.stopReason = "";
  beginSessionUI(workers);
  addActivity("Starting your helpers — claiming your first function…", "progress");
  const maxApiCalls = parseCount(els.capApiCalls, 2000, 0, 1000000);
  const maxMatches = parseCount(els.capMatches, 50, 0, 100000);

  try {
    // Remember the choice (and a freshly typed key) before starting.
    const typedKey = els.apiKey.value.trim();
    try {
      await persistSelection({ apiKey: typedKey });
      if (typedKey) {
        els.apiKey.value = "";
        els.keySavedBadge.hidden = false;
        if (provider) provider.connected = true;
        updateProviderChrome();
      }
    } catch (e) {
      logTech("info", `Couldn't save your choice first (${e.message}) — starting anyway.`);
    }

    const body = { workers, max_api_calls_session: maxApiCalls, max_matches_session: maxMatches };
    if (pid) body.provider_id = pid;
    if (mid) body.model_id = mid;
    const baseUrl = els.customBaseUrl.value.trim();
    if (!els.customBaseRow.hidden && baseUrl) body.base_url = baseUrl;

    await apiAny(["/aesir/worker/start"], { method: "POST", body, timeoutMs: 60000 });

    renderPool({ running: true, phase: "running" }, { provider_id: pid, model_id: mid });
    addActivity("You're helping now — recovered functions will appear live below. Thank you!", "match");
    logTech("info", `Started helping (${pid}${mid ? `:${mid}` : ""}, ${workers} worker${workers === 1 ? "" : "s"})`);
    loadProgress().catch(() => {});
  } catch (e) {
    let startErrBanner = "";
    if (e instanceof ApiError && e.status === 409 && /setup/i.test(e.message)) {
      startErrBanner = e.message || "Finish steps 1–2 above, then press Start Helping.";
      setMsg(els.kitMsg, startErrBanner, "warn");
      addActivity(`Almost there — ${startErrBanner}`, "error");
    } else if (e instanceof ApiError && e.status === 409) {
      setMsg(els.providerMsg, e.message, "warn");
      addActivity("Already helping — press Stop Helping if you'd like a break.", "progress");
    } else {
      startErrBanner = `Couldn't start: ${e.message}`;
      setMsg(els.providerMsg, e.message, "err");
      addActivity(startErrBanner, "error");
    }
    logTech("error", `Start failed: ${e.message}`);
    await loadStatus();
    // Surface the rejection right next to Start Helping (never silently
    // scrolled off-screen in Step 2) and keep it visible past loadStatus().
    if (startErrBanner) {
      showFatalBanner(startErrBanner);
      if (els.startHint) els.startHint.textContent = startErrBanner;
    }
  } finally {
    state.pendingStart = false;
    els.startStop.disabled = false;
    syncWorkerCountInputs();
    if (!state.running) {
      els.startStop.textContent = "▶ Start Helping";
      els.startStop.className = "btn btn-primary btn-xl";
      if (graph) { try { graph.setRunning(false); } catch { /* decorative */ } }
      updateLiveStatus();
      renderHelperCards();
    }
  }
}

async function stopHelping() {
  const previousRunning = state.running;
  const previousPhase = state.phase;
  els.startStop.disabled = true;
  els.startStop.textContent = "Stopping…";
  setPill(els.poolBadge, "Pausing…", "warn");
  state.phase = "pausing";
  updateLiveStatus();
  let stopSucceeded = false;
  let statusSnapshot = null;
  try {
    await apiAny(["/aesir/worker/stop"], { method: "POST", body: {}, timeoutMs: 30000 });
    stopSucceeded = true;
    addActivity("Pausing — handing unfinished work back cleanly…", "progress");
    logTech("info", "Stop requested");
  } catch (e) {
    setMsg(els.providerMsg, e.message, "err");
    logTech("error", `Stop failed: ${e.message}`);
    statusSnapshot = await loadStatus();
  } finally {
    if (stopSucceeded) {
      renderPool({ running: false, phase: "paused" }, null);
    } else if (!statusSnapshot?.pool && state.phase === "pausing") {
      // Status unavailable: restore the pre-stop phase rather than
      // inventing a paused state the server never confirmed.
      renderPool(
        { running: previousRunning, phase: previousRunning ? (previousPhase === "pausing" ? "running" : previousPhase || "running") : previousPhase || "paused" },
        null,
      );
    }
    // loadStatus already rendered the authoritative snapshot. Keep a
    // reported pausing phase disabled until the next status update.
    els.startStop.disabled = state.phase === "pausing";
  }
}

function onStartStop() {
  if (state.pendingStart) return;
  if (state.running || state.phase === "pausing") stopHelping();
  else startHelping();
}

/* --------------------------------------------------------------------- SSE */

const SSE_KINDS = [
  "setup_progress", "setup_done", "pair_code", "pair_done", "status",
  "info", "tech", "error", "progress", "match", "assist", "account", "snapshot", "quip",
];

let eventSource = null;
let sseRetry = null;
let sseDelay = 1000;
let sseGeneration = 0;

function routeEvent(ev, eventType = "") {
  if (!ev || typeof ev !== "object") return;
  if (ev.id !== undefined && ev.id !== null) {
    const key = String(ev.id);
    if (state.seenEvents.has(key)) return;
    state.seenEvents.add(key);
    if (state.seenEvents.size > 1000) state.seenEvents.clear();
  }
  const kind = String(ev.kind || ev.type || (eventType && eventType !== "message" ? eventType : "") || "message");
  const message = scrub(ev.message || "");
  const ts = typeof ev.ts === "number" ? ev.ts : Date.now();

  switch (kind) {
    case "setup_progress": {
      const pct = Number(ev.pct ?? ev.percent ?? 0) || 0;
      setPill(els.kitBadge, "Setting up…", "gold");
      setBar(els.kitBar, els.kitFill, pct);
      els.kitPct.textContent = `${Math.round(pct)}%`;
      // Live download lines ([download] …) land verbatim in #kit-msg.
      if (message) setMsg(els.kitMsg, message);
      logTech("info", message || `Setup ${Math.round(pct)}%`);
      break;
    }
    case "setup_done": {
      stopSetupPoll();
      els.setupKit.disabled = false;
      els.setupKit.textContent = "Set Up Automatically";
      const failed = ev.ok === false || ev.stage === "failed";
      if (!failed && ev.ok) {
        // Never claim ready when the server says the toolchain is incomplete.
        if (ev.toolchain_ok === false) {
          setPill(els.kitBadge, "Incomplete", "warn");
          setMsg(els.kitMsg, message || "Setup finished but the toolchain isn't verified yet — press Set Up Automatically to finish (partial downloads resume automatically).", "warn");
          addActivity("Setup finished but incomplete — press Set Up Automatically to finish.", "progress");
        } else {
          setPill(els.kitBadge, "Ready ✓", "ok");
          setBar(els.kitBar, els.kitFill, 100);
          els.kitPct.textContent = "100%";
          setMsg(els.kitMsg, message || "Compiler & checker kit ready.", "ok");
          addActivity("Compiler & checker kit ready ✓", "match");
        }
      } else {
        setPill(els.kitBadge, "Setup hit a snag", "err");
        setMsg(els.kitMsg, message || "Setup didn't finish — press Set Up Automatically to try again (partial downloads resume automatically), or open the manual import panel below.", "err");
        if (/download|timed?\s*out|throttl|archive\.org|ECONN|network|fetch/i.test(message)) openManualInstallers();
        addActivity(`Setup hit a snag${message ? `: ${message}` : ""}`, "error");
      }
      logTech(ev.ok ? "info" : "error", `Setup done (ok=${Boolean(ev.ok)}): ${message}`);
      loadDownloads().catch(() => {});
      loadStatus().catch(() => {});
      break;
    }
    case "pair_code": {
      renderPairCode(String(ev.code ?? ev.user_code ?? ""), String(ev.url ?? ev.verification_url ?? ""));
      setPill(els.pairBadge, "Waiting for approval…", "gold");
      setMsg(els.pairMsg, "Enter the code on the approval page — it opens in your system browser.");
      logTech("info", `Pairing code issued${ev.code ? `: ${ev.code}` : ""}`);
      break;
    }
    case "pair_done": {
      if (ev.ok) {
        els.pairBox.hidden = true;
        setPill(els.pairBadge, "Connected ✓", "ok");
        setMsg(els.pairMsg, message || "Connected ✓ — thank you!", "ok");
        addActivity("Community account connected ✓", "match");
      } else {
        setPill(els.pairBadge, "Pairing failed", "err");
        setMsg(els.pairMsg, message || "Pairing didn't complete — press Connect with GitHub for a fresh code.", "warn");
        addActivity("GitHub pairing didn't complete — try again whenever you're ready.", "error");
      }
      logTech(ev.ok ? "info" : "error", `Pairing done (ok=${Boolean(ev.ok)}): ${message}`);
      loadStatus().catch(() => {});
      break;
    }
    case "status": {
      ingestTokens(ev);
      const st = String(ev.state ?? "");
      if (st === "running") {
        renderPool({ running: true, phase: "running" }, null);
        if (message) addActivity(message, "progress");
      } else if (st === "pausing") {
        setPill(els.poolBadge, "Pausing…", "warn");
        state.phase = "pausing";
        updateLiveStatus();
        if (message) addActivity(message, "progress");
      } else if (st === "paused") {
        state.matchFlashUntil = 0;
        state.assistFlashUntil = 0;
        const descriptive = message && !/^pool paused$/i.test(message.trim()) ? message.trim() : "";
        if (descriptive) state.stopReason = descriptive;
        renderPool({ running: false, phase: "paused", ...(descriptive ? { stop_reason: descriptive } : {}) }, null);
        if (descriptive) addActivity(descriptive, "progress");
        else if (message) addActivity(message, "progress");
        else addActivity("Paused — press Start Helping whenever you're ready.", "progress");
      }
      logTech("info", message || `Pool ${st}`);
      break;
    }
    case "match": {
      ingestTokens(ev, { phaseHint: "match" });
      state.matchFlashUntil = Date.now() + 10000;
      if (typeof ev.matches === "number") state.counters.matches = ev.matches;
      else state.counters.matches += 1;
      if (typeof ev.bytes_matched === "number") state.counters.bytes = ev.bytes_matched;
      else if (typeof ev.bytes === "number") state.counters.bytes = ev.bytes;
      else if (typeof ev.unit_size === "number") state.counters.bytes += ev.unit_size;
      const matchSlot = slotForWorker(ev.worker);
      if (matchSlot) {
        matchSlot.state = "submitting";
        matchSlot.bestPct = 100;
        if (ev.fn_name && !matchSlot.fnName) matchSlot.fnName = String(ev.fn_name);
        setSlotAction(matchSlot, "100% match verified ✓ — submitting byte-perfect source…", "submitting");
        renderHelperCards();
      }
      if (graph) { try { graph.pulse(1); } catch { /* decorative */ } }
      updateTiles();
      pushGraph();
      scheduleProgressRefresh();
      addActivity(
        message || `Matched ${ev.fn_name || "a function"}${ev.unit_size ? ` (${fmtInt(ev.unit_size)} bytes)` : ""} — byte-perfect ✓`,
        "match",
      );
      logTech("info", message || `Match: ${ev.fn_name || ""}`);
      break;
    }
    case "assist": {
      ingestTokens(ev, { phaseHint: "assist" });
      state.assistFlashUntil = Date.now() + 10000;
      if (typeof ev.assists === "number") state.counters.assists = ev.assists;
      else state.counters.assists += 1;
      const assistSlot = slotForWorker(ev.worker);
      if (assistSlot) {
        const pct = fmtPct(ev.match_pct ?? ev.matchPct);
        if (typeof (ev.match_pct ?? ev.matchPct) === "number") {
          assistSlot.bestPct = Number(ev.match_pct ?? ev.matchPct);
        }
        setSlotAction(
          assistSlot,
          `Near-miss assist shared${pct ? ` (${pct})` : ""} — another helper can build on it ✓`,
          "assist",
        );
        renderHelperCards();
      }
      updateTiles();
      addActivity(message || `Near-miss assist shared${ev.fn_name ? ` for ${ev.fn_name}` : ""} — helps other helpers ✓`, "assist");
      logTech("info", message || `Assist: ${ev.fn_name || ""}`);
      break;
    }
    case "progress": {
      // Live helper activity: update the matching card, pulse the graph's
      // teal series, and show a friendly feed line (raw text stays in the log).
      ingestTokens(ev, { phaseHint: String(ev.phase ?? "") });
      if (typeof ev.attempts === "number" && Number.isFinite(ev.attempts)) {
        state.checksTotal = Math.max(state.checksTotal, ev.attempts);
      }
      if (typeof ev.api_calls === "number" && Number.isFinite(ev.api_calls)) {
        state.apiCallsTotal = Math.max(state.apiCallsTotal, ev.api_calls);
      }
      if (typeof ev.steps === "number" && Number.isFinite(ev.steps)) {
        state.stepsTotal = Math.max(state.stepsTotal, ev.steps);
      }
      const friendly = friendlyWorkerProgress(ev, message);
      const slot = slotForWorker(ev.worker);
      if (slot) {
        if (friendly.unit && friendly.unit !== slot.unit) {
          slot.unit = friendly.unit;
          slot.binary = friendly.binary || slot.binary;
          slot.since = Date.now();
          slot.checks = 0;
          slot.bestPct = 0;
        } else if (friendly.binary && !slot.binary) {
          slot.binary = friendly.binary;
        }
        if (friendly.checks > 0) slot.checks = Math.max(slot.checks, friendly.checks);
        if (friendly.actionKind === "compiling") slot.state = "solving";
        if (friendly.action) setSlotAction(slot, friendly.action, friendly.actionKind);
        if (friendly.actionKind === "compiling") {
          state.tokenPhase = "compiling";
          state.matchFlashUntil = 0;
          state.assistFlashUntil = 0;
        } else if (friendly.actionKind === "thinking") {
          state.tokenPhase = "thinking";
          state.matchFlashUntil = 0;
          state.assistFlashUntil = 0;
        }
        renderHelperCards();
      }
      if (graph) { try { graph.pulse(friendly.kind === "check" ? 0.85 : 0.5); } catch { /* decorative */ } }
      pushGraph();
      if (message) addActivity(friendly.text, friendly.kind);
      logTech("info", message);
      void ts;
      break;
    }
    case "quip": {
      // Live AI speech bubble: meter card + distinct activity-feed styling.
      ingestTokens(ev);
      const modelHint = scrub(String(ev.model ?? ev.model_id ?? ev.modelId ?? "")).trim();
      showQuip(ev.quip ?? ev.text ?? ev.content ?? ev.message ?? ev, { appendFeed: true, modelHint });
      if (message) logTech("info", `AI quip: ${scrub(message)}`);
      break;
    }
    case "info": {
      const ready = message.match(/worker\s+(\d+)\s+ready/i);
      const infoSlot = ready ? slotForWorker(Number(ready[1])) : slotForWorker(ev.worker);
      if (infoSlot && ready) {
        if (infoSlot.state === "idle") {
          setSlotAction(infoSlot, "Helper ready — searching for next open function…", "starting");
          renderHelperCards();
        }
      }
      if (message) addActivity(message, "");
      logTech("info", message);
      break;
    }
    case "error": {
      // Pool-wide fatal (e.g. 401 invalid_api_key / provider.auth): the
      // server reports these ONCE with no worker index and stops the pool —
      // show the loud banner inside the Start Helping card so the user sees
      // WHY helpers stopped instead of staring at zeros. Per-worker errors
      // keep their quieter slot/feed treatment.
      if (isFatalErrorEvent(ev, message)) {
        showFatalBanner(message || "Helpers stopped because of a provider error.");
      }
      const errSlot = slotForWorker(ev.worker, { create: false });
      if (errSlot && message) {
        setSlotAction(errSlot, `Hit a snag: ${message.slice(0, 120)}`, "error");
        renderHelperCards();
      }
      if (message) addActivity(message, "error");
      logTech("error", message);
      break;
    }
    case "tech": {
      logTech("tech", message);
      break;
    }
    case "account": {
      const data = ev.status_data && typeof ev.status_data === "object" ? ev.status_data : ev;
      renderAccount(data.account ?? data);
      if (data.pairing || data.account) renderPairing(data.pairing, data.account ?? data);
      logTech("info", message || "Account status updated");
      break;
    }
    case "snapshot": {
      const st = ev.status && typeof ev.status === "object" ? ev.status : ev;
      ingestTokens(st && st.pool && typeof st.pool === "object" ? st.pool : st);
      renderSnapshot(st);
      logTech("info", "Live snapshot received");
      break;
    }
    default: {
      logTech(kind, message || JSON.stringify(scrubbedPreview(ev)));
      break;
    }
  }
}

function scrubbedPreview(ev) {
  try {
    const s = JSON.stringify(ev);
    return s.length > 240 ? `${s.slice(0, 240)}…` : s;
  } catch {
    return "(unserialisable event)";
  }
}

function parseSSEData(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return { kind: "message", message: raw };
  }
}

function connectSSE() {
  if (sseRetry) {
    clearTimeout(sseRetry);
    sseRetry = null;
  }
  try {
    if (eventSource) eventSource.close();
  } catch { /* noop */ }
  const gen = ++sseGeneration;

  let es;
  try {
    es = new EventSource("/aesir/events");
  } catch (e) {
    logTech("error", `Live stream unavailable: ${e.message}`);
    scheduleReconnect(gen);
    return;
  }
  eventSource = es;

  es.onopen = () => {
    if (gen !== sseGeneration) return;
    sseDelay = 1000;
    setPill(els.sseStatus, "Live ✓", "ok");
    logTech("info", "Live stream connected");
    // Resync once per (re)connect; the server also sends a fresh snapshot.
    loadStatus().catch(() => {});
  };

  es.onmessage = (e) => {
    if (gen !== sseGeneration) return;
    const data = parseSSEData(e.data);
    if (data) routeEvent(data);
  };

  for (const kind of SSE_KINDS) {
    es.addEventListener(kind, (e) => {
      if (gen !== sseGeneration) return;
      const data = parseSSEData(e.data);
      if (data) routeEvent(data, kind);
    });
  }

  es.onerror = () => {
    if (gen !== sseGeneration) return;
    setPill(els.sseStatus, "Reconnecting…", "warn");
    try { es.close(); } catch { /* noop */ }
    scheduleReconnect(gen);
  };
}

function scheduleReconnect(gen) {
  if (gen !== sseGeneration) return;
  if (sseRetry) clearTimeout(sseRetry);
  const wait = Math.min(sseDelay, 15000);
  sseRetry = setTimeout(() => {
    sseDelay = Math.min(sseDelay * 2, 15000);
    connectSSE();
  }, wait);
}

/* --------------------------------------------------------------------- init */

function wireEvents() {
  els.browseGame.addEventListener("click", () => { browseForGame().catch(() => {}); });
  els.verifyGame.addEventListener("click", () => { verifyGame().catch(() => {}); });
  els.autodetectGame.addEventListener("click", () => { autoDetect().catch(() => {}); });
  els.gamePath.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      verifyGame().catch(() => {});
    }
  });

  els.setupKit.addEventListener("click", () => { startSetup().catch(() => {}); });

  if (els.manualInstallersDetails) {
    els.manualInstallersDetails.addEventListener("toggle", () => {
      if (els.manualInstallersDetails.open) loadDownloads().catch(() => {});
    });
  }
  if (els.copyDownloadsPath) {
    els.copyDownloadsPath.addEventListener("click", async () => {
      const path = els.downloadsDirPath ? els.downloadsDirPath.value : "";
      if (!path) {
        setImportMsg("Downloads folder path isn't known yet — press Set Up Automatically once, or open this panel again in a moment.", "warn");
        return;
      }
      try {
        await navigator.clipboard.writeText(path);
        setImportMsg(`Copied ${path} ✓`, "ok");
      } catch {
        els.downloadsDirPath.select();
        setImportMsg("Select the path above and copy it (Ctrl+C).", "warn");
      }
    });
  }
  if (els.importInstallerFileBtn) {
    els.importInstallerFileBtn.addEventListener("click", async () => {
      const file = els.importInstallerFile && els.importInstallerFile.files
        ? els.importInstallerFile.files[0]
        : null;
      if (!file) {
        setImportMsg("Choose a file first (the file picker above), then press Upload File….", "warn");
        els.importInstallerFile?.focus();
        return;
      }
      els.importInstallerFileBtn.disabled = true;
      try {
        await importFileChunked(file);
      } catch (e) {
        setImportMsg(String(e.message || e), "err");
        logTech("error", `File import failed: ${e.message}`);
      } finally {
        els.importInstallerFileBtn.disabled = false;
      }
    });
  }
  if (els.importInstallerPathBtn) {
    els.importInstallerPathBtn.addEventListener("click", () => {
      els.importInstallerPathBtn.disabled = true;
      importPathLocal()
        .catch(() => {})
        .finally(() => { els.importInstallerPathBtn.disabled = false; });
    });
  }
  if (els.importInstallerPath) {
    els.importInstallerPath.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        importPathLocal().catch(() => {});
      }
    });
  }

  els.pairStart.addEventListener("click", () => { pairStart().catch(() => {}); });
  els.pairCancel.addEventListener("click", () => { pairCancel().catch(() => {}); });
  els.saveAesirKey.addEventListener("click", () => { saveManualKey().catch(() => {}); });
  els.aesirKey.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      saveManualKey().catch(() => {});
    }
  });

  els.providerSelect.addEventListener("change", () => {
    const provider = currentProvider();
    els.modelCustom.value = "";
    renderModels(provider);
    updateProviderChrome();
    setMsg(els.providerMsg, "");
    persistSoon();
  });

  els.modelSelect.addEventListener("change", () => {
    els.modelCustom.value = "";
    persistSoon();
  });

  els.modelCustom.addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    const id = els.modelCustom.value.trim();
    if (!id) return;
    if (![...els.modelSelect.options].some((o) => o.value === id)) {
      const opt = document.createElement("option");
      opt.value = id;
      opt.textContent = id;
      els.modelSelect.appendChild(opt);
    }
    els.modelSelect.value = id;
    setMsg(els.providerMsg, `Using custom model “${id}” — press Save key or Test Connection when ready.`, "ok");
    persistSoon();
  });
  els.modelCustom.addEventListener("change", () => {
    const id = els.modelCustom.value.trim();
    if (id) persistSoon();
  });

  els.saveKey.addEventListener("click", () => { saveKeyFlow().catch(() => {}); });
  els.testProvider.addEventListener("click", () => { testConnection().catch(() => {}); });
  if (els.btnRefreshModels) {
    els.btnRefreshModels.addEventListener("click", () => { void refreshLiveModels(); });
  }
  els.apiKey.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      saveKeyFlow().catch(() => {});
    }
  });

  // Promoted Helpers (1–12) selector: visible in the Start Helping bar and
  // mirrored onto the hidden drawer input — one shared workerCount value.
  // Debounced save so arrow-key spam doesn't churn the config endpoint.
  for (const input of [els.helpersCount, els.workerCount]) {
    if (!input) continue;
    const onWorkerInput = () => {
      syncWorkerCountInputs(input);
      if (!input.value) return; // mid-typing empty: keep last synced value
      clearTimeout(state.persistTimer);
      state.persistTimer = setTimeout(async () => {
        if (state.running) return; // server fixes the count at start
        try {
          await api("/aesir/config", {
            method: "POST",
            body: { workers: readWorkerCount() },
            timeoutMs: 15000,
          });
        } catch (e) {
          logTech("info", `Saving helper count for next time: ${e.message}`);
        }
      }, 500);
    };
    input.addEventListener("input", onWorkerInput);
    input.addEventListener("change", () => {
      // The SOURCE input is authoritative while the user is interacting with
      // it (readWorkerCount prefers the visible one); syncWorkerCountInputs
      // reads the source value and mirrors the clamped result over.
      syncWorkerCountInputs(input);
      if (input.value) input.value = String(clampWorkerCount(input.value, 1));
    });
    input.addEventListener("blur", () => syncWorkerCountInputs(input));
  }

  // Dismissing the fatal banner only hides it — the underlying error is
  // still in the feed + Technical Log, and a fresh fatal event re-shows it.
  if (els.fatalDismiss) {
    els.fatalDismiss.addEventListener("click", hideFatalBanner);
  }

  els.startStop.addEventListener("click", onStartStop);
  els.clearTech.addEventListener("click", () => {
    els.techLog.replaceChildren();
    logTech("info", "Technical log cleared");
  });

  window.addEventListener("pagehide", () => {
    try { if (eventSource) eventSource.close(); } catch { /* noop */ }
  });
}

async function init() {
  try {
    graph = createProgressGraph(els.graphCanvas);
  } catch (e) {
    logTech("error", `Live graph unavailable: ${e.message}`);
    graph = null;
  }

  wireEvents();
  syncWorkerCountInputs();
  hideFatalBanner();
  updateTiles();
  renderTokenMeter();
  setPill(els.gameBadge, "Checking…", "");
  setPill(els.kitBadge, "Not checked yet", "");
  updateProgressFreshness();
  // Installer status is non-blocking (never delays the first paint).
  loadDownloads().catch(() => {});

  logTech("info", "Project Aesir Contributor UI ready");

  const [status] = await Promise.all([
    loadStatus(),
    loadProviders(),
    loadProgress(),
  ]);

  // Friendly auto-detect once, if the server doesn't already know a folder.
  const knownGame = status && status.setup && status.setup.game && status.setup.game.ok;
  if (!knownGame && !state.gameOk) {
    autoDetect({ quiet: true }).catch(() => {});
  }

  connectSSE();
  armProgressPoll();
  updateLiveStatus();
  renderHelperCards();
  // Re-sync after the first status snapshot: the pool may already be running
  // (selector must be disabled) or a saved workers value may have landed.
  syncWorkerCountInputs();
  // Every second while helping: session clock, per-helper timers, and a
  // fresh graph point so time visibly advances (never a dead flat line).
  setInterval(() => {
    tickLiveClocks();
    if (state.running) pushGraph();
  }, 1000);
}

init().catch((e) => {
  logTech("error", `Startup problem: ${e.message}`);
});
