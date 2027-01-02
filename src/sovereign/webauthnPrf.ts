/** Base64url and the WebAuthn PRF calls a vault passkey needs. */

export function encodeBase64URL(
  buffer: ArrayBuffer | ArrayBufferView | readonly number[]
): string {
  const bytes = ArrayBuffer.isView(buffer)
    ? new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
    : Array.isArray(buffer)
      ? Uint8Array.from(buffer)
      : new Uint8Array(buffer)
  let binary = ""
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!)
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

export function decodeBase64URL(input: string): Uint8Array<ArrayBuffer> {
  const normalized = input.replace(/-/g, "+").replace(/_/g, "/")
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4)
  const binary = atob(padded)
  const buffer = new ArrayBuffer(binary.length)
  const out = new Uint8Array(buffer)
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i)
  }
  return out
}

export function isWebAuthnSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof navigator !== "undefined" &&
    typeof window.PublicKeyCredential === "function" &&
    typeof navigator.credentials?.create === "function" &&
    typeof navigator.credentials?.get === "function"
  )
}

// ---------------------------------------------------------------------------
// WebAuthn PRF (`extensions.prf`) for Sovereign Memory vault unlock
// ---------------------------------------------------------------------------

/** The PRF extension shapes, kept local so older DOM typings still compile. */
interface PrfClientInputs {
  prf: {
    eval?: { first: BufferSource }
    evalByCredential?: Record<string, { first: BufferSource }>
  }
}
interface PrfClientOutputs {
  prf?: { enabled?: boolean; results?: { first?: unknown } }
}

/**
 * Normalize a WebAuthn PRF output into a fresh ArrayBuffer-backed `Uint8Array`.
 *
 * Accepts spec-compliant `ArrayBuffer` / `ArrayBufferView` (including cross-realm
 * instances from browser extensions and subarray views with a non-zero
 * `byteOffset`), as well as the plain `number[]` byte array returned by the
 * 1Password browser extension (1Password FS-5593). Returns `null` for any
 * malformed, detached, or < 32-byte value without throwing.
 */
export function normalizePrfBytes(value: unknown): Uint8Array<ArrayBuffer> | null {
  if (!value) return null
  try {
    if (ArrayBuffer.isView(value)) {
      if (value.byteLength < 32) return null
      const out = new Uint8Array(new ArrayBuffer(value.byteLength))
      out.set(new Uint8Array(value.buffer, value.byteOffset, value.byteLength))
      return out
    }
    if (
      value instanceof ArrayBuffer ||
      Object.prototype.toString.call(value) === "[object ArrayBuffer]"
    ) {
      const buf = value as ArrayBuffer
      if (typeof buf.byteLength !== "number" || buf.byteLength < 32) return null
      const out = new Uint8Array(new ArrayBuffer(buf.byteLength))
      out.set(new Uint8Array(buf))
      return out
    }
    if (Array.isArray(value)) {
      if (value.length < 32) return null
      const out = new Uint8Array(new ArrayBuffer(value.length))
      for (let i = 0; i < value.length; i += 1) {
        if (!(i in value)) return null
        const n = value[i]
        if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > 255) {
          return null
        }
        out[i] = n
      }
      return out
    }
  } catch {
    return null
  }
  return null
}

