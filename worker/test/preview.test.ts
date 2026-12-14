import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_BANNER } from "../src/banner";
import { issueBypassCookie } from "../src/bypass";
import worker from "../src/index";
import { resetKvCache } from "../src/kvcache";
import { PREVIEW_COOKIE } from "../src/preview";
import { handle } from "../src/route";
import { COPY_PAGE_CSP } from "../src/serve";
import { PREVIEW_HOST, TEST_HOST } from "../src/sites";
import { issueStaffCookie, staffToken } from "../src/staff";
import type { Env } from "../src/types";
import wranglerToml from "../wrangler.toml?raw";

// Staff preview (Tom, 2026-10-29): its own hostname, backup.saylor.org. A staff member opens either site's backup copy
// there in any mode. The host never reaches an origin and never reads the switching state.
const SECRET = "test-secret";   // BYPASS_SECRET from vitest.config.ts bindings
const NOW = Math.floor(Date.now() / 1000);
const e = env as unknown as Env;
const html = { httpMetadata: { contentType: "text/html; charset=utf-8" } };
const json = { httpMetadata: { contentType: "application/json" } };
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const cookieOf = (setCookie: string) => setCookie.split(";")[0];
// Every Set-Cookie line (workers-types here lacks Headers.getSetCookie, which workerd has).
const setCookies = (r: Response) => (r.headers as unknown as { getSetCookie(): string[] }).getSetCookie();
const LANDING = "This is Saylor's staff preview of the backup site.";

// An origin that records what reached it.
function spyOrigin() {
  const seen: Request[] = [];
  const origin = async (r: Request) => { seen.push(r); return new Response("<html><body>moodle</body></html>", { headers: { "Content-Type": "text/html" } }); };
  return { origin, seen };
}
// Every preview-host request also goes through a passthrough that must never be called.
const run = (r: Request, origin = spyOrigin().origin) =>
  handle(r, env, ctx, { origin, now: () => NOW, passthrough: async () => { throw new Error("passthrough called"); } });
const at = (host: string, p: string, init?: RequestInit) => new Request(`https://${host}${p}`, init);
const staffCookie = async () => cookieOf(await issueStaffCookie(e, NOW));
const withCookies = (host: string, p: string, cookies: string[], init: RequestInit = {}) =>
  at(host, p, { ...init, headers: { ...(init.headers as Record<string, string> | undefined), Cookie: cookies.join("; ") } });
const tokenQ = async () => encodeURIComponent((await staffToken(e))!);

beforeEach(async () => {
  resetKvCache();
  for (const s of ["learn", "degrees"]) {
    await env.STATE.delete(`${s}:override`);
    await env.STATE.delete(`${s}:drill`);
    await env.STATE.delete(`${s}:banner`);
    await env.STATE.delete(`${s}:status_note`);
    await env.STATE.put(`${s}:state`, JSON.stringify({ mode: "normal", since: 0, bad: 0, good: 0 }));
  }
  await env.STATE.put("learn:current", "pl1");
  await env.BACKUP.put("builds/learn/pl1/urlmap.json", JSON.stringify({ site: "learn", build_id: "pl1", built_at: "2026-10-28T06:00",
    courses: { "1": "course/1.html" }, shortnames: {}, cms: {}, pluginfiles: {} }), json);
  await env.BACKUP.put("builds/learn/pl1/course/1.html", "<html><body><h1>LEARN-C1</h1></body></html>", html);
  await env.BACKUP.put("builds/learn/pl1/assets/site.css", "body{color:red}", { httpMetadata: { contentType: "text/css" } });
  await env.STATE.put("degrees:current", "pd1");
  await env.BACKUP.put("builds/degrees/pd1/urlmap.json", JSON.stringify({ site: "degrees", build_id: "pd1", built_at: "2026-10-28T06:00",
    courses: { "7": "course/7.html" }, shortnames: {}, cms: {}, pluginfiles: {} }), json);
  await env.BACKUP.put("builds/degrees/pd1/course/7.html", "<html><body><h1>DEGREES-C7</h1></body></html>", html);
  await env.BACKUP.put("builds/degrees/pd1/assets/site.css", "body{color:blue}", { httpMetadata: { contentType: "text/css" } });
});

