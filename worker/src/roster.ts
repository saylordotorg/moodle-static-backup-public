// Roster identifiers, hashed, and the shard lookup the sign-in routes use.
// Never log an email, an NSDC id or a hash from here. A failure is logged by its error type name only (a message can quote
// the shard text).
import { cachedGet } from "./kvcache";
import type { Env, Site } from "./types";

const enc = new TextEncoder();
// ASCII whitespace only, the same set as build/backupsite/roster.py. Not String.prototype.trim(): that strips Unicode
// whitespace too (a no-break space), and Python's strip(" \t\r\n\f\v") does not. A linear scan, not a regex: an
// end-anchored `[ws]+$` retries from every start inside a long run and goes quadratic on attacker-chosen input.
const WS = " \t\r\n\f\v";
function stripWs(value: string): string {
  let start = 0, end = value.length;
  while (start < end && WS.includes(value[start])) start++;
  while (end > start && WS.includes(value[end - 1])) end--;
  return value.slice(start, end);
}
function norm(kind: "email" | "nsdc", value: string): string {
  const v = stripWs(value);
  return kind === "email" ? v.toLowerCase() : v;   // no Unicode normalization, exactly like the Python side
}
// Same rule as Python ident_hash: HMAC-SHA256(key = pepper as UTF-8, msg = `${kind}:${norm(value)}` as UTF-8), lowercase hex.
export async function identHash(pepper: string, kind: "email" | "nsdc", value: string): Promise<string> {
  if (!pepper) throw new Error("ROSTER_PEPPER is not set");   // never hash with an empty key: every hash would be guessable
  const key = await crypto.subtle.importKey("raw", enc.encode(pepper), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(`${kind}:${norm(kind, value)}`)));
  let hex = "";
  for (const b of sig) hex += b.toString(16).padStart(2, "0");
  return hex;
}

// ---- shard lookup (spec 6.1-6.3) ----
// R2 `roster/<site>/<rosterId>/manifest.json` lists every shard by name ("<kind>/<first 3 hex chars of the hash>") with the
// id of the roster that holds its body (an unchanged shard is carried forward from an older roster). KV
// `roster:<site>:current` names the roster in force.
export type LearnEntry = { c: number[] };
export type DegreesEntry = { u: number; f: string; c: number[] };
export type Manifest = Readonly<{ id: string; count: number; shards: Readonly<Record<string, string>>; sha: Readonly<Record<string, string>> }>;
type Cached = { id: string; manifest: Manifest };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
const isId = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const isIds = (v: unknown): v is number[] => Array.isArray(v) && v.every(isId);
// `what` is a fixed phrase and `e` contributes its type name only: never a message, which can quote shard text.
function logFailure(what: string, site: Site, e?: unknown): void {
  if (e === undefined) console.error(`roster ${what} for ${site}`);
  else console.error(`roster ${what} for ${site}:`, e instanceof Error ? e.name : typeof e);
}

// A manifest with no shard table, or a holder that isn't an id, can't be trusted to say which shards exist: null, so a
// caller treats the roster as missing (Degrees then refuses sign-in).
function parseManifest(raw: unknown): Manifest | null {
  if (!isRecord(raw) || !isRecord(raw.shards)) return null;
  const shards: Record<string, string> = {};
  for (const [name, holder] of Object.entries(raw.shards)) {
    if (typeof holder !== "string" || !holder) return null;
    shards[name] = holder;
  }
  const sha: Record<string, string> = {};
  if (isRecord(raw.sha)) for (const [name, v] of Object.entries(raw.sha)) if (typeof v === "string") sha[name] = v;
  // Frozen: the manifest is shared by every request in the isolate through the cache below, so no caller may change it.
  return Object.freeze({
    id: typeof raw.id === "string" ? raw.id : "", count: typeof raw.count === "number" ? raw.count : 0,
    shards: Object.freeze(shards), sha: Object.freeze(sha),
  });
}

// One isolate keeps each roster's manifest for 5 minutes, keyed by site and roster id. As with the urlmap (see urlmap.ts),
// each request that misses does its own read and shares no in-flight promise with another request: a waiting request
// would resume inside the request that started the read, which the Workers runtime doesn't allow for their later R2
// reads. A manifest is small and a miss comes once per 5 minutes per isolate, so the extra reads are cheap. A missing or
// unreadable manifest is not remembered.
const MANIFEST_TTL_MS = 300_000;
const manifests = new Map<string, { at: number; manifest: Manifest }>();

// Tests only: forget every cached manifest.
export function resetRosterCache(): void {
  manifests.clear();
}

