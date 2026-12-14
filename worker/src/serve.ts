import type { Env, Site } from "./types";
import type { Target } from "./urlmap";

// A header value must be Latin-1 and free of control characters or `new Response` throws, so the plain
// filename is ASCII-only and the real name rides along as an RFC 5987 filename* parameter.
function disposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "");
  const utf8 = encodeURIComponent(name).replace(/['()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
  return `inline; filename="${ascii}"; filename*=UTF-8''${utf8}`;
}

// Types a browser will run as a document with the site's origin. Only these get CSP sandbox: Chrome's PDF viewer
// refuses sandboxed documents, and PDFs are most course files. nosniff (every file) keeps other types from being
// re-read as one of these.
const ACTIVE_TYPES = new Set(["text/html", "application/xhtml+xml", "image/svg+xml", "text/xml", "application/xml"]);
const NOINDEX = { "X-Robots-Tag": "noindex" };
const isActiveType = (contentType: string) => ACTIVE_TYPES.has(contentType.split(";")[0].trim().toLowerCase());

// Every copy page (course text, the Worker's banner and notes) runs on the Moodle hosts' origin, so script from course
// text must not run: only the build's own script files do (the catalog search is assets/search.js). Styles, images,
// media and frames stay open because course text uses inline styles, outside images and embedded video.
export const COPY_PAGE_CSP = [
  "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src https://fonts.gstatic.com", "img-src 'self' https: data:", "media-src 'self' https:", "frame-src https:",
  "object-src 'none'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'",
].join("; ");

export async function serveStatic(env: Env, site: Site, buildId: string, t: Target,
                                  decorate: (r: Response) => Response | Promise<Response>): Promise<Response> {
  if (t.kind === "redirect") {
    try { return new Response(null, { status: 302, headers: { Location: new URL(t.location).href, ...NOINDEX } }); }
    catch { return new Response("Not available in the backup copy.", { status: 404, headers: NOINDEX }); }   // unparseable URL
  }
  if (t.kind === "file") {
    const obj = await env.BACKUP.get(`files/${t.hash}`);
    if (!obj) return new Response("Not available in the backup copy.", { status: 404, headers: NOINDEX });
    const contentType = obj.httpMetadata?.contentType ?? "application/octet-stream";
    const headers: Record<string, string> = {
      "Content-Type": contentType,
      "Content-Disposition": disposition(t.name),
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": t.cacheable ? "public, max-age=86400" : "no-store", "X-Robots-Tag": "noindex", "X-Backup-Copy": "1" };
    // An HTML, SVG or XML course file must not run with the site's origin.
    if (isActiveType(contentType)) headers["Content-Security-Policy"] = "sandbox";
    return new Response(obj.body, { headers });
  }
  const obj = await env.BACKUP.get(`builds/${site}/${buildId}/${t.key}`);
  if (!obj) return new Response("Backup copy missing this page.", { status: 404, headers: NOINDEX });
  const contentType = obj.httpMetadata?.contentType ?? "text/html; charset=utf-8";
  const headers: Record<string, string> = {
    "Content-Type": contentType, "Cache-Control": "no-store", "X-Robots-Tag": "noindex", "X-Backup-Copy": "1" };
  if (t.key.endsWith(".html")) {
    headers["Content-Security-Policy"] = COPY_PAGE_CSP;   // the decorators keep it (HTMLRewriter keeps headers)
  } else {
    // Build assets (stylesheet, theme logo) are served on the Moodle hosts too: an SVG opened directly must not run.
    headers["X-Content-Type-Options"] = "nosniff";
    if (isActiveType(contentType)) headers["Content-Security-Policy"] = "sandbox";
  }
  const res = new Response(obj.body, { status: t.status ?? 200, headers });
  return t.key.endsWith(".html") ? await decorate(res) : res;
}
