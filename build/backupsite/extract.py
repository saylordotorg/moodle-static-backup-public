import logging
from dataclasses import asdict, dataclass, field, replace
from typing import Callable
from .scope import Course

log = logging.getLogger(__name__)

@dataclass
class CourseContent:
    course: Course
    sections: list[dict]
    cms: list[dict]
    pages: dict[int, dict]
    books: dict[int, dict]
    chapters: dict[int, list[dict]]
    urls: dict[int, dict]
    labels: dict[int, dict]
    names: dict[str, str] = field(default_factory=dict)

OTHER_MODS = ("quiz", "resource", "forum", "assign", "lti", "coursecertificate", "h5pactivity", "scorm", "glossary", "folder")

def _queries(ids: str) -> dict[str, str]:
    q = {
        "sections": f"SELECT id, course, section, name, summary, sequence, visible, component, availability FROM mdl_course_sections WHERE course IN ({ids})",
        "cms": f"""SELECT cm.id, cm.course, cm.section, cm.instance, m.name AS modname, cm.visible, cm.visibleoncoursepage, cm.availability, x.id AS contextid
            FROM mdl_course_modules cm JOIN mdl_modules m ON m.id = cm.module
            LEFT JOIN mdl_context x ON x.contextlevel = 70 AND x.instanceid = cm.id
            WHERE cm.course IN ({ids}) AND cm.deletioninprogress = 0""",
        "pages": f"SELECT id, course, name, intro, content FROM mdl_page WHERE course IN ({ids})",
        "books": f"SELECT id, course, name, intro FROM mdl_book WHERE course IN ({ids})",
        "chapters": f"""SELECT bc.id, bc.bookid, bc.pagenum, bc.subchapter, bc.title, bc.content, bc.hidden, b.course
            FROM mdl_book_chapters bc JOIN mdl_book b ON b.id = bc.bookid WHERE b.course IN ({ids})""",
        "urls": f"SELECT id, course, name, intro, externalurl FROM mdl_url WHERE course IN ({ids})",
        "labels": f"SELECT id, course, intro FROM mdl_label WHERE course IN ({ids})",
    }
    return q

def _names_sql(mod: str, ids: str) -> str:
    return f"SELECT '{mod}' AS modname, id, course, name FROM mdl_{mod} WHERE course IN ({ids})"

def _names(client, ds: int, ids: str) -> list[dict]:
    """Activity names for the modules the copy shows as offline. One query per module table, so a site without one
    of these plugins installed (no mdl_<mod> table) loses only that module's names, not the whole course."""
    rows: list[dict] = []
    for mod in OTHER_MODS:
        try:
            rows.extend(client.query(_names_sql(mod, ids), ds))
        except Exception as e:
            log.warning("names query for mod_%s failed, those activities show their module name: %s: %s",
                        mod, type(e).__name__, e)
    return rows

def extract_batch(client, ds: int, courses: list[Course]) -> dict[int, CourseContent]:
    ids = ",".join(str(c.id) for c in courses)
    raw = {k: client.query(sql, ds) for k, sql in _queries(ids).items()}
    raw["names"] = _names(client, ds, ids)
    out = {c.id: CourseContent(c, [], [], {}, {}, {}, {}, {}, {}) for c in courses}
    for r in raw["sections"]:
        out[int(r["course"])].sections.append(r)
    for r in raw["cms"]:
        out[int(r["course"])].cms.append(r)
    for r in raw["pages"]:
        out[int(r["course"])].pages[int(r["id"])] = r
    for r in raw["books"]:
        out[int(r["course"])].books[int(r["id"])] = r
    for r in raw["chapters"]:
        out[int(r["course"])].chapters.setdefault(int(r["bookid"]), []).append(r)
    for r in raw["urls"]:
        out[int(r["course"])].urls[int(r["id"])] = r
    for r in raw["labels"]:
        out[int(r["course"])].labels[int(r["id"])] = r
    for r in raw["names"]:
        out[int(r["course"])].names[f"{r['modname']}:{r['id']}"] = r["name"]
    for cc in out.values():
        for chs in cc.chapters.values():
            chs.sort(key=lambda ch: int(ch["pagenum"]))
    return out

def extract_all(client, ds: int, courses: list[Course], last_good: Callable[[int], "CourseContent | None"],
                batch: int = 6) -> tuple[dict[int, CourseContent], list[int]]:
    got: dict[int, CourseContent] = {}
    failed: list[int] = []
    for i in range(0, len(courses), batch):
        group = courses[i:i + batch]
        try:
            got.update(extract_batch(client, ds, group))
            continue
        except Exception as e:
            log.warning("batch extract failed for courses %s, retrying one by one: %s: %s",
                        [c.id for c in group], type(e).__name__, e)
        for c in group:                       # isolate the failing course
            try:
                got.update(extract_batch(client, ds, [c]))
            except Exception as e:
                log.warning("extract failed for course %s: %s: %s", c.id, type(e).__name__, e)
                failed.append(c.id)
                prev = last_good(c.id)
                if prev is not None:
                    got[c.id] = replace(prev, course=c)   # current scope metadata, old content
    return got, failed

def to_json(cc: CourseContent) -> dict:
    d = asdict(cc)
    for k in ("pages", "books", "chapters", "urls", "labels"):
        d[k] = {str(key): v for key, v in d[k].items()}
    return d

def from_json(d: dict) -> CourseContent:
    c = d["course"]
    course = Course(**{**c, "category_path": tuple(c["category_path"])})
    conv = lambda m: {int(k): v for k, v in m.items()}
    return CourseContent(course, d["sections"], d["cms"], conv(d["pages"]), conv(d["books"]), conv(d["chapters"]),
                         conv(d["urls"]), conv(d["labels"]), d.get("names", {}))
