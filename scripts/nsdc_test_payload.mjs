#!/usr/bin/env node
// A test payload for the Worker's NSDC handoff (POST /auth/nsdc/login.php), for the sign-in drill (the internal runbook (not in this public copy), 5D).
//
//   node scripts/nsdc_test_payload.mjs <keyB64> <ivB64> <candidate_id> <course_id>
//
// Prints one line, `encrypt_data=<url-encoded base64>`, ready for `curl -d "$(node scripts/nsdc_test_payload.mjs ...)"`.
// It builds the JSON the Worker reads (candidate_id, kp_course_id, time_stamp as the current UTC time) and encrypts it the
// way PHP's openssl_encrypt($json, 'AES-256-CBC', base64_decode($key), 0, base64_decode($iv)) does: AES-256-CBC with PKCS7
// padding, base64 of the ciphertext. The key (32 bytes) and IV (16 bytes) are base64 text, like the auth_nsdc settings.
//
// TEST KEY MATERIAL ONLY. Make a throwaway pair for the drill (`openssl rand -base64 32`, `openssl rand -base64 16`) and
// deploy it to the test Worker with --var for that one deploy. This script is not for the real NSDC key, never put that
// on a command line, and nothing here prints the key or the IV.
import { createCipheriv } from "node:crypto";
import { fileURLToPath } from "node:url";

const B64 = /^[A-Za-z0-9+/]+={0,2}$/;

// The bytes of a base64 argument, or an Error that names the argument and what's wrong (never its value).
function material(name, text, length) {
  if (!B64.test(text ?? "")) throw new Error(`${name} must be base64 text`);
  const bytes = Buffer.from(text, "base64");
  if (bytes.length !== length) throw new Error(`${name} must decode to ${length} bytes, not ${bytes.length}`);
  return bytes;
}

// "YYYY-MM-DD HH:MM:SS", the UTC wall clock: how NSDC writes time_stamp (the Worker reads it in NSDC_TIMEZONE, UTC by default).
export const stamp = (ms) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");

// The `encrypt_data=...` line for a form post. Throws an Error with a plain message on a bad argument.
export function payloadLine(keyB64, ivB64, candidateId, courseId, nowMs = Date.now()) {
  const key = material("key", keyB64, 32), iv = material("iv", ivB64, 16);
  const candidate = String(candidateId ?? "").trim();
  if (!candidate || candidate.length > 128) throw new Error("candidate_id must be 1 to 128 characters");
  if (!/^[1-9]\d{0,14}$/.test(String(courseId ?? ""))) throw new Error("course_id must be a positive whole number");
  const json = JSON.stringify({ candidate_id: candidate, kp_course_id: Number(courseId), time_stamp: stamp(nowMs) });
  const cipher = createCipheriv("aes-256-cbc", key, iv);   // PKCS7 padding is the default
  const encrypted = Buffer.concat([cipher.update(json, "utf8"), cipher.final()]).toString("base64");
  return `encrypt_data=${encodeURIComponent(encrypted)}`;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [keyB64, ivB64, candidateId, courseId, ...extra] = process.argv.slice(2);
  try {
    if (extra.length || courseId === undefined) throw new Error("expected four arguments");
    console.log(payloadLine(keyB64, ivB64, candidateId, courseId));
  } catch (e) {
    console.error(`error: ${e.message}`);
    console.error("usage: node scripts/nsdc_test_payload.mjs <keyB64> <ivB64> <candidate_id> <course_id>");
    process.exit(2);
  }
}
