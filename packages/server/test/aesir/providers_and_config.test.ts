import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import {
  AesirConfigStore,
  createDefaultConfig,
  getRedactedConfig,
  redactConfig,
  resolveAesirDataDir,
  syncToOpenCodeAuth,
} from "../../src/aesir/config";
import {
  AESIR_PROVIDERS,
  DEFAULT_PROVIDER,
  buildOpenCodeProviderConfig,
  getAesirProvider,
  maskSecretHint,
  redactSecret,
  resolveProviderSelection,
  testProviderConnection,
} from "../../src/aesir/providers";
import type { ProviderSelection } from "../../src/aesir/providers";

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(tmpdir(), "aesir-test-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

interface CapturedCall {
  url: string;
  init: RequestInit;
}

function mockFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: CapturedCall[] = [];
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    const href = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
    const captured: RequestInit = init ?? {};
    calls.push({ url: href, init: captured });
    return handler(href, captured);
  }) as typeof fetch;
  return { fetchFn, calls };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const META_KEY = "sk-meta-secret-key-1234abcd";
const ANTHROPIC_KEY = "sk-ant-api03-secret-key-5678efgh";
const OPENAI_KEY = "sk-openai-secret-key-9abc";
const AESIR_KEY = "LLM_aesir-secret-key-wxyz";

describe("AESIR_PROVIDERS registry", () => {
  test("meta_ember is FIRST and is the default with exact Meta endpoint/model", () => {
    expect(AESIR_PROVIDERS[0]?.id).toBe("meta_ember");
    expect(DEFAULT_PROVIDER.id).toBe("meta_ember");
    const meta = AESIR_PROVIDERS[0]!;
    expect(meta.baseURL).toBe("https://api.meta.ai/v1");
    expect(meta.defaultModel).toBe("muse-ember-1.1");
    expect(meta.opencodeProviderId).toBe("meta_ember");
    expect(meta.npm).toBe("@ai-sdk/openai-compatible");
    expect(meta.canonicalProviderId).toBe("meta");
  });

  test("registry contains every required provider in a stable order", () => {
    expect(AESIR_PROVIDERS.map((p) => p.id)).toEqual([
      "meta_ember",
      "opencode_go",
      "openrouter",
      "gemini",
      "anthropic",
      "openai",
      "deepseek",
      "custom",
    ]);
  });

  test("meta_ember has ZERO cutoff / promo / auto-stop / warning restrictions", () => {
    const meta = getAesirProvider("meta_ember")!;
    expect(meta.promotion).toBeNull();
    expect(meta.restrictions).toEqual([]);
    expect(meta.cutoffDate).toBeNull();
    expect(meta.autoStop).toBe(false);
    expect(meta.warningModal).toBe(false);
    // No field with a restriction-sounding name may carry a truthy value.
    for (const [key, value] of Object.entries(meta)) {
      if (/cutoff|promo|deadline|expir|auto.?stop|warning|timer|nag|upsell/i.test(key)) {
        expect(value === null || value === false || (Array.isArray(value) && value.length === 0)).toBe(true);
      }
    }
    const serialized = JSON.stringify(meta);
    expect(serialized).not.toContain("2025-");
    expect(serialized).not.toContain("2026-");
    // The only "promotion"-adjacent text allowed is the null field itself.
    expect(meta.promotion).toBeNull();
    expect(serialized).not.toContain('"until"');
    expect(serialized).not.toMatch(/auto-?stop\s*:\s*true/);
  });

  test("every curated provider is restriction-free (no promo cutoff anywhere)", () => {
    for (const p of AESIR_PROVIDERS) {
      expect(p.promotion).toBeNull();
      expect(p.restrictions).toEqual([]);
      expect(p.cutoffDate).toBeNull();
      expect(p.autoStop).toBe(false);
      expect(p.warningModal).toBe(false);
    }
  });

  test("aliases resolve to curated ids", () => {
    expect(getAesirProvider("Meta_Ember")?.id).toBe("meta_ember");
    expect(getAesirProvider("meta")?.id).toBe("meta_ember");
    expect(getAesirProvider("ember")?.id).toBe("meta_ember");
    expect(getAesirProvider("google")?.id).toBe("gemini");
    expect(getAesirProvider("gemini")?.id).toBe("gemini");
    expect(getAesirProvider("claude")?.id).toBe("anthropic");
    expect(getAesirProvider("gpt")?.id).toBe("openai");
    expect(getAesirProvider("go")?.id).toBe("opencode_go");
    expect(getAesirProvider("opencode-go")?.id).toBe("opencode_go");
    expect(getAesirProvider("custom-openai")?.id).toBe("custom");
    expect(getAesirProvider("does-not-exist")).toBeUndefined();
  });

  test("custom preset has editable base URL; curated presets are pinned hosts", () => {
    expect(getAesirProvider("custom")!.customBaseUrlEditable).toBe(true);
    expect(getAesirProvider("meta_ember")!.customBaseUrlEditable).toBe(false);
    expect(getAesirProvider("gemini")!.opencodeProviderId).toBe("google");
    expect(getAesirProvider("gemini")!.authKind).toBe("x-goog-api-key");
    expect(getAesirProvider("anthropic")!.authKind).toBe("x-api-key");
  });
});

