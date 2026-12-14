import hashlib, json, pathlib, re
from backupsite import roster
from backupsite.roster import RosterUser, ident_hash, fetch_roster, build_shards, publish_roster, roster_gate
from backupsite.storage import MemoryStore
from backupsite.kv import MemoryKV

VECTORS = pathlib.Path(__file__).parents[2] / "worker" / "test" / "fixtures" / "hash-vectors.json"

def test_ident_hash_matches_vectors():
    data = json.loads(VECTORS.read_text())
    assert data["pepper"] == "test-pepper" and len(data["vectors"]) == 5
    for v in data["vectors"]:
        assert ident_hash(data["pepper"], v["kind"], v["value"]) == v["hex"]
    assert data["vectors"][0]["hex"] == data["vectors"][1]["hex"]   # " Ana@Gmail.com " == "ana@gmail.com"
    assert ident_hash("p", "nsdc", "AbC") != ident_hash("p", "nsdc", "abc")   # NSDC ids are not lowercased
    tab = next(v for v in data["vectors"] if v["value"].startswith("\t"))
    assert tab["value"].endswith("\n") and tab["hex"] == ident_hash("test-pepper", "email", "bo@example.org")
    # ASCII whitespace only: a no-break space is part of the value, as in the Worker
    assert ident_hash("p", "email", "\u00a0a@b.org") != ident_hash("p", "email", "a@b.org")

class FakeRedash:
    """Answers the roster queries from in-memory rows, honoring only the id range in each SQL string."""
    def __init__(self, users, linked=(), max_id=None):
        self.users, self.linked, self.sqls = users, list(linked), []
        self.max_id = max_id if max_id is not None else max((u["id"] for u in users), default=0)
    def query_adhoc(self, sql, ds, max_wait=300):
        self.sqls.append((sql, ds))
        if "MAX(" in sql:
            return [{"m": self.max_id}]
        lo, hi = map(int, re.search(r"> (\d+) AND \S+ <= (\d+)", sql).groups())
        if "linked_login" in sql:
            rows = [r for r in self.linked if lo < r["userid"] <= hi]
            if "nsdc_linked_login" not in sql:
                rows = [r for r in rows if r["kind"] == "email"]
            return rows
        return [u for u in self.users if lo < u["id"] <= hi]

def _u(uid, email, auth="email", courses="5", first="Ana"):
    return {"id": uid, "firstname": first, "email": email, "auth": auth, "courses": courses,
            "n": len(courses.split(",")), "s": sum(int(c) for c in courses.split(","))}

def test_fetch_roster_batches_by_id_and_drops_nsdc_placeholder():
    fake = FakeRedash(
        [_u(3, " Ana@Gmail.com ", courses="7,5"), _u(12, "cand99@email.com", auth="nsdc", courses="5"),
         _u(25, "real@school.edu", auth="nsdc", courses="9")],
        linked=[{"userid": 3, "kind": "email", "value": "ANA@gmail.com"},
                {"userid": 3, "kind": "email", "value": "ana.alt@gmail.com"},
                {"userid": 12, "kind": "nsdc", "value": " C-99 "}])
    users = fetch_roster(fake, 2, "learn", {5, 7, 9}, batch=10, now=1_000)
    ranges = [re.search(r"> (\d+) AND \S+ <= (\d+)", s).groups() for s, _ in fake.sqls if "MAX(" not in s]
    assert sorted(set(ranges)) == [("0", "10"), ("10", "20"), ("20", "30")]
    by = {u.uid: u for u in users}
    assert by[3].emails == ["ana@gmail.com", "ana.alt@gmail.com"] and by[3].courses == [5, 7]
    assert by[12].emails == [] and by[12].nsdc == "C-99"   # placeholder dropped, NSDC id kept
    assert by[25].emails == ["real@school.edu"]              # NSDC user with a real address keeps it
    main = next(s for s, _ in fake.sqls if "mdl_user_enrolments" in s)
    for frag in ("ue.status = 0", "e.status = 0", "u.deleted = 0", "(ue.timestart = 0 OR ue.timestart <= 1000)",
                 "(ue.timeend = 0 OR ue.timeend > 1000)", "e.courseid IN (5,7,9)", "GROUP_CONCAT(DISTINCT e.courseid"):
        assert frag in main
    assert "firstname" not in main and "suspended" not in main
    assert all(ds == 2 for _, ds in fake.sqls)

def test_fetch_roster_refetches_courses_when_group_concat_truncates():
    class Trunc(FakeRedash):
        def query_adhoc(self, sql, ds, max_wait=300):
            if "ue.userid IN" in sql:
                self.sqls.append((sql, ds))
                return [{"userid": 4, "courseid": c} for c in (5, 6, 7)]
            return super().query_adhoc(sql, ds, max_wait)
    row = _u(4, "a@b.org", courses="5,6")
    row["n"] = 3
    users = fetch_roster(Trunc([row]), 2, "learn", {5, 6, 7}, now=1)
    assert users[0].courses == [5, 6, 7]

