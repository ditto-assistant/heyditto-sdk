import { z } from "zod";
import {
  API_BASE,
  createHttpClient,
  DittoApiError,
  encodePathSegment,
  extractErrorCode,
  parseSseStream,
  readBoundedJson,
  resolveBaseUrl,
  resolveTimeoutMs,
  resolveTransport,
  type ClientOptions,
} from "./http.js";
import type { Transport } from "./transport.js";
export { API_BASE, DittoApiError, type ClientOptions } from "./http.js";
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

const DEFAULT_TURN_TIMEOUT_MS = 180_000;
const SESSION_REFRESH_SKEW_MS = 30_000;

const nonblank = (max: number) => z.string().trim().min(1).max(max);
const httpsUrl = z
  .url({ protocol: /^https$/ })
  .max(2000)
  .refine(raw => {
    const url = new URL(raw);
    return !url.username && !url.password && !raw.includes("\\");
  }, "URL must be an https:// URL without embedded credentials");

const originSchema = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .refine(raw => {
    if (raw.includes("\\")) return false;
    try {
      const url = new URL(raw);
      const isLoopback =
        url.hostname === "localhost" ||
        url.hostname === "127.0.0.1" ||
        url.hostname === "[::1]";
      if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback)) return false;
      return url.origin === raw && !url.username && !url.password;
    } catch {
      return false;
    }
  }, "Origin must be an exact https:// origin (or http://localhost for local development)");

export const agentWebhookEventSchema = z.enum([
  "turn.completed",
  "turn.failed",
  "watch.alert",
  "approval.requested",
]);
export type AgentWebhookEvent = z.output<typeof agentWebhookEventSchema>;

export const agentScopeSchema = z.enum(["readonly", "readwrite"]);
export type AgentScope = z.output<typeof agentScopeSchema>;

export const agentTurnStatusSchema = z.enum(["queued", "running", "completed", "failed"]);
export type AgentTurnStatus = z.output<typeof agentTurnStatusSchema>;

export const agentTurnUsageSchema = z.object({
  input_tokens: z.number().int().nonnegative().optional(),
  output_tokens: z.number().int().nonnegative().optional(),
  total_tokens: z.number().int().nonnegative().optional(),
  credits_used: z.number().nonnegative().optional(),
});
export type AgentTurnUsage = z.output<typeof agentTurnUsageSchema>;

export const agentTurnErrorSchema = z.object({
  code: z.string().optional(),
  message: z.string(),
  ref: z.string().optional(),
  retryable: z.boolean().optional(),
});
export type AgentTurnError = z.output<typeof agentTurnErrorSchema>;

export const sendAgentTurnRequest = z.strictObject({
  agentId: nonblank(128),
  message: nonblank(65536),
  threadId: nonblank(128).optional(),
  externalUserId: nonblank(128).optional(),
  mode: z.enum(["sync", "async"]).optional(),
  waitSeconds: z.int().min(1).max(300).optional(),
  outputSchema: z.record(z.string(), z.unknown()).optional(),
  clientMessageId: nonblank(128).optional(),
  webhookUrl: httpsUrl.optional(),
  webhookSecret: nonblank(512).optional(),
  kg: nonblank(128).optional(),
});
export type SendAgentTurnInput = z.input<typeof sendAgentTurnRequest>;

export const streamAgentTurnRequest = z.strictObject({
  agentId: nonblank(128),
  message: nonblank(65536),
  threadId: nonblank(128).optional(),
  externalUserId: nonblank(128).optional(),
  waitSeconds: z.int().min(1).max(300).optional(),
  outputSchema: z.record(z.string(), z.unknown()).optional(),
  clientMessageId: nonblank(128).optional(),
  webhookUrl: httpsUrl.optional(),
  webhookSecret: nonblank(512).optional(),
  kg: nonblank(128).optional(),
});
export type StreamAgentTurnInput = z.input<typeof streamAgentTurnRequest>;

export const agentTurnResponseSchema = z.object({
  turn_id: z.string().min(1),
  agent_id: z.string().min(1),
  thread_id: z.string().min(1),
  status: agentTurnStatusSchema,
  answer: z.string().optional(),
  structured: z.unknown().optional(),
  usage: agentTurnUsageSchema.nullish(),
  error: agentTurnErrorSchema.nullish(),
  created_at: z.string().optional(),
  completed_at: z.string().nullish(),
});
export type AgentTurnResponse = z.output<typeof agentTurnResponseSchema>;

const turnStartedDataSchema = z.object({
  turn_id: z.string().min(1),
  agent_id: z.string().min(1),
  thread_id: z.string().min(1),
  status: agentTurnStatusSchema.optional(),
});
const turnDeltaDataSchema = z.object({
  turn_id: z.string().min(1),
  delta: z.string(),
});

export type AgentStreamEvent =
  | { event: "turn.started"; data: z.output<typeof turnStartedDataSchema> }
  | { event: "turn.delta"; data: z.output<typeof turnDeltaDataSchema> }
  | { event: "turn.completed"; data: AgentTurnResponse }
  | { event: "turn.failed"; data: AgentTurnResponse };

