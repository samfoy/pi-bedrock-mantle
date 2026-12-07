import { FAKE_ACCESS_KEY_ID, FAKE_SECRET_ACCESS_KEY } from "./hermetic.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, test } from "node:test";

import { Sha256 } from "@aws-crypto/sha256-js";
import { SignatureV4 } from "@smithy/signature-v4";

import {
  createSigningProxy,
  parsePortEnv,
  signAndForward,
  startProxy,
} from "../.tmp-test/proxy.js";
import { setLogLevel } from "../.tmp-test/log.js";

function captureStderr(fn) {
  const captured = [];
  const original = process.stderr.write;
  // @ts-ignore
  process.stderr.write = (chunk) => {
    captured.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf-8"));
    return true;
  };
  return Promise.resolve(fn()).then(
    (result) => { process.stderr.write = original; return { result, stderr: captured.join("") }; },
    (err) => { process.stderr.write = original; throw err; },
  );
}

async function waitFor(predicate, timeoutMs = 500) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("condition not met before timeout");
}

describe("parsePortEnv", () => {
  test("returns the default port when the env var is unset", () => {
    delete process.env.BEDROCK_MANTLE_TEST_PORT;
    assert.equal(parsePortEnv("BEDROCK_MANTLE_TEST_PORT", 12345), 12345);
  });

  test("accepts integer ports in range", () => {
    process.env.BEDROCK_MANTLE_TEST_PORT = "54321";
    assert.equal(parsePortEnv("BEDROCK_MANTLE_TEST_PORT", 12345), 54321);
  });

  test("accepts 0 as the ephemeral-port sentinel", () => {
    process.env.BEDROCK_MANTLE_TEST_PORT = "0";
    assert.equal(parsePortEnv("BEDROCK_MANTLE_TEST_PORT", 12345), 0);
  });

  test("rejects invalid ports with a clear config error", () => {
    for (const value of ["", "abc", "1.5", "-1", "65536", "70000"]) {
      process.env.BEDROCK_MANTLE_TEST_PORT = value;
      assert.throws(
        () => parsePortEnv("BEDROCK_MANTLE_TEST_PORT", 12345),
        /Invalid BEDROCK_MANTLE_TEST_PORT=.*expected an integer port from 0 to 65535/
      );
    }
  });
});

