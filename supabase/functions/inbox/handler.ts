// @ts-nocheck
// Vaulted ⇄ Glyn's Gmail (v1.46.0; in v1.45.0 a Google script posted PDFs here instead). Vaulted signs in to
// Gmail itself, read-only, with the Google app Calendar uses (its keys are in cal_config), and every 30 minutes:
//   • lists his new emails in Post (mail_items: sender, subject and the start of the text; 60 days kept),
//   • keeps Xero's payslips (unlocked with the password in inbox_config) and PDFs from the providers in his
//     Policies in the private inbox bucket and inbox_items: his phone saves the payslips and files the documents,
//   • reads JLI's rota ("Your Shift Schedule - Week N") into work_shifts, which his phone puts in the calendar
//     (from JLI's system, from his manager's own address since Week 51, or forwarded by him: v1.47.3),
//   • sends JLI's timesheets ("Your Timesheet Summary") to /api/timesheet, as his old timesheet script did.
// His phone has Claude read each email for Post's flags. Nothing is ever sent, changed or deleted in Gmail.
//
// GET  …/inbox/callback?code=…&state=…          Google sends Glyn back here after he agrees
// POST …/inbox {action:"status"}                  the setup (no secrets)
// POST …/inbox {action:"check"}                   look for new emails now (at most once a minute)
// POST …/inbox {action:"read", id}                an email's text, for Post (two-step)
// POST …/inbox {action:"thread", thread}          an email's whole conversation, for Post (two-step, v1.48.0)
// POST …/inbox {action:"link"}                    the Google sign-in address (two-step)
// POST …/inbox {action:"unlink"}                  forget the sign-in and Post's list (two-step)
// POST …/inbox {action:"timesheet_key", token}    the timesheet secret from his phone (two-step)
// POST …/inbox {action:"cron"} + x-cron-key       from the database scheduler, every 30 minutes
//
// Glyn only (profiles.role 'owner'). Google's access is never revoked here: grants are per Google account and
// project, so revoking would sign him out of Calendar and Vitals' Google Health too.

import { PDFDocument, PDFDict, PDFArray, PDFRef, PDFString, PDFHexString } from "npm:@cantoo/pdf-lib@2.11.1";

export const APP_URL = "https://pay-calculator-iota.vercel.app";
const AUTH = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN = "https://oauth2.googleapis.com/token";
const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me";
export const SCOPE = "https://www.googleapis.com/auth/gmail.readonly";
const STATE_MINUTES = 20;                  // a sign-in must finish within this
const DAY = 86400000;
export const KEEP_DAYS = 60;               // Post keeps emails this long
const FIRST_DAYS = 14;                     // the first look goes this far back
const OVERLAP_S = 3600;                    // each look starts an hour before the last one ended
export const MAX_NEW = 80;                 // new emails taken in one run (any more, the next run)
const CHECK_GAP_MS = 60000;                // "Check now" at most this often
const LOCK_MS = 170000;                    // a run holds its lock at most this long
const MAX_BYTES = 12 * 1024 * 1024;        // PDFs bigger than this are left for adding by hand
const EXCERPT = 1500;                      // characters of each email kept for Claude's read
const READ_MAX = 30000;                    // characters of an email sent to Post's reading sheet
const THREAD_MAX = 20;                     // messages of one conversation sent to Post (the latest)
const THREAD_TEXT = 8000;                  // characters of each earlier message in it (the newest gets READ_MAX)
const QUOTE_MAX = 8000;                    // characters of the quoted text under a message
const LINKS_MAX = 15;                      // links listed under a message
const TS_MARGIN_MS = 6 * 3600000;          // timesheets from this long before Gmail was linked still go
// Web domains that aren't one company's (matching them would take in everyone's emails).
const SHARED_DOMAINS = ["gov.uk", "gov.wales", "nhs.uk", "google.com", "gmail.com", "outlook.com", "hotmail.com", "yahoo.com", "icloud.com", "apple.com"];
// Provider names too short or general to match senders on.
const PLAIN_NAMES = ["mot", "dvla", "hmrc", "council", "tax", "other"];

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
const backToApp = result => new Response(null, { status: 302, headers: { Location: `${APP_URL}/?mail=${result}` } });
const iso = ms => new Date(ms).toISOString();
const enc = encodeURIComponent;
const cut = (s, n = 300) => (s == null || s === "" ? null : String(s).slice(0, n));
const sleep = ms => new Promise(r => setTimeout(r, ms));

export class Dead extends Error {}         // the sign-in has run out or been taken back: connect again
export class MailError extends Error { constructor(code, msg) { super(msg || code); this.code = code; } }

