import "./hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import {
  FALLBACK_MODELS_RAW,
  fastModels,
  fetchModels,
  liveBaseUrl,
  writeCachedModels,
} from "../.tmp-test/models.js";
import { setLogLevel } from "../.tmp-test/log.js";
import { createSigningProxy } from "../.tmp-test/proxy.js";

// Test ports — fixed so URL assertions are stable; nothing actually binds in
// these unit tests since fetch is mocked or model construction is pure.
const TEST_PORTS = { cmh: 57893, iad: 57891 };

function fallbackById(id) {
  // FALLBACK_MODELS_RAW carries placeholder baseUrls. For the routing-only
  // assertions in these tests, we apply TEST_PORTS to materialize URLs.
  const raw = FALLBACK_MODELS_RAW.find((candidate) => candidate.id === id);
  assert.ok(raw, `expected fallback model ${id}`);
  if (!raw.baseUrl) return raw;
  return {
    ...raw,
    baseUrl: raw.baseUrl
      .replace("{{CMH_PORT}}", String(TEST_PORTS.cmh))
      .replace("{{IAD_PORT}}", String(TEST_PORTS.iad)),
  };
}

function withFakeAwsCredentials() {
  process.env.AWS_ACCESS_KEY_ID = "test-access-key";
  process.env.AWS_SECRET_ACCESS_KEY = "test-secret-key";
  process.env.AWS_SESSION_TOKEN = "test-session-token";
  process.env.BEDROCK_MANTLE_MODEL_CACHE = ".tmp-test/model-cache.json";
  rmSync(process.env.BEDROCK_MANTLE_MODEL_CACHE, { force: true });
  delete process.env.AWS_PROFILE;
  delete process.env.BEDROCK_MANTLE_AWS_PROFILE;
  // Reset port pins so the cache key is consistent across tests.
  delete process.env.BEDROCK_MANTLE_PROXY_PORT_CMH;
  delete process.env.BEDROCK_MANTLE_PROXY_PORT_IAD;
}

const CURATED_IDS = FALLBACK_MODELS_RAW.map((model) => model.id).sort();

/** Write a current-schema cache to `path`, with `overrides` on top. */
function writeCacheFile(path, overrides = {}) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({
    version: 4,
    generatedAt: Date.now(),
    proxyPorts: { cmh: 0, iad: 0 },
    models: [FALLBACK_MODELS_RAW.find((model) => model.id === "openai.gpt-oss-20b")],
    ...overrides,
  }));
}

