import { describe, expect, it } from "vitest";
import { courseAllowed, limitKind, stripCredentials } from "../src/access";
import type { Session } from "../src/session";
import type { UrlMap } from "../src/types";
import { courseOf, resolve } from "../src/urlmap";

const MAP: UrlMap = {
  site: "learn", build_id: "g1", built_at: "2026-10-28T06:00",
  courses: { "1": "course/1.html", "2": "course/2.html", "3": "course/3.html" }, shortnames: { econ101: 1 },
  cms: {
    "10": { course: 1, kind: "page" }, "11": { course: 2, kind: "url", url: "https://openstax.org/x" },
    "12": { course: 2, kind: "file", hash: "aa11", name: "x.pdf" }, "13": { course: 3, kind: "offline" },
  },
  pluginfiles: { "500/mod_page/content/0/img.png": "bb22" },
  ctx_course: { "500": 1 },
  hash_courses: { aa11: [2], bb22: [1], cc33: [1, 3] },
};
const u = (p: string) => new URL("https://learn.saylor.org" + p);
const of = (p: string, enrolled?: number[]) => courseOf(resolve(u(p), MAP), u(p), MAP, enrolled);
const sess = (site: "learn" | "degrees", c: number[]): Session => ({ site, m: "email", id: "x".repeat(64), c, r: "R1", exp: 2e9 });
const allowed = (p: string, s: Session | null, site: "learn" | "degrees", staff = false) =>
  courseAllowed(resolve(u(p), MAP), u(p), MAP, s, site, staff);

describe("courseOf", () => {
  it("courseOf maps every target kind", () => {
    expect(of("/course/view.php?id=1")).toBe(1);
    expect(of("/course/econ101")).toBe(1);
    expect(of("/mod/page/view.php?id=10")).toBe(1);
    expect(of("/mod/quiz/view.php?id=13")).toBe(3);   // offline page
    expect(of("/")).toBe("public");
    expect(of("/my/")).toBe("public");
    expect(of("/_backup/assets/site.css")).toBe("public");
    expect(of("/nope.php")).toBe("public");           // the notfound page
    expect(of("/_backup/urlmap.json")).toBeNull();
    expect(of("/mod/url/view.php?id=11")).toBe(2);    // redirect
    expect(of("/mod/resource/view.php?id=12")).toBe(2);   // a file cm
    expect(of("/pluginfile.php/500/mod_page/content/1/img.png")).toBe(1);
    expect(of("/_backup/files/cc33/a.pdf", [3])).toBe(3);   // the first enrolled match
    expect(of("/_backup/files/cc33/a.pdf", [])).toBe(1);    // none enrolled: the first listed
    expect(of("/_backup/files/ff00/a.pdf", [1])).toBeNull();   // no course recorded for the hash
  });
});

describe("courseAllowed", () => {
  it("degrees blocks a course not in session", () => {
    const s = sess("degrees", [1]);
    expect(allowed("/course/view.php?id=1", s, "degrees")).toBe(true);
    expect(allowed("/course/view.php?id=2", s, "degrees")).toBe(false);
    expect(allowed("/mod/url/view.php?id=11", s, "degrees")).toBe(false);
    expect(allowed("/mod/page/view.php?id=10", s, "degrees")).toBe(true);
    expect(allowed("/pluginfile.php/500/mod_page/content/0/img.png", s, "degrees")).toBe(true);
    expect(allowed("/mod/resource/view.php?id=12", s, "degrees")).toBe(false);
    expect(allowed("/course/view.php?id=2", null, "degrees")).toBe(false);
  });
  it("degrees hash file allowed via any enrolled course", () => {
    expect(allowed("/_backup/files/cc33/a.pdf", sess("degrees", [3]), "degrees")).toBe(true);
    expect(allowed("/_backup/files/cc33/a.pdf", sess("degrees", [1]), "degrees")).toBe(true);
    expect(allowed("/_backup/files/cc33/a.pdf", sess("degrees", [2]), "degrees")).toBe(false);
    expect(allowed("/_backup/files/ff00/a.pdf", sess("degrees", [1, 2, 3]), "degrees")).toBe(false);
  });
  it("learn allows any course", () => {
    const s = sess("learn", []);
    for (const p of ["/course/view.php?id=2", "/mod/quiz/view.php?id=13", "/_backup/files/cc33/a.pdf", "/"])
      expect(allowed(p, s, "learn"), p).toBe(true);
    expect(allowed("/course/view.php?id=2", null, "learn")).toBe(false);
    expect(allowed("/", null, "learn")).toBe(false);                      // public pages need a session too
    expect(allowed("/_backup/assets/site.css", null, "learn")).toBe(true); // except the copy's own assets
  });
  it("urlmap.json staff only", () => {
    expect(allowed("/_backup/urlmap.json", sess("learn", [1]), "learn")).toBe(false);
    expect(allowed("/_backup/urlmap.json", sess("degrees", [1]), "degrees")).toBe(false);
    expect(allowed("/_backup/urlmap.json", null, "learn")).toBe(false);
    expect(allowed("/_backup/urlmap.json", null, "learn", true)).toBe(true);
    expect(allowed("/course/view.php?id=2", null, "degrees", true)).toBe(true);
  });
});

