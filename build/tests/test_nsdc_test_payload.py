import base64
import json
import pathlib
import shutil
import subprocess
import urllib.parse
from datetime import datetime, timedelta, timezone

import pytest

ROOT = pathlib.Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts" / "nsdc_test_payload.mjs"
pytestmark = pytest.mark.skipif(not (shutil.which("node") and shutil.which("openssl")), reason="needs node and openssl")

# Test key material only (never NSDC's real key): 32 and 16 fixed bytes.
KEY = bytes(range(1, 33))
IV = bytes(range(200, 184, -1))
KEY_B64, IV_B64 = base64.b64encode(KEY).decode(), base64.b64encode(IV).decode()


def run(*args):
    return subprocess.run(["node", str(SCRIPT), *args], capture_output=True, text=True, timeout=30)


def openssl_decrypt(ciphertext_b64: str) -> bytes:
    """What PHP's openssl_decrypt($payload, 'AES-256-CBC', $key, 0, $iv) does: base64 in, PKCS7 stripped."""
    out = subprocess.run(["openssl", "enc", "-d", "-aes-256-cbc", "-K", KEY.hex(), "-iv", IV.hex(), "-a", "-A"],
                         input=ciphertext_b64.encode(), capture_output=True, timeout=30, check=True)
    return out.stdout


def test_prints_one_form_encoded_line_that_decrypts_to_the_json_the_worker_reads():
    res = run(KEY_B64, IV_B64, "TEST-CAND-1", "42")
    assert res.returncode == 0 and res.stderr == ""
    line = res.stdout
    assert line.endswith("\n") and line.count("\n") == 1 and line.startswith("encrypt_data=")
    value = line.removeprefix("encrypt_data=").strip()
    assert not any(c in value for c in "+/= ")   # already URL-encoded, so curl -d can send it as it is
    data = json.loads(openssl_decrypt(urllib.parse.unquote(value)))
    assert set(data) == {"candidate_id", "kp_course_id", "time_stamp"}
    assert data["candidate_id"] == "TEST-CAND-1" and data["kp_course_id"] == 42
    sent = datetime.strptime(data["time_stamp"], "%Y-%m-%d %H:%M:%S").replace(tzinfo=timezone.utc)   # UTC wall clock
    assert abs(datetime.now(timezone.utc) - sent) < timedelta(seconds=30)


@pytest.mark.parametrize("key,iv", [
    (base64.b64encode(KEY[:16]).decode(), IV_B64),   # a 128-bit key
    (KEY_B64, base64.b64encode(IV + b"x").decode()),   # a 17-byte IV
    ("not base64!!", IV_B64),
    (KEY_B64, ""),
])
def test_refuses_key_material_of_the_wrong_length_without_echoing_it(key, iv):
    res = run(key, iv, "TEST-CAND-1", "42")
    assert res.returncode == 2 and res.stdout == "" and res.stderr.startswith("error:")
    assert "usage:" in res.stderr
    for secret in (key, iv):
        assert not secret or secret not in res.stderr


@pytest.mark.parametrize("candidate,course", [("", "42"), ("   ", "42"), ("x" * 129, "42"), ("TEST", "0"), ("TEST", "-3"), ("TEST", "4.5"), ("TEST", "abc")])
def test_refuses_a_bad_candidate_or_course(candidate, course):
    res = run(KEY_B64, IV_B64, candidate, course)
    assert res.returncode == 2 and res.stdout == "" and res.stderr.startswith("error:")


def test_wrong_number_of_arguments_prints_usage():
    for args in ([], [KEY_B64, IV_B64, "TEST"], [KEY_B64, IV_B64, "TEST", "42", "extra"]):
        res = run(*args)
        assert res.returncode == 2 and "usage:" in res.stderr and res.stdout == ""
