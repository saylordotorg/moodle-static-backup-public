import requests
from backupsite.files import FileIndex, FileRef, MAX_RENEWALS, list_files, pluginfile_url, sync_files
from backupsite.moodle_login import SignInRefused
from backupsite.storage import MemoryStore

def ref(h, comp="mod_page", area="content", item=0, path="/", name="a.png", ctx=10):
    return FileRef(h, ctx, comp, area, item, path, name, "image/png", 3)

def test_pluginfile_urls():
    assert pluginfile_url("https://l", ref("h")) == "https://l/pluginfile.php/10/mod_page/content/0/a.png"
    assert pluginfile_url("https://l", ref("h", "mod_book", "chapter", 77, "/sub/", "a b.png")) == \
        "https://l/pluginfile.php/10/mod_book/chapter/77/sub/a%20b.png"

def test_label_pluginfile_url_has_no_itemid_segment():
    label = ref("h", "mod_label", "intro", 0, "/", "pic.png")
    assert pluginfile_url("https://l", label) == "https://l/pluginfile.php/10/mod_label/intro/pic.png"
    nested = ref("h", "mod_label", "intro", 5, "/sub/", "a b.png")
    assert pluginfile_url("https://l", nested) == "https://l/pluginfile.php/10/mod_label/intro/sub/a%20b.png"

def test_index_lookup_only_returns_available():
    idx = FileIndex([ref("h1"), ref("h2", name="b.png")], available={"h1"})
    assert idx.lookup(10, "mod_page", "content", 0, "a.png") == ("h1", "a.png")
    assert idx.lookup(10, "mod_page", "content", 0, "b.png") is None

def test_index_lookup_label_intro_is_item_zero():
    idx = FileIndex([ref("hl", "mod_label", "intro", 0, "/", "pic.png")], available={"hl"})
    assert idx.lookup(10, "mod_label", "intro", 0, "pic.png") == ("hl", "pic.png")
    assert idx.lookup(10, "mod_label", "intro", 9, "pic.png") == ("hl", "pic.png")
    assert idx.lookup(10, "mod_page", "content", 0, "pic.png") is None
    assert idx.resource(10) is None

def test_index_lookup_book_keeps_chapter_id_and_resource_is_indexed():
    idx = FileIndex([ref("hb", "mod_book", "chapter", 77, "/", "c.png"),
                     ref("hr", "mod_resource", "content", 0, "/", "doc.pdf", ctx=11)],
                    available={"hb", "hr"})
    assert idx.lookup(10, "mod_book", "chapter", 77, "c.png") == ("hb", "c.png")
    assert idx.lookup(10, "mod_book", "chapter", 78, "c.png") is None
    assert idx.resource(11) == ("hr", "doc.pdf")

class FakeClient:
    def __init__(self, rows): self.rows, self.calls = rows, []
    def query(self, sql, ds):
        self.calls.append((sql, ds))
        return self.rows

def test_list_files_builds_refs_and_asks_for_label_intro_files():
    rows = [{"contenthash": "h", "contextid": "10", "component": "mod_label", "filearea": "intro", "itemid": "0",
             "filepath": "/", "filename": "pic.png", "mimetype": None, "filesize": "42"}]
    client = FakeClient(rows)
    refs = list_files(client, 2, [5, 6])
    assert refs == [FileRef("h", 10, "mod_label", "intro", 0, "/", "pic.png", "application/octet-stream", 42)]
    sql, ds = client.calls[0]
    assert ds == 2 and "cm.course IN (5,6)" in sql and "cm.visible = 1" in sql
    assert "f.component = 'mod_label' AND f.filearea = 'intro'" in sql
    assert sql.lstrip().upper().startswith("SELECT")

def test_list_files_orders_main_file_first_and_selects_sortorder():
    client = FakeClient([])
    list_files(client, 2, [5])
    sql, _ = client.calls[0]
    assert "f.sortorder" in sql.split("FROM")[0]
    assert "ORDER BY f.sortorder DESC, f.id" in sql

def test_list_files_with_no_courses_runs_no_query():
    client = FakeClient([{"contenthash": "h"}])
    assert list_files(client, 2, []) == []
    assert client.calls == []

def test_resource_picks_first_listed_file_of_the_context():
    main = ref("main", "mod_resource", "content", 0, "/", "main.pdf", ctx=11)
    extra = ref("extra", "mod_resource", "content", 0, "/", "extra.pdf", ctx=11)
    assert FileIndex([main, extra], {"main", "extra"}).resource(11) == ("main", "main.pdf")
    assert FileIndex([extra, main], {"main", "extra"}).resource(11) == ("extra", "extra.pdf")

class Resp:
    def __init__(self, code, body=b"img", ctype="image/png", url=""):
        self.status_code, self.content, self.headers, self.url = code, body, {"Content-Type": ctype}, url

class Sess:
    def __init__(self, codes): self.codes, self.got = list(codes), []
    def get(self, url, timeout=60):
        self.got.append(url)
        return Resp(self.codes.pop(0))

