// The failover gate (spec 5 and 7): who may read which part of the copy while a site is in failover. Signed-out visitors
// get the sign-in page (the copy's own CSS and logo excepted), Learn's signed-in students read every course, Degrees'
// read only their enrolled courses, and staff (the staff cookie or header) read everything. Signed-in identities are
// rate limited per identity. None of this runs in normal mode: route.ts strips our cookies and header and sends the
// request to Moodle as before. Never log a cookie or an identifier hash: failures are logged by type name only.
import { decorateStatic, escapeHtml, type Notice } from "./banner";
import { PROBE_HEADER } from "./bypass";
import { guardCall } from "./guard";
import { handleNsdc } from "./nsdc";
import { degreesHomePage, notEnrolledPage, signInPage, slowDownPage } from "./pages";
import { serveStatic } from "./serve";
import { readSession, type Session } from "./session";
import { googleEnabled, handleSignin, safeNext, typeName } from "./signin";
import { STAFF_HEADER, isStaff } from "./staff";
import type { Env, Site, UrlMap } from "./types";
import { courseOf, loadUrlMap, resolve, type Target } from "./urlmap";

// Per signed-in identity (spec 7), on the guard object rl:<site>:<identity hash>. Fixed names and windows, never input.
export const PAGE_LIMITS = [{ name: "page-10m", max: 120, window: 600 }, { name: "page-1d", max: 2000, window: 86400 }];
export const MEDIA_LIMITS = [{ name: "media-10m", max: 1500, window: 600 }, { name: "media-1d", max: 20000, window: 86400 }];
const SLOW_DOWN_SECONDS = 600;
export const PAGES_TOO_FAST = "You're opening pages very quickly. Please wait a few minutes and try again.";

export const NIELIT_PATH = "/auth/nielit/login.php";
export const NEW_STUDENT_NOTE =
  "This is a temporary backup account. When the main site is back, sign up at learn.saylor.org to save your progress.";
const NOTFOUND: Target = { kind: "key", key: "notfound.html", status: 404 };

// Our own credentials, which must never reach Moodle. bk_preview (preview.ts) and __Host-bk_share (share.ts) are only ever set on the
// preview host, which has no origin, but a stray one is dropped here too.
const OUR_COOKIES = new Set(["__Host-backup_session", "__Host-backup_oidc", "bk_staff", "bk_preview", "__Host-bk_share"]);

// The request without the staff and probe headers and our sign-in, OIDC, staff and preview cookies; every other cookie is kept as
// sent (the bypass cookie included, as before). The same request when there is nothing to strip.
export function stripCredentials(req: Request): Request {
  const cookie = req.headers.get("Cookie");
  let kept = cookie;
  if (cookie !== null) {
    // Some clients join cookies with "," instead of ";": a comma-joined one of ours is dropped too. Commas inside a kept
    // value survive, because a piece is only removed when its own name is one of ours.
    let dropped = false;
    const rest = cookie.split(";").map((part) => {
      const pieces = part.split(",");
      const keep = pieces.filter((p) => !OUR_COOKIES.has(p.split("=")[0].trim()));
      if (keep.length !== pieces.length) dropped = true;
      return keep.join(",").trim();
    }).filter(Boolean);
    if (dropped) kept = rest.join("; ");
  }
  if (kept === cookie && !req.headers.has(STAFF_HEADER) && !req.headers.has(PROBE_HEADER)) return req;
  const out = new Request(req);
  out.headers.delete(STAFF_HEADER);
  out.headers.delete(PROBE_HEADER);
  if (kept !== cookie) {
    if (kept) out.headers.set("Cookie", kept);
    else out.headers.delete("Cookie");
  }
  return out;
}

// Stored types that count as media: what a page embeds. Everything else a file can be (PDF, documents, archives) is a
// download, counted as a page.
const MEDIA_TYPE = /^(image|audio|video|font)\/|^text\/css$/;

