import argparse, calendar, json, os, urllib.parse
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Callable
from .config import load_site
from .cost import COST_ALERT_USD, Usage, estimate_month, fetch_usage
from .extract import extract_all, from_json, to_json
from .files import FileIndex, FileRef, list_files, sync_files
from .gate import GateContext, run_gate, source_markers
from .health import origin_healthy
from .publish import prune, publish
from .render.rewrite import GENERICO_SQL, parse_generico
from .render.site import build_site
from .render.theme import DEFAULT_THEME, LOGO_SQL, LOGO_TYPES, THEME_SQL, logo_file, parse_theme
from .roster import build_shards, fetch_roster, publish_roster, roster_gate
from .scope import Rules, list_courses, parse_rules, resolve, rules_hash

@dataclass
class Deps:
    client: object
    store: object
    kv: object
    reporter: object
    sheet_rows: Callable[[], list[list[str]]]
    probe: Callable[[], tuple]
    session_factory: Callable
    now: Callable[[], datetime]
    pepper: str
    usage: Callable[[], Usage] | None = None    # month-to-date Cloudflare usage; None on Degrees

def _rules_to_json(r: Rules) -> bytes:
    return json.dumps({"cats": sorted(r.include_categories), "inc": sorted(r.include_courses), "exc": sorted(r.exclude_courses),
                       "xcats": sorted(r.exclude_categories)}).encode()

def _rules_from_json(b: bytes) -> Rules:
    d = json.loads(b)
    return Rules(frozenset(d["cats"]), frozenset(d["inc"]), frozenset(d["exc"]), frozenset(d.get("xcats", [])))

def _roster_step(cfg, deps: Deps, rules: Rules, included: set[int], now: datetime):
    """Publish the sign-in roster for the courses in this build. Returns the summary entry: a dict of counts, or
    "failed" (after an alert). Never raises: a roster problem must not undo or hide a content build."""
    site, st, rep = cfg.site, deps.store, deps.reporter
    try:
        if not deps.pepper:
            raise ValueError("no roster pepper")   # an empty pepper would make every hash guessable
        users = fetch_roster(deps.client, cfg.redash_ds, site, included, now=int(now.timestamp()))
        dropped = users.dropped   # read before anything copies the list: a plain list has no `dropped`
        prev = json.loads(st.get(f"state/{site}/last_roster.json") or b"{}")
        failures = roster_gate(users, prev.get("count"), prev.get("rules_hash") != rules_hash(rules))
        if failures:
            rep.send("roster_gate_failed", site, failures=failures[:10])
            return "failed"
        roster_id = now.strftime("%Y%m%dT%H%M%SZ")   # sorts by time, like the build id
        pub = publish_roster(st, deps.kv, site, roster_id, build_shards(users, site, deps.pepper), count=len(users))
        st.put(f"state/{site}/last_roster.json", json.dumps({"roster_id": roster_id, "count": len(users),
                "rules_hash": rules_hash(rules)}).encode(), "application/json")
        return {"count": len(users), "uploaded": pub["uploaded"], "carried": pub["carried"], "dropped": dropped}
    except Exception as e:
        # Type name only: the message could carry a student's address or a query result.
        rep.send("roster_failed", site, reason=type(e).__name__)
        return "failed"

def _cost_step(cfg, deps: Deps, now: datetime) -> None:
    """Learn only: alert when the month's estimated Cloudflare + Cloud Run bill passes COST_ALERT_USD. Never raises."""
    if cfg.site != "learn" or deps.usage is None:
        return
    try:
        estimate = estimate_month(deps.usage(), now.day, calendar.monthrange(now.year, now.month)[1])
        if estimate > COST_ALERT_USD:
            deps.reporter.send("cost_high", cfg.site, estimate=estimate)
    except Exception as e:
        deps.reporter.send("cost_check_failed", cfg.site, reason=type(e).__name__)   # type name: URLs and tokens stay out

def _month_usage(account_id: str, token: str, now: datetime, fetch=fetch_usage) -> Usage:
    """Usage from the first of the month, 00:00 UTC, to now."""
    return fetch(account_id, token, now.astimezone(timezone.utc).replace(day=1, hour=0, minute=0, second=0, microsecond=0), now)

