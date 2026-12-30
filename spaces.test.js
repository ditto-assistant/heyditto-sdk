import { test } from "node:test";
import assert from "node:assert/strict";
import { createPublicSpaces, DittoApiError } from "@heyditto/sdk/spaces";

const sampleSpace = {
  slug: "bittensor",
  handle: "bittensor",
  kg_id: "kg_bt_1",
  name: "Bittensor Hub",
  description: "Continuously indexed public Bittensor Discord & subnet knowledge.",
  is_public: true,
  stats: { memory_count: 1420, subject_count: 128, agent_count: 64 },
  agents: [
    { id: "agent_sn118", name: "SN118 Ditto Agent", description: "Tracks SN118", embed_id: "emb_sn118" },
  ],
  tags: ["bittensor", "subnets"],
  updated_at: "2026-12-29T20:00:00Z",
};

const sampleMemory = {
  id: "mem_1",
  title: "SN118 Incentive Update",
  summary: "Updated emission weights for SN118 validators.",
  subject_ids: ["sub_118"],
  score: 0.94,
  created_at: "2026-12-29T19:00:00Z",
};

const sampleSubject = {
  id: "sub_118",
  name: "Subnet 118 (Ditto)",
  description: "Memory & agent infrastructure subnet.",
  memory_count: 88,
};

test("createPublicSpaces supports anonymous reads and rejects webhooks without a Router key", async () => {
  const calls = [];
  const spaces = createPublicSpaces({
    transport: async (url, init) => {
      calls.push({ url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined });
      assert.equal(init.headers.Authorization, undefined);
      assert.equal(init.credentials, "omit");
      assert.equal(init.redirect, "error");
      if (url.endsWith("/spaces/public?limit=20")) {
        return Response.json({ spaces: [sampleSpace], next_cursor: "cur_2" });
      }
      if (url.endsWith("/spaces/public/bittensor")) {
        return Response.json(sampleSpace);
      }
      if (url.endsWith("/spaces/public/bittensor/search")) {
        return Response.json({ slug: "bittensor", memories: [sampleMemory], subjects: [sampleSubject] });
      }
      if (url.includes("/spaces/public/bittensor/memories")) {
        return Response.json({ slug: "bittensor", memories: [sampleMemory], next_cursor: "m_2" });
      }
      if (url.includes("/spaces/public/bittensor/subjects")) {
        return Response.json({ slug: "bittensor", subjects: [sampleSubject] });
      }
      return Response.json({}, { status: 404 });
    },
  });

  const directory = await spaces.list({ limit: 20 });
  assert.equal(directory.spaces.length, 1);
  assert.equal(directory.next_cursor, "cur_2");

  const detail = await spaces.get("bittensor");
  assert.equal(detail.slug, "bittensor");
  assert.equal(detail.agents[0].embed_id, "emb_sn118");

  const hits = await spaces.search("bittensor", {
    query: "SN118 emission weights",
    limit: 10,
    subject: "Subnet 118",
    includeSubjects: true,
  });
  assert.equal(hits.memories[0].id, "mem_1");
  assert.equal(hits.subjects[0].id, "sub_118");
  assert.deepEqual(calls[2].body, {
    query: "SN118 emission weights",
    limit: 10,
    subject: "Subnet 118",
    include_subjects: true,
  });

  const memories = await spaces.listMemories("bittensor", { limit: 25, cursor: "m_1" });
  assert.equal(memories.next_cursor, "m_2");
  assert.equal(calls[3].url, "https://router.heyditto.ai/v1/spaces/public/bittensor/memories?limit=25&cursor=m_1");

  const subjects = await spaces.listSubjects("bittensor", { limit: 50, query: "118" });
  assert.equal(subjects.subjects[0].name, "Subnet 118 (Ditto)");
  assert.equal(calls[4].url, "https://router.heyditto.ai/v1/spaces/public/bittensor/subjects?limit=50&query=118");

  const beforeCalls = calls.length;
  await assert.rejects(
    spaces.webhooks.create("bittensor", { url: "https://site.example/space-hook" }),
    e => e instanceof DittoApiError && e.status === 401 && e.code === "api_key_required",
  );
  await assert.rejects(
    spaces.webhooks.list("bittensor"),
    e => e instanceof DittoApiError && e.status === 401 && e.code === "api_key_required",
  );
  await assert.rejects(
    spaces.webhooks.delete("bittensor", "swh_1"),
    e => e instanceof DittoApiError && e.status === 401 && e.code === "api_key_required",
  );
  assert.equal(calls.length, beforeCalls);
});

