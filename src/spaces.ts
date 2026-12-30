import { z } from "zod";
import {
  createHttpClient,
  DittoApiError,
  encodePathSegment,
  type ClientOptions,
} from "./http.js";
export { DittoApiError, type ClientOptions } from "./http.js";
export {
  verifyDittoWebhook,
  DittoWebhookVerificationError,
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_TIMESTAMP_HEADER,
  WEBHOOK_EVENT_ID_HEADER,
  WEBHOOK_EVENT_HEADER,
  type HeaderMap,
  type VerifyDittoWebhookOptions,
  type VerifiedDittoWebhook,
  type WebhookVerificationErrorCode,
} from "./webhook.js";

const nonblank = (max: number) => z.string().trim().min(1).max(max);
const httpsWebhookUrl = z
  .url({ protocol: /^https$/ })
  .max(2000)
  .refine(raw => {
    const url = new URL(raw);
    return !url.username && !url.password && !raw.includes("\\");
  }, "Webhook URL must be an https:// URL without embedded credentials");

const stringList = z.array(z.string()).nullish().transform(v => v ?? []);

/**
 * Validates and encodes a public space slug (`bittensor`, `omniaura/bittensor`, or `kg_id`).
 * Rejects path traversal, empty segments, and more than one slash.
 */
function encodeSpaceSlug(slug: string): string {
  if (typeof slug !== "string" || !slug.length) {
    throw new Error("Invalid space slug");
  }
  const parts = slug.split("/");
  if (parts.length > 2) {
    throw new Error("Invalid space slug");
  }
  return parts.map(part => encodePathSegment(part, "space slug")).join("%2F");
}

export const publicSpaceAgentSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  description: z.string().optional(),
  embed_id: z.string().optional(),
});
export type PublicSpaceAgent = z.output<typeof publicSpaceAgentSchema>;

export const publicSpaceSummarySchema = z.object({
  slug: z.string().min(1),
  kg_id: z.string().optional(),
  name: z.string(),
  description: z.string().optional(),
  owner_handle: z.string().optional(),
  memory_count: z.number().int().nonnegative().optional(),
  subject_count: z.number().int().nonnegative().optional(),
  agent_count: z.number().int().nonnegative().optional(),
  tags: stringList,
  updated_at: z.string().optional(),
});
export type PublicSpaceSummary = z.output<typeof publicSpaceSummarySchema>;

export const publicSpaceDetailSchema = publicSpaceSummarySchema.extend({
  agents: z.array(publicSpaceAgentSchema).nullish().transform(v => v ?? []),
});
export type PublicSpaceDetail = z.output<typeof publicSpaceDetailSchema>;

export const publicSpaceMemorySchema = z.object({
  id: z.string().min(1),
  title: z.string().optional(),
  description: z.string().optional(),
  prompt: z.string().optional(),
  response: z.string().optional(),
  memory_kind: z.string().optional(),
  subjects: stringList,
  created_at: z.string().optional(),
  updated_at: z.string().optional(),
});
export type PublicSpaceMemory = z.output<typeof publicSpaceMemorySchema>;

export const publicSpaceMemoryHitSchema = publicSpaceMemorySchema.extend({
  score: z.number(),
});
export type PublicSpaceMemoryHit = z.output<typeof publicSpaceMemoryHitSchema>;

export const publicSpaceSubjectSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  description: z.string().optional(),
  type: z.string().optional(),
  is_key_subject: z.boolean().optional(),
  memory_count: z.number().int().nonnegative().optional(),
  updated_at: z.string().optional(),
});
export type PublicSpaceSubject = z.output<typeof publicSpaceSubjectSchema>;

export const listPublicSpacesRequest = z.strictObject({
  query: z.string().trim().max(256).optional(),
  limit: z.int().min(1).max(100).optional(),
  offset: z.int().min(0).optional(),
});
export type ListPublicSpacesInput = z.input<typeof listPublicSpacesRequest>;

export const listPublicSpacesResponse = z.object({
  spaces: z.array(publicSpaceSummarySchema).nullish().transform(v => v ?? []),
  total: z.number().int().nonnegative().optional(),
  limit: z.number().int().nonnegative().optional(),
  offset: z.number().int().nonnegative().optional(),
  has_more: z.boolean().optional(),
});
export type ListPublicSpacesResponse = z.output<typeof listPublicSpacesResponse>;

