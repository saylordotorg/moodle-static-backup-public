from backupsite.storage import MemoryStore

def test_memory_store_round_trip():
    s = MemoryStore()
    s.put("files/ab", b"x", "image/png")
    assert s.exists("files/ab") and s.get("files/ab") == b"x"
    assert s.list("files/") == ["files/ab"]
    s.delete("files/ab")
    assert not s.exists("files/ab")

import pytest
from botocore.exceptions import ClientError
from botocore.stub import Stubber
from backupsite.storage import R2Store

def _r2():
    return R2Store("bucket", "https://r2.invalid", "dummy-access", "dummy-secret")

@pytest.mark.parametrize("code,status", [("404", 404), ("NoSuchKey", 404), ("NotFound", 404)])
def test_r2_exists_false_only_for_missing_key_codes(code, status):
    store = _r2()
    with Stubber(store.s3) as st:
        st.add_client_error("head_object", service_error_code=code, http_status_code=status)
        assert store.exists("files/x") is False

def test_r2_exists_true_when_head_succeeds():
    store = _r2()
    with Stubber(store.s3) as st:
        st.add_response("head_object", {})
        assert store.exists("files/x") is True

@pytest.mark.parametrize("code,status", [("403", 403), ("AccessDenied", 403), ("500", 500), ("SlowDown", 503)])
def test_r2_exists_reraises_other_client_errors(code, status):
    store = _r2()
    with Stubber(store.s3) as st:
        st.add_client_error("head_object", service_error_code=code, http_status_code=status)
        with pytest.raises(ClientError):
            store.exists("files/x")
