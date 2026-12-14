import { alert } from "./alert";
import { guardCall } from "./guard";
import { testModeOn } from "./health";
import { SITE_HOST, TEST_DEGREES_HOST, TEST_HOST } from "./sites";
import { effectiveMode, initialState, TEST_OVERRIDE_KEY, testForced } from "./state";
import type { Drill, Env, Override, Site, SiteState } from "./types";

// The DNS switcher (Tom, 2026-11-02, the internal runbook (not in this public copy) 4.13). learn and degrees are DNS-only on a normal day, so students go straight
// to Moodle. While a site's effective mode is failover its record is proxied through Cloudflare instead, so the Worker answers at the
// same address. Every minute, after the health tick, the cron makes the record match: proxied exactly when the effective mode is
// failover (the health check's `mode`, a forced `static-backup on` or `off`, or a drill). It is a reconcile, not an event: a failed
// call is simply tried again on the next tick.
//
// The token (CF_DNS_TOKEN, a Worker secret with DNS Edit on the saylor.org zone) can change any record in the zone, and Cloudflare can't
// limit a token to two records, so the code does the limiting: it only ever touches the one record id pinned for the site, it reads that
// record first and refuses to go on unless the name, type and content are what is pinned, and the only thing it ever sends is the
// `proxied` flag. A record someone changed by hand is reported and left alone. The token is never logged or put in an alert.
//
// What the switcher has set is kept in a Durable Object (dnsstate.ts), not KV: KV is eventually consistent, and a stale read would make
// the switcher take its own change for a hand edit and never put the record back. The KV copy (`<site>:dns`, `<site>:dns_alerted`) is
// only for `static-backup status`, written best effort and never read back here.
//
// The test hostname (failover-test.saylor.org) is a third target, "test" (Tom, 2026-11-05), so the sign-in drill (runbook 5D) and the first
// real switch can be tried with no student on the record. Its wanted state does not come from any site's mode: it is proxied exactly when
// the KV key `test:override` is "on" (`static-backup test on`). Everything else is the same as for a site: its own pinned record, ledger
// (one DnsState object, idFromName("test")), wait before proxying, drift and error alerts (carrying `site: "test"`) and KV copy (`test:dns`).
// Degrees' test hostname (failover-test-degrees.saylor.org) is a fourth, "test-degrees", on the same switch and the same terms. Until its
// record is pinned (none of DNS_TEST_DEGREES_RECORD_* filled in) the cron leaves it out altogether (dnsPinStarted), so the switch being on
// raises no "not ready" alert for a record that doesn't exist yet.
const API = "https://api.cloudflare.com/client/v4";
const ID = /^[0-9a-f]{32}$/i;   // Cloudflare's zone and record ids; also keeps anything but an id out of the URL
const TYPES = ["A", "AAAA", "CNAME"];   // never an MX, TXT or anything else: only an address or an alias is a record this flips
// A problem that goes on (an API outage, a record someone changed) is alerted when it starts and then once an hour, not every minute.
export const DNS_ALERT_REPEAT_SECS = 3600;
// A site is only proxied once the Worker has wanted failover for this long. Edge locations read the switching state through a 10-second
// cache over KV, which can be up to a minute behind, so a record proxied the moment the state changes would send the first students
// to an edge that still believes the site is in normal mode and shows them "Moodle is back" while Moodle is down. Two ticks is longer
// than that lag. Going back to DNS-only is never held: a late edge only shows the copy for a moment longer.
export const DNS_SETTLE_SECS = 90;
// Each isolate checks "traffic reached the Worker with the switcher unset" at most this often per site (route.ts calls it per request).
const STRAY_CHECK_SECS = 300;
// An unfinished change of ours (one whose answer was lost, or that Cloudflare failed with a 5xx, so it may have gone through) counts as
// ours for this long. After that a record in that state is treated like any other: a hand edit.
export const DNS_INTENT_SECS = 300;

// What the switcher manages: each site's record, and the test hostnames'. Local to the DNS code, so `Site` (learn | degrees) stays the
// two real sites everywhere else.
export type DnsTarget = Site | "test" | "test-degrees";
export const TEST_TARGETS = ["test", "test-degrees"] as const;
// The record names are fixed here, never read from a setting (sites.ts SITE_HOST, TEST_HOST and TEST_DEGREES_HOST).
const DNS_NAME: Record<DnsTarget, string> = { ...SITE_HOST, test: TEST_HOST, "test-degrees": TEST_DEGREES_HOST };