describe("files must belong to this site's map", () => {
  it("a hash this map doesn't list is refused on both sites, even to Learn", () => {
    expect(allowed("/_backup/files/ff00/a.pdf", sess("learn", [1, 2, 3]), "learn")).toBe(false);
    expect(allowed("/_backup/files/ff00/a.pdf", sess("degrees", [1, 2, 3]), "degrees")).toBe(false);
    expect(allowed("/_backup/files/ff00/a.pdf", null, "learn", true)).toBe(true);   // staff unchanged
  });
  it("a map without hash_courses refuses files by hash on both sites", () => {
    const old: UrlMap = { ...MAP, hash_courses: undefined };
    const p = "/_backup/files/ff00/a.pdf";
    expect(courseAllowed(resolve(u(p), old), u(p), old, sess("learn", [1, 2, 3]), "learn", false)).toBe(false);
    expect(courseAllowed(resolve(u(p), old), u(p), old, sess("degrees", [1]), "degrees", false)).toBe(false);
    expect(courseAllowed(resolve(u(p), old), u(p), old, null, "learn", true)).toBe(true);   // staff unchanged
  });
  it("pluginfile and file activities resolve only through this map's own tables", () => {
    // a key or cm this map doesn't have never becomes a file target at all
    expect(resolve(u("/pluginfile.php/999/mod_page/content/0/img.png"), MAP)).toEqual({ kind: "key", key: "notfound.html", status: 404 });
    expect(resolve(u("/mod/resource/view.php?id=999"), MAP)).toEqual({ kind: "key", key: "notfound.html", status: 404 });
    expect(resolve(u("/pluginfile.php/500/mod_page/content/0/img.png"), MAP)).toMatchObject({ kind: "file", hash: "bb22" });
    expect(allowed("/pluginfile.php/500/mod_page/content/0/img.png", sess("learn", []), "learn")).toBe(true);
  });
});

describe("resolve rejects dot-dot segments", () => {
  it("a decoded .. segment is the 404 page", () => {
    const nf = { kind: "key", key: "notfound.html", status: 404 };
    // The URL parser itself folds a whole "%2e%2e" segment away (it becomes the staff-only urlmap.json, still gated).
    expect(new URL("https://learn.saylor.org/_backup/assets/%2e%2e/urlmap.json").pathname).toBe("/_backup/urlmap.json");
    for (const p of ["/_backup/assets/..%2Furlmap.json", "/_backup/assets/%2e%2e%2Furlmap.json", "/_backup/files/aa11/..%2F..%2Fx",
                     "/pluginfile.php/500/mod_page/content/0/..%2Fimg.png"])
      expect(resolve(new URL("https://learn.saylor.org" + p), MAP), p).toEqual(nf);
    expect(resolve(u("/_backup/assets/a..b.css"), MAP)).toEqual({ kind: "key", key: "assets/a..b.css" });   // only a whole segment
  });
});

