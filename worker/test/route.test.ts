import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACK_NOTICE, DEFAULT_BANNER, TEST_NOTICE } from "../src/banner";
import { resetKvCache } from "../src/kvcache";
import { MEDIA_LIMITS, PAGE_LIMITS } from "../src/access";
import { PROBE_HEADER, issueBypassCookie, probeToken } from "../src/bypass";
import { guardCall, type AuthGuard } from "../src/guard";
import { resetRosterCache } from "../src/roster";
import worker from "../src/index";
import { slowDownPage } from "../src/pages";
import { classify, failSafe, handle } from "../src/route";
import { COPY_PAGE_CSP } from "../src/serve";
import { issueSession } from "../src/session";
import { STAFF_HEADER, staffToken } from "../src/staff";

const okOrigin = async () => new Response("<html>moodle</html>", { headers: { "Content-Type": "text/html" } });
const deadOrigin = async () => new Response("boom", { status: 502 });
const throwingOrigin = async (): Promise<Response> => { throw new TypeError("network error"); };

// A context that keeps what was handed to waitUntil, so a test can wait for it (and see it was called at all).
function trackedCtx() {
  const pending: Promise<unknown>[] = [];
  return { ctx: { waitUntil(p: Promise<unknown>) { pending.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext,
           calls: () => pending.length, settle: () => Promise.all(pending.splice(0)) };
}
// The ctx for tests that don't look at waitUntil. beforeEach lets its work finish so a late failure count from one
// test can't land inside the next test's before/after comparison.
const shared = trackedCtx();
const ctx = shared.ctx;
// Failures (or sampled successes) recorded so far for learn, summed over every minute in the counter's storage.
async function counterTotal(prefix: "fail:" | "ok:"): Promise<number> {
  const stub = env.COUNTER.get(env.COUNTER.idFromName("learn"));
  return runInDurableObject(stub, async (_instance, state) => {
    let n = 0;
    for (const v of (await state.storage.list<number>({ prefix })).values()) n += v;
    return n;
  });
}
const failTotal = () => counterTotal("fail:");
const okTotal = () => counterTotal("ok:");

// isolatedStorage is off (vitest.config.ts), so KV and R2 persist across tests: reset every key a test depends on.
beforeEach(async () => {
  await shared.settle();
  resetKvCache();   // KV reads are cached for 10 s in the isolate (src/kvcache.ts); every test starts from KV
  await env.STATE.put("learn:current", "b1");
  await env.BACKUP.put("builds/learn/b1/urlmap.json", JSON.stringify({ site: "learn", build_id: "b1", built_at: "2026-10-23T06:00",
    courses: { "1": "course/1.html" }, shortnames: { c1: 1 }, cms: {}, pluginfiles: {} }));
  await env.BACKUP.put("builds/learn/b1/course/1.html", "<html><body><!--BACKUP_BANNER--><h1>C1</h1></body></html>",
    { httpMetadata: { contentType: "text/html; charset=utf-8" } });
  await env.STATE.delete("learn:override");
  await env.STATE.delete("learn:drill");
  await env.STATE.delete("learn:banner");
  await env.STATE.put("learn:state", JSON.stringify({ mode: "normal", since: 0, bad: 0, good: 0 }));
});

afterEach(() => { vi.restoreAllMocks(); });

const get = (p: string, init?: RequestInit) => new Request("https://learn.saylor.org" + p, init);
// Normal mode passes traffic on to Moodle only on the test hostname now (the DNS swap, 2026-11-02): on learn and degrees a request that
// reaches the Worker in normal mode gets the copy with the "Moodle is back" notice (back-notice.test.ts). The tests of the
// pass-through path itself (counting, 502s, the drill warning, credentials never reaching Moodle) use this host, the same site (learn)
// in front of a stand-in origin.
const tget = (p: string, init?: RequestInit) => new Request("https://failover-test.saylor.org" + p, init);
// A failover request that reads the copy as staff (the check tool's header): the copy without the student gate.
const asStaff = async (p: string, init: RequestInit = {}) =>
  get(p, { ...init, headers: { ...(init.headers as Record<string, string> | undefined), [STAFF_HEADER]: (await staffToken(env))! } });

describe("routing", () => {
  it("classifies", () => {
    expect(classify(get("/course/view.php?id=1"))).toBe("page");
    expect(classify(get("/theme/styles.php/x"))).toBe("asset");
    expect(classify(get("/lib/ajax/service.php", { method: "POST" }))).toBe("write");
    expect(classify(get("/mod/quiz/attempt.php", { method: "POST" }))).toBe("write");
    expect(classify(get("/webservice/rest/server.php"))).toBe("write");
  });
  it("normal mode passes through (on the test hostname)", async () => {
    const r = await handle(tget("/course/view.php?id=1"), env, ctx, { origin: okOrigin });
    expect(await r.text()).toContain("moodle");
  });
  // Phase 2 (spec 8.1): the per-request copy fallback is gone. A failed page view gets Moodle's own answer.
  it("normal mode: failed page view gets the origin's answer, never the copy", async () => {
    const r = await handle(tget("/course/view.php?id=1"), env, ctx, { origin: deadOrigin });
    expect(r.status).toBe(502);
    expect(r.headers.get("X-Backup-Copy")).toBeNull();
    expect(await r.text()).toBe("boom");
  });
  it("normal mode: failed POST is returned as-is, never faked", async () => {   // Review Focus 5
    const r = await handle(tget("/mod/quiz/processattempt.php", { method: "POST" }), env, ctx, { origin: deadOrigin });
    expect(r.status).toBe(502);
  });
  it("failover serves the copy with the banner and blocks writes with 503", async () => {
    await env.STATE.put("learn:override", "force-static");
    const page = await handle(await asStaff("/course/view.php?id=1"), env, ctx, { origin: okOrigin });
    const html = await page.text();
    expect(html).toContain("C1");
    expect(html).toContain(DEFAULT_BANNER);
    const post = await handle(get("/lib/ajax/service.php", { method: "POST" }), env, ctx, { origin: okOrigin });
    expect(post.status).toBe(503);
    expect(post.headers.get("Content-Type")).toContain("application/json");
    expect(post.headers.get("Retry-After")).toBe("300");
  });
  it("failover serves the urlmap as plain JSON for the smoke check; normal mode never does", async () => {
    await env.STATE.put("learn:override", "force-static");
    // publish() stores urlmap.json as application/json; the shared fixture above leaves the type unset.
    await env.BACKUP.put("builds/learn/b1/urlmap.json", JSON.stringify({ site: "learn", build_id: "b1", built_at: "2026-10-23T06:00",
      courses: { "1": "course/1.html" }, shortnames: { c1: 1 }, cms: {}, pluginfiles: {} }), { httpMetadata: { contentType: "application/json" } });
    const r = await handle(await asStaff("/_backup/urlmap.json"), env, ctx, { origin: okOrigin });
    expect(r.status).toBe(200);
    expect(r.headers.get("X-Backup-Copy")).toBe("1");
    expect(r.headers.get("Cache-Control")).toBe("no-store");
    expect(r.headers.get("Content-Type")).toContain("application/json");
    const text = await r.text();
    expect(text).not.toContain("bk-banner");   // not decorated
    expect(JSON.parse(text).courses).toEqual({ "1": "course/1.html" });
    await env.STATE.delete("learn:override");
    resetKvCache();
    const staff = (await staffToken(env))!;
    const normal = await handle(tget("/_backup/urlmap.json", { headers: { [STAFF_HEADER]: staff } }), env, ctx, { origin: okOrigin });
    expect(normal.headers.get("X-Backup-Copy")).toBeNull();
    expect(await normal.text()).toContain("moodle");
  });
  it("failover copy pages carry the copy-page CSP; normal-mode Moodle pages pass through without it", async () => {
    await env.STATE.put("learn:override", "force-static");
    const page = await handle(await asStaff("/course/view.php?id=1"), env, ctx, { origin: okOrigin });
    expect(page.headers.get("Content-Security-Policy")).toBe(COPY_PAGE_CSP);
    await env.STATE.delete("learn:override");
    resetKvCache();
    const moodle = await handle(tget("/course/view.php?id=1"), env, ctx, { origin: okOrigin });
    expect(await moodle.text()).toContain("moodle");
    expect(moodle.headers.get("Content-Security-Policy")).toBeNull();
  });
  it("HEAD and OPTIONS in failover don't error", async () => {
    await env.STATE.put("learn:override", "force-static");
    expect((await handle(await asStaff("/course/view.php?id=1", { method: "HEAD" }), env, ctx, { origin: okOrigin })).status).toBe(200);
    expect((await handle(get("/course/view.php?id=1", { method: "OPTIONS" }), env, ctx, { origin: okOrigin })).status).toBe(503);
  });
  it("failover with no copy shows a plain maintenance page", async () => {
    await env.STATE.put("learn:override", "force-static");
    await env.STATE.delete("learn:current");
    const r = await handle(get("/course/view.php?id=1"), env, ctx, { origin: okOrigin });
    expect(r.status).toBe(503);
    expect(await r.text()).toContain("maintenance");
  });
});

describe("routing edges", () => {
  // The workers.dev address is the only way such a host reaches the Worker, and its only possible origin is the Worker itself
  // (status.test.ts has the full set of checks).
  it("a host that isn't one of ours gets a plain 404 and never reaches the origin", async () => {
    const spy = vi.fn(okOrigin);
    const r = await handle(new Request("https://example.com/course/view.php?id=1"), env, ctx, { origin: spy });
    expect(r.status).toBe(404);
    expect(r.headers.get("X-Backup-Copy")).toBeNull();
    expect(spy).not.toHaveBeenCalled();
  });
  it("HEAD on a redirect target in failover doesn't touch the immutable redirect headers", async () => {
    await env.BACKUP.put("builds/learn/b2/urlmap.json", JSON.stringify({ site: "learn", build_id: "b2", built_at: "2026-10-23T06:00",
      courses: {}, shortnames: {}, cms: { "7": { course: 1, kind: "url", url: "https://openstax.org/x" } }, pluginfiles: {} }));
    await env.STATE.put("learn:current", "b2");
    await env.STATE.put("learn:override", "force-static");
    const r = await handle(await asStaff("/mod/url/view.php?id=7", { method: "HEAD" }), env, ctx, { origin: okOrigin });
    expect(r.status).toBe(302);
    expect(r.headers.get("Location")).toBe("https://openstax.org/x");
  });
});

// Phase 2 (spec 8.1): these replaced the per-request copy tests (timeout, network error, HEAD and covered-page cases).
describe("normal mode: a page view the origin can't answer", () => {
  const get = tget;   // the pass-through path, so the test hostname (see tget)
  it("network error: a 504 whether or not the copy has the page", async () => {
    for (const p of ["/course/view.php?id=1", "/course/view.php?id=999"]) {
      const r = await handle(get(p), env, ctx, { origin: throwingOrigin });
      expect(r.status).toBe(504);
      expect(r.headers.get("Retry-After")).toBe("300");
      expect(r.headers.get("X-Backup-Copy")).toBeNull();
    }
  });
  it("5xx for a page the copy doesn't have: the origin's own response comes back as-is", async () => {
    const r = await handle(get("/course/view.php?id=999"), env, ctx, { origin: deadOrigin });
    expect(r.status).toBe(502);
    expect(await r.text()).toBe("boom");
    expect(r.headers.get("X-Backup-Copy")).toBeNull();
  });
  it("5xx with no current build: the origin's response passes through, and the failure is still counted", async () => {
    await env.STATE.delete("learn:current");
    const before = await failTotal();
    const t = trackedCtx();
    const r = await handle(get("/course/view.php?id=1"), env, t.ctx, { origin: deadOrigin });
    expect(r.status).toBe(502);
    expect(await r.text()).toBe("boom");
    await t.settle();
    expect(await failTotal()).toBe(before + 1);
  });
  it("every failed page view is counted, but a good one isn't", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);   // outside the 2% success sample, so a good view records nothing
    const before = await failTotal();
    for (const origin of [deadOrigin, throwingOrigin]) {
      const t = trackedCtx();
      await handle(get("/course/view.php?id=1"), env, t.ctx, { origin });
      await t.settle();
    }
    const ok = trackedCtx();
    await handle(get("/course/view.php?id=1"), env, ok.ctx, { origin: okOrigin });
    expect(ok.calls()).toBe(0);
    expect(await failTotal()).toBe(before + 2);
  });
  it("HEAD gets the origin's status, never the copy", async () => {
    const r = await handle(get("/course/view.php?id=1", { method: "HEAD" }), env, ctx, { origin: deadOrigin });
    expect(r.status).toBe(502);
    expect(r.headers.get("X-Backup-Copy")).toBeNull();
  });
  it("a slow page is never cut off: Moodle gets as long as it takes", async () => {
    let signal: AbortSignal | undefined;
    const slow = (_r: Request, s?: AbortSignal) => { signal = s; return slowOrigin(80)(); };
    const r = await handle(get("/course/view.php?id=1"), env, ctx, { origin: slow });
    expect(r.status).toBe(200);
    expect(await r.text()).toContain("slow moodle");
    expect(signal).toBeUndefined();   // no Worker timeout is attached
  });
  it("a page view never reads the copy's map", async () => {
    let mapReads = 0;
    const BACKUP = { get: async (key: string) => { if (key.endsWith("/urlmap.json")) mapReads++; return env.BACKUP.get(key); } } as unknown as R2Bucket;
    await handle(get("/course/view.php?id=1"), { ...env, BACKUP }, ctx, { origin: deadOrigin });
    await handle(get("/course/view.php?id=1"), { ...env, BACKUP }, ctx, { origin: throwingOrigin });
    expect(mapReads).toBe(0);
  });
});

