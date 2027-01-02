import {
  createEncryptedRecords,
  createHttpTransport,
  PasskeyPrfError,
  VaultError,
  vaultRpId,
  type EncryptedRecord,
  type EncryptedRecords,
  type EncryptedRecordsState,
  type PasskeyWire,
  type RelayInspection,
} from "@heyditto/sdk/sovereign"

declare const __SOVEREIGN_CHAT_API_BASE__: string

interface ChatMessage {
  role: "user" | "assistant"
  content: string
  at: number
  model?: string
  latencyMs?: number
}

interface ChatThread {
  title: string
  createdAt: number
  updatedAt: number
  messages: ChatMessage[]
}

interface ChatThreadRecord {
  id: string
  value: ChatThread
  updatedAt: number
}

function asChatThread(rec: EncryptedRecord): ChatThreadRecord | null {
  const v = rec.value as Partial<ChatThread> | null
  if (!v || !Array.isArray(v.messages)) return null
  return {
    id: rec.id,
    updatedAt: rec.updatedAt,
    value: {
      title: typeof v.title === "string" ? v.title : "Untitled chat",
      createdAt: typeof v.createdAt === "number" ? v.createdAt : rec.updatedAt,
      updatedAt: typeof v.updatedAt === "number" ? v.updatedAt : rec.updatedAt,
      messages: v.messages as ChatMessage[],
    },
  }
}

function currentRpId(): string {
  return vaultRpId(window.location.hostname)
}

interface SessionInfo {
  token: string
  subjectId: string
  expiresAt: number
  appId: string
  endpointSlug: string
  model: string
  relayUrl: string
  relayMode: "ditto_prod" | "kv_preview_relay"
}

const VAULT_STORAGE_KEY = "ditto_sovereign_chat_vault_id"

function getApiBase(): string {
  const meta = document
    .querySelector('meta[name="sovereign-chat-api"]')
    ?.getAttribute("content")
  const candidate =
    meta && !meta.includes("__API_BASE__")
      ? meta
      : typeof __SOVEREIGN_CHAT_API_BASE__ === "string"
        ? __SOVEREIGN_CHAT_API_BASE__
        : window.location.origin
  return candidate.replace(/\/+$/, "")
}

function randomVaultId(): string {
  const bytes = new Uint8Array(12)
  crypto.getRandomValues(bytes)
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")
  return `v_${hex}`
}

function resolveVaultId(): string {
  const url = new URL(window.location.href)
  const fromQuery = url.searchParams.get("vault")?.trim()
  if (fromQuery && /^[a-zA-Z0-9_-]{8,64}$/.test(fromQuery)) {
    localStorage.setItem(VAULT_STORAGE_KEY, fromQuery)
    return fromQuery
  }
  const saved = localStorage.getItem(VAULT_STORAGE_KEY)?.trim()
  if (saved && /^[a-zA-Z0-9_-]{8,64}$/.test(saved)) {
    url.searchParams.set("vault", saved)
    window.history.replaceState({}, "", url.toString())
    return saved
  }
  const fresh = randomVaultId()
  localStorage.setItem(VAULT_STORAGE_KEY, fresh)
  url.searchParams.set("vault", fresh)
  window.history.replaceState({}, "", url.toString())
  return fresh
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
}

function friendlyError(err: unknown): string {
  if (err instanceof PasskeyPrfError) {
    if (err.code === "cancelled") return "Passkey prompt was cancelled. Try again when ready."
    if (err.code === "prf_unavailable") {
      return "This browser or authenticator did not return a WebAuthn PRF secret. Use Chrome/Safari/Edge with Face ID, Touch ID, Windows Hello, or a PRF-capable security key—or expand the optional passphrase below."
    }
    if (err.code === "already_added") return "That passkey is already registered on this vault."
    if (err.code === "unsupported") return "WebAuthn passkeys are not available in this browser context."
    return `Passkey error (${err.code}).`
  }
  if (err instanceof VaultError) {
    if (err.code === "no_matching_factor") return "That passkey, passphrase, or recovery code did not match this vault."
    if (err.code === "not_enrolled_here") return "Vault is locked on this browser. Unlock with your passkey first."
    return `Vault error (${err.code}).`
  }
  if (err instanceof Error) return err.message
  return String(err)
}

// ---------------------------------------------------------------------------
// Application State
// ---------------------------------------------------------------------------

const apiBase = getApiBase()
let vaultId = resolveVaultId()
let session: SessionInfo | null = null
let records: EncryptedRecords | null = null
let vaultState: EncryptedRecordsState = "new"
let threads: ChatThreadRecord[] = []
let activeThreadId: string | null = null
let recoveryCodeBanner: string | null = null
let wipeNotice: string | null = null
let errorBanner: string | null = null
let busyAction: string | null = null
let sending = false
let lastSyncedAt: number | null = null
let sessionUnlockSecret: { kind: "recoveryCode" | "passphrase"; value: string } | null = null
let toastTimer: number | null = null
let toastMessage: string | null = null