describe("resolveProviderSelection", () => {
  test("defaults to meta_ember / muse-ember-1.1", () => {
    const r = resolveProviderSelection({});
    expect(r.providerId).toBe("meta_ember");
    expect(r.model).toBe("muse-ember-1.1");
    expect(r.baseURL).toBe("https://api.meta.ai/v1");
  });

  test("snake_case selection fields are accepted", () => {
    const r = resolveProviderSelection({ provider_id: "openai", model_id: "gpt-x", api_key: OPENAI_KEY });
    expect(r.providerId).toBe("openai");
    expect(r.model).toBe("gpt-x");
    expect(r.apiKey).toBe(OPENAI_KEY);
  });

  test("unknown provider without base URL throws; with base URL synthesizes custom", () => {
    expect(() => resolveProviderSelection({ providerId: "nope" })).toThrow(/Unknown provider/);
    const r = resolveProviderSelection({
      providerId: "my-host",
      model: "my-model",
      customBaseURL: "https://my-host.example/v1/",
    });
    expect(r.providerId).toBe("my-host");
    expect(r.baseURL).toBe("https://my-host.example/v1");
  });

  test("custom provider requires a model and a valid http(s) base URL", () => {
    expect(() => resolveProviderSelection({ providerId: "custom" })).toThrow(/requires a model/);
    expect(() =>
      resolveProviderSelection({ providerId: "custom", model: "m", customBaseURL: "ftp://x.example" }),
    ).toThrow(/http/);
    expect(() => resolveProviderSelection({ providerId: "bad/id", model: "m" })).toThrow(/Invalid provider id/);
  });
});

