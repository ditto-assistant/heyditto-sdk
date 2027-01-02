# HeyDitto SDK

Use Ditto Router, Dreams, Bittensor Discord feeds & webhooks, Headless Agents, Public Spaces, and Ditto Files. The SDK ships JavaScript and generated TypeScript declarations with strict Zod v4 schemas. Supports Node 22+, Cloudflare Workers, Vercel Edge, Deno, and modern browsers. MIT licensed.

```sh
npm install @heyditto/sdk
```

## Add a Bittensor Discord webhook to your site (10 lines)

Backed by Ditto's shared funded read credential — zero Discord bot setup required.

```ts
import { createBittensorDiscord, verifyDittoWebhook } from "@heyditto/sdk/bittensor";

const bt = createBittensorDiscord(process.env.DITTO_ROUTER_KEY!);
const { id, secret } = await bt.webhooks.create({
  url: "https://your-site.com/api/bittensor-webhook",
  netuids: [118, 64],
  ownersOnly: true,
});

// In your webhook route (Node 22+, Next.js, Cloudflare Workers, Vercel Edge, Deno):
const rawBody = await req.text();
await verifyDittoWebhook({ headers: req.headers, rawBody, secret });
const { data } = JSON.parse(rawBody); // { channel_id, netuid, messages }
```

You can also list channels, read messages, search across subnets, and manage webhooks:

```ts
const { channels } = await bt.listChannels({ category: "subnet" });
const { messages } = await bt.readMessages({ netuid: 118, ownersOnly: true, limit: 25 });
const { hits } = await bt.search({ query: "release", netuids: [118] });
await bt.webhooks.test(id);
```

`verifyDittoWebhook` uses pure Web Crypto HMAC-SHA256 with constant-time comparison over `"${timestamp}.${rawBody}"` (`X-Ditto-Signature-256`, `X-Ditto-Timestamp`, `X-Ditto-Event-Id`) and defaults to a 300-second replay tolerance.

## Call Ditto Agents headlessly or embed on your site

```ts
import { createAgents } from "@heyditto/sdk/agents";

const agents = createAgents(process.env.DITTO_ROUTER_KEY!);

// Synchronous turn
const reply = await agents.send({ agentId: "your-agent-id", message: "Summarize SN118 updates" });

// Streaming SSE turn
for await (const evt of agents.stream({ agentId: "your-agent-id", message: "Stream latest news" })) {
  if (evt.event === "turn.delta") process.stdout.write(evt.data.delta);
}

// Subscribe to agent outbound webhooks
const hook = await agents.webhooks.create({
  agentId: "your-agent-id",
  url: "https://your-site.com/api/agent-events",
  events: ["turn.completed", "watch.alert"],
});

// Enable origin-locked browser embeds (server-side once)
const { embed_id } = await agents.embed.configure("your-agent-id", {
  embedEnabled: true,
  headlessEnabled: true,
  allowedOrigins: ["https://your-site.com"],
  rateLimitPerMinute: 30,
  scope: "readonly",
});
```

In the browser, never expose your Router key — use `createAgentEmbed` with the publishable `embed_id`:

```ts
import { createAgentEmbed } from "@heyditto/sdk/agents";

const embed = createAgentEmbed({
  embedId: "emb_...",
  container: document.getElementById("ditto-agent"), // optional drop-in widget
});

// Or drive it headlessly in React / Solid / Vue:
for await (const evt of embed.stream("What changed on SN118 today?")) {
  if (evt.event === "turn.delta") console.log(evt.data.delta);
}
```

## Read and search Public Spaces ("Ditto Hub")

```ts
import { createPublicSpaces } from "@heyditto/sdk/spaces";

// Anonymous reads work with no API key:
const hub = createPublicSpaces();
const { spaces } = await hub.list();
const bittensor = await hub.get("bittensor");
const { hits } = await hub.search("bittensor", { query: "SN118 validator updates", limit: 10 });

// Pass a Router key for higher rate limits and space webhooks:
const authedHub = createPublicSpaces(process.env.DITTO_ROUTER_KEY!);
await authedHub.webhooks.create("bittensor", {
  url: "https://your-site.com/api/space-events",
  events: ["space.memory.published"],
});
```

## Use Dreams with your own vector database

```ts
import { createDreams } from "@heyditto/sdk/dreams";

const dreams = createDreams(process.env.DITTO_ROUTER_KEY!);
const result = await dreams.extract({
  items: [{ id: "idea-1", input: "Keep the shuffle on the hi-hats." }],
});
const query = await dreams.embed({ texts: ["drum timing"] });
```

Use the returned memory vectors and query vectors with your database. Check the embedding model and dimensions before searching. The SDK creates a request ID for each call and returns it as `request_id`. To use your own, pass a fresh `request_id` with each call. Review failed items in the extract result.

To resolve a collision, pass the candidate and relevant records from the same user and space. Inspect the returned operations before applying any changes.

