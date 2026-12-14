import { cachedGet } from "./kvcache";
import type { Drill, Env, Site } from "./types";
export const DEFAULT_BANNER = "The main Saylor University site is undergoing maintenance. You can keep using this site to study, but exams and progress won't be saved.";
export const escapeHtml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
const fmtDate = (epoch: number) => new Date(epoch * 1000)
  .toLocaleDateString("en-US", { timeZone: "America/New_York", year: "numeric", month: "long", day: "numeric" });
// "10:00 AM EDT" in summer, "10:00 AM EST" in winter: the zone name comes from the date, never hard-coded.
const fmtTime = (epoch: number) => new Date(epoch * 1000)
  .toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit", timeZoneName: "short" });
// built_at is read from the build's JSON, so it may be missing, not a string, or unparseable: null in all those cases.
function builtEpoch(builtAt: unknown): number | null {
  if (typeof builtAt !== "string") return null;
  const t = Date.parse(builtAt.length === 16 ? builtAt + ":00Z" : builtAt) / 1000;
  return Number.isFinite(t) ? t : null;
}

// Shown when a request reaches the Worker while the site is in normal mode: DNS has gone back to Moodle, and this browser or
// resolver still holds the proxied address from the outage (route.ts). Tom approved the wording on 2026-11-02.
export const BACK_NOTICE = "Moodle is back. Reload in a few minutes to continue.";
// The test hostname switched on while Learn itself is fine (Tom, 2026-11-05: it stays on for testing and demos), so the
// maintenance banner would tell its visitors something false.
export const TEST_NOTICE = "This is a test copy of Saylor Learn. The main site is working normally at learn.saylor.org.";
// The same for Degrees' test hostname (failover-test-degrees.saylor.org) while Degrees itself is fine.
export const TEST_NOTICE_DEGREES = "This is a test copy of Saylor University Degrees. The main site is working normally at degrees.saylor.org.";
const testNotice = (site: Site) => (site === "degrees" ? TEST_NOTICE_DEGREES : TEST_NOTICE);
// Which notice a failover answer carries: the maintenance banner, "Moodle is back" (normal mode through stale DNS), or the test
// copy's own (a test hostname switched on while its site is in normal mode).
export type Notice = "maint" | "back" | "test";
// Responses decorateStatic has already put the notice or banner on (Degrees' home page is one the gate decorates itself), so
// withBackNotice and withMaintBanner never add a second one. A set of objects rather than a header: nothing extra goes out to the browser.
const noticed = new WeakSet<Response>();

// `signOut`: a signed-in student is reading (never staff), so the banner carries a Sign out link. `notice` "back" or "test": the
// site is in normal mode (see BACK_NOTICE and TEST_NOTICE), so that notice replaces the banner, the status note and the "content
// as of" line: the maintenance banner would say the opposite.
export async function decorateStatic(res: Response, env: Env, site: Site, builtAt: unknown, now: number, signOut = false,
                                     notice: Notice = "maint"): Promise<Response> {
  if (notice !== "maint") {
    const block = `<div class="bk-banner" role="status">${escapeHtml(notice === "back" ? BACK_NOTICE : testNotice(site))}` +
      (signOut ? ` <a class="bk-signout" href="/_backup/auth/signout">Sign out</a>` : "") + `</div>`;
    const out = new HTMLRewriter().on("body", { element(e) { e.prepend(block, { html: true }); } }).transform(res);
    noticed.add(out);
    return out;
  }
  const [banner, note] = await Promise.all([cachedGet(env.STATE, `${site}:banner`), cachedGet(env.STATE, `${site}:status_note`)]);
  const built = builtEpoch(builtAt);
  const stale = built !== null && now - built > 48 * 3600 ? ` Content as of ${fmtDate(built)}.` : "";
  const block = `<div class="bk-banner" role="status">${escapeHtml((banner ?? DEFAULT_BANNER) + stale)}` +
    (note ? `<div class="bk-note">${escapeHtml(note)}</div>` : "") +
    (signOut ? ` <a class="bk-signout" href="/_backup/auth/signout">Sign out</a>` : "") + `</div>`;
  const out = new HTMLRewriter().on("body", { element(e) { e.prepend(block, { html: true }); } }).transform(res);
  noticed.add(out);
  return out;
}

// Like the copy's .bk-banner: an orange strip with navy text above the navy header.
const OWN_PAGE_BLOCK = "position:relative;background:#f87c12;color:#152233;padding:12px 16px;font:600 15px/1.5 'Open Sans',Arial,sans-serif";
// The Worker's own HTML pages in failover (the sign-in pages and the like) are not copy pages, so they don't get decorateStatic. They
// carry the same maintenance banner and status note so a signed-out student sees what's happening (Tom, 2026-11-05). Styled inline
// like withBackNotice; the same responses are skipped.
export async function withMaintBanner(res: Response, env: Env, site: Site, test = false): Promise<Response> {
  if (res.body === null || noticed.has(res) || res.headers.has("X-Backup-Copy") || !(res.headers.get("Content-Type") ?? "").includes("text/html")) return res;
  if (test) {
    const block = `<div style="${OWN_PAGE_BLOCK}" role="status">${escapeHtml(testNotice(site))}</div>`;
    return new HTMLRewriter().on("body", { element(e) { e.prepend(block, { html: true }); } }).transform(res);
  }
  const [banner, note] = await Promise.all([cachedGet(env.STATE, `${site}:banner`), cachedGet(env.STATE, `${site}:status_note`)]);
  const block = `<div style="${OWN_PAGE_BLOCK}" role="status">${escapeHtml(banner ?? DEFAULT_BANNER)}` +
    (note ? `<div style="margin-top:4px">${escapeHtml(note)}</div>` : "") + `</div>`;
  return new HTMLRewriter().on("body", { element(e) { e.prepend(block, { html: true }); } }).transform(res);
}

// The notice on the Worker's own HTML pages (the sign-in pages and the like), which have no copy stylesheet, so it is styled inline.
// A copy page carries it through decorateStatic, a page with no body (the plain maintenance page) says it in its own text, and a
// redirect or HEAD answer has nothing to put it in: all of those come back as they are.
export function withBackNotice(res: Response): Response {
  if (res.body === null || noticed.has(res) || res.headers.has("X-Backup-Copy") || !(res.headers.get("Content-Type") ?? "").includes("text/html")) return res;
  const block = `<div style="${OWN_PAGE_BLOCK}" role="status">${escapeHtml(BACK_NOTICE)}</div>`;
  return new HTMLRewriter().on("body", { element(e) { e.prepend(block, { html: true }); } }).transform(res);
}

export function decorateOriginDrill(res: Response, drill: Drill | null, now: number): Response {
  if (!drill || now < drill.warn_from || now >= drill.switch_at) return res;
  if (!(res.headers.get("Content-Type") ?? "").includes("text/html")) return res;
  // The drill's real length, never fewer than one minute (a malformed window must not say "0 minutes" or "NaN").
  const mins = Math.max(1, Math.round((drill.switch_until - drill.switch_at) / 60) || 1);
  const msg = `Scheduled maintenance test starts at ${fmtTime(drill.switch_at)}. The site will switch to a backup copy for about ${mins} ${mins === 1 ? "minute" : "minutes"}.`;
  const block = `<div style="position:relative;background:#fff4ce;border-bottom:2px solid #e0b100;padding:10px 16px;font:15px sans-serif" role="status">${escapeHtml(msg)}</div>`;
  return new HTMLRewriter().on("body", { element(e) { e.prepend(block, { html: true }); } }).transform(res);
}
