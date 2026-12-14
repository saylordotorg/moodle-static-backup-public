import pathlib
from backupsite.gate import GateContext, run_gate, source_markers
from backupsite.render.site import SiteBuild
from backupsite.render.templates import css, shell
from backupsite.render.theme import DEFAULT_THEME, THEME_SQL, Theme, logo_file, parse_theme, sanitize_footer

FIX = pathlib.Path(__file__).parent / "fixtures"
LIVE = {"brandcolor": "#152233", "brandcolorsecond": "#f87c12", "buttonscolor": "#f87c12", "linkcolor": "#185fa5",
        "headingscolor": "#152233", "pagebgcolor": "#fafbfc", "sidebgcolor": "#152233", "navdrawertextcolor": "#ffffff",
        "navdrawerlink": "#1e3347", "navdraweractivecolor": "#f87c12", "headerheight": "64px",
        "fonttype": '"Open Sans", Arial, sans-serif', "logo": "/saylor-university-logo.svg"}

def rows(d): return [{"name": k, "value": v} for k, v in d.items()]

def test_sql_is_an_allowlist_without_customcss():
    assert "customcss" not in THEME_SQL and "name IN (" in THEME_SQL and "LIKE" not in THEME_SQL
    assert "'footnote'" in THEME_SQL and "'fonttype'" in THEME_SQL and "'logo'" in THEME_SQL

def test_live_values_parse_and_reach_the_css():
    t = parse_theme(rows(LIVE))
    assert t == DEFAULT_THEME
    c = css(t)
    for v in ("--brand:#152233", "--accent:#f87c12", "--link:#185fa5", "--heading:#152233", "--page-bg:#fafbfc",
              '--font:"Open Sans", Arial, sans-serif',
              "--header-h:64px"):
        assert v in c

def test_invalid_values_fall_back_to_the_defaults():
    t = parse_theme(rows({"brandcolor": "red", "linkcolor": "#12345;}x{", "fonttype": "Evil</style><script>",
                          "headerheight": "64em", "pagebgcolor": "", "customcss": "body{x}", "sidebgcolor": "#abc"}))
    assert (t.brandcolor, t.linkcolor, t.fonttype, t.headerheight, t.pagebgcolor) == (
        "#152233", "#185fa5", DEFAULT_THEME.fonttype, "64px", "#fafbfc")
    assert t.sidebgcolor == "#abc"
    assert parse_theme(rows({"headerheight": "500px"})).headerheight == "64px"
    assert parse_theme(rows({"logo": ""})).logo == ""

def test_open_sans_link_only_when_the_font_names_it():
    page = shell("T", "<p>x</p>", "Saylor Learn", "2026-10-23T06:00:00Z").decode()
    assert 'href="https://fonts.googleapis.com/css2?family=Open+Sans:wght@400;600;700&family=Raleway:wght@600;700&display=swap"' in page
    assert '--head-font:Raleway,"Open Sans"' in css(DEFAULT_THEME)
    other = shell("T", "", "S", "2026-10-23T06:00:00Z", theme=Theme(fonttype="Georgia, serif")).decode()
    assert "fonts.googleapis" not in other
    assert "Raleway" not in css(Theme(fonttype="Georgia, serif"))

def test_header_shows_the_logo_or_the_site_name_and_keeps_the_banner_slot():
    with_logo = shell("T", "", "Saylor Learn", "2026-10-23T06:00:00Z", logo="svg").decode()
    assert '<header><a href="/"><img src="/_backup/assets/logo.svg" alt="Saylor University" height="36">' in with_logo
    plain = shell("T", "", "Saylor Learn", "2026-10-23T06:00:00Z").decode()
    assert '<header><a href="/">Saylor Learn: backup copy</a></header>' in plain
    for p in (with_logo, plain):
        assert "<body>\n<!--BACKUP_BANNER-->\n<header>" in p and "<script" not in p and "<svg" not in p

def test_banner_stands_out_from_the_navy_header_as_an_orange_strip():
    # Like saylor.org's own outage banner: the accent color, navy text (6:1 contrast; white on this orange fails AA).
    c = css(DEFAULT_THEME)
    assert ".bk-banner{position:sticky;top:0;z-index:9;background:var(--accent);color:var(--brand);font-weight:600;" in c
    assert ".bk-banner a{color:var(--brand)}" in c

