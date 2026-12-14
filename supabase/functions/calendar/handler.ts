// @ts-nocheck
// Vaulted ⇄ Google Calendar (v1.40.0): Glyn's calendars on the Calendar page and Home's tile, and a
// "Vaulted" calendar in his Google account that the app writes to: his reminders, paydays, policy
// renewals, the MOT and car tax, and (v1.42.1) the dates of jobs on the To-do list.
//
// GET  …/calendar/callback?code=…&state=…        Google sends Glyn back here after he agrees
// POST …/calendar {action:"status"}                 the setup (no secrets)
// POST …/calendar {action:"events"}                 the next two weeks (Google's asked at most once a minute)
// POST …/calendar {action:"pick", on:[ids]}         which calendars the page shows
// POST …/calendar {action:"add", title, date, time, repeat, remind}   a reminder in the Vaulted calendar
// POST …/calendar {action:"remove", id}             delete one of those reminders (every repeat of it)
// POST …/calendar {action:"push", families, items}  paydays, renewals, MOT, tax, to-do jobs and shifts into the Vaulted calendar
// POST …/calendar {action:"config", clientId, clientSecret}   save the Google app's keys (two-step)
// POST …/calendar {action:"link"}                   the Google sign-in address (two-step)
// POST …/calendar {action:"unlink"}                 forget the sign-in (two-step)
// POST …/calendar {action:"cron"} + x-cron-key      from the database scheduler, every 30 minutes
//
// People calls need their Supabase login (Authorization: Bearer <jwt>), checked with the Auth API. The
// owner (profiles.role = 'owner') can do everything; Hollie (v1.41.1) can add reminders and delete the
// ones she added (each reminder records who added it: private extended property by = their user id),
// and nothing else. "Two-step" = the login's aal claim is aal2. The keys and tokens live in cal_config
// and cal_links, which the app can't read.
//
// Google: the owner's own Google Cloud app (OAuth web client): the one Vitals uses for Google Health, so its
// keys were copied in. Vaulted never revokes Google's access: grants are per Google account and project, so
// revoking Glyn's calendar sign-in would sign him out of Vitals too. Scopes: read events and the calendar
// list (everything), and full control of calendars Vaulted makes itself (just "Vaulted"), so Vaulted can
// never change anything else. The app must be "In production": while it's "Testing", Google ends the
// sign-in after 7 days. Repeating reminders are one event with a rule (RRULE), so deleting one deletes
// every repeat. Things Vaulted writes are all-day events (shifts from his rota are timed, v1.46.0), marked in their private extended properties
// (vaulted = push | reminder) so the page knows which it can delete. Each kind has its own colour in
// Google (v1.47.4, COLORS), like it has on the Calendar page.

export const APP_URL = "https://pay-calculator-iota.vercel.app";
const AUTH = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN = "https://oauth2.googleapis.com/token";
const API = "https://www.googleapis.com/calendar/v3";
export const SCOPES = [
  "https://www.googleapis.com/auth/calendar.events.readonly",
  "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
  "https://www.googleapis.com/auth/calendar.app.created",
];
export const TZ = "Europe/London";
export const VAULTED_NAME = "Vaulted";
const STATE_MINUTES = 20;                  // a sign-in must finish within this
const DAY = 86400000;
const AHEAD_DAYS = 15;                     // the page shows 14 days; a day more for the time zone
const EVENTS_GAP_MS = 60000;               // the page asks Google at most this often
const CAL_LIST_EVERY_MS = 24 * 3600000;    // the calendar list is read again once a day
const MAX_CALS = 12;                       // calendars read for the page
const MAX_EVENTS = 400;
const MAX_ITEMS = 200;                     // things pushed in one go
const KEEP_PAST_DAYS = 400;                // pushed events this far back are forgotten (left in Google)
const LOCK_MS = 120000;                    // a push, or making the Vaulted calendar, holds its lock at most this long
export const FAMILIES = ["payday", "policy", "car", "todo", "shift"];   // todo: v1.42.1; shift (his rota): v1.46.0
export const REPEATS = { none: null, weekly: "RRULE:FREQ=WEEKLY", fortnightly: "RRULE:FREQ=WEEKLY;INTERVAL=2", monthly: "RRULE:FREQ=MONTHLY", yearly: "RRULE:FREQ=YEARLY" };
// Google's event colours for what Vaulted writes (v1.47.4), close to the Calendar page's: 2 Sage, 3 Grape,
// 4 Flamingo, 5 Banana, 6 Tangerine, 7 Peacock, 9 Blueberry. A shift with times is work; an all-day one a holiday.
export const COLORS = { payday: "2", policy: "3", holiday: "4", todo: "5", car: "6", reminder: "7", work: "9" };
export const colorOf = item => (item.family === "shift" ? (item.time && item.end ? COLORS.work : COLORS.holiday) : COLORS[item.family] || null);
const COLOR_ID = /^(?:[1-9]|1[01])$/;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
const backToApp = result => new Response(null, { status: 302, headers: { Location: `${APP_URL}/?cal=${result}` } });
const iso = ms => new Date(ms).toISOString();
const enc = encodeURIComponent;
const cut = (s, n = 200) => (s == null || s === "" ? null : String(s).slice(0, n));
const sleep = ms => new Promise(r => setTimeout(r, ms));

export class Dead extends Error {}         // the sign-in has run out or been taken back: sign in again
export class CalError extends Error { constructor(code, msg) { super(msg || code); this.code = code; } }

