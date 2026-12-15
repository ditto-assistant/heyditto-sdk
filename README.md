# HeyDitto SDK

Use Ditto Router for chat, audio prompts and Dreams. The SDK ships JavaScript and generated TypeScript declarations. Runtime schemas check inputs and Dreams responses. Supports Node 22+ and modern browsers. MIT licensed.

```sh
npm install @heyditto/sdk
```

## Use Dreams with your own vector database

```ts
import { createDreams } from "@heyditto/sdk/dreams";

const dreams = createDreams(process.env.DITTO_ROUTER_KEY!);
const result = await dreams.extract({
  request_id: crypto.randomUUID(),
  items: [{ id: "idea-1", input: "Keep the shuffle on the hi-hats." }],
});
const query = await dreams.embed({
  request_id: crypto.randomUUID(),
  texts: ["drum timing"],
});
```

Use the returned memory vectors and query vectors with your database. Check the embedding model and dimensions before searching. Each API call needs a fresh request ID. Review failed items in the extract result.

To resolve a collision, pass the candidate and relevant records from the same user and space. Inspect the returned operations before applying any changes.

```ts
const response = await dreams.refine({
  request_id: crypto.randomUUID(),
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

Run `npm ci`, `npm run check` and `npm test` for the offline fixtures. Releases use conventional commits on main and npm trusted publishing.
