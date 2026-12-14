import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACK_NOTICE, DEFAULT_BANNER, TEST_NOTICE, TEST_NOTICE_DEGREES } from "../src/banner";
import { PROBE_HEADER, issueBypassCookie, probeToken } from "../src/bypass";
import { resetKvCache } from "../src/kvcache";
import { handle } from "../src/route";
import { issueSession } from "../src/session";
import { STAFF_HEADER, staffToken } from "../src/staff";
import { TEST_DEGREES_HOST, TEST_HOST, isTestHost, siteForHost } from "../src/sites";
import { TEST_OVERRIDE_KEY } from "../src/state";

// The DNS swap (Tom, 2026-11-02): learn and degrees are DNS-only on a normal day, so a request that reaches the Worker while a site
// is in normal mode came from a browser or resolver that still holds the proxied address from the outage. It is never sent on to
// Moodle. It is answered with the copy and "Moodle is back. Reload in a few minutes to continue." The test hostname, which is a
// standing Worker route in front of a fake origin and never swaps, keeps passing through.

const html = { httpMetadata: { contentType: "text/html; charset=utf-8" } };
const nowS = () => Math.floor(Date.now() / 1000);
const get = (p: string, init?: RequestInit) => new Request("https://learn.saylor.org" + p, init);
const dget = (p: string, init?: RequestInit) => new Request("https://degrees.saylor.org" + p, init);
const tget = (p: string, init?: RequestInit) => new Request(`https://${TEST_HOST}` + p, init);

// An origin that records every call. Nothing in the first half of this file may ever make a call.
function spyOrigin(body = "<html>moodle</html>") {
  let calls = 0;
  return { calls: () => calls, origin: async () => { calls++; return new Response(body, { headers: { "Content-Type": "text/html" } }); } };
}
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

async function sessionCookie(site: "learn" | "degrees", c: number[]): Promise<string> {
  return (await issueSession(env, { site, m: "email", id: crypto.randomUUID().replace(/-/g, ""), c, r: "R1", ...(site === "degrees" ? { f: "Ana", u: 77 } : {}) }, nowS())).split(";")[0];
}
const asStaff = async (r: (p: string, i?: RequestInit) => Request, p: string, init: RequestInit = {}) =>
  r(p, { ...init, headers: { ...(init.headers as Record<string, string> | undefined), [STAFF_HEADER]: (await staffToken(env))! } });

async function failureTotal(site: string): Promise<number> {
  return runInDurableObject(env.COUNTER.get(env.COUNTER.idFromName(site)), async (_i, state) => {
    let n = 0;
    for (const v of (await state.storage.list<number>({ prefix: "fail:" })).values()) n += v;
    return n;
  });
}

beforeEach(async () => {
  resetKvCache();
  await env.STATE.delete(TEST_OVERRIDE_KEY);
  for (const site of ["learn", "degrees"]) {
    for (const k of ["override", "drill", "banner", "status_note"]) await env.STATE.delete(`${site}:${k}`);
    await env.STATE.put(`${site}:state`, JSON.stringify({ mode: "normal", since: 0, bad: 0, good: 0 }));
  }
  await env.STATE.put("learn:current", "b1");
  await env.BACKUP.put("builds/learn/b1/urlmap.json", JSON.stringify({ site: "learn", build_id: "b1", built_at: "2026-10-23T06:00",
    courses: { "1": "course/1.html" }, shortnames: { c1: 1 }, cms: {}, pluginfiles: {} }), { httpMetadata: { contentType: "application/json" } });
  await env.BACKUP.put("builds/learn/b1/course/1.html", "<html><body><h1>C1</h1></body></html>", html);
  await env.BACKUP.put("builds/learn/b1/index.html", '<html><body><h1>Catalog</h1><div id="bk-mycourses"></div></body></html>', html);
  await env.BACKUP.put("builds/learn/b1/assets/style.css", "body{color:#111}", { httpMetadata: { contentType: "text/css" } });
  await env.BACKUP.put("builds/learn/b1/notfound.html", "<html><body>gone</body></html>", html);
  await env.STATE.put("degrees:current", "d1");
  await env.BACKUP.put("builds/degrees/d1/urlmap.json", JSON.stringify({ site: "degrees", build_id: "d1", built_at: "2026-10-23T06:00",
    courses: { "5": "course/5.html" }, shortnames: {}, cms: {}, pluginfiles: {} }), { httpMetadata: { contentType: "application/json" } });
  await env.BACKUP.put("builds/degrees/d1/course/5.html", "<html><body><h1>D5</h1></body></html>", html);
});
afterEach(() => { vi.restoreAllMocks(); });

