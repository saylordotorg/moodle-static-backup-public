import { afterEach, describe, expect, it, vi } from "vitest";
import { COPY_PAGE_CSP, serveStatic } from "../src/serve";
import { loadUrlMap } from "../src/urlmap";
import type { Env, UrlMap } from "../src/types";

// In-memory stand-in for the R2 bucket (only get() is used). Not the miniflare R2 binding: the pool's isolated-storage
// stack crashed on it on this machine (hence isolatedStorage: false in vitest.config.ts). With isolation off, real
// KV/R2 writes persist across tests and files, so this file stays in memory; route.test.ts uses the real bindings
// and resets the keys it needs.
type Obj = { data: string; contentType?: string };
const store: Record<string, Obj> = {};
const env = { BACKUP: { async get(k: string) {
  const o = Object.hasOwn(store, k) ? store[k] : undefined;
  if (!o) return null;
  return { body: new Response(o.data).body, httpMetadata: o.contentType ? { contentType: o.contentType } : undefined,
           json: async () => JSON.parse(o.data) };
} } } as unknown as Env;
const put = (k: string, data: string, contentType?: string) => { store[k] = { data, contentType }; };

const mark = (r: Response) => new Response("DECORATED:" + "x", { status: r.status, headers: r.headers });
const key = (k: string) => ({ kind: "key" as const, key: k });

describe("serveStatic", () => {
  it("serves a copy page with no-store, noindex and the decorator applied", async () => {
    put("builds/learn/b1/course/1.html", "<p>hi</p>", "text/html; charset=utf-8");
    const res = await serveStatic(env, "learn", "b1", key("course/1.html"), mark);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("DECORATED:x");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("X-Robots-Tag")).toBe("noindex");
    expect(res.headers.get("X-Backup-Copy")).toBe("1");
  });
  it("keeps the 404 status on the notfound page and still decorates it", async () => {
    put("builds/learn/b1/notfound.html", "<p>nope</p>");
    const res = await serveStatic(env, "learn", "b1", { kind: "key", key: "notfound.html", status: 404 }, mark);
    expect(res.status).toBe(404);
    expect(await res.text()).toBe("DECORATED:x");
  });
  it("does not decorate non-HTML assets", async () => {
    put("builds/learn/b1/assets/style.css", "body{}", "text/css");
    const res = await serveStatic(env, "learn", "b1", key("assets/style.css"), mark);
    expect(await res.text()).toBe("body{}");
    expect(res.headers.get("Content-Type")).toBe("text/css");
  });
  it("sandboxes an SVG build asset (the theme logo) and sends nosniff on every asset, but not on pages", async () => {
    put("builds/learn/b1/assets/logo.svg", "<svg/>", "image/svg+xml");
    const svg = await serveStatic(env, "learn", "b1", key("assets/logo.svg"), mark);
    expect(svg.headers.get("Content-Security-Policy")).toBe("sandbox");
    expect(svg.headers.get("X-Content-Type-Options")).toBe("nosniff");
    put("builds/learn/b1/assets/style.css", "body{}", "text/css");
    const css = await serveStatic(env, "learn", "b1", key("assets/style.css"), mark);
    expect(css.headers.get("Content-Security-Policy")).toBeNull();
    expect(css.headers.get("X-Content-Type-Options")).toBe("nosniff");
    put("builds/learn/b1/course/1.html", "<p>hi</p>", "text/html; charset=utf-8");
    expect((await serveStatic(env, "learn", "b1", key("course/1.html"), mark)).headers.get("X-Content-Type-Options")).toBeNull();
  });
  it("sends the copy-page CSP on every build HTML page, the 404 page too, and keeps it through the decorator", async () => {
    for (const p of ["script-src 'self'", "object-src 'none'", "base-uri 'none'", "form-action 'self'",
                     "frame-ancestors 'none'", "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
                     "font-src https://fonts.gstatic.com", "img-src 'self' https: data:", "media-src 'self' https:", "frame-src https:"]) {
      expect(COPY_PAGE_CSP.split("; ")).toContain(p);
    }
    expect(COPY_PAGE_CSP).not.toContain("unsafe-eval");
    expect(COPY_PAGE_CSP.match(/script-src [^;]*/)![0]).toBe("script-src 'self'");   // no 'unsafe-inline' for script
    put("builds/learn/b1/course/1.html", "<p>hi</p>", "text/html; charset=utf-8");
    put("builds/learn/b1/notfound.html", "<p>nope</p>", "text/html; charset=utf-8");
    put("builds/learn/b1/index.html", "<p>all</p>", "text/html; charset=utf-8");
    for (const t of [key("course/1.html"), key("index.html"), { kind: "key" as const, key: "notfound.html", status: 404 }]) {
      const res = await serveStatic(env, "learn", "b1", t, mark);
      expect(res.headers.get("Content-Security-Policy"), t.key).toBe(COPY_PAGE_CSP);
    }
  });
  it("serves the search script as JavaScript with nosniff and no sandbox or page CSP", async () => {
    put("builds/learn/b1/assets/search.js", "(function(){})();", "text/javascript; charset=utf-8");
    const res = await serveStatic(env, "learn", "b1", key("assets/search.js"), mark);
    expect(await res.text()).toBe("(function(){})();");
    expect(res.headers.get("Content-Type")).toBe("text/javascript; charset=utf-8");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Content-Security-Policy")).toBeNull();
  });
  it("404s when the build is missing the page", async () => {
    const res = await serveStatic(env, "learn", "b1", key("course/404.html"), mark);
    expect(res.status).toBe(404);
  });
  it("serves a file from files/<hash> with its type and disposition", async () => {
    put("files/aa", "PDFDATA", "application/pdf");
    const res = await serveStatic(env, "learn", "b1", { kind: "file", hash: "aa", name: "notes.pdf" }, mark);
    expect(await res.text()).toBe("PDFDATA");
    expect(res.headers.get("Content-Type")).toBe("application/pdf");
    expect(res.headers.get("Content-Disposition")).toBe(`inline; filename="notes.pdf"; filename*=UTF-8''notes.pdf`);
    expect(res.headers.get("X-Backup-Copy")).toBe("1");
  });
  it("sends nosniff on every file but sandboxes only documents the browser would run (not PDFs)", async () => {
    const cases: [string | undefined, boolean][] = [
      ["application/pdf", false], ["image/png", false], ["text/plain", false], [undefined, false],
      ["text/html", true], ["image/svg+xml", true], ["application/xhtml+xml", true], ["text/xml", true],
      ["application/xml", true], ["TEXT/HTML; charset=utf-8", true], [" image/svg+xml ;x=y", true],
    ];
    for (const [i, [type, sandboxed]] of cases.entries()) {
      put(`files/t${i}`, "DATA", type);
      for (const cacheable of [true, undefined]) {
        const t = { kind: "file" as const, hash: `t${i}`, name: "f", ...(cacheable ? { cacheable } : {}) };
        const res = await serveStatic(env, "learn", "b1", t, mark);
        expect(res.headers.get("X-Content-Type-Options"), `nosniff for ${type}`).toBe("nosniff");
        expect(res.headers.get("Content-Security-Policy"), `CSP for ${type}`).toBe(sandboxed ? "sandbox" : null);
      }
    }
  });
  it("lets browsers keep a /_backup/files response for a day but not a Moodle-URL one", async () => {
    put("files/cc", "DATA", "image/png");
    const viaBackupLink = await serveStatic(env, "learn", "b1", { kind: "file", hash: "cc", name: "p.png", cacheable: true }, mark);
    expect(viaBackupLink.headers.get("Cache-Control")).toBe("public, max-age=86400");
    const viaMoodleUrl = await serveStatic(env, "learn", "b1", { kind: "file", hash: "cc", name: "p.png" }, mark);
    expect(viaMoodleUrl.headers.get("Cache-Control")).toBe("no-store");
  });
  it("falls back to octet-stream and survives file names that are not valid header text", async () => {
    put("files/bb", "X");
    const res = await serveStatic(env, "learn", "b1", { kind: "file", hash: "bb", name: 'résumé "文档"\r\nSet-Cookie: a=b.pdf' }, mark);
    expect(res.headers.get("Content-Type")).toBe("application/octet-stream");
    const cd = res.headers.get("Content-Disposition")!;
    expect(cd).toMatch(/^inline; filename="[\x20-\x7e]*"; filename\*=UTF-8''[A-Za-z0-9%._~-]+$/);
    expect(cd).not.toContain("\n");
    expect(cd).toContain("%E6%96%87%E6%A1%A3");
    expect(res.headers.get("Set-Cookie")).toBeNull();
  });
  it("404s when the file is not in the bucket", async () => {
    const res = await serveStatic(env, "learn", "b1", { kind: "file", hash: "zz", name: "gone.pdf" }, mark);
    expect(res.status).toBe(404);
  });
  it("redirects to the external URL, and 404s on one that will not parse", async () => {
    const ok = await serveStatic(env, "learn", "b1", { kind: "redirect", location: "https://openstax.org/x" }, mark);
    expect(ok.status).toBe(302);
    expect(ok.headers.get("Location")).toBe("https://openstax.org/x");
    const bad = await serveStatic(env, "learn", "b1", { kind: "redirect", location: "not a url" }, mark);
    expect(bad.status).toBe(404);
  });
});

