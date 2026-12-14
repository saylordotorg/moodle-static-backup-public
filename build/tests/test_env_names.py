import pathlib, re

ROOT = pathlib.Path(__file__).resolve().parents[2]
# wrangler reads CF_API_TOKEN and CF_ACCOUNT_ID as legacy aliases of CLOUDFLARE_*, so a KV-only token exported under
# that name would be picked up by `wrangler deploy`. Our own variables carry a BACKUP_ prefix instead.
OLD = re.compile(r"(?<![A-Z_])CF_(API_TOKEN|ACCOUNT_ID|KV_NAMESPACE_ID)\b")

def test_no_wrangler_alias_env_names_remain():
    files = [*ROOT.glob("build/backupsite/**/*.py"), *ROOT.glob("build/deploy/*")]
    hits = [f"{p.relative_to(ROOT)}:{n}" for p in files for n, line in enumerate(p.read_text().splitlines(), 1)
            if OLD.search(line)]
    assert hits == []
