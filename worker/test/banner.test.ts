import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_BANNER, decorateOriginDrill, decorateStatic, escapeHtml } from "../src/banner";
import { hasValidBypass, issueBypassCookie, timingSafeEqual } from "../src/bypass";
import { resetKvCache } from "../src/kvcache";
import { handle } from "../src/route";

const html = () => new Response("<html><body><h1>x</h1></body></html>", { headers: { "Content-Type": "text/html" } });
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const NOW = Date.parse("2026-10-23T12:00Z") / 1000;
const DRILL = { warn_from: 100, switch_at: 7300, switch_until: 7600 };

// isolatedStorage is off (vitest.config.ts), so KV persists across tests and files: reset every key used here, and
// leave none behind for the files that run after this one.
const KEYS = ["banner", "status_note", "override", "current", "drill", "state"];
// KV reads are cached for 10 s in the isolate (src/kvcache.ts): every test, and every KV change mid-test, starts fresh.
const reset = () => { resetKvCache(); return Promise.all(KEYS.map((k) => env.STATE.delete(`learn:${k}`))); };
beforeEach(reset);
afterEach(reset);

describe("banners", () => {
  it("default banner, no staleness line when fresh", async () => {
    const t = await (await decorateStatic(html(), env, "learn", "2026-10-23T06:00", NOW)).text();
    expect(DEFAULT_BANNER).toBe("The main Saylor University site is undergoing maintenance. You can keep using this site to study, but exams and progress won't be saved.");
    expect(t).toContain("The main Saylor University site is undergoing maintenance.");
    expect(t).toContain(escapeHtml(DEFAULT_BANNER));
    expect(t).not.toContain("Content as of");
  });
  it("staleness after 48 hours and status note", async () => {
    await env.STATE.put("learn:status_note", "The host expects a fix by 10am EDT.");
    const t = await (await decorateStatic(html(), env, "learn", "2026-10-20T06:00", NOW)).text();
    expect(t).toContain("Content as of October 20, 2026.");
    expect(t).toContain("The host expects a fix by 10am EDT.");
  });
  it("the staleness line is strictly over 48 hours, and reads the build's real timestamp shape", async () => {
    // exactly 48 hours old: not stale yet
    const edge = await (await decorateStatic(html(), env, "learn", "2026-10-21T12:00", NOW)).text();
    expect(edge).not.toContain("Content as of");
    // what build/backupsite/main.py writes (isoformat with a UTC offset), one minute past 48 hours
    const real = await (await decorateStatic(html(), env, "learn", "2026-10-21T11:59+00:00", NOW)).text();
    expect(real).toContain("Content as of October 21, 2026.");
  });
  it("a missing, non-string or unparseable built_at skips the staleness line instead of throwing", async () => {
    await env.STATE.put("learn:status_note", "Still here.");
    for (const bad of [undefined, null, 20261020, {}, "", "not a date", "2026-13-45T99:99"]) {
      const t = await (await decorateStatic(html(), env, "learn", bad, NOW)).text();
      expect(t).toContain(DEFAULT_BANNER);
      expect(t).toContain("Still here.");
      expect(t).not.toContain("Content as of");
    }
  });
  it("the date is shown in Eastern time, not UTC", async () => {
    // 02:00 UTC on the 21st is still the evening of the 20th in New York
    const t = await (await decorateStatic(html(), env, "learn", "2026-10-21T02:00", NOW + 24 * 3600)).text();
    expect(t).toContain("Content as of October 20, 2026.");
  });
  it("a custom banner replaces the default, and banner and status note are escaped", async () => {
    await env.STATE.put("learn:banner", "Back <soon> & \"safe\"");
    await env.STATE.put("learn:status_note", "<script>alert(1)</script>");
    const t = await (await decorateStatic(html(), env, "learn", "2026-10-23T06:00", NOW)).text();
    expect(t).toContain("Back &lt;soon&gt; &amp; &quot;safe&quot;");
    expect(t).not.toContain(DEFAULT_BANNER);
    expect(t).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(t).not.toContain("<script>");
    expect(t).toContain('<div class="bk-note">');
  });
  it("no status note block when none is set", async () => {
    const t = await (await decorateStatic(html(), env, "learn", "2026-10-23T06:00", NOW)).text();
    expect(t).not.toContain("bk-note");
  });
  it("drill warning on origin pages only inside the warning window", async () => {
    const drill = { warn_from: 100, switch_at: 7300, switch_until: 7600 };
    expect(await (await decorateOriginDrill(html(), drill, 200)).text()).toContain("Scheduled maintenance test");
    expect(await (await decorateOriginDrill(html(), drill, 50)).text()).not.toContain("Scheduled maintenance test");
  });
  it("drill warning window is warn_from inclusive, switch_at exclusive, and names the time in EDT", async () => {
    const drill = { warn_from: NOW, switch_at: NOW + 7200, switch_until: NOW + 7500 };   // switch at 14:00Z = 10:00 AM EDT
    const at = await (await decorateOriginDrill(html(), drill, NOW)).text();
    expect(at).toContain("Scheduled maintenance test starts at 10:00 AM EDT. The site will switch to a backup copy for about 5 minutes.");
    expect(await (await decorateOriginDrill(html(), drill, NOW + 7199)).text()).toContain("Scheduled maintenance test");
    expect(await (await decorateOriginDrill(html(), drill, NOW + 7200)).text()).not.toContain("Scheduled maintenance test");
    expect(await (await decorateOriginDrill(html(), null, NOW)).text()).not.toContain("Scheduled maintenance test");
    expect(at).not.toContain("EDT EDT");   // the zone name is printed once
  });
  it("drill warning states the drill's real length, with a singular minute", async () => {
    const at = (secs: number) => ({ warn_from: NOW, switch_at: NOW + 7200, switch_until: NOW + 7200 + secs });
    const text = async (secs: number) => (await decorateOriginDrill(html(), at(secs), NOW)).text();
    expect(await text(600)).toContain("for about 10 minutes.");
    expect(await text(900)).toContain("for about 15 minutes.");
    expect(await text(60)).toContain("for about 1 minute.");
    expect(await text(60)).not.toContain("1 minutes");
    expect(await text(90)).toContain("for about 2 minutes.");   // rounded to the nearest minute
    expect(await text(0)).toContain("for about 1 minute.");     // a malformed window never says "0 minutes"
  });
  it("drill warning names the zone that applies on that date: EST in winter, EDT in summer", async () => {
    const winterSwitch = Date.parse("2027-01-15T15:00Z") / 1000;   // 10:00 AM in New York, standard time
    const winter = { warn_from: winterSwitch - 7200, switch_at: winterSwitch, switch_until: winterSwitch + 300 };
    const w = await (await decorateOriginDrill(html(), winter, winterSwitch - 60)).text();
    expect(w).toContain("Scheduled maintenance test starts at 10:00 AM EST. The site will switch");
    expect(w).not.toContain("EDT");
    const summerSwitch = Date.parse("2027-07-15T14:00Z") / 1000;   // 10:00 AM in New York, daylight time
    const summer = { warn_from: summerSwitch - 7200, switch_at: summerSwitch, switch_until: summerSwitch + 300 };
    const sm = await (await decorateOriginDrill(html(), summer, summerSwitch - 60)).text();
    expect(sm).toContain("Scheduled maintenance test starts at 10:00 AM EDT. The site will switch");
    expect(sm).not.toContain("EST");
  });
  it("the drill warning flows with the page: it never covers a fixed navbar", async () => {
    const t = await (await decorateOriginDrill(html(), DRILL, 200)).text();
    expect(t).toContain("position:relative");
    expect(t).not.toContain("sticky");
    expect(t).not.toContain("z-index");
  });
  it("drill warning leaves non-HTML responses untouched", async () => {
    const json = new Response('{"a":1}', { headers: { "Content-Type": "application/json" } });
    expect(await decorateOriginDrill(json, DRILL, 200)).toBe(json);
  });
});

