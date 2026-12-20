import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import vm from "node:vm";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

async function loadSource(): Promise<string> {
  return readFile(join(import.meta.dir, "../../../aesir-ui/app.js"), "utf8");
}

const SSE_START = "const SSE_KINDS = [";
const SSE_END = "/* --------------------------------------------------------------------- init */";
const WIRE_START = "function wireEvents() {";
const INIT_START = "\nasync function init() {";

function extractSseSegment(source: string): string {
  const start = source.indexOf(SSE_START);
  const end = source.indexOf(SSE_END, start);
  if (start < 0 || end < 0 || end <= start) {
    throw new Error("could not extract the real SSE segment");
  }
  return source.slice(start, end);
}

function extractWireEvents(source: string): string {
  const start = source.indexOf(WIRE_START);
  const end = source.indexOf(INIT_START, start);
  if (start < 0 || end < 0 || end <= start) {
    throw new Error("could not extract the real wireEvents function");
  }
  return source.slice(start, end).trimEnd();
}

type TimerCallback = () => void;

interface PendingTimer {
  callback: TimerCallback;
  delay: number;
}

class FakeTimers {
  private nextId = 1;
  private latestHandler: TimerCallback | null = null;
  readonly pending = new Map<number, PendingTimer>();
  readonly delays: number[] = [];

  readonly setTimeout = (callback: TimerCallback, delay: number): number => {
    const id = this.nextId++;
    this.pending.set(id, { callback, delay });
    this.delays.push(delay);
    this.latestHandler = callback;
    return id;
  };

  readonly clearTimeout = (id: unknown): void => {
    const numeric = Number(id);
    if (Number.isFinite(numeric)) this.pending.delete(numeric);
  };

  latest(): TimerCallback | null {
    return this.latestHandler;
  }

  runNext(): void {
    const first = this.pending.entries().next();
    if (first.done) throw new Error("no pending fake timer");
    const [id, entry] = first.value;
    this.pending.delete(id);
    entry.callback();
  }

  lastDelay(): number {
    const delay = this.delays[this.delays.length - 1];
    if (delay === undefined) throw new Error("no fake timer delay recorded");
    return delay;
  }

  pendingCount(): number {
    return this.pending.size;
  }

  clear(): void {
    this.pending.clear();
    this.delays.length = 0;
    this.latestHandler = null;
  }
}

class FakeEventSource {
  readonly url: string;
  closed = false;
  closeCount = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  private readonly listeners = new Map<string, Array<(event: { data: string }) => void>>();

  constructor(url: string, registry: FakeEventSource[]) {
    this.url = url;
    registry.push(this);
  }

  addEventListener(name: string, callback: (event: { data: string }) => void): void {
    const list = this.listeners.get(name) ?? [];
    list.push(callback);
    this.listeners.set(name, list);
  }

  listenerCount(name: string): number {
    return this.listeners.get(name)?.length ?? 0;
  }

  close(): void {
    this.closed = true;
    this.closeCount += 1;
  }

  emitOpen(): void {
    this.onopen?.();
  }

  emitError(): void {
    this.onerror?.();
  }

  emitMessage(data: string): void {
    this.onmessage?.({ data });
  }

  emitNamed(name: string, data: string): void {
    const list = this.listeners.get(name);
    if (!list) return;
    for (const callback of [...list]) callback({ data });
  }
}

type WindowListener = (event: unknown) => void;

class FakeWindow {
  private readonly listeners = new Map<string, WindowListener[]>();

  addEventListener(type: string, listener: WindowListener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, listener: WindowListener): void {
    const list = this.listeners.get(type);
    if (!list) return;
    this.listeners.set(
      type,
      list.filter((candidate) => candidate !== listener),
    );
  }

  dispatch(type: string, event: unknown): number {
    const list = this.listeners.get(type);
    if (!list) return 0;
    for (const listener of [...list]) listener(event);
    return list.length;
  }

  clear(): void {
    this.listeners.clear();
  }
}

