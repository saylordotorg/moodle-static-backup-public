import json
import re
import pytest
from datetime import datetime, timezone
from backupsite.config import SiteConfig
from backupsite.cost import Usage
from backupsite.kv import MemoryKV
from backupsite.moodle_login import SignInRefused
from backupsite.main import Deps, run_site
from backupsite.roster import ident_hash
from backupsite.scope import parse_rules, rules_hash
from backupsite.storage import MemoryStore

CFG = SiteConfig("learn", "https://l.example", "l.example", 2, "s", "Saylor Learn", ("contact@saylor.org",))
CFG_DEGREES = SiteConfig("degrees", "https://d.example", "d.example", 18, "s", "Saylor University", ("contact@saylor.org",))
PEPPER = "test-pepper"
ROWS = [["type", "id", "action"], ["category", "5", "include"]]

def _user(uid, email, courses="1"):
    ids = courses.split(",")
    return {"id": uid, "email": email, "auth": "email", "courses": courses, "n": len(ids), "s": sum(map(int, ids))}

USERS = [_user(3, "ana@example.org"), _user(4, "bo@example.org")]

class Client:
    """Fake Redash. Course ids in `courses` all live in category 5; course N has one page (cm 100+N, page 500+N).
    Course ids in `fail` make the extract queries raise; `boom` makes every query raise.
    query_adhoc answers the roster queries: `users` are the enrolled users (default two in course 1), `roster_boom`
    makes them raise, and `adhoc_calls` counts them."""
    def __init__(self, files=(), courses=(1,), fail=(), boom=None, users=None, roster_boom=None):
        self.files, self.courses, self.fail, self.boom = list(files), list(courses), set(fail), boom
        self.users = USERS if users is None else users
        self.roster_boom, self.adhoc_calls = roster_boom, 0
        self.generico = []
        self.theme, self.logo = [], []

    def query_adhoc(self, sql, ds, max_wait=300):
        self.adhoc_calls += 1
        if self.roster_boom:
            raise self.roster_boom
        if "MAX(" in sql:
            return [{"m": 10}]
        if "FROM mdl_user u" in sql:
            return self.users
        return []

    @staticmethod
    def _ids(sql):
        return [int(x) for x in re.search(r"IN \(([\d,]+)\)", sql).group(1).split(",")]

    def query(self, sql, ds, max_wait=300):
        if self.boom:
            raise self.boom
        if "theme_catawesome" in sql:
            return self.logo if "FROM mdl_files" in sql else self.theme
        if "mdl_config_plugins" in sql:
            return self.generico
        if "FROM mdl_files" in sql:     # check first: this query also joins mdl_course_modules
            return self.files
        if "FROM mdl_course c" in sql:
            return [{"id": n, "shortname": f"c{n}", "fullname": f"Course {n}", "summary": "", "category_id": 5,
                     "category_name": "Cat", "category_path": "/5", "sortorder": n, "visible": 1} for n in self.courses]
        ids = self._ids(sql)
        if "mdl_course_sections" in sql:
            if self.fail & set(ids):
                raise RuntimeError("extract failed")
            return [{"id": 10 + n, "course": n, "section": 0, "name": "Intro", "summary": "", "sequence": str(100 + n), "visible": 1, "component": None} for n in ids]
        if "mdl_course_modules" in sql:
            return [{"id": 100 + n, "course": n, "section": 10 + n, "instance": 500 + n, "modname": "page", "visible": 1, "contextid": 900 + n} for n in ids]
        if "FROM mdl_page" in sql:
            return [{"id": 500 + n, "course": n, "name": "P", "intro": "", "content": "<p>hello</p>"} for n in ids]
        return []

class Rep:
    def __init__(self): self.events = []
    def send(self, event, site, **f): self.events.append((event, f))

def deps(probe=(200, '<input name="logintoken">', 0.2), rows=ROWS, client=None, session_factory=lambda: None,
         usage=None):
    return Deps(client or Client(), MemoryStore(), MemoryKV(), Rep(), lambda: rows, lambda: probe,
                session_factory, lambda: datetime(2026, 10, 23, 6, 0, tzinfo=timezone.utc), PEPPER, usage)

