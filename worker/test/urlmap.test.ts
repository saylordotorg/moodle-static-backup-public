import { describe, expect, it } from "vitest";
import { resolve } from "../src/urlmap";
import type { UrlMap } from "../src/types";

const MAP: UrlMap = {
  site: "learn", build_id: "b1", built_at: "2026-10-23T06:00",
  courses: { "1249": "course/1249.html" }, shortnames: { bus101: 1249 },
  cms: { "5": { course: 1249, kind: "page" }, "6": { course: 1249, kind: "book" },
         "7": { course: 1249, kind: "url", url: "https://openstax.org/x" },
         "8": { course: 1249, kind: "file", hash: "hh", name: "notes.pdf" },
         "9": { course: 1249, kind: "offline" } },
  pluginfiles: {
    "901/mod_page/content/0/01.jpg": "aa",
    "901/mod_page/content/0/a b.png": "bb",
    "902/mod_book/chapter/31/fig.png": "cc",
    "902/mod_book/chapter/32/fig.png": "dd",
    "903/mod_label/intro/0/pic.png": "ee",
    "903/mod_label/intro/0/sub/deep.png": "ff",
    "904/mod_resource/content/0/doc.pdf": "rr",
    "904/mod_resource/content/0/sub/extra notes.pdf": "ss",
  },
};
const r = (p: string) => resolve(new URL("https://learn.saylor.org" + p), MAP);
const NOTFOUND = { kind: "key", key: "notfound.html", status: 404 };

