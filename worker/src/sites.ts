import type { Site } from "./types";
export const TEST_HOST = "failover-test.saylor.org";
// Degrees' test hostname (Tom, 2026-11-05): what TEST_HOST is for Learn, for the Degrees copy, on the same switch (`static-backup test on`).
export const TEST_DEGREES_HOST = "failover-test-degrees.saylor.org";
// Each test hostname and the site whose copy it serves.
export const TEST_HOSTS: Record<string, Site> = { [TEST_HOST]: "learn", [TEST_DEGREES_HOST]: "degrees" };
// Staff preview of either site's backup copy (preview.ts, Tom 2026-10-29). Deliberately in neither HOSTS nor ORIGINS: it has
// no origin, so nothing on it is ever forwarded (route.ts answers it before any site lookup, and index.ts's fail-open path
// gives it the plain 404 that every host without a site gets).
export const PREVIEW_HOST = "backup.saylor.org";
export const isPreviewHost = (host: string) => host.toLowerCase() === PREVIEW_HOST;
// FILL IN AFTER Tom deploys fake-origin (the internal runbook (not in this public copy), "Deploy the fake origin"): the https://fake-origin.<subdomain>.workers.dev
// URL that wrangler prints, with no trailing slash. This placeholder is not a real address. It is used only for the
// test hostname's origin and, while TEST_MODE is on, for learn's cron probe (health.ts).
export const FAKE_ORIGIN_URL = "https://fake-origin.nobody-11f.workers.dev";
// The real sites' hostnames. The DNS switcher (dns.ts) pins each record by this name.
export const SITE_HOST: Record<Site, string> = { learn: "learn.saylor.org", degrees: "degrees.saylor.org" };
const HOSTS: Record<string, Site> = {
  [SITE_HOST.learn]: "learn", [SITE_HOST.degrees]: "degrees",
  ...TEST_HOSTS,   // the e2e test hostname (Task 17) serves the learn copy, the Degrees one the degrees copy
};
export const ORIGINS: Record<string, string> = { [TEST_HOST]: FAKE_ORIGIN_URL, [TEST_DEGREES_HOST]: FAKE_ORIGIN_URL };
// The test hostnames are standing Worker routes in front of a fake origin. Since 2026-11-05 the DNS switcher manages their records too
// (dns.ts, targets "test" and "test-degrees"): proxied only while `static-backup test on` is in force, DNS only (pointing at 100::, so
// unreachable) otherwise. While proxied in normal mode the Worker passes their traffic on (route.ts).
export const isTestHost = (host: string) => Object.hasOwn(TEST_HOSTS, host.toLowerCase());
// Object.hasOwn so inherited keys ("constructor", "__proto__", "toString") are never treated as hosts.
export function siteForHost(host: string): Site | null {
  const h = host.toLowerCase();
  return Object.hasOwn(HOSTS, h) ? HOSTS[h] : null;
}
export function originForHost(host: string): string | null {
  const h = host.toLowerCase();
  return Object.hasOwn(ORIGINS, h) ? ORIGINS[h] : null;
}