afterEach(() => { vi.restoreAllMocks(); });

function expectLinkHeaders(r: Response) {
  expect(r.headers.get("Cache-Control")).toBe("no-store");
  expect(r.headers.get("Referrer-Policy")).toBe("no-referrer");
  expect(r.headers.get("X-Robots-Tag")).toBe("noindex");
}

describe("the preview link", () => {
  it("a good staff token sets the staff cookie and the preview cookie, then goes to /", async () => {
    const token = await tokenQ();
    for (const site of ["learn", "degrees"]) {
      const { origin, seen } = spyOrigin();
      const r = await run(at(PREVIEW_HOST, `/_backup/preview?token=${token}&site=${site}`), origin);
      expect(r.status).toBe(302);
      expect(r.headers.get("Location")).toBe("/");
      expectLinkHeaders(r);
      const cookies = setCookies(r);
      expect(cookies).toHaveLength(2);
      expect(cookies.find((c) => c.startsWith("bk_staff="))).toMatch(/; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=28800$/);
      expect(cookies).toContain(`${PREVIEW_COOKIE}=${site}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=28800`);
      expect(seen).toHaveLength(0);
    }
  });

  it("a wrong, missing or raw-secret token is a 403 with no cookie", async () => {
    for (const q of ["?token=nope&site=learn", "?site=learn", "?token=&site=learn", `?token=${SECRET}&site=learn`]) {
      const r = await run(at(PREVIEW_HOST, `/_backup/preview${q}`));
      expect(r.status, q).toBe(403);
      expectLinkHeaders(r);
      expect(setCookies(r)).toEqual([]);
    }
  });

  it("a bad site is a 403 even with a good token", async () => {
    const token = await tokenQ();
    for (const s of ["", "LEARN", "constructor", "learn,degrees"]) {
      const r = await run(at(PREVIEW_HOST, `/_backup/preview?token=${token}&site=${s}`));
      expect(r.status, s).toBe(403);
      expect(setCookies(r)).toEqual([]);
    }
    expect((await run(at(PREVIEW_HOST, `/_backup/preview?token=${token}`))).status).toBe(403);
  });

  it("an unset secret never lets the link in", async () => {
    const r = await handle(at(PREVIEW_HOST, "/_backup/preview?token=&site=learn"), { ...e, BYPASS_SECRET: "" }, ctx,
      { origin: spyOrigin().origin, now: () => NOW });
    expect(r.status).toBe(403);
  });

  it("site=off clears the preview and share cookies with no token needed, and leaves the staff cookie alone", async () => {
    const r = await run(withCookies(PREVIEW_HOST, "/_backup/preview?site=off", [await staffCookie(), `${PREVIEW_COOKIE}=learn`]));
    expect(r.status).toBe(302);
    expect(r.headers.get("Location")).toBe("/");
    expectLinkHeaders(r);
    expect(setCookies(r)).toEqual([`${PREVIEW_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`,
      "__Host-bk_share=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0"]);
  });

  it("works whatever mode the sites are in, and a mangled path is still the link", async () => {
    await env.STATE.put("learn:override", "force-static");
    await env.STATE.put("degrees:override", "force-origin");
    const r = await run(at(PREVIEW_HOST, `/_backup//preview/?token=${await tokenQ()}&site=degrees`));
    expect(r.status).toBe(302);
    expect(setCookies(r)).toHaveLength(2);
  });

  it("any method but GET or HEAD is a 405", async () => {
    const r = await run(at(PREVIEW_HOST, `/_backup/preview?token=${await tokenQ()}&site=learn`, { method: "POST" }));
    expect(r.status).toBe(405);
    expect(setCookies(r)).toEqual([]);
  });

  it("is not a preview link on the test hostname, learn or degrees: no cookie is set there (existing behavior)", async () => {
    const token = await tokenQ();
    for (const host of [TEST_HOST, "learn.saylor.org", "degrees.saylor.org"]) {
      const { origin, seen } = spyOrigin();
      const r = await run(at(host, `/_backup/preview?token=${token}&site=learn`), origin);
      expect(setCookies(r), host).toEqual([]);
      // an ordinary request for the origin in normal mode, on the test hostname; learn and degrees never send one on (the DNS swap)
      expect(seen, host).toHaveLength(host === TEST_HOST ? 1 : 0);
    }
  });
});