def test_happy_path_publishes_and_reports():
    d = deps()
    summary = run_site(CFG, d)
    assert summary["published"] and d.kv.get("learn:current") == "20261023T060000Z"
    assert d.store.get("builds/learn/20261023T060000Z/course/1.html")
    assert d.reporter.events[-1][0] == "build_ok"
    assert json.loads(d.store.get("state/learn/last_build.json"))["course_count"] == 1

def test_skips_when_origin_unhealthy():
    d = deps(probe=(503, "", 0.2))
    assert run_site(CFG, d)["skipped"] == "origin unhealthy: http 503"
    assert d.kv.get("learn:current") is None

def test_skips_when_failover_active():
    d = deps(); d.kv.put("learn:state", json.dumps({"mode": "failover", "since": 0, "bad": 0, "good": 0}))
    assert run_site(CFG, d)["skipped"] == "failover active"

def test_bad_sheet_uses_last_good_rules_and_alerts():
    d = deps(rows=[["type", "id", "action"]])
    d.store.put("state/learn/rules.json", json.dumps({"cats": [5], "inc": [], "exc": []}).encode(), "application/json")
    summary = run_site(CFG, d)
    assert summary["published"] and any(e[0] == "sheet_error" for e in d.reporter.events)

def test_bad_sheet_without_last_good_stops():
    d = deps(rows=[["type", "id", "action"]])
    summary = run_site(CFG, d)
    assert not summary["published"] and d.kv.get("learn:current") is None

FILE_ROW = {"contenthash": "abc123", "contextid": 901, "component": "mod_page", "filearea": "content", "itemid": 0,
            "filepath": "/", "filename": "a.png", "mimetype": "image/png", "filesize": 10}

def test_signin_refusal_is_reported_and_the_build_still_publishes():
    def refuse():
        raise SignInRefused("mfa")
    d = deps(client=Client([FILE_ROW]), session_factory=refuse)
    summary = run_site(CFG, d)
    assert summary["published"] and summary["files_fetched"] == 0
    assert ("signin_failed", {"reason": "mfa"}) in d.reporter.events

def test_store_failure_saving_rules_is_not_mistaken_for_a_sheet_error():
    d = deps()
    real_put = d.store.put
    def put(key, data, ctype):
        if key == "state/learn/rules.json":
            raise OSError("R2 down")
        real_put(key, data, ctype)
    d.store.put = put
    with pytest.raises(OSError):
        run_site(CFG, d)
    assert not any(e[0] == "sheet_error" for e in d.reporter.events)
    assert d.reporter.events[-1] == ("build_failed", {"reason": "OSError"})
    assert d.kv.get("learn:current") is None

def test_unexpected_exception_alerts_with_the_type_name_only_then_propagates():
    d = deps(client=Client(boom=RuntimeError("Redash said key=abc123SECRET")))
    with pytest.raises(RuntimeError):
        run_site(CFG, d)
    assert d.reporter.events[-1] == ("build_failed", {"reason": "RuntimeError"})
    assert "abc123SECRET" not in repr(d.reporter.events)
    assert d.kv.get("learn:current") is None

def test_malformed_state_json_alerts_then_propagates():
    d = deps(); d.kv.put("learn:state", "{not json")
    with pytest.raises(json.JSONDecodeError):
        run_site(CFG, d)
    assert d.reporter.events[-1] == ("build_failed", {"reason": "JSONDecodeError"})

def test_no_include_rules_sends_one_explicit_build_failed_and_does_not_raise():
    d = deps(rows=[["type", "id", "action"]])
    assert run_site(CFG, d)["skipped"] == "no include rules"
    assert [e for e in d.reporter.events if e[0] == "build_failed"] == [("build_failed", {"reason": "no include rules available"})]

def test_failed_course_with_a_previous_copy_is_kept_and_reported():
    d = deps(client=Client(courses=(1, 2)))
    run_site(CFG, d)
    d.client.fail = {2}
    d.now = lambda: datetime(2026, 10, 24, 6, 0, tzinfo=timezone.utc)
    summary = run_site(CFG, d)
    assert summary["published"] and summary["courses"] == 2
    assert summary["failed_kept"] == [2] and summary["failed_dropped"] == []
    assert "failed_courses" not in summary
    assert d.store.get("builds/learn/20261024T060000Z/course/2.html")
    ev = d.reporter.events[-1]
    assert ev[0] == "build_ok" and ev[1]["failed_kept"] == [2] and ev[1]["failed_dropped"] == []