// Modals
let inspectorData: RelayInspection | null = null
let inspectorSearch = ""
let passkeyModalOpen = false
let passkeyList: PasskeyWire[] = []

function showToast(msg: string) {
  toastMessage = msg
  if (toastTimer) window.clearTimeout(toastTimer)
  render()
  toastTimer = window.setTimeout(() => {
    toastMessage = null
    render()
  }, 3200)
}

async function fetchSessionToken(force = false): Promise<SessionInfo> {
  if (session && !force && session.expiresAt - Date.now() > 60_000) {
    return session
  }
  const resp = await fetch(`${apiBase}/api/sovereign-token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ vaultId }),
  })
  const data = (await resp.json()) as SessionInfo & { error?: string }
  if (!resp.ok) {
    throw new Error(data.error || `Token request failed (${resp.status})`)
  }
  session = data
  return data
}

async function initVaultClient() {
  const s = await fetchSessionToken(true)
  const transport = createHttpTransport({
    baseUrl: s.relayUrl,
    getToken: async () => (await fetchSessionToken()).token,
  })
  records = createEncryptedRecords({
    userId: s.subjectId,
    transport,
    collection: "sovereign_chats",
    passkey: {
      rpName: "Ditto Sovereign Chat",
      displayName: "Sovereign Chat Vault",
      userName: vaultId,
    },
  })
  vaultState = await records.state()
  if (vaultState === "ready") {
    await refreshThreads(true)
  } else {
    threads = []
    activeThreadId = null
  }
}

async function refreshThreads(pullFromRelay = false) {
  if (!records) return
  if (pullFromRelay) {
    await records.sync()
    lastSyncedAt = Date.now()
  }
  const list = await records.list()
  threads = list
    .map(asChatThread)
    .filter((t): t is ChatThreadRecord => t !== null)
    .sort(
      (a, b) => (b.value.updatedAt ?? b.updatedAt) - (a.value.updatedAt ?? a.updatedAt)
    )
  if (!activeThreadId || !threads.some((t) => t.id === activeThreadId)) {
    activeThreadId = threads[0]?.id ?? null
  }
}

function getActiveThread(): ChatThreadRecord | null {
  if (!activeThreadId) return null
  return threads.find((t) => t.id === activeThreadId) ?? null
}

function guessSearchSample(): string {
  for (const t of threads) {
    for (let i = t.value.messages.length - 1; i >= 0; i--) {
      const m = t.value.messages[i]
      if (m?.role === "user" && m.content.trim().length >= 4) {
        const words = m.content
          .trim()
          .split(/\s+/)
          .filter((w) => w.replace(/[^a-zA-Z0-9-]/g, "").length >= 5)
        if (words[0]) return words[0].replace(/[^a-zA-Z0-9'-]/g, "")
        return m.content.trim().slice(0, 24)
      }
    }
  }
  return "Cobalt"
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

async function handleCreatePasskeyVault(passphrase?: string) {
  if (!records) return
  busyAction = "Creating passkey vault…"
  errorBanner = null
  render()
  try {
    const res = await records.setUp(
      passphrase
        ? { passkey: true, passphrase }
        : { passkey: true }
    )
    recoveryCodeBanner = res.recoveryCode
    wipeNotice = null
    vaultState = await records.state()
    lastSyncedAt = Date.now()
    await refreshThreads(false)
    showToast("Passkey vault created & synced")
  } catch (err) {
    errorBanner = friendlyError(err)
  } finally {
    busyAction = null
    render()
  }
}

async function handleCreatePassphraseOnlyVault(passphrase: string) {
  if (!records) return
  busyAction = "Creating passphrase vault…"
  errorBanner = null
  render()
  try {
    const res = await records.setUp({ passphrase })
    recoveryCodeBanner = res.recoveryCode
    wipeNotice = null
    vaultState = await records.state()
    lastSyncedAt = Date.now()
    await refreshThreads(false)
    showToast("Vault created & synced")
  } catch (err) {
    errorBanner = friendlyError(err)
  } finally {
    busyAction = null
    render()
  }
}

async function handleUnlockWithPasskey() {
  if (!records) return
  busyAction = "Waiting for passkey…"
  errorBanner = null
  render()
  try {
    const result = await records.restore({ passkey: true })
    vaultState = await records.state()
    wipeNotice = null
    lastSyncedAt = Date.now()
    await refreshThreads(false)
    showToast(
      `Unlocked with passkey — restored ${result.restored} encrypted chat${result.restored === 1 ? "" : "s"}`
    )
  } catch (err) {
    errorBanner = friendlyError(err)
  } finally {
    busyAction = null
    render()
  }
}

async function handleUnlockWithFallback(secret: string) {
  if (!records) return
  const trimmed = secret.trim()
  if (!trimmed) return
  busyAction = "Unlocking vault…"
  errorBanner = null
  render()
  try {
    const isRecovery = trimmed.startsWith("ditto_rec_") || trimmed.length >= 40
    const result = await records.restore(
      isRecovery ? { recoveryCode: trimmed } : { passphrase: trimmed }
    )
    sessionUnlockSecret = {
      kind: isRecovery ? "recoveryCode" : "passphrase",
      value: trimmed,
    }
    vaultState = await records.state()
    wipeNotice = null
    lastSyncedAt = Date.now()
    await refreshThreads(false)
    showToast(`Vault restored (${result.restored} chat${result.restored === 1 ? "" : "s"})`)
  } catch (err) {
    errorBanner = friendlyError(err)
  } finally {
    busyAction = null
    render()
  }
}

async function handleWipeAndRestoreTest() {
  if (!records) return
  busyAction = "Wiping local keys & storage…"
  errorBanner = null
  inspectorData = null
  passkeyModalOpen = false
  sessionUnlockSecret = null
  render()
  try {
    await records.forgetThisBrowser()
    threads = []
    activeThreadId = null
    recoveryCodeBanner = null
    vaultState = await records.state()
    wipeNotice =
      "Local device keys & encrypted cache wiped (0 local chats). Tap Unlock with Passkey below to pull ciphertext from Ditto's relay and decrypt on-device."
    showToast("Local storage wiped — ready for passkey restore")
  } catch (err) {
    errorBanner = friendlyError(err)
  } finally {
    busyAction = null
    render()
  }
}

async function handleSendMessage(rawText: string) {
  const text = rawText.trim()
  if (!text || !records || sending) return
  sending = true
  errorBanner = null

  let current = getActiveThread()
  const now = Date.now()
  const threadId = current?.id ?? `chat_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`
  const baseValue: ChatThread = current
    ? {
        ...current.value,
        updatedAt: now,
        messages: [...current.value.messages, { role: "user", content: text, at: now }],
      }
    : {
        title: text.slice(0, 48),
        createdAt: now,
        updatedAt: now,
        messages: [{ role: "user", content: text, at: now }],
      }

  // Optimistic local save + encrypted sync of user prompt first
  activeThreadId = threadId
  const optimisticRecord: ChatThreadRecord = {
    id: threadId,
    value: baseValue,
    updatedAt: now,
  }
  threads = [optimisticRecord, ...threads.filter((t) => t.id !== threadId)]
  render()
  scrollMessagesToBottom()

  try {
    const resp = await fetch(`${apiBase}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        messages: baseValue.messages.map((m) => ({ role: m.role, content: m.content })),
      }),
    })
    const data = (await resp.json()) as {
      content?: string
      model?: string
      latencyMs?: number
      error?: string
    }
    if (!resp.ok || !data.content) {
      throw new Error(data.error || `Chat request failed (${resp.status})`)
    }
    const doneAt = Date.now()
    const nextValue: ChatThread = {
      ...baseValue,
      updatedAt: doneAt,
      messages: [
        ...baseValue.messages,
        {
          role: "assistant",
          content: data.content,
          at: doneAt,
          ...(data.model ? { model: data.model } : {}),
          ...(typeof data.latencyMs === "number" ? { latencyMs: data.latencyMs } : {}),
        },
      ],
    }
    await records.save({ id: threadId, value: nextValue as unknown as Record<string, unknown> })
    lastSyncedAt = Date.now()
    await refreshThreads(false)
    activeThreadId = threadId
  } catch (err) {
    // Still save user message encrypted so nothing is lost
    try {
      await records.save({ id: threadId, value: baseValue as unknown as Record<string, unknown> })
      lastSyncedAt = Date.now()
      await refreshThreads(false)
    } catch {
      // ignore secondary save failure
    }
    errorBanner = friendlyError(err)
  } finally {
    sending = false
    render()
    scrollMessagesToBottom()
  }
}