describe("signAndForward", () => {
  test("signs the request, forwards to the regional bedrock-mantle host, and returns the upstream Response unchanged", async () => {
    const originalFetch = globalThis.fetch;
    let capturedUrl;
    let capturedHeaders;
    let capturedMethod;
    let capturedBody;

    globalThis.fetch = async (url, init) => {
      capturedUrl = String(url);
      capturedHeaders = init?.headers;
      capturedMethod = init?.method;
      capturedBody = init?.body;
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    try {
      const res = await signAndForward({
        method: "POST",
        path: "/openai/v1/responses",
        headers: { "content-type": "application/json", "x-passthrough": "yes" },
        body: JSON.stringify({ stream: true }),
        region: "us-east-2",
      });
      assert.equal(res.status, 200);
      assert.equal(capturedUrl, "https://bedrock-mantle.us-east-2.api.aws/openai/v1/responses");
      assert.equal(capturedMethod, "POST");
      // SigV4 must have populated authorization on the forwarded request.
      assert.match(capturedHeaders?.authorization ?? "", new RegExp(`^AWS4-HMAC-SHA256 Credential=${FAKE_ACCESS_KEY_ID}/`));
      // x-* headers must pass through verbatim.
      assert.equal(capturedHeaders?.["x-passthrough"], "yes");
      // Body bytes must reach upstream.
      assert.ok(capturedBody, "expected a body on the forwarded request");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("drops hop-by-hop and incoming-auth headers before signing", async () => {
    const originalFetch = globalThis.fetch;
    let captured;

    globalThis.fetch = async (_url, init) => {
      captured = init?.headers;
      return new Response("ok", { status: 200 });
    };

    try {
      await signAndForward({
        method: "POST",
        path: "/v1/chat/completions",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer should-be-removed",
          "x-api-key": "should-be-removed",
          connection: "keep-alive",
        },
        body: JSON.stringify({ ok: true }),
        region: "us-east-1",
      });
      assert.equal(captured?.["x-api-key"], undefined);
      // The signed authorization replaces the inbound one.
      assert.match(captured?.authorization ?? "", /^AWS4-HMAC-SHA256/);
      assert.equal(captured?.connection, undefined);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  // Node's fetch adds its own Content-Length; a second copy makes the undici 8
  // dispatcher pi's SDK installs reject every request with a body.
  test("signs Content-Length but leaves the header to fetch", async () => {
    const originalFetch = globalThis.fetch;
    let captured;
    globalThis.fetch = async (_url, init) => {
      captured = init?.headers;
      return new Response("ok", { status: 200 });
    };

    try {
      await signAndForward({ method: "POST", path: "/v1/chat/completions", body: "{}", region: "us-east-2" });
      assert.equal(captured?.["content-length"], undefined);
      assert.match(captured?.authorization ?? "", /SignedHeaders=content-length;/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  // 0xff is not UTF-8: decoding it to a string first would sign U+FFFD instead.
  test("signs the exact bytes it sends, including bytes that are not UTF-8", async () => {
    const originalFetch = globalThis.fetch;
    let captured;
    globalThis.fetch = async (url, init) => {
      captured = { url: new URL(String(url)), headers: init.headers, body: Buffer.from(init.body) };
      return new Response("ok", { status: 200 });
    };

    try {
      const body = Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d]); // {"a":"\xff"}
      await signAndForward({ method: "POST", path: "/v1/chat/completions", body, region: "us-east-2" });
      assert.deepEqual(captured.body, body, "the raw bytes go upstream");

      const { authorization, "x-amz-date": amzDate, "x-amz-content-sha256": payloadHash, ...headers } = captured.headers;
      assert.equal(payloadHash, createHash("sha256").update(captured.body).digest("hex"));
      // Recompute the signature from what was sent: fetch adds Content-Length itself.
      const signer = new SignatureV4({
        credentials: { accessKeyId: FAKE_ACCESS_KEY_ID, secretAccessKey: FAKE_SECRET_ACCESS_KEY },
        service: "bedrock",
        region: "us-east-2",
        sha256: Sha256,
      });
      const resigned = await signer.sign({
        method: "POST",
        protocol: "https:",
        hostname: captured.url.hostname,
        path: captured.url.pathname,
        headers: { ...headers, "content-length": String(captured.body.length) },
        body: captured.body,
      }, { signingDate: new Date(amzDate.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, "$1-$2-$3T$4:$5:$6Z")) });
      assert.equal(resigned.headers.authorization, authorization);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  // pi's Anthropic driver uses client.beta.messages, which adds ?beta=true.
  test("signs the query string apart from the path and still sends it upstream", async () => {
    const originalFetch = globalThis.fetch;
    let captured;
    globalThis.fetch = async (url, init) => {
      captured = { url: new URL(String(url)), headers: init.headers, body: Buffer.from(init.body) };
      return new Response("ok", { status: 200 });
    };

    try {
      await signAndForward({
        method: "POST",
        path: "/anthropic/v1/messages?beta=true&b=2&b=1",
        body: "{}",
        region: "us-east-1",
      });
      assert.equal(captured.url.pathname, "/anthropic/v1/messages");
      assert.equal(captured.url.search, "?beta=true&b=2&b=1", "the query goes upstream unchanged");

      const { authorization, "x-amz-date": amzDate, ...headers } = captured.headers;
      const signer = new SignatureV4({
        credentials: { accessKeyId: FAKE_ACCESS_KEY_ID, secretAccessKey: FAKE_SECRET_ACCESS_KEY },
        service: "bedrock",
        region: "us-east-1",
        sha256: Sha256,
      });
      const resigned = await signer.sign({
        method: "POST",
        protocol: "https:",
        hostname: captured.url.hostname,
        path: captured.url.pathname,
        query: { beta: "true", b: ["2", "1"] },
        headers: { ...headers, "content-length": String(captured.body.length) },
        body: captured.body,
      }, { signingDate: new Date(amzDate.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, "$1-$2-$3T$4:$5:$6Z")) });
      assert.equal(resigned.headers.authorization, authorization);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("createSigningProxy", () => {
  test("returns the bound ephemeral port via the resolved SigningProxy", async () => {
    const proxy = await createSigningProxy("us-east-2", 0);
    try {
      assert.ok(proxy.port > 0, `expected an ephemeral port, got ${proxy.port}`);
      assert.equal(typeof proxy.close, "function");
    } finally {
      await proxy.close();
    }
  });

  test("two concurrent proxies bind distinct ephemeral ports — no singleton conflict", async () => {
    const a = await createSigningProxy("us-east-2", 0);
    const b = await createSigningProxy("us-east-2", 0);
    try {
      assert.notEqual(a.port, b.port, "expected distinct ephemeral ports across proxies");
    } finally {
      await Promise.all([a.close(), b.close()]);
    }
  });
});

describe("proxy logging", () => {
  test("emits a structured request line at debug level on success and surfaces the request id in response headers", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response("ok", {
      status: 200,
      headers: { "content-type": "application/json", "x-amzn-requestid": "upstream-abc-123" },
    });

    setLogLevel("debug");
    const proxy = await createSigningProxy("us-east-2", 0);
    try {
      const { result, stderr } = await captureStderr(async () => {
        return await originalFetch(`http://127.0.0.1:${proxy.port}/openai/v1/responses`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ok: true }),
        });
      });
      const reqId = result.headers.get("x-bedrock-mantle-request-id");
      assert.ok(reqId, "expected x-bedrock-mantle-request-id header on the response");
      assert.match(stderr, /level=debug kind=request/);
      assert.match(stderr, new RegExp(`id=${reqId}`));
      assert.match(stderr, /status=200/);
      assert.match(stderr, /region=us-east-2/);
      assert.match(stderr, /latency_ms=\d+/);
      assert.match(stderr, /upstream_request_id=upstream-abc-123/);
    } finally {
      globalThis.fetch = originalFetch;
      setLogLevel("info");
      await proxy.close();
    }
  });

  test("emits a warn line for upstream non-2xx responses (visible at default info level)", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response('{"error":"forbidden"}', {
      status: 403,
      headers: { "content-type": "application/json" },
    });

    setLogLevel("info");
    const proxy = await createSigningProxy("us-east-1", 0);
    try {
      const { result, stderr } = await captureStderr(async () =>
        originalFetch(`http://127.0.0.1:${proxy.port}/anthropic/v1/messages`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        })
      );
      assert.equal(result.status, 403);
      assert.match(stderr, /level=warn kind=request/);
      assert.match(stderr, /status=403/);
    } finally {
      globalThis.fetch = originalFetch;
      await proxy.close();
    }
  });

  test("emits an error line and a structured 500 body when the upstream fetch throws", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => { throw new Error("network down"); };

    setLogLevel("error");
    const proxy = await createSigningProxy("us-east-2", 0);
    try {
      const { result, stderr } = await captureStderr(async () =>
        originalFetch(`http://127.0.0.1:${proxy.port}/v1/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        })
      );
      assert.equal(result.status, 500);
      const body = await result.json();
      assert.equal(body.error.type, "proxy_error");
      assert.ok(typeof body.error.request_id === "string" && body.error.request_id.length > 0);
      assert.equal(result.headers.get("x-bedrock-mantle-request-id"), body.error.request_id);
      assert.match(stderr, /level=error kind=request_failed/);
      assert.match(stderr, /error="network down"/);
    } finally {
      globalThis.fetch = originalFetch;
      setLogLevel("info");
      await proxy.close();
    }
  });
});

describe("startProxy (legacy)", () => {
  test("streams upstream SSE chunks without waiting for the full response", async () => {
    const originalFetch = globalThis.fetch;
    // This test asserts raw incremental streaming on the openai-responses path,
    // which requires the buffer-and-retry layer off (it's on by default).
    const savedRetry = process.env.BEDROCK_MANTLE_EMPTY_COMPLETION_RETRY;
    process.env.BEDROCK_MANTLE_EMPTY_COMPLETION_RETRY = "0";
    const encoder = new TextEncoder();

    globalThis.fetch = async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode("data: one\n\n"));
        setTimeout(() => {
          controller.enqueue(encoder.encode("data: two\n\n"));
          controller.close();
        }, 200);
      },
    }), {
      status: 200,
      headers: {
        "content-type": "text/event-stream",
        "content-encoding": "gzip",
        "content-length": "999",
        "transfer-encoding": "chunked",
      },
    });

    const proxy = await createSigningProxy("us-east-2", 0);
    try {
      await startProxy; // satisfy import for backward-compat surface
      const res = await originalFetch(`http://127.0.0.1:${proxy.port}/openai/v1/responses`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ stream: true }),
      });
      assert.equal(res.status, 200);
      assert.match(res.headers.get("cache-control") ?? "", /no-transform/);
      assert.equal(res.headers.get("content-encoding"), null);
      assert.equal(res.headers.get("content-length"), null);

      const reader = res.body.getReader();
      const started = Date.now();
      const first = await reader.read();
      const firstAt = Date.now() - started;
      assert.equal(new TextDecoder().decode(first.value), "data: one\n\n");
      assert.ok(firstAt < 250, `first chunk arrived too late: ${firstAt}ms`);

      const second = await reader.read();
      const secondAt = Date.now() - started;
      assert.equal(new TextDecoder().decode(second.value), "data: two\n\n");
      assert.ok(secondAt >= 100, `second chunk arrived before delayed upstream chunk: ${secondAt}ms`);
    } finally {
      globalThis.fetch = originalFetch;
      if (savedRetry === undefined) delete process.env.BEDROCK_MANTLE_EMPTY_COMPLETION_RETRY;
      else process.env.BEDROCK_MANTLE_EMPTY_COMPLETION_RETRY = savedRetry;
      await proxy.close();
    }
  });

  test("cancels the upstream reader when the downstream client disconnects mid-stream", async () => {
    const originalFetch = globalThis.fetch;
    // Mid-stream cancel only applies when the proxy streams live; pin retry off
    // so the openai-responses path isn't buffered end-to-end.
    const savedRetry = process.env.BEDROCK_MANTLE_EMPTY_COMPLETION_RETRY;
    process.env.BEDROCK_MANTLE_EMPTY_COMPLETION_RETRY = "0";
    const encoder = new TextEncoder();
    let upstreamCancelled = false;

    globalThis.fetch = async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode("data: one\n\n"));
      },
      cancel() {
        upstreamCancelled = true;
      },
    }), {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });

    const proxy = await createSigningProxy("us-east-2", 0);
    try {
      const ac = new AbortController();
      const res = await originalFetch(`http://127.0.0.1:${proxy.port}/openai/v1/responses`, {
        method: "POST",
        signal: ac.signal,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ stream: true }),
      });
      const reader = res.body.getReader();
      assert.equal(new TextDecoder().decode((await reader.read()).value), "data: one\n\n");

      ac.abort();
      await waitFor(() => upstreamCancelled);
    } finally {
      globalThis.fetch = originalFetch;
      if (savedRetry === undefined) delete process.env.BEDROCK_MANTLE_EMPTY_COMPLETION_RETRY;
      else process.env.BEDROCK_MANTLE_EMPTY_COMPLETION_RETRY = savedRetry;
      await proxy.close();
    }
  });
});