describe("force-origin (static-backup off): the copy is never served", () => {
  const get = tget;   // the pass-through path, so the test hostname (see tget)
  beforeEach(async () => { await env.STATE.put("learn:override", "force-origin"); });

  it("a 5xx page view returns the origin's own answer", async () => {
    const r = await handle(get("/course/view.php?id=1"), env, ctx, { origin: deadOrigin });
    expect(r.status).toBe(502);
    expect(await r.text()).toBe("boom");
    expect(r.headers.get("X-Backup-Copy")).toBeNull();
  });
  it("failures are still counted, so the health check's mode stays honest", async () => {
    const before = await failTotal();
    const t = trackedCtx();
    await handle(get("/course/view.php?id=1"), env, t.ctx, { origin: deadOrigin });
    await t.settle();
    expect(await failTotal()).toBe(before + 1);
  });
  it("a healthy origin still passes straight through", async () => {
    const r = await handle(get("/course/view.php?id=1"), env, ctx, { origin: okOrigin });
    expect(r.status).toBe(200);
    expect(r.headers.get("X-Backup-Copy")).toBeNull();
    expect(await r.text()).toContain("moodle");
  });
});

describe("normal mode: sampled success counting for the live-traffic signal", () => {
  const get = tget;   // the pass-through path, so the test hostname (see tget)
  it("records an ok for about 1 in 50 successful page views", async () => {
    const before = await okTotal(), failsBefore = await failTotal();
    vi.spyOn(Math, "random").mockReturnValue(0.019);
    const sampled = trackedCtx();
    await handle(get("/course/view.php?id=1"), env, sampled.ctx, { origin: okOrigin });
    expect(sampled.calls()).toBe(1);
    await sampled.settle();
    expect(await okTotal()).toBe(before + 1);
    vi.spyOn(Math, "random").mockReturnValue(0.02);
    const skipped = trackedCtx();
    await handle(get("/course/view.php?id=1"), env, skipped.ctx, { origin: okOrigin });
    expect(skipped.calls()).toBe(0);
    expect(await okTotal()).toBe(before + 1);
    expect(await failTotal()).toBe(failsBefore);
  });
  it("a failed page view never counts as an ok, however the sample falls", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const before = await okTotal();
    const t = trackedCtx();
    await handle(get("/course/view.php?id=1"), env, t.ctx, { origin: deadOrigin });
    expect(t.calls()).toBe(1);   // the failure count only
    await t.settle();
    expect(await okTotal()).toBe(before);
  });
  it("assets, writes and failover traffic aren't sampled", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const t = trackedCtx();
    await handle(get("/theme/styles.php/x"), env, t.ctx, { origin: okOrigin });
    await handle(get("/mod/quiz/processattempt.php", { method: "POST" }), env, t.ctx, { origin: okOrigin });
    expect(t.calls()).toBe(0);
    await env.STATE.put("learn:override", "force-static");
    resetKvCache();
    await handle(get("/course/view.php?id=1"), env, t.ctx, { origin: okOrigin });
    expect(t.calls()).toBe(0);
  });
});

describe("normal mode: writes and assets are never answered from the copy", () => {
  const get = tget;   // the pass-through path, so the test hostname (see tget)
  it("a POST whose origin call throws gets a 502 and is not retried", async () => {
    let calls = 0;
    const t = trackedCtx();
    const r = await handle(get("/mod/quiz/processattempt.php", { method: "POST", body: "answer=1" }), env, t.ctx,
      { origin: async () => { calls++; throw new TypeError("network error"); } });
    expect(calls).toBe(1);
    expect(r.status).toBe(502);
    expect(r.headers.get("Retry-After")).toBe("300");
    expect(r.headers.get("X-Backup-Copy")).toBeNull();
    expect(t.calls()).toBe(0);   // not a page view, so not counted
  });
  it("an asset whose origin call throws gets a 502, and a 5xx asset is returned as-is", async () => {
    const thrown = await handle(get("/theme/styles.php/x"), env, ctx, { origin: throwingOrigin });
    expect(thrown.status).toBe(502);
    expect(thrown.headers.get("X-Backup-Copy")).toBeNull();
    const dead = await handle(get("/theme/styles.php/x"), env, ctx, { origin: deadOrigin });
    expect(dead.status).toBe(502);
    expect(await dead.text()).toBe("boom");
  });
});

describe("failover: mobile app and token endpoints", () => {
  it("get the JSON 503, other writes get the HTML 503, all with Retry-After", async () => {
    await env.STATE.put("learn:override", "force-static");
    const token = await handle(get("/login/token.php", { method: "POST" }), env, ctx, { origin: okOrigin });
    expect(token.status).toBe(503);
    expect(token.headers.get("Content-Type")).toContain("application/json");
    expect(token.headers.get("Retry-After")).toBe("300");
    expect(((await token.json()) as { error: string }).error).toBe("temporarily_unavailable");
    const mobile = await handle(get("/admin/tool/mobile/launch.php"), env, ctx, { origin: okOrigin });
    expect(mobile.status).toBe(503);
    expect(mobile.headers.get("Content-Type")).toContain("application/json");
    const form = await handle(get("/mod/quiz/processattempt.php", { method: "POST" }), env, ctx, { origin: okOrigin });
    expect(form.status).toBe(503);
    expect(form.headers.get("Content-Type")).toContain("text/html");
    expect(form.headers.get("Retry-After")).toBe("300");
  });
});