// Which counter a request counts against. The request's header is trusted only where a wrong answer buys nothing:
// - a file counts by its stored type (`contentType`, known once the copy has read it), so a scraper can't claim the
//   media allowance for PDFs;
// - the throwaway pages (the 404 page and a course's offline page), and a file with no stored object, count by
//   Sec-Fetch-Dest: an embed (present and not "document") is media, so the images, theme files and media a page embeds
//   but the copy can't resolve don't use up the page limit; a navigation (document, or no header) is a page;
// - every other copy page and redirect is a page whatever the header says.
export function limitKind(req: Request, t: Target, contentType?: string | null): "page" | "media" {
  if (t.kind === "file" && contentType) return MEDIA_TYPE.test(contentType.split(";")[0].trim().toLowerCase()) ? "media" : "page";
  const throwaway = t.kind === "file" || (t.kind === "key" && (t.key === "notfound.html" || t.key.startsWith("offline/")));
  if (!throwaway) return "page";
  const dest = req.headers.get("Sec-Fetch-Dest");
  return dest !== null && dest !== "document" ? "media" : "page";
}

// Whether this identity may read the target. Staff read everything; the copy's own assets are open to all; anything else
// needs a session. urlmap.json is staff-only. A Learn session reads every course; a Degrees session reads the catalog and
// the 404 page plus its enrolled courses (for a shared file, any enrolled course that uses it), and nothing the map
// doesn't tie to a course.
export function courseAllowed(t: Target, url: URL, map: UrlMap, s: Session | null, site: Site, staff: boolean): boolean {
  if (staff) return true;
  if (t.kind === "key" && t.key.startsWith("assets/")) return true;
  if (!s) return false;
  if (t.kind === "key" && t.key === "urlmap.json") return false;
  // Both sites' files share one R2 namespace (files/<hash>), so a file reached by hash must belong to this site's map:
  // otherwise a Learn session could read a Degrees file by its hash. Learn: any course of this map lists it; Degrees: an
  // enrolled one. A map with no hash_courses (a build from before sign-in) refuses them on both sites. pluginfile.php and
  // file activities resolve through this map's own tables, so they are this site's by construction.
  if (t.kind === "file" && t.cacheable) {
    const ids = map.hash_courses && Object.hasOwn(map.hash_courses, t.hash) ? map.hash_courses[t.hash] : undefined;
    if (!Array.isArray(ids) || !ids.length) return false;
    return site === "learn" || ids.some((id) => s.c.includes(id));
  }
  if (site === "learn") return true;
  const c = courseOf(t, url, map, s.c);
  return c === "public" || (c !== null && s.c.includes(c));
}

// The routes sign-in owns in failover, or null: the sign-in endpoints, and on Learn the NSDC handoff and the NIELIT link
// (which shows the sign-in page: NIELIT learners use the email code). Route.ts calls this before it turns writes away,
// because the sign-in forms and NSDC's handoff are POSTs. The staff link is route.ts's own, in every mode.
export async function authRoutes(req: Request, env: Env, ctx: ExecutionContext, site: Site, now: number,
                                 current: string | null): Promise<Response | null> {
  const signin = await handleSignin(req, env, site, now, ctx);
  if (signin) return signin;
  if (site !== "learn") return null;
  const nsdc = await handleNsdc(req, env, now, ctx, (id) => courseInCopy(env, site, current, id, ctx));
  if (nsdc) return nsdc;
  if (new URL(req.url).pathname === NIELIT_PATH) return signInPage(site, "/", undefined, googleEnabled(env));
  return null;
}

async function courseInCopy(env: Env, site: Site, current: string | null, id: number, ctx: ExecutionContext): Promise<boolean> {
  if (!current) return false;
  try {
    const map = await loadUrlMap(env, site, current, { keepAlive: (p) => ctx.waitUntil(p) });
    return !!map && Object.hasOwn(map.courses, String(id));
  } catch {
    return false;
  }
}

