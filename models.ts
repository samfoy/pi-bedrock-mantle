/**
 * Model spec registry and live discovery for bedrock-mantle.
 *
 * Queries both us-east-1 and us-east-2 in parallel and merges the results.
 * Each model is assigned the correct API type and proxy baseUrl:
 *
 *   - Anthropic models (us-east-1 only):
 *       api: "anthropic-messages"
 *       baseUrl: http://localhost:57891/anthropic   (pi appends /v1/messages)
 *       headers: { anthropic-version: "2023-06-01" }
 *
 *   - GPT-5.x models:
 *       api: "openai-responses"
 *       baseUrl: http://localhost:57893/openai/v1   (pi appends /responses)
 *
 *   - Other OpenAI-compatible models:
 *       api: "openai-completions"
 *       baseUrl: http://localhost:57893/v1          (pi appends /chat/completions)
 *
 *   OpenAI-compatible route preference is us-east-2 when available, with
 *   fallback to us-east-1 for models only available there.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Sha256 } from "@aws-crypto/sha256-js";
import { fromIni, fromNodeProviderChain } from "@aws-sdk/credential-providers";
import { SignatureV4 } from "@smithy/signature-v4";
import { log } from "./log.js";
import { isBoundProxyPort } from "./proxy.js";

/**
 * Bound proxy ports for the two regions. Used both to construct per-model
 * baseUrls and to invalidate stale caches when the ports change between runs
 * (e.g. ephemeral ports change every restart, fixed ports stay stable).
 */
export interface ProxyPorts {
  /** us-east-2 (CMH) — GPT-5.x and shared OpenAI-style models. */
  cmh: number;
  /** us-east-1 (IAD) — Anthropic Claude. */
  iad: number;
}

export interface PiModelConfig {
  id: string;
  name: string;
  api?: string;
  baseUrl?: string;
  reasoning: boolean;
  input: ("text" | "image")[];
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  contextWindow: number;
  maxTokens: number;
  headers?: Record<string, string>;
  thinkingLevelMap?: Partial<Record<string, string | null>>;
  /** pi-ai's per-model request compat flags (see pi-ai's compat schema). */
  compat?: {
    /** Send thinking.type "adaptive" + output_config.effort instead of budget_tokens. */
    forceAdaptiveThinking?: boolean;
    /** Whether the model accepts a non-default temperature. */
    supportsTemperature?: boolean;
  };
}

interface CachedModels {
  version: typeof CACHE_VERSION;
  generatedAt: number;
  /**
   * Cached entries store baseUrls relative to a port placeholder rather than
   * the literal port that was bound at the time of write — see
   * `serializeForCache` / `rehydrateFromCache`. The recorded `proxyPorts`
   * reflect the *requested* (env-pinned) ports so a cache written under
   * `BEDROCK_MANTLE_PROXY_PORT_CMH=57893` is not reused after the user removes
   * that pin.
   */
  proxyPorts: ProxyPorts;
  /** Models with placeholder baseUrls (`{{CMH}}` / `{{IAD}}`). */
  models: PiModelConfig[];
}

// 3: baseUrls are validated on read; caches from earlier versions are discarded.
// 4: Claude models carry pi-ai compat flags; older caches lack them.
const CACHE_VERSION = 4;
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const CACHE_ENV = "BEDROCK_MANTLE_MODEL_CACHE";
const CMH_PLACEHOLDER = "{{CMH_PORT}}";
const IAD_PLACEHOLDER = "{{IAD_PORT}}";

/**
 * The pinned ports requested via env (0 = ephemeral). Used as the cache-key
 * dimension so a cache written when the user pinned ports doesn't get reused
 * after they un-pin (or vice versa). The actual bound ports go into baseUrls
 * via `applyPorts`.
 */
function requestedPorts(): ProxyPorts {
  return {
    cmh: Number(process.env.BEDROCK_MANTLE_PROXY_PORT_CMH ?? 0) || 0,
    iad: Number(process.env.BEDROCK_MANTLE_PROXY_PORT_IAD ?? 0) || 0,
  };
}

