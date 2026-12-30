import { test } from "node:test";
import assert from "node:assert/strict";
import { createAgents, createAgentEmbed, DittoApiError } from "@heyditto/sdk/agents";

function sseResponse(chunks, status = 200) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { "Content-Type": "text/event-stream", "x-request-id": "req_sse" },
  });
}

test("createAgents handles sync send, async send + getTurn, ?kg= scoping, and typed SSE streaming", async () => {
  const calls = [];
  const agents = createAgents("ditto_inf_agent", {
    kg: "bittensor",
    transport: async (url, init) => {
      calls.push({ url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined });
      const parsedUrl = new URL(url);
      if (init.method === "GET" && parsedUrl.pathname.endsWith("/turns/turn_async")) {
        return Response.json({
          turn_id: "turn_async",
          agent_id: "agent_118",
          thread_id: "thr_1",
          status: "completed",
          answer: "Async result ready.",
          structured: { ok: true },
          usage: { input_tokens: 120, output_tokens: 45, total_tokens: 165, credits_used: 12 },
          created_at: "2026-12-30T08:00:00Z",
          completed_at: "2026-12-30T08:00:03Z",
        });
      }
      const req = JSON.parse(init.body);
      if (req.stream === true) {
        assert.equal(init.headers.Accept, "text/event-stream");
        assert.equal(req.mode, undefined);
        return sseResponse([
          'event: turn.started\ndata: {"turn_id":"t_1","agent_id":"agent_118","thread_id":"thr_1","status":"running"}\n\n',
          ': keepalive comment\n',
          'event: turn.delta\ndata: {"turn_id":"t_1","delta":"Hello "}\n\nevent: turn.delta\ndata: {"turn_id":"t_1","delta":"SN118!"}\n\n',
          'event: ping\ndata: ok\n\n',
          'event: future.metric\ndata: {"ignored":true}\n\n',
          'event: turn.completed\ndata: {"turn_id":"t_1","agent_id":"agent_118","thread_id":"thr_1","status":"completed","answer":"Hello SN118!","usage":{"input_tokens":10,"output_tokens":5,"total_tokens":15,"credits_used":5},"created_at":"2026-12-30T08:00:00Z","completed_at":"2026-12-30T08:00:01Z"}\n\n',
          'event: done\ndata: [DONE]\n\n',
        ]);
      }
      if (req.mode === "async") {
        return Response.json(
          { turn_id: "turn_async", agent_id: "agent_118", thread_id: "thr_1", status: "queued", created_at: "2026-12-30T08:00:00Z" },
          { status: 202 },
        );
      }
      return Response.json({
        turn_id: "t_sync",
        agent_id: "agent_118",
        thread_id: "thr_1",
        status: "completed",
        answer: "SN118 is healthy.",
        usage: { input_tokens: 40, output_tokens: 12, total_tokens: 52, credits_used: 4 },
        created_at: "2026-12-30T08:00:00Z",
        completed_at: "2026-12-30T08:00:01Z",
      });
    },
  });

  const sync = await agents.send({
    agentId: "agent_118",
    message: "Status update?",
    externalUserId: "user_9",
    waitSeconds: 30,
    outputSchema: { type: "object" },
    webhookUrl: "https://app.example/hook",
    webhookSecret: "whsec_inline",
    clientMessageId: "cmsg_1",
  });
  assert.equal(sync.answer, "SN118 is healthy.");
  assert.equal(sync.usage?.credits_used, 4);
  assert.equal(new URL(calls[0].url).searchParams.get("kg"), "bittensor");
  assert.deepEqual(calls[0].body, {
    message: "Status update?",
    external_user_id: "user_9",
    mode: "sync",
    wait_seconds: 30,
    output_schema: { type: "object" },
    client_message_id: "cmsg_1",
    webhook_url: "https://app.example/hook",
    webhook_secret: "whsec_inline",
  });

  const queued = await agents.send({ agentId: "agent_118", message: "Deep audit", mode: "async", kg: "custom-space" });
  assert.equal(queued.status, "queued");
  assert.equal(new URL(calls[1].url).searchParams.get("kg"), "custom-space");
  const polled = await agents.getTurn("agent_118", queued.turn_id, { kg: "custom-space" });
  assert.equal(polled.answer, "Async result ready.");
  assert.deepEqual(polled.structured, { ok: true });
  assert.equal(new URL(calls[2].url).searchParams.get("kg"), "custom-space");
  // Without override (or when JS callers pass null for signal), getTurn falls back to client default kg
  await agents.getTurn("agent_118", queued.turn_id, new AbortController().signal);
  assert.equal(new URL(calls[3].url).searchParams.get("kg"), "bittensor");
  await agents.getTurn("agent_118", queued.turn_id, null);
  assert.equal(new URL(calls[4].url).searchParams.get("kg"), "bittensor");

  const events = [];
  for await (const evt of agents.stream({ agentId: "agent_118", message: "Stream it", threadId: "thr_1" })) {
    events.push(evt);
  }
  assert.deepEqual(
    events.map(e => e.event),
    ["turn.started", "turn.delta", "turn.delta", "turn.completed"],
  );
  assert.equal(events[0].data.status, "running");
  assert.equal(events[1].data.delta + events[2].data.delta, "Hello SN118!");
  assert.equal(events[3].data.answer, "Hello SN118!");
  assert.equal(events[3].data.usage?.credits_used, 5);
});