describe("the preview host without a preview", () => {
  it("every path is the small 403 landing page, and nothing reaches an origin", async () => {
    const { origin, seen } = spyOrigin();
    const staff = await staffCookie();
    const cases: Request[] = [
      at(PREVIEW_HOST, "/"),
      at(PREVIEW_HOST, "/course/view.php?id=7"),
      at(PREVIEW_HOST, "/login/index.php"),
      at(PREVIEW_HOST, "/_backup/urlmap.json"),
      at(PREVIEW_HOST, "/_backup/staff?token=" + SECRET),
      at(PREVIEW_HOST, "/_backup/bypass?token=" + SECRET),
      at(PREVIEW_HOST, "/lib/ajax/service.php", { method: "POST", body: "[]" }),
      withCookies(PREVIEW_HOST, "/course/view.php?id=7", [`${PREVIEW_COOKIE}=degrees`]),   // no staff cookie
      withCookies(PREVIEW_HOST, "/course/view.php?id=7", [staff]),                         // no preview cookie
      withCookies(PREVIEW_HOST, "/course/view.php?id=7", [staff, `${PREVIEW_COOKIE}=off`]),
      withCookies(PREVIEW_HOST, "/course/view.php?id=7", [staff, `${PREVIEW_COOKIE}=constructor`]),
      withCookies(PREVIEW_HOST, "/course/view.php?id=7", [cookieOf(await issueStaffCookie(e, NOW - 9 * 3600)), `${PREVIEW_COOKIE}=degrees`]),
      withCookies(PREVIEW_HOST, "/course/view.php?id=7", [cookieOf(await issueBypassCookie(e, NOW)), `${PREVIEW_COOKIE}=degrees`]),
    ];
    for (const r of cases) {
      const res = await run(r, origin);
      expect(res.status, r.url).toBe(403);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(res.headers.get("X-Robots-Tag")).toBe("noindex");
      expect(res.headers.get("X-Backup-Copy")).toBeNull();
      const body = await res.text();
      expect(body).toContain(LANDING);
      expect(body).toContain("static-backup preview learn");
      expect(body).toContain("static-backup preview degrees");
      expect(setCookies(res)).toEqual([]);
    }
    expect(seen).toHaveLength(0);
  });

  it("never reads the switching state (or a probe token) and never calls fetch, even through the Worker's own handler", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => { throw new Error("fetch called"); });
    const kvGet = vi.spyOn(env.STATE, "get");
    for (const p of ["/", "/login/index.php", "/course/view.php?id=1"]) {
      const r = await worker.fetch(at(PREVIEW_HOST, p), env, ctx);
      expect(r.status).toBe(403);
    }
    const staff = await staffCookie();
    const r = await worker.fetch(withCookies(PREVIEW_HOST, "/course/view.php?id=7", [staff, `${PREVIEW_COOKIE}=degrees`]), env, ctx);
    expect(r.status).toBe(200);
    expect(fetchSpy).not.toHaveBeenCalled();
    const keys = kvGet.mock.calls.map((c) => String(c[0]));
    expect(keys.filter((k) => /:(state|override|drill)$/.test(k))).toEqual([]);
  });

  it("the status endpoint and the copy's own assets are still answered", async () => {
    const s = await run(at(PREVIEW_HOST, "/_backup/status.json"));
    expect(s.status).toBe(200);
    const a = await run(at(PREVIEW_HOST, "/_backup/assets/site.css"));
    expect(a.status).toBe(200);
    expect(await a.text()).toBe("body{color:red}");   // learn's when no site is chosen
    const d = await run(withCookies(PREVIEW_HOST, "/_backup/assets/site.css", [await staffCookie(), `${PREVIEW_COOKIE}=degrees`]));
    expect(await d.text()).toBe("body{color:blue}");
  });
});

