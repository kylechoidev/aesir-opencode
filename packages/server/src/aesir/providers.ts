// Aesir curated provider registry.
//
// POLICY (owner directive): Meta AI Ember 1.1 (`meta_ember`) has ZERO
// restrictions in Aesir — no promo cutoff date, no auto-stop timer, no
// warning modal / nag wall. The user's own spend cap lives in Meta Billing.
// Users may freely switch between any provider/model at any time.

export const REDACTED = "[REDACTED]";

export type AuthKind = "bearer" | "x-api-key" | "x-goog-api-key";

export interface AesirProviderPreset {
  /** Aesir provider id (keyed memory in config: per-provider key/model). */
  id: string;
  name: string;
  company: string;
  /** Provider id used in OpenCode runtime config / auth payloads. */
  opencodeProviderId: string;
  canonicalProviderId: string | null;
  baseURL: string;
  defaultModel: string | null;
  /** Curated model suggestions (live catalogs may offer more). */
  models: string[];
  modelNames: Record<string, string>;
  npm: string;
  package: string;
  envVars: string[];
  authKind: AuthKind;
  authHeader: string;
  protocol: string;
  // Restriction fields: intentionally empty/null/false for every curated
  // provider, and contractually so for `meta_ember`.
  promotion: null;
  restrictions: string[];
  cutoffDate: null;
  autoStop: boolean;
  warningModal: boolean;
  spendCap: string | null;
  customBaseUrlEditable: boolean;
  freeTextModel: boolean;
}

function preset(p: Omit<AesirProviderPreset, "promotion" | "restrictions" | "cutoffDate" | "autoStop" | "warningModal"> & Partial<Pick<AesirProviderPreset, "promotion" | "restrictions" | "cutoffDate" | "autoStop" | "warningModal">>): AesirProviderPreset {
  return {
    promotion: null,
    restrictions: [],
    cutoffDate: null,
    autoStop: false,
    warningModal: false,
    ...p,
  };
}