def test_navy_header_and_light_drawer_like_the_live_site():
    # Tom, 2026-11-05: a darker header bar, as on Learn's login page. The logo is drawn white on it.
    c = css(DEFAULT_THEME)
    assert "header{background:var(--brand);color:#fff;" in c and "box-shadow:0 2px 6px rgba(0,0,0,.25)" in c
    assert "header img{height:36px;width:auto;display:block;filter:brightness(0) invert(1)}" in c
    assert "padding:12px;background:#fff;border:1px solid #e1e4e8" in c and "--drawer-bg" not in c
    assert ".cmenu h3,.cmenu-m h3{font-size:16px;font-weight:600;color:var(--brand);background:#e8edf5" in c and "uppercase" not in c
    assert "color:#fff!important;background:var(--brand)}" in c                       # current page: navy box, white text
    assert ".alert-primary,.alert-info{color:#1d2125;background:#e8edf5;border:0;border-left:4px solid var(--brand);" in c

def test_accent_text_is_navy_for_contrast():
    c = css(DEFAULT_THEME)
    assert "background:var(--accent);color:var(--brand)" in c          # arrows: white on #f87c12 fails AA
    assert ".btn-primary{background:var(--accent);border-color:var(--accent);color:var(--brand)}" in c
    assert ":focus-visible{outline:3px solid var(--brand)" in c

def test_bootstrap_subset_used_by_the_templates_is_present():
    c = css(DEFAULT_THEME)
    for sel in (".container{", ".alert-primary,.alert-info{", ".card-header{", ".card-body{", ".btn-sm{", ".text-center{",
                ".bg-primary{background:var(--brand)", ".d-flex{", ".justify-content-around{", ".my-2{", ".mb-1{",
                ".py-1{", ".list-group-item{", "div.embed-responsive{"):
        assert sel in c, sel

def test_footer_is_sanitized():
    h = sanitize_footer('<p style="color:#fff" onmouseover="x()"><a href="https://learn.saylor.org/my/" ONCLICK=\'y()\'>My</a>'
                        '<a href=" jav&#x61;script:alert(1)">J</a><a href="data:text/html,x">D</a>'
                        '<a href="https://learn.saylor.org/user/profile.php?id=2">Me</a></p><script>z()</script>'
                        '<iframe src="https://evil.example"></iframe><style>body{}</style>', ("learn.saylor.org",))
    assert 'href="/my/"' in h and ">My</a>" in h
    for bad in ("onmouseover", "ONCLICK", "script", "data:", "iframe", "<style", "style=", "profile.php"):
        assert bad not in h, bad
    assert 'href="/_backup/offline.html">Me</a>' in h

def test_footer_with_a_contact_address_passes_the_gate():
    foot = sanitize_footer('<p><a href="mailto:help@saylor.org">help@saylor.org</a> <a href="https://learn.saylor.org/admin/">A</a></p>',
                           ("learn.saylor.org",))
    page = shell("T", "<p>x</p>", "S", "2026-10-23T06:00:00Z", theme=Theme(footnote=foot))
    build = SiteBuild({"course/1.html": page}, {}, 0, 0)
    ctx = GateContext({1}, set(), None, False, (), "learn.saylor.org", source_markers([foot]))
    assert run_gate(build, ctx).ok, run_gate(build, ctx).failures
    assert not run_gate(build, GateContext({1}, set(), None, False, (), "learn.saylor.org")).ok   # unlisted: blocks

def test_logo_file_accepts_the_live_svg_and_png_only():
    svg = (FIX / "saylor-university-logo.svg").read_bytes()
    assert logo_file("saylor-university-logo.svg", svg) == ("svg", svg)
    assert logo_file("logo.png", b"\x89PNG\r\n\x1a\n...") == ("png", b"\x89PNG\r\n\x1a\n...")
    assert logo_file("logo.png", b"<svg>") is None
    assert logo_file("logo.gif", b"GIF89a") is None and logo_file("logo.svg", None) is None
    for bad in (b'<svg><script>1</script></svg>', b'<svg onload="x()"></svg>', b'<svg><image href="https://x/y.png"/></svg>',
                b'<svg><foreignObject></foreignObject></svg>', b'<svg><a xlink:href="javascript:1"/></svg>',
                b'<svg style="background:url(https://x)"></svg>'):
        assert logo_file("l.svg", bad) is None, bad

def test_bus101_preview_renders_with_the_theme(fixture_json):
    from backupsite.extract import from_json
    from tests.test_site import CFG, Files
    from backupsite.render.site import build_site
    cc = from_json(fixture_json("bus101.json"))
    svg = (FIX / "saylor-university-logo.svg").read_bytes()
    b = build_site(CFG, {cc.course.id: cc}, Files(), "x", "2026-10-23T06:00:00Z", theme=DEFAULT_THEME, logo=("svg", svg))
    assert b.pages["assets/logo.svg"] == svg
    home = b.pages[f"course/{cc.course.id}.html"].decode()
    assert 'src="/_backup/assets/logo.svg"' in home and "<script" not in home
    assert len(b.pages["assets/style.css"]) < 16_000