async function handleDeleteThread(id: string) {
  if (!records) return
  await records.remove(id)
  if (activeThreadId === id) activeThreadId = null
  await refreshThreads(false)
  showToast("Chat encrypted tombstone synced")
}

async function handleSyncNow() {
  if (!records) return
  busyAction = "Syncing encrypted envelopes…"
  render()
  try {
    await refreshThreads(true)
    showToast(`Synced ${threads.length} encrypted chat${threads.length === 1 ? "" : "s"}`)
  } catch (err) {
    errorBanner = friendlyError(err)
  } finally {
    busyAction = null
    render()
  }
}

async function handleOpenInspector() {
  if (!records) return
  busyAction = "Fetching raw relay ciphertext…"
  render()
  try {
    inspectorData = await records.inspectRelay()
    inspectorSearch = guessSearchSample()
  } catch (err) {
    errorBanner = friendlyError(err)
  } finally {
    busyAction = null
    render()
  }
}

async function handleOpenPasskeys() {
  if (!records) return
  busyAction = "Loading vault passkeys…"
  render()
  try {
    passkeyList = await records.passkeys()
    passkeyModalOpen = true
  } catch (err) {
    errorBanner = friendlyError(err)
  } finally {
    busyAction = null
    render()
  }
}

async function handleAddPasskey(name: string, authorizeSecret?: string) {
  if (!records) return
  busyAction = "Registering backup passkey…"
  errorBanner = null
  render()
  try {
    const manual = authorizeSecret?.trim()
    const unlockWith = manual
      ? manual.startsWith("ditto_rec_") || manual.length >= 40
        ? { recoveryCode: manual }
        : { passphrase: manual }
      : sessionUnlockSecret
        ? sessionUnlockSecret.kind === "recoveryCode"
          ? { recoveryCode: sessionUnlockSecret.value }
          : { passphrase: sessionUnlockSecret.value }
        : undefined
    passkeyList = await records.addPasskey({
      name: name.trim() || "Backup Passkey",
      ...(unlockWith ? { unlockWith } : {}),
    })
    showToast("Backup passkey added to vault")
  } catch (err) {
    errorBanner = friendlyError(err)
  } finally {
    busyAction = null
    render()
  }
}