// ── Supabase (service key) ──────────────────────────────────────────────────
function key(kind) {
  const env = globalThis.Deno.env;
  try { const all = JSON.parse(env.get(kind === "secret" ? "SUPABASE_SECRET_KEYS" : "SUPABASE_PUBLISHABLE_KEYS") || "{}"); if (all.default) return all.default; } catch (_) { /* fall back */ }
  return env.get(kind === "secret" ? "SUPABASE_SERVICE_ROLE_KEY" : "SUPABASE_ANON_KEY");
}
const base = () => globalThis.Deno.env.get("SUPABASE_URL");
function adminHeaders(extra = {}) {
  const k = key("secret");
  const h = { apikey: k, ...extra };
  if (k && k.startsWith("eyJ")) h.Authorization = `Bearer ${k}`;   // legacy JWT keys also go in Authorization
  return h;
}
async function db(method, path, body, prefer) {
  const res = await fetch(`${base()}/rest/v1/${path}`, { method, headers: adminHeaders({ "Content-Type": "application/json", ...(prefer ? { Prefer: prefer } : {}) }), body: body == null ? undefined : JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`db ${method} ${path.split("?")[0]} ${res.status}: ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}
const upsert = (table, rows, onConflict) => db("POST", `${table}?on_conflict=${onConflict}`, rows, "resolution=merge-duplicates,return=minimal");
async function putFile(path, bytes) {
  const res = await fetch(`${base()}/storage/v1/object/inbox/${path}`, { method: "POST", headers: adminHeaders({ "Content-Type": "application/pdf", "x-upsert": "true" }), body: bytes });
  if (!res.ok) throw new Error(`storage put ${res.status}: ${(await res.text()).slice(0, 200)}`);
}
async function getLink() { const rows = await db("GET", "mail_link?id=eq.1&select=*"); return (rows && rows[0]) || null; }
const putLink = patch => upsert("mail_link", [{ id: 1, ...patch, updated_at: iso(Date.now()) }], "id");
// One run at a time (the scheduler and "Check now" could overlap): a time in mail_link, taken when it's
// empty or older than LOCK_MS, so one a crash left clears itself.
async function takeLock(col) {
  const now = Date.now();
  const rows = await db("PATCH", `mail_link?id=eq.1&or=${enc(`(${col}.is.null,${col}.lt.${iso(now - LOCK_MS)})`)}`, { [col]: iso(now) }, "return=representation");
  return Array.isArray(rows) && rows.length > 0;
}
const dropLock = col => db("PATCH", "mail_link?id=eq.1", { [col]: null }, "return=minimal").catch(() => {});

export async function config() {
  const [inb, cal] = await Promise.all([db("GET", "inbox_config?select=key,value"), db("GET", "cal_config?select=key,value")]);
  const i = Object.fromEntries((inb || []).map(r => [r.key, r.value]));
  const c = Object.fromEntries((cal || []).map(r => [r.key, r.value]));
  return { id: c.client_id || "", secret: c.client_secret || "", cronKey: i.cron_key || "", password: i.payslip_password || "", tsToken: i.timesheet_token || "" };
}
const ready = cfg => !!(cfg.id && cfg.secret);
const linkedOk = l => !!(l && l.refresh_token);
export const redirectUri = () => `${base()}/functions/v1/inbox/callback`;
async function ownerId() {
  const rows = (await db("GET", "profiles?role=eq.owner&select=id")) || [];
  return rows.length === 1 ? rows[0].id : null;
}

export function randomToken(bytes = 32) {
  const b = new Uint8Array(bytes);
  crypto.getRandomValues(b);
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
// Same text, compared without leaking where they differ.
export function sameText(a, b) {
  a = String(a); b = String(b);
  if (!a || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
export function jwtClaims(jwt) {
  try {
    const p = String(jwt).split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    const bin = atob(p + "===".slice((p.length + 3) % 4));
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, c => c.charCodeAt(0))));
  } catch (_) { return null; }
}
// Who is calling: their Supabase login, checked by the Auth API. aal2 = they've done two-step.
async function caller(req) {
  const auth = req.headers.get("authorization") || "";
  const jwt = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!jwt || !jwt.startsWith("eyJ")) return null;
  const res = await fetch(`${base()}/auth/v1/user`, { headers: { apikey: key("publishable"), Authorization: `Bearer ${jwt}` } });
  if (!res.ok) return null;
  const u = await res.json().catch(() => null);
  if (!u || !u.id) return null;
  const c = jwtClaims(jwt) || {};
  return { id: u.id, aal: c.sub === u.id && c.aal === "aal2" ? "aal2" : "aal1" };
}
async function roleOf(user) {
  const rows = (await db("GET", `profiles?id=eq.${user.id}&select=role`)) || [];
  return (rows[0] && rows[0].role) || null;
}
// What Diag shows as the last problem: nothing from inside the database or Google.
export function problemText(e) {
  const code = e && e.code;
  const m = String((e && e.message) || e || "");
  if (code === "busy") return "Google asked Vaulted to slow down. It'll try again shortly.";
  if (code === "keys_refused") return "Google didn't accept the app's keys. Check them in Diag → Calendar.";
  if (code === "scopes") return "Google hasn't given Vaulted read access to Gmail. Connect again and tick the box.";
  if (code === "api_off") return "The Gmail API isn't turned on in Google Cloud yet.";
  if (/^db /.test(m)) return "Couldn't save to Vaulted's database.";
  if (/token refresh/.test(m)) return "Couldn't renew the Google sign-in.";
  return "Couldn't reach Gmail.";
}

// ── Google sign-in ──────────────────────────────────────────────────────────
export async function tokenRequest(cfg, params) {
  const res = await fetch(TOKEN, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({ client_id: cfg.id, client_secret: cfg.secret, ...params }).toString(),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data: data || {} };
}
export const hasScope = granted => String(granted || "").split(/\s+/).includes(SCOPE);
// A usable access token (they last an hour), renewed when it's nearly out, under a lock so two runs at
// once don't both renew it. null = signed out.
const fresh = l => !!(l && l.access_token && l.access_expires && Date.parse(l.access_expires) > Date.now() + 60000);
async function accessToken(link, cfg, force = false) {
  if (!force && fresh(link)) return link.access_token;
  const had = link.access_token;
  for (let attempt = 0; attempt < 24; attempt++) {
    const stamp = iso(Date.now());
    const got = await db("PATCH", `mail_link?id=eq.1&or=(refresh_lock.is.null,refresh_lock.lt.${enc(iso(Date.now() - 30000))})`, { refresh_lock: stamp }, "return=representation");
    if (Array.isArray(got) && got.length === 1) {
      try {
        const cur = got[0];
        Object.assign(link, cur);
        if (cur.access_token && cur.access_token !== had && fresh(cur)) return cur.access_token;   // someone just renewed it
        if (!cur.refresh_token) return null;
        const r = await tokenRequest(cfg, { grant_type: "refresh_token", refresh_token: cur.refresh_token });
        if (!r.ok) {
          const err = String(r.data.error || "");
          if (err === "invalid_grant") return null;   // run out or taken back: connect again
          if (err === "invalid_client" || err === "unauthorized_client") throw new MailError("keys_refused", `token refresh ${r.status} ${err}`);
          throw new Error(`token refresh ${r.status} ${err}`.trim());
        }
        const patch = { access_token: r.data.access_token, access_expires: iso(Date.now() + (Number(r.data.expires_in) || 3600) * 1000) };
        if (r.data.refresh_token) patch.refresh_token = r.data.refresh_token;
        await db("PATCH", "mail_link?id=eq.1", patch, "return=minimal");
        Object.assign(link, patch);
        return patch.access_token;
      } finally {
        await db("PATCH", `mail_link?id=eq.1&refresh_lock=eq.${enc(stamp)}`, { refresh_lock: null }, "return=minimal").catch(() => {});
      }
    }
    await sleep(500);   // someone else is renewing it: wait for theirs
    const cur = await getLink();
    if (!cur) return null;
    if (cur.access_token && cur.access_token !== had && fresh(cur)) { Object.assign(link, cur); return cur.access_token; }
  }
  throw new Error("token refresh busy");
}

// ── Gmail ───────────────────────────────────────────────────────────────────
async function gm(token, path, query = {}) {
  const url = new URL(GMAIL + path);
  for (const [k, v] of Object.entries(query)) if (v != null) url.searchParams.set(k, String(v));
  const res = await fetch(url.toString(), { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } });
  const text = await res.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch (_) { data = {}; }
  return { ok: res.ok, status: res.status, data: data || {} };
}
// Why Google said no: rateLimitExceeded, insufficientPermissions, accessNotConfigured…
export const reasonOf = r => {
  const e = r && r.data && r.data.error;
  if (!e || typeof e !== "object") return "";
  const d = Array.isArray(e.details) ? e.details.find(x => x && x.reason) : null;
  return String((Array.isArray(e.errors) && e.errors[0] && e.errors[0].reason) || (d && d.reason) || e.status || "");
};
// A call with the stored sign-in: renewed once on 401.
async function call(link, cfg, path, query) {
  let token = await accessToken(link, cfg);
  if (!token) throw new Dead("signed out");
  let r = await gm(token, path, query);
  if (r.status === 401) {
    token = await accessToken(link, cfg, true);
    if (!token) throw new Dead("signed out");
    r = await gm(token, path, query);
    if (r.status === 401) throw new Dead("signed out");
  }
  const why = reasonOf(r);
  if (r.status === 429 || (r.status === 403 && /rate|quota/i.test(why))) throw new MailError("busy", `gmail ${r.status} ${why}`);
  if (r.status === 403 && /accessNotConfigured|SERVICE_DISABLED/i.test(why)) throw new MailError("api_off", `gmail 403 ${why}`);
  if (r.status === 403 && /insufficient|scope/i.test(why)) throw new MailError("scopes", `gmail 403 ${why}`);
  return r;
}
// A few at a time. Signed out, too busy or no access stops the lot; anything else just skips one.
async function pool(list, n, fn) {
  let i = 0, stop = null;
  await Promise.all(Array.from({ length: Math.min(n, list.length) }, async () => {
    while (i < list.length && !stop) {
      const item = list[i++];
      try { await fn(item); }
      catch (e) { if (e instanceof Dead || e instanceof MailError) stop = stop || e; else console.error("mail", String((e && e.message) || e)); }
    }
  }));
  if (stop) throw stop;
}

// ── An email, tidied ────────────────────────────────────────────────────────
export const domainOf = addr => (String(addr || "").toLowerCase().split("@")[1] || "").trim();
export function headerOf(msg, name) {
  const hs = (msg && msg.payload && msg.payload.headers) || [];
  const h = hs.find(x => x && String(x.name).toLowerCase() === name.toLowerCase());
  return h ? String(h.value || "") : "";
}
export function flatParts(p, out = []) {
  if (!p) return out;
  out.push(p);
  for (const c of p.parts || []) flatParts(c, out);
  return out;
}
export function b64url(s) {
  const t = String(s || "").replace(/-/g, "+").replace(/_/g, "/").replace(/[\r\n\s]/g, "");
  return fromBase64(t + "===".slice((t.length + 3) % 4));
}
const charsetOf = p => {
  const ct = (p.headers || []).find(h => /^content-type$/i.test(String(h.name)));
  const m = ct && /charset\s*=\s*"?([^";\s]+)"?/i.exec(String(ct.value));
  return m ? m[1].trim().toLowerCase() : "utf-8";
};
export function decodePart(p) {
  if (!p || !p.body || !p.body.data) return "";
  const bytes = b64url(p.body.data);
  const cs = charsetOf(p);
  try { return new TextDecoder(cs === "us-ascii" ? "utf-8" : cs).decode(bytes); }
  catch (_) { return new TextDecoder("utf-8").decode(bytes); }
}
const ENT = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", pound: "£", euro: "€", mdash: "—", ndash: "–", hellip: "…",
  rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", copy: "©", reg: "®", trade: "™", bull: "•", middot: "·", zwnj: "", zwj: "" };
export function decodeEntities(s) {
  return String(s == null ? "" : s).replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    }
    const v = ENT[e.toLowerCase()];
    return v == null ? m : v;
  });
}
// Lines trimmed, runs of spaces and blank lines cut down, and the invisible fillers some senders pad with.
export function tidyText(s) {
  return String(s || "").replace(/\r/g, "").replace(/[\u00a0\u2007\u202f]/g, " ").replace(/[\u200b-\u200d\u2060\ufeff\u034f\u00ad]/g, "")
    .split("\n").map(l => l.replace(/[ \t]+/g, " ").trim()).join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
export function htmlToText(html) {
  let s = String(html || "");
  s = s.replace(/<!--[\s\S]*?-->/g, "").replace(/<(head|style|script|title)\b[\s\S]*?<\/\1\s*>/gi, "");
  s = s.replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|tr|li|h[1-6]|table|section|article|header|footer|blockquote|td|th)\s*>/gi, "\n");
  s = s.replace(/<(p|div|tr|li|h[1-6]|table)\b[^>]*>/gi, "\n").replace(/<[^>]+>/g, "");
  return tidyText(decodeEntities(s));
}
// The email's words: its plain-text part, or its HTML turned into text when that's all there is (or the
// plain part is only a line or two).
export function textOf(msg) {
  const parts = flatParts(msg && msg.payload);
  const body = re => parts.find(p => re.test(String(p.mimeType || "")) && !p.filename && p.body && p.body.data);
  const plain = body(/^text\/plain/i), html = body(/^text\/html/i);
  const pt = plain ? tidyText(decodePart(plain)) : "";
  if (pt && (pt.length >= 200 || !html)) return pt;
  return html ? htmlToText(decodePart(html)) : pt;
}
export const htmlPartOf = msg => flatParts(msg && msg.payload).find(p => /^text\/html/i.test(String(p.mimeType || "")) && !p.filename && p.body && p.body.data) || null;
// A reply's own words and the older email it quotes ("On … wrote:", an Outlook header block, "Original
// Message", or a last run of "> " lines), for Post to fold away. quoted is null when there's none.
export function splitQuoted(full) {
  const all = String(full || "");
  const lines = all.split("\n");
  const t = i => (lines[i] || "").trim();
  let at = -1;
  for (let i = 1; i < lines.length && at < 0; i++) {
    const l = t(i);
    if (/^On\b.{4,300}\bwrote:$/i.test(l) || (/^On\b/i.test(l) && /^On\b.{4,300}\bwrote:$/i.test(`${l} ${t(i + 1)}`))) at = i;
    else if (/^-{2,}\s*Original Message\s*-{2,}$/i.test(l)) at = i;
    else if (/^From:\s*\S/.test(l) && [1, 2, 3, 4].some(k => /^(Sent|Date):\s*\S/.test(t(i + k))) && [1, 2, 3, 4, 5].some(k => /^(To|Subject):/.test(t(i + k)))) at = i;
  }
  if (at < 0) {   // a last run of "> " lines (blank lines between them too)
    let j = lines.length - 1;
    while (j >= 0 && !t(j)) j--;
    let k = j;
    while (k >= 0 && (/^>/.test(t(k)) || !t(k))) k--;
    if (k < j && k >= 0) at = k + 1;
  }
  const fwd = lines.findIndex(l => /^-{2,}\s*Forwarded message\s*-{2,}$|^Begin forwarded message:?$/i.test(l.trim()));
  if (fwd >= 0 && at > fwd) at = -1;   // a forwarded email is the point of it: never folded
  const main = at > 0 ? tidyText(lines.slice(0, at).join("\n")).replace(/\n[_\-–—=]{5,}$/, "").trim() : "";
  if (!main) return { text: tidyText(all), quoted: null };
  return { text: main, quoted: tidyText(lines.slice(at).join("\n")) || null };
}
// The links in an email's HTML ({text, url, host}), for Post's reading sheet: web links with words on them,
// without the unsubscribe, privacy and social media ones.
const LINK_SKIP_TEXT = /unsubscribe|opt[\s-]?out|manage (your )?(preferences|subscriptions?|emails?)|email preferences|privacy|cookie|terms (and|&) conditions|terms of (use|service)|^terms$|legal notice/i;
const LINK_SKIP_URL = /unsubscribe|opt-?out|privacy|cookie-?policy|email-?preferences|manage-?preferences|list-manage\.com\/(profile|unsub)/i;
const SOCIAL = ["facebook.com", "fb.com", "twitter.com", "x.com", "instagram.com", "linkedin.com", "youtube.com", "youtu.be", "tiktok.com", "pinterest.com", "pinterest.co.uk", "threads.net", "snapchat.com", "whatsapp.com"];
export const hostOf = u => { try { return new URL(u).hostname.toLowerCase().replace(/^www\./, ""); } catch (_) { return ""; } };
export function linksOf(html) {
  const out = [], seen = new Set();
  const re = /<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi;
  let m;
  while ((m = re.exec(String(html || ""))) && out.length < LINKS_MAX) {
    const h = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(m[1]);
    if (!h) continue;
    const url = decodeEntities(h[1] ?? h[2] ?? h[3] ?? "").trim();
    if (!/^https?:\/\//i.test(url) || url.length > 2000) continue;
    const host = hostOf(url);
    if (!host || SOCIAL.some(d => host === d || host.endsWith(`.${d}`))) continue;
    let text = htmlToText(m[2]).replace(/\s+/g, " ").trim();
    if (!text) { const alt = /\balt\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(m[2]); text = alt ? decodeEntities(alt[1] ?? alt[2] ?? "").replace(/\s+/g, " ").trim() : ""; }
    if (text.length < 2 || LINK_SKIP_TEXT.test(text) || LINK_SKIP_URL.test(url)) continue;
    const k = `${text.toLowerCase()}|${url}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ text: cut(text, 80), url, host });
  }
  return out;
}
export function attachmentsOf(msg) {
  return flatParts(msg && msg.payload).filter(p => p.filename && p.body && (p.body.attachmentId || p.body.data)).map(p => ({
    name: cut(p.filename, 200), mime: String(p.mimeType || "").toLowerCase().slice(0, 100), size: Number(p.body.size) || 0,
    attachmentId: p.body.attachmentId || null, data: p.body.data || null,
  }));
}
export const isPdf = a => a.mime === "application/pdf" || /\.pdf$/i.test(a.name || "");
// Post's row for an email (what Vaulted did with it is added after).
export function mailRow(msg, owner) {
  const from = splitFrom(headerOf(msg, "From"));
  const when = Number(msg.internalDate) || Date.parse(headerOf(msg, "Date")) || Date.now();
  return {
    gmail_id: String(msg.id), user_id: owner, thread_id: cut(msg.threadId, 64),
    from_name: from.name ? cut(decodeEntities(from.name), 120) : null, from_addr: from.addr,
    subject: cut(decodeEntities(headerOf(msg, "Subject")).replace(/\s+/g, " ").trim(), 300),
    snippet: cut(tidyText(decodeEntities(String(msg.snippet || ""))).replace(/\s+/g, " "), 300),
    excerpt: cut(textOf(msg).replace(/\s+/g, " "), EXCERPT),
    received_at: iso(when),
    labels: (Array.isArray(msg.labelIds) ? msg.labelIds : []).map(String).slice(0, 20),
    attachments: attachmentsOf(msg).slice(0, 20).map(a => ({ name: a.name, mime: a.mime, size: a.size })),
  };
}
// From one of his policy providers: their web domain, or their name in the sender's.
export function fromProvider(row, terms) {
  const dom = domainOf(row.from_addr);
  if (dom && (terms.domains || []).some(d => dom === d || dom.endsWith("." + d))) return true;
  const words = s => " " + String(s || "").toLowerCase().replace(/&/g, " ").replace(/[^a-z0-9]+/g, " ").trim() + " ";
  const nm = words(row.from_name);
  return (terms.names || []).some(n => { const t = words(n).trim(); return t.length >= 3 && nm.includes(" " + t + " "); });
}
// JLI's domains: its system sends from jlitrading.co.uk, its people (and Glyn's work address) use jlitrading.com.
const JLI_DOMAINS = ["jlitrading.co.uk", "jlitrading.com"];
export const fromJli = dom => JLI_DOMAINS.some(d => dom === d || dom.endsWith("." + d));
// What Vaulted does with an email: payslip | rota | timesheet | policy | null (Post only).
export function kindOf(row, atts, terms, me) {
  const dom = domainOf(row.from_addr), subj = String(row.subject || "");
  // The rota (v1.47.3): from JLI's system, from his manager's own address (Week 51 came that way, and his work
  // email didn't pass it on), or forwarded by him, from his work address or this Gmail.
  if (/shift schedule/i.test(subj) && (fromJli(dom) || (me && row.from_addr === me))) return "rota";
  if (me && row.from_addr === me) return null;   // his own (a forward, say)
  const pdf = atts.some(isPdf);
  if ((dom === "xero.com" || dom.endsWith(".xero.com")) && /pay\s?slip/i.test(subj) && pdf) return "payslip";
  if ((dom === "jlitrading.co.uk" || dom.endsWith(".jlitrading.co.uk")) && /timesheet summary/i.test(subj)) return "timesheet";
  if (pdf && fromProvider(row, terms)) return "policy";
  return null;
}