/** Curated order: meta_ember FIRST (the default), custom LAST. */
export const AESIR_PROVIDERS: readonly AesirProviderPreset[] = [
  preset({
    id: "meta_ember",
    name: "Meta AI — Ember 1.1",
    company: "Meta",
    opencodeProviderId: "meta_ember",
    canonicalProviderId: "meta",
    baseURL: "https://api.meta.ai/v1",
    defaultModel: "muse-ember-1.1",
    models: ["muse-ember-1.1"],
    modelNames: { "muse-ember-1.1": "Muse Ember 1.1" },
    npm: "@ai-sdk/openai-compatible",
    package: "@opencode/ai/providers/meta/chat",
    envVars: ["META_API_KEY", "META_MODEL_API_KEY"],
    authKind: "bearer",
    authHeader: "Authorization: Bearer",
    protocol: "openai-compatible",
    // Zero cutoff / zero warning / no local spend cap, by policy.
    spendCap: "managed-by-user-in-meta-dashboard",
    customBaseUrlEditable: false,
    freeTextModel: true,
  }),
  preset({
    id: "opencode_go",
    name: "OpenCode Go",
    company: "OpenCode",
    opencodeProviderId: "opencode-go",
    canonicalProviderId: null,
    baseURL: "https://opencode.ai/inference/go/v1",
    defaultModel: "muse-ember-1.1-free",
    models: ["muse-ember-1.1-free"],
    modelNames: {},
    npm: "@ai-sdk/openai-compatible",
    package: "@opencode/ai/providers/openai-compatible",
    envVars: ["OPENCODE_API_KEY"],
    authKind: "bearer",
    authHeader: "Authorization: Bearer",
    protocol: "openai-compatible",
    spendCap: null,
    customBaseUrlEditable: false,
    freeTextModel: true,
  }),
  preset({
    id: "openrouter",
    name: "OpenRouter",
    company: "OpenRouter",
    opencodeProviderId: "openrouter",
    canonicalProviderId: null,
    baseURL: "https://openrouter.ai/api/v1",
    defaultModel: "meta/muse-ember-1.1:free",
    models: ["meta/muse-ember-1.1:free", "openrouter/auto"],
    modelNames: {},
    npm: "@ai-sdk/openai-compatible",
    package: "@opencode/ai/providers/openrouter",
    envVars: ["OPENROUTER_API_KEY"],
    authKind: "bearer",
    authHeader: "Authorization: Bearer",
    protocol: "openai-compatible",
    spendCap: null,
    customBaseUrlEditable: false,
    freeTextModel: true,
  }),
  preset({
    id: "gemini",
    name: "Google Gemini",
    company: "Google",
    opencodeProviderId: "google",
    canonicalProviderId: null,
    baseURL: "https://generativelanguage.googleapis.com/v1beta",
    defaultModel: "gemini-2.5-flash",
    models: ["gemini-2.5-flash", "gemini-2.5-pro"],
    modelNames: {},
    npm: "@ai-sdk/google",
    package: "@opencode/ai/providers/google",
    envVars: ["GOOGLE_GENERATIVE_AI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY"],
    authKind: "x-goog-api-key",
    authHeader: "x-goog-api-key",
    protocol: "google-gemini",
    spendCap: null,
    customBaseUrlEditable: false,
    freeTextModel: true,
  }),
  preset({
    id: "anthropic",
    name: "Anthropic Claude",
    company: "Anthropic",
    opencodeProviderId: "anthropic",
    canonicalProviderId: null,
    baseURL: "https://api.anthropic.com/v1",
    defaultModel: "claude-sonnet-4-5",
    models: ["claude-sonnet-4-5", "claude-opus-4-1"],
    modelNames: {},
    npm: "@ai-sdk/anthropic",
    package: "@opencode/ai/providers/anthropic",
    envVars: ["ANTHROPIC_API_KEY"],
    authKind: "x-api-key",
    authHeader: "x-api-key",
    protocol: "anthropic-messages",
    spendCap: null,
    customBaseUrlEditable: false,
    freeTextModel: true,
  }),
  preset({
    id: "openai",
    name: "OpenAI",
    company: "OpenAI",
    opencodeProviderId: "openai",
    canonicalProviderId: null,
    baseURL: "https://api.openai.com/v1",
    defaultModel: "gpt-4.1",
    models: ["gpt-4.1", "gpt-4.1-mini"],
    modelNames: {},
    npm: "@ai-sdk/openai",
    package: "@opencode/ai/providers/openai",
    envVars: ["OPENAI_API_KEY"],
    authKind: "bearer",
    authHeader: "Authorization: Bearer",
    protocol: "openai-compatible",
    spendCap: null,
    customBaseUrlEditable: false,
    freeTextModel: true,
  }),
  preset({
    id: "deepseek",
    name: "DeepSeek",
    company: "DeepSeek",
    opencodeProviderId: "deepseek",
    canonicalProviderId: null,
    baseURL: "https://api.deepseek.com/v1",
    defaultModel: "deepseek-chat",
    models: ["deepseek-chat", "deepseek-reasoner"],
    modelNames: {},
    npm: "@ai-sdk/openai-compatible",
    package: "@opencode/ai/providers/deepseek",
    envVars: ["DEEPSEEK_API_KEY"],
    authKind: "bearer",
    authHeader: "Authorization: Bearer",
    protocol: "openai-compatible",
    spendCap: null,
    customBaseUrlEditable: false,
    freeTextModel: true,
  }),
  preset({
    id: "custom",
    name: "Custom (OpenAI-compatible)",
    company: "Custom",
    opencodeProviderId: "custom",
    canonicalProviderId: null,
    baseURL: "",
    defaultModel: null,
    models: [],
    modelNames: {},
    npm: "@ai-sdk/openai-compatible",
    package: "@opencode/ai/providers/openai-compatible",
    envVars: [],
    authKind: "bearer",
    authHeader: "Authorization: Bearer",
    protocol: "openai-compatible",
    spendCap: null,
    customBaseUrlEditable: true,
    freeTextModel: true,
  }),
];

export const DEFAULT_PROVIDER_ID = AESIR_PROVIDERS[0]!.id;
export const DEFAULT_PROVIDER = AESIR_PROVIDERS[0]!;