def test_failed_course_without_a_previous_copy_is_dropped_and_reported():
    d = deps(client=Client(courses=(1, 2), fail=(2,)))
    summary = run_site(CFG, d)
    assert summary["published"] and summary["courses"] == 1
    assert summary["failed_kept"] == [] and summary["failed_dropped"] == [2]
    assert d.store.get("builds/learn/20261023T060000Z/course/1.html")
    assert d.store.get("builds/learn/20261023T060000Z/course/2.html") is None
    ev = d.reporter.events[-1]
    assert ev[0] == "build_ok" and ev[1]["failed_kept"] == [] and ev[1]["failed_dropped"] == [2]

def test_skips_when_failover_is_forced():
    d = deps(); d.kv.put("learn:override", "force-static")
    assert run_site(CFG, d) == {"published": False, "skipped": "failover forced"}
    assert d.reporter.events == [("build_skipped", {"reason": "failover forced"})]
    assert d.kv.get("learn:current") is None

def test_other_override_values_do_not_skip_the_build():
    for value in ("auto", "force-origin"):
        d = deps(); d.kv.put("learn:override", value)
        assert run_site(CFG, d)["published"]

def test_headerless_sheet_falls_back_to_last_good_rules_and_alerts():
    d = deps(rows=[["category", "5", "include"]])
    d.store.put("state/learn/rules.json", json.dumps({"cats": [5], "inc": [], "exc": []}).encode(), "application/json")
    summary = run_site(CFG, d)
    assert summary["published"]
    errs = [e for e in d.reporter.events if e[0] == "sheet_error"]
    assert errs and "header" in errs[0][1]["error"]

def test_every_course_failing_with_no_previous_copy_publishes_nothing():
    d = deps(client=Client(courses=(1, 2), fail=(1, 2)))
    summary = run_site(CFG, d)
    assert not summary["published"] and summary["skipped"] == "gate failed"
    assert d.kv.get("learn:current") is None
    assert any(e[0] == "gate_failed" for e in d.reporter.events)

def test_gate_checks_home_pages_against_the_scope_not_the_extract(monkeypatch):
    # An included course that silently vanished from the extract (not reported as failed) must block publishing.
    import backupsite.main as m
    real = m.extract_all
    def lossy(*a, **k):
        got, failed = real(*a, **k)
        got.pop(2, None)
        return got, failed
    monkeypatch.setattr(m, "extract_all", lossy)
    d = deps(client=Client(courses=(1, 2)))
    summary = run_site(CFG, d)
    assert not summary["published"] and any("home page" in f for f in summary["failures"])

def test_a_course_in_a_hidden_category_is_forbidden_in_the_build():
    class HiddenCat(Client):
        def query(self, sql, ds, max_wait=300):
            rows = super().query(sql, ds, max_wait)
            if "FROM mdl_course c" in sql:
                for r in rows:
                    r["category_visible"] = 0 if r["id"] == 2 else 1
            return rows
    d = deps(client=HiddenCat(courses=(1, 2)))
    summary = run_site(CFG, d)
    assert summary["published"] and summary["courses"] == 1
    assert d.store.get("builds/learn/20261023T060000Z/course/2.html") is None


# --- roster and cost -------------------------------------------------------------------------------------------

def _shard_count(emails):
    return len({ident_hash(PEPPER, "email", e)[:3] for e in emails})

def test_roster_runs_after_publish():
    d = deps()
    summary = run_site(CFG, d)
    assert summary["published"]
    assert summary["roster"] == {"count": 2, "uploaded": _shard_count(["ana@example.org", "bo@example.org"]),
                                 "carried": 0, "dropped": 0}
    rid = "20261023T060000Z"          # the roster id sorts by time, like the build id
    assert d.kv.get("roster:learn:current") == rid
    manifest = json.loads(d.store.get(f"roster/learn/{rid}/manifest.json"))
    assert manifest["id"] == rid and manifest["count"] == 2
    assert json.loads(d.store.get("state/learn/last_roster.json")) == {
        "roster_id": rid, "count": 2, "rules_hash": rules_hash(parse_rules(ROWS))}
    assert d.reporter.events[-1][0] == "build_ok" and d.reporter.events[-1][1]["roster"] == summary["roster"]
    # nothing that identifies a student is alerted
    assert "example.org" not in repr(d.reporter.events) and ident_hash(PEPPER, "email", "ana@example.org") not in repr(d.reporter.events)

