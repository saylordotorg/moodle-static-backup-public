import json
from datetime import datetime, timedelta, timezone

import pytest
import requests

from backupsite.cost import COST_ALERT_USD, Usage, estimate_month, fetch_usage

NOTHING = Usage(requests=0, r2_class_a=0, r2_class_b=0, r2_storage_gb=0.0, do_requests=0)


def test_estimate_base_is_ten_dollars_at_zero_usage():
    # $5 Cloudflare Workers Paid plus the fixed $5 Cloud Run add-on
    assert estimate_month(NOTHING, 15, 30) == 10.00
    assert COST_ALERT_USD == 40.0


def test_estimate_scales_mid_month():
    # Day 15 of 30: the month to date is doubled, so usage that is under an included amount can cross it.
    u = Usage(requests=8_000_000, r2_class_a=0, r2_class_b=0, r2_storage_gb=0.0, do_requests=0)
    assert estimate_month(u, 30, 30) == 10.00                     # 8M is under the 10M included
    # doubled: 16M requests, 6M over the included 10M at $0.30/M = $1.80
    assert estimate_month(u, 15, 30) == 11.80


def test_estimate_scales_a_flow_but_not_stored_gigabytes():
    # Storage is a level, not a count: 20 GB on day 1 is 20 GB for the month, not 600 GB.
    u = Usage(requests=0, r2_class_a=0, r2_class_b=0, r2_storage_gb=20.0, do_requests=0)
    assert estimate_month(u, 1, 30) == 10.15                      # (20 - 10) * 0.015 = 0.15
    assert estimate_month(u, 30, 30) == 10.15


def test_estimate_counts_requests_over_included():
    u = Usage(requests=20_000_000,            # 10M over  * 0.30 = 3.00
              r2_class_a=3_000_000,           # 2M over   * 4.50 = 9.00
              r2_class_b=30_000_000,          # 20M over  * 0.36 = 7.20
              r2_storage_gb=110.0,            # 100 over  * 0.015 = 1.50
              do_requests=5_000_000)          # 4M over   * 0.15 = 0.60
    assert estimate_month(u, 30, 30) == 10.00 + 3.00 + 9.00 + 7.20 + 1.50 + 0.60


def test_estimate_charges_nothing_for_usage_inside_the_included_amounts():
    u = Usage(requests=10_000_000, r2_class_a=1_000_000, r2_class_b=10_000_000, r2_storage_gb=10.0,
              do_requests=1_000_000)
    assert estimate_month(u, 30, 30) == 10.00


def test_estimate_rounds_to_cents():
    u = Usage(requests=10_000_001, r2_class_a=0, r2_class_b=0, r2_storage_gb=10.123456, do_requests=0)
    cost = estimate_month(u, 30, 30)
    assert cost == round(cost, 2) == 10.00        # 0.30 per million over by 1, 0.0018 for storage: both under a cent


def test_estimate_rounds_up_when_the_raw_value_is_past_the_half_cent():
    u = Usage(requests=0, r2_class_a=0, r2_class_b=0, r2_storage_gb=10.4, do_requests=0)   # 0.4 GB * 0.015 = 0.006
    assert estimate_month(u, 30, 30) == 10.01


def test_estimate_rejects_a_day_of_month_before_the_first():
    with pytest.raises(ValueError):
        estimate_month(NOTHING, 0, 30)


class FakeResponse:
    def __init__(self, body, status=200):
        self._body, self.status_code = body, status

    def json(self):
        return self._body

    def raise_for_status(self):
        if self.status_code >= 400:
            raise requests.HTTPError(f"{self.status_code} error", response=self)


START = datetime(2026, 10, 1, tzinfo=timezone.utc)
END = datetime(2026, 10, 28, 6, 30, 5, tzinfo=timezone.utc)


