import functools
import json
from urllib.parse import urlsplit
from dataclasses import dataclass
from .rewrite import RewriteContext, rewrite_html
from .templates import css, esc, offline_item, shell as _shell
from .theme import DEFAULT_THEME

@dataclass
class SiteBuild:
    pages: dict[str, bytes]
    urlmap: dict
    images_total: int
    images_resolved: int
    restricted_hidden: int = 0         # sections + activities left out because a restriction hides them entirely
    availability_malformed: int = 0    # of those, how many had restriction JSON we couldn't read (left out to be safe)

SAFE_URL_SCHEMES = ("http", "https", "mailto")

# The catalog's course filter (index.html loads it with <script src>).
SEARCH_JS = """(function () {
  var q = document.getElementById("q");
  if (!q) return;
  q.addEventListener("input", function () {
    var v = q.value.toLowerCase();
    document.querySelectorAll("li.c").forEach(function (li) {
      li.style.display = li.textContent.toLowerCase().indexOf(v) > -1 ? "" : "none";
    });
    // A subject with no matching course is hidden too, heading and all.
    document.querySelectorAll("section.cat").forEach(function (sec) {
      sec.style.display = sec.querySelector('li.c:not([style*="none"])') ? "" : "none";
    });
  });
})();
"""

def _safe_url(u: str | None) -> bool:
    try:
        return bool(u) and urlsplit(u.strip()).scheme.lower() in SAFE_URL_SCHEMES
    except ValueError:                      # e.g. "http://[bad"
        return False

def _visible_chapters(chapters):
    """Chapters in book order, minus hidden ones. Hiding a top-level chapter also hides the subchapters under it."""
    out, parent_hidden = [], False
    for ch in chapters:
        hidden = bool(int(ch.get("hidden") or 0))
        if not int(ch.get("subchapter") or 0):
            parent_hidden = hidden
        if not (hidden or parent_hidden):
            out.append(ch)
    return out

AVAILABILITY_OPS = ("&", "|", "!&", "!|")

def _is_role(cond) -> bool:
    """A role condition ({"type": "role", ...}). A nested tree ({"op": ...}) or anything else is not."""
    return isinstance(cond, dict) and cond.get("type") == "role" and "op" not in cond

def _availability_hides(raw) -> tuple[bool, bool]:
    """(hidden, malformed) for a Moodle availability value (JSON text, or None for no restriction).
    The copy can't tell whether a student meets the conditions, so an item is left out whenever Moodle would hide it
    entirely from a student who doesn't: for op & and !|, a condition whose showc entry is false; for | and !&, show
    false. Role conditions never hide here: on Learn every signed-in person reads every included course, and on Degrees
    the Worker already limits a course to its enrolled students. Restrictions shown greyed out keep the item. Only the
    top level matters: nested trees carry no show flags (a nested tree counts as a non-role condition). Text we can't
    read counts as hidden (fail closed)."""
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        return False, False
    try:
        tree = json.loads(raw) if isinstance(raw, str) else raw
    except ValueError:
        return True, True
    if not isinstance(tree, dict) or tree.get("op") not in AVAILABILITY_OPS or not isinstance(tree.get("c"), list):
        return True, True
    conds = tree["c"]
    if tree["op"] in ("&", "!|"):
        showc = tree.get("showc")
        if not isinstance(showc, list) or len(showc) != len(conds) or not all(isinstance(x, bool) for x in showc):
            return True, True
        return any(not shown and not _is_role(c) for shown, c in zip(showc, conds)), False
    show = tree.get("show")
    if not isinstance(show, bool):
        return True, True
    return (not show and any(not _is_role(c) for c in conds)), False   # an empty tree has no conditions: never hides

def _visible_cms(cc, counts=None):
    """(section, cm, listed) for cms that are visible AND sit in a visible, non-delegated section, in course order.
    listed is False for stealth activities (visibleoncoursepage = 0): still reachable by direct link, not listed on the course page.
    Sections and cms that an access restriction hides entirely are left out (see _availability_hides). A missing
    availability field (content carried forward from an older build) counts as no restriction. counts, if given, is a
    dict that collects "hidden" and "malformed" totals."""
    counts = counts if counts is not None else {}
    def restricted(row):
        hidden, bad = _availability_hides(row.get("availability"))
        if hidden:
            counts["hidden"] = counts.get("hidden", 0) + 1
            counts["malformed"] = counts.get("malformed", 0) + int(bad)
        return hidden
    secs = sorted((s for s in cc.sections if int(s["visible"]) == 1 and not s.get("component") and not restricted(s)),
                  key=lambda s: int(s["section"]))
    by_id = {int(cm["id"]): cm for cm in cc.cms}
    ordered = []
    for s in secs:
        for x in (s["sequence"] or "").split(","):
            if x.strip().isdigit() and int(x) in by_id and int(by_id[int(x)]["visible"]) == 1 and not restricted(by_id[int(x)]):
                on_page = by_id[int(x)].get("visibleoncoursepage")   # missing/None (older cache) counts as listed
                ordered.append((s, by_id[int(x)], on_page is None or int(on_page) != 0))
    return secs, ordered

