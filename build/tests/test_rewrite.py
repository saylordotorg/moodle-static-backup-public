import re

from backupsite.render.rewrite import RewriteContext, rewrite_html

FILES = {"01.jpg": ("aa11", "01.jpg"), "sub/dir/a b.png": ("bb22", "a b.png"), "notes.pdf": ("cc33", "notes.pdf")}
CTX = RewriteContext(("learn.saylor.org",), FILES.get)

def rw(h):
    return rewrite_html(h, CTX)[0]

def test_absolute_moodle_links_become_root_relative():
    assert rw('<a href="https://learn.saylor.org/mod/page/view.php?id=5">x</a>') == '<a href="/mod/page/view.php?id=5">x</a>'

def test_http_www_relative_and_bare_links():   # Review Focus 1
    assert 'href="/mod/page/view.php?id=5"' in rw('<a href="http://www.learn.saylor.org/mod/page/view.php?id=5">x</a>')
    assert 'href="/mod/page/view.php?id=6"' in rw('<a href="../page/view.php?id=6">x</a>')
    assert 'href="/mod/book/view.php?id=7&amp;chapterid=3"' in rw('<a href="https://learn.saylor.org/mod/book/view.php?id=7&amp;chapterid=3">x</a>')

def test_plugin_files_resolve_with_time_suffix_and_encoding():   # Review Focus 2
    html, total, ok = rewrite_html('<img src="@@PLUGINFILE@@/01.jpg?time=170" alt="A">'
                                   '<img src="@@PLUGINFILE@@/sub/dir/a%20b.png">', CTX)
    assert 'src="/_backup/files/aa11/01.jpg"' in html
    assert 'src="/_backup/files/bb22/a%20b.png"' in html
    assert (total, ok) == (2, 2)

def test_missing_image_becomes_alt_text_and_counts_unresolved():
    html, total, ok = rewrite_html('<img src="@@PLUGINFILE@@/gone.jpg" alt="Chart">', CTX)
    assert '[Image: Chart]' in html and '@@PLUGINFILE@@' not in html and (total, ok) == (1, 0)

def test_file_link_resolves():
    assert 'href="/_backup/files/cc33/notes.pdf"' in rw('<a href="@@PLUGINFILE@@/notes.pdf">Notes</a>')

def test_generico_outcomes_and_time_render_and_others_vanish():
    out = rw('{GENERICO:type="unit_learning_objectives",unit_objectives=" [1] define X; [2] explain Y"}'
             '{GENERICO:type="QuickInfo-3",time="62"}{GENERICO:type="enroll_me"}')
    assert '<li>define X</li>' in out and '<li>explain Y</li>' in out
    assert '62 hours' in out and 'GENERICO' not in out

def test_scripts_removed_iframes_kept():
    out = rw('<script>alert(1)</script><iframe src="https://www.youtube-nocookie.com/embed/x"></iframe>')
    assert '<script' not in out and 'youtube-nocookie' in out

def test_real_fixture_has_no_leftovers(fixture_json):
    d = fixture_json("bus101.json")
    blobs = [p["content"] for p in d["pages"].values()] + [c["content"] for chs in d["chapters"].values() for c in chs]
    ctx = RewriteContext(("learn.saylor.org",), lambda rel: ("hash", rel.split("/")[-1]))
    for b in blobs:
        out = rewrite_html(b, ctx)[0]
        assert "@@PLUGINFILE@@" not in out and "{GENERICO:" not in out
        # Ruling 4: plain-text mentions of the old URL may remain, but no href/src may point at it
        attrs = re.findall(r'(?:href|src)="([^"]*)"', out)
        assert not [a for a in attrs if "learn.saylor.org/mod/" in a]

def test_relative_non_module_links_are_left_alone():
    # ../course/view.php is not an activity: making it /mod/course/view.php would point at a page that doesn't exist.
    assert rw('<a href="../course/view.php?id=5">c</a>') == '<a href="../course/view.php?id=5">c</a>'
    assert rw('<a href="../../user/profile.php?id=3">u</a>') == '<a href="../../user/profile.php?id=3">u</a>'
    assert rw('<a href="../../course/view.php?id=5">c</a>') == '<a href="../../course/view.php?id=5">c</a>'