interface StubElement {
  textContent: string;
  className: string;
  value: string;
  disabled: boolean;
  hidden: boolean;
  open: boolean;
  addEventListener(type: string, listener: unknown): void;
  focus(): void;
  select(): void;
}

function createStubElement(): StubElement {
  return {
    textContent: "",
    className: "",
    value: "",
    disabled: false,
    hidden: false,
    open: false,
    addEventListener(_type: string, _listener: unknown): void {},
    focus(): void {},
    select(): void {},
  };
}

function isStubElement(value: unknown): value is StubElement {
  return (
    isRecord(value) &&
    typeof value.textContent === "string" &&
    typeof value.className === "string"
  );
}

function createStubEls(): Record<string, StubElement> {
  const cache = new Map<string, StubElement>();
  const target: Record<string, StubElement> = {};
  return new Proxy(target, {
    get(current, property) {
      // oxlint-disable-next-line no-restricted-globals -- Forward symbol lookups to the underlying Proxy target.
      if (typeof property !== "string") return Reflect.get(current, property);
      let element = cache.get(property);
      if (!element) {
        element = createStubElement();
        cache.set(property, element);
      }
      return element;
    },
  });
}

interface SseApi {
  connectSSE(): void;
  scheduleReconnect(gen: number): void;
  wireEvents(): void;
  getEventSource(): FakeEventSource | null;
  getSseDelay(): number;
  getSseGeneration(): number;
  getSseRetry(): unknown;
}

function isSseApi(value: unknown): value is SseApi {
  if (!isRecord(value)) return false;
  return (
    typeof value.connectSSE === "function" &&
    typeof value.scheduleReconnect === "function" &&
    typeof value.wireEvents === "function" &&
    typeof value.getEventSource === "function" &&
    typeof value.getSseDelay === "function" &&
    typeof value.getSseGeneration === "function" &&
    typeof value.getSseRetry === "function"
  );
}

interface Harness {
  api: SseApi;
  timers: FakeTimers;
  window: FakeWindow;
  instances: FakeEventSource[];
  logs: string[];
  failNextSource(): void;
  dispatchPageHide(persisted: boolean): void;
  dispatchPageShow(persisted: boolean): void;
  dispose(): void;
}

const EPILOGUE = `
;globalThis.__sseHarness = {
  connectSSE,
  scheduleReconnect,
  wireEvents,
  getEventSource: () => eventSource,
  getSseDelay: () => sseDelay,
  getSseGeneration: () => sseGeneration,
  getSseRetry: () => sseRetry,
};
`;

async function createHarness(source: string): Promise<Harness> {
  const instances: FakeEventSource[] = [];
  const timers = new FakeTimers();
  const logs: string[] = [];
  const windowApi = new FakeWindow();

  let failNext = false;
  class EventSourceForHarness extends FakeEventSource {
    constructor(url: string) {
      if (failNext) { failNext = false; throw new Error("fixture EventSource unavailable"); }
      super(url, instances);
    }
  }

  const sandbox: Record<string, unknown> = {
    EventSource: EventSourceForHarness,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    els: createStubEls(),
    state: { seenEvents: new Set<string>() },
    setPill: (element: unknown, text: string, kind = ""): void => {
      if (isStubElement(element)) {
        element.textContent = text;
        element.className = `pill${kind ? ` pill-${kind}` : ""}`;
      }
    },
    logTech: (kind: string, message: string): void => {
      logs.push(`${kind}:${message}`);
    },
    loadStatus: async () => null,
    hideFatalBanner: () => {},
    onStartStop: () => {},
    scrub: (value: unknown): string => String(value ?? ""),
    window: windowApi,
  };

  const script = [
    extractSseSegment(source),
    extractWireEvents(source),
    EPILOGUE,
  ].join("\n");
  const context = vm.createContext(sandbox);
  vm.runInContext(script, context);

  const exported = sandbox.__sseHarness;
  if (!isSseApi(exported)) throw new Error("SSE harness exports are missing");
  exported.wireEvents();

  return {
    api: exported,
    timers,
    window: windowApi,
    instances,
    logs,
    failNextSource: () => { failNext = true; },
    dispatchPageHide(persisted: boolean): void {
      windowApi.dispatch("pagehide", { persisted });
    },
    dispatchPageShow(persisted: boolean): void {
      windowApi.dispatch("pageshow", { persisted });
    },
    dispose(): void {
      timers.clear();
      for (const instance of instances) {
        if (!instance.closed) instance.close();
      }
      windowApi.clear();
      logs.length = 0;
    },
  };
}

