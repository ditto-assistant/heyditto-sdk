import {
  createPrfPasskey,
  evaluatePasskeyPrf,
  isWebAuthnSupported,
  PasskeyPrfError,
} from "./webauthnPrf.js"
import { type Bytes, copyBytes, randomBytes, utf8 } from "./bytes.js"
import { sha256 } from "./crypto.js"
import type { PasskeyFactorInput } from "./vault.js"

/**
 * The default WebAuthn RP ID for a vault passkey:
 * - On Ditto's own `heyditto.ai` hosts, `"heyditto.ai"` so a passkey made on one
 *   first-party host (app, preview) unlocks another.
 * - Everywhere else (including `*.heyditto.app` hosted apps, partner domains
 *   like `usefuse.io`, and `localhost`), the exact hostname so each app's
 *   passkeys stay strictly isolated to its own origin.
 */
export function vaultRpId(hostname: string): string {
  const host = hostname.toLowerCase().replace(/\.$/, "")
  return host === "heyditto.ai" || host.endsWith(".heyditto.ai")
    ? "heyditto.ai"
    : host
}

/** WebAuthn exists; PRF support is only known once the authenticator answers. */
export const passkeyVaultAvailable = (): boolean =>
  typeof location !== "undefined" &&
  (location.protocol === "https:" ||
    (location.protocol === "http:" && location.hostname === "localhost")) &&
  isWebAuthnSupported()

export interface SetupVaultPasskeyInput {
  uid: string
  userName: string
  /** Relying party display name shown by the browser/authenticator. Defaults to `rpId`. */
  rpName?: string
  /** Optional explicit WebAuthn RP ID. Defaults to `vaultRpId(location.hostname)`. */
  rpId?: string
  /** Display name for the passkey account entry. Defaults to `"<rpName> Vault"`. */
  displayName?: string
  /** Credential ids of the passkeys the vault already has. */
  exclude?: readonly string[]
  /**
   * Optional 32-byte PRF salt to reuse (e.g. from an existing passkey on the
   * same vault so multi-passkey unlock can use `eval` instead of
   * `evalByCredential`, which 1Password's extension rejects).
   */
  salt?: Bytes
}

/**
 * Create a vault passkey and read its PRF output. The output stays in RAM and
 * is turned into a key-encryption key by the vault engine; the relay receives
 * only the credential id, the salt and the resulting AES-GCM wrap.
 */
export async function setupVaultPasskey(
  input: SetupVaultPasskeyInput
): Promise<PasskeyFactorInput> {
  const salt =
    input.salt && input.salt.length === 32 ? copyBytes(input.salt) : randomBytes(32)
  const rpId = input.rpId ?? vaultRpId(location.hostname)
  const rpName = input.rpName?.trim() || rpId
  const displayName = input.displayName?.trim() || `${rpName} Vault`
  const userHandle = copyBytes(
    (await sha256(utf8(`ditto-sovereign-passkey|${input.uid}`))).subarray(0, 16)
  )
  const created = await createPrfPasskey({
    rpName,
    rpId,
    userHandle,
    userName: input.userName,
    displayName,
    salt,
    ...(input.exclude ? { exclude: input.exclude } : {}),
  })
  if (!created.prfEnabled) throw new PasskeyPrfError("prf_unavailable")
  const prfOutput =
    created.prfFirst ??
    (
      await evaluatePasskeyPrf({
        passkeys: [{ credentialId: created.credentialId, salt }],
        rpId,
      })
    ).prfOutput
  return { credentialId: created.credentialId, salt, rpId, prfOutput }
}