/**
 * Where the model cache lives, or `undefined` to skip caching. Without HOME
 * there is no per-user location, and a shared dir like tmpdir() would let
 * another local user plant the model list this process trusts.
 */
function cachePath(): string | undefined {
  if (process.env[CACHE_ENV]) return process.env[CACHE_ENV]!;
  const root = process.env.XDG_CACHE_HOME ||
    (process.env.HOME ? join(process.env.HOME, ".cache") : undefined);
  return root ? join(root, "pi-bedrock-mantle", "models.json") : undefined;
}

/**
 * The only baseUrls a cache may hold: a port placeholder on the loopback
 * proxy plus a route buildConfig() emits. Anything else would let a tampered
 * cache send prompts, unsigned, to another host.
 */
const CACHED_BASE_URL = /^http:\/\/127\.0\.0\.1:\{\{(?:CMH|IAD)_PORT\}\}\/(?:anthropic|openai\/v1|v1)$/;

function isModelConfig(value: unknown): value is PiModelConfig {
  if (!value || typeof value !== "object") return false;
  const model = value as Partial<PiModelConfig>;
  return typeof model.baseUrl === "string" && CACHED_BASE_URL.test(model.baseUrl) &&
    typeof model.id === "string" &&
    typeof model.name === "string" &&
    typeof model.contextWindow === "number" &&
    typeof model.maxTokens === "number" &&
    typeof model.reasoning === "boolean" &&
    Array.isArray(model.input) &&
    typeof model.cost === "object";
}

function parseCachedModels(raw: string): CachedModels | null {
  try {
    const parsed = JSON.parse(raw) as Partial<CachedModels>;
    if (parsed.version !== CACHE_VERSION) return null;
    if (typeof parsed.generatedAt !== "number") return null;
    const want = requestedPorts();
    if (parsed.proxyPorts?.cmh !== want.cmh || parsed.proxyPorts?.iad !== want.iad) return null;
    if (!Array.isArray(parsed.models) || !parsed.models.every(isModelConfig)) return null;
    return parsed as CachedModels;
  } catch {
    return null;
  }
}

/**
 * Replace `{{CMH_PORT}}` / `{{IAD_PORT}}` placeholders in baseUrls with the
 * actual bound ports for this process. Called when reading from cache and
 * when building the fallback model list.
 */
function applyPorts(models: PiModelConfig[], ports: ProxyPorts): PiModelConfig[] {
  return models.map((m) => {
    if (!m.baseUrl) return m;
    const baseUrl = m.baseUrl
      .replace(CMH_PLACEHOLDER, String(ports.cmh))
      .replace(IAD_PLACEHOLDER, String(ports.iad));
    return { ...m, baseUrl };
  });
}

/**
 * The baseUrl a request for `model` must use now. pi keeps copies of a model
 * from before session_start bound the proxies (port 0) or from an earlier
 * session's proxies, e.g. the scoped models Ctrl+P cycles through, so such a
 * port is re-read from the live registration of the same id. Any other URL,
 * such as a models.json model on another local server, is left alone.
 */
export function liveBaseUrl(
  model: { id: string; baseUrl: string },
  live: { ports: ProxyPorts; models: readonly PiModelConfig[] } | undefined,
): string {
  const url = new URL(model.baseUrl);
  // Port 0 is the placeholder before session_start; "" is port 80, never ours.
  const ours = url.hostname === "127.0.0.1" && (url.port === "0" || isBoundProxyPort(Number(url.port)));
  if (!ours) return model.baseUrl;
  if (!live) {
    throw new Error(`bedrock-mantle: no proxy is running for ${model.id}; the pi session has not started or has shut down`);
  }
  const registered = live.models.find((m) => m.id === model.id)?.baseUrl;
  // A model the live list dropped still routes by API: Anthropic is us-east-1 only.
  const port = registered
    ? Number(new URL(registered).port)
    : url.pathname.startsWith("/anthropic") ? live.ports.iad : live.ports.cmh;
  if (!port) {
    throw new Error(`bedrock-mantle: the proxy for ${model.id} failed to bind; see the bedrock-mantle log`);
  }
  url.port = String(port);
  return url.href;
}