function startOpen(h: Harness): FakeEventSource {
  h.api.connectSSE();
  const first = h.instances[0];
  if (!first) throw new Error("connectSSE did not construct an EventSource");
  first.emitOpen();
  return first;
}

interface RestoreLifecycleResult {
  firstClosedOnHide: boolean;
  eventSourceClearedOnHide: boolean;
  afterOrdinaryPageshow: number;
  afterPersistedPageshow: number;
  afterDuplicatePersisted: number;
  afterSecondCycle: number;
  activeAfterRestoreCycle: boolean;
}

function runRestoreLifecycle(h: Harness): RestoreLifecycleResult {
  const first = startOpen(h);
  h.dispatchPageShow(false);
  h.dispatchPageShow(true);
  h.dispatchPageHide(true);
  const firstClosedOnHide = first.closed;
  const eventSourceClearedOnHide = h.api.getEventSource() === null;
  h.dispatchPageHide(true);
  h.dispatchPageShow(false);
  const afterOrdinaryPageshow = h.instances.length;
  h.dispatchPageShow(true);
  const afterPersistedPageshow = h.instances.length;
  h.dispatchPageShow(true);
  const afterDuplicatePersisted = h.instances.length;
  h.dispatchPageHide(true);
  h.dispatchPageShow(true);
  const afterSecondCycle = h.instances.length;
  const active = h.api.getEventSource();
  return {
    firstClosedOnHide,
    eventSourceClearedOnHide,
    afterOrdinaryPageshow,
    afterPersistedPageshow,
    afterDuplicatePersisted,
    afterSecondCycle,
    activeAfterRestoreCycle: active !== null && !active.closed,
  };
}

test("persisted pageshow restores exactly one stream while ordinary pageshow stays inert", async () => {
  const harness = await createHarness(await loadSource());
  try {
    const result = runRestoreLifecycle(harness);
    expect(result).toEqual({
      firstClosedOnHide: true,
      eventSourceClearedOnHide: true,
      afterOrdinaryPageshow: 1,
      afterPersistedPageshow: 2,
      afterDuplicatePersisted: 2,
      afterSecondCycle: 3,
      activeAfterRestoreCycle: true,
    });
  } finally {
    harness.dispose();
  }
});

interface QueuedReconnectResult {
  firstDelay: number;
  pendingAfterHide: number;
  instancesAfterStaleWhileHidden: number;
  instancesAfterResume: number;
  delayAfterResume: number;
}

function runQueuedReconnectAfterHide(h: Harness): QueuedReconnectResult {
  const first = startOpen(h);
  first.emitError();
  const stale = h.timers.latest();
  if (!stale) throw new Error("expected a queued reconnect callback");
  const firstDelay = h.timers.lastDelay();
  h.dispatchPageHide(true);
  const pendingAfterHide = h.timers.pendingCount();
  stale();
  const instancesAfterStaleWhileHidden = h.instances.length;
  h.dispatchPageShow(true);
  const instancesAfterResume = h.instances.length;
  const delayAfterResume = h.api.getSseDelay();
  return {
    firstDelay,
    pendingAfterHide,
    instancesAfterStaleWhileHidden,
    instancesAfterResume,
    delayAfterResume,
  };
}

test("pagehide cancels a queued reconnect, blocks stale timers while hidden, and resume resets delay", async () => {
  const harness = await createHarness(await loadSource());
  try {
    const result = runQueuedReconnectAfterHide(harness);
    expect(result).toEqual({
      firstDelay: 1000,
      pendingAfterHide: 0,
      instancesAfterStaleWhileHidden: 1,
      instancesAfterResume: 2,
      delayAfterResume: 1000,
    });
  } finally {
    harness.dispose();
  }
});