const PROVIDER_ALIASES: Record<string, string> = {
  meta_ember: "meta_ember",
  "meta-ember": "meta_ember",
  metaember: "meta_ember",
  meta: "meta_ember",
  metai: "meta_ember",
  "meta-ai": "meta_ember",
  meta_ai: "meta_ember",
  ember: "meta_ember",
  opencode_go: "opencode_go",
  "opencode-go": "opencode_go",
  opencodego: "opencode_go",
  go: "opencode_go",
  openrouter: "openrouter",
  gemini: "gemini",
  google: "gemini",
  "google-gemini": "gemini",
  anthropic: "anthropic",
  claude: "anthropic",
  openai: "openai",
  gpt: "openai",
  deepseek: "deepseek",
  custom: "custom",
  "custom-openai": "custom",
  "openai-compatible": "custom",
  openai_compatible: "custom",
};

/** Look up a curated preset by Aesir id or common alias. */
export function getAesirProvider(providerId: string): AesirProviderPreset | undefined {
  const key = providerId.trim().toLowerCase();
  const canonical = PROVIDER_ALIASES[key] ?? key;
  return AESIR_PROVIDERS.find((p) => p.id === canonical);
}

export interface ProviderSelection {
  providerId?: string;
  provider_id?: string;
  id?: string;
  model?: string;
  model_id?: string;
  modelID?: string;
  modelId?: string;
  customBaseURL?: string;
  customBaseUrl?: string;
  baseURL?: string;
  base_url?: string;
  apiKey?: string;
  api_key?: string;
  [key: string]: unknown;
}

export interface ResolvedSelection {
  preset: AesirProviderPreset;
  providerId: string;
  opencodeProviderId: string;
  model: string;
  baseURL: string;
  apiKey?: string;
}

const PROVIDER_ID_PATTERN = /^[^\/#:]+$/;

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function validateBaseURL(raw: string, providerId: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Invalid base URL for provider "${providerId}": ${raw}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`Base URL for provider "${providerId}" must be http(s): ${raw}`);
  }
  return raw.replace(/\/+$/, "");
}

function synthesizeCustomPreset(id: string, baseURL: string): AesirProviderPreset {
  return preset({
    id,
    name: "Custom (OpenAI-compatible)",
    company: "Custom",
    opencodeProviderId: id,
    canonicalProviderId: null,
    baseURL,
    defaultModel: null,
    models: [],
    modelNames: {},
    npm: "@ai-sdk/openai-compatible",
    package: "@opencode/ai/providers/openai-compatible",
    envVars: [],
    authKind: "bearer",
    authHeader: "Authorization: Bearer",
    protocol: "openai-compatible",
    spendCap: null,
    customBaseUrlEditable: true,
    freeTextModel: true,
  });
}

/**
 * Resolve any selection shape (camelCase or snake_case) to a concrete
 * preset + model + baseURL. Defaults to meta_ember / muse-ember-1.1.
 * Throws on unknown provider (without a custom base URL), missing custom
 * model/baseURL, or an invalid base URL.
 */
export function resolveProviderSelection(selection: ProviderSelection = {}): ResolvedSelection {
  const rawProviderId =
    str(selection.providerId) ?? str(selection.provider_id) ?? str(selection.id) ?? DEFAULT_PROVIDER_ID;
  if (!PROVIDER_ID_PATTERN.test(rawProviderId)) {
    throw new Error(`Invalid provider id: ${rawProviderId}`);
  }
  const customBaseURL =
    str(selection.customBaseURL) ?? str(selection.customBaseUrl) ?? str(selection.baseURL) ?? str(selection.base_url);

  let preset = getAesirProvider(rawProviderId);
  if (!preset) {
    if (!customBaseURL) {
      const known = AESIR_PROVIDERS.map((p) => p.id).join(", ");
      throw new Error(`Unknown provider "${rawProviderId}". Known providers: ${known}`);
    }
    const slug = rawProviderId.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
    if (!slug) throw new Error(`Invalid provider id: ${rawProviderId}`);
    preset = synthesizeCustomPreset(slug, validateBaseURL(customBaseURL, slug));
  }

  const model =
    str(selection.model) ??
    str(selection.model_id) ??
    str(selection.modelID) ??
    str(selection.modelId) ??
    preset.defaultModel ??
    undefined;
  if (!model) {
    throw new Error(`Provider "${preset.id}" requires a model (no default model configured)`);
  }

  const baseURL = validateBaseURL(customBaseURL ?? preset.baseURL, preset.id);
  const apiKey = str(selection.apiKey) ?? str(selection.api_key);

  return {
    preset,
    providerId: preset.id,
    opencodeProviderId: preset.opencodeProviderId,
    model,
    baseURL,
    ...(apiKey ? { apiKey } : {}),
  };
}

