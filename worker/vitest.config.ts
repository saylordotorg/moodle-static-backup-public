import { defineWorkersConfig } from "@cloudflare/vitest-pool-workers/config";
// compatibilityFlags: the workers pool refuses to start without nodejs_compat; set here (test only) so
// wrangler.toml, which is what gets deployed, stays exactly as specified.
// isolatedStorage is off: the pool's per-test storage isolation aborts the run on this machine once a test touches
// the real KV/R2 bindings. Test files that use them reset every key they depend on in beforeEach.
// The DNS switcher's pins (learn, degrees and both test hostnames) are reset to placeholders here, so the tests never depend on the real ids in wrangler.toml.
export default defineWorkersConfig({ test: { poolOptions: { workers: { isolatedStorage: false, singleWorker: true, wrangler: { configPath: "./wrangler.toml" },
  miniflare: { compatibilityFlags: ["nodejs_compat"], bindings: { BYPASS_SECRET: "test-secret", SESSION_SECRET: "test-session-secret", ROSTER_PEPPER: "test-pepper", SENDGRID_API_KEY: "test-sendgrid",
    DNS_ZONE_ID: "FILL_IN_ZONE_ID", DNS_LEARN_RECORD_ID: "FILL_IN_RECORD_ID", DNS_LEARN_RECORD_TYPE: "FILL_IN_A_OR_CNAME",
    DNS_LEARN_RECORD_CONTENT: "FILL_IN_ORIGIN_ADDRESS", DNS_DEGREES_RECORD_ID: "FILL_IN_RECORD_ID", DNS_DEGREES_RECORD_TYPE: "FILL_IN_A_OR_CNAME",
    DNS_DEGREES_RECORD_CONTENT: "FILL_IN_ORIGIN_ADDRESS", DNS_TEST_RECORD_ID: "FILL_IN_RECORD_ID", DNS_TEST_RECORD_TYPE: "FILL_IN_A_OR_CNAME",
    DNS_TEST_RECORD_CONTENT: "FILL_IN_ORIGIN_ADDRESS", DNS_TEST_DEGREES_RECORD_ID: "FILL_IN_RECORD_ID",
    DNS_TEST_DEGREES_RECORD_TYPE: "FILL_IN_A_OR_CNAME", DNS_TEST_DEGREES_RECORD_CONTENT: "FILL_IN_ORIGIN_ADDRESS" } } } } } });
