const encoder = new TextEncoder();

export const WEBHOOK_SIGNATURE_HEADER = "X-Ditto-Signature-256";
export const WEBHOOK_TIMESTAMP_HEADER = "X-Ditto-Timestamp";
export const WEBHOOK_EVENT_ID_HEADER = "X-Ditto-Event-Id";
export const WEBHOOK_EVENT_HEADER = "X-Ditto-Event";

const DEFAULT_TOLERANCE_SECONDS = 300;
const HEX_SHA256_RE = /^sha256=([0-9a-fA-F]{64})$/;
const UNIX_SECONDS_RE = /^\d{1,16}$/;

export type HeaderMap =
  | Headers
  | Record<string, string | readonly string[] | undefined>;

export type WebhookVerificationErrorCode =
  | "invalid_input"
  | "missing_signature"
  | "invalid_signature_format"
  | "missing_timestamp"
  | "invalid_timestamp"
  | "timestamp_out_of_tolerance"
  | "missing_event_id"
  | "signature_mismatch";

export class DittoWebhookVerificationError extends Error {
  constructor(
    readonly code: WebhookVerificationErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "DittoWebhookVerificationError";
  }
}

export interface VerifyDittoWebhookOptions {
  /** HTTP headers from the incoming webhook request (Web `Headers` or Node/Express/Fastify header map). */
  headers: HeaderMap;
  /** Exact raw request body bytes (string, `Uint8Array`, or `ArrayBuffer`) before JSON parsing. */
  rawBody: string | Uint8Array | ArrayBuffer;
  /** Webhook signing secret returned when creating the webhook subscription. */
  secret: string;
  /** Maximum allowed timestamp skew in seconds (default: `300`, i.e. 5 minutes). */
  toleranceSeconds?: number | undefined;
  /** Current timestamp in Unix milliseconds (defaults to `Date.now()`; useful for tests). */
  nowMs?: number | undefined;
}

export interface VerifiedDittoWebhook {
  readonly valid: true;
  readonly eventId: string;
  readonly timestamp: number;
  readonly event?: string | undefined;
}

function getHeader(headers: HeaderMap, targetName: string): string | undefined {
  if (typeof Headers !== "undefined" && headers instanceof Headers) {
    return headers.get(targetName) ?? undefined;
  }
  if (!headers || typeof headers !== "object") {
    throw new DittoWebhookVerificationError("invalid_input", "Expected a headers object");
  }
  const target = targetName.toLowerCase();
  let found: string | undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== target) continue;
    if (Array.isArray(value)) {
      if (value.length === 0) continue;
      if (value.length > 1) return undefined;
      if (found !== undefined) return undefined;
      found = typeof value[0] === "string" ? value[0] : undefined;
    } else if (typeof value === "string") {
      if (found !== undefined) return undefined;
      found = value;
    }
  }
  return found;
}

function toBytes(rawBody: string | Uint8Array | ArrayBuffer): Uint8Array<ArrayBuffer> {
  if (typeof rawBody === "string") {
    return encoder.encode(rawBody);
  }
  if (rawBody instanceof Uint8Array) {
    const copy = new Uint8Array(new ArrayBuffer(rawBody.byteLength));
    copy.set(rawBody);
    return copy;
  }
  if (rawBody instanceof ArrayBuffer) {
    const copy = new Uint8Array(new ArrayBuffer(rawBody.byteLength));
    copy.set(new Uint8Array(rawBody));
    return copy;
  }
  throw new DittoWebhookVerificationError("invalid_input", "rawBody must be a string, Uint8Array, or ArrayBuffer");
}

