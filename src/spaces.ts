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

export const publicSpaceStatsSchema = z.object({
  memory_count: z.number().int().nonnegative(),
  subject_count: z.number().int().nonnegative(),
  agent_count: z.number().int().nonnegative().optional(),
});
export type PublicSpaceStats = z.output<typeof publicSpaceStatsSchema>;

export const publicSpaceAgentSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  description: z.string().optional(),
  embed_id: z.string().optional(),
});
export type PublicSpaceAgent = z.output<typeof publicSpaceAgentSchema>;

export const publicSpaceSummarySchema = z.object({
  slug: z.string().min(1),
  handle: z.string().optional(),
  kg_id: z.string().optional(),
  name: z.string(),
  description: z.string().optional(),
  owner_handle: z.string().optional(),
  is_public: z.boolean().optional(),
  stats: publicSpaceStatsSchema.optional(),
  memory_count: z.number().int().nonnegative().optional(),
  subject_count: z.number().int().nonnegative().optional(),
  agent_count: z.number().int().nonnegative().optional(),
  tags: stringList,
  updated_at: z.string().optional(),
});
export type PublicSpaceSummary = z.output<typeof publicSpaceSummarySchema>;

export const publicSpaceDetailSchema = z.object({
  slug: z.string().min(1),
  handle: z.string().optional(),
  kg_id: z.string().optional(),
  name: z.string(),
  description: z.string().optional(),
  owner_handle: z.string().optional(),
  is_public: z.boolean(),
  stats: publicSpaceStatsSchema,
  agents: z.array(publicSpaceAgentSchema).nullish().transform(v => v ?? []),
  tags: stringList,
  updated_at: z.string().optional(),
});
export type PublicSpaceDetail = z.output<typeof publicSpaceDetailSchema>;

export const publicSpaceMemorySchema = z.object({
  id: z.string().min(1),
  title: z.string().optional(),
  summary: z.string().optional(),
  content: z.string().optional(),
  snippet: z.string().optional(),
  source: z.string().optional(),
  subject_ids: stringList,
  subjects: stringList,
  score: z.number().optional(),
  created_at: z.string().optional(),
  updated_at: z.string().optional(),
});
export type PublicSpaceMemory = z.output<typeof publicSpaceMemorySchema>;

export const publicSpaceSubjectSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  description: z.string().optional(),
  type: z.string().optional(),
  memory_count: z.number().int().nonnegative().optional(),
  score: z.number().optional(),
  updated_at: z.string().optional(),
});
export type PublicSpaceSubject = z.output<typeof publicSpaceSubjectSchema>;

export const listPublicSpacesRequest = z.strictObject({
  query: z.string().trim().max(256).optional(),
  limit: z.int().min(1).max(100).optional(),
  cursor: nonblank(256).optional(),
});
export type ListPublicSpacesInput = z.input<typeof listPublicSpacesRequest>;

export const listPublicSpacesResponse = z.object({
  spaces: z.array(publicSpaceSummarySchema).nullish().transform(v => v ?? []),
  next_cursor: z.string().nullish(),
});
export type ListPublicSpacesResponse = z.output<typeof listPublicSpacesResponse>;

export const searchPublicSpaceRequest = z.strictObject({
  query: nonblank(1024),
  limit: z.int().min(1).max(100).optional(),
  subject: nonblank(256).optional(),
  includeSubjects: z.boolean().optional(),
});
export type SearchPublicSpaceInput = z.input<typeof searchPublicSpaceRequest>;

export const searchPublicSpaceResponse = z.object({
  slug: z.string().min(1),
  memories: z.array(publicSpaceMemorySchema).nullish().transform(v => v ?? []),
  subjects: z.array(publicSpaceSubjectSchema).nullish().transform(v => v ?? []),
});
export type SearchPublicSpaceResponse = z.output<typeof searchPublicSpaceResponse>;

export const listPublicSpaceMemoriesRequest = z.strictObject({
  limit: z.int().min(1).max(100).optional(),
  cursor: nonblank(256).optional(),
});
export type ListPublicSpaceMemoriesInput = z.input<typeof listPublicSpaceMemoriesRequest>;

export const listPublicSpaceMemoriesResponse = z.object({
  slug: z.string().min(1),
  memories: z.array(publicSpaceMemorySchema).nullish().transform(v => v ?? []),
  next_cursor: z.string().nullish(),
});
export type ListPublicSpaceMemoriesResponse = z.output<typeof listPublicSpaceMemoriesResponse>;

export const listPublicSpaceSubjectsRequest = z.strictObject({
  limit: z.int().min(1).max(200).optional(),
  query: z.string().trim().max(256).optional(),
  cursor: nonblank(256).optional(),
});
export type ListPublicSpaceSubjectsInput = z.input<typeof listPublicSpaceSubjectsRequest>;

export const listPublicSpaceSubjectsResponse = z.object({
  slug: z.string().min(1),
  subjects: z.array(publicSpaceSubjectSchema).nullish().transform(v => v ?? []),
  next_cursor: z.string().nullish(),
});
export type ListPublicSpaceSubjectsResponse = z.output<typeof listPublicSpaceSubjectsResponse>;

export const spaceWebhookEventSchema = z.enum([
  "space.memory.published",
  "space.digest.published",
]);
export type SpaceWebhookEvent = z.output<typeof spaceWebhookEventSchema>;

