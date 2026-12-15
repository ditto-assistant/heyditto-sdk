export const ROUTER_BASE = "https://router.heyditto.ai/v1";
export type Transport = (url: string, init: RequestInit) => Promise<Response>;

export function connect(key: string, transport: Transport) {
  if (typeof key !== "string" || !/^[!-~]+$/.test(key)) throw new Error("Missing or invalid Ditto API key");
  if (typeof transport !== "function") throw new TypeError("Expected a fetch transport");
  return (path: string, body: string, timeoutMs: number, signal?: AbortSignal) => {
    const timeout = AbortSignal.timeout(timeoutMs);
    return transport(ROUTER_BASE + path, {
      method: "POST", redirect: "error", credentials: "omit",
      headers: { "Content-Type": "application/json", Accept: "application/json", Authorization: "Bearer " + key },
      body, signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  };
}