/**
 * Read the raw cache (with placeholder baseUrls) without rehydrating ports.
 * Mostly useful for tests; production code should call `readCachedModels`.
 */
function readRawCachedModels(options: { maxAgeMs?: number } = {}): PiModelConfig[] | null {
  const path = cachePath();
  if (!path) return null;
  const cached = (() => {
    try {
      return parseCachedModels(readFileSync(path, "utf8"));
    } catch {
      return null;
    }
  })();
  if (!cached) return null;

  const maxAgeMs = options.maxAgeMs;
  if (maxAgeMs !== undefined && Date.now() - cached.generatedAt > maxAgeMs) return null;
  return cached.models;
}

export function readCachedModels(
  ports: ProxyPorts,
  options: { maxAgeMs?: number } = {},
): PiModelConfig[] | null {
  const raw = readRawCachedModels(options);
  return raw ? applyPorts(raw, ports) : null;
}

export function writeCachedModels(models: PiModelConfig[], ports: ProxyPorts): void {
  const path = cachePath();
  if (!path) return;
  mkdirSync(dirname(path), { recursive: true });
  // Swap each bound port for its region placeholder: ports change every run
  // when ephemeral, but the region buildConfig() chose from discovery must
  // survive. Derive it from the port, never from the model id or api.
  const sanitized = models.map((m) => {
    if (!m.baseUrl) return m;
    const baseUrl = m.baseUrl.replace(/(127\.0\.0\.1:)(\d+)/, (_, host: string, port: string) =>
      `${host}${Number(port) === ports.iad ? IAD_PLACEHOLDER : CMH_PLACEHOLDER}`);
    return { ...m, baseUrl };
  });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify({
    version: CACHE_VERSION,
    generatedAt: Date.now(),
    proxyPorts: requestedPorts(),
    models: sanitized,
  }, null, 2));
  renameSync(tmp, path);
}

export function fastModels(ports: ProxyPorts): PiModelConfig[] {
  // Prefer a fresh cache, then a stale cache, then the curated static list.
  // The cache stores baseUrls with port placeholders; applyPorts substitutes
  // the actual bound ports for this process.
  return readCachedModels(ports, { maxAgeMs: CACHE_TTL_MS })
    ?? readCachedModels(ports)
    ?? applyPorts(FALLBACK_MODELS_RAW, ports);
}

// ─── Known specs ─────────────────────────────────────────────────────────────

interface ModelSpec {
  contextWindow: number;
  maxTokens: number;
  reasoning: boolean;
  input: ("text" | "image")[];
  thinkingLevelMap?: Partial<Record<string, string | null>>;
}

