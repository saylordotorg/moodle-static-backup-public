import threading, time, urllib.parse
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from typing import Callable
import requests
from .moodle_login import SignInRefused

@dataclass(frozen=True)
class FileRef:
    contenthash: str
    contextid: int
    component: str
    filearea: str
    itemid: int
    filepath: str
    filename: str
    mimetype: str
    filesize: int

def list_files(client, ds: int, course_ids: list[int]) -> list[FileRef]:
    """Rows come back main file first (highest sortorder), so FileIndex.resource() picks Moodle's main file."""
    if not course_ids:
        return []
    ids = ",".join(str(i) for i in course_ids)
    sql = f"""SELECT f.contenthash, f.contextid, f.component, f.filearea, f.itemid, f.filepath, f.filename, f.mimetype, f.filesize, f.sortorder
      FROM mdl_files f JOIN mdl_context x ON x.id = f.contextid AND x.contextlevel = 70
      JOIN mdl_course_modules cm ON cm.id = x.instanceid
      WHERE cm.course IN ({ids}) AND cm.visible = 1 AND f.filename <> '.' AND f.filesize < 50000000
        AND ((f.component = 'mod_page' AND f.filearea = 'content') OR (f.component = 'mod_book' AND f.filearea = 'chapter')
          OR (f.component = 'mod_resource' AND f.filearea = 'content')
          OR (f.component = 'mod_label' AND f.filearea = 'intro'))
      ORDER BY f.sortorder DESC, f.id"""
    return [FileRef(r["contenthash"], int(r["contextid"]), r["component"], r["filearea"], int(r["itemid"]),
                    r["filepath"], r["filename"], r["mimetype"] or "application/octet-stream", int(r["filesize"]))
            for r in client.query(sql, ds)]

def _item(ref: FileRef) -> int:
    """Only book chapters key on their itemid; page, resource and label files always resolve as item 0."""
    return ref.itemid if ref.component == "mod_book" else 0

def pluginfile_url(base_url: str, ref: FileRef) -> str:
    path = (ref.filepath or "/").lstrip("/") + ref.filename
    head = f"{base_url}/pluginfile.php/{ref.contextid}/{ref.component}/{ref.filearea}"
    # Moodle serves label intro files without an itemid segment; page/resource ignore the revision segment.
    item = "" if ref.component == "mod_label" else f"/{_item(ref)}"
    return f"{head}{item}/{urllib.parse.quote(path)}"

class FileIndex:
    def __init__(self, refs: list[FileRef], available: set[str]):
        self._by_key, self._resource, self._resource_files = {}, {}, {}
        for r in refs:
            if r.contenthash not in available:
                continue
            rel = (r.filepath or "/").lstrip("/") + r.filename
            self._by_key[(r.contextid, r.component, r.filearea, _item(r), rel)] = (r.contenthash, r.filename)
            if r.component == "mod_resource":
                self._resource.setdefault(r.contextid, (r.contenthash, r.filename))
                self._resource_files.setdefault(r.contextid, []).append((rel, r.contenthash))
    def lookup(self, contextid, component, filearea, itemid, relpath):
        return self._by_key.get((contextid, component, filearea, itemid if component == "mod_book" else 0, relpath))
    def resource(self, contextid):
        return self._resource.get(contextid)
    def resource_files(self, contextid) -> list[tuple[str, str]]:
        """(relpath, contenthash) for every stored file of a resource activity, main file first."""
        return list(self._resource_files.get(contextid, []))

def _session_gone(resp) -> bool:
    """A signed-in Moodle page always carries the logout link. The login, MFA, policy and maintenance pages don't."""
    return b"/login/logout.php" not in resp.content

# How many times one run signs in again after Moodle drops the session (a concurrent svs.copier sign-in, a timeout).
MAX_RENEWALS = 3

