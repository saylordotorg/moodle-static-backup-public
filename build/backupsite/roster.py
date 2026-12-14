"""Roster step: who may sign in, as hashed identifiers in 4,096 shards per kind (spec 6.1-6.3).
Never log emails, NSDC ids or hashes from here; never select a credential column."""
import hashlib, hmac, json, time
from dataclasses import dataclass

@dataclass
class RosterUser:
    uid: int
    first: str
    emails: list[str]
    nsdc: str | None
    courses: list[int]

_WS = " \t\r\n\f\v"   # ASCII whitespace only, so the Worker's TypeScript can mirror it exactly

def norm(kind: str, value: str) -> str:
    return value.strip(_WS).lower() if kind == "email" else value.strip(_WS)

# Rule: HMAC-SHA256(pepper, f"{kind}:{v}") hex; email v = strip ASCII " \t\r\n\f\v" then str.lower(); nsdc v = strip only.
def ident_hash(pepper: str, kind: str, value: str) -> str:
    return hmac.new(pepper.encode(), f"{kind}:{norm(kind, value)}".encode(), hashlib.sha256).hexdigest()

def _active(now: int, ids: str) -> str:
    return (f"ue.status = 0 AND e.status = 0 AND (ue.timestart = 0 OR ue.timestart <= {now}) "
            f"AND (ue.timeend = 0 OR ue.timeend > {now}) AND e.courseid IN ({ids})")

def _users_sql(site: str, lo: int, hi: int, now: int, ids: str) -> str:
    deg = site == "degrees"
    extra = " AND u.suspended = 0 AND u.auth IN ('email','oauth2')" if deg else ""
    first = "u.firstname, " if deg else ""
    # n and s spot a GROUP_CONCAT cut short by group_concat_max_len (1,024 bytes by default, ~170 ids): a cut drops ids
    # (count falls) or shortens the last one ("12" -> "1", sum falls).
    return f"""SELECT u.id, {first}u.email, u.auth, GROUP_CONCAT(DISTINCT e.courseid) AS courses,
  COUNT(DISTINCT e.courseid) AS n, SUM(DISTINCT e.courseid) AS s
FROM mdl_user u JOIN mdl_user_enrolments ue ON ue.userid = u.id JOIN mdl_enrol e ON e.id = ue.enrolid
WHERE u.id > {lo} AND u.id <= {hi} AND u.deleted = 0{extra} AND {_active(now, ids)}
GROUP BY u.id, {first}u.email, u.auth"""

def _linked_sql(site: str, lo: int, hi: int) -> str:
    sql = f"""SELECT l.userid, 'email' AS kind, l.email AS value FROM mdl_auth_oauth2_linked_login l
WHERE l.userid > {lo} AND l.userid <= {hi}"""
    if site == "learn":
        sql += f"""
UNION ALL SELECT n.userid, 'nsdc' AS kind, n.nsdcid AS value FROM mdl_auth_nsdc_linked_login n
WHERE n.userid > {lo} AND n.userid <= {hi}"""
    return sql

def _courses_sql(uids: list[int], now: int, ids: str) -> str:
    return f"""SELECT ue.userid, e.courseid FROM mdl_user_enrolments ue JOIN mdl_enrol e ON e.id = ue.enrolid
WHERE ue.userid IN ({",".join(map(str, uids))}) AND {_active(now, ids)}"""

def _placeholder(auth: str, email: str) -> bool:
    return auth == "nsdc" and email.rsplit("@", 1)[-1] == "email.com"

def _add(emails: list[str], value) -> None:
    e = norm("email", str(value or ""))
    if e and e not in emails:
        emails.append(e)

class Roster(list):
    """fetch_roster's result: a list of RosterUser, plus `dropped`, the users left out because a cut-off course list
    couldn't be confirmed or no included course remained (for the build summary; not a gate failure)."""
    dropped: int = 0

