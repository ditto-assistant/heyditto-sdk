import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import {
  verifyDittoWebhook,
  DittoWebhookVerificationError,
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_TIMESTAMP_HEADER,
  WEBHOOK_EVENT_ID_HEADER,
  WEBHOOK_EVENT_HEADER,
} from "@heyditto/sdk/bittensor";

function sign(secret, timestamp, body) {
  const mac = createHmac("sha256", secret)
    .update(`${timestamp}.`)
    .update(body)
    .digest("hex");
  return `sha256=${mac}`;
}

test("verifyDittoWebhook validates Web Headers, plain maps, strings, Uint8Array, and ArrayBuffer", async () => {
  const secret = "whsec_test_secret_123";
  const nowSec = 1_800_000_000;
  const body = JSON.stringify({ event_id: "evt_1", event: "bittensor.discord.message", data: { text: "hello 🌐" } });
  const sig = sign(secret, nowSec, body);

  const webHeaders = new Headers({
    [WEBHOOK_SIGNATURE_HEADER]: sig,
    [WEBHOOK_TIMESTAMP_HEADER]: String(nowSec),
    [WEBHOOK_EVENT_ID_HEADER]: "evt_1",
    [WEBHOOK_EVENT_HEADER]: "bittensor.discord.message",
  });
  const res1 = await verifyDittoWebhook({
    headers: webHeaders,
    rawBody: body,
    secret,
    nowMs: nowSec * 1000 + 5000,
  });
  assert.deepEqual(res1, {
    valid: true,
    eventId: "evt_1",
    timestamp: nowSec,
    event: "bittensor.discord.message",
  });

  // Plain lowercase Node/Express header object with uppercase hex & Uint8Array body
  const bytes = new TextEncoder().encode(body);
  const res2 = await verifyDittoWebhook({
    headers: {
      "x-ditto-signature-256": sig.replace("sha256=", "sha256=").slice(0, 7) + sig.slice(7).toUpperCase(),
      "x-ditto-timestamp": [String(nowSec)],
      "x-ditto-event-id": "evt_1",
    },
    rawBody: bytes,
    secret,
    nowMs: nowSec * 1000,
  });
  assert.deepEqual(res2, {
    valid: true,
    eventId: "evt_1",
    timestamp: nowSec,
  });

  // Subarray view over larger ArrayBuffer (ensures byteOffset/byteLength respected)
  const padded = new Uint8Array(bytes.byteLength + 10);
  padded.set(bytes, 4);
  const slice = padded.subarray(4, 4 + bytes.byteLength);
  const res3 = await verifyDittoWebhook({
    headers: webHeaders,
    rawBody: slice,
    secret,
    nowMs: nowSec * 1000,
  });
  assert.equal(res3.valid, true);

  // Raw ArrayBuffer
  const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const res4 = await verifyDittoWebhook({
    headers: webHeaders,
    rawBody: buf,
    secret,
    nowMs: nowSec * 1000,
  });
  assert.equal(res4.valid, true);
});

