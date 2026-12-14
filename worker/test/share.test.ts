import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetKvCache } from "../src/kvcache";
import { PREVIEW_COOKIE } from "../src/preview";
import { handle } from "../src/route";
import { SHARE_COOKIE, signShare, verifyShareToken } from "../src/share";
import { PREVIEW_HOST, TEST_HOST } from "../src/sites";
import { issueStaffCookie, isStaff, staffToken } from "../src/staff";
import type { Env } from "../src/types";

// Share links (Tom, 2026-10-30): one person, one site, until the link runs out or is cancelled, on the preview host only.
const e = env as unknown as Env;
const EXP = 1793984400;            // Nov 6, 2026, 12:00 PM EST
const NOW = EXP - 7 * 86400;       // a week before
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const json = { httpMetadata: { contentType: "application/json" } };
const html = { httpMetadata: { contentType: "text/html; charset=utf-8" } };
const setCookies = (r: Response) => (r.headers as unknown as { getSetCookie(): string[] }).getSetCookie();
const REFUSED = "This share link has expired or was cancelled.";
const LANDING = "This is Saylor's staff preview of the backup site.";

// The same fixed vector is checked in build/tests/test_share.py, so the CLI and the Worker can't drift apart.
const VECTOR_KEY = "fixed-test-staff-token";
const VECTOR = "eyJ2IjoxLCJpZCI6IjAxMjM0NTY3ODlhYiIsInMiOiJkZWdyZWVzIiwiZSI6MTc5Mzk4NDQwMCwibiI6IlNhcmFoIDxXZXN0b24-In0." +
  "D40RHzCLI4nm4QQEfpNsVJvuVhXBLpWoN2B-OzYgKv4";

// And one with a name outside the Basic Multilingual Plane ("Zoë 😀𝒜", escaped as surrogate pairs by Python's json).
const ASTRAL = "eyJ2IjoxLCJpZCI6ImZlZGNiYTk4NzY1NCIsInMiOiJsZWFybiIsImUiOjE3OTM5ODQ0MDAsIm4iOiJab1x1MDBlYiBcdWQ4M2RcdWRlMDBcdWQ4MzVcdWRjOWMifQ." +
  "p3g5Kcm5vsZ5PMseQY9NBtdLzVTpcQUUYp5DrJgZMZc";

const b64url = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
async function mint(p: Record<string, unknown>, key?: string): Promise<string> {
  const payload = b64url(JSON.stringify(p));
  return `${payload}.${await signShare(key ?? (await staffToken(e))!, payload)}`;
}
const good = (over: Record<string, unknown> = {}) => mint({ v: 1, id: "0123456789ab", s: "degrees", e: EXP, n: "Sarah <Weston>", ...over });

const run = (r: Request, origin?: (r: Request) => Promise<Response>) =>
  handle(r, env, ctx, { now: () => NOW, origin: origin ?? (async () => new Response("<html><body>moodle</body></html>", { headers: { "Content-Type": "text/html" } })),
    passthrough: async () => { throw new Error("passthrough called"); } });
const at = (host: string, p: string, cookies: string[] = []) =>
  new Request(`https://${host}${p}`, cookies.length ? { headers: { Cookie: cookies.join("; ") } } : {});
const linkFor = (token: string) => `/_backup/preview?share=${encodeURIComponent(token)}`;

beforeEach(async () => {
  resetKvCache();
  await env.STATE.delete("share:revoked:0123456789ab");
  for (const s of ["learn", "degrees"]) {
    for (const k of ["override", "drill", "banner", "status_note"]) await env.STATE.delete(`${s}:${k}`);
    await env.STATE.put(`${s}:state`, JSON.stringify({ mode: "normal", since: 0, bad: 0, good: 0 }));
  }
  await env.STATE.put("learn:current", "sl1");
  await env.BACKUP.put("builds/learn/sl1/urlmap.json", JSON.stringify({ site: "learn", build_id: "sl1", built_at: "2026-10-28T06:00",
    courses: { "1": "course/1.html" }, shortnames: {}, cms: {}, pluginfiles: { "5/mod_page/content/0/a.png": "aa22" },
    hash_courses: { aa11: [1] } }), json);
  await env.BACKUP.put("builds/learn/sl1/course/1.html", "<html><body><h1>LEARN-C1</h1></body></html>", html);
  await env.BACKUP.put("builds/learn/sl1/assets/site.css", "body{color:red}", { httpMetadata: { contentType: "text/css" } });
  await env.STATE.put("degrees:current", "sd1");
  await env.BACKUP.put("builds/degrees/sd1/urlmap.json", JSON.stringify({ site: "degrees", build_id: "sd1", built_at: "2026-10-28T06:00",
    courses: { "1": "course/1.html", "7": "course/7.html" }, shortnames: {}, cms: {}, pluginfiles: {}, hash_courses: { dd11: [7] } }), json);
  for (const h of ["aa11", "aa22", "dd11"]) await env.BACKUP.put(`files/${h}`, `FILE-${h}`, { httpMetadata: { contentType: "application/pdf" } });
  await env.BACKUP.put("builds/degrees/sd1/course/1.html", "<html><body><h1>DEGREES-C1</h1></body></html>", html);
  await env.BACKUP.put("builds/degrees/sd1/course/7.html", "<html><body><h1>DEGREES-C7</h1></body></html>", html);
  await env.BACKUP.put("builds/degrees/sd1/assets/site.css", "body{color:blue}", { httpMetadata: { contentType: "text/css" } });
});