export const spaceWebhookFiltersSchema = z.strictObject({
  subjects: z.array(nonblank(128)).max(50).optional(),
  keywords: z.array(nonblank(128)).max(50).optional(),
  events: z.array(spaceWebhookEventSchema).min(1).max(8).optional(),
});
export type SpaceWebhookFilters = z.input<typeof spaceWebhookFiltersSchema>;

export const createSpaceWebhookRequest = z.strictObject({
  url: httpsWebhookUrl,
  name: nonblank(128).optional(),
  label: nonblank(128).optional(),
  events: z.array(spaceWebhookEventSchema).min(1).max(8).optional(),
  filters: spaceWebhookFiltersSchema.optional(),
  enabled: z.boolean().optional(),
});
export type CreateSpaceWebhookInput = z.input<typeof createSpaceWebhookRequest>;

export const updateSpaceWebhookRequest = z
  .strictObject({
    url: httpsWebhookUrl.optional(),
    name: nonblank(128).optional(),
    label: nonblank(128).optional(),
    events: z.array(spaceWebhookEventSchema).min(1).max(8).optional(),
    filters: spaceWebhookFiltersSchema.optional(),
    enabled: z.boolean().optional(),
  })
  .refine(
    r => Object.values(r).some(v => v !== undefined),
    "Provide at least one field to update",
  );
export type UpdateSpaceWebhookInput = z.input<typeof updateSpaceWebhookRequest>;

export const spaceWebhookSchema = z.object({
  id: z.string().min(1),
  slug: z.string().optional(),
  url: z.string().min(1),
  label: z.string().optional(),
  events: stringList,
  filters: z.record(z.string(), z.unknown()).nullish(),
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
  event_id: z.string().min(1),
  webhook_id: z.string().min(1),
  ok: z.boolean(),
  http_status: z.number().int().nonnegative().optional(),
  duration_ms: z.number().int().nonnegative().optional(),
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
      if (parsed.cursor) query.set("cursor", parsed.cursor);
      return http.json(
        { method: "GET", path: "/spaces/public", query, signal },
        listPublicSpacesResponse,
      );
    },

    async get(slug: string, signal?: AbortSignal): Promise<PublicSpaceDetail> {
      const seg = encodePathSegment(slug, "space slug");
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
      const seg = encodePathSegment(slug, "space slug");
      const parsed = searchPublicSpaceRequest.parse(input);
      const body: Record<string, unknown> = { query: parsed.query };
      if (parsed.limit !== undefined) body.limit = parsed.limit;
      if (parsed.subject !== undefined) body.subject = parsed.subject;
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
      const seg = encodePathSegment(slug, "space slug");
      const parsed = listPublicSpaceMemoriesRequest.parse(input);
      const query = new URLSearchParams();
      if (parsed.limit !== undefined) query.set("limit", String(parsed.limit));
      if (parsed.cursor) query.set("cursor", parsed.cursor);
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
      const seg = encodePathSegment(slug, "space slug");
      const parsed = listPublicSpaceSubjectsRequest.parse(input);
      const query = new URLSearchParams();
      if (parsed.limit !== undefined) query.set("limit", String(parsed.limit));
      if (parsed.query) query.set("query", parsed.query);
      if (parsed.cursor) query.set("cursor", parsed.cursor);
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
        const seg = encodePathSegment(slug, "space slug");
        const parsed = createSpaceWebhookRequest.parse(input);
        const label = parsed.label ?? parsed.name;
        const events = parsed.events ?? parsed.filters?.events;
        const body: Record<string, unknown> = { url: parsed.url };
        if (label !== undefined) body.label = label;
        if (events !== undefined) body.events = events;
        if (parsed.filters !== undefined) body.filters = parsed.filters;
        if (parsed.enabled !== undefined) body.enabled = parsed.enabled;
        return http.json(
          { method: "POST", path: `/spaces/public/${seg}/webhooks`, body, signal },
          spaceWebhookCreatedSchema,
        );
      },

      async list(slug: string, signal?: AbortSignal): Promise<ListSpaceWebhooksResponse> {
        requireAuth();
        const seg = encodePathSegment(slug, "space slug");
        return http.json(
          { method: "GET", path: `/spaces/public/${seg}/webhooks`, signal },
          listSpaceWebhooksResponse,
        );
      },

      async get(slug: string, id: string, signal?: AbortSignal): Promise<SpaceWebhook> {
        requireAuth();
        const slugSeg = encodePathSegment(slug, "space slug");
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
        const slugSeg = encodePathSegment(slug, "space slug");
        const hookSeg = encodePathSegment(id, "webhook id");
        const parsed = updateSpaceWebhookRequest.parse(patch);
        const label = parsed.label ?? parsed.name;
        const events = parsed.events ?? parsed.filters?.events;
        const body: Record<string, unknown> = {};
        if (parsed.url !== undefined) body.url = parsed.url;
        if (label !== undefined) body.label = label;
        if (events !== undefined) body.events = events;
        if (parsed.filters !== undefined) body.filters = parsed.filters;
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
        const slugSeg = encodePathSegment(slug, "space slug");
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
        const slugSeg = encodePathSegment(slug, "space slug");
        const hookSeg = encodePathSegment(id, "webhook id");
        return http.json(
          { method: "POST", path: `/spaces/public/${slugSeg}/webhooks/${hookSeg}/test`, signal },
          testSpaceWebhookResponse,
        );
      },
    },
  };
}
