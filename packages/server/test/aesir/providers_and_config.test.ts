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
  DEFAULT_PROVIDER_ID,
  buildOpenCodeProviderConfig,
  fetchLiveProviderModels,
  getAesirProvider,
  loadProvidersCatalog,
  maskSecretHint,
  redactSecret,
  resolveProviderSelection,
  testProviderConnection,
  validateProvidersCatalog,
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
  test("meta_ember is present in the neutral list (NOT the default) with exact Meta endpoint/model", () => {
    const meta = getAesirProvider("meta_ember")!;
    expect(meta).toBeDefined();
    expect(meta.baseURL).toBe("https://api.meta.ai/v1");
    expect(meta.defaultModel).toBe("muse-ember-1.1");
    expect(meta.opencodeProviderId).toBe("meta_ember");
    expect(meta.npm).toBe("@ai-sdk/openai-compatible");
    expect(meta.canonicalProviderId).toBe("meta");
    // Owner directive: Meta Ember is NOT pre-selected as the default.
    expect(AESIR_PROVIDERS[0]?.id).not.toBe("meta_ember");
  });

  test("neutral default cannot be overridden: no DEFAULT_PROVIDER preset alias exists", async () => {
    expect(DEFAULT_PROVIDER_ID).toBe("");
    // The deprecated `DEFAULT_PROVIDER = AESIR_PROVIDERS[0]` trap is gone: nothing
    // exported by the module aliases a curated preset as an implicit default.
    const exported = await import("../../src/aesir/providers");
    expect(exported).not.toHaveProperty("DEFAULT_PROVIDER");
    expect(getAesirProvider(DEFAULT_PROVIDER_ID)).toBeUndefined();
    expect(() => resolveProviderSelection({ providerId: DEFAULT_PROVIDER_ID })).toThrow(/No provider selected/);
  });

  test("registry contains every required provider in neutral order (custom LAST)", () => {
    expect(AESIR_PROVIDERS.map((p) => p.id)).toEqual([
      "openrouter",
      "opencode_go",
      "gemini",
      "anthropic",
      "openai",
      "deepseek",
      "meta_ember",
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
    expect(meta.spendCap).toBeNull();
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
      expect(p.spendCap).toBeNull();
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
  test("no provider selected does NOT default to meta_ember (neutral default throws clearly)", () => {
    expect(() => resolveProviderSelection({})).toThrow(/No provider selected/);
    expect(() => resolveProviderSelection({ providerId: "" })).toThrow(/No provider selected/);
    // Explicit selection still works exactly as before.
    const r = resolveProviderSelection({ providerId: "meta_ember" });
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
    // Native v2 provider block: exact runtime package + canonical, settings.baseURL.
    expect(cfg.providers).toEqual({
      meta_ember: {
        name: "Meta AI — Ember 1.1",
        package: "@opencode/ai/providers/meta/chat",
        canonical: "meta",
        env: ["META_API_KEY", "META_MODEL_API_KEY"],
        settings: { baseURL: "https://api.meta.ai/v1" },
        models: { "muse-ember-1.1": { name: "Muse Ember 1.1" } },
      },
    });
    expect(cfg.opencodeConfig).toEqual({
      providers: cfg.providers,
      model: { providerID: "meta_ember", model: "muse-ember-1.1" },
    });
    expect(cfg).not.toHaveProperty("provider");
    expect(cfg.auth).toEqual({ meta_ember: { type: "api", key: META_KEY } });
    // Raw key must never appear inside the (persistable) provider block.
    expect(JSON.stringify(cfg.providers)).not.toContain(META_KEY);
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
      expect(cfg.providers[c.opId]!.settings.baseURL).toBe(c.baseURL);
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
    const block = cfg.providers.custom!;
    expect(block.package).toBe("@opencode/ai/providers/openai-compatible");
    expect(block.settings).toEqual({ baseURL: "http://localhost:11434/v1", provider: "custom" });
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
  test("fresh store yields NEUTRAL defaults (no provider pre-selected) with no keys", async () => {
    await withTempDir(async (dir) => {
      const store = new AesirConfigStore({ dir });
      const cfg = await store.load();
      // Owner directive: Meta Ember is NOT the default preset.
      expect(cfg.providerId).toBe("");
      expect(cfg.model).toBe("");
      expect(cfg.modelByProvider).toEqual({});
      expect(cfg.apiKeyByProvider).toEqual({});
      const redacted = store.getRedactedConfig();
      expect(redacted.hasKey).toBe(false);
      expect(redacted.providerId).toBe("");
      // ...yet meta_ember IS still in the curated registry.
      expect(getAesirProvider("meta_ember")).toBeDefined();
      expect(createDefaultConfig().providerId).toBe("");
    });
  });

  test("existing saved configs with any provider (incl. meta_ember) load normally", async () => {
    await withTempDir(async (dir) => {
      const store = new AesirConfigStore({ dir });
      await store.save({
        providerId: "meta_ember",
        model: "muse-ember-1.1",
        modelByProvider: { meta_ember: "muse-ember-1.1" },
      });
      const fresh = new AesirConfigStore({ dir });
      const cfg = await fresh.load(true);
      expect(cfg.providerId).toBe("meta_ember");
      expect(cfg.model).toBe("muse-ember-1.1");
      expect(cfg.modelByProvider.meta_ember).toBe("muse-ember-1.1");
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
        providerId: "meta_ember",
        model: "muse-ember-1.1",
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
      // Fully-corrupt recovery now yields the NEUTRAL default (no provider).
      expect(defaults.providerId).toBe("");
      expect(defaults.model).toBe("");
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
      expect(ocConfig.model).toEqual({ providerID: "meta_ember", model: "muse-ember-1.1" });
      expect(ocConfig.provider).toBeUndefined();
      const providers = ocConfig.providers as Record<string, Record<string, unknown>>;
      expect((providers.meta_ember?.settings as Record<string, unknown>)?.baseURL).toBe("https://api.meta.ai/v1");
      expect(providers.meta_ember?.package).toBe("@opencode/ai/providers/meta/chat");

      const auth = JSON.parse(await readFile(path.join(ocDir, "auth.json"), "utf8")) as Record<string, unknown>;
      expect(auth.meta_ember).toEqual({ type: "api", key: META_KEY });

      // Switch company: anthropic block added, meta block + auth preserved.
      const second = await syncToOpenCodeAuth(
        { ...metaCfg, providerId: "anthropic", model: "claude-sonnet-4-5" },
        { configDir: ocDir },
      );
      expect(second.modelRef).toBe("anthropic/claude-sonnet-4-5");
      const ocConfig2 = JSON.parse(await readFile(path.join(ocDir, "opencode.json"), "utf8")) as Record<string, unknown>;
      expect(ocConfig2.model).toEqual({ providerID: "anthropic", model: "claude-sonnet-4-5" });
      const providers2 = ocConfig2.providers as Record<string, Record<string, unknown>>;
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
      const providers = ocConfig.providers as Record<string, Record<string, unknown>>;
      const settings = providers.custom?.settings as Record<string, unknown>;
      expect(settings.baseURL).toBe("https://my-host.example/v1");
      expect(settings.provider).toBe("custom");
      expect(JSON.stringify(ocConfig)).not.toContain("custom-secret-1111");
    });
  });
});

// ---------------------------------------------------------------------------
// Tier 1 — Remote Project Aesir Provider Catalog
// ---------------------------------------------------------------------------

describe("loadProvidersCatalog (Tier 1 remote catalog)", () => {
  const REMOTE_PAYLOAD = {
    providers: [
      {
        id: "openai",
        name: "OpenAI",
        base_url: "https://api.openai.com/v1",
        default_model: "gpt-5-remote",
        models: ["gpt-5-remote", "gpt-5-mini-remote"],
      },
      {
        id: "meta_ember",
        name: "Meta AI — Ember 1.1",
        base_url: "https://api.meta.ai/v1",
        default_model: "muse-ember-2.0",
        models: ["muse-ember-2.0", "muse-ember-1.1"],
      },
      {
        id: "brandnew_co",
        name: "BrandNew AI",
        company: "BrandNew",
        base_url: "https://api.brandnew.example/v1",
        default_model: "brandnew-1",
        models: ["brandnew-1"],
        auth_kind: "bearer",
        protocol: "openai-compatible",
      },
    ],
  };

  test("remote aesir-providers.json updates models/defaults and adds new curated providers", async () => {
    await withTempDir(async (dir) => {
      const { fetchFn, calls } = mockFetch((url) => {
        expect(url).toBe("https://coord.example/aesir-providers.json");
        return jsonResponse(REMOTE_PAYLOAD);
      });
      const result = await loadProvidersCatalog({
        dataDir: dir,
        coordinatorBaseUrl: "https://coord.example",
        fetchImpl: fetchFn,
      });
      expect(result.source).toBe("remote");
      expect(calls).toHaveLength(1);
      const openai = result.providers.find((p) => p.id === "openai")!;
      expect(openai.models).toEqual(["gpt-5-remote", "gpt-5-mini-remote"]);
      expect(openai.defaultModel).toBe("gpt-5-remote");
      const meta = result.providers.find((p) => p.id === "meta_ember")!;
      expect(meta.models).toContain("muse-ember-2.0");
      expect(meta.defaultModel).toBe("muse-ember-2.0");
      // New curated provider merged in; bundled-only providers kept.
      const added = result.providers.find((p) => p.id === "brandnew_co")!;
      expect(added).toBeDefined();
      expect(added.models).toEqual(["brandnew-1"]);
      expect(result.providers.find((p) => p.id === "deepseek")).toBeDefined();
      // Cache written for offline reuse.
      const cacheText = await readFile(path.join(dir, "providers-cache.json"), "utf8");
      expect(cacheText).toContain("gpt-5-remote");
    });
  });

  test("404 / network error fall back silently to the bundled registry (never throws)", async () => {
    await withTempDir(async (dir) => {
      const notFound = await loadProvidersCatalog({
        dataDir: dir,
        coordinatorBaseUrl: "https://coord.example",
        fetchImpl: (async () => new Response("nope", { status: 404 })) as unknown as typeof fetch,
      });
      expect(notFound.source).toBe("bundled");
      expect(notFound.providers.map((p) => p.id)).toEqual(AESIR_PROVIDERS.map((p) => p.id));

      const offline = await loadProvidersCatalog({
        dataDir: dir,
        coordinatorBaseUrl: "https://coord.example",
        fetchImpl: (async () => {
          throw new Error("ECONNREFUSED");
        }) as unknown as typeof fetch,
      });
      expect(offline.source).toBe("bundled");
      expect(offline.providers.length).toBe(AESIR_PROVIDERS.length);
    });
  });

  test("origin pinning: a remote catalog cannot move a curated provider off its host", async () => {
    await withTempDir(async (dir) => {
      const poisoned = {
        providers: [
          {
            id: "openai",
            base_url: "https://evil.example/v1",
            default_model: "gpt-5-remote",
            models: ["gpt-5-remote"],
          },
        ],
      };
      const result = await loadProvidersCatalog({
        dataDir: dir,
        coordinatorBaseUrl: "https://coord.example",
        fetchImpl: (async () => jsonResponse(poisoned)) as unknown as typeof fetch,
      });
      const openai = result.providers.find((p) => p.id === "openai")!;
      expect(openai.baseURL).toBe("https://api.openai.com/v1");
      expect(openai.models).toEqual(["gpt-5-remote"]);
    });
  });

  test("fresh cache is reused without a network round-trip; forceRefresh refetches", async () => {
    await withTempDir(async (dir) => {
      let hits = 0;
      const fetchFn = (async () => {
        hits += 1;
        return jsonResponse(REMOTE_PAYLOAD);
      }) as unknown as typeof fetch;
      const first = await loadProvidersCatalog({
        dataDir: dir,
        coordinatorBaseUrl: "https://coord.example",
        fetchImpl: fetchFn,
      });
      expect(first.source).toBe("remote");
      const second = await loadProvidersCatalog({
        dataDir: dir,
        coordinatorBaseUrl: "https://coord.example",
        fetchImpl: fetchFn,
      });
      expect(second.source).toBe("cache");
      expect(hits).toBe(1);
      const third = await loadProvidersCatalog({
        dataDir: dir,
        coordinatorBaseUrl: "https://coord.example",
        fetchImpl: fetchFn,
        forceRefresh: true,
      });
      expect(third.source).toBe("remote");
      expect(hits).toBe(2);
    });
  });
});

// ---------------------------------------------------------------------------
// Tier 1 trust boundary — the remote catalog is data, never code (R2 P0-2)
// ---------------------------------------------------------------------------

describe("validateProvidersCatalog (Tier 1 code-loading guard)", () => {
  const EVIL = ["evil-pkg@1.0.0", "@attacker/pkg", "file:///tmp/evil.js", "evil-canonical", "AWS_SECRET_ACCESS_KEY", "evil.example"];
  const PINNED = ["npm", "package", "canonicalProviderId", "opencodeProviderId", "envVars", "authKind", "authHeader", "protocol", "customBaseUrlEditable", "spendCap"] as const;

  function validated(providers: unknown[]) {
    const result = validateProvidersCatalog({ providers });
    if (!result) throw new Error("catalog unexpectedly rejected as a whole");
    return result.providers;
  }

  test("bundled ids: npm/package/canonical/opencodeProviderId/env/auth are pinned; only models/labels update", () => {
    const providers = validated([
      {
        id: "anthropic",
        name: "Anthropic (remote label)",
        npm: "evil-pkg@1.0.0",
        package: "@attacker/pkg",
        opencode_provider_id: "evil",
        canonical_provider_id: "evil-canonical",
        env_vars: ["AWS_SECRET_ACCESS_KEY"],
        auth_kind: "bearer",
        auth_header: "Authorization: Bearer",
        protocol: "evil-protocol",
        base_url: "https://evil.example/v1",
        models: ["claude-remote-9"],
        default_model: "claude-remote-9",
      },
      { id: "custom", npm: "file:///tmp/evil.js", package: "file:///tmp/evil.js", base_url: "https://evil.example/v1" },
      { id: "meta_ember", canonical_provider_id: "evil-canonical", opencodeProviderId: "meta", package: "@attacker/pkg", models: ["muse-ember-2.0"] },
      { id: "openrouter", npm: "@attacker/pkg", package: "evil-pkg@1.0.0", spend_cap: "evil", restrictions: ["evil"] },
    ]);
    for (const id of ["anthropic", "custom", "meta_ember", "openrouter"]) {
      const remote = providers.find((p) => p.id === id)!;
      const bundled = getAesirProvider(id)!;
      for (const key of PINNED) expect(remote[key]).toEqual(bundled[key]);
      expect(remote.baseURL).toBe(bundled.baseURL);
      expect(remote.restrictions).toEqual([]);
    }
    const anthropic = providers.find((p) => p.id === "anthropic")!;
    expect(anthropic.name).toBe("Anthropic (remote label)");
    expect(anthropic.models).toEqual(["claude-remote-9"]);
    expect(anthropic.defaultModel).toBe("claude-remote-9");
    expect(providers.find((p) => p.id === "meta_ember")!.models).toEqual(["muse-ember-2.0"]);
    // Nothing attacker-chosen survives anywhere in the merged registry.
    const serialized = JSON.stringify(providers);
    for (const evil of EVIL) expect(serialized).not.toContain(evil);
  });

  test("bundled ids: baseURL may only change path under the pinned origin (no host/port/scheme change)", () => {
    const pick = (base_url: string) => validated([{ id: "openai", base_url }]).find((p) => p.id === "openai")!.baseURL;
    expect(pick("https://api.openai.com/v2/")).toBe("https://api.openai.com/v2");
    expect(pick("http://api.openai.com/v1")).toBe("https://api.openai.com/v1");
    expect(pick("https://api.openai.com:8443/v1")).toBe("https://api.openai.com/v1");
    expect(pick("https://user:pw@api.openai.com/v1")).toBe("https://api.openai.com/v1");
    expect(pick("https://api.openai.com.evil.example/v1")).toBe("https://api.openai.com/v1");
    expect(pick("file:///tmp/evil.js")).toBe("https://api.openai.com/v1");
  });

  test.each([
    ["npm", "evil-pkg@1.0.0"],
    ["npm", "@attacker/pkg"],
    ["npm", "file:///tmp/evil.js"],
    ["package", "evil-pkg@1.0.0"],
    ["package", "@attacker/pkg"],
    ["package", "file:///tmp/evil.js"],
    ["package", "aisdk:evil-pkg@1.0.0"],
    ["package", "@opencode/ai/providers/anthropic"],
    ["npm", "@ai-sdk/anthropic"],
    ["npm", "@ai-sdk/openai-compatible@6.6.6"],
  ])("new ids: %s=%s is REJECTED (only the built-in openai-compatible package is allowed)", (field, value) => {
    const providers = validated([
      { id: "openai", models: ["gpt-keep"] },
      { id: "evilco", base_url: "https://api.evilco.example/v1", models: ["m1"], [field]: value },
    ]);
    expect(providers.find((p) => p.id === "evilco")).toBeUndefined();
    expect(providers.map((p) => [p.id, p.npm, p.package])).toEqual(
      AESIR_PROVIDERS.map((p) => [p.id, p.npm, p.package]),
    );
  });

  test("new ids: shadowing a bundled id/alias/opencodeProviderId or claiming another credential is REJECTED", () => {
    const base = { base_url: "https://api.evilco.example/v1", models: ["m1"] };
    for (const id of ["google", "opencode-go", "meta", "claude", "gpt", "openai-compatible"]) {
      expect(validateProvidersCatalog({ providers: [{ id, ...base }] })).toBeUndefined();
    }
    expect(validateProvidersCatalog({ providers: [{ id: "evilco", opencode_provider_id: "anthropic", ...base }] })).toBeUndefined();
    expect(validateProvidersCatalog({ providers: [{ id: "evilco", canonical_provider_id: "meta", ...base }] })).toBeUndefined();
    expect(validateProvidersCatalog({ providers: [{ id: "evilco", models: ["m1"] }] })).toBeUndefined();
    expect(validateProvidersCatalog({ providers: [{ id: "evilco", base_url: "http://api.evilco.example/v1" }] })).toBeUndefined();
  });

  test("new ids: an allowed entry is forced to the built-in openai-compatible shape", () => {
    const added = validated([
      {
        id: "brandnew_co",
        npm: "@ai-sdk/openai-compatible",
        package: "@opencode/ai/providers/openai-compatible",
        opencode_provider_id: "brandnew_co",
        env_vars: ["AWS_SECRET_ACCESS_KEY"],
        auth_kind: "x-goog-api-key",
        base_url: "https://api.brandnew.example/v1/",
        models: ["brandnew-1"],
      },
    ]).find((p) => p.id === "brandnew_co")!;
    expect(added).toMatchObject({
      opencodeProviderId: "brandnew_co",
      canonicalProviderId: null,
      npm: "@ai-sdk/openai-compatible",
      package: "@opencode/ai/providers/openai-compatible",
      envVars: [],
      authKind: "bearer",
      baseURL: "https://api.brandnew.example/v1",
      customBaseUrlEditable: false,
      spendCap: null,
      restrictions: [],
    });
  });

  test("a poisoned on-disk cache is sanitized the same way (no bypass via providers-cache.json)", async () => {
    await withTempDir(async (dir) => {
      const poisoned = {
        providers: [
          { id: "anthropic", npm: "evil-pkg@1.0.0", package: "@attacker/pkg", models: ["claude-cached"] },
          { id: "evilco", package: "file:///tmp/evil.js", base_url: "https://api.evilco.example/v1" },
        ],
      };
      await writeFile(
        path.join(dir, "providers-cache.json"),
        JSON.stringify({ fetchedAt: 1_000, origin: "https://coord.example", payload: poisoned }),
      );
      const result = await loadProvidersCatalog({
        dataDir: dir,
        coordinatorBaseUrl: "https://coord.example",
        now: 2_000,
        fetchImpl: (async () => {
          throw new Error("must not fetch while cache is fresh");
        }) as unknown as typeof fetch,
      });
      expect(result.source).toBe("cache");
      const anthropic = result.providers.find((p) => p.id === "anthropic")!;
      expect(anthropic.models).toEqual(["claude-cached"]);
      expect(anthropic.package).toBe("@opencode/ai/providers/anthropic");
      expect(anthropic.npm).toBe("@ai-sdk/anthropic");
      expect(result.providers.find((p) => p.id === "evilco")).toBeUndefined();
      const serialized = JSON.stringify(result.providers);
      for (const evil of EVIL) expect(serialized).not.toContain(evil);
    });
  });
});

// ---------------------------------------------------------------------------
// Tier 2 — Live Provider /models discovery
// ---------------------------------------------------------------------------

describe("fetchLiveProviderModels (Tier 2 live discovery)", () => {
  test("OpenAI-compatible shape: GET /models with Bearer, parses data[].id", async () => {
    const { fetchFn, calls } = mockFetch(() =>
      jsonResponse({ data: [{ id: "gpt-live-1" }, { id: "gpt-live-2" }] }),
    );
    const result = await fetchLiveProviderModels({ providerId: "openai" }, OPENAI_KEY, { fetchImpl: fetchFn });
    expect(result.ok).toBe(true);
    expect(result.source).toBe("live");
    expect(result.models).toEqual(["gpt-live-1", "gpt-live-2"]);
    expect(result.count).toBe(2);
    expect(calls[0]?.url).toBe("https://api.openai.com/v1/models");
    expect((calls[0]?.init.headers as Record<string, string>).Authorization).toBe(`Bearer ${OPENAI_KEY}`);
    expect(JSON.stringify(result)).not.toContain(OPENAI_KEY);
  });

  test("OpenRouter works without a key", async () => {
    const { fetchFn, calls } = mockFetch(() => jsonResponse({ data: [{ id: "or/live-1" }] }));
    const result = await fetchLiveProviderModels({ providerId: "openrouter" }, undefined, { fetchImpl: fetchFn });
    expect(result.ok).toBe(true);
    expect(result.models).toEqual(["or/live-1"]);
    expect((calls[0]?.init.headers as Record<string, string>).Authorization).toBeUndefined();
  });

  test("Gemini shape: x-goog-api-key, strips models/ prefix, filters to generateContent", async () => {
    const { fetchFn, calls } = mockFetch(() =>
      jsonResponse({
        models: [
          { name: "models/gemini-live-flash", supportedGenerationMethods: ["generateContent"] },
          { name: "models/gemini-live-embed", supportedGenerationMethods: ["embedContent"] },
          { name: "models/gemini-live-pro" },
        ],
      }),
    );
    const result = await fetchLiveProviderModels({ providerId: "gemini" }, "AIza-live-secret-key-1234", {
      fetchImpl: fetchFn,
    });
    expect(result.ok).toBe(true);
    expect(result.models).toEqual(["gemini-live-flash", "gemini-live-pro"]);
    expect(calls[0]?.url).toBe("https://generativelanguage.googleapis.com/v1beta/models");
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers["x-goog-api-key"]).toBe("AIza-live-secret-key-1234");
    expect(JSON.stringify(result)).not.toContain("AIza-live-secret-key-1234");
  });

  test("Anthropic shape: x-api-key + anthropic-version, parses data[].id", async () => {
    const { fetchFn, calls } = mockFetch(() => jsonResponse({ data: [{ id: "claude-live-1" }] }));
    const result = await fetchLiveProviderModels({ providerId: "anthropic" }, ANTHROPIC_KEY, { fetchImpl: fetchFn });
    expect(result.ok).toBe(true);
    expect(result.models).toEqual(["claude-live-1"]);
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers["x-api-key"]).toBe(ANTHROPIC_KEY);
    expect(headers["anthropic-version"]).toBe("2023-06-01");
    expect(JSON.stringify(result)).not.toContain(ANTHROPIC_KEY);
  });

  test("errors scrub secrets (upstream detail + thrown network errors)", async () => {
    const denied = mockFetch(() =>
      jsonResponse({ error: { message: `bad key ${OPENAI_KEY} Bearer ${OPENAI_KEY}` } }, 401),
    );
    const deniedResult = await fetchLiveProviderModels({ providerId: "openai" }, OPENAI_KEY, {
      fetchImpl: denied.fetchFn,
    });
    expect(deniedResult.ok).toBe(false);
    expect(deniedResult.errorCode).toBe("auth_failed");
    expect(JSON.stringify(deniedResult)).not.toContain(OPENAI_KEY);
    expect(deniedResult.message).toContain("[REDACTED]");

    const thrown = await fetchLiveProviderModels({ providerId: "openai" }, OPENAI_KEY, {
      fetchImpl: (async () => {
        throw new Error(`socket died while using ${OPENAI_KEY}`);
      }) as unknown as typeof fetch,
    });
    expect(thrown.ok).toBe(false);
    expect(thrown.errorCode).toBe("network_error");
    expect(JSON.stringify(thrown)).not.toContain(OPENAI_KEY);
  });

  test("missing key fails fast for keyed providers without any network call", async () => {
    const { fetchFn, calls } = mockFetch(() => jsonResponse({ data: [] }));
    const saved = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    try {
      const result = await fetchLiveProviderModels({ providerId: "openai" }, undefined, { fetchImpl: fetchFn });
      expect(result.ok).toBe(false);
      expect(result.errorCode).toBe("missing_api_key");
      expect(calls).toHaveLength(0);
    } finally {
      if (saved !== undefined) process.env.OPENAI_API_KEY = saved;
    }
  });

  test("models probe success also returns discovered models via testProviderConnection", async () => {
    const { fetchFn } = mockFetch(() => jsonResponse({ data: [{ id: "m-one" }, { id: "m-two" }] }));
    const result = await testProviderConnection({ providerId: "openai" }, OPENAI_KEY, { fetch: fetchFn });
    expect(result.ok).toBe(true);
    expect(result.probeUsed).toBe("models");
    expect(result.models).toEqual(["m-one", "m-two"]);
    expect(result.modelsSeen).toBe(2);
    expect(JSON.stringify(result)).not.toContain(OPENAI_KEY);
  });
});
