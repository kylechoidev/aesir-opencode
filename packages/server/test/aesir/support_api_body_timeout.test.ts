import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

interface ApiOptions {
  method?: string;
  body?: unknown;
  timeoutMs?: number;
  cache?: string;
}
interface ApiHandle {
  api: (requestPath: string, opts?: ApiOptions) => Promise<unknown>;
  apiAny: (paths: string[], opts?: ApiOptions) => Promise<unknown>;
}
interface AbortSignalLike {
  aborted: boolean;
  addEventListener: (type: string, listener: () => void) => void;
}
interface FetchInitLike {
  method?: string;
  signal?: AbortSignalLike;
  body?: string;
  headers?: Record<string, string>;
  credentials?: string;
  cache?: string;
}
interface ResponseLike {
  ok: boolean;
  status: number;
  text: () => Promise<string>;
}
type FetchHandler = (requestPath: string, init: FetchInitLike) => Promise<ResponseLike>;
interface Tracked {
  done: boolean;
  value: unknown;
  error: unknown;
}
interface ErrorInfo {
  name: string;
  message: string;
  status: number;
  code: string;
}

class ManualClock {
  private nowMs = 0;
  private nextId = 1;
  private timers = new Map<number, { due: number; callback: () => void }>();
  setTimeout = (callback: () => void, delay: number): number => {
    const id = this.nextId;
    this.nextId += 1;
    this.timers.set(id, { due: this.nowMs + delay, callback });
    return id;
  };
  clearTimeout = (id: number): void => {
    this.timers.delete(id);
  };
  advance = (ms: number): void => {
    const target = this.nowMs + ms;
    for (;;) {
      let chosen: { id: number; due: number; callback: () => void } | undefined;
      for (const [id, entry] of this.timers.entries()) {
        if (entry.due <= target && (chosen === undefined || entry.due < chosen.due)) {
          chosen = { id, due: entry.due, callback: entry.callback };
        }
      }
      if (chosen === undefined) break;
      this.timers.delete(chosen.id);
      this.nowMs = chosen.due;
      chosen.callback();
    }
    this.nowMs = target;
  };
  pending = (): number => this.timers.size;
}

function abortError(): Error {
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  return error;
}
function gated<T>(signal: AbortSignalLike | undefined): Promise<T> {
  return new Promise<T>((_resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    signal?.addEventListener('abort', () => reject(abortError()));
  });
}
async function flush(): Promise<void> {
  for (let i = 0; i < 25; i += 1) await Promise.resolve();
  await new Promise<void>((resolve) => { setTimeout(resolve, 0); });
  for (let i = 0; i < 25; i += 1) await Promise.resolve();
}
function track(promise: Promise<unknown>): Tracked {
  const tracked: Tracked = { done: false, value: undefined, error: undefined };
  void promise.then((value) => { tracked.done = true; tracked.value = value; }, (error: unknown) => { tracked.done = true; tracked.error = error; });
  return tracked;
}
function errorInfo(error: unknown): ErrorInfo {
  const record = error as Record<string, unknown>;
  return {
    name: String(record?.name ?? ''),
    message: String(record?.message ?? ''),
    status: Number(record?.status ?? -1),
    code: String(record?.code ?? ''),
  };
}
function textResponse(status: number, bodyText: string): ResponseLike {
  return { ok: status >= 200 && status < 300, status, text: async () => bodyText };
}

