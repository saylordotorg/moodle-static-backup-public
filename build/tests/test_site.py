import re
import json
from backupsite.config import SiteConfig
from backupsite.extract import CourseContent, from_json
from backupsite.render.site import build_site
from backupsite.scope import Course

CFG = SiteConfig("learn", "https://learn.saylor.org", "learn.saylor.org", 2, "s", "Saylor Learn", ("contact@saylor.org",))

class Files:
    def lookup(self, ctx, comp, area, item, rel): return ("hh", rel.split("/")[-1])
    def resource(self, ctx): return ("rr", "doc.pdf")
    def resource_files(self, ctx): return [("doc.pdf", "rr")]

def build(contents):
    return build_site(CFG, contents, Files(), "20261023T060000Z", "2026-10-23T06:00:00Z")

def test_bus101_fixture_renders_course_cms_and_urlmap(fixture_json):
    cc = from_json(fixture_json("bus101.json"))
    b = build({cc.course.id: cc})
    assert "course/1249.html" in b.pages and "index.html" in b.pages and "urlmap.json" in b.pages
    um = json.loads(b.pages["urlmap.json"])
    assert um["courses"]["1249"] == "course/1249.html"
    assert um["shortnames"][cc.course.shortname.lower()] == 1249
    kinds = {v["kind"] for v in um["cms"].values()}
    assert kinds <= {"page", "book", "url", "file", "offline"}
    for cmid, v in um["cms"].items():
        if v["kind"] in ("page", "book"):
            assert f"cm/{cmid}.html" in b.pages

def test_hidden_items_never_rendered():
    c = Course(7, "x7", "X", "", 5, "Cat", (5,), 1, 1)
    cc = CourseContent(c,
        sections=[{"id": 1, "section": 0, "name": "Visible", "summary": "", "sequence": "11,12", "visible": 1, "component": None},
                  {"id": 2, "section": 1, "name": "Hidden sec", "summary": "", "sequence": "13", "visible": 0, "component": None}],
        cms=[{"id": 11, "section": 1, "instance": 1, "modname": "page", "visible": 1, "contextid": 91},
             {"id": 12, "section": 1, "instance": 2, "modname": "page", "visible": 0, "contextid": 92},
             {"id": 13, "section": 2, "instance": 3, "modname": "page", "visible": 1, "contextid": 93}],
        pages={1: {"id": 1, "name": "Shown", "intro": "", "content": "ok"},
               2: {"id": 2, "name": "Secret", "intro": "", "content": "no"},
               3: {"id": 3, "name": "In hidden section", "intro": "", "content": "no"}},
        books={}, chapters={}, urls={}, labels={}, names={})
    b = build({7: cc})
    allhtml = b"".join(b.pages.values()).decode()
    assert "Shown" in allhtml and "Secret" not in allhtml and "Hidden sec" not in allhtml and "In hidden section" not in allhtml
    assert "cm/12.html" not in b.pages and "cm/13.html" not in b.pages

def test_empty_course_and_empty_book_still_render():   # Review Focus 4
    c = Course(8, "e8", "Empty", "", 5, "Cat", (5,), 1, 1)
    cc = CourseContent(c, sections=[{"id": 1, "section": 0, "name": None, "summary": "", "sequence": "21", "visible": 1, "component": None}],
                       cms=[{"id": 21, "section": 1, "instance": 4, "modname": "book", "visible": 1, "contextid": 94}],
                       pages={}, books={4: {"id": 4, "name": "Empty book", "intro": ""}}, chapters={4: []},
                       urls={}, labels={}, names={})
    b = build({8: cc})
    assert "Empty" in b.pages["course/8.html"].decode()
    assert "Empty book" in b.pages["cm/21.html"].decode()

def test_banner_placeholder_and_noindex_on_every_page(fixture_json):
    cc = from_json(fixture_json("bus101.json"))
    b = build({cc.course.id: cc})
    for key, body in b.pages.items():
        if key.endswith(".html"):
            t = body.decode()
            assert "<!--BACKUP_BANNER-->" in t and 'name="robots" content="noindex"' in t

def _course(cid, sections, cms, **kw):
    c = Course(cid, f"c{cid}", f"Course {cid}", "", 5, "Cat", (5,), 1, 1)
    base = dict(pages={}, books={}, chapters={}, urls={}, labels={}, names={})
    base.update(kw)
    return CourseContent(c, sections=sections, cms=cms, **base)

