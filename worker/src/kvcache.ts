// The per-site settings every request reads (state, override, drill, current, banner, status_note) are kept in this
// isolate's memory for KV_CACHE_MS, so a page view doesn't wait on several KV reads. A change made with the CLI or the
// dashboard therefore takes up to 10 seconds to show (on top of KV's own propagation). The minute health tick reads KV
// directly, never through this cache.
export const KV_CACHE_MS = 10_000;

const cache = new Map<string, { at: number; value: string | null }>();

export async function cachedGet(kv: KVNamespace, key: string, nowMs: number = Date.now()): Promise<string | null> {
  const hit = cache.get(key);
  if (hit && nowMs - hit.at < KV_CACHE_MS) return hit.value;
  const value = await kv.get(key);
  cache.set(key, { at: nowMs, value });
  return value;
}

// Tests only: forget every cached value, as if the window had passed.
export function resetKvCache(): void {
  cache.clear();
}