// wrangler.toml [vars] holds the pinned record for each target. The name is fixed (DNS_NAME); the id, type and content are filled in
// once from the Cloudflare dashboard (the test record is an AAAA at 100::, a placeholder address that nothing ever reaches).
const VARS = {
  learn: { id: "DNS_LEARN_RECORD_ID", type: "DNS_LEARN_RECORD_TYPE", content: "DNS_LEARN_RECORD_CONTENT" },
  degrees: { id: "DNS_DEGREES_RECORD_ID", type: "DNS_DEGREES_RECORD_TYPE", content: "DNS_DEGREES_RECORD_CONTENT" },
  test: { id: "DNS_TEST_RECORD_ID", type: "DNS_TEST_RECORD_TYPE", content: "DNS_TEST_RECORD_CONTENT" },
  "test-degrees": { id: "DNS_TEST_DEGREES_RECORD_ID", type: "DNS_TEST_DEGREES_RECORD_TYPE", content: "DNS_TEST_DEGREES_RECORD_CONTENT" },
} as const;

export interface DnsPin { zoneId: string; recordId: string; name: string; type: string; content: string }

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
// The committed placeholders all start with FILL_IN, so a fresh deploy has nothing real to act on.
const filled = (v: string) => v !== "" && !v.startsWith("FILL_IN");

// The record pinned for a target, or null while any part of it is missing, still a placeholder or not a real id, type or address.
export function dnsPin(env: Env, site: DnsTarget): DnsPin | null {
  const v = VARS[site];
  const zoneId = str(env.DNS_ZONE_ID), recordId = str(env[v.id]), type = str(env[v.type]).toUpperCase(), content = str(env[v.content]);
  if (!ID.test(zoneId) || !ID.test(recordId) || !TYPES.includes(type) || !filled(content)) return null;
  return { zoneId, recordId, name: DNS_NAME[site], type, content };
}

// Whether any part of the target's own pinned record (id, type or content) has been filled in. A test target with none of it is a
// test hostname not set up yet, which the cron skips silently (index.ts).
export function dnsPinStarted(env: Env, site: DnsTarget): boolean {
  const v = VARS[site];
  return [env[v.id], env[v.type], env[v.content]].some((x) => filled(str(x)));
}

// The names (never the values) of what the switcher still needs before it may touch this site's record: the token, the zone and the
// site's pinned record, and BYPASS_SECRET, because the Worker's health check needs it to see Moodle recover while the record is
// proxied (without it a failover would never end). Empty when it is all there. `withBypass` is false for what is needed just to put a
// record back to DNS-only: the token and the pin, not BYPASS_SECRET (a rotated or deleted one must never leave a record stuck proxied).
export function dnsMissing(env: Env, site: DnsTarget, withBypass = true): string[] {
  const v = VARS[site];
  const out: string[] = [];
  if (!str(env.CF_DNS_TOKEN)) out.push("CF_DNS_TOKEN");
  if (!ID.test(str(env.DNS_ZONE_ID))) out.push("DNS_ZONE_ID");
  if (!ID.test(str(env[v.id]))) out.push(v.id);
  if (!TYPES.includes(str(env[v.type]).toUpperCase())) out.push(v.type);
  if (!filled(str(env[v.content]))) out.push(v.content);
  if (withBypass && !str(env.BYPASS_SECRET)) out.push("BYPASS_SECRET");
  return out;
}

// A fixed line for the cron to log when the switcher is only half set up (some of the token, the zone and the site's record filled in,
// but not all, or one of them wrong), which is almost certainly a mistake. Null when none of it is set up, or all of it is. No values.
export function dnsSetupProblem(env: Env, site: DnsTarget): string | null {
  if (testModeOn(env)) return null;
  const token = str(env.CF_DNS_TOKEN);
  if (token && dnsPin(env, site)) return null;
  const v = VARS[site];
  if (!token && ![env.DNS_ZONE_ID, env[v.id], env[v.type], env[v.content]].some((x) => filled(str(x)))) return null;
  return `DNS switcher for ${site} is only partly set up (CF_DNS_TOKEN, DNS_ZONE_ID and ${v.id}, _TYPE and _CONTENT): it does nothing`;
}