describe("loadUrlMap", () => {
  const map = (built_at: string): UrlMap => ({ site: "learn", build_id: "b9", built_at, courses: {}, shortnames: {}, cms: {}, pluginfiles: {} });
  afterEach(() => vi.restoreAllMocks());

  it("returns null when the build has no urlmap", async () => {
    expect(await loadUrlMap(env, "learn", "nope")).toBeNull();
  });
  it("caches for 5 minutes per site and build, then reloads", async () => {
    put("builds/learn/b9/urlmap.json", JSON.stringify(map("first")));
    const t0 = Date.now();
    expect((await loadUrlMap(env, "learn", "b9"))?.built_at).toBe("first");
    put("builds/learn/b9/urlmap.json", JSON.stringify(map("second")));
    vi.spyOn(Date, "now").mockReturnValue(t0 + 299_000);
    expect((await loadUrlMap(env, "learn", "b9"))?.built_at).toBe("first");
    vi.spyOn(Date, "now").mockReturnValue(t0 + 301_000);
    expect((await loadUrlMap(env, "learn", "b9"))?.built_at).toBe("second");
  });
  it("keeps the two sites' caches apart", async () => {
    put("builds/degrees/b9/urlmap.json", JSON.stringify({ ...map("deg"), site: "degrees" }));
    expect((await loadUrlMap(env, "degrees", "b9"))?.built_at).toBe("deg");
  });
});
