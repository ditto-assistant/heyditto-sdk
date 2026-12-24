import { z } from "zod";

const handle = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/);
const profile = z.object({
  handle, bio: z.string(),
  links: z.array(z.object({
    title: z.string().trim().min(1),
    url: z.url({ protocol: /^https$/ }).refine(raw => {
      const url = new URL(raw);
      return !url.username && !url.password && !raw.includes("\\");
    }),
  })),
});
export type DittoProfile = z.infer<typeof profile>;

export class DittoProfiles {
  static handle(input: string): string {
    return handle.parse(input.trim().replace(/^@/, "")).toLowerCase();
  }

  static url(input: string): string {
    return "https://share.heyditto.ai/@" + this.handle(input);
  }

  /** Pass claims from the provider's verified UserInfo response. */
  static fromUserInfo(claims: unknown): string | null {
    const user = z.object({ preferred_username: handle.optional() }).parse(claims);
    return user.preferred_username ? this.handle(user.preferred_username) : null;
  }

  /** Anonymous read of the creator's public fields. Never lists their files. */
  static async get(input: string): Promise<DittoProfile | null> {
    const expected = this.handle(input);
    const response = await fetch("https://api.heyditto.ai/app-artifacts/v1/profiles/" + expected, {
      credentials: "omit", redirect: "error", cache: "no-store",
      referrerPolicy: "no-referrer", signal: AbortSignal.timeout(15000),
    });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error("Ditto profile unavailable (" + response.status + ")");
    const data = profile.parse(await response.json());
    if (this.handle(data.handle) !== expected) throw new Error("Unexpected creator");
    return { ...data, handle: expected };
  }
}
