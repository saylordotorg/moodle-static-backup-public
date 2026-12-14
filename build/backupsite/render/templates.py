import functools
import html
from datetime import datetime, timezone
from zoneinfo import ZoneInfo
from .theme import DEFAULT_THEME, Theme

esc = lambda s: html.escape(s or "")

# Open Sans for text and Raleway for headings, as on learn.saylor.org (Tom, 2026-11-05: the copy should look like Learn).
FONT_LINK = '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Open+Sans:wght@400;600;700&family=Raleway:wght@600;700&display=swap">'

# Bootstrap classes the site's Generico templates and course text use, so they look as they do on Moodle.
BOOTSTRAP = """.container{max-width:1140px;margin:0 auto;padding:0 15px}.row{display:flex;flex-wrap:wrap;margin:0 -15px}
.row>[class*="col-"]{padding:0 15px;width:100%}@media (min-width:576px){.col-sm-6{flex:0 0 50%;max-width:50%}}
@media (min-width:768px){.col-md-6{flex:0 0 50%;max-width:50%}}@media (min-width:992px){.col-lg-3{flex:0 0 25%;max-width:25%}
.col-lg-4{flex:0 0 33.333%;max-width:33.333%}.col-lg-5{flex:0 0 41.667%;max-width:41.667%}}
.alert{position:relative;padding:12px 16px;margin:16px 0;border:1px solid transparent;border-radius:6px}
.alert-primary,.alert-info{color:#1d2125;background:#e8edf5;border:0;border-left:4px solid var(--brand);border-radius:4px;padding:16px 20px}
.alert-success{color:#145c2e;background:#e3f4e8;border-color:#c3e6cb}.alert-warning{color:#6b4100;background:#fff4e0;border-color:#ffe2ad}
.card:has(>.card-body,>.card-header){padding:0;overflow:hidden}.card-header{padding:10px 16px;border-bottom:1px solid #e1e4e8;background:#f5f6f8}
.card-body{padding:16px}.card-title{margin-top:0}.lead{font-size:1.2rem}.small{font-size:85%}
.btn{display:inline-block;font-weight:600;text-align:center;text-decoration:none;padding:8px 16px;border:1px solid transparent;border-radius:6px;line-height:1.4}
.btn-primary{background:var(--accent);border-color:var(--accent);color:var(--brand)}.btn-primary:hover{filter:brightness(.92)}
.btn-secondary{background:#e3e6ea;border-color:#ced4da;color:#1d2125}.btn-outline-primary{border-color:var(--brand);color:var(--brand)}
.btn-sm{padding:4px 10px;font-size:14px}.text-center{text-align:center}.text-left{text-align:left}.text-white{color:#fff!important}
.text-muted{color:#6b7280}.text-dark{color:#1d2125}.bg-primary{background:var(--brand)!important;color:#fff}.bg-light{background:#f5f6f8}
.bg-primary a{color:#fff}.rounded{border-radius:6px}.border{border:1px solid #dee2e6}.shadow-sm{box-shadow:0 1px 2px rgba(0,0,0,.08)}
.overflow-hidden{overflow:hidden}.position-relative{position:relative}.w-100{width:100%}
.d-flex{display:flex}.d-inline-flex{display:inline-flex}.d-inline-block{display:inline-block}.flex-column{flex-direction:column}
.flex-nowrap{flex-wrap:nowrap}.justify-content-around{justify-content:space-around}.justify-content-between{justify-content:space-between}
.justify-content-start{justify-content:flex-start}.align-items-center{align-items:center}.align-items-start{align-items:flex-start}
.align-items-stretch{align-items:stretch}.list-group{list-style:none;padding:0;margin:0}.list-group-item{padding:6px 12px;border-bottom:1px solid #eef0f2}
.list-group-flush .list-group-item:last-child{border-bottom:0}
.m-0{margin:0}.mb-0{margin-bottom:0}.mb-1{margin-bottom:4px}.mb-2{margin-bottom:8px}.mb-3{margin-bottom:16px}.mb-4{margin-bottom:24px}
.mb-5{margin-bottom:48px}.mt-2{margin-top:8px}.mt-4{margin-top:24px}.mr-1,.me-1{margin-right:4px}.mr-2,.me-2{margin-right:8px}
.my-2{margin-top:8px;margin-bottom:8px}.my-4{margin-top:24px;margin-bottom:24px}.my-5{margin-top:48px;margin-bottom:48px}.my-auto{margin-top:auto;margin-bottom:auto}
.p-0{padding:0}.p-2{padding:8px}.p-3{padding:16px}.py-1{padding-top:4px;padding-bottom:4px}.py-2{padding-top:8px;padding-bottom:8px}.pl-1{padding-left:4px}
@media (min-width:768px){.my-md-3{margin-top:16px;margin-bottom:16px}.flex-md-row{flex-direction:row}.justify-content-md-around{justify-content:space-around}
.align-items-md-center{align-items:center}.align-items-md-stretch{align-items:stretch}}"""