test("verifyDittoWebhook rejects bad signatures, tampered body/timestamp, replay skew, and malformed headers", async () => {
  const secret = "whsec_secret";
  const nowSec = 1_800_000_000;
  const body = '{"ok":true}';
  const sig = sign(secret, nowSec, body);
  const baseHeaders = {
    [WEBHOOK_SIGNATURE_HEADER]: sig,
    [WEBHOOK_TIMESTAMP_HEADER]: String(nowSec),
    [WEBHOOK_EVENT_ID_HEADER]: "evt_1",
  };

  // Tampered body
  await assert.rejects(
    verifyDittoWebhook({ headers: baseHeaders, rawBody: '{"ok":false}', secret, nowMs: nowSec * 1000 }),
    e => e instanceof DittoWebhookVerificationError && e.code === "signature_mismatch",
  );

  // Wrong secret
  await assert.rejects(
    verifyDittoWebhook({ headers: baseHeaders, rawBody: body, secret: "whsec_other", nowMs: nowSec * 1000 }),
    e => e instanceof DittoWebhookVerificationError && e.code === "signature_mismatch",
  );

  // Tampered timestamp (reusing signature from nowSec with nowSec+1)
  await assert.rejects(
    verifyDittoWebhook({
      headers: { ...baseHeaders, [WEBHOOK_TIMESTAMP_HEADER]: String(nowSec + 1) },
      rawBody: body,
      secret,
      nowMs: nowSec * 1000,
    }),
    e => e instanceof DittoWebhookVerificationError && e.code === "signature_mismatch",
  );

  // Expired timestamp (outside default 300s tolerance)
  await assert.rejects(
    verifyDittoWebhook({ headers: baseHeaders, rawBody: body, secret, nowMs: (nowSec + 301) * 1000 }),
    e => e instanceof DittoWebhookVerificationError && e.code === "timestamp_out_of_tolerance",
  );

  // Future timestamp outside tolerance
  await assert.rejects(
    verifyDittoWebhook({ headers: baseHeaders, rawBody: body, secret, nowMs: (nowSec - 301) * 1000 }),
    e => e instanceof DittoWebhookVerificationError && e.code === "timestamp_out_of_tolerance",
  );

  // Custom tolerance
  const okWithCustom = await verifyDittoWebhook({
    headers: baseHeaders,
    rawBody: body,
    secret,
    toleranceSeconds: 600,
    nowMs: (nowSec + 500) * 1000,
  });
  assert.equal(okWithCustom.valid, true);

  // Missing / malformed headers
  await assert.rejects(
    verifyDittoWebhook({ headers: { ...baseHeaders, [WEBHOOK_SIGNATURE_HEADER]: "" }, rawBody: body, secret, nowMs: nowSec * 1000 }),
    e => e instanceof DittoWebhookVerificationError && e.code === "missing_signature",
  );
  await assert.rejects(
    verifyDittoWebhook({ headers: { ...baseHeaders, [WEBHOOK_SIGNATURE_HEADER]: "md5=deadbeef" }, rawBody: body, secret, nowMs: nowSec * 1000 }),
    e => e instanceof DittoWebhookVerificationError && e.code === "invalid_signature_format",
  );
  await assert.rejects(
    verifyDittoWebhook({ headers: { ...baseHeaders, [WEBHOOK_TIMESTAMP_HEADER]: "not-a-num" }, rawBody: body, secret, nowMs: nowSec * 1000 }),
    e => e instanceof DittoWebhookVerificationError && e.code === "invalid_timestamp",
  );
  await assert.rejects(
    verifyDittoWebhook({ headers: { ...baseHeaders, [WEBHOOK_EVENT_ID_HEADER]: "   " }, rawBody: body, secret, nowMs: nowSec * 1000 }),
    e => e instanceof DittoWebhookVerificationError && e.code === "missing_event_id",
  );
  // Duplicate conflicting header keys in plain object
  await assert.rejects(
    verifyDittoWebhook({
      headers: {
        ...baseHeaders,
        [WEBHOOK_TIMESTAMP_HEADER]: [String(nowSec), String(nowSec)],
      },
      rawBody: body,
      secret,
      nowMs: nowSec * 1000,
    }),
    e => e instanceof DittoWebhookVerificationError && e.code === "missing_timestamp",
  );
  // Invalid options
  await assert.rejects(
    verifyDittoWebhook({ headers: baseHeaders, rawBody: body, secret: "" }),
    e => e instanceof DittoWebhookVerificationError && e.code === "invalid_input",
  );
  await assert.rejects(
    verifyDittoWebhook({ headers: baseHeaders, rawBody: body, secret, toleranceSeconds: -1 }),
    e => e instanceof DittoWebhookVerificationError && e.code === "invalid_input",
  );
});
