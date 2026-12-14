import { authRoutes, gate, stripCredentials } from "./access";
import { effectiveMode, initialState, TEST_OVERRIDE_KEY, testForced } from "./state";
import { noteStrayTraffic } from "./dns";
import { isPreviewHost, isTestHost, originForHost, siteForHost } from "./sites";
import { loadUrlMap, resolve, type Target } from "./urlmap";
import { serveStatic } from "./serve";
import { BACK_NOTICE, decorateOriginDrill, decorateStatic, type Notice, withBackNotice, withMaintBanner } from "./banner";
import { hasValidBypass, isOriginProbe, issueBypassCookie, linkPath, timingSafeEqual } from "./bypass";
import { cachedGet } from "./kvcache";
import { decoratePreview, handlePreviewLink, previewCookieSite, previewLanding, previewViewer, shareRefused } from "./preview";
import { shareCookieSiteUnchecked, shareCookieToken, shareTarget } from "./share";
import { handleStaffLink } from "./staff";
import { handleStatus, isStatusPath, notFound } from "./status";
import type { Drill, Env, Override, Site, SiteState, UrlMap } from "./types";

// The app and web-service paths: in failover they get the plain 503 as JSON.
const WRITE_PREFIXES = ["/lib/ajax/", "/webservice/", "/login/token.php", "/admin/tool/mobile/"];
// LTI launches (Learn as the tool, or Learn launching a tool) come from another system's frame, and nobody there can sign in on the
// backup, so they get the same plain 503 as a write (HTML, since it is shown in a browser) instead of the sign-in page. Only the
// launch, auth, token, service and key endpoints: an LTI activity's own page (/mod/lti/view.php) is a course page like any other, and
// keeps the copy's offline placeholder. All of /enrol/lti/ is endpoints.
const LTI_PREFIXES = ["/enrol/lti/", "/mod/lti/launch.php", "/mod/lti/launch_deeplink.php", "/mod/lti/auth.php", "/mod/lti/token.php",
  "/mod/lti/certs.php", "/mod/lti/openid-configuration.php", "/mod/lti/service.php", "/mod/lti/services.php"];
const ASSET_PREFIXES = ["/theme/", "/lib/javascript.php", "/lib/requirejs.php", "/pluginfile.php", "/_backup/"];
// The copy's own stylesheet and logo. They never exist on the origin, so they are answered from the copy in every mode
// but force-origin. The copy's files (/_backup/files/) and urlmap.json are failover-only, behind the gate (access.ts).
const COPY_ONLY_PREFIXES = ["/_backup/assets/"];

export function classify(req: Request): "page" | "asset" | "write" {
  const p = new URL(req.url).pathname;
  if (!["GET", "HEAD"].includes(req.method) || WRITE_PREFIXES.some((x) => p.startsWith(x)) || LTI_PREFIXES.some((x) => p.startsWith(x))) return "write";
  if (ASSET_PREFIXES.some((x) => p.startsWith(x))) return "asset";
  return "page";
}

const MAINT = `<!doctype html><meta charset="utf-8"><title>Temporarily unavailable</title>
<p>This Saylor site is temporarily unavailable for maintenance. Please try again soon.</p>`;

// The same page when a request reaches the Worker in normal mode (`back`, see handle): the site is fine, this browser is late.
const BACK_MAINT = `<!doctype html><meta charset="utf-8"><title>Moodle is back</title>
<p>${BACK_NOTICE}</p>`;

// Every maintenance answer carries Retry-After. The JSON form is for AJAX, web-service and mobile-app callers.
function maint(status: number, json = false, back = false): Response {
  return new Response(json
    ? JSON.stringify({ error: "temporarily_unavailable", message: back ? BACK_NOTICE : "The full site is temporarily unavailable." })
    : back ? BACK_MAINT : MAINT, { status, headers: { "Content-Type": json ? "application/json" : "text/html; charset=utf-8", "Retry-After": "300", "X-Robots-Tag": "noindex" } });
}

async function readState(env: Env, site: Site) {
  const [st, ov, dr, cur] = await Promise.all(
    ["state", "override", "drill", "current"].map((k) => cachedGet(env.STATE, `${site}:${k}`)));
  return { state: (st ? JSON.parse(st) : initialState(0)) as SiteState, override: (ov ?? "auto") as Override,
           drill: (dr ? JSON.parse(dr) : null) as Drill | null, current: cur };
}

// Test hostnames route to a stand-in origin; every real host is already its own origin.
function originFor(req: Request): Request {
  const u = new URL(req.url), o = originForHost(u.hostname);
  if (!o) return req;
  return new Request(o + u.pathname + u.search, req);
}

