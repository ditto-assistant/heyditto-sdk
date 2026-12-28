// Public clients. No secret, persistent token store, or ambient credentials.
import { DittoProfiles } from "./profiles.js";
import { z } from "zod";

const api = "https://api.heyditto.ai";
const base = api + "/app-artifacts/v1";
const scope = "openid artifacts:app";
const key = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const file = z.object({ title: z.string().trim().min(1).max(80), format: z.string().min(1), data: z.json() });
const summary = file.omit({ data: true }).extend({ id: key, shareId: key.optional(), handle: z.string().min(1).optional(),
  revision: z.number().int().positive().optional(), updatedAt: z.string().min(1).optional() });
const shared = summary.extend({ shareId: key });
const updated = shared.extend({ revision: z.number().int().positive(), updatedAt: z.string().min(1) });
const update = file.extend({ ifRevision: z.number().int().positive().optional() });
const opened = summary.extend({ data: z.json() });
const login = z.object({
  state: z.string().regex(/^[\w-]{43}$/), verifier: z.string().regex(/^[\w-]{43}$/),
  createdAt: z.number().int(), url: z.string(),
});
export type PendingSignIn = z.infer<typeof login>;
export type ArtifactInput = { title: string; format: string; data: unknown };
export type ArtifactSummary = z.infer<typeof summary>;
/** Set ifRevision to refuse the update when someone published a newer revision. */
export type ArtifactUpdate = ArtifactInput & { ifRevision?: number | undefined };
export type UpdatedArtifact = z.infer<typeof updated>;
export type Artifact = z.infer<typeof opened>;

/** A write succeeded on the previous account. Never retry it automatically. */
export class ArtifactWriteCompleted extends Error {
  readonly committed = true;
  constructor() { super("Write completed on the previous Ditto account. Do not retry."); }
}

export class DittoArtifactError extends Error {
  constructor(public readonly status: number) {
    super("Ditto Files request failed (" + status + ")");
  }
}

