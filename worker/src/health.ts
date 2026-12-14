import { PROBE_HEADER, probeToken } from "./bypass";
import { FAKE_ORIGIN_URL, TEST_HOST } from "./sites";
import { DEFAULT_FAIL_AFTER_MINUTES, DEFAULT_RECOVER_AFTER_MINUTES, initialState, step } from "./state";
import type { Thresholds } from "./state";
import type { Env, Site, SiteState } from "./types";

// Same rules as build/backupsite/health.py. A 200 with the login form is healthy even if the page also says
// "maintenance mode" (an admin notice can); the maintenance text counts only without the form, or on a 503.
export function probeHealthy(status: number | null, body: string, ms: number): { healthy: boolean; why: string } {
  if (status === null) return { healthy: false, why: "network" };
  const hasForm = body.includes('name="logintoken"');
  if ((!hasForm || status === 503) && body.toLowerCase().includes("maintenance mode")) return { healthy: false, why: "maintenance" };
  if (status >= 500) return { healthy: false, why: `http ${status}` };
  if (ms > 10_000) return { healthy: false, why: "slow" };
  if (status !== 200 || !hasForm) return { healthy: false, why: status === 200 ? "no login form" : `http ${status}` };
  return { healthy: true, why: "ok" };
}

// True while the end-to-end run's test modes are on (probeUrl below). The DNS switcher stays out of them (dns.ts).
export const testModeOn = (env: Pick<Env, "TEST_MODE">): boolean => env.TEST_MODE === "1" || env.TEST_MODE === "loopcheck";

export const ORIGIN_PROBE_URL: Record<Site, string> = {
  learn: "https://learn.saylor.org/login/index.php", degrees: "https://degrees.saylor.org/login/index.php" };

// Where a site's minute probe goes. Always the real login page, except for learn while TEST_MODE is on (the
// end-to-end run on the test hostname, the internal runbook (not in this public copy)). Any other TEST_MODE value, including unset, means off.
//   "1"         learn's probe asks the fake origin, so the run can make "learn" healthy or sick on demand.
//   "loopcheck" learn's probe asks the test hostname itself, which this Worker is routed on and whose real origin
//               (100::) can't answer. An unhealthy probe proves a Worker's own request to a hostname it is routed on
//               reaches the origin. A healthy one means that request looped back into this Worker.
export function probeUrl(site: Site, env: Pick<Env, "TEST_MODE">): string {
  if (site === "learn" && env.TEST_MODE === "1") return `${FAKE_ORIGIN_URL}/login/index.php`;
  if (site === "learn" && env.TEST_MODE === "loopcheck") return `https://${TEST_HOST}/login/index.php`;
  return ORIGIN_PROBE_URL[site];
}

// A request this Worker makes from its cron to a hostname it is routed on comes back into the Worker (seen in the
// 2026-10-26 loopcheck), and in failover the Worker would answer it with the copy, so the probe could never see the
// origin recover. The probe header makes route.ts hand the request straight to the origin instead. Without
// BYPASS_SECRET there is no header, and a probe of a routed hostname reads the Worker's own answer.
export async function defaultProbe(site: Site, env: Pick<Env, "TEST_MODE"> & Partial<Pick<Env, "BYPASS_SECRET">>) {
  const t = Date.now();
  try {
    const headers: Record<string, string> = { "User-Agent": "Saylor-backup-probe/1.0" };
    const token = await probeToken(env);
    if (token) headers[PROBE_HEADER] = token;
    const r = await fetch(probeUrl(site, env), { signal: AbortSignal.timeout(10_000), headers });
    return { status: r.status, body: await r.text(), ms: Date.now() - t };
  } catch { return { status: null, body: "", ms: Date.now() - t }; }
}

// Page views record every failure but only 1 in SUCCESS_SAMPLE successes (route.ts), so `ok` is scaled back up here.
export const SUCCESS_SAMPLE = 50;

// Fewer failures than this in a minute is never a live-traffic outage: a quiet site's sampled `ok` is usually 0, so one
// stray failed page view would otherwise read as 100% failing.
export const LIVE_FAIL_FLOOR = 20;

// True when at least LIVE_FAIL_FLOOR page views failed in the last full minute and they were over half of all page
// views. Any trouble reading the counter counts as quiet: the live signal can only add evidence of an outage, never
// cause one.
async function liveTrafficBad(env: Env, site: Site): Promise<boolean> {
  try {
    const r = await env.COUNTER.get(env.COUNTER.idFromName(site)).fetch("https://counter/stats");
    const { fail, ok } = (await r.json()) as { fail: number; ok: number };
    return fail >= LIVE_FAIL_FLOOR && fail / (fail + ok * SUCCESS_SAMPLE) > 0.5;
  } catch { return false; }
}

