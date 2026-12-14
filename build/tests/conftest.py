import json, pathlib, pytest

FIXTURES = pathlib.Path(__file__).parent / "fixtures"

@pytest.fixture
def fixture_json():
    def load(name):
        return json.loads((FIXTURES / name).read_text())
    return load


@pytest.fixture(autouse=True)
def no_real_alerts(monkeypatch):
    """The static-backup CLI posts to N8N_WEBHOOK_URL when it is set. A shell that sourced the production env file must
    never make a test send a real alert."""
    monkeypatch.delenv("N8N_WEBHOOK_URL", raising=False)
