import requests

class Reporter:
    def __init__(self, webhook_url: str | None, post=requests.post, source: str = "moodle-static-backup-build"):
        self.url, self.post, self.source = webhook_url, post, source
    def send(self, event: str, site: str, **fields) -> None:
        payload = {"source": self.source, "event": event, "site": site, **fields}
        print(f"[report] {event} {site} {fields}")
        if self.url:
            try:
                self.post(self.url, json=payload, timeout=15)
            except Exception as e:
                print(f"[report] webhook failed: {type(e).__name__}")