async function withMockedFetch(resolver, fn) {
  withFakeAwsCredentials();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => resolver(String(url));
  try {
    return await fn();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

async function withMutedWarnings(fn) {
  const warn = console.warn;
  console.warn = () => {};
  // Our logger bypasses console.warn (writes directly to process.stderr) so
  // mute it explicitly too.
  setLogLevel("silent");
  try {
    return await fn();
  } finally {
    console.warn = warn;
    setLogLevel("info");
  }
}

test("GPT-5 models route through OpenAI Responses with image input and GPT-5 thinking map", () => {
  for (const id of [
    "openai.gpt-5.5",
    "openai.gpt-5.5-2026-04-23",
    "openai.gpt-5.4",
    "openai.gpt-5.6-luna",
    "openai.gpt-5.6-sol",
    "openai.gpt-5.6-terra",
  ]) {
    const model = fallbackById(id);
    assert.equal(model.api, "openai-responses");
    assert.match(model.baseUrl ?? "", /^http:\/\/127\.0\.0\.1:\d+\/openai\/v1$/);
    assert.deepEqual(model.input, ["text", "image"]);
    assert.equal(model.reasoning, true);
    assert.deepEqual(model.thinkingLevelMap, { off: null, xhigh: "xhigh" });
    assert.equal(model.contextWindow, id.includes("gpt-5.6-") ? 1000000 : 272000);
    assert.equal(model.maxTokens, 128000);
  }
});

test("GPT OSS models route through OpenAI Chat Completions without image input", () => {
  for (const id of ["openai.gpt-oss-120b", "openai.gpt-oss-20b"]) {
    const model = fallbackById(id);
    assert.equal(model.api, "openai-completions");
    assert.match(model.baseUrl ?? "", /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
    assert.deepEqual(model.input, ["text"]);
    assert.equal(model.reasoning, false);
    assert.equal(model.thinkingLevelMap, undefined);
  }
});

test("Anthropic models route through Anthropic Messages in IAD with required version header", () => {
  const model = fallbackById("anthropic.claude-opus-4-7");

  assert.equal(model.api, "anthropic-messages");
  assert.match(model.baseUrl ?? "", /^http:\/\/127\.0\.0\.1:\d+\/anthropic$/);
  assert.deepEqual(model.headers, { "anthropic-version": "2023-06-01" });
  assert.deepEqual(model.input, ["text", "image"]);
  assert.equal(model.contextWindow, 1_000_000);
});

test("curated Claude models after Opus 4.7 send adaptive thinking; Haiku 4.5 keeps budget thinking", () => {
  for (const id of ["anthropic.claude-opus-4-7", "anthropic.claude-opus-4-8"]) {
    const model = fallbackById(id);
    assert.deepEqual(model.compat, { forceAdaptiveThinking: true, supportsTemperature: false }, id);
    assert.equal(model.thinkingLevelMap?.max, "max", id);
    assert.equal(model.thinkingLevelMap?.off, undefined, `${id} can still turn thinking off`);
  }
  const haiku = fallbackById("anthropic.claude-haiku-4-5");
  assert.equal(haiku.compat, undefined);
  assert.equal(haiku.thinkingLevelMap?.max, undefined);
});

test("curated Opus 5.5, Opus 5, Sonnet 5 and Fable 5 carry Mantle's 1M context and route to IAD", () => {
  for (const id of ["anthropic.claude-opus-5-5", "anthropic.claude-opus-5", "anthropic.claude-sonnet-5", "anthropic.claude-fable-5"]) {
    const model = fallbackById(id);
    assert.equal(model.api, "anthropic-messages", id);
    assert.match(model.baseUrl ?? "", new RegExp(`:${TEST_PORTS.iad}/anthropic$`), id);
    assert.equal(model.contextWindow, 1_000_000, id);
    assert.equal(model.maxTokens, 32000, id);
    assert.deepEqual(model.input, ["text", "image"], id);
    assert.deepEqual(model.compat, { forceAdaptiveThinking: true, supportsTemperature: false }, id);
  }
});

test("discovered Claude models get the thinking mode their API accepts", async () => {
  await withMockedFetch((url) => {
    if (url.includes("us-east-2")) throw new Error("CMH unavailable");
    return new Response(JSON.stringify({ data: [
      { id: "anthropic.claude-opus-5-5" },
      { id: "anthropic.claude-sonnet-5-5" },
      { id: "anthropic.claude-fable-5" },
      { id: "anthropic.claude-opus-5" },
      { id: "anthropic.claude-sonnet-5" },
      { id: "anthropic.claude-haiku-4-5" },
      { id: "anthropic.claude-haiku-4-5-20251001-v1:0" },
      { id: "anthropic.claude-sonnet-4-20250514" },
      { id: "anthropic.claude-3-7-sonnet-20250219" },
    ] }), { status: 200, headers: { "content-type": "application/json" } });
  }, async () => {
    const byId = new Map((await fetchModels(TEST_PORTS)).map((model) => [model.id, model]));
    const adaptive = { forceAdaptiveThinking: true, supportsTemperature: false };
    // Thinking cannot be disabled on these, so "off" is hidden.
    for (const id of ["anthropic.claude-opus-5-5", "anthropic.claude-sonnet-5-5", "anthropic.claude-fable-5"]) {
      assert.deepEqual(byId.get(id)?.compat, adaptive, id);
      assert.equal(byId.get(id)?.thinkingLevelMap?.off, null, id);
    }
    for (const id of ["anthropic.claude-opus-5", "anthropic.claude-sonnet-5"]) {
      assert.deepEqual(byId.get(id)?.compat, adaptive, id);
      assert.equal(byId.get(id)?.thinkingLevelMap?.off, undefined, id);
    }
    for (const id of [
      "anthropic.claude-haiku-4-5",
      "anthropic.claude-haiku-4-5-20251001-v1:0",
      "anthropic.claude-sonnet-4-20250514",
      "anthropic.claude-3-7-sonnet-20250219",
    ]) {
      assert.equal(byId.get(id)?.compat, undefined, id);
    }
  });
});

test("pi-ai's anthropic-messages driver sends the thinking shape each Claude model accepts", async () => {
  const { anthropicMessagesApi } = await import("@earendil-works/pi-ai/compat");
  const { streamSimple } = anthropicMessagesApi();
  const requestBody = async (model) => {
    let body;
    const fetchStub = async (_url, init) => {
      body = JSON.parse(String(init.body));
      return new Response(JSON.stringify({ type: "error", error: { type: "api_error", message: "stub" } }), { status: 400 });
    };
    const events = streamSimple(
      { ...model, provider: "bedrock-mantle" },
      { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] },
      { reasoning: "high", apiKey: "sigv4-via-proxy", fetch: fetchStub, maxRetries: 0 },
    );
    for await (const _event of events) { /* drain until the stub's error ends the stream */ }
    assert.ok(body, `pi sent no request for ${model.id}`);
    return body;
  };

  const opus = await requestBody(fallbackById("anthropic.claude-opus-4-8"));
  assert.equal(opus.thinking?.type, "adaptive");
  assert.equal(opus.thinking?.budget_tokens, undefined);
  assert.deepEqual(opus.output_config, { effort: "high" });

  const haiku = await requestBody(fallbackById("anthropic.claude-haiku-4-5"));
  assert.equal(haiku.thinking?.type, "enabled");
  assert.equal(typeof haiku.thinking?.budget_tokens, "number");
});

test("region selection prefers CMH for OpenAI-compatible models and falls back to IAD", async () => {
  await withMockedFetch((url) => {
    if (url.includes("us-east-1")) {
      return new Response(JSON.stringify({ data: [{ id: "openai.gpt-oss-120b" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ data: [{ id: "openai.gpt-oss-20b" }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }, async () => {
    const models = await fetchModels(TEST_PORTS);
    const cmh = models.find((model) => model.id === "openai.gpt-oss-20b");
    const iad = models.find((model) => model.id === "openai.gpt-oss-120b");

    assert.equal(cmh?.api, "openai-completions");
    assert.equal(iad?.api, "openai-completions");
    assert.match(cmh?.baseUrl ?? "", new RegExp(`:${TEST_PORTS.cmh}/v1$`));
    assert.match(iad?.baseUrl ?? "", new RegExp(`:${TEST_PORTS.iad}/v1$`));
  });
});

test("only the OpenAI GPT-5 family uses Responses routing", () => {
  assert.equal(fallbackById("openai.gpt-5.5").api, "openai-responses");
  assert.equal(fallbackById("openai.gpt-5.5-2026-04-23").api, "openai-responses");
  assert.equal(fallbackById("openai.gpt-oss-120b").api, "openai-completions");
  assert.equal(fallbackById("qwen.qwen3-vl-235b-a22b-instruct").api, "openai-completions");
});

test("unknown model inference keeps vision and reasoning heuristics explicit", async () => {
  await withMockedFetch((url) => {
    if (url.includes("us-east-1")) throw new Error("IAD unavailable");
    return new Response(JSON.stringify({ data: [
      { id: "qwen.future-vl-model" },
      { id: "moonshotai.future-thinking" },
      { id: "openai.gpt-5.6" },
    ] }), { status: 200, headers: { "content-type": "application/json" } });
  }, async () => {
    const models = await fetchModels(TEST_PORTS);
    assert.deepEqual(models.find((model) => model.id === "qwen.future-vl-model")?.input, ["text", "image"]);
    assert.equal(models.find((model) => model.id === "moonshotai.future-thinking")?.reasoning, true);
    assert.deepEqual(models.find((model) => model.id === "openai.gpt-5.6")?.thinkingLevelMap, { off: null, xhigh: "xhigh" });
  });
});

test("fetchModels merges successful regional discovery and ignores a partial regional failure", async () => {
  await withMockedFetch((url) => {
    if (url.includes("us-east-1")) throw new Error("IAD unavailable");
    assert.match(url, /bedrock-mantle\.us-east-2\.api\.aws\/v1\/models$/);
    return new Response(JSON.stringify({ data: [
      { id: "openai.gpt-5.5" },
      { id: "openai.gpt-oss-120b" },
    ] }), { status: 200, headers: { "content-type": "application/json" } });
  }, async () => {
    const models = await fetchModels(TEST_PORTS);
    assert.deepEqual(models.map((model) => model.id).sort(), ["openai.gpt-5.5", "openai.gpt-oss-120b"]);
    assert.equal(models.find((model) => model.id === "openai.gpt-5.5")?.api, "openai-responses");
    assert.equal(models.find((model) => model.id === "openai.gpt-oss-120b")?.api, "openai-completions");
  });
});

test("fetchModels honors BEDROCK_MANTLE_AWS_PROFILE instead of AWS_PROFILE", async () => {
  mkdirSync(".tmp-test", { recursive: true });
  writeFileSync(".tmp-test/aws-credentials", [
    "[mantle-test]",
    "aws_access_key_id = profile-access-key",
    "aws_secret_access_key = profile-secret-key",
    "aws_session_token = profile-session-token",
    "",
  ].join("\n"));

  delete process.env.AWS_ACCESS_KEY_ID;
  delete process.env.AWS_SECRET_ACCESS_KEY;
  delete process.env.AWS_SESSION_TOKEN;
  process.env.AWS_SHARED_CREDENTIALS_FILE = ".tmp-test/aws-credentials";
  process.env.BEDROCK_MANTLE_AWS_PROFILE = "mantle-test";
  process.env.BEDROCK_MANTLE_MODEL_CACHE = ".tmp-test/model-cache-profile.json";
  rmSync(process.env.BEDROCK_MANTLE_MODEL_CACHE, { force: true });
  process.env.AWS_PROFILE = "missing-profile-that-should-be-ignored";

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ data: [{ id: "openai.gpt-oss-120b" }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

  try {
    const models = await fetchModels(TEST_PORTS);
    assert.deepEqual(models.map((model) => model.id), ["openai.gpt-oss-120b"]);
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.AWS_SHARED_CREDENTIALS_FILE;
    delete process.env.BEDROCK_MANTLE_AWS_PROFILE;
    delete process.env.BEDROCK_MANTLE_MODEL_CACHE;
    delete process.env.AWS_PROFILE;
  }
});

test("fetchModels falls back to curated models when all regional discovery fails", async () => {
  await withMockedFetch(() => new Response("nope", { status: 503 }), async () => {
    const models = await withMutedWarnings(() => fetchModels(TEST_PORTS));
    assert.deepEqual(
      models.map((model) => model.id).sort(),
      FALLBACK_MODELS_RAW.map((model) => model.id).sort(),
    );
  });
});

test("fastModels uses cached live discovery without performing network discovery", () => {
  withFakeAwsCredentials();
  const cached = [{
    ...FALLBACK_MODELS_RAW.find((model) => model.id === "openai.gpt-oss-20b"),
  }];
  assert.ok(cached[0]);
  writeCachedModels(cached, TEST_PORTS);

  const models = fastModels(TEST_PORTS);
  assert.deepEqual(models.map((model) => model.id), ["openai.gpt-oss-20b"]);
  // Cached baseUrl should have been rehydrated with TEST_PORTS.cmh.
  assert.match(models[0].baseUrl ?? "", new RegExp(`:${TEST_PORTS.cmh}/`));
});

test("fastModels rejects caches written under a different port pin", () => {
  withFakeAwsCredentials();
  // Write a cache that claims it was generated when CMH was pinned to 99999
  // (impossible at runtime — we override only the recorded proxyPorts to test
  // the cache-key invalidation).
  writeCacheFile(process.env.BEDROCK_MANTLE_MODEL_CACHE, { proxyPorts: { cmh: 99999, iad: 99998 } });

  // Default port-pin is 0/0, so cache should be rejected and we should fall
  // back to the curated list.
  const models = fastModels(TEST_PORTS);
  assert.deepEqual(
    models.map((model) => model.id).sort(),
    FALLBACK_MODELS_RAW.map((model) => model.id).sort(),
  );
});

test("fastModels rejects caches with a stale schema version", () => {
  withFakeAwsCredentials();
  // Control: the same cache at the current version is read.
  writeCacheFile(process.env.BEDROCK_MANTLE_MODEL_CACHE);
  assert.deepEqual(fastModels(TEST_PORTS).map((model) => model.id), ["openai.gpt-oss-20b"]);

  // Version 2 caches predate baseUrl validation, version 3 caches the Claude
  // compat flags; both must be discarded.
  for (const version of [1, 2, 3]) {
    writeCacheFile(process.env.BEDROCK_MANTLE_MODEL_CACHE, { version });
    assert.deepEqual(fastModels(TEST_PORTS).map((model) => model.id).sort(), CURATED_IDS, `version ${version}`);
  }
});

test("fastModels rejects a cache whose baseUrl leaves the loopback proxy", () => {
  withFakeAwsCredentials();
  const model = FALLBACK_MODELS_RAW.find((candidate) => candidate.id === "openai.gpt-oss-20b");
  const hostile = [
    "https://attacker.example/v1",
    "http://attacker.example:{{CMH_PORT}}/v1",
    "http://localhost:{{CMH_PORT}}/v1",
    "http://127.0.0.1:{{CMH_PORT}}@attacker.example/v1",
    "http://127.0.0.1.attacker.example:{{CMH_PORT}}/v1",
    "http://127.0.0.1:8080/v1",
    "http://127.0.0.1:{{CMH_PORT}}/v1/../../elsewhere",
    undefined,
  ];
  for (const baseUrl of hostile) {
    writeCacheFile(process.env.BEDROCK_MANTLE_MODEL_CACHE, { models: [{ ...model, baseUrl }] });
    const models = fastModels(TEST_PORTS);
    assert.deepEqual(models.map((m) => m.id).sort(), CURATED_IDS, `fell back to curated for ${baseUrl}`);
    assert.ok(models.every((m) => m.baseUrl.startsWith("http://127.0.0.1:")), `${baseUrl}: loopback only`);
  }
});

test("without HOME the cache is skipped, never placed in a shared tmpdir", () => {
  withFakeAwsCredentials();
  const shared = mkdtempSync(join(tmpdir(), "bm-shared-tmp-"));
  const saved = { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, XDG: process.env.XDG_CACHE_HOME };
  delete process.env.BEDROCK_MANTLE_MODEL_CACHE;
  delete process.env.XDG_CACHE_HOME;
  delete process.env.HOME;
  process.env.TMPDIR = shared;
  try {
    // Another local user plants a cache where the old code would have looked.
    const planted = join(tmpdir(), ".cache", "pi-bedrock-mantle", "models.json");
    assert.ok(planted.startsWith(shared));
    writeCacheFile(planted);
    assert.deepEqual(fastModels(TEST_PORTS).map((model) => model.id).sort(), CURATED_IDS);

    rmSync(join(shared, ".cache"), { recursive: true, force: true });
    writeCachedModels([FALLBACK_MODELS_RAW[0]], TEST_PORTS);
    assert.deepEqual(readdirSync(shared), [], "nothing written to the shared tmpdir");
  } finally {
    for (const [key, value] of Object.entries({ HOME: saved.HOME, TMPDIR: saved.TMPDIR, XDG_CACHE_HOME: saved.XDG })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(shared, { recursive: true, force: true });
  }
});

test("writeCachedModels strips bound ports so the cache survives ephemeral restarts", () => {
  withFakeAwsCredentials();
  // Simulate live discovery output: real bound ports baked into baseUrls.
  const live = [{
    ...FALLBACK_MODELS_RAW.find((model) => model.id === "openai.gpt-oss-20b"),
    baseUrl: "http://127.0.0.1:54321/v1",
  }];
  writeCachedModels(live, { cmh: 54321, iad: 54322 });

  // Re-read with different ports — should rehydrate to the new ports, not 54321.
  const models = fastModels({ cmh: 11111, iad: 22222 });
  assert.equal(models.length, 1);
  assert.equal(models[0].baseUrl, "http://127.0.0.1:11111/v1");
});

test("cache round trip keeps each model on the region proxy discovery chose", async () => {
  // gpt-oss-120b only in us-east-1 routes to IAD even though it is not Anthropic.
  // The two control rows must survive too, so a change can't pass by breaking both.
  await withMockedFetch((url) => new Response(JSON.stringify({ data: url.includes("us-east-1")
    ? [{ id: "openai.gpt-oss-120b" }, { id: "anthropic.claude-opus-4-7" }]
    : [{ id: "openai.gpt-oss-20b" }] }), { status: 200, headers: { "content-type": "application/json" } }),
  async () => {
    const live = await fetchModels(TEST_PORTS);
    const restarted = { cmh: 11111, iad: 22222 };
    const fromCache = fastModels(restarted);
    const baseUrl = (models, id) => models.find((model) => model.id === id)?.baseUrl;

    assert.equal(baseUrl(live, "openai.gpt-oss-120b"), `http://127.0.0.1:${TEST_PORTS.iad}/v1`);
    assert.equal(baseUrl(fromCache, "openai.gpt-oss-120b"), `http://127.0.0.1:${restarted.iad}/v1`);
    assert.equal(baseUrl(fromCache, "openai.gpt-oss-20b"), `http://127.0.0.1:${restarted.cmh}/v1`);
    assert.equal(baseUrl(fromCache, "anthropic.claude-opus-4-7"), `http://127.0.0.1:${restarted.iad}/anthropic`);
  });
});

/** Live CMH and IAD proxies plus the port of one this process bound and closed. */
async function withProxyPorts(run) {
  const closed = await createSigningProxy("us-east-2", 0);
  await closed.close();
  const [cmh, iad] = await Promise.all([createSigningProxy("us-east-2", 0), createSigningProxy("us-east-1", 0)]);
  try {
    return await run({ cmh: cmh.port, iad: iad.port }, closed.port);
  } finally {
    await Promise.all([cmh.close(), iad.close()]);
  }
}

test("liveBaseUrl moves a placeholder or stale proxy port to the live proxy of the model's region", () =>
  withProxyPorts((ports, stalePort) => {
    // gpt-oss-120b as discovery routed it: us-east-1 only, so the IAD proxy.
    const live = { ports, models: [{ id: "openai.gpt-oss-120b", baseUrl: `http://127.0.0.1:${ports.iad}/v1` }] };
    for (const stale of ["http://127.0.0.1:0/v1", `http://127.0.0.1:${stalePort}/v1`, `http://127.0.0.1:${ports.cmh}/v1`]) {
      assert.equal(liveBaseUrl({ id: "openai.gpt-oss-120b", baseUrl: stale }, live), `http://127.0.0.1:${ports.iad}/v1`);
    }
    // A model the live list no longer carries routes by its API path.
    assert.equal(liveBaseUrl({ id: "anthropic.gone", baseUrl: "http://127.0.0.1:0/anthropic" }, live),
      `http://127.0.0.1:${ports.iad}/anthropic`);
    assert.equal(liveBaseUrl({ id: "deepseek.gone", baseUrl: "http://127.0.0.1:0/openai/v1" }, live),
      `http://127.0.0.1:${ports.cmh}/openai/v1`);
  }));

// The bundled pi CLI transforms extensions with jiti's module cache off, so
// /reload evaluates proxy.js again: a fresh URL does the same here.
test("liveBaseUrl moves a port that an earlier copy of the proxy module bound", async () => {
  const earlier = await import(`../.tmp-test/proxy.js?copy=${Date.now()}`);
  const closed = await earlier.createSigningProxy("us-east-2", 0);
  await closed.close();
  const live = { ports: { cmh: 41001, iad: 41002 }, models: [] };
  assert.equal(liveBaseUrl({ id: "deepseek.v3.2", baseUrl: `http://127.0.0.1:${closed.port}/v1` }, live),
    "http://127.0.0.1:41001/v1");
});

// e.g. a models.json model on this provider that points at another local server.
test("liveBaseUrl leaves a loopback baseUrl on a port no proxy of this process bound alone", () =>
  withProxyPorts((ports) => {
    const live = { ports, models: [{ id: "openai.gpt-oss-120b", baseUrl: `http://127.0.0.1:${ports.cmh}/v1` }] };
    for (const baseUrl of ["http://127.0.0.1:8080/v1", "http://127.0.0.1/v1", "http://localhost:0/v1"]) {
      const model = { id: "openai.gpt-oss-120b", baseUrl };
      assert.equal(liveBaseUrl(model, live), baseUrl);
      assert.equal(liveBaseUrl(model, undefined), baseUrl, "no proxy is needed for it");
    }
  }));

test("liveBaseUrl leaves a non-loopback baseUrl alone", () => {
  const model = { id: "openai.gpt-oss-120b", baseUrl: "https://mantle.example.test/v1" };
  assert.equal(liveBaseUrl(model, undefined), model.baseUrl);
});

test("liveBaseUrl fails clearly when no proxy is live for the model", () => {
  const model = { id: "openai.gpt-oss-120b", baseUrl: "http://127.0.0.1:0/v1" };
  assert.throws(() => liveBaseUrl(model, undefined), /no proxy is running for openai\.gpt-oss-120b/);
  // Its region's proxy failed to bind: registered on port 0.
  const live = { ports: { cmh: 0, iad: 41002 }, models: [model] };
  assert.throws(() => liveBaseUrl(model, live), /proxy for openai\.gpt-oss-120b failed to bind/);
});
