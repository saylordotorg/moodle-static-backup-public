import type { Drill, Mode, Override, SiteState } from "./types";
// `now` and `since` are epoch seconds (not milliseconds).

// Tom's rules (2026-10-28, trigger raised from 30 to 60 minutes on 2026-11-02 with the DNS swap, because each false switch now
// strands some students for about 5 minutes on the way back): the backup copy turns on only once a site has been down for MORE
// than FAIL_AFTER_MINUTES, and Moodle takes over again once the site has been up for MORE than RECOVER_AFTER_MINUTES (so, for
// the defaults, "down for more than 60 minutes" and "up for 10 minutes or more"). The check runs once a minute and N consecutive checks span N - 1
// minutes, so the switch happens on the (FAIL_AFTER_MINUTES + 1)th consecutive unhealthy check, at least FAIL_AFTER_MINUTES
// full minutes after the first failed one, and the switch back on the (RECOVER_AFTER_MINUTES + 1)th consecutive healthy check.
// There is no other minimum time in failover. The numbers come from wrangler.toml [vars] (health.ts thresholdsFromEnv); the
// end-to-end drills lower FAIL_AFTER_MINUTES for one deploy so they don't wait an hour. Each site has its own SiteState,
// so each one counts, switches and recovers on its own minutes only.
export const DEFAULT_FAIL_AFTER_MINUTES = 60, DEFAULT_RECOVER_AFTER_MINUTES = 10;
export interface Thresholds { failAfter: number; recoverAfter: number }
export const DEFAULT_THRESHOLDS: Thresholds = { failAfter: DEFAULT_FAIL_AFTER_MINUTES, recoverAfter: DEFAULT_RECOVER_AFTER_MINUTES };

export const initialState = (now: number): SiteState => ({ mode: "normal", since: now, bad: 0, good: 0 });

// One minute's check for one site. More than `failAfter` consecutive unhealthy checks switch to failover (the 61st for 60), and
// more than `recoverAfter` consecutive healthy checks switch back (the 11th for 10). `bad` and `good` count checks. The
// reason says both numbers: N checks cover N - 1 minutes. Pure: the caller reads and stores the state.
export function step(s: SiteState, healthy: boolean, now: number, t: Thresholds): { next: SiteState; changed: boolean; reason: string } {
  const bad = healthy ? 0 : s.bad + 1;
  const good = healthy ? s.good + 1 : 0;
  if (s.mode === "normal" && bad > t.failAfter)
    return { next: { mode: "failover", since: now, bad, good }, changed: true, reason: `${bad} unhealthy checks over ${bad - 1} minutes` };
  if (s.mode === "failover" && good > t.recoverAfter)
    return { next: { mode: "normal", since: now, bad, good }, changed: true, reason: `${good} healthy checks over ${good - 1} minutes` };
  return { next: { ...s, bad, good }, changed: false, reason: "" };
}

export function effectiveMode(s: SiteState, o: Override, drill: Drill | null, now: number): Mode {
  if (o === "force-static") return "failover";
  if (o === "force-origin") return "normal";
  if (drill && now >= drill.switch_at && now < drill.switch_until) return "failover";
  return s.mode;
}

// The test hostname's own switch (Tom, 2026-11-05): `static-backup test on` writes this KV key. The test hostname is then in failover
// (the copy, behind the sign-in gate and banner, with writes blocked) whatever Learn's mode is, and the DNS switcher proxies its
// record (dns.ts). Only the exact value "on" counts: anything else, or no key, is off, and the test hostname follows Learn's
// effective mode as it always has. It never changes Learn's mode or DNS.
export const TEST_OVERRIDE_KEY = "test:override";
export const testForced = (v: string | null): boolean => v === "on";
