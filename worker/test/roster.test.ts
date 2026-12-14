import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetKvCache } from "../src/kvcache";
import { currentRoster, identHash, lookup, lookupHash, resetRosterCache } from "../src/roster";
import type { Site } from "../src/types";
import vectors from "./fixtures/hash-vectors.json";

describe("identHash", () => {
  it("identHash matches hash-vectors.json", async () => {
    expect(vectors.vectors.length).toBeGreaterThan(0);
    for (const v of vectors.vectors) {
      expect(await identHash(vectors.pepper, v.kind as "email" | "nsdc", v.value), `${v.kind} ${JSON.stringify(v.value)}`).toBe(v.hex);
    }
  });

  it("matches Python on Unicode edge cases (expected values computed with build/backupsite/roster.py ident_hash)", async () => {
    const p = "test-pepper";
    // A no-break space is not ASCII whitespace: it must survive, on both ends, for email and NSDC.
    expect(await identHash(p, "email", " Ana@Gmail.com ")).toBe("ed7cce9210f957cb32b52c65c39c6918256efdd2a53ca86242a7cf7d83984618");
    expect(await identHash(p, "nsdc", " AbC-12345")).toBe("d65c78e1f630c37b4433f3ae09ba98806546b131582bb8c3cfb559eb57e7720a");
    // Lowercasing follows the full Unicode rules in both languages (Kelvin sign, dotted capital I, final sigma).
    expect(await identHash(p, "email", "Kelvin@x.org")).toBe("39e754dd18e7d99d95b12f0f2b35a8e48b7afa45ff5cd8612f8ef3313cdf7e16");
    expect(await identHash(p, "email", "İstanbul@x.org")).toBe("ad1657c853031789315a42db4b22282744b4894f755bcd1dccd7a53d47b4c7b0");
    expect(await identHash(p, "email", "ΟΔΟΣ@x.org")).toBe("4ea4fa4e8b7759a0b85086c61a90532e300111a6ea47e0239687567458db18be");
  });

  it("NSDC ids keep their case; email and nsdc hashes of the same text differ", async () => {
    const p = "test-pepper";
    expect(await identHash(p, "nsdc", "AbC-12345")).not.toBe(await identHash(p, "nsdc", "abc-12345"));
    expect(await identHash(p, "nsdc", "abc-12345")).not.toBe(await identHash(p, "email", "abc-12345"));
  });

  it("whitespace runs hash in linear time (200k characters, either end and the middle)", async () => {
    const p = "test-pepper";
    const run = " \t\r\n\f\v".repeat(40_000);   // 240,000 characters
    const hmac = async (msg: string) => {
      const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(p), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
      return [...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(msg)))].map((b) => b.toString(16).padStart(2, "0")).join("");
    };
    const t0 = Date.now();
    // interior run: nothing to strip, so the value hashes as it is (this shape took seconds with the old regex)
    expect(await identHash(p, "nsdc", "a" + run + "x")).toBe(await hmac("nsdc:a" + run + "x"));
    // runs on both ends are stripped
    expect(await identHash(p, "nsdc", run + "a" + run)).toBe(await identHash(p, "nsdc", "a"));
    expect(await identHash(p, "email", run + "A@B.org" + run)).toBe(await identHash(p, "email", "a@b.org"));
    // all whitespace: empty after stripping
    expect(await identHash(p, "nsdc", run)).toBe(await hmac("nsdc:"));
    expect(Date.now() - t0).toBeLessThan(2000);
  }, 5000);

  it("an empty or missing pepper throws a clear error", async () => {
    await expect(identHash("", "email", "a@b.org")).rejects.toThrow("ROSTER_PEPPER is not set");
    await expect(identHash(undefined as unknown as string, "nsdc", "x")).rejects.toThrow("ROSTER_PEPPER is not set");
  });
});

// ---- lookup: seed KV and R2 directly, with shards built from the vector pepper ----
const PEPPER = vectors.pepper;
const ID = "20261028T060000Z", OLD = "20261027T060000Z";
type Kind = "email" | "nsdc";
const shardName = async (kind: Kind, value: string) => `${kind}/${(await identHash(PEPPER, kind, value)).slice(0, 3)}`;
const hashOf = (kind: Kind, value: string) => identHash(PEPPER, kind, value);