function encode(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
function random() { return encode(crypto.getRandomValues(new Uint8Array(32))); }

async function request(url: string, init: RequestInit): Promise<unknown> {
  const res = await fetch(url, {
    ...init, credentials: "omit", redirect: "error", cache: "no-store",
    referrerPolicy: "no-referrer", signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new DittoArtifactError(res.status);
  return res.status === 204 ? undefined : res.json();
}

export class DittoArtifacts {
  readonly #scope: string;
  readonly #client: string;
  readonly #redirect: string;
  #session?: { token: string; expires: number } | undefined;
  #generation = 0;

  constructor(clientId: string, redirectURI: string, options?: { profile?: boolean }) {
    this.#scope = options?.profile ? scope + " profile" : scope;
    this.#client = key.parse(clientId);
    const uri = new URL(redirectURI);
    if (uri.protocol !== "https:" || uri.username || uri.password || uri.search || uri.hash)
      throw new Error("Register a dedicated HTTPS callback without query or fragment");
    this.#redirect = uri.href;
  }

  async beginSignIn(): Promise<PendingSignIn> {
    const state = random(), verifier = random();
    const challenge = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    const url = new URL("/authorize", api);
    url.search = new URLSearchParams({
      client_id: this.#client, redirect_uri: this.#redirect, response_type: "code",
      scope: this.#scope, state, code_challenge_method: "S256", code_challenge: encode(new Uint8Array(challenge)),
    }).toString();
    return { state, verifier, createdAt: Date.now(), url: url.href };
  }

  // Pass the pending request from your own tab or main process, never from the callback.
  async finishSignIn(pending: PendingSignIn, callbackURL: string): Promise<void> {
    const { state, verifier, createdAt } = login.parse(pending);
    const callback = new URL(callbackURL);
    const params = new URLSearchParams(callback.search);
    callback.search = "";
    const code = params.get("code");
    const age = Date.now() - createdAt;
    if (callback.href !== this.#redirect || age < 0 || age > 600000 ||
        !code || params.getAll("code").length !== 1 || params.has("error") ||
        params.getAll("state").length !== 1 || params.get("state") !== state ||
        (params.has("iss") && params.get("iss") !== api))
      throw new Error("Invalid or expired Ditto sign-in response");
    const generation = ++this.#generation;
    const grant = z.object({
      access_token: z.string().regex(/^[!-~]+$/), expires_in: z.number().int().positive(),
      token_type: z.string().regex(/^Bearer$/i), scope: z.string(),
    }).parse(await request(api + "/token", {
      method: "POST", body: new URLSearchParams({
        grant_type: "authorization_code", client_id: this.#client, code,
        redirect_uri: this.#redirect, code_verifier: verifier,
      }),
    }));
    if (generation !== this.#generation || !this.#scope.split(" ").every(s => grant.scope.split(" ").includes(s)))
      throw new Error("Ditto Files sign-in cancelled or permission missing");
    this.#session = { token: grant.access_token, expires: Date.now() + 1000 * grant.expires_in };
  }

  get signedIn(): boolean { return Date.now() < (this.#session?.expires ?? 0); }
  signOut(): void { this.#generation++; this.#session = undefined; }

  async #private(path: string, method = "GET", body?: unknown) {
    const session = this.#session;
    if (!session || !this.signedIn) throw new DittoArtifactError(401);
    const headers = new Headers({ Authorization: "Bearer " + session.token });
    const init: RequestInit = { method, headers };
    if (body !== undefined) {
      headers.set("Content-Type", "application/json");
      init.body = JSON.stringify(body);
    }
    try {
      const data = await request(path === "/userinfo" ? api + path : base + path, init);
      if (this.#session !== session) {
        if (method !== "GET") throw new ArtifactWriteCompleted();
        throw new DittoArtifactError(401);
      }
      return data;
    } catch (err) {
      if (this.#session === session && err instanceof DittoArtifactError && err.status === 401) this.signOut();
      throw err;
    }
  }

  /** Bind a private collection and its unlisted editions to one document format.
   * Supply a validator, not a migration or a transform. No hosting keys required. */
  collection<T extends object>(format: string, validate: (value: unknown) => value is T) {
    z.string().max(96).regex(/^[a-z][a-z0-9_-]*(\.[a-z][a-z0-9_-]*)+$/).parse(format);
    const check = (value: unknown): T => {
      if (!value || typeof value !== "object" || Array.isArray(value) || !validate(value))
        throw new TypeError("Unexpected artifact data");
      return value;
    };
    const input = (title: string, data: T) => {
      const json = JSON.stringify(z.json().parse(data));
      if (new TextEncoder().encode(json).length > 1048576) throw new RangeError("Artifact exceeds 1 MiB");
      return { title, format, data: check(JSON.parse(json)) };
    };
    const read = (doc: ArtifactInput) => {
      if (doc.format !== format) throw new TypeError("Unexpected artifact format");
      return { title: doc.title, format, data: check(doc.data) };
    };
    const shareUrl = (id: string) => base + "/shares/" + key.parse(id);
    return {
      list: async () => (await this.list()).filter(doc => doc.format === format),
      save: (title: string, data: T) => this.save(input(title, data)),
      open: async (id: string) => read(await this.open(id)),
      publish: async (title: string, data: T) => {
        const saved = await this.share(input(title, data));
        return { ...saved, url: shareUrl(saved.shareId) };
      },
      /** Replace a published document. Its URL stays the same. */
      update: async (shareId: string, title: string, data: T, options?: { ifRevision?: number | undefined }) => {
        const saved = await this.updateShare(shareId, { ...input(title, data), ifRevision: options?.ifRevision });
        return { ...saved, url: shareUrl(saved.shareId) };
      },
      readLink: async (url: string) => {
        const id = url.slice(url.lastIndexOf("/") + 1);
        if (url !== shareUrl(id)) throw new TypeError("Expected a Ditto artifact URL");
        return read(await this.readEdition(id));
      },
      revoke: (shareId: string) => this.revoke(shareId),
    };
  }

  /** Requires explicit profile consent at sign-in. Returns only the Ditto handle. */
  async myHandle(): Promise<string | null> {
    if (this.#scope === scope) throw new Error("Enable profile access before sign-in");
    return DittoProfiles.fromUserInfo(await this.#private("/userinfo"));
  }

  async list(): Promise<ArtifactSummary[]> {
    return z.object({ items: z.array(summary) }).parse(await this.#private("/files")).items;
  }
  async open(id: string): Promise<Artifact> {
    return opened.parse(await this.#private("/files/" + key.parse(id)));
  }
  async save(input: ArtifactInput): Promise<ArtifactSummary> {
    return summary.parse(await this.#private("/files", "POST", file.parse(input)));
  }
  async share(input: ArtifactInput): Promise<ArtifactSummary & { shareId: string }> {
    return shared.parse(await this.#private("/shares", "POST", {
      ...file.parse(input), visibility: "unlisted", allowRemix: true,
    }));
  }
  /** Replace the title and data behind a published link. The link and file id
   * stay the same, and readers get the new version on their next load. Only the
   * publishing account can update, through the same app and in the same format.
   * Rejects with status 404 for a revoked or unknown link and 409 when
   * ifRevision is stale. Repeating an update that already landed is harmless. */
  async updateShare(shareId: string, input: ArtifactUpdate): Promise<UpdatedArtifact> {
    const id = key.parse(shareId);
    const saved = updated.parse(await this.#private("/shares/" + id, "PUT", update.parse(input)));
    if (saved.shareId !== id) throw new TypeError("Unexpected artifact link");
    return saved;
  }
  async revoke(shareId: string): Promise<void> {
    await this.#private("/shares/" + key.parse(shareId), "DELETE");
  }
  /** An anonymous read bound to the registered application, including attribution when published. */
  async readEdition(shareId: string) {
    const doc = file.extend({ clientId: key, handle: z.string().min(1).optional() })
      .parse(await request(base + "/shares/" + key.parse(shareId), {}));
    if (doc.clientId !== this.#client) throw new TypeError("Unexpected artifact app");
    return doc;
  }
  async readShare(shareId: string): Promise<ArtifactInput> {
    return file.parse(await request(base + "/shares/" + key.parse(shareId), {}));
  }
}
