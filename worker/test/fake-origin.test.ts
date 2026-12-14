import { beforeEach, describe, expect, it } from "vitest";
import fakeOrigin, { ModeStore } from "../../fake-origin/src/index";
import { probeHealthy } from "../src/health";

// The fake origin is a separate Worker (fake-origin/), deployed by hand for the end-to-end run. It is tested here, in
// the worker's runner, so the repo needs only one node_modules. Its mode lives in one Durable Object. The Durable
// Object namespace and storage below are in-memory stand-ins, so these tests cover the Worker's routing and the
// ModeStore class itself (the real binding and migration are checked with `wrangler deploy --dry-run`).
function fakeState(): DurableObjectState {
  const m = new Map<string, unknown>();
  return { storage: { get: async (k: string) => m.get(k), put: async (k: string, v: unknown) => { m.set(k, v); } } } as unknown as DurableObjectState;
}
// A namespace that records the names it was asked for and builds one ModeStore per name, over `state`.
function fakeNamespace(state: DurableObjectState = fakeState()) {
  const names: string[] = [], instances = new Map<string, ModeStore>();
  const ns = {
    idFromName: (name: string) => { names.push(name); return name; },
    get: (id: string) => {
      if (!instances.has(id)) instances.set(id, new ModeStore(state));
      return { fetch: (req: Request) => instances.get(id)!.fetch(req) };
    },
  } as unknown as DurableObjectNamespace;
  return { ns, names, instances };
}

let t = fakeNamespace();
const env = () => ({ MODE: t.ns });
const get = (path: string) => fakeOrigin.fetch(new Request("https://fake-origin.example.workers.dev" + path), env());
beforeEach(() => { t = fakeNamespace(); });

describe("fake origin", () => {
  it("starts healthy: a 200 login page the probe accepts", async () => {
    const res = await get("/login/index.php");
    const body = await res.text();
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/html");
    expect(body).toContain("fake moodle");
    expect(probeHealthy(res.status, body, 100)).toEqual({ healthy: true, why: "ok" });
  });

  it("down answers 502, which the probe counts as unhealthy", async () => {
    expect(await (await get("/__mode/down")).text()).toBe("mode=down");
    const res = await get("/login/index.php");
    expect(res.status).toBe(502);
    expect(probeHealthy(res.status, await res.text(), 100)).toEqual({ healthy: false, why: "http 502" });
  });

  it("maintenance answers the Moodle maintenance page, which the probe counts as unhealthy", async () => {
    expect(await (await get("/__mode/maintenance")).text()).toBe("mode=maintenance");
    const res = await get("/login/index.php");
    expect(res.status).toBe(503);
    expect(res.headers.get("Content-Type")).toContain("text/html");
    expect(probeHealthy(res.status, await res.text(), 100)).toEqual({ healthy: false, why: "maintenance" });
  });

  it("switches back to ok and answers every path in the current mode", async () => {
    await get("/__mode/down");
    expect((await get("/course/bus101")).status).toBe(502);
    expect(await (await get("/__mode/ok")).text()).toBe("mode=ok");
    expect((await get("/course/bus101")).status).toBe(200);
  });

  it("ignores a mode it doesn't know and leaves the mode alone", async () => {
    await get("/__mode/down");
    const res = await get("/__mode/bogus");
    expect(res.status).toBe(502);   // treated as an ordinary page, so it gets the current (down) answer
    await get("/__mode/ok");
    expect((await get("/__mode/bogus")).status).toBe(200);
  });
});

describe("fake origin: one shared mode", () => {
  it("every request, set or read, goes to the same single Durable Object, named \"mode\"", async () => {
    await get("/__mode/down");
    await get("/login/index.php");
    await get("/__mode/ok");
    await get("/");
    expect(t.names).toEqual(["mode", "mode", "mode", "mode"]);
    expect([...t.instances.keys()]).toEqual(["mode"]);
  });

  it("a mode set by one caller is what a different caller sees (the laptop and the cron probe agree)", async () => {
    // Two separate Worker invocations (as on two isolates or data centers) share only the namespace.
    const laptop = (path: string) => fakeOrigin.fetch(new Request("https://fake.example" + path), { MODE: t.ns });
    const probe = (path: string) => fakeOrigin.fetch(new Request("https://fake.example" + path), { MODE: t.ns });
    await laptop("/__mode/maintenance");
    expect((await probe("/login/index.php")).status).toBe(503);
    await laptop("/__mode/down");
    expect((await probe("/login/index.php")).status).toBe(502);
  });

  it("the mode is stored, so a restarted Durable Object (same storage, new instance) keeps it", async () => {
    const state = fakeState();
    await new ModeStore(state).fetch(new Request("https://x/__mode/down"));
    const restarted = new ModeStore(state);
    expect((await restarted.fetch(new Request("https://x/login/index.php"))).status).toBe(502);
  });

  it("an unreadable stored value is treated as ok", async () => {
    const state = fakeState();
    await state.storage.put("mode", "something-else");
    expect((await new ModeStore(state).fetch(new Request("https://x/"))).status).toBe(200);
  });
});
