import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createBittensorDiscord,
  bittensorWebhookPayloadSchema,
  DittoApiError,
  verifyDittoWebhook,
} from "@heyditto/sdk/bittensor";

const sampleMessage = {
  id: "1234567890",
  channel_id: "1118",
  content: "SN118 release v2.4 is live",
  timestamp: "2026-12-29T20:00:00Z",
  author: {
    id: "42",
    username: "const",
    display_name: "Const",
    roles: ["Subnet Owner"],
    bot: false,
  },
  mentions: [],
  attachments: [],
  mentioned_subnet: false,
};

const sampleWebhook = {
  id: "wh_1",
  url: "https://site.example/webhooks/bittensor",
  label: "SN118 Feed",
  netuids: [118],
  channel_ids: [],
  all_subnets: false,
  authors: [],
  owners_only: true,
  keywords: ["release"],
  enabled: true,
  failure_count: 0,
  last_delivered_at: null,
  last_failed_at: null,
  last_error: "",
  disabled_reason: "",
  created_at: "2026-12-29T21:00:00Z",
  updated_at: "2026-12-29T21:00:00Z",
};

test("Bittensor Discord reads, channel listing, and search match router wire contract", async () => {
  const calls = [];
  const bt = createBittensorDiscord("ditto_inf_test", {
    transport: async (url, init) => {
      calls.push({ url, init });
      assert.equal(init.headers.Authorization, "Bearer ditto_inf_test");
      assert.equal(init.redirect, "error");
      assert.equal(init.credentials, "omit");
      if (url.includes("/channels")) {
        return Response.json({
          channels: [{ id: "1118", name: "sn118", topic: "Ditto", category: "subnet", netuid: 118, subnet_name: "Ditto" }],
          cached: true,
        });
      }
      if (url.includes("/messages")) {
        return Response.json({
          netuid: 118,
          channel_id: "1118",
          subnet_name: "Ditto",
          messages: [{ ...sampleMessage, future_field: "ignored" }],
          threads: null,
          cached: true,
        });
      }
      if (url.includes("/search")) {
        return Response.json({
          channels_scanned: 2,
          hits: [{ channel_id: "1118", channel_name: "sn118", netuid: 118, message: sampleMessage }],
        });
      }
      return Response.json({}, { status: 404 });
    },
  });

  const ch = await bt.listChannels({ query: "118", netuid: 118, category: "subnet", limit: 10 });
  assert.equal(ch.channels.length, 1);
  assert.equal(ch.channels[0].id, "1118");
  assert.equal(ch.cached, true);
  assert.equal(
    calls[0].url,
    "https://router.heyditto.ai/v1/bittensor/discord/channels?query=118&netuid=118&category=subnet&limit=10",
  );

  const msgs = await bt.readMessages({
    netuid: 118,
    authors: ["const", "alice"],
    ownersOnly: true,
    query: "release",
    limit: 25,
    before: "9999",
  });
  assert.equal(msgs.messages.length, 1);
  assert.deepEqual(msgs.threads, []);
  const msgUrl = new URL(calls[1].url);
  assert.equal(msgUrl.pathname, "/v1/bittensor/discord/messages");
  assert.equal(msgUrl.searchParams.get("netuid"), "118");
  assert.deepEqual(msgUrl.searchParams.getAll("authors"), ["const", "alice"]);
  assert.equal(msgUrl.searchParams.get("owners_only"), "true");
  assert.equal(msgUrl.searchParams.get("before"), "9999");

  const found = await bt.search({
    query: "release",
    netuids: [118, 64],
    ownersOnly: true,
    sinceHours: 24,
    limit: 15,
  });
  assert.equal(found.channels_scanned, 2);
  assert.equal(found.hits[0].message.id, "1234567890");
  assert.equal(calls[2].init.method, "POST");
  assert.deepEqual(JSON.parse(calls[2].init.body), {
    query: "release",
    netuids: [118, 64],
    owners_only: true,
    since_hours: 24,
    limit: 15,
  });
});