interface NormalReconnectResult {
  sseKindsListeners: number;
  firstDelay: number;
  afterFirstRetry: number;
  secondDelay: number;
  afterSecondRetry: number;
  resetDelay: number;
  pendingAfterFinalError: number;
}

function runNormalReconnect(h: Harness): NormalReconnectResult {
  const first = startOpen(h);
  const sseKindsListeners = first.listenerCount("snapshot");
  first.emitError();
  const firstDelay = h.timers.lastDelay();
  h.timers.runNext();
  const afterFirstRetry = h.instances.length;
  const second = h.instances[1];
  if (!second) throw new Error("first reconnect did not create an EventSource");
  second.emitError();
  const secondDelay = h.timers.lastDelay();
  h.timers.runNext();
  const afterSecondRetry = h.instances.length;
  const third = h.instances[2];
  if (!third) throw new Error("second reconnect did not create an EventSource");
  third.emitOpen();
  third.emitError();
  const resetDelay = h.timers.lastDelay();
  return {
    sseKindsListeners,
    firstDelay,
    afterFirstRetry,
    secondDelay,
    afterSecondRetry,
    resetDelay,
    pendingAfterFinalError: h.timers.pendingCount(),
  };
}

test("normal visible reconnect backoff is unchanged and SSE_KINDS is registered", async () => {
  const harness = await createHarness(await loadSource());
  try {
    const result = runNormalReconnect(harness);
    const expected: NormalReconnectResult = {
      sseKindsListeners: 1,
      firstDelay: 1000,
      afterFirstRetry: 2,
      secondDelay: 2000,
      afterSecondRetry: 3,
      resetDelay: 1000,
      pendingAfterFinalError: 1,
    };
    expect(result).toEqual(expected);
  } finally {
    harness.dispose();
  }
});

interface SameGenerationRaceResult {
  pendingBeforeStale: number;
  retryWasSet: boolean;
  pendingAfterStale: number;
  retryPreserved: boolean;
  instancesBeforeStale: number;
  instancesAfterStale: number;
  delayAfterStale: number;
}

function runSameGenerationRetryRace(h: Harness): SameGenerationRaceResult {
  const first = startOpen(h);
  first.emitError();
  const stale = h.timers.latest();
  if (!stale) throw new Error("expected the first reconnect callback");
  first.emitError();
  const retryBeforeStale = h.api.getSseRetry();
  const pendingBeforeStale = h.timers.pendingCount();
  const instancesBeforeStale = h.instances.length;
  stale();
  const retryAfterStale = h.api.getSseRetry();
  return {
    pendingBeforeStale,
    retryWasSet: retryBeforeStale !== null,
    pendingAfterStale: h.timers.pendingCount(),
    retryPreserved: retryAfterStale === retryBeforeStale,
    instancesBeforeStale,
    instancesAfterStale: h.instances.length,
    delayAfterStale: h.api.getSseDelay(),
  };
}

test("same-generation retry replacement keeps the newer timer when an old callback runs", async () => {
  const harness = await createHarness(await loadSource());
  try {
    const result = runSameGenerationRetryRace(harness);
    expect(result).toEqual({
      pendingBeforeStale: 1,
      retryWasSet: true,
      pendingAfterStale: 1,
      retryPreserved: true,
      instancesBeforeStale: 1,
      instancesAfterStale: 1,
      delayAfterStale: 1000,
    });
  } finally {
    harness.dispose();
  }
});

interface RestoredRetryRaceResult {
  restored: boolean;
  retryWasSet: boolean;
  pendingBeforeStale: number;
  pendingAfterStale: number;
  retryPreserved: boolean;
  instancesBeforeStale: number;
  instancesAfterStale: number;
  delayBeforeStale: number;
  delayAfterStale: number;
}