def test_hidden_book_chapters_never_rendered():
    cc = _course(9,
        [{"id": 1, "section": 0, "name": "S", "summary": "", "sequence": "31", "visible": 1, "component": None}],
        [{"id": 31, "section": 1, "instance": 5, "modname": "book", "visible": 1, "contextid": 95}],
        books={5: {"id": 5, "name": "Reading", "intro": ""}},
        chapters={5: [{"id": 501, "bookid": 5, "pagenum": 1, "subchapter": 0, "title": "Open chapter", "content": "<p>fine</p>", "hidden": 0},
                      {"id": 502, "bookid": 5, "pagenum": 2, "subchapter": 0, "title": "Draft chapter", "content": "<p>draft</p>", "hidden": 1}]})
    t = build({9: cc}).pages["cm/31.html"].decode()
    assert "Open chapter" in t and "Draft chapter" not in t and "draft" not in t

def test_resource_url_label_and_offline_items_map_and_link():
    cc = _course(10,
        [{"id": 1, "section": 0, "name": "S", "summary": "", "sequence": "41,42,43,44", "visible": 1, "component": None}],
        [{"id": 41, "section": 1, "instance": 6, "modname": "resource", "visible": 1, "contextid": 96},
         {"id": 42, "section": 1, "instance": 7, "modname": "url", "visible": 1, "contextid": 97},
         {"id": 43, "section": 1, "instance": 8, "modname": "label", "visible": 1, "contextid": 98},
         {"id": 44, "section": 1, "instance": 9, "modname": "quiz", "visible": 1, "contextid": 99}],
        urls={7: {"id": 7, "name": "Docs", "intro": "", "externalurl": "https://example.org/x?a=1&b=2"}},
        labels={8: {"id": 8, "intro": "<p>Read this first</p>"}},
        names={"resource:6": "Syllabus", "quiz:9": "Unit quiz"})
    b = build({10: cc})
    cms = b.urlmap["cms"]
    assert cms["41"] == {"course": 10, "kind": "file", "hash": "rr", "name": "doc.pdf"}
    assert cms["42"] == {"course": 10, "kind": "url", "url": "https://example.org/x?a=1&b=2"}
    assert "43" not in cms and cms["44"] == {"course": 10, "kind": "offline"}
    course = b.pages["course/10.html"].decode()
    assert 'href="/mod/resource/view.php?id=41">Syllabus<' in course
    assert 'href="https://example.org/x?a=1&amp;b=2"' in course
    assert "Quiz: offline during maintenance" in course and "Unit quiz" in course
    assert "<li><p>Read this first</p></li>" in course

# ---- fix round 1 ----

def _one_section(cid, cms, seq, **kw):
    return _course(cid, [{"id": 1, "section": 0, "name": "S", "summary": kw.pop("summary", ""), "sequence": seq,
                          "visible": 1, "component": None}], cms, **kw)

def test_footer_time_is_eastern_and_urlmap_keeps_utc():
    cc = _one_section(11, [], "")
    b = build({11: cc})
    foot = b.pages["course/11.html"].decode().split("<footer>")[1]
    assert "Oct 23, 2026, 2:00 AM EDT" in foot and "T06:00" not in foot
    assert b.urlmap["built_at"] == "2026-10-23T06:00:00Z"
    assert json.loads(b.pages["urlmap.json"])["built_at"] == "2026-10-23T06:00:00Z"
    winter = build_site(CFG, {11: cc}, Files(), "x", "2026-12-05T17:30:00Z")
    assert "Dec 5, 2026, 12:30 PM EST" in winter.pages["index.html"].decode()

def test_label_images_resolve_but_summary_images_are_placeholders_and_uncounted():
    cc = _one_section(12,
        [{"id": 61, "section": 1, "instance": 1, "modname": "label", "visible": 1, "contextid": 77}], "61",
        summary='<img src="@@PLUGINFILE@@/s.png" alt="sec pic">',
        labels={1: {"id": 1, "intro": '<p><img src="@@PLUGINFILE@@/b.png" alt="b"></p>'}})
    cc.course = Course(12, "c12", "Course 12", '<img src="@@PLUGINFILE@@/c.png" alt="course pic">', 5, "Cat", (5,), 1, 1)
    b = build({12: cc})
    course = b.pages["course/12.html"].decode()
    assert 'src="/_backup/files/hh/b.png"' in course
    assert b.urlmap["pluginfiles"] == {"77/mod_label/intro/0/b.png": "hh"}
    assert '[Image: sec pic]' in course and '[Image: course pic]' in course
    assert (b.images_total, b.images_resolved) == (1, 1)    # only the label image counts