// The roster in force, or null when there is no pointer or its manifest is missing or unusable. `nowMs` is for tests.
export async function currentRoster(env: Env, site: Site, nowMs: number = Date.now()): Promise<Cached | null> {
  try {
    const id = await cachedGet(env.STATE, `roster:${site}:current`, nowMs);
    if (!id) return null;
    const k = `${site}/${id}`, hit = manifests.get(k);
    if (hit && nowMs - hit.at < MANIFEST_TTL_MS) return { id, manifest: hit.manifest };
    const obj = await env.BACKUP.get(`roster/${site}/${id}/manifest.json`);
    if (!obj) return null;
    const manifest = parseManifest(await obj.json());
    if (!manifest) return null;
    for (const [key, v] of manifests) if (nowMs - v.at >= MANIFEST_TTL_MS) manifests.delete(key);   // older rosters' entries
    manifests.set(k, { at: nowMs, manifest });
    return { id, manifest };
  } catch (e) {
    logFailure("manifest read failed", site, e);
    return null;
  }
}

// Whether a roster is in force for the site: the pointer is set and its manifest is readable. A fact about the site, not
// about any one identity (a single unreadable shard doesn't change it).
export async function rosterInForce(env: Env, site: Site): Promise<boolean> {
  return (await currentRoster(env, site)) !== null;
}

export type LookupResult = { rosterId: string; hash: string; learn?: LearnEntry; degrees?: DegreesEntry[] };

// Each entry is copied field by field, so nothing else in a shard (a stray column) reaches a caller.
function learnEntry(v: unknown): LearnEntry {
  return isRecord(v) && isIds(v.c) ? { c: [...v.c] } : { c: [] };
}
function degreesEntries(v: unknown): DegreesEntry[] {
  const out: DegreesEntry[] = [];
  if (!Array.isArray(v)) return out;
  for (const a of v)
    if (isRecord(a) && isId(a.u) && typeof a.f === "string" && isIds(a.c)) out.push({ u: a.u, f: a.f, c: [...a.c] });
  return out;
}

// Looks `value` up in the roster in force. "no-roster" means the answer can't be given (no roster published, ROSTER_PEPPER
// unset, or a shard the manifest lists is missing or unreadable); a caller must not let a Degrees student in on it. A
// person who simply isn't on the roster gets an empty entry (`learn: {c: []}` on Learn, `degrees: []` on Degrees).
export async function lookup(env: Env, site: Site, kind: "email" | "nsdc", value: string): Promise<LookupResult | "no-roster"> {
  if (!env.ROSTER_PEPPER) {
    console.error("roster lookup: ROSTER_PEPPER is not set");   // a fixed phrase: nothing about the request
    return "no-roster";
  }
  let hash: string;
  try {
    hash = await identHash(env.ROSTER_PEPPER, kind, value);
  } catch (e) {
    logFailure("lookup failed", site, e);
    return "no-roster";
  }
  return lookupHash(env, site, kind, hash);
}

const HASH_RE = /^[0-9a-f]{64}$/;
// The same lookup by an identifier hash already computed (the sign-in pick step carries the hash, not the address).
// Anything that isn't a lowercase hex SHA-256 is "no-roster": it never reaches an R2 key.
export async function lookupHash(env: Env, site: Site, kind: "email" | "nsdc", hash: string): Promise<LookupResult | "no-roster"> {
  try {
    if (!HASH_RE.test(hash)) return "no-roster";
    const cur = await currentRoster(env, site);
    if (!cur) return "no-roster";
    const miss: LookupResult = { rosterId: cur.id, hash, ...(site === "learn" ? { learn: { c: [] } } : { degrees: [] }) };
    const name = `${kind}/${hash.slice(0, 3)}`;
    if (!Object.hasOwn(cur.manifest.shards, name)) return miss;   // no entry has this prefix
    const obj = await env.BACKUP.get(`roster/${site}/${cur.manifest.shards[name]}/${name}.json`);
    if (!obj) { logFailure("shard listed in the manifest is missing", site); return "no-roster"; }
    const shard: unknown = await obj.json();
    if (!isRecord(shard)) { logFailure("shard is not an object", site); return "no-roster"; }
    const entry = Object.hasOwn(shard, hash) ? shard[hash] : undefined;
    return site === "learn" ? { ...miss, learn: learnEntry(entry) } : { ...miss, degrees: degreesEntries(entry) };
  } catch (e) {
    logFailure("lookup failed", site, e);
    return "no-roster";
  }
}