def fetch_roster(client, ds: int, site: str, included: set[int], batch: int = 50_000,
                 now: int | None = None) -> Roster:
    """Users with an active enrollment in an included course, paged by mdl_user.id ranges of `batch`."""
    out = Roster()
    if not included:
        return out
    now = int(time.time()) if now is None else now
    ids = ",".join(map(str, sorted(included)))
    top = int(client.query_adhoc("SELECT MAX(id) AS m FROM mdl_user", ds)[0]["m"] or 0)
    for lo in range(0, top, batch):
        hi = lo + batch
        rows = client.query_adhoc(_users_sql(site, lo, hi, now, ids), ds)
        if not rows:
            continue
        users: dict[int, RosterUser] = {}
        short: list[int] = []
        for r in rows:
            uid, auth = int(r["id"]), str(r.get("auth") or "")
            u = RosterUser(uid, str(r.get("firstname") or "") if site == "degrees" else "", [], None,
                           sorted({int(c) for c in str(r["courses"] or "").split(",") if c.strip()}))
            email = norm("email", str(r.get("email") or ""))
            if not _placeholder(auth, email):
                _add(u.emails, email)
            if len(u.courses) != int(r.get("n") or 0) or sum(u.courses) != int(float(r.get("s") or 0)):   # MySQL SUM is DECIMAL
                short.append(uid)
            users[uid] = u
        if short:
            full: dict[int, set[int]] = {}
            for r in client.query_adhoc(_courses_sql(short, now, ids), ds):
                full.setdefault(int(r["userid"]), set()).add(int(r["courseid"]))
            for uid in short:   # a flagged user the refetch can't confirm is dropped, never kept with a cut-off list
                if uid in full:
                    users[uid].courses = sorted(full[uid])
                else:
                    del users[uid]
                    out.dropped += 1
        for uid, u in list(users.items()):   # final guard: only included courses, whatever the query returned
            u.courses = [c for c in u.courses if c in included]
            if not u.courses:
                del users[uid]
                out.dropped += 1
        for r in sorted(client.query_adhoc(_linked_sql(site, lo, hi), ds), key=lambda r: str(r["value"] or "")):
            u = users.get(int(r["userid"]))
            if u is None:
                continue
            if r["kind"] == "email":
                _add(u.emails, r["value"])
            elif site == "learn" and u.nsdc is None and norm("nsdc", str(r["value"] or "")):
                u.nsdc = norm("nsdc", str(r["value"]))
        out += users.values()
    return out

def _dump(d) -> bytes:
    return json.dumps(d, separators=(",", ":"), sort_keys=True).encode()

def build_shards(users: list[RosterUser], site: str, pepper: str) -> dict[str, bytes]:
    shards: dict[str, dict] = {}
    for u in users:
        idents = [("email", e) for e in u.emails]
        if site == "learn" and u.nsdc:
            idents.append(("nsdc", u.nsdc))
        for kind, value in idents:
            h = ident_hash(pepper, kind, value)
            shard = shards.setdefault(f"{kind}/{h[:3]}", {})
            if site == "learn":   # every account under one identifier merges into one course list
                shard.setdefault(h, set()).update(u.courses)
            else:
                shard.setdefault(h, {})[u.uid] = {"u": u.uid, "f": u.first, "c": sorted(set(u.courses))}
    if site == "learn":
        return {k: _dump({h: {"c": sorted(cs)} for h, cs in v.items()}) for k, v in shards.items()}
    return {k: _dump({h: [acc[uid] for uid in sorted(acc)] for h, acc in v.items()}) for k, v in shards.items()}

def publish_roster(store, kv, site: str, roster_id: str, shards: dict[str, bytes], *, count: int) -> dict:
    """Changed-only upload; the KV pointer flips after every shard and the manifest are written.
    roster_id must sort by time (newest last). count = len(users), the same unit roster_gate compares."""
    base = f"roster/{site}/"
    prev = None
    cur = kv.get(f"roster:{site}:current")
    if cur:
        raw = store.get(f"{base}{cur}/manifest.json")
        prev = json.loads(raw) if raw else None
    holders, shas, uploaded, carried = {}, {}, 0, 0
    for name in sorted(shards):
        sha = hashlib.sha256(shards[name]).hexdigest()
        shas[name] = sha
        if prev and prev.get("sha", {}).get(name) == sha and name in prev.get("shards", {}):
            holders[name] = prev["shards"][name]
            carried += 1
        else:
            store.put(f"{base}{roster_id}/{name}.json", shards[name], "application/json")
            holders[name] = roster_id
            uploaded += 1
    manifest = {"id": roster_id, "count": count, "shards": holders, "sha": shas}
    store.put(f"{base}{roster_id}/manifest.json", _dump(manifest), "application/json")
    kv.put(f"roster:{site}:current", roster_id)
    _prune(store, base, roster_id)
    return {"uploaded": uploaded, "carried": carried}

def _prune(store, base: str, current: str) -> None:
    """Keep the 3 newest manifests (always the current one); delete shard objects no kept manifest references."""
    ids = sorted({k[len(base):].split("/", 1)[0] for k in store.list(base) if k.endswith("/manifest.json")})
    keep = (ids[-3:] if current in ids[-3:] else ids[-2:] + [current])
    used = set()
    for rid in keep:
        raw = store.get(f"{base}{rid}/manifest.json")
        for name, holder in (json.loads(raw)["shards"].items() if raw else ()):
            used.add(f"{base}{holder}/{name}.json")
    for rid in ids:
        if rid not in keep:
            store.delete(f"{base}{rid}/manifest.json")
    for k in store.list(base):
        if not k.endswith("/manifest.json") and k not in used:
            store.delete(k)

def roster_gate(users: list[RosterUser], prev_count: int | None, rules_changed: bool) -> list[str]:
    """Spec 6.3. Empty list = pass. Messages carry counts only."""
    fails = []
    if not users:
        fails.append("roster is empty")
    empty = sum(1 for u in users if not u.courses)
    if empty:
        fails.append(f"{empty} users without courses")
    if prev_count and not rules_changed and abs(len(users) - prev_count) > 0.15 * prev_count:
        fails.append(f"roster count {len(users)} is more than 15% from the previous {prev_count}")
    return fails
