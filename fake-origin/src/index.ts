// A pretend Moodle for failover-test.saylor.org. Mode is set by visiting /__mode/<ok|down|maintenance>.
// The mode lives in one Durable Object (idFromName("mode")), so the /__mode request from a laptop and the backup
// Worker's cron probe always agree, wherever each runs. Every request is handed to that one object, which answers.
export interface Env { MODE: DurableObjectNamespace }

const MODES = ["ok", "down", "maintenance"];

export class ModeStore {
  constructor(private state: DurableObjectState) {}
  async fetch(req: Request): Promise<Response> {
    const p = new URL(req.url).pathname;
    const m = p.match(/^\/__mode\/(ok|down|maintenance)$/);
    if (m) { await this.state.storage.put("mode", m[1]); return new Response(`mode=${m[1]}`); }
    const stored = await this.state.storage.get<string>("mode");
    const mode = stored && MODES.includes(stored) ? stored : "ok";
    if (mode === "down") return new Response("down", { status: 502 });
    if (mode === "maintenance") return new Response("<title>Site is in maintenance mode | Saylor University</title>", { status: 503, headers: { "Content-Type": "text/html" } });
    return new Response('<html><body><form><input name="logintoken" value="x"></form>fake moodle</body></html>', { headers: { "Content-Type": "text/html" } });
  }
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    return env.MODE.get(env.MODE.idFromName("mode")).fetch(req);
  },
};