function parseAgentStreamEvent(
  eventName: string,
  rawData: string,
  status: number,
  requestId?: string,
): AgentStreamEvent | undefined {
  if (
    eventName !== "turn.started" &&
    eventName !== "turn.delta" &&
    eventName !== "turn.completed" &&
    eventName !== "turn.failed"
  ) {
    // Forward-compatible: ignore unknown future SSE event types (even with non-JSON data like [DONE] or ping).
    return undefined;
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(rawData);
  } catch {
    throw new DittoApiError(status, "invalid_stream_event", requestId);
  }
  switch (eventName) {
    case "turn.started": {
      const parsed = turnStartedDataSchema.safeParse(decoded);
      if (!parsed.success) throw new DittoApiError(status, "invalid_stream_event", requestId);
      return { event: "turn.started", data: parsed.data };
    }
    case "turn.delta": {
      const parsed = turnDeltaDataSchema.safeParse(decoded);
      if (!parsed.success) throw new DittoApiError(status, "invalid_stream_event", requestId);
      return { event: "turn.delta", data: parsed.data };
    }
    case "turn.completed": {
      const parsed = agentTurnResponseSchema.safeParse(decoded);
      if (!parsed.success) throw new DittoApiError(status, "invalid_stream_event", requestId);
      return { event: "turn.completed", data: parsed.data };
    }
    case "turn.failed": {
      const parsed = agentTurnResponseSchema.safeParse(decoded);
      if (!parsed.success) throw new DittoApiError(status, "invalid_stream_event", requestId);
      return { event: "turn.failed", data: parsed.data };
    }
  }
}

export const createAgentWebhookRequest = z.strictObject({
  agentId: nonblank(128),
  url: httpsUrl,
  events: z.array(agentWebhookEventSchema).min(1).max(16).optional(),
  name: nonblank(128).optional(),
  label: nonblank(128).optional(),
  kg: nonblank(128).optional(),
});
export type CreateAgentWebhookInput = z.input<typeof createAgentWebhookRequest>;

export const updateAgentWebhookRequest = z
  .strictObject({
    url: httpsUrl.optional(),
    events: z.array(agentWebhookEventSchema).min(1).max(16).optional(),
    name: nonblank(128).optional(),
    label: nonblank(128).optional(),
    enabled: z.boolean().optional(),
  })
  .refine(
    r => Object.values(r).some(v => v !== undefined),
    "Provide at least one field to update",
  );
export type UpdateAgentWebhookInput = z.input<typeof updateAgentWebhookRequest>;

export const agentWebhookSchema = z.object({
  id: z.string().min(1),
  agent_id: z.string().min(1),
  kg_id: z.string().optional(),
  company_id: z.string().optional(),
  url: z.string().min(1),
  label: z.string().optional(),
  events: z.array(z.string()).nullish().transform(v => v ?? []),
  enabled: z.boolean(),
  failure_count: z.number().int().nonnegative().optional(),
  last_delivered_at: z.string().nullish(),
  last_failed_at: z.string().nullish(),
  last_error: z.string().optional(),
  disabled_reason: z.string().optional(),
  created_at: z.string().optional(),
  updated_at: z.string().optional(),
});
export type AgentWebhook = z.output<typeof agentWebhookSchema>;

export const agentWebhookCreatedSchema = agentWebhookSchema.extend({
  secret: z.string().min(1),
});
export type AgentWebhookCreated = z.output<typeof agentWebhookCreatedSchema>;

export const listAgentWebhooksResponse = z.object({
  webhooks: z.array(agentWebhookSchema).nullish().transform(v => v ?? []),
});
export type ListAgentWebhooksResponse = z.output<typeof listAgentWebhooksResponse>;

export const deleteAgentWebhookResponse = z.object({
  id: z.string().min(1),
  deleted: z.boolean(),
});
export type DeleteAgentWebhookResponse = z.output<typeof deleteAgentWebhookResponse>;

export const testAgentWebhookResponse = z.object({
  delivered: z.boolean(),
  http_status: z.number().int().nonnegative().optional(),
  duration_ms: z.number().int().nonnegative().optional(),
  event_id: z.string().min(1),
  error: z.string().optional(),
});
export type TestAgentWebhookResponse = z.output<typeof testAgentWebhookResponse>;