def _menu(c, sections, cur) -> str:
    """The course menu: course name, then each section with its listed activities. cur is the cm id shown, or "home"."""
    out = [f'<a class="cm-home" href="/course/view.php?id={c.id}"' + (' aria-current="page"' if cur == "home" else "") + f'>{esc(c.fullname)}</a>']
    for title, items in sections:
        lis = "".join(f'<li class="off">{esc(name)}</li>' if href is None else
                      f'<li><a href="{esc(href)}"' + (' rel="noopener" target="_blank"' if ext else "") +
                      (' aria-current="page"' if cmid == cur else "") + f'>{esc(name)}</a></li>'
                      for cmid, name, href, ext in items)
        if lis:
            out.append(f"<h3>{esc(title)}</h3><ul>{lis}</ul>")
    return "".join(out)

def _arrows(prev, nxt) -> str:
    """Fixed arrows at the viewport edges, and a Previous / Next bar under the content for narrow screens."""
    (ph, pt), (nh, nt) = prev, nxt
    return (f'<a class="arrow prev" href="{ph}" title="Previous: {esc(pt)}" aria-label="Previous: {esc(pt)}">&#8249;</a>'
            f'<a class="arrow next" href="{nh}" title="Next: {esc(nt)}" aria-label="Next: {esc(nt)}">&#8250;</a>'
            f'<nav class="pn" aria-label="Previous and next"><a href="{ph}">&larr; Previous<span>{esc(pt)}</span></a>'
            f'<a class="nx" href="{nh}">Next &rarr;<span>{esc(nt)}</span></a></nav>')

def _layout(menu: str, body: str, arrows: str = "") -> str:
    """Sidebar menu beside the content; on narrow screens the menu folds into a <details> at the top (no JS)."""
    return (f'<details class="cmenu-m"><summary>Course menu</summary><nav aria-label="Course menu">{menu}</nav></details>'
            f'<div class="layout"><nav class="cmenu" aria-label="Course menu">{menu}</nav><div class="content">{body}{arrows}</div></div>')