def test_sync_skips_existing_fetches_new_and_retries_429():
    store = MemoryStore(); store.put("files/old", b"x", "image/png")
    sess = Sess([429, 200])
    res = sync_files([ref("old"), ref("new", name="n.png")], store, lambda: sess, "https://l", workers=1, sleep=lambda s: None)
    assert res.already == 1 and res.fetched == 1 and res.failed == []
    assert store.get("files/new") == b"img"

LOGIN = b'<form><input name="logintoken" value="t"></form>'

def test_sync_rejects_html_login_page_as_file():
    # The same login page after a fresh sign-in means this file is the problem, so only it fails.
    store, signins = MemoryStore(), []
    class S:
        def get(self, url, timeout=60): return Resp(200, LOGIN, "text/html", "https://l/login/index.php?x=secret")
    def factory(): signins.append(1); return S()
    res = sync_files([ref("x")], store, factory, "https://l", workers=1, sleep=lambda s: None)
    assert res.failed == ["x"] and not store.exists("files/x")
    assert res.reasons == {"page_not_file": 1} and res.signin_error is None
    assert len(signins) == 2 and res.renewed == 1
    assert res.lost_detail == {"file": "a.png", "page": "/login/index.php", "bytes": len(LOGIN)}

def test_sync_one_bad_page_does_not_stop_the_other_files():
    store = MemoryStore()
    class S:
        def get(self, url, timeout=60):
            if url.endswith("/b.png"):
                return Resp(200, LOGIN, "text/html; charset=utf-8")
            return Resp(200)
    refs = [ref("a", name="a.png"), ref("b", name="b.png"), ref("c", name="c.png"), ref("d", name="d.png")]
    res = sync_files(refs, store, lambda: S(), "https://l", workers=1, sleep=lambda s: None)
    assert res.fetched == 3 and store.exists("files/a") and store.exists("files/c") and store.exists("files/d")
    assert res.failed == ["b"] and res.reasons == {"page_not_file": 1} and res.signin_error is None

def test_sync_signs_in_again_when_the_session_is_dropped_mid_run():
    store, made = MemoryStore(), []
    class Dead:
        def get(self, url, timeout=60):
            if url.endswith("/a.png"): return Resp(200)
            return Resp(200, LOGIN, "text/html", "https://l/login/index.php")
    class Good:
        def get(self, url, timeout=60): return Resp(200)
    def factory():
        made.append(1)
        return Dead() if len(made) == 1 else Good()
    refs = [ref(n, name=f"{n}.png") for n in "abcd"]
    res = sync_files(refs, store, factory, "https://l", workers=1, sleep=lambda s: None)
    assert res.fetched == 4 and res.failed == [] and res.signin_error is None
    assert res.renewed == 1 and len(made) == 2 and res.lost_detail["file"] == "b.png"

def test_sync_four_workers_hitting_one_drop_sign_in_once():
    store, made = MemoryStore(), []
    class Dead:
        def get(self, url, timeout=60): return Resp(200, LOGIN, "text/html", "https://l/login/index.php")
    class Good:
        def get(self, url, timeout=60): return Resp(200)
    def factory():
        made.append(1)
        return Dead() if len(made) == 1 else Good()
    refs = [ref(f"h{i}", name=f"{i}.png") for i in range(12)]
    res = sync_files(refs, store, factory, "https://l", workers=4, sleep=lambda s: None)
    assert res.fetched == 12 and res.signin_error is None and res.renewed == 1 and len(made) == 2

def test_sync_stops_with_the_reason_when_signing_in_again_is_refused():
    store, made = MemoryStore(), []
    class Dead:
        def get(self, url, timeout=60): return Resp(200, LOGIN, "text/html", "https://l/login/index.php")
    def factory():
        made.append(1)
        if len(made) == 1: return Dead()
        raise SignInRefused("mfa")
    res = sync_files([ref("a", name="a.png"), ref("b", name="b.png")], store, factory, "https://l", workers=1,
                     sleep=lambda s: None)
    assert res.signin_error == "mfa" and res.fetched == 0 and sorted(res.failed) == ["a", "b"]
    assert res.reasons == {"session_lost": 2}

def test_sync_html_for_an_html_file_is_not_a_lost_session():
    store = MemoryStore()
    page = FileRef("h", 10, "mod_resource", "content", 0, "/", "x.html", "text/html", 3)
    class S:
        def get(self, url, timeout=60): return Resp(200, b"<html>ok</html>", "text/html")
    res = sync_files([page], store, lambda: S(), "https://l", workers=1, sleep=lambda s: None)
    assert res.fetched == 1 and res.signin_error is None and store.exists("files/h")

def test_sync_html_from_a_restricted_activity_fails_only_that_file():
    # Degrees 2026-10-29: an activity with an access restriction answers 303 -> /course/view.php. That is not a lost
    # session, and treating it as one stopped the whole sync after 4 of 5,729 files.
    store = MemoryStore()
    class S:
        def get(self, url, timeout=60):
            if url.endswith("/b.png"):
                return Resp(200, b'<html>course page <a href="https://l/login/logout.php?sesskey=x">Log out</a></html>', "text/html",
                            "https://l/course/view.php?id=20")
            return Resp(200)
    refs = [ref("a", name="a.png"), ref("b", name="b.png"), ref("c", name="c.png")]
    res = sync_files(refs, store, lambda: S(), "https://l", workers=1, sleep=lambda s: None)
    assert res.fetched == 2 and res.failed == ["b"] and res.signin_error is None
    assert store.exists("files/a") and store.exists("files/c") and not store.exists("files/b")

