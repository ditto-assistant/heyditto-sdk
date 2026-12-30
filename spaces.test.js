import { test } from "node:test";
import assert from "node:assert/strict";
import { createPublicSpaces, DittoApiError } from "@heyditto/sdk/spaces";

const sampleSummary = {
  slug: "omniaura/bittensor",
  kg_id: "kg_bt_1",
  name: "Bittensor Hub",
  description: "Continuously indexed public Bittensor Discord & subnet knowledge.",
  owner_handle: "omniaura",
  memory_count: 1420,
  subject_count: 128,
  agent_count: 64,
  tags: ["bittensor", "subnets"],
  updated_at: "2026-12-30T08:00:00Z",
};

const sampleDetail = {
  ...sampleSummary,
  agents: [
    { id: "agent_sn118", name: "SN118 Ditto Agent", description: "Tracks SN118", embed_id: "emb_sn118" },
  ],
};

const sampleMemory = {
  id: "mem_1",
  title: "SN118 Incentive Update",
  description: "Updated emission weights for SN118 validators.",
  prompt: "Summarize SN118 weight change",
  response: "Emission weights updated.",
  memory_kind: "digest",
  subjects: ["Subnet 118"],
  created_at: "2026-12-30T07:00:00Z",
  updated_at: "2026-12-30T07:30:00Z",
};

const sampleSubject = {
  id: "sub_118",
  name: "Subnet 118 (Ditto)",
  description: "Memory & agent infrastructure subnet.",
  type: "topic",
  is_key_subject: true,
  memory_count: 88,
  updated_at: "2026-12-30T07:30:00Z",
};