// LTI launch, auth, token, service and key endpoints are called by another system or from its frame (an LMS, a publisher), never by a
// student who can sign in on the backup, so in failover they get the plain HTML 503 and never the sign-in page (Tom, 2026-11-02, the
// DNS swap design). An LTI activity's own page (/mod/lti/view.php) is a normal course page: it keeps its offline placeholder.
describe("failover: LTI launches get the plain 503", () => {
  const ltiPaths = ["/enrol/lti/login.php", "/enrol/lti/launch.php", "/enrol/lti/tool.php?id=1", "/mod/lti/auth.php", "/mod/lti/launch.php?id=7",
    "/mod/lti/launch_deeplink.php", "/mod/lti/token.php", "/mod/lti/certs.php", "/mod/lti/openid-configuration.php", "/mod/lti/service.php", "/mod/lti/services.php/x"];
  it("classifies as a write, for GET as well as POST", () => {
    for (const p of ltiPaths) {
      expect(classify(get(p)), p).toBe("write");
      expect(classify(get(p, { method: "POST" })), p).toBe("write");
    }
    expect(classify(get("/mod/lti_other/x.php"))).toBe("page");   // a prefix match is on the whole directory name
    expect(classify(get("/mod/lti/auth.phpx"))).toBe("write");    // matched as a path prefix, like the other lists
    expect(classify(get("/mod/lti/authx.php"))).toBe("page");
  });
  it("an LTI activity's own page stays a page: the copy's offline placeholder, or the sign-in page, never the 503", async () => {
    expect(classify(get("/mod/lti/view.php?id=3"))).toBe("page");
    expect(classify(get("/mod/lti/index.php?id=1"))).toBe("page");
    await env.STATE.put("learn:override", "force-static");
    await env.STATE.put("learn:current", "lti1");
    await env.BACKUP.put("builds/learn/lti1/urlmap.json", JSON.stringify({ site: "learn", build_id: "lti1", built_at: "2026-10-23T06:00",
      courses: { "1": "course/1.html" }, shortnames: {}, cms: { "3": { course: 1, kind: "offline" } }, pluginfiles: {} }), { httpMetadata: { contentType: "application/json" } });
    await env.BACKUP.put("builds/learn/lti1/offline/1.html", "<html><body><h1>OFFLINE-PLACEHOLDER</h1></body></html>", { httpMetadata: { contentType: "text/html; charset=utf-8" } });
    const staff = await handle(await asStaff("/mod/lti/view.php?id=3"), env, ctx, { origin: okOrigin });
    expect(staff.status).toBe(200);
    expect(staff.headers.get("X-Backup-Copy")).toBe("1");
    expect(await staff.text()).toContain("OFFLINE-PLACEHOLDER");
    const signedOut = await handle(get("/mod/lti/view.php?id=3"), env, ctx, { origin: okOrigin });
    expect(signedOut.status).toBe(200);
    expect(await signedOut.text()).toContain("/_backup/auth/email");
  });
  it("a signed-out GET gets the HTML 503 with Retry-After, not the sign-in page and not the copy", async () => {
    await env.STATE.put("learn:override", "force-static");
    for (const p of ltiPaths) {
      const r = await handle(get(p), env, ctx, { origin: okOrigin });
      expect(r.status, p).toBe(503);
      expect(r.headers.get("Content-Type"), p).toContain("text/html");
      expect(r.headers.get("Retry-After"), p).toBe("300");
      expect(r.headers.get("X-Backup-Copy"), p).toBeNull();
      expect(await r.text(), p).toContain("temporarily unavailable");
    }
  });
  it("a POST gets the same HTML 503", async () => {
    await env.STATE.put("learn:override", "force-static");
    const r = await handle(get("/enrol/lti/launch.php", { method: "POST" }), env, ctx, { origin: okOrigin });
    expect(r.status).toBe(503);
    expect(r.headers.get("Content-Type")).toContain("text/html");
  });
  it("staff and a student with a session get it too (an LTI launch is not something the copy can do)", async () => {
    await env.STATE.put("learn:override", "force-static");
    const r = await handle(await asStaff("/mod/lti/auth.php"), env, ctx, { origin: okOrigin });
    expect(r.status).toBe(503);
  });
  it("the admin bypass still reaches Moodle's LTI, and the origin is never asked without it", async () => {
    await env.STATE.put("learn:override", "force-static");
    let asked = 0;
    const origin = async () => { asked++; return new Response("<html>moodle lti</html>", { headers: { "Content-Type": "text/html" } }); };
    await handle(get("/mod/lti/auth.php"), env, ctx, { origin });
    expect(asked).toBe(0);
    const bypassed = await handle(get("/mod/lti/auth.php", { headers: { Cookie: (await issueBypassCookie(env, 1_000)).split(";")[0] } }),
      env, ctx, { origin, now: () => 1_000 });
    expect(await bypassed.text()).toContain("moodle lti");
    expect(asked).toBe(1);
  });
});

// A slow origin: answers after `ms`.
const slowOrigin =(ms: number) => () => new Promise<Response>((ok) =>
  setTimeout(() => ok(new Response("<html>slow moodle</html>", { headers: { "Content-Type": "text/html" } })), ms));

describe("an unreadable copy", () => {
  const get = tget;   // the pass-through path, so the test hostname (see tget)
  it("an unreadable urlmap: normal mode returns the origin's answer, failover the maintenance page", async () => {
    await env.BACKUP.put("builds/learn/bad/urlmap.json", "{not json");
    await env.STATE.put("learn:current", "bad");
    const r = await handle(get("/course/view.php?id=1"), env, ctx, { origin: deadOrigin });
    expect(r.status).toBe(502);
    expect(await r.text()).toBe("boom");
    await env.STATE.put("learn:override", "force-static");
    resetKvCache();
    const f = await handle(get("/course/view.php?id=1"), env, ctx, { origin: okOrigin });
    expect(f.status).toBe(503);
    expect(await f.text()).toContain("maintenance");
  });
});

describe("normal mode: the copy's own assets come from the copy, its files never do", () => {
  const get = tget;   // the pass-through path, so the test hostname (see tget)
  beforeEach(async () => {
    await env.BACKUP.put("builds/learn/b1/assets/style.css", "body{color:#111}", { httpMetadata: { contentType: "text/css" } });
    await env.BACKUP.put("files/abc123", "PDFDATA", { httpMetadata: { contentType: "application/pdf" } });
  });
  it("/_backup/assets/ is served from the copy in auto, never asking the origin", async () => {
    let calls = 0;
    const origin = async () => { calls++; return new Response("origin 404", { status: 404 }); };
    const css = await handle(get("/_backup/assets/style.css"), env, ctx, { origin });
    expect(css.status).toBe(200);
    expect(await css.text()).toBe("body{color:#111}");
    expect(css.headers.get("X-Backup-Copy")).toBe("1");
    expect(calls).toBe(0);
  });
  it("normal mode never serves /_backup/files/", async () => {
    let calls = 0;
    const origin = async () => { calls++; return new Response("origin 404", { status: 404 }); };
    const file = await handle(get("/_backup/files/abc123/notes.pdf"), env, ctx, { origin });
    expect(file.status).toBe(404);
    expect(await file.text()).toBe("origin 404");
    expect(file.headers.get("X-Backup-Copy")).toBeNull();
    expect(calls).toBe(1);
  });
  it("force-origin sends assets to the origin", async () => {
    await env.STATE.put("learn:override", "force-origin");
    const r = await handle(get("/_backup/assets/style.css"), env, ctx, { origin: async () => new Response("origin 404", { status: 404 }) });
    expect(r.status).toBe(404);
    expect(await r.text()).toBe("origin 404");
  });
  it("the urlmap stays failover-only", async () => {
    const r = await handle(get("/_backup/urlmap.json"), env, ctx, { origin: okOrigin });
    expect(r.headers.get("X-Backup-Copy")).toBeNull();
    expect(await r.text()).toContain("moodle");
  });
});

