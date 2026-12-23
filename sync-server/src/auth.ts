/**
 * Email sign-in for BrewLM Sync, built for a desktop app that can't receive a
 * browser redirect:
 *
 *   1. The app POSTs /v1/auth/start { email } and gets a secret pending id
 *      plus a 4-digit code to show. The email gets a one-time link.
 *   2. The link opens a page that shows the same code and a "Yes, sign in"
 *      button. Opening the link alone never signs anyone in, because email
 *      security scanners open links; and matching codes stop someone else's
 *      sign-in attempt from being approved by accident.
 *   3. The app polls /v1/auth/poll { pendingId } and receives a session token
 *      once, after the button was pressed.
 *
 * Only SHA-256 hashes of the pending id, link token and session are stored.
 *
 * Abuse: new accounts can't use throwaway inboxes (disposable.ts), a free
 * trial is given once per inbox (inboxOf: a.b+x@gmail.com is ab@gmail.com),
 * sign-in emails are limited per address, per network (an IPv6 /64 counts as
 * one), and for everyone together per hour, and with TURNSTILE_SITE_KEY
 * and TURNSTILE_SECRET set the confirm page asks for a Cloudflare Turnstile
 * check, verified here before the sign-in is approved.
 */
import { isDisposableEmail } from "./disposable";
import { sendSignInEmail } from "./email";
import { ANON, chargeTo, costBudgets, ipKey, MAX_DEVICES } from "./limits";
import { signupsPaused } from "./syncGuard";

export const SIGN_IN_TTL_MS = 15 * 60 * 1000;
export const TRIAL_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_SIGN_INS_PER_HOUR = 5;
/** Per network address, across emails: stops the server being used to spam people. */
const MAX_SIGN_INS_PER_IP_HOUR = 20;
/** The same over 24 hours: one person, or one network, can't use up the day's emails. */
export const MAX_SIGN_INS_PER_DAY = 15;
export const MAX_SIGN_INS_PER_IP_DAY = 50;
/**
 * Sign-in emails to addresses without an account, all together, per hour:
 * above real use, and low enough that a flood of made-up addresses can't use
 * up Resend's daily allowance (100 a day on the free plan). Sign-ins for
 * existing accounts and the admin's alert emails don't count here and keep
 * the rest. Raise both with a bigger Resend plan.
 */
export const MAX_SIGN_INS_PER_HOUR_ALL = 30;
/** The same over the last 24 hours, so a slow, steady flood can't use up the day either. */
export const MAX_SIGN_INS_PER_DAY_ALL = 60;
/** A session unused this long stops working (each use extends it). */
export const SESSION_IDLE_MS = 90 * 24 * 60 * 60 * 1000;
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,63}$/;

export interface User {
  id: string;
  email: string;
  created_at: number;
  trial_ends_at: number;
}

const enc = new TextEncoder();

/** The inbox behind an address: a.b+x@gmail.com and ab@googlemail.com are one person. */
export function inboxOf(email: string): string {
  const at = email.lastIndexOf("@");
  let name = email.slice(0, at).toLowerCase();
  let domain = email.slice(at + 1).toLowerCase();
  if (name.indexOf("+") > 0) name = name.slice(0, name.indexOf("+"));
  if (domain === "googlemail.com") domain = "gmail.com";
  if (domain === "gmail.com") name = name.replaceAll(".", "");
  return `${name}@${domain}`;
}

/** Does the request carry ADMIN_TOKEN (compared in constant time)? Never true when it isn't set. */
export function isAdmin(req: Request, env: Env): boolean {
  const token = env.ADMIN_TOKEN;
  const given = req.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
  return !!token && given.length === token.length && crypto.subtle.timingSafeEqual(enc.encode(given), enc.encode(token));
}