afterEach(() => { vi.restoreAllMocks(); });

describe("the share token", () => {
  it("reads the fixed vector the CLI makes, and refuses it with another key or once it has run out", async () => {
    expect(await verifyShareToken(VECTOR, VECTOR_KEY, NOW)).toEqual({ id: "0123456789ab", site: "degrees", exp: EXP, name: "Sarah <Weston>" });
    expect(await mint({ v: 1, id: "0123456789ab", s: "degrees", e: EXP, n: "Sarah <Weston>" }, VECTOR_KEY)).toBe(VECTOR);
    expect(await verifyShareToken(VECTOR, "another-key", NOW)).toBeNull();
    expect(await verifyShareToken(VECTOR, VECTOR_KEY, EXP)).toBeNull();
  });

  it("reads the astral-name vector, counting the name in code points", async () => {
    expect(await verifyShareToken(ASTRAL, VECTOR_KEY, NOW)).toEqual({ id: "fedcba987654", site: "learn", exp: EXP, name: "Zoë 😀𝒜" });
  });

  it("name rules match the CLI: 1 to 80 code points, no control or format characters", async () => {
    const ok = async (n: string) => (await verifyShareToken(await good({ n }), (await staffToken(e))!, NOW)) !== null;
    expect(await ok("😀".repeat(80))).toBe(true);    // 160 UTF-16 units, 80 code points
    expect(await ok("x".repeat(80))).toBe(true);
    expect(await ok("😀".repeat(81))).toBe(false);
    expect(await ok("x".repeat(81))).toBe(false);
    for (const n of ["", "  ", "a\nb", "a\u0000b", "a\u007fb", "Sarah\u200bWeston", "Sarah \u202enotseW", "a\ufeffb", "a\u00adb"]) {
      expect(await ok(n), JSON.stringify(n)).toBe(false);
    }
  });

  it("a correctly signed payload that expires more than 30 days out is refused", async () => {
    const key = (await staffToken(e))!;
    expect(await verifyShareToken(await good({ e: NOW + 30 * 86400 }), key, NOW)).not.toBeNull();
    expect(await verifyShareToken(await good({ e: NOW + 30 * 86400 + 3600 }), key, NOW)).toBeNull();
    expect(await verifyShareToken(await good({ e: NOW + 365 * 86400 }), key, NOW)).toBeNull();
  });
});