function sameSalt(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

export class PasskeyPrfError extends Error {
  constructor(
    readonly code:
      | "unsupported"
      | "cancelled"
      | "prf_unavailable"
      | "already_added",
    message: string = code
  ) {
    super(message)
    this.name = "PasskeyPrfError"
  }
}

/**
 * With `evalByCredential` too, the result is in `results`: WebAuthn returns the
 * one for the passkey that was used, and has no output keyed by credential.
 */
function prfOutput(cred: PublicKeyCredential): Uint8Array<ArrayBuffer> | null {
  const results = cred.getClientExtensionResults() as PrfClientOutputs
  return normalizePrfBytes(results.prf?.results?.first)
}

/**
 * Create a passkey that will unlock this account's Sovereign Memory vault.
 *
 * The credential is local to the authenticator: the challenge is random and
 * nothing is registered with the relay, because the passkey's only job here is
 * to evaluate a PRF. Some authenticators already return the PRF output at
 * creation; the rest need one `evaluatePasskeyPrf` call.
 */
export async function createPrfPasskey(options: {
  rpName: string
  rpId?: string
  userHandle: Uint8Array<ArrayBuffer>
  userName: string
  displayName: string
  salt: Uint8Array<ArrayBuffer>
  /**
   * The vault's other passkeys. A password manager that holds one of them would
   * replace it, because they share a user handle, so it has to refuse instead.
   */
  exclude?: readonly string[]
}): Promise<{
  credentialId: string
  prfEnabled: boolean
  prfFirst: Uint8Array<ArrayBuffer> | null
}> {
  if (!isWebAuthnSupported()) throw new PasskeyPrfError("unsupported")
  const challenge = new Uint8Array(new ArrayBuffer(32))
  crypto.getRandomValues(challenge)
  const extensions: PrfClientInputs = { prf: { eval: { first: options.salt } } }
  const rp: PublicKeyCredentialRpEntity =
    options.rpId !== undefined
      ? { name: options.rpName, id: options.rpId }
      : { name: options.rpName }
  let cred: PublicKeyCredential | null
  try {
    cred = (await navigator.credentials.create({
      publicKey: {
        challenge,
        rp,
        user: {
          id: options.userHandle,
          name: options.userName,
          displayName: options.displayName,
        },
        pubKeyCredParams: [
          { type: "public-key", alg: -7 },
          { type: "public-key", alg: -257 },
        ],
        authenticatorSelection: {
          residentKey: "preferred",
          userVerification: "required",
        },
        excludeCredentials: (options.exclude ?? []).map((id) => ({
          type: "public-key",
          id: decodeBase64URL(id),
        })),
        timeout: 120_000,
        extensions: extensions as AuthenticationExtensionsClientInputs,
      },
    })) as PublicKeyCredential | null
  } catch (error) {
    if (error instanceof DOMException && error.name === "NotAllowedError")
      throw new PasskeyPrfError("cancelled")
    if (error instanceof DOMException && error.name === "InvalidStateError")
      throw new PasskeyPrfError("already_added")
    throw error
  }
  if (!cred) throw new PasskeyPrfError("cancelled")
  const results = cred.getClientExtensionResults() as PrfClientOutputs
  const first = prfOutput(cred)
  return {
    credentialId: cred.rawId ? encodeBase64URL(cred.rawId) : cred.id,
    prfEnabled: results.prf?.enabled === true || first !== null,
    prfFirst: first,
  }
}

/**
 * Evaluate the PRF of whichever of these passkeys the person uses. The output
 * never leaves the device.
 */
export async function evaluatePasskeyPrf(options: {
  passkeys: readonly { credentialId: string; salt: Uint8Array<ArrayBuffer> }[]
  rpId?: string
}): Promise<{ credentialId: string; prfOutput: Uint8Array<ArrayBuffer> }> {
  if (!isWebAuthnSupported()) throw new PasskeyPrfError("unsupported")
  const challenge = new Uint8Array(new ArrayBuffer(32))
  crypto.getRandomValues(challenge)
  const [only, ...others] = options.passkeys
  if (!only) throw new PasskeyPrfError("unsupported")
  // Prefer `eval` whenever there is one passkey OR every candidate shares the
  // same salt: 1Password's browser extension rejects `evalByCredential` with
  // NotAllowedError even when `eval` succeeds.
  const sharedSalt = others.every((p) => sameSalt(p.salt, only.salt))
  const extensions: PrfClientInputs = {
    prf: sharedSalt
      ? { eval: { first: only.salt } }
      : {
          evalByCredential: Object.fromEntries(
            options.passkeys.map(({ credentialId, salt }) => [
              credentialId,
              { first: salt },
            ])
          ),
        },
  }
  const publicKey: PublicKeyCredentialRequestOptions = {
    challenge,
    allowCredentials: options.passkeys.map(({ credentialId }) => ({
      type: "public-key",
      id: decodeBase64URL(credentialId),
    })),
    userVerification: "required",
    timeout: 120_000,
    extensions: extensions as AuthenticationExtensionsClientInputs,
    ...(options.rpId !== undefined ? { rpId: options.rpId } : {}),
  }
  let cred: PublicKeyCredential | null
  try {
    cred = (await navigator.credentials.get({
      publicKey,
    })) as PublicKeyCredential | null
  } catch (error) {
    if (error instanceof DOMException && error.name === "NotAllowedError")
      throw new PasskeyPrfError("cancelled")
    throw error
  }
  if (!cred) throw new PasskeyPrfError("cancelled")
  const first = prfOutput(cred)
  if (!first) throw new PasskeyPrfError("prf_unavailable")
  return {
    credentialId: cred.rawId ? encodeBase64URL(cred.rawId) : cred.id,
    prfOutput: first,
  }
}