export const configureAgentEmbedRequest = z
  .strictObject({
    embedEnabled: z.boolean().optional(),
    /** @deprecated Alias for `embedEnabled`. */
    enabled: z.boolean().optional(),
    headlessEnabled: z.boolean().optional(),
    allowedOrigins: z.array(originSchema).max(50).optional(),
    dailySpendCapCredits: z.int().nonnegative().optional(),
    rateLimitPerMinute: z.int().positive().max(10_000).optional(),
    scope: agentScopeSchema.optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
    rotateEmbedId: z.boolean().optional(),
    kg: nonblank(128).optional(),
  })
  .refine(
    r =>
      r.embedEnabled !== undefined ||
      r.enabled !== undefined ||
      r.headlessEnabled !== undefined ||
      r.allowedOrigins !== undefined ||
      r.dailySpendCapCredits !== undefined ||
      r.rateLimitPerMinute !== undefined ||
      r.scope !== undefined ||
      r.metadata !== undefined ||
      r.rotateEmbedId !== undefined,
    "Provide at least one embed configuration field to update",
  )
  .refine(
    r => !(r.embedEnabled !== undefined && r.enabled !== undefined && r.embedEnabled !== r.enabled),
    "embedEnabled and enabled must match when both are provided",
  );
export type ConfigureAgentEmbedInput = z.input<typeof configureAgentEmbedRequest>;

export const agentEmbedConfigSchema = z.object({
  agent_id: z.string().min(1),
  kg_id: z.string().optional(),
  company_id: z.string().optional(),
  embed_id: z.string().optional(),
  headless_enabled: z.boolean(),
  embed_enabled: z.boolean(),
  allowed_origins: z.array(z.string()).nullish().transform(v => v ?? []),
  rate_limit_rpm: z.number().int().nonnegative().optional(),
  daily_spend_cap_credits: z.number().nonnegative().optional(),
  daily_spend_used_credits: z.number().nonnegative().optional(),
  scope: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).nullish(),
  created_at: z.string().optional(),
  updated_at: z.string().optional(),
});
export type AgentEmbedConfig = z.output<typeof agentEmbedConfigSchema>;

export const embedSessionSchema = z.object({
  session_id: z.string().min(1),
  embed_id: z.string().min(1),
  agent_id: z.string().min(1),
  agent_name: z.string().optional(),
  session_token: z.string().regex(/^[!-~]+$/),
  origin: z.string().optional(),
  external_user_id: z.string().optional(),
  thread_id: z.string().min(1),
  expires_at: z.string().min(1),
  created_at: z.string().optional(),
  turns_url: z.string().min(1).optional(),
});
export type EmbedSession = z.output<typeof embedSessionSchema>;

export const embedTurnOptionsSchema = z.strictObject({
  waitSeconds: z.int().min(1).max(300).optional(),
  outputSchema: z.record(z.string(), z.unknown()).optional(),
});
export type EmbedTurnOptions = z.input<typeof embedTurnOptionsSchema>;

export const agentCallOptionsSchema = z.strictObject({
  kg: nonblank(128).optional(),
});
export type AgentCallOptions = z.input<typeof agentCallOptionsSchema>;

export interface CreateAgentsOptions extends ClientOptions {
  /** Optional Company Space slug or KG ID (`?kg=<slug|kg_id>`) applied to agent requests. */
  kg?: string | undefined;
}

/**
 * Creates a typed client for Headless Ditto Agents, Agent Outbound Webhooks,
 * and Public Embed configuration (`router.heyditto.ai/v1/agents/*`).
 */