type Origin = (r: Request) => Promise<Response>;

export async function handle(req: Request, env: Env, ctx: ExecutionContext,
    deps: { origin?: Origin; passthrough?: (r: Request) => Promise<Response>; now?: () => number } = {}): Promise<Response> {
  // Every request sent on to Moodle loses our staff header and our sign-in, OIDC and staff cookies first.
  const origin: Origin = (r) => (deps.origin ?? ((x: Request) => fetch(originFor(x))))(stripCredentials(r));
  const now = (deps.now ?? (() => Math.floor(Date.now() / 1000)))();
  const url = new URL(req.url), site = siteForHost(url.hostname);
  // The public status endpoint (status.ts) comes first of all: on every host, in every mode, before the probe, the bypass and
  // any state read. It never reaches an origin.
  if (isStatusPath(url.pathname)) return handleStatus(req, env, now);
  // The staff preview host (preview.ts) has no origin and no switching: it is answered here, whole, before any site lookup.
  if (isPreviewHost(url.hostname)) return handlePreviewHost(req, env, ctx, now, url);
  // A host that isn't one of ours is in practice the workers.dev address (wrangler.toml workers_dev). Its only origin would be
  // this Worker itself, so every other path is a plain 404 and nothing is fetched.
  if (!site) return notFound();
  // The Worker's own minute probe (health.ts) goes straight to the hostname's real origin in every mode: no copy, no
  // stand-in origin, no failure counting. The token can reach Moodle (before launch the hostname isn't routed here),
  // so all it ever buys is this: a fresh GET of the bare login page, with none of the caller's method, path, query,
  // headers, cookies or body. A thrown fetch is a 504, which the loopcheck reads as "reached the origin".
  if ((req.method === "GET" || req.method === "HEAD") && url.pathname === "/login/index.php" && (await isOriginProbe(req, env))) {
    const r = new Request(`https://${url.hostname}/login/index.php`, { headers: { "User-Agent": "Saylor-backup-probe/1.0" } });
    try { return await (deps.passthrough ?? fetch)(r); }
    catch (e) { return new Response(`origin unreachable: ${e instanceof Error ? e.name : typeof e}`, { status: 504 }); }
  }
  // The admin bypass link is handled before any state is read, so it works in every mode (even with no copy built).
  if (linkPath(url.pathname) === "/_backup/bypass" && req.method === "GET") {
    // Never cached, and the token URL is never sent on as a Referer.
    const headers = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };
    const token = url.searchParams.get("token");
    if (!env.BYPASS_SECRET || token === null || !timingSafeEqual(token, env.BYPASS_SECRET)) return new Response("Forbidden", { status: 403, headers });
    return new Response(null, { status: 302, headers: { ...headers, Location: "/", "Set-Cookie": await issueBypassCookie(env, now) } });
  }
  // The staff link likewise, in every mode and under the bypass too: its token is BYPASS_SECRET, so it is never sent on.
  const staffLink = await handleStaffLink(req, env, now);
  if (staffLink) return staffLink;
  const kind = classify(req);
  const isTest = isTestHost(url.hostname);
  // `test:override` is read the same cached way as the site's own settings, and only for a test hostname.
  const [{ state, override, drill, current }, testRaw] = await Promise.all([
    readState(env, site), isTest ? cachedGet(env.STATE, TEST_OVERRIDE_KEY) : null]);
  // A test hostname is in failover when `static-backup test on` says so (test:override, one switch for both), or when its site's own
  // effective mode is failover (Learn's for failover-test, Degrees' for failover-test-degrees). The switch never moves either site.
  const testOn = isTest && testForced(testRaw);
  const mode = testOn ? "failover" : effectiveMode(state, override, drill, now);
  // The DNS swap (Tom, 2026-11-02): learn and degrees are DNS-only on a normal day, so Moodle's visitors never come through this
  // Worker. In failover their records are proxied and the Worker answers. A request that reaches the Worker while the site is in
  // normal mode comes from a browser or resolver that still holds the proxied address from the outage (for a few minutes after the
  // record goes back to DNS-only). It is never sent on to Moodle: Moodle would see Cloudflare's addresses (login lockouts, quiz IP
  // rules), so the visitor gets the copy with a notice to reload instead (`back`, used in the failover answers below). The test
  // hostname is the exception: a standing Worker route in front of a fake origin, so in normal mode it passes through, as the end-to-end
  // run needs. Its record is moved only by `static-backup test on|off` (dns.ts), and nobody else uses it.
  const back = mode === "normal" && !isTest;
  // A test hostname switched on while its site is in normal mode: its own notice, not the maintenance banner (TEST_NOTICE and
  // TEST_NOTICE_DEGREES).
  const notice: Notice = back ? "back" : testOn && effectiveMode(state, override, drill, now) === "normal" ? "test" : "maint";

  // Where the copy would answer this URL, or null when there's no build or no readable map. Any error reading the copy
  // means no copy.
  const findCopy = async (): Promise<{ map: UrlMap; t: Target } | null> => {
    if (!current) return null;
    try {
      const map = await loadUrlMap(env, site, current, { keepAlive: (p) => ctx.waitUntil(p) });
      return map ? { map, t: resolve(url, map) } : null;
    } catch { return null; }
  };
  // The copy's response for the target, or null on any error. `signOut` adds the Sign out link to a student's pages.
  const serveCopy = async (map: UrlMap, t: Target, signOut = false): Promise<Response | null> => {
    if (!current) return null;
    try {
      const res = await serveStatic(env, site, current, t, (r) => decorateStatic(r, env, site, map.built_at, now, signOut, notice));
      // A fresh Response for HEAD: a redirect result has immutable headers, so never edit `res` in place.
      return req.method === "HEAD" ? new Response(null, { status: res.status, headers: res.headers }) : res;
    } catch { return null; }
  };

  if (kind === "asset" && (override !== "force-origin" || testOn) && COPY_ONLY_PREFIXES.some((x) => url.pathname.startsWith(x))) {
    const found = await findCopy();
    const copy = found && (await serveCopy(found.map, found.t));
    if (copy) return copy;
  }

  // Normal mode on the test hostname, and the admin bypass in any mode: Moodle answers everything. Sign-in and the NSDC and NIELIT
  // handoffs are failover-only, so here they are ordinary requests for Moodle (the staff link was answered above). A thrown origin
  // call is not retried (a POST body is already consumed): the caller gets a 502, or a 504 for a page view.
  if ((mode === "normal" && !back) || (await hasValidBypass(req, env, now))) {
    if (mode !== "normal" || kind !== "page") {
      try { return await origin(req); } catch { return maint(502); }
    }
    // A page view that fails (5xx or network error) is counted and the caller gets the origin's own answer, or a 504
    // when it never answered. Phase 2 (spec 8.1) removed the per-request copy: a failed view on a working site gets
    // Moodle's error, not a backup sign-in page. Nothing here waits on the copy's map.
    let res: Response | null = null;
    try { res = await origin(req); } catch { /* counted below */ }
    if (res && res.status < 500) {
      // About 1 in 50 successes is counted too, so the live-traffic signal has a denominator without a Durable Object
      // call on every page view (health.ts scales it back up).
      if (Math.random() < 0.02) ctx.waitUntil(recordOk(env, site));
      return decorateOriginDrill(res, drill, now);   // the drill warning goes on origin pages only, never on the copy
    }
    ctx.waitUntil(recordFailure(env, site));
    return res ?? maint(504);
  }

  // Failover, or normal mode reached through stale DNS (`back`: the same answers, with the "Moodle is back" notice in place of the
  // maintenance banner). The sign-in routes come first: the sign-in forms and NSDC's handoff are POSTs. `withNotice` puts the notice on
  // the Worker's own HTML pages; a copy page already carries it (serveCopy), and the plain pages say it in their text (maint).
  const withNotice = (r: Response) => (back ? withBackNotice(r) : withMaintBanner(r, env, site, notice === "test"));
  // With the DNS switcher not set up, traffic reaching the Worker in normal mode means a record is proxied by mistake: say so (dns.ts).
  if (back) ctx.waitUntil(noteStrayTraffic(env, site, now).catch(() => undefined));
  // Anything in here that throws (the sign-in routes, the gate, a failed read of the copy) is the plain 503, never a request sent on to
  // Moodle: this host's visitors only ever reach Moodle directly (the DNS swap).
  try {
    const auth = await authRoutes(req, env, ctx, site, now, current);
    if (auth) return withNotice(req.method === "HEAD" ? headless(auth) : auth);
    if (kind === "write") return maint(503, WRITE_PREFIXES.some((x) => url.pathname.startsWith(x)), back);
    const found = await findCopy();
    if (!found || !current) return maint(503, false, back);
    const g = await gate(req, env, ctx, site, now, found.map, current, notice);
    if (g instanceof Response) return withNotice(req.method === "HEAD" ? headless(g) : g);
    const copy = await serveCopy(found.map, g.t ?? found.t, !g.staff);
    if (!copy) return maint(503, false, back);
    if (g.charge) {
      // A file is counted once its stored type is known (access.ts limitKind), before any of its body goes out.
      const no = await g.charge(copy.status === 200 ? copy.headers.get("Content-Type") : null);
      if (no) {
        void copy.body?.cancel().catch(() => {});
        return withNotice(req.method === "HEAD" ? headless(no) : no);
      }
    }
    return g.staff ? withHeaders(copy, { "Cache-Control": "no-store" }) : privateFiles(copy);
  } catch (e) {
    console.error(`answer failed for ${site}:`, e instanceof Error ? e.name : typeof e);
    return maint(503, WRITE_PREFIXES.some((x) => url.pathname.startsWith(x)), back);
  }
}