def _theme_step(cfg, deps: Deps):
    """The live theme's settings and its logo's FileRef (None without a usable one). Never raises: the copy falls back
    to the default look and a text header."""
    try:
        theme = parse_theme(deps.client.query(THEME_SQL, cfg.redash_ds), (cfg.host,))
        rows = deps.client.query(LOGO_SQL, cfg.redash_ds) if theme.logo else []
    except Exception as e:
        deps.reporter.send("theme_failed", cfg.site, reason=type(e).__name__)
        return DEFAULT_THEME, None
    r = rows[0] if rows else None
    if not r or r["filename"].rsplit(".", 1)[-1].lower() not in LOGO_TYPES:
        return theme, None
    return theme, FileRef(r["contenthash"], 1, "theme_catawesome", "logo", 0, "/", r["filename"],
                          r["mimetype"] or LOGO_TYPES[r["filename"].rsplit(".", 1)[-1].lower()], int(r["filesize"] or 0))

def run_site(cfg, deps: Deps) -> dict:
    """Run one site's nightly build. Any unexpected error sends a build_failed alert, then propagates."""
    try:
        return _run_site(cfg, deps)
    except Exception as e:
        # Type name only: exception messages can carry URLs or keys.
        deps.reporter.send("build_failed", cfg.site, reason=type(e).__name__)
        raise

def _run_site(cfg, deps: Deps) -> dict:
    site, st, rep = cfg.site, deps.store, deps.reporter
    if deps.kv.get(f"{site}:override") == "force-static":
        rep.send("build_skipped", site, reason="failover forced")
        return {"published": False, "skipped": "failover forced"}
    state = json.loads(deps.kv.get(f"{site}:state") or '{"mode":"normal"}')
    if state.get("mode") == "failover":
        rep.send("build_skipped", site, reason="failover active")
        return {"published": False, "skipped": "failover active"}
    ok, why = origin_healthy(*deps.probe())
    if not ok:
        rep.send("build_skipped", site, reason=f"origin unhealthy: {why}")
        return {"published": False, "skipped": f"origin unhealthy: {why}"}

    try:
        rules = parse_rules(deps.sheet_rows())
    except Exception as e:
        rep.send("sheet_error", site, error=str(e)[:200])
        prev = st.get(f"state/{site}/rules.json")
        if not prev:
            rep.send("build_failed", site, reason="no include rules available")
            return {"published": False, "skipped": "no include rules"}
        rules = _rules_from_json(prev)
    else:
        # Outside the try: a storage failure is not a Sheet problem and must fail the run.
        st.put(f"state/{site}/rules.json", _rules_to_json(rules), "application/json")

    courses = list_courses(deps.client, cfg.redash_ds)
    scope = resolve(rules, courses)
    included = scope.included
    def last_good(cid):
        b = st.get(f"state/{site}/content/{cid}.json")
        return from_json(json.loads(b)) if b else None
    contents, failed = extract_all(deps.client, cfg.redash_ds, included, last_good)
    for cid, cc in contents.items():
        if cid not in failed:
            st.put(f"state/{site}/content/{cid}.json", json.dumps(to_json(cc)).encode(), "application/json")

    refs = list_files(deps.client, cfg.redash_ds, list(contents)) if contents else []
    theme, logo_ref = _theme_step(cfg, deps)
    # The logo rides along with the course files (one sign-in); it is stored by hash like them, but no course claims it.
    sync = sync_files(refs + ([logo_ref] if logo_ref else []), st, deps.session_factory, cfg.base_url)
    if sync.signin_error:
        rep.send("signin_failed", site, reason=sync.signin_error,
                 **({"dropped_on": sync.lost_detail} if sync.lost_detail else {}))
    available = {k.split("/", 1)[1] for k in st.list("files/")}
    files = FileIndex(refs, available)

    # The site's Generico filter templates: tags in course text expand from these (their JS never does).
    try:
        generico = parse_generico(deps.client.query(GENERICO_SQL, cfg.redash_ds))
    except Exception as e:
        # Templates only fill in Generico boxes; a failed lookup shouldn't hold back the whole night's copy.
        rep.send("generico_failed", site, reason=type(e).__name__)
        generico = {}
    now = deps.now()
    build_id = now.strftime("%Y%m%dT%H%M%SZ")
    logo = logo_file(logo_ref.filename, st.get(f"files/{logo_ref.contenthash}")) if logo_ref else None
    sb = build_site(cfg, contents, files, build_id, now.isoformat(timespec="minutes"), generico, theme, logo)

    last = json.loads(st.get(f"state/{site}/last_build.json") or b"{}")
    forbidden = {c.id for c in courses if not (c.visible and c.category_visible)} | {c.id for c in scope.skipped}
    # Every included course must have a home page, except one that failed to extract and had no previous copy (it is
    # reported as failed_dropped; the zero-course and 50% gate rules stop a build where that happened to most courses).
    dropped = {c for c in failed if c not in contents}
    expected = {c.id for c in included} - dropped
    gate = run_gate(sb, GateContext(expected, forbidden, last.get("course_count"),
                                    last.get("rules_hash") != rules_hash(rules), cfg.contact_emails,
                                    urllib.parse.urlsplit(cfg.base_url).hostname or "",
                                    source_markers([to_json(cc) for cc in contents.values()] +
                                                   [t.body for t in generico.values()] + [theme.footnote])))
    if not gate.ok:
        rep.send("gate_failed", site, failures=gate.failures[:10])
        # The roster says who may sign in, not what the pages hold, so a content problem doesn't hold it back
        # (Degrees access would otherwise lag behind enrollment).
        roster = _roster_step(cfg, deps, rules, set(contents), now)
        _cost_step(cfg, deps, now)
        return {"published": False, "skipped": "gate failed", "failures": gate.failures, "roster": roster}

    publish(st, deps.kv, site, build_id, sb.pages)
    prune(st, deps.kv, site)
    st.put(f"state/{site}/last_build.json", json.dumps({"build_id": build_id, "course_count": len(contents),
            "rules_hash": rules_hash(rules), "finished_at": now.isoformat()}).encode(), "application/json")
    # The content is live and recorded by now. Whatever happens to the roster or the cost check, it stays published.
    roster = _roster_step(cfg, deps, rules, set(contents), now)
    _cost_step(cfg, deps, now)
    summary = {"published": True, "build_id": build_id, "courses": len(contents), "skipped_courses": len(scope.skipped),
               "failed_kept": [c for c in failed if c in contents],        # carried forward from the last good copy
               "failed_dropped": [c for c in failed if c not in contents],  # no previous copy: missing from this build
               "files_fetched": sync.fetched, "files_already": sync.already, "files_failed": len(sync.failed),
               "files_failed_why": sync.reasons,
               **({"session_renewed": sync.renewed, "dropped_on": sync.lost_detail} if sync.lost_detail else {}),
               "images": f"{sb.images_resolved}/{sb.images_total}", "restricted_hidden": sb.restricted_hidden,
               "availability_malformed": sb.availability_malformed, "logo": bool(logo), "roster": roster}
    rep.send("build_ok", site, **summary)
    return summary

