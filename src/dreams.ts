import { z } from "zod";
import { connect, type Transport } from "./transport.js";

const encoder = new TextEncoder();
const bytes = (limit: number) => z.string().refine(s => encoder.encode(s).length <= limit, "UTF-8 byte limit exceeded");
const nonblank = (limit: number) => bytes(limit).refine(s => !!s.trim(), "Required");
const id = nonblank(128);
const count = z.int().nonnegative();
const description = bytes(2048);
const name = nonblank(512);
const vector = z.array(z.number()).length(768);
const topic = z.enum(["name","home","employer","occupation","birthday","pronouns","language","diet","relationship_status","preference","health","hobby"]);
const factFields = { topic, entity: bytes(512), value: bytes(512) };
const fact = z.strictObject({
  ...factFields, candidate_id: id, item_id: id, statement: z.string().optional(), ended: z.boolean().optional(),
});
const item = z.strictObject({
  id, input: z.string().optional(), output: z.string().optional(),
  occurred_at: z.string().optional(), source: z.string().optional(),
}).refine(it => {
  const text = (it.input ?? "") + (it.output ?? "");
  return !!text.trim() && encoder.encode(text).length <= 32768;
}, "Expected 1–32768 bytes of input and output combined");

const requestId = id.default(() => crypto.randomUUID());
const scope = { request_id: requestId, space: z.string().optional() };
export const extractRequest = z.strictObject({
  ...scope, items: z.array(item).min(1).max(20), facts: z.boolean().optional(),
  known_fact_keys: z.array(z.strictObject({ ...factFields, value: bytes(512).optional() })).max(60).optional(),
}).refine(r => new Set(r.items.map(it => it.id)).size === r.items.length, "Duplicate item id");

const subject = { name, description: description.optional() };
const collision = z.strictObject({
  candidate: z.strictObject({ ...subject, candidate_id: id, item_ids: z.array(id).max(20).optional() }),
  priors: z.array(z.strictObject({
    ...subject, id, pending_context: z.array(description).max(20).optional(), score: z.number().optional(),
  })).min(1).max(5),
});
const conflict = z.strictObject({
  candidate: fact, priors: z.array(z.strictObject({ ...factFields, id })).max(5),
}).refine(c => c.priors.every(p => p.topic === c.candidate.topic &&
  p.entity.trim().toLowerCase() === c.candidate.entity.trim().toLowerCase()), "Prior fact has a different topic or entity");

export const refineRequest = z.strictObject({
  ...scope, mode: z.enum(["now","deferred"]).optional(),
  subject_collisions: z.array(collision).max(50).optional(),
  fact_conflicts: z.array(conflict).max(100).optional(),
}).refine(r => !!(r.subject_collisions?.length || r.fact_conflicts?.length), "Expected collisions or conflicts");
export const embedRequest = z.strictObject({ request_id: requestId, texts: z.array(nonblank(8192)).min(1).max(64) });

const metadata = {
  request_id: id, embedding_model: z.string().min(1),
  privacy: z.object({ zero_data_retention: z.boolean(), router: z.string(), embeddings: z.string() }),
  usage: z.object({ credits: count, items: count.optional(), collisions: count.optional(),
    conflicts: count.optional(), uncertain: z.boolean().optional() }),
};
export const embedResponse = z.object({ ...metadata, dimensions: z.literal(768), embeddings: z.array(vector).max(64) });
export const extractResponse = z.object({
  ...metadata, dimensions: z.literal(768),
  memories: z.array(z.object({ item_id: id, title: z.string(), summary: z.string(), embedding: vector })),
  subjects: z.array(z.object({ candidate_id: id, item_ids: z.array(id), name, description, type: z.string().optional(), embedding: vector })),
  facts: z.array(z.object(fact.shape)), facts_enabled: z.boolean(),
  failed: z.array(z.object({item_id: id, code: z.string()})).optional(),
  match_plan: z.object({
    subjects: z.object({ metric: z.string(), top_k: count, min_score: z.number() }),
    facts: z.object({ match_on: z.array(z.string()) }),
  }),
});
const operation = z.discriminatedUnion("op", [
  z.object({ op: z.literal("update_subject"), id, name, description, embedding: vector, absorbs: z.array(id).optional() }),
  z.object({ op: z.literal("append_context"), id, candidate_id: id, context: z.string() }),
  z.object({ op: z.literal("link"), subject_id: id, item_id: id }),
  z.object({ op: z.literal("end_fact"), id, candidate_id: id }),
  z.object({ op: z.literal("keep_fact"), id, candidate_id: id }),
  z.object({ op: z.literal("create_fact"), candidate_id: id }),
]);
export const refineResponse = z.object({ ...metadata, operations: z.array(operation), refined: count, deferred: count });

export type ExtractRequest = z.input<typeof extractRequest>;
export type ExtractResponse = z.output<typeof extractResponse>;
export type RefineRequest = z.input<typeof refineRequest>;
export type RefineResponse = z.output<typeof refineResponse>;
export type EmbedRequest = z.input<typeof embedRequest>;
export type EmbedResponse = z.output<typeof embedResponse>;
export type DreamOperation = z.output<typeof operation>;

export class DreamsError extends Error {
  constructor(readonly status: number, readonly code: string, readonly requestId: string) {
    super("Dreams request failed (" + status + ", " + code + ")");
    this.name = "DreamsError";
  }
}

async function readJson(response: Response, requestId: string): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const decoder = new TextDecoder();
  let remaining = 16 * 1024 * 1024;
  let text = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      remaining -= chunk.value.byteLength;
      if (remaining < 0) {
        void reader.cancel().catch(() => {});
        throw new DreamsError(response.status, "response_too_large", requestId);
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally { reader.releaseLock(); }
  try { return JSON.parse(text + decoder.decode()); } catch { return undefined; }
}

const failure = z.object({ error: z.object({ code: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/) }) });

export function createDreams(key: string, transport: Transport = fetch) {
  const post = connect(key, transport);
  async function call<T extends { request_id: string }>(
    method: "extract" | "refine" | "embed", request: { request_id: string }, schema: z.ZodType<T>, signal?: AbortSignal,
  ): Promise<T> {
    const response = await post("/dreams/" + method, JSON.stringify(request), 120_000, signal);
    const json = await readJson(response, request.request_id);
    const fail = (code: string) => new DreamsError(response.status, code, request.request_id);
    if (!response.ok) throw fail(failure.safeParse(json).data?.error.code ?? "http_error");
    const result = schema.safeParse(json);
    if (!result.success || result.data.request_id !== request.request_id) throw fail("invalid_response");
    return result.data;
  }
  return {
    async extract(input: ExtractRequest, signal?: AbortSignal): Promise<ExtractResponse> {
      return call("extract", extractRequest.parse(input), extractResponse, signal);
    },
    async refine(input: RefineRequest, signal?: AbortSignal): Promise<RefineResponse> {
      return call("refine", refineRequest.parse(input), refineResponse, signal);
    },
    async embed(input: EmbedRequest, signal?: AbortSignal): Promise<EmbedResponse> {
      const request = embedRequest.parse(input);
      const result = await call("embed", request, embedResponse, signal);
      if (result.embeddings.length !== request.texts.length) throw new DreamsError(200, "invalid_embedding_count", request.request_id);
      return result;
    },
  };
}