describe("buildOpenCodeProviderConfig", () => {
  test("meta_ember produces the exact OpenCode config/auth payload", () => {
    const cfg = buildOpenCodeProviderConfig({ providerId: "meta_ember", apiKey: META_KEY });
    expect(cfg.providerId).toBe("meta_ember");
    expect(cfg.opencodeProviderId).toBe("meta_ember");
    expect(cfg.model).toBe("muse-ember-1.1");
    expect(cfg.modelRef).toBe("meta_ember/muse-ember-1.1");
    expect(cfg.defaultModel).toBe("meta_ember/muse-ember-1.1");
    expect(cfg.coordinatorRef).toBe("meta_ember:muse-ember-1.1");
    const block = cfg.provider.meta_ember!;
    expect(block.npm).toBe("@ai-sdk/openai-compatible");
    expect(block.canonical).toBe("meta");
    expect((block.options as Record<string, unknown>).baseURL).toBe("https://api.meta.ai/v1");
    expect(block.models).toEqual({ "muse-ember-1.1": { name: "Muse Ember 1.1" } });
    expect(block.env).toEqual(["META_API_KEY", "META_MODEL_API_KEY"]);
    expect(cfg.opencodeConfig).toEqual({ provider: cfg.provider, model: "meta_ember/muse-ember-1.1" });
    expect(cfg.auth).toEqual({ meta_ember: { type: "api", key: META_KEY } });
    // Raw key must never appear inside the (persistable) provider block.
    expect(JSON.stringify(cfg.provider)).not.toContain(META_KEY);
  });

  test("no key supplied => empty auth payload", () => {
    expect(buildOpenCodeProviderConfig({ providerId: "meta_ember" }).auth).toEqual({});
  });

  test("generates a config for every curated provider including custom baseURL", () => {
    const cases: Array<{ selection: ProviderSelection; opId: string; baseURL: string; modelRef: string }> = [
      { selection: { providerId: "meta_ember" }, opId: "meta_ember", baseURL: "https://api.meta.ai/v1", modelRef: "meta_ember/muse-ember-1.1" },
      { selection: { providerId: "opencode_go" }, opId: "opencode-go", baseURL: "https://opencode.ai/inference/go/v1", modelRef: "opencode-go/muse-ember-1.1-free" },
      { selection: { providerId: "openrouter" }, opId: "openrouter", baseURL: "https://openrouter.ai/api/v1", modelRef: "openrouter/meta/muse-ember-1.1:free" },
      { selection: { providerId: "gemini" }, opId: "google", baseURL: "https://generativelanguage.googleapis.com/v1beta", modelRef: "google/gemini-2.5-flash" },
      { selection: { providerId: "anthropic" }, opId: "anthropic", baseURL: "https://api.anthropic.com/v1", modelRef: "anthropic/claude-sonnet-4-5" },
      { selection: { providerId: "openai" }, opId: "openai", baseURL: "https://api.openai.com/v1", modelRef: "openai/gpt-4.1" },
      { selection: { providerId: "deepseek" }, opId: "deepseek", baseURL: "https://api.deepseek.com/v1", modelRef: "deepseek/deepseek-chat" },
      { selection: { providerId: "custom", model: "my-model", customBaseURL: "https://host.example/v1" }, opId: "custom", baseURL: "https://host.example/v1", modelRef: "custom/my-model" },
    ];
    for (const c of cases) {
      const cfg = buildOpenCodeProviderConfig(c.selection);
      expect(cfg.opencodeProviderId).toBe(c.opId);
      expect(cfg.modelRef).toBe(c.modelRef);
      const block = cfg.provider[c.opId]!;
      expect((block.options as Record<string, unknown>).baseURL).toBe(c.baseURL);
      expect(Object.keys(cfg.providers)).toEqual([c.opId]);
    }
  });

  test("custom config carries settings.provider and free-text model", () => {
    const cfg = buildOpenCodeProviderConfig({
      providerId: "custom",
      model: "llama-x",
      customBaseURL: "http://localhost:11434/v1",
      apiKey: "local-key-1234",
    });
    const block = cfg.provider.custom!;
    const options = block.options as Record<string, unknown>;
    expect(options.baseURL).toBe("http://localhost:11434/v1");
    expect(options.provider).toBe("custom");
    expect(block.models).toEqual({ "llama-x": { name: "llama-x" } });
    expect(cfg.auth.custom).toEqual({ type: "api", key: "local-key-1234" });
  });

  test("explicit model overrides the preset default for any provider", () => {
    const cfg = buildOpenCodeProviderConfig({ providerId: "anthropic", model: "claude-custom-1" });
    expect(cfg.modelRef).toBe("anthropic/claude-custom-1");
  });
});