def test_roster_only_covers_the_published_courses():
    # a user enrolled only in a course that is not in the copy is not in the roster
    other = _user(5, "cy@example.org", courses="9")
    d = deps(client=Client(users=[*USERS, other]))
    summary = run_site(CFG, d)
    assert summary["roster"]["count"] == 2 and summary["roster"]["dropped"] == 1

def test_second_night_carries_unchanged_shards_and_records_the_dropped_count():
    d = deps()
    first = run_site(CFG, d)
    d.now = lambda: datetime(2026, 10, 24, 6, 0, tzinfo=timezone.utc)
    second = run_site(CFG, d)
    assert second["roster"] == {"count": 2, "uploaded": 0, "carried": first["roster"]["uploaded"], "dropped": 0}
    assert d.kv.get("roster:learn:current") == "20261024T060000Z"
    assert json.loads(d.store.get("state/learn/last_roster.json"))["roster_id"] == "20261024T060000Z"

def test_roster_failure_alerts_and_build_still_published():
    d = deps(client=Client(roster_boom=RuntimeError("ana@example.org password=hunter2")))
    summary = run_site(CFG, d)
    assert summary["published"] and summary["roster"] == "failed"
    assert d.kv.get("learn:current") == "20261023T060000Z"
    assert json.loads(d.store.get("state/learn/last_build.json"))["course_count"] == 1
    assert ("roster_failed", {"reason": "RuntimeError"}) in d.reporter.events
    assert "hunter2" not in repr(d.reporter.events) and "example.org" not in repr(d.reporter.events)
    assert d.reporter.events[-1][0] == "build_ok" and d.reporter.events[-1][1]["roster"] == "failed"
    assert d.kv.get("roster:learn:current") is None and d.store.get("state/learn/last_roster.json") is None
    assert not any(e[0] == "build_failed" for e in d.reporter.events)

def test_roster_publish_failure_is_a_roster_failure_not_a_build_failure():
    d = deps()
    real_put = d.store.put
    def put(key, data, ctype):
        if key.startswith("roster/"):
            raise OSError("R2 down")
        real_put(key, data, ctype)
    d.store.put = put
    summary = run_site(CFG, d)
    assert summary["published"] and summary["roster"] == "failed"
    assert ("roster_failed", {"reason": "OSError"}) in d.reporter.events

def test_roster_gate_failure_alerts_and_keeps_the_old_roster():
    d = deps(client=Client(users=[]))
    summary = run_site(CFG, d)
    assert summary["published"] and summary["roster"] == "failed"
    assert ("roster_gate_failed", {"failures": ["roster is empty"]}) in d.reporter.events
    assert d.kv.get("roster:learn:current") is None and d.store.get("state/learn/last_roster.json") is None

def test_roster_gate_compares_with_the_last_roster_count_unless_the_rules_changed():
    rules_now = rules_hash(parse_rules(ROWS))
    prev = lambda h: json.dumps({"roster_id": "20261022T060000Z", "count": 100, "rules_hash": h}).encode()
    d = deps()
    d.store.put("state/learn/last_roster.json", prev(rules_now), "application/json")
    summary = run_site(CFG, d)
    assert summary["roster"] == "failed"      # 2 users against 100, same rules
    gate = next(e for e in d.reporter.events if e[0] == "roster_gate_failed")
    assert gate[1]["failures"] == ["roster count 2 is more than 15% from the previous 100"]
    assert json.loads(d.store.get("state/learn/last_roster.json"))["count"] == 100   # unchanged
    d = deps()
    d.store.put("state/learn/last_roster.json", prev("an-older-rules-hash"), "application/json")
    assert run_site(CFG, d)["roster"]["count"] == 2    # rules changed: the swing is expected

def test_roster_runs_when_content_gate_fails(monkeypatch):
    # Degrees access must not lag behind enrollment because of a content problem.
    import backupsite.main as m
    real = m.extract_all
    def lossy(*a, **k):
        got, failed = real(*a, **k)
        got.pop(2, None)
        return got, failed
    monkeypatch.setattr(m, "extract_all", lossy)
    d = deps(client=Client(courses=(1, 2)))
    summary = run_site(CFG, d)
    assert not summary["published"] and summary["skipped"] == "gate failed"
    assert summary["roster"]["count"] == 2
    assert d.kv.get("learn:current") is None                         # no new content
    assert d.kv.get("roster:learn:current") == "20261023T060000Z"    # but a new roster
    assert any(e[0] == "gate_failed" for e in d.reporter.events)
    assert json.loads(d.store.get("state/learn/last_roster.json"))["count"] == 2

