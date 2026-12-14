import json

import pytest
import requests

from backupsite.static_backup_cli import CheckResult, check_host, main
from backupsite.kv import MemoryKV
from backupsite.storage import MemoryStore

NOON_EDT = 1792684800   # 2026-10-22 16:00 UTC


def test_on_off_auto_and_status(capsys):
    kv = MemoryKV()
    assert main(["on", "learn"], kv=kv) == 0 and kv.get("learn:override") == "force-static"
    assert main(["off", "learn"], kv=kv) == 0 and kv.get("learn:override") == "force-origin"
    assert main(["auto", "learn"], kv=kv) == 0 and kv.get("learn:override") == "auto"
    assert main(["status", "learn"], kv=kv) == 0
    assert "override: auto" in capsys.readouterr().out


def test_status_shows_mode_build_last_five_switches_and_drill_in_eastern(capsys):
    kv = MemoryKV()
    kv.put("learn:state", json.dumps({"mode": "failover", "since": NOON_EDT, "bad": 0, "good": 2}))
    kv.put("learn:current", "20261022T060000Z")
    kv.put("learn:history", json.dumps([{"at": NOON_EDT + i, "from": "normal", "to": "failover", "reason": f"r{i}"} for i in range(7)]))
    kv.put("learn:drill", json.dumps({"warn_from": NOON_EDT, "switch_at": NOON_EDT + 7200, "switch_until": NOON_EDT + 7500}))
    assert main(["status", "learn"], kv=kv) == 0
    out = capsys.readouterr().out
    assert "mode: failover" in out
    assert "override: auto" in out                       # nothing stored means auto
    assert "current build: 20261022T060000Z" in out
    assert "r6" in out and "r2" in out and "r1" not in out   # last 5 of 7
    assert "Oct 22, 2026, 12:00 PM EDT" in out           # history and drill times are Eastern
    assert "Oct 22, 2026, 2:00 PM EDT" in out            # drill switch_at


def test_status_on_a_fresh_site_does_not_crash(capsys):
    assert main(["status", "degrees"], kv=MemoryKV(), now=NOON_EDT) == 0
    out = capsys.readouterr().out
    assert "mode: normal" in out and "effective: normal" in out
    assert "drill: none" in out and "recent switches: none" in out
    assert "banner: default" in out and "status note: none" in out


def test_status_shows_the_custom_banner_and_note(capsys):
    kv = MemoryKV()
    kv.put("learn:banner", "Studying only for now.")
    kv.put("learn:status_note", "Back by 10am EDT.")
    assert main(["status", "learn"], kv=kv, now=NOON_EDT) == 0
    out = capsys.readouterr().out
    assert "banner: Studying only for now." in out and "status note: Back by 10am EDT." in out
    kv.put("learn:status_note", "")   # an old blank write counts as no note, as in the Worker
    assert main(["status", "learn"], kv=kv, now=NOON_EDT) == 0
    assert "status note: none" in capsys.readouterr().out


@pytest.mark.parametrize("mode,override,drill_offset,expected", [
    ("normal", None, None, "normal"),
    ("failover", None, None, "failover"),
    ("failover", "auto", None, "failover"),
    ("normal", "force-static", None, "failover"),         # force-static wins over a healthy state
    ("failover", "force-origin", None, "normal"),         # force-origin wins over a failed state
    ("normal", "auto", (-10, 290), "failover"),           # inside the drill's switch window
    ("normal", "auto", (0, 300), "failover"),             # switch_at is inclusive
    ("normal", "auto", (-300, 0), "normal"),              # switch_until is exclusive
    ("normal", "auto", (60, 360), "normal"),              # drill not started yet
    ("normal", "force-origin", (-10, 290), "normal"),     # an override beats the drill
    ("normal", "nonsense", None, "normal"),               # unknown override values fall through, like the Worker
])
def test_status_effective_mode_matches_the_workers(capsys, mode, override, drill_offset, expected):
    kv = MemoryKV()
    kv.put("learn:state", json.dumps({"mode": mode, "since": 0, "bad": 0, "good": 0}))
    if override:
        kv.put("learn:override", override)
    if drill_offset:
        start, end = drill_offset
        kv.put("learn:drill", json.dumps({"warn_from": NOON_EDT - 7200, "switch_at": NOON_EDT + start, "switch_until": NOON_EDT + end}))
    assert main(["status", "learn"], kv=kv, now=NOON_EDT) == 0
    assert f"effective: {expected}" in capsys.readouterr().out


def test_drill_schedules_warning_then_switch():
    kv = MemoryKV()
    assert main(["drill", "degrees", "--warn-minutes", "120", "--minutes", "5"], kv=kv, now=1000) == 0
    d = json.loads(kv.get("degrees:drill"))
    assert d == {"warn_from": 1000, "switch_at": 1000 + 7200, "switch_until": 1000 + 7500}


def test_drill_prints_the_switch_time_in_eastern(capsys):
    assert main(["drill", "learn"], kv=MemoryKV(), now=NOON_EDT) == 0
    assert "Oct 22, 2026, 2:00 PM EDT for 5 minutes" in capsys.readouterr().out


def test_rollback_reports_error_cleanly(capsys):
    assert main(["rollback", "learn"], kv=MemoryKV(), store=MemoryStore()) == 1
    assert "no complete build" in capsys.readouterr().err


def test_rollback_moves_the_pointer(capsys):
    kv, store = MemoryKV(), MemoryStore()
    for b in ("20261020T060000Z", "20261021T060000Z"):
        store.put(f"builds/learn/{b}/_complete", b"ok", "text/plain")
    kv.put("learn:current", "20261021T060000Z")
    assert main(["rollback", "learn"], kv=kv, store=store) == 0
    assert kv.get("learn:current") == "20261020T060000Z"
    assert "rolled back to 20261020T060000Z" in capsys.readouterr().out


def test_note_sets_the_text_and_clear_deletes_the_key():
    kv = MemoryKV()
    assert main(["note", "learn", "Back by 10am EDT."], kv=kv) == 0
    assert kv.get("learn:status_note") == "Back by 10am EDT."
    assert main(["note", "learn", "--clear"], kv=kv) == 0
    assert "learn:status_note" not in kv.d   # deleted, not stored as ""


def test_note_needs_exactly_one_of_text_or_clear(capsys):
    kv = MemoryKV()
    kv.put("learn:status_note", "keep")
    assert main(["note", "learn"], kv=kv) == 2
    assert main(["note", "learn", "text", "--clear"], kv=kv) == 2
    assert main(["note", "learn", "   "], kv=kv) == 2   # a blank note is --clear in disguise
    assert kv.get("learn:status_note") == "keep"
    assert capsys.readouterr().err.count("\n") == 3