export const searchPublicSpaceRequest = z.strictObject({
  query: nonblank(1024),
  limit: z.int().min(1).max(100).optional(),
  includeSubjects: z.boolean().optional(),
});
export type SearchPublicSpaceInput = z.input<typeof searchPublicSpaceRequest>;

export const searchPublicSpaceResponse = z.object({
  space: publicSpaceSummarySchema,
  query: z.string(),
  mode: z.enum(["hybrid", "lexical"]).optional(),
  hits: z.array(publicSpaceMemoryHitSchema).nullish().transform(v => v ?? []),
  subjects: z.array(publicSpaceSubjectSchema).nullish().transform(v => v ?? []),
});
export type SearchPublicSpaceResponse = z.output<typeof searchPublicSpaceResponse>;

export const listPublicSpaceMemoriesRequest = z.strictObject({
  limit: z.int().min(1).max(100).optional(),
  before: nonblank(256).optional(),
  subject: nonblank(256).optional(),
  query: z.string().trim().max(256).optional(),
});
export type ListPublicSpaceMemoriesInput = z.input<typeof listPublicSpaceMemoriesRequest>;

export const listPublicSpaceMemoriesResponse = z.object({
  space: publicSpaceSummarySchema,
  memories: z.array(publicSpaceMemorySchema).nullish().transform(v => v ?? []),
  next_before: z.string().nullish(),
  has_more: z.boolean().optional(),
});
export type ListPublicSpaceMemoriesResponse = z.output<typeof listPublicSpaceMemoriesResponse>;

export const listPublicSpaceSubjectsRequest = z.strictObject({
  limit: z.int().min(1).max(200).optional(),
  offset: z.int().min(0).optional(),
  keyOnly: z.boolean().optional(),
  query: z.string().trim().max(256).optional(),
});
export type ListPublicSpaceSubjectsInput = z.input<typeof listPublicSpaceSubjectsRequest>;

export const listPublicSpaceSubjectsResponse = z.object({
  space: publicSpaceSummarySchema,
  subjects: z.array(publicSpaceSubjectSchema).nullish().transform(v => v ?? []),
  total: z.number().int().nonnegative().optional(),
  has_more: z.boolean().optional(),
});
export type ListPublicSpaceSubjectsResponse = z.output<typeof listPublicSpaceSubjectsResponse>;

export const spaceWebhookEventSchema = z.enum([
  "space.memory.published",
  "space.digest.published",
]);
export type SpaceWebhookEvent = z.output<typeof spaceWebhookEventSchema>;

export const createSpaceWebhookRequest = z.strictObject({
  url: httpsWebhookUrl,
  name: nonblank(128).optional(),
  label: nonblank(128).optional(),
  events: z.array(spaceWebhookEventSchema).min(1).max(8).optional(),
});
export type CreateSpaceWebhookInput = z.input<typeof createSpaceWebhookRequest>;

export const updateSpaceWebhookRequest = z
  .strictObject({
    url: httpsWebhookUrl.optional(),
    name: nonblank(128).optional(),
    label: nonblank(128).optional(),
    events: z.array(spaceWebhookEventSchema).min(1).max(8).optional(),
    enabled: z.boolean().optional(),
  })
  .refine(
    r => Object.values(r).some(v => v !== undefined),
    "Provide at least one field to update",
  );
export type UpdateSpaceWebhookInput = z.input<typeof updateSpaceWebhookRequest>;

export const spaceWebhookSchema = z.object({
  id: z.string().min(1),
  space_slug: z.string().optional(),
  kg_id: z.string().optional(),
  url: z.string().min(1),
  label: z.string().optional(),
  events: stringList,
  enabled: z.boolean(),
  failure_count: z.number().int().nonnegative().optional(),
  last_delivered_at: z.string().nullish(),
  last_failed_at: z.string().nullish(),
  last_error: z.string().optional(),
  disabled_reason: z.string().optional(),
  created_at: z.string().optional(),
  updated_at: z.string().optional(),
});
export type SpaceWebhook = z.output<typeof spaceWebhookSchema>;

