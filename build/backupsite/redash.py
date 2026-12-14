import json, re, time, urllib.error, urllib.request
from typing import Callable

class RedashError(Exception):
    pass

_READ_ONLY = re.compile(r"^\s*(SELECT|WITH)\b", re.I)

class RedashClient:
    """Read-only queries. query() creates a saved query, runs it, reads rows, archives it; query_adhoc() saves none."""

    def __init__(self, base_url: str, api_key: str, opener: Callable = urllib.request.urlopen,
                 sleep: Callable[[float], None] = time.sleep, timeout: int = 60):
        self._base, self._key, self._open, self._sleep, self._timeout = base_url.rstrip("/"), api_key, opener, sleep, timeout

    def _call(self, method: str, path: str, body=None) -> dict:
        req = urllib.request.Request(
            self._base + path, method=method,
            data=json.dumps(body).encode() if body is not None else None,
            headers={"Authorization": f"Key {self._key}", "Content-Type": "application/json"})
        with self._open(req, timeout=self._timeout) as r:
            raw = r.read()
        return json.loads(raw) if raw else {}

    def query(self, sql: str, ds: int, max_wait: float = 300) -> list[dict]:
        return self._retry(self._run_once, sql, ds, max_wait)

    def query_adhoc(self, sql: str, ds: int, max_wait: float = 300) -> list[dict]:
        """Like query, but through /api/query_results: no saved query is created (the roster step uses this)."""
        return self._retry(self._run_adhoc, sql, ds, max_wait)

    def _retry(self, run: Callable, sql: str, ds: int, max_wait: float) -> list[dict]:
        if not _READ_ONLY.match(sql):
            raise RedashError("read-only: only SELECT/WITH queries are allowed")
        last = None
        for attempt in range(3):
            try:
                return run(sql, ds, max_wait)
            except (OSError, urllib.error.URLError, RedashError) as e:
                last = e
                self._sleep(2 ** attempt)
        raise RedashError(f"query failed after 3 attempts: {last}")

    def _run_adhoc(self, sql: str, ds: int, max_wait: float) -> list[dict]:
        d = self._call("POST", "/api/query_results", {"query": sql, "data_source_id": ds, "max_age": 0})
        if "query_result" in d:
            return d["query_result"]["data"]["rows"]
        jid, waited = d["job"]["id"], 0.0
        while waited < max_wait:
            j = self._call("GET", f"/api/jobs/{jid}")["job"]
            if j.get("status") == 3:
                return self._call("GET", f"/api/query_results/{j['query_result_id']}.json")["query_result"]["data"]["rows"]
            if j.get("status") == 4:
                raise RedashError(f"query failed: {str(j.get('error', ''))[:200]}")
            self._sleep(1.5)
            waited += 1.5
        try:
            self._call("DELETE", f"/api/jobs/{jid}")
        except Exception:
            pass
        raise RedashError(f"query did not finish in {max_wait}s")

    def _run_once(self, sql: str, ds: int, max_wait: float) -> list[dict]:
        qid = self._call("POST", "/api/queries", {"name": "backup-site extract (temp)", "query": sql,
                                                 "data_source_id": ds, "options": {"parameters": []}})["id"]
        try:
            d = self._call("POST", f"/api/queries/{qid}/results", {"query_id": qid, "max_age": 0, "parameters": {}})
            if "query_result" in d:
                return d["query_result"]["data"]["rows"]
            jid, waited = d["job"]["id"], 0.0
            while waited < max_wait:
                j = self._call("GET", f"/api/queries/{qid}/jobs/{jid}")["job"]
                if j.get("status") == 3:
                    res = self._call("GET", f"/api/queries/{qid}/results/{j['query_result_id']}.json")
                    return res["query_result"]["data"]["rows"]
                if j.get("status") == 4:
                    raise RedashError(f"query failed: {str(j.get('error', ''))[:200]}")
                self._sleep(1.5)
                waited += 1.5
            try:
                self._call("DELETE", f"/api/jobs/{jid}")
            except Exception:
                pass
            raise RedashError(f"query did not finish in {max_wait}s")
        finally:
            try:
                self._call("DELETE", f"/api/queries/{qid}")
            except Exception:
                pass
