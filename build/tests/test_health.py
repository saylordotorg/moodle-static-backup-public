from backupsite.health import origin_healthy

def test_maintenance_page_is_unhealthy_even_with_200():   # Review Focus 5
    ok, why = origin_healthy(200, "<title>Site is in maintenance mode | Saylor University</title>", 0.4)
    assert not ok and why == "maintenance"

def test_rules():
    assert origin_healthy(200, '<input name="logintoken" value="x">', 0.3) == (True, "ok")
    assert origin_healthy(503, "", 0.3) == (False, "http 503")
    assert origin_healthy(200, '<input name="logintoken">', 11.0) == (False, "slow")
    assert origin_healthy(None, "", 10.0) == (False, "network")
    assert origin_healthy(200, "<html>no form</html>", 0.3) == (False, "no login form")

def test_login_form_wins_over_maintenance_text():
    # A working login page can mention "maintenance mode" (an admin notice, a course name); the form proves it's up.
    body = '<div class="alert">Scheduled maintenance mode on Sunday</div><input name="logintoken" value="x">'
    assert origin_healthy(200, body, 0.3) == (True, "ok")

def test_maintenance_text_counts_when_the_form_is_absent_or_on_503():
    assert origin_healthy(503, '<p>Site is in maintenance mode</p><input name="logintoken">', 0.3) == (False, "maintenance")
    assert origin_healthy(200, "<p>Site is in maintenance mode</p>", 0.3) == (False, "maintenance")