export interface OpenCodeProviderConfig {
  providerId: string;
  opencodeProviderId: string;
  model: string;
  /** OpenCode slash form, e.g. "meta_ember/muse-ember-1.1". */
  modelRef: string;
  defaultModel: string;
  /** Aesir coordinator colon form, e.g. "meta_ember:muse-ember-1.1". */
  coordinatorRef: string;
  /** Classic OpenCode provider block keyed by opencodeProviderId. */
  provider: Record<string, Record<string, unknown>>;
  /** Alias of `provider` (plural), matching opencode.json's top-level key. */
  providers: Record<string, Record<string, unknown>>;
  /** Ready to merge into opencode.json: { provider, model }. */
  opencodeConfig: { provider: Record<string, Record<string, unknown>>; model: string };
  /** auth.json payload; empty when no key was supplied. */
  auth: Record<string, { type: "api"; key: string }>;
}

/**
 * Build the exact OpenCode runtime provider config/auth payload for any
 * selected provider/model/customBaseURL. The API key (when supplied) goes
 * in `auth`, never inside the provider block's options by default — callers
 * that embed options.apiKey must strip it before persisting to opencode.json.
 */
export function buildOpenCodeProviderConfig(selection: ProviderSelection = {}): OpenCodeProviderConfig {
  const resolved = resolveProviderSelection(selection);
  const { preset } = resolved;
  const modelRef = `${resolved.opencodeProviderId}/${resolved.model}`;
  const block: Record<string, unknown> = {
    npm: preset.npm,
    name: preset.name,
    options: { baseURL: resolved.baseURL },
    models: {
      [resolved.model]: { name: preset.modelNames[resolved.model] ?? resolved.model },
    },
  };
  if (preset.canonicalProviderId) block.canonical = preset.canonicalProviderId;
  if (preset.package && preset.package !== preset.npm) block.package = preset.package;
  if (preset.envVars.length > 0) block.env = [...preset.envVars];
  if (preset.customBaseUrlEditable) {
    block.options = { ...(block.options as Record<string, unknown>), provider: resolved.opencodeProviderId };
  }

  const provider = { [resolved.opencodeProviderId]: block };
  return {
    providerId: resolved.providerId,
    opencodeProviderId: resolved.opencodeProviderId,
    model: resolved.model,
    modelRef,
    defaultModel: modelRef,
    coordinatorRef: `${resolved.providerId}:${resolved.model}`,
    provider,
    providers: provider,
    opencodeConfig: { provider, model: modelRef },
    auth: resolved.apiKey
      ? { [resolved.opencodeProviderId]: { type: "api" as const, key: resolved.apiKey } }
      : {},
  };
}

/**
 * Scrub secret material from arbitrary text (errors, logs, upstream bodies):
 * Bearer tokens, `LLM_…`, `oc_sk_…`, `sk-ant-…`, `sk-or-v1-…`, other `sk-…`,
 * Google `AIza…` keys, `ak_…` keys, GitHub token shapes, URL userinfo, and
 * `apiKey=`/`authToken:`/`token=`/`x-aesir-token:` style values. This is the
 * shared pattern set: `coord_client` and `routes` scrubbing delegate here so
 * every layer redacts the same shapes (SECRET-01).
 */