describe("the Worker's own origin probe", () => {
  // Records what the passthrough was handed, so a test can check the URL and that the token never leaves.
  function recorder() {
    const seen: Request[] = [];
    return { seen, passthrough: async (r: Request) => { seen.push(r); return new Response('<input name="logintoken">'); } };
  }
  const probeGet = async (host: string, token: string | null) =>
    new Request(`https://${host}/login/index.php`, { headers: token === null ? {} : { [PROBE_HEADER]: token } });

  it("in failover, a probe with the right token goes straight to the origin, without the token, and isn't counted", async () => {
    await env.STATE.put("learn:override", "force-static");
    const before = await failTotal();
    const rec = recorder();
    const r = await handle(await probeGet("learn.saylor.org", (await probeToken(env))!), env, ctx, { origin: okOrigin, passthrough: rec.passthrough });
    expect(r.headers.get("X-Backup-Copy")).toBeNull();
    expect(await r.text()).toContain("logintoken");
    expect(rec.seen.map((x) => x.url)).toEqual(["https://learn.saylor.org/login/index.php"]);
    expect(rec.seen[0].headers.get(PROBE_HEADER)).toBeNull();
    await shared.settle();
    expect(await failTotal()).toBe(before);
  });
  it("on the test hostname the probe goes to the hostname itself, never the stand-in origin", async () => {
    const rec = recorder();
    await handle(await probeGet("failover-test.saylor.org", (await probeToken(env))!), env, ctx, { passthrough: rec.passthrough });
    expect(rec.seen.map((x) => x.url)).toEqual(["https://failover-test.saylor.org/login/index.php"]);
  });
  it("a wrong token is an ordinary request: failover answers it with the copy's sign-in page", async () => {
    await env.STATE.put("learn:override", "force-static");
    const rec = recorder();
    const r = await handle(await probeGet("learn.saylor.org", "not-the-token"), env, ctx, { origin: okOrigin, passthrough: rec.passthrough });
    expect(rec.seen).toEqual([]);
    expect(r.status).toBe(200);   // the Worker answers (login is a home path: signed out, the sign-in page)
    expect(await r.text()).toContain('action="/_backup/auth/email"');
  });
  it("in normal mode a probe gets Moodle's own 5xx: not the copy, not counted", async () => {
    const before = await failTotal();
    const seen: Request[] = [];
    const r = await handle(await probeGet("learn.saylor.org", (await probeToken(env))!), env, ctx,
      { origin: okOrigin, passthrough: async (x) => { seen.push(x); return new Response("down", { status: 502 }); } });
    expect(r.status).toBe(502);
    expect(r.headers.get("X-Backup-Copy")).toBeNull();
    expect(seen).toHaveLength(1);
    await shared.settle();
    expect(await failTotal()).toBe(before);
  });
  it("the token only ever buys a bare GET of the login page", async () => {
    await env.STATE.put("learn:override", "force-static");
    const token = (await probeToken(env))!;
    const rec = recorder();
    // POST, another path: ordinary requests, the token is ignored
    await handle(new Request("https://learn.saylor.org/login/index.php", { method: "POST", body: "x=1", headers: { [PROBE_HEADER]: token } }),
      env, ctx, { origin: okOrigin, passthrough: rec.passthrough });
    await handle(new Request("https://learn.saylor.org/admin/index.php", { headers: { [PROBE_HEADER]: token } }),
      env, ctx, { origin: okOrigin, passthrough: rec.passthrough });
    expect(rec.seen).toEqual([]);
    // the login page: the query, cookies and other headers are dropped
    await handle(new Request("https://learn.saylor.org/login/index.php?x=<script>", { headers: { [PROBE_HEADER]: token, Cookie: "MoodleSession=abc", "X-Other": "1" } }),
      env, ctx, { origin: okOrigin, passthrough: rec.passthrough });
    expect(rec.seen.map((x) => x.url)).toEqual(["https://learn.saylor.org/login/index.php"]);
    expect(rec.seen[0].method).toBe("GET");
    expect(rec.seen[0].headers.get("Cookie")).toBeNull();
    expect(rec.seen[0].headers.get("X-Other")).toBeNull();
  });
  it("a probe whose origin fetch throws gets a 504", async () => {
    const r = await handle(await probeGet("failover-test.saylor.org", (await probeToken(env))!), env, ctx,
      { passthrough: async () => { throw new TypeError("network error"); } });
    expect(r.status).toBe(504);
  });
  it("without BYPASS_SECRET there is no token, and no header is honored", async () => {
    await env.STATE.put("learn:override", "force-static");
    const rec = recorder();
    const noSecret = { ...env, BYPASS_SECRET: "" } as typeof env;
    expect(await probeToken(noSecret)).toBeNull();
    await handle(await probeGet("learn.saylor.org", ""), noSecret, ctx, { origin: okOrigin, passthrough: rec.passthrough });
    expect(rec.seen).toEqual([]);
  });
});

// ---- Phase 2: the failover gate (Task 12) ----

const G_MAP = { site: "learn", build_id: "g1", built_at: "2026-10-28T06:00",
  courses: { "1": "course/1.html", "2": "course/2.html", "3": "course/3.html" }, shortnames: {},
  cms: { "12": { course: 2, kind: "file", hash: "aa11", name: "x.pdf" } },
  pluginfiles: { "500/mod_page/content/0/img.png": "bb22" }, ctx_course: { "500": 1 }, hash_courses: { aa11: [2], bb22: [1] },
  titles: { "1": { name: "Intro Econ", short: "ECON101", cat: "Econ" }, "2": { name: "Biology", short: "BIO101", cat: "Sci" },
            "3": { name: "Calculus", short: "MA101", cat: "Math" } } };
const D_MAP = { site: "degrees", build_id: "d1", built_at: "2026-10-28T06:00",
  courses: { "5": "course/5.html", "6": "course/6.html" }, shortnames: {}, cms: {}, pluginfiles: {},
  ctx_course: {}, hash_courses: { dd44: [6] },
  titles: { "5": { name: "Accounting", short: "ACCT501", cat: "MBA" }, "6": { name: "Finance", short: "FIN502", cat: "MBA" } } };
const INDEX = `<html><body><h1>Courses</h1><div id="bk-mycourses"></div><h2>Econ</h2><ul class="acts"><li class="c">All: Intro Econ</li></ul>` +
  `<h2>Math</h2><ul class="acts"><li class="c">All: Calculus</li></ul></body></html>`;
const NEW_STUDENT = "This is a temporary backup account. When the main site is back, sign up at learn.saylor.org to save your progress.";
const html = { httpMetadata: { contentType: "text/html; charset=utf-8" } };
const dget = (p: string, init?: RequestInit) => new Request("https://degrees.saylor.org" + p, init);
const nowS = () => Math.floor(Date.now() / 1000);

// A signed session cookie ("name=value") for the site, with a fresh identity unless one is given.
async function sessionCookie(site: "learn" | "degrees", c: number[], id = crypto.randomUUID().replace(/-/g, ""), f?: string): Promise<string> {
  const s = await issueSession(env, { site, m: "email", id, c, r: "R1", ...(f ? { f, u: 77 } : {}) }, nowS());
  return s.split(";")[0];
}
const withCookie = (r: (p: string, i?: RequestInit) => Request, p: string, cookie: string, h: Record<string, string> = {}) =>
  r(p, { headers: { Cookie: cookie, ...h } });

