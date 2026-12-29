import { z } from "zod";
import {
  createHttpClient,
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

const netuidSchema = z.int().min(0).max(65535);
const snowflakeId = z.string().trim().min(1).max(64);
const nonblank = (max: number) => z.string().trim().min(1).max(max);

const httpsWebhookUrl = z
  .url({ protocol: /^https$/ })
  .max(2000)
  .refine(raw => {
    const url = new URL(raw);
    return !url.username && !url.password && !raw.includes("\\");
  }, "Webhook URL must be an https:// URL without embedded credentials");

const stringList = z.array(z.string()).nullish().transform(v => v ?? []);
const netuidList = z.array(netuidSchema).nullish().transform(v => v ?? []);

export const bittensorChannelSchema = z.object({
  id: z.string().min(1),
  name: z.string().optional(),
  topic: z.string().optional(),
  category: z.enum(["subnet", "general"]).optional(),
  netuid: netuidSchema.nullish(),
  subnet_name: z.string().optional(),
  owner: z.string().optional(),
});
export type BittensorChannel = z.output<typeof bittensorChannelSchema>;

export const listBittensorChannelsRequest = z.strictObject({
  query: z.string().trim().max(256).optional(),
  netuid: netuidSchema.optional(),
  category: z.enum(["subnet", "subnets", "general"]).optional(),
  limit: z.int().min(1).max(200).optional(),
});
export type ListBittensorChannelsInput = z.input<typeof listBittensorChannelsRequest>;

export const listBittensorChannelsResponse = z.object({
  channels: z.array(bittensorChannelSchema).nullish().transform(v => v ?? []),
  cached: z.boolean().optional(),
});
export type ListBittensorChannelsResponse = z.output<typeof listBittensorChannelsResponse>;

export const bittensorAuthorSchema = z.object({
  id: z.string(),
  username: z.string().optional(),
  display_name: z.string().optional(),
  global_name: z.string().optional(),
  roles: stringList,
  bot: z.boolean().optional(),
});
export type BittensorAuthor = z.output<typeof bittensorAuthorSchema>;

export const bittensorAttachmentSchema = z.object({
  id: z.string().optional(),
  filename: z.string().optional(),
  content_type: z.string().optional(),
  url: z.string().optional(),
  size: z.number().int().nonnegative().optional(),
});
export type BittensorAttachment = z.output<typeof bittensorAttachmentSchema>;

export const bittensorReplyToMessageSchema = z.object({
  id: z.string(),
  content: z.string().optional(),
  author: bittensorAuthorSchema.optional(),
});
export type BittensorReplyToMessage = z.output<typeof bittensorReplyToMessageSchema>;

export const bittensorMessageSchema = z.object({
  id: z.string().min(1),
  channel_id: z.string().optional(),
  thread_id: z.string().optional(),
  content: z.string(),
  timestamp: z.string().optional(),
  edited_timestamp: z.string().optional(),
  reply_to: z.string().optional(),
  reply_to_message: bittensorReplyToMessageSchema.nullish(),
  webhook_id: z.string().optional(),
  author: bittensorAuthorSchema,
  mentions: z.array(bittensorAuthorSchema).nullish().transform(v => v ?? []),
  attachments: z.array(bittensorAttachmentSchema).nullish().transform(v => v ?? []),
  mentioned_subnet: z.boolean().optional(),
});
export type BittensorMessage = z.output<typeof bittensorMessageSchema>;

export const bittensorThreadSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  parent_id: z.string().optional(),
  message_count: z.number().int().nonnegative().optional(),
  archived: z.boolean().optional(),
  auto_archive_duration: z.number().int().nonnegative().optional(),
});
export type BittensorThread = z.output<typeof bittensorThreadSchema>;

export const readBittensorMessagesRequest = z
  .strictObject({
    netuid: netuidSchema.optional(),
    channelId: snowflakeId.optional(),
    authors: z.array(nonblank(128)).max(50).optional(),
    ownersOnly: z.boolean().optional(),
    query: z.string().trim().max(512).optional(),
    limit: z.int().min(1).max(100).optional(),
    before: snowflakeId.optional(),
    after: snowflakeId.optional(),
    threadId: snowflakeId.optional(),
    includeThreads: z.boolean().optional(),
  })
  .refine(
    r => r.netuid !== undefined || r.channelId !== undefined,
    "Provide either netuid or channelId",
  );