def _prod_deps(cfg) -> Deps:
    import requests, google.auth
    from google.auth.transport.requests import AuthorizedSession
    from .kv import CloudflareKV
    from .moodle_login import sign_in
    from .redash import RedashClient
    from .report import Reporter
    from .scope import read_sheet
    from .storage import R2Store
    import time
    e = os.environ
    def now():
        return datetime.now(timezone.utc)
    def usage():
        # Read lazily and only on Learn: a missing analytics token is a cost_check_failed alert, never a failed build.
        return _month_usage(e["BACKUP_CF_ACCOUNT_ID"], e["CF_ANALYTICS_TOKEN"], now())
    creds, _ = google.auth.default(scopes=["https://www.googleapis.com/auth/spreadsheets.readonly"])
    svc = json.loads(e[f"MOODLE_SVC_{cfg.site.upper()}"])
    def probe():
        t = time.time()
        try:
            r = requests.get(f"{cfg.base_url}/login/index.php", timeout=10)
            return r.status_code, r.text, time.time() - t
        except Exception:
            return None, "", time.time() - t
    return Deps(RedashClient(e["REDASH_URL"], e["REDASH_ADMIN_API_KEY"]),
                R2Store(e["R2_BUCKET"], e["R2_ENDPOINT"], e["R2_ACCESS_KEY_ID"], e["R2_SECRET_ACCESS_KEY"]),
                CloudflareKV(e["BACKUP_CF_ACCOUNT_ID"], e["BACKUP_CF_KV_NAMESPACE_ID"], e["BACKUP_CF_KV_TOKEN"]),
                Reporter(e.get("N8N_WEBHOOK_URL")),
                lambda: read_sheet(cfg.sheet_id, AuthorizedSession(creds)),
                probe,
                lambda: sign_in(cfg.base_url, svc["username"], svc["password"]),
                now, e["ROSTER_PEPPER"], usage if cfg.site == "learn" else None)

def cli() -> None:
    ap = argparse.ArgumentParser(prog="backupsite")
    ap.add_argument("command", choices=["build"])
    ap.add_argument("--site", required=True, choices=["learn", "degrees"])
    a = ap.parse_args()
    cfg = load_site(a.site)
    print(json.dumps(run_site(cfg, _prod_deps(cfg)), default=str))