def test_roster_failure_alongside_a_content_gate_failure_still_reports_both(monkeypatch):
    import backupsite.main as m
    real = m.extract_all
    def lossy(*a, **k):
        got, failed = real(*a, **k)
        got.pop(2, None)
        return got, failed
    monkeypatch.setattr(m, "extract_all", lossy)
    d = deps(client=Client(courses=(1, 2), roster_boom=RuntimeError("x")))
    summary = run_site(CFG, d)
    assert summary["skipped"] == "gate failed" and summary["roster"] == "failed"
    kinds = [e[0] for e in d.reporter.events]
    assert "gate_failed" in kinds and "roster_failed" in kinds and "build_failed" not in kinds

def test_skipped_build_skips_roster():
    cases = []
    d = deps(); d.kv.put("learn:override", "force-static"); cases.append(d)
    d = deps(); d.kv.put("learn:state", json.dumps({"mode": "failover", "since": 0, "bad": 0, "good": 0})); cases.append(d)
    d = deps(probe=(503, "", 0.2)); cases.append(d)
    for d in cases:
        calls = []
        d.usage = lambda: calls.append(1)
        summary = run_site(CFG, d)
        assert "roster" not in summary and summary["published"] is False
        assert d.client.adhoc_calls == 0 and calls == []
        assert d.kv.get("roster:learn:current") is None and d.store.list("roster/") == []
        assert d.store.get("state/learn/last_roster.json") is None
        assert [e[0] for e in d.reporter.events] == ["build_skipped"]

def test_no_include_rules_means_no_roster():
    d = deps(rows=[["type", "id", "action"]])
    assert "roster" not in run_site(CFG, d) and d.client.adhoc_calls == 0

def test_an_empty_pepper_never_publishes_a_roster():
    d = deps()
    d.pepper = ""
    summary = run_site(CFG, d)
    assert summary["published"] and summary["roster"] == "failed"
    assert ("roster_failed", {"reason": "ValueError"}) in d.reporter.events
    assert d.store.list("roster/") == []

BIG = Usage(requests=500_000_000, r2_class_a=0, r2_class_b=0, r2_storage_gb=0, do_requests=0)   # well over $40
QUIET = Usage(requests=1_000, r2_class_a=1_000, r2_class_b=1_000, r2_storage_gb=1, do_requests=1_000)

def test_cost_high_alert_on_learn_only():
    from backupsite.cost import COST_ALERT_USD, estimate_month
    day = datetime(2026, 10, 23, 6, 0, tzinfo=timezone.utc)
    expected = estimate_month(BIG, day.day, 31)
    assert expected > COST_ALERT_USD
    d = deps(usage=lambda: BIG)
    summary = run_site(CFG, d)
    assert summary["published"]
    assert ("cost_high", {"estimate": expected}) in d.reporter.events
    assert d.reporter.events[-1][0] == "build_ok"
    # Degrees has no usage source, and a stray usage function is never used there
    called = []
    d = deps(usage=lambda: called.append(1) or BIG)
    d.client = Client()
    run_site(CFG_DEGREES, d)
    assert called == [] and not any(e[0].startswith("cost") for e in d.reporter.events)
    d = deps(usage=None)
    run_site(CFG_DEGREES, d)
    assert not any(e[0].startswith("cost") for e in d.reporter.events)
    # a quiet month sends nothing
    d = deps(usage=lambda: QUIET)
    run_site(CFG, d)
    assert not any(e[0].startswith("cost") for e in d.reporter.events)
    # Learn without a usage source (not configured) sends nothing either
    d = deps(usage=None)
    run_site(CFG, d)
    assert not any(e[0].startswith("cost") for e in d.reporter.events)

def test_cost_alert_also_fires_on_the_day_a_month_starts():
    d = deps(usage=lambda: BIG)
    d.now = lambda: datetime(2026, 11, 1, 6, 0, tzinfo=timezone.utc)
    run_site(CFG, d)
    assert any(e[0] == "cost_high" for e in d.reporter.events)       # no early-month skip

