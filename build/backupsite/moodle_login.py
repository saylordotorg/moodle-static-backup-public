import re
import requests

class SignInRefused(Exception):
    def __init__(self, reason: str):
        super().__init__(reason)
        self.reason = reason

def classify_landing(url: str, body: str) -> None:
    low = body.lower()
    if "maintenance mode" in low:
        raise SignInRefused("maintenance")
    if "/admin/tool/mfa/" in url:
        raise SignInRefused("mfa")
    if "/login/change_password.php" in url:
        raise SignInRefused("password_change")
    if "/admin/tool/policy/" in url or "/user/policy.php" in url:
        raise SignInRefused("policy")
    if "/login/index.php" in url or "invalid login" in low:
        raise SignInRefused("refused")
    if "/login/logout.php" not in body:
        raise SignInRefused("unknown")
    return None

def sign_in(base_url: str, username: str, password: str, session: requests.Session | None = None) -> requests.Session:
    s = session or requests.Session()
    s.headers["User-Agent"] = "Saylor-backup-site/1.0 (svs.copier)"
    r = s.get(f"{base_url}/login/index.php", timeout=30)
    m = re.search(r'name="logintoken" value="([^"]+)"', r.text)
    if not m:
        classify_landing(r.url, r.text)
        raise SignInRefused("unknown")
    r = s.post(f"{base_url}/login/index.php", data={"username": username, "password": password,
                                                    "logintoken": m.group(1)}, timeout=30, allow_redirects=True)
    classify_landing(r.url, r.text)
    return s