// Writes a roster: `shards` maps a shard name to [holder roster id, shard body]. The manifest lists every shard with its
// holder, and each body goes to R2 under its holder's id. `current` flips the KV pointer, as the build does last.
async function seed(site: Site, id: string, shards: Record<string, [string, unknown]>, opts: { current?: boolean; manifest?: unknown } = {}) {
  for (const [name, [holder, body]] of Object.entries(shards))
    await env.BACKUP.put(`roster/${site}/${holder}/${name}.json`, typeof body === "string" ? body : JSON.stringify(body));
  const manifest = opts.manifest ?? { id, count: 1, shards: Object.fromEntries(Object.entries(shards).map(([n, [h]]) => [n, h])), sha: {} };
  await env.BACKUP.put(`roster/${site}/${id}/manifest.json`, typeof manifest === "string" ? manifest : JSON.stringify(manifest));
  if (opts.current !== false) await env.STATE.put(`roster:${site}:current`, id);
}

async function wipe() {
  resetKvCache();
  resetRosterCache();
  for (const site of ["learn", "degrees"]) await env.STATE.delete(`roster:${site}:current`);
  const listed = await env.BACKUP.list({ prefix: "roster/" });
  for (const o of listed.objects) await env.BACKUP.delete(o.key);
}
beforeEach(wipe);
afterEach(() => { vi.restoreAllMocks(); });

const withPepper = (pepper: string | undefined) => ({ ...env, ROSTER_PEPPER: pepper });