const KNOWN: Record<string, ModelSpec> = {
  // OpenAI GPT-5 — us-east-2 only
  "openai.gpt-5.5":              { contextWindow: 272000, maxTokens: 128000, reasoning: true,  input: ["text", "image"], thinkingLevelMap: { off: null, xhigh: "xhigh" } },
  "openai.gpt-5.5-2026-04-23":   { contextWindow: 272000, maxTokens: 128000, reasoning: true,  input: ["text", "image"], thinkingLevelMap: { off: null, xhigh: "xhigh" } },
  // Context windows increased to 1M: https://aws.amazon.com/about-aws/whats-new/2026/08/gpt-sol-terra-luna-long-context-bedrock/
  "openai.gpt-5.6-luna":         { contextWindow: 1000000, maxTokens: 128000, reasoning: true,  input: ["text", "image"], thinkingLevelMap: { off: null, xhigh: "xhigh" } },
  "openai.gpt-5.6-sol":          { contextWindow: 1000000, maxTokens: 128000, reasoning: true,  input: ["text", "image"], thinkingLevelMap: { off: null, xhigh: "xhigh" } },
  "openai.gpt-5.6-terra":        { contextWindow: 1000000, maxTokens: 128000, reasoning: true,  input: ["text", "image"], thinkingLevelMap: { off: null, xhigh: "xhigh" } },
  "openai.gpt-5.4":              { contextWindow: 272000, maxTokens: 128000, reasoning: true,  input: ["text", "image"], thinkingLevelMap: { off: null, xhigh: "xhigh" } },
  "openai.gpt-5.4-2026-03-05":   { contextWindow: 272000, maxTokens: 128000, reasoning: true,  input: ["text", "image"], thinkingLevelMap: { off: null, xhigh: "xhigh" } },
  // OpenAI OSS
  "openai.gpt-oss-120b":           { contextWindow: 128000, maxTokens: 16384, reasoning: false, input: ["text"] },
  "openai.gpt-oss-20b":            { contextWindow: 128000, maxTokens: 16384, reasoning: false, input: ["text"] },
  "openai.gpt-oss-safeguard-120b": { contextWindow: 128000, maxTokens: 4096,  reasoning: false, input: ["text"] },
  "openai.gpt-oss-safeguard-20b":  { contextWindow: 128000, maxTokens: 4096,  reasoning: false, input: ["text"] },
  // Anthropic — us-east-1 only
  // Thinking mode per model: see claudeThinkingSpec.
  // opus-4-7: adaptive thinking (reasoning summaries via display:summarized); effort levels low/medium/high/xhigh/max
  "anthropic.claude-opus-4-7":   { contextWindow: 1000000, maxTokens: 32000,  reasoning: true,  input: ["text", "image"], thinkingLevelMap: { minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "xhigh" } },
  // opus-4-8: adaptive thinking only (1M context); budget_tokens returns a 400
  "anthropic.claude-opus-4-8":   { contextWindow: 1000000, maxTokens: 32000,  reasoning: true,  input: ["text", "image"], thinkingLevelMap: { minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "xhigh" } },
  // haiku-4-5: budget-based extended thinking
  "anthropic.claude-haiku-4-5":  { contextWindow: 200000, maxTokens: 16000,  reasoning: true,  input: ["text", "image"], thinkingLevelMap: { minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "xhigh" } },
  // opus-5-5, opus-5, sonnet-5, fable-5: adaptive thinking only. bedrock-mantle us-east-1 (2026-12-07)
  // reports a 1,000,000-token prompt limit and 128,000 max output tokens for each; maxTokens stays
  // at 32000 like opus-4-7 / opus-4-8.
  "anthropic.claude-opus-5-5":   { contextWindow: 1000000, maxTokens: 32000,  reasoning: true,  input: ["text", "image"], thinkingLevelMap: { minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "xhigh" } },
  "anthropic.claude-opus-5":     { contextWindow: 1000000, maxTokens: 32000,  reasoning: true,  input: ["text", "image"], thinkingLevelMap: { minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "xhigh" } },
  "anthropic.claude-sonnet-5":   { contextWindow: 1000000, maxTokens: 32000,  reasoning: true,  input: ["text", "image"], thinkingLevelMap: { minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "xhigh" } },
  "anthropic.claude-fable-5":    { contextWindow: 1000000, maxTokens: 32000,  reasoning: true,  input: ["text", "image"], thinkingLevelMap: { minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "xhigh" } },
  // DeepSeek
  "deepseek.v3.1":               { contextWindow: 163840, maxTokens: 32768, reasoning: false, input: ["text"] },
  "deepseek.v3.2":               { contextWindow: 163840, maxTokens: 32768, reasoning: false, input: ["text"] },
  // Moonshot Kimi
  "moonshotai.kimi-k2-thinking": { contextWindow: 128000, maxTokens: 32768, reasoning: true,  input: ["text"] },
  "moonshotai.kimi-k2.5":        { contextWindow: 128000, maxTokens: 32768, reasoning: true,  input: ["text"] },
  // MiniMax
  "minimax.minimax-m2":          { contextWindow: 1000000, maxTokens: 65536, reasoning: false, input: ["text", "image"] },
  "minimax.minimax-m2.1":        { contextWindow: 1000000, maxTokens: 65536, reasoning: false, input: ["text", "image"] },
  "minimax.minimax-m2.5":        { contextWindow: 1000000, maxTokens: 65536, reasoning: false, input: ["text", "image"] },
  // Qwen3
  "qwen.qwen3-32b":                       { contextWindow: 131072, maxTokens: 32768, reasoning: true,  input: ["text"] },
  "qwen.qwen3-235b-a22b-2507":            { contextWindow: 131072, maxTokens: 32768, reasoning: true,  input: ["text"] },
  "qwen.qwen3-coder-30b-a3b-instruct":    { contextWindow: 131072, maxTokens: 32768, reasoning: true,  input: ["text"] },
  "qwen.qwen3-coder-480b-a35b-instruct":  { contextWindow: 131072, maxTokens: 32768, reasoning: true,  input: ["text"] },
  "qwen.qwen3-coder-next":                { contextWindow: 131072, maxTokens: 32768, reasoning: true,  input: ["text"] },
  "qwen.qwen3-next-80b-a3b-instruct":     { contextWindow: 131072, maxTokens: 32768, reasoning: true,  input: ["text"] },
  "qwen.qwen3-vl-235b-a22b-instruct":     { contextWindow: 131072, maxTokens: 32768, reasoning: true,  input: ["text", "image"] },
};