def test_cost_check_failure_never_fails_run():
    import requests
    def boom_runtime():
        raise RuntimeError("token=SECRETTOKEN rejected")
    def boom_http():
        raise requests.HTTPError("401 for url with SECRETTOKEN")
    for usage, name in ((boom_runtime, "RuntimeError"), (boom_http, "HTTPError"),
                        (lambda: object(), "AttributeError")):    # estimate_month chokes on a bad Usage
        d = deps(usage=usage)
        summary = run_site(CFG, d)
        assert summary["published"] and d.kv.get("learn:current") == "20261023T060000Z"
        assert ("cost_check_failed", {"reason": name}) in d.reporter.events
        assert "SECRETTOKEN" not in repr(d.reporter.events)
        assert not any(e[0] in ("build_failed", "cost_high") for e in d.reporter.events)
        assert d.reporter.events[-1][0] == "build_ok"

def test_cost_check_runs_even_when_the_roster_failed():
    d = deps(client=Client(roster_boom=RuntimeError("x")), usage=lambda: BIG)
    run_site(CFG, d)
    kinds = [e[0] for e in d.reporter.events]
    assert "roster_failed" in kinds and "cost_high" in kinds

def test_cost_check_runs_when_the_content_gate_fails():
    d = deps(client=Client(courses=(1, 2), fail=(1, 2)), usage=lambda: BIG)
    summary = run_site(CFG, d)
    assert summary["skipped"] == "gate failed"
    assert any(e[0] == "cost_high" for e in d.reporter.events)

def test_month_usage_window_is_the_first_of_the_month_to_now():
    from backupsite.main import _month_usage
    seen = {}
    def fake_fetch(account, token, start, end):
        seen.update(account=account, token=token, start=start, end=end)
        return QUIET
    now = datetime(2026, 10, 23, 6, 17, 42, tzinfo=timezone.utc)
    assert _month_usage("acct", "tok", now, fetch=fake_fetch) is QUIET
    assert seen == {"account": "acct", "token": "tok", "start": datetime(2026, 10, 1, tzinfo=timezone.utc), "end": now}

def test_deploy_script_passes_the_new_secrets():
    import pathlib
    text = (pathlib.Path(__file__).resolve().parents[1] / "deploy" / "deploy.sh").read_text()
    assert text.count("ROSTER_PEPPER=backup-roster-pepper:latest") == 1       # in the one loop, so on both jobs
    assert text.count("CF_ANALYTICS_TOKEN=backup-cf-analytics-token:latest") == 1
    assert 'if [ "$SITE" = learn ]' in text                                   # ...added for Learn only
    assert "backup-roster-pepper" in text.split("--set-secrets")[0] and "backup-cf-analytics-token" in text.split("--set-secrets")[0]   # reminder echo

# --- Generico templates ----------------------------------------------------------------------------------------

def test_generico_templates_are_fetched_expanded_and_pass_the_gate(fixture_json):
    import dataclasses
    rows = fixture_json("generico_learn.json")
    kinds = [r["value"] for r in rows if r["name"].startswith("templatekey_")]
    class WithTags(Client):
        def query(self, sql, ds, max_wait=300):
            rows = super().query(sql, ds, max_wait)
            if "FROM mdl_page" in sql:
                for r in rows:
                    r["content"] = "".join(f'{{GENERICO:type="{k}",embedid="e9",category="Biz"}}' for k in kinds)
            return rows
    client = WithTags()
    client.generico = rows
    d = deps(client=client)
    # No configured contact address: the template's own contact@saylor.org must not trip the email gate.
    summary = run_site(dataclasses.replace(CFG, contact_emails=()), d)
    assert summary["published"], summary.get("failures")
    page = d.store.get("builds/learn/20261023T060000Z/cm/101.html").decode()
    assert 'src="https://view.genially.com/e9"' in page and "contact@saylor.org" in page
    assert "Enroll Me" not in page and "<script" not in page

def test_failed_template_lookup_alerts_and_still_publishes():
    class C(Client):
        def query(self, sql, ds, max_wait=300):
            if "mdl_config_plugins" in sql:
                raise RuntimeError("redash down")
            return super().query(sql, ds, max_wait)
    d = deps(client=C())
    out = run_site(CFG, d)
    assert out["published"] is True
    assert ("generico_failed", {"reason": "RuntimeError"}) in d.reporter.events