```ts
const response = await dreams.refine({
  subject_collisions: [{
    candidate: { candidate_id: "new-1", name: "Percussion", item_ids: ["idea-1"] },
    priors: [{ id: "existing-1", name: "Drums" }],
  }],
});
```

All three methods accept an optional AbortSignal as the second argument. The SDK sends the supplied text and prior records to Ditto. It never connects to your database. Your application controls consent, storage and write permissions. DreamsError includes the status, code and requestId. You can also import the request and response schemas to check data without making a request.

## Send a clip from a trusted host

Keep the Router key on your server or in a desktop main process. Capture audio with permission and wait for the user to confirm sending. Pass base64 without a data URL prefix.

```js
import { audioPart, createRouter } from "@heyditto/sdk";

const router = createRouter(process.env.DITTO_ROUTER_KEY);

export async function describeClip(mime, base64, signal) {
  const clip = audioPart(mime, base64);
  if (!clip) throw new Error("Choose a WAV or MP3 file");
  const response = await router.chat({
    model: "google/gemini-3.5-flash-lite",
    messages: [{ role: "user", content: [
      { type: "text", text: "Describe my rhythm" }, clip,
    ] }],
  }, signal);
  if (!response.ok) throw new Error("Router returned " + response.status);
  return response;
}
```

The client returns a fetch Response. Bound response size before decoding. It rejects redirects, times out after ten minutes and accepts an AbortSignal. For prevalidated JSON call `router.postSerialized(body, signal)`. This low-level method forwards the original string unchanged and bypasses schema validation. The host owns request size limits, credential storage and retries. The SDK does no recording or persistence.

## Give your agent a feedback tool

```js
import { createFeedbackTool } from "@heyditto/sdk";

const dialog = document.querySelector("#feedback");
const feedback = createFeedbackTool("My Studio", () => dialog.showModal());

// Offer this definition only in interactive sessions.
const tools = [feedback.definition];

// Dispatch only after checking the current session's permissions.
function handleCall(name, args) {
  if (name !== feedback.definition.function.name) throw new Error("Unknown tool");
  return feedback.execute(args);
}

// Preview the report on a user gesture.
function preview(userText) {
  return feedback.report(userText);
}
```

The model can request a form with an empty object. It cannot supply report contents. The host collects up to 2,000 characters directly from the user, shows the destination and asks before sharing. The SDK has no submission endpoint. Keep chat history, recordings and logs separate.

Run `npm ci`, `npm run check` and `npm test` for the offline fixtures. Releases use conventional commits on main.

## Releases

Merging a releasable commit to `main` runs `.github/workflows/publish.yml` in two jobs. `version` runs semantic-release, tags the version, creates the GitHub release and packs the tarball. It has no npm access. `stage` can reach npm through OIDC, but only downloads that tarball and runs `npm stage publish`. It never installs dependencies or runs package scripts.

A staged version is not public. A maintainer approves it with 2FA on the package page on npmjs.com, or with `npm stage list` and `npm stage approve <stage-id>`. Compare the SHA-512 in the run summary with `npm stage download <stage-id>` first. The tag and GitHub release exist before approval.

If `stage` fails, fix the cause and re-run only that job. Do not publish by hand or add an npm token. If you reject a version, land another `fix:` commit to release the next one.

## Sign in and use Ditto Files

The app artifact API requires an enabled public app, a verified HTTPS callback
and explicit `artifacts:app` consent. Availability is limited to registered
formats and origins. No Router key, client secret or background access is needed.

```ts
import { DittoArtifacts } from "@heyditto/sdk/artifacts";

const files = new DittoArtifacts(clientId, "https://music.example/callback");
// When the musician chooses Sign in
const request = await files.beginSignIn();
sessionStorage.setItem("pending", JSON.stringify(request));
location.assign(request.url);

// On return, before loading any other resources
const pending = JSON.parse(sessionStorage.getItem("pending") ?? "null");
sessionStorage.removeItem("pending");
const callback = location.href;
history.replaceState(null, "", "/callback");
await files.finishSignIn(pending, callback);
const saved = await files.save({title, format, data});
const copy = await files.open(saved.id);
```

Keep the verifier in the initiating tab or native main process. Never log the
callback or accept pending state from the redirect. Sign-out drops the in-memory
session. Disconnect the app in Ditto to revoke the grant. Reconnect after expiry.
A save creates a new private file. Call `list()` to browse files. Only after
the creator confirms that anyone with the link can copy the loop, call
`share({title, format, data})` with a supported loop export. Use `readShare(shareId)`
without signing in. Validate the returned format before playback. Save an edited
copy with `save`. A creator can `revoke(shareId)` to stop subsequent reads.

To publish a new version without changing the link, call `updateShare`:

```ts
const page = await files.share({title, format, data});
const next = await files.updateShare(page.shareId, {
  title, format, data: changed, ifRevision: page.revision, // optional
});
// next.shareId and next.id are unchanged. next.revision went up.
```

