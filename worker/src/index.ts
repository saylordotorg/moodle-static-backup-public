import { stripCredentials } from "./access";
import { alert } from "./alert";
import { dnsPinStarted, dnsSetupProblem, lookupIfAsked, reconcileDns, TEST_TARGETS } from "./dns";
import { defaultProbe, invalidThresholdVars, runTick } from "./health";
import { failSafe, handle } from "./route";
import { isTestHost, siteForHost } from "./sites";
import { notFound } from "./status";
import type { Env, Site } from "./types";
export { FailureCounter } from "./counter";
export { AuthGuard } from "./guard";
export { DnsState } from "./dnsstate";

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      return await handle(req, env, ctx);
    } catch (e) {
      // Log what failed (name and message only, never request data).
      console.error("worker failed:", e instanceof Error ? `${e.name}: ${e.message}` : typeof e);
      const host = new URL(req.url).hostname;
      // A host that isn't one of ours (the workers.dev address) has no origin to fall back to: a fetch would reach this Worker again.
      if (!siteForHost(host)) return notFound();
      // learn and degrees never send a request on to Moodle (the DNS swap: their visitors reach Moodle directly, and Moodle would see
      // Cloudflare's addresses): the plain 503 with Retry-After. Only the test hostname, a standing route in front of a stand-in origin,
      // still fails open, and never with the probe token, our staff header, or our sign-in, OIDC and staff cookies.
      if (!isTestHost(host)) return failSafe(req, env);
      return fetch(stripCredentials(req));
    }
  },

  // Every minute: probe each site's origin, fold in the live-traffic signal, and switch mode when the thresholds say so.
  async scheduled(_e: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    // Without BYPASS_SECRET the probe carries no header, a probe of a routed hostname reads this Worker's own answer,
    // and a failover would never end. Say so every minute until it is set (runbook 4.6; launch checklist).
    if (!env.BYPASS_SECRET) console.error("BYPASS_SECRET is not set: the health probe can't reach the origin through this Worker");
    // A set-but-unusable switching var falls back to its default (30 or 10 minutes). Say which one, every minute, without its value.
    for (const name of invalidThresholdVars(env)) console.error(`${name} is set but is not a whole number of 1 or more: using the default`);
    for (const site of ["learn", "degrees"] as Site[]) {
      // A half-filled DNS switcher is almost certainly a mistake, so say so every minute (a fixed line, no values). Fully off is silent.
      const setup = dnsSetupProblem(env, site);
      if (setup) console.error(setup);
      const send = (e: object) => alert(env, e as Record<string, unknown>);
      ctx.waitUntil((async () => {
        try { await runTick(env, site, { probe: () => defaultProbe(site, env), now, alert: send }); }
        catch (e) { console.error(`health tick failed for ${site}:`, e instanceof Error ? `${e.name}: ${e.message}` : typeof e); }
        // Then make the site's DNS record match its mode, whether or not the tick above worked: a record that is out of step with
        // the mode is retried on every minute, and a failed tick must not stop it.
        try { await reconcileDns(env, site, { now, alert: send }); }
        catch (e) { console.error(`dns switcher failed for ${site}:`, e instanceof Error ? e.name : typeof e); }
      })());
    }
    // The test hostnames' records are the third and fourth DNS targets (runbook 4.13): proxied while `static-backup test on` is in force.
    // They have no health check and no state of their own, so each is only the DNS step, as its own task so a failure there never
    // touches the two real sites'. A test hostname whose record isn't pinned at all yet is left out (dnsPinStarted); when asked
    // (KV dns:lookup), its record is looked up by name and logged once, so the pins can be filled in (lookupIfAsked).
    for (const target of TEST_TARGETS) {
      if (!dnsPinStarted(env, target)) { await lookupIfAsked(env, target); continue; }
      const setup = dnsSetupProblem(env, target);
      if (setup) console.error(setup);
      ctx.waitUntil((async () => {
        try { await reconcileDns(env, target, { now, alert: (e: object) => alert(env, e as Record<string, unknown>) }); }
        catch (e) { console.error(`dns switcher failed for ${target}:`, e instanceof Error ? e.name : typeof e); }
      })());
    }
  },
};