def test_banner_sets_the_text_and_default_deletes_the_key():
    kv = MemoryKV()
    assert main(["banner", "degrees", "Studying only for now."], kv=kv) == 0
    assert kv.get("degrees:banner") == "Studying only for now."
    assert main(["banner", "degrees", "--default"], kv=kv) == 0
    assert "degrees:banner" not in kv.d   # the Worker falls back to its default text


def test_banner_rejects_blank_text_and_needs_exactly_one_of_text_or_default():
    kv = MemoryKV()
    kv.put("degrees:banner", "keep")
    for argv in (["banner", "degrees", ""], ["banner", "degrees", "  \t"], ["banner", "degrees"],
                 ["banner", "degrees", "text", "--default"]):
        assert main(argv, kv=kv) == 2
    assert kv.get("degrees:banner") == "keep"


def test_bad_site_rejected():
    assert main(["on", "moodle"], kv=MemoryKV()) == 2


COPY_VERIFIED = "PASS (copy verified: catalog, course, page, book, writes blocked)"
ORIGIN_ONLY = "PASS (origin answering; copy NOT checked)"


def test_check_says_what_it_verified(capsys):
    assert main(["check", "learn.saylor.org"], check=lambda host: CheckResult([], True)) == 0
    assert capsys.readouterr().out.strip() == COPY_VERIFIED
    assert main(["check", "learn.saylor.org"], check=lambda host: CheckResult([], False)) == 0
    assert capsys.readouterr().out.strip() == ORIGIN_ONLY


def test_check_exits_nonzero_and_lists_the_failures(capsys):
    assert main(["check", "learn.saylor.org"], check=lambda host: CheckResult(["/ -> 503"], False)) == 1
    out = capsys.readouterr().out
    assert "FAIL" in out and "/ -> 503" in out and "PASS" not in out


def test_check_expect_copy_fails_when_the_origin_answered(capsys):
    assert main(["check", "learn.saylor.org", "--expect-copy"], check=lambda host: CheckResult([], False)) == 1
    out = capsys.readouterr().out
    assert out.startswith("FAIL") and "expected the backup copy" in out and "PASS" not in out


def test_check_expect_copy_passes_when_the_copy_answered(capsys):
    assert main(["check", "learn.saylor.org", "--expect-copy"], check=lambda host: CheckResult([], True)) == 0
    assert capsys.readouterr().out.strip() == COPY_VERIFIED


def test_check_without_expect_copy_does_not_fail_on_the_origin():
    assert main(["check", "learn.saylor.org"], check=lambda host: CheckResult([], False)) == 0


@pytest.mark.parametrize("exc", [requests.ConnectionError("no route"), ValueError("bad json"), KeyError("courses"), TypeError("not a dict")])
def test_check_reports_an_error_as_a_failure_not_a_traceback(capsys, exc):
    def boom(host):
        raise exc
    assert main(["check", "learn.saylor.org"], check=boom) == 1
    out = capsys.readouterr().out
    assert out.startswith("FAIL") and "could not finish" in out
    assert main(["check", "learn.saylor.org", "--expect-copy"], check=boom) == 1
    assert "expected the backup copy" not in capsys.readouterr().out   # the crash is the reason, not a missing copy


# check_host, with fake get/post (no network)

class Resp:
    def __init__(self, status=200, headers=None, body=None, text=""):
        self.status_code, self.headers, self._body, self.text = status, headers or {}, body, text

    def json(self):
        return self._body


COPY = {"X-Backup-Copy": "1"}
TOKEN = "stafftoken123"   # a test value; the real one comes from BACKUP_STAFF_TOKEN
URLMAP = {"courses": {"1249": "course/1249.html"},
          "cms": {"5": {"course": 1249, "kind": "page"}, "8": {"course": 1249, "kind": "page"},
                  "6": {"course": 1249, "kind": "quiz"}, "7": {"course": 1249, "kind": "book"}}}


def fake_get(table, seen=None):
    def get(url, timeout=None, headers=None):
        if seen is not None:
            seen.append(url)
        return table.get(url.removeprefix("https://learn.saylor.org"), Resp(404))
    return get


def good_table():
    return {"/": Resp(200, COPY), "/_backup/urlmap.json": Resp(200, COPY, URLMAP),
            "/course/view.php?id=1249": Resp(200, COPY),
            "/mod/page/view.php?id=5": Resp(200, COPY), "/mod/book/view.php?id=7": Resp(200, COPY)}


def ajax_503(url, json=None, timeout=None, headers=None):
    return Resp(503, {"Content-Type": "application/json"})


def test_check_host_passes_on_a_healthy_failover_copy():
    seen = []
    res = check_host("learn.saylor.org", get=fake_get(good_table(), seen), post=ajax_503, staff_token=TOKEN)
    assert res == CheckResult([], True)
    # the first course, then one page and one book (a second page and the quiz are not tried)
    assert "https://learn.saylor.org/course/view.php?id=1249" in seen
    assert "https://learn.saylor.org/mod/page/view.php?id=5" in seen
    assert "https://learn.saylor.org/mod/book/view.php?id=7" in seen
    assert "https://learn.saylor.org/mod/page/view.php?id=8" not in seen


def test_check_host_fails_when_the_ajax_post_is_not_a_503():
    for bad in (Resp(200, {"Content-Type": "application/json"}), Resp(503, {"Content-Type": "text/html"})):
        res = check_host("learn.saylor.org", get=fake_get(good_table()), post=lambda url, json=None, timeout=None, headers=None, r=bad: r, staff_token=TOKEN)
        assert res.copy and len(res.fails) == 1 and "POST /lib/ajax/service.php" in res.fails[0]


def test_check_host_fails_when_a_copy_page_is_missing_or_not_the_copy():
    t = good_table()
    t["/course/view.php?id=1249"] = Resp(404, COPY)
    t["/mod/book/view.php?id=7"] = Resp(200)   # 200 but not from the copy
    res = check_host("learn.saylor.org", get=fake_get(t), post=ajax_503, staff_token=TOKEN)
    assert res.fails == ["course 1249 -> 404", "book 7 -> 200"]


def test_check_host_in_normal_mode_only_checks_the_front_page_and_says_the_copy_was_not_checked():
    # No X-Backup-Copy on "/": the origin is answering, so no copy checks and no POST are made.
    def no_post(*a, **k):
        raise AssertionError("must not POST in normal mode")
    assert check_host("learn.saylor.org", get=fake_get({"/": Resp(200)}), post=no_post) == CheckResult([], False)
    assert check_host("learn.saylor.org", get=fake_get({"/": Resp(502)}), post=no_post) == CheckResult(["/ -> 502"], False)