FOOTER_PAYLOADS = ['<scr<input>ipt>alert(1)</scr<input>ipt>', '<img/onerror=alert(1) src=x>', '<a/href="javascript:alert(1)">x</a>',
                   '<a title=">" onclick="alert(1)">x</a>', '<a href="jav&#x61;script:alert(1)">x</a>',
                   '<a href=" java\tscript:alert(1)">x</a>', '<a href="&#106;&#97;vascript&colon;alert(1)">x</a>',
                   '<a href="data:text/html,<script>alert(1)</script>">x</a>', '<svg><script>alert(1)</script></svg>',
                   '<p><style>@import "https://x"</style><b>open', '<a href="vbscript:x" onmouseover=y>x</a>']

def test_footer_bypass_payloads_come_out_inert():
    from html.parser import HTMLParser
    for p in FOOTER_PAYLOADS:
        out = sanitize_footer(p, ("learn.saylor.org",))
        tags = []
        class P(HTMLParser):
            def handle_starttag(self, tag, attrs): tags.append((tag, attrs))
        P().feed(out)
        for tag, attrs in tags:
            assert tag in {"a", "p", "br", "span", "strong", "b", "em", "i", "ul", "ol", "li", "small"}, (p, out)
            for k, v in attrs:
                assert k in ("href", "title") and "script" not in v.lower() and "data:" not in v.lower(), (p, out)
        assert "<script" not in out.lower() and "<img" not in out and "<style" not in out, (p, out)

def test_footer_keeps_text_and_safe_links_and_closes_open_tags():
    out = sanitize_footer('<p class="x" style="color:red">A &amp; B <a href="https://learn.saylor.org/course/view.php?id=7" title="T">C</a>'
                          ' <a href="mailto:help@saylor.org">M</a> <a href="https://example.org/a?b=1&amp;c=2">E</a><b>open',
                          ("learn.saylor.org",))
    assert out == ('<p>A &amp; B <a href="/course/view.php?id=7" title="T">C</a> <a href="mailto:help@saylor.org">M</a> '
                   '<a href="https://example.org/a?b=1&amp;c=2">E</a><b>open</b></p>')

SVG_PAYLOADS = [b'<svg xmlns="http://www.w3.org/2000/svg"><s:script xmlns:s="http://www.w3.org/2000/svg">alert(1)</s:script></svg>',
                b'<svg xmlns="http://www.w3.org/2000/svg"><h:script xmlns:h="http://www.w3.org/1999/xhtml">alert(1)</h:script></svg>',
                b'<svg xmlns="http://www.w3.org/2000/svg"><a><set attributeName="href" to="javascript&#58;alert(1)"/></a></svg>',
                b'<svg xmlns="http://www.w3.org/2000/svg"><style>@import "https://x/y.css";</style></svg>',
                b'<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0" onload="x()"/></svg>',
                b'<svg xmlns="http://www.w3.org/2000/svg"><use href="https://x/y.svg#a"/></svg>',
                b'<svg xmlns="http://www.w3.org/2000/svg" xmlns:x="http://www.w3.org/1999/xlink"><use x:href="data:image/svg+xml,x"/></svg>',
                b'<svg xmlns="http://www.w3.org/2000/svg"><rect fill="url(https://x/y#a)"/></svg>',
                b'<svg xmlns="http://www.w3.org/2000/svg"><rect style="fill:url( \'https://x\' )"/></svg>',
                b'<svg xmlns="http://www.w3.org/2000/svg"><animate attributeName="x"/></svg>',
                b'<svg xmlns="http://www.w3.org/2000/svg"><foreignObject/></svg>',
                b'<?xml-stylesheet href="https://x/y.css"?><svg xmlns="http://www.w3.org/2000/svg"/>',
                b'<!DOCTYPE svg [<!ENTITY a "b">]><svg xmlns="http://www.w3.org/2000/svg">&a;</svg>',
                b'<svg><path d="M0 0"/></svg>', b'<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"></svg>']

def test_svg_logo_bypass_payloads_are_refused():
    for p in SVG_PAYLOADS:
        assert logo_file("l.svg", p) is None, p

def test_svg_logo_allows_internal_references():
    ok = (b'<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">'
          b'<defs><linearGradient id="g"><stop offset="0"/></linearGradient><path id="p" d="M0 0"/></defs>'
          b'<rect fill="url(#g)"/><use xlink:href="#p"/><text>Hi</text></svg>')
    assert logo_file("l.svg", ok) == ("svg", ok)
