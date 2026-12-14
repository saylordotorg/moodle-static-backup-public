import mimetypes
import re

COMPLETE = "_complete"
_BUILD_ID = re.compile(r"^\d{8}T\d{6}Z$")

def _ctype(key: str) -> str:
    if key.endswith(".html"):
        return "text/html; charset=utf-8"
    if key.endswith(".json"):
        return "application/json"
    if key.endswith(".css"):
        return "text/css"
    if key.endswith(".js"):
        return "text/javascript; charset=utf-8"
    return mimetypes.guess_type(key)[0] or "application/octet-stream"

def _best_effort_delete(store, prefix: str) -> None:
    try:
        keys = store.list(prefix)
    except Exception:
        return
    for k in keys:
        try:
            store.delete(k)
        except Exception:
            pass

def publish(store, kv, site: str, build_id: str, pages: dict[str, bytes]) -> None:
    if not _BUILD_ID.match(build_id):
        raise ValueError(f"build id must look like YYYYMMDDTHHMMSSZ, got {build_id!r}")
    prefix = f"builds/{site}/{build_id}/"
    try:
        for key, body in pages.items():
            store.put(prefix + key, body, _ctype(key))
        store.put(prefix + COMPLETE, b"ok", "text/plain")   # marker: build is usable
    except BaseException:
        _best_effort_delete(store, prefix)                  # no partial build left behind
        raise
    kv.put(f"{site}:current", build_id)                     # pointer moves last

def _scan(store, site: str) -> tuple[list[str], list[str]]:
    """Return (complete build ids, all build ids), both sorted."""
    base = f"builds/{site}/"
    complete, every = set(), set()
    for k in store.list(base):
        parts = k[len(base):].split("/")
        every.add(parts[0])
        if parts[1:] == [COMPLETE]:
            complete.add(parts[0])
    return sorted(complete), sorted(every)

def _delete_build(store, site: str, build_id: str) -> None:
    for k in store.list(f"builds/{site}/{build_id}/"):
        store.delete(k)

def prune(store, kv, site: str, keep: int = 7) -> list[str]:
    if keep < 1:
        raise ValueError(f"keep must be at least 1, got {keep}")
    complete, every = _scan(store, site)
    current = kv.get(f"{site}:current")
    keepers = set(complete[-keep:]) | ({current} if current else set())
    removed = [i for i in complete if i not in keepers]
    # Incomplete leftovers of crashed runs, older than the newest complete build.
    # A build newer than that may still be in flight, so it is left alone.
    if complete:
        newest = complete[-1]
        removed += [i for i in every if i not in complete and i < newest and i != current]
    for i in removed:
        _delete_build(store, site, i)
    return removed

def rollback(store, kv, site: str) -> str:
    current = kv.get(f"{site}:current")
    complete, _ = _scan(store, site)
    older = [i for i in complete if current is None or i < current]
    if not older:
        raise ValueError(f"no complete build older than {current} to roll back to")
    kv.put(f"{site}:current", older[-1])
    return older[-1]