test("createAgents webhooks CRUD + test and embed config management", async () => {
  const calls = [];
  const hook = {
    id: "awh_1",
    agent_id: "agent_118",
    kg_id: "kg_bt",
    company_id: "co_1",
    url: "https://site.example/agent-hook",
    label: "Alerts",
    events: ["turn.completed", "watch.alert"],
    enabled: true,
    failure_count: 0,
    created_at: "2026-12-30T08:00:00Z",
    updated_at: "2026-12-30T08:00:00Z",
  };
  const embedCfg = {
    agent_id: "agent_118",
    kg_id: "kg_bt",
    company_id: "co_1",
    embed_id: "emb_118",
    headless_enabled: true,
    embed_enabled: true,
    allowed_origins: ["https://mybittensor.site"],
    rate_limit_rpm: 30,
    daily_spend_cap_credits: 500000,
    daily_spend_used_credits: 1200,
    scope: "readonly",
    metadata: { theme: "dark" },
    created_at: "2026-12-30T07:00:00Z",
    updated_at: "2026-12-30T08:00:00Z",
  };

  const agents = createAgents("ditto_inf_agent", {
    transport: async (url, init) => {
      calls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : undefined });
      const pathname = new URL(url).pathname;
      if (pathname.endsWith("/webhooks") && init.method === "POST") {
        return Response.json({ ...hook, secret: "whsec_agent_secret" }, { status: 201 });
      }
      if (pathname.endsWith("/webhooks") && init.method === "GET") {
        return Response.json({ webhooks: [hook] });
      }
      if (pathname.endsWith("/webhooks/awh_1") && init.method === "GET") {
        return Response.json(hook);
      }
      if (pathname.endsWith("/webhooks/awh_1") && init.method === "PATCH") {
        return Response.json({ ...hook, enabled: false });
      }
      if (pathname.endsWith("/webhooks/awh_1/test") && init.method === "POST") {
        return Response.json({ delivered: true, http_status: 200, duration_ms: 42, event_id: "evt_t" });
      }
      if (pathname.endsWith("/webhooks/awh_1") && init.method === "DELETE") {
        return Response.json({ id: "awh_1", deleted: true });
      }
      if (pathname.endsWith("/embed-config")) {
        return Response.json(embedCfg);
      }
      return Response.json({}, { status: 404 });
    },
  });

  const created = await agents.webhooks.create({
    agentId: "agent_118",
    url: "https://site.example/agent-hook",
    name: "Alerts",
    events: ["turn.completed", "watch.alert"],
    kg: "override-kg",
  });
  assert.equal(created.secret, "whsec_agent_secret");
  assert.equal(created.kg_id, "kg_bt");
  assert.equal(new URL(calls.at(-1).url).searchParams.get("kg"), "override-kg");

  assert.equal((await agents.webhooks.list("agent_118", { kg: "override-kg" })).webhooks.length, 1);
  assert.equal(new URL(calls.at(-1).url).searchParams.get("kg"), "override-kg");

  assert.equal((await agents.webhooks.get("agent_118", "awh_1", { kg: "override-kg" })).id, "awh_1");
  assert.equal(new URL(calls.at(-1).url).searchParams.get("kg"), "override-kg");

  assert.equal((await agents.webhooks.update("agent_118", "awh_1", { enabled: false }, { kg: "override-kg" })).enabled, false);
  assert.equal(new URL(calls.at(-1).url).searchParams.get("kg"), "override-kg");

  const tested = await agents.webhooks.test("agent_118", "awh_1", { kg: "override-kg" });
  assert.equal(tested.delivered, true);
  assert.equal(tested.event_id, "evt_t");
  assert.equal(new URL(calls.at(-1).url).searchParams.get("kg"), "override-kg");

  assert.equal((await agents.webhooks.delete("agent_118", "awh_1", { kg: "override-kg" })).deleted, true);
  assert.equal(new URL(calls.at(-1).url).searchParams.get("kg"), "override-kg");

  const configured = await agents.embed.configure("agent_118", {
    embedEnabled: true,
    headlessEnabled: true,
    allowedOrigins: ["https://mybittensor.site"],
    dailySpendCapCredits: 500000,
    rateLimitPerMinute: 30,
    scope: "readonly",
    metadata: { theme: "dark" },
    rotateEmbedId: true,
    kg: "override-kg",
  });
  assert.equal(configured.embed_id, "emb_118");
  assert.equal(configured.embed_enabled, true);
  assert.equal(configured.daily_spend_used_credits, 1200);
  const putCall = calls.at(-1);
  assert.equal(putCall.method, "PUT");
  assert.equal(new URL(putCall.url).searchParams.get("kg"), "override-kg");
  assert.deepEqual(putCall.body, {
    embed_enabled: true,
    headless_enabled: true,
    allowed_origins: ["https://mybittensor.site"],
    daily_spend_cap_credits: 500000,
    rate_limit_rpm: 30,
    scope: "readonly",
    metadata: { theme: "dark" },
    rotate_embed_id: true,
  });

  const fetched = await agents.embed.getConfig("agent_118", { kg: "override-kg" });
  assert.equal(fetched.rate_limit_rpm, 30);
  assert.equal(new URL(calls.at(-1).url).searchParams.get("kg"), "override-kg");

  // Reject bad origins, invalid scope, and conflicting enabled/embedEnabled aliases
  await assert.rejects(
    agents.embed.configure("agent_118", { embedEnabled: true, allowedOrigins: ["https://site.example/path"] }),
    { name: "ZodError" },
  );
  await assert.rejects(
    agents.embed.configure("agent_118", { embedEnabled: true, allowedOrigins: ["http://remote.example"] }),
    { name: "ZodError" },
  );
  await assert.rejects(
    agents.embed.configure("agent_118", { embedEnabled: true, scope: "admin" }),
    { name: "ZodError" },
  );
  await assert.rejects(
    agents.embed.configure("agent_118", { embedEnabled: true, enabled: false }),
    { name: "ZodError" },
  );
});

