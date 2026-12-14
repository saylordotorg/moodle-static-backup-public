import { env, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";

const stubFor = (site: string) => env.COUNTER.get(env.COUNTER.idFromName(site));
const minuteNow = () => Math.floor(Date.now() / 60000);

// isolatedStorage is off (vitest.config.ts), so the counter persists across tests: start each from empty.
beforeEach(async () => {
  await runInDurableObject(stubFor("learn"), async (_i, state) => { await state.storage.deleteAll(); });
});

describe("FailureCounter", () => {
  it("counts failures and sampled successes per minute and reports the previous minute", async () => {
    const stub = stubFor("learn");
    const prev = minuteNow() - 1;
    await runInDurableObject(stub, async (_i, state) => { await state.storage.put(`fail:${prev}`, 7); await state.storage.put(`ok:${prev}`, 2); });
    await stub.fetch("https://counter/fail", { method: "POST" });
    await stub.fetch("https://counter/ok", { method: "POST" });
    const stats = await (await stub.fetch("https://counter/stats")).json() as { fail: number; ok: number };
    expect(stats.fail).toBe(7);
    expect(stats.ok).toBe(2);
    const keys = await runInDurableObject(stub, async (_i, state) => [...(await state.storage.list()).keys()]);
    expect(keys.filter((k) => k.startsWith("fail:")).length).toBeGreaterThanOrEqual(2);   // the seeded minute and the write's
  });
  it("a write deletes the fail and ok counts older than two minutes, and keeps recent ones", async () => {
    const stub = stubFor("learn");
    const m = minuteNow();
    await runInDurableObject(stub, async (_i, state) => {
      for (const age of [3, 4, 500]) { await state.storage.put(`fail:${m - age}`, 1); await state.storage.put(`ok:${m - age}`, 1); }
      await state.storage.put(`fail:${m - 1}`, 5); await state.storage.put(`ok:${m - 1}`, 5);
    });
    await stub.fetch("https://counter/fail", { method: "POST" });
    const keys = await runInDurableObject(stub, async (_i, state) => [...(await state.storage.list()).keys()]);
    for (const age of [3, 4, 500]) {
      expect(keys).not.toContain(`fail:${m - age}`);
      expect(keys).not.toContain(`ok:${m - age}`);
    }
    expect(keys).toContain(`fail:${m - 1}`);
    expect(keys).toContain(`ok:${m - 1}`);
  });
  it("an ok write cleans up too", async () => {
    const stub = stubFor("learn");
    const m = minuteNow();
    await runInDurableObject(stub, async (_i, state) => { await state.storage.put(`fail:${m - 10}`, 1); });
    await stub.fetch("https://counter/ok", { method: "POST" });
    const keys = await runInDurableObject(stub, async (_i, state) => [...(await state.storage.list()).keys()]);
    expect(keys).not.toContain(`fail:${m - 10}`);
  });
});