// The answer for learn and degrees when the Worker itself fails (index.ts): the plain 503 with Retry-After, never a request sent on to
// Moodle. It says "Moodle is back" when the site is in normal mode, so the mode is read if it can be, and a read that fails (the most
// likely reason to be here) gives the plain maintenance text.
export async function failSafe(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url), site = siteForHost(url.hostname);
  let back = false;
  try {
    if (site && !isTestHost(url.hostname)) {
      const { state, override, drill } = await readState(env, site);
      back = effectiveMode(state, override, drill, Math.floor(Date.now() / 1000)) === "normal";
    }
  } catch { /* the plain text */ }
  return maint(503, WRITE_PREFIXES.some((x) => url.pathname.startsWith(x)), back);
}

// Everything on the staff preview host. Nothing here is fetched from anywhere but KV and R2, and the switching state (state,
// override, drill) is never read: the preview shows the chosen site's current copy in every mode.
async function handlePreviewHost(req: Request, env: Env, ctx: ExecutionContext, now: number, url: URL): Promise<Response> {
  const head = (r: Response) => (req.method === "HEAD" ? headless(r) : r);
  const link = await handlePreviewLink(req, env, now);
  if (link) return link;
  const kind = classify(req);
  // The copy's own stylesheet and logo are open to anyone, as on the other hosts: the previewed or shared site's, or Learn's.
  const asset = kind === "asset" && COPY_ONLY_PREFIXES.some((x) => url.pathname.startsWith(x));
  const viewer = asset ? null : await previewViewer(req, env, now);
  const site = asset ? (previewCookieSite(req) ?? shareCookieSiteUnchecked(req) ?? "learn") : viewer?.site;
  if (!site) return head(shareCookieToken(req) !== null ? shareRefused() : previewLanding());
  if (kind === "write") return maint(503, WRITE_PREFIXES.some((x) => url.pathname.startsWith(x)));
  try {
    const current = await cachedGet(env.STATE, `${site}:current`);
    const map = current ? await loadUrlMap(env, site, current, { keepAlive: (p) => ctx.waitUntil(p) }) : null;
    if (!current || !map) return maint(503);
    const t = resolve(url, map);
    const res = await serveStatic(env, site, current, viewer?.share ? shareTarget(t, map) : t,
      (r) => (asset ? r : decoratePreview(r, env, site, map.built_at, now, viewer?.share ?? null)));
    return head(asset ? res : withHeaders(res, { "Cache-Control": "no-store" }));
  } catch {
    return maint(503);
  }
}

// HEAD gets the status and headers with no body (the Worker's own pages are built with one).
function headless(res: Response): Response {
  if (res.body === null) return res;
  void res.body.cancel().catch(() => {});
  return new Response(null, { status: res.status, statusText: res.statusText, headers: res.headers });
}

// A copy of the response with these headers set.
function withHeaders(res: Response, h: Record<string, string>): Response {
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(h)) out.headers.set(k, v);
  return out;
}

// The copy's content-addressed files may be kept by the browser, but never by a shared cache: they are behind sign-in.
function privateFiles(res: Response): Response {
  const cc = res.headers.get("Cache-Control");
  return cc?.startsWith("public") ? withHeaders(res, { "Cache-Control": cc.replace(/^public/, "private") }) : res;
}

export async function recordFailure(env: Env, site: Site): Promise<void> {
  const stub = env.COUNTER.get(env.COUNTER.idFromName(site));
  await stub.fetch("https://counter/fail", { method: "POST" });
}

export async function recordOk(env: Env, site: Site): Promise<void> {
  await env.COUNTER.get(env.COUNTER.idFromName(site)).fetch("https://counter/ok", { method: "POST" });
}