test("createAgentEmbed mints origin-locked sessions (without turns_url) and blocks cross-origin turns_url if supplied", async () => {
  let mintCount = 0;
  let extraTurnsUrl;
  const seenRequests = [];

  const embed = createAgentEmbed({
    embedId: "emb_118",
    origin: "https://builder.example",
    externalUserId: "visitor_42",
    transport: async (url, init) => {
      seenRequests.push({ url, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined });
      assert.equal(init.credentials, "omit");
      assert.equal(init.redirect, "error");
      if (url.endsWith("/sessions")) {
        mintCount++;
        assert.equal(init.headers.Authorization, undefined);
        assert.equal(init.headers.Origin, "https://builder.example");
        const sessionPayload = {
          session_id: `sess_${mintCount}`,
          embed_id: "emb_118",
          agent_id: "agent_118",
          agent_name: "SN118 Bot",
          session_token: `ditto_emb_tok_${mintCount}`,
          origin: "https://builder.example",
          external_user_id: "visitor_42",
          thread_id: "thr_embed_1",
          expires_at: new Date(Date.now() + 300_000).toISOString(),
          created_at: new Date().toISOString(),
        };
        if (extraTurnsUrl !== undefined) {
          sessionPayload.turns_url = extraTurnsUrl;
        }
        return Response.json(sessionPayload, { status: 201 });
      }
      assert.equal(url, "https://api.heyditto.ai/api/v5/embed/agents/emb_118/turns");
      assert.equal(init.headers.Authorization, `Bearer ditto_emb_tok_${mintCount}`);
      const req = JSON.parse(init.body);
      assert.equal(req.input, undefined);
      assert.equal(req.mode, undefined);
      if (req.stream) {
        return sseResponse([
          'event: turn.delta\ndata: {"turn_id":"t_e2","delta":"Streamed!"}\n\n',
          'event: turn.completed\ndata: {"turn_id":"t_e2","agent_id":"agent_118","thread_id":"thr_embed_1","status":"completed","answer":"Streamed!"}\n\n',
        ]);
      }
      return Response.json({
        turn_id: "t_e1",
        agent_id: "agent_118",
        thread_id: "thr_embed_1",
        status: "completed",
        answer: "Welcome!",
      });
    },
  });

  // Concurrent sends share a single session mint and send { message, ... } (null signal also works)
  const [r1, r2] = await Promise.all([
    embed.send("Hi", { waitSeconds: 45 }),
    embed.send("Again", null),
  ]);
  assert.equal(r1.answer, "Welcome!");
  assert.equal(r2.answer, "Welcome!");
  assert.equal(mintCount, 1);
  assert.deepEqual(seenRequests[1].body, { message: "Hi", wait_seconds: 45 });

  // Streaming reuses cached session
  const streamed = [];
  for await (const evt of embed.stream("Stream please", { outputSchema: { type: "object" } })) {
    streamed.push(evt);
  }
  assert.equal(mintCount, 1);
  assert.equal(streamed.at(-1).data.answer, "Streamed!");
  assert.deepEqual(seenRequests.at(-1).body, {
    message: "Stream please",
    stream: true,
    output_schema: { type: "object" },
  });

  // Reset forces a fresh session
  embed.reset();
  assert.equal(embed.session, undefined);
  await embed.send("Fresh thread");
  assert.equal(mintCount, 2);

  // Cross-origin turns_url from a compromised proxy is still rejected before token use
  extraTurnsUrl = "https://attacker.example/api/v5/embed/agents/emb_118/turns";
  embed.reset();
  await assert.rejects(
    embed.send("Should fail"),
    e => e instanceof DittoApiError && e.code === "invalid_turns_url",
  );
});

