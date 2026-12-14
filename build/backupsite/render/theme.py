import html as htmlmod
import re
import urllib.parse
import xml.etree.ElementTree as ET
from html.parser import HTMLParser
from dataclasses import dataclass, fields, replace
from .rewrite import RewriteContext, _offline_admin, rewrite_html

# The live theme's look (theme_catawesome on both sites), read per build. An explicit allowlist: customcss and any other
# setting never leave Moodle.
THEME_KEYS = ("brandcolor", "brandcolorsecond", "buttonscolor", "linkcolor", "headingscolor", "pagebgcolor", "sidebgcolor",
              "navdrawertextcolor", "navdrawerlink", "navdraweractivecolor", "headerheight", "fonttype", "logo", "footnote")
THEME_SQL = ("SELECT name, value FROM mdl_config_plugins WHERE plugin = 'theme_catawesome' AND name IN ("
             + ", ".join(f"'{k}'" for k in THEME_KEYS) + ")")
LOGO_SQL = """SELECT contenthash, filename, mimetype, filesize FROM mdl_files
  WHERE contextid = 1 AND component = 'theme_catawesome' AND filearea = 'logo' AND filename <> '.' ORDER BY id DESC"""
LOGO_TYPES = {"svg": "image/svg+xml", "png": "image/png"}
LOGO_MAX = 1_000_000

@dataclass(frozen=True)
class Theme:
    brandcolor: str = "#152233"
    brandcolorsecond: str = "#f87c12"
    buttonscolor: str = "#f87c12"
    linkcolor: str = "#185fa5"
    headingscolor: str = "#152233"
    pagebgcolor: str = "#fafbfc"
    sidebgcolor: str = "#152233"
    navdrawertextcolor: str = "#ffffff"
    navdrawerlink: str = "#1e3347"
    navdraweractivecolor: str = "#f87c12"
    headerheight: str = "64px"
    fonttype: str = '"Open Sans", Arial, sans-serif'
    logo: str = "/saylor-university-logo.svg"
    footnote: str = ""          # sanitized footer HTML (see sanitize_footer)

    @property
    def open_sans(self) -> bool:
        return "open sans" in self.fonttype.lower()

DEFAULT_THEME = Theme()
_COLOR = re.compile(r"#(?:[0-9a-fA-F]{3}){1,2}")
_FONT = re.compile(r"[A-Za-z ,\"'-]{1,200}")
_PX = re.compile(r"(\d{2,3})px")

def _valid(name: str, v: str) -> bool:
    if name == "headerheight":
        m = _PX.fullmatch(v)
        return bool(m) and 40 <= int(m.group(1)) <= 120
    if name == "fonttype":
        return bool(_FONT.fullmatch(v))
    if name in ("logo", "footnote"):
        return True
    return bool(_COLOR.fullmatch(v))

def parse_theme(rows, hosts: tuple[str, ...] = ()) -> Theme:
    """Theme from mdl_config_plugins rows. A missing or invalid value keeps the default; an empty logo means none."""
    conf = {r["name"]: (r["value"] or "").strip() for r in rows if r["name"] in THEME_KEYS}
    vals = {}
    for f in fields(Theme):
        v = conf.get(f.name)
        if v is None or not _valid(f.name, v) or (not v and f.name != "logo"):
            continue
        vals[f.name] = sanitize_footer(v, hosts) if f.name == "footnote" else v
    return replace(DEFAULT_THEME, **vals)

_FOOT_TAGS = {"a", "p", "br", "span", "strong", "b", "em", "i", "ul", "ol", "li", "small"}
_SKIP_TEXT = {"script", "style", "template", "noscript", "iframe", "object", "svg", "math", "textarea", "select"}
_CTRL = re.compile(r"[\x00-\x20\x7f]")

def _safe_href(v: str) -> str | None:
    """The href, cleaned, if it is http, https, mailto or relative; None otherwise (javascript:, data:, anything else)."""
    v = _CTRL.sub("", htmlmod.unescape(v or ""))
    try:
        scheme = urllib.parse.urlsplit(v).scheme.lower()
    except ValueError:
        return None
    return v if v and scheme in ("", "http", "https", "mailto") else None

