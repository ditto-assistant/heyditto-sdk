import { createRouter } from "@heyditto/sdk"
import {
  mintSovereignPartnerToken,
  verifySovereignPartnerToken,
  type AddNamespaceRequest,
  type AgentGrantWire,
  type EnrollRequest,
  type MpcEnrollRequest,
  type PasskeysWire,
  type RosterEntryWire,
  type RotateRequest,
} from "@heyditto/sdk/sovereign"
import {
  createMemoryRelay,
  RelayError,
  type RelayState,
} from "@heyditto/sdk/sovereign/testing"

export interface Env {
  DITTO_APP_ID: string
  DITTO_ENDPOINT_SLUG: string
  DITTO_MODEL_LABEL: string
  ALLOWED_ORIGINS?: string
  SOVEREIGN_UPSTREAM_URL?: string
  DITTO_OIDC_CLIENT_SECRET: string
  DITTO_ROUTER_KEY: string
  SOVEREIGN_RELAY: KVNamespace
}

type PersistedRelayState = Pick<
  RelayState,
  | "root"
  | "roster"
  | "keybags"
  | "agents"
  | "envelopes"
  | "quorums"
  | "passkeys"
  | "brokers"
  | "legacyServerWrapPresent"
  | "shredded"
>

const VAULT_ID_RE = /^[a-zA-Z0-9_-]{8,64}$/
const MAX_CHAT_MESSAGES = 40
const MAX_MESSAGE_CHARS = 8000

function isAllowedOrigin(origin: string | null, env: Env): boolean {
  if (!origin) return false
  if (
    origin.startsWith("http://localhost:") ||
    origin.startsWith("http://127.0.0.1:")
  ) {
    return true
  }
  const allowed = (env.ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
  return allowed.includes(origin)
}

function corsHeaders(request: Request, env: Env): HeadersInit {
  const origin = request.headers.get("Origin")
  const allow = isAllowedOrigin(origin, env) ? origin! : ""
  const headers: Record<string, string> = {
    Vary: "Origin",
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "86400",
  }
  if (allow) headers["Access-Control-Allow-Origin"] = allow
  return headers
}

function jsonResponse(
  request: Request,
  env: Env,
  body: unknown,
  status = 200
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...corsHeaders(request, env),
    },
  })
}

function errorResponse(
  request: Request,
  env: Env,
  status: number,
  code: string,
  message: string
): Response {
  return jsonResponse(request, env, { error: message, code }, status)
}

async function readJsonBody(request: Request, maxBytes = 512_000): Promise<unknown> {
  const text = await request.text()
  if (text.length > maxBytes) {
    throw new Error("payload_too_large")
  }
  return text ? JSON.parse(text) : {}
}

// ---------------------------------------------------------------------------
// KV-backed protocol-exact /api/v6/sovereign ciphertext relay
// Uses the exact @heyditto/sdk/sovereign cryptographic verification rules
// (Ed25519 roster/envelope/passkey signatures, dse1 CBOR validation, zero
// plaintext) backed by Cloudflare KV while SOVEREIGN_UPSTREAM_URL is empty.
// ---------------------------------------------------------------------------

function vaultKvKey(subjectId: string): string {
  return `vault:v2:${subjectId}`
}

async function loadRelay(env: Env, subjectId: string) {
  const raw = await env.SOVEREIGN_RELAY.get(vaultKvKey(subjectId))
  const saved = raw
    ? (JSON.parse(raw) as PersistedRelayState)
    : { legacyServerWrapPresent: false }
  return createMemoryRelay(subjectId, saved)
}

async function persistRelay(
  env: Env,
  subjectId: string,
  state: RelayState
): Promise<void> {
  const persisted: PersistedRelayState = {
    root: state.root,
    roster: state.roster,
    keybags: state.keybags,
    agents: state.agents,
    envelopes: state.envelopes,
    quorums: state.quorums,
    passkeys: state.passkeys,
    brokers: state.brokers,
    legacyServerWrapPresent: state.legacyServerWrapPresent,
    shredded: state.shredded,
  }
  await env.SOVEREIGN_RELAY.put(vaultKvKey(subjectId), JSON.stringify(persisted))
}