function runRestoredRetryRace(h: Harness): RestoredRetryRaceResult {
  const first = startOpen(h);
  first.emitError();
  const preHide = h.timers.latest();
  if (!preHide) throw new Error("expected a pre-hide reconnect callback");
  h.dispatchPageHide(true);
  h.dispatchPageShow(true);
  const resumed = h.instances[1] ?? null;
  const restored = resumed !== null;
  if (resumed) resumed.emitError();
  const retryBeforeStale = h.api.getSseRetry();
  const pendingBeforeStale = h.timers.pendingCount();
  const instancesBeforeStale = h.instances.length;
  const delayBeforeStale = h.api.getSseDelay();
  preHide();
  const retryAfterStale = h.api.getSseRetry();
  return {
    restored,
    retryWasSet: retryBeforeStale !== null,
    pendingBeforeStale,
    pendingAfterStale: h.timers.pendingCount(),
    retryPreserved: retryAfterStale === retryBeforeStale,
    instancesBeforeStale,
    instancesAfterStale: h.instances.length,
    delayBeforeStale,
    delayAfterStale: h.api.getSseDelay(),
  };
}

test("a pre-hide timer callback cannot clear post-restore retry bookkeeping", async () => {
  const harness = await createHarness(await loadSource());
  try {
    const result = runRestoredRetryRace(harness);
    expect(result).toEqual({
      restored: true,
      retryWasSet: true,
      pendingBeforeStale: 1,
      pendingAfterStale: 1,
      retryPreserved: true,
      instancesBeforeStale: 2,
      instancesAfterStale: 2,
      delayBeforeStale: 1000,
      delayAfterStale: 1000,
    });
  } finally {
    harness.dispose();
  }
});

interface StaleSourceResult {
  instancesAfterShow: number;
  staleLogged: boolean;
  pendingAfterStaleError: number;
  instancesAfterStaleError: number;
  freshLogged: boolean;
}

function runStaleSourceAfterRestore(h: Harness): StaleSourceResult {
  const first = startOpen(h);
  h.dispatchPageHide(true);
  h.dispatchPageShow(true);
  const instancesAfterShow = h.instances.length;
  first.emitMessage(JSON.stringify({ kind: "tech", message: "stale fake" }));
  first.emitError();
  const staleLogged = h.logs.includes("tech:stale fake");
  const pendingAfterStaleError = h.timers.pendingCount();
  const instancesAfterStaleError = h.instances.length;
  const resumed = h.instances[1] ?? null;
  if (resumed) {
    resumed.emitNamed("tech", JSON.stringify({ kind: "tech", message: "fresh fake" }));
  }
  const freshLogged = h.logs.includes("tech:fresh fake");
  return {
    instancesAfterShow,
    staleLogged,
    pendingAfterStaleError,
    instancesAfterStaleError,
    freshLogged,
  };
}

test("stale source messages and errors stay inert after restore while fresh named SSE events route", async () => {
  const harness = await createHarness(await loadSource());
  try {
    const result = runStaleSourceAfterRestore(harness);
    expect(result).toEqual({
      instancesAfterShow: 2,
      staleLogged: false,
      pendingAfterStaleError: 0,
      instancesAfterStaleError: 2,
      freshLogged: true,
    });
  } finally {
    harness.dispose();
  }
});


test("duplicate persisted pageshow leaves a failed restore's retry pending", async () => {
  const h = await createHarness(await loadSource());
  try {
    startOpen(h);
    h.dispatchPageHide(true);
    h.failNextSource();
    h.dispatchPageShow(true);
    expect(h.instances).toHaveLength(1);
    expect(h.timers.pendingCount()).toBe(1);
    const retry = h.api.getSseRetry();
    h.dispatchPageShow(true);
    expect(h.instances).toHaveLength(1);
    expect(h.api.getSseRetry()).toBe(retry);
    expect(h.timers.pendingCount()).toBe(1);
    h.timers.runNext();
    expect(h.instances).toHaveLength(2);
  } finally { h.dispose(); }
});
