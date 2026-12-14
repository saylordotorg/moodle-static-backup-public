// The sign-in pages and the small pages around them. Every value put into the HTML goes through escapeHtml (attributes are
// always double-quoted, which escapeHtml covers). Every page is uncached, noindex and sends no Referer.
import { escapeHtml } from "./banner";
import type { Site } from "./types";

export const SITE_NAMES: Record<Site, string> = { learn: "Saylor Learn", degrees: "Saylor University" };
const ESKILL_NOTE = "eSkill India learners: please open your course from eSkill India.";
// Google's standard "Sign in with Google" button (light theme: white, #747775 border, the four-color G), the one Learn and Degrees
// show. Inline SVG, so the page's CSP (default-src 'none') needs no image or font source.
const GOOGLE_G = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" aria-hidden="true">` +
  `<path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/>` +
  `<path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/>` +
  `<path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/>` +
  `<path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>`;
const CODE_SENT = "If that address can sign in here, we've sent a code. It expires in 10 minutes.";

// Learn's look (Tom, 2026-11-05): navy #152233, orange #f87c12, Open Sans text, Raleway headings, the navy header with the logo
// drawn white that the copy pages have. Navy text on orange buttons: white on #f87c12 is 2.7:1 and fails WCAG AA (as the copy's stylesheet).
const CSS = `body{margin:0;background:#fafbfc;color:#1d2125;font:16px/1.55 "Open Sans",Arial,sans-serif}
header{background:#152233;height:64px;padding:0 16px;display:flex;align-items:center;gap:12px;box-shadow:0 2px 6px rgba(0,0,0,.25)}
header img{height:36px;width:auto;display:block;filter:brightness(0) invert(1)}header span{font-size:13px;font-weight:600;color:#152233;background:#f87c12;border-radius:12px;padding:2px 10px}
main{max-width:28rem;margin:2.5rem auto;padding:2rem;background:#fff;border:1px solid #e5e7eb;border-left:6px solid #f87c12;border-radius:8px;box-shadow:0 2px 8px rgba(21,34,51,.06)}
h1,h2{font-family:Raleway,"Open Sans",Arial,sans-serif;font-weight:700;color:#152233}h1{font-size:1.7rem;margin:0 0 .75rem}h2{font-size:1.25rem}
label{display:block;font-weight:600;color:#152233;margin:1rem 0 .3rem}
input{box-sizing:border-box;width:100%;padding:.65rem .8rem;font:inherit;background:#f1f3f6;border:1px solid #d7dfe3;border-radius:6px}
input:focus{outline:none;border-color:#f87c12;box-shadow:0 0 0 3px #fff1e6;background:#fff}
button,.btn{display:block;box-sizing:border-box;width:100%;margin-top:1rem;padding:.7rem;font:inherit;font-weight:700;text-align:center;
border:0;border-radius:10px;background:#f87c12;color:#152233;cursor:pointer;text-decoration:none}button:hover,.btn:hover{filter:brightness(.94)}
.link{background:none;color:#152233;padding:0;width:auto;margin:0;font-weight:600;text-decoration:underline;border-radius:0}
a{color:#152233}.err{background:#fde8e8;border-left:4px solid #db3448;padding:.5rem .75rem;border-radius:4px}.muted{color:#5f6874;font-size:.9rem}
.gsi{display:flex;align-items:center;justify-content:center;gap:10px;box-sizing:border-box;width:100%;height:40px;margin-top:1rem;padding:0 12px;
background:#fff;color:#1f1f1f;border:1px solid #747775;border-radius:4px;font:500 14px/20px Roboto,Arial,sans-serif;letter-spacing:.25px;text-decoration:none}
.gsi:hover{background:#f8f9fa}.gsi svg{width:18px;height:18px;flex:none}
ul{padding-left:1.2rem}li{margin:.4rem 0}@media (max-width:30rem){main{margin:0;border-radius:0;border-width:0 0 0 6px;box-shadow:none}}`;

// The fonts the copy pages load too. The logo is the build's own (/_backup/assets/logo.svg), served without sign-in.
const FONTS = `<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Open+Sans:wght@400;600;700&family=Raleway:wght@600;700&display=swap">`;

