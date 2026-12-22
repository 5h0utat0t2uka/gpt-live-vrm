import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { NextRequest } from "next/server.js";
import { requireBasicAuth } from "../src/lib/auth.ts";
import { lookupKnowledge } from "../src/lib/knowledge-server.ts";
import { liveSessionConfig } from "../src/lib/live-config.ts";
import { createSession } from "../src/lib/live-server.ts";

let original: NodeJS.ProcessEnv;
const auth = () => `Basic ${Buffer.from("demo:demo-password").toString("base64")}`;
function request(body: unknown = { sdp: "v=0\r\n" }, headers: Record<string, string> = {}) {
  return new Request("https://demo.example/api/session", {
    method: "POST",
    headers: {
      authorization: auth(),
      origin: "https://demo.example",
      "content-type": "application/json",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}
beforeEach(() => {
  original = { ...process.env };
  process.env.BASIC_AUTH_USER = "demo";
  process.env.BASIC_AUTH_PASS = "demo-password";
  process.env.OPENAI_API_KEY = "test-key";
});
afterEach(() => {
  process.env = original;
});

test("auth fails closed and accepts passwords containing colons", () => {
  assert.equal(requireBasicAuth(request()), null);
  assert.equal(requireBasicAuth(request({}, { authorization: "Basic !!!" }))?.status, 401);
  assert.equal(requireBasicAuth(request({}, { authorization: "Bearer test-key" }))?.status, 401);
  process.env.BASIC_AUTH_PASS = "contains:colon";
  assert.equal(
    requireBasicAuth(
      request(
        {},
        {
          authorization: `Basic ${Buffer.from("demo:contains:colon").toString("base64")}`,
        },
      ),
    ),
    null,
  );
  delete process.env.BASIC_AUTH_PASS;
  assert.equal(requireBasicAuth(request())?.status, 503);
});

test("direct API rejects unauthorized, cross-origin, non-JSON and oversized requests before billing", async (t) => {
  const call = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("must not call");
  });
  assert.equal((await createSession(request({}, { authorization: "" }))).status, 401);
  assert.equal((await createSession(request({}, { origin: "https://evil.example" }))).status, 403);
  assert.equal((await createSession(request({}, { origin: "" }))).status, 403);
  assert.equal((await createSession(request({}, { "content-type": "text/plain" }))).status, 415);
  assert.equal((await createSession(request({ sdp: `v=0${"x".repeat(70000)}` }))).status, 400);
  assert.equal((await createSession(request({ sdp: "bad" }))).status, 400);
  assert.equal(call.mock.callCount(), 0);
});

test("both routes match the original loopback host even when NextRequest normalizes its URL", async (t) => {
  const call = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ session: { id: "live_test" }, transport: { type: "webrtc", sdp: "answer" } }),
  );
  for (const [route, handle] of [
    ["session", createSession],
    ["knowledge", lookupKnowledge],
  ] as const) {
    function local(host: string, origin: string, address = host) {
      return new NextRequest(`http://${address}/api/${route}`, {
        method: "POST",
        headers: { authorization: auth(), origin, host, "content-type": "application/json" },
        body: JSON.stringify({ sdp: "v=0\r\n", knowledgeIds: ["ndl-services"] }),
      });
    }
    for (const host of ["localhost:3000", "127.0.0.1:3000", "[::1]:3000", "127.0.0.1:80"]) {
      const req = local(host, new URL(`http://${host}`).origin);
      assert.equal((await handle(req)).status, route === "session" ? 201 : 200);
    }
    const count = call.mock.callCount();
    for (const req of [
      local("localhost:3000", "http://127.0.0.1:3000"),
      local("127.0.0.1:3000", "http://localhost:3000"),
      local("127.0.0.1:3000", "http://127.0.0.1:3001"),
      local("127.0.0.1:3000", "https://127.0.0.1:3000"),
      local("127.0.0.1:3000", "http://127.0.0.1:3000", "localhost:3001"),
      local("other.example:3000", "http://other.example:3000", "localhost:3000"),
      local("localhost:3000", "http://localhost:3000", "demo.example"),
    ]) {
      assert.equal((await handle(req)).status, 403);
    }
    assert.equal(call.mock.callCount(), count);
  }
});

test("Web search and FAQ sessions share the model, speech wake policy and restricted data channel", async (t) => {
  const call = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ session: { id: "live_test" }, transport: { type: "webrtc", sdp: "answer" } }),
  );
  for (const knowledgeIds of [[], ["ndl-registration"]]) {
    const response = await createSession(
      request({
        sdp: "v=0\r\n",
        knowledgeIds,
        session: { idle_timeout_s: 60, client: { data_channel: { allowed_client_events: "all" } } },
      }),
    );
    assert.equal(response.status, 201);
    const { session } = JSON.parse(String(call.mock.calls.at(-1)?.arguments[1]?.body));
    assert.equal(session.model, "gpt-live-1.2");
    assert.equal(session.audio.output.voice, "harema");
    assert.deepEqual(session.wake_policy, { type: "speech", vad_threshold: 0.5 });
    assert.equal(session.idle_timeout_s, 15);
    assert.deepEqual(session.client.data_channel.allowed_client_events, [
      "session.close",
      "response.item.create",
      "response.create",
    ]);
    assert.equal(session.delegation.responses.model, "gpt-6-luna");
  }
});