export function createAgents(routerKey: string, opts?: CreateAgentsOptions) {
  const http = createHttpClient(routerKey, opts, undefined, DEFAULT_TURN_TIMEOUT_MS);
  const defaultKg = opts?.kg !== undefined ? nonblank(128).parse(opts.kg) : undefined;

  function kgQuery(override?: string): URLSearchParams | undefined {
    const value = override ?? defaultKg;
    if (!value) return undefined;
    const q = new URLSearchParams();
    q.set("kg", value);
    return q;
  }

  function parseCallArgs(
    optsOrSignal?: AbortSignal | AgentCallOptions | null,
    maybeSignal?: AbortSignal | null,
  ): { kg?: string | undefined; signal?: AbortSignal | undefined } {
    const fallbackSignal = maybeSignal ?? undefined;
    if (optsOrSignal == null) {
      return fallbackSignal ? { signal: fallbackSignal } : {};
    }
    if (optsOrSignal instanceof AbortSignal) {
      return { signal: optsOrSignal };
    }
    const parsed = agentCallOptionsSchema.parse(optsOrSignal);
    return { kg: parsed.kg, signal: fallbackSignal };
  }

  function buildTurnBody(
    input: {
      message: string;
      threadId?: string | undefined;
      externalUserId?: string | undefined;
      mode?: "sync" | "async" | undefined;
      stream?: boolean | undefined;
      waitSeconds?: number | undefined;
      outputSchema?: Record<string, unknown> | undefined;
      clientMessageId?: string | undefined;
      webhookUrl?: string | undefined;
      webhookSecret?: string | undefined;
    },
  ): Record<string, unknown> {
    const body: Record<string, unknown> = { message: input.message };
    if (input.threadId !== undefined) body.thread_id = input.threadId;
    if (input.externalUserId !== undefined) body.external_user_id = input.externalUserId;
    if (input.mode !== undefined) body.mode = input.mode;
    if (input.stream !== undefined) body.stream = input.stream;
    if (input.waitSeconds !== undefined) body.wait_seconds = input.waitSeconds;
    if (input.outputSchema !== undefined) body.output_schema = input.outputSchema;
    if (input.clientMessageId !== undefined) body.client_message_id = input.clientMessageId;
    if (input.webhookUrl !== undefined) body.webhook_url = input.webhookUrl;
    if (input.webhookSecret !== undefined) body.webhook_secret = input.webhookSecret;
    return body;
  }

  return {
    async send(input: SendAgentTurnInput, signal?: AbortSignal): Promise<AgentTurnResponse> {
      const parsed = sendAgentTurnRequest.parse(input);
      const seg = encodePathSegment(parsed.agentId, "agentId");
      const body = buildTurnBody({
        message: parsed.message,
        threadId: parsed.threadId,
        externalUserId: parsed.externalUserId,
        mode: parsed.mode ?? "sync",
        waitSeconds: parsed.waitSeconds,
        outputSchema: parsed.outputSchema,
        clientMessageId: parsed.clientMessageId,
        webhookUrl: parsed.webhookUrl,
        webhookSecret: parsed.webhookSecret,
      });
      return http.json(
        { method: "POST", path: `/agents/${seg}/turns`, query: kgQuery(parsed.kg), body, signal },
        agentTurnResponseSchema,
      );
    },

    async getTurn(
      agentId: string,
      turnId: string,
      optsOrSignal?: AbortSignal | AgentCallOptions,
      maybeSignal?: AbortSignal,
    ): Promise<AgentTurnResponse> {
      const agentSeg = encodePathSegment(agentId, "agentId");
      const turnSeg = encodePathSegment(turnId, "turnId");
      const { kg, signal } = parseCallArgs(optsOrSignal, maybeSignal);
      return http.json(
        { method: "GET", path: `/agents/${agentSeg}/turns/${turnSeg}`, query: kgQuery(kg), signal },
        agentTurnResponseSchema,
      );
    },

    async *stream(
      input: StreamAgentTurnInput,
      signal?: AbortSignal,
    ): AsyncGenerator<AgentStreamEvent, void, void> {
      const parsed = streamAgentTurnRequest.parse(input);
      const seg = encodePathSegment(parsed.agentId, "agentId");
      const body = buildTurnBody({
        message: parsed.message,
        threadId: parsed.threadId,
        externalUserId: parsed.externalUserId,
        stream: true,
        waitSeconds: parsed.waitSeconds,
        outputSchema: parsed.outputSchema,
        clientMessageId: parsed.clientMessageId,
        webhookUrl: parsed.webhookUrl,
        webhookSecret: parsed.webhookSecret,
      });
      const response = await http.request({
        method: "POST",
        path: `/agents/${seg}/turns`,
        query: kgQuery(parsed.kg),
        body,
        accept: "text/event-stream",
        signal,
      });
      const requestId = response.headers.get("x-request-id") ?? undefined;
      if (!response.ok) {
        const payload = await readBoundedJson(response, undefined, requestId);
        throw new DittoApiError(response.status, extractErrorCode(payload), requestId);
      }
      for await (const raw of parseSseStream(response, undefined, requestId)) {
        const evt = parseAgentStreamEvent(raw.event, raw.data, response.status, requestId);
        if (evt) yield evt;
      }
    },

    webhooks: {
      async create(
        input: CreateAgentWebhookInput,
        signal?: AbortSignal,
      ): Promise<AgentWebhookCreated> {
        const parsed = createAgentWebhookRequest.parse(input);
        const seg = encodePathSegment(parsed.agentId, "agentId");
        const label = parsed.label ?? parsed.name;
        const body: Record<string, unknown> = {
          url: parsed.url,
        };
        if (label !== undefined) body.label = label;
        if (parsed.events !== undefined) body.events = parsed.events;
        return http.json(
          { method: "POST", path: `/agents/${seg}/webhooks`, query: kgQuery(parsed.kg), body, signal },
          agentWebhookCreatedSchema,
        );
      },

      async list(
        agentId: string,
        optsOrSignal?: AbortSignal | AgentCallOptions,
        maybeSignal?: AbortSignal,
      ): Promise<ListAgentWebhooksResponse> {
        const seg = encodePathSegment(agentId, "agentId");
        const { kg, signal } = parseCallArgs(optsOrSignal, maybeSignal);
        return http.json(
          { method: "GET", path: `/agents/${seg}/webhooks`, query: kgQuery(kg), signal },
          listAgentWebhooksResponse,
        );
      },

      async get(
        agentId: string,
        id: string,
        optsOrSignal?: AbortSignal | AgentCallOptions,
        maybeSignal?: AbortSignal,
      ): Promise<AgentWebhook> {
        const agentSeg = encodePathSegment(agentId, "agentId");
        const hookSeg = encodePathSegment(id, "webhook id");
        const { kg, signal } = parseCallArgs(optsOrSignal, maybeSignal);
        return http.json(
          { method: "GET", path: `/agents/${agentSeg}/webhooks/${hookSeg}`, query: kgQuery(kg), signal },
          agentWebhookSchema,
        );
      },

      async update(
        agentId: string,
        id: string,
        patch: UpdateAgentWebhookInput,
        optsOrSignal?: AbortSignal | AgentCallOptions,
        maybeSignal?: AbortSignal,
      ): Promise<AgentWebhook> {
        const agentSeg = encodePathSegment(agentId, "agentId");
        const hookSeg = encodePathSegment(id, "webhook id");
        const parsed = updateAgentWebhookRequest.parse(patch);
        const { kg, signal } = parseCallArgs(optsOrSignal, maybeSignal);
        const label = parsed.label ?? parsed.name;
        const body: Record<string, unknown> = {};
        if (parsed.url !== undefined) body.url = parsed.url;
        if (parsed.events !== undefined) body.events = parsed.events;
        if (label !== undefined) body.label = label;
        if (parsed.enabled !== undefined) body.enabled = parsed.enabled;
        return http.json(
          { method: "PATCH", path: `/agents/${agentSeg}/webhooks/${hookSeg}`, query: kgQuery(kg), body, signal },
          agentWebhookSchema,
        );
      },

      async delete(
        agentId: string,
        id: string,
        optsOrSignal?: AbortSignal | AgentCallOptions,
        maybeSignal?: AbortSignal,
      ): Promise<DeleteAgentWebhookResponse> {
        const agentSeg = encodePathSegment(agentId, "agentId");
        const hookSeg = encodePathSegment(id, "webhook id");
        const { kg, signal } = parseCallArgs(optsOrSignal, maybeSignal);
        return http.json(
          { method: "DELETE", path: `/agents/${agentSeg}/webhooks/${hookSeg}`, query: kgQuery(kg), signal },
          deleteAgentWebhookResponse,
        );
      },

      async test(
        agentId: string,
        id: string,
        optsOrSignal?: AbortSignal | AgentCallOptions,
        maybeSignal?: AbortSignal,
      ): Promise<TestAgentWebhookResponse> {
        const agentSeg = encodePathSegment(agentId, "agentId");
        const hookSeg = encodePathSegment(id, "webhook id");
        const { kg, signal } = parseCallArgs(optsOrSignal, maybeSignal);
        return http.json(
          { method: "POST", path: `/agents/${agentSeg}/webhooks/${hookSeg}/test`, query: kgQuery(kg), signal },
          testAgentWebhookResponse,
        );
      },
    },

    embed: {
      async getConfig(
        agentId: string,
        optsOrSignal?: AbortSignal | AgentCallOptions,
        maybeSignal?: AbortSignal,
      ): Promise<AgentEmbedConfig> {
        const seg = encodePathSegment(agentId, "agentId");
        const { kg, signal } = parseCallArgs(optsOrSignal, maybeSignal);
        return http.json(
          { method: "GET", path: `/agents/${seg}/embed-config`, query: kgQuery(kg), signal },
          agentEmbedConfigSchema,
        );
      },

      async configure(
        agentId: string,
        input: ConfigureAgentEmbedInput,
        signal?: AbortSignal,
      ): Promise<AgentEmbedConfig> {
        const seg = encodePathSegment(agentId, "agentId");
        const parsed = configureAgentEmbedRequest.parse(input);
        const embedEnabled = parsed.embedEnabled ?? parsed.enabled;
        const body: Record<string, unknown> = {};
        if (embedEnabled !== undefined) body.embed_enabled = embedEnabled;
        if (parsed.headlessEnabled !== undefined) body.headless_enabled = parsed.headlessEnabled;
        if (parsed.allowedOrigins !== undefined) body.allowed_origins = parsed.allowedOrigins;
        if (parsed.dailySpendCapCredits !== undefined) {
          body.daily_spend_cap_credits = parsed.dailySpendCapCredits;
        }
        if (parsed.rateLimitPerMinute !== undefined) body.rate_limit_rpm = parsed.rateLimitPerMinute;
        if (parsed.scope !== undefined) body.scope = parsed.scope;
        if (parsed.metadata !== undefined) body.metadata = parsed.metadata;
        if (parsed.rotateEmbedId !== undefined) body.rotate_embed_id = parsed.rotateEmbedId;
        return http.json(
          { method: "PUT", path: `/agents/${seg}/embed-config`, query: kgQuery(parsed.kg), body, signal },
          agentEmbedConfigSchema,
        );
      },
    },
  };
}

