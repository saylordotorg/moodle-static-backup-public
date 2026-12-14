import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { alert } from "../src/alert";

afterEach(() => { vi.restoreAllMocks(); });

const withHook = { ...env, N8N_WEBHOOK_URL: "https://n8n.example/hook" } as typeof env;

describe("alert", () => {
  it("posts the event to the webhook with the Worker as its source", async () => {
    const seen: { url: string; init?: RequestInit }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => { seen.push({ url: String(input), init }); return new Response("ok"); });
    await alert(withHook, { event: "switch", site: "learn" });
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe("https://n8n.example/hook");
    expect(JSON.parse(String(seen[0].init!.body))).toEqual({ source: "moodle-static-backup-worker", event: "switch", site: "learn" });
  });
  // A webhook that never answers must not hold up the minute's work behind it (the DNS step runs after the health tick).
  it("gives up on a webhook that doesn't answer: the post carries a timeout signal", async () => {
    let signal: AbortSignal | undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => { signal = init?.signal ?? undefined; return new Response("ok"); });
    await alert(withHook, { event: "switch" });
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal!.aborted).toBe(false);
  });
  it("a post that is aborted or fails is swallowed", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => { throw new DOMException("timed out", "TimeoutError"); });
    await expect(alert(withHook, { event: "switch" })).resolves.toBeUndefined();
  });
  it("without a webhook nothing is sent", async () => {
    const f = vi.spyOn(globalThis, "fetch");
    await alert({ ...env, N8N_WEBHOOK_URL: undefined } as typeof env, { event: "switch" });
    expect(f).not.toHaveBeenCalled();
  });
});