def test_hidden_chapter_hides_its_subchapters_until_next_top_level():
    def ch(i, n, sub, hidden):
        return {"id": i, "bookid": 5, "pagenum": n, "subchapter": sub, "title": f"T{i}", "content": f"<p>body{i}</p>", "hidden": hidden}
    cc = _one_section(13, [{"id": 71, "section": 1, "instance": 5, "modname": "book", "visible": 1, "contextid": 95}], "71",
        books={5: {"id": 5, "name": "Reading", "intro": ""}},
        chapters={5: [ch(1, 1, 0, 0), ch(2, 2, 1, 0),      # visible top + visible sub
                      ch(3, 3, 0, 1), ch(4, 4, 1, 0), ch(5, 5, 1, 0),   # hidden top hides both subs
                      ch(6, 6, 0, 0), ch(7, 7, 1, 1), ch(8, 8, 1, 0)]})  # hidden sub hides only itself
    t = build({13: cc}).pages["cm/71.html"].decode()
    for shown in (1, 2, 6, 8):
        assert f"body{shown}<" in t and f">T{shown}<" in t
    for gone in (3, 4, 5, 7):
        assert f"body{gone}<" not in t and f">T{gone}<" not in t

def test_url_activity_only_http_https_mailto_else_offline():
    urls = {1: {"id": 1, "name": "Web", "intro": "", "externalurl": "https://example.org/a"},
            2: {"id": 2, "name": "Mail", "intro": "", "externalurl": "mailto:a@example.org"},
            3: {"id": 3, "name": "Evil", "intro": "", "externalurl": "javascript:alert(1)"},
            4: {"id": 4, "name": "Sneaky", "intro": "", "externalurl": "  JaVaScRiPt:alert(2)"},
            5: {"id": 5, "name": "Tabbed", "intro": "", "externalurl": "java\tscript:alert(3)"},
            6: {"id": 6, "name": "Data", "intro": "", "externalurl": "data:text/html,hi"},
            7: {"id": 7, "name": "Empty", "intro": "", "externalurl": ""},
            8: {"id": 8, "name": "Malformed", "intro": "", "externalurl": "http://[bad"}}
    cms = [{"id": 80 + i, "section": 1, "instance": i, "modname": "url", "visible": 1, "contextid": 80 + i} for i in urls]
    cc = _one_section(14, cms, ",".join(str(80 + i) for i in urls), urls=urls)
    b = build({14: cc})
    course = b.pages["course/14.html"].decode().lower()
    assert "javascript:" not in course and "java\tscript" not in course and "data:text" not in course
    kinds = {i: b.urlmap["cms"][str(80 + i)]["kind"] for i in urls}
    assert kinds == {1: "url", 2: "url", 3: "offline", 4: "offline", 5: "offline", 6: "offline", 7: "offline", 8: "offline"}
    assert all("url" not in b.urlmap["cms"][str(80 + i)] for i in (3, 4, 5, 6, 7, 8))
    for name in ("Evil", "Sneaky", "Tabbed", "Data", "Empty", "Malformed"):
        assert name in b.pages["course/14.html"].decode()       # shown as offline items, by name
    assert 'href="mailto:a@example.org"' in course

def test_stealth_activity_page_renders_but_is_not_listed_on_course_page():
    def pg(i, **extra):
        return {"id": 90 + i, "section": 1, "instance": i, "modname": "page", "visible": 1, "contextid": 90 + i, **extra}
    cc = _one_section(15, [pg(1, visibleoncoursepage=0), pg(2, visibleoncoursepage=1), pg(3), pg(4, visibleoncoursepage=None)],
        "91,92,93,94",
        pages={i: {"id": i, "name": f"Pg{i}", "intro": "", "content": f"body{i}"} for i in (1, 2, 3, 4)})
    b = build({15: cc})
    course = b.pages["course/15.html"].decode()
    assert "Pg1" not in course and "id=91\"" not in course
    for listed in (2, 3, 4):                                   # 1, missing key and None all count as listed
        assert f"Pg{listed}" in course
    assert "Pg1" in b.pages["cm/91.html"].decode() and b.urlmap["cms"]["91"] == {"course": 15, "kind": "page"}

def test_stealth_section_with_only_hidden_from_page_items_has_no_heading():
    cc = _one_section(16, [{"id": 95, "section": 1, "instance": 1, "modname": "quiz", "visible": 1, "contextid": 95,
                            "visibleoncoursepage": 0}], "95", names={"quiz:1": "Secret quiz"})
    b = build({16: cc})
    assert "Secret quiz" not in b.pages["course/16.html"].decode()
    assert b.urlmap["cms"]["95"] == {"course": 16, "kind": "offline"}