function resolveSourcePath(): string {
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const envPath = process.env.AESIR_TEST_MODULE ?? process.env.AESIR_APP_JS;
  const candidates: string[] = [];
  if (envPath) {
    if (envPath.startsWith('file:')) candidates.push(fileURLToPath(envPath));
    else if (path.isAbsolute(envPath)) candidates.push(envPath);
    else {
      candidates.push(path.resolve(process.cwd(), envPath));
      candidates.push(path.resolve(testDir, envPath));
    }
  }
  let dir = testDir;
  for (let depth = 0; depth < 8; depth += 1) {
    candidates.push(path.join(dir, 'packages', 'aesir-ui', 'app.js'));
    candidates.push(path.join(dir, 'receipts', 'public-review', 'client-source', 'packages', 'aesir-ui', 'app.js'));
    candidates.push(path.join(dir, 'runtime', 'public-client', 'next', 'combined', 'source', 'app.js'));
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error('app.js source not found; set AESIR_TEST_MODULE to the original or candidate app.js path');
}

const SOURCE = fs.readFileSync(resolveSourcePath(), 'utf8');
function extract(startMarker: string, endMarker: string): string {
  const start = SOURCE.indexOf(startMarker);
  if (start < 0) throw new Error('start marker missing: ' + startMarker);
  const end = SOURCE.indexOf(endMarker, start);
  if (end < 0) throw new Error('end marker missing: ' + endMarker);
  return SOURCE.slice(start, end);
}
const scrubSrc = extract('export function scrub(text) {', 'function clock(ts) {').replace('export function scrub', 'function scrub');
const apiErrorSrc = extract('class ApiError extends Error {', 'async function api(path,');
const apiSrc = extract('async function api(path,', 'async function apiAny(paths, opts) {');
const apiAnySrc = extract('async function apiAny(paths, opts) {', 'const els = {');
if (!apiSrc.includes('async function api(path,')) throw new Error('api extraction failed');
if (!apiAnySrc.includes('async function apiAny(paths, opts)')) throw new Error('apiAny extraction failed');

function makeHarness(handler: FetchHandler): { clock: ManualClock; calls: string[]; api: ApiHandle['api']; apiAny: ApiHandle['apiAny'] } {
  const clock = new ManualClock();
  const calls: string[] = [];
  const fetchMock: FetchHandler = async (requestPath, init) => {
    calls.push(requestPath);
    return handler(requestPath, init);
  };
  const sandbox: Record<string, unknown> = {
    console,
    fetch: fetchMock,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    AbortController,
  };
  vm.createContext(sandbox);
  const combined = [scrubSrc, apiErrorSrc, apiSrc, apiAnySrc, 'globalThis.__api = { api, apiAny };'].join('\n');
  vm.runInContext(combined, sandbox, { filename: 'extracted-app.js' });
  const handle = sandbox.__api as ApiHandle;
  return { clock, calls, api: handle.api, apiAny: handle.apiAny };
}

describe('api timeout through fetch and response body', () => {
  test('hanging fetch is classified as timeout', async () => {
    const h = makeHarness(async (_requestPath, init) => gated<ResponseLike>(init.signal));
    const tracked = track(h.api('/hang-fetch', { timeoutMs: 1000 }));
    await flush();
    expect(tracked.done).toBe(false);
    expect(h.clock.pending()).toBe(1);
    h.clock.advance(1000);
    await flush();
    expect(tracked.done).toBe(true);
    const info = errorInfo(tracked.error);
    expect(info.name).toBe('ApiError');
    expect(info.code).toBe('timeout');
    expect(info.status).toBe(0);
    expect(info.message).toContain('took too long');
    expect(h.clock.pending()).toBe(0);
  });

  test('hanging response body is classified as timeout', async () => {
    const h = makeHarness(async (_requestPath, init) => ({
      ok: true,
      status: 200,
      text: () => gated<string>(init.signal),
    }));
    const tracked = track(h.api('/hang-body', { timeoutMs: 1000 }));
    await flush();
    expect(tracked.done).toBe(false);
    h.clock.advance(500);
    await flush();
    expect(tracked.done).toBe(false);
    expect(h.clock.pending()).toBe(1);
    h.clock.advance(500);
    await flush();
    expect(tracked.done).toBe(true);
    const info = errorInfo(tracked.error);
    expect(info.name).toBe('ApiError');
    expect(info.code).toBe('timeout');
    expect(info.status).toBe(0);
    expect(info.message).toContain('took too long');
    expect(h.clock.pending()).toBe(0);
  });

  test('valid success returns parsed JSON and clears the timer', async () => {
    const h = makeHarness(async () => textResponse(200, JSON.stringify({ ok: true, value: 7 })));
    const result: unknown = await h.api('/ok', { timeoutMs: 1000 });
    expect(result).toEqual({ ok: true, value: 7 });
    expect(h.clock.pending()).toBe(0);
    h.clock.advance(5000);
    expect(h.clock.pending()).toBe(0);
    expect(h.calls).toEqual(['/ok']);
  });

  test('empty valid response returns null and clears the timer', async () => {
    const h = makeHarness(async () => textResponse(200, ''));
    const result: unknown = await h.api('/empty', { timeoutMs: 1000 });
    expect(result).toBeNull();
    expect(h.clock.pending()).toBe(0);
  });

  test('HTTP error envelope message and code are preserved', async () => {
    const h = makeHarness(async () => textResponse(500, JSON.stringify({ error: { message: 'Boom from server', code: 'boom_code' } })));
    const tracked = track(h.api('/boom', { timeoutMs: 1000 }));
    await flush();
    expect(tracked.done).toBe(true);
    const info = errorInfo(tracked.error);
    expect(info.name).toBe('ApiError');
    expect(info.message).toBe('Boom from server');
    expect(info.status).toBe(500);
    expect(info.code).toBe('boom_code');
    expect(h.clock.pending()).toBe(0);
  });

  test('network failure is classified as network_error', async () => {
    const h = makeHarness(async () => { throw new Error('socket closed'); });
    const tracked = track(h.api('/down', { timeoutMs: 1000 }));
    await flush();
    expect(tracked.done).toBe(true);
    const info = errorInfo(tracked.error);
    expect(info.code).toBe('network_error');
    expect(info.status).toBe(0);
    expect(info.message).toContain('local helper');
    expect(h.clock.pending()).toBe(0);
  });

  test('non-abort body read failure is not silent success', async () => {
    const h = makeHarness(async () => ({
      ok: true,
      status: 200,
      text: async () => { throw new Error('stream reset'); },
    }));
    const tracked = track(h.api('/bad-body', { timeoutMs: 1000 }));
    await flush();
    expect(tracked.done).toBe(true);
    const info = errorInfo(tracked.error);
    expect(info.name).toBe('ApiError');
    expect(info.code).toBe('network_error');
    expect(info.status).toBe(0);
    expect(info.message).toContain('read the response');
    expect(h.clock.pending()).toBe(0);
  });

  test('404 falls through to the next apiAny path', async () => {
    const h = makeHarness(async (requestPath) => {
      if (requestPath === '/first') return textResponse(404, JSON.stringify({ message: 'missing first' }));
      if (requestPath === '/second') return textResponse(200, JSON.stringify({ via: 'second' }));
      throw new Error('unexpected fixture path');
    });
    const result: unknown = await h.apiAny(['/first', '/second'], { timeoutMs: 1000 });
    expect(result).toEqual({ via: 'second' });
    expect(h.calls).toEqual(['/first', '/second']);
    expect(h.clock.pending()).toBe(0);
  });

  test('non-404 failure does not fall through in apiAny', async () => {
    const h = makeHarness(async (requestPath) => {
      if (requestPath === '/first') return textResponse(500, JSON.stringify({ error: { message: 'Server boom', code: 'server_boom' } }));
      return textResponse(200, JSON.stringify({ via: 'second' }));
    });
    const tracked = track(h.apiAny(['/first', '/second'], { timeoutMs: 1000 }));
    await flush();
    expect(tracked.done).toBe(true);
    const info = errorInfo(tracked.error);
    expect(info.status).toBe(500);
    expect(info.code).toBe('server_boom');
    expect(h.calls).toEqual(['/first']);
    expect(h.clock.pending()).toBe(0);
  });
});