function decodeHex32(hex: string): Uint8Array {
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function constantTimeEqual32(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== 32 || b.byteLength !== 32) return false;
  let diff = 0;
  for (let i = 0; i < 32; i++) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

/**
 * Verifies an outbound Ditto webhook using Web Crypto HMAC-SHA256 and constant-time comparison.
 * Works in Node 22+, Cloudflare Workers, Vercel Edge, Next.js, Deno, and browsers with zero dependencies.
 *
 * Signs `"${timestamp}.${rawBody}"` using `X-Ditto-Timestamp` and checks `X-Ditto-Signature-256`
 * (`sha256=<hex>`) and `X-Ditto-Event-Id`. Throws `DittoWebhookVerificationError` on any failure.
 */
export async function verifyDittoWebhook(
  options: VerifyDittoWebhookOptions,
): Promise<VerifiedDittoWebhook> {
  if (!options || typeof options !== "object") {
    throw new DittoWebhookVerificationError("invalid_input", "Verification options are required");
  }
  const { headers, rawBody, secret, toleranceSeconds = DEFAULT_TOLERANCE_SECONDS, nowMs = Date.now() } = options;
  if (typeof secret !== "string" || !secret) {
    throw new DittoWebhookVerificationError("invalid_input", "Webhook signing secret is required");
  }
  if (typeof toleranceSeconds !== "number" || !Number.isFinite(toleranceSeconds) || toleranceSeconds < 0) {
    throw new DittoWebhookVerificationError("invalid_input", "toleranceSeconds must be a non-negative finite number");
  }
  if (typeof nowMs !== "number" || !Number.isFinite(nowMs)) {
    throw new DittoWebhookVerificationError("invalid_input", "nowMs must be a finite number");
  }

  const rawSignature = getHeader(headers, WEBHOOK_SIGNATURE_HEADER)?.trim();
  if (!rawSignature) {
    throw new DittoWebhookVerificationError("missing_signature", `Missing ${WEBHOOK_SIGNATURE_HEADER} header`);
  }
  const sigMatch = HEX_SHA256_RE.exec(rawSignature);
  if (!sigMatch?.[1]) {
    throw new DittoWebhookVerificationError(
      "invalid_signature_format",
      `Invalid ${WEBHOOK_SIGNATURE_HEADER} format; expected sha256=<64-hex>`,
    );
  }

  const rawTimestamp = getHeader(headers, WEBHOOK_TIMESTAMP_HEADER)?.trim();
  if (!rawTimestamp) {
    throw new DittoWebhookVerificationError("missing_timestamp", `Missing ${WEBHOOK_TIMESTAMP_HEADER} header`);
  }
  if (!UNIX_SECONDS_RE.test(rawTimestamp)) {
    throw new DittoWebhookVerificationError(
      "invalid_timestamp",
      `Invalid ${WEBHOOK_TIMESTAMP_HEADER} header; expected Unix seconds`,
    );
  }
  const timestamp = Number.parseInt(rawTimestamp, 10);
  if (!Number.isSafeInteger(timestamp)) {
    throw new DittoWebhookVerificationError("invalid_timestamp", `Invalid ${WEBHOOK_TIMESTAMP_HEADER} value`);
  }

  const nowSeconds = Math.floor(nowMs / 1000);
  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) {
    throw new DittoWebhookVerificationError(
      "timestamp_out_of_tolerance",
      `Webhook timestamp outside ${toleranceSeconds}s tolerance`,
    );
  }

  const eventId = getHeader(headers, WEBHOOK_EVENT_ID_HEADER)?.trim();
  if (!eventId) {
    throw new DittoWebhookVerificationError("missing_event_id", `Missing ${WEBHOOK_EVENT_ID_HEADER} header`);
  }

  const bodyBytes = toBytes(rawBody);
  const prefixBytes = encoder.encode(`${rawTimestamp}.`);
  const signedPayload = new Uint8Array(new ArrayBuffer(prefixBytes.byteLength + bodyBytes.byteLength));
  signedPayload.set(prefixBytes, 0);
  signedPayload.set(bodyBytes, prefixBytes.byteLength);

  const keyBytes = encoder.encode(secret);
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const expectedMac = new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, signedPayload));
  const providedMac = decodeHex32(sigMatch[1]);

  if (!constantTimeEqual32(expectedMac, providedMac)) {
    throw new DittoWebhookVerificationError("signature_mismatch", "Webhook signature verification failed");
  }

  const event = getHeader(headers, WEBHOOK_EVENT_HEADER)?.trim() || undefined;
  return {
    valid: true,
    eventId,
    timestamp,
    ...(event !== undefined ? { event } : {}),
  };
}