@pytest.mark.parametrize("urlmap,message", [
    ({"courses": {}, "cms": URLMAP["cms"]}, "urlmap has no courses"),
    ({"courses": URLMAP["courses"], "cms": {}}, "urlmap has no page activity"),
    ({"courses": URLMAP["courses"], "cms": {"6": {"course": 1249, "kind": "quiz"}}}, "urlmap has no page activity"),
    ({"courses": URLMAP["courses"], "cms": {"5": {"course": 1249, "kind": "page"}}}, "urlmap has no book activity"),
])
def test_check_host_fails_when_the_urlmap_has_nothing_to_check(urlmap, message):
    t = good_table()
    t["/_backup/urlmap.json"] = Resp(200, COPY, urlmap)
    res = check_host("learn.saylor.org", get=fake_get(t), post=ajax_503, staff_token=TOKEN)
    assert any(message in f for f in res.fails)
    assert res.copy   # the copy answered; it is the map that is empty


def test_check_host_reports_an_unreadable_urlmap_and_still_checks_that_writes_are_blocked():
    t = good_table()
    t["/_backup/urlmap.json"] = Resp(404, COPY)
    res = check_host("learn.saylor.org", get=fake_get(t), post=ajax_503, staff_token=TOKEN)
    assert res == CheckResult(["/_backup/urlmap.json -> 404"], True)


# the staff token: in failover the Worker shows copy content only to signed-in students or staff, so `check` proves the
# copy with the X-Backup-Staff header (BACKUP_STAFF_TOKEN). The sign-in page it gets without one carries no X-Backup-Copy.

SIGNIN_PAGE = Resp(200, {"X-Robots-Tag": "noindex"}, text='<form method="post" action="/_backup/auth/email">Email me a code</form>')


def recording(table, seen):
    """get and post fakes that keep (method, url, headers) of every request. Both accept headers, as requests does."""
    def get(url, timeout=None, headers=None):
        seen.append(("GET", url, headers))
        return table.get(url.removeprefix("https://learn.saylor.org"), Resp(404))

    def post(url, json=None, timeout=None, headers=None):
        seen.append(("POST", url, headers))
        return ajax_503(url)
    return get, post


def test_check_sends_the_staff_header_on_every_request():
    seen = []
    get, post = recording(good_table(), seen)
    assert check_host("learn.saylor.org", get=get, post=post, staff_token=TOKEN) == CheckResult([], True)
    assert {m for m, _, _ in seen} == {"GET", "POST"} and len(seen) == 6   # /, urlmap, course, page, book, ajax post
    assert all(h == {"X-Backup-Staff": TOKEN} for _, _, h in seen)


def test_check_sends_no_staff_header_without_a_token():
    seen = []
    get, post = recording({"/": Resp(200)}, seen)   # normal mode: the origin answers, no token needed
    assert check_host("learn.saylor.org", get=get, post=post) == CheckResult([], False)
    assert seen == [("GET", "https://learn.saylor.org/", None)]


def test_check_without_a_token_reports_the_env_name_on_a_copy_answer():
    seen = []
    get, post = recording(good_table(), seen)
    res = check_host("learn.saylor.org", get=get, post=post)   # the copy answers "/", but urlmap.json is staff-only
    assert res == CheckResult(["staff token missing: set BACKUP_STAFF_TOKEN"], True)
    assert not any("urlmap" in url for _, url, _ in seen)   # nothing deeper is tried without the token


def test_check_without_a_token_recognizes_the_sign_in_page_the_gate_gives():
    # In failover a request with no session and no staff header gets the sign-in page, which has no X-Backup-Copy.
    # That is the copy answering behind its gate, not the origin: say what is missing instead of passing as "origin".
    res = check_host("learn.saylor.org", get=fake_get({"/": SIGNIN_PAGE}), post=ajax_503)
    assert res == CheckResult(["staff token missing: set BACKUP_STAFF_TOKEN"], True)


def test_check_with_a_token_the_worker_refuses_says_so():
    res = check_host("learn.saylor.org", get=lambda url, timeout=None, headers=None: SIGNIN_PAGE, post=ajax_503, staff_token=TOKEN)
    assert res.copy and len(res.fails) == 1
    assert "staff token refused" in res.fails[0] and "backup-staff-token" in res.fails[0] and TOKEN not in res.fails[0]


def test_check_with_a_token_in_normal_mode_still_passes_as_origin():
    seen = []
    get, post = recording({"/": Resp(200)}, seen)
    assert check_host("learn.saylor.org", get=get, post=post, staff_token=TOKEN) == CheckResult([], False)


def test_main_reads_the_staff_token_from_the_environment(monkeypatch, capsys):
    got = []
    monkeypatch.setattr("backupsite.static_backup_cli.check_host",
                        lambda host, staff_token=None: got.append((host, staff_token)) or CheckResult([], True))
    monkeypatch.setenv("BACKUP_STAFF_TOKEN", TOKEN)
    assert main(["check", "learn.saylor.org"]) == 0
    monkeypatch.setenv("BACKUP_STAFF_TOKEN", "")
    assert main(["check", "learn.saylor.org"]) == 0
    monkeypatch.delenv("BACKUP_STAFF_TOKEN")
    assert main(["check", "learn.saylor.org"]) == 0
    assert got == [("learn.saylor.org", TOKEN), ("learn.saylor.org", None), ("learn.saylor.org", None)]
    assert TOKEN not in capsys.readouterr().out   # the token is never printed


def test_main_prints_the_missing_token_failure(monkeypatch, capsys):
    monkeypatch.delenv("BACKUP_STAFF_TOKEN", raising=False)
    get = fake_get({"/": SIGNIN_PAGE})
    monkeypatch.setattr("backupsite.static_backup_cli.check_host",
                        lambda host, staff_token=None: check_host(host, get=get, post=ajax_503, staff_token=staff_token))
    assert main(["check", "learn.saylor.org", "--expect-copy"]) == 1
    out = capsys.readouterr().out
    assert out.startswith("FAIL") and "staff token missing: set BACKUP_STAFF_TOKEN" in out
    assert "expected the backup copy" not in out   # the copy did answer; the missing token is the reason


# missing production credentials