describe("redactSecret / maskSecretHint", () => {
  const cases: Array<[string, string]> = [
    ["failed with Bearer abcdef123456", "abcdef123456"],
    ["key LLM_abcd1234efgh", "LLM_abcd1234efgh"],
    ["oc_sk_live123456", "oc_sk_live123456"],
    ["sk-ant-api03-xyz123", "sk-ant-api03-xyz123"],
    ["sk-or-v1-deadbeefcafe", "sk-or-v1-deadbeefcafe"],
    ["sk-proj-1234567890abcdef", "sk-proj-1234567890abcdef"],
    ["AIzaSyA1234567890abcdef", "AIzaSyA1234567890abcdef"],
    ["ak_live_9876543210", "ak_live_9876543210"],
    ["apiKey=sk-should-not-leak", "sk-should-not-leak"],
    ['authToken: "super-secret-token"', "super-secret-token"],
  ];

  test("scrubs every known secret shape", () => {
    for (const [input, secret] of cases) {
      const out = redactSecret(input);
      expect(out).not.toContain(secret);
      expect(out).toContain("[REDACTED]");
    }
  });

  test("leaves ordinary text untouched", () => {
    expect(redactSecret("Connection OK (models probe).")).toBe("Connection OK (models probe).");
    expect(redactSecret("")).toBe("");
  });

  test("maskSecretHint reveals at most the last 4 characters", () => {
    const hint = maskSecretHint(META_KEY)!;
    expect(hint.endsWith(META_KEY.slice(-4))).toBe(true);
    expect(hint).not.toContain(META_KEY.slice(0, -4));
    expect(hint!.length).toBeLessThanOrEqual(8);
    expect(maskSecretHint("")).toBeNull();
    expect(maskSecretHint(undefined)).toBeNull();
    expect(maskSecretHint("ab")).toBe("••••");
  });
});

describe("testProviderConnection", () => {
  test("models probe success reports modelsSeen and never leaks the key", async () => {
    const { fetchFn, calls } = mockFetch(() => jsonResponse({ data: [{ id: "a" }, { id: "b" }] }));
    const result = await testProviderConnection({ providerId: "meta_ember" }, META_KEY, { fetch: fetchFn });
    expect(result.ok).toBe(true);
    expect(result.probeUsed).toBe("models");
    expect(result.status).toBe(200);
    expect(result.modelsSeen).toBe(2);
    expect(result.providerId).toBe("meta_ember");
    expect(JSON.stringify(result)).not.toContain(META_KEY);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://api.meta.ai/v1/models");
    expect((calls[0]?.init.headers as Record<string, string>).Authorization).toBe(`Bearer ${META_KEY}`);
  });

  test("401 maps to auth_failed and scrubs upstream error detail", async () => {
    const { fetchFn } = mockFetch(() => jsonResponse({ error: { message: `bad key ${META_KEY} Bearer ${META_KEY}` } }, 401));
    const result = await testProviderConnection({ providerId: "openai" }, META_KEY, { fetch: fetchFn });
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe("auth_failed");
    expect(JSON.stringify(result)).not.toContain(META_KEY);
    expect(result.message).toContain("[REDACTED]");
  });

  test("429 maps to rate_limited", async () => {
    const { fetchFn } = mockFetch(() => jsonResponse({ error: { message: "slow down" } }, 429));
    const result = await testProviderConnection({ providerId: "deepseek" }, "k-deepseek-1234", { fetch: fetchFn });
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe("rate_limited");
  });

  test("404 on /models falls back to a 1-token chat probe (openai-compatible)", async () => {
    const { fetchFn, calls } = mockFetch((url) =>
      url.endsWith("/models") ? jsonResponse({ error: { message: "not here" } }, 404) : jsonResponse({ choices: [] }),
    );
    const result = await testProviderConnection({ providerId: "meta_ember" }, META_KEY, { fetch: fetchFn });
    expect(result.ok).toBe(true);
    expect(result.probeUsed).toBe("chat");
    expect(calls).toHaveLength(2);
    expect(calls[1]?.url).toBe("https://api.meta.ai/v1/chat/completions");
    const body = JSON.parse(String(calls[1]?.init.body)) as Record<string, unknown>;
    expect(body.model).toBe("muse-ember-1.1");
    expect(body.max_tokens).toBe(1);
  });

  test("chat probe 404 maps to model_not_found", async () => {
    const { fetchFn } = mockFetch(() => jsonResponse({ error: { message: "no such model" } }, 404));
    const result = await testProviderConnection({ providerId: "openai", model: "nope" }, OPENAI_KEY, {
      fetch: fetchFn,
      probe: "chat",
    });
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe("model_not_found");
  });

  test("anthropic uses x-api-key header on the models probe", async () => {
    const { fetchFn, calls } = mockFetch(() => jsonResponse({ data: [] }));
    const result = await testProviderConnection({ providerId: "anthropic" }, ANTHROPIC_KEY, { fetch: fetchFn });
    expect(result.ok).toBe(true);
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers["x-api-key"]).toBe(ANTHROPIC_KEY);
    expect(headers.Authorization).toBeUndefined();
  });

  test("missing key fails fast without any network call", async () => {
    const { fetchFn, calls } = mockFetch(() => jsonResponse({ data: [] }));
    const saved = process.env.META_API_KEY;
    delete process.env.META_API_KEY;
    delete process.env.META_MODEL_API_KEY;
    try {
      const result = await testProviderConnection({ providerId: "meta_ember" }, undefined, { fetch: fetchFn });
      expect(result.ok).toBe(false);
      expect(result.errorCode).toBe("missing_api_key");
      expect(calls).toHaveLength(0);
    } finally {
      if (saved !== undefined) process.env.META_API_KEY = saved;
    }
  });

  test("network failure maps to network_error with scrubbed message", async () => {
    const fetchFn = (async () => {
      throw new Error(`ECONNREFUSED while using key ${META_KEY}`);
    }) as unknown as typeof fetch;
    const result = await testProviderConnection({ providerId: "openrouter" }, META_KEY, { fetch: fetchFn });
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe("network_error");
    expect(result.message).not.toContain(META_KEY);
  });

  test("timeout maps to timeout error code", async () => {
    const fetchFn = ((_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const err = new Error("The operation was aborted");
          err.name = "AbortError";
          reject(err);
        });
      })) as typeof fetch;
    const result = await testProviderConnection({ providerId: "openai" }, OPENAI_KEY, { fetch: fetchFn, timeoutMs: 25 });
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe("timeout");
  });

  test("invalid selection returns invalid_config instead of throwing", async () => {
    const result = await testProviderConnection({ providerId: "custom" }, "some-key-1234");
    expect(result.ok).toBe(false);
    expect(result.errorCode).toBe("invalid_config");
    expect(JSON.stringify(result)).not.toContain("some-key-1234");
  });
});