describe("previewing the copy", () => {
  it("staff with a preview cookie get the chosen site's copy with the banner and the preview note", async () => {
    const staff = await staffCookie();
    for (const [site, path, mark, label] of [["degrees", "/course/view.php?id=7", "DEGREES-C7", "Degrees"],
                                             ["learn", "/course/view.php?id=1", "LEARN-C1", "Learn"]]) {
      const r = await run(withCookies(PREVIEW_HOST, path, [staff, `${PREVIEW_COOKIE}=${site}`]));
      expect(r.status).toBe(200);
      expect(r.headers.get("X-Backup-Copy")).toBe("1");
      expect(r.headers.get("Cache-Control")).toBe("no-store");
      const body = await r.text();
      expect(body).toContain(mark);
      expect(body).toContain(DEFAULT_BANNER);
      expect(body).toContain(`Staff preview of the ${label} backup copy.`);
      expect(body).toContain('<a href="/_backup/preview?site=off">Exit preview</a>');
      expect(body).not.toContain("/_backup/auth/signout");
    }
  });

  it("is the same in every mode: normal, forced on, forced off", async () => {
    const staff = await staffCookie();
    for (const ov of ["force-static", "force-origin"]) {
      await env.STATE.put("degrees:override", ov);
      resetKvCache();
      const r = await run(withCookies(PREVIEW_HOST, "/course/view.php?id=7", [staff, `${PREVIEW_COOKIE}=degrees`]));
      expect(r.status, ov).toBe(200);
      expect(await r.text()).toContain("DEGREES-C7");
    }
  });

  it("uses the previewed site's own banner", async () => {
    await env.STATE.put("degrees:banner", "Degrees <b>banner</b>");
    const r = await run(withCookies(PREVIEW_HOST, "/course/view.php?id=7", [await staffCookie(), `${PREVIEW_COOKIE}=degrees`]));
    const body = await r.text();
    expect(body).toContain("Degrees &lt;b&gt;banner&lt;/b&gt;");
    expect(body).not.toContain(DEFAULT_BANNER);
  });

  it("HEAD gets the status and headers with no body", async () => {
    const r = await run(withCookies(PREVIEW_HOST, "/course/view.php?id=7", [await staffCookie(), `${PREVIEW_COOKIE}=degrees`], { method: "HEAD" }));
    expect(r.status).toBe(200);
    expect(r.headers.get("X-Backup-Copy")).toBe("1");
    expect(await r.text()).toBe("");
  });

  it("a page the copy doesn't have is the copy's not-found answer", async () => {
    const r = await run(withCookies(PREVIEW_HOST, "/mod/quiz/view.php?id=99", [await staffCookie(), `${PREVIEW_COOKIE}=degrees`]));
    expect(r.status).toBe(404);
  });

  it("preview pages and the preview's 404 page carry the copy-page CSP", async () => {
    await env.BACKUP.put("builds/degrees/pd1/notfound.html", "<html><body>gone</body></html>", html);
    const staff = await staffCookie();
    for (const [p, status] of [["/course/view.php?id=7", 200], ["/mod/quiz/view.php?id=99", 404]] as const) {
      const r = await run(withCookies(PREVIEW_HOST, p, [staff, `${PREVIEW_COOKIE}=degrees`]));
      expect(r.status, p).toBe(status);
      expect(r.headers.get("Content-Security-Policy"), p).toBe(COPY_PAGE_CSP);
      await r.text();
    }
  });

  it("with no build for the previewed site, the maintenance page", async () => {
    await env.STATE.delete("degrees:current");
    const r = await run(withCookies(PREVIEW_HOST, "/", [await staffCookie(), `${PREVIEW_COOKIE}=degrees`]));
    expect(r.status).toBe(503);
  });

  it("writes are a 503 (JSON for AJAX), the sign-in forms too", async () => {
    const cookies = [await staffCookie(), `${PREVIEW_COOKIE}=learn`];
    const ajax = await run(withCookies(PREVIEW_HOST, "/lib/ajax/service.php", cookies, { method: "POST", body: "[]" }));
    expect(ajax.status).toBe(503);
    expect(ajax.headers.get("Content-Type")).toContain("application/json");
    expect(ajax.headers.get("Retry-After")).toBe("300");
    const form = await run(withCookies(PREVIEW_HOST, "/mod/quiz/processattempt.php", cookies, { method: "POST", body: "x=1" }));
    expect(form.status).toBe(503);
    expect(form.headers.get("Content-Type")).toContain("text/html");
    const signin = await run(withCookies(PREVIEW_HOST, "/_backup/auth/email", cookies, { method: "POST", body: "email=a@b.c" }));
    expect(signin.status).toBe(503);
  });

  it("the exit link, followed, gives the landing page again", async () => {
    const staff = await staffCookie();
    const exit = await run(withCookies(PREVIEW_HOST, "/_backup/preview?site=off", [staff, `${PREVIEW_COOKIE}=degrees`]));
    const cleared = cookieOf(setCookies(exit)[0]);   // "bk_preview="
    const r = await run(withCookies(PREVIEW_HOST, "/course/view.php?id=7", [staff, cleared]));
    expect(r.status).toBe(403);
    expect(await r.text()).toContain(LANDING);
  });
});