describe("lookup", () => {
  it("learn hit returns course ids", async () => {
    const h = await hashOf("email", "ana@gmail.com");
    await seed("learn", ID, { [await shardName("email", "ana@gmail.com")]: [ID, { [h]: { c: [101, 205, 300] } }] });
    // plain env: the test pool binds ROSTER_PEPPER to the vector pepper
    expect(await lookup(env, "learn", "email", "ana@gmail.com")).toEqual({ rosterId: ID, hash: h, learn: { c: [101, 205, 300] } });
  });

  it("an address pasted with capitals and spaces finds the same entry as the stored lowercase one", async () => {
    const h = await hashOf("email", "ana@gmail.com");
    await seed("learn", ID, { [await shardName("email", "ana@gmail.com")]: [ID, { [h]: { c: [7] } }] });
    const r = await lookup(withPepper(PEPPER), "learn", "email", " Ana@Gmail.com ");
    expect(r).toEqual({ rosterId: ID, hash: h, learn: { c: [7] } });
  });

  it("a learn NSDC id is looked up in the nsdc shards and keeps its case", async () => {
    const h = await hashOf("nsdc", "AbC-12345");
    await seed("learn", ID, { [await shardName("nsdc", "AbC-12345")]: [ID, { [h]: { c: [9] } }] });
    expect(await lookup(withPepper(PEPPER), "learn", "nsdc", " AbC-12345 ")).toEqual({ rosterId: ID, hash: h, learn: { c: [9] } });
    const lower = await lookup(withPepper(PEPPER), "learn", "nsdc", "abc-12345");
    expect(lower).toMatchObject({ learn: { c: [] } });
  });

  it("learn miss returns empty courses (hash absent from an existing shard, and shard absent from the manifest)", async () => {
    const name = await shardName("email", "ana@gmail.com");
    const other = "f46" + "0".repeat(61);   // same shard, different identifier
    await seed("learn", ID, { [name]: [ID, { [other]: { c: [1] } }] });
    const inShard = await lookup(withPepper(PEPPER), "learn", "email", "ana@gmail.com");
    expect(inShard).toEqual({ rosterId: ID, hash: await hashOf("email", "ana@gmail.com"), learn: { c: [] } });
    // a shard name the manifest doesn't list: no entry has that prefix, so a miss, not no-roster
    const none = await lookup(withPepper(PEPPER), "learn", "email", "nobody@example.org");
    expect(none).toEqual({ rosterId: ID, hash: await hashOf("email", "nobody@example.org"), learn: { c: [] } });
    expect(none).not.toHaveProperty("degrees");
  });

  it("degrees hit returns accounts", async () => {
    const h = await hashOf("email", "sam@example.org");
    const accounts = [{ u: 12, f: "Sam", c: [3, 4] }, { u: 90, f: "Samuel", c: [4] }];
    await seed("degrees", ID, { [await shardName("email", "sam@example.org")]: [ID, { [h]: accounts }] });
    expect(await lookup(withPepper(PEPPER), "degrees", "email", "Sam@Example.org")).toEqual({ rosterId: ID, hash: h, degrees: accounts });
  });

  it("degrees miss returns an empty account list", async () => {
    const h = await hashOf("email", "sam@example.org");
    await seed("degrees", ID, { [await shardName("email", "sam@example.org")]: [ID, { ["f" + h.slice(1)]: [{ u: 1, f: "X", c: [1] }] }] });
    const r = await lookup(withPepper(PEPPER), "degrees", "email", "sam@example.org");
    expect(r).toEqual({ rosterId: ID, hash: h, degrees: [] });
    expect(r).not.toHaveProperty("learn");
    // no shard for this prefix at all
    expect(await lookup(withPepper(PEPPER), "degrees", "email", "stranger@example.org")).toMatchObject({ degrees: [] });
  });

  it("carried-forward shard is read from the older roster id", async () => {
    const h = await hashOf("email", "ana@gmail.com");
    // The new manifest (ID) lists the shard under OLD; the body exists only under OLD.
    await seed("learn", ID, { [await shardName("email", "ana@gmail.com")]: [OLD, { [h]: { c: [55] } }] });
    expect(await env.BACKUP.head(`roster/learn/${ID}/${await shardName("email", "ana@gmail.com")}.json`)).toBeNull();
    expect(await lookup(withPepper(PEPPER), "learn", "email", "ana@gmail.com")).toEqual({ rosterId: ID, hash: h, learn: { c: [55] } });
  });

  it("no pointer returns no-roster", async () => {
    expect(await lookup(withPepper(PEPPER), "learn", "email", "ana@gmail.com")).toBe("no-roster");
    expect(await lookup(withPepper(PEPPER), "degrees", "email", "ana@gmail.com")).toBe("no-roster");
  });

  it("missing manifest returns no-roster", async () => {
    await env.STATE.put("roster:learn:current", ID);   // pointer set, nothing in R2
    expect(await lookup(withPepper(PEPPER), "learn", "email", "ana@gmail.com")).toBe("no-roster");
  });

  it("the roster of one site is never read for the other", async () => {
    const h = await hashOf("email", "ana@gmail.com");
    await seed("learn", ID, { [await shardName("email", "ana@gmail.com")]: [ID, { [h]: { c: [1] } }] });
    expect(await lookup(withPepper(PEPPER), "degrees", "email", "ana@gmail.com")).toBe("no-roster");
  });

  it("an unset or empty ROSTER_PEPPER is no-roster and never throws", async () => {
    const h = await hashOf("email", "ana@gmail.com");
    await seed("degrees", ID, { [await shardName("email", "ana@gmail.com")]: [ID, { [h]: [{ u: 1, f: "A", c: [1] }] }] });
    expect(await lookup(withPepper(undefined), "degrees", "email", "ana@gmail.com")).toBe("no-roster");
    expect(await lookup(withPepper(""), "degrees", "email", "ana@gmail.com")).toBe("no-roster");
  });

  it("an unset ROSTER_PEPPER logs the fixed phrase and nothing else", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await seed("learn", ID, {});
    expect(await lookup(withPepper(undefined), "learn", "email", "ana@gmail.com")).toBe("no-roster");
    expect(err.mock.calls).toEqual([["roster lookup: ROSTER_PEPPER is not set"]]);
  });

  it("lookupHash finds an entry by its hash, and refuses anything that isn't a hash", async () => {
    const h = await hashOf("email", "sam@example.org");
    const accounts = [{ u: 12, f: "Sam", c: [3, 4] }];
    await seed("degrees", ID, { [await shardName("email", "sam@example.org")]: [ID, { [h]: accounts }] });
    expect(await lookupHash(env, "degrees", "email", h)).toEqual({ rosterId: ID, hash: h, degrees: accounts });
    expect(await lookupHash(env, "degrees", "email", "../../x")).toBe("no-roster");
    expect(await lookupHash(env, "degrees", "email", h.toUpperCase())).toBe("no-roster");
  });

  it("a shard the manifest lists but R2 lacks is no-roster, logged by type name only", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const name = await shardName("email", "sam@example.org");
    await seed("degrees", ID, { [name]: [ID, {}] });
    await env.BACKUP.delete(`roster/degrees/${ID}/${name}.json`);
    expect(await lookup(withPepper(PEPPER), "degrees", "email", "sam@example.org")).toBe("no-roster");
    expect(err).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify([...err.mock.calls, ...warn.mock.calls]);
    expect(logged).toContain("missing");
    expect(logged).not.toContain("sam@example.org");
    expect(logged).not.toContain(await hashOf("email", "sam@example.org"));
  });

  it("a malformed shard is no-roster, and the log carries the error type name, not its message", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const h = await hashOf("email", "sam@example.org");
    await seed("degrees", ID, { [await shardName("email", "sam@example.org")]: [ID, `{"${h}": [{"u": 1, "f": "Sam" SECRET-TOKEN`] });
    expect(await lookup(withPepper(PEPPER), "degrees", "email", "sam@example.org")).toBe("no-roster");
    const logged = JSON.stringify(err.mock.calls);
    expect(logged).toContain("SyntaxError");
    expect(logged).not.toContain("SECRET-TOKEN");
    expect(logged).not.toContain(h);
    expect(logged).not.toContain("sam@example.org");
  });

  it("a shard whose top level isn't an object is no-roster", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (const body of ["[]", "null", "7", "\"text\""]) {
      await wipe();
      await seed("degrees", ID, { [await shardName("email", "sam@example.org")]: [ID, body] });
      expect(await lookup(withPepper(PEPPER), "degrees", "email", "sam@example.org"), body).toBe("no-roster");
    }
  });

  it("malformed degrees entries are dropped, valid ones kept, extra fields not passed on", async () => {
    const h = await hashOf("email", "sam@example.org");
    const good = { u: 12, f: "Sam", c: [3, 4] };
    const bad: unknown[] = [
      { u: "12", f: "Sam", c: [3] }, { u: 0, f: "Sam", c: [3] }, { u: -4, f: "Sam", c: [3] }, { u: 1.5, f: "Sam", c: [3] },
      { u: 2 ** 53, f: "Sam", c: [3] }, { u: 5, f: 7, c: [3] }, { u: 5, c: [3] }, { u: 5, f: "Sam" }, { u: 5, f: "Sam", c: "3" },
      { u: 5, f: "Sam", c: [3, "4"] }, { u: 5, f: "Sam", c: [3, 0] }, { u: 5, f: "Sam", c: [3, -1] }, { u: 5, f: "Sam", c: [2.5] },
      { u: 5, f: "Sam", c: [2 ** 53] }, { u: 5, f: "Sam", c: [null] }, null, 7, "x", [], [{ u: 5, f: "Sam", c: [3] }],
    ];
    const withExtra = { u: 77, f: "Pat", c: [8], password: "hunter2", email: "pat@example.org" };
    await seed("degrees", ID, { [await shardName("email", "sam@example.org")]: [ID, { [h]: [...bad.slice(0, 10), good, ...bad.slice(10), withExtra] }] });
    const r = await lookup(withPepper(PEPPER), "degrees", "email", "sam@example.org");
    expect(r).toEqual({ rosterId: ID, hash: h, degrees: [good, { u: 77, f: "Pat", c: [8] }] });
  });

  it("a degrees hash whose value isn't a list is a miss; a learn entry without a valid course array is a miss", async () => {
    const h = await hashOf("email", "sam@example.org");
    for (const entry of [{ u: 1, f: "A", c: [1] }, "x", 5, null]) {
      await wipe();
      await seed("degrees", ID, { [await shardName("email", "sam@example.org")]: [ID, { [h]: entry }] });
      expect(await lookup(withPepper(PEPPER), "degrees", "email", "sam@example.org"), JSON.stringify(entry)).toMatchObject({ degrees: [] });
    }
    for (const entry of [{ c: "1" }, { c: [1, "2"] }, { c: [0] }, { c: [1.5] }, { c: [2 ** 53] }, {}, [], [1], "x", null, 5]) {
      await wipe();
      await seed("learn", ID, { [await shardName("email", "sam@example.org")]: [ID, { [h]: entry }] });
      expect(await lookup(withPepper(PEPPER), "learn", "email", "sam@example.org"), JSON.stringify(entry)).toEqual({ rosterId: ID, hash: h, learn: { c: [] } });
    }
  });

  it("concurrent lookups with a cold cache all resolve", async () => {
    const h = await hashOf("email", "ana@gmail.com");
    await seed("learn", ID, { [await shardName("email", "ana@gmail.com")]: [ID, { [h]: { c: [1, 2] } }] });
    const all = await Promise.all(Array.from({ length: 8 }, () => lookup(withPepper(PEPPER), "learn", "email", "ana@gmail.com")));
    for (const r of all) expect(r).toEqual({ rosterId: ID, hash: h, learn: { c: [1, 2] } });
  });
});

