import argparse
import json
import os
import subprocess
import sys
import time
from datetime import datetime, timezone
from typing import NamedTuple
from urllib.parse import urlencode

import requests

from . import share as sharelink
from .publish import rollback
from .render.templates import EASTERN, local_time
from .report import Reporter

SITES = ("learn", "degrees")


class MissingEnv(Exception):
    """A production credential variable is unset or empty. Carries the variable's name, never a value."""


def _env(name: str) -> str:
    value = os.environ.get(name)
    if not value:
        raise MissingEnv(name)
    return value


def _prod_kv():
    from .kv import CloudflareKV
    return CloudflareKV(_env("BACKUP_CF_ACCOUNT_ID"), _env("BACKUP_CF_KV_NAMESPACE_ID"), _env("BACKUP_CF_KV_TOKEN"))


def _prod_store():
    from .storage import R2Store
    return R2Store(_env("R2_BUCKET"), _env("R2_ENDPOINT"), _env("R2_ACCESS_KEY_ID"), _env("R2_SECRET_ACCESS_KEY"))


def _missing_env(e: MissingEnv) -> int:
    print(f"error: {e.args[0]} is not set (source ~/.config/moodle-static-backup/env first)", file=sys.stderr)
    return 1


def _eastern(epoch: int) -> str:
    """Epoch seconds -> 'Oct 22, 2026, 12:00 PM EDT' (times shown to people are America/New_York)."""
    return local_time(datetime.fromtimestamp(epoch, timezone.utc).isoformat())


def _eastern_day(epoch: int) -> str:
    """Epoch seconds -> 'Nov 6, 2026' in America/New_York (the date a share link's note shows)."""
    t = datetime.fromtimestamp(epoch, EASTERN)
    return f"{t:%b} {t.day}, {t.year}"


STAFF_HEADER = "X-Backup-Staff"
STAFF_TOKEN_ENV = "BACKUP_STAFF_TOKEN"
# A mark of the Worker's own sign-in page (worker/src/pages.ts: the email form posts here). Moodle never has it.
SIGNIN_MARK = "/_backup/auth/email"


class CheckResult(NamedTuple):
    fails: list[str]
    copy: bool   # the backup copy answered "/" (X-Backup-Copy: 1), so it was checked in depth


def _token_missing() -> str:
    return f"staff token missing: set {STAFF_TOKEN_ENV}"


def _token_refused() -> str:
    return (f"staff token refused: the Worker asked for a sign-in, so {STAFF_TOKEN_ENV} doesn't match its BYPASS_SECRET "
            "(after a rotation, make backup-staff-token again: runbook 4.6)")


def check_host(host: str, get=requests.get, post=requests.post, staff_token: str | None = None) -> CheckResult:
    """Smoke check of one host: the failures (empty = pass) and whether the copy answered.

    Only a copy answer is checked in depth, because only then is the copy what people are being served: the first
    course, one page and one book from the current urlmap, and a POST to AJAX that must be refused with a 503 JSON
    body. In normal mode the origin answers and only the front page is checked.

    In failover the Worker shows the copy only to signed-in students and staff, so every request carries
    `X-Backup-Staff: <staff_token>` when one is given (the Worker drops it before anything reaches Moodle). Without it
    the front page is the sign-in page, which has no X-Backup-Copy; that is reported as the missing token rather than
    passed off as an answer from the origin. The token is never put in a message. A Worker page that isn't the sign-in
    page (say its "temporarily unavailable" page) and has no X-Backup-Copy still reads as the origin answering when
    there is no token; use --expect-copy for acceptance, which fails unless the copy answered."""
    base, fails = f"https://{host}", []
    kw = {"headers": {STAFF_HEADER: staff_token}} if staff_token else {}
    r = get(base + "/", timeout=20, **kw)
    if r.status_code != 200:
        fails.append(f"/ -> {r.status_code}")
    copy_answer = r.headers.get("X-Backup-Copy") == "1"
    if not copy_answer and SIGNIN_MARK in (r.text or ""):
        fails.append(_token_refused() if staff_token else _token_missing())
        return CheckResult(fails, True)
    if not copy_answer:
        return CheckResult(fails, False)
    if not staff_token:
        fails.append(_token_missing())
        return CheckResult(fails, True)
    ur = get(base + "/_backup/urlmap.json", timeout=20, **kw)
    if ur.status_code != 200:
        fails.append(f"/_backup/urlmap.json -> {ur.status_code}")
    else:
        um = ur.json()
        if not um["courses"]:
            fails.append("urlmap has no courses to check")
        for cid in list(um["courses"])[:1]:
            rc = get(f"{base}/course/view.php?id={cid}", timeout=20, **kw)
            if rc.status_code != 200 or rc.headers.get("X-Backup-Copy") != "1":
                fails.append(f"course {cid} -> {rc.status_code}")
        for kind in ("page", "book"):
            first = next((cmid for cmid, v in um["cms"].items() if v["kind"] == kind), None)
            if first is None:
                fails.append(f"urlmap has no {kind} activity to check")
                continue
            rp = get(f"{base}/mod/{kind}/view.php?id={first}", timeout=20, **kw)
            if rp.status_code != 200 or rp.headers.get("X-Backup-Copy") != "1":
                fails.append(f"{kind} {first} -> {rp.status_code}")
    p = post(base + "/lib/ajax/service.php", json=[], timeout=20, **kw)
    if p.status_code != 503 or "application/json" not in p.headers.get("Content-Type", ""):
        fails.append(f"POST /lib/ajax/service.php -> {p.status_code}, expected 503 JSON")
    return CheckResult(fails, True)