describe("other hosts are unaffected", () => {
  it("a preview cookie does nothing on the test hostname, learn or degrees, and never reaches the origin", async () => {
    const staff = await staffCookie();
    for (const site of ["learn", "degrees"]) {
      const { origin, seen } = spyOrigin();
      const r = await run(withCookies(TEST_HOST, "/course/view.php?id=7", [staff, `${PREVIEW_COOKIE}=${site}`, "MoodleSession=m"]), origin);
      expect(r.headers.get("X-Backup-Copy")).toBeNull();
      expect(await r.text()).toContain("moodle");
      expect(seen).toHaveLength(1);
      expect(seen[0].headers.get("Cookie")).toBe("MoodleSession=m");
    }
    // learn and degrees in normal mode (the DNS swap) never send a request on: staff get the host's own copy, never the previewed one
    for (const [host, own, other] of [["learn.saylor.org", "LEARN-C1", "DEGREES-C7"], ["degrees.saylor.org", "DEGREES-C7", "LEARN-C1"]]) {
      const { origin, seen } = spyOrigin();
      const r = await run(withCookies(host, `/course/view.php?id=${own === "LEARN-C1" ? 1 : 7}`, [staff, `${PREVIEW_COOKIE}=${own === "LEARN-C1" ? "degrees" : "learn"}`, "MoodleSession=m"]), origin);
      const body = await r.text();
      expect(body, host).toContain(own);
      expect(body, host).not.toContain(other);
      expect(body, host).not.toContain("Staff preview");
      expect(seen, host).toHaveLength(0);
    }
    // failover on learn: staff see learn's own copy, with no preview note, whatever the preview cookie says
    await env.STATE.put("learn:override", "force-static");
    resetKvCache();
    for (const host of [TEST_HOST, "learn.saylor.org"]) {
      const r = await run(withCookies(host, "/course/view.php?id=7", [staff, `${PREVIEW_COOKIE}=degrees`]));
      const body = await r.text();
      expect(body).not.toContain("DEGREES-C7");
      expect(body).not.toContain("Staff preview");
    }
  });
});

describe("wrangler.toml", () => {
  it("routes the preview host as a custom domain and keeps the test hostname's route, above the first table", () => {
    const firstTable = wranglerToml.search(/^\[/m);
    const routes = wranglerToml.match(/^routes\s*=.*$/m)![0];
    expect(wranglerToml.search(/^routes\s*=/m)).toBeLessThan(firstTable);
    expect(routes).toContain(`{ pattern = "${PREVIEW_HOST}", custom_domain = true }`);
    expect(routes).toContain('{ pattern = "failover-test.saylor.org/*", zone_name = "saylor.org" }');
    expect(routes).toContain('{ pattern = "failover-test-degrees.saylor.org/*", zone_name = "saylor.org" }');
    expect(routes).not.toMatch(/"(learn|degrees)\.saylor\.org/);   // the real sites' routes are added only at launch
  });
});
