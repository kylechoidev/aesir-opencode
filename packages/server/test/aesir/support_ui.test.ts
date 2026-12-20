import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";
import { createProgressGraph } from "../../../aesir-ui/graph.js";

/* Regression tests for the Aesir browser UI. Intended location:
   packages/server/test/aesir/support_ui.test.ts (run with bun test).
   The graph is exercised through its real factory with fake canvas,
   window, RAF and timer stand-ins installed on globalThis and restored
   in finally blocks. Provider-refresh and Stop behaviour are exercised
   through the real functions extracted from aesir-ui/app.js and run in
   a vm context whose host seam (DOM stand-ins, state, deferred fetch
   gates) is injected here. No network, browser, or real credentials. */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function callable(rec: Record<string, unknown>, name: string): (...args: unknown[]) => unknown {
  const fn: unknown = rec[name];
  if (typeof fn !== "function") throw new Error("expected callable member: " + name);
  return (...args: unknown[]) => fn.apply(rec, args);
}

/* ---------------------------------------------------------- extraction */

const appSource = readFileSync(join(import.meta.dir, "../../../aesir-ui/app.js"), "utf8");

function sliceBetween(src: string, startMarker: string, endMarker: string): string {
  const start = src.indexOf(startMarker);
  if (start < 0) throw new Error("extraction start missing: " + startMarker);
  const end = src.indexOf(endMarker, start);
  if (end < 0 || end <= start) throw new Error("extraction end missing for: " + startMarker);
  return src.slice(start, end);
}

function sliceInclusive(src: string, startMarker: string, endMarker: string): string {
  const start = src.indexOf(startMarker);
  if (start < 0) throw new Error("extraction start missing: " + startMarker);
  const end = src.indexOf(endMarker, start);
  if (end < 0 || end <= start) throw new Error("extraction end missing for: " + startMarker);
  return src.slice(start, end + endMarker.length) + "\n";
}

function extractFunction(src: string, name: string, required: boolean): string {
  let start = src.indexOf("async function " + name + "(");
  if (start < 0) start = src.indexOf("function " + name + "(");
  if (start < 0) {
    if (required) throw new Error("missing function: " + name);
    return "";
  }
  const prefixes = ["\nasync function ", "\nfunction ", "\nconst ", "\nlet ", "\nclass "];
  let end = src.length;
  for (const prefix of prefixes) {
    let idx = src.indexOf(prefix, start + 10);
    while (idx >= 0) {
      const after = src.slice(idx + prefix.length);
      if (/^[A-Za-z_$]/.test(after)) { end = Math.min(end, idx + 1); break; }
      idx = src.indexOf(prefix, idx + prefix.length);
    }
  }
  return src.slice(start, end).trim() + "\n";
}

const providerCode = [
  extractFunction(appSource, "providerSelectionSnapshot", false),
  extractFunction(appSource, "providerRequestGenKey", false),
  extractFunction(appSource, "beginProviderRequest", false),
  extractFunction(appSource, "ownsProviderRequest", false),
  extractFunction(appSource, "isCurrentProviderRequest", false),
  sliceInclusive(appSource, "const TEST_ERRORS", "\n};"),
  extractFunction(appSource, "scrub", true),
  extractFunction(appSource, "setMsg", true),
  extractFunction(appSource, "unwrap", true),
  extractFunction(appSource, "pick", true),
  extractFunction(appSource, "currentProvider", true),
  extractFunction(appSource, "currentModelId", true),
  extractFunction(appSource, "setModelHint", true),
  extractFunction(appSource, "defaultModelHint", true),
  extractFunction(appSource, "renderModels", true),
  extractFunction(appSource, "applyLiveModels", true),
  extractFunction(appSource, "refreshLiveModels", true),
  extractFunction(appSource, "testConnection", true),
  "globalThis.__api = { refreshLiveModels, testConnection, renderModels };\n",
].join("\n");