def css(t: Theme = DEFAULT_THEME) -> str:
    """The stylesheet for one build: the live theme's colors and font as CSS variables, then the rules that use them.
    Text on the orange accent is navy: white on #f87c12 is 2.7:1 and fails WCAG AA; navy on it is 6:1. The live
    drawer is light (the theme's dark sidebar colors aren't what Learn shows), so the menu uses white and --brand."""
    font = t.fonttype + ("" if "sans-serif" in t.fonttype else ",sans-serif")
    head = ("Raleway," if t.open_sans else "") + font
    return f""":root{{--brand:{t.brandcolor};--accent:{t.buttonscolor};--link:{t.linkcolor};--heading:{t.headingscolor};--page-bg:{t.pagebgcolor};
--font:{font};--head-font:{head};--header-h:{t.headerheight};--line:#e5e7eb;--tint:#fff1e6}}
*{{box-sizing:border-box}}body{{margin:0;font-family:var(--font);color:#1d2125;background:var(--page-bg);line-height:1.55}}
a{{color:var(--link)}}h1,h2,h3,h4{{color:var(--heading);font-family:var(--head-font);font-weight:700}}:focus-visible{{outline:3px solid var(--brand);outline-offset:2px}}
.bk-banner{{position:sticky;top:0;z-index:9;background:var(--accent);color:var(--brand);font-weight:600;padding:12px 16px;font-size:15px}}
.bk-banner a{{color:var(--brand)}}.bk-note{{font-size:14px;margin-top:4px}}
header{{background:var(--brand);color:#fff;height:var(--header-h);padding:0 16px;display:flex;align-items:center;box-shadow:0 2px 6px rgba(0,0,0,.25);position:relative;z-index:6}}
header a{{color:#fff;text-decoration:none;font-weight:600;display:flex;align-items:center;gap:12px}}
header img{{height:36px;width:auto;display:block;filter:brightness(0) invert(1)}}
header .bk-label{{font-size:13px;font-weight:600;color:var(--brand);background:var(--accent);border-radius:12px;padding:2px 10px}}
main{{max-width:960px;margin:0 auto;padding:16px}}h1{{font-size:1.9rem}}h2{{font-size:1.3rem;margin-top:1.6em;border-bottom:1px solid var(--line);padding-bottom:6px}}
.card{{background:#fff;border:1px solid var(--line);border-radius:8px;padding:16px;margin:12px 0;overflow-x:auto}}
ul.acts{{list-style:none;padding:0}}ul.acts li{{padding:8px 0;border-bottom:1px solid #f0f0f0}}
ul.acts a{{color:var(--brand);font-weight:600;text-decoration:none}}ul.acts a:hover{{text-decoration:underline;text-decoration-color:var(--accent)}}.off{{color:#6b7280}}
.tag{{font-size:12px;font-weight:600;color:var(--brand);background:var(--tint);padding:2px 8px;border-radius:10px;margin-right:8px}}.noimg{{color:#6b7280;font-style:italic}}
img,iframe,video{{max-width:100%;height:auto}}input#q{{width:100%;margin:8px 0 4px;padding:14px 20px 14px 46px;font:inherit;font-size:16px;border:1px solid #d7dfe3;border-radius:28px;
background:#fff url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='18' height='18' fill='none' stroke='%236a737b' stroke-width='2'%3E%3Ccircle cx='8' cy='8' r='6'/%3E%3Cpath d='m13 13 4 4'/%3E%3C/svg%3E") no-repeat 18px center;
box-shadow:0 1px 3px rgba(0,0,0,.06)}}input#q:focus{{outline:none;border-color:var(--accent);box-shadow:0 0 0 3px var(--tint)}}
body{{overflow-x:clip}}.hero{{margin:-16px calc(50% - 50vw) 8px;padding:24px 16px;background:linear-gradient(135deg,var(--brand) 0%,#1f2f45 60%,#2a3d57 100%);color:#fff}}
.hero-in{{max-width:928px;margin:0 auto;border-left:5px solid var(--accent);padding-left:20px}}
.hero h1{{color:#fff;font-size:2rem;margin:0 0 12px}}
.hero input#q{{margin:0;border-color:transparent;box-shadow:0 4px 14px rgba(0,0,0,.25)}}
@media (max-width:600px){{.hero{{padding:18px 16px}}.hero h1{{font-size:1.6rem}}}}
.cat h2{{border-bottom:2px solid var(--line);position:relative}}.cat h2::after{{content:"";position:absolute;left:0;bottom:-2px;width:56px;height:2px;background:var(--accent)}}
ul.cl{{list-style:none;padding:0;margin:12px 0;display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:10px}}
ul.cl a{{display:flex;align-items:center;gap:10px;height:100%;background:#fff;border:1px solid var(--line);border-radius:8px;padding:14px 16px;
color:var(--brand);font-weight:600;text-decoration:none;transition:border-color .15s,box-shadow .15s}}
ul.cl a::after{{content:"\\2192";margin-left:auto;color:var(--accent);font-weight:700}}
ul.cl a:hover,ul.cl a:focus-visible{{border-color:var(--accent);box-shadow:0 2px 8px rgba(21,34,51,.08)}}
.crumbs{{font-size:14px}}.crumbs a{{color:var(--brand);font-weight:600}}.toc .sub{{margin-left:18px}}
div.embed-responsive{{position:relative;width:100%;padding-top:56.25%;overflow:hidden}}div.embed-responsive iframe,div.embed-responsive .embed-responsive-item{{position:absolute;inset:0;width:100%;height:100%;border:0}}
.youtube-video iframe{{width:100%;height:auto;aspect-ratio:16/9;border:0}}footer{{max-width:960px;margin:24px auto;padding:0 16px;color:#6b7280;font-size:13px}}
.foot-links{{margin-bottom:8px}}.foot-links a{{color:var(--link)}}
main.wide{{max-width:1240px;padding:16px 56px}}.layout{{display:grid;grid-template-columns:260px minmax(0,1fr);gap:24px;align-items:start}}
.cmenu{{position:sticky;top:calc(var(--header-h) + 8px);max-height:calc(100vh - var(--header-h) - 24px);overflow-y:auto;font-size:14px;margin-top:12px;
padding:12px;background:#fff;border:1px solid #e1e4e8;border-radius:8px}}
.cmenu h3,.cmenu-m h3{{font-size:16px;font-weight:600;color:var(--brand);background:#e8edf5;border-radius:6px;padding:6px 10px;margin:14px 0 6px}}
.cmenu ul,.cmenu-m ul{{list-style:none;padding:0;margin:0}}.cmenu li,.cmenu-m li{{padding:3px 6px;border-radius:4px}}
.cmenu a,.cmenu-m a{{text-decoration:none;color:#1d2125}}.cm-home{{font-weight:700;display:block;color:var(--brand)!important}}
.cmenu a:hover,.cmenu-m a:hover{{text-decoration:underline}}
.cmenu a[aria-current],.cmenu-m a[aria-current]{{font-weight:600;display:block;margin:0 -6px;padding:4px 6px;border-radius:6px;color:#fff!important;background:var(--brand)}}
.cmenu li.off,.cmenu-m li.off{{color:#6b7280}}.cmenu-m{{display:none}}
.arrow{{position:fixed;top:50%;transform:translateY(-50%);width:44px;height:44px;border-radius:50%;background:var(--accent);color:var(--brand);
display:flex;align-items:center;justify-content:center;font-size:28px;font-weight:700;line-height:1;text-decoration:none;box-shadow:0 2px 6px rgba(0,0,0,.25);z-index:5}}
.arrow.prev{{left:8px}}.arrow.next{{right:8px}}.arrow:hover,.arrow:focus{{filter:brightness(.9)}}
.pn{{display:none;justify-content:space-between;gap:12px;margin:20px 0}}.pn a{{flex:1;background:#fff;border:1px solid #e1e4e8;border-left:4px solid var(--accent);border-radius:8px;padding:10px 12px;text-decoration:none;font-weight:600}}
.pn a span{{display:block;font-weight:400;font-size:14px;color:#1d2125;overflow-wrap:anywhere}}.pn a.nx{{text-align:right;border-left-width:1px;border-right:4px solid var(--accent)}}
@media (max-width:800px){{main.wide{{padding:16px}}.layout{{display:block}}.cmenu,.arrow{{display:none}}.pn{{display:flex}}
.cmenu-m{{display:block;background:#fff;border:1px solid #e1e4e8;border-radius:8px;padding:8px 12px;margin:8px 0}}.cmenu-m summary{{font-weight:600;cursor:pointer}}}}
""" + BOOTSTRAP

