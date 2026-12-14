import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { issueBypassCookie, sign } from "../src/bypass";
import { STAFF_HEADER, handleStaffLink, isStaff, issueStaffCookie, staffToken } from "../src/staff";
import type { Env } from "../src/types";

const NOW = 1_800_000_000;
const e = env as unknown as Env;
const SECRET = "test-secret";   // BYPASS_SECRET from vitest.config.ts bindings
const cookieOf = (setCookie: string) => setCookie.split(";")[0];
const req = (headers: Record<string, string> = {}) => new Request("https://learn.saylor.org/course/view.php?id=1", { headers });

describe("staff link", () => {
  it("staff link with good token sets bk_staff", async () => {
    const res = await handleStaffLink(new Request(`https://learn.saylor.org/_backup/staff?token=${SECRET}`), e, NOW);
    expect(res).not.toBeNull();
    expect(res!.status).toBe(302);
    expect(res!.headers.get("Location")).toBe("/");
    expect(res!.headers.get("Cache-Control")).toBe("no-store");
    expect(res!.headers.get("Referrer-Policy")).toBe("no-referrer");
    const sc = res!.headers.get("Set-Cookie")!;
    expect(sc).toMatch(/^bk_staff=\d+\.[A-Za-z0-9]+; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=28800$/);
    // and the cookie it set makes the next request staff
    expect(await isStaff(req({ Cookie: cookieOf(sc) }), e, NOW)).toBe(true);
  });

  it("bad token is 403", async () => {
    for (const q of ["?token=nope", "?token=", ""]) {
      const res = await handleStaffLink(new Request(`https://learn.saylor.org/_backup/staff${q}`), e, NOW);
      expect(res!.status).toBe(403);
      expect(res!.headers.get("Cache-Control")).toBe("no-store");
      expect(res!.headers.get("Referrer-Policy")).toBe("no-referrer");
      expect(res!.headers.get("Set-Cookie")).toBeNull();
    }
  });

  it("returns null for any other path, and answers every other method itself (never sent on with the token)", async () => {
    expect(await handleStaffLink(new Request(`https://learn.saylor.org/_backup/bypass?token=${SECRET}`), e, NOW)).toBeNull();
    expect(await handleStaffLink(new Request("https://learn.saylor.org/"), e, NOW)).toBeNull();
    const post = await handleStaffLink(new Request(`https://learn.saylor.org/_backup/staff?token=${SECRET}`, { method: "POST" }), e, NOW);
    expect(post!.status).toBe(405);
    expect(post!.headers.get("Set-Cookie")).toBeNull();
  });

  it("an unset secret never lets the link in", async () => {
    const res = await handleStaffLink(new Request("https://learn.saylor.org/_backup/staff?token="), { ...e, BYPASS_SECRET: "" }, NOW);
    expect(res!.status).toBe(403);
  });
});

describe("isStaff", () => {
  it("header token is staff", async () => {
    const t = await staffToken(e);
    expect(t).toBeTruthy();
    expect(await isStaff(req({ [STAFF_HEADER]: t! }), e, NOW)).toBe(true);
    expect(await isStaff(req({ [STAFF_HEADER]: "wrong" }), e, NOW)).toBe(false);
    expect(await isStaff(req({ [STAFF_HEADER]: SECRET }), e, NOW)).toBe(false);
    expect(await isStaff(req(), e, NOW)).toBe(false);
  });

  it("bypass cookie is not staff", async () => {
    const bypass = cookieOf(await issueBypassCookie(e, NOW));
    expect(await isStaff(req({ Cookie: bypass }), e, NOW)).toBe(false);
    // renaming a bypass cookie to bk_staff doesn't forge it: the signed purpose differs
    const forged = bypass.replace("bk_bypass=", "bk_staff=");
    expect(await isStaff(req({ Cookie: forged }), e, NOW)).toBe(false);
    const exp = NOW + 3600;
    expect(await isStaff(req({ Cookie: `bk_staff=${exp}.${await sign(SECRET, String(exp))}` }), e, NOW)).toBe(false);
  });

  it("expired staff cookie is not staff", async () => {
    const old = cookieOf(await issueStaffCookie(e, NOW - 9 * 3600));
    expect(await isStaff(req({ Cookie: old }), e, NOW)).toBe(false);
    const fresh = cookieOf(await issueStaffCookie(e, NOW));
    expect(await isStaff(req({ Cookie: fresh }), e, NOW)).toBe(true);
    expect(await isStaff(req({ Cookie: `other=1; ${fresh}` }), e, NOW)).toBe(true);
  });

  it("a tampered staff cookie, or an unset secret, is not staff", async () => {
    const good = cookieOf(await issueStaffCookie(e, NOW));
    const [name, val] = good.split("=");
    const [exp, sig] = val.split(".");
    expect(await isStaff(req({ Cookie: `${name}=${Number(exp) + 60}.${sig}` }), e, NOW)).toBe(false);
    expect(await isStaff(req({ Cookie: good }), { ...e, BYPASS_SECRET: "" }, NOW)).toBe(false);
    expect(await isStaff(req({ [STAFF_HEADER]: (await staffToken(e))! }), { ...e, BYPASS_SECRET: "" }, NOW)).toBe(false);
  });

  it("staffToken is null without a secret and differs from the probe token", async () => {
    expect(await staffToken({ BYPASS_SECRET: "" })).toBeNull();
    const { probeToken } = await import("../src/bypass");
    expect(await staffToken(e)).not.toBe(await probeToken(e));
  });
});