const stopCode = [
  extractFunction(appSource, "scrub", true),
  extractFunction(appSource, "unwrap", true),
  extractFunction(appSource, "pick", true),
  sliceBetween(appSource, "class ApiError extends Error {", "async function api(path,"),
  sliceBetween(appSource, "async function api(path,", "async function apiAny(paths, opts) {"),
  sliceBetween(appSource, "async function apiAny(paths, opts) {", "const els = {"),
  sliceBetween(appSource, "async function loadStatus() {", "function parseCount(input, fallback, min, max) {"),
  sliceBetween(appSource, "async function stopHelping() {", "function onStartStop() {"),
  "globalThis.__api = { stopHelping, loadStatus };\n",
].join("\n");

/* ------------------------------------------------------------ graph fakes */

class FakeCtx {
  fills: string[] = [];
  transforms = 0;
  font = "";
  fillStyle = "";
  strokeStyle = "";
  lineWidth = 1;
  lineJoin = "";
  lineCap = "";
  shadowColor = "";
  shadowBlur = 0;
  textAlign = "";
  textBaseline = "";
  clearRect(): void {}
  fillRect(): void {}
  beginPath(): void {}
  moveTo(): void {}
  lineTo(): void {}
  closePath(): void {}
  stroke(): void {}
  fill(): void {}
  arc(): void {}
  roundRect(): void {}
  fillText(text: unknown): void { this.fills.push(String(text)); }
  measureText(text: string): { width: number } { return { width: text.length * 6 }; }
  setTransform(): void { this.transforms += 1; }
  createLinearGradient(): { addColorStop: () => void } { return { addColorStop: () => {} }; }
}

