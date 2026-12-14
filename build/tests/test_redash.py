import io, json, pytest
from backupsite.redash import RedashClient, RedashError

class FakeHTTP:
    """Scripted Redash API: create -> run -> poll -> result -> delete."""
    def __init__(self, rows, fail_first=0):
        self.rows, self.fail_first, self.calls = rows, fail_first, []
    def __call__(self, req, timeout=None):
        url, method = req.full_url, req.get_method()
        self.calls.append((method, url))
        if self.fail_first:
            self.fail_first -= 1
            raise OSError("connection reset")
        if method == "POST" and url.endswith("/api/queries"):
            body = {"id": 7}
        elif method == "POST" and url.endswith("/api/queries/7/results"):
            body = {"job": {"id": "j1"}}
        elif url.endswith("/api/queries/7/jobs/j1"):
            body = {"job": {"status": 3, "query_result_id": 99}}
        elif url.endswith("/api/queries/7/results/99.json"):
            body = {"query_result": {"data": {"rows": self.rows}}}
        elif method == "DELETE":
            body = {}
        else:
            raise AssertionError(url)
        return io.BytesIO(json.dumps(body).encode())

def test_query_returns_rows_and_deletes_query():
    http = FakeHTTP([{"n": 1}])
    c = RedashClient("https://r.example", "k", opener=http, sleep=lambda s: None)
    assert c.query("SELECT 1 n", 2) == [{"n": 1}]
    assert ("DELETE", "https://r.example/api/queries/7") in http.calls

def test_retries_transient_errors_three_times():
    http = FakeHTTP([{"n": 1}], fail_first=2)
    c = RedashClient("https://r.example", "k", opener=http, sleep=lambda s: None)
    assert c.query("SELECT 1 n", 2) == [{"n": 1}]

def test_rejects_non_select():
    c = RedashClient("https://r.example", "k", opener=FakeHTTP([]), sleep=lambda s: None)
    with pytest.raises(RedashError, match="read-only"):
        c.query("DELETE FROM mdl_user", 2)

class FakeAdhocHTTP:
    """Scripted ad hoc API: POST /api/query_results -> poll /api/jobs/<id> -> read /api/query_results/<id>.json."""
    def __init__(self, rows):
        self.rows, self.calls = rows, []
    def __call__(self, req, timeout=None):
        url, method = req.full_url, req.get_method()
        self.calls.append((method, url, json.loads(req.data) if req.data else None))
        if method == "POST" and url.endswith("/api/query_results"):
            body = {"job": {"id": "j2"}}
        elif url.endswith("/api/jobs/j2"):
            body = {"job": {"status": 3, "query_result_id": 55}}
        elif url.endswith("/api/query_results/55.json"):
            body = {"query_result": {"data": {"rows": self.rows}}}
        else:
            raise AssertionError(url)
        return io.BytesIO(json.dumps(body).encode())

def test_query_adhoc_creates_no_saved_query():
    http = FakeAdhocHTTP([{"n": 1}])
    c = RedashClient("https://r.example", "k", opener=http, sleep=lambda s: None)
    assert c.query_adhoc("SELECT 1 n", 18) == [{"n": 1}]
    paths = [u.removeprefix("https://r.example") for _, u, _ in http.calls]
    assert not any(p.startswith("/api/queries") for p in paths)
    assert http.calls[0][2] == {"query": "SELECT 1 n", "data_source_id": 18, "max_age": 0}
    assert paths == ["/api/query_results", "/api/jobs/j2", "/api/query_results/55.json"]

def test_query_adhoc_rejects_non_select_and_retries():
    c = RedashClient("https://r.example", "k", opener=FakeAdhocHTTP([]), sleep=lambda s: None)
    with pytest.raises(RedashError, match="read-only"):
        c.query_adhoc("UPDATE mdl_user SET auth='x'", 2)
    http, fails = FakeAdhocHTTP([{"n": 2}]), [2]
    def flaky(req, timeout=None):
        if fails[0]:
            fails[0] -= 1
            raise OSError("reset")
        return http(req, timeout)
    c = RedashClient("https://r.example", "k", opener=flaky, sleep=lambda s: None)
    assert c.query_adhoc("SELECT 2 n", 2) == [{"n": 2}]