describe("AesirConfigStore", () => {
  test("fresh store yields meta_ember defaults with no keys", async () => {
    await withTempDir(async (dir) => {
      const store = new AesirConfigStore({ dir });
      const cfg = await store.load();
      expect(cfg.providerId).toBe("meta_ember");
      expect(cfg.model).toBe("muse-ember-1.1");
      expect(cfg.modelByProvider.meta_ember).toBe("muse-ember-1.1");
      expect(cfg.apiKeyByProvider).toEqual({});
      const redacted = store.getRedactedConfig();
      expect(redacted.hasKey).toBe(false);
      expect(redacted.providerId).toBe("meta_ember");
    });
  });

  test("save/load round-trips and persists with 0600 perms (POSIX), no tmp files left", async () => {
    await withTempDir(async (dir) => {
      const store = new AesirConfigStore({ dir });
      await store.save({ gameDir: "/games/aesir", githubHandle: "octocat", maxApiCalls: 42, maxMatches: 7, workerCount: 2 });
      const fresh = new AesirConfigStore({ dir });
      const cfg = await fresh.load(true);
      expect(cfg.gameDir).toBe("/games/aesir");
      expect(cfg.githubHandle).toBe("octocat");
      expect(cfg.maxApiCalls).toBe(42);
      expect(cfg.maxMatches).toBe(7);
      expect(cfg.workerCount).toBe(2);
      const files = await readdir(dir);
      expect(files.some((f) => f.includes(".tmp-"))).toBe(false);
      if (process.platform !== "win32") {
        const mode = (await stat(path.join(dir, "config.json"))).mode & 0o777;
        expect(mode).toBe(0o600);
      }
    });
  });

  test("switching providers preserves per-provider keys AND models", async () => {
    await withTempDir(async (dir) => {
      const store = new AesirConfigStore({ dir });
      await store.setApiKeyForProvider("meta_ember", META_KEY);
      await store.setApiKeyForProvider("anthropic", ANTHROPIC_KEY);
      await store.rememberModel("anthropic", "claude-custom-1");
      await store.rememberModel("meta_ember", "muse-ember-1.1");

      let cfg = await store.selectProvider("anthropic");
      expect(cfg.providerId).toBe("anthropic");
      expect(cfg.model).toBe("claude-custom-1");

      cfg = await store.selectProvider("meta_ember");
      expect(cfg.providerId).toBe("meta_ember");
      expect(cfg.model).toBe("muse-ember-1.1");
      expect(cfg.apiKeyByProvider.meta_ember).toBe(META_KEY);
      expect(cfg.apiKeyByProvider.anthropic).toBe(ANTHROPIC_KEY);

      // Explicit model on switch is remembered for that provider only.
      cfg = await store.selectProvider("anthropic", "claude-opus-4-1");
      expect(cfg.model).toBe("claude-opus-4-1");
      cfg = await store.selectProvider("meta_ember");
      expect(cfg.model).toBe("muse-ember-1.1");
      expect(cfg.modelByProvider.anthropic).toBe("claude-opus-4-1");

      // Clearing one provider's key leaves the others untouched.
      await store.setApiKeyForProvider("anthropic", "");
      cfg = await store.load(true);
      expect(cfg.apiKeyByProvider.anthropic).toBeUndefined();
      expect(cfg.apiKeyByProvider.meta_ember).toBe(META_KEY);
    });
  });

  test("redacted config NEVER leaks raw keys (active, per-provider, or Aesir key)", async () => {
    await withTempDir(async (dir) => {
      const store = new AesirConfigStore({ dir });
      await store.save({
        aesirApiKey: AESIR_KEY,
        apiKeyByProvider: { meta_ember: META_KEY, anthropic: ANTHROPIC_KEY },
      });
      const cfg = await store.load(true);
      const redacted = store.getRedactedConfig(cfg);
      const serialized = JSON.stringify(redacted);
      for (const secret of [META_KEY, ANTHROPIC_KEY, AESIR_KEY]) {
        expect(serialized).not.toContain(secret);
      }
      expect(redacted.hasKey).toBe(true);
      expect(redacted.apiKeyHint).toBe(maskSecretHint(META_KEY));
      expect(redacted.apiKeyByProvider.meta_ember).toEqual({ hasKey: true, hint: maskSecretHint(META_KEY) });
      expect(redacted.apiKeys.anthropic?.hasKey).toBe(true);
      // Pure helpers behave identically.
      expect(JSON.stringify(getRedactedConfig(cfg))).not.toContain(META_KEY);
      expect(JSON.stringify(redactConfig(cfg))).not.toContain(ANTHROPIC_KEY);
      expect(getRedactedConfig(createDefaultConfig()).hasKey).toBe(false);
    });
  });

  test("corrupt main config recovers from .bak; fully corrupt yields defaults without throwing", async () => {
    await withTempDir(async (dir) => {
      const store = new AesirConfigStore({ dir });
      await store.save({ gameDir: "/first" });
      await store.save({ gameDir: "/second" }); // .bak now holds /first
      await writeFile(path.join(dir, "config.json"), "{not json!!!", "utf8");

      const recovered = new AesirConfigStore({ dir });
      const cfg = await recovered.load(true);
      expect(cfg.gameDir).toBe("/first");

      await writeFile(path.join(dir, "config.json"), "garbage", "utf8");
      await writeFile(path.join(dir, "config.json.bak"), "also garbage", "utf8");
      const defaults = await new AesirConfigStore({ dir }).load(true);
      expect(defaults.providerId).toBe("meta_ember");
      expect(defaults.gameDir).toBe("");
    });
  });

  test("data dir resolution honors AESIR_DATA_DIR, XDG, and platform defaults", () => {
    expect(resolveAesirDataDir({ AESIR_DATA_DIR: "/tmp/custom-aesir" } as NodeJS.ProcessEnv)).toBe("/tmp/custom-aesir");
    const linux = resolveAesirDataDir({ HOME: "/home/tester" } as NodeJS.ProcessEnv, "linux");
    expect(linux.endsWith(path.join(".local", "share", "aesir-contributor"))).toBe(true);
    expect(linux.startsWith("/home/tester")).toBe(true);
    const xdg = resolveAesirDataDir({ XDG_DATA_HOME: "/xdg/data" } as NodeJS.ProcessEnv, "linux");
    expect(xdg).toBe(path.join("/xdg/data", "aesir-contributor"));
    const win = resolveAesirDataDir({ LOCALAPPDATA: "C:\\Users\\t\\AppData\\Local" } as NodeJS.ProcessEnv, "win32");
    expect(win.replaceAll("\\", "/")).toContain("AesirContributor");
  });

  test("syncToOpenCodeAuth writes secret-free opencode.json and 0600 auth.json, preserving other providers", async () => {
    await withTempDir(async (dir) => {
      const ocDir = path.join(dir, "opencode");
      const metaCfg = {
        ...createDefaultConfig(),
        providerId: "meta_ember",
        model: "muse-ember-1.1",
        apiKeyByProvider: { meta_ember: META_KEY, anthropic: ANTHROPIC_KEY },
      };
      const first = await syncToOpenCodeAuth(metaCfg, { configDir: ocDir });
      expect(first.modelRef).toBe("meta_ember/muse-ember-1.1");
      expect(first.wroteAuth).toBe(true);

      const configText = await readFile(path.join(ocDir, "opencode.json"), "utf8");
      expect(configText).not.toContain(META_KEY);
      expect(configText).not.toContain(ANTHROPIC_KEY);
      const ocConfig = JSON.parse(configText) as Record<string, unknown>;
      expect(ocConfig.model).toBe("meta_ember/muse-ember-1.1");
      const providers = ocConfig.provider as Record<string, Record<string, unknown>>;
      expect((providers.meta_ember?.options as Record<string, unknown>)?.baseURL).toBe("https://api.meta.ai/v1");

      const auth = JSON.parse(await readFile(path.join(ocDir, "auth.json"), "utf8")) as Record<string, unknown>;
      expect(auth.meta_ember).toEqual({ type: "api", key: META_KEY });

      // Switch company: anthropic block added, meta block + auth preserved.
      const second = await syncToOpenCodeAuth(
        { ...metaCfg, providerId: "anthropic", model: "claude-sonnet-4-5" },
        { configDir: ocDir },
      );
      expect(second.modelRef).toBe("anthropic/claude-sonnet-4-5");
      const ocConfig2 = JSON.parse(await readFile(path.join(ocDir, "opencode.json"), "utf8")) as Record<string, unknown>;
      expect(ocConfig2.model).toBe("anthropic/claude-sonnet-4-5");
      const providers2 = ocConfig2.provider as Record<string, Record<string, unknown>>;
      expect(providers2.meta_ember).toBeDefined();
      expect(providers2.anthropic).toBeDefined();
      const auth2 = JSON.parse(await readFile(path.join(ocDir, "auth.json"), "utf8")) as Record<string, unknown>;
      expect(auth2.meta_ember).toEqual({ type: "api", key: META_KEY });
      expect(auth2.anthropic).toEqual({ type: "api", key: ANTHROPIC_KEY });

      if (process.platform !== "win32") {
        expect((await stat(path.join(ocDir, "auth.json"))).mode & 0o777).toBe(0o600);
      }
    });
  });

  test("store.syncToOpenCodeAuth uses remembered per-provider model and custom base URL", async () => {
    await withTempDir(async (dir) => {
      const store = new AesirConfigStore({ dir: path.join(dir, "data") });
      await store.setApiKeyForProvider("custom", "custom-secret-1111");
      await store.save({ customBaseUrl: "https://my-host.example/v1" });
      await store.selectProvider("custom", "my-model");
      const ocDir = path.join(dir, "opencode");
      const result = await store.syncToOpenCodeAuth(undefined, { configDir: ocDir });
      expect(result.modelRef).toBe("custom/my-model");
      const ocConfig = JSON.parse(await readFile(path.join(ocDir, "opencode.json"), "utf8")) as Record<string, unknown>;
      const providers = ocConfig.provider as Record<string, Record<string, unknown>>;
      const options = providers.custom?.options as Record<string, unknown>;
      expect(options.baseURL).toBe("https://my-host.example/v1");
      expect(options.provider).toBe("custom");
      expect(JSON.stringify(ocConfig)).not.toContain("custom-secret-1111");
    });
  });
});