// What went wrong with a Cloudflare call, in a few fixed words that are safe to log and to alert: never a body or a header.
// `definitive` is true when Cloudflare answered that it did not make the change (a 4xx, success:false, or a record that is unchanged),
// and false when it may have (no answer, a 5xx, an answer that can't be read): only then may an unfinished change still be ours.
class DnsError extends Error {
  constructor(readonly why: string, readonly definitive = false) { super(why); this.name = "DnsError"; }
}
// The ledger (the DnsState Durable Object) couldn't be reached or refused the call. The switcher stops without touching the record.
class LedgerError extends Error {
  constructor() { super("dns ledger unavailable"); this.name = "LedgerError"; }
}
interface DnsRecord { type?: unknown; name?: unknown; content?: unknown; proxied?: unknown }

// GET or PATCH the pinned record. Only the record's own url, and a PATCH body that is whatever the caller built (always `{ proxied }`).
async function call(token: string, method: "GET" | "PATCH", pin: DnsPin, body?: { proxied: boolean }): Promise<DnsRecord> {
  let res: Response;
  try {
    res = await fetch(`${API}/zones/${pin.zoneId}/dns_records/${pin.recordId}`, {
      method, signal: AbortSignal.timeout(10_000),
      headers: body ? { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } : { Authorization: `Bearer ${token}` },
      body: body ? JSON.stringify(body) : undefined });
  } catch { throw new DnsError("network"); }
  if (!res.ok) { void res.body?.cancel().catch(() => undefined); throw new DnsError(`http ${res.status}`, res.status < 500); }
  let json: { success?: unknown; result?: unknown } | null;
  try { json = (await res.json()) as typeof json; } catch { throw new DnsError("bad answer"); }
  if (json && json.success === false) throw new DnsError("bad answer", true);
  if (!json || json.success !== true || typeof json.result !== "object" || json.result === null) throw new DnsError("bad answer");
  return json.result as DnsRecord;
}

// Reading the record is safe to repeat, so a dropped request (a network error, a 5xx, an unreadable answer) is tried again a moment later,
// up to DNS_READ_ATTEMPTS times in all (about 3 s worst case, well inside the minute). A 4xx (bad token, rate limit) is never retried.
// A change (PATCH) is never retried here: the next minute's tick does it, with the intent already in the ledger.
const DNS_READ_ATTEMPTS = 3;
const DNS_READ_BACKOFF_MS = [200, 500];
async function readRecord(token: string, pin: DnsPin): Promise<DnsRecord> {
  for (let i = 1; ; i++) {
    try { return await call(token, "GET", pin); }
    catch (e) {
      if (!(e instanceof DnsError) || e.definitive || i >= DNS_READ_ATTEMPTS) throw e;
      console.error(`dns read retry for ${pin.recordId} (attempt ${i} of ${DNS_READ_ATTEMPTS}): ${e.why}`);
      await new Promise((r) => setTimeout(r, DNS_READ_BACKOFF_MS[i - 1]));
    }
  }
}
// A read that keeps failing for a reason that may pass (see below) alerts only after this many cron minutes in a row, when nothing is
// waiting on the record. If a switch IS waiting, or the reason is a 4xx, the first failure alerts as before. The count is kept in KV
// (display and counting only; it expires on its own), and cleared by the first minute the read works.
export const DNS_ERROR_ALERT_AFTER = 3;
const readFailsKey = (site: DnsTarget) => `${site}:dns_read_fails`;
async function readFailMinutes(env: Env, site: DnsTarget): Promise<number> {
  try {
    const n = (Number(await env.STATE.get(readFailsKey(site))) || 0) + 1;
    await env.STATE.put(readFailsKey(site), String(n), { expirationTtl: 600 });
    return n;
  } catch { return DNS_ERROR_ALERT_AFTER; }   // a KV that can't count answers the threshold: better an alert than none
}
async function readUpAgain(env: Env, site: DnsTarget): Promise<void> {
  try { if (await env.STATE.get(readFailsKey(site))) await env.STATE.delete(readFailsKey(site)); } catch { /* it expires */ }
}

