import pytest
from backupsite.kv import MemoryKV
from backupsite.publish import COMPLETE, prune, publish, rollback
from backupsite.storage import MemoryStore

OLD = "20261020T060000Z"
NEW = "20261021T060000Z"
NEWEST = "20261022T060000Z"

def _complete_build(s, site, build_id):
    s.put(f"builds/{site}/{build_id}/index.html", b"x", "text/html")
    s.put(f"builds/{site}/{build_id}/{COMPLETE}", b"ok", "text/plain")

def test_publish_uploads_then_flips_pointer():
    s, kv = MemoryStore(), MemoryKV()
    publish(s, kv, "learn", "20261023T060000Z", {"index.html": b"x", "assets/style.css": b"c", "assets/search.js": b"j"})
    assert s.get("builds/learn/20261023T060000Z/index.html") == b"x"
    assert s.objs["builds/learn/20261023T060000Z/assets/style.css"][1] == "text/css"
    assert s.objs["builds/learn/20261023T060000Z/assets/search.js"][1] == "text/javascript; charset=utf-8"
    assert s.get(f"builds/learn/20261023T060000Z/{COMPLETE}") == b"ok"
    assert kv.get("learn:current") == "20261023T060000Z"

def test_pointer_not_flipped_if_upload_fails():
    class Boom(MemoryStore):
        def put(self, key, data, ct):
            if key.endswith("b.html"): raise OSError("r2 down")
            super().put(key, data, ct)
    s, kv = Boom(), MemoryKV()
    kv.put("learn:current", OLD)
    with pytest.raises(OSError):
        publish(s, kv, "learn", NEW, {"a.html": b"1", "b.html": b"2"})
    assert kv.get("learn:current") == OLD
    assert s.list(f"builds/learn/{NEW}/") == []

def test_publish_rejects_bad_build_id():
    s, kv = MemoryStore(), MemoryKV()
    with pytest.raises(ValueError):
        publish(s, kv, "learn", "old", {"index.html": b"x"})
    assert s.objs == {}
    assert kv.get("learn:current") is None

def test_prune_keeps_seven_and_current():
    s, kv = MemoryStore(), MemoryKV()
    ids = [f"2026101{d}T060000Z" for d in range(10)]
    for i in ids:
        _complete_build(s, "learn", i)
    kv.put("learn:current", ids[0])          # current is the oldest (after a rollback)
    removed = prune(s, kv, "learn", keep=7)
    left = {k.split("/")[2] for k in s.list("builds/learn/")}
    assert ids[0] in left and len(left) == 8 and set(removed) == set(ids[1:3])

def test_prune_rejects_keep_below_one():
    s, kv = MemoryStore(), MemoryKV()
    with pytest.raises(ValueError):
        prune(s, kv, "learn", keep=0)

def test_prune_removes_old_incomplete_build_but_not_in_flight_one():
    s, kv = MemoryStore(), MemoryKV()
    _complete_build(s, "learn", OLD)
    _complete_build(s, "learn", NEWEST)
    s.put(f"builds/learn/{NEW}/index.html", b"x", "text/html")   # crashed run, no marker
    s.put(f"builds/learn/20261023T060000Z/index.html", b"x", "text/html")  # newer, may be in flight
    kv.put("learn:current", NEWEST)
    removed = prune(s, kv, "learn", keep=7)
    assert removed == [NEW]
    left = {k.split("/")[2] for k in s.list("builds/learn/")}
    assert left == {OLD, NEWEST, "20261023T060000Z"}

def test_rollback_moves_to_previous():
    s, kv = MemoryStore(), MemoryKV()
    _complete_build(s, "learn", NEW)
    _complete_build(s, "learn", NEWEST)
    kv.put("learn:current", NEWEST)
    assert rollback(s, kv, "learn") == NEW
    assert kv.get("learn:current") == NEW
    with pytest.raises(ValueError):
        rollback(s, kv, "learn")

def test_rollback_skips_incomplete_build():
    s, kv = MemoryStore(), MemoryKV()
    _complete_build(s, "learn", OLD)
    s.put(f"builds/learn/{NEW}/index.html", b"x", "text/html")   # incomplete, no marker
    _complete_build(s, "learn", NEWEST)
    kv.put("learn:current", NEWEST)
    assert rollback(s, kv, "learn") == OLD
    assert kv.get("learn:current") == OLD
