import html as htmlmod
import itertools
import re
import urllib.parse
from dataclasses import dataclass, field
from typing import Callable, Mapping
from ..gate import ADMIN_PATH, SAYLOR_MOODLE_HOSTS

@dataclass(frozen=True)
class GenericoTemplate:
    body: str
    end: str
    defaults: dict

@dataclass(frozen=True)
class RewriteContext:
    hosts: tuple[str, ...]
    file_lookup: Callable[[str], "tuple[str, str] | None"]
    generico: Mapping[str, GenericoTemplate] = field(default_factory=dict)
    course_id: int = 0
    course_name: str = ""

_SCRIPT = re.compile(r"<script\b.*?</script\s*>", re.I | re.S)
_GENERICO = re.compile(r"\{GENERICO:(.*?)\}", re.S)
_PLUGIN_ATTR = re.compile(r'(src|href)="@@PLUGINFILE@@/([^"]*)"', re.I)
_IMG_PLUGIN = re.compile(r'<img\b[^>]*src="@@PLUGINFILE@@/[^"]*"[^>]*>', re.I)
_ALT = re.compile(r'alt="([^"]*)"', re.I)
_IMG_ANY = re.compile(r"<img\b", re.I)

def _host_re(hosts):
    alts = "|".join(re.escape(h.removeprefix("www.")) for h in hosts)
    return re.compile(r'(href|src)="(?:https?:)?//(?:www\.)?(?:' + alts + r')(/[^"]*)"', re.I)

# Relative activity links: "../../mod/<name>/view.php?..." for any module, or "../<name>/view.php?..." (from inside
# another activity) only for a known module name. Anything else, such as ../course/view.php or ../user/..., is left
# exactly as written: it isn't an activity link.
_MODULES = "page|book|url|resource|quiz|forum|assign|label|lti|scorm|h5pactivity|glossary|folder|coursecertificate"
_REL_MOD = re.compile(r'(href)="(?:\.\./)+(?:mod/([a-z0-9_]+)|(' + _MODULES + r'))/view\.php\?([^"]*)"')

def _file_key(raw: str) -> str:
    path = raw.split("?", 1)[0]
    return urllib.parse.unquote(path)

# Generico filter tags ({GENERICO:type="x",key="value"}), expanded from the site's own templates (mdl_config_plugins).
# Only the template HTML is used: templatescript, AMD and upload JS never reach the copy.
GENERICO_SQL = "SELECT name, value FROM mdl_config_plugins WHERE plugin = 'filter_generico' AND name LIKE 'template%'"
GENERICO_DROP = {"enroll_me"}        # links to Moodle enrolment: useless while Moodle is down
_PROP = re.compile(r'([^=,]+)=\s*("(?:[^"\\]|\\.)*"|[^,]*)', re.S)
_VAR = re.compile(r"@@([A-Za-z0-9_:]+)@@")
_BRACE = re.compile(r"\{([a-z_]+)\}")
_HREF = re.compile(r'href="([^"]*)"', re.I)
_VIDEO = re.compile(r"<video\b.*?</video\s*>", re.I | re.S)
# Only the video's own file decides: a missing captions <track> must not hide a playable video.
_VIDEO_SRC = re.compile(r'<(?:video|source)\b[^>]*?\bsrc="@@PLUGINFILE@@/([^"]*)"', re.I)
_autoid = itertools.count(1)

def _props(s: str) -> dict:
    out = {}
    for k, v in _PROP.findall(s):
        v = v.strip()
        out[k.strip()] = v[1:-1].replace('\\"', '"') if len(v) > 1 and v[0] == v[-1] == '"' else v
    return out

def parse_generico(rows) -> dict[str, GenericoTemplate]:
    """{type: template} from mdl_config_plugins rows (templatekey_N names the type of template_N)."""
    conf = {r["name"]: r["value"] or "" for r in rows}
    out = {}
    for k, v in conf.items():
        n = re.fullmatch(r"templatekey_(\d+)", k)
        if n and v.strip() and conf.get(f"template_{n.group(1)}"):
            i = n.group(1)
            out[v.strip()] = GenericoTemplate(conf[f"template_{i}"], conf.get(f"templateend_{i}", ""), _props(conf.get(f"templatedefaults_{i}", "")))
    return out

def _offline_admin(h: str, hosts) -> str:
    """Template links to Moodle admin, profile or report pages go to the offline page (the gate blocks them otherwise)."""
    def fix(m):
        try:
            u = urllib.parse.urlsplit(htmlmod.unescape(m.group(1)))
        except ValueError:
            return 'href="/_backup/offline.html"'
        host = (u.hostname or "").removeprefix("www.")
        if (not host or host in {*SAYLOR_MOODLE_HOSTS, *hosts}) and (ADMIN_PATH.search(u.path) or "/enrol/" in u.path):
            return 'href="/_backup/offline.html"'
        return m.group(0)
    return _HREF.sub(fix, h)

