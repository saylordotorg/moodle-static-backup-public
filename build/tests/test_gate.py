from backupsite.gate import GateContext, run_gate, source_markers
from backupsite.render.site import SiteBuild

def sb(pages, total=10, ok=10):
    base = {"index.html": b"<html>catalog</html>", "urlmap.json": b"{}"}
    return SiteBuild({**base, **pages}, {}, total, ok)

CTX = GateContext({1, 2}, {99}, last_course_count=2, list_changed=False, allowed_emails=("contact@saylor.org",))
GOOD = {"course/1.html": b"<p>a</p>", "course/2.html": b"<p>b</p>"}

def test_clean_build_passes():
    assert run_gate(sb(GOOD), CTX).ok

def test_planted_email_blocks():
    r = run_gate(sb({**GOOD, "cm/5.html": b"<p>mail jane.doe@gmail.com</p>"}), CTX)
    assert not r.ok and any("email" in f for f in r.failures)

def test_allowed_contact_email_passes():
    assert run_gate(sb({**GOOD, "cm/5.html": b"<p>contact@saylor.org</p>"}), CTX).ok

def test_image_filename_with_at_sign_passes():
    # Ruling 5: retina image names such as logo@2x.png are not email addresses.
    page = b'<img src="logo@2x.png"><img src="/x/HERO@2X.JPG"><img src="a@1x.svg"><img src="b@3x.webp"><img src="c@2x.pdf">'
    assert run_gate(sb({**GOOD, "cm/5.html": page}), CTX).ok

def test_real_email_still_blocks_next_to_image_names():
    page = b'<img src="logo@2x.png"><p>jane.doe@gmail.com</p>'
    r = run_gate(sb({**GOOD, "cm/5.html": page}), CTX)
    assert not r.ok and any("email" in f for f in r.failures)

def test_planted_token_blocks():
    r = run_gate(sb({**GOOD, "cm/5.html": b'<a href="/x?wstoken=abcdef0123456789abcdef0123456789">x</a>'}), CTX)
    assert not r.ok and any("token" in f for f in r.failures)

def test_forbidden_course_blocks():
    r = run_gate(sb({**GOOD, "course/99.html": b"<p>hidden</p>"}), CTX)
    assert not r.ok and any("99" in f for f in r.failures)

def test_missing_course_home_blocks():
    r = run_gate(sb({"course/1.html": b"x"}), CTX)
    assert not r.ok and any("home page" in f for f in r.failures)

def test_course_count_swing_blocks_unless_list_changed():
    ctx = GateContext({1, 2}, set(), last_course_count=3, list_changed=False, allowed_emails=())
    assert not run_gate(sb(GOOD), ctx).ok
    ctx2 = GateContext({1, 2}, set(), last_course_count=3, list_changed=True, allowed_emails=())
    assert run_gate(sb(GOOD), ctx2).ok

def test_leftover_markup_and_admin_links_block():
    r = run_gate(sb({**GOOD, "cm/6.html": b'@@PLUGINFILE@@/x.png <a href="/admin/settings.php">s</a>'}), CTX)
    assert not r.ok and len(r.failures) >= 2

def test_image_resolution_below_95_percent_blocks():
    assert not run_gate(sb(GOOD, total=100, ok=90), CTX).ok

def test_a_build_with_no_courses_never_passes():
    empty = GateContext(set(), set(), last_course_count=None, list_changed=True, allowed_emails=())
    r = run_gate(sb({}), empty)
    assert not r.ok and any("no courses" in f for f in r.failures)

def test_course_count_below_half_of_last_build_blocks_even_when_the_list_changed():
    ctx = GateContext({1, 2}, set(), last_course_count=5, list_changed=True, allowed_emails=())
    r = run_gate(sb(GOOD), ctx)
    assert not r.ok and any("50%" in f for f in r.failures)
    ok = GateContext({1, 2}, set(), last_course_count=4, list_changed=True, allowed_emails=())
    assert run_gate(sb(GOOD), ok).ok   # exactly half is allowed when the list changed

def test_privacy_scan_covers_the_urlmap_too():
    leaky = sb({**GOOD})
    leaky.pages["urlmap.json"] = b'{"cms": {"5": {"kind": "url", "url": "mailto:jane.doe@gmail.com"}}}'
    r = run_gate(leaky, CTX)
    assert not r.ok and any("email" in f and "urlmap.json" in f for f in r.failures)
    tok = sb({**GOOD})
    tok.pages["urlmap.json"] = b'{"cms": {"5": {"kind": "url", "url": "https://x.example/?token=abcdef0123456789"}}}'
    r = run_gate(tok, CTX)
    assert not r.ok and any("token" in f and "urlmap.json" in f for f in r.failures)

def ctx_with(**kw):
    return GateContext({1, 2}, {99}, last_course_count=2, list_changed=False, allowed_emails=("contact@saylor.org",),
                       moodle_host="degrees.saylor.org", **kw)

def test_email_from_the_course_text_passes():
    # Course material quotes real addresses (degrees@saylor.org, a textbook's sample letter). Students already see them.
    page = b"<p>Write to degrees@saylor.org or M.Malloch-Brown@businesscommission.org</p>"
    src = source_markers({"pages": {"1": {"content": "degrees@saylor.org and m.malloch-brown@businesscommission.org"}}})
    assert run_gate(sb({**GOOD, "cm/5.html": page}), ctx_with(source=src)).ok