export function redactSecret(text: string): string {
  if (!text) return text;
  let out = text;
  out = out.replace(/Bearer\s+[A-Za-z0-9._\-~+/=]{4,}/gi, `Bearer ${REDACTED}`);
  out = out.replace(/([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^\s/@:]+(?::[^\s/@]*)?@/g, `$1${REDACTED}@`);
  out = out.replace(/LLM_[A-Za-z0-9_\-]{4,}/g, REDACTED);
  out = out.replace(/oc_sk_[A-Za-z0-9_\-]{4,}/g, REDACTED);
  out = out.replace(/sk-ant-[A-Za-z0-9_\-]{4,}/g, REDACTED);
  out = out.replace(/sk-or-v1-[A-Za-z0-9_\-]{4,}/g, REDACTED);
  out = out.replace(/AIza[A-Za-z0-9_\-]{4,}/g, REDACTED);
  out = out.replace(/\bak_[A-Za-z0-9_\-]{4,}/g, REDACTED);
  out = out.replace(/\bgh[pousr]_[A-Za-z0-9]{8,}/g, REDACTED);
  out = out.replace(/sk-[A-Za-z0-9_\-]{4,}/g, REDACTED);
  out = out.replace(
    /(api[_-]?key|apikey|auth[_-]?token|access[_-]?token|x-api-key|x-goog-api-key|token|x-aesir-token|x-aesir-launcher-token)\s*[:=]\s*("[^"]*"|'[^']*'|[^\s,;]+)/gi,
    (_m, name: string) => `${name}=${REDACTED}`,
  );
  return out;
}

/** Last-4 masked hint for display; never reveals more than 4 chars. */
export function maskSecretHint(secret: string | null | undefined): string | null {
  if (!secret) return null;
  const trimmed = secret.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length <= 4) return "••••";
  return `••••${trimmed.slice(-4)}`;
}

function scrub(text: string, apiKey?: string): string {
  let out = redactSecret(text);
  if (apiKey && out.includes(apiKey)) out = out.split(apiKey).join(REDACTED);
  return out;
}

export interface TestConnectionOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
  probe?: "models" | "chat";
  signal?: AbortSignal;
}

export interface ProviderConnectionResult {
  ok: boolean;
  providerId: string;
  opencodeProviderId: string;
  model: string | null;
  baseURL: string;
  probeUsed?: "models" | "chat";
  status?: number;
  latencyMs: number;
  modelsSeen?: number;
  errorCode?: string;
  message: string;
}

function authHeaders(preset: AesirProviderPreset, apiKey: string): Record<string, string> {
  switch (preset.authKind) {
    case "x-api-key":
      return { "x-api-key": apiKey, "anthropic-version": "2023-06-01" };
    case "x-goog-api-key":
      return { "x-goog-api-key": apiKey };
    default:
      return { Authorization: `Bearer ${apiKey}` };
  }
}

function errorCodeForStatus(status: number, probeUsed: "models" | "chat"): { code: string; message: string } {
  if (status === 401) return { code: "auth_failed", message: "Provider rejected the API key (401)." };
  if (status === 402 || status === 403)
    return { code: "billing_or_forbidden", message: `Provider refused the request (${status}); check billing/permissions.` };
  if (status === 404)
    return probeUsed === "chat"
      ? { code: "model_not_found", message: "Model not found at this provider (404)." }
      : { code: "not_found", message: "Probe endpoint not found (404)." };
  if (status === 429) return { code: "rate_limited", message: "Rate limited by provider (429)." };
  return { code: "provider_error", message: `Provider returned HTTP ${status}.` };
}

function upstreamDetail(bodyText: string): string | undefined {
  try {
    const parsed = JSON.parse(bodyText) as Record<string, unknown>;
    const err = parsed.error as Record<string, unknown> | undefined;
    const msg =
      (typeof err?.message === "string" && err.message) ||
      (typeof parsed.message === "string" && parsed.message) ||
      undefined;
    return msg ? msg.slice(0, 160) : undefined;
  } catch {
    return undefined;
  }
}

