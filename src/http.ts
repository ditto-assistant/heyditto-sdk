import { z } from "zod";
import { ROUTER_BASE, type Transport } from "./transport.js";

export const API_BASE = "https://api.heyditto.ai";

const DEFAULT_MAX_JSON_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_SSE_EVENT_BYTES = 2 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 60_000;

export interface ClientOptions {
  /** Custom fetch-compatible transport (defaults to global `fetch`). */
  transport?: Transport | undefined;
  /** Override base URL (must be `https://` or local loopback `http://localhost`). */
  baseUrl?: string | undefined;
  /** Default per-request timeout in milliseconds. */
  timeoutMs?: number | undefined;
}

export class DittoApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly requestId?: string | undefined,
  ) {
    super(`Ditto request failed (${status}, ${code})`);
    this.name = "DittoApiError";
  }
}

const errorEnvelope = z.object({
  error: z.union([
    z.object({
      code: z.string().regex(/^[a-zA-Z0-9_.-]{1,80}$/),
    }),
    z.string().regex(/^[a-zA-Z0-9_.-]{1,80}$/),
  ]),
});

const safeCode = z.string().regex(/^[a-zA-Z0-9_.-]{1,80}$/);
const pathSegment = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/)
  .refine(s => s !== "." && s !== ".." && !s.includes(".."), "Invalid path segment");

export function assertApiKey(key: string): string {
  if (typeof key !== "string" || !/^[!-~]+$/.test(key)) {
    throw new Error("Missing or invalid Ditto API key");
  }
  return key;
}

export function resolveBaseUrl(raw: string | undefined, fallback: string = ROUTER_BASE): string {
  if (raw === undefined) return fallback;
  if (typeof raw !== "string" || !raw.trim() || raw.includes("\\")) {
    throw new Error("Invalid Ditto base URL");
  }
  const url = new URL(raw);
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("Invalid Ditto base URL");
  }
  const isLoopback =
    url.hostname === "localhost" ||
    url.hostname === "127.0.0.1" ||
    url.hostname === "[::1]" ||
    url.hostname === "::1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback)) {
    throw new Error("Ditto base URL must use https://");
  }
  return url.href.replace(/\/+$/, "");
}

export function resolveTimeoutMs(raw: number | undefined, fallback: number = DEFAULT_TIMEOUT_MS): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0 || raw > 600_000) {
    throw new RangeError("timeoutMs must be a positive number up to 600000");
  }
  return raw;
}

export function resolveTransport(transport: Transport | undefined): Transport {
  const fn = transport ?? fetch;
  if (typeof fn !== "function") {
    throw new TypeError("Expected a fetch transport");
  }
  return fn;
}

export function encodePathSegment(value: string, label: string): string {
  const parsed = pathSegment.safeParse(value);
  if (!parsed.success) {
    throw new Error(`Invalid ${label}`);
  }
  return encodeURIComponent(parsed.data);
}

export function extractErrorCode(payload: unknown): string {
  const parsed = errorEnvelope.safeParse(payload);
  if (parsed.success) {
    return typeof parsed.data.error === "string" ? parsed.data.error : parsed.data.error.code;
  }
  if (payload && typeof payload === "object" && "code" in payload) {
    const code = safeCode.safeParse((payload as { code?: unknown }).code);
    if (code.success) return code.data;
  }
  return "http_error";
}

export async function readBoundedText(
  response: Response,
  maxBytes: number = DEFAULT_MAX_JSON_BYTES,
  requestId?: string,
): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let remaining = maxBytes;
  let text = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      remaining -= chunk.value.byteLength;
      if (remaining < 0) {
        void reader.cancel().catch(() => {});
        throw new DittoApiError(response.status, "response_too_large", requestId);
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  return text + decoder.decode();
}