def _template(kind: str, body: str, ctx: "RewriteContext") -> str | None:
    """The expansion from the site's own template, or None when it has none for this type. As in Generico, templateend
    is the closing half of a two-part tag: {GENERICO:type="x"} ... {GENERICO:type="x_end"}."""
    t = ctx.generico.get(kind)
    if t is None:
        base = ctx.generico.get(kind.removesuffix("_end")) if kind.endswith("_end") else None
        return base.end if base else None
    props = {**t.defaults, **_props(body)}
    builtin = {"AUTOID": f"fg{next(_autoid)}", "WWWROOT": "", "COURSEID": str(ctx.course_id),
               "COURSENAME": htmlmod.escape(ctx.course_name), "PLUGINFILE": "@@PLUGINFILE@@"}
    braces = {"courseid": str(ctx.course_id), "coursename": htmlmod.escape(ctx.course_name), "fullname": "your name"}
    h = _BRACE.sub(lambda m: braces.get(m.group(1), ""), t.body)
    h = _VAR.sub(lambda m: props[m.group(1)] if m.group(1) in props else builtin.get(m.group(1), ""), h)
    return _offline_admin(h, ctx.hosts)

def _generico(m: re.Match, ctx: "RewriteContext") -> str:
    body = m.group(1).replace('\\"', '"')
    t = re.search(r'type\s*=\s*"?([A-Za-z0-9_-]+)', body)
    kind = t.group(1) if t else ""
    if kind in GENERICO_DROP:
        return ""
    # These two keep the hand-written forms: the site's templates need JS (outcome list) or custom course fields (time).
    if kind == "unit_learning_objectives":
        o = re.search(r'unit_objectives="(.*?)"\s*$', body, re.S)
        items = [x.strip(" ;\r\n") for x in re.split(r"\[\d+\]", o.group(1) if o else "") if x.strip(" ;\r\n")]
        if not items:
            return ""
        lis = "".join(f"<li>{htmlmod.escape(x)}</li>" for x in items)
        return f'<div class="card"><strong>Unit learning outcomes</strong><ol>{lis}</ol></div>'
    if kind.lower().startswith("quickinfo"):
        tm = re.search(r'time="?(\d+)', body)
        return f"<p><strong>Estimated time:</strong> {tm.group(1)} hours</p>" if tm else ""
    return _template(kind, body, ctx) or ""

def rewrite_html(html: str | None, ctx: RewriteContext) -> tuple[str, int, int]:
    if not html:
        return "", 0, 0
    h = _GENERICO.sub(lambda m: _generico(m, ctx), html)
    h = _SCRIPT.sub("", h)
    h = _host_re(ctx.hosts).sub(lambda m: f'{m.group(1)}="{m.group(2)}"', h)
    h = _REL_MOD.sub(lambda m: f'{m.group(1)}="/mod/{m.group(2) or m.group(3)}/view.php?{m.group(4)}"', h)
    total = len(_IMG_ANY.findall(h))
    unresolved = 0

    def img_missing(m: re.Match) -> str:
        nonlocal unresolved
        tag = m.group(0)
        src = re.search(r'src="@@PLUGINFILE@@/([^"]*)"', tag, re.I).group(1)
        if ctx.file_lookup(_file_key(src)) is not None:
            return tag
        unresolved += 1
        alt = _ALT.search(tag)
        text = alt.group(1).strip() if alt else ""
        return f'<span class="noimg">[Image: {text}]</span>' if text else '<span class="noimg">[Image]</span>'

    h = _IMG_PLUGIN.sub(img_missing, h)
    # A video whose Moodle file isn't in the copy can't play: say so instead of showing a dead player.
    h = _VIDEO.sub(lambda m: m.group(0) if all(ctx.file_lookup(_file_key(s)) for s in _VIDEO_SRC.findall(m.group(0)))
                   else '<p class="noimg">Video unavailable during maintenance.</p>', h)

    def attr(m: re.Match) -> str:
        found = ctx.file_lookup(_file_key(m.group(2)))
        if not found:
            return f'{m.group(1)}="/_backup/offline.html"'
        digest, name = found
        return f'{m.group(1)}="/_backup/files/{digest}/{urllib.parse.quote(name)}"'

    h = _PLUGIN_ATTR.sub(attr, h)
    h = h.replace("@@PLUGINFILE@@", "")
    return h, total, total - unresolved
