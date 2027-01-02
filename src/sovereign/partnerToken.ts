/**
 * Short-lived HS256 bearer token helpers for partner-issued Sovereign Memory
 * sessions. Partner backends sign these with their Ditto Developer App client
 * secret (`DITTO_OIDC_CLIENT_SECRET`) using opaque, identity-provider-agnostic
 * end-user IDs (wallet address, Google sub, email-OTP account ID, or anonymous
 * vault handle). Zero PII is required in the token or subject ID.
 */
import { sovereignSubjectId } from "./records.js"
import { fromB64u, fromUtf8, toB64u, utf8 } from "./bytes.js"

export const DEFAULT_SOVEREIGN_AUDIENCE = "https://api.heyditto.ai/api/v6/sovereign"
export const DEFAULT_PARTNER_TOKEN_TTL_SECONDS = 900

export interface SovereignPartnerTokenInput {
  /** Ditto Developer App ID (e.g. `sovereign-chat-abc123`). */
  appId: string
  /** Ditto Developer App client secret (`DITTO_OIDC_CLIENT_SECRET`). */
  clientSecret: string
  /** Opaque partner user ID (wallet, Google sub, email-OTP id, etc.). */
  externalUserId: string
  /** Token lifetime in seconds (default 900 = 15m, clamped to 60..3600). */
  ttlSeconds?: number
  /** Target audience (default `https://api.heyditto.ai/api/v6/sovereign`). */
  audience?: string
  /** Override current UNIX time in seconds (for deterministic tests). */
  nowSeconds?: number
}

export interface SovereignPartnerTokenClaims {
  iss: string
  sub: string
  aud: string
  app_id: string
  ext_sub: string
  iat: number
  exp: number
}

export interface MintedSovereignPartnerToken {
  token: string
  subjectId: string
  expiresAt: number
  claims: SovereignPartnerTokenClaims
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  if (!secret || secret.length < 16) {
    throw new Error("clientSecret must be at least 16 characters")
  }
  return crypto.subtle.importKey(
    "raw",
    utf8(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  )
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) {
    diff |= a[i]! ^ b[i]!
  }
  return diff === 0
}

/**
 * Mint a short-lived HS256 JWT authorizing one partner end user to access
 * their isolated Sovereign Memory vault (`sov:<appId>:<externalUserId>`).
 */
export async function mintSovereignPartnerToken(
  input: SovereignPartnerTokenInput
): Promise<MintedSovereignPartnerToken> {
  const subjectId = sovereignSubjectId(input.appId, input.externalUserId)
  const ttl = Math.max(
    60,
    Math.min(3600, Math.floor(input.ttlSeconds ?? DEFAULT_PARTNER_TOKEN_TTL_SECONDS))
  )
  const now = Math.floor(input.nowSeconds ?? Date.now() / 1000)
  const exp = now + ttl
  const claims: SovereignPartnerTokenClaims = {
    iss: input.appId,
    sub: subjectId,
    aud: input.audience ?? DEFAULT_SOVEREIGN_AUDIENCE,
    app_id: input.appId,
    ext_sub: input.externalUserId,
    iat: now,
    exp,
  }
  const headerB64 = toB64u(utf8(JSON.stringify({ alg: "HS256", typ: "JWT" })))
  const payloadB64 = toB64u(utf8(JSON.stringify(claims)))
  const signingInput = `${headerB64}.${payloadB64}`
  const key = await importHmacKey(input.clientSecret)
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, utf8(signingInput)))
  return {
    token: `${signingInput}.${toB64u(sig)}`,
    subjectId,
    expiresAt: exp * 1000,
    claims,
  }
}

/**
 * Verify a partner-issued Sovereign Memory HS256 JWT and return its validated
 * claims. Returns `null` on invalid signature, expiry, or malformed claims.
 */
export async function verifySovereignPartnerToken(
  token: string,
  options: {
    appId: string
    clientSecret: string
    audience?: string
    nowSeconds?: number
    clockSkewSeconds?: number
  }
): Promise<SovereignPartnerTokenClaims | null> {
  const parts = token.split(".")
  if (parts.length !== 3) return null
  const [headerB64, payloadB64, sigB64] = parts
  if (!headerB64 || !payloadB64 || !sigB64) return null

  let header: { alg?: unknown; typ?: unknown }
  let claims: Partial<SovereignPartnerTokenClaims>
  try {
    header = JSON.parse(fromUtf8(fromB64u(headerB64)))
    claims = JSON.parse(fromUtf8(fromB64u(payloadB64)))
  } catch {
    return null
  }
  if (header.alg !== "HS256") return null

  const key = await importHmacKey(options.clientSecret)
  const expectedSig = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, utf8(`${headerB64}.${payloadB64}`))
  )
  let actualSig: Uint8Array
  try {
    actualSig = fromB64u(sigB64)
  } catch {
    return null
  }
  if (!timingSafeEqual(expectedSig, actualSig)) return null

  const expectedAud = options.audience ?? DEFAULT_SOVEREIGN_AUDIENCE
  if (
    claims.iss !== options.appId ||
    claims.app_id !== options.appId ||
    claims.aud !== expectedAud ||
    typeof claims.ext_sub !== "string" ||
    typeof claims.sub !== "string" ||
    typeof claims.iat !== "number" ||
    typeof claims.exp !== "number"
  ) {
    return null
  }

  let expectedSub: string
  try {
    expectedSub = sovereignSubjectId(options.appId, claims.ext_sub)
  } catch {
    return null
  }
  if (claims.sub !== expectedSub) return null

  const now = Math.floor(options.nowSeconds ?? Date.now() / 1000)
  const skew = options.clockSkewSeconds ?? 30
  if (claims.exp + skew < now || claims.iat - skew > now) return null

  return claims as SovereignPartnerTokenClaims
}
