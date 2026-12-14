import pytest
from backupsite.scope import Course, Rules, ScopeError, parse_rules, resolve, rules_hash

def c(id, cat_path, visible=1):
    return Course(id, f"c{id}", f"Course {id}", "", cat_path[-1], "Cat", tuple(cat_path), id, visible)

ROWS = [["type", "id", "action", "note"],
        ["category", "5", "include", "Business"],
        ["course", "90", "include", "one-off"],
        ["course", "12", "exclude", "internal"],
        ["", "", "", ""]]

def test_parse_rules():
    r = parse_rules(ROWS)
    assert r.include_categories == {5}
    assert r.include_courses == {90}
    assert r.exclude_courses == {12}

def test_parse_rejects_bad_rows():
    with pytest.raises(ScopeError, match="row 2"):
        parse_rules([["type", "id", "action"], ["category", "x", "include"]])
    with pytest.raises(ScopeError, match="action"):
        parse_rules([["type", "id", "action"], ["course", "3", "maybe"]])

def test_parse_rejects_empty_list():
    with pytest.raises(ScopeError, match="no include rules"):
        parse_rules([["type", "id", "action"]])

def test_resolve_includes_descendant_categories_and_reports_skipped():
    courses = [c(1, [5]), c(2, [5, 8]), c(3, [9]), c(12, [5]), c(90, [9]), c(4, [5], visible=0)]
    res = resolve(parse_rules(ROWS), courses)
    assert [x.id for x in res.included] == [1, 2, 90]
    assert [x.id for x in res.skipped] == [3, 12]   # visible but not included; hidden course 4 not listed

def test_rules_hash_stable_and_order_independent():
    a = Rules(frozenset({5, 6}), frozenset(), frozenset())
    b = Rules(frozenset({6, 5}), frozenset(), frozenset())
    assert rules_hash(a) == rules_hash(b)

def test_parse_requires_the_header_row():
    # A Sheet whose header row was deleted would otherwise lose its first rule without anyone noticing.
    with pytest.raises(ScopeError, match="header"):
        parse_rules([["category", "5", "include"], ["course", "90", "include"]])
    with pytest.raises(ScopeError, match="header"):
        parse_rules([])
    assert parse_rules([[" Type ", "id", "action"], ["category", "5", "include"]]).include_categories == {5}

def test_a_course_in_a_hidden_category_is_never_included():
    hidden_cat = Course(7, "c7", "Course 7", "", 5, "Cat", (5,), 7, 1, category_visible=0)
    res = resolve(parse_rules(ROWS), [c(1, [5]), hidden_cat])
    assert [x.id for x in res.included] == [1] and res.skipped == []

def test_list_courses_reads_category_visibility():
    from backupsite.scope import COURSES_SQL, list_courses
    assert "category_visible" in COURSES_SQL
    row = {"id": 3, "shortname": "s", "fullname": "F", "summary": None, "category_id": 5, "category_name": "Cat",
           "category_path": "/5", "sortorder": 1, "visible": 1, "category_visible": 0}
    class Cl:
        def query(self, sql, ds): return [row]
    assert list_courses(Cl(), 2)[0].category_visible == 0

def test_category_exclude_leaves_out_that_category_and_everything_under_it():
    rows = [["type", "id", "action"], ["category", "5", "include"], ["category", "8", "exclude"],
            ["category", "26", "exclude"], ["course", "77", "include"]]
    r = parse_rules(rows)
    assert r.exclude_categories == {8, 26}
    courses = [c(1, [5]), c(2, [5, 8]), c(3, [5, 8, 11]), c(4, [26]), c(77, [26, 30])]
    res = resolve(r, courses)
    # an excluded category beats an included parent, and also a course listed by itself
    assert [x.id for x in res.included] == [1]
    assert [x.id for x in res.skipped] == [2, 3, 4, 77]

def test_only_category_excludes_is_still_no_include_rules():
    with pytest.raises(ScopeError, match="no include rules"):
        parse_rules([["type", "id", "action"], ["category", "26", "exclude"]])

def test_rules_hash_unchanged_without_category_excludes():
    # rule sets saved before category excludes existed keep their hash, so the size gate doesn't relax by itself
    assert rules_hash(Rules(frozenset({5}), frozenset({90}), frozenset({12}))) == \
        rules_hash(Rules(frozenset({5}), frozenset({90}), frozenset({12}), frozenset()))
    assert rules_hash(Rules(frozenset({5}), frozenset(), frozenset())) != \
        rules_hash(Rules(frozenset({5}), frozenset(), frozenset(), frozenset({8})))