# The staff preview host (worker/src/preview.ts, runbook 4.12): either site's copy, any time, for staff only.
PREVIEW_URL = "https://backup.saylor.org/_backup/preview"


def open_in_browser(url: str) -> None:
    """Open `url` in the default browser with macOS `open`: list args, no shell."""
    subprocess.run(["open", url], check=True)


def _preview(site: str, opener) -> int:
    """Open the staff preview of `site` ('learn' or 'degrees'), or its exit link ('off', which needs no token). The link
    carries the staff token, so neither the URL nor the token is ever printed."""
    if site == "off":
        url, done = f"{PREVIEW_URL}?site=off", "Opened the preview exit link in your browser."
    else:
        try:
            token = _env(STAFF_TOKEN_ENV)
        except MissingEnv as e:
            return _missing_env(e)
        url, done = f"{PREVIEW_URL}?{urlencode({'token': token, 'site': site})}", f"Opened the {site} preview in your browser."
    try:
        opener(url)
    except (OSError, subprocess.CalledProcessError) as e:
        print(f"error: could not open the browser ({type(e).__name__})", file=sys.stderr)
        return 1
    print(done)
    return 0


def copy_to_clipboard(text: str) -> None:
    """Put `text` on the macOS clipboard with `pbcopy`: list args, no shell, text on stdin."""
    subprocess.run(["pbcopy"], input=text.encode(), check=True)


LABELS = {"learn": "Learn", "degrees": "Degrees"}


def _share(site: str, name: str, days: int, kv, now: int, clipboard) -> int:
    """Make a share link for one person and one site, record it in KV for `shares`, and copy it to the clipboard. The
    link is a bearer link signed with the staff token, so neither it nor the token is ever printed."""
    if not 1 <= days <= sharelink.MAX_DAYS:
        return _usage_error(f"share: --days must be 1 to {sharelink.MAX_DAYS}")
    if err := sharelink.bad_name(name):
        return _usage_error(f"share: {err}")
    try:
        key = _env(STAFF_TOKEN_ENV)
        kv = kv if kv is not None else _prod_kv()
    except MissingEnv as e:
        return _missing_env(e)
    share_id, exp = sharelink.new_id(), now + days * 86400
    token = sharelink.mint(key, share_id, site, exp, name)
    kv.put(sharelink.ISSUED_PREFIX + share_id, json.dumps({"name": name, "site": site, "exp": exp, "created": now}),
           ttl=exp - now)
    try:
        clipboard(f"{PREVIEW_URL}?{urlencode({'share': token})}")
    except (OSError, subprocess.CalledProcessError) as e:
        print(f"error: could not copy the link to the clipboard ({type(e).__name__}); cancel the unused link with: "
              f"static-backup unshare {share_id}", file=sys.stderr)
        return 1
    print(f"Copied a {LABELS[site]} share link for {name} to your clipboard. It expires {_eastern_day(exp)}. "
          f"Cancel it with: static-backup unshare {share_id}")
    return 0