describe("drill warning in routing", () => {
  const page = async () => new Response("<html><body><h1>real moodle</h1></body></html>", { headers: { "Content-Type": "text/html" } });
  // The warning bar goes on origin pages the Worker passes on, which since the DNS swap is the test hostname only: Moodle's own
  // visitors on learn and degrees are DNS-only and never come through the Worker (runbook 4.7).
  const get = (p: string) => new Request("https://failover-test.saylor.org" + p);

  it("normal mode: an origin page inside the warning window carries the warning", async () => {
    await env.STATE.put("learn:drill", JSON.stringify(DRILL));
    const r = await handle(get("/my/"), env, ctx, { origin: page, now: () => 200 });
    const t = await r.text();
    expect(t).toContain("real moodle");
    expect(t).toContain("Scheduled maintenance test");
  });
  it("normal mode: no warning before the window, and none on a non-page request", async () => {
    await env.STATE.put("learn:drill", JSON.stringify(DRILL));
    const early = await (await handle(get("/my/"), env, ctx, { origin: page, now: () => 50 })).text();
    expect(early).not.toContain("Scheduled maintenance test");
    const asset = await (await handle(get("/pluginfile.php/1/x.html"), env, ctx, { origin: page, now: () => 200 })).text();
    expect(asset).not.toContain("Scheduled maintenance test");
  });
  it("normal mode: non-HTML origin pages are untouched", async () => {
    await env.STATE.put("learn:drill", JSON.stringify(DRILL));
    const json = async () => new Response('{"ok":true}', { headers: { "Content-Type": "application/json" } });
    const r = await handle(get("/my/"), env, ctx, { origin: json, now: () => 200 });
    expect(await r.text()).toBe('{"ok":true}');
  });
  // Phase 2 (spec 8.1): no per-request copy any more, so a failed view in the warning window is Moodle's own answer.
  it("a failed page view (origin 5xx) gets Moodle's answer, neither the copy nor the drill warning", async () => {
    await env.STATE.put("learn:drill", JSON.stringify(DRILL));
    await env.STATE.put("learn:current", "b1");
    await env.BACKUP.put("builds/learn/b1/urlmap.json", JSON.stringify({ site: "learn", build_id: "b1", built_at: "2026-10-23T06:00",
      courses: { "1": "course/1.html" }, shortnames: {}, cms: {}, pluginfiles: {} }));
    await env.BACKUP.put("builds/learn/b1/course/1.html", "<html><body><h1>C1</h1></body></html>",
      { httpMetadata: { contentType: "text/html; charset=utf-8" } });
    const dead = async () => new Response("<html><body>boom</body></html>", { status: 502, headers: { "Content-Type": "text/html" } });
    const r = await handle(get("/course/view.php?id=1"), env, ctx, { origin: dead, now: () => 200 });
    const t = await r.text();
    expect(r.status).toBe(502);
    expect(r.headers.get("X-Backup-Copy")).toBeNull();
    expect(t).not.toContain(DEFAULT_BANNER);
    expect(t).not.toContain("Scheduled maintenance test");
  });
  it("an origin 5xx with no copy comes back as-is, without the warning", async () => {
    await env.STATE.put("learn:drill", JSON.stringify(DRILL));
    const dead = async () => new Response("<html><body>boom</body></html>", { status: 502, headers: { "Content-Type": "text/html" } });
    const r = await handle(get("/course/view.php?id=1"), env, ctx, { origin: dead, now: () => 200 });
    expect(r.status).toBe(502);
    expect(await r.text()).not.toContain("Scheduled maintenance test");
  });
  it("HEAD in the warning window still answers", async () => {
    await env.STATE.put("learn:drill", JSON.stringify(DRILL));
    const r = await handle(new Request("https://failover-test.saylor.org/my/", { method: "HEAD" }), env, ctx,
      { origin: async () => new Response(null, { headers: { "Content-Type": "text/html" } }), now: () => 200 });
    expect(r.status).toBe(200);
    expect(await r.text()).toBe("");
  });
});