describe("the share link", () => {
  it("a valid link sets the share cookie (and no staff cookie) and goes to /", async () => {
    const token = await good();
    const r = await run(at(PREVIEW_HOST, linkFor(token)));
    expect(r.status).toBe(302);
    expect(r.headers.get("Location")).toBe("/");
    expect(r.headers.get("Cache-Control")).toBe("no-store");
    expect(r.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(setCookies(r)).toEqual([`${SHARE_COOKIE}=${token}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${7 * 86400}`]);
  });

  it("caps the cookie at 30 days", async () => {
    const r = await run(at(PREVIEW_HOST, linkFor(await good({ e: NOW + 30 * 86400 + 60 }))));
    expect(setCookies(r)[0]).toMatch(/; Max-Age=2592000$/);
  });

  it("refuses expired, cancelled, tampered, badly signed, oversized and malformed links, with no cookie", async () => {
    const token = await good();
    const [payload, sig] = token.split(".");
    const tampered = `${b64url(JSON.stringify({ v: 1, id: "0123456789ab", s: "learn", e: EXP, n: "Sarah <Weston>" }))}.${sig}`;
    const cases: Record<string, string> = {
      expired: await good({ e: NOW - 1 }),
      "expires now": await good({ e: NOW }),
      "longer than 30 days": await good({ e: NOW + 31 * 86400 }),
      "wrong version": await good({ v: 2 }),
      "bad site": await good({ s: "moodle" }),
      "inherited site": await good({ s: "constructor" }),
      "bad id": await good({ id: "../../x" }),
      "blank name": await good({ n: " " }),
      "name not text": await good({ n: 7 }),
      "expiry not a whole number": await good({ e: EXP + 0.5 }),
      "site swapped": tampered,
      "bad signature": `${payload}.${sig.slice(0, -2)}AA`,
      "signed with the bypass secret": await mint({ v: 1, id: "0123456789ab", s: "degrees", e: EXP, n: "x" }, "test-secret"),
      "the staff token": (await staffToken(e))!,
      oversized: await good({ n: "x".repeat(70), pad: "y".repeat(1100) }),
      empty: "",
      "no dot": payload,
    };
    for (const [what, t] of Object.entries(cases)) {
      const r = await run(at(PREVIEW_HOST, linkFor(t)));
      expect(r.status, what).toBe(403);
      expect(await r.text(), what).toContain(REFUSED);
      expect(setCookies(r), what).toEqual([]);
    }
    await env.STATE.put("share:revoked:0123456789ab", "1");
    const r = await run(at(PREVIEW_HOST, linkFor(token)));
    expect(r.status).toBe(403);
    expect(await r.text()).toContain(REFUSED);
  });
});

describe("previewing with a share cookie", () => {
  it("a KV error on the cancel check fails closed", async () => {
    const real = env.STATE.get.bind(env.STATE);
    vi.spyOn(env.STATE, "get").mockImplementation(((k: string, ...rest: unknown[]) =>
      k.startsWith("share:revoked:") ? Promise.reject(new Error("kv down")) : (real as (...a: unknown[]) => unknown)(k, ...rest)) as typeof env.STATE.get);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const link = await run(at(PREVIEW_HOST, linkFor(await good())));
    expect(link.status).toBe(403);
    expect(setCookies(link)).toEqual([]);
    const r = await run(at(PREVIEW_HOST, "/course/view.php?id=7", [`${SHARE_COOKIE}=${await good()}`]));
    expect(r.status).toBe(403);
    expect(await r.text()).toContain(REFUSED);
  });

  it("never gets urlmap.json, which staff still do", async () => {
    const r = await run(at(PREVIEW_HOST, "/_backup/urlmap.json", [`${SHARE_COOKIE}=${await good()}`]));
    expect(r.status).toBe(404);
    expect(await r.text()).not.toContain("build_id");
    const staff = (await issueStaffCookie(e, NOW)).split(";")[0];
    const s = await run(at(PREVIEW_HOST, "/_backup/urlmap.json", [staff, `${PREVIEW_COOKIE}=degrees`]));
    expect(s.status).toBe(200);
    expect(await s.text()).toContain("build_id");
  });

  it("reads a file by hash only when its own site's map uses it; staff are unchanged", async () => {
    const learn = `${SHARE_COOKIE}=${await good({ s: "learn" })}`;
    for (const [h, status] of [["aa11", 200], ["aa22", 200], ["dd11", 404], ["ffff", 404]] as const) {
      const r = await run(at(PREVIEW_HOST, `/_backup/files/${h}/x.pdf`, [learn]));
      expect(r.status, h).toBe(status);
      const body = await r.text();
      if (status === 200) expect(body).toBe(`FILE-${h}`);
      else expect(body).not.toContain("FILE-");
    }
    const degrees = `${SHARE_COOKIE}=${await good()}`;
    expect((await run(at(PREVIEW_HOST, "/_backup/files/dd11/x.pdf", [degrees]))).status).toBe(200);
    expect((await run(at(PREVIEW_HOST, "/_backup/files/aa11/x.pdf", [degrees]))).status).toBe(404);
    const staff = (await issueStaffCookie(e, NOW)).split(";")[0];
    expect((await run(at(PREVIEW_HOST, "/_backup/files/dd11/x.pdf", [staff, `${PREVIEW_COOKIE}=learn`]))).status).toBe(200);
  });

  it("serves the share's site with a note that names the person (escaped) and the end date", async () => {
    const r = await run(at(PREVIEW_HOST, "/course/view.php?id=7", [`${SHARE_COOKIE}=${await good()}`]));
    expect(r.status).toBe(200);
    expect(r.headers.get("Cache-Control")).toBe("no-store");
    const body = await r.text();
    expect(body).toContain("DEGREES-C7");
    expect(body).toContain("Shared preview of the Degrees backup copy for Sarah &lt;Weston&gt;, until Nov 6, 2026.");
    expect(body).not.toContain("Sarah <Weston>");
    expect(body).not.toContain("Staff preview of");
    expect(body).toContain('<a href="/_backup/preview?site=off">Exit preview</a>');
  });

  it("ignores a forged preview cookie: a Degrees link never shows Learn", async () => {
    const r = await run(at(PREVIEW_HOST, "/course/view.php?id=1", [`${SHARE_COOKIE}=${await good()}`, `${PREVIEW_COOKIE}=learn`]));
    const body = await r.text();
    expect(body).toContain("DEGREES-C1");
    expect(body).not.toContain("LEARN-C1");
  });

  it("re-checks every request: cancelled or run out, the next page is the refused page", async () => {
    const cookie = `${SHARE_COOKIE}=${await good()}`;
    expect((await run(at(PREVIEW_HOST, "/course/view.php?id=7", [cookie]))).status).toBe(200);
    await env.STATE.put("share:revoked:0123456789ab", "1");
    const r = await run(at(PREVIEW_HOST, "/course/view.php?id=7", [cookie]));
    expect(r.status).toBe(403);
    expect(await r.text()).toContain(REFUSED);
    await env.STATE.delete("share:revoked:0123456789ab");
    const late = await handle(at(PREVIEW_HOST, "/course/view.php?id=7", [cookie]), env, ctx, { now: () => EXP });
    expect(late.status).toBe(403);
    expect(await late.text()).toContain(REFUSED);
  });

  it("the copy's stylesheet follows the share's site", async () => {
    const r = await run(at(PREVIEW_HOST, "/_backup/assets/site.css", [`${SHARE_COOKIE}=${await good()}`]));
    expect(await r.text()).toBe("body{color:blue}");
  });

  it("the exit link clears it, and then the landing page shows", async () => {
    const exit = await run(at(PREVIEW_HOST, "/_backup/preview?site=off", [`${SHARE_COOKIE}=${await good()}`]));
    const cleared = setCookies(exit).find((c) => c.startsWith(`${SHARE_COOKIE}=`))!;
    expect(cleared).toBe(`${SHARE_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`);
    const r = await run(at(PREVIEW_HOST, "/course/view.php?id=7", [cleared.split(";")[0]]));
    expect(r.status).toBe(403);
    expect(await r.text()).toContain(LANDING);
  });

  it("staff with a preview cookie still get the site they chose, with the staff note", async () => {
    const staff = (await issueStaffCookie(e, NOW)).split(";")[0];
    const r = await run(at(PREVIEW_HOST, "/course/view.php?id=1", [staff, `${PREVIEW_COOKIE}=learn`, `${SHARE_COOKIE}=${await good()}`]));
    const body = await r.text();
    expect(body).toContain("LEARN-C1");
    expect(body).toContain("Staff preview of the Learn backup copy.");
  });
});

describe("a share cookie is never staff and does nothing elsewhere", () => {
  it("isStaff ignores it", async () => {
    const req = at(PREVIEW_HOST, "/", [`${SHARE_COOKIE}=${await good()}`]);
    expect(await isStaff(req, e, NOW)).toBe(false);
  });

  it("on learn, degrees and the test hostname it is stripped before Moodle, and failover never shows the copy for it", async () => {
    const cookie = `${SHARE_COOKIE}=${await good({ s: "learn" })}`;
    const seen: Request[] = [];
    const r = await run(at(TEST_HOST, "/course/view.php?id=1", [cookie, "MoodleSession=m"]),
      async (x) => { seen.push(x); return new Response("<html><body>moodle</body></html>", { headers: { "Content-Type": "text/html" } }); });
    expect(await r.text()).toContain("moodle");
    expect(seen[0].headers.get("Cookie")).toBe("MoodleSession=m");
    expect(cookie.startsWith("__Host-bk_share=")).toBe(true);
    // learn and degrees in normal mode never send a request on (the DNS swap): the cookie is no sign-in, so it gets the sign-in page
    for (const host of ["learn.saylor.org", "degrees.saylor.org"]) {
      const sent: Request[] = [];
      const x = await run(at(host, "/course/view.php?id=1", [cookie, "MoodleSession=m"]),
        async (q) => { sent.push(q); return new Response("moodle"); });
      const body = await x.text();
      expect(body, host).toContain("/_backup/auth/email");
      expect(body, host).not.toContain("LEARN-C1");
      expect(sent, host).toHaveLength(0);
    }
    await env.STATE.put("learn:override", "force-static");
    resetKvCache();
    for (const host of [TEST_HOST, "learn.saylor.org"]) {
      const r = await run(at(host, "/course/view.php?id=1", [cookie]));
      const body = await r.text();
      expect(body, host).not.toContain("LEARN-C1");
      expect(body).not.toContain("Shared preview");
    }
  });
});
