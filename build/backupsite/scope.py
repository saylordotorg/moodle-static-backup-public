import hashlib, json
from dataclasses import dataclass

class ScopeError(Exception):
    pass

@dataclass(frozen=True)
class Course:
    id: int
    shortname: str
    fullname: str
    summary: str
    category_id: int
    category_name: str
    category_path: tuple[int, ...]
    sortorder: int
    visible: int
    category_visible: int = 1   # missing in content cached before this field existed: counts as visible

@dataclass(frozen=True)
class Rules:
    include_categories: frozenset[int]
    include_courses: frozenset[int]
    exclude_courses: frozenset[int]
    exclude_categories: frozenset[int] = frozenset()   # a course under any of these is left out, even one listed by itself

@dataclass
class ScopeResult:
    included: list[Course]
    skipped: list[Course]

def parse_rules(rows: list[list[str]]) -> Rules:
    # The header row is required: without it the first rule would be skipped as if it were the header.
    if not rows or not rows[0] or str(rows[0][0]).strip().lower() != "type":
        raise ScopeError("the Sheet's first row must be the header (type, id, action)")
    cats, inc, exc, xcats = set(), set(), set(), set()
    for n, row in enumerate(rows[1:], start=2):
        cells = [str(x).strip() for x in row] + ["", "", ""]
        kind, ident, action = cells[0].lower(), cells[1], cells[2].lower()
        if not kind and not ident:
            continue
        if kind not in ("category", "course") or not ident.isdigit():
            raise ScopeError(f"row {n}: expected type category|course and a numeric id, got {cells[:3]}")
        if action not in ("include", "exclude"):
            raise ScopeError(f"row {n}: action must be include or exclude, got {action!r}")
        i = int(ident)
        if kind == "category" and action == "include":
            cats.add(i)
        elif kind == "course" and action == "include":
            inc.add(i)
        elif kind == "course" and action == "exclude":
            exc.add(i)
        else:
            xcats.add(i)
    if not cats and not inc:
        raise ScopeError("no include rules in the Sheet")
    return Rules(frozenset(cats), frozenset(inc), frozenset(exc), frozenset(xcats))

def rules_hash(r: Rules) -> str:
    parts = [sorted(r.include_categories), sorted(r.include_courses), sorted(r.exclude_courses)]
    if r.exclude_categories:   # only when set, so rule sets saved before category excludes existed keep their hash
        parts.append(sorted(r.exclude_categories))
    blob = json.dumps(parts)
    return hashlib.sha256(blob.encode()).hexdigest()[:16]

def resolve(rules: Rules, courses: list[Course]) -> ScopeResult:
    included, skipped = [], []
    for c in courses:
        if not (c.visible and c.category_visible):   # hidden course, or one in a hidden category: never listed
            continue
        wanted = (c.id in rules.include_courses or any(p in rules.include_categories for p in c.category_path))
        excluded = c.id in rules.exclude_courses or any(p in rules.exclude_categories for p in c.category_path)
        if wanted and not excluded:
            included.append(c)
        else:
            skipped.append(c)
    return ScopeResult(included, skipped)

COURSES_SQL = """SELECT c.id, c.shortname, c.fullname, c.summary, c.category AS category_id, cc.name AS category_name,
  cc.path AS category_path, c.sortorder, c.visible, cc.visible AS category_visible
FROM mdl_course c JOIN mdl_course_categories cc ON cc.id = c.category
WHERE c.id <> 1 ORDER BY cc.sortorder, c.sortorder"""

def list_courses(client, ds: int) -> list[Course]:
    out = []
    for r in client.query(COURSES_SQL, ds):
        path = tuple(int(p) for p in str(r["category_path"]).split("/") if p)
        out.append(Course(int(r["id"]), r["shortname"], r["fullname"], r["summary"] or "", int(r["category_id"]),
                          r["category_name"], path, int(r["sortorder"]), int(r["visible"]),
                          int(r.get("category_visible", 1))))
    return out

def read_sheet(sheet_id: str, session) -> list[list[str]]:
    """session: google.auth.transport.requests.AuthorizedSession with spreadsheets.readonly scope."""
    url = f"https://sheets.googleapis.com/v4/spreadsheets/{sheet_id}/values/include!A:D"
    resp = session.get(url, timeout=30)
    if resp.status_code != 200:
        raise ScopeError(f"Sheet read failed: HTTP {resp.status_code}")
    return resp.json().get("values", [])