describe("failover: the sign-in gate", () => {
  beforeEach(async () => {
    resetRosterCache();
    await env.STATE.put("learn:current", "g1");
    await env.STATE.put("learn:override", "force-static");
    await env.BACKUP.put("builds/learn/g1/urlmap.json", JSON.stringify(G_MAP), { httpMetadata: { contentType: "application/json" } });
    await env.BACKUP.put("builds/learn/g1/index.html", INDEX, html);
    for (const id of [1, 2, 3]) await env.BACKUP.put(`builds/learn/g1/course/${id}.html`, `<html><body><h1>C${id}</h1></body></html>`, html);
    await env.BACKUP.put("builds/learn/g1/notfound.html", "<html><body>gone</body></html>", html);
    await env.BACKUP.put("builds/learn/g1/assets/site.css", "body{}", { httpMetadata: { contentType: "text/css" } });
    await env.BACKUP.put("files/bb22", "PNG", { httpMetadata: { contentType: "image/png" } });
    await env.STATE.put("degrees:current", "d1");
    await env.STATE.put("degrees:override", "force-static");
    await env.STATE.delete("degrees:drill");
    await env.STATE.delete("degrees:banner");
    await env.STATE.delete("roster:degrees:current");
    await env.BACKUP.put("builds/degrees/d1/urlmap.json", JSON.stringify(D_MAP), { httpMetadata: { contentType: "application/json" } });
    for (const id of [5, 6]) await env.BACKUP.put(`builds/degrees/d1/course/${id}.html`, `<html><body><h1>D${id}</h1></body></html>`, html);
  });

  it("failover signed-out page gets sign-in with next", async () => {
    const r = await handle(get("/course/view.php?id=2&section=3"), env, ctx, { origin: okOrigin });
    expect(r.status).toBe(200);
    expect(r.headers.get("Set-Cookie")).toBeNull();
    expect(r.headers.get("X-Robots-Tag")).toBe("noindex");
    const body = await r.text();
    expect(body).toContain('name="next" value="/course/view.php?id=2&amp;section=3"');
    expect(body).not.toContain("<h1>C2</h1>");
  });
  it("a next that would leave the host goes to /", async () => {
    const r = await handle(get("//evil.example/x"), env, ctx, { origin: okOrigin });
    expect(await r.text()).toContain('name="next" value="/"');
  });
  it("failover signed-out asset is served", async () => {
    const r = await handle(get("/_backup/assets/site.css"), env, ctx, { origin: okOrigin });
    expect(r.status).toBe(200);
    expect(await r.text()).toBe("body{}");
  });
  it("signed out, the copy's files and the catalog need a session too", async () => {
    for (const p of ["/_backup/files/bb22/img.png", "/", "/my/", "/pluginfile.php/500/mod_page/content/0/img.png"]) {
      const r = await handle(get(p), env, ctx, { origin: okOrigin });
      expect(await r.text(), p).toContain('action="/_backup/auth/email"');
    }
  });
  it("failover learn home lists enrolled first then all", async () => {
    const r = await handle(withCookie(get, "/", await sessionCookie("learn", [3, 99, 1])), env, ctx, { origin: okOrigin });
    expect(r.status).toBe(200);
    expect(r.headers.get("X-Robots-Tag")).toBe("noindex");
    const body = await r.text();
    const mine = body.indexOf("My courses");
    expect(mine).toBeGreaterThan(-1);
    // enrolled order (3 then 1), only courses in this build, and all before the full catalog
    const c3 = body.indexOf('href="/course/view.php?id=3"'), c1 = body.indexOf('href="/course/view.php?id=1"');
    expect(c3).toBeGreaterThan(mine);
    expect(c1).toBeGreaterThan(c3);
    expect(c1).toBeLessThan(body.indexOf("All: Intro Econ"));
    expect(body).not.toContain("id=99");
    expect(body).not.toContain(NEW_STUDENT);
    expect(body).toContain(DEFAULT_BANNER);
    for (const p of ["/my/", "/index.php", "/my/index.php", "/login/index.php", "/course/index.php"]) {
      const again = await handle(withCookie(get, p, await sessionCookie("learn", [2])), env, ctx, { origin: okOrigin });
      expect(await again.text(), p).toContain("Biology");
    }
  });
  it("the catalog, a course page and the 404 page a student gets all carry the copy-page CSP", async () => {
    const cookie = await sessionCookie("learn", [1]);
    for (const p of ["/", "/course/view.php?id=2", "/mod/quiz/view.php?id=404"]) {
      const r = await handle(withCookie(get, p, cookie), env, ctx, { origin: okOrigin });
      expect(r.headers.get("Content-Security-Policy"), p).toBe(COPY_PAGE_CSP);
      await r.text();
    }
  });
  it("the search script is served signed out as JavaScript, not sandboxed", async () => {
    await env.BACKUP.put("builds/learn/g1/assets/search.js", "(function(){})();",
      { httpMetadata: { contentType: "text/javascript; charset=utf-8" } });
    const r = await handle(get("/_backup/assets/search.js", { headers: { "Sec-Fetch-Dest": "script" } }), env, ctx, { origin: okOrigin });
    expect(r.status).toBe(200);
    expect(r.headers.get("Content-Type")).toBe("text/javascript; charset=utf-8");
    expect(r.headers.get("Content-Security-Policy")).toBeNull();
    expect(await r.text()).toBe("(function(){})();");
  });
  it("failover learn new student sees note", async () => {
    const r = await handle(withCookie(get, "/", await sessionCookie("learn", [])), env, ctx, { origin: okOrigin });
    const body = await r.text();
    expect(body).toContain(NEW_STUDENT);
    expect(body).not.toContain("My courses");
    expect(body).toContain("All: Calculus");
  });
  it("learn: a signed-in student reads any course and its files", async () => {
    const cookie = await sessionCookie("learn", []);
    const page = await handle(withCookie(get, "/course/view.php?id=2", cookie), env, ctx, { origin: okOrigin });
    expect(await page.text()).toContain("<h1>C2</h1>");
    const img = await handle(withCookie(get, "/_backup/files/bb22/img.png", cookie, { "Sec-Fetch-Dest": "image" }), env, ctx, { origin: okOrigin });
    expect(img.status).toBe(200);
    expect(img.headers.get("X-Robots-Tag")).toBe("noindex");
    expect(img.headers.get("Cache-Control")).toBe("private, max-age=86400");
  });
  it("failover degrees home lists only enrolled", async () => {
    const r = await handle(withCookie(dget, "/", await sessionCookie("degrees", [6, 404], undefined, "Ana")), env, ctx, { origin: okOrigin });
    expect(r.status).toBe(200);
    const body = await r.text();
    expect(body).toContain("Hi Ana");
    expect(body).toContain("Finance");
    expect(body).not.toContain("Accounting");
    expect(body).not.toContain("id=404");
  });
  it("failover degrees other course is 403", async () => {
    const cookie = await sessionCookie("degrees", [5], undefined, "Ana");
    const ok = await handle(withCookie(dget, "/course/view.php?id=5", cookie), env, ctx, { origin: okOrigin });
    expect(await ok.text()).toContain("<h1>D5</h1>");
    const no = await handle(withCookie(dget, "/course/view.php?id=6", cookie), env, ctx, { origin: okOrigin });
    expect(no.status).toBe(403);
    expect(await no.text()).toContain("You're not enrolled in this course.");
    const file = await handle(withCookie(dget, "/_backup/files/dd44/f.pdf", cookie), env, ctx, { origin: okOrigin });
    expect(file.status).toBe(403);
  });
  it("every copy page a signed-in student sees has a Sign out link; staff pages don't", async () => {
    const SIGNOUT = 'href="/_backup/auth/signout"';
    const cookie = await sessionCookie("learn", [1]);
    for (const p of ["/course/view.php?id=2", "/", "/no/such/page"]) {
      const r = await handle(withCookie(get, p, cookie), env, ctx, { origin: okOrigin });
      expect(await r.text(), p).toContain(SIGNOUT);
    }
    const d = await handle(withCookie(dget, "/", await sessionCookie("degrees", [6], undefined, "Ana")), env, ctx, { origin: okOrigin });
    expect((await d.text()).split(SIGNOUT)).toHaveLength(2);   // Degrees' home already has one: not twice
    const dc = await handle(withCookie(dget, "/course/view.php?id=6", await sessionCookie("degrees", [6], undefined, "Ana")), env, ctx, { origin: okOrigin });
    expect(await dc.text()).toContain(SIGNOUT);
    const staff = await handle(await asStaff("/course/view.php?id=2"), env, ctx, { origin: okOrigin });
    expect(await staff.text()).not.toContain(SIGNOUT);
  });
  it("a Learn session can't read a file only the Degrees map lists; staff still can", async () => {
    await env.BACKUP.put("files/dd44", "DEGREES-SECRET", { httpMetadata: { contentType: "application/pdf" } });
    const r = await handle(withCookie(get, "/_backup/files/dd44/f.pdf", await sessionCookie("learn", [1, 2, 3])), env, ctx, { origin: okOrigin });
    expect([403, 404]).toContain(r.status);
    expect(await r.text()).not.toContain("DEGREES-SECRET");
    const staff = await handle(await asStaff("/_backup/files/dd44/f.pdf"), env, ctx, { origin: okOrigin });
    expect(staff.status).toBe(200);
    expect(await staff.text()).toBe("DEGREES-SECRET");
  });
  it("a signed-out HEAD gets the sign-in page's status and headers, no content", async () => {
    const r = await handle(get("/course/view.php?id=1", { method: "HEAD" }), env, ctx, { origin: okOrigin });
    expect(r.status).toBe(200);
    expect(r.headers.get("X-Robots-Tag")).toBe("noindex");
    expect(r.headers.get("Content-Type")).toContain("text/html");
    expect(r.body).toBeNull();
  });
  it("noindex on the maintenance page, the staff link and sign-in's method errors", async () => {
    const write = await handle(get("/mod/quiz/processattempt.php", { method: "POST" }), env, ctx, { origin: okOrigin });
    expect(write.status).toBe(503);
    expect(write.headers.get("X-Robots-Tag")).toBe("noindex");
    for (const p of [`/_backup/staff?token=${env.BYPASS_SECRET}`, "/_backup/staff?token=nope"]) {
      const r = await handle(get(p), env, ctx, { origin: okOrigin });
      expect(r.headers.get("X-Robots-Tag"), p).toBe("noindex");
    }
    const wrongMethod = await handle(get("/_backup/auth/email"), env, ctx, { origin: okOrigin });
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get("X-Robots-Tag")).toBe("noindex");
    const crossSite = await handle(get("/_backup/auth/code", { method: "POST", body: "", headers: { "Sec-Fetch-Site": "cross-site" } }), env, ctx, { origin: okOrigin });
    expect(crossSite.status).toBe(403);
    expect(crossSite.headers.get("X-Robots-Tag")).toBe("noindex");
  });
  it("a session for one site is no good on the other", async () => {
    const r = await handle(withCookie(dget, "/course/view.php?id=5", await sessionCookie("learn", [5])), env, ctx, { origin: okOrigin });
    expect(await r.text()).toContain('action="/_backup/auth/email"');
  });
  it("staff header reads urlmap.json in failover", async () => {
    const r = await handle(await asStaff("/_backup/urlmap.json"), env, ctx, { origin: okOrigin });
    expect(r.status).toBe(200);
    expect(r.headers.get("Cache-Control")).toBe("no-store");
    expect(JSON.parse(await r.text()).build_id).toBe("g1");
    // a student gets the copy's 404, signed out the sign-in page
    const student = await handle(withCookie(get, "/_backup/urlmap.json", await sessionCookie("learn", [1])), env, ctx, { origin: okOrigin });
    expect(student.status).toBe(404);
    expect(await student.text()).not.toContain("build_id");
    const anon = await handle(get("/_backup/urlmap.json"), env, ctx, { origin: okOrigin });
    expect(await anon.text()).toContain('action="/_backup/auth/email"');
  });
  it("staff see every degrees course, uncached", async () => {
    const r = await handle(new Request("https://degrees.saylor.org/course/view.php?id=6", { headers: { [STAFF_HEADER]: (await staffToken(env))! } }),
      env, ctx, { origin: okOrigin });
    expect(r.status).toBe(200);
    expect(r.headers.get("Cache-Control")).toBe("no-store");
    expect(await r.text()).toContain("<h1>D6</h1>");
  });
  it("the staff link sets the staff cookie in failover", async () => {
    const r = await handle(get(`/_backup/staff?token=${env.BYPASS_SECRET}`), env, ctx, { origin: okOrigin });
    expect(r.status).toBe(302);
    const cookie = r.headers.get("Set-Cookie")!.split(";")[0];
    expect(cookie).toMatch(/^bk_staff=/);
    const page = await handle(withCookie(get, "/_backup/urlmap.json", cookie), env, ctx, { origin: okOrigin });
    expect(page.status).toBe(200);
  });
  it("degrees with no roster shows unavailable on sign-in", async () => {
    const signedOut = await handle(dget("/course/view.php?id=5"), env, ctx, { origin: okOrigin });
    expect(await signedOut.text()).toContain('action="/_backup/auth/email"');
    const ip = `198.51.100.${Math.floor(Math.random() * 200) + 20}`;
    const post = dget("/_backup/auth/email", { method: "POST", body: "email=ana%40gmail.com&next=%2F",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "Sec-Fetch-Site": "same-origin", Origin: "https://degrees.saylor.org", "CF-Connecting-IP": ip } });
    const r = await handle(post, env, ctx, { origin: okOrigin });
    expect(r.status).toBe(503);
    expect(await r.text()).toContain("Sign-in is temporarily unavailable.");
  });
  it("sign-in posts are handled before the write 503", async () => {
    const ip = `198.51.100.${Math.floor(Math.random() * 200) + 20}`;
    const post = get("/_backup/auth/email", { method: "POST", body: "email=not-an-email&next=%2F",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "Sec-Fetch-Site": "same-origin", Origin: "https://learn.saylor.org", "CF-Connecting-IP": ip } });
    const r = await handle(post, env, ctx, { origin: okOrigin });
    expect(r.status).toBe(400);
    expect(await r.text()).toContain("Please enter a valid email address.");
    const out = await handle(get("/_backup/auth/signout"), env, ctx, { origin: okOrigin });
    expect(out.status).toBe(302);
    expect(out.headers.get("Set-Cookie")).toContain("__Host-backup_session=;");
  });
  it("the NSDC post is handled in failover, not 503'd", async () => {
    const r = await handle(get("/auth/nsdc/login.php", { method: "POST", body: "encrypt_data=",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "CF-Connecting-IP": `198.51.100.${Math.floor(Math.random() * 200) + 20}` } }),
      env, ctx, { origin: okOrigin });
    expect(r.status).not.toBe(503);
    expect(await r.text()).toContain("Please return to eSkill India");
  });
  it("nielit link shows sign-in", async () => {
    const r = await handle(get("/auth/nielit/login.php?u=1&t=2"), env, ctx, { origin: okOrigin });
    expect(r.status).toBe(200);
    expect(await r.text()).toContain('action="/_backup/auth/email"');
  });
  it("writes from a signed-in student are still a 503", async () => {
    const r = await handle(withCookie(get, "/mod/quiz/processattempt.php", await sessionCookie("learn", [1])), env, ctx, { origin: okOrigin });
    expect(r.status).toBe(404);   // a GET to a page the copy lacks: the copy's 404, not the write 503 the POST below gets
    const post = await handle(get("/mod/quiz/processattempt.php", { method: "POST", headers: { Cookie: await sessionCookie("learn", [1]) } }),
      env, ctx, { origin: okOrigin });
    expect(post.status).toBe(503);
  });
});

