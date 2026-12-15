import { z } from "zod";
import { connect, type Transport } from "./transport.js";
export { ROUTER_BASE, type Transport } from "./transport.js";

const text = z.string().refine(s => s.trim().length > 0);
const audio = z.strictObject({
  type: z.literal("input_audio"),
  input_audio: z.strictObject({ data: z.base64().min(1), format: z.enum(["mp3", "wav"]) }),
});
export type AudioPart = z.infer<typeof audio>;

export function audioPart(mime: string, data: string): AudioPart | undefined {
  const type = mime.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  const format = /^audio\/(?:x-)?(?:wav|wave|vnd\.wave)$/.test(type) ? "wav" : /^audio\/(?:mpeg|mp3)$/.test(type) ? "mp3" : undefined;
  return format ? audio.parse({ type: "input_audio", input_audio: { data, format } }) : undefined;
}

const tool = z.strictObject({
  type: z.literal("function"),
  function: z.strictObject({
    name: text, description: z.string().optional(), parameters: z.record(z.string(), z.unknown()).optional(), strict: z.boolean().optional(),
  }),
});
export type FunctionTool = z.infer<typeof tool>;
const parts = z.discriminatedUnion("type", [
  audio,
  z.strictObject({ type: z.literal("text"), text: z.string() }),
  z.strictObject({ type: z.literal("image_url"), image_url: z.strictObject({
    url: text, detail: z.enum(["low", "high", "auto"]).optional(),
  }) }),
]);
const message = z.looseObject({
  role: z.enum(["system", "user", "assistant", "tool"]),
  content: z.union([z.string(), z.array(parts).min(1), z.null()]).optional(),
  tool_call_id: text.optional(),
  tool_calls: z.array(z.looseObject({
    id: text, type: z.literal("function"), function: z.object({ name: text, arguments: z.string() }),
  })).optional(),
}).refine(m => m.role !== "tool" || !!m.tool_call_id, "Missing tool_call_id")
  .refine(m => m.content != null || (m.role === "assistant" && !!m.tool_calls?.length), "Missing message content");

export const routerRequest = z.looseObject({
  model: text, messages: z.array(message).min(1),
  tools: z.array(tool).optional(), tool_choice: z.union([
    z.enum(["auto", "required", "none"]),
    z.strictObject({ type: z.literal("function"), function: z.strictObject({name: text}) }),
  ]).optional(),
  parallel_tool_calls: z.boolean().optional(), temperature: z.number().min(0).max(2).optional(),
  max_tokens: z.int().positive().max(1_000_000).optional(),
  response_format: z.looseObject({type: z.enum(["json_object", "json_schema", "text"])}).optional(),
});
export type RouterRequest = z.input<typeof routerRequest>;

export function createRouter(key: string, transport: Transport = fetch) {
  const post = connect(key, transport);
  function postSerialized(body: string, signal?: AbortSignal) {
    if (typeof body !== "string") throw new TypeError("Expected a JSON string");
    return post("/chat/completions", body, 600_000, signal);
  }
  function chat(request: RouterRequest, signal?: AbortSignal) {
    return postSerialized(JSON.stringify(routerRequest.parse(request)), signal);
  }
  return { postSerialized, chat };
}

// The model can request a blank form. Only the host can populate or share a report.
export function createFeedbackTool(app: string, open: () => void) {
  if (typeof app !== "string" || !app.trim() || /[\r\n]/.test(app)) throw new Error("Expected an app name");
  if (typeof open !== "function") throw new TypeError("Expected a form callback");
  return {
    definition: {
      type: "function",
      function: {
        name: "open_feedback",
        description: "Only when the user asks to report a bug or give the app developers feedback, open a feedback form. Never claim a report was sent.",
        parameters: { type: "object", properties: {}, additionalProperties: false },
      },
    } satisfies FunctionTool,
    execute(args: Record<string, unknown>) {
      if (!args || typeof args !== "object" || Array.isArray(args) || Object.keys(args).length) {
        throw new Error("Feedback requires an empty object");
      }
      open();
      return "Feedback form opened. Nothing was sent.";
    },
    report(message: string) {
      if (typeof message !== "string" || !message.trim() || message.length > 2000) {
        throw new Error("Enter 1 to 2000 characters");
      }
      return app.trim() + " feedback\n\n" + message.trim();
    },
  };
}