def test_relative_module_links_with_or_without_the_mod_segment():
    assert 'href="/mod/quiz/view.php?id=8"' in rw('<a href="../../mod/quiz/view.php?id=8">q</a>')
    assert 'href="/mod/coursecertificate/view.php?id=9"' in rw('<a href="../coursecertificate/view.php?id=9">c</a>')
    assert 'href="/mod/h5pactivity/view.php?id=4"' in rw('<a href="../../mod/h5pactivity/view.php?id=4">h</a>')

def test_absolute_course_links_still_become_root_relative():
    assert rw('<a href="https://learn.saylor.org/course/view.php?id=5">c</a>') == '<a href="/course/view.php?id=5">c</a>'

# ---- Generico templates from the site's own config ----

from backupsite.render.rewrite import GenericoTemplate, parse_generico

def gctx(fixture_json, extra=None, lookup=FILES.get):
    t = parse_generico(fixture_json("generico_learn.json"))
    t.update(extra or {})
    return RewriteContext(("learn.saylor.org",), lookup, t, 1249, 'Business & "Society"')

def test_parse_generico_keeps_types_bodies_and_defaults(fixture_json):
    t = parse_generico(fixture_json("generico_learn.json"))
    assert {"ailearningzone", "video", "enroll_me", "instructional_prose"} <= set(t)
    assert t["video"].defaults["width"] == "560" and t["video"].defaults["videolink"] == ""
    assert "instructional_prose" not in t["instructional_prose"].defaults    # a bare key: no default

def test_ailearningzone_renders_welcome_and_genially_iframe(fixture_json):
    out = rewrite_html('<p>{GENERICO:type=\\"ailearningzone\\",category=\\"Business\\",embedid=\\"69c1ab\\"}</p>', gctx(fixture_json))[0]
    assert "Welcome to the AI Learning Zone!" in out
    assert 'src="https://view.genially.com/69c1ab"' in out and 'title="Business: AI Learning Zone"' in out
    assert "@@" not in out and "GENERICO" not in out

def test_defaults_apply_and_tag_values_win(fixture_json):
    out = rewrite_html('{GENERICO:type="video",videolink="https://s3.amazonaws.com/b/v.mp4",height="200"}', gctx(fixture_json))[0]
    assert 'width="560"' in out and 'height="200"' in out and 'type="video/mp4"' in out
    assert 'src="https://s3.amazonaws.com/b/v.mp4"' in out and "embedded videos" in out

def test_values_with_commas_entities_and_unquoted(fixture_json):
    out = rewrite_html('{GENERICO:type="instructional_prose",instructional_prose="Read A, B, and C &amp; <em>D</em>."}', gctx(fixture_json))[0]
    assert "Read A, B, and C &amp; <em>D</em>." in out
    tpl = {"t": GenericoTemplate("<b>@@a@@|@@b@@</b>", "", {})}
    assert "<b>x|y z</b>" in rewrite_html("{GENERICO:type=t,a=x, b=y z}", gctx(fixture_json, tpl))[0]

def test_autoid_is_unique_per_expansion(fixture_json):
    ctx = gctx(fixture_json, {"t": GenericoTemplate('<div id="@@AUTOID@@"></div>', "", {})})
    ids = re.findall(r'id="([^"]+)"', rewrite_html('{GENERICO:type="t"}{GENERICO:type="t"}', ctx)[0] + rewrite_html('{GENERICO:type="t"}', ctx)[0])
    assert len(ids) == 3 and len(set(ids)) == 3

def test_course_placeholders_and_wwwroot(fixture_json):
    tpl = {"t": GenericoTemplate('<a href="@@WWWROOT@@/course/view.php?id={courseid}">{coursename} @@COURSEID@@ @@COURSENAME@@ {course_field_ceus}</a>', "", {})}
    out = rewrite_html('{GENERICO:type="t"}', gctx(fixture_json, tpl))[0]
    assert out == '<a href="/course/view.php?id=1249">Business &amp; &quot;Society&quot; 1249 Business &amp; &quot;Society&quot; </a>'