class _FooterParser(HTMLParser):
    """Rebuilds HTML from an allowlist: a few text tags, href (on a) and title only, text escaped, open tags closed."""
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.out, self.open, self.skip = [], [], 0
    def handle_starttag(self, tag, attrs):
        if tag in _SKIP_TEXT:
            self.skip += 1
        if tag not in _FOOT_TAGS or self.skip:
            return
        kept = ""
        for k, v in attrs:
            if k == "title" and v:
                kept += f' title="{htmlmod.escape(v)}"'
            elif k == "href" and tag == "a" and (u := _safe_href(v)):
                kept += f' href="{htmlmod.escape(u)}"'
        self.out.append(f"<{tag}{kept}>")
        if tag != "br":
            self.open.append(tag)
    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)
        if tag in _SKIP_TEXT:
            self.skip -= 1
        elif tag in _FOOT_TAGS and tag != "br" and not self.skip and self.open and self.open[-1] == tag:
            self.out.append(f"</{self.open.pop()}>")
    def handle_endtag(self, tag):
        if tag in _SKIP_TEXT:
            self.skip = max(0, self.skip - 1)
        elif tag in self.open and not self.skip:
            while self.open:
                t = self.open.pop()
                self.out.append(f"</{t}>")
                if t == tag:
                    break
    def handle_data(self, data):
        if not self.skip:
            self.out.append(htmlmod.escape(data, quote=False))

def _allowlist(h: str) -> str:
    p = _FooterParser()
    p.feed(h)
    p.close()
    return "".join(p.out) + "".join(f"</{t}>" for t in reversed(p.open))

def sanitize_footer(h: str, hosts: tuple[str, ...] = ()) -> str:
    """The theme's footer HTML, made safe for every page: rebuilt from an allowlist (see _FooterParser), Moodle links
    made relative, and admin links pointed at the offline page. Inline styles go too: they were written for the live
    footer's background, and the copy's stylesheet colors the links. The allowlist runs again after the link rewrite,
    so nothing that step adds (a Generico expansion) reaches the page unchecked."""
    out, _, _ = rewrite_html(_allowlist(h), RewriteContext(hosts, lambda rel: None))
    return _offline_admin(_allowlist(out), hosts)

SVG_NS = "{http://www.w3.org/2000/svg}"
_SVG_TAGS = {"svg", "g", "path", "rect", "circle", "ellipse", "line", "polyline", "polygon", "text", "tspan", "defs",
             "linearGradient", "radialGradient", "stop", "clipPath", "mask", "title", "desc", "use"}
_PI = re.compile(rb"<\?([^\s?>]*)")
_URL_FN = re.compile(r"url\(\s*([^)]*)\)", re.I)

def _svg_safe(data: bytes) -> bool:
    """A plain drawing: SVG-namespace shape, text and gradient elements only, internal (#id) references only, no
    handlers, scripts, styles, animation, links, DOCTYPE/entities or stylesheet instructions."""
    if re.search(rb"<!(doctype|entity)", data, re.I) or any(n != b"xml" for n in _PI.findall(data)):
        return False
    try:
        root = ET.fromstring(data)
    except ET.ParseError:
        return False
    for el in root.iter():
        if not isinstance(el.tag, str) or not el.tag.startswith(SVG_NS) or el.tag[len(SVG_NS):] not in _SVG_TAGS:
            return False
        for k, v in el.attrib.items():
            name, low = k.rsplit("}", 1)[-1].lower(), v.lower()
            if name.startswith("on") or (name == "href" and not v.startswith("#")):
                return False
            if "javascript" in low or "data:" in low or any(not u.strip("'\" ").startswith("#") for u in _URL_FN.findall(v)):
                return False
            if "url(" in low and not _URL_FN.search(v):
                return False
    return root.tag == SVG_NS + "svg"

def logo_file(filename: str, data: bytes | None) -> tuple[str, bytes] | None:
    """(extension, bytes) for a usable logo: PNG, or an SVG with no script, handlers or outside references. The page
    only ever shows it through <img>, which never runs SVG script, but the asset URL can be opened on its own too."""
    ext = filename.rsplit(".", 1)[-1].lower() if "." in filename else ""
    if ext not in LOGO_TYPES or not data or len(data) > LOGO_MAX:
        return None
    if ext == "png":
        return (ext, data) if data.startswith(b"\x89PNG\r\n\x1a\n") else None
    return (ext, data) if _svg_safe(data) else None