describe("limitKind", () => {
  const req = (p: string, dest?: string) => new Request("https://learn.saylor.org" + p, { headers: dest ? { "Sec-Fetch-Dest": dest } : {} });
  const kind = (p: string, dest?: string, type?: string | null) => limitKind(req(p, dest), resolve(u(p), MAP), type);
  it("a copy page or redirect is always a page; only the 404 and offline pages go by Sec-Fetch-Dest", () => {
    expect(kind("/course/view.php?id=1", "document")).toBe("page");
    expect(kind("/course/view.php?id=1")).toBe("page");   // no header: counted as a page
    expect(kind("/course/view.php?id=1", "iframe")).toBe("page");   // a copy page is a page whatever the header claims
    expect(kind("/course/view.php?id=1", "image")).toBe("page");
    expect(kind("/mod/url/view.php?id=11", "image")).toBe("page");   // a redirect too
  });
  it("an embed the copy can't resolve is media, so image-heavy pages don't use up the page limit", () => {
    expect(kind("/mod/quiz/view.php?id=13", "image")).toBe("media");   // the offline page
    for (const p of ["/theme/image.php/boost/core/1/i/files", "/_backup/offline.html", "/pluginfile.php/999/mod_page/content/0/x.png"]) {
      expect(kind(p, "image"), p).toBe("media");
      expect(kind(p, "document"), p).toBe("page");
      expect(kind(p), p).toBe("page");
    }
  });
  it("a file counts by its stored type, whatever the header claims", () => {
    expect(kind("/pluginfile.php/500/mod_page/content/0/img.png", "image", "image/png")).toBe("media");
    expect(kind("/pluginfile.php/500/mod_page/content/0/img.png", "document", "image/png")).toBe("media");
    for (const t of ["audio/mpeg", "video/mp4", "text/css; charset=utf-8", "font/woff2", "IMAGE/JPEG"])
      expect(kind("/_backup/files/cc33/a", "image", t), t).toBe("media");
    for (const t of ["application/pdf", "application/zip", "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                     "text/html", "application/octet-stream"])
      expect(kind("/_backup/files/cc33/a", "image", t), t).toBe("page");   // a scraper can't claim the media allowance for PDFs
    expect(kind("/mod/resource/view.php?id=12", "empty", "application/pdf")).toBe("page");   // a file activity's download
  });
  it("a file whose type isn't known (no stored object) falls back to the header", () => {
    expect(kind("/_backup/files/cc33/a.png", "image", null)).toBe("media");
    expect(kind("/_backup/files/cc33/a.png", undefined, null)).toBe("page");
  });
});

describe("stripCredentials", () => {
  it("removes our header and cookies and keeps everything else", () => {
    const r = stripCredentials(new Request("https://learn.saylor.org/x", { headers: {
      "X-Backup-Staff": "t", "X-Backup-Probe": "p", "X-Other": "1",
      Cookie: "MoodleSession=abc; __Host-backup_session=p.s; bk_staff=1.2; __Host-backup_oidc=o.s; bk_bypass=3.4; theme=x",
    } }));
    expect(r.headers.get("X-Backup-Staff")).toBeNull();
    expect(r.headers.get("X-Backup-Probe")).toBeNull();
    expect(r.headers.get("X-Other")).toBe("1");
    expect(r.headers.get("Cookie")).toBe("MoodleSession=abc; bk_bypass=3.4; theme=x");
  });
  it("strips comma-joined cookies too, keeping commas inside other values", () => {
    const r = stripCredentials(new Request("https://learn.saylor.org/x", { headers: {
      Cookie: "MoodleSession=abc, __Host-backup_session=p.s, bk_staff=1.2; list=a,b; __Host-backup_oidc=o.s,theme=x" } }));
    expect(r.headers.get("Cookie")).toBe("MoodleSession=abc; list=a,b; theme=x");
  });
  it("drops the Cookie header when only ours were sent, and leaves a clean request alone", () => {
    const only = stripCredentials(new Request("https://learn.saylor.org/x", { headers: { Cookie: "__Host-backup_session=p.s" } }));
    expect(only.headers.get("Cookie")).toBeNull();
    const clean = new Request("https://learn.saylor.org/x", { headers: { Cookie: "MoodleSession=abc" } });
    expect(stripCredentials(clean)).toBe(clean);
  });
});
