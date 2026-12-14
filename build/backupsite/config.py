import os
from dataclasses import dataclass
from typing import Mapping

@dataclass(frozen=True)
class SiteConfig:
    site: str
    base_url: str
    host: str
    redash_ds: int
    sheet_id: str
    site_name: str
    contact_emails: tuple[str, ...]

_SITES = {
    "learn": ("https://learn.saylor.org", 2, "Saylor Learn"),
    "degrees": ("https://degrees.saylor.org", 18, "Saylor University"),
}

def load_site(site: str, env: Mapping[str, str] = os.environ) -> SiteConfig:
    if site not in _SITES:
        raise ValueError(f"unknown site {site!r}; expected one of {sorted(_SITES)}")
    base, ds, name = _SITES[site]
    var = f"BACKUP_SHEET_{site.upper()}"
    sheet = env.get(var, "").strip()
    if not sheet:
        raise ValueError(f"{var} is not set")
    emails = tuple(e.strip() for e in env.get("BACKUP_CONTACT_EMAILS", "contact@saylor.org").split(",") if e.strip())
    return SiteConfig(site, base, base.split("//", 1)[1], ds, sheet, name, emails)