export interface AgentEmbedOptions {
  /** Public embed identifier returned by `agents.embed.configure(...)`. */
  embedId: string;
  /** Optional explicit Origin header (browsers automatically send `window.location.origin`). */
  origin?: string | undefined;
  /** Optional container element to mount a lightweight zero-dependency chat widget into. */
  container?: HTMLElement | null | undefined;
  /** Optional stable end-user identifier for thread continuity. */
  externalUserId?: string | undefined;
  /** Optional widget heading text (only used when mounted into `container`). */
  title?: string | undefined;
  /** Optional input placeholder text (only used when mounted into `container`). */
  placeholder?: string | undefined;
  /** Override Ditto API base URL (defaults to `https://api.heyditto.ai`). */
  apiBaseUrl?: string | undefined;
  /** Custom fetch-compatible transport (defaults to global `fetch`). */
  transport?: Transport | undefined;
  /** Per-request timeout in milliseconds. */
  timeoutMs?: number | undefined;
}

function resolveSameOriginTurnsUrl(apiBase: string, rawTurnsUrl: string): string {
  const baseOrigin = new URL(apiBase).origin;
  if (rawTurnsUrl.startsWith("/")) {
    if (!rawTurnsUrl.startsWith("/api/v5/embed/")) {
      throw new DittoApiError(200, "invalid_turns_url");
    }
    const resolved = new URL(rawTurnsUrl, baseOrigin);
    if (resolved.origin !== baseOrigin || !resolved.pathname.startsWith("/api/v5/embed/")) {
      throw new DittoApiError(200, "invalid_turns_url");
    }
    return resolved.href;
  }
  let parsed: URL;
  try {
    parsed = new URL(rawTurnsUrl);
  } catch {
    throw new DittoApiError(200, "invalid_turns_url");
  }
  if (parsed.origin !== baseOrigin || !parsed.pathname.startsWith("/api/v5/embed/")) {
    throw new DittoApiError(200, "invalid_turns_url");
  }
  return parsed.href;
}

