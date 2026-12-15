# HeyDitto SDK

Build an app that sends audio prompts through Ditto Router and lets users give feedback without exposing their conversation to a bug tracker. Runs on Node 22+ and modern browsers. No runtime dependencies. MIT licensed.

Install the GitHub release with `npm install github:ditto-assistant/heyditto-sdk#v0.1.0`. This preview is distributed through GitHub.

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

The client returns a fetch Response. Bound response size before decoding. It rejects redirects, times out after ten minutes and accepts an AbortSignal. For prevalidated JSON call `router.postSerialized(body, signal)`. The host owns request size limits, credential storage and retries. The SDK does no recording or persistence.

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

Run `npm test` for the offline transport and feedback fixtures.