@dataclass
class SyncResult:
    fetched: int = 0
    already: int = 0
    failed: list[str] = field(default_factory=list)
    signin_error: str | None = None
    # Why files failed, by reason ("http_403", "restricted", "network", "server_error", "session_lost", "page_not_file"),
    # for the report.
    reasons: dict[str, int] = field(default_factory=dict)
    # Times the run signed in again after the session was dropped, and what the first dropped request looked like
    # (file name, the page's path, its size). Paths only, never a query string, so nothing secret reaches the report.
    renewed: int = 0
    lost_detail: dict | None = None

def sync_files(refs: list[FileRef], store, session_factory: Callable, base_url: str, workers: int = 4,
               sleep: Callable[[float], None] = time.sleep) -> SyncResult:
    res = SyncResult()
    todo, seen = [], set()
    for r in refs:
        if r.contenthash in seen:
            continue
        seen.add(r.contenthash)
        if store.exists(f"files/{r.contenthash}"):
            res.already += 1
        else:
            todo.append(r)
    if not todo:
        return res
    try:
        first = session_factory()
    except SignInRefused as e:
        res.signin_error = e.reason
        return res
    except requests.RequestException:
        res.signin_error = "network"
        return res

    attempts, lost, lock = 4, threading.Event(), threading.Lock()
    current = {"session": first, "gen": 0}

    def renew(seen_gen: int) -> bool:
        """Sign in again, once per drop however many workers noticed it. False when the run has to give up."""
        with lock:
            if current["gen"] != seen_gen:
                return True                      # another worker already did it
            if lost.is_set():
                return False
            if res.renewed >= MAX_RENEWALS:
                lost.set()
                return False
            try:
                current["session"] = session_factory()
            except SignInRefused as e:
                res.signin_error = e.reason
            except requests.RequestException:
                res.signin_error = "network"
            else:
                current["gen"] += 1
                res.renewed += 1
                print(f"[files] session dropped; signed in again ({res.renewed} of {MAX_RENEWALS})")
                return True
            lost.set()
            return False

    def note_drop(r: FileRef, resp) -> None:
        with lock:
            if res.lost_detail is None:
                res.lost_detail = {"file": r.filename, "page": urllib.parse.urlsplit(str(getattr(resp, "url", ""))).path,
                                   "bytes": len(resp.content)}
                print(f"[files] session dropped on {res.lost_detail}")

    def fetch(r: FileRef) -> bool | str:
        why, renewed_here = "network", False
        for attempt in range(attempts):
            if lost.is_set():
                return "session_lost"
            if attempt:
                sleep(2 ** (attempt - 1))   # back off between attempts only
            session, gen = current["session"], current["gen"]
            try:
                resp = session.get(pluginfile_url(base_url, r), timeout=60)
            except requests.RequestException:
                why = "network"
                continue
            if resp.status_code in (429, 500, 502, 503, 504):
                why = "server_error"
                continue
            if resp.status_code != 200:
                return f"http_{resp.status_code}"
            ctype = resp.headers.get("Content-Type", "").split(";")[0]
            if ctype == "text/html" and not r.mimetype.startswith("text/html"):
                # A page without the logout link (login, MFA, policy, maintenance) means the session is gone. A
                # signed-in page (a restricted activity sends you to the course page) fails this one file only.
                if _session_gone(resp):
                    note_drop(r, resp)
                    if renewed_here:
                        # A fresh sign-in got the same page for this file: the file is the problem, not the session.
                        return "page_not_file"
                    if not renew(gen):
                        return "session_lost"
                    renewed_here = True
                    continue
                return "restricted"
            store.put(f"files/{r.contenthash}", resp.content, r.mimetype)
            return True
        return why

    with ThreadPoolExecutor(max_workers=workers) as ex:
        for r, ok in zip(todo, ex.map(fetch, todo)):
            if ok is True:
                res.fetched += 1
            else:
                res.failed.append(r.contenthash)
                res.reasons[ok] = res.reasons.get(ok, 0) + 1
    if lost.is_set() and not res.signin_error:
        res.signin_error = "session_lost"
    return res