class FakeCanvas {
  widthSets: number[] = [];
  heightSets: number[] = [];
  #w = 300;
  #h = 150;
  constructor(private readonly ctx: FakeCtx) {}
  get width(): number { return this.#w; }
  set width(v: number) { this.#w = v; this.widthSets.push(v); }
  get height(): number { return this.#h; }
  set height(v: number) { this.#h = v; this.heightSets.push(v); }
  getContext(): FakeCtx { return this.ctx; }
  getBoundingClientRect(): { width: number; height: number } { return { width: 600, height: 220 }; }
}

class FakeWindow {
  readonly devicePixelRatio = 1;
  readonly listeners = new Set<() => void>();
  constructor(private readonly reduced: boolean) {}
  matchMedia(): { matches: boolean } { return { matches: this.reduced }; }
  addEventListener(type: string, fn: () => void): void { if (type === "resize") this.listeners.add(fn); }
  removeEventListener(type: string, fn: () => void): void { if (type === "resize") this.listeners.delete(fn); }
  dispatchResize(): void { for (const fn of [...this.listeners]) fn(); }
}

interface GraphPoint { bytes?: number; functions?: number; checks?: number; running?: boolean }
interface GraphLike {
  push: (p: GraphPoint) => void;
  setRunning: (v: boolean) => void;
  pulse: (s?: number) => void;
  reset: () => void;
  destroy: () => void;
}

function createGraph(canvas: FakeCanvas): GraphLike {
  // The factory is loaded from the browser-JS module, which has no TS
  // types for the fake canvas; validate the returned shape explicitly
  // instead of asserting a type for the whole module.
  const factory: unknown = createProgressGraph;
  if (typeof factory !== "function") throw new Error("createProgressGraph export missing");
  const created: unknown = factory(canvas);
  if (!isRecord(created)) throw new Error("createProgressGraph did not return an object");
  const push = callable(created, "push");
  const setRunning = callable(created, "setRunning");
  const pulse = callable(created, "pulse");
  const reset = callable(created, "reset");
  const destroy = callable(created, "destroy");
  return {
    push: (p) => { push(p); },
    setRunning: (v) => { setRunning(v); },
    pulse: (s) => { pulse(s); },
    reset: () => { reset(); },
    destroy: () => { destroy(); },
  };
}

interface GraphEnv {
  win: FakeWindow;
  frameCount: () => number;
  runFrame: () => number;
  timerCount: () => number;
  advanceTimers: (ms: number) => void;
  restore: () => void;
}

function installGraphEnv(reducedMotion: boolean): GraphEnv {
  const keys = ["window", "requestAnimationFrame", "cancelAnimationFrame", "setTimeout", "clearTimeout", "ResizeObserver"];
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  const install = (key: string, value: unknown) => Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const win = new FakeWindow(reducedMotion);
  const rafQueue = new Map<number, () => void>();
  let rafId = 0;
  const timers = new Map<number, { fn: () => void; at: number }>();
  let timerId = 0;
  let clock = 0;
  install("window", win);
  install("requestAnimationFrame", (fn: () => void) => { rafId += 1; rafQueue.set(rafId, fn); return rafId; });
  install("cancelAnimationFrame", (id: number) => { rafQueue.delete(id); });
  install("setTimeout", (fn: () => void, ms?: number) => { timerId += 1; timers.set(timerId, { fn, at: clock + (ms || 0) }); return timerId; });
  install("clearTimeout", (id: number) => { timers.delete(id); });
  install("ResizeObserver", undefined);
  return {
    win,
    frameCount: () => rafQueue.size,
    runFrame: () => {
      const next = rafQueue.entries().next();
      if (next.done) return 0;
      rafQueue.delete(next.value[0]);
      next.value[1]();
      return 1;
    },
    timerCount: () => timers.size,
    advanceTimers: (ms: number) => {
      clock += ms;
      for (const [id, t] of [...timers]) {
        if (t.at <= clock) { timers.delete(id); t.fn(); }
      }
    },
    restore: () => {
      for (const key of keys) {
        const prev = saved.get(key);
        if (prev === undefined) {
          // oxlint-disable-next-line no-restricted-globals -- Remove only globals that did not exist before the test fixture.
          Reflect.deleteProperty(globalThis, key);
        } else Object.defineProperty(globalThis, key, prev);
      }
    },
  };
}

function resetCanvasRecording(canvas: FakeCanvas, ctx: FakeCtx): void {
  canvas.widthSets.length = 0;
  canvas.heightSets.length = 0;
  ctx.transforms = 0;
  ctx.fills.length = 0;
}

/* --------------------------------------------------------- provider seam */

class FakeEl {
  textContent = "";
  className = "";
  value = "";
  disabled = false;
  hidden = false;
  selected = false;
  children: FakeEl[] = [];
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  constructor(private readonly tag: string) {}
  get options(): FakeEl[] { return this.children; }
  get tagName(): string { return this.tag.toUpperCase(); }
  replaceChildren(...args: FakeEl[]): void { this.children = [...args]; }
  appendChild(child: FakeEl): FakeEl { this.children.push(child); return child; }
  append(...args: FakeEl[]): void { this.children.push(...args); }
  setAttribute(): void {}
  focus(): void {}
}

interface ProviderRow {
  id: string;
  name: string;
  models: { id: string; label: string }[];
  default_model: string;
  connected: boolean;
  custom: { base_url_editable: boolean; model_input: boolean };
}

function makeProvider(id: string, models: string[]): ProviderRow {
  return {
    id,
    name: id,
    models: models.map((m) => ({ id: m, label: m })),
    default_model: models[0] || "",
    connected: true,
    custom: { base_url_editable: id === "custom", model_input: true },
  };
}

interface GateCall { args: unknown[]; resolve: (v: unknown) => void; reject: (e: unknown) => void }
interface Gate { fn: (...args: unknown[]) => Promise<unknown>; calls: GateCall[] }

function makeGate(): Gate {
  const calls: GateCall[] = [];
  const fn = (...args: unknown[]) => new Promise<unknown>((resolve, reject) => { calls.push({ args, resolve, reject }); });
  return { fn, calls };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
}

interface ProviderUiApi {
  refreshLiveModels: (opts?: { quiet?: boolean }) => Promise<unknown>;
  testConnection: () => Promise<void>;
  renderModels: (provider: ProviderRow, preferred?: string, source?: string) => void;
}

interface ProviderContext {
  els: Record<string, FakeEl>;
  providers: ProviderRow[];
  api: ProviderUiApi;
  modelsGate: Gate;
  testGate: Gate;
  hideFatalCount: () => number;
}

function buildProviderContext(): ProviderContext {
  const providers = [makeProvider("alpha", ["a1", "a2"]), makeProvider("beta", ["b1"])];
  const els: Record<string, FakeEl> = {
    providerSelect: new FakeEl("select"),
    modelSelect: new FakeEl("select"),
    modelCustom: new FakeEl("input"),
    customBaseUrl: new FakeEl("input"),
    customBaseRow: new FakeEl("div"),
    apiKey: new FakeEl("input"),
    btnRefreshModels: new FakeEl("button"),
    testProvider: new FakeEl("button"),
    providerMsg: new FakeEl("div"),
    modelHint: new FakeEl("div"),
  };
  els.providerSelect.value = "alpha";
  els.modelSelect.value = "a1";
  els.customBaseRow.hidden = true;
  const state: Record<string, unknown> = { providers, modelsRequestGen: 0, testRequestGen: 0, gameFolder: "" };
  const modelsGate = makeGate();
  const testGate = makeGate();
  let hideFatal = 0;
  const sandbox: Record<string, unknown> = {
    state,
    els,
    document: { createElement: (tag: string) => new FakeEl(tag) },
    logTech: () => {},
    hideFatalBanner: () => { hideFatal += 1; },
    api: modelsGate.fn,
    apiAny: testGate.fn,
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(providerCode, sandbox, { filename: "extracted-provider-app.js" });
  const apiUnknown: unknown = sandbox.__api;
  if (!isRecord(apiUnknown)) throw new Error("provider vm api record missing");
  const refreshRaw = callable(apiUnknown, "refreshLiveModels");
  const testRaw = callable(apiUnknown, "testConnection");
  const renderRaw = callable(apiUnknown, "renderModels");
  const api: ProviderUiApi = {
    refreshLiveModels: async (opts) => refreshRaw(opts),
    testConnection: async () => { await testRaw(); },
    renderModels: (provider, preferred, source) => { renderRaw(provider, preferred, source); },
  };
  api.renderModels(providers[0], "a1");
  return { els, providers, api, modelsGate, testGate, hideFatalCount: () => hideFatal };
}

function switchProvider(ctx: ProviderContext, id: string, model: string): void {
  ctx.els.providerSelect.value = id;
  ctx.els.modelSelect.value = model;
  ctx.els.modelCustom.value = "";
}

function modelIds(p: ProviderRow): string[] { return p.models.map((m) => m.id); }

/* -------------------------------------------------------------- stop seam */

interface WorkerSlotStub { num: number; state: string; unit: string; binary: string; checks: number }
interface StopState {
  running: boolean;
  phase: string;
  counters: { matches: number; bytes: number; assists: number };
  workerSlots: WorkerSlotStub[];
  sessionAccumMs: number;
  sessionStartAt: number;
}
interface StopResponse { ok: boolean; status: number; body: unknown }
type StopHandler = (path: string) => StopResponse;

interface StopContext {
  els: Record<string, FakeEl>;
  state: StopState;
  calls: string[];
  stopHelping: () => Promise<void>;
}

function buildStopContext(handler: StopHandler): StopContext {
  const calls: string[] = [];
  const els: Record<string, FakeEl> = {
    startStop: new FakeEl("button"),
    poolBadge: new FakeEl("div"),
    providerMsg: new FakeEl("div"),
  };
  const state: StopState = {
    running: true,
    phase: "running",
    counters: { matches: 3, bytes: 120, assists: 1 },
    workerSlots: [{ num: 1, state: "solving", unit: "func_a", binary: "nwn2main.exe", checks: 2 }],
    sessionAccumMs: 0,
    sessionStartAt: 0,
  };
  function setPill(el: FakeEl, text: string, kind = ""): void {
    el.textContent = text;
    el.className = kind ? "pill pill-" + kind : "pill";
  }
  function setMsg(el: FakeEl, text: string, kind = ""): void {
    el.textContent = text || "";
    el.className = kind ? "small msg " + kind : "small msg";
  }
  function renderPool(poolUnknown: unknown, _identity: unknown): void {
    if (!isRecord(poolUnknown)) return;
    const running = poolUnknown.running === true || poolUnknown.phase === "running";
    const phase = typeof poolUnknown.phase === "string" ? poolUnknown.phase : running ? "running" : "paused";
    state.running = running;
    state.phase = running ? "running" : phase;
    if (typeof poolUnknown.matches === "number") state.counters.matches = poolUnknown.matches;
    if (typeof poolUnknown.bytes === "number") state.counters.bytes = poolUnknown.bytes;
    if (typeof poolUnknown.assists === "number") state.counters.assists = poolUnknown.assists;
    if (state.phase === "pausing") {
      setPill(els.poolBadge, "Pausing…", "warn");
      els.startStop.disabled = true;
      els.startStop.textContent = "Stopping…";
    } else if (running) {
      setPill(els.poolBadge, "● Helping now", "ok");
      els.startStop.disabled = false;
      els.startStop.textContent = "■ Stop Helping";
    } else {
      setPill(els.poolBadge, state.phase === "paused" ? "Paused" : "Idle", "");
      els.startStop.disabled = false;
      els.startStop.textContent = "▶ Start Helping";
    }
  }
  function renderSnapshot(statusUnknown: unknown): void {
    if (!isRecord(statusUnknown)) return;
    const pool: unknown = statusUnknown.pool;
    if (isRecord(pool)) renderPool(pool, statusUnknown.identity);
  }
  async function fetchMock(pathUnknown: unknown, opts?: { method?: string }): Promise<{ ok: boolean; status: number; text: () => Promise<string> }> {
    const path = String(pathUnknown);
    calls.push(path);
    void opts;
    const r = handler(path);
    return { ok: r.ok, status: r.status, text: async () => JSON.stringify(r.body ?? null) };
  }
  const sandbox: Record<string, unknown> = {
    console,
    setTimeout,
    clearTimeout,
    AbortController,
    fetch: fetchMock,
    els,
    state,
    setPill,
    setMsg,
    addActivity: () => {},
    logTech: () => {},
    updateLiveStatus: () => {},
    renderPool,
    renderSnapshot,
  };
  vm.createContext(sandbox);
  vm.runInContext(stopCode, sandbox, { filename: "extracted-stop-app.js" });
  const apiUnknown: unknown = sandbox.__api;
  if (!isRecord(apiUnknown)) throw new Error("stop vm api record missing");
  const stopRaw = callable(apiUnknown, "stopHelping");
  return { els, state, calls, stopHelping: async () => { await stopRaw(); } };
}

/* ------------------------------------------------------------------ tests */

describe("Aesir UI support regressions", () => {
  test("graph reduced motion: push and pulse schedule discrete redraws without a continuous loop", () => {
    const env = installGraphEnv(true);
    let graph: GraphLike | null = null;
    try {
      const ctx = new FakeCtx();
      const canvas = new FakeCanvas(ctx);
      graph = createGraph(canvas);
      resetCanvasRecording(canvas, ctx);
      graph.setRunning(true);
      expect(env.frameCount()).toBe(0);
      graph.push({ bytes: 5000000 });
      expect(env.frameCount()).toBe(1);
      env.runFrame();
      expect(env.frameCount()).toBe(0);
      expect(ctx.fills).toContain("4.8 MB");
      graph.push({ bytes: 6000000 });
      env.runFrame();
      expect(ctx.fills).toContain("5.7 MB");
      resetCanvasRecording(canvas, ctx);
      graph.pulse();
      expect(env.frameCount()).toBe(1);
      env.runFrame();
      expect(ctx.fills.length).toBeGreaterThan(0);
      expect(env.frameCount()).toBe(0);
    } finally {
      if (graph !== null) graph.destroy();
      env.restore();
    }
  });

  test("graph destroy clears a pending resize debounce and removes the resize listener", () => {
    const env = installGraphEnv(false);
    let graph: GraphLike | null = null;
    try {
      const ctx = new FakeCtx();
      const canvas = new FakeCanvas(ctx);
      graph = createGraph(canvas);
      resetCanvasRecording(canvas, ctx);
      expect(env.win.listeners.size).toBe(1);
      env.win.dispatchResize();
      expect(env.timerCount()).toBe(1);
      graph.destroy();
      graph = null;
      expect(env.timerCount()).toBe(0);
      expect(env.win.listeners.size).toBe(0);
      env.advanceTimers(1000);
      env.win.dispatchResize();
      env.advanceTimers(1000);
      expect(canvas.widthSets).toEqual([]);
      expect(canvas.heightSets).toEqual([]);
      expect(ctx.transforms).toBe(0);
    } finally {
      if (graph !== null) graph.destroy();
      env.restore();
    }
  });

  test("provider refresh: a delayed success for a previous selection is ignored", async () => {
    const ctx = buildProviderContext();
    const pending = ctx.api.refreshLiveModels();
    expect(ctx.modelsGate.calls.length).toBe(1);
    expect(ctx.els.btnRefreshModels.disabled).toBe(true);
    switchProvider(ctx, "beta", "b1");
    ctx.els.modelHint.textContent = "beta sentinel";
    ctx.modelsGate.calls[0].resolve({ models: ["a-stale"], source: "live" });
    const result = await pending;
    expect(result).toBeNull();
    expect(modelIds(ctx.providers[0])).toEqual(["a1", "a2"]);
    expect(modelIds(ctx.providers[1])).toEqual(["b1"]);
    expect(ctx.els.modelHint.textContent).toBe("beta sentinel");
    expect(ctx.els.btnRefreshModels.disabled).toBe(false);
  });

  test("provider refresh: the newer request wins and a stale completion keeps the busy state", async () => {
    const ctx = buildProviderContext();
    const first = ctx.api.refreshLiveModels();
    const second = ctx.api.refreshLiveModels();
    expect(ctx.modelsGate.calls.length).toBe(2);
    ctx.modelsGate.calls[0].resolve({ models: ["a-old"], source: "live" });
    expect(await first).toBeNull();
    expect(modelIds(ctx.providers[0])).toEqual(["a1", "a2"]);
    expect(ctx.els.btnRefreshModels.disabled).toBe(true);
    ctx.modelsGate.calls[1].resolve({ models: ["a-new"], source: "live" });
    const secondResult = await second;
    await flushMicrotasks();
    expect(secondResult).not.toBeNull();
    expect(modelIds(ctx.providers[0])).toEqual(["a-new"]);
    expect(ctx.els.btnRefreshModels.disabled).toBe(false);
  });

  test("failed Stop with unavailable status restores the running UI and preserves prior state", async () => {
    const ctx = buildStopContext((path) => {
      if (path === "/aesir/worker/stop") return { ok: false, status: 500, body: { error: { message: "Stop request failed", code: "stop_failed" } } };
      if (path === "/aesir/status") return { ok: false, status: 503, body: { message: "status unavailable" } };
      return { ok: false, status: 404, body: { message: "unexpected fixture path" } };
    });
    const beforeCounters = { ...ctx.state.counters };
    const beforeSlots = ctx.state.workerSlots.map((s) => ({ ...s }));
    await ctx.stopHelping();
    expect(ctx.state.running).toBe(true);
    expect(ctx.state.phase).toBe("running");
    expect(ctx.els.startStop.disabled).toBe(false);
    expect(ctx.els.startStop.textContent).toBe("■ Stop Helping");
    expect(ctx.els.poolBadge.textContent).toBe("● Helping now");
    expect(ctx.els.providerMsg.textContent).toContain("Stop request failed");
    expect(ctx.calls).toEqual(["/aesir/worker/stop", "/aesir/status"]);
    expect(ctx.state.counters).toEqual(beforeCounters);
    expect(ctx.state.workerSlots).toEqual(beforeSlots);
  });
});