# --- Theme ----------------------------------------------------------------------------------------------------

LOGO_HASH = "ab" * 20
FOOTNOTE = ('<p style="color:#fff"><a href="https://l.example/course/view.php?id=7" onclick="x()">Courses</a> '
            '<a href="javascript:alert(1)">Bad</a> <a href="https://learn.saylor.org/admin/index.php">Admin</a> '
            '<a href="mailto:contact@saylor.org">contact@saylor.org</a></p><script>steal()</script>')

class Resp:
    def __init__(self, content): self.status_code, self.content, self.headers = 200, content, {"Content-Type": "image/svg+xml"}

class Session:
    def __init__(self, content): self.content, self.urls = content, []
    def get(self, url, timeout=None):
        self.urls.append(url)
        return Resp(self.content)

def _themed_client(fixture_bytes):
    c = Client()
    c.theme = [{"name": "brandcolor", "value": "#152233"}, {"name": "linkcolor", "value": "red;}body{x"},
               {"name": "logo", "value": "/saylor-university-logo.svg"}, {"name": "footnote", "value": FOOTNOTE}]
    c.logo = [{"contenthash": LOGO_HASH, "filename": "saylor-university-logo.svg", "mimetype": "image/svg+xml", "filesize": 12780}]
    return c

def test_theme_logo_is_downloaded_once_written_as_an_asset_and_the_footer_passes_the_gate():
    import dataclasses, pathlib
    svg = (pathlib.Path(__file__).parent / "fixtures" / "saylor-university-logo.svg").read_bytes()
    sess = Session(svg)
    d = deps(client=_themed_client(svg), session_factory=lambda: sess)
    out = run_site(dataclasses.replace(CFG, contact_emails=()), d)
    assert out["published"], out.get("failures")
    assert out["logo"] is True
    assert sess.urls == ["https://l.example/pluginfile.php/1/theme_catawesome/logo/0/saylor-university-logo.svg"]
    base = "builds/learn/20261023T060000Z/"
    assert d.store.get(base + "assets/logo.svg") == svg
    page = d.store.get(base + "cm/101.html").decode()
    assert '<img src="/_backup/assets/logo.svg" alt="Saylor University" height="36">' in page
    foot = page.split("<footer>")[1]
    assert 'href="/course/view.php?id=7">Courses</a>' in foot and "onclick" not in foot and "javascript:" not in foot
    assert "style=" not in foot and "steal" not in page and "<script" not in page and "/admin/" not in foot
    css = d.store.get(base + "assets/style.css").decode()
    assert "--link:#185fa5" in css                                   # the invalid link color fell back
    # Second night: the logo is already stored, so nothing is downloaded.
    d.now = lambda: datetime(2026, 10, 24, 6, 0, tzinfo=timezone.utc)
    run_site(dataclasses.replace(CFG, contact_emails=()), d)
    assert len(sess.urls) == 1

def test_failed_theme_lookup_alerts_and_publishes_with_the_default_look():
    class C(Client):
        def query(self, sql, ds, max_wait=300):
            if "theme_catawesome" in sql:
                raise RuntimeError("redash down")
            return super().query(sql, ds, max_wait)
    d = deps(client=C())
    out = run_site(CFG, d)
    assert out["published"] is True and out["logo"] is False
    assert ("theme_failed", {"reason": "RuntimeError"}) in d.reporter.events
    base = "builds/learn/20261023T060000Z/"
    assert "--brand:#152233" in d.store.get(base + "assets/style.css").decode()
    page = d.store.get(base + "cm/101.html").decode()
    assert "<header><a href=\"/\">Saylor Learn: backup copy</a></header>" in page and "<!--BACKUP_BANNER-->" in page

def test_an_unsafe_svg_logo_falls_back_to_the_text_header():
    bad = b'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'
    d = deps(client=_themed_client(bad), session_factory=lambda: Session(bad))
    out = run_site(CFG, d)
    assert out["published"] and out["logo"] is False
    assert "builds/learn/20261023T060000Z/assets/logo.svg" not in d.store.objs
    assert "Saylor Learn: backup copy" in d.store.get("builds/learn/20261023T060000Z/cm/101.html").decode()