describe("failover: per-identity rate limits", () => {
  const T0 = 1_800_000_000;
  let id = "";
  const rl = () => `rl:learn:${id}`;
  beforeEach(async () => {
    resetKvCache();
    id = crypto.randomUUID().replace(/-/g, "");
    await env.STATE.put("learn:current", "g1");
    await env.STATE.put("learn:override", "force-static");
    await env.BACKUP.put("builds/learn/g1/urlmap.json", JSON.stringify(G_MAP));
    await env.BACKUP.put("builds/learn/g1/course/1.html", "<html><body><h1>C1</h1></body></html>", html);
    await env.BACKUP.put("files/bb22", "PNG", { httpMetadata: { contentType: "image/png" } });
    const stub = env.GUARD.get(env.GUARD.idFromName(rl()));
    await runInDurableObject(stub, async (inst: AuthGuard, state) => { await state.storage.deleteAll(); inst.now = () => T0 + 5; });
  });

  it("page limit 121st in 10 min is 429", async () => {
    for (let i = 0; i < 119; i++) expect((await guardCall<{ ok: boolean }>(env, rl(), "hit", { limits: PAGE_LIMITS })).ok).toBe(true);
    const cookie = await sessionCookie("learn", [1], id);
    const ok = await handle(withCookie(get, "/course/view.php?id=1", cookie, { "Sec-Fetch-Dest": "document" }), env, ctx, { origin: okOrigin });
    expect(ok.status).toBe(200);   // the 120th
    const no = await handle(withCookie(get, "/course/view.php?id=1", cookie, { "Sec-Fetch-Dest": "document" }), env, ctx, { origin: okOrigin });
    expect(no.status).toBe(429);
    expect(no.headers.get("Retry-After")).not.toBeNull();
    const body = await no.text();
    expect(body).toContain("You're opening pages very quickly. Please wait a few minutes and try again.");
    expect(body).not.toContain("sign-in tries");
    expect(no.headers.get("X-Robots-Tag")).toBe("noindex");
  });
  it("media limit separate from page limit", async () => {
    for (let i = 0; i < 120; i++) await guardCall(env, rl(), "hit", { limits: PAGE_LIMITS });
    const cookie = await sessionCookie("learn", [1], id);
    const page = await handle(withCookie(get, "/course/view.php?id=1", cookie), env, ctx, { origin: okOrigin });
    expect(page.status).toBe(429);
    const img = await handle(withCookie(get, "/pluginfile.php/500/mod_page/content/0/img.png", cookie, { "Sec-Fetch-Dest": "image" }), env, ctx, { origin: okOrigin });
    expect(img.status).toBe(200);
    for (let i = 0; i < 1499; i++) await guardCall(env, rl(), "hit", { limits: MEDIA_LIMITS });
    const last = await handle(withCookie(get, "/pluginfile.php/500/mod_page/content/0/img.png", cookie, { "Sec-Fetch-Dest": "image" }), env, ctx, { origin: okOrigin });
    expect(last.status).toBe(429);
  });
  // The guard's counters for this identity, by limit name.
  const counts = () => runInDurableObject(env.GUARD.get(env.GUARD.idFromName(rl())), async (_i, state) =>
    Object.fromEntries(state.storage.sql.exec<{ name: string; n: number }>("SELECT name, n FROM win").toArray().map((r) => [r.name, r.n])));
  it("embeds the copy can't resolve count as media, so an image-heavy page can't lock a student out", async () => {
    for (let i = 0; i < 120; i++) await guardCall(env, rl(), "hit", { limits: PAGE_LIMITS });
    const cookie = await sessionCookie("learn", [1], id);
    for (const p of ["/theme/image.php/boost/core/1/i/files", "/_backup/offline.html", "/pluginfile.php/999/mod_page/content/0/x.png"]) {
      const r = await handle(withCookie(get, p, cookie, { "Sec-Fetch-Dest": "image" }), env, ctx, { origin: okOrigin });
      expect(r.status, p).not.toBe(429);
    }
    expect(await counts()).toMatchObject({ "page-10m": 120, "media-10m": 3, "media-1d": 3 });
  });
  it("a course page asked for as an image is still charged as a page", async () => {
    const cookie = await sessionCookie("learn", [1], id);
    const r = await handle(withCookie(get, "/course/view.php?id=1", cookie, { "Sec-Fetch-Dest": "image" }), env, ctx, { origin: okOrigin });
    expect(r.status).toBe(200);
    expect(await counts()).toEqual({ "page-10m": 1, "page-1d": 1 });
  });
  it("a file counts by its stored type: a PDF claiming to be an image is a page, an image opened directly is media", async () => {
    await env.BACKUP.put("files/aa11", "PDF", { httpMetadata: { contentType: "application/pdf" } });
    const cookie = await sessionCookie("learn", [2], id);
    const pdf = await handle(withCookie(get, "/_backup/files/aa11/x.pdf", cookie, { "Sec-Fetch-Dest": "image" }), env, ctx, { origin: okOrigin });
    expect(await pdf.text()).toBe("PDF");
    expect(await counts()).toEqual({ "page-10m": 1, "page-1d": 1 });   // one guard call, as a page
    const img = await handle(withCookie(get, "/pluginfile.php/500/mod_page/content/0/img.png", cookie, { "Sec-Fetch-Dest": "document" }),
      env, ctx, { origin: okOrigin });
    expect(await img.text()).toBe("PNG");
    expect(await counts()).toEqual({ "page-10m": 1, "page-1d": 1, "media-10m": 1, "media-1d": 1 });
  });
  it("a file over the limit is refused with the slow-down page, not its contents", async () => {
    await env.BACKUP.put("files/aa11", "PDF", { httpMetadata: { contentType: "application/pdf" } });
    for (let i = 0; i < 120; i++) await guardCall(env, rl(), "hit", { limits: PAGE_LIMITS });
    const cookie = await sessionCookie("learn", [2], id);
    const r = await handle(withCookie(get, "/_backup/files/aa11/x.pdf", cookie, { "Sec-Fetch-Dest": "image" }), env, ctx, { origin: okOrigin });
    expect(r.status).toBe(429);
    expect(await r.text()).toContain("You're opening pages very quickly.");
    const head = await handle(get("/_backup/files/aa11/x.pdf", { method: "HEAD", headers: { Cookie: cookie } }), env, ctx, { origin: okOrigin });
    expect(head.status).toBe(429);
    expect(head.body).toBeNull();
    // the image allowance is untouched
    const img = await handle(withCookie(get, "/pluginfile.php/500/mod_page/content/0/img.png", cookie), env, ctx, { origin: okOrigin });
    expect(img.status).toBe(200);
  });
  it("the limits are the spec's numbers", () => {
    expect(PAGE_LIMITS.map((l) => [l.max, l.window])).toEqual([[120, 600], [2000, 86400]]);
    expect(MEDIA_LIMITS.map((l) => [l.max, l.window])).toEqual([[1500, 600], [20000, 86400]]);
  });
  it("staff skip the limits", async () => {
    for (let i = 0; i < 120; i++) await guardCall(env, rl(), "hit", { limits: PAGE_LIMITS });
    const cookie = await sessionCookie("learn", [1], id);
    const r = await handle(withCookie(get, "/course/view.php?id=1", cookie, { [STAFF_HEADER]: (await staffToken(env))! }), env, ctx, { origin: okOrigin });
    expect(r.status).toBe(200);
  });
  it("a guard that can't be reached fails open", async () => {
    const GUARD = { idFromName: () => ({}), get: () => ({ fetch: async () => new Response(null, { status: 500 }) }) } as unknown as DurableObjectNamespace;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const cookie = await sessionCookie("learn", [1], id);
    const r = await handle(withCookie(get, "/course/view.php?id=1", cookie), { ...env, GUARD }, ctx, { origin: okOrigin });
    expect(r.status).toBe(200);
    expect(errors.mock.calls.flat().join(" ")).not.toContain(id);
  });
});