// Setting up a new test hostname (runbook 4.13, step 7): its record's id isn't shown in the dashboard, and the token lives only here. Asked
// for with the KV key `dns:lookup` set to the target's name (e.g. "test-degrees"), the next cron looks that record up by its fixed name
// (DNS_NAME, never anything else), logs its id, type and content (identifiers, none of them secret) for wrangler.toml, and deletes the
// key, so it runs once. Read with `npx wrangler tail`. Read only: it never changes a record.
export const DNS_LOOKUP_KEY = "dns:lookup";
export async function lookupIfAsked(env: Env, site: DnsTarget): Promise<void> {
  // An unreadable ask is no ask: this runs every minute for an unpinned target, and KV trouble is the health tick's to report.
  try { if ((await env.STATE.get(DNS_LOOKUP_KEY)) !== site) return; } catch { return; }
  try {
    await env.STATE.delete(DNS_LOOKUP_KEY);
    const token = str(env.CF_DNS_TOKEN), zoneId = str(env.DNS_ZONE_ID);
    if (!token || !ID.test(zoneId)) { console.log(`dns lookup for ${site}: CF_DNS_TOKEN or DNS_ZONE_ID not set`); return; }
    const res = await fetch(`${API}/zones/${zoneId}/dns_records?name=${encodeURIComponent(DNS_NAME[site])}`,
      { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) });
    const json = (await res.json()) as { success?: unknown; result?: unknown };
    const recs = json.success === true && Array.isArray(json.result) ? (json.result as (DnsRecord & { id?: unknown })[]) : [];
    if (!recs.length) { console.log(`dns lookup for ${site}: no record named ${DNS_NAME[site]}`); return; }
    for (const r of recs)
      console.log(`dns lookup for ${site}: id=${String(r.id)} type=${String(r.type)} content=${String(r.content)} proxied=${String(r.proxied)}`);
  } catch (e) {
    console.error(`dns lookup for ${site} failed:`, e instanceof Error ? e.name : typeof e);
  }
}

const norm = (v: unknown) => (typeof v === "string" ? v.trim().toLowerCase().replace(/\.$/, "") : "");

// The fields of the record that are not what is pinned, by name only (never the values). A record with no proxied flag counts: it is
// not a record this switcher can read the state of.
function pinMismatch(rec: DnsRecord, pin: DnsPin): string[] {
  const out: string[] = [];
  if (norm(rec.name) !== norm(pin.name)) out.push("name");
  if (norm(rec.type) !== norm(pin.type)) out.push("type");
  if (norm(rec.content) !== norm(pin.content)) out.push("content");
  if (typeof rec.proxied !== "boolean") out.push("proxied");
  return out;
}

// Whether the record should be proxied right now: the same effective mode route.ts and status.ts use, or, for the test hostname's
// record, whether `test:override` is "on" (the same test route.ts makes). Read straight from KV, not the isolate cache, since it just
// changed in this same tick. An unreadable value throws, so nothing is changed on a guess.
async function desiredProxied(env: Env, site: DnsTarget, now: number): Promise<boolean> {
  if (site === "test" || site === "test-degrees") return testForced(await env.STATE.get(TEST_OVERRIDE_KEY));
  const [st, ov, dr] = await Promise.all(["state", "override", "drill"].map((k) => env.STATE.get(`${site}:${k}`)));
  const state = (st ? JSON.parse(st) : initialState(0)) as SiteState;
  const drill = (dr ? JSON.parse(dr) : null) as Drill | null;
  return effectiveMode(state, (ov ?? "auto") as Override, drill, now) === "failover";
}

type AlertKind = "dns_drift" | "dns_error" | "dns_not_ready" | "dns_unmanaged_traffic";

// The ledger (dnsstate.ts): what this switcher has set. `last` is the proxied state it last set, or last saw the record in when that was
// what it wanted. `intent` is written before a change is sent, so a change that went through but whose answer was lost still counts as
// ours. `want` is the state wanted now and the first minute it was wanted (the wait before proxying). `alerted` is "<kind>:<epoch>".
interface Ledger {
  last?: { proxied: boolean; at: number }; intent?: { proxied: boolean; at: number };
  want?: { proxied: boolean; since: number }; alerted?: string;
}
type LedgerChange = { put?: Ledger; del?: (keyof Ledger)[] };

// A Durable Object call fails now and then for a moment (a reset, an overloaded or restarting object), and a single such blip used to
// stop the tick and send dns_ledger_unavailable with the sites fine (11-11, 11-18, 11-23). So a call is tried up to LEDGER_ATTEMPTS
// times, each held to LEDGER_TIMEOUT_MS, with a short wait between: worst case about 15 s, well inside the minute. Every failed try is
// logged with the site, the operation and the error (read it with `npx wrangler tail`). The ledger holds no secret, so neither does that.
// A claim is never retried: if the first try went through but its answer was lost, a second would be refused and an alert lost for the
// hour. A failed claim stops the tick instead, and the next minute claims again.
const LEDGER_ATTEMPTS = 3;
const LEDGER_TIMEOUT_MS = 5_000;
const LEDGER_BACKOFF_MS = [100, 250];