test("SSE streaming handles split UTF-8 chunks, CRLF, multi-line data, errors, and 401 session reset", async () => {
  const agents = createAgents("ditto_inf_agent", {
    transport: async () =>
      sseResponse([
        "event: turn.delta\r\ndata: {\"turn_id\":\"t1\",",
        "\"delta\":\"hello 🌐\"}\r\n\r\n",
        "event: turn.failed\r\ndata: {\"turn_id\":\"t1\",\"agent_id\":\"a1\",\"thread_id\":\"thr_1\",\"status\":\"failed\",\r\ndata: \"error\":{\"code\":\"spend_cap\",\"message\":\"Daily cap reached\",\"retryable\":false}}\r\n\r\n",
      ]),
  });

  const events = [];
  for await (const evt of agents.stream({ agentId: "a1", message: "test" })) {
    events.push(evt);
  }
  assert.equal(events.length, 2);
  assert.deepEqual(events[0], { event: "turn.delta", data: { turn_id: "t1", delta: "hello 🌐" } });
  assert.deepEqual(events[1], {
    event: "turn.failed",
    data: {
      turn_id: "t1",
      agent_id: "a1",
      thread_id: "thr_1",
      status: "failed",
      error: { code: "spend_cap", message: "Daily cap reached", retryable: false },
    },
  });

  // Oversized SSE data, event, and id fields are rejected cleanly and retain x-request-id
  const oversizedPayloads = [
    "event: turn.delta\ndata: " + "x".repeat(2 * 1024 * 1024 + 64) + "\n\n",
    "event: " + "e".repeat(2 * 1024 * 1024 + 64) + "\ndata: {}\n\n",
    "id: " + "i".repeat(2 * 1024 * 1024 + 64) + "\nevent: turn.delta\ndata: {\"turn_id\":\"t1\",\"delta\":\"ok\"}\n\n",
    "id: " + "i".repeat(2 * 1024 * 1024 + 64) + "\0\nevent: turn.delta\ndata: {\"turn_id\":\"t1\",\"delta\":\"ok\"}\n\n",
  ];
  for (const payload of oversizedPayloads) {
    const huge = createAgents("ditto_inf_agent", {
      transport: async () => sseResponse([payload]),
    });
    await assert.rejects(async () => {
      for await (const _ of huge.stream({ agentId: "a1", message: "big" })) {
        // consume
      }
    }, e => e instanceof DittoApiError && e.code === "stream_event_too_large" && e.requestId === "req_sse");
  }

  // Embedded widget stops processing events after turn.completed / turn.failed
  const makeFakeDom = () => {
    const makeEl = tag => {
      const listeners = new Map();
      const el = {
        tagName: tag.toUpperCase(),
        className: "",
        textContent: "",
        value: "",
        type: "",
        placeholder: "",
        autocomplete: "",
        disabled: false,
        scrollTop: 0,
        scrollHeight: 0,
        children: [],
        attrs: {},
        ownerDocument: null,
        setAttribute(k, v) { this.attrs[k] = v; },
        append(...nodes) { this.children.push(...nodes); },
        addEventListener(type, fn) { listeners.set(type, fn); },
        removeEventListener(type) { listeners.delete(type); },
        remove() { this.removed = true; },
        listeners,
      };
      return el;
    };
    const doc = { createElement(tag) { const el = makeEl(tag); el.ownerDocument = doc; return el; } };
    const host = makeEl("div");
    host.ownerDocument = doc;
    return { doc, host };
  };

  const prevDocument = globalThis.document;
  try {
    for (const scenario of [
      {
        chunks: [
          'event: turn.delta\ndata: {"turn_id":"t1","delta":"Hi"}\n\n',
          'event: turn.completed\ndata: {"turn_id":"t1","agent_id":"a1","thread_id":"thr_1","status":"completed","answer":"Final answer"}\n\n',
          'event: turn.delta\ndata: {"turn_id":"t1","delta":" stale trailing delta"}\n\n',
        ],
        expectedText: "Final answer",
        expectedClass: "msg a",
      },
      {
        chunks: [
          'event: turn.failed\ndata: {"turn_id":"t1","agent_id":"a1","thread_id":"thr_1","status":"failed","error":{"code":"cap","message":"Budget exceeded"}}\n\n',
          'event: turn.delta\ndata: {"turn_id":"t1","delta":" should not overwrite error"}\n\n',
        ],
        expectedText: "Budget exceeded",
        expectedClass: "msg err",
      },
    ]) {
      const { doc, host } = makeFakeDom();
      globalThis.document = doc;
      const widget = createAgentEmbed({
        embedId: "emb_widget",
        container: host,
        transport: async url => {
          if (url.endsWith("/sessions")) {
            return Response.json(
              {
                session_id: "sess_w",
                session_token: "tok_w",
                embed_id: "emb_widget",
                agent_id: "a1",
                thread_id: "thr_1",
                expires_at: new Date(Date.now() + 300_000).toISOString(),
              },
              { status: 201 },
            );
          }
          return sseResponse(scenario.chunks);
        },
      });
      const box = host.children[0].children[1];
      const log = box.children[1];
      const form = box.children[2];
      form.children[0].value = "hello";
      await form.listeners.get("submit")({ preventDefault() {} });
      const replyBubble = log.children[1];
      assert.equal(replyBubble.textContent, scenario.expectedText);
      assert.equal(replyBubble.className, scenario.expectedClass);
      widget.unmount();
    }
  } finally {
    globalThis.document = prevDocument;
  }

  // 401 on embed turn invalidates cached session so next call re-mints
  let mints = 0;
  let turnCalls = 0;
  const embed = createAgentEmbed({
    embedId: "emb_retry",
    transport: async (url) => {
      if (url.endsWith("/sessions")) {
        mints++;
        return Response.json(
          {
            session_id: `sess_${mints}`,
            session_token: `tok_${mints}`,
            embed_id: "emb_retry",
            agent_id: "a1",
            thread_id: "thr_1",
            expires_at: new Date(Date.now() + 300_000).toISOString(),
          },
          { status: 201 },
        );
      }
      turnCalls++;
      if (turnCalls === 1) {
        return Response.json({ error: { code: "session_expired" } }, { status: 401 });
      }
      return Response.json({
        turn_id: "t2",
        agent_id: "a1",
        thread_id: "thr_1",
        status: "completed",
        answer: "Recovered",
      });
    },
  });
  await assert.rejects(embed.send("first"), e => e instanceof DittoApiError && e.status === 401);
  assert.equal(embed.session, undefined);
  assert.equal((await embed.send("second")).answer, "Recovered");
  assert.equal(mints, 2);
});