async function handleKvSovereignRelay(
  request: Request,
  env: Env,
  subpath: string
): Promise<Response> {
  const auth = request.headers.get("Authorization") ?? ""
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : ""
  if (!token) {
    return errorResponse(request, env, 401, "unauthorized", "Missing bearer token")
  }
  const claims = await verifySovereignPartnerToken(token, {
    appId: env.DITTO_APP_ID,
    clientSecret: env.DITTO_OIDC_CLIENT_SECRET,
  })
  if (!claims) {
    return errorResponse(request, env, 401, "invalid_token", "Invalid or expired sovereign token")
  }

  const subjectId = claims.sub
  const method = request.method.toUpperCase()
  const url = new URL(request.url)
  const relay = await loadRelay(env, subjectId)

  try {
    if (method === "GET" && subpath === "/status") {
      return jsonResponse(request, env, await relay.transport.status())
    }
    if (method === "POST" && subpath === "/enroll") {
      const body = (await readJsonBody(request)) as EnrollRequest
      const res = await relay.transport.enroll(body)
      await persistRelay(env, subjectId, relay.state)
      return jsonResponse(request, env, res, 201)
    }
    if (method === "GET" && subpath === "/keybag") {
      return jsonResponse(request, env, await relay.transport.keybag())
    }
    if (method === "PUT" && subpath === "/passkeys") {
      const body = (await readJsonBody(request)) as PasskeysWire
      const res = await relay.transport.replacePasskeys(body)
      await persistRelay(env, subjectId, relay.state)
      return jsonResponse(request, env, res)
    }
    if (method === "POST" && subpath === "/roster") {
      const body = (await readJsonBody(request)) as RosterEntryWire
      const res = await relay.transport.appendRoster(body)
      await persistRelay(env, subjectId, relay.state)
      return jsonResponse(request, env, res, 201)
    }
    if (method === "POST" && subpath === "/sync/push") {
      const body = (await readJsonBody(request)) as { envelopes?: string[] }
      const res = await relay.transport.push(body.envelopes ?? [])
      await persistRelay(env, subjectId, relay.state)
      return jsonResponse(request, env, res)
    }
    if (method === "GET" && subpath === "/sync/pull") {
      const ns = url.searchParams.get("ns") ?? ""
      const afterCursor = Number(url.searchParams.get("after_cursor") ?? "0") || 0
      const limit = Number(url.searchParams.get("limit") ?? "200") || 200
      return jsonResponse(
        request,
        env,
        await relay.transport.pull(ns, afterCursor, limit)
      )
    }
    if (method === "POST" && subpath === "/epochs/rotate") {
      const body = (await readJsonBody(request)) as RotateRequest
      const res = await relay.transport.rotate(body)
      await persistRelay(env, subjectId, relay.state)
      return jsonResponse(request, env, res)
    }
    if (method === "POST" && subpath === "/namespaces") {
      const body = (await readJsonBody(request)) as AddNamespaceRequest
      const res = await relay.transport.addNamespace(body)
      await persistRelay(env, subjectId, relay.state)
      return jsonResponse(request, env, res, 201)
    }
    if (method === "POST" && subpath === "/agents") {
      const body = (await readJsonBody(request)) as AgentGrantWire
      await relay.transport.addAgent(body)
      await persistRelay(env, subjectId, relay.state)
      return jsonResponse(request, env, { ok: true }, 201)
    }
    if (method === "POST" && subpath === "/mpc/enroll") {
      const body = (await readJsonBody(request)) as MpcEnrollRequest
      const res = await relay.transport.mpcEnroll(body)
      await persistRelay(env, subjectId, relay.state)
      return jsonResponse(request, env, res, 201)
    }
    const shredMatch = subpath.match(/^\/namespaces\/([0-9a-f]{64})\/shred$/)
    if (method === "DELETE" && shredMatch) {
      const res = await relay.transport.shred(shredMatch[1]!)
      await persistRelay(env, subjectId, relay.state)
      return jsonResponse(request, env, res)
    }
    return errorResponse(request, env, 404, "not_found", `Unknown sovereign route: ${method} ${subpath}`)
  } catch (err) {
    if (err instanceof RelayError) {
      return errorResponse(request, env, err.status, err.code, err.message)
    }
    const msg = err instanceof Error ? err.message : "Relay error"
    return errorResponse(request, env, 400, "sovereign_invalid_request", msg)
  }
}

