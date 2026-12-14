import random, re, urllib.parse
from dataclasses import dataclass, field

EMAIL = re.compile(rb"(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
TOKENISH = re.compile(rb"(sesskey|wstoken|token)=[A-Za-z0-9]{10,}", re.I)
HREF = re.compile(rb'href="([^"]*)"', re.I)
ADMIN_PATH = re.compile(r"(^|/)(admin/|user/profile\.php|grade/report/|report/)", re.I)
# Ruling 5: "logo@2x.png" matches EMAIL but is an image name, not an address.
FILE_EXTENSIONS = {b"png", b"jpg", b"jpeg", b"gif", b"svg", b"webp", b"pdf"}
MOODLE_TOKEN_NAMES = {b"sesskey", b"wstoken"}
# A Moodle file-token link (webservice/pluginfile.php?token=, tokenpluginfile.php/<token>/) blocks on any host, also
# wrapped in another site's redirect: the token is a person's Moodle key.
MOODLE_FILE_TOKEN = re.compile(rb"(webservice/pluginfile\.php|tokenpluginfile\.php)", re.I)
TOKEN_PATH = re.compile(rb"tokenpluginfile\.php/[A-Za-z0-9]{10,}", re.I)
URL_DELIMS = b"\"'<>( \t\r\n"
SAYLOR_MOODLE_HOSTS = ("learn.saylor.org", "degrees.saylor.org")

@dataclass(frozen=True)
class SourceMarkers:
    """Emails and token strings found in the extracted course text, which Moodle already shows enrolled students."""
    emails: frozenset[bytes] = frozenset()
    tokens: frozenset[bytes] = frozenset()

def source_markers(content) -> SourceMarkers:
    """Collect markers from every string in extracted content (to_json form: nested dicts, lists and strings)."""
    emails, tokens, stack = set(), set(), [content]
    while stack:
        o = stack.pop()
        if isinstance(o, dict):
            stack.extend(o.values())
        elif isinstance(o, list):
            stack.extend(o)
        elif isinstance(o, str):
            b = o.encode()
            emails.update(m.lower() for m in EMAIL.findall(b))
            tokens.update(m.group(0) for m in TOKENISH.finditer(b))
    return SourceMarkers(frozenset(emails), frozenset(tokens))

@dataclass
class GateContext:
    included_ids: set[int]
    forbidden_ids: set[int]
    last_course_count: int | None
    list_changed: bool
    allowed_emails: tuple[str, ...]
    moodle_host: str = ""
    source: SourceMarkers = SourceMarkers()
    sample_size: int = 50
    seed: int = 0

@dataclass
class GateResult:
    ok: bool
    failures: list[str] = field(default_factory=list)

def _is_address(match: bytes, allowed: set[bytes]) -> bool:
    m = match.lower()
    return m.rsplit(b".", 1)[-1] not in FILE_EXTENSIONS and m not in allowed

def _url_before(page: bytes, start: int) -> bytes:
    """The URL text that ends at page[start]: back to the nearest quote, bracket or space, at most 2000 bytes."""
    lo = max(0, start - 2000)
    cut = max(page.rfind(bytes([c]), lo, start) for c in URL_DELIMS)
    return page[max(lo, cut + 1):start]

def _is_moodle_host(url: bytes, ctx: GateContext) -> bool:
    """True for a relative URL or one on a Saylor Moodle site (userinfo, port and a trailing dot ignored)."""
    try:
        host = urllib.parse.urlsplit(url.decode("latin-1")).hostname
    except ValueError:
        return True
    if not host:
        return True
    host = host.rstrip(".")
    return any(host == h or host.endswith("." + h) for h in {*SAYLOR_MOODLE_HOSTS, ctx.moodle_host.lower()} if h)

def _token_leak(page: bytes, ctx: GateContext) -> bool:
    """A Moodle token always counts. Any other token= counts unless the course text already has it, on another site."""
    if TOKEN_PATH.search(page):
        return True
    for m in TOKENISH.finditer(page):
        if m.group(1).lower() in MOODLE_TOKEN_NAMES or m.group(0) not in ctx.source.tokens:
            return True
        url = _url_before(page, m.start())
        if MOODLE_FILE_TOKEN.search(url) or _is_moodle_host(url, ctx):
            return True
    return False

def _admin_link(href: bytes, ctx: GateContext) -> bool:
    """A link to a Moodle admin, profile or report page (relative, or on a Saylor Moodle site)."""
    try:
        path = urllib.parse.urlsplit(href.decode("latin-1")).path
    except ValueError:
        return True
    return bool(ADMIN_PATH.search(path)) and _is_moodle_host(href, ctx)

def run_gate(build, ctx: GateContext) -> GateResult:
    f: list[str] = []
    pages = build.pages
    homes = {int(k.split("/")[1].split(".")[0]) for k in pages if k.startswith("course/") and k.endswith(".html")}
    missing = ctx.included_ids - homes
    if missing:
        f.append(f"{len(missing)} included course(s) missing a home page: {sorted(missing)[:10]}")
    leaked = homes & ctx.forbidden_ids
    if leaked:
        f.append(f"hidden or excluded course id(s) present: {sorted(leaked)}")
    if not homes:
        f.append("the build has no courses")
    if ctx.last_course_count and not ctx.list_changed:
        if abs(len(homes) - ctx.last_course_count) > 0.10 * ctx.last_course_count:
            f.append(f"course count {len(homes)} is more than 10% from last build ({ctx.last_course_count})")
    elif ctx.last_course_count and len(homes) < 0.50 * ctx.last_course_count:
        # Even a changed list must not halve the copy in one night: that is far more likely a broken extract.
        f.append(f"course count {len(homes)} is under 50% of last build ({ctx.last_course_count})")
    html_keys = sorted(k for k in pages if k.endswith(".html"))
    sample = random.Random(ctx.seed).sample(html_keys, min(ctx.sample_size, len(html_keys)))
    if any(b"@@PLUGINFILE@@" in pages[k] or b"{GENERICO:" in pages[k] for k in sample):
        f.append("leftover @@PLUGINFILE@@ or {GENERICO: markup in sampled pages")
    # An address the course text already holds is shown to enrolled students on Moodle too; only one the build added
    # (a template or data leak) blocks.
    allowed = {e.lower().encode() for e in ctx.allowed_emails} | ctx.source.emails
    # The urlmap is published too (served at /_backup/urlmap.json), so it gets the same email and token scan.
    scanned = html_keys + [k for k in ("urlmap.json",) if k in pages]
    for k in scanned:
        if any(_is_address(m, allowed) for m in EMAIL.findall(pages[k])):
            f.append(f"email address in {k}"); break
    for k in scanned:
        if _token_leak(pages[k], ctx):
            f.append(f"token-like string in {k}"); break
    for k in html_keys:
        if any(_admin_link(h, ctx) for h in HREF.findall(pages[k])):
            f.append(f"admin or user link in {k}"); break
    if build.images_total and build.images_resolved / build.images_total < 0.95:
        f.append(f"only {build.images_resolved}/{build.images_total} image references resolved (need 95%)")
    return GateResult(not f, f)
