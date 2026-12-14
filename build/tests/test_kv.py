import json

import pytest
import requests

from backupsite import kv as kvmod
from backupsite.kv import CloudflareKV, MemoryKV


def test_memory_kv_delete_removes_the_key_and_ignores_a_missing_one():
    kv = MemoryKV()
    kv.put("learn:status_note", "x")
    kv.delete("learn:status_note")
    assert kv.get("learn:status_note") is None
    kv.delete("learn:status_note")   # already gone: no error


def _resp(status):
    r = requests.Response()
    r.status_code = status
    return r


def test_cloudflare_kv_delete_uses_http_delete_on_the_values_url(monkeypatch):
    calls = []
    monkeypatch.setattr(kvmod.requests, "delete", lambda url, **kw: calls.append((url, kw)) or _resp(200))
    CloudflareKV("acct", "ns", "tok").delete("learn:banner")
    url, kw = calls[0]
    assert url == "https://api.cloudflare.com/client/v4/accounts/acct/storage/kv/namespaces/ns/values/learn:banner"
    assert kw["headers"] == {"Authorization": "Bearer tok"} and kw["timeout"] == 30


def test_cloudflare_kv_delete_treats_404_as_done_and_raises_on_other_errors(monkeypatch):
    kv = CloudflareKV("acct", "ns", "tok")
    monkeypatch.setattr(kvmod.requests, "delete", lambda url, **kw: _resp(404))
    kv.delete("learn:banner")   # nothing to delete is fine
    monkeypatch.setattr(kvmod.requests, "delete", lambda url, **kw: _resp(500))
    with pytest.raises(requests.HTTPError):
        kv.delete("learn:banner")


def test_memory_kv_keeps_the_ttl_and_lists_by_prefix():
    kv = MemoryKV()
    kv.put("share:issued:b", "1", ttl=600)
    kv.put("share:issued:a", "1")
    kv.put("learn:current", "x")
    assert kv.ttl == {"share:issued:b": 600}
    assert kv.list_keys("share:issued:") == ["share:issued:a", "share:issued:b"]


def test_cloudflare_kv_put_sends_expiration_ttl_only_when_asked(monkeypatch):
    calls = []
    monkeypatch.setattr(kvmod.requests, "put", lambda url, **kw: calls.append((url, kw)) or _resp(200))
    kv = CloudflareKV("acct", "ns", "tok")
    kv.put("learn:banner", "x")
    kv.put("share:issued:a", "y", ttl=600)
    kv.put("share:issued:b", "z", ttl=5)
    assert [c[1]["params"] for c in calls] == [None, {"expiration_ttl": 600}, {"expiration_ttl": 60}]   # Cloudflare's minimum


def test_cloudflare_kv_list_keys_follows_the_cursor(monkeypatch):
    pages = [{"result": [{"name": "share:issued:a"}], "result_info": {"cursor": "c1"}},
             {"result": [{"name": "share:issued:b"}], "result_info": {"cursor": ""}}]
    calls = []

    def get(url, **kw):
        calls.append((url, kw))
        r = _resp(200)
        r._content = json.dumps(pages[len(calls) - 1]).encode()
        return r

    monkeypatch.setattr(kvmod.requests, "get", get)
    assert CloudflareKV("acct", "ns", "tok").list_keys("share:issued:") == ["share:issued:a", "share:issued:b"]
    assert calls[0][0] == "https://api.cloudflare.com/client/v4/accounts/acct/storage/kv/namespaces/ns/keys"
    assert [c[1]["params"] for c in calls] == [{"prefix": "share:issued:"}, {"prefix": "share:issued:", "cursor": "c1"}]