export async function sha256(s: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function randomToken(): string {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

export function page(title: string, body: string): Response {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)} · BrewLM</title>
<style>
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#faf6f1;color:#2a1d14;font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
  main{max-width:420px;margin:24px;padding:32px;background:#fff;border:1px solid #eadfd3;border-radius:18px;text-align:center}
  h1{font-size:20px;margin:0 0 10px} p{color:#6b5a4d;margin:8px 0}
  .code{font:700 30px/1 ui-monospace,Menlo,monospace;letter-spacing:.3em;color:#2a1d14;margin:18px 0}
  button{margin-top:16px;border:0;border-radius:999px;background:#c2410c;color:#fff;font:600 15px sans-serif;padding:11px 22px;cursor:pointer}
  @media (prefers-color-scheme:dark){body{background:#1b1410;color:#f3e9df}main{background:#241a14;border-color:#3a2c22}p{color:#bfae9f}.code{color:#f3e9df}}
</style></head><body><main>${body}</main></body></html>`,
    { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-frame-options": "DENY" } }
  );
}

/** POST /v1/auth/start { email } → { pendingId, code, expiresAt } */
export async function startSignIn(req: Request, env: Env): Promise<Response> {
  const body = await req.json<{ email?: unknown }>().catch(() => ({}) as { email?: unknown });
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  if (!EMAIL_RE.test(email)) return json({ error: "That doesn't look like an email address." }, 400);
  const now = Date.now();
  const hourAgo = now - 60 * 60 * 1000;
  const rawIp = req.headers.get("cf-connecting-ip") ?? "";
  const ip = rawIp ? ipKey(rawIp) : "";
  // A burst from one network stops here, before the database.
  if (ip && !(await env.ACCOUNT_RATE.limit({ key: `signin:${ip}` })).success)
    return json({ error: "Too many sign-in emails. Try again in an hour." }, 429);
  const known = !!(await env.DB.prepare("SELECT 1 AS x FROM users WHERE email = ?").bind(email).first());
  if (!known) {
    // Throwaway inboxes can't start new accounts (each would be a fresh trial); existing ones still sign in.
    if (isDisposableEmail(email))
      return json({ error: "Please use a permanent email address. Temporary inboxes can't be used for BrewLM accounts." }, 400);
    // The sync guard stops new sign-ups when far more arrive than usual (syncGuard.ts).
    if (await signupsPaused(env, now))
      return json({ error: "BrewLM isn't taking new sign-ups for a little while. Try again tomorrow." }, 503);
  }
  // Each count reads only the rows it counts (sign_ins_email, sign_ins_ip, sign_ins_created).
  const recent = await env.DB.prepare(
    `SELECT (SELECT count(*) FROM sign_ins WHERE email = ?1 AND created_at > ?3) AS byEmail,
            (SELECT count(*) FROM sign_ins WHERE ip = ?2 AND ip != '' AND created_at > ?3) AS byIp,
            (SELECT count(*) FROM sign_ins WHERE created_at > ?3 AND known = 0) AS byAll,
            (SELECT count(*) FROM sign_ins WHERE created_at > ?4 AND known = 0) AS byAllDay,
            (SELECT count(*) FROM sign_ins WHERE email = ?1 AND created_at > ?4) AS byEmailDay,
            (SELECT count(*) FROM sign_ins WHERE ip = ?2 AND ip != '' AND created_at > ?4) AS byIpDay`
  )
    .bind(email, ip, hourAgo, now - 24 * 60 * 60 * 1000)
    .first<{ byEmail: number; byIp: number; byAll: number; byAllDay: number; byEmailDay: number; byIpDay: number }>();
  if ((recent?.byEmail ?? 0) >= MAX_SIGN_INS_PER_HOUR || (recent?.byIp ?? 0) >= MAX_SIGN_INS_PER_IP_HOUR)
    return json({ error: "Too many sign-in emails. Try again in an hour." }, 429);
  if ((recent?.byEmailDay ?? 0) >= MAX_SIGN_INS_PER_DAY || (recent?.byIpDay ?? 0) >= MAX_SIGN_INS_PER_IP_DAY)
    return json({ error: "Too many sign-in emails today. Try again tomorrow." }, 429);
  // The cap for everyone counts addresses without an account only: existing accounts can't be locked out by a flood of made-up ones.
  if (!known && ((recent?.byAll ?? 0) >= MAX_SIGN_INS_PER_HOUR_ALL || (recent?.byAllDay ?? 0) >= MAX_SIGN_INS_PER_DAY_ALL)) {
    console.warn(`auth: ${recent?.byAll} new-address sign-in emails this hour, ${recent?.byAllDay} today; refusing more`);
    return json({ error: "BrewLM is getting a lot of sign-ins right now. Try again in a little while." }, 429);
  }
  // Only a request that sends an email is charged to the sign-in budget, so
  // traffic that sends none can't use it up and lock everyone out (limits.ts).
  if (!(await chargeTo(env, ANON, costBudgets(env).anon)))
    return json({ error: "Signing in is paused for a while. Devices already signed in keep syncing; try again later." }, 503);
  // Old attempts are no use to anyone; keep the table small.
  await env.DB.prepare("DELETE FROM sign_ins WHERE created_at < ?").bind(now - 24 * 60 * 60 * 1000).run();

  const pendingId = randomToken();
  const token = randomToken();
  const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 10000).padStart(4, "0");
  const expiresAt = now + SIGN_IN_TTL_MS;
  await env.DB.prepare(
    "INSERT INTO sign_ins (pending_hash, token_hash, email, code, created_at, expires_at, ip, known) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
  )
    .bind(await sha256(pendingId), await sha256(token), email, code, now, expiresAt, ip, known ? 1 : 0)
    .run();

  const link = `${env.PUBLIC_URL.replace(/\/$/, "")}/v1/auth/verify?token=${encodeURIComponent(token)}`;
  await sendSignInEmail(env, email, link, code);
  return json({ pendingId, code, expiresAt });
}

async function pendingByToken(env: Env, token: string) {
  return env.DB.prepare("SELECT * FROM sign_ins WHERE token_hash = ?")
    .bind(await sha256(token))
    .first<{ email: string; code: string; expires_at: number; approved_at: number | null; consumed_at: number | null }>();
}

const TURNSTILE_ACTION = "signin";

/** Turnstile on the confirm page: on only with both its keys set. */
function turnstileOn(env: Env): boolean {
  return !!env.TURNSTILE_SITE_KEY && !!env.TURNSTILE_SECRET;
}

/**
 * Cloudflare's verdict on the confirm page's Turnstile token: it must pass,
 * for this page's action, on this server's own hostname. Fails closed when
 * Cloudflare can't be reached. Tokens are single-use; the form posts once.
 */
export async function passesTurnstile(env: Env, token: string, ip: string): Promise<boolean> {
  if (!token || token.length > 2048) return false;
  const hostname = new URL(env.PUBLIC_URL).hostname;
  try {
    const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      signal: AbortSignal.timeout(10_000),
      body: new URLSearchParams({ secret: env.TURNSTILE_SECRET, response: token, ...(ip ? { remoteip: ip } : {}) }),
    });
    if (!r.ok) throw new Error(`siteverify ${r.status}`);
    const result = await r.json<{ success?: boolean; action?: string; hostname?: string }>();
    return result.success === true && result.action === TURNSTILE_ACTION && result.hostname === hostname;
  } catch (e) {
    console.error(`turnstile: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
}

function confirmPage(env: Env, row: { email: string; code: string }, token: string, note = ""): Response {
  const turnstile = turnstileOn(env);
  return page(
    "Sign in",
    `${turnstile ? `<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>` : ""}
     <h1>Sign in to BrewLM?</h1>
     <p>as <b>${escapeHtml(row.email)}</b></p>
     <p>Check that BrewLM is showing this code:</p>
     <div class="code">${escapeHtml(row.code)}</div>
     ${note ? `<p style="color:#c2410c">${escapeHtml(note)}</p>` : ""}
     <form method="post"><input type="hidden" name="token" value="${escapeHtml(token)}">${
       turnstile
         ? `<div class="cf-turnstile" data-sitekey="${escapeHtml(env.TURNSTILE_SITE_KEY)}" data-action="${TURNSTILE_ACTION}" style="margin-top:14px"></div>`
         : ""
     }<button type="submit">Yes, sign in</button></form>
     <p style="font-size:13px;margin-top:18px">Didn't try to sign in? Close this page; nothing happens.</p>`
  );
}

/**
 * Where the button leads. A plain page at its own address: answering the form
 * itself made Safari ask to send the form again each time it reopened the tab.
 */
export const seeOther = (path: string) => new Response(null, { status: 303, headers: { location: path, "cache-control": "no-store" } });

export function signInDone(): Response {
  return page("Signed in", `<h1>You're signed in</h1><p>You can close this page and return to BrewLM.</p>`);
}

/** GET shows the confirm page; POST (the button) approves and moves on. */
export async function verifySignIn(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const form = req.method === "POST" ? await req.formData() : null;
  const token = form ? String(form.get("token") ?? "") : (url.searchParams.get("token") ?? "");
  const row = token ? await pendingByToken(env, token) : null;
  // The button pressed twice, or after the app already picked the sign-in up.
  if (form && row?.approved_at) return seeOther("/v1/auth/done");
  if (!row || row.expires_at <= Date.now() || row.consumed_at)
    return form && token ? seeOther(`/v1/auth/verify?token=${encodeURIComponent(token)}`) : page("Link expired", `<h1>This link has expired</h1><p>Start signing in again from BrewLM.</p>`);
  if (row.approved_at) return signInDone();

  if (!form)
    return confirmPage(
      env,
      row,
      token,
      url.searchParams.has("retry") ? "The check above didn't go through. Wait for it to finish, then press the button again." : ""
    );
  if (turnstileOn(env)) {
    const answer = String(form.get("cf-turnstile-response") ?? "");
    if (!(await passesTurnstile(env, answer, req.headers.get("cf-connecting-ip") ?? "")))
      return seeOther(`/v1/auth/verify?retry=1&token=${encodeURIComponent(token)}`);
  }

  await env.DB.prepare("UPDATE sign_ins SET approved_at = ? WHERE token_hash = ? AND approved_at IS NULL")
    .bind(Date.now(), await sha256(token))
    .run();
  return seeOther("/v1/auth/done");
}

/** POST /v1/auth/poll { pendingId } → { status: "pending" | "expired" } or, once, { status: "ok", session, email, vault } */
export async function pollSignIn(req: Request, env: Env): Promise<Response> {
  const body = await req.json<{ pendingId?: unknown }>().catch(() => ({}) as { pendingId?: unknown });
  if (typeof body.pendingId !== "string") return json({ error: "bad pendingId" }, 400);
  const pendingHash = await sha256(body.pendingId);
  const row = await env.DB.prepare("SELECT * FROM sign_ins WHERE pending_hash = ?")
    .bind(pendingHash)
    .first<{ email: string; expires_at: number; approved_at: number | null; consumed_at: number | null }>();
  const now = Date.now();
  if (!row || row.consumed_at || row.expires_at <= now) return json({ status: "expired" });
  if (!row.approved_at) return json({ status: "pending" });

  // Approved: consume it (once), create the account on first sign-in, open a session.
  const claimed = await env.DB.prepare("UPDATE sign_ins SET consumed_at = ? WHERE pending_hash = ? AND consumed_at IS NULL")
    .bind(now, pendingHash)
    .run();
  if (claimed.meta.changes !== 1) return json({ status: "expired" });
  // One free trial per inbox: another account at the same inbox starts without one.
  const inbox = inboxOf(row.email);
  await env.DB.prepare(
    `INSERT OR IGNORE INTO users (id, email, inbox, created_at, trial_ends_at)
     SELECT ?1, ?2, ?3, ?4, CASE WHEN EXISTS (SELECT 1 FROM users WHERE inbox = ?3) THEN ?4 ELSE ?5 END`
  )
    .bind(crypto.randomUUID(), row.email, inbox, now, now + TRIAL_MS)
    .run();
  const user = (await env.DB.prepare("SELECT * FROM users WHERE email = ?").bind(row.email).first<User>())!;
  const session = randomToken();
  await env.DB.prepare("INSERT INTO sessions (token_hash, user_id, created_at, last_used_at) VALUES (?, ?, ?, ?)")
    .bind(await sha256(session), user.id, now, now)
    .run();
  // At most MAX_DEVICES signed in: the device unused for longest is signed out.
  await env.DB.prepare(
    `DELETE FROM sessions WHERE user_id = ?1 AND token_hash NOT IN
       (SELECT token_hash FROM sessions WHERE user_id = ?1 ORDER BY last_used_at DESC, created_at DESC LIMIT ?2)`
  )
    .bind(user.id, MAX_DEVICES)
    .run();
  return json({ status: "ok", session, email: user.email, vault: user.id });
}

/** The signed-in user for a request's bearer token, or null. */
export async function userForSession(env: Env, bearer: string): Promise<User | null> {
  if (!bearer) return null;
  const hash = await sha256(bearer);
  const user = await env.DB.prepare(
    "SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.last_used_at > ?"
  )
    .bind(hash, Date.now() - SESSION_IDLE_MS)
    .first<User>();
  if (user) {
    // Touch at most hourly: cheap enough, and enough to spot stale sessions later.
    await env.DB.prepare("UPDATE sessions SET last_used_at = ? WHERE token_hash = ? AND last_used_at < ?")
      .bind(Date.now(), hash, Date.now() - 60 * 60 * 1000)
      .run();
  }
  return user;
}

/** DELETE /v1/auth/session — sign this device out. */
export async function signOut(env: Env, bearer: string): Promise<Response> {
  await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256(bearer)).run();
  return new Response(null, { status: 204 });
}