function page(title: string, body: string, status = 200, extra: Record<string, string> = {}): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta name="robots" content="noindex"><title>${escapeHtml(title)}</title>${FONTS}<style>${CSS}</style></head><body>` +
    `<header><img src="/_backup/assets/logo.svg" alt="Saylor University" height="36"><span>Backup copy</span></header><main>${body}</main></body></html>`;
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex", "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; " +
        "img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      ...extra,
    },
  });
}
const hidden = (name: string, value: string) => `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`;
const errorBox = (error?: string) => (error ? `<p class="err" role="alert">${escapeHtml(error)}</p>` : "");

// `google` is true only when both GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are set (the caller checks the env).
export function signInPage(site: Site, next: string, error?: string, google = false): Response {
  const name = SITE_NAMES[site];
  const intro = site === "learn" ? "New to Saylor? You can use the backup with just your email." : "For enrolled Saylor University students.";
  const g = google
    ? `<a class="gsi" href="/_backup/auth/google?next=${escapeHtml(encodeURIComponent(next))}">${GOOGLE_G}<span>Sign in with Google</span></a>` +
      `<p class="muted">Or get a code by email:</p>`
    : "";
  return page(`Sign in: ${name}`,
    `<h1>Sign in to ${escapeHtml(name)}</h1><p>${escapeHtml(intro)}</p>${errorBox(error)}${g}` +
    `<form method="post" action="/_backup/auth/email">${hidden("next", next)}` +
    `<label for="email">Email address</label><input id="email" name="email" type="email" autocomplete="email" maxlength="320" required>` +
    `<button type="submit">Email me a code</button></form>` +
    (site === "learn" ? `<p class="muted">${escapeHtml(ESKILL_NOTE)}</p>` : ""),
    error ? 400 : 200);
}

// The answer to every code request, whether or not a code went out. `email` is the address as typed, carried in the
// form so the code can be checked against it.
export function checkEmailPage(site: Site, next: string, email: string, error?: string): Response {
  return page(`Check your email: ${SITE_NAMES[site]}`,
    `<h1>Check your email</h1><p>${escapeHtml(CODE_SENT)}</p>${errorBox(error)}` +
    `<form method="post" action="/_backup/auth/code">${hidden("next", next)}${hidden("email", email)}` +
    `<label for="code">6-digit code</label><input id="code" name="code" type="text" inputmode="numeric" autocomplete="one-time-code" ` +
    `pattern="[0-9]{6}" maxlength="6" required><button type="submit">Sign in</button></form>` +
    `<form method="post" action="/_backup/auth/email">${hidden("next", next)}${hidden("email", email)}` +
    `<p class="muted">Didn't get it? Check your spam folder, or <button type="submit" class="link">send a new code</button>.</p></form>`,
    error ? 400 : 200);
}

// Degrees: one address, several accounts. Only first names are shown; two the same are numbered.
export function pickAccountPage(site: Site, next: string, accounts: { u: number; f: string }[], token: string): Response {
  const seen = new Map<string, number>();
  for (const a of accounts) seen.set(a.f, (seen.get(a.f) ?? 0) + 1);
  const n = new Map<string, number>();
  const buttons = accounts.map((a) => {
    const i = (n.get(a.f) ?? 0) + 1;
    n.set(a.f, i);
    const label = (seen.get(a.f) ?? 0) > 1 ? `${a.f} (${i})` : a.f;
    return `<button type="submit" name="u" value="${escapeHtml(String(a.u))}">${escapeHtml(label)}</button>`;
  }).join("");
  return page(`Choose your account: ${SITE_NAMES[site]}`,
    `<h1>Choose your account</h1><p>This email address belongs to more than one account. Which one is yours?</p>` +
    `<form method="post" action="/_backup/auth/pick">${hidden("next", next)}${hidden("token", token)}${buttons}</form>`);
}

export function notEnrolledPage(site: Site): Response {
  return page(`Not enrolled: ${SITE_NAMES[site]}`,
    `<h1>You're not enrolled in this course.</h1><p><a href="/">Go to my courses</a></p>`, 403);
}

export const TOO_MANY_TRIES = "There have been too many sign-in tries. Please wait a few minutes and try again.";

// `msg` is the reason shown; sign-in uses the default, the failover gate its own page-rate message.
export function slowDownPage(site: Site, retryAfter: number, msg: string = TOO_MANY_TRIES): Response {
  const s = Math.max(1, Math.ceil(retryAfter));
  return page(`Please wait: ${SITE_NAMES[site]}`,
    `<h1>Please slow down</h1><p>${escapeHtml(msg)}</p>`,
    429, { "Retry-After": String(s) });
}

export function degreesHomePage(site: Site, firstName: string, courses: { id: number; name: string; short: string }[]): Response {
  const list = courses.length
    ? `<ul>${courses.map((c) => `<li><a href="/course/view.php?id=${escapeHtml(String(c.id))}">${escapeHtml(c.name)}</a> <span class="muted">${escapeHtml(c.short)}</span></li>`).join("")}</ul>`
    : `<p>None of your courses are in the backup copy. They'll be back when the main site returns.</p>`;
  return page(`My courses: ${SITE_NAMES[site]}`,
    `<h1>Hi ${escapeHtml(firstName)}</h1><h2>My courses</h2>${list}<p class="muted"><a href="/_backup/auth/signout">Sign out</a></p>`);
}

export function unavailablePage(site: Site, msg: string): Response {
  return page(`Unavailable: ${SITE_NAMES[site]}`, `<h1>${escapeHtml(SITE_NAMES[site])}</h1><p>${escapeHtml(msg)}</p>`, 503, { "Retry-After": "300" });
}

export function nsdcNoAccountPage(site: Site): Response {
  return page(`Sign in: ${SITE_NAMES[site]}`,
    `<h1>${escapeHtml(SITE_NAMES[site])}</h1><p>Your Saylor account will be ready when the main site is back.</p>`);
}

export function googleNoMatchPage(): Response {
  return page(`Sign in: ${SITE_NAMES.degrees}`,
    `<h1>${escapeHtml(SITE_NAMES.degrees)}</h1><p>We couldn't find a Saylor University Degrees account for this Google account.</p>` +
    `<p><a href="/">Try another way to sign in</a></p>`);
}