const ANTHROPIC_IDS = new Set([
  "anthropic.claude-opus-4-7",
  "anthropic.claude-opus-4-8",
  "anthropic.claude-haiku-4-5",
  "anthropic.claude-opus-5-5",
  "anthropic.claude-opus-5",
  "anthropic.claude-sonnet-5",
  "anthropic.claude-fable-5",
]);

// ─── Heuristics for unknown models ───────────────────────────────────────────

function inferSpec(id: string): ModelSpec {
  const reasoning =
    id.includes("gpt-5") || id.includes("thinking") || id.includes("kimi-k2") ||
    id.includes("qwq") || id.includes("o1") || id.includes("o3") || id.includes("r1") ||
    id.startsWith("anthropic.");

  const hasVision =
    id.includes("vision") || id.includes("-vl-") || id.includes("gemma") ||
    id.includes("gpt-5") || id.includes("palmyra") || id.startsWith("anthropic.");

  const thinkingLevelMap = reasoning
    ? id.includes("gpt-5")
      ? { off: null, xhigh: "xhigh" }
      : { minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "xhigh" }
    : undefined;

  return {
    contextWindow: id.startsWith("anthropic.") ? 200000 : 128000,
    maxTokens: id.startsWith("anthropic.") ? 16000 : 16384,
    reasoning,
    input: hasVision ? ["text", "image"] : ["text"],
    thinkingLevelMap,
  };
}

// ─── Display name ─────────────────────────────────────────────────────────────

const PROVIDER_LABELS: Record<string, string> = {
  openai: "OpenAI", deepseek: "DeepSeek", qwen: "Qwen", mistral: "Mistral",
  google: "Google", nvidia: "NVIDIA", moonshotai: "Moonshot AI",
  minimax: "MiniMax", zai: "ZAI", writer: "Writer", anthropic: "Anthropic",
};