def _unshare(share_id: str, kv, now: int) -> int:
    """Cancel a share link: the Worker refuses it from the next page load. Kept until the link would have run out."""
    if not sharelink.ID_RE.match(share_id):
        return _usage_error(f"unshare: {share_id!r} is not a share id (12 characters, 0-9 and a-f; see static-backup shares)")
    try:
        kv = kv if kv is not None else _prod_kv()
    except MissingEnv as e:
        return _missing_env(e)
    raw = kv.get(sharelink.ISSUED_PREFIX + share_id)
    rec = json.loads(raw) if raw else None
    kv.put(sharelink.REVOKED_PREFIX + share_id, json.dumps({"at": now}),
           ttl=max(rec["exp"] - now, 0) + 86400 if rec else None)
    who = f" ({LABELS.get(rec['site'], rec['site'])}, for {rec['name']})" if rec else ""
    print(f"Cancelled share link {share_id}{who}. It stops working on the next page load, within about a minute.")
    return 0


def _shares(kv, now: int) -> int:
    """List the share links made with `share` (never the links themselves), soonest to expire first."""
    try:
        kv = kv if kv is not None else _prod_kv()
    except MissingEnv as e:
        return _missing_env(e)
    revoked = {k.removeprefix(sharelink.REVOKED_PREFIX) for k in kv.list_keys(sharelink.REVOKED_PREFIX)}
    rows = []
    for k in kv.list_keys(sharelink.ISSUED_PREFIX):
        raw = kv.get(k)
        if raw:
            rows.append((k.removeprefix(sharelink.ISSUED_PREFIX), json.loads(raw)))
    if not rows:
        print("No share links.")
        return 0
    for share_id, r in sorted(rows, key=lambda x: x[1]["exp"]):
        state = "cancelled" if share_id in revoked else "expired" if r["exp"] <= now else "active"
        print(f"{share_id}  {LABELS.get(r['site'], r['site']):<7}  {r['name']}  expires {_eastern_day(r['exp'])}  {state}")
    return 0


def _effective(state: dict, override: str, drill: dict | None, now: int) -> str:
    """The mode the Worker would use right now (worker/src/state.ts effectiveMode)."""
    if override == "force-static":
        return "failover"
    if override == "force-origin":
        return "normal"
    if drill and drill["switch_at"] <= now < drill["switch_until"]:
        return "failover"
    return state.get("mode") or "normal"


# What each command does to DNS. None of them touches DNS: the DNS token is a Worker secret, and the Worker's minute check makes the
# record match the effective mode (worker/src/dns.ts), so the change shows within about a minute of the command.
DNS_AFTER = {
    "force-static": "DNS follows on the Worker's minute checks: the {host} record becomes proxied (the backup) in about 2 to 3 minutes (the "
                    "Worker waits about 90 seconds after it first sees the change, so every Cloudflare data center knows before any visitor "
                    "is sent there), and visitors pick it up as their DNS caches expire (about a minute more).",
    "force-origin": "DNS follows on the Worker's next minute check: {host} goes back to DNS-only within about a minute. Visitors whose DNS "
                    "cache still holds the backup address see a 'Moodle is back' notice for up to about 5 minutes.",
    "auto": "DNS follows the health check again. If the record has to change, the Worker does it within about a minute (to DNS-only) or "
            "in about 2 to 3 minutes (to the backup).",
}


def _dns_status(kv, s: str) -> None:
    """The `dns:` line (what the Worker last set, from KV, never read from Cloudflare) and any problem it alerted about."""
    last = None
    try:
        rec = json.loads(kv.get(f"{s}:dns") or "null")
        if isinstance(rec, dict) and isinstance(rec.get("proxied"), bool):
            last = rec
    except ValueError:
        pass
    if last is None:
        print("  dns: not set by the Worker yet (the DNS switcher is off, or has not run)")
    else:
        when = f", {_eastern(last['at'])}" if isinstance(last.get("at"), int) else ""
        print(f"  dns: {'proxied' if last['proxied'] else 'DNS-only'} (as the Worker last set it{when})")
    alerted = kv.get(f"{s}:dns_alerted")
    if alerted:
        kind, _, at = alerted.partition(":")
        print(f"  dns problem: {kind}, alerted {_eastern(int(at))}" if at.isdigit() else f"  dns problem: {alerted}")


