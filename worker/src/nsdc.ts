// NSDC handoff (spec 4.3, Learn only, failover only: Task 12 routes it). eSkill India's page posts the learner's browser to
// /auth/nsdc/login.php with `encrypt_data`, JSON encrypted the way Moodle's auth_nsdc reads it:
// openssl_decrypt($payload, 'AES-256-CBC', base64_decode($key), 0, base64_decode($iv)). The post is cross-site by design,
// so there's no same-origin check: what protects it is the encryption, the 30-second freshness window and the 120-second
// replay guard. Never log the payload, anything decrypted from it, or an error message from decrypting: failures are
// logged by a fixed phrase and the error's type name only.
import { guardCall } from "./guard";
import { nsdcNoAccountPage, signInPage, slowDownPage, unavailablePage } from "./pages";
import {
  clientIp, googleEnabled, NO_STORE, plain, readForm, startSession, typeName, UNAVAILABLE, VERIFY_LIMITS,
} from "./signin";
import type { Env } from "./types";

export const NSDC_PATH = "/auth/nsdc/login.php";
const RETURN_MSG = "Please return to eSkill India and open the course again.";
const FRESH_SECONDS = 30;
const REPLAY_TTL = 120;
const MAX_CANDIDATE = 128;

// atob drops ASCII whitespace anywhere in its input and accepts missing "=" padding, so many different strings decode to the
// same bytes. Anything keyed on the payload (the replay guard) must use the decoded bytes, never the text as posted.
const bytes = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

export class NsdcConfigError extends Error { override name = "NsdcConfigError"; }

// The key and IV from their base64 settings, or a NsdcConfigError when either is unset, not base64, or the wrong length.
// The key is taken the way Learn's PHP takes it: openssl_decrypt with AES-256-CBC silently pads a shorter key with zero bytes
// to 32 and cuts a longer one to 32. Learn's real key is 16 bytes (Tom, 2026-11-05), so a strict 32 would refuse every handoff.
function keyMaterial(keyB64: string | undefined, ivB64: string | undefined): { key: Uint8Array; iv: Uint8Array } {
  let key: Uint8Array, iv: Uint8Array;
  try {
    key = bytes(keyB64 ?? "");
    iv = bytes(ivB64 ?? "");
  } catch {
    throw new NsdcConfigError("nsdc key or iv is not base64");
  }
  if (key.length === 0) throw new NsdcConfigError("nsdc key is empty");
  if (iv.length !== 16) throw new NsdcConfigError("nsdc iv is not 16 bytes");
  const padded = new Uint8Array(32);
  padded.set(key.subarray(0, 32));
  return { key: padded, iv };
}

// The ciphertext bytes from the posted base64 text. Throws on bad base64 or a length that isn't whole AES blocks.
function ciphertext(payload: string): Uint8Array {
  const ct = bytes(payload);
  if (ct.length === 0 || ct.length % 16 !== 0) throw new RangeError("nsdc ciphertext has the wrong length");
  return ct;
}

async function decryptBytes(ct: Uint8Array, key: Uint8Array, iv: Uint8Array): Promise<Record<string, unknown>> {
  const k = await crypto.subtle.importKey("raw", key, { name: "AES-CBC" }, false, ["decrypt"]);
  const pt = await crypto.subtle.decrypt({ name: "AES-CBC", iv }, k, ct);   // checks and strips the PKCS7 padding
  const o: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(pt));
  if (typeof o !== "object" || o === null || Array.isArray(o)) throw new TypeError("nsdc payload is not an object");
  return o as Record<string, unknown>;
}

// The decrypted JSON object. Throws on a key that isn't 32 bytes or an IV that isn't 16 (NsdcConfigError), bad base64, bad
// padding, text that isn't UTF-8 JSON, or JSON that isn't an object. The payload is base64 text (what openssl_decrypt
// takes with options 0).
export async function decryptNsdc(payload: string, keyB64: string, ivB64: string): Promise<Record<string, unknown>> {
  const { key, iv } = keyMaterial(keyB64, ivB64);
  return decryptBytes(ciphertext(payload), key, iv);
}

// The zone's offset from UTC, in seconds, at the instant `ms`.
function zoneOffset(fmt: Intl.DateTimeFormat, ms: number): number {
  const p: Record<string, number> = {};
  for (const x of fmt.formatToParts(new Date(ms))) if (x.type !== "literal") p[x.type] = Number(x.value);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour === 24 ? 0 : p.hour, p.minute, p.second);
  return Math.round((asUtc - Math.floor(ms / 1000) * 1000) / 1000);
}

function zoneFormat(tz: string): Intl.DateTimeFormat {
  const opts: Intl.DateTimeFormatOptions = {
    hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric",
  };
  try {
    return new Intl.DateTimeFormat("en-US", { ...opts, timeZone: tz || "UTC" });
  } catch {
    return new Intl.DateTimeFormat("en-US", { ...opts, timeZone: "UTC" });   // an invalid zone name falls back to UTC
  }
}

const STAMP = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(Z|[+-]\d{2}:?\d{2})?$/;

