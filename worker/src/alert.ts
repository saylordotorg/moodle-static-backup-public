import type { Env } from "./types";

// Posts an event to the n8n webhook when one is configured. A failed or timed-out post is swallowed: an alert problem must never
// stop a health tick. The 5-second limit matters because the DNS step runs right after the tick in the same invocation, so a webhook
// that never answers would otherwise hold the record's change up behind it.
export async function alert(env: Env, event: Record<string, unknown>): Promise<void> {
  if (!env.N8N_WEBHOOK_URL) return;
  await fetch(env.N8N_WEBHOOK_URL, { method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(5000),
    body: JSON.stringify({ source: "moodle-static-backup-worker", ...event }) }).catch(() => undefined);
}
