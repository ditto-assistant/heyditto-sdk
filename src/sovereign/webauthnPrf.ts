/** Base64url and the WebAuthn PRF calls a vault passkey needs. */

export function encodeBase64URL(buffer: ArrayBuffer | Uint8Array): string {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer)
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
  prf?: { enabled?: boolean; results?: { first?: ArrayBuffer } }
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
  const first = results.prf?.results?.first
  if (!first || first.byteLength < 32) return null
  const out = new Uint8Array(new ArrayBuffer(first.byteLength))
  out.set(new Uint8Array(first))
  return out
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
    credentialId: encodeBase64URL(cred.rawId),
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
  const extensions: PrfClientInputs = {
    prf:
      others.length === 0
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
  return { credentialId: encodeBase64URL(cred.rawId), prfOutput: first }
}