async function handleRemovePasskey(credId: string) {
  if (!records) return
  busyAction = "Removing passkey…"
  errorBanner = null
  render()
  try {
    passkeyList = await records.removePasskey(credId)
    showToast("Passkey removed")
  } catch (err) {
    errorBanner = friendlyError(err)
  } finally {
    busyAction = null
    render()
  }
}

function handleStartFreshVault() {
  const fresh = randomVaultId()
  localStorage.setItem(VAULT_STORAGE_KEY, fresh)
  const url = new URL(window.location.href)
  url.searchParams.set("vault", fresh)
  window.location.href = url.toString()
}

function scrollMessagesToBottom() {
  requestAnimationFrame(() => {
    const el = document.getElementById("messages-scroll")
    if (el) el.scrollTop = el.scrollHeight
  })
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function relayBadgeHtml(): string {
  if (!session) return ""
  if (session.relayMode === "ditto_prod") {
    return `<span class="pill ok">Relay: api.heyditto.ai/api/v6/sovereign</span>`
  }
  return `<span class="pill warn" title="Protocol-exact /api/v6/sovereign ciphertext relay on Cloudflare KV while partner backend PR deploys">Relay: /api/v6/sovereign (KV preview)</span>`
}

function renderGateScreen(): string {
  const rp = currentRpId()
  const isNew = vaultState === "new"
  const passkeyOk = records?.passkeyAvailable() ?? false

  return `
    <div class="gate-screen">
      <div class="gate-card">
        <div class="gate-header">
          <div class="brand-mark">◆</div>
          <div>
            <h1>Ditto Sovereign Chat</h1>
            <p>${isNew ? "Create a passkey-encrypted AI vault" : "Unlock your encrypted vault with passkey"}</p>
          </div>
        </div>

        <p class="gate-lead">
          ${
            isNew
              ? "Every message is encrypted on your device with AES-256-GCM before syncing to Ditto's zero-knowledge relay. No passphrase needed—your passkey is the key."
              : "This browser holds zero local keys. Tap your passkey to unwrap the root key on-device and restore every chat from encrypted relay envelopes."
          }
        </p>

        <div class="proof-pills">
          <span class="pill accent">WebAuthn PRF Passkey</span>
          <span class="pill">RP ID: ${escapeHtml(rp)}</span>
          <span class="pill">Zero-Plaintext Relay</span>
        </div>

        ${wipeNotice ? `<div class="alert ok" data-testid="wipe-notice">${escapeHtml(wipeNotice)}</div>` : ""}
        ${errorBanner ? `<div class="alert error" data-testid="error-banner">${escapeHtml(errorBanner)}</div>` : ""}

        ${
          isNew
            ? `
          <button
            id="btn-create-passkey"
            class="btn btn-primary"
            ${busyAction || !passkeyOk ? "disabled" : ""}
          >
            ${busyAction ? escapeHtml(busyAction) : "Create Vault with Passkey (Face ID / Touch ID)"}
          </button>
          ${
            !passkeyOk
              ? `<div class="alert warn">Passkeys require HTTPS or localhost with WebAuthn support.</div>`
              : ""
          }
          <details class="details-box">
            <summary>Optional: add or use a passphrase instead</summary>
            <div class="details-body">
              <input id="input-setup-passphrase" class="input" type="password" placeholder="Optional passphrase (min 12 chars)" autocomplete="new-password" />
              <div style="display:flex;gap:8px;flex-wrap:wrap;">
                <button id="btn-create-both" class="btn btn-sm" ${busyAction || !passkeyOk ? "disabled" : ""}>Passkey + Passphrase</button>
                <button id="btn-create-passphrase" class="btn btn-sm" ${busyAction ? "disabled" : ""}>Passphrase only</button>
              </div>
            </div>
          </details>
        `
            : `
          <button
            id="btn-unlock-passkey"
            class="btn btn-primary"
            ${busyAction || !passkeyOk ? "disabled" : ""}
          >
            ${busyAction ? escapeHtml(busyAction) : "Unlock Vault with Passkey"}
          </button>
          <details class="details-box">
            <summary>Use recovery code or passphrase instead</summary>
            <div class="details-body">
              <input id="input-unlock-secret" class="input" type="password" placeholder="ditto_rec_… or passphrase" />
              <button id="btn-unlock-fallback" class="btn btn-sm" ${busyAction ? "disabled" : ""}>Unlock with secret</button>
            </div>
          </details>
          <button id="btn-fresh-vault" class="btn btn-ghost btn-sm">Start a brand-new vault instead</button>
        `
        }

        <dl class="meta-grid">
          <dt>Ditto App</dt><dd>${escapeHtml(session?.appId ?? "—")}</dd>
          <dt>Vault Subject</dt><dd>${escapeHtml(session?.subjectId ?? "—")}</dd>
          <dt>AI Model</dt><dd>${escapeHtml(session?.model ?? "—")} (Ditto Router)</dd>
          <dt>Relay Mode</dt><dd>${escapeHtml(session?.relayMode === "ditto_prod" ? "api.heyditto.ai/api/v6/sovereign" : "KV protocol-exact /api/v6/sovereign")}</dd>
        </dl>
      </div>
    </div>
  `
}

function renderInspectorModal(): string {
  if (!inspectorData) return ""
  const rawPayload = JSON.stringify(
    {
      status: inspectorData.status,
      keybag: inspectorData.keybag,
      envelopes: inspectorData.envelopes,
    },
    null,
    2
  )
  const query = inspectorSearch.trim()
  const matches =
    query.length > 0
      ? rawPayload.toLowerCase().split(query.toLowerCase()).length - 1
      : 0

  return `
    <div class="modal-backdrop" id="modal-backdrop">
      <div class="modal" role="dialog" aria-label="Inspect Synced Ciphertext">
        <div class="modal-header">
          <div>
            <h3>Inspect Synced Ciphertext (Server View)</h3>
            <div class="muted" style="font-size:12px;margin-top:2px;">
              Exact bytes returned by <code>GET /api/v6/sovereign/status</code>, <code>/keybag</code>, and <code>/sync/pull</code>
            </div>
          </div>
          <button id="btn-close-inspector" class="btn btn-sm">Close</button>
        </div>
        <div class="modal-body">
          <div class="stat-row">
            <div class="stat-box">
              <div class="stat-label">Envelopes</div>
              <div class="stat-value" data-testid="inspector-envelope-count">${inspectorData.envelopes.length}</div>
            </div>
            <div class="stat-box">
              <div class="stat-label">Ciphertext Bytes</div>
              <div class="stat-value">${inspectorData.totalCiphertextBytes.toLocaleString()} B</div>
            </div>
            <div class="stat-box">
              <div class="stat-label">Active Devices</div>
              <div class="stat-value">${inspectorData.status.activeDevices}</div>
            </div>
            <div class="stat-box">
              <div class="stat-label">Passphrase Wrap</div>
              <div class="stat-value">${inspectorData.keybag?.wrappedPassphrase ? "Yes" : "None"}</div>
            </div>
          </div>

          <div style="display:flex;flex-direction:column;gap:8px;">
            <label style="font-size:12.5px;color:var(--text-muted);" for="inspector-search">
              Search entire server payload for any word from your private chats:
            </label>
            <input
              id="inspector-search"
              class="input"
              type="text"
              value="${escapeHtml(inspectorSearch)}"
              placeholder="Type a secret word from your chat…"
            />
            <div
              class="alert ${matches === 0 ? "ok" : "error"}"
              data-testid="plaintext-proof-result"
            >
              ${
                query.length === 0
                  ? "Enter any word from your chats to scan the raw relay payload."
                  : matches === 0
                    ? `✓ 0 matches for "${escapeHtml(query)}" across ${rawPayload.length.toLocaleString()} bytes of server response — zero readable plaintext stored on the relay.`
                    : `Found ${matches} match(es) for "${escapeHtml(query)}" in server payload.`
              }
            </div>
          </div>

          <div>
            <div class="proof-heading">Raw Relay Response (CBOR dse1 + AES-256-GCM + Ed25519)</div>
            <pre class="code-block" data-testid="inspector-raw-json">${escapeHtml(rawPayload)}</pre>
          </div>
        </div>
      </div>
    </div>
  `
}

function renderPasskeysModal(): string {
  if (!passkeyModalOpen) return ""
  return `
    <div class="modal-backdrop" id="modal-backdrop">
      <div class="modal" role="dialog" aria-label="Vault Passkeys">
        <div class="modal-header">
          <div>
            <h3>Vault Passkeys (Multi-Passkey Root Keybag)</h3>
            <div class="muted" style="font-size:12px;margin-top:2px;">
              RP ID: <code>${escapeHtml(currentRpId())}</code> · synced via <code>PUT /api/v6/sovereign/passkeys</code>
            </div>
          </div>
          <button id="btn-close-passkeys" class="btn btn-sm">Close</button>
        </div>
        <div class="modal-body">
          ${errorBanner ? `<div class="alert error">${escapeHtml(errorBanner)}</div>` : ""}
          ${
            passkeyList.length === 0
              ? `<p class="muted">No passkeys registered yet.</p>`
              : passkeyList
                  .map(
                    (pk) => `
                <div class="passkey-row">
                  <div>
                    <div style="font-weight:600;font-size:14px;">${escapeHtml(pk.name || "Passkey")}</div>
                    <div class="muted" style="font-size:11.5px;font-family:var(--mono);">
                      ${escapeHtml(pk.credentialId.slice(0, 22))}… · ${escapeHtml(pk.rpId)}
                    </div>
                  </div>
                  <button
                    class="btn btn-danger btn-sm"
                    data-remove-passkey="${escapeHtml(pk.credentialId)}"
                    ${passkeyList.length <= 1 || busyAction ? "disabled" : ""}
                    title="${passkeyList.length <= 1 ? "Keep at least one passkey" : "Remove passkey"}"
                  >
                    Remove
                  </button>
                </div>
              `
                  )
                  .join("")
          }

          <div style="display:flex;gap:8px;margin-top:6px;">
            <input id="input-passkey-name" class="input" type="text" placeholder="e.g. YubiKey Backup or iPhone" />
            <button id="btn-add-passkey" class="btn btn-primary btn-sm" ${busyAction ? "disabled" : ""}>
              ${busyAction ? "Working…" : "+ Add passkey"}
            </button>
          </div>
          <details class="details-box">
            <summary>Authorizing from a device without an existing passkey? Paste recovery code</summary>
            <div class="details-body">
              <input id="input-passkey-auth-secret" class="input" type="password" placeholder="Optional: ditto_rec_… (needed only if this device doesn't have an existing passkey)" />
            </div>
          </details>
        </div>
      </div>
    </div>
  `
}

function renderWorkspace(): string {
  const active = getActiveThread()
  const syncLabel = lastSyncedAt
    ? `Synced ${new Date(lastSyncedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}`
    : "Encrypted locally"

  return `
    <div class="workspace">
      <aside class="sidebar">
        <div class="sidebar-top">
          <div class="brand-row">
            <div class="brand-title"><span class="brand-dot">◆</span> Sovereign Chat</div>
            <span class="pill ok" style="font-size:11px;">Unlocked</span>
          </div>
          <button id="btn-new-chat" class="btn btn-primary btn-sm">+ New private chat</button>
        </div>

        <div class="chat-list" data-testid="chat-list">
          ${
            threads.length === 0
              ? `<div class="muted" style="font-size:13px;padding:12px 8px;">No encrypted chats yet. Send a message to create your first E2E encrypted thread.</div>`
              : threads
                  .map(
                    (t) => `
                <button class="chat-item ${t.id === activeThreadId ? "active" : ""}" data-select-chat="${escapeHtml(t.id)}">
                  <div style="min-width:0;flex:1;">
                    <div class="chat-item-title">${escapeHtml(t.value.title || "Untitled chat")}</div>
                    <div class="chat-item-sub">${t.value.messages.length} msg${t.value.messages.length === 1 ? "" : "s"} · encrypted</div>
                  </div>
                  <span class="btn-ghost" data-delete-chat="${escapeHtml(t.id)}" title="Delete chat" style="padding:2px 6px;border-radius:6px;font-size:12px;">✕</span>
                </button>
              `
                  )
                  .join("")
          }
        </div>

        <div class="proof-panel">
          <div class="proof-heading">30-Second Verification</div>
          <button id="btn-inspect-ciphertext" class="btn btn-sm" ${busyAction ? "disabled" : ""}>
            🔍 Inspect synced ciphertext
          </button>
          <button id="btn-wipe-restore" class="btn btn-danger btn-sm" ${busyAction ? "disabled" : ""}>
            🧹 Wipe local storage &amp; restore
          </button>
          <button id="btn-copy-link" class="btn btn-sm">
            🔗 Copy 2nd-browser vault link
          </button>
          <div style="display:flex;gap:6px;">
            <button id="btn-sync-now" class="btn btn-sm" style="flex:1;justify-content:center;" ${busyAction ? "disabled" : ""}>
              ↻ Sync
            </button>
            <button id="btn-manage-passkeys" class="btn btn-sm" style="flex:1;justify-content:center;" ${busyAction ? "disabled" : ""}>
              🔑 Passkeys
            </button>
          </div>
        </div>
      </aside>

      <main class="main-pane">
        <header class="topbar">
          <div class="topbar-left">
            <div class="topbar-title">${escapeHtml(active?.value.title ?? "New Private Chat")}</div>
            <span class="pill accent">AES-256-GCM · Passkey PRF</span>
          </div>
          <div class="topbar-right">
            <span class="pill">${escapeHtml(syncLabel)}</span>
            ${relayBadgeHtml()}
          </div>
        </header>

        ${
          recoveryCodeBanner
            ? `
          <div class="recovery-banner" data-testid="recovery-banner">
            <div>
              <strong>Save your one-time recovery code</strong> (fallback if you ever lose all passkeys):
              <div class="recovery-code" style="margin-top:4px;">${escapeHtml(recoveryCodeBanner)}</div>
            </div>
            <div style="display:flex;gap:8px;">
              <button id="btn-copy-recovery" class="btn btn-sm">Copy code</button>
              <button id="btn-dismiss-recovery" class="btn btn-ghost btn-sm">Dismiss</button>
            </div>
          </div>
        `
            : ""
        }

        ${errorBanner ? `<div class="alert error" style="margin:12px 20px 0;">${escapeHtml(errorBanner)}</div>` : ""}

        <section id="messages-scroll" class="messages" data-testid="messages-list">
          ${
            !active || active.value.messages.length === 0
              ? `
            <div class="empty-chat">
              <div class="brand-mark">◆</div>
              <h2>Private AI chat, encrypted on your device</h2>
              <p>
                Every message encrypts locally with your passkey-wrapped vault key before syncing to Ditto's zero-knowledge relay. Try sending a secret phrase, inspect the raw server ciphertext, then wipe local storage and restore with your passkey.
              </p>
              <div class="starter-grid">
                <button class="starter-chip" data-starter="Remember my secret codename is Cobalt Falcon 47. Repeat it back in one sentence.">
                  “Remember my secret codename is Cobalt Falcon 47. Repeat it back in one sentence.”
                </button>
                <button class="starter-chip" data-starter="Give me a 3-bullet summary of why WebAuthn PRF passkeys beat passwords for encrypted AI memory.">
                  “Give me a 3-bullet summary of why WebAuthn PRF passkeys beat passwords for encrypted AI memory.”
                </button>
              </div>
            </div>
          `
              : active.value.messages
                  .map(
                    (m) => `
                <div class="msg ${m.role}" data-testid="chat-message-${m.role}">
                  <div class="msg-bubble">${escapeHtml(m.content)}</div>
                  <div class="msg-meta">
                    ${m.role === "user" ? "You · encrypted on-device" : `${escapeHtml(m.model ?? session?.model ?? "Ditto Router")}${m.latencyMs ? ` · ${m.latencyMs}ms` : ""}`}
                  </div>
                </div>
              `
                  )
                  .join("")
          }
          ${
            sending
              ? `<div class="msg assistant"><div class="msg-bubble muted">Thinking via Ditto Router…</div></div>`
              : ""
          }
        </section>

        <div class="composer-wrap">
          <form id="chat-form" class="composer">
            <textarea
              id="chat-input"
              rows="1"
              placeholder="Send a private message… (encrypted locally before sync)"
              ${sending ? "disabled" : ""}
            ></textarea>
            <button id="btn-send" type="submit" class="btn btn-primary btn-sm" ${sending ? "disabled" : ""}>
              ${sending ? "Sending…" : "Send"}
            </button>
          </form>
          <div class="arch-footer">
            <span>App: ${escapeHtml(session?.appId ?? "—")} · Endpoint: ${escapeHtml(session?.endpointSlug ?? "—")}</span>
            <span>RP ID: ${escapeHtml(currentRpId())} · Vault: ${escapeHtml(vaultId)}</span>
          </div>
        </div>
      </main>
    </div>
    ${renderInspectorModal()}
    ${renderPasskeysModal()}
  `
}

function render() {
  const root = document.getElementById("app")
  if (!root) return
  root.innerHTML =
    (vaultState === "ready" ? renderWorkspace() : renderGateScreen()) +
    (toastMessage ? `<div class="toast">${escapeHtml(toastMessage)}</div>` : "")
  bindEvents()
}

function bindEvents() {
  // Gate events
  document.getElementById("btn-create-passkey")?.addEventListener("click", () => {
    void handleCreatePasskeyVault()
  })
  document.getElementById("btn-create-both")?.addEventListener("click", () => {
    const val = (document.getElementById("input-setup-passphrase") as HTMLInputElement | null)?.value ?? ""
    void handleCreatePasskeyVault(val)
  })
  document.getElementById("btn-create-passphrase")?.addEventListener("click", () => {
    const val = (document.getElementById("input-setup-passphrase") as HTMLInputElement | null)?.value ?? ""
    void handleCreatePassphraseOnlyVault(val)
  })
  document.getElementById("btn-unlock-passkey")?.addEventListener("click", () => {
    void handleUnlockWithPasskey()
  })
  document.getElementById("btn-unlock-fallback")?.addEventListener("click", () => {
    const val = (document.getElementById("input-unlock-secret") as HTMLInputElement | null)?.value ?? ""
    void handleUnlockWithFallback(val)
  })
  document.getElementById("btn-fresh-vault")?.addEventListener("click", () => {
    handleStartFreshVault()
  })

  // Workspace events
  document.getElementById("btn-new-chat")?.addEventListener("click", () => {
    activeThreadId = null
    render()
    document.getElementById("chat-input")?.focus()
  })
  document.getElementById("btn-wipe-restore")?.addEventListener("click", () => {
    void handleWipeAndRestoreTest()
  })
  document.getElementById("btn-inspect-ciphertext")?.addEventListener("click", () => {
    void handleOpenInspector()
  })
  document.getElementById("btn-sync-now")?.addEventListener("click", () => {
    void handleSyncNow()
  })
  document.getElementById("btn-manage-passkeys")?.addEventListener("click", () => {
    void handleOpenPasskeys()
  })
  document.getElementById("btn-copy-link")?.addEventListener("click", async () => {
    const shareUrl = window.location.href
    try {
      await navigator.clipboard.writeText(shareUrl)
      showToast("Vault link copied — open in a 2nd browser and unlock with your passkey")
    } catch {
      showToast(`Vault URL: ${shareUrl}`)
    }
  })
  document.getElementById("btn-copy-recovery")?.addEventListener("click", async () => {
    if (!recoveryCodeBanner) return
    try {
      await navigator.clipboard.writeText(recoveryCodeBanner)
      showToast("Recovery code copied")
    } catch {
      showToast("Select and copy the code above")
    }
  })
  document.getElementById("btn-dismiss-recovery")?.addEventListener("click", () => {
    recoveryCodeBanner = null
    render()
  })

  document.querySelectorAll<HTMLElement>("[data-select-chat]").forEach((el) => {
    el.addEventListener("click", (e) => {
      const target = e.target as HTMLElement
      const del = target.closest("[data-delete-chat]") as HTMLElement | null
      if (del) {
        e.stopPropagation()
        void handleDeleteThread(del.dataset.deleteChat!)
        return
      }
      activeThreadId = el.dataset.selectChat ?? null
      render()
      scrollMessagesToBottom()
    })
  })

  document.querySelectorAll<HTMLButtonElement>("[data-starter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      void handleSendMessage(btn.dataset.starter ?? "")
    })
  })

  const form = document.getElementById("chat-form") as HTMLFormElement | null
  const input = document.getElementById("chat-input") as HTMLTextAreaElement | null
  form?.addEventListener("submit", (e) => {
    e.preventDefault()
    if (!input) return
    const text = input.value
    input.value = ""
    void handleSendMessage(text)
  })
  input?.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault()
      const text = input.value
      input.value = ""
      void handleSendMessage(text)
    }
  })

  // Inspector modal
  document.getElementById("btn-close-inspector")?.addEventListener("click", () => {
    inspectorData = null
    render()
  })
  const searchInput = document.getElementById("inspector-search") as HTMLInputElement | null
  searchInput?.addEventListener("input", () => {
    inspectorSearch = searchInput.value
    const pos = searchInput.selectionStart
    render()
    const next = document.getElementById("inspector-search") as HTMLInputElement | null
    if (next) {
      next.focus()
      if (pos !== null) next.setSelectionRange(pos, pos)
    }
  })

  // Passkeys modal
  document.getElementById("btn-close-passkeys")?.addEventListener("click", () => {
    passkeyModalOpen = false
    render()
  })
  document.getElementById("btn-add-passkey")?.addEventListener("click", () => {
    const name = (document.getElementById("input-passkey-name") as HTMLInputElement | null)?.value ?? ""
    const secret = (document.getElementById("input-passkey-auth-secret") as HTMLInputElement | null)?.value ?? ""
    void handleAddPasskey(name, secret)
  })
  document.querySelectorAll<HTMLButtonElement>("[data-remove-passkey]").forEach((btn) => {
    btn.addEventListener("click", () => {
      void handleRemovePasskey(btn.dataset.removePasskey!)
    })
  })
  document.getElementById("modal-backdrop")?.addEventListener("click", (e) => {
    if (e.target === e.currentTarget) {
      inspectorData = null
      passkeyModalOpen = false
      render()
    }
  })
}

async function boot() {
  try {
    await initVaultClient()
    render()
  } catch (err) {
    errorBanner = friendlyError(err)
    render()
  }
}

void boot()