test("createPublicSpaces with Router key manages space webhooks and rejects path traversal", async () => {
  const calls = [];
  const hook = {
    id: "swh_1",
    slug: "bittensor",
    url: "https://site.example/space-hook",
    label: "Digest updates",
    events: ["space.memory.published"],
    enabled: true,
  };
  const spaces = createPublicSpaces("ditto_inf_spaces", {
    transport: async (url, init) => {
      calls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : undefined });
      assert.equal(init.headers.Authorization, "Bearer ditto_inf_spaces");
      if (init.method === "POST" && url.endsWith("/webhooks")) {
        return Response.json({ ...hook, secret: "whsec_space_123" }, { status: 201 });
      }
      if (init.method === "GET" && url.endsWith("/webhooks")) {
        return Response.json({ webhooks: [hook] });
      }
      if (init.method === "PATCH" && url.endsWith("/webhooks/swh_1")) {
        return Response.json({ ...hook, enabled: false });
      }
      if (init.method === "POST" && url.endsWith("/webhooks/swh_1/test")) {
        return Response.json({ event_id: "evt_s", webhook_id: "swh_1", ok: true, http_status: 200, duration_ms: 55 });
      }
      if (init.method === "DELETE" && url.endsWith("/webhooks/swh_1")) {
        return Response.json({ id: "swh_1", deleted: true });
      }
      return Response.json({}, { status: 404 });
    },
  });

  const created = await spaces.webhooks.create("bittensor", {
    url: "https://site.example/space-hook",
    name: "Digest updates",
    filters: { subjects: ["Subnet 118"], events: ["space.memory.published"] },
  });
  assert.equal(created.secret, "whsec_space_123");
  assert.deepEqual(calls[0].body, {
    url: "https://site.example/space-hook",
    label: "Digest updates",
    events: ["space.memory.published"],
    filters: { subjects: ["Subnet 118"], events: ["space.memory.published"] },
  });

  assert.equal((await spaces.webhooks.list("bittensor")).webhooks.length, 1);
  assert.equal((await spaces.webhooks.update("bittensor", "swh_1", { enabled: false })).enabled, false);
  assert.equal((await spaces.webhooks.test("bittensor", "swh_1")).ok, true);
  assert.deepEqual(await spaces.webhooks.delete("bittensor", "swh_1"), { id: "swh_1", deleted: true });

  await assert.rejects(spaces.get("../private"), /Invalid space slug/);
  await assert.rejects(spaces.webhooks.delete("bittensor", "../x"), /Invalid webhook id/);
});

test("createPublicSpaces accepts undefined key with options and CommonJS subpath exports work", async () => {
  let calledUrl = "";
  const spaces = createPublicSpaces(undefined, {
    baseUrl: "http://localhost:8080/v1",
    transport: async (url, init) => {
      calledUrl = url;
      assert.equal(init.headers.Authorization, undefined);
      return Response.json({ spaces: [] });
    },
  });
  assert.deepEqual((await spaces.list()).spaces, []);
  assert.equal(calledUrl, "http://localhost:8080/v1/spaces/public");

  if (process.features.require_module) {
    const { createRequire } = await import("node:module");
    const req = createRequire(import.meta.url);
    assert.equal(typeof req("@heyditto/sdk/bittensor").createBittensorDiscord, "function");
    assert.equal(typeof req("@heyditto/sdk/bittensor").verifyDittoWebhook, "function");
    assert.equal(typeof req("@heyditto/sdk/agents").createAgents, "function");
    assert.equal(typeof req("@heyditto/sdk/agents").createAgentEmbed, "function");
    assert.equal(typeof req("@heyditto/sdk/spaces").createPublicSpaces, "function");
  }
});