def test_sync_policy_mfa_or_maintenance_page_on_every_file_gives_up_after_the_renewals():
    # None of these pages has the logout link. Signing in again doesn't help, so the run stops after MAX_RENEWALS
    # instead of failing every file quietly or signing in forever.
    for url in ("https://l/user/policy.php", "https://l/admin/tool/mfa/auth.php", "https://l/"):
        store, requested, made = MemoryStore(), [], []
        class S:
            def get(self, u, timeout=60):
                requested.append(u)
                return Resp(200, b"<html>please accept / verify / maintenance</html>", "text/html", url)
        def factory(): made.append(1); return S()
        refs = [ref(n, name=f"{n}.png") for n in "abcdefgh"]
        res = sync_files(refs, store, factory, "https://l", workers=1, sleep=lambda s: None)
        assert res.signin_error == "session_lost", url
        assert len(made) == 1 + MAX_RENEWALS and res.renewed == MAX_RENEWALS and len(requested) < 16, url
        assert res.fetched == 0 and len(res.failed) == 8

class FlakySess:
    def __init__(self, fail_times, then=200):
        self.fail_times, self.then, self.calls = fail_times, then, 0
    def get(self, url, timeout=60):
        self.calls += 1
        if self.calls <= self.fail_times:
            raise requests.ConnectionError("boom")
        return Resp(self.then)

def test_sync_retries_network_errors_with_backoff():
    store, sleeps = MemoryStore(), []
    sess = FlakySess(2)
    res = sync_files([ref("n")], store, lambda: sess, "https://l", workers=1, sleep=sleeps.append)
    assert res.fetched == 1 and res.failed == [] and store.exists("files/n")
    assert sess.calls == 3 and sleeps == [1, 2]

def test_sync_network_errors_that_never_clear_fail_without_raising_or_extra_sleep():
    store, sleeps = MemoryStore(), []
    sess = FlakySess(99)
    res = sync_files([ref("n")], store, lambda: sess, "https://l", workers=1, sleep=sleeps.append)
    assert res.failed == ["n"] and res.fetched == 0 and res.signin_error is None
    assert sess.calls == 4 and sleeps == [1, 2, 4]

def test_sync_no_sleep_after_final_retryable_status():
    sleeps = []
    res = sync_files([ref("n")], MemoryStore(), lambda: Sess([503, 503, 503, 503]), "https://l",
                     workers=1, sleep=sleeps.append)
    assert res.failed == ["n"] and sleeps == [1, 2, 4]

def test_sync_signin_network_error_sets_network_and_fetches_nothing():
    store = MemoryStore()
    def factory(): raise requests.ConnectionError("down")
    res = sync_files([ref("x")], store, factory, "https://l", workers=1, sleep=lambda s: None)
    assert res.signin_error == "network" and res.fetched == 0 and res.failed == []

def test_sync_reports_signin_refusal_and_keeps_cache():
    from backupsite.moodle_login import SignInRefused
    def factory(): raise SignInRefused("mfa")
    res = sync_files([ref("x")], MemoryStore(), factory, "https://l", workers=1, sleep=lambda s: None)
    assert res.signin_error == "mfa" and res.fetched == 0


def test_resource_files_lists_every_available_file_of_the_context_with_its_path():
    idx = FileIndex([ref("m", "mod_resource", "content", 0, "/", "main.pdf", ctx=11),
                     ref("x", "mod_resource", "content", 0, "/sub/", "x.pdf", ctx=11),
                     ref("gone", "mod_resource", "content", 0, "/", "gone.pdf", ctx=11),
                     ref("o", "mod_resource", "content", 0, "/", "other.pdf", ctx=12)],
                    available={"m", "x", "o"})
    assert idx.resource_files(11) == [("main.pdf", "m"), ("sub/x.pdf", "x")]
    assert idx.resource_files(99) == []

def test_sync_counts_why_files_failed():
    # Degrees 2026-11-02: 130 files failed with nothing in the report to say why.
    store = MemoryStore()
    class S:
        def get(self, url, timeout=60):
            name = url.rsplit("/", 1)[1]
            if name == "gone.png": return Resp(404)
            if name == "denied.png": return Resp(403)
            if name == "busy.png": return Resp(503)
            if name == "locked.png":
                return Resp(200, b'<a href="/login/logout.php">x</a>', "text/html", "https://l/course/view.php")
            return Resp(200)
    refs = [ref(n, name=f"{n}.png") for n in ("ok", "gone", "denied", "busy", "locked")]
    res = sync_files(refs, store, lambda: S(), "https://l", workers=1, sleep=lambda s: None)
    assert res.fetched == 1 and sorted(res.failed) == ["busy", "denied", "gone", "locked"]
    assert res.reasons == {"http_404": 1, "http_403": 1, "server_error": 1, "restricted": 1}