def test_resource_files_are_in_the_urlmap_for_moodle_pluginfile_links():
    # /pluginfile.php/<ctx>/mod_resource/content/<rev>/<file> must resolve in the copy, for the main file and extras.
    class ResFiles(Files):
        def resource_files(self, ctx):
            return [("doc.pdf", "rr"), ("sub/extra notes.pdf", "ss")] if ctx == 96 else []
    cc = _one_section(12, [{"id": 41, "section": 1, "instance": 6, "modname": "resource", "visible": 1, "contextid": 96}], "41")
    pf = build_site(CFG, {12: cc}, ResFiles(), "20261023T060000Z", "2026-10-23T06:00:00Z").urlmap["pluginfiles"]
    assert pf["96/mod_resource/content/0/doc.pdf"] == "rr"
    assert pf["96/mod_resource/content/0/sub/extra notes.pdf"] == "ss"

# ---- student sign-in: titles and file-to-course maps ----

DEGREES = SiteConfig("degrees", "https://degrees.saylor.org", "degrees.saylor.org", 18, "s", "Saylor University", ("contact@saylor.org",))

class HashFiles(Files):
    """One hash per file name, so two courses referencing the same file share a hash."""
    def lookup(self, ctx, comp, area, item, rel): return (f"h-{rel.split('/')[-1]}", rel.split("/")[-1])
    def resource(self, ctx): return (f"r-{ctx}", "doc.pdf")
    def resource_files(self, ctx): return [("doc.pdf", f"r-{ctx}"), ("extra.pdf", "r-extra")]

def _label_course(cid, ctxid, img, **kw):
    return _one_section(cid, [{"id": ctxid, "section": 1, "instance": 1, "modname": "label", "visible": 1, "contextid": ctxid}], str(ctxid),
                        labels={1: {"id": 1, "intro": f'<img src="@@PLUGINFILE@@/{img}" alt="x">'}}, **kw)

def test_urlmap_has_titles():
    a = _label_course(20, 201, "a.png")
    a.course = Course(20, "SHORT20", "Full Name 20", "", 5, "Business", (5,), 1, 1)
    b = _label_course(21, 211, "a.png")
    um = json.loads(build_site(CFG, {20: a, 21: b}, HashFiles(), "x", "2026-10-23T06:00:00Z").pages["urlmap.json"])
    assert um["titles"]["20"] == {"name": "Full Name 20", "short": "SHORT20", "cat": "Business"}
    assert um["titles"]["21"] == {"name": "Course 21", "short": "c21", "cat": "Cat"}
    assert set(um["titles"]) == set(um["courses"])

def test_ctx_course_covers_every_pluginfile_key():
    def pg(i, mod, ctx): return {"id": i, "section": 1, "instance": i, "modname": mod, "visible": 1, "contextid": ctx}
    img = '<img src="@@PLUGINFILE@@/p.png" alt="p">'
    a = _one_section(30, [pg(1, "label", 301), pg(2, "page", 302), pg(3, "book", 303), pg(4, "resource", 304)], "1,2,3,4",
        labels={1: {"id": 1, "intro": img}}, pages={2: {"id": 2, "name": "P", "intro": "", "content": img}},
        books={3: {"id": 3, "name": "B", "intro": ""}},
        chapters={3: [{"id": 31, "bookid": 3, "pagenum": 1, "subchapter": 0, "title": "T", "content": img, "hidden": 0}]})
    b = _one_section(31, [pg(1, "label", 311), pg(4, "resource", 314)], "1,4", labels={1: {"id": 1, "intro": img}})
    built = build_site(CFG, {30: a, 31: b}, HashFiles(), "x", "2026-10-23T06:00:00Z")
    um = json.loads(built.pages["urlmap.json"])
    assert um["pluginfiles"]
    for key in um["pluginfiles"]:
        assert key.split("/")[0] in um["ctx_course"], key
    assert um["ctx_course"] == {"301": 30, "302": 30, "303": 30, "304": 30, "311": 31, "314": 31}

def test_hash_courses_lists_every_course_using_a_file():
    a = _label_course(20, 201, "shared.png")
    b = _label_course(21, 211, "shared.png")
    c = _label_course(22, 221, "only22.png")
    # a course summary and a section summary resolve no files, so their images never claim a hash
    c.course = Course(22, "c22", "Course 22", '<img src="@@PLUGINFILE@@/cover.png" alt="c">', 5, "Cat", (5,), 1, 1)
    c.sections[0]["summary"] = '<img src="@@PLUGINFILE@@/sec.png" alt="s">'
    um = json.loads(build_site(CFG, {20: a, 21: b, 22: c}, HashFiles(), "x", "2026-10-23T06:00:00Z").pages["urlmap.json"])
    assert um["hash_courses"] == {"h-shared.png": [20, 21], "h-only22.png": [22]}