function displayName(id: string): string {
  const dot = id.indexOf(".");
  if (dot === -1) return `${id} (Bedrock)`;
  const provider = id.slice(0, dot);
  const model = id.slice(dot + 1);
  const label = PROVIDER_LABELS[provider] ?? (provider[0].toUpperCase() + provider.slice(1));
  const formatted = model
    .replace(/gpt-(\S+)/, (_, v) => `GPT-${v}`)
    .replace(/[-_]/g, " ")
    .replace(/\b([a-z])/g, (_, c: string) => c.toUpperCase())
    .replace(/\s+/g, " ")
    .trim();
  return `${label} ${formatted} (Bedrock)`;
}

// ─── Route assignment ─────────────────────────────────────────────────────────
// openai.gpt-5.* (and dated variants)  → openai-responses  on us-east-2
// anthropic.*                          → anthropic-messages on us-east-1
// everything else                      → openai-completions  on us-east-2 (or us-east-1 fallback)

function isOpenAIResponses(id: string): boolean {
  // Only the GPT-5 family uses the Responses API — gpt-oss-* and all other
  // providers use the Chat Completions API instead.
  return /^openai\.gpt-5\./.test(id);
}

// Claude before Opus 4.7 (3.x and 4.0-4.6, e.g. haiku-4-5) takes budget thinking
// ({type: "enabled", budget_tokens}). Every later Claude (Opus 4.7+, Sonnet 5+,
// Haiku 5+, Fable, Mythos) rejects budget_tokens with a 400.
const BUDGET_THINKING_CLAUDE = /^anthropic\.claude-(?:3|(?:haiku|sonnet|opus)-4(?:-[0-6])?(?:$|[@:]|-\d{8}))/;
// Claude whose thinking cannot be turned off: {type: "disabled"} returns a 400.
const ALWAYS_THINKING_CLAUDE = /^anthropic\.claude-(?:opus-5-5|sonnet-5-5|fable-|mythos-)/;

/**
 * pi-ai's anthropic-messages driver sends adaptive thinking (thinking.type
 * "adaptive" + output_config.effort) only when `compat.forceAdaptiveThinking`
 * is set, and budget thinking otherwise. Discovered Claude models carry no pi
 * metadata, so the flag has to come from here.
 */
function claudeThinkingSpec(id: string, spec: ModelSpec): Pick<PiModelConfig, "thinkingLevelMap" | "compat"> {
  if (BUDGET_THINKING_CLAUDE.test(id)) return {};
  const thinkingLevelMap: Partial<Record<string, string | null>> = { ...spec.thinkingLevelMap, max: "max" };
  // pi sends {type: "disabled"} for "off"; null hides the level instead.
  if (ALWAYS_THINKING_CLAUDE.test(id)) thinkingLevelMap.off = null;
  return {
    thinkingLevelMap,
    // Adaptive-thinking Claude models also reject a non-default temperature.
    compat: { forceAdaptiveThinking: true, supportsTemperature: false },
  };
}

/**
 * Build a model config with placeholder baseUrls. The placeholder port is
 * substituted with the actual bound port via `applyPorts` either at cache
 * read time or when fastModels()/discoverModels() returns.
 */
function buildConfig(id: string, regions: Set<string>): PiModelConfig {
  const spec = KNOWN[id] ?? inferSpec(id);
  const isAnthropic = id.startsWith("anthropic.");

  const base: PiModelConfig = {
    id,
    name: displayName(id),
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    ...spec,
  };

  if (isAnthropic) {
    // Anthropic Messages API on us-east-1 proxy.
    return {
      ...base,
      ...claudeThinkingSpec(id, spec),
      api: "anthropic-messages",
      baseUrl: `http://127.0.0.1:${IAD_PLACEHOLDER}/anthropic`,
      headers: { "anthropic-version": "2023-06-01" },
    };
  }

  const placeholder = regions.has("us-east-2") ? CMH_PLACEHOLDER : IAD_PLACEHOLDER;

  if (isOpenAIResponses(id)) {
    // GPT-5.x family: uses the OpenAI Responses API.
    return {
      ...base,
      api: "openai-responses",
      baseUrl: `http://127.0.0.1:${placeholder}/openai/v1`,
    };
  }

  // All other providers (DeepSeek, Qwen, Mistral, Kimi, MiniMax, NVIDIA, Gemma,
  // ZAI, Writer, openai.gpt-oss-*): use the OpenAI Chat Completions API.
  return {
    ...base,
    api: "openai-completions",
    baseUrl: `http://127.0.0.1:${placeholder}/v1`,
  };
}

