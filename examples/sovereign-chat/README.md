# Sovereign Chat — Ditto Sovereign Memory Demo

A minimal, purely-passkey private AI chat web app built on `@heyditto/sdk` and `@heyditto/sdk/sovereign`, registered as a real Ditto App in the `omniaura` org (`sovereign-chat-648a8a`) and hosted on `https://sovereign-chat.heyditto.app`.

## What it demonstrates

1. **Purely-passkey WebAuthn PRF vaults (zero passphrase required):**
   - Vault creation, unlock, and post-wipe restore use WebAuthn PRF (`Face ID`, `Touch ID`, `Windows Hello`, or PRF-capable security keys) pinned to the exact host RP ID (`sovereign-chat.heyditto.app`). Passphrase is strictly optional.
2. **End-to-end client-side encryption via `@heyditto/sdk/sovereign`:**
   - Every chat turn is encrypted on-device (`dse1` CBOR + AES-256-GCM + Ed25519 device signatures) before syncing to `/api/v6/sovereign`.
3. **Real Ditto App + zero-retention Ditto Router inference:**
   - Uses `@heyditto/sdk`'s `createRouter(env.DITTO_ROUTER_KEY)` backed by the `omniaura` org's sponsored Router endpoint (`sovereign-chat-demo`, `recallEnabled: false`, `recordEnabled: false`, `recordTrace: false`).
4. **30-second evaluator verification controls:**
   - **Inspect synced ciphertext:** Calls `records.inspectRelay()` and lets you search the entire raw server payload to verify `0` plaintext matches.
   - **Wipe local storage & restore with passkey:** Calls `records.forgetThisBrowser()` (wiping OPFS/IndexedDB keys & local chats), then unlocks and restores all chats with a single passkey prompt.
   - **2nd browser / Sync:** Share the opaque `?vault=<id>` URL across browsers, register a second passkey (`PUT /api/v6/sovereign/passkeys`), and sync encrypted messages bidirectionally.

## Structure

- `web/` — Minimal static TypeScript frontend (`esbuild`) deployed to `https://sovereign-chat.heyditto.app` via Ditto's `*.heyditto.app` static bundle hosting (`public/ditto.json` + `.well-known/ditto-callback-challenge`).
- `worker/` — Stateless Cloudflare Worker (`sovereign-chat-api`) handling:
  - `POST /api/chat` via `@heyditto/sdk` `createRouter` (requires `compatibility_flags = ["fetch_redirect_error"]` in `wrangler.toml`)
  - `POST /api/sovereign-token` via `mintSovereignPartnerToken` signed with `DITTO_OIDC_CLIENT_SECRET`
  - `ALL /api/v6/sovereign/*` — proxies to `SOVEREIGN_UPSTREAM_URL` (`https://api.heyditto.ai`) when set, or serves a protocol-exact KV ciphertext relay while partner backend auth/CORS is rolling out.

## Local development

```bash
# 1. Build root SDK
cd ../../.. && npm run build

# 2. Run Worker locally (create worker/.dev.vars with DITTO_OIDC_CLIENT_SECRET and DITTO_ROUTER_KEY)
cd examples/sovereign-chat/worker && npm install && npm run dev

# 3. Build web frontend pointing at local Worker
cd ../web && npm install && SOVEREIGN_CHAT_API_BASE=http://127.0.0.1:8787 npm run build
```
