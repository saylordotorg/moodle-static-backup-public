from typing import Protocol
import requests

class KV(Protocol):
    def get(self, key: str) -> str | None: ...
    def put(self, key: str, value: str, ttl: int | None = None) -> None: ...
    def delete(self, key: str) -> None: ...
    def list_keys(self, prefix: str) -> list[str]: ...

class MemoryKV:
    def __init__(self): self.d: dict[str, str] = {}; self.ttl: dict[str, int] = {}
    def get(self, key): return self.d.get(key)
    def put(self, key, value, ttl=None):
        self.d[key] = value
        if ttl is None: self.ttl.pop(key, None)
        else: self.ttl[key] = ttl
    def delete(self, key): self.d.pop(key, None); self.ttl.pop(key, None)
    def list_keys(self, prefix): return sorted(k for k in self.d if k.startswith(prefix))

class CloudflareKV:
    def __init__(self, account_id: str, namespace_id: str, api_token: str):
        self.ns = f"https://api.cloudflare.com/client/v4/accounts/{account_id}/storage/kv/namespaces/{namespace_id}"
        self.base = self.ns + "/values/"
        self.h = {"Authorization": f"Bearer {api_token}"}
    def get(self, key):
        r = requests.get(self.base + key, headers=self.h, timeout=30)
        if r.status_code == 404:
            return None
        r.raise_for_status()
        return r.text
    def put(self, key, value, ttl=None):
        # ttl: seconds until Cloudflare drops the key (its minimum is 60).
        params = {"expiration_ttl": max(int(ttl), 60)} if ttl is not None else None
        requests.put(self.base + key, headers=self.h, data=value.encode(), params=params, timeout=30).raise_for_status()
    def delete(self, key):
        r = requests.delete(self.base + key, headers=self.h, timeout=30)
        if r.status_code != 404:   # already gone is fine
            r.raise_for_status()
    def list_keys(self, prefix):
        names, cursor = [], ""
        while True:
            params = {"prefix": prefix, **({"cursor": cursor} if cursor else {})}
            r = requests.get(self.ns + "/keys", headers=self.h, params=params, timeout=30)
            r.raise_for_status()
            body = r.json()
            names += [k["name"] for k in body["result"]]
            cursor = (body.get("result_info") or {}).get("cursor") or ""
            if not cursor:
                return names