def test_hash_courses_includes_resource_main_and_extra_files():
    res = [{"id": 41, "section": 1, "instance": 6, "modname": "resource", "visible": 1, "contextid": 96}]
    a = _one_section(40, res, "41")
    b = _one_section(41, [{**res[0], "contextid": 97}], "41")
    um = json.loads(build_site(CFG, {41: b, 40: a}, HashFiles(), "x", "2026-10-23T06:00:00Z").pages["urlmap.json"])
    assert um["hash_courses"] == {"r-96": [40], "r-97": [41], "r-extra": [40, 41]}   # sorted, unique
    assert um["ctx_course"] == {"96": 40, "97": 41}

def test_learn_index_has_mycourses_slot():
    index = build({20: _label_course(20, 201, "a.png")}).pages["index.html"].decode()
    assert '<input id="q" placeholder="Search courses" aria-label="Search courses"></div></section><div id="bk-mycourses"></div>' in index

def test_index_lists_courses_as_cards_grouped_by_subject():
    index = build({20: _label_course(20, 201, "a.png")}).pages["index.html"].decode()
    assert re.search(r'<section class="cat"><h2>[^<]+</h2><ul class="cl"><li class="c"><a href="/course/view.php\?id=20"><span>[^<]+</span></a></li>', index)

def test_degrees_index_has_no_mycourses_slot():
    built = build_site(DEGREES, {20: _label_course(20, 201, "a.png")}, HashFiles(), "x", "2026-10-23T06:00:00Z")
    assert "bk-mycourses" not in built.pages["index.html"].decode()
    assert re.search(r'<section class="hero"><div class="hero-in"><h1>Courses</h1><input id="q"',
                     built.pages["index.html"].decode())

# ---- previous/next arrows and the course menu ----

def _nav_course():
    cms = [(71, "page", 1), (72, "label", 2), (73, "url", 3), (74, "resource", 4), (75, "quiz", 5),
           (76, "book", 6), (77, "page", 7), (78, "page", 8)]
    cmrows = [{"id": i, "section": 1, "instance": inst, "modname": mod, "visible": 1, "contextid": 900 + i,
               "visibleoncoursepage": 0 if i == 77 else 1} for i, mod, inst in cms]
    return _course(70,
        [{"id": 1, "section": 0, "name": "Intro", "summary": "", "sequence": "71,72,73,74", "visible": 1, "component": None},
         {"id": 2, "section": 1, "name": "Unit 1", "summary": "", "sequence": "75,76,77,78", "visible": 1, "component": None}],
        cmrows,
        pages={1: {"id": 1, "name": "First page", "intro": "", "content": "a"},
               7: {"id": 7, "name": "Stealth page", "intro": "", "content": "s"},
               8: {"id": 8, "name": "Last page", "intro": "", "content": "z"}},
        books={6: {"id": 6, "name": "The book", "intro": ""}},
        chapters={6: [{"id": 601, "bookid": 6, "pagenum": 1, "subchapter": 0, "title": "Ch", "content": "c", "hidden": 0}]},
        urls={3: {"id": 3, "name": "Ext link", "intro": "", "externalurl": "https://example.org/"}},
        labels={2: {"id": 2, "intro": "<p>Label text</p>"}},
        names={"resource:4": "Handout", "quiz:5": "Unit quiz"})

def _arrow(page, which):
    m = re.search(rf'<a class="arrow {which}" href="([^"]*)" title="([^"]*)"', page)
    return m.group(1), m.group(2)

def test_arrows_follow_course_order_over_readable_pages_only():
    b = build({70: _nav_course()})
    first, book, last = (b.pages[f"cm/{i}.html"].decode() for i in (71, 76, 78))
    assert _arrow(first, "prev") == ("/course/view.php?id=70", "Previous: Course home")
    assert _arrow(first, "next") == ("/mod/book/view.php?id=76", "Next: The book")    # skips label, url, file, quiz
    assert _arrow(book, "prev") == ("/mod/page/view.php?id=71", "Previous: First page")
    assert _arrow(book, "next") == ("/mod/page/view.php?id=78", "Next: Last page")    # skips the stealth page
    assert _arrow(last, "next") == ("/course/view.php?id=70", "Next: Course home")
    assert 'aria-label="Previous: The book"' in last
    assert 'class="arrow' not in b.pages["cm/77.html"].decode()                        # stealth: no arrows
    assert 'class="arrow' not in b.pages["course/70.html"].decode()

