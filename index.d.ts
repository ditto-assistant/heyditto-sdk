export declare const ROUTER_BASE: "https://router.heyditto.ai/v1";

export interface AudioPart {
  type: "input_audio";
  input_audio: { data: string; format: "mp3" | "wav" };
}

export declare function audioPart(mime: string, base64: string): AudioPart | undefined;

export interface FunctionTool {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface RouterRequest {
  model: string;
  messages: readonly { role: "system" | "user" | "assistant" | "tool"; content: string | readonly unknown[] | null }[];
  tools?: readonly FunctionTool[];
  [option: string]: unknown;
}

export declare function createRouter(key: string, transport?: typeof fetch): {
  chat(request: RouterRequest, signal?: AbortSignal): Promise<Response>;
  postSerialized(body: string, signal?: AbortSignal): Promise<Response>;
};

export declare function createFeedbackTool(app: string, open: () => void): {
  definition: FunctionTool;
  execute(args: Record<string, unknown>): string;
  report(message: string): string;
};