describe("normal mode: sign-in is off and our credentials never reach Moodle", () => {
  const get = tget;   // the pass-through path, so the test hostname (see tget)
  it("normal mode POST /auth/nsdc/login.php goes to origin", async () => {
    const seen: Request[] = [];
    const r = await handle(get("/auth/nsdc/login.php", { method: "POST", body: "encrypt_data=x" }), env, ctx,
      { origin: async (q) => { seen.push(q); return new Response("moodle nsdc"); } });
    expect(await r.text()).toBe("moodle nsdc");
    expect(seen).toHaveLength(1);
  });
  it("the sign-in endpoints and the NIELIT link go to the origin", async () => {
    for (const p of ["/_backup/auth/signout", "/auth/nielit/login.php", "/_backup/auth/google"]) {
      const r = await handle(get(p), env, ctx, { origin: okOrigin });
      expect(await r.text(), p).toContain("moodle");
      expect(r.headers.get("Set-Cookie"), p).toBeNull();
    }
  });
  it("a session or staff cookie is ignored and stripped before the origin", async () => {
    const seen: Request[] = [];
    const cookie = `MoodleSession=abc; ${await sessionCookie("learn", [1])}; bk_staff=1.2; __Host-backup_oidc=o.s`;
    const r = await handle(get("/course/view.php?id=1", { headers: { Cookie: cookie, [STAFF_HEADER]: (await staffToken(env))! } }), env, ctx,
      { origin: async (q) => { seen.push(q); return okOrigin(); } });
    expect(await r.text()).toContain("moodle");
    expect(seen[0].headers.get("Cookie")).toBe("MoodleSession=abc");
    expect(seen[0].headers.get(STAFF_HEADER)).toBeNull();
  });
  it("the bypass path strips them too", async () => {
    await env.STATE.put("learn:override", "force-static");
    const bypass = (await issueBypassCookie(env, nowS())).split(";")[0];
    const seen: Request[] = [];
    await handle(get("/mod/quiz/processattempt.php", { method: "POST", body: "a=1",
      headers: { Cookie: `${bypass}; __Host-backup_session=p.s; MoodleSession=abc`, [STAFF_HEADER]: "x" } }), env, ctx,
      { origin: async (q) => { seen.push(q); return okOrigin(); } });
    expect(seen[0].headers.get("Cookie")).toBe(`${bypass}; MoodleSession=abc`);
    expect(seen[0].headers.get(STAFF_HEADER)).toBeNull();
    expect(await seen[0].text()).toBe("a=1");
  });
});

describe("the staff link never reaches Moodle", () => {
  // The token is BYPASS_SECRET itself: a forwarded /_backup/staff?token=... would hand it to Moodle's logs.
  const recorder = () => {
    const seen: Request[] = [];
    return { seen, origin: async (q: Request) => { seen.push(q); return okOrigin(); } };
  };
  const leaked = (seen: Request[]) => seen.some((q) => q.url.includes(env.BYPASS_SECRET) || q.url.includes("/_backup/staff"));
  it("normal mode answers it here: the staff cookie and a redirect home, or a 403", async () => {
    const o = recorder();
    const r = await handle(get(`/_backup/staff?token=${env.BYPASS_SECRET}`), env, ctx, { origin: o.origin });
    expect(r.status).toBe(302);
    expect(r.headers.get("Location")).toBe("/");
    expect(r.headers.get("Set-Cookie")).toMatch(/^bk_staff=/);
    expect(r.headers.get("Cache-Control")).toBe("no-store");
    const bad = await handle(get("/_backup/staff?token=nope"), env, ctx, { origin: o.origin });
    expect(bad.status).toBe(403);
    const post = await handle(get(`/_backup/staff?token=${env.BYPASS_SECRET}`, { method: "POST", body: "a=1" }), env, ctx, { origin: o.origin });
    expect(post.status).toBe(405);
    expect(o.seen).toHaveLength(0);
    expect(leaked(o.seen)).toBe(false);
  });
  it("a mangled link (trailing or repeated slashes) is still answered here, never forwarded", async () => {
    const o = recorder();
    for (const p of [`/_backup/staff/?token=${env.BYPASS_SECRET}`, `/_backup//staff?token=${env.BYPASS_SECRET}`,
                     `/_backup//bypass?token=${env.BYPASS_SECRET}`, `//_backup/bypass/?token=${env.BYPASS_SECRET}`]) {
      const r = await handle(get(p), env, ctx, { origin: o.origin });
      expect(r.status, p).toBe(302);
      expect(r.headers.get("Set-Cookie"), p).toMatch(p.includes("staff") ? /^bk_staff=/ : /^bk_bypass=/);
    }
    expect(o.seen).toHaveLength(0);
  });
  it("under a valid bypass in failover it is answered here too, never forwarded", async () => {
    await env.STATE.put("learn:override", "force-static");
    const bypass = (await issueBypassCookie(env, nowS())).split(";")[0];
    const o = recorder();
    for (const method of ["GET", "HEAD", "POST"]) {
      const r = await handle(get(`/_backup/staff?token=${env.BYPASS_SECRET}`, { method, headers: { Cookie: bypass } }), env, ctx, { origin: o.origin });
      expect(r.status, method).toBe(method === "POST" ? 405 : 302);
    }
    // the bypass still sends everything else on
    await handle(get("/course/view.php?id=1", { headers: { Cookie: bypass } }), env, ctx, { origin: o.origin });
    expect(o.seen).toHaveLength(1);
    expect(leaked(o.seen)).toBe(false);
  });
});

describe("slow-down wording", () => {
  it("sign-in keeps its own text; the message is a parameter", async () => {
    expect(await slowDownPage("learn", 600).text()).toContain("There have been too many sign-in tries. Please wait a few minutes and try again.");
    const custom = await slowDownPage("learn", 600, "Custom <reason>").text();
    expect(custom).toContain("Custom &lt;reason&gt;");
    expect(custom).not.toContain("sign-in tries");
  });
});

// The test hostname's own switch (Tom, 2026-11-05): KV `test:override` = "on" puts failover-test.saylor.org in failover whatever Learn's
// mode is, so the sign-in drill (runbook 5D) never has to move learn.saylor.org. Anything else, or no key, leaves the test hostname
// following Learn's effective mode as it always has.
describe("the test hostname's own switch (test:override)", () => {
  const spy = () => {
    let calls = 0;
    return { calls: () => calls, origin: async () => { calls++; return new Response("<html>moodle</html>", { headers: { "Content-Type": "text/html" } }); } };
  };
  const setTest = async (v: string | null) => { if (v === null) await env.STATE.delete("test:override"); else await env.STATE.put("test:override", v); resetKvCache(); };
  const tStaff = async (p: string, init: RequestInit = {}) =>
    tget(p, { ...init, headers: { ...(init.headers as Record<string, string> | undefined), [STAFF_HEADER]: (await staffToken(env))! } });
  beforeEach(async () => {
    await setTest(null);
    await env.BACKUP.put("builds/learn/b1/assets/site.css", "body{}", { httpMetadata: { contentType: "text/css" } });
  });
  afterEach(async () => { await setTest(null); });

  it("on, with Learn normal: the copy answers staff under the test notice, and Moodle's stand-in origin is never asked", async () => {
    await setTest("on");
    const o = spy();
    const r = await handle(await tStaff("/course/view.php?id=1"), env, ctx, { origin: o.origin });
    const html = await r.text();
    expect(r.headers.get("X-Backup-Copy")).toBe("1");
    expect(html).toContain("C1");
    expect(html).toContain(TEST_NOTICE);       // Learn is fine, so not the maintenance banner (Tom, 2026-11-05)
    expect(html).not.toContain(DEFAULT_BANNER);
    expect(html).not.toContain(BACK_NOTICE);   // it is failover, not a late visitor after a recovery
    expect(o.calls()).toBe(0);
  });
  it("on: a signed-out page view gets the sign-in gate, never the copy or Moodle", async () => {
    await setTest("on");
    const o = spy();
    const r = await handle(tget("/course/view.php?id=1"), env, ctx, { origin: o.origin });
    const body = await r.text();
    expect(r.status).toBe(200);
    expect(r.headers.get("X-Backup-Copy")).toBeNull();
    expect(body).toContain('action="/_backup/auth/email"');
    expect(body).not.toContain("<h1>C1</h1>");
    expect(o.calls()).toBe(0);
  });
  it("on: writes are blocked with the 503 JSON and Retry-After, and nothing is sent to the origin", async () => {
    await setTest("on");
    const o = spy();
    const post = await handle(tget("/lib/ajax/service.php", { method: "POST" }), env, ctx, { origin: o.origin });
    expect(post.status).toBe(503);
    expect(post.headers.get("Content-Type")).toContain("application/json");
    expect(post.headers.get("Retry-After")).toBe("300");
    const form = await handle(tget("/mod/quiz/processattempt.php", { method: "POST" }), env, ctx, { origin: o.origin });
    expect(form.status).toBe(503);
    expect(o.calls()).toBe(0);
  });
  it("off (no key): the test hostname passes through to its stand-in origin, as before", async () => {
    const o = spy();
    const r = await handle(tget("/course/view.php?id=1"), env, ctx, { origin: o.origin });
    expect(await r.text()).toContain("moodle");
    expect(r.headers.get("X-Backup-Copy")).toBeNull();
    expect(o.calls()).toBe(1);
  });
  it("only the exact value on counts: anything else is off", async () => {
    for (const v of ["ON", "On", "yes", "true", "1", "", "on ", "off", "force-static", "auto"]) {
      await setTest(v);
      const o = spy();
      const r = await handle(tget("/course/view.php?id=1"), env, ctx, { origin: o.origin });
      expect(await r.text(), JSON.stringify(v)).toContain("moodle");
      expect(o.calls(), JSON.stringify(v)).toBe(1);
    }
  });
  it("off, Learn in failover: the test hostname is still in failover, exactly as before", async () => {
    await env.STATE.put("learn:override", "force-static");
    resetKvCache();
    const o = spy();
    const r = await handle(await tStaff("/course/view.php?id=1"), env, ctx, { origin: o.origin });
    expect(r.headers.get("X-Backup-Copy")).toBe("1");
    expect(await r.text()).toContain(DEFAULT_BANNER);
    expect(o.calls()).toBe(0);
  });
  it("on, Learn forced to Moodle (force-origin): test:override wins on the test hostname, and the copy's assets come from the copy", async () => {
    await env.STATE.put("learn:override", "force-origin");
    await setTest("on");
    const o = spy();
    const page = await handle(await tStaff("/course/view.php?id=1"), env, ctx, { origin: o.origin });
    expect(page.headers.get("X-Backup-Copy")).toBe("1");
    const css = await handle(tget("/_backup/assets/site.css"), env, ctx, { origin: o.origin });
    expect(await css.text()).toBe("body{}");
    expect(o.calls()).toBe(0);
    await setTest("off");   // and with it off, force-origin is Moodle's again
    const asset = await handle(tget("/_backup/assets/site.css"), env, ctx, { origin: o.origin });
    expect(await asset.text()).toContain("moodle");
    expect(o.calls()).toBe(1);
  });
  it("on never moves Learn: learn.saylor.org in normal mode still gets the 'Moodle is back' answer, not the failover banner", async () => {
    await setTest("on");
    const o = spy();
    const r = await handle(get("/course/view.php?id=1"), env, ctx, { origin: o.origin });
    const body = await r.text();
    expect(body).toContain(BACK_NOTICE);
    expect(body).not.toContain(DEFAULT_BANNER);
    const asStaffLearn = await handle(await asStaff("/course/view.php?id=1"), env, ctx, { origin: o.origin });
    expect(await asStaffLearn.text()).toContain(BACK_NOTICE);
    expect(o.calls()).toBe(0);   // learn never passes anything on to Moodle
  });
  it("the key is read through the same 10-second cache as Learn's settings: a change shows once the window has passed", async () => {
    await setTest("on");
    const o = spy();
    expect((await handle(await tStaff("/course/view.php?id=1"), env, ctx, { origin: o.origin })).headers.get("X-Backup-Copy")).toBe("1");
    await env.STATE.delete("test:override");   // KV changed, this isolate's cached value has not expired
    expect((await handle(await tStaff("/course/view.php?id=1"), env, ctx, { origin: o.origin })).headers.get("X-Backup-Copy")).toBe("1");
    resetKvCache();                             // the window passes
    const r = await handle(await tStaff("/course/view.php?id=1"), env, ctx, { origin: o.origin });
    expect(r.headers.get("X-Backup-Copy")).toBeNull();
    expect(await r.text()).toContain("moodle");
  });
  it("the key is read only for the test hostname: a request for learn never reads it", async () => {
    const reads: string[] = [];
    const spyKv = { get: (k: string) => { reads.push(k); return env.STATE.get(k); } } as unknown as KVNamespace;
    const o = spy();
    await handle(get("/course/view.php?id=1"), { ...env, STATE: spyKv } as typeof env, ctx, { origin: o.origin });
    expect(reads).not.toContain("test:override");
    await handle(tget("/course/view.php?id=1"), { ...env, STATE: spyKv } as typeof env, ctx, { origin: o.origin });
    expect(reads).toContain("test:override");
  });
});