// Whether NSDC's time_stamp is within 30 seconds of `now` either way. An explicit offset or Z is used as given; a naive
// "YYYY-MM-DD HH:MM:SS" (or with a T) is wall-clock time in `tz` (IANA name; an invalid one means UTC), the way PHP's
// strtotime reads it in the server's zone. Anything else, or an impossible date, is not fresh.
export function nsdcFresh(ts: string, now: number, tz: string): boolean {
  if (typeof ts !== "string") return false;
  const m = STAMP.exec(ts);
  if (!m) return false;
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number);
  const wall = Date.UTC(y, mo - 1, d, h, mi, s);
  const check = new Date(wall);
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d || h > 23 || mi > 59 || s > 59) return false;
  let t: number;
  if (m[7] === "Z") t = wall / 1000;
  else if (m[7]) {
    const sign = m[7][0] === "-" ? -1 : 1;
    const digits = m[7].slice(1).replace(":", "");
    const oh = Number(digits.slice(0, 2)), om = Number(digits.slice(2));
    if (oh > 23 || om > 59) return false;
    t = wall / 1000 - sign * (oh * 3600 + om * 60);
  } else {
    // Wall-clock time to an instant: guess with the offset at the wall time read as UTC, then correct once with the offset
    // at the guess (right across a daylight-saving change, except inside the skipped or repeated hour, where either
    // reading is within a second's ambiguity of what PHP picks).
    const fmt = zoneFormat(tz);
    const first = wall / 1000 - zoneOffset(fmt, wall);
    t = wall / 1000 - zoneOffset(fmt, first * 1000);
  }
  return now - t <= FRESH_SECONDS && t - now <= FRESH_SECONDS;
}

// The course id as a positive safe integer (a JSON number or a digit string), or null.
function courseId(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d{1,15}$/.test(v) ? Number(v) : NaN;
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

// The candidate id as text, trimmed, or null: a string, or a number that is a safe integer; nothing else.
function candidateId(v: unknown): string | null {
  if (typeof v !== "string" && !(typeof v === "number" && Number.isSafeInteger(v))) return null;
  const s = String(v).trim();
  return s && s.length <= MAX_CANDIDATE ? s : null;
}

async function sha256Hex(b: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", b));
  return Array.from(d, (b) => b.toString(16).padStart(2, "0")).join("");
}

// POST /auth/nsdc/login.php on Learn, or null for any other path. A good, fresh, unseen payload starts a Learn session
// (method "nsdc", courses from the roster by NSDC id, or none) and redirects to the course; anything wrong gives the
// sign-in page asking the learner to go back to eSkill India. `courseInCopy` says whether a course is in the current copy
// (Task 12 passes the urlmap check); it is required so a missing wiring can't send learners to pages that aren't there.
export async function handleNsdc(
  req: Request, env: Env, now: number, _ctx: { waitUntil(p: Promise<unknown>): void },
  courseInCopy: (id: number) => Promise<boolean>,
): Promise<Response | null> {
  if (new URL(req.url).pathname !== NSDC_PATH) return null;
  if (req.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST", ...NO_STORE } });
  if (!env.SESSION_SECRET || !env.ROSTER_PEPPER) return unavailablePage("learn", UNAVAILABLE);
  const refuse = () => signInPage("learn", "/", RETURN_MSG, googleEnabled(env));
  try {
    const ip = clientIp(req);
    if (!(await guardCall<{ ok: boolean }>(env, `ip:learn:${ip}`, "hit", { limits: VERIFY_LIMITS })).ok) return slowDownPage("learn", 600);
    const field = await readForm(req);
    if (!field) return plain(413, "Request too large");
    const payload = field("encrypt_data");
    if (!payload) return refuse();
    let material: { key: Uint8Array; iv: Uint8Array };
    try {
      material = keyMaterial(env.NSDC_KEY, env.NSDC_IV);
    } catch {
      console.error("nsdc key config invalid");
      return refuse();
    }
    let ct: Uint8Array, data: Record<string, unknown>;
    try {
      ct = ciphertext(payload);
      data = await decryptBytes(ct, material.key, material.iv);
    } catch (e) {
      console.error("nsdc payload refused:", typeName(e));
      return refuse();
    }
    const candidate = candidateId(data.candidate_id);
    const course = courseId(data.kp_course_id);
    if (!nsdcFresh(data.time_stamp as string, now, env.NSDC_TIMEZONE ?? "UTC") || candidate === null || course === null) return refuse();
    if (!(await guardCall<{ first: boolean }>(env, `nsdc:${await sha256Hex(ct)}`, "once", { ttl: REPLAY_TTL })).first) return refuse();
    if (!(await courseInCopy(course))) return nsdcNoAccountPage("learn");
    const r = await startSession(env, "learn", "nsdc", null, candidate, now, { ip, next: `/course/view.php?id=${course}` });
    return r instanceof Response ? r : refuse();
  } catch (e) {
    console.error("nsdc sign-in failed:", typeName(e));
    return unavailablePage("learn", UNAVAILABLE);
  }
}