def test_fetch_usage_parses_graphql_fixture(fixture_json):
    calls = []

    def post(url, **kw):
        calls.append((url, kw))
        return FakeResponse(fixture_json("cf_analytics.json"))

    u = fetch_usage("acct123", "tok-secret", START, END, post=post)

    assert u == Usage(requests=4_200_000,
                      r2_class_a=600_000 + 1_000 + 200 + 3_000 + 200 + 5_600,     # DeleteObject is free: not counted
                      r2_class_b=3_900_000 + 100_000,
                      r2_storage_gb=42.5,
                      do_requests=350_000)

    assert len(calls) == 1                                     # one GraphQL call
    url, kw = calls[0]
    assert url == "https://api.cloudflare.com/client/v4/graphql"
    assert kw["headers"]["Authorization"] == "Bearer tok-secret"
    assert kw["timeout"] == 30
    body = kw["json"]
    for dataset in ("workersInvocationsAdaptive", "r2OperationsAdaptiveGroups", "r2StorageAdaptiveGroups",
                    "durableObjectsInvocationsAdaptiveGroups"):
        assert dataset in body["query"]
    assert body["variables"] == {"account": "acct123", "script": "moodle-static-backup",
                                 "start": "2026-10-01T00:00:00Z", "end": "2026-10-28T06:30:05Z"}
    assert "tok-secret" not in json.dumps(body)               # the token travels only in the header


def test_fetch_usage_query_declares_the_variable_types_cloudflare_expects():
    # The fake post cannot validate the schema. Cloudflare's analytics schema spells these filter scalars in lowercase.
    seen = {}

    def post(url, **kw):
        seen.update(kw["json"])
        return FakeResponse({"data": {"viewer": {"accounts": [{}]}}})

    fetch_usage("a", "t", START, END, post=post)
    assert "$account: string!" in seen["query"]
    assert "$script: string!" in seen["query"]
    assert "String!" not in seen["query"]
    assert "$start: Time!" in seen["query"] and "$end: Time!" in seen["query"]


def test_fetch_usage_converts_a_non_utc_time_to_utc():
    seen = {}

    def post(url, **kw):
        seen.update(kw["json"]["variables"])
        return FakeResponse({"data": {"viewer": {"accounts": [{}]}}})

    est = timezone(timedelta(hours=-5))
    fetch_usage("a", "t", datetime(2026, 10, 1, tzinfo=est), datetime(2026, 10, 2, 1, 0, tzinfo=est), post=post)
    assert seen["start"] == "2026-10-01T05:00:00Z" and seen["end"] == "2026-10-02T06:00:00Z"


def test_fetch_usage_reads_a_quiet_account_as_zero():
    # Cloudflare returns empty lists for datasets with no rows in the window
    body = {"data": {"viewer": {"accounts": [{
        "workersInvocationsAdaptive": [], "r2OperationsAdaptiveGroups": [],
        "r2StorageAdaptiveGroups": [], "durableObjectsInvocationsAdaptiveGroups": []}]}}}
    u = fetch_usage("a", "t", START, END, post=lambda url, **kw: FakeResponse(body))
    assert u == NOTHING


def test_fetch_usage_raises_on_graphql_errors_without_the_token():
    body = {"data": None, "errors": [{"message": "not authorized for that dataset"}]}
    with pytest.raises(RuntimeError) as e:
        fetch_usage("a", "tok-secret", START, END, post=lambda url, **kw: FakeResponse(body))
    assert "not authorized for that dataset" in str(e.value)
    assert "tok-secret" not in str(e.value)


def test_fetch_usage_error_message_tolerates_entries_that_are_not_objects():
    body = {"data": None, "errors": ["plain string error", {"message": "object error"}, {"code": 7}]}
    with pytest.raises(RuntimeError) as e:
        fetch_usage("a", "tok-secret", START, END, post=lambda url, **kw: FakeResponse(body))
    assert "plain string error" in str(e.value) and "object error" in str(e.value)


def test_fetch_usage_raises_on_an_http_error():
    with pytest.raises(requests.HTTPError):
        fetch_usage("a", "t", START, END, post=lambda url, **kw: FakeResponse({}, status=403))


def test_fetch_usage_raises_when_the_account_is_missing():
    body = {"data": {"viewer": {"accounts": []}}}
    with pytest.raises(RuntimeError):
        fetch_usage("a", "t", START, END, post=lambda url, **kw: FakeResponse(body))