It replaces the whole document. Readers get the new version on their next load.
Only the account that published the page can update it, through the same app and
in the same format. Pages published with earlier SDK versions can be updated too.
A failed update leaves the old version up. `DittoArtifactError.status` is 404 when
the page was revoked or isn't this account's, and 409 when `ifRevision` is stale.
Without `ifRevision`, the last update wins. Repeating an update that already landed
returns the current revision.

### Managed JSON artifacts

An enabled Ditto app with an artifacts grant can use Ditto as its file store.
The host needs no database, bucket, upload server or service key. It still
provides a registered callback and any custom interactive viewer. The link
below serves JSON. Ditto does not execute an app's HTML or JavaScript.

```ts
// Use the signed-in files client above.
type Score = { tempo: number };
const scores = files.collection("example.score.v1", (data): data is Score =>
  typeof data === "object" && data !== null && "tempo" in data &&
  typeof data.tempo === "number" && Number.isFinite(data.tempo)
);
const saved = await scores.save("Take one", {tempo: 118});
const take = await scores.open(saved.id);
const recent = await scores.list(); // matching documents in the latest 100 app files

// Run only after the user agrees that anyone with the URL can read and copy it.
const edition = await scores.publish(take.title, take.data);
const copy = await scores.readLink(edition.url); // also works signed out
await scores.update(edition.shareId, "Take two", {tempo: 122}); // same URL
await scores.revoke(edition.shareId); // stops future reads, leaves copies intact
```

Use a dotted, lower-case format with a version and an object up to 1 MiB
serialized as UTF-8 JSON. Validate the entire payload before using it. Treat
public data as untrusted. The URL is a bearer link, so keep it out of logs.
Each `save` or `publish` creates a snapshot. `update` replaces a published one. Existing app-specific formats
can have additional restrictions, including private-only files.

### Creator profiles

Reuse the existing Ditto username across applications. Request profile consent
only when a signed-in creator needs to see their own handle. In a desktop main
process, use the usual Ditto Files sign-in flow with this client.

```ts
import { DittoProfiles, DittoArtifacts } from "@heyditto/sdk";
const files = new DittoArtifacts(clientId, callbackURL, { profile: true });
// After finishSignIn
const handle = await files.myHandle();
if (handle) {
  const profile = await DittoProfiles.get(handle);
  console.log(DittoProfiles.url(handle), profile?.bio, profile?.links);
}
```

For other OIDC clients use DittoProfiles.fromUserInfo with verified profile
claims. Anonymous get returns null for an unknown handle. Treat links as public
user input. Verify ownership with the artifact service before giving credit.
Never populate a profile by enumerating a creator’s unlisted or private files.

### Sovereign Memory (`@heyditto/sdk/sovereign`)

Client-side end-to-end encrypted vault crypto, purely-passkey WebAuthn PRF
ceremonies (passphrase optional), multi-passkey root keybags, and `/api/v6/sovereign`
sync for external Ditto Apps.

```ts
import {
  createEncryptedRecords,
  createHttpTransport,
  mintSovereignPartnerToken,
  sovereignSubjectId,
} from "@heyditto/sdk/sovereign";

// On your app server (never expose DITTO_OIDC_CLIENT_SECRET to browsers):
const { token, subjectId } = await mintSovereignPartnerToken({
  appId: process.env.DITTO_APP_ID!,
  clientSecret: process.env.DITTO_OIDC_CLIENT_SECRET!,
  externalUserId: user.opaqueId, // wallet, Google sub, email-OTP id, etc.
});

// In the browser:
const records = createEncryptedRecords({
  userId: subjectId, // sov:<appId>:<externalUserId>
  transport: createHttpTransport({
    baseUrl: "https://api.heyditto.ai",
    getToken: () => fetchFreshPartnerToken(),
  }),
  collection: "chats",
  passkey: { rpName: "My App", displayName: "My App Vault" },
});

// Purely-passkey setup (no passphrase required)
const { recoveryCode } = await records.setUp({ passkey: true });
await records.save({ id: "chat-1", value: { messages: [...] } });

// Wipe local browser storage and restore with passkey
await records.forgetThisBrowser();
await records.restore({ passkey: true });

// Inspect raw server ciphertext (zero plaintext)
const relayView = await records.inspectRelay();
```

`vaultRpId(hostname)` isolates `*.heyditto.app` subdomains and partner custom
domains to their exact hostname so apps never share WebAuthn credentials across
subdomains. For testing without a live relay, import `createMemoryRelay` and
`createMemoryDeviceStore` from `@heyditto/sdk/sovereign/testing`. See
[`examples/sovereign-chat/`](examples/sovereign-chat/README.md) for a complete
working private AI chat app and Cloudflare Worker backend.

> **Cloudflare Workers note:** `@heyditto/sdk` uses `redirect: "error"` on
> authenticated `fetch` calls. Add `compatibility_flags = ["fetch_redirect_error"]`
> to your `wrangler.toml` when calling `createRouter` or other SDK transports
> from a Cloudflare Worker.