# The test hostnames' own switch (worker/src/state.ts TEST_OVERRIDE_KEY): `test on` writes KV `test:override` = on, and the Worker puts
# failover-test (the Learn copy) and failover-test-degrees (the Degrees copy, 2026-11-05) in failover and makes their records proxied
# (worker/src/dns.ts, the "test" and "test-degrees" targets) whatever Learn's and Degrees' modes are. It never touches Learn or Degrees, so the
# sign-in drill and a first real DNS switch involve no student. Off deletes the key. Like the other commands it never touches DNS itself.
TEST_HOST = "failover-test.saylor.org"
TEST_DEGREES_HOST = "failover-test-degrees.saylor.org"
# Each test hostname: its DNS target's KV prefix and the site whose copy it serves.
TEST_HOSTS = (("test", TEST_HOST, "learn"), ("test-degrees", TEST_DEGREES_HOST, "degrees"))
POSSESSIVE = {"learn": "learn's", "degrees": "degrees'"}
TEST_KEY = "test:override"
TEST_AFTER = {
    "on": f"{TEST_HOST} and {TEST_DEGREES_HOST} move to the backup copies in about 2 to 3 minutes (the Worker waits about 90 seconds after it "
          "first sees the change before it makes each record proxied; the records are DNS-only, pointing at 100::, until then). Learn and "
          "Degrees are not touched. It stays on until you run: static-backup test off",
    "off": f"{TEST_HOST} and {TEST_DEGREES_HOST} go back within about a minute: their records return to DNS-only, so they stop answering. "
           "Learn and Degrees are not touched.",
}


def _test_status(kv, now: int) -> None:
    """Each test hostname's switch and the KV copy of what the Worker last set for its DNS record (never read from Cloudflare)."""
    on = kv.get(TEST_KEY) == "on"
    for target, host, site in TEST_HOSTS:
        st = json.loads(kv.get(f"{site}:state") or '{"mode":"normal"}')
        own = _effective(st, kv.get(f"{site}:override") or "auto", json.loads(kv.get(f"{site}:drill") or "null"), now)
        print(f"{target} ({host})\n  override: {'on' if on else 'off'}\n  effective: {'failover' if on or own == 'failover' else 'normal'}"
              f"\n  {POSSESSIVE[site]} own effective mode: {own} (the test hostname is in failover when this or the override is)")
        _dns_status(kv, target)


def _test(action: str, kv, now: int, reporter) -> int:
    """`test on|off|status`: switch the test hostname on its own, or show where it stands. Nothing here is secret."""
    if action == "status":
        _test_status(kv, now)
        return 0
    if action == "on":
        kv.put(TEST_KEY, "on")
    else:
        kv.delete(TEST_KEY)
    print(f"test: override set to {action}")
    print(f"  {TEST_AFTER[action]}")
    for _target, host, site in TEST_HOSTS:
        if action == "on" and not kv.get(f"{site}:current"):
            print(f"warning: {site} has no published copy, so {host} shows the maintenance page until a build is published", file=sys.stderr)
    _alert(reporter, "test_override_change", "test", override=action)
    return 0


def _status(kv, s: str, now: int) -> None:
    st = json.loads(kv.get(f"{s}:state") or '{"mode":"normal"}')
    override = kv.get(f"{s}:override") or "auto"
    hist = json.loads(kv.get(f"{s}:history") or "[]")[-5:]
    drill = json.loads(kv.get(f"{s}:drill") or "null")
    banner, note = kv.get(f"{s}:banner"), kv.get(f"{s}:status_note")
    print(f"{s}\n  mode: {st.get('mode')}\n  override: {override}\n  effective: {_effective(st, override, drill, now)}"
          f"\n  current build: {kv.get(f'{s}:current')}")
    _dns_status(kv, s)
    print(f"  banner: {'default' if banner is None else banner if banner.strip() else '(blank)'}")
    print(f"  status note: {note if note and note.strip() else 'none'}")
    if drill:
        print(f"  drill: warning from {_eastern(drill['warn_from'])}, switch at {_eastern(drill['switch_at'])}, "
              f"until {_eastern(drill['switch_until'])}")
    else:
        print("  drill: none")
    if not hist:
        print("  recent switches: none")
    else:
        print("  recent switches:")
        for h in hist:
            print(f"    {_eastern(h['at'])}: {h['from']} -> {h['to']} ({h['reason']})")


