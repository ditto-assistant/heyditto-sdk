export const ROUTER_BASE = "https://router.heyditto.ai/v1";

export function createRouter(key, transport = fetch) {
  if (typeof key !== "string" || !key.trim()) throw new Error("Missing Ditto Router key");

  // A host that already validated the serialized body can send those exact bytes.
  function postSerialized(body, signal) {
    if (typeof body !== "string") throw new TypeError("Expected a JSON string");
    const timeout = AbortSignal.timeout(600_000);
    return transport(ROUTER_BASE + "/chat/completions", {
      method: "POST",
      redirect: "error",
      credentials: "omit",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: "Bearer " + key,
      },
      body,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  }

  return {
    postSerialized,
    chat: (request, signal) => postSerialized(JSON.stringify(request), signal),
  };
}

export function audioPart(mime, data) {
  const type = mime.split(";")[0].trim().toLowerCase();
  const format = /^audio\/(?:x-)?(?:wav|wave|vnd\.wave)$/.test(type) ? "wav" : /^audio\/(?:mpeg|mp3)$/.test(type) ? "mp3" : undefined;
  return format ? { type: "input_audio", input_audio: { data, format } } : undefined;
}

// The model can request a blank form. Only the host can populate or share a report.
export function createFeedbackTool(app, open) {
  if (typeof app !== "string" || !app.trim() || /[\r\n]/.test(app)) throw new Error("Expected an app name");
  return {
    definition: {
      type: "function",
      function: {
        name: "open_feedback",
        description: "Only when the user asks to report a bug or give the app developers feedback, open a feedback form. Never claim a report was sent.",
        parameters: { type: "object", properties: {}, additionalProperties: false },
      },
    },
    execute(args) {
      if (!args || typeof args !== "object" || Array.isArray(args) || Object.keys(args).length) {
        throw new Error("Feedback requires an empty object");
      }
      open();
      return "Feedback form opened. Nothing was sent.";
    },
    report(message) {
      if (typeof message !== "string" || !message.trim() || message.length > 2000) {
        throw new Error("Enter 1 to 2000 characters");
      }
      return app.trim() + " feedback\n\n" + message.trim();
    },
  };
}