// What the gate decided: a response to send as it is, or "serve the copy" (`t` overrides the URL's own target, and
// `staff` says the answer must not be cached). `charge` is set for a file: the rate limit is counted only once the copy
// has read the file and knows its stored type (route.ts passes it, or null when there is no stored object); it answers
// the slow-down page to send instead, or null to send the file.
export type GateResult = Response | { staff: boolean; t?: Target; charge?: (contentType: string | null) => Promise<Response | null> };

// The gate for a failover read (not a write, not a sign-in route; route.ts has handled those). `map` and `current` are
// the copy's current build.
export async function gate(req: Request, env: Env, ctx: ExecutionContext, site: Site, now: number, map: UrlMap,
                           current: string, notice: Notice = "maint"): Promise<GateResult> {
  const url = new URL(req.url);
  const t = resolve(url, map);
  if (t.kind === "key" && t.key.startsWith("assets/")) return { staff: false };
  if (await isStaff(req, env, now)) return { staff: true };
  const s = await readSession(req, env, site, now);
  if (!s) return signInPage(site, safeNext(url.pathname + url.search), undefined, googleEnabled(env));

  // One guard call per request. A file the session may read is counted later, by its stored type (`charge`); a refused
  // one is counted now, by its header, like everything else.
  const charge = async (contentType?: string | null): Promise<Response | null> => {
    const limits = limitKind(req, t, contentType) === "page" ? PAGE_LIMITS : MEDIA_LIMITS;
    try {
      if (!(await guardCall<{ ok: boolean }>(env, `rl:${site}:${s.id}`, "hit", { limits })).ok) return slowDownPage(site, SLOW_DOWN_SECONDS, PAGES_TOO_FAST);
    } catch (e) {
      // Fail open: a guard outage must not lock every student out of the copy.
      console.error(`rate limit check failed for ${site}:`, typeName(e));
    }
    return null;
  };
  if (t.kind === "file" && courseAllowed(t, url, map, s, site, false)) return { staff: false, charge };
  const no = await charge();
  if (no) return no;

  if (t.kind === "key" && t.key === "index.html") return home(env, site, now, map, current, s, notice);
  if (t.kind === "key" && t.key === "urlmap.json") return { staff: false, t: NOTFOUND };
  if (!courseAllowed(t, url, map, s, site, false)) return notEnrolledPage(site);
  return { staff: false };
}

// The session's courses that are in this build, in the session's (enrolled) order.
function myCourses(s: Session, map: UrlMap): { id: number; name: string; short: string }[] {
  return s.c.filter((id) => Object.hasOwn(map.courses, String(id))).map((id) => {
    const title = map.titles && Object.hasOwn(map.titles, String(id)) ? map.titles[String(id)] : undefined;
    return { id, name: title?.name ?? `Course ${id}`, short: title?.short ?? "" };
  });
}

// Learn: the catalog with My courses in its #bk-mycourses slot (or the new-student note). Degrees: My courses only.
async function home(env: Env, site: Site, now: number, map: UrlMap, current: string, s: Session, notice: Notice = "maint"): Promise<Response> {
  // Degrees' home page has its own Sign out link; Learn's catalog gets the banner's.
  const decorate = (r: Response, signOut = true) => decorateStatic(r, env, site, map.built_at, now, signOut, notice);
  const courses = myCourses(s, map);
  if (site === "degrees") return decorate(degreesHomePage(site, s.f ?? "", courses), false);
  const slot = !s.c.length
    ? `<p class="bk-note">${escapeHtml(NEW_STUDENT_NOTE)}</p>`
    : courses.length
      ? `<section class="cat"><h2>My courses</h2><ul class="cl">${courses.map((c) =>
          `<li><a href="/course/view.php?id=${c.id}"><span>${escapeHtml(c.name)}</span></a></li>`).join("")}</ul></section>`
      : "";
  const fill = (r: Response) =>
    new HTMLRewriter().on("#bk-mycourses", { element(e) { e.setInnerContent(slot, { html: true }); } }).transform(r);
  return serveStatic(env, site, current, { kind: "key", key: "index.html" }, (r) => decorate(fill(r)));
}
