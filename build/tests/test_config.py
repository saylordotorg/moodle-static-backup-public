import pytest
from backupsite.config import load_site

def test_load_learn_reads_sheet_from_env():
    cfg = load_site("learn", {"BACKUP_SHEET_LEARN": "sheet123"})
    assert cfg.base_url == "https://learn.saylor.org"
    assert cfg.host == "learn.saylor.org"
    assert cfg.redash_ds == 2
    assert cfg.sheet_id == "sheet123"

def test_unknown_site_rejected():
    with pytest.raises(ValueError):
        load_site("moodle", {})

def test_missing_sheet_rejected():
    with pytest.raises(ValueError, match="BACKUP_SHEET_DEGREES"):
        load_site("degrees", {})
