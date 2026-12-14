// AuthGuard: the Durable Object behind sign-in rate limits, emailed codes and replay checks. One object per name
// (idFromName), reached with guardCall(). Names in use: rl:<site>:<idhash> and ip:<site>:<ip> (limits), code:<site>:<emailhash>
// (codes), send:<site> (the global send cap), nsdc:<sha256 of payload> (replay). Never log codes, request bodies, emails
// or identifier hashes: exceptions are logged by type name only.
//
// Concurrency: a Durable Object runs one event at a time while it reads and writes storage (input gates), and every
// read-modify-write below is one synchronous SQL transaction with no await inside it, so concurrent requests cannot
// interleave. The only awaits are before it (parsing the body, hashing a code) and after it (arming the cleanup alarm).
//
// Time: `now` is the object's clock. Production never replaces it; tests replace it through runInDurableObject, so no
// request header or field can move the clock.
//
// Storage stays bounded: expired rows are deleted on every access, a limit's row is overwritten when its window rolls
// over, and an alarm armed on the first write after wake-up deletes whatever has expired and finally deallocates the
// whole object once nothing is left.
import { timingSafeEqual } from "./bypass";
import type { Env } from "./types";

const CODE_TTL = 600;            // seconds a code is valid
const MAX_TRIES = 5;             // wrong tries before the code is locked
const MAX_LIMITS = 8;            // limits in one /hit
const MAX_NAME = 64;             // characters in a limit name
const MAX_COUNT = 1_000_000_000;
const MAX_WINDOW = 366 * 86400;
const MAX_DISTINCT = 10_000;     // keeps the distinct table small
const MAX_VALUE = 256;           // characters in a /distinct value
const MAX_CODE_INPUT = 64;       // a longer "code" can't be right; it is counted as a wrong try without being hashed
const UINT32 = 4_294_967_296;
const REJECT_FROM = UINT32 - (UINT32 % 1_000_000);   // 4,294,000,000: values at or past it are redrawn so every 6-digit code is equally likely

interface Limit { name: string; max: number; window: number }

const bad = () => new Response(null, { status: 400 });
const isInt = (v: unknown, min: number, max: number): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;
const isStr = (v: unknown, max: number): v is string => typeof v === "string" && v.length > 0 && v.length <= max;

async function sha256Hex(s: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  return Array.from(d, (b) => b.toString(16).padStart(2, "0")).join("");
}

// Six digits, uniform: draw 32 bits and redraw anything in the short tail that would make low codes more likely.
function randomCode(): string {
  const buf = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(buf);
    if (buf[0] < REJECT_FROM) return String(buf[0] % 1_000_000).padStart(6, "0");
  }
}

function parseLimits(v: unknown): Limit[] | null {
  if (!Array.isArray(v) || v.length < 1 || v.length > MAX_LIMITS) return null;
  const out: Limit[] = [];
  for (const l of v) {
    if (typeof l !== "object" || l === null) return null;
    const { name, max, window } = l as Record<string, unknown>;
    if (!isStr(name, MAX_NAME) || !isInt(max, 0, MAX_COUNT) || !isInt(window, 1, MAX_WINDOW)) return null;
    out.push({ name, max, window });
  }
  return out;
}

export class AuthGuard implements DurableObject {
  now: () => number = () => Math.floor(Date.now() / 1000);
  private armed = false;   // an alarm is known to be set (reset on every wake-up and when the alarm fires)

  constructor(private state: DurableObjectState, _env?: Env) {}

  private get sql(): SqlStorage { return this.state.storage.sql; }

