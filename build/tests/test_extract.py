import logging

from backupsite.extract import CourseContent, extract_all, from_json, to_json
from backupsite.scope import Course

C1 = Course(1, "c1", "Course 1", "", 5, "Cat", (5,), 1, 1)
C2 = Course(2, "c2", "Course 2", "", 5, "Cat", (5,), 2, 1)

class FakeClient:
    def __init__(self, fail_ids=()):
        self.fail_ids = set(fail_ids)
    def query(self, sql, ds, max_wait=300):
        ids = {int(x) for x in sql.split("IN (")[1].split(")")[0].split(",")}
        if ids & self.fail_ids:
            raise RuntimeError("boom")
        if "mdl_course_sections" in sql:
            return [{"id": 10 + i, "course": i, "section": 0, "name": "Intro", "summary": "", "sequence": str(100 + i),
                     "visible": 1, "component": None} for i in ids]
        if "mdl_course_modules" in sql:
            return [{"id": 100 + i, "course": i, "section": 10 + i, "instance": 500 + i, "modname": "page",
                     "visible": 1, "contextid": 900 + i} for i in ids]
        if "FROM mdl_page" in sql:
            return [{"id": 500 + i, "course": i, "name": f"P{i}", "intro": "", "content": "<p>hi</p>"} for i in ids]
        return []

def test_extract_all_groups_by_course():
    got, failed = extract_all(FakeClient(), 2, [C1, C2], last_good=lambda cid: None, batch=6)
    assert failed == []
    assert got[1].pages[501]["name"] == "P1"
    assert got[2].cms[0]["contextid"] == 902

def test_failed_batch_falls_back_one_by_one_then_carries_forward():
    old_course = Course(2, "c2", "Old name", "", 5, "Cat", (5,), 2, 1)
    prev = CourseContent(old_course, [], [], {7: {"id": 7, "name": "old", "intro": "", "content": ""}}, {}, {}, {}, {}, {})
    got, failed = extract_all(FakeClient(fail_ids={2}), 2, [C1, C2],
                              last_good=lambda cid: prev if cid == 2 else None, batch=6)
    assert failed == [2]
    assert got[1].pages[501]["name"] == "P1"          # course 1 retried alone and succeeded
    assert got[2].pages[7]["name"] == "old"          # course 2 carried forward
    assert got[2].course.fullname == "Course 2"      # current scope metadata wins

def test_failed_without_last_good_is_omitted():
    got, failed = extract_all(FakeClient(fail_ids={2}), 2, [C1, C2], last_good=lambda cid: None)
    assert 2 not in got and failed == [2]

def test_failure_is_logged_with_reason(caplog):
    with caplog.at_level(logging.WARNING, logger="backupsite.extract"):
        extract_all(FakeClient(fail_ids={2}), 2, [C1, C2], last_good=lambda cid: None, batch=6)
    text = "\n".join(r.getMessage() for r in caplog.records if r.levelno == logging.WARNING)
    assert "2" in text
    assert "RuntimeError: boom" in text

def test_json_round_trip():
    got, _ = extract_all(FakeClient(), 2, [C1], last_good=lambda cid: None)
    assert from_json(to_json(got[1])) == got[1]

def test_cms_query_selects_visibleoncoursepage():
    seen = []
    class Rec(FakeClient):
        def query(self, sql, ds, max_wait=300):
            seen.append(sql)
            return super().query(sql, ds, max_wait)
    extract_all(Rec(), 2, [C1], last_good=lambda cid: None)
    cm_sql = [s for s in seen if "FROM mdl_course_modules" in s]
    assert len(cm_sql) == 1 and "cm.visibleoncoursepage" in cm_sql[0]

def test_a_missing_module_table_only_loses_that_module_s_names(caplog):
    seen = []
    class NoScorm(FakeClient):
        def query(self, sql, ds, max_wait=300):
            seen.append(sql)
            if "FROM mdl_scorm" in sql:
                raise RuntimeError("Table 'mdl_scorm' doesn't exist")
            if "FROM mdl_quiz" in sql:
                return [{"modname": "quiz", "id": 7, "course": 1, "name": "Final exam"}]
            return super().query(sql, ds, max_wait)
    with caplog.at_level(logging.WARNING, logger="backupsite.extract"):
        got, failed = extract_all(NoScorm(), 2, [C1], last_good=lambda cid: None)
    assert failed == []
    assert got[1].names == {"quiz:7": "Final exam"}
    assert not any("UNION ALL" in s for s in seen)
    assert any("scorm" in r.getMessage() for r in caplog.records)

def test_old_cached_content_without_category_visible_counts_as_visible():
    got, _ = extract_all(FakeClient(), 2, [C1], last_good=lambda cid: None)
    d = to_json(got[1])
    del d["course"]["category_visible"]
    assert from_json(d).course.category_visible == 1

def test_queries_select_availability_and_it_round_trips():
    seen = []
    class Avail(FakeClient):
        def query(self, sql, ds, max_wait=300):
            seen.append(sql)
            rows = super().query(sql, ds, max_wait)
            if "mdl_course_sections" in sql or "mdl_course_modules" in sql:
                for r in rows:
                    r["availability"] = '{"op":"&","c":[],"showc":[]}'
            return rows
    got, _ = extract_all(Avail(), 2, [C1], last_good=lambda cid: None)
    assert any("FROM mdl_course_sections" in s and "availability" in s for s in seen)
    assert any("FROM mdl_course_modules" in s and "cm.availability" in s for s in seen)
    assert got[1].cms[0]["availability"] == '{"op":"&","c":[],"showc":[]}'
    assert from_json(to_json(got[1])) == got[1]