def build_site(cfg, contents, files, build_id: str, built_at: str, generico=None, theme=None, logo=None) -> SiteBuild:
    """theme is the live Moodle theme's look (defaults when None); logo is (extension, bytes) from theme.logo_file()."""
    theme = theme or DEFAULT_THEME
    pages: dict[str, bytes] = {"assets/style.css": css(theme).encode(), "assets/search.js": SEARCH_JS.encode()}
    if logo:
        pages[f"assets/logo.{logo[0]}"] = logo[1]
    shell = functools.partial(_shell, theme=theme, logo=logo[0] if logo else None)
    urlmap = {"site": cfg.site, "build_id": build_id, "built_at": built_at,
              "courses": {}, "shortnames": {}, "cms": {}, "pluginfiles": {},
              "titles": {}, "ctx_course": {}, "hash_courses": {}}
    totals = [0, 0]
    used_by: dict[str, set[int]] = {}      # content hash -> ids of the courses whose pages reference it

    def claim(cid, contextid, h):
        """Attribute a resolved file to the course whose page referenced it (the Worker gates files by course)."""
        urlmap["ctx_course"][str(contextid)] = cid
        used_by.setdefault(h, set()).add(cid)

    generico = generico or {}
    def course_rw_ctx(cid, lookup):
        return RewriteContext((cfg.host,), lookup, generico, cid, contents[cid].course.fullname)

    def ctx_for(cid, contextid, component, area, itemid):
        def lookup(rel):
            found = files.lookup(contextid, component, area, itemid, rel)
            if found:
                urlmap["pluginfiles"][f"{contextid}/{component}/{area}/{itemid}/{rel}"] = found[0]
                claim(cid, contextid, found[0])
            return found
        return course_rw_ctx(cid, lookup)

    def rw(h, ctx, count=True):
        out, t, ok = rewrite_html(h, ctx)
        if count:
            totals[0] += t; totals[1] += ok
        return out

    catalog: dict[str, list] = {}
    restrict: dict[str, int] = {}
    for cid, cc in sorted(contents.items(), key=lambda kv: (kv[1].course.category_path, kv[1].course.sortorder)):
        c = cc.course
        urlmap["courses"][str(cid)] = f"course/{cid}.html"
        urlmap["shortnames"][c.shortname.lower()] = cid
        urlmap["titles"][str(cid)] = {"name": c.fullname, "short": c.shortname, "cat": c.category_name}
        catalog.setdefault(c.category_name, []).append(c)
        secs, ordered = _visible_cms(cc, restrict)
        course_ctx = course_rw_ctx(cid, lambda rel: None)
        menu_secs, reading = [], []       # menu: (section title, [(cmid, name, href or None, external)]); reading: cm pages
        parts = [f'<div class="crumbs"><a href="/">All courses</a></div><h1>{esc(c.fullname)}</h1>']
        if c.summary:
            parts.append(f'<div class="card">{rw(c.summary, course_ctx, count=False)}</div>')
        for s in secs:
            items, menu = [], []
            for sec, cm, listed in ordered:
                if sec is not s:
                    continue
                cmid, mod, inst = int(cm["id"]), cm["modname"], int(cm["instance"])
                ctxid = int(cm["contextid"] or 0)
                if mod == "label" and inst in cc.labels:
                    if listed:
                        items.append(f"<li>{rw(cc.labels[inst]['intro'], ctx_for(cid, ctxid, 'mod_label', 'intro', 0))}</li>")
                elif mod == "page" and inst in cc.pages:
                    p = cc.pages[inst]
                    urlmap["cms"][str(cmid)] = {"course": cid, "kind": "page"}
                    href = f"/mod/page/view.php?id={cmid}"
                    if listed:
                        items.append(f'<li><span class="tag">Page</span><a href="{href}">{esc(p["name"])}</a></li>')
                        menu.append((cmid, p["name"], href, False))
                    body = rw(p["content"], ctx_for(cid, ctxid, "mod_page", "content", 0))
                    reading.append((cmid, p["name"], href, listed, f'<h1>{esc(p["name"])}</h1><div class="card">{body}</div>'))
                elif mod == "book" and inst in cc.books:
                    bk = cc.books[inst]
                    urlmap["cms"][str(cmid)] = {"course": cid, "kind": "book"}
                    href = f"/mod/book/view.php?id={cmid}"
                    if listed:
                        items.append(f'<li><span class="tag">Reading</span><a href="{href}">{esc(bk["name"])}</a></li>')
                        menu.append((cmid, bk["name"], href, False))
                    chs = _visible_chapters(cc.chapters.get(inst, []))
                    toc = "".join(f'<div class="{"sub" if int(ch["subchapter"]) else ""}"><a href="#ch-{ch["id"]}">{esc(ch["title"])}</a></div>' for ch in chs)
                    body = "".join(f'<div class="card" id="ch-{ch["id"]}"><h2>{esc(ch["title"])}</h2>{rw(ch["content"], ctx_for(cid, ctxid, "mod_book", "chapter", int(ch["id"])))}</div>' for ch in chs)
                    if not chs:
                        body = '<div class="card"><p>This reading has no chapters in the backup copy.</p></div>'
                    reading.append((cmid, bk["name"], href, listed, f'<h1>{esc(bk["name"])}</h1>' + (f'<div class="card toc">{toc}</div>' if len(chs) > 1 else "") + body))
                elif mod == "url" and inst in cc.urls and _safe_url(cc.urls[inst].get("externalurl")):
                    u = cc.urls[inst]
                    urlmap["cms"][str(cmid)] = {"course": cid, "kind": "url", "url": u["externalurl"].strip()}
                    if listed:
                        items.append(f'<li><span class="tag">Link</span><a href="{esc(u["externalurl"].strip())}" rel="noopener" target="_blank">{esc(u["name"])}</a></li>')
                        menu.append((cmid, u["name"], u["externalurl"].strip(), True))
                elif mod == "resource" and files.resource(ctxid):
                    digest, fname = files.resource(ctxid)
                    urlmap["cms"][str(cmid)] = {"course": cid, "kind": "file", "hash": digest, "name": fname}
                    claim(cid, ctxid, digest)
                    # Moodle links the file as /pluginfile.php/<ctx>/mod_resource/content/<revision>/<path>; the Worker
                    # looks it up under revision 0.
                    for rel, h in files.resource_files(ctxid):
                        urlmap["pluginfiles"][f"{ctxid}/mod_resource/content/0/{rel}"] = h
                        claim(cid, ctxid, h)
                    name = cc.names.get(f"resource:{inst}", fname)
                    if listed:
                        items.append(f'<li><span class="tag">File</span><a href="/mod/resource/view.php?id={cmid}">{esc(name)}</a></li>')
                        menu.append((cmid, name, f"/mod/resource/view.php?id={cmid}", False))
                else:
                    urlmap["cms"][str(cmid)] = {"course": cid, "kind": "offline"}
                    if listed:
                        name = cc.urls[inst]["name"] if mod == "url" and inst in cc.urls else cc.names.get(f"{mod}:{inst}", mod)
                        items.append(offline_item(mod, name))
                        menu.append((cmid, name, None, False))
            title = s["name"] or ("General" if int(s["section"]) == 0 else f"Section {s['section']}")
            summary = f'<div class="card">{rw(s["summary"], course_ctx, count=False)}</div>' if s.get("summary") else ""
            menu_secs.append((title, menu))
            if items or summary:
                parts.append(f"<h2>{esc(title)}</h2>{summary}" + (f'<ul class="acts">{"".join(items)}</ul>' if items else ""))
        if len(parts) == 1:
            parts.append('<div class="card"><p>This course has no readable content in the backup copy.</p></div>')
        pages[f"course/{cid}.html"] = shell(c.fullname, _layout(_menu(c, menu_secs, "home"), "".join(parts)), cfg.site_name, built_at, wide=True)
        # Arrows follow course page order over the readable pages a student can see listed; the ends go to the course home.
        nav = [(href, name) for _, name, href, listed, _ in reading if listed]
        home = (f"/course/view.php?id={cid}", "Course home")
        crumbs = f'<div class="crumbs"><a href="/">All courses</a> / <a href="/course/view.php?id={cid}">{esc(c.fullname)}</a> / '
        i = 0
        for cmid, name, href, listed, inner in reading:
            arrows = ""
            if listed:
                arrows = _arrows(nav[i - 1] if i else home, nav[i + 1] if i + 1 < len(nav) else home)
                i += 1
            pages[f"cm/{cmid}.html"] = shell(name, _layout(_menu(c, menu_secs, cmid), crumbs + f'<span>{esc(name)}</span></div>' + inner, arrows), cfg.site_name, built_at, wide=True)
        pages[f"offline/{cid}.html"] = shell("Not available right now", f'<div class="card"><h1>Not available right now</h1><p>This activity needs the full site, which is temporarily unavailable. <a href="/course/view.php?id={cid}">Back to {esc(c.fullname)}</a></p></div>', cfg.site_name, built_at)

    urlmap["hash_courses"] = {h: sorted(ids) for h, ids in used_by.items()}
    slot = '<div id="bk-mycourses"></div>' if cfg.site == "learn" else ""    # the Worker fills it for a signed-in student
    # A thin hero strip like learn.saylor.org's home page (Tom, 2026-11-05): navy, an orange bar, the search box in it.
    idx = [f'<section class="hero"><div class="hero-in"><h1>Courses</h1>'
           f'<input id="q" placeholder="Search courses" aria-label="Search courses"></div></section>{slot}']
    for cat, cl in catalog.items():
        idx.append(f'<section class="cat"><h2>{esc(cat)}</h2><ul class="cl">' + "".join(f'<li class="c"><a href="/course/view.php?id={c.id}"><span>{esc(c.fullname)}</span></a></li>' for c in cl) + "</ul></section>")
    # The filter is a separate file so copy pages can run under a script-src 'self' CSP with no inline script.
    idx.append('<script src="/_backup/assets/search.js" defer></script>')
    pages["index.html"] = shell("All courses", "".join(idx), cfg.site_name, built_at)
    pages["notfound.html"] = shell("Not available", '<div class="card"><h1>Not available right now</h1><p>This page needs the full site, which is temporarily unavailable. <a href="/">Browse course content</a>.</p></div>', cfg.site_name, built_at)
    pages["urlmap.json"] = json.dumps(urlmap).encode()
    return SiteBuild(pages, urlmap, totals[0], totals[1], restrict.get("hidden", 0), restrict.get("malformed", 0))