  // Idempotent and cheap, run on every entry: the tables are also gone after the alarm deallocates an idle object.
  private ensure(): void {
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS win (name TEXT NOT NULL, len INTEGER NOT NULL, start INTEGER NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (name, len));
       CREATE TABLE IF NOT EXISTS code (id INTEGER PRIMARY KEY CHECK (id = 1), hash TEXT NOT NULL, exp INTEGER NOT NULL, tries INTEGER NOT NULL);
       CREATE TABLE IF NOT EXISTS once (id INTEGER PRIMARY KEY CHECK (id = 1), exp INTEGER NOT NULL);
       CREATE TABLE IF NOT EXISTS dist (w INTEGER NOT NULL, start INTEGER NOT NULL, v TEXT NOT NULL, PRIMARY KEY (w, start, v));`);
  }

  private prune(now: number): void {
    this.sql.exec("DELETE FROM win WHERE start + len <= ?", now);
    this.sql.exec("DELETE FROM code WHERE exp <= ?", now);
    this.sql.exec("DELETE FROM once WHERE exp <= ?", now);
    this.sql.exec("DELETE FROM dist WHERE start + w <= ?", now);
  }

  // When the last entry in the object expires, or null when nothing is stored.
  private lastExpiry(): number | null {
    const r = this.sql.exec<{ e: number | null }>(
      `SELECT MAX(e) AS e FROM (SELECT MAX(start + len) AS e FROM win UNION ALL SELECT MAX(exp) FROM code
       UNION ALL SELECT MAX(exp) FROM once UNION ALL SELECT MAX(start + w) FROM dist)`).toArray()[0];
    return r?.e ?? null;
  }

  // Alarm times are real time (Date.now), set from how long the entries still have to live by this object's clock, so a
  // test clock far from real time can't make an alarm fire at once or never.
  private async setAlarmFor(last: number, now: number): Promise<void> {
    await this.state.storage.setAlarm(Date.now() + Math.max(1, last - now + 1) * 1000);
    this.armed = true;
  }

  private async arm(): Promise<void> {
    if (this.armed) return;
    try {
      const last = this.lastExpiry();
      if (last !== null && (await this.state.storage.getAlarm()) === null) await this.setAlarmFor(last, this.now());
      else if (last !== null) this.armed = true;
    } catch (e) {
      // The write has already happened; a missed alarm only delays cleanup until the next write on this object.
      console.error("auth guard arm failed:", e instanceof Error ? e.name : typeof e);
    }
  }

  async alarm(): Promise<void> {
    this.armed = false;
    this.ensure();
    const now = this.now();
    this.prune(now);
    const last = this.lastExpiry();
    // The check and the call that follows run in one tick, so no request can add a row in between.
    if (last === null) await this.state.storage.deleteAll();
    else await this.setAlarmFor(last, now);
  }

  async fetch(req: Request): Promise<Response> {
    if (req.method !== "POST") return bad();
    const op = new URL(req.url).pathname.slice(1);
    let body: unknown;
    try { body = await req.json(); } catch { return bad(); }
    if (typeof body !== "object" || body === null || Array.isArray(body)) return bad();
    const b = body as Record<string, unknown>;
    try {
      this.ensure();
      let out: { res: Record<string, unknown>; wrote: boolean } | null;
      switch (op) {
        case "hit": out = this.opHit(b); break;
        case "code/issue": out = await this.opIssue(); break;
        case "code/verify": out = await this.opVerify(b); break;
        case "once": out = this.opOnce(b); break;
        case "distinct": out = this.opDistinct(b); break;
        default: out = null;
      }
      if (out === null) return bad();
      if (out.wrote) await this.arm();
      return Response.json(out.res);
    } catch (e) {
      console.error("auth guard failed:", e instanceof Error ? e.name : typeof e);
      return new Response(null, { status: 500 });
    }
  }

  // Fixed windows. Every limit is read first and nothing is counted unless all of them allow the hit.
  private opHit(b: Record<string, unknown>) {
    const limits = parseLimits(b.limits);
    if (!limits) return null;
    const now = this.now();
    const ok = this.state.storage.transactionSync(() => {
      this.prune(now);
      const plan = limits.map((l) => {
        const start = Math.floor(now / l.window) * l.window;
        const row = this.sql.exec<{ start: number; n: number }>("SELECT start, n FROM win WHERE name = ? AND len = ?", l.name, l.window).toArray()[0];
        return { l, start, n: row && row.start === start ? row.n : 0 };
      });
      if (plan.some((p) => p.n >= p.l.max)) return false;
      for (const p of plan) {
        this.sql.exec(
          `INSERT INTO win (name, len, start, n) VALUES (?, ?, ?, 1)
           ON CONFLICT (name, len) DO UPDATE SET n = CASE WHEN win.start = excluded.start THEN win.n + 1 ELSE 1 END, start = excluded.start`,
          p.l.name, p.l.window, p.start);
      }
      return true;
    });
    return { res: { ok }, wrote: ok };
  }

  private async opIssue() {
    const code = randomCode();
    const hash = await sha256Hex(code);   // awaited before the transaction: nothing awaits inside it
    const now = this.now();
    this.state.storage.transactionSync(() => {
      this.prune(now);
      this.sql.exec("INSERT OR REPLACE INTO code (id, hash, exp, tries) VALUES (1, ?, ?, 0)", hash, now + CODE_TTL);
    });
    return { res: { code }, wrote: true };
  }

  private async opVerify(b: Record<string, unknown>) {
    if (typeof b.code !== "string") return null;
    // A code that can't be right still costs a try, and is hashed as "" (which never matches a stored 6-digit hash).
    const given = await sha256Hex(b.code.length > MAX_CODE_INPUT ? "" : b.code);
    const now = this.now();
    const ok = this.state.storage.transactionSync(() => {
      this.prune(now);
      const row = this.sql.exec<{ hash: string; tries: number }>("SELECT hash, tries FROM code WHERE id = 1").toArray()[0];
      if (!row || row.tries >= MAX_TRIES) return false;
      if (timingSafeEqual(given, row.hash)) { this.sql.exec("DELETE FROM code WHERE id = 1"); return true; }
      this.sql.exec("UPDATE code SET tries = tries + 1 WHERE id = 1");
      return false;
    });
    return { res: { ok }, wrote: false };   // a code row existed before this call, so an alarm is already armed
  }

  private opOnce(b: Record<string, unknown>) {
    if (!isInt(b.ttl, 1, MAX_WINDOW)) return null;
    const ttl = b.ttl;
    const now = this.now();
    const first = this.state.storage.transactionSync(() => {
      this.prune(now);
      if (this.sql.exec("SELECT 1 FROM once WHERE id = 1").toArray().length) return false;
      this.sql.exec("INSERT INTO once (id, exp) VALUES (1, ?)", now + ttl);
      return true;
    });
    return { res: { first }, wrote: first };
  }

  private opDistinct(b: Record<string, unknown>) {
    const { value, max, window } = b;
    if (!isStr(value, MAX_VALUE) || !isInt(max, 0, MAX_DISTINCT) || !isInt(window, 1, MAX_WINDOW)) return null;
    const now = this.now();
    const start = Math.floor(now / window) * window;
    const ok = this.state.storage.transactionSync(() => {
      this.prune(now);
      if (this.sql.exec("SELECT 1 FROM dist WHERE w = ? AND start = ? AND v = ?", window, start, value).toArray().length) return { ok: true, wrote: false };
      const n = this.sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM dist WHERE w = ? AND start = ?", window, start).one().c;
      if (n >= max) return { ok: false, wrote: false };
      this.sql.exec("INSERT INTO dist (w, start, v) VALUES (?, ?, ?)", window, start, value);
      return { ok: true, wrote: true };
    });
    return { res: { ok: ok.ok }, wrote: ok.wrote };
  }
}

// POST https://guard/<op> to the object named `name`. Throws on any non-2xx answer (the message carries the op and status
// only, never the body) so a caller can't mistake a failed guard for an allowed request.
export async function guardCall<T>(env: Env, name: string, op: string, body: unknown): Promise<T> {
  const stub = env.GUARD.get(env.GUARD.idFromName(name));
  const r = await stub.fetch(`https://guard/${op}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`auth guard ${op} failed: ${r.status}`);
  return (await r.json()) as T;
}