// ── Supabase (service key) ──────────────────────────────────────────────────
function key(kind) {
  const env = globalThis.Deno.env;
  try { const all = JSON.parse(env.get(kind === "secret" ? "SUPABASE_SECRET_KEYS" : "SUPABASE_PUBLISHABLE_KEYS") || "{}"); if (all.default) return all.default; } catch (_) { /* fall back */ }
  return env.get(kind === "secret" ? "SUPABASE_SERVICE_ROLE_KEY" : "SUPABASE_ANON_KEY");
}
const base = () => globalThis.Deno.env.get("SUPABASE_URL");
function adminHeaders(extra = {}) {
  const k = key("secret");
  const h = { apikey: k, "Content-Type": "application/json", ...extra };
  if (k && k.startsWith("eyJ")) h.Authorization = `Bearer ${k}`;   // legacy JWT keys also go in Authorization
  return h;
}
async function db(method, path, body, prefer) {
  const res = await fetch(`${base()}/rest/v1/${path}`, { method, headers: adminHeaders(prefer ? { Prefer: prefer } : {}), body: body == null ? undefined : JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) throw new Error(`db ${method} ${path.split("?")[0]} ${res.status}: ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}
const upsert = (table, rows, onConflict) => db("POST", `${table}?on_conflict=${onConflict}`, rows, "resolution=merge-duplicates,return=minimal");
async function getLink() { const rows = await db("GET", "cal_links?id=eq.1&select=*"); return (rows && rows[0]) || null; }
const putLink = patch => upsert("cal_links", [{ id: 1, ...patch, updated_at: iso(Date.now()) }], "id");
// One at a time across every copy of this function (v1.40.1): two tabs or phones pushing at once put
// everything in twice, and each could make a "Vaulted" calendar. A lock is a time in cal_links
// (push_lock, make_lock), taken when it's empty or older than LOCK_MS, so one a crash left clears itself.
async function takeLock(col) {
  const now = Date.now();
  const rows = await db("PATCH", `cal_links?id=eq.1&or=${enc(`(${col}.is.null,${col}.lt.${iso(now - LOCK_MS)})`)}`, { [col]: iso(now) }, "return=representation");
  return Array.isArray(rows) && rows.length > 0;
}
const dropLock = col => db("PATCH", "cal_links?id=eq.1", { [col]: null }, "return=minimal").catch(() => {});

export async function config() {
  const rows = await db("GET", "cal_config?select=key,value") || [];
  const c = Object.fromEntries(rows.map(r => [r.key, r.value]));
  return { id: c.client_id || "", secret: c.client_secret || "", cronKey: c.cron_key || "" };
}
const ready = cfg => !!(cfg.id && cfg.secret);
const linkedOk = l => !!(l && l.refresh_token);
export const redirectUri = () => `${base()}/functions/v1/calendar/callback`;
export const CLIENT_ID_RE = /^[0-9]{6,30}-[a-z0-9]{10,64}\.apps\.googleusercontent\.com$/;
export const SECRET_RE = /^[A-Za-z0-9_-]{16,100}$/;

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
// What the page shows as the last problem: nothing from inside the database or Google.
export function problemText(e) {
  const code = e && e.code;
  const m = String((e && e.message) || e || "");
  if (code === "busy") return "Google asked Vaulted to slow down. It'll try again shortly.";
  if (code === "keys_refused") return "Google didn't accept the app's keys. Check them in Diag → Calendar.";
  if (code === "scopes") return "Google hasn't given Vaulted everything it needs. Connect again and tick every box.";
  if (/^db /.test(m)) return "Couldn't save to Vaulted's database.";
  if (/token refresh/.test(m)) return "Couldn't renew the Google sign-in.";
  return "Couldn't reach Google Calendar.";
}

// ── Days in the UK ──────────────────────────────────────────────────────────
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
export const ukDay = (ms = Date.now()) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
export function dayOk(s) {
  if (!DAY_RE.test(String(s || ""))) return false;
  const [y, m, d] = s.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}
export function addDays(s, n) {
  const [y, m, d] = s.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}
const dayNum = s => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10)) / DAY;
// A time on a day, plus some minutes, as Google's local date-time ("2026-12-08T19:30:00").
export function localPlus(day, hhmm, minutes) {
  const [y, m, d] = day.split("-").map(Number), [hh, mm] = hhmm.split(":").map(Number);
  return new Date(Date.UTC(y, m - 1, d, hh, mm + minutes)).toISOString().slice(0, 19);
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
// Every scope Vaulted asked for: Google lets people untick some.
export const allScopes = granted => { const g = new Set(String(granted || "").split(/\s+/)); return SCOPES.every(s => g.has(s)); };
// A usable access token (they last an hour), renewed when it's nearly out. null = signed out.
// Renewing happens under a lock, so two calls at once don't both renew it.
const fresh = l => !!(l && l.access_token && l.access_expires && Date.parse(l.access_expires) > Date.now() + 60000);
async function accessToken(link, cfg, force = false) {
  if (!force && fresh(link)) return link.access_token;
  const had = link.access_token;
  for (let attempt = 0; attempt < 24; attempt++) {
    const stamp = iso(Date.now());
    const got = await db("PATCH", `cal_links?id=eq.1&or=(refresh_lock.is.null,refresh_lock.lt.${enc(iso(Date.now() - 30000))})`, { refresh_lock: stamp }, "return=representation");
    if (Array.isArray(got) && got.length === 1) {
      try {
        const cur = got[0];
        Object.assign(link, cur);
        if (cur.access_token && cur.access_token !== had && fresh(cur)) return cur.access_token;   // someone just renewed it
        if (!cur.refresh_token) return null;
        const r = await tokenRequest(cfg, { grant_type: "refresh_token", refresh_token: cur.refresh_token });
        if (!r.ok) {
          const err = String(r.data.error || "");
          if (err === "invalid_grant") return null;   // run out or taken back: sign in again
          if (err === "invalid_client" || err === "unauthorized_client") throw new CalError("keys_refused", `token refresh ${r.status} ${err}`);
          throw new Error(`token refresh ${r.status} ${err}`.trim());
        }
        const patch = { access_token: r.data.access_token, access_expires: iso(Date.now() + (Number(r.data.expires_in) || 3600) * 1000) };
        if (r.data.refresh_token) patch.refresh_token = r.data.refresh_token;
        await db("PATCH", "cal_links?id=eq.1", patch, "return=minimal");
        Object.assign(link, patch);
        return patch.access_token;
      } finally {
        await db("PATCH", `cal_links?id=eq.1&refresh_lock=eq.${enc(stamp)}`, { refresh_lock: null }, "return=minimal").catch(() => {});
      }
    }
    await sleep(500);   // someone else is renewing it: wait for theirs
    const cur = await getLink();
    if (!cur) return null;
    if (cur.access_token && cur.access_token !== had && fresh(cur)) { Object.assign(link, cur); return cur.access_token; }
  }
  throw new Error("token refresh busy");
}

// ── Google Calendar ─────────────────────────────────────────────────────────
async function g(token, method, path, opts = {}) {
  const url = new URL(API + path);
  for (const [k, v] of Object.entries(opts.query || {})) if (v != null) url.searchParams.set(k, String(v));
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/json" };
  if (opts.body) headers["Content-Type"] = "application/json";
  const res = await fetch(url.toString(), { method, headers, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const text = await res.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch (_) { data = {}; }
  return { ok: res.ok, status: res.status, data: data || {} };
}
// Why Google said no: rateLimitExceeded, insufficientPermissions, notFound…
export const reasonOf = r => {
  const e = r && r.data && r.data.error;
  if (!e || typeof e !== "object") return "";
  return String((Array.isArray(e.errors) && e.errors[0] && e.errors[0].reason) || e.status || "");
};
// A call with the stored sign-in: renewed once on 401.
async function call(link, cfg, method, path, opts) {
  let token = await accessToken(link, cfg);
  if (!token) throw new Dead("signed out");
  let r = await g(token, method, path, opts);
  if (r.status === 401) {
    token = await accessToken(link, cfg, true);
    if (!token) throw new Dead("signed out");
    r = await g(token, method, path, opts);
    if (r.status === 401) throw new Dead("signed out");
  }
  const why = reasonOf(r);
  if (r.status === 429 || (r.status === 403 && /rate|quota/i.test(why))) throw new CalError("busy", `google ${r.status} ${why}`);
  if (r.status === 403 && /insufficient/i.test(why)) throw new CalError("scopes", `google 403 ${why}`);
  return r;
}
// A few at a time. Signed out, too busy or missing scopes stops the lot; anything else just skips one.
async function pool(list, n, fn) {
  let i = 0, stop = null;
  await Promise.all(Array.from({ length: Math.min(n, list.length) }, async () => {
    while (i < list.length && !stop) {
      const item = list[i++];
      try { await fn(item); }
      catch (e) { if (e instanceof Dead || e instanceof CalError) stop = stop || e; else console.error("calendar", String((e && e.message) || e)); }
    }
  }));
  if (stop) throw stop;
}

// The calendar list, tidied: the main one first, then the rest by name. Which the page shows (on) is kept
// from before; a new one starts as Google shows it (selected). Vaulted's own is always shown.
export function calRows(items, prev, vaultedId) {
  const was = new Map((Array.isArray(prev) ? prev : []).map(c => [c.id, c]));
  const color = s => (/^#[0-9a-f]{6}$/i.test(String(s || "")) ? String(s).toLowerCase() : null);
  return (Array.isArray(items) ? items : []).filter(c => c && c.id && !c.deleted).map(c => {
    const id = String(c.id).slice(0, 300);
    const vaulted = !!vaultedId && id === vaultedId;
    return {
      id, name: cut(c.summaryOverride || c.summary || id, 80), color: color(c.backgroundColor), primary: !!c.primary, vaulted,
      on: vaulted ? true : was.has(id) ? !!was.get(id).on : !!c.selected && !c.hidden,
    };
  }).sort((a, b) => (Number(b.primary) - Number(a.primary)) || (Number(a.vaulted) - Number(b.vaulted)) || String(a.name).localeCompare(String(b.name))).slice(0, 50);
}
async function readCalendars(link, cfg) {
  const r = await call(link, cfg, "GET", "/users/me/calendarList", { query: { maxResults: 250, fields: "items(id,summary,summaryOverride,backgroundColor,primary,selected,hidden,deleted)" } });
  if (!r.ok) throw new Error(`calendar list ${r.status}`);
  const calendars = calRows(r.data.items, link.calendars, link.vaulted_cal);
  // A Vaulted calendar made a moment ago may not be in the list yet.
  if (link.vaulted_cal && !calendars.some(c => c.id === link.vaulted_cal)) calendars.push({ id: link.vaulted_cal, name: VAULTED_NAME, color: null, primary: false, vaulted: true, on: true });
  const primary = calendars.find(c => c.primary);
  const patch = { calendars, calendars_at: iso(Date.now()) };
  if (primary && /@/.test(primary.id)) patch.email = cut(primary.id, 200);
  await putLink(patch);
  Object.assign(link, patch);
  return calendars;
}
// The calendars the page shows: the ones ticked, and Vaulted's.
export function shownCals(link) {
  const ids = (Array.isArray(link && link.calendars) ? link.calendars : []).filter(c => c && c.on).map(c => c.id);
  if (link && link.vaulted_cal && !ids.includes(link.vaulted_cal)) ids.push(link.vaulted_cal);
  return ids.slice(0, MAX_CALS);
}
// An event, tidied for the page: s/e = Google's start and end (a day for all-day ones, else a date-time),
// k = r (a reminder from Vaulted, which the page can delete) | p (pushed by Vaulted) | null. For its colour
// (v1.47.4): f = a pushed one's family (payday, policy, car, todo, shift), and c = its own colour in
// Google (an event colorId), when it has one.
export function eventRow(ev, cal) {
  if (!ev || !ev.id || ev.status === "cancelled") return null;
  const me = Array.isArray(ev.attendees) ? ev.attendees.find(a => a && a.self) : null;
  if (me && me.responseStatus === "declined") return null;
  const s = ev.start || {}, e = ev.end || {};
  const all = !!s.date;
  const start = s.date || s.dateTime;
  if (!start) return null;
  const vp = (ev.extendedProperties && ev.extendedProperties.private) || {};
  const fam = vp.vaulted === "push" ? String(vp.key || "").split(":")[0] : "";
  const color = String(ev.colorId || "");
  return {
    id: String(ev.id).slice(0, 300), cal, t: cut(String(ev.summary || "").trim(), 120) || "(No title)",
    s: start, e: e.date || e.dateTime || start, all,
    k: vp.vaulted === "reminder" ? "r" : vp.vaulted === "push" ? "p" : null, rec: ev.recurringEventId ? 1 : 0,
    by: vp.vaulted === "reminder" && vp.by ? cut(vp.by, 64) : null,   // who added a reminder (v1.41.1)
    ...(FAMILIES.includes(fam) ? { f: fam } : {}),
    ...(COLOR_ID.test(color) ? { c: color } : {}),
  };
}
const startMs = x => (x.all ? Date.parse(x.s + "T00:00:00Z") : Date.parse(x.s)) || 0;
export const sortEvents = list => [...list].sort((a, b) => startMs(a) - startMs(b) || Number(b.all) - Number(a.all) || String(a.t).localeCompare(String(b.t)));
// The next two weeks (and the last day, for today's), from every calendar shown. Kept for Home.
async function readEvents(link, cfg) {
  const now = Date.now();
  const query = {
    singleEvents: "true", orderBy: "startTime", timeMin: iso(now - DAY), timeMax: iso(now + AHEAD_DAYS * DAY), maxResults: 250, timeZone: TZ,
    fields: "items(id,status,summary,start,end,recurringEventId,extendedProperties,colorId,attendees(self,responseStatus))",
  };
  const out = [];
  let vaultedGone = false;
  await pool(shownCals(link), 4, async id => {
    const r = await call(link, cfg, "GET", `/calendars/${enc(id)}/events`, { query });
    if (r.status === 404 || r.status === 410) { if (id === link.vaulted_cal) vaultedGone = true; return; }   // taken out of Google
    if (!r.ok) throw new Error(`events ${r.status}`);
    for (const ev of r.data.items || []) { const row = eventRow(ev, id); if (row) out.push(row); }
  });
  const events = sortEvents(out).slice(0, MAX_EVENTS);
  const patch = { events, events_at: iso(Date.now()), last_error: null };
  await putLink(patch);
  Object.assign(link, patch);
  if (vaultedGone) await dropVaulted(link, link.vaulted_cal);   // made again when it's next needed
  return events;
}
// The "Vaulted" calendar, made the first time it's needed (once, however many ask at the same time,
// here or in another copy of this function). A new one starts with nothing pushed.
async function ensureVaulted(link, cfg) {
  if (link.vaulted_cal) return link.vaulted_cal;
  if (!link._making) link._making = makeVaulted(link, cfg).finally(() => { link._making = null; });
  return await link._making;
}
async function makeVaulted(link, cfg) {
  const use = l => { Object.assign(link, { vaulted_cal: l.vaulted_cal, calendars: l.calendars }); return l.vaulted_cal; };
  if (!(await takeLock("make_lock"))) {   // another copy is making it: use the one it makes
    for (let i = 0; i < 15; i++) {
      await sleep(1000);
      const l = await getLink();
      if (l && l.vaulted_cal) return use(l);
    }
    throw new Error("make calendar busy");
  }
  try {
    const fresh = await getLink();   // made by another copy just now
    if (fresh && fresh.vaulted_cal) return use(fresh);
    const r = await call(link, cfg, "POST", "/calendars", { body: { summary: VAULTED_NAME, description: "Paydays, renewals and reminders from Vaulted.", timeZone: TZ } });
    if (!r.ok || !r.data || !r.data.id) throw new Error(`make calendar ${r.status}`);
    const id = String(r.data.id).slice(0, 300);
    await db("DELETE", "cal_pushed?key=not.is.null", null, "return=minimal");
    const calendars = [...(link.calendars || []).filter(c => !c.vaulted), { id, name: VAULTED_NAME, color: null, primary: false, vaulted: true, on: true }];
    await putLink({ vaulted_cal: id, calendars });
    Object.assign(link, { vaulted_cal: id, calendars });
    return id;
  } finally { await dropLock("make_lock"); }
}
// Forgets the Vaulted calendar when Google says it's gone (deleted in Google, or another account).
async function dropVaulted(link, cal) {
  if (!cal || link.vaulted_cal !== cal) return;
  const calendars = (link.calendars || []).filter(c => c.id !== cal && !c.vaulted);
  await putLink({ vaulted_cal: null, calendars });
  Object.assign(link, { vaulted_cal: null, calendars });
}
// Adds an event to the Vaulted calendar; made again if it's been deleted in Google.
async function insertEvent(link, cfg, body) {
  for (let tries = 0; tries < 2; tries++) {
    const cal = await ensureVaulted(link, cfg);
    const r = await call(link, cfg, "POST", `/calendars/${enc(cal)}/events`, { body });
    if (r.ok && r.data && r.data.id) return { cal, id: String(r.data.id) };
    if ((r.status === 404 || r.status === 410) && tries === 0) { await dropVaulted(link, cal); continue; }
    throw new Error(`add event ${r.status} ${reasonOf(r)}`.trim());
  }
  throw new Error("add event");
}

// ── Reminders added on the Calendar page ───────────────────────────────────
// Checks what the page sent and makes Google's event. All-day unless there's a time; remind = minutes
// before the start (for all-day ones, before midnight: 360 is 6pm the day before).
export function reminderBody(input) {
  const title = String((input && input.title) || "").replace(/\s+/g, " ").trim();
  const date = String((input && input.date) || "");
  const time = String((input && input.time) || "");
  const repeat = String((input && input.repeat) || "none");
  const remind = input && input.remind != null && input.remind !== "" ? Number(input.remind) : null;
  if (!title || title.length > 120) return { error: "bad_title" };
  if (!dayOk(date)) return { error: "bad_date" };
  const span = dayNum(date) - dayNum(ukDay());
  if (span < -366 || span > 366 * 5) return { error: "bad_date" };
  if (time && !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return { error: "bad_time" };
  if (!(repeat in REPEATS)) return { error: "bad_repeat" };
  if (remind != null && !(Number.isInteger(remind) && remind >= 0 && remind <= 40320)) return { error: "bad_remind" };
  const body = {
    summary: title,
    start: time ? { dateTime: `${date}T${time}:00`, timeZone: TZ } : { date },
    end: time ? { dateTime: localPlus(date, time, 30), timeZone: TZ } : { date: addDays(date, 1) },
    reminders: { useDefault: false, overrides: remind != null ? [{ method: "popup", minutes: remind }] : [] },
    extendedProperties: { private: { vaulted: "reminder" } },
    colorId: COLORS.reminder,
  };
  if (!time) body.transparency = "transparent";   // all day, but not busy
  if (REPEATS[repeat]) body.recurrence = [REPEATS[repeat]];
  return { body };
}

// ── Paydays, renewals, MOT, tax and to-do jobs ──────────────────────────────
// One thing to put in the Vaulted calendar, checked: {key, family, title, date, remind}, and (v1.46.0, a shift)
// a start and end time ("08:15", "17:00") and a line about it (note).
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
export function itemOf(x) {
  if (!x || typeof x !== "object") return null;
  const family = String(x.family || "");
  const k = String(x.key || "");
  if (!FAMILIES.includes(family) || !k.startsWith(family + ":") || !/^[a-z]+:[A-Za-z0-9:._-]{1,120}$/.test(k)) return null;
  const title = String(x.title || "").replace(/\s+/g, " ").trim().slice(0, 120);
  if (!title || !dayOk(String(x.date || ""))) return null;
  const remind = x.remind == null ? null : Number(x.remind);
  if (remind != null && !(Number.isInteger(remind) && remind >= 0 && remind <= 40320)) return null;
  const time = x.time == null || x.time === "" ? null : String(x.time), end = x.end == null || x.end === "" ? null : String(x.end);
  if ((time == null) !== (end == null)) return null;
  if (time != null && (!HHMM.test(time) || !HHMM.test(end) || end <= time)) return null;
  const note = x.note == null ? null : String(x.note).replace(/\s+/g, " ").trim().slice(0, 200) || null;
  return { key: k, family, title, date: String(x.date), remind, time, end, note };
}
export function pushBody(item) {
  const timed = !!(item.time && item.end);
  const body = {
    summary: item.title,
    start: timed ? { dateTime: `${item.date}T${item.time}:00`, timeZone: TZ } : { date: item.date },
    end: timed ? { dateTime: `${item.date}T${item.end}:00`, timeZone: TZ } : { date: addDays(item.date, 1) },
    reminders: { useDefault: false, overrides: item.remind != null ? [{ method: "popup", minutes: item.remind }] : [] },
    extendedProperties: { private: { vaulted: "push", key: item.key } },
    transparency: timed ? "opaque" : "transparent",   // a shift shows as busy
  };
  if (item.note) body.description = item.note;
  const color = colorOf(item);
  if (color) body.colorId = color;
  return body;
}
// The colour's in it (v1.47.4), so everything still to come was sent again once, with its colour.
export async function hashOf(item) {
  const extra = item.time || item.note ? [item.time || null, item.end || null, item.note || null] : [];
  const bytes = new TextEncoder().encode(JSON.stringify([item.title, item.date, item.remind, ...extra, colorOf(item)]));
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(d.slice(0, 12), b => b.toString(16).padStart(2, "0")).join("");
}
// Puts the families sent into the Vaulted calendar: new ones added, changed ones moved or renamed, ones
// no longer sent deleted (only those still to come: past ones are left as they were). One push at a
// time (v1.40.1): another one already going answers busy, and changes nothing.
export async function push(link, cfg, families, rawItems) {
  const fams = [...new Set((Array.isArray(families) ? families : []).map(String))].filter(f => FAMILIES.includes(f));
  if (!fams.length) return { added: 0, changed: 0, deleted: 0, same: 0 };
  if (!(await takeLock("push_lock"))) return { added: 0, changed: 0, deleted: 0, same: 0, busy: true };
  try { return await pushLocked(link, cfg, fams, rawItems); } finally { await dropLock("push_lock"); }
}
async function pushLocked(link, cfg, fams, rawItems) {
  const seen = new Set();
  const items = (Array.isArray(rawItems) ? rawItems : []).slice(0, MAX_ITEMS * 2).map(itemOf)
    .filter(x => x && fams.includes(x.family) && !seen.has(x.key) && seen.add(x.key)).slice(0, MAX_ITEMS);
  // Still there? Deleted in Google means a new one, with everything put in again.
  if (link.vaulted_cal) {
    const chk = await call(link, cfg, "GET", `/calendars/${enc(link.vaulted_cal)}`, { query: { fields: "id" } });
    if (chk.status === 404 || chk.status === 410) await dropVaulted(link, link.vaulted_cal);
  }
  await ensureVaulted(link, cfg);
  const rows = (await db("GET", `cal_pushed?family=in.(${fams.join(",")})&select=*`)) || [];
  const byKey = new Map(rows.map(r => [r.key, r]));
  const out = { added: 0, changed: 0, deleted: 0, same: 0 };
  const stamp = iso(Date.now());
  await pool(items, 4, async item => {
    const h = await hashOf(item);
    const was = byKey.get(item.key);
    if (was && was.hash === h && was.cal === link.vaulted_cal) { out.same++; return; }
    const body = pushBody(item);
    let cal = link.vaulted_cal, id = null;
    if (was && was.cal === link.vaulted_cal && was.event_id) {
      const r = await call(link, cfg, "PUT", `/calendars/${enc(cal)}/events/${enc(was.event_id)}`, { body });
      if (r.ok) { id = was.event_id; out.changed++; }
      else if (r.status !== 404 && r.status !== 410) throw new Error(`change event ${r.status}`);
    }
    if (!id) { const made = await insertEvent(link, cfg, body); cal = made.cal; id = made.id; out.added++; }
    await upsert("cal_pushed", [{ key: item.key, family: item.family, cal, event_id: id, hash: h, day: item.date, updated_at: stamp }], "key");
  });
  const today = ukDay(), wanted = new Set(items.map(x => x.key));
  const stale = rows.filter(r => !wanted.has(r.key));
  await pool(stale, 4, async r => {
    const day = String(r.day || "").slice(0, 10);
    if (dayOk(day) && day < today) {   // already happened: leave it in Google, and forget it once it's old
      if (dayNum(today) - dayNum(day) > KEEP_PAST_DAYS) await db("DELETE", `cal_pushed?key=eq.${enc(r.key)}`, null, "return=minimal");
      return;
    }
    if (r.cal && r.event_id) {
      const d = await call(link, cfg, "DELETE", `/calendars/${enc(r.cal)}/events/${enc(r.event_id)}`);
      if (!d.ok && d.status !== 404 && d.status !== 410) throw new Error(`delete event ${d.status}`);
    }
    await db("DELETE", `cal_pushed?key=eq.${enc(r.key)}`, null, "return=minimal");
    out.deleted++;
  });
  out.swept = await sweep(link, cfg, today);
  try { out.recoloured = await recolour(link, cfg); }
  catch (e) { if (e instanceof Dead) throw e; console.error("recolour", String((e && e.message) || e)); }   // only looks: the push still counts
  await putLink({ pushed_at: stamp });
  return out;
}
// Reminders added before they had a colour (v1.47.4) get the reminders' one. Any with a colour already
// (every one added since, or one Glyn's changed in Google) is left as it is.
async function recolour(link, cfg) {
  const cal = link.vaulted_cal;
  if (!cal) return 0;
  const r = await call(link, cfg, "GET", `/calendars/${enc(cal)}/events`, { query: { privateExtendedProperty: "vaulted=reminder", maxResults: "2500", fields: "items(id,status,colorId)" } });
  if (!r.ok || !r.data || !Array.isArray(r.data.items)) return 0;
  let n = 0;
  await pool(r.data.items.filter(e => e && e.id && e.status !== "cancelled" && !e.colorId), 4, async e => {
    const p = await call(link, cfg, "PATCH", `/calendars/${enc(cal)}/events/${enc(e.id)}`, { body: { colorId: COLORS.reminder } });
    if (p.ok) n++;
  });
  return n;
}
// Events Vaulted pushed that aren't the copy on record: another copy of an item (two pushes at once,
// before v1.40.1), or one still to come that it lost track of. Past ones it has let go of stay put.
async function sweep(link, cfg, today) {
  const cal = link.vaulted_cal;
  if (!cal) return 0;
  const r = await call(link, cfg, "GET", `/calendars/${enc(cal)}/events`, { query: { privateExtendedProperty: "vaulted=push", maxResults: "2500", fields: "items(id,start,extendedProperties/private)" } });
  if (!r.ok || !r.data || !Array.isArray(r.data.items)) return 0;
  const rows = (await db("GET", "cal_pushed?select=key,cal,event_id")) || [];
  const onRecord = new Set(rows.filter(x => x.cal === cal).map(x => x.key));
  const kept = new Set(rows.map(x => x.event_id));
  let n = 0;
  await pool(r.data.items, 4, async e => {
    const vp = (e.extendedProperties && e.extendedProperties.private) || {};
    if (vp.vaulted !== "push" || !e.id || kept.has(e.id)) return;
    const day = String((e.start && (e.start.date || e.start.dateTime)) || "").slice(0, 10);
    if (!onRecord.has(vp.key) && !(dayOk(day) && day >= today)) return;   // past and let go of
    const d = await call(link, cfg, "DELETE", `/calendars/${enc(cal)}/events/${enc(e.id)}`);
    if (d.ok || d.status === 404 || d.status === 410) n++;
  });
  return n;
}

// ── The scheduler, every 30 minutes ─────────────────────────────────────────
export async function cron(cfg) {
  const link = await getLink();
  if (!linkedOk(link) || link.status !== "ok" || !ready(cfg)) return { checked: 0 };
  try {
    if (Date.now() - (Date.parse(link.calendars_at || "") || 0) > CAL_LIST_EVERY_MS) await readCalendars(link, cfg);
    const events = await readEvents(link, cfg);
    return { checked: 1, events: events.length };
  } catch (e) {
    if (e instanceof Dead) { await putLink({ status: "reauth", last_error: null }); return { checked: 1, status: "reauth" }; }
    await putLink({ last_error: problemText(e) }).catch(() => {});
    return { checked: 1, error: e.code || "google" };
  }
}

// ── Google sends him back here ──────────────────────────────────────────────
async function callback(url, cfg) {
  const state = url.searchParams.get("state") || "";
  if (!state) return backToApp("error");
  const rows = await db("GET", `cal_links?id=eq.1&pending_state=eq.${enc(state)}&select=*`);
  const link = rows && rows[0];
  if (!link) return backToApp("expired");
  const used = await db("PATCH", `cal_links?id=eq.1&pending_state=eq.${enc(state)}`, { pending_state: null, pending_at: null }, "return=representation");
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
  // A box left unticked: nothing's kept, and Connect asks again (with every box). Not revoked: see the top.
  if (!allScopes(r.data.scope) || !refresh) return backToApp(refresh ? "scopes" : "error");
  const now = Date.now();
  const fresh = {
    ...link, access_token: r.data.access_token, refresh_token: refresh, access_expires: iso(now + (Number(r.data.expires_in) || 3600) * 1000),
    scope: cut(r.data.scope, 500), consented_at: iso(now), linked_at: link.linked_at || iso(now), status: "ok", last_error: null, refresh_lock: null,
  };
  await putLink({
    access_token: fresh.access_token, refresh_token: fresh.refresh_token, access_expires: fresh.access_expires, scope: fresh.scope,
    consented_at: fresh.consented_at, linked_at: fresh.linked_at, status: "ok", last_error: null, refresh_lock: null,
  });
  try {
    const was = link.email;
    await readCalendars(fresh, cfg);
    // Another Google account, or the Vaulted calendar's been deleted in Google: start a new one.
    if (fresh.vaulted_cal) {
      const check = await call(fresh, cfg, "GET", `/calendars/${enc(fresh.vaulted_cal)}`, { query: { fields: "id" } });
      if (!check.ok || (was && fresh.email && was !== fresh.email)) await dropVaulted(fresh, fresh.vaulted_cal);
    }
    await ensureVaulted(fresh, cfg);
    await readEvents(fresh, cfg);
  } catch (e) {
    console.error("first read", String((e && e.message) || e));
    await putLink({ last_error: problemText(e) }).catch(() => {});
  }
  return backToApp("linked");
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
      return json(await cron(cfg));
    }

    const user = await caller(req);
    if (!user) return json({ error: "signin" }, 401);
    const role = await roleOf(user);
    if (role !== "owner" && !(role && ["add", "remove"].includes(body.action))) return json({ error: "owner_only" }, 403);

    if (body.action === "status") {   // no secrets here
      const link = await getLink();
      const linked = linkedOk(link);
      return json({
        configured: ready(cfg), twoStep: user.aal === "aal2", linked,
        status: linked ? link.status || null : null,
        email: linked ? link.email || null : null,
        consentedAt: linked ? link.consented_at || null : null,
        calendars: linked && Array.isArray(link.calendars) ? link.calendars.map(c => ({ id: c.id, name: c.name, color: c.color, primary: !!c.primary, vaulted: !!c.vaulted, on: !!c.on })) : [],
        vaulted: linked ? !!link.vaulted_cal : false,
        eventsAt: linked ? link.events_at || null : null,
        pushedAt: linked ? link.pushed_at || null : null,
        problem: linked && link.last_error ? String(link.last_error).slice(0, 160) : null,
        redirect: redirectUri(),
      });
    }

    // Everyday use: the page's events, which calendars it shows, and reminders.
    if (["events", "pick", "add", "remove", "push"].includes(body.action)) {
      const link = await getLink();
      if (!linkedOk(link) || !ready(cfg)) return json({ linked: false });
      if (link.status !== "ok") return json({ linked: true, status: link.status || null });
      try {
        if (body.action === "events") {
          const fresh = Date.now() - (Date.parse(link.events_at || "") || 0) < EVENTS_GAP_MS && !body.force;
          const events = fresh ? link.events || [] : await readEvents(link, cfg);
          return json({ linked: true, status: "ok", events, at: link.events_at || null });
        }
        if (body.action === "pick") {
          const on = new Set((Array.isArray(body.on) ? body.on : []).map(String));
          const calendars = (link.calendars || []).map(c => ({ ...c, on: c.vaulted ? true : on.has(c.id) }));
          if (calendars.filter(c => c.on).length > MAX_CALS) return json({ error: "too_many" }, 400);
          await putLink({ calendars });
          link.calendars = calendars;
          const events = await readEvents(link, cfg);
          return json({ linked: true, status: "ok", calendars, events });
        }
        if (body.action === "add") {
          const made = reminderBody(body);
          if (made.error) return json({ error: made.error }, 400);
          made.body.extendedProperties.private.by = user.id;
          const ev = await insertEvent(link, cfg, made.body);
          const events = await readEvents(link, cfg);
          return json({ linked: true, status: "ok", added: ev.id, events });
        }
        if (body.action === "remove") {
          const id = String(body.id || "");
          if (!/^[A-Za-z0-9_-]{5,300}$/.test(id)) return json({ error: "bad_id" }, 400);
          if (!link.vaulted_cal) return json({ error: "not_found" }, 404);
          const cal = enc(link.vaulted_cal);
          const r = await call(link, cfg, "GET", `/calendars/${cal}/events/${enc(id)}`, { query: { fields: "id,recurringEventId,extendedProperties,status" } });
          if (r.status === 404 || r.status === 410 || (r.ok && r.data.status === "cancelled")) return json({ linked: true, status: "ok", gone: true, events: await readEvents(link, cfg) });
          if (!r.ok) throw new Error(`event ${r.status}`);
          const vp = (r.data.extendedProperties && r.data.extendedProperties.private) || {};
          if (vp.vaulted !== "reminder") return json({ error: "not_reminder" }, 400);
          if (role !== "owner" && vp.by !== user.id) return json({ error: "not_yours" }, 403);   // Hollie: only hers
          const target = r.data.recurringEventId || r.data.id;   // every repeat of it
          const d = await call(link, cfg, "DELETE", `/calendars/${cal}/events/${enc(target)}`);
          if (!d.ok && d.status !== 404 && d.status !== 410) throw new Error(`delete event ${d.status}`);
          return json({ linked: true, status: "ok", removed: true, events: await readEvents(link, cfg) });
        }
        if (body.action === "push") {
          const out = await push(link, cfg, body.families, body.items);
          return json({ linked: true, status: "ok", ...out });
        }
      } catch (e) {
        if (e instanceof Dead) { await putLink({ status: "reauth", last_error: null }); return json({ linked: true, status: "reauth" }); }
        await putLink({ last_error: problemText(e) }).catch(() => {});
        return json({ linked: true, error: e.code || "google", problem: problemText(e) });
      }
    }

    if (user.aal !== "aal2") return json({ error: "two_step" }, 403);

    if (body.action === "config") {
      const id = String(body.clientId || "").trim(), secret = String(body.clientSecret || "").trim();
      if (!CLIENT_ID_RE.test(id)) return json({ error: "bad_client_id" }, 400);
      if (!SECRET_RE.test(secret)) return json({ error: "bad_secret" }, 400);
      // Google checks the pair: a made-up refresh token is refused as invalid_grant for the right keys,
      // and invalid_client for wrong ones.
      const test = await tokenRequest({ id, secret }, { grant_type: "refresh_token", refresh_token: "vaulted-key-check" });
      const err = String(test.data.error || "");
      if (err === "invalid_client" || err === "unauthorized_client") return json({ error: "keys_refused" }, 400);
      if (test.status >= 500 || (!err && !test.ok)) return json({ error: "google" }, 400);
      const stamp = iso(Date.now());
      await upsert("cal_config", [{ key: "client_id", value: id, updated_at: stamp }, { key: "client_secret", value: secret, updated_at: stamp }], "key");
      if (cfg.id && cfg.id !== id) await db("PATCH", "cal_links?id=eq.1&refresh_token=not.is.null", { status: "reauth", last_error: null }, "return=minimal");
      return json({ configured: true });
    }
    if (body.action === "link") {
      if (!ready(cfg)) return json({ error: "not_configured" });
      const state = randomToken();
      await putLink({ owner_id: user.id, pending_state: state, pending_at: iso(Date.now()) });
      const q = new URLSearchParams({
        client_id: cfg.id, redirect_uri: redirectUri(), response_type: "code", scope: SCOPES.join(" "), state,
        access_type: "offline", prompt: "consent", include_granted_scopes: "false",
      });
      return json({ url: `${AUTH}?${q}` });
    }
    if (body.action === "unlink") {   // forgotten here only: Google's access isn't revoked (see the top)
      await putLink({ access_token: null, refresh_token: null, access_expires: null, scope: null, status: null, last_error: null, pending_state: null, pending_at: null, events: [], events_at: null });
      return json({ linked: false });
    }
    return json({ error: "action" }, 400);
  } catch (e) {
    console.error(String((e && e.message) || e));
    if (req.method === "GET") return backToApp("error");
    return json({ error: "server" }, 500);
  }
}