// One call to the site's ledger. Strongly consistent. Any failure (no binding, a Durable Object that throws, a refusal) is a LedgerError.
async function ledgerCall(env: Env, site: DnsTarget, path: string, init?: RequestInit): Promise<unknown> {
  const op = path === "/claim" ? "claim" : init?.method === "POST" ? "write" : "read";
  const attempts = op === "claim" ? 1 : LEDGER_ATTEMPTS;
  for (let i = 1; ; i++) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${LEDGER_TIMEOUT_MS} ms`)), LEDGER_TIMEOUT_MS);
      });
      const res = await Promise.race([env.DNS_STATE.get(env.DNS_STATE.idFromName(site)).fetch(`https://dns-state${path}`, init), timeout]);
      if (!res.ok) { void res.body?.cancel().catch(() => undefined); throw new Error(`refused: http ${res.status}`); }
      return await res.json();
    } catch (e) {
      console.error(`dns ledger ${op} failed for ${site} (attempt ${i} of ${attempts}):`, e instanceof Error ? `${e.name}: ${e.message}` : String(e));
      if (i >= attempts) throw new LedgerError();
      await new Promise((r) => setTimeout(r, LEDGER_BACKOFF_MS[i - 1]));
    } finally { clearTimeout(timer); }
  }
}
// Read the site's ledger, or change it and get the new one. An unreachable ledger throws, and nothing is sent.
async function ledger(env: Env, site: DnsTarget, change?: LedgerChange): Promise<Ledger> {
  return (await ledgerCall(env, site, "/", change ? { method: "POST", body: JSON.stringify(change) } : undefined)) as Ledger;
}
// The alert marker for this kind, claimed in one step in the ledger: true only to the first caller in the window, so isolates
// that all notice the same problem at once still send one alert.
async function claim(env: Env, site: DnsTarget, kind: AlertKind, now: number): Promise<boolean> {
  return ((await ledgerCall(env, site, "/claim", { method: "POST", body: JSON.stringify({ kind, now, window: DNS_ALERT_REPEAT_SECS }) })) as { claimed: boolean }).claimed;
}

// Says the ledger is down, by a route that doesn't use it: the auth guard's once-an-hour claim, then (if that is down too) a KV marker,
// and if KV is down as well the alert goes out every time rather than never.
async function ledgerDownAlert(env: Env, site: DnsTarget, now: number, alertFn: (e: object) => Promise<void>): Promise<void> {
  let send = true;
  try {
    send = (await guardCall<{ first: boolean }>(env, `dns-ledger:${site}`, "once", { ttl: DNS_ALERT_REPEAT_SECS })).first;
  } catch {
    try {
      const prev = Number(await env.STATE.get(`${site}:dns_ledger_alerted`));
      send = !(Number.isFinite(prev) && prev > 0 && now - prev < DNS_ALERT_REPEAT_SECS);
      if (send) await env.STATE.put(`${site}:dns_ledger_alerted`, String(now));
    } catch { /* both are down: say it */ }
  }
  if (send) await alertFn({ event: "dns_ledger_unavailable", site });
}

// The KV copy `static-backup status` reads. Best effort: a KV that can't be written changes nothing about what the switcher does.
async function mirror(env: Env, site: DnsTarget, key: "dns" | "dns_alerted", value: string | null): Promise<void> {
  try {
    if (value === null) await env.STATE.delete(`${site}:${key}`);
    else await env.STATE.put(`${site}:${key}`, value);
  } catch { /* display only */ }
}


// One alert per site and kind when a problem starts, then one an hour while it lasts. The marker holds "<kind>:<epoch>" and is claimed
// atomically in the ledger (claim); a different kind is a new problem. Cleared when a tick finds the record in order (clearAlerted),
// so the next problem isn't held back.
async function limitedAlert(env: Env, site: DnsTarget, kind: AlertKind, fields: Record<string, unknown>, now: number,
                            alertFn: (e: object) => Promise<void>): Promise<void> {
  if (!(await claim(env, site, kind, now))) return;
  await alertFn({ event: kind, site, ...fields });
  await mirror(env, site, "dns_alerted", `${kind}:${now}`);
}
async function clearAlerted(env: Env, site: DnsTarget, led: Ledger): Promise<void> {
  if (!led.alerted) return;
  await ledger(env, site, { del: ["alerted"] });
  await mirror(env, site, "dns_alerted", null);
}

