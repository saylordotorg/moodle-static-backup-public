"""Month-to-date Cloudflare usage and the month's estimated bill for the static backup.

The nightly Learn build calls fetch_usage (one Cloudflare GraphQL query) and estimate_month, and alerts when the
estimate passes COST_ALERT_USD. The API token is only ever sent in the Authorization header; it is never logged or
put in an error message."""
from dataclasses import dataclass
from datetime import datetime, timezone

import requests

GRAPHQL_URL = "https://api.cloudflare.com/client/v4/graphql"
WORKER_SCRIPT = "moodle-static-backup"
COST_ALERT_USD = 40.0

# R2 billing classes by GraphQL actionType. DeleteObject is free, and any action not listed here is ignored.
CLASS_A = frozenset({"PutObject", "CopyObject", "CompleteMultipartUpload", "CreateMultipartUpload", "UploadPart",
                     "ListObjects"})
CLASS_B = frozenset({"GetObject", "HeadObject"})

_BYTES_PER_GB = 1_000_000_000

_QUERY = """
query Usage($account: string!, $script: string!, $start: Time!, $end: Time!) {
  viewer {
    accounts(filter: {accountTag: $account}) {
      workersInvocationsAdaptive(limit: 10000,
          filter: {scriptName: $script, datetime_geq: $start, datetime_leq: $end}) {
        sum { requests }
      }
      r2OperationsAdaptiveGroups(limit: 10000, filter: {datetime_geq: $start, datetime_leq: $end}) {
        dimensions { actionType }
        sum { requests }
      }
      r2StorageAdaptiveGroups(limit: 10000, filter: {datetime_geq: $start, datetime_leq: $end}) {
        max { payloadSize }
      }
      durableObjectsInvocationsAdaptiveGroups(limit: 10000, filter: {datetime_geq: $start, datetime_leq: $end}) {
        sum { requests }
      }
    }
  }
}
"""


@dataclass
class Usage:
    requests: int
    r2_class_a: int
    r2_class_b: int
    r2_storage_gb: float
    do_requests: int


def _utc(moment: datetime) -> str:
    if moment.tzinfo is None:                       # a naive time is taken to be UTC
        moment = moment.replace(tzinfo=timezone.utc)
    return moment.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _sum_requests(rows) -> int:
    return sum(int(r["sum"]["requests"]) for r in rows or [])


def fetch_usage(account_id: str, token: str, start: datetime, end: datetime, post=requests.post) -> Usage:
    """One GraphQL call for the usage between start and end (inclusive). Raises requests.HTTPError on an HTTP error
    and RuntimeError when Cloudflare answers with GraphQL errors or no such account."""
    r = post(GRAPHQL_URL,
             headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
             json={"query": _QUERY,
                   "variables": {"account": account_id, "script": WORKER_SCRIPT, "start": _utc(start), "end": _utc(end)}},
             timeout=30)
    r.raise_for_status()
    body = r.json()
    if body.get("errors"):
        raise RuntimeError("Cloudflare GraphQL error: " + "; ".join(str(e.get("message") if isinstance(e, dict) else e) for e in body["errors"]))
    accounts = ((body.get("data") or {}).get("viewer") or {}).get("accounts") or []
    if not accounts:
        raise RuntimeError("Cloudflare GraphQL returned no account")
    acct = accounts[0]

    class_a = class_b = 0
    for row in acct.get("r2OperationsAdaptiveGroups") or []:
        action, n = row["dimensions"]["actionType"], int(row["sum"]["requests"])
        if action in CLASS_A:
            class_a += n
        elif action in CLASS_B:
            class_b += n
    # R2 bills the average of the daily peaks; the month-to-date maximum is a conservative upper bound on that.
    payload = max((int(r["max"]["payloadSize"]) for r in acct.get("r2StorageAdaptiveGroups") or []), default=0)

    return Usage(requests=_sum_requests(acct.get("workersInvocationsAdaptive")),
                 r2_class_a=class_a, r2_class_b=class_b,
                 r2_storage_gb=payload / _BYTES_PER_GB,
                 do_requests=_sum_requests(acct.get("durableObjectsInvocationsAdaptiveGroups")))


def _over(used: float, included: float, per_million: float) -> float:
    return max(0.0, used - included) / 1_000_000 * per_million


def estimate_month(u: Usage, day_of_month: int, days_in_month: int) -> float:
    """The month's bill in dollars, rounded to cents. Request counts are scaled from the month to date to a full month;
    stored gigabytes are a level rather than a count, so they are used as they are."""
    if day_of_month < 1:
        raise ValueError("day_of_month starts at 1")
    scale = days_in_month / day_of_month
    cost = 5.0                                                        # Workers Paid plan
    cost += _over(u.requests * scale, 10_000_000, 0.30)
    cost += _over(u.r2_class_a * scale, 1_000_000, 4.50)
    cost += _over(u.r2_class_b * scale, 10_000_000, 0.36)
    cost += max(0.0, u.r2_storage_gb - 10) * 0.015
    cost += _over(u.do_requests * scale, 1_000_000, 0.15)
    cost += 5.0                                                       # Cloud Run, a fixed add-on
    return round(cost, 2)
