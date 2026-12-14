import base64
import json

from backupsite import share

# The same fixed vector is checked in worker/test/share.test.ts, so the CLI and the Worker can't drift apart.
VECTOR_KEY = "fixed-test-staff-token"
VECTOR = ("eyJ2IjoxLCJpZCI6IjAxMjM0NTY3ODlhYiIsInMiOiJkZWdyZWVzIiwiZSI6MTc5Mzk4NDQwMCwibiI6IlNhcmFoIDxXZXN0b24-In0."
          "D40RHzCLI4nm4QQEfpNsVJvuVhXBLpWoN2B-OzYgKv4")
EXP = 1793984400   # Nov 6, 2026, 12:00 PM EST


def test_mint_makes_the_fixed_vector_the_worker_reads():
    assert share.mint(VECTOR_KEY, "0123456789ab", "degrees", EXP, "Sarah <Weston>") == VECTOR


def test_the_token_is_base64url_payload_dot_hmac_of_share_prefix():
    payload, sig = VECTOR.split(".")
    assert json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4))) == {
        "v": 1, "id": "0123456789ab", "s": "degrees", "e": EXP, "n": "Sarah <Weston>"}
    assert "=" not in VECTOR and "+" not in VECTOR and "/" not in VECTOR


def test_read_round_trips_and_refuses_another_key_or_a_swapped_payload():
    t = share.mint("k", "aaaaaaaaaaaa", "learn", EXP, "Ana Núñez")
    assert share.read("k", t) == {"v": 1, "id": "aaaaaaaaaaaa", "s": "learn", "e": EXP, "n": "Ana Núñez"}
    assert share.read("other", t) is None
    other = share.mint("k", "aaaaaaaaaaaa", "degrees", EXP, "Ana Núñez")
    assert share.read("k", f"{other.split('.')[0]}.{t.split('.')[1]}") is None
    assert share.read("k", t.split(".")[0]) is None


def test_ids_are_12_hex_and_differ():
    ids = {share.new_id() for _ in range(50)}
    assert len(ids) == 50 and all(share.ID_RE.match(i) for i in ids)


# And one with a name outside the Basic Multilingual Plane, also checked in worker/test/share.test.ts.
ASTRAL = ("eyJ2IjoxLCJpZCI6ImZlZGNiYTk4NzY1NCIsInMiOiJsZWFybiIsImUiOjE3OTM5ODQ0MDAsIm4iOiJab1x1MDBlYiBcdWQ4M2RcdWRlMDBcdWQ4MzVcdWRjOWMifQ."
          "p3g5Kcm5vsZ5PMseQY9NBtdLzVTpcQUUYp5DrJgZMZc")


def test_mint_makes_the_astral_name_vector():
    assert share.mint(VECTOR_KEY, "fedcba987654", "learn", EXP, "Zo\u00eb \U0001F600\U0001D49C") == ASTRAL
    assert share.read(VECTOR_KEY, ASTRAL)["n"] == "Zoë 😀𝒜"


def test_bad_name_matches_the_worker_rules():
    # 1 to 80 code points (an emoji is one, as in the Worker's [...n].length), not all spaces, no Cc or Cf characters.
    for ok in ("Sarah Weston", "x" * 80, "\U0001F600" * 80, "Zoë 😀𝒜", "Ana Núñez"):
        assert share.bad_name(ok) is None, ok
    for bad in ("", "  ", "x" * 81, "\U0001F600" * 81, "a\nb", "a\x00b", "a\x7fb", "Sarah\u200bWeston",
                "Sarah \u202enotseW", "a\ufeffb", "a\u00adb"):
        assert share.bad_name(bad), repr(bad)
