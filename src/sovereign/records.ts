import { zeroize } from "./bytes.js"
import { generateRecoveryCode, wireBytes } from "./crypto.js"
import { withDeviceLock } from "./deviceLock.js"
import type { LogicalOp } from "./dse1.js"
import {
  createBrowserDeviceStore,
  requestPersistentStorage,
  type SovereignDeviceStore,
} from "./opfsStore.js"
import {
  passkeyVaultAvailable,
  setupVaultPasskey,
  vaultRpId,
} from "./passkey.js"
import {
  addVaultPasskey,
  removeVaultPasskey,
  vaultPasskeys,
} from "./passkeys.js"
import { type UnlockRequest, withVaultFactor } from "./unlock.js"
import {
  deviceStanding,
  enrollSovereignVault,
  type PasskeyFactorInput,
  pullAndMerge,
  pushMemories,
  restoreWithFactor,
  VaultError,
} from "./vault.js"
import type {
  Keybag,
  PasskeyWire,
  PullResponse,
  SovereignStatus,
  SovereignTransport,
} from "./wire.js"

/**
 * - `new`: this user has no vault. Call `setUp`.
 * - `locked`: a vault exists, and this browser can't open it. Call `restore`.
 * - `ready`: this browser can read and write.
 */
export type EncryptedRecordsState = "new" | "locked" | "ready"

export interface EncryptedRecord {
  id: string
  value: Record<string, unknown>
  updatedAt: number
}

export interface PasskeyBrandingOptions {
  /** Relying party name shown in the browser passkey prompt (e.g. "Sovereign Chat"). */
  rpName?: string
  /** Display name for the passkey entry (e.g. "Sovereign Chat Vault"). */
  displayName?: string
  /** Optional explicit WebAuthn RP ID. Defaults to `vaultRpId(location.hostname)`. */
  rpId?: string
  /** Human-readable account label in the authenticator (defaults to `userId`). */
  userName?: string
}

export interface EncryptedRecordsOptions {
  /**
   * The canonical vault subject ID that the relay knows. For Ditto Apps using
   * zero-PII partner auth, use `sovereignSubjectId(appId, externalUserId)`.
   */
  userId: string
  transport: SovereignTransport
  /** Names the set of records. Changing it later hides what is stored. */
  collection?: string
  store?: SovereignDeviceStore
  /** Default passkey branding/RP settings for WebAuthn PRF ceremonies. */
  passkey?: PasskeyBrandingOptions
}

export interface SetUpPasskeyOptions extends PasskeyBrandingOptions {
  /** Optional pre-created passkey factor (useful in tests or custom WebAuthn flows). */
  factor?: PasskeyFactorInput
}

export type SetUpVaultInput =
  | {
      /** Create a purely-passkey vault (passphrase optional). */
      passkey: true | SetUpPasskeyOptions
      passphrase?: string
    }
  | {
      /** Create a passphrase vault (passkey optional). */
      passphrase: string
      passkey?: true | SetUpPasskeyOptions
    }

export interface SetUpVaultResult {
  recoveryCode: string
  deviceId: string
  namespaceId: string | null
  passkeyCredentialId?: string
  rpId?: string
}

export type RestoreVaultInput =
  | { passkey: true | { rpId?: string } }
  | { passphrase: string }
  | { recoveryCode: string }

export interface RelayInspection {
  status: SovereignStatus
  keybag: Keybag | null
  namespaceId: string | null
  envelopes: PullResponse["envelopes"]
  currentEpoch: number
  totalCiphertextBytes: number
}

/**
 * Build the canonical app-scoped Sovereign Memory subject ID
 * (`sov:<appId>:<externalUserId>`), guaranteeing strict tenant isolation across
 * Ditto Apps without storing any PII.
 */
export function sovereignSubjectId(appId: string, externalUserId: string): string {
  const cleanApp = appId.trim()
  const cleanUser = externalUserId.trim()
  if (!cleanApp || cleanApp.includes(":"))
    throw new Error("Invalid Ditto appId for Sovereign subject")
  if (!cleanUser || cleanUser.length > 128)
    throw new Error("Invalid externalUserId for Sovereign subject")
  return `sov:${cleanApp}:${cleanUser}`
}

/**
 * Encrypted records that sync through a Sovereign Memory relay (`/api/v6/sovereign`).
 * Supports purely-passkey (WebAuthn PRF) vaults, optional passphrases, recovery
 * codes, multi-passkey management, cross-device sync, and ciphertext inspection.
 */