// A whole number of minutes, 1 or more, written as plain digits (spaces around it are fine; a bare TOML number such as
// `FAIL_AFTER_MINUTES = 30` arrives as a number and counts too). Anything else is null.
function parseMinutes(v: unknown): number | null {
  const s = typeof v === "number" ? String(v) : typeof v === "string" ? v.trim() : "";
  if (!/^[0-9]+$/.test(s)) return null;
  const n = Number(s);
  return Number.isSafeInteger(n) && n >= 1 ? n : null;
}

// wrangler.toml [vars]: FAIL_AFTER_MINUTES = "60" and RECOVER_AFTER_MINUTES = "10" (the internal runbook (not in this public copy), the drills deploy with
// `--var FAIL_AFTER_MINUTES:3`). A site fails over after MORE than FAIL_AFTER_MINUTES of unhealthy checks and recovers after MORE
// than RECOVER_AFTER_MINUTES of healthy ones (state.ts step). A missing or invalid value gives that variable's default: a typo
// must never switch the copy on at once or turn the switch off. Read on every tick, so a new deploy applies from the next minute.
export function thresholdsFromEnv(env: Pick<Env, "FAIL_AFTER_MINUTES" | "RECOVER_AFTER_MINUTES">): Thresholds {
  return { failAfter: parseMinutes(env.FAIL_AFTER_MINUTES) ?? DEFAULT_FAIL_AFTER_MINUTES,
    recoverAfter: parseMinutes(env.RECOVER_AFTER_MINUTES) ?? DEFAULT_RECOVER_AFTER_MINUTES };
}

// The names of the threshold vars that are set but not usable (a missing var is fine: the default applies). Only names, never
// values, so the cron can say which var to fix without printing what was typed.
export function invalidThresholdVars(env: Pick<Env, "FAIL_AFTER_MINUTES" | "RECOVER_AFTER_MINUTES">): string[] {
  return (["FAIL_AFTER_MINUTES", "RECOVER_AFTER_MINUTES"] as const).filter((k) => env[k] !== undefined && parseMinutes(env[k]) === null);
}

export const STALE_ALERT_SECS = 36 * 3600;

// Build ids look like 20261001T060000Z (UTC). Returns epoch seconds, or null for anything else.
function buildTime(id: string): number | null {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(id);
  if (!m) return null;
  const ms = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  return Number.isNaN(ms) ? null : ms / 1000;
}

// One stale_copy alert per site per (UTC) day while the published copy is over 36 hours old.
async function checkStale(env: Env, site: Site, now: number, alertFn: (e: object) => Promise<void>): Promise<void> {
  const current = await env.STATE.get(`${site}:current`);
  const built = current ? buildTime(current) : null;
  if (built === null || now - built <= STALE_ALERT_SECS) return;
  const today = new Date(now * 1000).toISOString().slice(0, 10);
  if ((await env.STATE.get(`${site}:stale_alerted`)) === today) return;
  await alertFn({ event: "stale_copy", site, build_id: current });
  await env.STATE.put(`${site}:stale_alerted`, today);
}

export async function runTick(env: Env, site: Site, deps: {
  probe: () => Promise<{ status: number | null; body: string; ms: number }>; now: number; alert: (e: object) => Promise<void> }): Promise<SiteState> {
  const raw = await env.STATE.get(`${site}:state`);
  const s: SiteState = raw ? JSON.parse(raw) : initialState(deps.now);
  const p = await deps.probe();
  const probe = probeHealthy(p.status, p.body, p.ms);
  const live = probe.healthy && (await liveTrafficBad(env, site));
  const healthy = probe.healthy && !live;
  const r = step(s, healthy, deps.now, thresholdsFromEnv(env));
  await env.STATE.put(`${site}:state`, JSON.stringify(r.next));
  if (r.changed) {
    const hist = JSON.parse((await env.STATE.get(`${site}:history`)) ?? "[]") as object[];
    const why = healthy ? "" : ` (${live ? "live traffic failing" : probe.why})`;
    const entry = { at: deps.now, from: s.mode, to: r.next.mode, reason: `${r.reason}${why}` };
    const cutoff = deps.now - 30 * 86400;
    await env.STATE.put(`${site}:history`, JSON.stringify([...hist.filter((h: any) => h.at >= cutoff), entry]));
    await deps.alert({ event: "switch", site, ...entry });
  }
  await checkStale(env, site, deps.now, deps.alert);
  return r.next;
}