def test_mobile_bar_and_folding_menu_markup():
    page = build({70: _nav_course()}).pages["cm/76.html"].decode()
    assert '<nav class="pn" aria-label="Previous and next"><a href="/mod/page/view.php?id=71">&larr; Previous<span>First page</span></a>' in page
    assert 'Next &rarr;<span>Last page</span>' in page
    assert '<details class="cmenu-m"><summary>Course menu</summary>' in page and '<nav class="cmenu"' in page
    css = build({70: _nav_course()}).pages["assets/style.css"].decode()
    assert "@media (max-width:800px)" in css and ".cmenu,.arrow{display:none}" in css

def test_menu_lists_sections_highlights_current_and_greys_offline():
    b = build({70: _nav_course()})
    page = b.pages["cm/76.html"].decode()
    menu = page.split('<nav class="cmenu" aria-label="Course menu">')[1].split("</nav>")[0]
    assert '<a class="cm-home" href="/course/view.php?id=70">Course 70</a>' in menu
    assert "<h3>Intro</h3>" in menu and "<h3>Unit 1</h3>" in menu
    assert '<a href="/mod/book/view.php?id=76" aria-current="page">The book</a>' in menu
    assert '<a href="/mod/page/view.php?id=71">First page</a>' in menu
    assert '<a href="https://example.org/" rel="noopener" target="_blank">Ext link</a>' in menu
    assert '<a href="/mod/resource/view.php?id=74">Handout</a>' in menu
    assert '<li class="off">Unit quiz</li>' in menu
    assert "Label text" not in menu and "Stealth page" not in menu
    assert menu.count('aria-current="page"') == 1
    home = b.pages["course/70.html"].decode()
    assert '<a class="cm-home" href="/course/view.php?id=70" aria-current="page">Course 70</a>' in home
    assert 'class="wide"' in home and 'class="wide"' not in b.pages["index.html"].decode()

def test_generico_templates_reach_course_pages(fixture_json):
    from backupsite.render.rewrite import parse_generico
    cc = _one_section(80, [{"id": 81, "section": 1, "instance": 1, "modname": "page", "visible": 1, "contextid": 901}], "81",
                      pages={1: {"id": 1, "name": "P", "intro": "", "content": '{GENERICO:type="ailearningzone",category="Biz",embedid="e1"}'}})
    b = build_site(CFG, {80: cc}, Files(), "x", "2026-10-23T06:00:00Z", parse_generico(fixture_json("generico_learn.json")))
    assert 'src="https://view.genially.com/e1"' in b.pages["cm/81.html"].decode()

def test_cm_crumbs_end_with_the_page_name_as_plain_text():
    page = build({70: _nav_course()}).pages["cm/76.html"].decode()
    assert '<div class="crumbs"><a href="/">All courses</a> / <a href="/course/view.php?id=70">Course 70</a> / <span>The book</span></div>' in page

def test_menu_and_arrows_escape_activity_and_section_names():
    cc = _nav_course()
    cc.pages[1]["name"] = '<img src=x onerror=alert(1)> & "Q"'
    cc.sections[0]["name"] = "<b>Intro</b>"
    page = build({70: cc}).pages["cm/76.html"].decode()
    assert "<img src=x" not in page and "&lt;img src=x onerror=alert(1)&gt; &amp; &quot;Q&quot;" in page
    assert "<b>Intro</b>" not in page and "&lt;b&gt;Intro&lt;/b&gt;" in page

def test_menu_leaves_out_hidden_sections_and_hidden_activities():
    cc = _nav_course()
    cc.cms[0]["visible"] = 0                      # First page hidden
    cc.sections[1]["visible"] = 0                 # Unit 1 hidden
    page = build({70: cc}).pages["course/70.html"].decode()
    assert "First page" not in page and "Unit 1" not in page and "The book" not in page

def test_embed_ratio_box_applies_to_wrappers_not_video_players():
    from backupsite.render.templates import CSS
    assert "div.embed-responsive{" in CSS and "\n.embed-responsive{" not in CSS

# ---- access restrictions (availability) ----

from backupsite.render.site import _availability_hides

def _avail(op, c=1, **flags):
    return json.dumps({"op": op, "c": [{"type": "date", "d": ">=", "t": 1}] * c, **flags})

