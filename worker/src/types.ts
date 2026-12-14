export type Site = "learn" | "degrees";
export type Mode = "normal" | "failover";
export type Override = "auto" | "force-static" | "force-origin";
export interface SiteState { mode: Mode; since: number; bad: number; good: number }
export interface Drill { warn_from: number; switch_at: number; switch_until: number }
export interface Env {
  BACKUP: R2Bucket; STATE: KVNamespace; COUNTER: DurableObjectNamespace; GUARD: DurableObjectNamespace;
  // The DNS switcher's ledger of what it has set (dnsstate.ts), one object per site.
  DNS_STATE: DurableObjectNamespace;
  BYPASS_SECRET: string; N8N_WEBHOOK_URL?: string;
  // Sign-in secrets (set with `wrangler secret put`, never in wrangler.toml). Optional: until they are set, sign-in is
  // unavailable and the Worker behaves as it did before sign-in existed.
  SESSION_SECRET?: string; ROSTER_PEPPER?: string; SENDGRID_API_KEY?: string; GOOGLE_CLIENT_SECRET?: string;
  NSDC_KEY?: string; NSDC_IV?: string;
  // Sign-in vars (wrangler.toml [vars]). GOOGLE_CLIENT_ID is empty until Tom sends it; NSDC_TIMEZONE is the zone NSDC's
  // zone-less time_stamp is read in; MAX_IDENTITIES_PER_IP is a count kept as a string (all vars are strings).
  GOOGLE_CLIENT_ID?: string; NSDC_TIMEZONE?: string; MAX_IDENTITIES_PER_IP?: string;
  // "0" in wrangler.toml. Only the end-to-end run turns it on, with `wrangler deploy --var TEST_MODE:1` (see health.ts probeUrl).
  TEST_MODE?: string;
  // Switching rules (wrangler.toml [vars], whole minutes kept as strings): the copy turns on once a site has been unhealthy for MORE
  // than FAIL_AFTER_MINUTES ("60": the 61st failed check in a row) and Moodle takes over again once it has been healthy for
  // RECOVER_AFTER_MINUTES or more ("10": the 11th healthy check in a row). Missing or invalid values fall back to those defaults
  // (health.ts thresholdsFromEnv). A drill lowers the first with `--var FAIL_AFTER_MINUTES:3`.
  FAIL_AFTER_MINUTES?: string; RECOVER_AFTER_MINUTES?: string;
  // The DNS switcher (dns.ts, runbook 4.13). CF_DNS_TOKEN is a Worker secret (Cloudflare "Edit zone DNS" on saylor.org, set with
  // `wrangler secret put CF_DNS_TOKEN`, never in wrangler.toml). The rest are [vars]: the zone id, and each site's pinned record
  // (its id, and the type and content it must have). All of them start as FILL_IN_ placeholders, and until every one for a site is
  // real the switcher does nothing for that site. The test hostnames' records (DNS_TEST_RECORD_* for failover-test, DNS_TEST_DEGREES_
  // RECORD_* for failover-test-degrees) are a third and fourth target, moved by `static-backup test on|off` (KV `test:override`) and not
  // by any site's mode.
  CF_DNS_TOKEN?: string; DNS_ZONE_ID?: string;
  DNS_LEARN_RECORD_ID?: string; DNS_LEARN_RECORD_TYPE?: string; DNS_LEARN_RECORD_CONTENT?: string;
  DNS_DEGREES_RECORD_ID?: string; DNS_DEGREES_RECORD_TYPE?: string; DNS_DEGREES_RECORD_CONTENT?: string;
  DNS_TEST_RECORD_ID?: string; DNS_TEST_RECORD_TYPE?: string; DNS_TEST_RECORD_CONTENT?: string;
  DNS_TEST_DEGREES_RECORD_ID?: string; DNS_TEST_DEGREES_RECORD_TYPE?: string; DNS_TEST_DEGREES_RECORD_CONTENT?: string;
}
export interface CmEntry { course: number; kind: "page" | "book" | "url" | "file" | "offline"; url?: string; hash?: string; name?: string }
export interface UrlMap {
  site: Site; build_id: string; built_at: string;
  courses: Record<string, string>; shortnames: Record<string, number>;
  cms: Record<string, CmEntry>; pluginfiles: Record<string, string>;
  // Added by the sign-in build. Optional on read: a map written by an older build lacks all three.
  titles?: Record<string, { name: string; short: string; cat: string }>;
  ctx_course?: Record<string, number>;
  hash_courses?: Record<string, number[]>;
}