test("Bittensor Discord webhooks CRUD + test enforce HTTPS and target validation", async () => {
  const calls = [];
  const bt = createBittensorDiscord("ditto_inf_test", {
    transport: async (url, init) => {
      calls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : undefined });
      if (init.method === "POST" && url.endsWith("/webhooks")) {
        return Response.json({ ...sampleWebhook, secret: "whsec_abcdef1234567890" }, { status: 201 });
      }
      if (init.method === "GET" && url.endsWith("/webhooks")) {
        return Response.json({ webhooks: [sampleWebhook] });
      }
      if (init.method === "GET" && url.endsWith("/webhooks/wh_1")) {
        return Response.json(sampleWebhook);
      }
      if (init.method === "PATCH" && url.endsWith("/webhooks/wh_1")) {
        return Response.json({ ...sampleWebhook, enabled: false, label: "Paused" });
      }
      if (init.method === "POST" && url.endsWith("/webhooks/wh_1/test")) {
        return Response.json({ event_id: "evt_1", webhook_id: "wh_1", ok: true, http_status: 200, duration_ms: 85, error: "" });
      }
      if (init.method === "DELETE" && url.endsWith("/webhooks/wh_1")) {
        return Response.json({ id: "wh_1", deleted: true });
      }
      return Response.json({}, { status: 404 });
    },
  });

  const created = await bt.webhooks.create({
    url: "https://site.example/webhooks/bittensor",
    name: "SN118 Feed",
    netuids: [118],
    ownersOnly: true,
    keywords: ["release"],
  });
  assert.equal(created.secret, "whsec_abcdef1234567890");
  assert.deepEqual(calls[0].body, {
    url: "https://site.example/webhooks/bittensor",
    label: "SN118 Feed",
    netuids: [118],
    owners_only: true,
    keywords: ["release"],
  });

  const listed = await bt.webhooks.list();
  assert.equal(listed.webhooks.length, 1);
  assert.equal("secret" in listed.webhooks[0], false);

  const got = await bt.webhooks.get("wh_1");
  assert.equal(got.id, "wh_1");

  const updated = await bt.webhooks.update("wh_1", { name: "Paused", enabled: false });
  assert.equal(updated.enabled, false);
  assert.deepEqual(calls[3].body, { label: "Paused", enabled: false });

  const tested = await bt.webhooks.test("wh_1");
  assert.equal(tested.ok, true);
  assert.equal(tested.http_status, 200);

  const deleted = await bt.webhooks.delete("wh_1");
  assert.deepEqual(deleted, { id: "wh_1", deleted: true });
});

test("Bittensor Discord rejects invalid inputs, path traversal, and API errors without leaking bodies", async () => {
  let requests = 0;
  const bt = createBittensorDiscord("ditto_inf_test", {
    transport: async () => {
      requests++;
      return Response.json(
        { error: { code: "rate_limited", message: "internal secret details" } },
        { status: 429, headers: { "x-request-id": "req_42" } },
      );
    },
  });

  await assert.rejects(bt.readMessages({}), { name: "ZodError" });
  await assert.rejects(bt.readMessages({ netuid: 70000 }), { name: "ZodError" });
  await assert.rejects(bt.search({ query: "   " }), { name: "ZodError" });
  await assert.rejects(
    bt.webhooks.create({ url: "http://insecure.example/hook", netuids: [118] }),
    { name: "ZodError" },
  );
  await assert.rejects(
    bt.webhooks.create({ url: "https://user:pass@site.example/hook", netuids: [118] }),
    { name: "ZodError" },
  );
  await assert.rejects(
    bt.webhooks.create({ url: "https://site.example/hook" }),
    { name: "ZodError" },
  );
  await assert.rejects(bt.webhooks.update("wh_1", {}), { name: "ZodError" });
  await assert.rejects(bt.webhooks.delete("../other"), /Invalid webhook id/);
  assert.equal(requests, 0);

  await assert.rejects(
    bt.listChannels(),
    e =>
      e instanceof DittoApiError &&
      e.status === 429 &&
      e.code === "rate_limited" &&
      e.requestId === "req_42" &&
      !e.message.includes("internal secret details"),
  );
  assert.equal(requests, 1);

  assert.throws(() => createBittensorDiscord(" "), /API key/);
  assert.throws(() => createBittensorDiscord("key", { baseUrl: "http://evil.example" }), /https/);
});

test("bittensorWebhookPayloadSchema parses batch and test envelopes and exports verifyDittoWebhook", () => {
  assert.equal(typeof verifyDittoWebhook, "function");
  const batch = bittensorWebhookPayloadSchema.parse({
    event_id: "evt_1",
    event: "bittensor.discord.message.batch",
    timestamp: 1767042000,
    webhook_id: "wh_1",
    data: { channel_id: "1118", channel_name: "sn118", netuid: 118, messages: [sampleMessage], has_gap: false },
  });
  assert.equal(batch.event, "bittensor.discord.message.batch");
  assert.equal(batch.data.messages.length, 1);

  const ping = bittensorWebhookPayloadSchema.parse({
    event_id: "evt_2",
    event: "bittensor.discord.test",
    timestamp: 1767042001,
    webhook_id: "wh_1",
    data: { message: "Ditto Bittensor Discord webhook connectivity test" },
  });
  assert.equal(ping.event, "bittensor.discord.test");
});