def test_availability_each_op_and_flag():
    assert _availability_hides(None) == (False, False)
    assert _availability_hides("") == (False, False)
    for op in ("&", "!|"):
        assert _availability_hides(_avail(op, 2, showc=[True, True])) == (False, False)    # greyed out, stays
        assert _availability_hides(_avail(op, 2, showc=[True, False])) == (True, False)    # any false hides
        assert _availability_hides(_avail(op, 2, showc=[False, False])) == (True, False)
        assert _availability_hides(_avail(op, 0, showc=[])) == (False, False)              # no conditions
    for op in ("|", "!&"):
        assert _availability_hides(_avail(op, 2, show=True)) == (False, False)
        assert _availability_hides(_avail(op, 2, show=False)) == (True, False)
        assert _availability_hides(_avail(op, 0, show=False)) == (False, False)            # no conditions

def test_availability_nested_flags_do_not_matter():
    inner_hide = {"op": "|", "c": [{"type": "date", "d": ">=", "t": 1}], "show": False}
    inner_and = {"op": "&", "c": [{"type": "date", "d": ">=", "t": 1}], "showc": [False]}
    assert _availability_hides(json.dumps({"op": "&", "c": [inner_hide, inner_and], "showc": [True, True]})) == (False, False)
    inner_show = {"op": "&", "c": [{"type": "date", "d": ">=", "t": 1}], "showc": [True]}
    assert _availability_hides(json.dumps({"op": "|", "c": [inner_show], "show": False})) == (True, False)

def test_availability_malformed_fails_closed():
    for raw in ("{not json", "[]", '"x"', "null", json.dumps({"op": "?", "c": []}), json.dumps({"op": "&", "c": {}}),
                json.dumps({"op": "&", "c": [{}]}),                       # showc missing
                json.dumps({"op": "&", "c": [{}], "showc": [True, True]}),  # showc length mismatch
                json.dumps({"op": "!|", "c": [{}], "showc": [1]}),         # not a bool
                json.dumps({"op": "|", "c": [{}]}),                       # show missing
                json.dumps({"op": "!&", "c": [{}], "show": "false"})):
        assert _availability_hides(raw) == (True, True), raw

def _restricted_course(cm_avail=None, sec_avail=None):
    c = Course(90, "r90", "Restricted", "", 5, "Cat", (5,), 1, 1)
    return CourseContent(c,
        sections=[{"id": 1, "section": 0, "name": "Open", "summary": "", "sequence": "1,2,3", "visible": 1, "component": None},
                  {"id": 2, "section": 1, "name": "Locked unit", "summary": "", "sequence": "4", "visible": 1, "component": None,
                   "availability": sec_avail}],
        cms=[{"id": 1, "section": 1, "instance": 1, "modname": "page", "visible": 1, "contextid": 1},
             {"id": 2, "section": 1, "instance": 2, "modname": "page", "visible": 1, "contextid": 2, "availability": cm_avail},
             {"id": 3, "section": 1, "instance": 3, "modname": "page", "visible": 1, "contextid": 3},
             {"id": 4, "section": 2, "instance": 4, "modname": "page", "visible": 1, "contextid": 4}],
        pages={i: {"id": i, "name": n, "intro": "", "content": "x"}
               for i, n in ((1, "Alpha"), (2, "Secret page"), (3, "Gamma"), (4, "Unit page"))},
        books={}, chapters={}, urls={}, labels={}, names={})

def test_activity_hidden_by_restriction_is_left_out_everywhere():
    b = build({90: _restricted_course(cm_avail=_avail("&", 1, showc=[False]))})
    allhtml = b"".join(v for k, v in b.pages.items() if k.endswith(".html")).decode()
    assert "Secret page" not in allhtml and "cm/2.html" not in b.pages
    assert "2" not in json.loads(b.pages["urlmap.json"])["cms"]
    assert _arrow(b.pages["cm/1.html"].decode(), "next")[0] == "/mod/page/view.php?id=3"   # arrows skip it
    assert (b.restricted_hidden, b.availability_malformed) == (1, 0)

def test_greyed_out_restriction_keeps_the_activity():
    b = build({90: _restricted_course(cm_avail=_avail("|", 1, show=True))})
    assert "cm/2.html" in b.pages and "Secret page" in b.pages["course/90.html"].decode()
    assert b.restricted_hidden == 0

def test_section_hidden_by_restriction_hides_its_activities():
    b = build({90: _restricted_course(sec_avail=_avail("!&", 1, show=False))})
    allhtml = b"".join(v for k, v in b.pages.items() if k.endswith(".html")).decode()
    assert "Locked unit" not in allhtml and "Unit page" not in allhtml and "cm/4.html" not in b.pages
    assert "4" not in json.loads(b.pages["urlmap.json"])["cms"]
    assert b.restricted_hidden == 1

