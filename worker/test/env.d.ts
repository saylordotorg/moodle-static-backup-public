import type { Env } from "../src/types";
// Types the `env` that tests import from "cloudflare:test" as the Worker's real bindings.
declare module "cloudflare:test" { interface ProvidedEnv extends Env {} }