ENV_NAMES = ["BACKUP_CF_ACCOUNT_ID", "BACKUP_CF_KV_NAMESPACE_ID", "BACKUP_CF_KV_TOKEN", "R2_BUCKET", "R2_ENDPOINT", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"]


@pytest.fixture
def empty_env(monkeypatch):
    for n in ENV_NAMES:
        monkeypatch.delenv(n, raising=False)


def test_missing_cloudflare_env_is_one_clear_line_and_exit_1(empty_env, capsys):
    assert main(["status", "learn"]) == 1
    captured = capsys.readouterr()
    assert captured.err == "error: BACKUP_CF_ACCOUNT_ID is not set (source ~/.config/moodle-static-backup/env first)\n"
    assert captured.out == ""


def test_missing_r2_env_is_one_clear_line_and_exit_1(empty_env, capsys):
    assert main(["rollback", "learn"], kv=MemoryKV()) == 1
    assert capsys.readouterr().err == "error: R2_BUCKET is not set (source ~/.config/moodle-static-backup/env first)\n"


def test_missing_env_names_the_first_unset_variable_and_never_prints_a_value(empty_env, monkeypatch, capsys):
    monkeypatch.setenv("BACKUP_CF_ACCOUNT_ID", "acct-secret-value")
    monkeypatch.setenv("BACKUP_CF_KV_NAMESPACE_ID", "ns-secret-value")
    assert main(["on", "learn"]) == 1
    err = capsys.readouterr().err
    assert err == "error: BACKUP_CF_KV_TOKEN is not set (source ~/.config/moodle-static-backup/env first)\n"
    assert "secret-value" not in err


def test_an_empty_value_counts_as_not_set(empty_env, monkeypatch, capsys):
    monkeypatch.setenv("BACKUP_CF_ACCOUNT_ID", "")
    assert main(["off", "learn"]) == 1
    assert "BACKUP_CF_ACCOUNT_ID is not set" in capsys.readouterr().err


def test_check_and_bad_site_need_no_credentials(empty_env):
    assert main(["check", "learn.saylor.org"], check=lambda host: CheckResult([], False)) == 0
    assert main(["on", "moodle"]) == 2


# alerts: every successful change posts one n8n event (never on a failure, never with a secret)

class Rec:
    def __init__(self):
        self.events = []

    def send(self, event, site, **fields):
        self.events.append((event, site, fields))


def test_override_changes_alert_with_the_new_value():
    kv, rec = MemoryKV(), Rec()
    for cmd, value in (("on", "force-static"), ("off", "force-origin"), ("auto", "auto")):
        assert main([cmd, "learn"], kv=kv, reporter=rec) == 0
    assert rec.events == [("override_change", "learn", {"override": v}) for v in ("force-static", "force-origin", "auto")]


def test_banner_changes_alert_with_the_text_or_the_default():
    kv, rec = MemoryKV(), Rec()
    assert main(["banner", "degrees", "Studying only for now."], kv=kv, reporter=rec) == 0
    assert main(["banner", "degrees", "--default"], kv=kv, reporter=rec) == 0
    assert rec.events == [("banner_change", "degrees", {"action": "set", "text": "Studying only for now."}),
                          ("banner_change", "degrees", {"action": "default", "text": None})]


def test_note_changes_alert_with_the_text_or_the_clear():
    kv, rec = MemoryKV(), Rec()
    assert main(["note", "learn", "Back by 10am EDT."], kv=kv, reporter=rec) == 0
    assert main(["note", "learn", "--clear"], kv=kv, reporter=rec) == 0
    assert rec.events == [("note_change", "learn", {"action": "set", "text": "Back by 10am EDT."}),
                          ("note_change", "learn", {"action": "clear", "text": None})]


def test_drill_alerts_with_the_window():
    rec = Rec()
    assert main(["drill", "learn"], kv=MemoryKV(), now=NOON_EDT, reporter=rec) == 0
    assert rec.events == [("drill_scheduled", "learn", {
        "warn_from": NOON_EDT, "switch_at": NOON_EDT + 7200, "switch_until": NOON_EDT + 7500,
        "switch_at_et": "Oct 22, 2026, 2:00 PM EDT", "minutes": 5})]


def test_rollback_alerts_with_the_build_id():
    kv, store, rec = MemoryKV(), MemoryStore(), Rec()
    for b in ("20261020T060000Z", "20261021T060000Z"):
        store.put(f"builds/learn/{b}/_complete", b"ok", "text/plain")
    kv.put("learn:current", "20261021T060000Z")
    assert main(["rollback", "learn"], kv=kv, store=store, reporter=rec) == 0
    assert rec.events == [("rollback", "learn", {"build_id": "20261020T060000Z"})]


def test_status_and_check_send_no_alert():
    rec = Rec()
    assert main(["status", "learn"], kv=MemoryKV(), now=NOON_EDT, reporter=rec) == 0
    assert main(["check", "learn.saylor.org"], check=lambda host: CheckResult([], False), reporter=rec) == 0
    assert rec.events == []


def test_a_failed_command_sends_no_alert(capsys):
    rec = Rec()
    assert main(["on", "moodle"], kv=MemoryKV(), reporter=rec) == 2                               # unknown site
    assert main(["banner", "learn", "  "], kv=MemoryKV(), reporter=rec) == 2                       # blank text
    assert main(["note", "learn"], kv=MemoryKV(), reporter=rec) == 2                               # neither text nor --clear
    assert main(["rollback", "learn"], kv=MemoryKV(), store=MemoryStore(), reporter=rec) == 1      # nothing to roll back to
    assert rec.events == []


def test_an_alert_that_cannot_be_sent_does_not_fail_the_command(capsys):
    from backupsite.report import Reporter

    def broken_post(url, json=None, timeout=None):
        raise requests.ConnectionError("n8n down")
    kv = MemoryKV()
    assert main(["off", "learn"], kv=kv, reporter=Reporter("https://hooks.example/abc", post=broken_post)) == 0
    assert kv.get("learn:override") == "force-origin"      # the change itself already happened
    assert "webhook failed: ConnectionError" in capsys.readouterr().out


def test_the_posted_payload_is_labelled_as_the_cli_and_never_holds_the_webhook_url():
    from backupsite.report import Reporter
    sent = []
    secret_url = "https://hooks.example/SECRET-PATH"
    reporter = Reporter(secret_url, post=lambda url, json=None, timeout=None: sent.append((url, json)), source="moodle-static-backup-cli")
    assert main(["on", "learn"], kv=MemoryKV(), reporter=reporter) == 0
    (url, payload), = sent
    assert url == secret_url
    assert payload == {"source": "moodle-static-backup-cli", "event": "override_change", "site": "learn", "override": "force-static"}
    assert "SECRET-PATH" not in str(payload)


def test_the_default_reporter_comes_from_n8n_webhook_url(monkeypatch, capsys):
    made = []

    class FakeReporter:
        def __init__(self, url, **kw):
            made.append((url, kw))

        def send(self, event, site, **fields):
            made.append((event, site, fields))
    monkeypatch.setattr("backupsite.static_backup_cli.Reporter", FakeReporter)
    monkeypatch.setenv("N8N_WEBHOOK_URL", "https://hooks.example/abc")
    assert main(["auto", "learn"], kv=MemoryKV()) == 0
    assert made == [("https://hooks.example/abc", {"source": "moodle-static-backup-cli"}), ("override_change", "learn", {"override": "auto"})]


def test_with_no_webhook_the_command_works_and_says_no_alert_was_sent(capsys):
    kv = MemoryKV()
    assert main(["on", "learn"], kv=kv) == 0
    captured = capsys.readouterr()
    assert kv.get("learn:override") == "force-static"
    assert "N8N_WEBHOOK_URL is not set, so no alert was sent" in captured.err
    assert "override set to force-static" in captured.out


def test_drill_cancel_removes_the_drill_and_alerts(capsys):
    kv, rec = MemoryKV(), Rec()
    assert main(["drill", "learn"], kv=kv, now=NOON_EDT, reporter=rec) == 0
    assert main(["drill", "learn", "--cancel"], kv=kv, now=NOON_EDT, reporter=rec) == 0
    assert kv.get("learn:drill") is None
    assert rec.events[-1] == ("drill_cancelled", "learn", {})
    assert "drill cancelled" in capsys.readouterr().out


def test_drill_cancel_with_no_drill_still_succeeds():
    kv, rec = MemoryKV(), Rec()
    assert main(["drill", "degrees", "--cancel"], kv=kv, now=NOON_EDT, reporter=rec) == 0
    assert rec.events == [("drill_cancelled", "degrees", {})]


def test_static_backup_on_without_a_published_copy_warns_but_still_sets_the_override(capsys):
    kv = MemoryKV()
    assert main(["on", "learn"], kv=kv, reporter=Rec()) == 0
    assert kv.get("learn:override") == "force-static"
    assert "no published copy" in capsys.readouterr().err
    kv.put("learn:current", "20261022T060000Z")
    assert main(["on", "learn"], kv=kv, reporter=Rec()) == 0
    assert "no published copy" not in capsys.readouterr().err


# preview: opens the staff preview of a site's copy in the browser, on backup.saylor.org

from urllib.parse import parse_qs, urlsplit

from backupsite import static_backup_cli


def test_preview_opens_the_staff_preview_link_and_never_prints_the_token(monkeypatch, capsys):
    token = "tok+en/with=chars&more"
    monkeypatch.setenv("BACKUP_STAFF_TOKEN", token)
    for site in ("learn", "degrees"):
        opened = []
        assert main(["preview", site], opener=opened.append) == 0
        assert len(opened) == 1
        u = urlsplit(opened[0])
        assert (u.scheme, u.netloc, u.path) == ("https", "backup.saylor.org", "/_backup/preview")
        assert parse_qs(u.query) == {"token": [token], "site": [site]}
        assert "tok+en/with=chars&more" not in u.query   # url-encoded
        captured = capsys.readouterr()
        assert captured.out == f"Opened the {site} preview in your browser.\n"
        assert captured.err == ""
        assert token not in captured.out and "backup.saylor.org" not in captured.out


def test_preview_without_the_token_is_the_usual_not_set_error_and_opens_nothing(monkeypatch, capsys):
    monkeypatch.delenv("BACKUP_STAFF_TOKEN", raising=False)
    opened = []
    assert main(["preview", "learn"], opener=opened.append) == 1
    assert opened == []
    assert capsys.readouterr().err == "error: BACKUP_STAFF_TOKEN is not set (source ~/.config/moodle-static-backup/env first)\n"
    monkeypatch.setenv("BACKUP_STAFF_TOKEN", "")
    assert main(["preview", "learn"], opener=opened.append) == 1
    assert opened == []


def test_preview_off_opens_the_exit_link_with_no_token(monkeypatch, capsys):
    monkeypatch.setenv("BACKUP_STAFF_TOKEN", "secret-token")
    opened = []
    assert main(["preview", "off"], opener=opened.append) == 0
    assert opened == ["https://backup.saylor.org/_backup/preview?site=off"]
    assert capsys.readouterr().out == "Opened the preview exit link in your browser.\n"
    monkeypatch.delenv("BACKUP_STAFF_TOKEN")
    assert main(["preview", "off"], opener=opened.append) == 0   # no token needed to leave


def test_preview_rejects_another_site_and_needs_no_cloudflare_credentials(empty_env, monkeypatch, capsys):
    monkeypatch.setenv("BACKUP_STAFF_TOKEN", "t")
    opened = []
    assert main(["preview", "moodle"], opener=opened.append) == 2
    assert opened == []
    assert main(["preview", "learn"], opener=opened.append) == 0   # no KV or R2 variables needed


def test_preview_reports_a_browser_that_would_not_open_without_the_url(monkeypatch, capsys):
    monkeypatch.setenv("BACKUP_STAFF_TOKEN", "secret-token")

    def broken(url):
        raise OSError("no open command")

    assert main(["preview", "learn"], opener=broken) == 1
    captured = capsys.readouterr()
    assert "could not open the browser" in captured.err
    assert "secret-token" not in captured.out + captured.err and "backup.saylor.org" not in captured.out + captured.err


def test_the_default_opener_runs_macos_open_with_list_args_and_no_shell(monkeypatch):
    calls = []
    monkeypatch.setattr(static_backup_cli.subprocess, "run", lambda *a, **kw: calls.append((a, kw)))
    static_backup_cli.open_in_browser("https://backup.saylor.org/_backup/preview?site=off")
    assert calls == [((["open", "https://backup.saylor.org/_backup/preview?site=off"],), {"check": True})]


# share / unshare / shares: per-person preview links that expire and can be cancelled (runbook 4.12)

from backupsite import share as sharelink

SHARE_KEY = "fake-staff-token-for-tests"
OCT30 = 1793379600   # Oct 30, 2026, 1:00 PM EDT


def _share(monkeypatch, argv, kv, now=OCT30):
    monkeypatch.setenv("BACKUP_STAFF_TOKEN", SHARE_KEY)
    copied = []
    code = main(argv, kv=kv, now=now, clipboard=copied.append)
    return code, copied


def test_share_copies_the_link_records_it_and_never_prints_the_link_or_token(monkeypatch, capsys):
    kv = MemoryKV()
    code, copied = _share(monkeypatch, ["share", "degrees", "--to", "Sarah Weston"], kv)
    assert code == 0 and len(copied) == 1
    u = urlsplit(copied[0])
    assert (u.scheme, u.netloc, u.path) == ("https", "backup.saylor.org", "/_backup/preview")
    token = parse_qs(u.query)["share"][0]
    p = sharelink.read(SHARE_KEY, token)
    assert p["s"] == "degrees" and p["n"] == "Sarah Weston" and p["e"] == OCT30 + 7 * 86400 and p["v"] == 1
    out = capsys.readouterr()
    assert out.out == (f"Copied a Degrees share link for Sarah Weston to your clipboard. It expires Nov 6, 2026. "
                       f"Cancel it with: static-backup unshare {p['id']}\n")
    assert token not in out.out + out.err and SHARE_KEY not in out.out + out.err and "backup.saylor.org" not in out.out
    assert json.loads(kv.get(f"share:issued:{p['id']}")) == {"name": "Sarah Weston", "site": "degrees",
                                                            "exp": OCT30 + 7 * 86400, "created": OCT30}
    assert kv.ttl[f"share:issued:{p['id']}"] == 7 * 86400
    assert token not in json.dumps(kv.d)   # the link itself is never stored


def test_share_days_and_limits(monkeypatch, capsys):
    kv = MemoryKV()
    code, copied = _share(monkeypatch, ["share", "learn", "--to", "Ana", "--days", "30"], kv)
    assert code == 0
    assert sharelink.read(SHARE_KEY, parse_qs(urlsplit(copied[0]).query)["share"][0])["e"] == OCT30 + 30 * 86400
    assert "Copied a Learn share link for Ana" in capsys.readouterr().out
    for argv in (["share", "learn", "--to", "Ana", "--days", "31"], ["share", "learn", "--to", "Ana", "--days", "0"],
                 ["share", "learn", "--to", "  "], ["share", "learn", "--to", "a\nb"], ["share", "learn", "--to", "Sarah\u202eWeston"], ["share", "moodle", "--to", "Ana"]):
        kv = MemoryKV()
        code, copied = _share(monkeypatch, argv, kv)
        assert code == 2 and copied == [] and kv.d == {}, argv


def test_share_without_the_staff_token_is_the_usual_not_set_error(monkeypatch, capsys):
    monkeypatch.delenv("BACKUP_STAFF_TOKEN", raising=False)
    copied, kv = [], MemoryKV()
    assert main(["share", "learn", "--to", "Ana"], kv=kv, clipboard=copied.append) == 1
    assert copied == [] and kv.d == {}
    assert "BACKUP_STAFF_TOKEN is not set" in capsys.readouterr().err


def test_share_reports_a_clipboard_failure_without_the_link(monkeypatch, capsys):
    monkeypatch.setenv("BACKUP_STAFF_TOKEN", SHARE_KEY)

    def broken(text):
        raise OSError("no pbcopy")

    assert main(["share", "learn", "--to", "Ana"], kv=MemoryKV(), now=OCT30, clipboard=broken) == 1
    out = capsys.readouterr()
    assert "could not copy the link to the clipboard" in out.err and "static-backup unshare" in out.err
    assert "backup.saylor.org" not in out.out + out.err and SHARE_KEY not in out.out + out.err


def test_the_default_clipboard_runs_pbcopy_with_the_text_on_stdin(monkeypatch):
    calls = []
    monkeypatch.setattr(static_backup_cli.subprocess, "run", lambda *a, **kw: calls.append((a, kw)))
    static_backup_cli.copy_to_clipboard("hello")
    assert calls == [((["pbcopy"],), {"input": b"hello", "check": True})]


def test_unshare_writes_the_revoked_key_until_the_link_would_have_run_out(monkeypatch, capsys):
    kv = MemoryKV()
    _, copied = _share(monkeypatch, ["share", "degrees", "--to", "Sarah Weston"], kv)
    sid = sharelink.read(SHARE_KEY, parse_qs(urlsplit(copied[0]).query)["share"][0])["id"]
    capsys.readouterr()
    assert main(["unshare", sid], kv=kv, now=OCT30 + 86400) == 0
    assert kv.get(f"share:revoked:{sid}") is not None
    assert kv.ttl[f"share:revoked:{sid}"] == 6 * 86400 + 86400
    assert capsys.readouterr().out == (f"Cancelled share link {sid} (Degrees, for Sarah Weston). It stops working on the "
                                       "next page load, within about a minute.\n")


def test_unshare_of_an_unknown_id_still_cancels_it_and_a_bad_id_is_refused(capsys):
    kv = MemoryKV()
    assert main(["unshare", "0123456789ab"], kv=kv, now=OCT30) == 0
    assert kv.get("share:revoked:0123456789ab") is not None and "share:revoked:0123456789ab" not in kv.ttl
    assert "Cancelled share link 0123456789ab." in capsys.readouterr().out
    for bad in ("0123456789AB", "../x", "0123456789abc"):
        assert main(["unshare", bad], kv=kv, now=OCT30) == 2
    assert kv.list_keys("share:revoked:") == ["share:revoked:0123456789ab"]


def test_shares_lists_name_site_expiry_and_state_never_a_token(monkeypatch, capsys):
    kv = MemoryKV()
    assert main(["shares"], kv=kv, now=OCT30) == 0
    assert capsys.readouterr().out == "No share links.\n"
    copies = []
    for argv in (["share", "degrees", "--to", "Sarah Weston"], ["share", "learn", "--to", "Ana", "--days", "1"],
                 ["share", "learn", "--to", "Ben", "--days", "30"]):
        copies += _share(monkeypatch, argv, kv)[1]
    ids = [sharelink.read(SHARE_KEY, parse_qs(urlsplit(c).query)["share"][0])["id"] for c in copies]
    main(["unshare", ids[2]], kv=kv, now=OCT30)
    capsys.readouterr()
    assert main(["shares"], kv=kv, now=OCT30 + 2 * 86400) == 0
    out = capsys.readouterr().out
    assert out.splitlines() == [
        f"{ids[1]}  Learn    Ana  expires Oct 31, 2026  expired",
        f"{ids[0]}  Degrees  Sarah Weston  expires Nov 6, 2026  active",
        f"{ids[2]}  Learn    Ben  expires Nov 29, 2026  cancelled",
    ]
    for c in copies:
        assert parse_qs(urlsplit(c).query)["share"][0] not in out


def test_share_commands_need_cloudflare_credentials_only_for_kv(empty_env, monkeypatch, capsys):
    monkeypatch.setenv("BACKUP_STAFF_TOKEN", SHARE_KEY)
    assert main(["share", "learn", "--to", "Ana"], clipboard=lambda t: None) == 1
    assert main(["shares"]) == 1
    assert main(["unshare", "0123456789ab"]) == 1
    assert "is not set" in capsys.readouterr().err


# the DNS swap (2026-11-02): the Worker's minute check moves the DNS record, so these commands say so and never touch DNS themselves

def test_on_says_dns_follows_in_2_to_3_minutes_and_never_needs_a_dns_token(capsys, monkeypatch):
    monkeypatch.delenv("CF_DNS_TOKEN", raising=False)
    assert main(["on", "learn"], kv=MemoryKV(), reporter=Rec()) == 0
    out = capsys.readouterr().out
    assert "override set to force-static" in out
    assert "learn.saylor.org" in out and "proxied" in out and "about 2 to 3 minutes" in out
    assert "every Cloudflare data center" in out   # why: the Worker waits for every edge to see the switch first


def test_off_says_dns_goes_back_and_late_browsers_see_the_notice(capsys):
    assert main(["off", "degrees"], kv=MemoryKV(), reporter=Rec()) == 0
    out = capsys.readouterr().out
    assert "override set to force-origin" in out
    assert "degrees.saylor.org" in out and "DNS-only" in out and "within about a minute" in out
    assert "Moodle is back" in out and "5 minutes" in out


def test_auto_says_dns_follows_the_health_check_again(capsys):
    assert main(["auto", "learn"], kv=MemoryKV(), reporter=Rec()) == 0
    out = capsys.readouterr().out
    assert "override set to auto" in out
    assert "DNS follows the health check again" in out and "within about a minute" in out and "about 2 to 3 minutes" in out


def test_drill_says_dns_follows_at_the_switch_and_that_moodle_pages_carry_no_warning_bar(capsys):
    assert main(["drill", "learn"], kv=MemoryKV(), now=NOON_EDT, reporter=Rec()) == 0
    out = capsys.readouterr().out
    assert "Oct 22, 2026, 2:00 PM EDT for 5 minutes" in out
    assert "learn.saylor.org" in out and "proxied" in out and "about 2 to 3 minutes after the switch time" in out
    assert "within about a minute of the end" in out
    assert "--minutes 10" in out                      # a 5-minute drill leaves almost no time on the copy
    assert "warning bar" in out and "tell people another way" in out
    assert "warning banner now" not in out


def test_drill_cancel_says_dns_comes_back_within_about_a_minute(capsys):
    assert main(["drill", "learn", "--cancel"], kv=MemoryKV(), now=NOON_EDT, reporter=Rec()) == 0
    out = capsys.readouterr().out
    assert "drill cancelled" in out and "learn.saylor.org" in out and "DNS-only within about a minute" in out


def test_the_dns_lines_never_print_a_secret(capsys, monkeypatch):
    monkeypatch.setenv("CF_DNS_TOKEN", "dns-token-secret-value")
    for argv in (["on", "learn"], ["off", "learn"], ["auto", "learn"], ["drill", "learn"]):
        assert main(argv, kv=MemoryKV(), now=NOON_EDT, reporter=Rec()) == 0
    captured = capsys.readouterr()
    assert "dns-token-secret-value" not in captured.out + captured.err


def test_status_says_what_dns_the_worker_last_set(capsys):
    kv = MemoryKV()
    assert main(["status", "learn"], kv=kv, now=NOON_EDT) == 0
    assert "dns: not set by the Worker yet" in capsys.readouterr().out
    kv.put("learn:dns", json.dumps({"proxied": True, "at": NOON_EDT}))
    assert main(["status", "learn"], kv=kv, now=NOON_EDT) == 0
    assert "dns: proxied (as the Worker last set it, Oct 22, 2026, 12:00 PM EDT)" in capsys.readouterr().out
    kv.put("learn:dns", json.dumps({"proxied": False, "at": NOON_EDT + 600}))
    assert main(["status", "learn"], kv=kv, now=NOON_EDT) == 0
    assert "dns: DNS-only (as the Worker last set it, Oct 22, 2026, 12:10 PM EDT)" in capsys.readouterr().out


def test_status_shows_a_dns_problem_the_worker_alerted_about(capsys):
    kv = MemoryKV()
    assert main(["status", "learn"], kv=kv, now=NOON_EDT) == 0
    assert "dns problem" not in capsys.readouterr().out
    kv.put("learn:dns_alerted", f"dns_drift:{NOON_EDT}")
    assert main(["status", "learn"], kv=kv, now=NOON_EDT) == 0
    assert "dns problem: dns_drift, alerted Oct 22, 2026, 12:00 PM EDT" in capsys.readouterr().out
    kv.put("learn:dns_alerted", "garbage")   # an unreadable value is shown as it is, never a crash
    assert main(["status", "learn"], kv=kv, now=NOON_EDT) == 0
    assert "dns problem: garbage" in capsys.readouterr().out
    kv.put("learn:dns", "{not json")          # nor is an unreadable dns record
    assert main(["status", "learn"], kv=kv, now=NOON_EDT) == 0
    assert "dns: not set by the Worker yet" in capsys.readouterr().out


# `static-backup test on|off|status` (2026-11-05): the test hostname's own switch, so the sign-in drill and a first real DNS switch involve no
# student. It writes KV `test:override`; the Worker does the rest (worker/src/route.ts and dns.ts), so it never touches Learn, Degrees or DNS.

def test_test_on_writes_the_key_says_2_to_3_minutes_and_touches_nothing_else(capsys, monkeypatch):
    monkeypatch.delenv("CF_DNS_TOKEN", raising=False)   # never needs the DNS token: that is a Worker secret
    kv = MemoryKV()
    kv.put("learn:current", "20261022T060000Z")
    before = dict(kv.d)
    assert main(["test", "on"], kv=kv, reporter=Rec()) == 0
    out = capsys.readouterr().out
    assert kv.get("test:override") == "on"
    assert {k: v for k, v in kv.d.items() if k != "test:override"} == before   # Learn's and Degrees' keys are untouched
    assert "failover-test.saylor.org" in out and "about 2 to 3 minutes" in out
    assert "backup copies" in out and "static-backup test off" in out
    assert "Learn and Degrees are not touched" in out


def test_test_off_deletes_the_key_and_says_it_is_back_within_about_a_minute(capsys):
    kv = MemoryKV()
    assert main(["test", "on"], kv=kv, reporter=Rec()) == 0
    capsys.readouterr()
    assert main(["test", "off"], kv=kv, reporter=Rec()) == 0
    out = capsys.readouterr().out
    assert kv.get("test:override") is None and "test:override" not in kv.d
    assert "failover-test.saylor.org" in out and "within about a minute" in out and "DNS-only" in out
    assert main(["test", "off"], kv=kv, reporter=Rec()) == 0   # off again is fine


def test_test_on_without_a_published_copy_warns_but_still_sets_it(capsys):
    kv = MemoryKV()
    assert main(["test", "on"], kv=kv, reporter=Rec()) == 0
    captured = capsys.readouterr()
    assert kv.get("test:override") == "on"
    assert "no published copy" in captured.err and "maintenance page" in captured.err


def test_test_changes_alert_with_the_new_value_and_status_sends_none():
    kv, rec = MemoryKV(), Rec()
    assert main(["test", "on"], kv=kv, reporter=rec) == 0
    assert main(["test", "off"], kv=kv, reporter=rec) == 0
    assert main(["test", "status"], kv=kv, reporter=rec, now=NOON_EDT) == 0
    assert rec.events == [("test_override_change", "test", {"override": "on"}), ("test_override_change", "test", {"override": "off"})]


def test_test_status_shows_the_override_effective_mode_and_the_dns_the_worker_last_set(capsys):
    kv = MemoryKV()
    assert main(["test", "status"], kv=kv, now=NOON_EDT) == 0
    out = capsys.readouterr().out
    assert "test (failover-test.saylor.org)" in out and "override: off" in out and "effective: normal" in out
    assert "learn's own effective mode: normal" in out
    assert "dns: not set by the Worker yet" in out and "dns problem" not in out
    kv.put("test:override", "on")
    kv.put("test:dns", json.dumps({"proxied": True, "at": NOON_EDT}))
    assert main(["test", "status"], kv=kv, now=NOON_EDT) == 0
    out = capsys.readouterr().out
    assert "override: on" in out and "effective: failover" in out
    assert "dns: proxied (as the Worker last set it, Oct 22, 2026, 12:00 PM EDT)" in out
    kv.put("test:dns", json.dumps({"proxied": False, "at": NOON_EDT + 600}))
    kv.put("test:dns_alerted", f"dns_drift:{NOON_EDT}")
    assert main(["test", "status"], kv=kv, now=NOON_EDT) == 0
    out = capsys.readouterr().out
    assert "dns: DNS-only (as the Worker last set it, Oct 22, 2026, 12:10 PM EDT)" in out
    assert "dns problem: dns_drift, alerted Oct 22, 2026, 12:00 PM EDT" in out


def test_test_on_and_off_name_both_test_hostnames_and_warn_per_site_without_a_copy(capsys):
    kv = MemoryKV()
    kv.put("learn:current", "20261022T060000Z")
    assert main(["test", "on"], kv=kv, reporter=Rec()) == 0
    captured = capsys.readouterr()
    assert "failover-test.saylor.org and failover-test-degrees.saylor.org" in captured.out
    assert "learn has no published copy" not in captured.err
    assert "degrees has no published copy, so failover-test-degrees.saylor.org shows the maintenance page" in captured.err
    assert main(["test", "off"], kv=kv, reporter=Rec()) == 0
    assert "failover-test-degrees.saylor.org" in capsys.readouterr().out


def test_test_status_shows_degrees_test_hostname_following_degrees_with_its_own_dns(capsys):
    kv = MemoryKV()
    kv.put("degrees:override", "force-static")    # Degrees forced on: its test hostname follows it, Learn's doesn't
    kv.put("test-degrees:dns", json.dumps({"proxied": False, "at": NOON_EDT}))
    assert main(["test", "status"], kv=kv, now=NOON_EDT) == 0
    out = capsys.readouterr().out
    learn_part, degrees_part = out.split("test-degrees (failover-test-degrees.saylor.org)")
    assert "effective: normal" in learn_part and "dns: not set by the Worker yet" in learn_part
    assert "override: off" in degrees_part and "effective: failover" in degrees_part
    assert "degrees' own effective mode: failover" in degrees_part
    assert "dns: DNS-only (as the Worker last set it, Oct 22, 2026, 12:00 PM EDT)" in degrees_part


def test_test_status_follows_learn_the_way_the_worker_does(capsys):
    kv = MemoryKV()
    kv.put("learn:override", "force-static")      # Learn forced on: the test hostname follows it with its own switch off
    assert main(["test", "status"], kv=kv, now=NOON_EDT) == 0
    out = capsys.readouterr().out
    assert "override: off" in out and "effective: failover" in out and "learn's own effective mode: failover" in out
    kv.put("learn:override", "force-origin")      # forced to Moodle: only the test switch can put the test hostname in failover
    kv.put("test:override", "on")
    assert main(["test", "status"], kv=kv, now=NOON_EDT) == 0
    out = capsys.readouterr().out
    assert "effective: failover" in out and "learn's own effective mode: normal" in out


def test_only_the_exact_value_on_counts_as_on_in_status(capsys):
    kv = MemoryKV()
    for v in ("ON", "yes", "1", "", "off"):
        kv.put("test:override", v)
        assert main(["test", "status"], kv=kv, now=NOON_EDT) == 0
        assert "override: off" in capsys.readouterr().out, v


def test_test_needs_one_of_on_off_status(capsys):
    with pytest.raises(SystemExit) as e:
        main(["test", "maybe"], kv=MemoryKV())
    assert e.value.code == 2
    with pytest.raises(SystemExit) as e:
        main(["test"], kv=MemoryKV())
    assert e.value.code == 2
    assert "invalid choice" in capsys.readouterr().err


def test_test_is_not_a_site_so_the_site_commands_still_refuse_it(capsys):
    assert main(["on", "test"], kv=MemoryKV(), reporter=Rec()) == 2
    assert main(["status", "test"], kv=MemoryKV()) == 2
    assert "unknown site 'test'" in capsys.readouterr().err


def test_test_needs_cloudflare_kv_credentials_and_names_only_the_variable(empty_env, monkeypatch, capsys):
    assert main(["test", "on"]) == 1
    assert capsys.readouterr().err == "error: BACKUP_CF_ACCOUNT_ID is not set (source ~/.config/moodle-static-backup/env first)\n"
    monkeypatch.setenv("BACKUP_CF_ACCOUNT_ID", "acct-secret-value")
    monkeypatch.setenv("BACKUP_CF_KV_NAMESPACE_ID", "ns-secret-value")
    assert main(["test", "status"]) == 1
    err = capsys.readouterr().err
    assert err == "error: BACKUP_CF_KV_TOKEN is not set (source ~/.config/moodle-static-backup/env first)\n"
    assert "secret-value" not in err


def test_the_test_commands_never_print_a_secret(capsys, monkeypatch):
    monkeypatch.setenv("CF_DNS_TOKEN", "dns-token-secret-value")
    monkeypatch.setenv("BACKUP_STAFF_TOKEN", "staff-token-secret-value")
    kv = MemoryKV()
    for action in ("on", "status", "off"):
        assert main(["test", action], kv=kv, now=NOON_EDT, reporter=Rec()) == 0
    captured = capsys.readouterr()
    assert "secret-value" not in captured.out + captured.err