def test_email_the_build_added_still_blocks():
    src = source_markers({"pages": {"1": {"content": "degrees@saylor.org"}}})
    page = b"<p>degrees@saylor.org</p><footer>jane.doe@gmail.com</footer>"
    r = run_gate(sb({**GOOD, "cm/5.html": page}), ctx_with(source=src))
    assert not r.ok and any("email" in f for f in r.failures)

def test_third_party_token_from_the_course_text_passes():
    tok = "token=F9AFA1DEADBEEF0123456789"
    src = source_markers({"chapters": {"7": [{"content": f'<a href="https://reader.elsevier.com/sd/pii/S1?{tok}">x</a>'}]}})
    page = f'<a href="https://reader.elsevier.com/sd/pii/S1?{tok}" target="blank">https://reader.elsevier.com/sd/pii/S1?{tok}</a>'
    assert run_gate(sb({**GOOD, "cm/5.html": page.encode()}), ctx_with(source=src)).ok

def test_moodle_tokens_block_even_when_in_the_course_text():
    for link in ("https://x.example/a?wstoken=abcdef0123456789", "https://x.example/a?sesskey=abcdef0123456789",
                 "https://degrees.saylor.org/webservice/pluginfile.php/1/a.png?token=abcdef0123456789",
                 "/webservice/pluginfile.php/1/a.png?token=abcdef0123456789"):
        src = source_markers({"pages": {"1": {"content": f'<a href="{link}">x</a>'}}})
        r = run_gate(sb({**GOOD, "cm/5.html": f'<a href="{link}">x</a>'.encode()}), ctx_with(source=src))
        assert not r.ok and any("token" in f for f in r.failures), link

def test_third_party_token_the_build_added_still_blocks():
    page = b'<a href="https://x.example/?token=abcdef0123456789">x</a>'
    r = run_gate(sb({**GOOD, "cm/5.html": page}), ctx_with(source=source_markers({})))
    assert not r.ok and any("token" in f for f in r.failures)

def _token_blocks(link):
    src = source_markers({"pages": {"1": {"content": f'<a href="{link}">x</a>'}}})
    r = run_gate(sb({**GOOD, "cm/5.html": f'<a href="{link}">x</a>'.encode()}), ctx_with(source=src))
    return not r.ok and any("token" in f for f in r.failures)

def test_moodle_token_links_block_however_they_are_dressed():
    t = "token=abcdef0123456789"
    for link in (f"https://evil@degrees.saylor.org/a?{t}", f"https://degrees.saylor.org./a?{t}",
                 f"https://DEGREES.saylor.org:443/a?{t}", f"https://m.degrees.saylor.org/a?{t}",
                 f"https://learn.saylor.org/a?{t}",   # the other Saylor Moodle
                 f"https://www.google.com/url?q=https://x.example/webservice/pluginfile.php/1/a.png?{t}",
                 "https://x.example/tokenpluginfile.php/abcdef0123456789/1/a.png"):
        assert _token_blocks(link), link

def test_third_party_token_on_a_lookalike_host_passes():
    assert not _token_blocks("https://notdegrees.saylor.org.example.com/a?token=abcdef0123456789")

def test_urlmap_token_from_the_course_text_passes():
    link = "https://reader.elsevier.com/sd/pii/S1?token=F9AFA1DEADBEEF0123456789"
    build = sb({**GOOD})
    build.pages["urlmap.json"] = ('{"cms": {"5": {"kind": "url", "url": "%s"}}}' % link).encode()
    assert run_gate(build, ctx_with(source=source_markers({"urls": {"5": {"externalurl": link}}}))).ok

def test_privacy_scan_stays_fast_on_long_unbroken_text():
    import time
    tok = "token=abcdef0123456789"
    page = ("A" * 3000 + f"https://x.example/?{tok} ") * 2000
    src = source_markers({"pages": {"1": {"content": tok}}})
    t = time.time()
    assert run_gate(sb({**GOOD, "cm/5.html": page.encode()}), ctx_with(source=src)).ok
    assert time.time() - t < 2

def _admin_blocks(href):
    r = run_gate(sb({**GOOD, "cm/5.html": f'<a href="{href}">x</a>'.encode()}), ctx_with())
    return not r.ok and any("admin" in f for f in r.failures)

def test_admin_and_user_links_on_moodle_block():
    for href in ("/admin/settings.php", "https://degrees.saylor.org/user/profile.php?id=5",
                 "https://learn.saylor.org/grade/report/grader/index.php?id=1", "//degrees.saylor.org/report/log/index.php",
                 "https://LEARN.saylor.org./admin/user.php", "../admin/tool/x.php"):
        assert _admin_blocks(href), href

def test_admin_like_paths_on_other_sites_pass():
    # Learn 2026-10-29: a cited journal at /index.php/administratio/ blocked the whole Learn copy.
    for href in ("http://journals.univ-danubius.ro/index.php/administratio/article/view/3155/3083",
                 "https://www.example.gov/admin/annual-report.pdf", "https://data.example.org/report/2024",
                 "https://degrees.saylor.org/course/view.php?id=administrator"):
        assert not _admin_blocks(href), href