CSS = css()

EASTERN = ZoneInfo("America/New_York")

@functools.cache
def local_time(iso_utc: str) -> str:
    """'2026-10-23T06:00:00Z' -> 'Oct 23, 2026, 2:00 AM EDT' (times shown to people are America/New_York)."""
    t = datetime.fromisoformat(iso_utc)
    t = (t if t.tzinfo else t.replace(tzinfo=timezone.utc)).astimezone(EASTERN)
    return f"{t:%b} {t.day}, {t.year}, {t.hour % 12 or 12}:{t:%M} {'AM' if t.hour < 12 else 'PM'} {t:%Z}"

def shell(title: str, body: str, site_name: str, built_at: str, wide: bool = False, theme: Theme = DEFAULT_THEME,
          logo: str | None = None) -> bytes:
    """logo is the logo's extension when the build has assets/logo.<ext>; without one the header is the site name."""
    brand = (f'<img src="/_backup/assets/logo.{logo}" alt="Saylor University" height="36"><span class="bk-label">Backup copy</span>'
             if logo else f"{esc(site_name)}: backup copy")
    foot = f'<div class="foot-links">{theme.footnote}</div>' if theme.footnote else ""
    return f"""<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>{esc(title)} | {esc(site_name)} (backup)</title>{FONT_LINK if theme.open_sans else ""}<link rel="stylesheet" href="/_backup/assets/style.css"></head><body>
<!--BACKUP_BANNER-->
<header><a href="/">{brand}</a></header>
<main{' class="wide"' if wide else ""}>{body}</main>
<footer>{foot}Backup copy of course content, built {esc(local_time(built_at))}.</footer></body></html>""".encode()

OFFLINE_LABELS = {"quiz": "Quiz", "assign": "Assignment", "forum": "Forum", "coursecertificate": "Certificate",
                  "lti": "External tool", "h5pactivity": "Interactive activity", "scorm": "Interactive package",
                  "glossary": "Glossary", "folder": "Folder", "url": "Link"}

def offline_item(modname: str, name: str) -> str:
    label = OFFLINE_LABELS.get(modname, modname.title())
    return f'<li class="off"><span class="tag">{esc(label)}: offline during maintenance</span>{esc(name)}</li>'