describe("currentRoster", () => {
  it("returns the pointer's id and the manifest", async () => {
    await seed("learn", ID, { "email/abc": [OLD, {}], "nsdc/def": [ID, {}] });
    const cur = await currentRoster(env, "learn");
    expect(cur).toEqual({ id: ID, manifest: { id: ID, count: 1, shards: { "email/abc": OLD, "nsdc/def": ID }, sha: {} } });
  });

  it("the cached manifest is frozen, so a caller can't change what the next request sees", async () => {
    await seed("learn", ID, { "email/abc": [ID, {}] });
    const cur = await currentRoster(env, "learn", 4_000_000);
    expect(Object.isFrozen(cur!.manifest)).toBe(true);
    expect(Object.isFrozen(cur!.manifest.shards)).toBe(true);
    expect(Object.isFrozen(cur!.manifest.sha)).toBe(true);
    expect(() => { (cur!.manifest.shards as Record<string, string>)["email/zzz"] = ID; }).toThrow(TypeError);
    expect((await currentRoster(env, "learn", 4_000_001))!.manifest.shards).toEqual({ "email/abc": ID });
  });

  it("is null with no pointer, and null when the manifest is missing", async () => {
    expect(await currentRoster(env, "learn")).toBeNull();
    await env.STATE.put("roster:learn:current", ID);
    resetKvCache();
    expect(await currentRoster(env, "learn")).toBeNull();
  });

  it("is null for a manifest that isn't JSON or has no shard table, logging the type name only", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const manifest of ["{not json SECRET-TOKEN", "[]", "null", JSON.stringify({ id: ID, count: 1 }), JSON.stringify({ id: ID, shards: { "email/abc": 5 } }),
        JSON.stringify({ id: ID, shards: [] })]) {
      await wipe();
      await seed("learn", ID, {}, { manifest });
      expect(await currentRoster(env, "learn"), manifest).toBeNull();
    }
    expect(JSON.stringify(err.mock.calls)).not.toContain("SECRET-TOKEN");
  });

  it("keeps the pointer in KV's 10-second cache and the manifest for 5 minutes, keyed by site and roster id", async () => {
    const T = 1_000_000;
    await seed("learn", ID, { "email/abc": [ID, {}] });
    const first = await currentRoster(env, "learn", T);
    expect(first?.manifest.shards).toEqual({ "email/abc": ID });
    // Rewrite the manifest under the same id: the cached one is still served until 5 minutes have passed.
    await env.BACKUP.put(`roster/learn/${ID}/manifest.json`, JSON.stringify({ id: ID, count: 2, shards: { "email/xyz": ID }, sha: {} }));
    expect((await currentRoster(env, "learn", T + 299_999))?.manifest.shards).toEqual({ "email/abc": ID });
    expect((await currentRoster(env, "learn", T + 300_000))?.manifest.shards).toEqual({ "email/xyz": ID });
    // Another site with the same roster id has its own entry.
    await seed("degrees", ID, { "email/qrs": [ID, {}] });
    expect((await currentRoster(env, "degrees", T + 300_001))?.manifest.shards).toEqual({ "email/qrs": ID });
  });

  it("a new roster id is picked up as soon as the pointer cache lets go", async () => {
    const T = 2_000_000;
    await seed("learn", OLD, { "email/abc": [OLD, {}] });
    expect((await currentRoster(env, "learn", T))?.id).toBe(OLD);
    await seed("learn", ID, { "email/abc": [ID, {}] });
    expect((await currentRoster(env, "learn", T + 9_999))?.id).toBe(OLD);
    expect((await currentRoster(env, "learn", T + 10_000))?.id).toBe(ID);
  });

  it("a missing manifest is not remembered: it is found once the build has written it", async () => {
    await env.STATE.put("roster:learn:current", ID);
    expect(await currentRoster(env, "learn", 3_000_000)).toBeNull();
    await seed("learn", ID, { "email/abc": [ID, {}] });
    expect((await currentRoster(env, "learn", 3_000_001))?.id).toBe(ID);
  });
});