test("createPublicSpaces supports anonymous reads, org/slug handles, and rejects webhooks without a Router key", async () => {
  const calls = [];
  const spaces = createPublicSpaces({
    transport: async (url, init) => {
      calls.push({ url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined });
      assert.equal(init.headers.Authorization, undefined);
      assert.equal(init.credentials, "omit");
      assert.equal(init.redirect, "error");
      if (url.endsWith("/spaces/public?query=tao&limit=20&offset=10")) {
        return Response.json({ spaces: [sampleSummary], total: 42, limit: 20, offset: 10, has_more: true });
      }
      if (url.endsWith("/spaces/public/omniaura%2Fbittensor")) {
        return Response.json(sampleDetail);
      }
      if (url.endsWith("/spaces/public/omniaura%2Fbittensor/search")) {
        return Response.json({
          space: sampleSummary,
          query: "SN118 emission weights",
          mode: "hybrid",
          hits: [{ ...sampleMemory, score: 0.94 }],
          subjects: [sampleSubject],
        });
      }
      if (url.includes("/spaces/public/bittensor/memories")) {
        return Response.json({
          space: sampleSummary,
          memories: [sampleMemory],
          next_before: "2026-12-30T06:59:59Z",
          has_more: true,
        });
      }
      if (url.includes("/spaces/public/bittensor/subjects")) {
        return Response.json({
          space: sampleSummary,
          subjects: [sampleSubject],
          total: 128,
          has_more: true,
        });
      }
      return Response.json({}, { status: 404 });
    },
  });

  const directory = await spaces.list({ query: "tao", limit: 20, offset: 10 });
  assert.equal(directory.spaces.length, 1);
  assert.equal(directory.total, 42);
  assert.equal(directory.has_more, true);

  const detail = await spaces.get("omniaura/bittensor");
  assert.equal(detail.slug, "omniaura/bittensor");
  assert.equal(detail.memory_count, 1420);
  assert.equal(detail.agents[0].embed_id, "emb_sn118");

  const searchRes = await spaces.search("omniaura/bittensor", {
    query: "SN118 emission weights",
    limit: 10,
    includeSubjects: true,
  });
  assert.equal(searchRes.mode, "hybrid");
  assert.equal(searchRes.space.slug, "omniaura/bittensor");
  assert.equal(searchRes.hits[0].id, "mem_1");
  assert.equal(searchRes.hits[0].score, 0.94);
  assert.equal(searchRes.subjects[0].is_key_subject, true);
  assert.deepEqual(calls[2].body, {
    query: "SN118 emission weights",
    limit: 10,
    include_subjects: true,
  });

  const memories = await spaces.listMemories("bittensor", {
    limit: 25,
    before: "2026-12-30T07:00:00Z",
    subject: "Subnet 118",
    query: "emission",
  });
  assert.equal(memories.next_before, "2026-12-30T06:59:59Z");
  assert.equal(memories.has_more, true);
  assert.equal(
    calls[3].url,
    "https://router.heyditto.ai/v1/spaces/public/bittensor/memories?limit=25&before=2026-12-30T07%3A00%3A00Z&subject=Subnet+118&query=emission",
  );

  const subjects = await spaces.listSubjects("bittensor", { limit: 50, offset: 5, keyOnly: true, query: "118" });
  assert.equal(subjects.subjects[0].name, "Subnet 118 (Ditto)");
  assert.equal(subjects.total, 128);
  assert.equal(
    calls[4].url,
    "https://router.heyditto.ai/v1/spaces/public/bittensor/subjects?limit=50&offset=5&key_only=true&query=118",
  );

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

test("createPublicSpaces with Router key manages space webhooks and rejects invalid slugs", async () => {
  const calls = [];
  const hook = {
    id: "swh_1",
    space_slug: "omniaura/bittensor",
    kg_id: "kg_bt_1",
    url: "https://site.example/space-hook",
    label: "Digest updates",
    events: ["space.memory.published"],
    enabled: true,
    failure_count: 0,
    created_at: "2026-12-30T08:00:00Z",
    updated_at: "2026-12-30T08:00:00Z",
  };
  const spaces = createPublicSpaces("ditto_inf_spaces", {
    transport: async (url, init) => {
      calls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : undefined });
      assert.equal(init.headers.Authorization, "Bearer ditto_inf_spaces");
      if (init.method === "POST" && url.endsWith("/omniaura%2Fbittensor/webhooks")) {
        return Response.json({ ...hook, secret: "whsec_space_123" }, { status: 201 });
      }
      if (init.method === "GET" && url.endsWith("/omniaura%2Fbittensor/webhooks")) {
        return Response.json({ webhooks: [hook] });
      }
      if (init.method === "GET" && url.endsWith("/omniaura%2Fbittensor/webhooks/swh_1")) {
        return Response.json(hook);
      }
      if (init.method === "PATCH" && url.endsWith("/omniaura%2Fbittensor/webhooks/swh_1")) {
        return Response.json({ ...hook, enabled: false });
      }
      if (init.method === "POST" && url.endsWith("/omniaura%2Fbittensor/webhooks/swh_1/test")) {
        return Response.json({ delivered: true, http_status: 200, duration_ms: 55, event_id: "evt_s" });
      }
      if (init.method === "DELETE" && url.endsWith("/omniaura%2Fbittensor/webhooks/swh_1")) {
        return Response.json({ id: "swh_1", deleted: true });
      }
      return Response.json({}, { status: 404 });
    },
  });

  const created = await spaces.webhooks.create("omniaura/bittensor", {
    url: "https://site.example/space-hook",
    name: "Digest updates",
    events: ["space.memory.published"],
  });
  assert.equal(created.secret, "whsec_space_123");
  assert.equal(created.space_slug, "omniaura/bittensor");
  assert.deepEqual(calls[0].body, {
    url: "https://site.example/space-hook",
    label: "Digest updates",
    events: ["space.memory.published"],
  });

  assert.equal((await spaces.webhooks.list("omniaura/bittensor")).webhooks.length, 1);
  assert.equal((await spaces.webhooks.get("omniaura/bittensor", "swh_1")).id, "swh_1");
  assert.equal((await spaces.webhooks.update("omniaura/bittensor", "swh_1", { enabled: false })).enabled, false);
  const tested = await spaces.webhooks.test("omniaura/bittensor", "swh_1");
  assert.equal(tested.delivered, true);
  assert.equal(tested.event_id, "evt_s");
  assert.deepEqual(await spaces.webhooks.delete("omniaura/bittensor", "swh_1"), { id: "swh_1", deleted: true });

  await assert.rejects(spaces.get("../private"), /Invalid space slug/);
  await assert.rejects(spaces.get("omniaura/.."), /Invalid space slug/);
  await assert.rejects(spaces.get("a/b/c"), /Invalid space slug/);
  await assert.rejects(spaces.get("/bittensor"), /Invalid space slug/);
  await assert.rejects(spaces.get("omniaura/"), /Invalid space slug/);
  await assert.rejects(spaces.webhooks.delete("bittensor", "../x"), /Invalid webhook id/);
});

test("createPublicSpaces accepts undefined key with options and CommonJS subpath exports work", async () => {
  let calledUrl = "";
  const spaces = createPublicSpaces(undefined, {
    baseUrl: "http://localhost:8080/v1",
    transport: async (url, init) => {
      calledUrl = url;
      assert.equal(init.headers.Authorization, undefined);
      return Response.json({ spaces: [], total: 0, limit: 20, offset: 0, has_more: false });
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