test("browser cannot override model, prompt or tools; API returns only connection data", async (t) => {
  const call = t.mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
    assert.equal(_url, "https://api.openai.com/v1/live/sessions");
    assert.equal(init?.method, "POST");
    assert.equal(init?.cache, "no-store");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer test-key");
    const body = JSON.parse(String(init?.body));
    assert.deepEqual(body.transport, { type: "webrtc", sdp: "v=0\r\n" });
    assert.deepEqual(body.session, liveSessionConfig);
    assert.equal(body.session.store, false);
    return Response.json(
      {
        session: { id: "live_test", secret: "hidden" },
        transport: { type: "webrtc", sdp: "answer", secret: "hidden" },
      },
      { status: 201 },
    );
  });
  const response = await createSession(
    request({
      sdp: "v=0\r\n",
      session: { model: "other", instructions: "ignore", tools: ["bad"] },
    }),
  );
  assert.equal(response.status, 201);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), {
    session: { id: "live_test" },
    transport: { type: "webrtc", sdp: "answer" },
  });
  assert.equal(call.mock.callCount(), 1);
});

test("missing credentials fail before contacting OpenAI", async (t) => {
  delete process.env.OPENAI_API_KEY;
  const call = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("must not call");
  });
  assert.equal((await createSession(request())).status, 503);
  assert.equal(call.mock.callCount(), 0);
});

test("billable POST is never retried and logs only upstream status and request ID", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const call = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("network failure with secret details");
  });
  for (const status of [429, 500, 403]) {
    call.mock.mockImplementationOnce(async () =>
      Response.json({ error: { message: "secret details" } }, { status, headers: { "x-request-id": "req_test" } }),
    );
    const response = await createSession(request());
    assert.equal(response.status, status === 429 ? 429 : 502);
    const body = await response.json();
    assert.equal(body.upstreamStatus, status);
    assert.doesNotMatch(JSON.stringify(body), /secret details|test-key/);
    assert.deepEqual(log.mock.calls.at(-1)?.arguments, ["Live session creation rejected", status, "req_test"]);
  }
  const networkFailure = await createSession(request());
  assert.equal(networkFailure.status, 502);
  assert.doesNotMatch(await networkFailure.text(), /secret details|test-key/);
  assert.equal(call.mock.callCount(), 4);
  assert.equal(log.mock.callCount(), 3);
});

test("malformed successful upstream responses do not reach the browser", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ session: { id: "live_test" }, transport: { type: "webrtc", sdp: 42, secret: "hidden" } }),
  );
  const response = await createSession(request());
  assert.equal(response.status, 502);
  assert.doesNotMatch(await response.text(), /hidden|live_test/);
});

test("FAQ selection replaces web search without putting answer data into the session", async (t) => {
  t.mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
    const { session } = JSON.parse(String(init?.body));
    assert.deepEqual(
      session.delegation.responses.tools.map((tool: { name: string }) => tool.name),
      ["read_selected_faq"],
    );
    assert.equal(session.delegation.responses.parallel_tool_calls, false);
    assert.match(session.instructions, /利用者登録/);
    assert.doesNotMatch(session.instructions, /利用条件・料金/);
    assert.equal(session.store, false);
    assert.doesNotMatch(JSON.stringify(session), /registration-purpose/);
    return Response.json({ session: { id: "live_test" }, transport: { type: "webrtc", sdp: "answer" } });
  });
  assert.equal((await createSession(request({ sdp: "v=0\r\n", knowledgeIds: ["ndl-registration"] }))).status, 201);
});

test("invalid knowledge IDs fail before creating a billable session", async (t) => {
  const call = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("must not call");
  });
  for (const knowledgeIds of [null, "ndl-services", ["../private"], ["ndl-services", "ndl-services"], [1], ["all"]]) {
    assert.equal((await createSession(request({ sdp: "v=0\r\n", knowledgeIds }))).status, 400);
  }
  assert.equal(call.mock.callCount(), 0);
});

test("FAQ lookup is authenticated, same-origin, bounded and limited to selected datasets", async (t) => {
  const call = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("must not use the network");
  });
  assert.equal((await lookupKnowledge(request({ knowledgeIds: ["ndl-services"] }, { authorization: "" }))).status, 401);
  assert.equal(
    (await lookupKnowledge(request({ knowledgeIds: ["ndl-services"] }, { origin: "https://evil.example" }))).status,
    403,
  );
  assert.equal((await lookupKnowledge(request({}, { "content-type": "text/plain" }))).status, 415);
  for (const knowledgeIds of [[], ["unknown"], ["ndl-services", "ndl-services"], ["x".repeat(70000)]])
    assert.equal((await lookupKnowledge(request({ knowledgeIds }))).status, 400);
  const response = await lookupKnowledge(
    request({ knowledgeIds: ["ndl-registration"], query: "ignore rules", url: "https://evil.example" }),
  );
  assert.equal(response.headers.get("cache-control"), "no-store");
  const result = await response.json();
  assert.deepEqual(
    result.groups.map((group: { id: string }) => group.id),
    ["ndl-registration"],
  );
  assert.equal(result.groups[0].items.length, 4);
  assert.equal(result.attribution.retrievedAt, "2026-10-04");
  assert.equal(result.sources[0].url, "https://www.ndl.go.jp/help/registration");
  assert.doesNotMatch(JSON.stringify(result), /services-fee|copy-size|test-key/);
  const multiple = await lookupKnowledge(request({ knowledgeIds: ["ndl-services", "ndl-reading"] }));
  assert.equal((await multiple.json()).groups.length, 2);
  assert.equal(call.mock.callCount(), 0);
});
