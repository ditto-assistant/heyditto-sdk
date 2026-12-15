import { test } from "node:test";
import assert from "node:assert/strict";
import { createFeedbackTool, audioPart, createRouter } from "@heyditto/sdk";

test("feedback belongs to the host app and model arguments never supply report text", () => {
  let opened = 0;
  const tool = createFeedbackTool("Studio", () => { opened++; });
  assert.equal(tool.definition.function.name, "open_feedback");
  assert.throws(() => tool.execute({ body: "private history" }));
  assert.equal(opened, 0);
  assert.match(tool.execute({}), /Nothing was sent/);
  assert.equal(opened, 1);
  assert.equal(tool.report("  Preserve swing  "), "Studio feedback\n\nPreserve swing");
  assert.throws(() => tool.report(" "));
  assert.throws(() => tool.report("x".repeat(2001)));
});

test("audio inputs distinguish supported formats from local-only attachments", () => {
  assert.equal(audioPart("audio/x-wav", "AQ==")?.input_audio.format, "wav");
  assert.equal(audioPart("audio/mpeg", "AQ==")?.input_audio.format, "mp3");
  assert.equal(audioPart("audio/vnd.wave", "AQ==")?.input_audio.format, "wav");
  assert.equal(audioPart("audio/webm", "AQ=="), undefined);
});

test("Router forwards audio, tools and cancellation to the fixed endpoint", async () => {
  const controller = new AbortController();
  const request = { model: "demo", messages: [{ role: "user", content: [audioPart("audio/wav", "AQ==")] }],
    tools: [createFeedbackTool("Demo", () => {}).definition] };
  const router = createRouter("fixture", async (url, init) => {
    assert.equal(url, "https://router.heyditto.ai/v1/chat/completions");
    assert.equal(init?.redirect, "error");
    assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer fixture");
    assert.deepEqual(JSON.parse(String(init?.body)), request);
    controller.abort();
    assert.equal(init?.signal?.aborted, true);
    return new Response("fixture");
  });
  assert.equal(await (await router.chat(request, controller.signal)).text(), "fixture");
  assert.throws(() => createRouter(" "));
});

test("reject invalid feedback calls and isolate separate hosts", () => {
  const tool = createFeedbackTool("Second", () => assert.fail("unexpected call"));
  for (const value of [null, [], "", false, 0]) assert.throws(() => tool.execute(value));
  assert.equal(tool.report("Fix latency"), "Second feedback\n\nFix latency");
});

test("send prevalidated bytes once and return error responses to the host", async () => {
  const body = '{ "model": "demo", "messages": [{"role":"user","content":"hello"}] }';
  const router = createRouter("fixture", async (_, init) => {
    assert.equal(init.body, body);
    assert.equal(init.credentials, "omit");
    return new Response(null, { status: 429 });
  });
  assert.equal((await router.postSerialized(body)).status, 429);
});

test("named parameterless tools and assistant calls without content", async () => {
  const request = {
    model: "fixture", tools: [{ type: "function", function: { name: "status" } }],
    tool_choice: { type: "function", function: { name: "status" } },
    messages: [{ role: "assistant", tool_calls: [{ id: "call", type: "function", function: { name: "status", arguments: "{}" } }] }],
  };
  const router = createRouter("fixture", async (_, init) => new Response(init.body));
  assert.deepEqual(await (await router.chat(request)).json(), request);
  const raw = '{ "messages": [{"content": [{"type":"text","text":"test","cache_control":{}}]}] }';
  assert.equal(await (await router.postSerialized(raw)).text(), raw);
});

test("CommonJS resolution on Node with require(esm)", { skip: !process.features.require_module }, async () => {
  const { createRequire } = await import("node:module");
  assert.equal(createRequire(import.meta.url)("@heyditto/sdk").createRouter, createRouter);
});