// ─── Live discovery ───────────────────────────────────────────────────────────

const REGIONS = ["us-east-1", "us-east-2"] as const;

async function fetchRegionModels(region: string): Promise<string[]> {
  const host = `bedrock-mantle.${region}.api.aws`;
  const profile = process.env.BEDROCK_MANTLE_AWS_PROFILE;
  // Match proxy.ts: prefer the extension-specific profile when set instead of
  // relying on AWS_PROFILE/default chain, which other pi extensions may clobber.
  const credentials = profile
    ? fromIni({ profile })
    : fromNodeProviderChain();
  const signer = new SignatureV4({
    credentials,
    service: "bedrock",
    region,
    sha256: Sha256,
  });
  const signed = await signer.sign({
    method: "GET", protocol: "https:",
    hostname: host, path: "/v1/models",
    headers: { host }, body: "",
  });
  const res = await fetch(`https://${host}/v1/models`, { headers: signed.headers as Record<string, string> });
  if (!res.ok) throw new Error(`${region}: HTTP ${res.status}`);
  const data = (await res.json()) as { data: { id: string }[] };
  return data.data.map((m) => m.id);
}

export async function discoverModels(ports: ProxyPorts): Promise<PiModelConfig[]> {
  const results = await Promise.allSettled(REGIONS.map(fetchRegionModels));

  // Map model id → set of regions it's available in
  const modelRegions = new Map<string, Set<string>>();
  for (let i = 0; i < REGIONS.length; i++) {
    const result = results[i];
    if (result.status !== "fulfilled") continue;
    for (const id of result.value) {
      if (!modelRegions.has(id)) modelRegions.set(id, new Set());
      modelRegions.get(id)!.add(REGIONS[i]);
    }
  }

  if (modelRegions.size === 0) {
    const reasons = results.map((result, i) => {
      if (result.status === "fulfilled") return `${REGIONS[i]}: no models returned`;
      const reason = result.reason instanceof Error ? result.reason.message : String(result.reason);
      return `${REGIONS[i]}: ${reason}`;
    });
    throw new Error(`All regions failed (${reasons.join("; ")})`);
  }

  const placeholderConfigs = Array.from(modelRegions.entries()).map(([id, regions]) =>
    buildConfig(id, regions)
  );
  return applyPorts(placeholderConfigs, ports);
}

export async function fetchModels(ports: ProxyPorts): Promise<PiModelConfig[]> {
  try {
    const models = await discoverModels(ports);
    writeCachedModels(models, ports);
    return models;
  } catch (err) {
    log.warn("discovery_failed", {
      error: err,
      fallback: "curated_static_list",
      hint: "refresh credentials and restart pi for the live model list",
    });
    return applyPorts(FALLBACK_MODELS_RAW, ports);
  }
}

// ─── Fallback ─────────────────────────────────────────────────────────────────

/**
 * Curated fallback list with port placeholders. Use `applyPorts` (or `fastModels`)
 * to substitute actual bound ports before passing to pi.
 */
export const FALLBACK_MODELS_RAW: PiModelConfig[] = Object.keys(KNOWN).map((id) => {
  const regions = new Set(ANTHROPIC_IDS.has(id) ? ["us-east-1"] : ["us-east-2"]);
  return buildConfig(id, regions);
});

/**
 * @deprecated Use `fastModels(ports)` or `applyPorts(FALLBACK_MODELS_RAW, ports)`.
 * Retained as the placeholder list for callers that don't have ports yet.
 */
export const FALLBACK_MODELS = FALLBACK_MODELS_RAW;