// Makes one target's record match its wanted state (a site's effective mode; `test:override` for the test hostname). Never while TEST_MODE is on: the end-to-end run flips learn's mode from a fake
// origin, which must not move real DNS (and then it says nothing either). Without the token, the zone and the site's record it does
// nothing and says so; without BYPASS_SECRET it may still put a record back to DNS-only but never proxies one (see dnsMissing). A site
// in failover that can't be proxied never reaches the copy, so that is an alert (once an hour), not only a log line. A normal day with
// nothing set up is silent. If the ledger can't be used the switcher stops, and once that has lasted DNS_LEDGER_ALERT_AFTER minutes in a
// row it says so too, by a route that doesn't depend on it.
export async function reconcileDns(env: Env, site: DnsTarget, deps: { now: number; alert: (e: object) => Promise<void> }): Promise<void> {
  if (testModeOn(env)) return;
  try {
    await reconcile(env, site, deps);
  } catch (e) {
    if (e instanceof LedgerError && (await ledgerDownMinutes(env, site)) >= DNS_LEDGER_ALERT_AFTER)
      await ledgerDownAlert(env, site, deps.now, deps.alert);
    throw e;
  }
  await ledgerUpAgain(env, site);
}

// dns_ledger_unavailable is only sent once the ledger has failed this many cron minutes in a row (each minute already retried, see
// ledgerCall), so a blip that clears by the next minute is logged but not alerted. The count is kept in KV, not in the ledger, which may
// be what is down. It is cleared by the first minute the ledger works, and expires on its own if that clear is lost.
export const DNS_LEDGER_ALERT_AFTER = 3;
const ledgerFailsKey = (site: DnsTarget) => `${site}:dns_ledger_fails`;
// Counts one more failed minute and answers the count. A KV that can't count answers the threshold: better an alert than none.
async function ledgerDownMinutes(env: Env, site: DnsTarget): Promise<number> {
  try {
    const n = (Number(await env.STATE.get(ledgerFailsKey(site))) || 0) + 1;
    await env.STATE.put(ledgerFailsKey(site), String(n), { expirationTtl: 600 });
    return n;
  } catch { return DNS_LEDGER_ALERT_AFTER; }
}
async function ledgerUpAgain(env: Env, site: DnsTarget): Promise<void> {
  try { if (await env.STATE.get(ledgerFailsKey(site))) await env.STATE.delete(ledgerFailsKey(site)); } catch { /* it expires */ }
}

