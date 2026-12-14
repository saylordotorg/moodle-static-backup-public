from typing import Protocol

class Store(Protocol):
    def exists(self, key: str) -> bool: ...
    def put(self, key: str, data: bytes, content_type: str) -> None: ...
    def get(self, key: str) -> bytes | None: ...
    def list(self, prefix: str) -> list[str]: ...
    def delete(self, key: str) -> None: ...

class MemoryStore:
    def __init__(self):
        self.objs: dict[str, tuple[bytes, str]] = {}
    def exists(self, key): return key in self.objs
    def put(self, key, data, content_type): self.objs[key] = (data, content_type)
    def get(self, key): return self.objs.get(key, (None, None))[0]
    def list(self, prefix): return sorted(k for k in self.objs if k.startswith(prefix))
    def delete(self, key): self.objs.pop(key, None)

_MISSING_CODES = {"404", "NoSuchKey", "NotFound"}

class R2Store:
    def __init__(self, bucket: str, endpoint: str, access_key: str, secret_key: str):
        import boto3
        self.bucket = bucket
        self.s3 = boto3.client("s3", endpoint_url=endpoint, aws_access_key_id=access_key,
                               aws_secret_access_key=secret_key, region_name="auto")
    def exists(self, key):
        try:
            self.s3.head_object(Bucket=self.bucket, Key=key); return True
        except self.s3.exceptions.ClientError as e:
            if e.response.get("Error", {}).get("Code") in _MISSING_CODES:
                return False
            raise   # access denied, throttling, 5xx: never report "missing" and trigger a refetch/overwrite
    def put(self, key, data, content_type):
        self.s3.put_object(Bucket=self.bucket, Key=key, Body=data, ContentType=content_type)
    def get(self, key):
        try:
            return self.s3.get_object(Bucket=self.bucket, Key=key)["Body"].read()
        except self.s3.exceptions.NoSuchKey:
            return None
    def list(self, prefix):
        keys, token = [], None
        while True:
            kw = {"Bucket": self.bucket, "Prefix": prefix, **({"ContinuationToken": token} if token else {})}
            r = self.s3.list_objects_v2(**kw)
            keys += [o["Key"] for o in r.get("Contents", [])]
            if not r.get("IsTruncated"):
                return keys
            token = r["NextContinuationToken"]
    def delete(self, key):
        self.s3.delete_object(Bucket=self.bucket, Key=key)
