// Staff preview (Tom, 2026-10-29): staff can open either site's backup copy at any time, also when nothing is down, on a
// hostname of its own (PREVIEW_HOST in sites.ts), so students and the real sites are never touched. The host has no origin:
// nothing on it is ever sent to Moodle or any other fetch, and it never reads the switching state.
//
// - GET /_backup/preview?token=<staff token>&site=learn|degrees sets the staff cookie and the preview cookie, then goes to /.
//   The token is the staff token (staff.ts staffToken), never the bypass secret, so the master secret is never in a URL or
//   in browser history. site=off clears the preview and share cookies and needs no token (the note's Exit preview link).
// - GET /_backup/preview?share=<share token> (share.ts) sets the share cookie, then goes to /: one person, one site, until
//   the link runs out or is cancelled.
// - With a valid staff cookie and a preview cookie naming a site, every request reads that site's current copy as staff.
//   Otherwise a valid share cookie reads its own site's copy, and the preview cookie is ignored.
// - Anything else is a small 403 page that says how to open the preview (the status endpoint and the copy's own stylesheet
//   and logo excepted, route.ts).
import { decorateStatic, escapeHtml } from "./banner";
import { linkPath, timingSafeEqual } from "./bypass";
import { MAX_SHARE_SECONDS, readShare, SHARE_COOKIE, shareCookieToken, type Share } from "./share";
import { issueStaffCookie, isStaff, staffToken } from "./staff";
import type { Env, Site } from "./types";

export const PREVIEW_COOKIE = "bk_preview";
export const PREVIEW_PATH = "/_backup/preview";
const LABELS: Record<Site, string> = { learn: "Learn", degrees: "Degrees" };
const LINK_HEADERS = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex" };
const COOKIE_ATTRS = "Path=/; Secure; HttpOnly; SameSite=Lax";

const HTML_HEADERS = { ...LINK_HEADERS, "Content-Type": "text/html; charset=utf-8" };

const asSite = (v: string | null | undefined): Site | null => (v === "learn" || v === "degrees" ? v : null);

// The preview link, or null for any other path. Every method on the path is answered here (anything but GET or HEAD is a 405).
export async function handlePreviewLink(req: Request, env: Env, now: number): Promise<Response | null> {
  const url = new URL(req.url);
  if (linkPath(url.pathname) !== PREVIEW_PATH) return null;
  if (req.method !== "GET" && req.method !== "HEAD") return new Response(null, { status: 405, headers: { ...LINK_HEADERS, Allow: "GET, HEAD" } });
  const want = url.searchParams.get("site");
  if (want === "off") {
    const headers = new Headers({ ...LINK_HEADERS, Location: "/" });
    headers.append("Set-Cookie", `${PREVIEW_COOKIE}=; ${COOKIE_ATTRS}; Max-Age=0`);
    headers.append("Set-Cookie", `${SHARE_COOKIE}=; ${COOKIE_ATTRS}; Max-Age=0`);
    return new Response(null, { status: 302, headers });
  }
  const shareToken = url.searchParams.get("share");
  if (shareToken !== null) {
    const share = await readShare(shareToken, env, now);
    if (!share) return shareRefused();
    const maxAge = Math.min(share.exp - now, MAX_SHARE_SECONDS);
    return new Response(null, { status: 302, headers: { ...LINK_HEADERS, Location: "/", "Set-Cookie": `${SHARE_COOKIE}=${shareToken}; ${COOKIE_ATTRS}; Max-Age=${maxAge}` } });
  }
  const site = asSite(want);
  const token = url.searchParams.get("token");
  const good = await staffToken(env);
  if (!site || token === null || good === null || !timingSafeEqual(token, good)) return new Response("Forbidden", { status: 403, headers: LINK_HEADERS });
  const headers = new Headers({ ...LINK_HEADERS, Location: "/" });
  headers.append("Set-Cookie", await issueStaffCookie(env, now));
  headers.append("Set-Cookie", `${PREVIEW_COOKIE}=${site}; ${COOKIE_ATTRS}; Max-Age=28800`);
  return new Response(null, { status: 302, headers });
}

// The site the preview cookie names, whoever sent it, or null.
export function previewCookieSite(req: Request): Site | null {
  const m = (req.headers.get("Cookie") ?? "").match(/(?:^|[;,]\s*)bk_preview=([a-z]*)/);
  return asSite(m?.[1]);
}

// Who is previewing what: staff (a valid staff cookie or header, and a preview cookie naming a site) see that site; anyone
// else with a valid, unexpired, uncancelled share cookie sees the share's own site, whatever the preview cookie says.
export interface Viewer { site: Site; share: Share | null }
export async function previewViewer(req: Request, env: Env, now: number): Promise<Viewer | null> {
  const site = previewCookieSite(req);
  if (site && (await isStaff(req, env, now))) return { site, share: null };
  const token = shareCookieToken(req);
  const share = token === null ? null : await readShare(token, env, now);
  return share ? { site: share.site, share } : null;
}

const page = (title: string, body: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" ` +
  `content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title></head>` +
  `<body style="font:16px/1.5 system-ui,sans-serif;margin:3rem auto;max-width:34rem;padding:0 1rem">${body}</body></html>`;

// A share link (or share cookie) that is expired, cancelled, tampered with or malformed.
export function shareRefused(): Response {
  return new Response(page("Share link not valid", "<p>This share link has expired or was cancelled.</p>"), { status: 403, headers: HTML_HEADERS });
}

const LANDING = page("Staff preview",
  `<p>This is Saylor's staff preview of the backup site. Open it with <code>static-backup preview learn</code> or ` +
  `<code>static-backup preview degrees</code>.</p><p>To show it to a colleague, make them a share link of their own with ` +
  `<code>static-backup share</code>. If someone sent you a share link, open that link.</p>`);

export function previewLanding(): Response {
  return new Response(LANDING, { status: 403, headers: {
    "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex", "Referrer-Policy": "no-referrer" } });
}

// The usual banner, plus a fixed note saying this is a staff preview, with the way out.
// A share viewer's note names them and the day the link runs out (America/New_York, e.g. "Nov 6, 2026").
const fmtDay = (epoch: number) => new Date(epoch * 1000)
  .toLocaleDateString("en-US", { timeZone: "America/New_York", year: "numeric", month: "short", day: "numeric" });
export async function decoratePreview(res: Response, env: Env, site: Site, builtAt: unknown, now: number, share: Share | null = null): Promise<Response> {
  const banner = await decorateStatic(res, env, site, builtAt, now, false);
  const text = share ? `Shared preview of the ${LABELS[site]} backup copy for ${share.name}, until ${fmtDay(share.exp)}.`
    : `Staff preview of the ${LABELS[site]} backup copy.`;
  const note = `<div class="bk-preview" role="note" style="position:fixed;right:12px;bottom:12px;z-index:2147483647;` +
    `background:#fff4ce;color:#1d2433;border:2px solid #e0b100;padding:8px 12px;border-radius:6px;font:14px/1.4 system-ui,sans-serif">` +
    `${escapeHtml(text)} ` +
    `<a href="${PREVIEW_PATH}?site=off">Exit preview</a></div>`;
  return new HTMLRewriter().on("body", { element(e) { e.append(note, { html: true }); } }).transform(banner);
}