async function reconcile(env: Env, site: DnsTarget, deps: { now: number; alert: (e: object) => Promise<void> }): Promise<void> {
  const { now } = deps;
  const pin = dnsPin(env, site), token = str(env.CF_DNS_TOKEN);
  if (!pin || !token) {
    let desired: boolean;
    try { desired = await desiredProxied(env, site, now); } catch { return; }   // the health tick reports an unreadable state
    if (desired) await limitedAlert(env, site, "dns_not_ready", { missing: dnsMissing(env, site) }, now, deps.alert);
    return;
  }
  const desired = await desiredProxied(env, site, now);
  // Proxying needs BYPASS_SECRET (the health check can't see Moodle recover without it); un-proxying doesn't, so a secret that was
  // rotated away or deleted can never leave a record stuck proxied.
  if (desired && !str(env.BYPASS_SECRET)) return limitedAlert(env, site, "dns_not_ready", { missing: ["BYPASS_SECRET"] }, now, deps.alert);
  let led = await ledger(env, site);
  // How long this state has been wanted: the first minute the Worker saw it. Proxying waits (DNS_SETTLE_SECS); going back doesn't.
  if (led.want?.proxied !== desired) led = await ledger(env, site, { put: { want: { proxied: desired, since: now } } });
  if (desired && now - (led.want?.since ?? now) < DNS_SETTLE_SECS) return;

  const trouble = (step: "read" | "change") => async (e: unknown) => {
    // A read that failed for a passing reason (network, 5xx, unreadable answer) while the record is already where we want it: nothing is
    // waiting on it, so say so only if it keeps failing. A 4xx, a change, or a switch that is waiting alerts at the first failure.
    if (step === "read" && e instanceof DnsError && !e.definitive && desired === (led.last?.proxied ?? false)
        && (await readFailMinutes(env, site)) < DNS_ERROR_ALERT_AFTER) {
      console.error(`dns read failed for ${site} (${e.why}); not alerting until ${DNS_ERROR_ALERT_AFTER} minutes in a row`);
      return;
    }
    // A change Cloudflare definitely refused leaves nothing behind that a later hand edit could be mistaken for.
    if (step === "change" && e instanceof DnsError && e.definitive) await ledger(env, site, { del: ["intent"] });
    return limitedAlert(env, site, "dns_error", { step, why: e instanceof DnsError ? e.why : "network" }, now, deps.alert);
  };

  let rec: DnsRecord;
  try { rec = await readRecord(token, pin); } catch (e) { return trouble("read")(e); }
  await readUpAgain(env, site);

  // Never act on a record that isn't the pinned one.
  const wrong = pinMismatch(rec, pin);
  if (wrong.length) return limitedAlert(env, site, "dns_drift", { fields: wrong }, now, deps.alert);

  const proxied = rec.proxied as boolean;
  if (proxied === desired) {
    // In order. Remember it, so a later hand edit can be told from our own change. (A person who put it where we want it is adopted.)
    if (led.last?.proxied !== desired || led.intent) await ledger(env, site, { put: { last: { proxied: desired, at: now } }, del: ["intent"] });
    if (led.last?.proxied !== desired) await mirror(env, site, "dns", JSON.stringify({ proxied: desired, at: now }));
    return clearAlerted(env, site, led);
  }
  // It differs from what we want. It is ours to change if it is what we last set, or what a recent unfinished change of ours was heading
  // for. A record we never changed is assumed DNS-only (the normal state). Anything else was changed by hand: report it, don't fight it.
  const intentLive = led.intent !== undefined && now - led.intent.at <= DNS_INTENT_SECS;
  if (proxied !== (led.last?.proxied ?? false) && !(intentLive && proxied === led.intent?.proxied))
    return limitedAlert(env, site, "dns_drift", { fields: ["proxied"] }, now, deps.alert);

  // The intent goes in first: if the change goes through but its answer, or the write that follows, is lost, the next tick still knows.
  await ledger(env, site, { put: { intent: { proxied: desired, at: now } } });
  try {
    const out = await call(token, "PATCH", pin, { proxied: desired });
    if (out.proxied !== desired) throw new DnsError("bad answer", true);   // a "success" that didn't stick is not a switch
  } catch (e) { return trouble("change")(e); }
  await ledger(env, site, { put: { last: { proxied: desired, at: now } }, del: ["intent"] });
  await mirror(env, site, "dns", JSON.stringify({ proxied: desired, at: now }));
  await clearAlerted(env, site, led);
  await deps.alert({ event: "dns_switch", site, proxied: desired, at: now });
}

// A request reached the Worker for learn or degrees while the site is in normal mode (route.ts). With the switcher set up that is a
// browser holding the proxied address after a recovery. With it NOT set up (no token, zone or record: BYPASS_SECRET isn't needed to put
// a record back) it means the record is proxied (or a route was added too early) and every student is being shown "Moodle is back"
// instead of Moodle: say so. Once an hour per site, claimed in the ledger so isolates can't each send one, and each isolate looks at
// most every few minutes, because this runs per request and a proxied record sends it all of them. It never throws into the request.
const strayChecked = new Map<Site, number>();
export const resetStrayMemo = () => strayChecked.clear();
export async function noteStrayTraffic(env: Env, site: Site, now: number, alertFn: (e: object) => Promise<void> = (e) => alert(env, e as Record<string, unknown>)): Promise<void> {
  if (testModeOn(env)) return;
  const missing = dnsMissing(env, site, false);
  if (!missing.length) return;
  if (now - (strayChecked.get(site) ?? -Infinity) < STRAY_CHECK_SECS) return;
  strayChecked.set(site, now);
  try {
    await limitedAlert(env, site, "dns_unmanaged_traffic", { missing }, now, alertFn);
  } catch (e) {
    if (e instanceof LedgerError) await ledgerDownAlert(env, site, now, alertFn);
  }
}
