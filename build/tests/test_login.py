import pytest
from backupsite.moodle_login import SignInRefused, classify_landing

@pytest.mark.parametrize("url,body,reason", [
    ("https://l/login/index.php", "Invalid login, please try again", "refused"),
    ("https://l/admin/tool/mfa/auth.php", "", "mfa"),
    ("https://l/login/change_password.php", "", "password_change"),
    ("https://l/admin/tool/policy/index.php", "", "policy"),
    ("https://l/", "<title>Site is in maintenance mode | Saylor University</title>", "maintenance"),
])
def test_classify_refusals(url, body, reason):
    with pytest.raises(SignInRefused) as e:
        classify_landing(url, body)
    assert e.value.reason == reason

def test_classify_success():
    assert classify_landing("https://l/my/", '<a href="https://l/login/logout.php?sesskey=x">') is None