export type ReadBittensorMessagesInput = z.input<typeof readBittensorMessagesRequest>;

export const readBittensorMessagesResponse = z.object({
  netuid: netuidSchema.nullish(),
  channel_id: z.string().optional(),
  subnet_name: z.string().optional(),
  messages: z.array(bittensorMessageSchema).nullish().transform(v => v ?? []),
  threads: z.array(bittensorThreadSchema).nullish().transform(v => v ?? []),
  cached: z.boolean().optional(),
});
export type ReadBittensorMessagesResponse = z.output<typeof readBittensorMessagesResponse>;

export const searchBittensorDiscordRequest = z.strictObject({
  query: nonblank(512),
  netuids: z.array(netuidSchema).max(50).optional(),
  allSubnets: z.boolean().optional(),
  channelIds: z.array(snowflakeId).max(50).optional(),
  authors: z.array(nonblank(128)).max(50).optional(),
  ownersOnly: z.boolean().optional(),
  sinceHours: z.int().min(1).max(720).optional(),
  limit: z.int().min(1).max(100).optional(),
});
export type SearchBittensorDiscordInput = z.input<typeof searchBittensorDiscordRequest>;

export const bittensorSearchHitSchema = z.object({
  channel_id: z.string().min(1),
  channel_name: z.string().optional(),
  netuid: netuidSchema.nullish(),
  message: bittensorMessageSchema,
});
export type BittensorSearchHit = z.output<typeof bittensorSearchHitSchema>;

export const searchBittensorDiscordResponse = z.object({
  channels_scanned: z.number().int().nonnegative(),
  hits: z.array(bittensorSearchHitSchema).nullish().transform(v => v ?? []),
});
export type SearchBittensorDiscordResponse = z.output<typeof searchBittensorDiscordResponse>;

export const createBittensorWebhookRequest = z
  .strictObject({
    url: httpsWebhookUrl,
    name: nonblank(128).optional(),
    label: nonblank(128).optional(),
    netuids: z.array(netuidSchema).max(50).optional(),
    channelIds: z.array(snowflakeId).max(50).optional(),
    allSubnets: z.boolean().optional(),
    authors: z.array(nonblank(128)).max(50).optional(),
    ownersOnly: z.boolean().optional(),
    keywords: z.array(nonblank(128)).max(50).optional(),
    enabled: z.boolean().optional(),
  })
  .refine(
    r => Boolean(r.netuids?.length || r.channelIds?.length || r.allSubnets),
    "Provide at least one target via netuids, channelIds, or allSubnets: true",
  );
export type CreateBittensorWebhookInput = z.input<typeof createBittensorWebhookRequest>;

export const updateBittensorWebhookRequest = z
  .strictObject({
    url: httpsWebhookUrl.optional(),
    name: nonblank(128).optional(),
    label: nonblank(128).optional(),
    netuids: z.array(netuidSchema).max(50).optional(),
    channelIds: z.array(snowflakeId).max(50).optional(),
    allSubnets: z.boolean().optional(),
    authors: z.array(nonblank(128)).max(50).optional(),
    ownersOnly: z.boolean().optional(),
    keywords: z.array(nonblank(128)).max(50).optional(),
    enabled: z.boolean().optional(),
  })
  .refine(
    r => Object.values(r).some(v => v !== undefined),
    "Provide at least one field to update",
  );
export type UpdateBittensorWebhookInput = z.input<typeof updateBittensorWebhookRequest>;

export const bittensorWebhookSchema = z.object({
  id: z.string().min(1),
  url: z.string().min(1),
  label: z.string().optional(),
  netuids: netuidList,
  channel_ids: stringList,
  all_subnets: z.boolean().optional(),
  authors: stringList,
  owners_only: z.boolean().optional(),
  keywords: stringList,
  enabled: z.boolean(),
  failure_count: z.number().int().nonnegative().optional(),
  last_delivered_at: z.string().nullish(),
  last_failed_at: z.string().nullish(),
  last_error: z.string().optional(),
  disabled_reason: z.string().optional(),
  created_at: z.string().optional(),
  updated_at: z.string().optional(),
});
export type BittensorWebhook = z.output<typeof bittensorWebhookSchema>;

export const bittensorWebhookCreatedSchema = bittensorWebhookSchema.extend({
  secret: z.string().min(1),
});
export type BittensorWebhookCreated = z.output<typeof bittensorWebhookCreatedSchema>;

