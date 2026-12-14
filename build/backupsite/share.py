"""Share links for the staff preview (worker/src/share.ts, runbook 4.12): a bearer link for one person and one site that
runs out on its own and can be cancelled. The token is base64url(JSON payload) + "." + base64url(HMAC-SHA256(key,
"share:" + payload_b64)), keyed with the staff token, so it can be made here without the bypass secret."""
import base64
import hashlib
import hmac
import json
import re
import secrets
import unicodedata

MAX_DAYS = 30
MAX_NAME = 80
ISSUED_PREFIX = "share:issued:"
REVOKED_PREFIX = "share:revoked:"
ID_RE = re.compile(r"^[0-9a-f]{12}$")


def _b64(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def _unb64(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def new_id() -> str:
    return secrets.token_hex(6)


def bad_name(name: str) -> str | None:
    """Why `name` can't go on a link, or None. The same rules as worker/src/share.ts badName: 1 to 80 code points, not
    all spaces, and no control or format characters (Unicode Cc and Cf, such as U+200B or the U+202E that flips text)."""
    if not name.strip():
        return "the name is blank"
    if len(name) > MAX_NAME:
        return f"the name is longer than {MAX_NAME} characters"
    if any(unicodedata.category(c) in ("Cc", "Cf") for c in name):
        return "the name has a control or invisible formatting character in it"
    return None


def mint(key: str, share_id: str, site: str, exp: int, name: str) -> str:
    payload = _b64(json.dumps({"v": 1, "id": share_id, "s": site, "e": exp, "n": name}, separators=(",", ":")).encode())
    sig = hmac.new(key.encode(), f"share:{payload}".encode(), hashlib.sha256).digest()
    return f"{payload}.{_b64(sig)}"


def read(key: str, token: str) -> dict | None:
    """The payload of a token signed with `key`, or None. Expiry and cancellation are the Worker's to check."""
    payload, _, sig = token.partition(".")
    want = _b64(hmac.new(key.encode(), f"share:{payload}".encode(), hashlib.sha256).digest())
    if not sig or not hmac.compare_digest(sig, want):
        return None
    return json.loads(_unb64(payload))