describe("resolve", () => {
  it("a module name with digits (h5pactivity) resolves like any other activity", () => {
    expect(r("/mod/h5pactivity/view.php?id=9")).toEqual({ kind: "key", key: "offline/1249.html" });
  });
  it("a resource file by its Moodle pluginfile URL, any revision number", () => {
    expect(r("/pluginfile.php/904/mod_resource/content/3/doc.pdf")).toEqual({ kind: "file", hash: "rr", name: "doc.pdf" });
    expect(r("/pluginfile.php/904/mod_resource/content/1/sub/extra%20notes.pdf")).toEqual({ kind: "file", hash: "ss", name: "extra notes.pdf" });
    expect(r("/pluginfile.php/904/mod_resource/content/3/missing.pdf")).toEqual(NOTFOUND);
  });
  it("catalog entry points", () => {
    for (const p of ["/", "/index.php", "/my/", "/login/index.php", "/course/index.php"])
      expect(r(p)).toEqual({ kind: "key", key: "index.html" });
  });
  it("course by id and by short link, any case, trailing slash", () => {   // Review Focus 3
    expect(r("/course/view.php?id=1249")).toEqual({ kind: "key", key: "course/1249.html" });
    expect(r("/course/bus101")).toEqual({ kind: "key", key: "course/1249.html" });
    expect(r("/course/BUS101/")).toEqual({ kind: "key", key: "course/1249.html" });
  });
  it("activities", () => {
    expect(r("/mod/page/view.php?id=5")).toEqual({ kind: "key", key: "cm/5.html" });
    expect(r("/mod/book/view.php?id=6&chapterid=3")).toEqual({ kind: "key", key: "cm/6.html" });
    expect(r("/mod/url/view.php?id=7")).toEqual({ kind: "redirect", location: "https://openstax.org/x" });
    expect(r("/mod/resource/view.php?id=8")).toEqual({ kind: "file", hash: "hh", name: "notes.pdf" });
    expect(r("/mod/quiz/view.php?id=9")).toEqual({ kind: "key", key: "offline/1249.html" });
  });
  it("embedded files, with and without revision, encoded names", () => {
    expect(r("/pluginfile.php/901/mod_page/content/3/01.jpg")).toEqual({ kind: "file", hash: "aa", name: "01.jpg" });
    expect(r("/_backup/files/aa/01.jpg")).toEqual({ kind: "file", hash: "aa", name: "01.jpg", cacheable: true });
  });
  it("unknown pages get notfound with 404", () => {
    expect(r("/user/profile.php?id=3")).toEqual({ kind: "key", key: "notfound.html", status: 404 });
    expect(r("/mod/page/view.php?id=404404")).toEqual({ kind: "key", key: "notfound.html", status: 404 });
  });

  it("percent-encoded file names resolve against the decoded relpath", () => {
    expect(r("/pluginfile.php/901/mod_page/content/3/a%20b.png")).toEqual({ kind: "file", hash: "bb", name: "a b.png" });
    expect(r("/_backup/files/bb/a%20b.png")).toEqual({ kind: "file", hash: "bb", name: "a b.png", cacheable: true });
  });
  it("book files key on the chapter id, not the revision", () => {
    expect(r("/pluginfile.php/902/mod_book/chapter/31/fig.png")).toEqual({ kind: "file", hash: "cc", name: "fig.png" });
    expect(r("/pluginfile.php/902/mod_book/chapter/32/fig.png")).toEqual({ kind: "file", hash: "dd", name: "fig.png" });
    expect(r("/pluginfile.php/902/mod_book/chapter/33/fig.png")).toEqual(NOTFOUND);
  });
  it("label files have no itemid segment and map to itemid 0", () => {
    expect(r("/pluginfile.php/903/mod_label/intro/pic.png")).toEqual({ kind: "file", hash: "ee", name: "pic.png" });
    expect(r("/pluginfile.php/903/mod_label/intro/sub/deep.png")).toEqual({ kind: "file", hash: "ff", name: "deep.png" });
    expect(r("/pluginfile.php/903/mod_label/intro/missing.png")).toEqual(NOTFOUND);
  });
  it("label files also resolve if the URL does carry an itemid", () => {
    expect(r("/pluginfile.php/903/mod_label/intro/0/pic.png")).toEqual({ kind: "file", hash: "ee", name: "pic.png" });
  });
  it("only /_backup/files links are cacheable; Moodle URLs to the same file are not", () => {
    expect(r("/_backup/files/aa/01.jpg")).toStrictEqual({ kind: "file", hash: "aa", name: "01.jpg", cacheable: true });
    expect(r("/pluginfile.php/901/mod_page/content/3/01.jpg")).toStrictEqual({ kind: "file", hash: "aa", name: "01.jpg" });
    expect(r("/pluginfile.php/903/mod_label/intro/pic.png")).toStrictEqual({ kind: "file", hash: "ee", name: "pic.png" });
    expect(r("/mod/resource/view.php?id=8")).toStrictEqual({ kind: "file", hash: "hh", name: "notes.pdf" });
  });
  it("/my without a trailing slash is the catalog, like /my/", () => {
    expect(r("/my")).toEqual({ kind: "key", key: "index.html" });
  });
  it("/_backup/offline.html is the notfound page without a 404 status", () => {
    expect(r("/_backup/offline.html")).toStrictEqual({ kind: "key", key: "notfound.html" });
  });
  it("assets are served by key", () => {
    expect(r("/_backup/assets/style.css")).toEqual({ kind: "key", key: "assets/style.css" });
  });
  it("the build's urlmap is served by key, for the failover smoke check", () => {
    expect(r("/_backup/urlmap.json")).toStrictEqual({ kind: "key", key: "urlmap.json" });
  });

  describe("hardening", () => {
    it("a malformed percent escape is a 404, not an exception", () => {
      expect(r("/pluginfile.php/901/mod_page/content/3/%E0%A4%A")).toEqual(NOTFOUND);
      expect(r("/_backup/files/aa/%zz")).toEqual(NOTFOUND);
      expect(r("/course/%E0%A4%A")).toEqual(NOTFOUND);
    });
    // Each assertion below fails without the Object.hasOwn guard. The shortnames route lowercases its segment, so
    // only keys that are already lowercase can reach an inherited property there. pluginfiles keys always contain
    // slashes, so no inherited property name can match one; that lookup's guard is purely defensive and untested.
    it("inherited object keys are never treated as courses, shortnames or activities", () => {
      for (const k of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
        expect(r(`/course/view.php?id=${k}`)).toEqual(NOTFOUND);
        expect(r(`/mod/page/view.php?id=${k}`)).toEqual(NOTFOUND);
      }
      for (const k of ["constructor", "__proto__"]) expect(r(`/course/${k}`)).toEqual(NOTFOUND);
    });
    it("a missing id parameter is a 404", () => {
      expect(r("/course/view.php")).toEqual(NOTFOUND);
      expect(r("/mod/page/view.php")).toEqual(NOTFOUND);
    });
  });
});