export const listBittensorWebhooksResponse = z.object({
  webhooks: z.array(bittensorWebhookSchema).nullish().transform(v => v ?? []),
});
export type ListBittensorWebhooksResponse = z.output<typeof listBittensorWebhooksResponse>;

export const deleteBittensorWebhookResponse = z.object({
  id: z.string().min(1),
  deleted: z.boolean(),
});
export type DeleteBittensorWebhookResponse = z.output<typeof deleteBittensorWebhookResponse>;

export const testBittensorWebhookResponse = z.object({
  event_id: z.string().min(1),
  webhook_id: z.string().min(1),
  ok: z.boolean(),
  http_status: z.number().int().nonnegative().optional(),
  duration_ms: z.number().int().nonnegative().optional(),
  error: z.string().optional(),
});
export type TestBittensorWebhookResponse = z.output<typeof testBittensorWebhookResponse>;

export const bittensorMessageBatchDataSchema = z.object({
  channel_id: z.string().min(1),
  channel_name: z.string().optional(),
  netuid: netuidSchema.nullish(),
  messages: z.array(bittensorMessageSchema).nullish().transform(v => v ?? []),
  has_gap: z.boolean().optional(),
});

export const bittensorWebhookPayloadSchema = z.discriminatedUnion("event", [
  z.object({
    event_id: z.string().min(1),
    event: z.literal("bittensor.discord.message.batch"),
    timestamp: z.number().int(),
    webhook_id: z.string().min(1),
    data: bittensorMessageBatchDataSchema,
  }),
  z.object({
    event_id: z.string().min(1),
    event: z.literal("bittensor.discord.test"),
    timestamp: z.number().int(),
    webhook_id: z.string().min(1),
    data: z.object({ message: z.string() }),
  }),
]);
export type BittensorWebhookPayload = z.output<typeof bittensorWebhookPayloadSchema>;

/**
 * Creates a typed client for Ditto's shared-credential Bittensor Discord read,
 * search, and outbound signed webhook APIs (`router.heyditto.ai/v1/bittensor/discord/*`).
 */