def test_truncated_user_without_refetch_rows_is_dropped_and_courses_stay_in_included():
    class NoRows(FakeRedash):
        def query_adhoc(self, sql, ds, max_wait=300):
            return [] if "ue.userid IN" in sql else super().query_adhoc(sql, ds, max_wait)
    cut = _u(4, "a@b.org", courses="40,1")   # "12" cut down to "1": must not grant course 1
    cut["n"] = 3
    users = fetch_roster(NoRows([cut, _u(6, "c@d.org", courses="40,99")]), 18, "degrees", {1, 40}, now=1)
    assert [(u.uid, u.courses) for u in users] == [(6, [40])]   # 4 dropped; 99 isn't included
    assert users.dropped == 1

def test_cut_inside_the_last_id_is_refetched_or_dropped():
    cut = _u(4, "a@b.org", courses="40,1")   # really "40,12": same count, smaller sum
    cut["s"] = 52
    class Refetch(FakeRedash):
        def query_adhoc(self, sql, ds, max_wait=300):
            if "ue.userid IN" in sql:
                self.sqls.append((sql, ds))
                return self.refetch
            return super().query_adhoc(sql, ds, max_wait)
    fake = Refetch([dict(cut)]); fake.refetch = [{"userid": 4, "courseid": 40}, {"userid": 4, "courseid": 12}]
    users = fetch_roster(fake, 18, "degrees", {1, 12, 40}, now=1)
    assert users[0].courses == [12, 40] and users.dropped == 0
    fake = Refetch([dict(cut)]); fake.refetch = []
    users = fetch_roster(fake, 18, "degrees", {1, 12, 40}, now=1)
    assert list(users) == [] and users.dropped == 1

def test_user_whose_courses_all_fall_outside_included_is_dropped():
    users = fetch_roster(FakeRedash([_u(5, "a@b.org", courses="99"), _u(6, "c@d.org", courses="40")]),
                         18, "degrees", {40}, now=1)
    assert [u.uid for u in users] == [6] and users.dropped == 1
    assert "SUM(DISTINCT e.courseid)" in fetch_roster.__globals__["_users_sql"]("degrees", 0, 1, 1, "40")

def test_degrees_roster_excludes_nsdc_and_suspended():
    fake = FakeRedash([_u(8, "Stu@Uni.edu", courses="40", first="Stu")],
                      linked=[{"userid": 8, "kind": "nsdc", "value": "N1"},
                              {"userid": 8, "kind": "email", "value": "stu@gmail.com"}])
    users = fetch_roster(fake, 18, "degrees", {40}, now=1)
    assert users == [RosterUser(8, "Stu", ["stu@uni.edu", "stu@gmail.com"], None, [40])]
    main = next(s for s, _ in fake.sqls if "mdl_user_enrolments" in s)
    assert "u.suspended = 0" in main and "u.auth IN ('email','oauth2')" in main and "u.firstname" in main
    assert not any("nsdc_linked_login" in s for s, _ in fake.sqls)

def test_fetch_roster_with_nothing_included_runs_no_query():
    fake = FakeRedash([_u(1, "a@b.org")])
    assert fetch_roster(fake, 2, "learn", set()) == [] and fake.sqls == []

def _shard_entries(shards):
    out = {}
    for k, v in shards.items():
        for h, e in json.loads(v).items():
            assert h[:3] == k.split("/")[1]
            out[(k.split("/")[0], h)] = e
    return out

def test_learn_shards_merge_accounts_sharing_an_email():
    users = [RosterUser(1, "", ["ana@gmail.com"], "C-1", [9, 3]), RosterUser(2, "", ["ana@gmail.com"], None, [3, 4])]
    shards = build_shards(users, "learn", "pep")
    e = _shard_entries(shards)
    assert e[("email", ident_hash("pep", "email", "Ana@gmail.com"))] == {"c": [3, 4, 9]}
    assert e[("nsdc", ident_hash("pep", "nsdc", "C-1"))] == {"c": [3, 9]}
    assert len(e) == 2
    raw = next(iter(shards.values()))
    assert raw == json.dumps(json.loads(raw), separators=(",", ":"), sort_keys=True).encode()

def test_degrees_shards_keep_one_entry_per_account():
    users = [RosterUser(7, "Bo", ["bo@x.edu", "bo@gmail.com"], "N-1", [40]), RosterUser(3, "Al", ["bo@x.edu"], None, [41])]
    shards = build_shards(users, "degrees", "pep")
    assert all(k.startswith("email/") for k in shards)   # no NSDC on Degrees
    e = _shard_entries(shards)
    assert e[("email", ident_hash("pep", "email", "bo@x.edu"))] == [{"c": [41], "f": "Al", "u": 3},
                                                                    {"c": [40], "f": "Bo", "u": 7}]
    assert e[("email", ident_hash("pep", "email", "bo@gmail.com"))] == [{"c": [40], "f": "Bo", "u": 7}]