/**
 * Lightweight browser/client helper for embedding a Ditto Agent on an external website.
 * Mints short-lived, origin-locked sessions via `/api/v5/embed/agents/{embed_id}/sessions`
 * so server Router keys are never exposed in client-side code.
 */
export function createAgentEmbed(options: AgentEmbedOptions) {
  if (!options || typeof options !== "object") {
    throw new TypeError("Agent embed options are required");
  }
  const embedIdSeg = encodePathSegment(options.embedId, "embedId");
  const apiBase = resolveBaseUrl(options.apiBaseUrl, API_BASE);
  const transport = resolveTransport(options.transport);
  const timeoutMs = resolveTimeoutMs(options.timeoutMs, DEFAULT_TURN_TIMEOUT_MS);
  const explicitOrigin = options.origin !== undefined ? originSchema.parse(options.origin) : undefined;
  const externalUserId =
    options.externalUserId !== undefined ? nonblank(128).parse(options.externalUserId) : undefined;

  let cachedSession: { session: EmbedSession; expiresAtMs: number; turnsUrl: string } | undefined;
  let pendingSession: Promise<{ session: EmbedSession; expiresAtMs: number; turnsUrl: string }> | undefined;
  let generation = 0;

  function buildHeaders(accept: string, token?: string, hasBody?: boolean): Record<string, string> {
    const headers: Record<string, string> = { Accept: accept };
    if (hasBody) headers["Content-Type"] = "application/json";
    if (token) headers.Authorization = `Bearer ${token}`;
    if (explicitOrigin) headers.Origin = explicitOrigin;
    return headers;
  }

  async function rawFetch(
    url: string,
    body: unknown,
    accept: string,
    token: string | undefined,
    signal?: AbortSignal,
  ): Promise<Response> {
    const timeout = AbortSignal.timeout(timeoutMs);
    const combinedSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const init: RequestInit = {
      method: "POST",
      redirect: "error",
      credentials: "omit",
      referrerPolicy: "strict-origin-when-cross-origin",
      headers: buildHeaders(accept, token, body !== undefined),
      signal: combinedSignal,
    };
    if (body !== undefined) {
      init.body = JSON.stringify(body);
    }
    return transport(url, init);
  }

  async function mintSession(
    signal?: AbortSignal,
  ): Promise<{ session: EmbedSession; expiresAtMs: number; turnsUrl: string }> {
    const myGen = generation;
    const body = externalUserId !== undefined ? { external_user_id: externalUserId } : {};
    const response = await rawFetch(
      `${apiBase}/api/v5/embed/agents/${embedIdSeg}/sessions`,
      body,
      "application/json",
      undefined,
      signal,
    );
    const requestId = response.headers.get("x-request-id") ?? undefined;
    const payload = await readBoundedJson(response, undefined, requestId);
    if (!response.ok) {
      throw new DittoApiError(response.status, extractErrorCode(payload), requestId);
    }
    const parsed = embedSessionSchema.safeParse(payload);
    if (!parsed.success || parsed.data.embed_id !== options.embedId) {
      throw new DittoApiError(response.status, "invalid_response", requestId);
    }
    const expiresAtMs = Date.parse(parsed.data.expires_at);
    if (!Number.isFinite(expiresAtMs)) {
      throw new DittoApiError(response.status, "invalid_response", requestId);
    }
    const defaultTurnsUrl = `${apiBase}/api/v5/embed/agents/${embedIdSeg}/turns`;
    const turnsUrl =
      parsed.data.turns_url !== undefined
        ? resolveSameOriginTurnsUrl(apiBase, parsed.data.turns_url)
        : defaultTurnsUrl;
    const entry = { session: parsed.data, expiresAtMs, turnsUrl };
    if (myGen === generation) {
      cachedSession = entry;
    }
    return entry;
  }

  function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return promise;
    if (signal.aborted) {
      return Promise.reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
    }
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        val => {
          signal.removeEventListener("abort", onAbort);
          resolve(val);
        },
        err => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
  }

  async function ensureSession(
    signal?: AbortSignal,
  ): Promise<{ session: EmbedSession; expiresAtMs: number; turnsUrl: string }> {
    signal?.throwIfAborted();
    if (cachedSession && Date.now() + SESSION_REFRESH_SKEW_MS < cachedSession.expiresAtMs) {
      return cachedSession;
    }
    if (!pendingSession) {
      const p = mintSession(undefined).finally(() => {
        if (pendingSession === p) pendingSession = undefined;
      });
      pendingSession = p;
    }
    return raceWithSignal(pendingSession, signal);
  }

  async function createSession(signal?: AbortSignal): Promise<EmbedSession> {
    generation++;
    cachedSession = undefined;
    pendingSession = undefined;
    const entry = await mintSession(signal);
    return entry.session;
  }

  function parseEmbedTurnArgs(
    optsOrSignal?: AbortSignal | EmbedTurnOptions | null,
    maybeSignal?: AbortSignal | null,
  ): { turnOpts?: z.output<typeof embedTurnOptionsSchema>; signal?: AbortSignal } {
    const fallbackSignal = maybeSignal ?? undefined;
    if (optsOrSignal == null) {
      return fallbackSignal ? { signal: fallbackSignal } : {};
    }
    if (optsOrSignal instanceof AbortSignal) {
      return { signal: optsOrSignal };
    }
    const turnOpts = embedTurnOptionsSchema.parse(optsOrSignal);
    return fallbackSignal ? { turnOpts, signal: fallbackSignal } : { turnOpts };
  }

  function buildEmbedTurnBody(
    message: string,
    streamFlag: boolean,
    turnOpts?: z.output<typeof embedTurnOptionsSchema>,
  ): Record<string, unknown> {
    const body: Record<string, unknown> = { message };
    if (streamFlag) body.stream = true;
    if (turnOpts?.waitSeconds !== undefined) body.wait_seconds = turnOpts.waitSeconds;
    if (turnOpts?.outputSchema !== undefined) body.output_schema = turnOpts.outputSchema;
    return body;
  }

  async function send(
    message: string,
    optsOrSignal?: AbortSignal | EmbedTurnOptions,
    maybeSignal?: AbortSignal,
  ): Promise<AgentTurnResponse> {
    const text = nonblank(65536).parse(message);
    const { turnOpts, signal } = parseEmbedTurnArgs(optsOrSignal, maybeSignal);
    const active = await ensureSession(signal);
    const response = await rawFetch(
      active.turnsUrl,
      buildEmbedTurnBody(text, false, turnOpts),
      "application/json",
      active.session.session_token,
      signal,
    );
    const requestId = response.headers.get("x-request-id") ?? undefined;
    const payload = await readBoundedJson(response, undefined, requestId);
    if (!response.ok) {
      if (response.status === 401 && cachedSession === active) cachedSession = undefined;
      throw new DittoApiError(response.status, extractErrorCode(payload), requestId);
    }
    const parsed = agentTurnResponseSchema.safeParse(payload);
    if (!parsed.success) {
      throw new DittoApiError(response.status, "invalid_response", requestId);
    }
    return parsed.data;
  }

  async function* stream(
    message: string,
    optsOrSignal?: AbortSignal | EmbedTurnOptions,
    maybeSignal?: AbortSignal,
  ): AsyncGenerator<AgentStreamEvent, void, void> {
    const text = nonblank(65536).parse(message);
    const { turnOpts, signal } = parseEmbedTurnArgs(optsOrSignal, maybeSignal);
    const active = await ensureSession(signal);
    const response = await rawFetch(
      active.turnsUrl,
      buildEmbedTurnBody(text, true, turnOpts),
      "text/event-stream",
      active.session.session_token,
      signal,
    );
    const requestId = response.headers.get("x-request-id") ?? undefined;
    if (!response.ok) {
      if (response.status === 401 && cachedSession === active) cachedSession = undefined;
      const payload = await readBoundedJson(response, undefined, requestId);
      throw new DittoApiError(response.status, extractErrorCode(payload), requestId);
    }
    for await (const raw of parseSseStream(response, undefined, requestId)) {
      const evt = parseAgentStreamEvent(raw.event, raw.data, response.status, requestId);
      if (evt) yield evt;
    }
  }

  function reset(): void {
    generation++;
    cachedSession = undefined;
    pendingSession = undefined;
  }

  let activeUnmount: (() => void) | undefined;

  function mount(target?: HTMLElement): () => void {
    const host = target ?? options.container;
    if (!host || typeof document === "undefined") {
      throw new Error("A browser HTMLElement container is required to mount the agent widget");
    }
    activeUnmount?.();

    const doc = host.ownerDocument ?? document;
    const wrapper = doc.createElement("div");
    wrapper.setAttribute("data-ditto-agent-embed", options.embedId);
    const root: ShadowRoot | HTMLElement =
      typeof wrapper.attachShadow === "function"
        ? wrapper.attachShadow({ mode: "open" })
        : wrapper;

    const style = doc.createElement("style");
    style.textContent =
      ":host{display:block;font-family:system-ui,-apple-system,sans-serif;color:#e6eef8}" +
      ".box{border:1px solid rgba(148,163,184,.25);border-radius:12px;background:#0b1220;display:flex;flex-direction:column;height:100%;min-height:320px;overflow:hidden}" +
      ".hdr{padding:10px 14px;border-bottom:1px solid rgba(148,163,184,.2);font-weight:600;font-size:14px}" +
      ".log{flex:1;overflow:auto;padding:12px;display:flex;flex-direction:column;gap:8px;font-size:14px;line-height:1.45}" +
      ".msg{padding:8px 10px;border-radius:8px;white-space:pre-wrap;word-break:break-word;max-width:88%}" +
      ".u{align-self:flex-end;background:#1d4ed8;color:#fff}" +
      ".a{align-self:flex-start;background:#162033;color:#e6eef8}" +
      ".err{align-self:flex-start;background:#3f1d2e;color:#fecdd3}" +
      "form{display:flex;gap:8px;padding:10px;border-top:1px solid rgba(148,163,184,.2)}" +
      "input{flex:1;min-width:0;padding:8px 10px;border-radius:8px;border:1px solid rgba(148,163,184,.3);background:#0f172a;color:#e6eef8;font:inherit}" +
      "button{padding:8px 14px;border-radius:8px;border:0;background:#38bdf8;color:#082f49;font-weight:600;cursor:pointer}" +
      "button:disabled{opacity:.5;cursor:not-allowed}";

    const box = doc.createElement("div");
    box.className = "box";

    const header = doc.createElement("div");
    header.className = "hdr";
    header.textContent = options.title?.trim() || "Ditto Agent";

    const log = doc.createElement("div");
    log.className = "log";
    log.setAttribute("role", "log");
    log.setAttribute("aria-live", "polite");

    const form = doc.createElement("form");
    const inputEl = doc.createElement("input");
    inputEl.type = "text";
    inputEl.placeholder = options.placeholder?.trim() || "Ask a question...";
    inputEl.autocomplete = "off";

    const button = doc.createElement("button");
    button.type = "submit";
    button.textContent = "Send";

    form.append(inputEl, button);
    box.append(header, log, form);
    root.append(style, box);
    host.append(wrapper);

    let inFlight: AbortController | undefined;

    const appendBubble = (cls: string, text: string) => {
      const el = doc.createElement("div");
      el.className = `msg ${cls}`;
      el.textContent = text;
      log.append(el);
      log.scrollTop = log.scrollHeight;
      return el;
    };

    const onSubmit = async (event: Event) => {
      event.preventDefault();
      const text = inputEl.value.trim();
      if (!text || inFlight) return;
      inputEl.value = "";
      button.disabled = true;
      appendBubble("u", text);
      const replyEl = appendBubble("a", "…");
      const controller = new AbortController();
      inFlight = controller;
      let acc = "";
      let terminal = false;
      try {
        for await (const evt of stream(text, controller.signal)) {
          if (evt.event === "turn.delta") {
            acc += evt.data.delta;
            replyEl.textContent = acc;
            log.scrollTop = log.scrollHeight;
          } else if (evt.event === "turn.completed") {
            terminal = true;
            replyEl.textContent = evt.data.answer || acc;
            log.scrollTop = log.scrollHeight;
            break;
          } else if (evt.event === "turn.failed") {
            terminal = true;
            replyEl.className = "msg err";
            replyEl.textContent = evt.data.error?.message || "Agent request failed.";
            break;
          }
        }
        if (!terminal && !controller.signal.aborted) {
          replyEl.textContent = acc || "No response received.";
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          replyEl.className = "msg err";
          replyEl.textContent = err instanceof Error ? err.message : "Agent request failed.";
        }
      } finally {
        if (inFlight === controller) inFlight = undefined;
        button.disabled = false;
      }
    };

    form.addEventListener("submit", onSubmit);
    const unmount = () => {
      inFlight?.abort();
      inFlight = undefined;
      form.removeEventListener("submit", onSubmit);
      wrapper.remove();
      if (activeUnmount === unmount) activeUnmount = undefined;
    };
    activeUnmount = unmount;
    return unmount;
  }

  if (options.container) {
    mount(options.container);
  }

  return {
    get embedId(): string {
      return options.embedId;
    },
    get session(): EmbedSession | undefined {
      return cachedSession?.session;
    },
    createSession,
    send,
    stream,
    reset,
    mount,
    unmount(): void {
      activeUnmount?.();
    },
  };
}