describe("a request that reaches the Worker while the site is in normal mode (stale DNS after recovery)", () => {
  it("the notice text is the one Tom approved", () => {
    expect(BACK_NOTICE).toBe("Moodle is back. Reload in a few minutes to continue.");
  });

  it("a signed-out page view gets the sign-in page with the notice, and Moodle is never asked", async () => {
    const o = spyOrigin();
    const r = await handle(get("/course/view.php?id=1"), env, ctx, { origin: o.origin });
    const body = await r.text();
    expect(r.status).toBe(200);
    expect(body).toContain(BACK_NOTICE);
    expect(body).toContain("/_backup/auth/email");   // the sign-in page, as in failover
    expect(body).not.toContain("<h1>C1</h1>");
    expect(r.headers.get("Cache-Control")).toBe("no-store");
    expect(o.calls()).toBe(0);
  });

  it("a signed-in student gets the copy page with the notice and with Sign out, and not the maintenance banner", async () => {
    const o = spyOrigin();
    const r = await handle(get("/course/view.php?id=1", { headers: { Cookie: await sessionCookie("learn", [1]) } }), env, ctx, { origin: o.origin });
    const body = await r.text();
    expect(r.status).toBe(200);
    expect(r.headers.get("X-Backup-Copy")).toBe("1");
    expect(body).toContain("<h1>C1</h1>");
    expect(body).toContain(BACK_NOTICE);
    expect(body).toContain("/_backup/auth/signout");
    expect(body).not.toContain(DEFAULT_BANNER);   // "the main site is undergoing maintenance" would contradict the notice
    expect(body.split(BACK_NOTICE).length - 1).toBe(1);   // once
    expect(o.calls()).toBe(0);
  });

  it("a custom banner and status note are not shown either: the notice replaces them", async () => {
    await env.STATE.put("learn:banner", "Moodle is down until 6 PM");
    await env.STATE.put("learn:status_note", "Update 4:10 PM");
    const r = await handle(await asStaff(get, "/course/view.php?id=1"), env, ctx, { origin: spyOrigin().origin });
    const body = await r.text();
    expect(body).toContain(BACK_NOTICE);
    expect(body).not.toContain("Moodle is down until 6 PM");
    expect(body).not.toContain("Update 4:10 PM");
  });

  it("staff (the staff header) read the copy with the notice, uncached", async () => {
    const o = spyOrigin();
    const r = await handle(await asStaff(get, "/course/view.php?id=1"), env, ctx, { origin: o.origin });
    const body = await r.text();
    expect(r.headers.get("X-Backup-Copy")).toBe("1");
    expect(r.headers.get("Cache-Control")).toBe("no-store");
    expect(body).toContain(BACK_NOTICE);
    expect(body).not.toContain("/_backup/auth/signout");
    expect(o.calls()).toBe(0);
  });

  it("the catalog (Learn's home) carries the notice once, from a signed-in student", async () => {
    const r = await handle(get("/", { headers: { Cookie: await sessionCookie("learn", [1]) } }), env, ctx, { origin: spyOrigin().origin });
    const body = await r.text();
    expect(body).toContain("Catalog");
    expect(body.split(BACK_NOTICE).length - 1).toBe(1);
    expect(body).not.toContain(DEFAULT_BANNER);
  });

  it("Degrees: a signed-in student's home page carries the notice once", async () => {
    await env.STATE.put("roster:degrees:current", "R1");
    const r = await handle(dget("/", { headers: { Cookie: await sessionCookie("degrees", [5]) } }), env, ctx, { origin: spyOrigin().origin });
    const body = await r.text();
    expect(r.status).toBe(200);
    expect(body.split(BACK_NOTICE).length - 1).toBe(1);
  });

  it("a page the student isn't enrolled in is still the 403 page, with the notice", async () => {
    const r = await handle(dget("/course/view.php?id=5", { headers: { Cookie: await sessionCookie("degrees", [9]) } }), env, ctx, { origin: spyOrigin().origin });
    expect(r.status).toBe(403);
    expect(await r.text()).toContain(BACK_NOTICE);
  });

  it("writes get the 503 with the notice, JSON for the app and web services, and are never sent on", async () => {
    const o = spyOrigin();
    const ajax = await handle(get("/lib/ajax/service.php", { method: "POST" }), env, ctx, { origin: o.origin });
    expect(ajax.status).toBe(503);
    expect(ajax.headers.get("Content-Type")).toContain("application/json");
    expect(ajax.headers.get("Retry-After")).toBe("300");
    expect(((await ajax.json()) as { error: string; message: string })).toEqual({ error: "temporarily_unavailable", message: BACK_NOTICE });
    const quiz = await handle(get("/mod/quiz/processattempt.php", { method: "POST" }), env, ctx, { origin: o.origin });
    expect(quiz.status).toBe(503);
    expect(quiz.headers.get("Content-Type")).toContain("text/html");
    expect(await quiz.text()).toContain(BACK_NOTICE);
    const lti = await handle(get("/mod/lti/auth.php"), env, ctx, { origin: o.origin });
    expect(lti.status).toBe(503);
    expect(o.calls()).toBe(0);
  });

  it("with no copy built, a page view gets a 503 that says Moodle is back, not the maintenance text", async () => {
    await env.STATE.delete("learn:current");
    const o = spyOrigin();
    const r = await handle(get("/course/view.php?id=1"), env, ctx, { origin: o.origin });
    expect(r.status).toBe(503);
    const body = await r.text();
    expect(body).toContain(BACK_NOTICE);
    expect(body).not.toContain("maintenance");
    expect(o.calls()).toBe(0);
  });

  it("assets are never sent on: the copy's stylesheet is served, a Moodle theme file is the copy's 404", async () => {
    const o = spyOrigin();
    const css = await handle(get("/_backup/assets/style.css"), env, ctx, { origin: o.origin });
    expect(css.status).toBe(200);
    expect(css.headers.get("X-Backup-Copy")).toBe("1");
    const theme = await handle(await asStaff(get, "/theme/styles.php/boost/1/all"), env, ctx, { origin: o.origin });
    expect(theme.headers.get("X-Backup-Copy")).not.toBe(null);   // the copy answered (a not-found page), Moodle did not
    expect(o.calls()).toBe(0);
  });

  it("HEAD gets the status and headers with no body, and Moodle is never asked", async () => {
    const o = spyOrigin();
    const r = await handle(await asStaff(get, "/course/view.php?id=1", { method: "HEAD" }), env, ctx, { origin: o.origin });
    expect(r.status).toBe(200);
    expect(await r.text()).toBe("");
    const signedOut = await handle(get("/course/view.php?id=1", { method: "HEAD" }), env, ctx, { origin: o.origin });
    expect(signedOut.status).toBe(200);
    expect(await signedOut.text()).toBe("");
    expect(o.calls()).toBe(0);
  });

  it("nothing is counted for the live-traffic signal: these views are not Moodle's", async () => {
    const pending: Promise<unknown>[] = [];
    const tracked = { waitUntil(p: Promise<unknown>) { pending.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext;
    const before = await failureTotal("learn");
    await handle(get("/course/view.php?id=1"), env, tracked, { origin: async () => new Response("boom", { status: 502 }) });
    await Promise.all(pending);
    expect(await failureTotal("learn")).toBe(before);
  });

  it("static-backup off (force-origin) is the same: DNS-only, so what reaches the Worker is stale", async () => {
    await env.STATE.put("learn:override", "force-origin");
    const o = spyOrigin();
    const r = await handle(get("/course/view.php?id=1"), env, ctx, { origin: o.origin });
    expect(await r.text()).toContain(BACK_NOTICE);
    expect(o.calls()).toBe(0);
  });

  it("each site on its own: degrees in failover shows its copy without the notice while learn, in normal mode, shows the notice", async () => {
    await env.STATE.put("degrees:override", "force-static");
    const d = await handle(await asStaff(dget, "/course/view.php?id=5"), env, ctx, { origin: spyOrigin().origin });
    const dbody = await d.text();
    expect(dbody).toContain("D5");
    expect(dbody).toContain(DEFAULT_BANNER);
    expect(dbody).not.toContain(BACK_NOTICE);
    const l = await handle(await asStaff(get, "/course/view.php?id=1"), env, ctx, { origin: spyOrigin().origin });
    expect(await l.text()).toContain(BACK_NOTICE);
  });

  it("in failover the notice is not shown: only the usual maintenance banner", async () => {
    await env.STATE.put("learn:override", "force-static");
    const r = await handle(await asStaff(get, "/course/view.php?id=1"), env, ctx, { origin: spyOrigin().origin });
    const body = await r.text();
    expect(body).toContain(DEFAULT_BANNER);
    expect(body).not.toContain(BACK_NOTICE);
    const post = await handle(get("/lib/ajax/service.php", { method: "POST" }), env, ctx, { origin: spyOrigin().origin });
    expect(JSON.stringify(await post.json())).not.toContain("Moodle is back");
  });
});

// Tom, 2026-11-05: the sign-in page says what's happening too, so a signed-out student knows why they're asked to sign in.
describe("in failover the Worker's own pages carry the maintenance banner", () => {
  const count = (s: string, sub: string) => s.split(sub).length - 1;

  it("a signed-out student's sign-in page shows the banner once, and no notice", async () => {
    await env.STATE.put("learn:override", "force-static");
    const r = await handle(get("/course/view.php?id=1"), env, ctx, { origin: spyOrigin().origin });
    const body = await r.text();
    expect(body).toContain("/_backup/auth/email");
    expect(count(body, DEFAULT_BANNER)).toBe(1);
    expect(body).not.toContain(BACK_NOTICE);
  });

  it("the same on the test hostname", async () => {
    await env.STATE.put("learn:override", "force-static");
    const body = await (await handle(tget("/"), env, ctx, { origin: spyOrigin().origin })).text();
    expect(body).toContain("/_backup/auth/email");
    expect(count(body, DEFAULT_BANNER)).toBe(1);
  });

  it("a custom banner and the status note replace the default, escaped", async () => {
    await env.STATE.put("learn:override", "force-static");
    await env.STATE.put("learn:banner", "Back by 5 PM <b>ET</b>.");
    await env.STATE.put("learn:status_note", "Exams are paused.");
    const body = await (await handle(get("/"), env, ctx, { origin: spyOrigin().origin })).text();
    expect(body).toContain("Back by 5 PM &lt;b&gt;ET&lt;/b&gt;.");
    expect(body).toContain("Exams are paused.");
    expect(body).not.toContain(DEFAULT_BANNER);
  });

  it("the check-your-email page carries it too", async () => {
    await env.STATE.put("learn:override", "force-static");
    const r = await handle(get("/_backup/auth/email", { method: "POST", body: new URLSearchParams({ email: "a@example.org", next: "/" }) }),
      env, ctx, { origin: spyOrigin().origin });
    const body = await r.text();
    expect(body).toContain("Check your email");
    expect(count(body, DEFAULT_BANNER)).toBe(1);
  });

  it("Degrees' home page, which the gate decorates itself, gets the banner only once", async () => {
    await env.STATE.put("degrees:override", "force-static");
    const cookie = await sessionCookie("degrees", [5]);
    const body = await (await handle(dget("/", { headers: { Cookie: cookie } }), env, ctx, { origin: spyOrigin().origin })).text();
    expect(body).toContain("My courses");
    expect(count(body, DEFAULT_BANNER)).toBe(1);
  });
});

describe("what still reaches Moodle, or is answered by the Worker, in normal mode on a real site's hostname", () => {
  it("the Worker's own minute probe goes straight to the origin", async () => {
    const seen: Request[] = [];
    const passthrough = async (r: Request) => { seen.push(r); return new Response('<input name="logintoken">'); };
    const token = (await probeToken(env))!;
    const r = await handle(get("/login/index.php", { headers: { [PROBE_HEADER]: token } }), env, ctx, { passthrough, origin: spyOrigin().origin });
    expect(r.status).toBe(200);
    expect(seen.map((x) => x.url)).toEqual(["https://learn.saylor.org/login/index.php"]);
  });

  it("an admin with the bypass cookie reaches Moodle, so staff can still work through the Worker", async () => {
    const o = spyOrigin("<html>real moodle</html>");
    const cookie = (await issueBypassCookie(env, nowS())).split(";")[0];
    const r = await handle(get("/course/view.php?id=1", { headers: { Cookie: cookie } }), env, ctx, { origin: o.origin });
    expect(await r.text()).toContain("real moodle");
    expect(o.calls()).toBe(1);
  });

  it("the bypass link still sets the cookie, and the status endpoint still answers", async () => {
    const link = await handle(get(`/_backup/bypass?token=${env.BYPASS_SECRET}`), env, ctx, { origin: spyOrigin().origin });
    expect(link.status).toBe(302);
    expect(link.headers.get("Set-Cookie")).toMatch(/^bk_bypass=/);
    const status = await handle(get("/_backup/status.json"), env, ctx, { origin: spyOrigin().origin });
    expect(await status.json()).toEqual({ learn: "normal", degrees: "normal" });
  });

  it("the staff link still answers, and never sends its token on", async () => {
    const o = spyOrigin();
    const ok = await handle(get(`/_backup/staff?token=${env.BYPASS_SECRET}`), env, ctx, { origin: o.origin });
    expect(ok.status).toBe(302);
    expect(ok.headers.get("Set-Cookie")).toMatch(/^bk_staff=/);
    expect((await handle(get("/_backup/staff?token=wrong"), env, ctx, { origin: o.origin })).status).toBe(403);
    expect(o.calls()).toBe(0);
  });
});

describe("the test hostname is a standing Worker route in front of a fake origin, so normal mode passes through", () => {
  it("isTestHost knows only that hostname", () => {
    expect(isTestHost(TEST_HOST)).toBe(true);
    expect(isTestHost("FAILOVER-TEST.saylor.org")).toBe(true);
    expect(isTestHost("learn.saylor.org")).toBe(false);
    expect(isTestHost("degrees.saylor.org")).toBe(false);
    expect(isTestHost("backup.saylor.org")).toBe(false);
  });
  it("normal mode: a page view goes to the origin and its answer comes back, with no notice", async () => {
    const o = spyOrigin("<html>fake moodle</html>");
    const r = await handle(tget("/course/view.php?id=1"), env, ctx, { origin: o.origin });
    const body = await r.text();
    expect(body).toContain("fake moodle");
    expect(body).not.toContain(BACK_NOTICE);
    expect(o.calls()).toBe(1);
  });
  it("normal mode: a failed page view is still counted and still gets the origin's own answer", async () => {
    const pending: Promise<unknown>[] = [];
    const tracked = { waitUntil(p: Promise<unknown>) { pending.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext;
    const before = await failureTotal("learn");
    const r = await handle(tget("/course/view.php?id=1"), env, tracked, { origin: async () => new Response("boom", { status: 502 }) });
    expect(r.status).toBe(502);
    expect(await r.text()).toBe("boom");
    await Promise.all(pending);
    expect(await failureTotal("learn")).toBe(before + 1);
  });
  it("failover on the test hostname is the copy with the usual banner, no notice", async () => {
    await env.STATE.put("learn:override", "force-static");
    const r = await handle(await asStaff(tget, "/course/view.php?id=1"), env, ctx, { origin: spyOrigin().origin });
    const body = await r.text();
    expect(body).toContain(DEFAULT_BANNER);
    expect(body).not.toContain(BACK_NOTICE);
  });
});

// Tom, 2026-11-05: the test hostname stays switched on for testing and demos, so while Learn is fine it says it's a test copy.
describe("the test hostname switched on while Learn is in normal mode carries the test notice", () => {
  const count = (s: string, sub: string) => s.split(sub).length - 1;
  // Storage is shared with the other test files: leave the switch off behind us.
  afterEach(async () => {
    for (const k of [TEST_OVERRIDE_KEY, "learn:banner", "learn:override"]) await env.STATE.delete(k);
    resetKvCache();
  });

  it("the notice text says it's a test copy and points at the real site", () => {
    expect(TEST_NOTICE).toBe("This is a test copy of Saylor Learn. The main site is working normally at learn.saylor.org.");
  });

  it("the sign-in page shows the test notice, not the maintenance banner, and Moodle is never asked", async () => {
    await env.STATE.put(TEST_OVERRIDE_KEY, "on");
    const o = spyOrigin();
    const body = await (await handle(tget("/"), env, ctx, { origin: o.origin })).text();
    expect(body).toContain("/_backup/auth/email");
    expect(count(body, TEST_NOTICE)).toBe(1);
    expect(body).not.toContain(DEFAULT_BANNER);
    expect(body).not.toContain(BACK_NOTICE);
    expect(o.calls()).toBe(0);
  });

  it("a signed-in student's copy pages and home page show the test notice with Sign out", async () => {
    await env.STATE.put(TEST_OVERRIDE_KEY, "on");
    await env.STATE.put("learn:banner", "A custom outage banner");
    const cookie = await sessionCookie("learn", [1]);
    for (const p of ["/course/view.php?id=1", "/"]) {
      const body = await (await handle(tget(p, { headers: { Cookie: cookie } }), env, ctx, { origin: spyOrigin().origin })).text();
      expect(count(body, TEST_NOTICE)).toBe(1);
      expect(body).toContain("/_backup/auth/signout");
      expect(body).not.toContain(DEFAULT_BANNER);
      expect(body).not.toContain("A custom outage banner");
    }
  });

  it("learn.saylor.org itself never gets the test notice", async () => {
    await env.STATE.put(TEST_OVERRIDE_KEY, "on");
    await env.STATE.put("learn:override", "force-static");
    const body = await (await handle(get("/"), env, ctx, { origin: spyOrigin().origin })).text();
    expect(body).toContain(DEFAULT_BANNER);
    expect(body).not.toContain(TEST_NOTICE);
  });

  it("when Learn itself is in failover the test hostname shows the real maintenance banner", async () => {
    await env.STATE.put(TEST_OVERRIDE_KEY, "on");
    await env.STATE.put("learn:override", "force-static");
    const body = await (await handle(tget("/"), env, ctx, { origin: spyOrigin().origin })).text();
    expect(count(body, DEFAULT_BANNER)).toBe(1);
    expect(body).not.toContain(TEST_NOTICE);
  });
});

// Degrees' test hostname (Tom, 2026-11-05): the Degrees copy, on the same switch, so Degrees can be checked with no student involved.
describe("Degrees' test hostname serves the Degrees copy behind sign-in on the same switch", () => {
  const count = (s: string, sub: string) => s.split(sub).length - 1;
  const tdget = (p: string, init?: RequestInit) => new Request(`https://${TEST_DEGREES_HOST}` + p, init);
  afterEach(async () => {
    for (const k of [TEST_OVERRIDE_KEY, "degrees:override", "degrees:banner"]) await env.STATE.delete(k);
    resetKvCache();
  });

  it("is a test hostname for the degrees site, and its notice names Degrees and degrees.saylor.org", () => {
    expect(isTestHost(TEST_DEGREES_HOST)).toBe(true);
    expect(isTestHost("FAILOVER-TEST-DEGREES.saylor.org")).toBe(true);
    expect(siteForHost(TEST_DEGREES_HOST)).toBe("degrees");
    expect(TEST_NOTICE_DEGREES).toBe("This is a test copy of Saylor University Degrees. The main site is working normally at degrees.saylor.org.");
  });

  it("test off: normal mode passes through to its stand-in origin, like the Learn one", async () => {
    const o = spyOrigin("<html>fake moodle</html>");
    const body = await (await handle(tdget("/course/view.php?id=5"), env, ctx, { origin: o.origin })).text();
    expect(body).toContain("fake moodle");
    expect(o.calls()).toBe(1);
  });

  it("test on: signed out gets the sign-in page with the Degrees test notice, never Moodle", async () => {
    await env.STATE.put(TEST_OVERRIDE_KEY, "on");
    const o = spyOrigin();
    const body = await (await handle(tdget("/course/view.php?id=5"), env, ctx, { origin: o.origin })).text();
    expect(body).toContain("/_backup/auth/email");
    expect(body).not.toContain("<h1>D5</h1>");
    expect(count(body, TEST_NOTICE_DEGREES)).toBe(1);
    expect(body).not.toContain(TEST_NOTICE);
    expect(body).not.toContain(DEFAULT_BANNER);
    expect(o.calls()).toBe(0);
  });

  it("test on: an enrolled Degrees student gets the Degrees copy under the Degrees test notice", async () => {
    await env.STATE.put(TEST_OVERRIDE_KEY, "on");
    await env.STATE.put("degrees:banner", "A custom outage banner");
    const cookie = await sessionCookie("degrees", [5]);
    const body = await (await handle(tdget("/course/view.php?id=5", { headers: { Cookie: cookie } }), env, ctx, { origin: spyOrigin().origin })).text();
    expect(body).toContain("<h1>D5</h1>");
    expect(count(body, TEST_NOTICE_DEGREES)).toBe(1);
    expect(body).not.toContain("A custom outage banner");
  });

  it("when Degrees itself is in failover it shows the real maintenance banner", async () => {
    await env.STATE.put(TEST_OVERRIDE_KEY, "on");
    await env.STATE.put("degrees:override", "force-static");
    const body = await (await handle(tdget("/"), env, ctx, { origin: spyOrigin().origin })).text();
    expect(count(body, DEFAULT_BANNER)).toBe(1);
    expect(body).not.toContain(TEST_NOTICE_DEGREES);
  });
});