// When the Worker itself fails, learn and degrees never send the request on to Moodle (the DNS swap: Moodle would see Cloudflare's
// addresses, and in failover there is nothing good to forward to). They get the plain 503 with Retry-After, saying "Moodle is back"
// when the site is in normal mode. Only the test hostname, a standing route in front of a stand-in origin, still fails open.
describe("index.ts when the Worker fails", () => {
  const brokenKv = { get: async () => { throw new Error("kv down"); } } as unknown as KVNamespace;   // makes handle() throw
  const dirty = { Cookie: "MoodleSession=abc; __Host-backup_session=p.s; bk_staff=1.2; __Host-backup_oidc=o.s", [STAFF_HEADER]: "t", [PROBE_HEADER]: "p", "X-Other": "1" };
  const noFetch = () => vi.spyOn(globalThis, "fetch").mockImplementation(async () => { throw new Error("fetch must not be called"); });
  beforeEach(() => { resetKvCache(); vi.spyOn(console, "error").mockImplementation(() => {}); });

  it("the test hostname still fails open, stripping our cookies and headers before sending the request on", async () => {
    const seen: Request[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
      seen.push(input as Request);
      return new Response("moodle");
    });
    const r = await worker.fetch(tget("/course/view.php?id=1", { headers: dirty }), { ...env, STATE: brokenKv } as typeof env, ctx);
    expect(await r.text()).toBe("moodle");
    expect(seen).toHaveLength(1);
    expect(seen[0].headers.get("Cookie")).toBe("MoodleSession=abc");
    expect(seen[0].headers.get(STAFF_HEADER)).toBeNull();
    expect(seen[0].headers.get(PROBE_HEADER)).toBeNull();
    expect(seen[0].headers.get("X-Other")).toBe("1");
  });
  it("learn and degrees get the plain 503 and nothing is sent on, whatever the request", async () => {
    const f = noFetch();
    for (const make of [get, dget]) {
      for (const [path, init, json] of [["/course/view.php?id=1", { headers: dirty }, false], ["/mod/quiz/processattempt.php", { method: "POST", body: "a=1" }, false],
          ["/lib/ajax/service.php", { method: "POST", body: "[]" }, true]] as const) {
        const r = await worker.fetch(make(path, init), { ...env, STATE: brokenKv } as typeof env, ctx);
        const host = new URL(make(path).url).hostname;
        expect(r.status, `${host} ${path}`).toBe(503);
        expect(r.headers.get("Retry-After")).toBe("300");
        expect(r.headers.get("X-Robots-Tag")).toBe("noindex");
        expect(r.headers.get("Content-Type")).toContain(json ? "application/json" : "text/html");
        expect(r.headers.get("X-Backup-Copy")).toBeNull();
        expect(await r.text()).toContain(json ? "temporarily_unavailable" : "temporarily unavailable");
      }
    }
    expect(f).not.toHaveBeenCalled();
  });
  it("a host that isn't one of ours still gets the plain 404", async () => {
    const f = noFetch();
    const r = await worker.fetch(new Request("https://moodle-static-backup.example.workers.dev/x"), { ...env, STATE: brokenKv } as typeof env, ctx);
    expect(r.status).toBe(404);
    expect(f).not.toHaveBeenCalled();
  });
  it("failSafe: the plain 503 when the state can't be read, the Moodle is back wording when the site is in normal mode, the plain one in failover", async () => {
    expect(await (await failSafe(get("/x"), { ...env, STATE: brokenKv } as typeof env)).text()).toContain("temporarily unavailable");
    const normal = await failSafe(get("/x"), env);
    expect(normal.status).toBe(503);
    expect(await normal.text()).toContain(BACK_NOTICE);
    await env.STATE.put("learn:override", "force-static");
    resetKvCache();
    expect(await (await failSafe(get("/x"), env)).text()).toContain("temporarily unavailable");
    const json = await failSafe(get("/webservice/rest/server.php", { method: "POST" }), env);
    expect(json.headers.get("Content-Type")).toContain("application/json");
  });

  it("the gate throwing (the copy's index can't be read) lands on the 503, in failover and in normal mode, and nothing is sent on", async () => {
    const f = noFetch();
    const bad = { get: async (k: string) => { if (k.endsWith("/index.html")) throw new Error("r2 down"); return env.BACKUP.get(k); } } as unknown as R2Bucket;
    const broken = { ...env, BACKUP: bad } as typeof env;
    const cookie = await sessionCookie("learn", [1]);
    await env.BACKUP.put("builds/learn/b1/index.html", "<html><body>catalog</body></html>", html);
    const inFailover = await (async () => { await env.STATE.put("learn:override", "force-static"); resetKvCache(); return worker.fetch(withCookie(get, "/", cookie), broken, ctx); })();
    expect(inFailover.status).toBe(503);
    expect(await inFailover.text()).toContain("temporarily unavailable");
    await env.STATE.delete("learn:override");
    resetKvCache();
    const inNormal = await worker.fetch(withCookie(get, "/", cookie), broken, ctx);
    expect(inNormal.status).toBe(503);
    expect(await inNormal.text()).toContain(BACK_NOTICE);
    expect(f).not.toHaveBeenCalled();   // worker.fetch sends nothing on: fetch is the only way it could reach Moodle
  });
  it("sign-in throwing before its own handling (a setting that can't be read) lands on the 503 too", async () => {
    const f = noFetch();
    const broken = new Proxy({ ...env }, { get: (t, k) => { if (k === "ROSTER_PEPPER") throw new Error("boom"); return (t as Record<string | symbol, unknown>)[k]; } }) as typeof env;
    await env.STATE.put("learn:override", "force-static");
    resetKvCache();
    const r = await worker.fetch(get("/_backup/auth/email", { method: "POST", headers: { Origin: "https://learn.saylor.org", "Content-Type": "application/x-www-form-urlencoded" }, body: "email=a%40b.example" }), broken, ctx);
    expect(r.status).toBe(503);
    expect(await r.text()).toContain("temporarily unavailable");
    expect(f).not.toHaveBeenCalled();
  });
});