def test_malformed_restriction_hides_and_is_counted():
    b = build({90: _restricted_course(cm_avail="{oops")})
    assert "cm/2.html" not in b.pages and (b.restricted_hidden, b.availability_malformed) == (1, 1)

def test_content_without_availability_field_is_unrestricted(fixture_json):
    cc = from_json(fixture_json("bus101.json"))
    assert not any("availability" in r for r in cc.sections + cc.cms)       # cached before the field existed
    b = build({cc.course.id: cc})
    assert b.restricted_hidden == 0

# ---- CSP: no inline script on copy pages ----

def test_index_loads_search_from_an_asset_with_no_inline_script():
    b = build({70: _nav_course()})
    idx = b.pages["index.html"].decode()
    assert '<script src="/_backup/assets/search.js" defer></script>' in idx
    assert not re.search(r"<script(?![^>]*\bsrc=)[^>]*>", idx)                 # every <script> has a src
    assert not re.search(r"\son[a-z]+\s*=", idx)                               # no inline event handlers
    js = b.pages["assets/search.js"].decode()
    assert 'getElementById("q")' in js and 'addEventListener("input"' in js and "li.c" in js
    assert 'querySelectorAll("section.cat")' in js        # a subject with no match is hidden, heading and all
    for key, body in b.pages.items():
        if key.endswith(".html"):
            assert not re.search(r"<script(?![^>]*\bsrc=)[^>]*>", body.decode()), key

# Real restrictions (2026-10-30): role conditions never hide in the copy.
BUS204_SECTION = '{"op":"&","c":[{"type":"role","id":5}],"showc":[false]}'
BUS204_LABEL = '{"op":"&","c":[{"type":"role","id":6}],"showc":[false]}'
COMPLETION_SHOWN = '{"op":"&","c":[{"type":"completion","cm":12345,"e":1}],"showc":[true]}'
COMPLETION_HIDDEN = '{"op":"&","c":[{"type":"completion","cm":12345,"e":1}],"showc":[false]}'
ROLE_AND_COMPLETION_HIDDEN = '{"op":"&","c":[{"type":"role","id":5},{"type":"completion","cm":12345,"e":1}],"showc":[false,false]}'
OR_ROLES_ONLY = '{"op":"|","c":[{"type":"role","id":5},{"type":"role","id":6}],"show":false}'

def test_role_restrictions_never_hide():
    assert _availability_hides(BUS204_SECTION) == (False, False)
    assert _availability_hides(BUS204_LABEL) == (False, False)
    assert _availability_hides(OR_ROLES_ONLY) == (False, False)
    assert _availability_hides(COMPLETION_SHOWN) == (False, False)
    assert _availability_hides(COMPLETION_HIDDEN) == (True, False)
    assert _availability_hides(ROLE_AND_COMPLETION_HIDDEN) == (True, False)
    # a role condition shown greyed out next to a hidden completion one still hides; a hidden role next to a shown one doesn't
    assert _availability_hides('{"op":"&","c":[{"type":"role","id":5},{"type":"completion","cm":1,"e":1}],"showc":[false,true]}') == (False, False)
    assert _availability_hides('{"op":"!|","c":[{"type":"role","id":5},{"type":"date","d":">=","t":1}],"showc":[true,false]}') == (True, False)
    # | / !& with show false hides when any condition isn't a role, and a nested tree is not a role
    assert _availability_hides('{"op":"!&","c":[{"type":"role","id":5},{"type":"date","d":">=","t":1}],"show":false}') == (True, False)
    assert _availability_hides('{"op":"&","c":[{"op":"|","c":[{"type":"role","id":5}],"show":true}],"showc":[false]}') == (True, False)
    assert _availability_hides('{"op":"|","c":[{"op":"&","c":[{"type":"role","id":5}],"showc":[true]}],"show":false}') == (True, False)

def test_role_restricted_section_and_activity_stay_in_the_copy():
    b = build({90: _restricted_course(cm_avail=BUS204_LABEL, sec_avail=BUS204_SECTION)})
    course = b.pages["course/90.html"].decode()
    assert "Secret page" in course and "Locked unit" in course and "Unit page" in course
    assert "cm/2.html" in b.pages and "cm/4.html" in b.pages and b.restricted_hidden == 0
    b = build({90: _restricted_course(sec_avail=COMPLETION_HIDDEN)})
    assert "cm/4.html" not in b.pages and b.restricted_hidden == 1