export async function readBoundedJson(
  response: Response,
  maxBytes: number = DEFAULT_MAX_JSON_BYTES,
  requestId?: string,
): Promise<unknown> {
  const text = await readBoundedText(response, maxBytes, requestId);
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export interface HttpRequestOptions {
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  path: string;
  query?: URLSearchParams | undefined;
  body?: unknown;
  accept?: string | undefined;
  headers?: Record<string, string> | undefined;
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
}

export interface HttpClient {
  readonly baseUrl: string;
  readonly hasAuth: boolean;
  request(options: HttpRequestOptions): Promise<Response>;
  json<T>(options: HttpRequestOptions, schema: z.ZodType<T>): Promise<T>;
  empty(options: HttpRequestOptions): Promise<void>;
}

export function createHttpClient(
  key: string | undefined,
  opts: ClientOptions | undefined,
  defaultBaseUrl: string = ROUTER_BASE,
  defaultTimeoutMs: number = DEFAULT_TIMEOUT_MS,
): HttpClient {
  const token = key === undefined ? undefined : assertApiKey(key);
  const transport = resolveTransport(opts?.transport);
  const baseUrl = resolveBaseUrl(opts?.baseUrl, defaultBaseUrl);
  const clientTimeoutMs = resolveTimeoutMs(opts?.timeoutMs, defaultTimeoutMs);

  async function request(options: HttpRequestOptions): Promise<Response> {
    const queryStr = options.query?.toString();
    const url = queryStr ? `${baseUrl}${options.path}?${queryStr}` : `${baseUrl}${options.path}`;
    const headers: Record<string, string> = {
      Accept: options.accept ?? "application/json",
    };
    if (token !== undefined) {
      headers.Authorization = `Bearer ${token}`;
    }
    if (options.headers) {
      for (const [k, v] of Object.entries(options.headers)) {
        headers[k] = v;
      }
    }
    let serializedBody: string | undefined;
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      serializedBody = JSON.stringify(options.body);
    }
    const timeout = AbortSignal.timeout(options.timeoutMs ?? clientTimeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const init: RequestInit = {
      method: options.method,
      redirect: "error",
      credentials: "omit",
      headers,
      signal,
    };
    if (serializedBody !== undefined) {
      init.body = serializedBody;
    }
    return transport(url, init);
  }

  async function json<T>(options: HttpRequestOptions, schema: z.ZodType<T>): Promise<T> {
    const response = await request(options);
    const requestId = response.headers.get("x-request-id") ?? undefined;
    const payload = await readBoundedJson(response, DEFAULT_MAX_JSON_BYTES, requestId);
    if (!response.ok) {
      throw new DittoApiError(response.status, extractErrorCode(payload), requestId);
    }
    const parsed = schema.safeParse(payload);
    if (!parsed.success) {
      throw new DittoApiError(response.status, "invalid_response", requestId);
    }
    return parsed.data;
  }

  async function empty(options: HttpRequestOptions): Promise<void> {
    const response = await request(options);
    const requestId = response.headers.get("x-request-id") ?? undefined;
    if (!response.ok) {
      const payload = await readBoundedJson(response, DEFAULT_MAX_JSON_BYTES, requestId);
      throw new DittoApiError(response.status, extractErrorCode(payload), requestId);
    }
    if (response.body) {
      void response.body.cancel().catch(() => {});
    }
  }

  return {
    baseUrl,
    hasAuth: token !== undefined,
    request,
    json,
    empty,
  };
}

export interface RawSseEvent {
  event: string;
  data: string;
  id?: string | undefined;
}

export async function* parseSseStream(
  response: Response,
  maxEventBytes: number = DEFAULT_MAX_SSE_EVENT_BYTES,
  requestId?: string,
): AsyncGenerator<RawSseEvent, void, void> {
  const reader = response.body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let lineBuffer = "";
  let eventName = "message";
  let eventId: string | undefined;
  let dataLines: string[] = [];
  let bufferedBytes = 0;

  const tooLarge = () => new DittoApiError(response.status, "stream_event_too_large", requestId);

  const flushEvent = (): RawSseEvent | undefined => {
    if (dataLines.length === 0) {
      eventName = "message";
      bufferedBytes = 0;
      return undefined;
    }
    const evt: RawSseEvent = {
      event: eventName || "message",
      data: dataLines.join("\n"),
      ...(eventId !== undefined ? { id: eventId } : {}),
    };
    eventName = "message";
    dataLines = [];
    bufferedBytes = 0;
    return evt;
  };

  const processLine = (rawLine: string): RawSseEvent | undefined => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line === "") {
      return flushEvent();
    }
    if (line.startsWith(":")) {
      return undefined;
    }
    const colonIdx = line.indexOf(":");
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
    let value = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") {
      if (encoder.encode(value).byteLength > maxEventBytes) {
        throw tooLarge();
      }
      eventName = value;
    } else if (field === "data") {
      bufferedBytes += encoder.encode(value).byteLength + 1;
      if (bufferedBytes > maxEventBytes) {
        throw tooLarge();
      }
      dataLines.push(value);
    } else if (field === "id") {
      if (encoder.encode(value).byteLength > maxEventBytes) {
        throw tooLarge();
      }
      if (!value.includes("\0")) {
        eventId = value;
      }
    }
    return undefined;
  };

  let completed = false;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      lineBuffer += decoder.decode(chunk.value, { stream: true });
      let newlineIdx = lineBuffer.indexOf("\n");
      while (newlineIdx !== -1) {
        const line = lineBuffer.slice(0, newlineIdx);
        lineBuffer = lineBuffer.slice(newlineIdx + 1);
        const evt = processLine(line);
        if (evt) yield evt;
        newlineIdx = lineBuffer.indexOf("\n");
      }
      if (encoder.encode(lineBuffer).byteLength + bufferedBytes > maxEventBytes) {
        throw tooLarge();
      }
    }
    lineBuffer += decoder.decode();
    if (lineBuffer.length > 0) {
      const evt = processLine(lineBuffer);
      if (evt) yield evt;
    }
    const trailing = flushEvent();
    if (trailing) yield trailing;
    completed = true;
  } finally {
    if (!completed) {
      void reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }
}