// ---------------------------------------------------------------------------
// Main Worker handler
// ---------------------------------------------------------------------------

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request, env) })
    }

    const url = new URL(request.url)
    const upstream = (env.SOVEREIGN_UPSTREAM_URL ?? "").trim().replace(/\/+$/, "")
    const relayMode = upstream ? "ditto_prod" : "kv_preview_relay"

    // GET /api/health
    if (request.method === "GET" && url.pathname === "/api/health") {
      return jsonResponse(request, env, {
        ok: true,
        appId: env.DITTO_APP_ID,
        endpointSlug: env.DITTO_ENDPOINT_SLUG,
        model: env.DITTO_MODEL_LABEL,
        relayMode,
        upstreamRelayUrl: upstream || null,
      })
    }

    // POST /api/sovereign-token
    if (request.method === "POST" && url.pathname === "/api/sovereign-token") {
      try {
        const body = (await readJsonBody(request, 8192)) as { vaultId?: string }
        const vaultId = String(body.vaultId ?? "").trim()
        if (!VAULT_ID_RE.test(vaultId)) {
          return errorResponse(
            request,
            env,
            400,
            "invalid_vault_id",
            "vaultId must be 8-64 URL-safe characters"
          )
        }
        const minted = await mintSovereignPartnerToken({
          appId: env.DITTO_APP_ID,
          clientSecret: env.DITTO_OIDC_CLIENT_SECRET,
          externalUserId: vaultId,
        })
        return jsonResponse(request, env, {
          token: minted.token,
          subjectId: minted.subjectId,
          expiresAt: minted.expiresAt,
          appId: env.DITTO_APP_ID,
          endpointSlug: env.DITTO_ENDPOINT_SLUG,
          model: env.DITTO_MODEL_LABEL,
          relayUrl: upstream || url.origin,
          relayMode,
        })
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Failed to mint token"
        return errorResponse(request, env, 500, "token_mint_failed", msg)
      }
    }

    // POST /api/chat — stateless Ditto Router chat via @heyditto/sdk createRouter
    if (request.method === "POST" && url.pathname === "/api/chat") {
      try {
        const body = (await readJsonBody(request, 128_000)) as {
          messages?: Array<{ role: string; content: string }>
        }
        if (!Array.isArray(body.messages) || body.messages.length === 0) {
          return errorResponse(request, env, 400, "invalid_messages", "messages array required")
        }
        const sanitized = body.messages.slice(-MAX_CHAT_MESSAGES).map((m) => ({
          role: m.role === "assistant" ? ("assistant" as const) : ("user" as const),
          content: String(m.content ?? "").slice(0, MAX_MESSAGE_CHARS),
        }))

        const router = createRouter(env.DITTO_ROUTER_KEY)
        const started = Date.now()
        const routerResp = await router.chat({
          model: env.DITTO_MODEL_LABEL,
          messages: [
            {
              role: "system",
              content:
                "You are a concise, helpful private AI assistant running inside Ditto Sovereign Chat. All chat history is encrypted end-to-end on the user's device with their WebAuthn passkey before syncing to Ditto's zero-knowledge relay. Keep answers clear, direct, and friendly.",
            },
            ...sanitized,
          ],
        })
        const routerText = await routerResp.text()
        if (!routerResp.ok) {
          return errorResponse(
            request,
            env,
            502,
            "router_error",
            `Ditto Router returned ${routerResp.status}: ${routerText.slice(0, 200)}`
          )
        }
        const parsed = JSON.parse(routerText) as {
          model?: string
          choices?: Array<{ message?: { content?: string | null } }>
        }
        const content = parsed.choices?.[0]?.message?.content?.trim()
        if (!content) {
          return errorResponse(request, env, 502, "router_empty", "Empty completion from Ditto Router")
        }
        return jsonResponse(request, env, {
          content,
          model: parsed.model || env.DITTO_MODEL_LABEL,
          latencyMs: Date.now() - started,
        })
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Router inference failed"
        return errorResponse(request, env, 502, "router_error", msg)
      }
    }

    // ALL /api/v6/sovereign/*
    if (url.pathname.startsWith("/api/v6/sovereign/")) {
      if (upstream) {
        const target = `${upstream}${url.pathname}${url.search}`
        const proxied = await fetch(target, {
          method: request.method,
          headers: {
            Authorization: request.headers.get("Authorization") ?? "",
            ...(request.headers.get("Content-Type")
              ? { "Content-Type": request.headers.get("Content-Type")! }
              : {}),
          },
          body:
            request.method === "GET" || request.method === "HEAD"
              ? undefined
              : request.body,
        })
        const respHeaders = new Headers(proxied.headers)
        for (const [k, v] of Object.entries(corsHeaders(request, env))) {
          respHeaders.set(k, v)
        }
        return new Response(proxied.body, {
          status: proxied.status,
          headers: respHeaders,
        })
      }
      const subpath = url.pathname.slice("/api/v6/sovereign".length)
      return handleKvSovereignRelay(request, env, subpath)
    }

    return errorResponse(request, env, 404, "not_found", "Not found")
  },
}