// ── JLI's rota ──────────────────────────────────────────────────────────────
// "Mon / 23/11 / 08:15 / 30m / 17:00", "Thu / 26/11 / 🌴 Holiday / Full Day", "Sat / 28/11 / Off": each day
// as {day, kind work|holiday|off, start, end, lunch (minutes), note}. The year's the email's, or the one
// next to it for a rota sent across New Year.
// The email's plain-text version (what a forward or his manager's copy is read from, v1.47.3) has each row on
// one line after the day, with bold marks: "*Mon*" / "14/12 08:15 30m 17:00", "*Fri*" / "18/12 🌴 Holiday Full Day —".
const DOW = /^(mon|tue|wed|thu|fri|sat|sun)[a-z]*\.?$/i;
const DATE_ROW = /^(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?(?:\s+(.*))?$/;
const DOW_DATE_ROW = /^(mon|tue|wed|thu|fri|sat|sun)[a-z]*\.?,?\s+(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?(?:\s+(.*))?$/i;
// A row's cells when they're on one line: times, a lunch ("30m", "1 hr", "1h 30m") or any other word.
export const rowCells = s => String(s || "").match(/\d{1,2}[:.]\d{2}|\d\s*h(?:r|our)?s?(?:\s*\d{1,2}\s*m(?:in(?:ute)?s?)?)?(?![a-z])|\d{1,3}\s*m(?:in(?:ute)?s?)?(?![a-z])|\S+/gi) || [];
export function parseRota(text, receivedIso) {
  const lines = tidyText(decodeEntities(text)).split("\n").map(s => s.trim().replace(/^[*_]+|[*_]+$/g, "").trim()).filter(Boolean);
  const wm = /\bweek\s+(\d{1,2})\b/i.exec(lines.join(" "));
  const marks = [];   // each day: where its row starts (i), its first line after the day and date (from), its cells on the date's line
  for (let i = 0; i < lines.length; i++) {
    const both = DOW_DATE_ROW.exec(lines[i]);
    if (both) { marks.push({ i, from: i + 1, d: +both[2], m: +both[3], y: both[4] ? +both[4] : null, cells: rowCells(both[5]) }); continue; }
    const dm = i + 1 < lines.length ? DATE_ROW.exec(lines[i + 1]) : null;
    if (DOW.test(lines[i]) && dm) marks.push({ i, from: i + 2, d: +dm[1], m: +dm[2], y: dm[3] ? +dm[3] : null, cells: rowCells(dm[4]) });
  }
  if (!marks.length) return null;
  const rec = Date.parse(receivedIso) || Date.now();
  const days = [];
  marks.forEach((mk, k) => {
    let end = k + 1 < marks.length ? marks[k + 1].i : lines.findIndex((l, j) => j >= mk.from && /^total\b/i.test(l));
    if (end < 0) end = Math.min(lines.length, mk.from + 6);
    const block = mk.cells.concat(lines.slice(mk.from, end));
    let y = mk.y != null ? (mk.y < 100 ? 2000 + mk.y : mk.y) : new Date(rec).getUTCFullYear();
    let t = Date.UTC(y, mk.m - 1, mk.d);
    if (mk.y == null) { if (t - rec > 180 * DAY) t = Date.UTC(y - 1, mk.m - 1, mk.d); else if (rec - t > 180 * DAY) t = Date.UTC(y + 1, mk.m - 1, mk.d); }
    const dt = new Date(t);
    if (dt.getUTCMonth() !== mk.m - 1 || dt.getUTCDate() !== mk.d) return;   // not a real date
    const times = block.map(s => /^(\d{1,2})[:.](\d{2})$/.exec(s)).filter(Boolean)
      .filter(m => +m[1] < 24 && +m[2] < 60).map(m => m[1].padStart(2, "0") + ":" + m[2]);
    let lunch = null;
    for (const s of block) {
      const a = /^(\d{1,3})\s*m(?:in(?:ute)?s?)?$/i.exec(s), b = /^(\d)\s*h(?:r|our)?s?(?:\s*(\d{1,2})\s*m(?:in(?:ute)?s?)?)?$/i.exec(s);
      if (a) { lunch = +a[1]; break; }
      if (b) { lunch = +b[1] * 60 + +(b[2] || 0); break; }
    }
    const holiday = block.some(s => /holiday|annual leave|\bleave\b/i.test(s));
    const half = block.some(s => /\bhalf\b/i.test(s));
    const work = times.length >= 2;
    days.push({
      day: dt.toISOString().slice(0, 10), kind: holiday ? "holiday" : work ? "work" : "off",
      start: work ? times[0] : null, end: work ? times[times.length - 1] : null, lunch: work && lunch != null && lunch <= 240 ? lunch : null,
      note: holiday ? (half ? "Half day" : "Full day") : null,
    });
  });
  return days.length ? { week: wm ? +wm[1] : null, days } : null;
}
// What Post says Vaulted did with a rota.
export const rotaNote = rota => (rota.week ? "Week " + rota.week + "'s shifts" : "Your shifts") + " are in your calendar";
// "3 working days, 2 on holiday" for Done for you.
export function rotaLine(days) {
  const w = days.filter(d => d.kind === "work").length, h = days.filter(d => d.kind === "holiday").length;
  const parts = [];
  if (w) parts.push(w + (w === 1 ? " working day" : " working days"));
  if (h) parts.push(h + (h === 1 ? " day on holiday" : " days on holiday"));
  return parts.join(", ") || "No shifts that week";
}

// ── Whose PDFs are policy documents ─────────────────────────────────────────
// A website's domain as a sender would use it: "www.animalfriends.co.uk/pet" → "animalfriends.co.uk".
export function siteDomain(w) {
  let h = String(w || "").trim().toLowerCase().replace(/^[a-z]+:\/\//, "").split(/[/?#]/)[0].replace(/^www\./, "").replace(/:\d+$/, "");
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(h)) return null;
  const parts = h.split(".");
  const two = /\.(co|org|gov|ac|me|ltd|plc|net|sch|nhs)\.uk$/.test(h);
  h = parts.slice(-(two ? 3 : 2)).join(".");
  return SHARED_DOMAINS.includes(h) ? null : h;
}
// Names to search senders for ("Direct Line"): letters, digits and spaces only.
export function providerName(p) {
  const n = String(p || "").replace(/&/g, " ").replace(/[^A-Za-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
  if (n.length < 3 || PLAIN_NAMES.includes(n.toLowerCase())) return null;
  return n;
}
export function searchTerms(policies) {
  const domains = new Set(), names = new Set();
  for (const p of policies || []) {
    if (p.archived) continue;
    const d = siteDomain(p.website); if (d) domains.add(d);
    const n = providerName(p.provider); if (n) names.add(n);
  }
  return { domains: [...domains].sort(), names: [...names].sort() };
}

// ── The PDF ─────────────────────────────────────────────────────────────────
export function fromBase64(s) {
  const bin = atob(String(s || "").replace(/[\r\n\s]/g, ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
const PDF_HEAD = [0x25, 0x50, 0x44, 0x46, 0x2d];   // %PDF-
// Some PDFs have a little junk before %PDF- (an L&G one had an XML wrapper): start from it.
export function pdfStart(bytes) {
  const lim = Math.min(bytes.length - 5, 2048);
  for (let i = 0; i <= lim; i++) if (PDF_HEAD.every((b, j) => bytes[i + j] === b)) return i === 0 ? bytes : bytes.slice(i);
  return null;
}
// Deletes every object nothing reaches from the catalog (/Root) or the document info (/Info).
export function keepReachable(ctx) {
  const seen = new Set();
  const stack = [ctx.trailerInfo.Root, ctx.trailerInfo.Info].filter(Boolean);
  while (stack.length) {
    const o = stack.pop();
    if (!o) continue;
    if (o instanceof PDFRef) {
      const k = o.toString();
      if (seen.has(k)) continue;
      seen.add(k);
      stack.push(ctx.lookup(o));
    } else if (o instanceof PDFDict) {
      for (const [, v] of o.entries()) stack.push(v);
    } else if (o instanceof PDFArray) {
      for (const v of o.asArray()) stack.push(v);
    } else if (o.dict instanceof PDFDict) {
      stack.push(o.dict);   // a stream: what its dictionary points at
    }
  }
  let top = 0;
  for (const [ref] of ctx.enumerateIndirectObjects()) {
    if (!seen.has(ref.toString())) ctx.delete(ref);
    else top = Math.max(top, ref.objectNumber);
  }
  ctx.largestObjectNumber = top;   // so the file's object count (/Size) is right
}
// Every string as a hex string. Unlocked strings come out of the library as their raw bytes but are
// written back as (literal) strings without escaping, so a byte like "(" breaks the file: Xero's payslips
// have two strings that were never locked (a font's "Adobe" and "Identity"), which unlocking turns into
// such bytes, and the font then fails. Hex strings can hold any bytes (qpdf writes them the same way).
export function hexStrings(ctx) {
  const hex = s => PDFHexString.of([...String(s.value)].map(c => (c.charCodeAt(0) & 0xff).toString(16).padStart(2, "0")).join(""));
  const fix = o => {
    if (o instanceof PDFDict) {
      for (const [k, v] of o.entries()) { if (v instanceof PDFString) o.set(k, hex(v)); else fix(v); }
    } else if (o instanceof PDFArray) {
      for (let i = 0; i < o.size(); i++) { const v = o.get(i); if (v instanceof PDFString) o.set(i, hex(v)); else fix(v); }
    } else if (o && o.dict instanceof PDFDict) fix(o.dict);
  };
  for (const [, obj] of ctx.enumerateIndirectObjects()) fix(obj);
}
// A payslip as a PDF that opens without a password: {bytes, locked} or {error}.
export async function unlockPdf(bytes, password) {
  let plain;
  try { plain = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false }); }
  catch (_) { return { error: "Couldn't open the PDF." }; }
  if (!plain.isEncrypted) return { bytes, locked: false };
  try {
    const doc = await PDFDocument.load(bytes, { password: password || "", updateMetadata: false });
    // Saved without the lock. The old file's leftovers stay in the document as loose objects (the lock
    // dictionary, its object streams, and its cross-reference stream, which still names the lock), so
    // keep only what the pages and the document info use.
    doc.context.trailerInfo.Encrypt = undefined;
    keepReachable(doc.context);
    hexStrings(doc.context);
    return { bytes: await doc.save(), locked: true };
  } catch (e) {
    return { error: /password/i.test(String((e && e.message) || "")) ? "The payslip password didn't open it." : "Couldn't unlock the PDF." };
  }
}
// "Xero <noreply@post.xero.com>" → {name, addr}
export function splitFrom(f) {
  const s = String(f || "").trim();
  const m = /^(.*?)\s*<([^>]+)>$/.exec(s);
  const name = (m ? m[1] : "").replace(/^"|"$/g, "").trim();
  const addr = (m ? m[2] : /@/.test(s) ? s : "").trim().toLowerCase();
  return { name: cut(name, 120), addr: cut(addr, 200) };
}


// ── What Vaulted does with an email ─────────────────────────────────────────
async function attachmentBytes(link, cfg, msgId, att) {
  if (att.data) return b64url(att.data);
  const r = await call(link, cfg, `/messages/${enc(msgId)}/attachments/${enc(att.attachmentId)}`);
  if (!r.ok || !r.data || !r.data.data) throw new Error(`attachment ${r.status}`);
  return b64url(r.data.data);
}
// A PDF into the inbox for his phone, once (Gmail message id + its place among the PDFs). A payslip is
// unlocked first; one the password won't open is listed with why, and no file.
export async function storeInbox(cfg, owner, kind, row, att, i, raw) {
  const sourceId = row.gmail_id + ":" + i;
  const have = (await db("GET", `inbox_items?user_id=eq.${owner}&source_id=eq.${enc(sourceId)}&select=id,status`)) || [];
  if (have.length) return { already: true, status: have[0].status };
  let bytes = pdfStart(raw);
  if (!bytes) return { skipped: "not_pdf" };
  let note = null;
  if (kind === "payslip") {
    const u = await unlockPdf(bytes, cfg.password);
    if (u.error) note = u.error; else bytes = u.bytes;
  }
  const itemId = crypto.randomUUID();
  const path = note ? null : `${owner}/${itemId}.pdf`;
  if (path) await putFile(path, bytes);
  await db("POST", "inbox_items", [{
    id: itemId, user_id: owner, kind, source_id: sourceId, from_name: row.from_name, from_addr: row.from_addr, subject: row.subject,
    received_at: row.received_at, file_path: path, file_name: cut(att.name, 200) || (kind === "payslip" ? "Payslip.pdf" : "Document.pdf"),
    size: path ? bytes.length : null, status: note ? "error" : "new", note,
  }], "return=minimal");
  return { stored: !note, note };
}
async function saveRota(owner, rota, row) {
  const stamp = iso(Date.now());
  await upsert("work_shifts", rota.days.map(d => ({
    user_id: owner, day: d.day, kind: d.kind, start_time: d.start, end_time: d.end, lunch_mins: d.lunch, note: d.note,
    week: rota.week, source_id: row.gmail_id, updated_at: stamp,
  })), "user_id,day");
  await db("POST", "auto_done?on_conflict=user_id,ref", [{
    user_id: owner, ref: "shifts:" + row.gmail_id, kind: "shifts",
    title: (rota.week ? "Week " + rota.week + "'s shifts" : "Your shifts") + " in your calendar", detail: rotaLine(rota.days),
  }], "resolution=ignore-duplicates,return=minimal");
}
// To /api/timesheet, as the old Google script did (Claude reads it there; his phone takes it from the queue).
async function sendTimesheet(cfg, row, text) {
  if (!cfg.tsToken) return { ok: false, why: "no_token" };
  const res = await fetch(`${APP_URL}/api/timesheet`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: cfg.tsToken, emailId: row.gmail_id, emailBody: text, emailSubject: row.subject || "", emailDate: row.received_at }),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, why: res.ok ? String(data.status || "queued") : res.status === 401 ? "token" : `http ${res.status}` };
}
// One new email: into Post, and whatever goes with it. Anything that fails is logged, and the email still
// lists (a timesheet that didn't go is tried again by the next run).
async function takeMessage(ctx, id) {
  const { link, cfg, owner, terms, me, linkedMs } = ctx;
  const r = await call(link, cfg, `/messages/${enc(id)}`, { format: "full" });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`message ${r.status}`);
  const msg = r.data;
  const labels = Array.isArray(msg.labelIds) ? msg.labelIds : [];
  if (labels.some(l => ["DRAFT", "SPAM", "TRASH", "CHAT"].includes(l)) || (labels.includes("SENT") && !labels.includes("INBOX"))) return null;
  const row = mailRow(msg, owner);
  const atts = attachmentsOf(msg);
  const kind = kindOf(row, atts, terms, me);
  row.handled = null; row.handled_note = null;
  try {
    if (kind === "payslip" || kind === "policy") {
      const pdfs = atts.filter(isPdf).slice(0, 10);
      let n = 0, bad = null;
      for (let i = 0; i < pdfs.length; i++) {
        if (pdfs[i].size > MAX_BYTES) continue;
        const s = await storeInbox(cfg, owner, kind, row, pdfs[i], i, await attachmentBytes(link, cfg, msg.id, pdfs[i]));
        if (s.stored || s.already) n++;
        if (s.note) bad = s.note;
      }
      if (n || bad) {
        row.handled = kind;
        row.handled_note = kind === "payslip" ? (bad || "Vaulted saved the payslip") : (n === 1 ? "Vaulted filed the document in Policies" : "Vaulted filed " + n + " documents in Policies");
      }
    } else if (kind === "rota") {
      const rota = parseRota(textOf(msg), row.received_at);
      if (rota) {
        await saveRota(owner, rota, row);
        row.handled = "rota";
        row.handled_note = rotaNote(rota);
      }
    } else if (kind === "timesheet") {
      if (Date.parse(row.received_at) < linkedMs - TS_MARGIN_MS) {   // the old script had it
        row.handled = "timesheet"; row.handled_note = "Already in Timesheet";
      } else {
        const s = await sendTimesheet(cfg, row, textOf(msg));
        if (s.ok) { row.handled = "timesheet"; row.handled_note = "Vaulted added it to Timesheet"; }
        else if (s.why !== "no_token") console.error("timesheet", s.why);
      }
    }
  } catch (e) {
    if (e instanceof Dead || e instanceof MailError) throw e;
    console.error("handle", kind, String((e && e.message) || e));
  }
  await db("POST", "mail_items?on_conflict=gmail_id", [row], "resolution=ignore-duplicates,return=minimal");
  return row;
}
// Timesheets that didn't go (no timesheet secret yet, or /api/timesheet was down): a few each run.
async function retryTimesheets(ctx) {
  if (!ctx.cfg.tsToken) return 0;
  const since = iso(Math.max(ctx.linkedMs - TS_MARGIN_MS, Date.now() - 7 * DAY));
  const rows = (await db("GET", `mail_items?user_id=eq.${ctx.owner}&handled=is.null&from_addr=like.${enc("*jlitrading.co.uk")}&subject=ilike.${enc("*timesheet summary*")}&received_at=gte.${enc(since)}&select=gmail_id,subject,received_at&order=received_at.asc&limit=3`)) || [];
  let n = 0;
  for (const row of rows) {
    const r = await call(ctx.link, ctx.cfg, `/messages/${enc(row.gmail_id)}`, { format: "full" });
    if (!r.ok) continue;
    const s = await sendTimesheet(ctx.cfg, row, textOf(r.data));
    if (!s.ok) break;
    await db("PATCH", `mail_items?gmail_id=eq.${enc(row.gmail_id)}`, { handled: "timesheet", handled_note: "Vaulted added it to Timesheet" }, "return=minimal");
    n++;
  }
  return n;
}
// Rota emails from the last fortnight that weren't read when they came in (one forwarded before v1.47.3 could
// read it, say): newest first, a few each run.
async function retryRotas(ctx) {
  const since = iso(Date.now() - 14 * DAY);
  const rows = (await db("GET", `mail_items?user_id=eq.${ctx.owner}&handled=is.null&subject=ilike.${enc("*shift schedule*")}&received_at=gte.${enc(since)}&select=gmail_id,from_addr,subject,received_at&order=received_at.desc&limit=5`)) || [];
  let n = 0;
  for (const row of rows) {
    if (kindOf(row, [], ctx.terms, ctx.me) !== "rota") continue;
    try {
      const r = await call(ctx.link, ctx.cfg, `/messages/${enc(row.gmail_id)}`, { format: "full" });
      if (!r.ok) continue;
      const rota = parseRota(textOf(r.data), row.received_at);
      if (!rota) continue;
      await saveRota(ctx.owner, rota, row);
      await db("PATCH", `mail_items?gmail_id=eq.${enc(row.gmail_id)}`, { handled: "rota", handled_note: rotaNote(rota) }, "return=minimal");
      n++;
    } catch (e) {
      if (e instanceof Dead || e instanceof MailError) throw e;
      console.error("rota", String((e && e.message) || e));
    }
  }
  return n;
}

// ── A look for new emails: every 30 minutes, after connecting, and "Check now" ──
export async function sync(cfg) {
  const link = await getLink();
  if (!linkedOk(link) || link.status !== "ok" || !ready(cfg)) return { checked: 0 };
  if (!(await takeLock("sync_lock"))) return { checked: 0, busy: true };
  const started = Date.now();
  try {
    const owner = link.owner_id || await ownerId();
    if (!owner) return { checked: 0 };
    const pols = (await db("GET", `policies?user_id=eq.${owner}&select=provider,website,archived`)) || [];
    const since = link.synced_at ? Math.floor(Date.parse(link.synced_at) / 1000) - OVERLAP_S : Math.floor((started - FIRST_DAYS * DAY) / 1000);
    const q = `-in:sent -in:chats -in:drafts after:${since}`;
    const ids = [];
    let pageToken = null;
    for (let page = 0; page < 3; page++) {
      const r = await call(link, cfg, "/messages", { q, maxResults: 100, pageToken });
      if (!r.ok) throw new Error(`list ${r.status}`);
      for (const m of r.data.messages || []) if (m && m.id) ids.push(String(m.id));
      pageToken = r.data.nextPageToken || null;
      if (!pageToken) break;
    }
    const known = new Set();
    for (let i = 0; i < ids.length; i += 40) {
      const chunk = ids.slice(i, i + 40);
      const rows = (await db("GET", `mail_items?gmail_id=in.(${chunk.map(enc).join(",")})&select=gmail_id`)) || [];
      rows.forEach(x => known.add(x.gmail_id));
    }
    const fresh = ids.filter(id => !known.has(id));
    const take = fresh.slice(0, MAX_NEW);
    const ctx = { link, cfg, owner, terms: searchTerms(pols), me: String(link.email || "").toLowerCase(), linkedMs: Date.parse(link.linked_at || "") || started };
    let added = 0;
    await pool(take, 3, async id => { if (await takeMessage(ctx, id)) added++; });
    const resent = await retryTimesheets(ctx);
    const rotas = await retryRotas(ctx);
    await db("DELETE", `mail_items?user_id=eq.${owner}&received_at=lt.${enc(iso(started - KEEP_DAYS * DAY))}`, null, "return=minimal");
    const patch = { last_error: null };
    if (fresh.length <= MAX_NEW) patch.synced_at = iso(started);   // caught up (otherwise the rest next time, from the same place)
    await putLink(patch);
    return { checked: 1, added, more: fresh.length - take.length, resent, rotas };
  } catch (e) {
    if (e instanceof Dead) { await putLink({ status: "reauth", last_error: null }); return { checked: 1, status: "reauth" }; }
    console.error("sync", String((e && e.message) || e));
    await putLink({ last_error: problemText(e) }).catch(() => {});
    return { checked: 1, error: e.code || "google" };
  } finally { await dropLock("sync_lock"); }
}

// ── Google sends him back here ──────────────────────────────────────────────
async function callback(url, cfg) {
  const state = url.searchParams.get("state") || "";
  if (!state) return backToApp("error");
  const rows = await db("GET", `mail_link?id=eq.1&pending_state=eq.${enc(state)}&select=*`);
  const link = rows && rows[0];
  if (!link) return backToApp("expired");
  const used = await db("PATCH", `mail_link?id=eq.1&pending_state=eq.${enc(state)}`, { pending_state: null, pending_at: null }, "return=representation");
  if (!Array.isArray(used) || used.length !== 1) return backToApp("expired");   // single use
  if (!link.pending_at || Date.now() - Date.parse(link.pending_at) > STATE_MINUTES * 60000) return backToApp("expired");
  const err = url.searchParams.get("error");
  if (err) return backToApp(err === "access_denied" ? "cancelled" : "error");
  const code = url.searchParams.get("code");
  if (!code || !ready(cfg)) return backToApp("error");
  const r = await tokenRequest(cfg, { grant_type: "authorization_code", code, redirect_uri: redirectUri() });
  if (!r.ok || !r.data.access_token) {
    await putLink({ last_error: `Google sign-in failed (${r.status})` }).catch(() => {});
    return backToApp("error");
  }
  const refresh = r.data.refresh_token || null;
  if (!hasScope(r.data.scope) || !refresh) return backToApp(refresh ? "scopes" : "error");   // nothing kept; not revoked (see the top)
  const now = Date.now();
  const prof = await gm(r.data.access_token, "/profile");
  if (prof.status === 403 && /accessNotConfigured|SERVICE_DISABLED/i.test(reasonOf(prof))) return backToApp("api_off");
  const email = prof.ok && prof.data && prof.data.emailAddress ? String(prof.data.emailAddress).toLowerCase().slice(0, 200) : null;
  const other = !!(link.email && email && link.email !== email);   // another Google account: start again
  if (other) await db("DELETE", `mail_items?user_id=eq.${link.owner_id}`, null, "return=minimal").catch(() => {});
  await putLink({
    access_token: r.data.access_token, refresh_token: refresh, access_expires: iso(now + (Number(r.data.expires_in) || 3600) * 1000),
    scope: cut(r.data.scope, 500), email, consented_at: iso(now), linked_at: link.linked_at && !other ? link.linked_at : iso(now),
    status: "ok", last_error: null, refresh_lock: null, sync_lock: null, ...(other ? { synced_at: null } : {}),
  });
  // The first look runs on after he's sent back (Diag shows it when it's done).
  const first = sync(cfg).catch(e => console.error("first sync", String((e && e.message) || e)));
  const rt = globalThis.EdgeRuntime;
  if (rt && typeof rt.waitUntil === "function") rt.waitUntil(first);
  else await Promise.race([first, sleep(20000)]);
  return backToApp("linked");
}

// An email's text for Post's reading sheet (not kept anywhere).
async function readOne(link, cfg, id) {
  const r = await call(link, cfg, `/messages/${enc(id)}`, { format: "full" });
  if (r.status === 404) return { gone: true };
  if (!r.ok) throw new Error(`message ${r.status}`);
  const msg = r.data;
  const from = splitFrom(headerOf(msg, "From"));
  const text = textOf(msg);
  return {
    id, thread: cut(msg.threadId, 64), subject: cut(decodeEntities(headerOf(msg, "Subject")), 300),
    from: from.name || from.addr, addr: from.addr, to: cut(headerOf(msg, "To"), 300),
    at: iso(Number(msg.internalDate) || Date.parse(headerOf(msg, "Date")) || Date.now()),
    text: text.length > READ_MAX ? text.slice(0, READ_MAX) + "\n\n…" : text, cut: text.length > READ_MAX,
    attachments: attachmentsOf(msg).slice(0, 20).map(a => ({ name: a.name, size: a.size })),
  };
}

// An email's whole conversation for Post's reading sheet (not kept anywhere): oldest first, the latest
// THREAD_MAX, each with its quoted text split off and its links. fromMe = Glyn sent it.
const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}\n\n…` : s);
async function threadOne(link, cfg, threadId) {
  const r = await call(link, cfg, `/threads/${enc(threadId)}`, { format: "full" });
  if (r.status === 404) return { gone: true };
  if (!r.ok) throw new Error(`thread ${r.status}`);
  const me = String(link.email || "").toLowerCase();
  const when = msg => Number(msg.internalDate) || Date.parse(headerOf(msg, "Date")) || 0;
  const all = ((r.data && r.data.messages) || []).filter(m => !(m.labelIds || []).includes("DRAFT")).sort((a, b) => when(a) - when(b));
  if (!all.length) return { gone: true };
  const shown = all.slice(-THREAD_MAX);
  const messages = shown.map((msg, i) => {
    const from = splitFrom(headerOf(msg, "From"));
    const { text, quoted } = splitQuoted(textOf(msg));
    const max = i === shown.length - 1 ? READ_MAX : THREAD_TEXT;
    const html = htmlPartOf(msg);
    return {
      id: String(msg.id), from: from.name ? cut(decodeEntities(from.name), 120) : from.addr, addr: from.addr,
      fromMe: (msg.labelIds || []).includes("SENT") || (!!me && from.addr === me),
      to: cut(headerOf(msg, "To"), 300), at: iso(when(msg) || Date.now()),
      text: clip(text, max), cut: text.length > max, quoted: quoted ? clip(quoted, QUOTE_MAX) : null,
      attachments: attachmentsOf(msg).slice(0, 20).map(a => ({ name: a.name, size: a.size })),
      // a link only in the quoted text belongs to an older message
      links: html ? linksOf(decodePart(html)).filter(l => !quoted || text.includes(l.text) || !quoted.includes(l.text)) : [],
    };
  });
  return {
    thread: cut(threadId, 64), subject: cut(decodeEntities(headerOf(all[0], "Subject")).replace(/\s+/g, " ").trim(), 300),
    more: all.length - shown.length, messages,
  };
}
// read / thread: what Gmail says, or why there's nothing.
async function fromGmail(cfg, get) {
  const link = await getLink();
  if (!linkedOk(link) || !ready(cfg)) return json({ linked: false });
  if (link.status !== "ok") return json({ linked: true, status: link.status || null });
  try { return json({ linked: true, status: "ok", ...(await get(link)) }); }
  catch (e) {
    if (e instanceof Dead) { await putLink({ status: "reauth", last_error: null }); return json({ linked: true, status: "reauth" }); }
    return json({ linked: true, error: e.code || "google", problem: problemText(e) });
  }
}

export async function handler(req) {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const url = new URL(req.url);
  try {
    const cfg = await config();
    if (req.method === "GET") {
      if (/\/callback\/?$/.test(url.pathname)) return await callback(url, cfg);
      return json({ ok: true });
    }
    if (req.method !== "POST") return json({ error: "method" }, 405);
    const body = await req.json().catch(() => ({}));

    if (body.action === "cron") {   // the database scheduler, not a person
      if (!cfg.cronKey || !sameText(req.headers.get("x-cron-key") || "", cfg.cronKey)) return json({ error: "forbidden" }, 403);
      return json(await sync(cfg));
    }

    const user = await caller(req);
    if (!user) return json({ error: "signin" }, 401);
    if ((await roleOf(user)) !== "owner") return json({ error: "owner_only" }, 403);

    if (body.action === "status") {   // no secrets here
      const link = await getLink();
      const linked = linkedOk(link);
      return json({
        configured: ready(cfg), twoStep: user.aal === "aal2", linked,
        status: linked ? link.status || null : null,
        email: linked ? link.email || null : null,
        consentedAt: linked ? link.consented_at || null : null,
        syncedAt: linked ? link.synced_at || null : null,
        problem: linked && link.last_error ? String(link.last_error).slice(0, 160) : null,
        timesheets: !!cfg.tsToken, redirect: redirectUri(),
      });
    }
    if (body.action === "check") {
      const link = await getLink();
      if (!linkedOk(link) || !ready(cfg)) return json({ linked: false });
      if (link.status !== "ok") return json({ linked: true, status: link.status || null });
      if (Date.now() - (Date.parse(link.synced_at || "") || 0) < CHECK_GAP_MS) return json({ linked: true, status: "ok", recent: true });
      return json({ linked: true, ...(await sync(cfg)) });
    }

    if (user.aal !== "aal2") return json({ error: "two_step" }, 403);

    if (body.action === "read" || body.action === "thread") {
      const thread = body.action === "thread";
      const id = String((thread ? body.thread : body.id) || "");
      if (!/^[A-Za-z0-9]{6,40}$/.test(id)) return json({ error: "bad_id" }, 400);
      return await fromGmail(cfg, link => (thread ? threadOne(link, cfg, id) : readOne(link, cfg, id)));
    }
    if (body.action === "link") {
      if (!ready(cfg)) return json({ error: "not_configured" });
      const state = randomToken();
      await putLink({ owner_id: user.id, pending_state: state, pending_at: iso(Date.now()) });
      const q = new URLSearchParams({
        client_id: cfg.id, redirect_uri: redirectUri(), response_type: "code", scope: SCOPE, state,
        access_type: "offline", prompt: "consent", include_granted_scopes: "false",
      });
      return json({ url: `${AUTH}?${q}` });
    }
    if (body.action === "unlink") {   // forgotten here, with Post's list; Google's access isn't revoked (see the top)
      await putLink({ access_token: null, refresh_token: null, access_expires: null, scope: null, status: null, last_error: null, pending_state: null, pending_at: null, sync_lock: null });
      await db("DELETE", `mail_items?user_id=eq.${user.id}`, null, "return=minimal");
      return json({ linked: false });
    }
    if (body.action === "timesheet_key") {
      const token = String(body.token || "").trim();
      if (token.length < 8 || token.length > 200 || /\s/.test(token)) return json({ error: "bad_token" }, 400);
      await upsert("inbox_config", [{ key: "timesheet_token", value: token, updated_at: iso(Date.now()) }], "key");
      return json({ timesheets: true });
    }
    return json({ error: "action" }, 400);
  } catch (e) {
    console.error(String((e && e.message) || e));
    if (req.method === "GET") return backToApp("error");
    return json({ error: "server" }, 500);
  }
}