describe("timingSafeEqual", () => {
  it("is true only for identical strings", () => {
    expect(timingSafeEqual("abc123", "abc123")).toBe(true);
    expect(timingSafeEqual("", "")).toBe(true);
    for (const [a, b] of [["abc123", "abc124"], ["abc123", "Abc123"], ["abc123", "abc12"], ["abc12", "abc123"], ["", "a"]])
      expect(timingSafeEqual(a, b)).toBe(false);
  });
});

describe("bypass", () => {
  const origin = async () => new Response("<html>real moodle</html>", { headers: { "Content-Type": "text/html" } });
  const bypassReq = (token?: string) => new Request("https://learn.saylor.org/_backup/bypass" + (token === undefined ? "" : `?token=${token}`));
  const cookieOf = (r: Response) => r.headers.get("Set-Cookie")!.split(";")[0];

  it("valid token sets a cookie that reaches origin during failover; bad token doesn't", async () => {
    await env.STATE.put("learn:override", "force-static");
    await env.STATE.put("learn:current", "b1");
    const bad = await handle(new Request("https://learn.saylor.org/_backup/bypass?token=nope"), env, ctx, { origin });
    expect(bad.status).toBe(403);
    const ok = await handle(new Request("https://learn.saylor.org/_backup/bypass?token=test-secret"), env, ctx, { origin });
    const cookie = ok.headers.get("Set-Cookie")!.split(";")[0];
    const r = await handle(new Request("https://learn.saylor.org/my/", { headers: { Cookie: cookie } }), env, ctx, { origin });
    expect(await r.text()).toContain("real moodle");
  });
  it("the token route redirects home with a Secure, HttpOnly, 8-hour cookie, and works whatever the mode", async () => {
    await env.STATE.put("learn:override", "force-static");   // no current build either: the route must not need one
    const ok = await handle(bypassReq("test-secret"), env, ctx, { origin, now: () => 1000 });
    expect(ok.status).toBe(302);
    expect(ok.headers.get("Location")).toBe("/");
    const c = ok.headers.get("Set-Cookie")!;
    expect(c).toMatch(/^bk_bypass=29800\.[A-Za-z0-9]+;/);   // 1000 + 8 hours
    for (const a of ["Path=/", "Secure", "HttpOnly", "SameSite=Lax", "Max-Age=28800"]) expect(c).toContain(a);
  });
  it("both bypass responses are never cached and never leak the token URL as a referrer", async () => {
    const ok = await handle(bypassReq("test-secret"), env, ctx, { origin });
    const refused = await handle(bypassReq("nope"), env, ctx, { origin });
    const noSecret = await handle(bypassReq("test-secret"), { ...env, BYPASS_SECRET: "" }, ctx, { origin });
    expect([ok.status, refused.status, noSecret.status]).toEqual([302, 403, 403]);
    for (const r of [ok, refused, noSecret]) {
      expect(r.headers.get("Cache-Control")).toBe("no-store");
      expect(r.headers.get("Referrer-Policy")).toBe("no-referrer");
    }
  });
  it("a missing or empty token is refused, and no cookie is set", async () => {
    for (const t of [undefined, "", "test-secre", "test-secret2"]) {
      const r = await handle(bypassReq(t), env, ctx, { origin });
      expect(r.status).toBe(403);
      expect(r.headers.get("Set-Cookie")).toBeNull();
    }
  });
  it("without the cookie, failover still serves the copy, not the origin", async () => {
    await env.STATE.put("learn:override", "force-static");
    const r = await handle(new Request("https://learn.saylor.org/my/"), env, ctx, { origin });
    expect(r.status).toBe(503);   // no current build here, so the plain maintenance page
    expect(await r.text()).not.toContain("real moodle");
  });
  it("the cookie also lets POSTs and assets through to the origin in failover", async () => {
    await env.STATE.put("learn:override", "force-static");
    const cookie = cookieOf(await handle(bypassReq("test-secret"), env, ctx, { origin }));
    const post = await handle(new Request("https://learn.saylor.org/login/index.php", { method: "POST", headers: { Cookie: cookie } }), env, ctx, { origin });
    expect(await post.text()).toContain("real moodle");
    const asset = await handle(new Request("https://learn.saylor.org/theme/x.css", { headers: { Cookie: cookie } }), env, ctx, { origin });
    expect(await asset.text()).toContain("real moodle");
  });
  it("a tampered, foreign-signed, expired or malformed cookie is not honored", async () => {
    await env.STATE.put("learn:override", "force-static");
    const good = cookieOf(await handle(bypassReq("test-secret"), env, ctx, { origin, now: () => 1000 }));   // exp 29800
    const [name, value] = good.split("=");
    const [exp, sig] = value.split(".");
    const forged = [
      `${name}=${exp}.${sig.slice(0, -1)}${sig.endsWith("A") ? "B" : "A"}`,   // same length, last character different
      `${name}=${Number(exp) + 99999}.${sig}`,          // signature doesn't cover the new expiry
      `${name}=${exp}.${sig}x`,                        // signature changed
      `${name}=${exp}.`,                               // no signature
      `${name}=${exp}`,                                // no dot
      `${name}=.${sig}`,                               // no expiry
      "bk_bypass=garbage",
    ];
    for (const c of forged) {
      const r = await handle(new Request("https://learn.saylor.org/my/", { headers: { Cookie: c } }), env, ctx, { origin, now: () => 2000 });
      expect(r.status).toBe(503);
    }
    // the genuine cookie works until it expires, then stops
    const live = await handle(new Request("https://learn.saylor.org/my/", { headers: { Cookie: good } }), env, ctx, { origin, now: () => 29800 });
    expect(await live.text()).toContain("real moodle");
    const expired = await handle(new Request("https://learn.saylor.org/my/", { headers: { Cookie: good } }), env, ctx, { origin, now: () => 29801 });
    expect(expired.status).toBe(503);
  });
  it("a cookie signed with another secret is not honored", async () => {
    await env.STATE.put("learn:override", "force-static");
    const other = await issueBypassCookie({ ...env, BYPASS_SECRET: "someone-elses-secret" }, 1000);
    const r = await handle(new Request("https://learn.saylor.org/my/", { headers: { Cookie: other.split(";")[0] } }), env, ctx, { origin, now: () => 2000 });
    expect(r.status).toBe(503);
  });
  it("with no secret configured, nothing is honored (a cookie signed with the string 'undefined' or an empty key is refused)", async () => {
    await env.STATE.put("learn:override", "force-static");
    for (const secret of [undefined, ""]) {
      const bare = { ...env, BYPASS_SECRET: secret as unknown as string };
      for (const signedWith of ["undefined", "", "x"]) {
        const forged = signedWith ? (await issueBypassCookie({ ...env, BYPASS_SECRET: signedWith }, 1000)).split(";")[0] : "bk_bypass=29800.abc";
        const req = new Request("https://learn.saylor.org/my/", { headers: { Cookie: forged } });
        expect(await hasValidBypass(req, bare, 2000)).toBe(false);
      }
      for (const t of ["undefined", "", "null"]) {
        const r = await handle(bypassReq(t), bare, ctx, { origin });
        expect(r.status).toBe(403);
        expect(r.headers.get("Set-Cookie")).toBeNull();
      }
    }
  });
  it("the cookie is found among other cookies", async () => {
    await env.STATE.put("learn:override", "force-static");
    const cookie = cookieOf(await handle(bypassReq("test-secret"), env, ctx, { origin }));
    const r = await handle(new Request("https://learn.saylor.org/my/", { headers: { Cookie: `MoodleSession=abc; ${cookie}; other=1` } }), env, ctx, { origin });
    expect(await r.text()).toContain("real moodle");
  });
  it("a host that isn't one of ours gets no bypass route", async () => {
    let called = false;
    const spy = async () => { called = true; return new Response("origin"); };
    const r = await handle(new Request("https://example.com/_backup/bypass?token=test-secret"), env, ctx, { origin: spy });
    expect(called).toBe(false);   // a host that isn't one of ours gets a 404, not the origin
    expect(r.status).toBe(404);
    expect(r.headers.get("Set-Cookie")).toBeNull();
  });
});