export const spaceWebhookCreatedSchema = spaceWebhookSchema.extend({
  secret: z.string().min(1),
});
export type SpaceWebhookCreated = z.output<typeof spaceWebhookCreatedSchema>;

export const listSpaceWebhooksResponse = z.object({
  webhooks: z.array(spaceWebhookSchema).nullish().transform(v => v ?? []),
});
export type ListSpaceWebhooksResponse = z.output<typeof listSpaceWebhooksResponse>;

export const deleteSpaceWebhookResponse = z.object({
  id: z.string().min(1),
  deleted: z.boolean(),
});
export type DeleteSpaceWebhookResponse = z.output<typeof deleteSpaceWebhookResponse>;

export const testSpaceWebhookResponse = z.object({
  delivered: z.boolean(),
  http_status: z.number().int().nonnegative().optional(),
  duration_ms: z.number().int().nonnegative().optional(),
  event_id: z.string().min(1),
  error: z.string().optional(),
});
export type TestSpaceWebhookResponse = z.output<typeof testSpaceWebhookResponse>;

/**
 * Creates a typed client for Ditto Public Spaces ("Ditto Hub") read, search,
 * and outbound webhook APIs (`router.heyditto.ai/v1/spaces/public/*`).
 *
 * Anonymous reads (`list`, `get`, `search`, `listMemories`, `listSubjects`) work without
 * a Router key; pass a Router key for higher rate limits and `webhooks.*` management.
 */