function countModels(bodyText: string): number | undefined {
  try {
    const parsed = JSON.parse(bodyText) as Record<string, unknown>;
    const arr = (parsed.data ?? parsed.models) as unknown;
    return Array.isArray(arr) ? arr.length : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Fast, zero/minimal-cost auth check against the selected provider endpoint.
 * Default probe is `GET {baseURL}/models` (no completion cost); falls back
 * to a 1-token chat ping ONLY when the models endpoint 404s/405s on an
 * OpenAI-compatible provider. API keys are scrubbed from every error/message.
 */
export async function testProviderConnection(
  selection: ProviderSelection,
  apiKey?: string,
  options: TestConnectionOptions = {},
): Promise<ProviderConnectionResult> {
  const started = Date.now();
  let resolved: ResolvedSelection;
  try {
    resolved = resolveProviderSelection(selection);
  } catch (err) {
    return {
      ok: false,
      providerId: str(selection.providerId) ?? str(selection.provider_id) ?? str(selection.id) ?? DEFAULT_PROVIDER_ID,
      opencodeProviderId: str(selection.providerId) ?? DEFAULT_PROVIDER_ID,
      model: str(selection.model) ?? str(selection.model_id) ?? null,
      baseURL: "",
      latencyMs: Date.now() - started,
      errorCode: "invalid_config",
      message: scrub(err instanceof Error ? err.message : String(err)),
    };
  }

  const { preset } = resolved;
  const baseResult = {
    providerId: resolved.providerId,
    opencodeProviderId: resolved.opencodeProviderId,
    model: resolved.model,
    baseURL: resolved.baseURL,
  };

  const envKey = preset.envVars.map((name) => process.env[name]).find((v) => v && v.trim() !== "");
  const key = apiKey?.trim() || resolved.apiKey || envKey;
  if (!key) {
    return {
      ...baseResult,
      ok: false,
      latencyMs: Date.now() - started,
      errorCode: "missing_api_key",
      message: `No API key available for ${preset.name}. Save a key for this provider first.`,
    };
  }

  const fetchFn = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const signal = options.signal ?? controller.signal;

  const headers: Record<string, string> = {
    Accept: "application/json",
    ...authHeaders(preset, key),
  };

  async function doFetch(url: string, init: RequestInit): Promise<{ status: number; ok: boolean; text: string }> {
    const res = await fetchFn(url, { ...init, signal, headers: { ...headers, ...(init.headers as object) } });
    const status = res.status;
    const ok = typeof res.ok === "boolean" ? res.ok : status >= 200 && status < 300;
    const text = typeof res.text === "function" ? await res.text().catch(() => "") : "";
    return { status, ok, text };
  }

  try {
    if (options.probe !== "chat") {
      const modelsRes = await doFetch(`${resolved.baseURL}/models`, { method: "GET" });
      if (modelsRes.ok) {
        return {
          ...baseResult,
          ok: true,
          probeUsed: "models",
          status: modelsRes.status,
          latencyMs: Date.now() - started,
          modelsSeen: countModels(modelsRes.text),
          message: "Connection OK (models probe).",
        };
      }
      const canFallback =
        (modelsRes.status === 404 || modelsRes.status === 405) && preset.protocol === "openai-compatible";
      if (!canFallback) {
        const mapped = errorCodeForStatus(modelsRes.status, "models");
        const detail = upstreamDetail(modelsRes.text);
        return {
          ...baseResult,
          ok: false,
          probeUsed: "models",
          status: modelsRes.status,
          latencyMs: Date.now() - started,
          errorCode: mapped.code,
          message: scrub(detail ? `${mapped.message} ${detail}` : mapped.message, key),
        };
      }
      // Fall through to the chat probe.
    }

    const chatRes = await doFetch(`${resolved.baseURL}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: resolved.model,
        messages: [{ role: "user", content: "ping" }],
        max_tokens: 1,
        stream: false,
      }),
    });
    if (chatRes.ok) {
      return {
        ...baseResult,
        ok: true,
        probeUsed: "chat",
        status: chatRes.status,
        latencyMs: Date.now() - started,
        message: "Connection OK (chat probe, 1-token ping).",
      };
    }
    const mapped = errorCodeForStatus(chatRes.status, "chat");
    const detail = upstreamDetail(chatRes.text);
    return {
      ...baseResult,
      ok: false,
      probeUsed: "chat",
      status: chatRes.status,
      latencyMs: Date.now() - started,
      errorCode: mapped.code,
      message: scrub(detail ? `${mapped.message} ${detail}` : mapped.message, key),
    };
  } catch (err) {
    const isAbort = err instanceof Error && (err.name === "AbortError" || /abort/i.test(err.message));
    return {
      ...baseResult,
      ok: false,
      latencyMs: Date.now() - started,
      errorCode: isAbort ? "timeout" : "network_error",
      message: scrub(
        isAbort
          ? `Connection timed out after ${timeoutMs}ms.`
          : `Network error reaching provider: ${err instanceof Error ? err.message : String(err)}`,
        key,
      ),
    };
  } finally {
    clearTimeout(timer);
  }
}