export function createEncryptedRecords(options: EncryptedRecordsOptions) {
  const { userId: uid, transport, collection = "records" } = options
  const store = options.store ?? createBrowserDeviceStore()
  const defaultPasskey = options.passkey
  const locked = <T>(work: () => Promise<T>) => withDeviceLock(uid, work)
  const common = { uid, transport, store }

  const isReady = async () => {
    const device = await store.loadDevice(uid)
    return !!device && (await deviceStanding(store, device)) === "confirmed"
  }
  const requireReady = async () => {
    if (!(await isReady())) throw new VaultError("not_enrolled_here")
  }
  const write = (ops: LogicalOp[]) =>
    locked(async () => {
      await requireReady()
      // Read first, so that this write is dated after everything already there.
      await pullAndMerge(common)
      await pushMemories({ ...common, kgId: collection, ops })
    })

  const resolveUnlockRequest = (input?: RestoreVaultInput): UnlockRequest => {
    if (!input || "passkey" in input) {
      const explicitRpId =
        input && "passkey" in input && typeof input.passkey === "object"
          ? input.passkey.rpId
          : defaultPasskey?.rpId
      return explicitRpId !== undefined
        ? { kind: "passkey", rpId: explicitRpId }
        : { kind: "passkey" }
    }
    if ("passphrase" in input)
      return { kind: "passphrase", passphrase: input.passphrase }
    return { kind: "recovery", code: input.recoveryCode }
  }

  return {
    /** Whether WebAuthn is available in this browser context. */
    passkeyAvailable: () => passkeyVaultAvailable(),

    async state(): Promise<EncryptedRecordsState> {
      if (await isReady()) return "ready"
      return (await transport.status(uid)).enrolled ? "locked" : "new"
    },

    async deviceId(): Promise<string | null> {
      const device = await store.loadDevice(uid)
      return device?.deviceId ?? null
    },

    /**
     * Create the vault. Supports purely-passkey setup (`{ passkey: true }`),
     * passkey + passphrase, or passphrase-only. Show the returned recovery code
     * once as an offline backup.
     */
    async setUp(input: SetUpVaultInput): Promise<SetUpVaultResult> {
      const recoveryCode = generateRecoveryCode()
      await requestPersistentStorage()
      let passkeyFactor: PasskeyFactorInput | undefined
      let ownedPrf = false
      if (input.passkey) {
        const cfg = typeof input.passkey === "object" ? input.passkey : {}
        if (cfg.factor) {
          passkeyFactor = cfg.factor
        } else {
          const rpId = cfg.rpId ?? defaultPasskey?.rpId
          const rpName = cfg.rpName ?? defaultPasskey?.rpName
          const displayName = cfg.displayName ?? defaultPasskey?.displayName
          const userName = cfg.userName ?? defaultPasskey?.userName ?? uid
          passkeyFactor = await setupVaultPasskey({
            uid,
            userName,
            ...(rpId !== undefined ? { rpId } : {}),
            ...(rpName !== undefined ? { rpName } : {}),
            ...(displayName !== undefined ? { displayName } : {}),
          })
          ownedPrf = true
        }
      }
      try {
        const enrolled = await locked(() =>
          enrollSovereignVault({
            ...common,
            platform: "web",
            kgId: collection,
            recoveryCode,
            ...(input.passphrase ? { passphrase: input.passphrase } : {}),
            ...(passkeyFactor ? { passkey: passkeyFactor } : {}),
          })
        )
        return {
          recoveryCode,
          deviceId: enrolled.deviceId,
          namespaceId: enrolled.namespaceId,
          ...(passkeyFactor
            ? {
                passkeyCredentialId: passkeyFactor.credentialId,
                rpId: passkeyFactor.rpId,
              }
            : {}),
        }
      } finally {
        if (ownedPrf && passkeyFactor) zeroize(passkeyFactor.prfOutput)
      }
    },

    /**
     * Open the vault in a new or cleared browser with passkey, passphrase, or
     * recovery code, and download + decrypt all records.
     */
    async restore(
      input: RestoreVaultInput
    ): Promise<{ restored: number; deviceId: string }> {
      await requestPersistentStorage()
      const bag = await transport.keybag()
      const req = resolveUnlockRequest(input)
      return withVaultFactor(bag, uid, req, (factor) =>
        locked(async () => {
          const { restored, deviceId } = await restoreWithFactor(
            { ...common, platform: "web", kgIds: [collection] },
            bag,
            factor
          )
          return { restored, deviceId }
        })
      )
    },

    /** Verified passkeys registered on this vault. */
    async passkeys(): Promise<PasskeyWire[]> {
      const bag = await transport.keybag()
      return (await vaultPasskeys(bag, uid)).passkeys
    },

    /**
     * Register an additional passkey (up to 10) on this vault. Requires an
     * existing unlock factor (defaults to an existing passkey) to sign the
     * updated passkey list with the root identity key.
     */
    async addPasskey(input: {
      name: string
      rpName?: string
      displayName?: string
      rpId?: string
      userName?: string
      factor?: PasskeyFactorInput
      unlockWith?: RestoreVaultInput
    }): Promise<PasskeyWire[]> {
      await requireReady()
      const bag = await transport.keybag()
      const existing = (await vaultPasskeys(bag, uid)).passkeys
      let added = input.factor
      let owned = false
      if (!added) {
        const rpId = input.rpId ?? defaultPasskey?.rpId
        const rpName = input.rpName ?? defaultPasskey?.rpName
        const displayName = input.displayName ?? defaultPasskey?.displayName
        const userName = input.userName ?? defaultPasskey?.userName ?? uid
        const existingSalt = existing[0]?.salt
          ? (() => {
              try {
                const decoded = wireBytes(existing[0]!.salt)
                return decoded.length === 32 ? decoded : undefined
              } catch {
                return undefined
              }
            })()
          : undefined
        added = await setupVaultPasskey({
          uid,
          userName,
          exclude: existing.map((p) => p.credentialId),
          ...(existingSalt ? { salt: existingSalt } : {}),
          ...(rpId !== undefined ? { rpId } : {}),
          ...(rpName !== undefined ? { rpName } : {}),
          ...(displayName !== undefined ? { displayName } : {}),
        })
        owned = true
      }
      try {
        const updated = await withVaultFactor(
          bag,
          uid,
          resolveUnlockRequest(input.unlockWith),
          (unlock) =>
            locked(() =>
              addVaultPasskey(common, bag, unlock, {
                ...added!,
                name: input.name,
              })
            )
        )
        return updated.passkeys
      } finally {
        if (owned && added) zeroize(added.prfOutput)
      }
    },

    /** Remove a passkey from the signed passkey list. */
    async removePasskey(
      credentialId: string,
      unlockWith?: RestoreVaultInput
    ): Promise<PasskeyWire[]> {
      await requireReady()
      const bag = await transport.keybag()
      const updated = await withVaultFactor(
        bag,
        uid,
        resolveUnlockRequest(unlockWith),
        (unlock) =>
          locked(() => removeVaultPasskey(common, bag, unlock, credentialId))
      )
      return updated.passkeys
    },

    /** Encrypt records here and send them. An existing ID is replaced. */
    save: (...records: { id: string; value: Record<string, unknown> }[]) =>
      write(records.map(({ id, value }) => ({ id, value }))),

    remove: (...ids: string[]) =>
      write(ids.map((id) => ({ id, value: null, deleted: true }))),

    /** Fetch what other devices saved. The relay sends no notifications. */
    sync: () =>
      locked(async () => {
        await requireReady()
        return pullAndMerge(common)
      }),

    /** What this browser holds, decrypted, newest first. Works offline. */
    async list(): Promise<EncryptedRecord[]> {
      await requireReady()
      const namespaceId = (await store.loadState(uid)).namespaces[collection]
      return (await store.readMemories(uid))
        .flatMap((row) =>
          row.namespaceId === namespaceId && !row.deleted && row.value
            ? [{ id: row.id, value: row.value, updatedAt: row.updatedAt }]
            : []
        )
        .sort((a, b) => b.updatedAt - a.updatedAt)
    },

    /**
     * Inspect the exact raw ciphertext stored on the relay: status, keybag,
     * and every raw base64 CBOR envelope for this collection's namespace.
     * Useful for proving zero plaintext ever reaches the server.
     */
    async inspectRelay(): Promise<RelayInspection> {
      const status = await transport.status(uid)
      if (!status.enrolled) {
        return {
          status,
          keybag: null,
          namespaceId: null,
          envelopes: [],
          currentEpoch: 0,
          totalCiphertextBytes: 0,
        }
      }
      const keybag = await transport.keybag()
      const localState = await store.loadState(uid)
      const namespaceId =
        localState.namespaces[collection] ??
        status.namespaces[0]?.namespaceId ??
        null
      const envelopes: PullResponse["envelopes"] = []
      let currentEpoch = 0
      if (namespaceId) {
        let cursor = 0
        for (;;) {
          const page = await transport.pull(namespaceId, cursor, 200)
          currentEpoch = page.currentEpoch
          envelopes.push(...page.envelopes)
          if (page.envelopes.length < 200 || page.nextCursor <= cursor) break
          cursor = page.nextCursor
        }
      }
      const totalCiphertextBytes = envelopes.reduce(
        (sum, env) => sum + Math.floor((env.envelope.length * 3) / 4),
        0
      )
      return {
        status,
        keybag,
        namespaceId,
        envelopes,
        currentEpoch,
        totalCiphertextBytes,
      }
    },

    /** Resolved WebAuthn RP ID for the current origin (or explicit override). */
    rpId: () =>
      defaultPasskey?.rpId ??
      (typeof location !== "undefined" ? vaultRpId(location.hostname) : ""),

    /**
     * Remove the keys and records from this browser only. The encrypted copy
     * stays on the relay, and `restore` brings it back.
     */
    forgetThisBrowser: () => locked(() => store.wipe(uid)),
  }
}

export type EncryptedRecords = ReturnType<typeof createEncryptedRecords>