export function createPublicSpaces(
  routerKeyOrOpts?: string | ClientOptions,
  maybeOpts?: ClientOptions,
) {
  const routerKey = typeof routerKeyOrOpts === "string" ? routerKeyOrOpts : undefined;
  const opts =
    typeof routerKeyOrOpts === "string" || routerKeyOrOpts === undefined
      ? maybeOpts
      : routerKeyOrOpts;
  const http = createHttpClient(routerKey, opts);

  function requireAuth(): void {
    if (!http.hasAuth) {
      throw new DittoApiError(401, "api_key_required");
    }
  }

  return {
    async list(
      input: ListPublicSpacesInput = {},
      signal?: AbortSignal,
    ): Promise<ListPublicSpacesResponse> {
      const parsed = listPublicSpacesRequest.parse(input);
      const query = new URLSearchParams();
      if (parsed.query) query.set("query", parsed.query);
      if (parsed.limit !== undefined) query.set("limit", String(parsed.limit));
      if (parsed.offset !== undefined) query.set("offset", String(parsed.offset));
      return http.json(
        { method: "GET", path: "/spaces/public", query, signal },
        listPublicSpacesResponse,
      );
    },

    async get(slug: string, signal?: AbortSignal): Promise<PublicSpaceDetail> {
      const seg = encodeSpaceSlug(slug);
      return http.json(
        { method: "GET", path: `/spaces/public/${seg}`, signal },
        publicSpaceDetailSchema,
      );
    },

    async search(
      slug: string,
      input: SearchPublicSpaceInput,
      signal?: AbortSignal,
    ): Promise<SearchPublicSpaceResponse> {
      const seg = encodeSpaceSlug(slug);
      const parsed = searchPublicSpaceRequest.parse(input);
      const body: Record<string, unknown> = { query: parsed.query };
      if (parsed.limit !== undefined) body.limit = parsed.limit;
      if (parsed.includeSubjects !== undefined) body.include_subjects = parsed.includeSubjects;
      return http.json(
        { method: "POST", path: `/spaces/public/${seg}/search`, body, signal },
        searchPublicSpaceResponse,
      );
    },

    async listMemories(
      slug: string,
      input: ListPublicSpaceMemoriesInput = {},
      signal?: AbortSignal,
    ): Promise<ListPublicSpaceMemoriesResponse> {
      const seg = encodeSpaceSlug(slug);
      const parsed = listPublicSpaceMemoriesRequest.parse(input);
      const query = new URLSearchParams();
      if (parsed.limit !== undefined) query.set("limit", String(parsed.limit));
      if (parsed.before) query.set("before", parsed.before);
      if (parsed.subject) query.set("subject", parsed.subject);
      if (parsed.query) query.set("query", parsed.query);
      return http.json(
        { method: "GET", path: `/spaces/public/${seg}/memories`, query, signal },
        listPublicSpaceMemoriesResponse,
      );
    },

    async listSubjects(
      slug: string,
      input: ListPublicSpaceSubjectsInput = {},
      signal?: AbortSignal,
    ): Promise<ListPublicSpaceSubjectsResponse> {
      const seg = encodeSpaceSlug(slug);
      const parsed = listPublicSpaceSubjectsRequest.parse(input);
      const query = new URLSearchParams();
      if (parsed.limit !== undefined) query.set("limit", String(parsed.limit));
      if (parsed.offset !== undefined) query.set("offset", String(parsed.offset));
      if (parsed.keyOnly !== undefined) query.set("key_only", String(parsed.keyOnly));
      if (parsed.query) query.set("query", parsed.query);
      return http.json(
        { method: "GET", path: `/spaces/public/${seg}/subjects`, query, signal },
        listPublicSpaceSubjectsResponse,
      );
    },

    webhooks: {
      async create(
        slug: string,
        input: CreateSpaceWebhookInput,
        signal?: AbortSignal,
      ): Promise<SpaceWebhookCreated> {
        requireAuth();
        const seg = encodeSpaceSlug(slug);
        const parsed = createSpaceWebhookRequest.parse(input);
        const label = parsed.label ?? parsed.name;
        const body: Record<string, unknown> = { url: parsed.url };
        if (label !== undefined) body.label = label;
        if (parsed.events !== undefined) body.events = parsed.events;
        return http.json(
          { method: "POST", path: `/spaces/public/${seg}/webhooks`, body, signal },
          spaceWebhookCreatedSchema,
        );
      },

      async list(slug: string, signal?: AbortSignal): Promise<ListSpaceWebhooksResponse> {
        requireAuth();
        const seg = encodeSpaceSlug(slug);
        return http.json(
          { method: "GET", path: `/spaces/public/${seg}/webhooks`, signal },
          listSpaceWebhooksResponse,
        );
      },

      async get(slug: string, id: string, signal?: AbortSignal): Promise<SpaceWebhook> {
        requireAuth();
        const slugSeg = encodeSpaceSlug(slug);
        const hookSeg = encodePathSegment(id, "webhook id");
        return http.json(
          { method: "GET", path: `/spaces/public/${slugSeg}/webhooks/${hookSeg}`, signal },
          spaceWebhookSchema,
        );
      },

      async update(
        slug: string,
        id: string,
        patch: UpdateSpaceWebhookInput,
        signal?: AbortSignal,
      ): Promise<SpaceWebhook> {
        requireAuth();
        const slugSeg = encodeSpaceSlug(slug);
        const hookSeg = encodePathSegment(id, "webhook id");
        const parsed = updateSpaceWebhookRequest.parse(patch);
        const label = parsed.label ?? parsed.name;
        const body: Record<string, unknown> = {};
        if (parsed.url !== undefined) body.url = parsed.url;
        if (label !== undefined) body.label = label;
        if (parsed.events !== undefined) body.events = parsed.events;
        if (parsed.enabled !== undefined) body.enabled = parsed.enabled;
        return http.json(
          { method: "PATCH", path: `/spaces/public/${slugSeg}/webhooks/${hookSeg}`, body, signal },
          spaceWebhookSchema,
        );
      },

      async delete(
        slug: string,
        id: string,
        signal?: AbortSignal,
      ): Promise<DeleteSpaceWebhookResponse> {
        requireAuth();
        const slugSeg = encodeSpaceSlug(slug);
        const hookSeg = encodePathSegment(id, "webhook id");
        return http.json(
          { method: "DELETE", path: `/spaces/public/${slugSeg}/webhooks/${hookSeg}`, signal },
          deleteSpaceWebhookResponse,
        );
      },

      async test(
        slug: string,
        id: string,
        signal?: AbortSignal,
      ): Promise<TestSpaceWebhookResponse> {
        requireAuth();
        const slugSeg = encodeSpaceSlug(slug);
        const hookSeg = encodePathSegment(id, "webhook id");
        return http.json(
          { method: "POST", path: `/spaces/public/${slugSeg}/webhooks/${hookSeg}/test`, signal },
          testSpaceWebhookResponse,
        );
      },
    },
  };
}