def test_shards_hold_no_plain_email():
    users = [RosterUser(i, "Zed", [f"user{i}@example.org"], f"N{i}", [1, 2]) for i in range(50)]
    for site in ("learn", "degrees"):
        for v in build_shards(users, site, "pep").values():
            assert b"@" not in v and b"example" not in v

class SpyKV(MemoryKV):
    def __init__(self, store):
        super().__init__(); self.store, self.puts_seen = store, None
    def put(self, key, value):
        self.puts_seen = len(self.store.log)
        super().put(key, value)

class LogStore(MemoryStore):
    def __init__(self):
        super().__init__(); self.log = []
    def put(self, key, data, content_type):
        self.log.append(key); super().put(key, data, content_type)

def test_publish_uploads_only_changed_shards_and_flips_pointer_last():
    store = LogStore(); kv = SpyKV(store)
    s1 = {"email/abc": b'{"a":1}', "email/def": b'{"d":1}'}
    assert publish_roster(store, kv, "learn", "r1", s1, count=2) == {"uploaded": 2, "carried": 0}
    assert kv.get("roster:learn:current") == "r1" and kv.puts_seen == len(store.log)
    s2 = {"email/abc": b'{"a":1}', "email/def": b'{"d":2}', "nsdc/123": b'{"n":1}'}
    store.log.clear()
    assert publish_roster(store, kv, "learn", "r2", s2, count=3) == {"uploaded": 2, "carried": 1}
    assert store.log == ["roster/learn/r2/email/def.json", "roster/learn/r2/nsdc/123.json",
                         "roster/learn/r2/manifest.json"]
    assert kv.puts_seen == len(store.log) and kv.get("roster:learn:current") == "r2"
    m = json.loads(store.get("roster/learn/r2/manifest.json"))
    assert m["id"] == "r2" and m["shards"] == {"email/abc": "r1", "email/def": "r2", "nsdc/123": "r2"}
    assert m["sha"]["email/def"] == hashlib.sha256(b'{"d":2}').hexdigest() and m["count"] == 3

def test_manifest_count_is_users_not_hashed_entries():
    import inspect
    assert inspect.signature(publish_roster).parameters["count"].default is inspect.Parameter.empty
    users = [RosterUser(1, "", ["a@x.org", "a@gmail.com"], "N-1", [5])]   # one account, three hashed entries
    store, kv = MemoryStore(), MemoryKV()
    publish_roster(store, kv, "learn", "r1", build_shards(users, "learn", "pep"), count=len(users))
    assert json.loads(store.get("roster/learn/r1/manifest.json"))["count"] == 1
    assert roster_gate(users, 1, False) == []   # gate and manifest use the same unit

def test_publish_keeps_three_manifests():
    store, kv = MemoryStore(), MemoryKV()
    publish_roster(store, kv, "degrees", "r1", {"email/aaa": b'{"a":1}', "email/bbb": b'{"b":1}'}, count=1)
    for i, rid in enumerate(["r2", "r3", "r4"], start=2):
        publish_roster(store, kv, "degrees", rid, {"email/aaa": b'{"a":1}', "email/bbb": f'{{"b":{i}}}'.encode()}, count=1)
    manifests = [k for k in store.list("roster/degrees/") if k.endswith("manifest.json")]
    assert manifests == ["roster/degrees/r2/manifest.json", "roster/degrees/r3/manifest.json",
                         "roster/degrees/r4/manifest.json"]
    # r1's aaa shard is still carried by every kept manifest; r1's bbb is not referenced any more
    assert store.exists("roster/degrees/r1/email/aaa.json") and not store.exists("roster/degrees/r1/email/bbb.json")
    for rid in ("r2", "r3", "r4"):
        assert store.exists(f"roster/degrees/{rid}/email/bbb.json")

def test_gate_blocks_big_drop_and_empty():
    users = [RosterUser(i, "", [f"u{i}@x.org"], None, [1]) for i in range(80)]
    assert roster_gate(users, 100, False)                   # 20% drop
    assert roster_gate(users, 100, True) == []              # rules changed: allowed
    assert roster_gate(users, 90, False) == []
    assert roster_gate(users, None, False) == []            # first run
    assert roster_gate([], None, False)                     # empty roster
    assert roster_gate(users + [RosterUser(99, "", ["z@x.org"], None, [])], None, False)   # user without courses

def test_no_sql_selects_password():
    src = pathlib.Path(roster.__file__).read_text().lower()
    assert "password" not in src