def _alert(reporter, event: str, site: str, **fields) -> None:
    """Tell the n8n webhook about a change that just succeeded. Fields are the site and the new value or build id,
    never a secret. With no reporter passed in, one is made from N8N_WEBHOOK_URL; with that unset the command still
    worked, so it only says no alert went out. A webhook failure is swallowed by Reporter and never fails the command."""
    if reporter is None:
        url = os.environ.get("N8N_WEBHOOK_URL")
        if not url:
            print("note: N8N_WEBHOOK_URL is not set, so no alert was sent", file=sys.stderr)
            return
        reporter = Reporter(url, source="moodle-static-backup-cli")
    reporter.send(event, site, **fields)


def _usage_error(message: str) -> int:
    print(message, file=sys.stderr)
    return 2


def _text_or_flag(what: str, text: str | None, flag: bool, flag_name: str) -> str | None:
    """None when `text`/`flag` are a valid choice of exactly one; otherwise the error message."""
    if flag == (text is not None):
        return f"{what}: give either the text or {flag_name}, not both and not neither"
    if text is not None and not text.strip():
        return f"{what}: the text is blank; use {flag_name} instead"
    return None


def main(argv=None, kv=None, store=None, now=None, check=None, reporter=None, opener=None, clipboard=None) -> int:
    ap = argparse.ArgumentParser(prog="static-backup")
    sub = ap.add_subparsers(dest="cmd", required=True)
    for c in ("status", "on", "off", "auto", "rollback"):
        sub.add_parser(c).add_argument("site")
    b = sub.add_parser("banner")
    b.add_argument("site")
    b.add_argument("text", nargs="?", default=None)
    b.add_argument("--default", action="store_true", help="remove the custom banner (the Worker shows its default text)")
    n = sub.add_parser("note")
    n.add_argument("site")
    n.add_argument("text", nargs="?", default=None)
    n.add_argument("--clear", action="store_true", help="remove the status note")
    d = sub.add_parser("drill")
    d.add_argument("site")
    d.add_argument("--warn-minutes", type=int, default=120)
    d.add_argument("--minutes", type=int, default=5)
    d.add_argument("--cancel", action="store_true", help="remove a scheduled or running drill")
    k = sub.add_parser("check")
    k.add_argument("host")
    k.add_argument("--expect-copy", action="store_true", help="fail unless the backup copy is what answers")
    pv = sub.add_parser("preview", help="open the staff preview of a site's backup copy (or 'off' to leave it)")
    pv.add_argument("site", help="learn, degrees or off")
    sh = sub.add_parser("share", help="copy a preview link for one person to the clipboard (it expires; cancel with unshare)")
    sh.add_argument("site", help="learn or degrees")
    sh.add_argument("--to", required=True, help="the person's name, shown on the preview")
    sh.add_argument("--days", type=int, default=7, help=f"days until it expires (default 7, at most {sharelink.MAX_DAYS})")
    sub.add_parser("unshare", help="cancel a share link").add_argument("id")
    sub.add_parser("shares", help="list share links (never the links themselves)")
    tp = sub.add_parser("test", help=f"switch the test hostnames ({TEST_HOST}, {TEST_DEGREES_HOST}) to the backup copies and back, with no real site involved")
    tp.add_argument("action", choices=("on", "off", "status"))
    a = ap.parse_args(argv)
    if a.cmd in ("share", "unshare", "shares"):
        t = now if now is not None else int(time.time())
        if a.cmd == "shares":
            return _shares(kv, t)
        if a.cmd == "unshare":
            return _unshare(a.id, kv, t)
        if a.site not in SITES:
            print(f"unknown site {a.site!r} (learn or degrees)", file=sys.stderr)
            return 2
        return _share(a.site, a.to, a.days, kv, t, clipboard if clipboard is not None else copy_to_clipboard)
    if a.cmd == "preview":
        if a.site not in (*SITES, "off"):
            print(f"unknown site {a.site!r} (learn, degrees or off)", file=sys.stderr)
            return 2
        return _preview(a.site, opener if opener is not None else open_in_browser)
    if a.cmd == "check":
        try:
            res = check(a.host) if check else check_host(a.host, staff_token=os.environ.get(STAFF_TOKEN_ENV) or None)
        except (requests.RequestException, ValueError, KeyError, TypeError) as e:   # network error, bad JSON, odd urlmap
            res = CheckResult([f"check could not finish: {e!r}"], False)
        else:
            if a.expect_copy and not res.copy:
                res = CheckResult([*res.fails, "expected the backup copy, but / did not carry X-Backup-Copy: 1"], False)
        if res.fails:
            print("FAIL\n" + "\n".join(res.fails))
            return 1
        print("PASS (copy verified: catalog, course, page, book, writes blocked)" if res.copy
              else "PASS (origin answering; copy NOT checked)")
        return 0
    if a.cmd == "test":
        try:
            kv = kv if kv is not None else _prod_kv()
        except MissingEnv as e:
            return _missing_env(e)
        return _test(a.action, kv, now if now is not None else int(time.time()), reporter)
    if a.site not in SITES:
        print(f"unknown site {a.site!r}", file=sys.stderr)
        return 2
    if a.cmd == "banner" and (err := _text_or_flag("banner", a.text, a.default, "--default")):
        return _usage_error(err)
    if a.cmd == "note" and (err := _text_or_flag("note", a.text, a.clear, "--clear")):
        return _usage_error(err)
    try:
        kv = kv if kv is not None else _prod_kv()
    except MissingEnv as e:
        return _missing_env(e)
    now = now if now is not None else int(time.time())
    s = a.site
    if a.cmd in ("on", "off", "auto"):
        value = {"on": "force-static", "off": "force-origin", "auto": "auto"}[a.cmd]
        kv.put(f"{s}:override", value)
        print(f"{s}: override set to {kv.get(f'{s}:override')}")
        print(f"  {DNS_AFTER[value].format(host=f'{s}.saylor.org')}")
        if value == "force-static" and not kv.get(f"{s}:current"):
            print(f"warning: {s} has no published copy, so visitors get the maintenance page until a build is "
                  "published", file=sys.stderr)
        _alert(reporter, "override_change", s, override=value)
    elif a.cmd == "status":
        _status(kv, s, now)
    elif a.cmd == "rollback":
        try:
            build_id = rollback(store if store is not None else _prod_store(), kv, s)
        except MissingEnv as e:
            return _missing_env(e)
        except ValueError as e:
            print(str(e), file=sys.stderr)
            return 1
        print(f"{s}: rolled back to {build_id}")
        _alert(reporter, "rollback", s, build_id=build_id)
    elif a.cmd == "banner":
        if a.default:
            kv.delete(f"{s}:banner")
            _alert(reporter, "banner_change", s, action="default", text=None)
        else:
            kv.put(f"{s}:banner", a.text)
            _alert(reporter, "banner_change", s, action="set", text=a.text)
    elif a.cmd == "note":
        if a.clear:
            kv.delete(f"{s}:status_note")
            _alert(reporter, "note_change", s, action="clear", text=None)
        else:
            kv.put(f"{s}:status_note", a.text)
            _alert(reporter, "note_change", s, action="set", text=a.text)
    elif a.cmd == "drill" and a.cancel:
        kv.delete(f"{s}:drill")
        print(f"{s}: drill cancelled")
        print(f"  If {s}.saylor.org was already proxied for the drill, the Worker puts it back to DNS-only within about a minute.")
        _alert(reporter, "drill_cancelled", s)
    elif a.cmd == "drill":
        switch_at = now + a.warn_minutes * 60
        kv.put(f"{s}:drill", json.dumps({"warn_from": now, "switch_at": switch_at, "switch_until": switch_at + a.minutes * 60}))
        print(f"{s}: drill scheduled, switch at {_eastern(switch_at)} for {a.minutes} minutes")
        print(f"  The Worker moves {s}.saylor.org to proxied about 2 to 3 minutes after the switch time (it waits about 90 seconds so every "
              "Cloudflare data center sees the switch first) and back to DNS-only within about a minute of the end. Visitors then follow "
              "as their DNS caches expire, so a 5-minute drill leaves little time on the copy: use --minutes 10 for a DNS drill.")
        print("  The yellow warning bar only shows on pages that pass through the Worker (the test hostname). Moodle's own pages don't, "
              "so tell people another way, such as the IT channel.")
        _alert(reporter, "drill_scheduled", s, warn_from=now, switch_at=switch_at, switch_until=switch_at + a.minutes * 60,
               switch_at_et=_eastern(switch_at), minutes=a.minutes)
    return 0
