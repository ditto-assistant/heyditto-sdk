import { test } from "node:test";
import assert from "node:assert/strict";
import { createDreams, DreamsError } from "@heyditto/sdk/dreams";
import { createRouter, audioPart } from "@heyditto/sdk";

const meta = {
  request_id: "abc", embedding_model: "ditto-embed-1",
  privacy: { zero_data_retention: true, router: "fixture", embeddings: "fixture" },
  usage: { credits: 1 },
};
const vector = Array(768).fill(0.1);
const query = { request_id: "abc", texts: ["muted brass"] };
const embedded = { ...meta, dimensions: 768, embeddings: [vector] };
const candidate = { candidate_id: "c", name: "brass", item_ids: ["clip"] };
const prior = { id: "p", name: "horn" };
const collision = { candidate, priors: [prior] };
const fact = { candidate_id: "f", item_id: "clip", topic: "hobby", entity: "artist", value: "drums" };
const conflict = { candidate: fact, priors: [] };

test("Dreams requests use authenticated Router paths and preserve the request ID", async () => {
  const calls = [];
  const responses = [embedded, {
    ...meta, dimensions: 768,
    memories: [{ item_id: "clip", title: "brass", summary: "short", embedding: vector }],
    subjects: [{ ...candidate, description: "horns", embedding: vector }],
    facts: [{ ...fact, extra: "future field" }], facts_enabled: true, failed: [],
    match_plan: { subjects: {metric: "cosine", top_k: 3, min_score: 0.75}, facts: {match_on: ["topic","entity"]} },
  }, {
    ...meta, refined: 1, deferred: 1, operations: [
      { op: "link", subject_id: "p", item_id: "clip" },
      { op: "update_subject", id: "p", name: "horn", description: "brass", embedding: vector },
      { op: "append_context", id: "p", candidate_id: "c", context: "more" },
      { op: "create_fact", candidate_id: "f" },
      { op: "end_fact", candidate_id: "f", id: "old" },
      { op: "keep_fact", candidate_id: "f", id: "other" },
    ],
  }];
  const client = createDreams("fixture", async (url, init) => {
    assert.equal(init.headers.Authorization, "Bearer fixture");
    assert.equal(init.redirect, "error");
    assert.equal(init.credentials, "omit");
    assert.equal(init.method, "POST");
    assert.equal(JSON.parse(init.body).request_id, "abc");
    calls.push(url);
    return Response.json(responses.shift());
  });
  assert.deepEqual(await client.embed(query), embedded);
  const data = await client.extract({ request_id: "abc", items: [{ id: "clip", input: "brass" }] });
  assert.deepEqual(data.facts, [fact]);
  assert.equal(data.memories[0].embedding.length, 768);
  const result = await client.refine({ request_id: "abc", subject_collisions: [collision], fact_conflicts: [conflict] });
  assert.equal(result.operations.length, 6);
  assert.deepEqual(calls, ["embed","extract","refine"].map(m => "https://router.heyditto.ai/v1/dreams/" + m));
});

test("omitted request IDs are generated per call and correlate replies and errors", async () => {
  const sent = [];
  const client = createDreams("fixture", async (url, init) => {
    const { request_id } = JSON.parse(init.body);
    sent.push(request_id);
    if (url.endsWith("/embed")) return Response.json({ ...embedded, request_id });
    if (url.endsWith("/refine")) return Response.json({ ...meta, request_id, refined: 0, deferred: 0, operations: [] });
    return Response.json({}, { status: 503 });
  });
  const input = { texts: ["muted brass"] };
  assert.equal((await client.embed(input)).request_id, sent[0]);
  assert.equal((await client.embed(input)).request_id, sent[1]);
  assert.equal((await client.refine({ subject_collisions: [collision] })).request_id, sent[2]);
  await assert.rejects(client.extract({ items: [{ id: "clip", input: "brass" }] }),
    e => e instanceof DreamsError && e.requestId === sent[3]);
  assert.equal(new Set(sent).size, 4);
  for (const id of sent) assert.match(id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(input, { texts: ["muted brass"] });
  await assert.rejects(client.embed({ ...input, request_id: " " }), { name: "ZodError" });
  assert.equal(sent.length, 4);
});

test("invalid inputs are rejected before the transport sees any content", async () => {
  let requests = 0;
  const client = createDreams("fixture", async () => { requests++; throw new Error(); });
  for (const bad of [[], [""], ["水".repeat(2731)], Array(65).fill("x")])
    await assert.rejects(client.embed({ ...query, texts: bad }));
  const item = { id: "id", input: "ok" };
  for (const items of [[], [item,item], [{id: "1"}], [{...item,output:"x".repeat(32767)}]])
    await assert.rejects(client.extract({ request_id: "abc", items }));
  for (const data of [{}, {subject_collisions:[{candidate,priors:[]}]},
    {fact_conflicts:[{candidate:fact,priors:[{id:"1",topic:"home",entity:"artist",value:"x"}]}]}])
    await assert.rejects(client.refine({ request_id: "abc", ...data }));
  assert.equal(requests, 0);
});

test("response validation checks shape, dimensions, counts and correlation", async () => {
  for (const patch of [{ request_id: "wrong" }, { dimensions: 12 }, { embeddings: [[1]] }, { embeddings: [] }, {usage: null}]) {
    const api = createDreams("fixture", async () => Response.json({ ...embedded, ...patch }));
    await assert.rejects(api.embed(query), DreamsError);
  }
  const api = createDreams("fixture", async () => Response.json({ ...meta, refined: 0, deferred: 0, operations:[{op:"unexpected"}] }));
  await assert.rejects(api.refine({request_id:"abc", subject_collisions:[collision]}), DreamsError);
});

test("honor cancellation and surface errors without echoing response bodies", async () => {
  const controller = new AbortController();
  const api = createDreams("fixture", async (_, init) => {
    controller.abort();
    assert.ok(init.signal.aborted);
    return Response.json({ error: { code: "rate_limited", message: "secret" } }, { status: 429 });
  });
  await assert.rejects(api.embed(query, controller.signal), e => e.status === 429 && e.code === "rate_limited" && !e.message.includes("secret"));
});

test("audio and typed chat inputs reject malformed data", () => {
  assert.throws(() => audioPart("audio/wav","!bad"));
  const client = createRouter("fixture", () => assert.fail());
  assert.throws(() => client.chat({}), { name: "ZodError" });
  assert.throws(() => client.postSerialized(null), TypeError);
});

test("oversized replies retain their request identity and status", async () => {
  const api = createDreams("fixture", async () => new Response(new Uint8Array(16 * 1024 * 1024 + 1), {status: 502}));
  await assert.rejects(api.embed(query), e => e instanceof DreamsError &&
    e.requestId === "abc" && e.status === 502 && e.code === "response_too_large");
});