def test_enroll_me_dropped_and_unknown_type_empty(fixture_json):
    out = rewrite_html('<p>a{GENERICO:type="enroll_me",courseid="5"}b{GENERICO:type="no_such_thing",x="1"}c</p>', gctx(fixture_json))[0]
    assert out == "<p>abc</p>"

def test_no_template_script_ever_in_output(fixture_json):
    rows = fixture_json("generico_learn.json")
    scripts = [r["value"] for r in rows if r["name"].startswith("templatescript") and r["value"]]
    ctx = gctx(fixture_json)
    out = "".join(rewrite_html(f'{{GENERICO:type="{k}"}}', ctx)[0] for k in ctx.generico)
    assert scripts and "<script" not in out
    for s in scripts:
        assert s.strip().splitlines()[0] not in out
    evil = {"t": GenericoTemplate('<p>ok</p><script>alert(1)</script>', "", {})}
    assert "<script" not in rewrite_html('{GENERICO:type="t"}', gctx(fixture_json, evil))[0]

def test_template_admin_and_profile_links_go_offline(fixture_json):
    out = rewrite_html('{GENERICO:type="course_completion_certificate_instructions_template"}', gctx(fixture_json))[0]
    assert "user/profile.php" not in out and "admin/tool" not in out and 'href="/_backup/offline.html"' in out
    assert "{fullname}" not in out

def test_unresolved_pluginfile_video_replaced_external_kept(fixture_json):
    ctx = gctx(fixture_json)
    gone = rewrite_html('{GENERICO:type="video",videolink="@@PLUGINFILE@@/lecture.mp4"}', ctx)[0]
    assert "<video" not in gone and '<p class="noimg">Video unavailable during maintenance.</p>' in gone
    kept = rewrite_html('{GENERICO:type="video",videolink="@@PLUGINFILE@@/notes.pdf"}', ctx)[0]
    assert "<video" in kept and 'src="/_backup/files/cc33/notes.pdf"' in kept
    ext = rewrite_html('{GENERICO:type="video",videolink="https://share.descript.com/v/x"}', ctx)[0]
    assert "<video" in ext and "https://share.descript.com/v/x" in ext

def test_hand_written_outcomes_preferred_over_js_template(fixture_json):
    out = rewrite_html('{GENERICO:type="unit_learning_objectives",unit_objectives=" [1] define X; [2] explain Y"}', gctx(fixture_json))[0]
    assert "<li>define X</li>" in out and "unitLOs" not in out

def test_end_tag_uses_templateend(fixture_json):
    tpl = {"box": GenericoTemplate('<div class="box">', "</div>", {})}
    assert rewrite_html('{GENERICO:type="box"}hi{GENERICO:type="box_end"}', gctx(fixture_json, tpl))[0] == '<div class="box">hi</div>'

def test_missing_captions_track_does_not_hide_a_playable_video(fixture_json):
    # Only the video's own file decides; a captions file that isn't in the copy must not hide the player.
    lookup = lambda rel: ("hash", "v.mp4") if rel.endswith("v.mp4") else None
    ctx = RewriteContext(("learn.saylor.org",), lookup, {"t": GenericoTemplate(
        '<video><source src="@@PLUGINFILE@@/v.mp4" type="video/mp4"><track src="@@PLUGINFILE@@/v.vtt"></video>', "", {})}, 1, "C")
    out = rewrite_html('{GENERICO:type="t"}', ctx)[0]
    assert "<video>" in out and "/_backup/files/hash/v.mp4" in out and "unavailable" not in out
    gone = RewriteContext(("learn.saylor.org",), lambda rel: None, ctx.generico, 1, "C")
    assert "Video unavailable during maintenance" in rewrite_html('{GENERICO:type="t"}', gone)[0]

def test_fullname_placeholder_reads_your_name(fixture_json):
    out = rewrite_html('{GENERICO:type="t"}', gctx(fixture_json, {"t": GenericoTemplate("<p>Name: {fullname}</p>", "", {})}))[0]
    assert out == "<p>Name: your name</p>"