describe("image format normalisation", () => {
  // Helper: intercept signAndForward at the fetch level and capture the body
  // that was actually sent, without making a real network call.
  function withBodyCapture(fn) {
    let capturedBody;
    const orig = globalThis.fetch;
    globalThis.fetch = async (_url, init) => {
      capturedBody = init?.body;
      return new Response(
        'event: response.completed\ndata: {}\n\n',
        { status: 200, headers: { "content-type": "text/event-stream" } }
      );
    };
    return fn().finally(() => { globalThis.fetch = orig; }).then((r) => ({ result: r, capturedBody }));
  }

  test("data-URL image_url string is rewritten to source block before signing", async () => {
    const RED = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwADhQGAWjR9awAAAABJRU5ErkJggg==";
    const body = JSON.stringify({
      model: "openai.gpt-5.4",
      stream: true,
      input: [{ role: "user", content: [
        { type: "input_image", detail: "auto", image_url: `data:image/png;base64,${RED}` },
        { type: "input_text", text: "What color?" },
      ]}],
    });
    const { capturedBody } = await withBodyCapture(() =>
      signAndForward({ method: "POST", path: "/openai/v1/responses", body: Buffer.from(body), region: "us-east-2" })
    );
    const sent = JSON.parse(capturedBody.toString());
    const imgBlock = sent.input[0].content[0];
    assert.equal(imgBlock.type, "input_image");
    assert.equal(imgBlock.image_url, undefined, "image_url must be removed");
    assert.deepEqual(imgBlock.source, { type: "base64", media_type: "image/png", data: RED });
  });

  test("non-image input blocks pass through unchanged", async () => {
    const body = JSON.stringify({
      model: "openai.gpt-5.4",
      stream: true,
      input: [{ role: "user", content: [{ type: "input_text", text: "Hello" }] }],
    });
    const { capturedBody } = await withBodyCapture(() =>
      signAndForward({ method: "POST", path: "/openai/v1/responses", body: Buffer.from(body), region: "us-east-2" })
    );
    const sent = JSON.parse(capturedBody.toString());
    assert.deepEqual(sent.input[0].content[0], { type: "input_text", text: "Hello" });
  });

  test("non-responses paths are not rewritten", async () => {
    const RED = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwADhQGAWjR9awAAAABJRU5ErkJggg==";
    const body = JSON.stringify({
      messages: [{ role: "user", content: [
        { type: "input_image", image_url: `data:image/png;base64,${RED}` },
      ]}],
    });
    const { capturedBody } = await withBodyCapture(() =>
      signAndForward({ method: "POST", path: "/v1/chat/completions", body: Buffer.from(body), region: "us-east-2" })
    );
    const sent = JSON.parse(capturedBody.toString());
    // Body must be byte-identical (no rewrite on chat/completions path)
    assert.equal(sent.messages[0].content[0].image_url, `data:image/png;base64,${RED}`);
  });
});