export function createBittensorDiscord(routerKey: string, opts?: ClientOptions) {
  const http = createHttpClient(routerKey, opts);

  return {
    async listChannels(
      input: ListBittensorChannelsInput = {},
      signal?: AbortSignal,
    ): Promise<ListBittensorChannelsResponse> {
      const parsed = listBittensorChannelsRequest.parse(input);
      const query = new URLSearchParams();
      if (parsed.query) query.set("query", parsed.query);
      if (parsed.netuid !== undefined) query.set("netuid", String(parsed.netuid));
      if (parsed.category) query.set("category", parsed.category);
      if (parsed.limit !== undefined) query.set("limit", String(parsed.limit));
      return http.json(
        { method: "GET", path: "/bittensor/discord/channels", query, signal },
        listBittensorChannelsResponse,
      );
    },

    async readMessages(
      input: ReadBittensorMessagesInput,
      signal?: AbortSignal,
    ): Promise<ReadBittensorMessagesResponse> {
      const parsed = readBittensorMessagesRequest.parse(input);
      const query = new URLSearchParams();
      if (parsed.netuid !== undefined) query.set("netuid", String(parsed.netuid));
      if (parsed.channelId !== undefined) query.set("channel_id", parsed.channelId);
      if (parsed.authors?.length) {
        for (const author of parsed.authors) {
          query.append("authors", author);
        }
      }
      if (parsed.ownersOnly !== undefined) query.set("owners_only", String(parsed.ownersOnly));
      if (parsed.query) query.set("query", parsed.query);
      if (parsed.limit !== undefined) query.set("limit", String(parsed.limit));
      if (parsed.before) query.set("before", parsed.before);
      if (parsed.after) query.set("after", parsed.after);
      if (parsed.threadId) query.set("thread_id", parsed.threadId);
      if (parsed.includeThreads !== undefined) query.set("include_threads", String(parsed.includeThreads));
      return http.json(
        { method: "GET", path: "/bittensor/discord/messages", query, signal },
        readBittensorMessagesResponse,
      );
    },

    async search(
      input: SearchBittensorDiscordInput,
      signal?: AbortSignal,
    ): Promise<SearchBittensorDiscordResponse> {
      const parsed = searchBittensorDiscordRequest.parse(input);
      const body: Record<string, unknown> = { query: parsed.query };
      if (parsed.netuids !== undefined) body.netuids = parsed.netuids;
      if (parsed.allSubnets !== undefined) body.all_subnets = parsed.allSubnets;
      if (parsed.channelIds !== undefined) body.channel_ids = parsed.channelIds;
      if (parsed.authors !== undefined) body.authors = parsed.authors;
      if (parsed.ownersOnly !== undefined) body.owners_only = parsed.ownersOnly;
      if (parsed.sinceHours !== undefined) body.since_hours = parsed.sinceHours;
      if (parsed.limit !== undefined) body.limit = parsed.limit;
      return http.json(
        { method: "POST", path: "/bittensor/discord/search", body, signal },
        searchBittensorDiscordResponse,
      );
    },

    webhooks: {
      async create(
        input: CreateBittensorWebhookInput,
        signal?: AbortSignal,
      ): Promise<BittensorWebhookCreated> {
        const parsed = createBittensorWebhookRequest.parse(input);
        const label = parsed.label ?? parsed.name;
        const body: Record<string, unknown> = { url: parsed.url };
        if (label !== undefined) body.label = label;
        if (parsed.netuids !== undefined) body.netuids = parsed.netuids;
        if (parsed.channelIds !== undefined) body.channel_ids = parsed.channelIds;
        if (parsed.allSubnets !== undefined) body.all_subnets = parsed.allSubnets;
        if (parsed.authors !== undefined) body.authors = parsed.authors;
        if (parsed.ownersOnly !== undefined) body.owners_only = parsed.ownersOnly;
        if (parsed.keywords !== undefined) body.keywords = parsed.keywords;
        if (parsed.enabled !== undefined) body.enabled = parsed.enabled;
        return http.json(
          { method: "POST", path: "/bittensor/discord/webhooks", body, signal },
          bittensorWebhookCreatedSchema,
        );
      },

      async list(signal?: AbortSignal): Promise<ListBittensorWebhooksResponse> {
        return http.json(
          { method: "GET", path: "/bittensor/discord/webhooks", signal },
          listBittensorWebhooksResponse,
        );
      },

      async get(id: string, signal?: AbortSignal): Promise<BittensorWebhook> {
        const seg = encodePathSegment(id, "webhook id");
        return http.json(
          { method: "GET", path: `/bittensor/discord/webhooks/${seg}`, signal },
          bittensorWebhookSchema,
        );
      },

      async update(
        id: string,
        patch: UpdateBittensorWebhookInput,
        signal?: AbortSignal,
      ): Promise<BittensorWebhook> {
        const seg = encodePathSegment(id, "webhook id");
        const parsed = updateBittensorWebhookRequest.parse(patch);
        const label = parsed.label ?? parsed.name;
        const body: Record<string, unknown> = {};
        if (parsed.url !== undefined) body.url = parsed.url;
        if (label !== undefined) body.label = label;
        if (parsed.netuids !== undefined) body.netuids = parsed.netuids;
        if (parsed.channelIds !== undefined) body.channel_ids = parsed.channelIds;
        if (parsed.allSubnets !== undefined) body.all_subnets = parsed.allSubnets;
        if (parsed.authors !== undefined) body.authors = parsed.authors;
        if (parsed.ownersOnly !== undefined) body.owners_only = parsed.ownersOnly;
        if (parsed.keywords !== undefined) body.keywords = parsed.keywords;
        if (parsed.enabled !== undefined) body.enabled = parsed.enabled;
        return http.json(
          { method: "PATCH", path: `/bittensor/discord/webhooks/${seg}`, body, signal },
          bittensorWebhookSchema,
        );
      },

      async delete(id: string, signal?: AbortSignal): Promise<DeleteBittensorWebhookResponse> {
        const seg = encodePathSegment(id, "webhook id");
        return http.json(
          { method: "DELETE", path: `/bittensor/discord/webhooks/${seg}`, signal },
          deleteBittensorWebhookResponse,
        );
      },

      async test(id: string, signal?: AbortSignal): Promise<TestBittensorWebhookResponse> {
        const seg = encodePathSegment(id, "webhook id");
        return http.json(
          { method: "POST", path: `/bittensor/discord/webhooks/${seg}/test`, signal },
          testBittensorWebhookResponse,
        );
      },
    },
  };
}
