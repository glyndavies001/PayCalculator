// @ts-nocheck
// Vaulted ⇄ the car (v1.38.0): the Kia Sportage through Smartcar (read-only), and its tax and MOT from DVLA.
//
// GET  …/car/callback?user_id=…&state=…           Smartcar sends Glyn back here after connecting the car
// POST …/car {action:"status"}                      what the Car page shows about the setup (no secrets)
// POST …/car {action:"refresh"}                     the latest from Smartcar now (at most every 30 minutes)
// POST …/car {action:"dvla_check"}                  DVLA's tax and MOT again (at most every 6 hours)
// POST …/car {action:"config", appId, clientId, clientSecret}   save the Smartcar app's keys (two-step)
// POST …/car {action:"link"}                        the Smartcar Connect address (two-step)
// POST …/car {action:"find"}                        look for the car on Smartcar after Connect (two-step)
// POST …/car {action:"unlink"}                      forget the car's connection; readings kept (two-step)
// POST …/car {action:"dvla", key, reg}              save the DVLA key and number plate, and check them (two-step)
// POST …/car {action:"fuel_check"}                  the station's fuel price again (at most every 3 hours)
// POST …/car {action:"fuel_config", clientId, clientSecret}   save the Fuel Finder keys (two-step)
// POST …/car {action:"fuel_find", postcode}         the forecourts in a postcode area, to pick from (two-step)
// POST …/car {action:"fuel_pick", node, name, brand, postcode}   use that station's price (two-step)
// POST …/car {action:"fuel_forget"}                 stop using a station's price (two-step)
// POST …/car {action:"hook_key", amt}                the Application Management Token for the webhook (two-step)
// POST …/car/webhook                                Smartcar's deliveries, signed with that token (v1.40.0)
// POST …/car {action:"cron"} + x-cron-key           from the database scheduler, every 4 hours
//
// People calls need their Supabase login (Authorization: Bearer <jwt>), checked with the Auth API. It's a
// shared car: anyone in the household (a profiles row) gets status, refresh and dvla_check; only the owner
// (profiles.role = 'owner') changes the setup, and only with two-step (the login's aal claim is aal2).
//
// Smartcar (v3, API Authentication): one app token from the app's Client ID and secret (an hour, kept in
// car_config), sent with the sc-user-id header that Connect hands back. Vaulted only reads signals: no
// commands. The free plan allows a set number of calls per car each month, so Vaulted counts them and
// stops early (cron at CALLS_SOFT, the page at CALLS_HARD).
// A 2023 Sportage reports in after a drive (about 5 minutes after the ignition goes off), when it's left
// unlocked for 5 minutes, and so on, so each reading is kept against the time the car reported (oemUpdatedAt).
// DVLA: the Vehicle Enquiry Service with the owner's API key and the number plate.
// Fuel Finder (v1.38.1): the government's live fuel prices, which every UK forecourt must report within 30
// minutes of a change. The owner's own API keys (OAuth client credentials); the forecourts and their prices
// come in batches of 500, so finding the station reads them all once, and after that only the prices
// that changed since the last check are read (twice a day). The station's price becomes the fuel price
// the Car page's costs use.
// Fuel Finder only answers from the UK: anywhere else gets a 403 (as does a second request with the same keys
// while one's still going). So Vaulted always runs this function in London (forceFunctionRegion=eu-west-2, from
// the page and the scheduler), and a 403 isn't taken as the keys (v1.47.2): Vaulted waits a moment, asks once
// more, then says it couldn't reach Fuel Finder. Only a 400 or 401 means the keys were turned down.

export const APP_URL = "https://pay-calculator-iota.vercel.app";
const CONNECT = "https://connect.smartcar.com/oauth/authorize";
const IAM = "https://iam.smartcar.com/oauth2/token";
const API = "https://vehicle.api.smartcar.com/v3";
const DVLA = "https://driver-vehicle-licensing.api.gov.uk/vehicle-enquiry/v1/vehicles";
export const EXTERNAL_ID = "vaulted-household";   // Vaulted's name for the account on Smartcar
const STATE_MINUTES = 30;                // a Connect must finish within this
const REFRESH_GAP_MS = 30 * 60000;       // the page can ask Smartcar at most this often
const CRON_GAP_MS = 3.5 * 3600000;       // the scheduler (every 4 hours) skips when the page asked lately
export const CALLS_SOFT = 400;           // the scheduler stops for the month after this many calls
export const CALLS_HARD = 480;           // and the page after this many
const DVLA_EVERY_MS = 20 * 3600000;
const DVLA_PAGE_GAP_MS = 6 * 3600000;
const KM_PER_MI = 1.609344;
const FF = "https://www.fuel-finder.service.gov.uk/api/v1";
const FF_BATCH = 500;                    // forecourts and prices come in batches of this many
const FF_MAX_BATCHES = 40;               // about 8,300 forecourts is 17 batches: stop well past that
const FF_EVERY_MS = 12 * 3600000;        // the scheduler checks the price twice a day
const FF_PAGE_GAP_MS = 3 * 3600000;      // the page at most every 3 hours
const FF_FULL_DAYS = 7;                  // a price unchanged this long is checked against every price again
const FF_UA = "Vaulted/1.38 (personal household app)";
const FF_BLOCKED_WAIT_MS = 2000;         // after a 403 from Fuel Finder, wait this long and ask once more (v1.47.2)
const EMPTY_GAP_MS = 60000;              // until the first reading arrives, Smartcar can be asked again after a minute

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
const backToApp = result => new Response(null, { status: 302, headers: { Location: `${APP_URL}/?car=${result}` } });
const iso = ms => new Date(ms).toISOString();
const enc = encodeURIComponent;
const cut = (s, n = 200) => (s == null || s === "" ? null : String(s).slice(0, n));
export const num = v => (v == null || v === "" || typeof v === "boolean" || !isFinite(Number(v)) ? null : Number(v));
const round = (v, dp) => (v == null ? null : Math.round(v * 10 ** dp) / 10 ** dp);
const sleep = ms => new Promise(r => setTimeout(r, ms));

export class CarError extends Error { constructor(code, msg) { super(msg || code); this.code = code; } }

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
async function getLink() { const rows = await db("GET", "car_links?id=eq.1&select=*"); return (rows && rows[0]) || null; }
const putLink = patch => upsert("car_links", [{ id: 1, ...patch, updated_at: iso(Date.now()) }], "id");

export async function config() {
  const rows = await db("GET", "car_config?select=key,value") || [];
  const c = Object.fromEntries(rows.map(r => [r.key, r.value]));
  return {
    appId: c.app_id || "", clientId: c.client_id || "", secret: c.client_secret || "",
    token: c.token || "", tokenExp: Number(c.token_exp) || 0, dvlaKey: c.dvla_key || "", cronKey: c.cron_key || "",
    ffId: c.ff_client_id || "", ffSecret: c.ff_client_secret || "", ffToken: c.ff_token || "", ffTokenExp: Number(c.ff_token_exp) || 0,
    amt: c.amt || "",
  };
}
const ready = cfg => !!(cfg.clientId && cfg.secret);
const ffReady = cfg => !!(cfg.ffId && cfg.ffSecret);
// A reading with something in it (the first check after Connect can come back empty).
export const hasFigures = r => !!(r && (r.odometer_km != null || r.fuel_pct != null || r.fuel_l != null));
// How soon Smartcar can be asked again: a minute until the first reading's in, else `gap`.
export const pollDue = (link, gap, now = Date.now()) => now - (Date.parse((link && link.last_poll_at) || "") || 0) >= (hasFigures(link && link.latest) ? gap : EMPTY_GAP_MS);
export const redirectUri = () => `${base()}/functions/v1/car/callback`;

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
  return rows[0] ? rows[0].role || "partner" : null;
}
// The month the call count is for, in UK time ("2026-12").
export const monthKey = (ms = Date.now()) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit" }).format(new Date(ms)).slice(0, 7);
export const callsThisMonth = (link, ms = Date.now()) => (link && link.calls_month === monthKey(ms) ? Number(link.calls) || 0 : 0);

// What the page shows as the last problem: nothing from inside the database or Smartcar.
export function problemText(e) {
  const code = e && e.code;
  const m = String((e && e.message) || e || "");
  if (code === "reauth") return "Smartcar has lost access to the car. Connect it again.";
  if (code === "limit") return "Smartcar's monthly allowance for the car is used up. Readings start again next month.";
  if (code === "busy") return "Smartcar asked Vaulted to slow down. It'll try again shortly.";
  if (code === "keys_refused") return "Smartcar didn't accept the app's keys. Check them in Diag → Car.";
  if (/^db /.test(m)) return "Couldn't save to Vaulted's database.";
  return "Couldn't reach Smartcar.";
}
export function dvlaText(e) {
  const code = e && e.code;
  if (code === "dvla_key") return "DVLA didn't accept the API key.";
  if (code === "dvla_notfound") return "DVLA doesn't know that number plate.";
  if (code === "dvla_reg") return "DVLA says that number plate isn't valid.";
  if (code === "dvla_busy") return "DVLA asked Vaulted to slow down.";
  return "Couldn't reach DVLA.";
}

// ── Smartcar ────────────────────────────────────────────────────────────────
// The app token (an hour), from the Client ID and secret; kept in car_config until it's nearly out.
async function appToken(cfg, force = false) {
  if (!force && cfg.token && cfg.tokenExp - Date.now() > 120000) return cfg.token;
  const t = await tokenRequest(cfg.clientId, cfg.secret);
  if (!t.ok) throw new CarError(t.refused ? "keys_refused" : "smartcar", `token ${t.status}`);
  const stamp = iso(Date.now());
  await upsert("car_config", [{ key: "token", value: t.token, updated_at: stamp }, { key: "token_exp", value: String(t.exp), updated_at: stamp }], "key");
  cfg.token = t.token; cfg.tokenExp = t.exp;
  return t.token;
}
export async function tokenRequest(clientId, secret) {
  const res = await fetch(IAM, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: clientId, client_secret: secret }).toString(),
  });
  const data = await res.json().catch(() => ({}));
  if (res.ok && data && data.access_token) return { ok: true, token: String(data.access_token), exp: Date.now() + (Number(data.expires_in) || 3600) * 1000 };
  return { ok: false, status: res.status, refused: res.status === 400 || res.status === 401 || /invalid_client/.test(String((data && data.error) || "")) };
}
// A Smartcar error from a response: limit (the plan's allowance), busy (slow down), reauth (the connection
// has gone or been taken back), or smartcar (anything else).
export function scErrorOf(status, data) {
  const e0 = (data && Array.isArray(data.errors) ? data.errors[0] : data) || {};
  const tag = [e0.type, e0.code, e0.title].filter(Boolean).join(" ").toUpperCase();
  const msg = `smartcar ${status} ${tag}`.slice(0, 200);
  if (status === 430 || /VEHICLE_REQUEST_LIMIT|VEHICLE_LIMIT|BILLING/.test(tag)) return new CarError("limit", msg);
  if (status === 429 || /RATE_LIMIT/.test(tag)) return new CarError("busy", msg);
  if (status === 404 || ((status === 401 || status === 403) && /CONNECTION|REVOKED|DISABLED|PERMISSION|NOT_FOUND|USER/.test(tag))) return new CarError("reauth", msg);
  return new CarError("smartcar", msg);
}
async function sc(cfg, path, userId) {
  const go = t => fetch(API + path, { headers: { Authorization: `Bearer ${t}`, Accept: "application/json", ...(userId ? { "sc-user-id": userId } : {}) } });
  let res = await go(await appToken(cfg));
  if (res.status === 401) res = await go(await appToken(cfg, true));   // the token ran out early
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (_) { data = null; }
  return { ok: res.ok, status: res.status, data };
}
// Every signal for the car (a page of 100 is all of them, but follow the count just in case).
async function fetchSignals(cfg, link) {
  const all = [];
  let vehicle = null;
  for (let page = 1; page <= 3; page++) {
    const r = await sc(cfg, `/vehicles/${enc(link.vehicle_id)}/signals?page%5Bnumber%5D=${page}&page%5Bsize%5D=100`, link.sc_user_id);
    if (!r.ok) throw scErrorOf(r.status, r.data);
    const d = r.data || {};
    const got = Array.isArray(d.data) ? d.data : [];
    all.push(...got);
    const inc = d.included && (Array.isArray(d.included) ? d.included.find(x => x && x.type === "vehicle") : d.included.vehicle);
    if (inc) vehicle = inc.attributes || inc;
    const total = num(d.meta && d.meta.totalCount);
    if (!got.length || total == null || all.length >= total) break;
  }
  return { signals: all, vehicle };
}

// ── Tidying the signals ─────────────────────────────────────────────────────
export function toKm(v, unit) {
  const x = num(v); if (x == null) return null;
  const u = String(unit || "km").toLowerCase();
  if (/^(mi|mile|miles)$/.test(u)) return x * KM_PER_MI;
  if (/^(m|meter|meters|metre|metres)$/.test(u)) return x / 1000;
  return x;   // km, kilometers, kilometres (Smartcar's default)
}
export function toLitres(v, unit) {
  const x = num(v); if (x == null) return null;
  const u = String(unit || "liters").toLowerCase();
  if (/gal/.test(u)) return x * 3.785411784;   // Smartcar's gallons are US gallons
  if (/^(ml|milliliters|millilitres)$/.test(u)) return x / 1000;
  return x;
}
export function toKpa(v, unit) {
  const x = num(v); if (x == null) return null;
  const u = String(unit || "kpa").toLowerCase();
  if (u === "psi") return x * 6.894757;
  if (u === "bar") return x * 100;
  return x;
}
const pct = v => { const x = num(v); return x == null ? null : Math.max(0, Math.min(100, x)); };
const bool = v => (typeof v === "boolean" ? v : null);
const listOf = (body, ...keys) => { for (const k of ["values", ...keys]) if (body && Array.isArray(body[k])) return body[k]; return []; };
// The signals that say when the car last reported in.
const REPORT_CODES = ["odometer-traveleddistance", "internalcombustionengine-fuellevel", "internalcombustionengine-amountremaining",
  "location-preciselocation", "closure-islocked", "closure-doors"];
const DIAG_SKIP = new Set(["dtccount", "dtclist"]);

// Smartcar's signals → the reading Vaulted keeps. Missing or unavailable signals are left out.
export function normalise(signals, nowMs = Date.now()) {
  const by = {};
  for (const s of signals || []) {
    const a = s && s.attributes;
    if (!a || !a.code) continue;
    const st = a.status && a.status.value;
    if (st && st !== "SUCCESS") continue;
    if (a.body == null || typeof a.body !== "object") continue;
    const m = s.meta || {};
    by[String(a.code).toLowerCase()] = { body: a.body, t: Date.parse(m.oemUpdatedAt || "") || Date.parse(m.retrievedAt || "") || 0 };
  }
  const val = c => (by[c] ? by[c].body : null);
  const out = {};
  const odo = val("odometer-traveleddistance");
  if (odo) { const km = toKm(odo.value, odo.unit); if (km != null && km >= 0) out.odometer_km = round(km, 1); }
  const fl = val("internalcombustionengine-fuellevel");
  if (fl) { const p = pct(fl.value); if (p != null) out.fuel_pct = round(p, 1); }
  const fa = val("internalcombustionengine-amountremaining");
  if (fa) { const l = toLitres(fa.value, fa.unit); if (l != null && l >= 0) out.fuel_l = round(l, 2); }
  const rg = val("internalcombustionengine-range");
  if (rg) { const km = toKm(rg.value, rg.unit); if (km != null && km >= 0) out.range_km = round(km, 1); }
  const oil = val("internalcombustionengine-oillife");
  if (oil) { const p = pct(oil.value); if (p != null) out.oil_pct = round(p, 0); }
  const loc = val("location-preciselocation");
  if (loc) {
    const lat = num(loc.latitude), lng = num(loc.longitude);
    if (lat != null && lng != null && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && !(lat === 0 && lng === 0)) {
      out.lat = round(lat, 6); out.lng = round(lng, 6);
      if (loc.locationType) out.loc_type = cut(loc.locationType, 20);
    }
  }
  const home = val("location-isathome");
  if (home && bool(home.value) != null) out.at_home = home.value;
  const lk = val("closure-islocked");
  if (lk && bool(lk.value) != null) out.locked = lk.value;
  const doors = listOf(val("closure-doors"), "doors").filter(d => d && typeof d === "object");
  if (doors.length) out.doors = doors.slice(0, 8).map(d => ({ r: num(d.row), c: num(d.column), open: bool(d.isOpen), locked: bool(d.isLocked) }));
  const wins = listOf(val("closure-windows"), "windows").filter(w => w && typeof w === "object");
  if (wins.length) out.windows = wins.slice(0, 8).map(w => ({ r: num(w.row), c: num(w.column), open: bool(w.isOpen) }));
  const boot = val("closure-tailgate") || val("closure-reartrunk");
  if (boot && (bool(boot.isOpen) != null || bool(boot.isLocked) != null)) out.boot = { open: bool(boot.isOpen), locked: bool(boot.isLocked) };
  const roof = val("closure-sunroof");
  if (roof && bool(roof.isOpen) != null) out.sunroof_open = roof.isOpen;
  const bonnet = val("closure-enginecover");
  if (bonnet && bool(bonnet.isOpen) != null) out.bonnet_open = bonnet.isOpen;
  // Locked: what each door (and the boot) says, when the car gives that. On the Sportage, Kia's overall
  // IsLocked flag can say unlocked while every door and the boot say locked (v1.38.1).
  if (out.doors && out.doors.length && out.doors.every(d => d.locked != null)) {
    const doorsLocked = out.doors.every(d => d.locked);
    out.locked = doorsLocked && !(out.boot && out.boot.locked === false);
  }
  const tyres = val("wheel-tires");
  const tl = listOf(tyres).filter(t => t && typeof t === "object");
  if (tl.length) {
    const ty = tl.slice(0, 8).map(t => ({ r: num(t.row), c: num(t.column), kpa: round(toKpa(t.tirePressure, tyres.unit), 1) })).filter(t => t.kpa != null && t.kpa > 0);
    if (ty.length) out.tyres = ty;
  }
  const lv = val("lowvoltagebattery-stateofcharge");
  if (lv) { const p = pct(lv.value); if (p != null) out.lv_pct = round(p, 0); }
  const lvs = val("lowvoltagebattery-status");
  if (lvs && typeof lvs.value === "string") out.lv_status = cut(lvs.value.toUpperCase(), 10);
  const alerts = [];
  for (const [code, x] of Object.entries(by)) {
    if (!code.startsWith("diagnostics-")) continue;
    const k = code.slice(12);
    if (DIAG_SKIP.has(k)) continue;
    if (String(x.body.status || "").toUpperCase() === "ALERT") alerts.push({ k: cut(k, 40), d: cut(x.body.description, 120) });
  }
  if (alerts.length) out.alerts = alerts.slice(0, 20);
  const dc = val("diagnostics-dtccount");
  if (dc) { const n = num(dc.value); if (n != null) out.dtc_count = n; }
  const dl = listOf(val("diagnostics-dtclist")).filter(d => d && d.code);
  if (dl.length) out.dtcs = dl.slice(0, 20).map(d => ({ code: cut(d.code, 16), t: cut(d.timestamp, 30) }));
  // When the car last reported in: the newest of the main signals, else of any.
  let at = 0;
  for (const c of REPORT_CODES) if (by[c] && by[c].t > at) at = by[c].t;
  if (!at) for (const x of Object.values(by)) if (x.t > at) at = x.t;
  if (!at || at > nowMs + 600000) at = nowMs;
  out.at = iso(at);
  return out;
}
// The parts of a reading kept in car_readings.data (the rest have columns).
export function extraOf(r) {
  const keep = ["oil_pct", "loc_type", "at_home", "doors", "windows", "boot", "sunroof_open", "bonnet_open", "tyres", "lv_pct", "lv_status", "alerts", "dtc_count", "dtcs"];
  const x = {};
  for (const k of keep) if (r[k] != null) x[k] = r[k];
  return x;
}
// Whether a reading is worth a new row: the car has reported since, or the main figures changed.
export function isNewReading(prev, prevAt, r) {
  if (r.odometer_km == null && r.fuel_pct == null && r.fuel_l == null) return false;
  if (!prev || !prevAt) return true;
  if (Date.parse(r.at) !== Date.parse(prevAt)) return true;
  return prev.odometer_km !== r.odometer_km || prev.fuel_pct !== r.fuel_pct || prev.fuel_l !== r.fuel_l || prev.locked !== r.locked;
}

// A reading kept: a row when it's new, and it becomes the latest unless the car's already reported since
// (a poll can bring back what a webhook delivered earlier).
async function keepReading(link, r, patch) {
  if (isNewReading(link.latest, link.latest_at, r)) {
    await upsert("car_readings", [{
      at: r.at, fetched_at: iso(Date.now()), odometer_km: r.odometer_km ?? null, fuel_pct: r.fuel_pct ?? null, fuel_l: r.fuel_l ?? null,
      range_km: r.range_km ?? null, lat: r.lat ?? null, lng: r.lng ?? null, locked: r.locked ?? null, data: extraOf(r),
    }], "at");
  }
  const older = link.latest_at && Date.parse(r.at) < Date.parse(link.latest_at);
  await putLink(older ? patch : { ...patch, latest: r, latest_at: r.at });
}

// One call to Smartcar for the car's signals, saved. why: cron | page | link.
async function poll(cfg, link, why) {
  if (!link || !link.vehicle_id || !link.sc_user_id) return { status: "none" };
  const used = callsThisMonth(link);
  if (used >= (why === "cron" ? CALLS_SOFT : CALLS_HARD)) return { status: "limit" };
  const mk = monthKey();
  await putLink({ calls_month: mk, calls: used + 1 });   // counted before the call, so a failure counts too
  link.calls_month = mk; link.calls = used + 1;
  try {
    const { signals, vehicle } = await fetchSignals(cfg, link);
    const r = normalise(signals);
    const patch = { last_poll_at: iso(Date.now()), status: "ok", last_error: null };
    if (vehicle) {
      if (vehicle.make) patch.make = cut(vehicle.make, 40);
      if (vehicle.model) patch.model = cut(vehicle.model, 60);
      if (num(vehicle.year)) patch.year = num(vehicle.year);
      if (vehicle.powertrainType) patch.powertrain = cut(vehicle.powertrainType, 20);
    }
    await keepReading(link, r, patch);
    return { status: "ok", reading: r };
  } catch (e) {
    const patch = { last_poll_at: iso(Date.now()), last_error: problemText(e) };
    if (e.code === "reauth") patch.status = "reauth";
    if (e.code === "limit") patch.calls = Math.max(used + 1, CALLS_HARD);   // stop asking till next month
    await putLink(patch).catch(() => {});
    throw e;
  }
}

// ── The Smartcar webhook (v1.40.0) ───────────────────────────────────────────
// Without a webhook Smartcar only collects from Kia about once a day, however often it's asked. With the car
// subscribed to one (set up in the Smartcar Dashboard) it collects as often as Kia allows and posts each
// change to …/car/webhook. Every delivery is signed with the app's Application Management Token
// (SC-Signature: hex HMAC-SHA256 of the raw body); the first one is a VERIFY to answer. Deliveries cost
// none of the month's calls, and while they're arriving the scheduler leaves Smartcar alone.
const HOOK_QUIET_MS = 12 * 3600000;      // the scheduler skips Smartcar while a delivery came this recently
const HOOK_PAGE_MS = 2 * 3600000;        // and the page does
export const webhookUri = () => `${base()}/functions/v1/car/webhook`;
export async function hmacHex(key, text) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(String(key)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(String(text)));
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, "0")).join("");
}
// A webhook's signals ({code, body | status, meta: {oemUpdatedAt, retrievedAt} in ms}) in the shape
// normalise() reads (the API's attributes, with ISO times).
export function hookSignals(list) {
  const t = v => (typeof v === "number" && isFinite(v) ? iso(v) : typeof v === "string" ? v : null);
  return (Array.isArray(list) ? list : []).filter(s => s && s.code).map(s => {
    const m = s.meta || {};
    return {
      attributes: { code: String(s.code), body: s.body, status: { value: s.status ? String(s.status.value || "ERROR") : "SUCCESS" } },
      meta: { oemUpdatedAt: t(m.oemUpdatedAt), retrievedAt: t(m.retrievedAt) },
    };
  });
}
export const hooked = (link, gap, now = Date.now()) => !!(link && link.hook_at && now - (Date.parse(link.hook_at) || 0) < gap);
async function webhook(req, cfg) {
  const raw = await req.text();
  if (!cfg.amt) return json({ error: "not_configured" }, 503);   // save the token on Vaulted, then verify again
  const sig = (req.headers.get("sc-signature") || "").trim().toLowerCase();
  if (!sig || !sameText(sig, await hmacHex(cfg.amt, raw))) return json({ error: "signature" }, 401);
  let body = null;
  try { body = JSON.parse(raw); } catch (_) { return json({ error: "json" }, 400); }
  const type = String((body && body.eventType) || "");
  if (type === "VERIFY") return json({ challenge: await hmacHex(cfg.amt, String((body.data && body.data.challenge) || "")) });
  if (type === "VEHICLE_ERROR") { console.error("smartcar webhook", JSON.stringify(body.data || {}).slice(0, 300)); return json({ ok: true }); }
  if (type !== "VEHICLE_STATE") return json({ ok: true });
  const link = await getLink();
  const vid = body.data && body.data.vehicle && body.data.vehicle.id;
  if (!link || !link.vehicle_id || !vid || vid !== link.vehicle_id) return json({ ok: true, ignored: true });
  const r = normalise(hookSignals(body.data.signals));
  // Signals the webhook doesn't carry keep their last value.
  const merged = { ...(link.latest && typeof link.latest === "object" ? link.latest : {}), ...r };
  await keepReading(link, merged, { hook_at: iso(Date.now()), status: "ok", last_error: null });   // it's coming in, so the connection works
  return json({ ok: true });
}

// After Connect: find the car among the app's connections, for the Smartcar user if Connect said who
// (else Vaulted's own external id), and keep it. The newest connection that isn't switched off wins.
export function pickConnection(list) {
  const ok = (Array.isArray(list) ? list : []).filter(c => c && c.relationships && c.relationships.vehicle && c.relationships.vehicle.data && c.relationships.vehicle.data.id);
  const live = ok.filter(c => !(c.attributes && c.attributes.status && c.attributes.status.name === "DISABLED"));
  const created = c => Date.parse((c.meta && c.meta.createdAt) || "") || 0;
  return (live.length ? live : []).sort((a, b) => created(b) - created(a))[0] || null;
}
async function findCar(cfg, userId, byUser) {
  const q = userId ? `filter%5BuserId%5D=${enc(userId)}` : `filter%5Buser.externalId%5D=${enc(EXTERNAL_ID)}`;
  const r = await sc(cfg, `/connections?${q}&page%5Bsize%5D=50`);
  if (!r.ok) throw scErrorOf(r.status, r.data);
  const conn = pickConnection(r.data && r.data.data);
  if (!conn) return null;
  const a = conn.attributes || {};
  const v = a.vehicle || {};
  const scUser = userId || (a.user && a.user.id) || (conn.relationships.user && conn.relationships.user.data && conn.relationships.user.data.id) || null;
  if (!scUser) return null;
  const link = await getLink();
  const now = iso(Date.now());
  await putLink({
    owner_id: byUser || (link && link.owner_id) || null,
    sc_user_id: cut(scUser, 100), vehicle_id: cut(conn.relationships.vehicle.data.id, 100),
    make: cut(v.make, 40), model: cut(v.model, 60), year: num(v.year), powertrain: cut(v.powertrainType, 20),
    permissions: (Array.isArray(a.permissions) ? a.permissions : []).slice(0, 60).map(p => String(p).slice(0, 60)),
    linked_at: (link && link.vehicle_id && link.linked_at) || now, status: "ok", last_error: null,
    pending_state: null, pending_at: null,
  });
  const fresh = await getLink();
  try { await poll(cfg, fresh, "link"); } catch (e) { console.error("first poll", String((e && e.message) || e)); }
  return fresh;
}
async function callback(url, cfg) {
  const state = url.searchParams.get("state") || "";
  if (!state) return backToApp("error");
  const rows = await db("GET", `car_links?id=eq.1&pending_state=eq.${enc(state)}&select=*`);
  const link = rows && rows[0];
  if (!link) return backToApp("expired");
  const used = await db("PATCH", `car_links?id=eq.1&pending_state=eq.${enc(state)}`, { pending_state: null, pending_at: null }, "return=representation");
  if (!Array.isArray(used) || used.length !== 1) return backToApp("expired");   // single use
  if (!link.pending_at || Date.now() - Date.parse(link.pending_at) > STATE_MINUTES * 60000) return backToApp("expired");
  const err = url.searchParams.get("error");
  if (err) {
    const why = `${err} ${url.searchParams.get("error_description") || ""}`;
    return backToApp(err === "access_denied" ? "cancelled" : /incompatible|not.?supported|unsupported/i.test(why) ? "incompatible" : "error");
  }
  if (!ready(cfg)) return backToApp("error");
  try {
    const car = await findCar(cfg, cut(url.searchParams.get("user_id"), 100), link.owner_id);
    return backToApp(car ? "linked" : "nocar");
  } catch (e) {
    await putLink({ last_error: problemText(e) }).catch(() => {});
    return backToApp("error");
  }
}

// ── DVLA ────────────────────────────────────────────────────────────────────
export const regOf = s => String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
export const regOk = r => /^[A-Z0-9]{2,8}$/.test(r);
export function pickDvla(d) {
  const day = s => (typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null);
  return {
    taxStatus: cut(d.taxStatus, 40), taxDue: day(d.taxDueDate),
    motStatus: cut(d.motStatus, 40), motDue: day(d.motExpiry || d.motExpiryDate),
    make: cut(d.make, 40), colour: cut(d.colour, 40), year: num(d.yearOfManufacture), fuel: cut(d.fuelType, 40),
    co2: num(d.co2Emissions), engine: num(d.engineCapacity),
  };
}
async function dvlaLookup(apiKey, reg) {
  const res = await fetch(DVLA, {
    method: "POST",
    headers: { "x-api-key": apiKey, "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ registrationNumber: reg }),
  });
  const data = await res.json().catch(() => null);
  if (res.status === 401 || res.status === 403) throw new CarError("dvla_key");
  if (res.status === 404) throw new CarError("dvla_notfound");
  if (res.status === 400) throw new CarError("dvla_reg");
  if (res.status === 429) throw new CarError("dvla_busy");
  if (!res.ok || !data || typeof data !== "object") throw new CarError("dvla", `dvla ${res.status}`);
  return pickDvla(data);
}
async function dvlaRefresh(cfg, link) {
  try {
    const d = await dvlaLookup(cfg.dvlaKey, link.reg);
    await putLink({ dvla: d, dvla_at: iso(Date.now()), dvla_error: null });
    return d;
  } catch (e) {
    await putLink({ dvla_error: dvlaText(e) }).catch(() => {});
    throw e;
  }
}

// ── Fuel Finder ─────────────────────────────────────────────────────────────
export function ffErrorOf(status) {
  if (status === 401) return new CarError("ff_keys", "fuel finder 401");
  if (status === 403) return new CarError("ff_blocked", "fuel finder 403");   // turned away, not the keys (v1.47.2)
  if (status === 429) return new CarError("ff_busy", "fuel finder 429");
  return new CarError("fuelfinder", `fuel finder ${status}`);
}
// `auto`: Vaulted tries again by itself (the price checks); a search is tried again by the person.
export function ffText(e, auto = true) {
  const code = e && e.code;
  if (code === "ff_keys") return "Fuel Finder didn't accept the API keys.";
  if (code === "ff_blocked") return auto ? "Couldn't reach Fuel Finder just now. Vaulted will try again." : "Couldn't reach Fuel Finder just now. Try again in a minute.";
  if (code === "ff_busy") return "Fuel Finder asked Vaulted to slow down.";
  if (/^db /.test(String((e && e.message) || ""))) return "Couldn't save to Vaulted's database.";
  return "Couldn't reach Fuel Finder.";
}
// The access token: from the client ID and secret, kept in car_config until it's nearly out. The answer
// can be wrapped in {success, data}.
export async function ffTokenRequest(id, secret) {
  for (let tries = 1; ; tries++) {
    const res = await fetch(`${FF}/oauth/generate_access_token`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", "User-Agent": FF_UA },
      body: JSON.stringify({ client_id: id, client_secret: secret }),
    });
    const raw = await res.json().catch(() => ({}));
    const d = raw && raw.data && typeof raw.data === "object" && raw.data.access_token ? raw.data : raw || {};
    if (res.ok && d.access_token) return { ok: true, token: String(d.access_token), exp: Date.now() + (Number(d.expires_in) || 3600) * 1000 };
    if (res.status === 403 && tries < 2) { await sleep(FF_BLOCKED_WAIT_MS); continue; }   // turned away: once more
    return { ok: false, status: res.status, refused: res.status === 400 || res.status === 401, blocked: res.status === 403 };
  }
}
// What a failed token request is called: the keys turned down, Fuel Finder turning Vaulted away, or anything else.
export const ffTokenCode = t => (t.refused ? "ff_keys" : t.blocked ? "ff_blocked" : "fuelfinder");
async function ffToken(cfg, force = false) {
  if (!force && cfg.ffToken && cfg.ffTokenExp - Date.now() > 60000) return cfg.ffToken;
  const t = await ffTokenRequest(cfg.ffId, cfg.ffSecret);
  if (!t.ok) throw new CarError(ffTokenCode(t), `fuel finder token ${t.status}`);
  const stamp = iso(Date.now());
  await upsert("car_config", [{ key: "ff_token", value: t.token, updated_at: stamp }, { key: "ff_token_exp", value: String(t.exp), updated_at: stamp }], "key");
  cfg.ffToken = t.token; cfg.ffTokenExp = t.exp;
  return t.token;
}
async function ffGet(cfg, path) {
  const go = t => fetch(FF + path, { headers: { Authorization: `Bearer ${t}`, Accept: "application/json", "User-Agent": FF_UA } });
  let res = await go(await ffToken(cfg));
  if (res.status === 401) res = await go(await ffToken(cfg, true));   // the token ran out early
  if (res.status === 403) { await sleep(FF_BLOCKED_WAIT_MS); res = await go(await ffToken(cfg)); }   // turned away: once more
  if (res.status === 429) {
    await sleep(Math.min(5, Number(res.headers.get("retry-after")) || 2) * 1000);
    res = await go(await ffToken(cfg));
  }
  if (res.status === 404) return { ok: true, status: 404, data: [] };   // past the last batch
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (_) { data = null; }
  return { ok: res.ok, status: res.status, data };
}
export const ffList = d => (Array.isArray(d) ? d : d && Array.isArray(d.data) ? d.data : d && d.data && Array.isArray(d.data.data) ? d.data.data : []);
// Each batch of an endpoint in turn, handed to `each`; stop when `each` returns true or the batches run out.
async function ffBatches(cfg, path, query, each) {
  for (let b = 1; b <= FF_MAX_BATCHES; b++) {
    const r = await ffGet(cfg, `${path}?batch-number=${b}${query || ""}`);
    if (!r.ok) throw ffErrorOf(r.status);
    const list = ffList(r.data);
    if (each(list) === true || list.length < FF_BATCH) return;
    await sleep(200);
  }
}
export const pcOf = s => String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
// A forecourt as the page shows it.
export function stationOf(s) {
  const loc = (s && s.location) || {};
  return {
    node: cut(s && s.node_id, 100), name: cut(s && s.trading_name, 80), brand: cut(s && s.brand_name, 40),
    postcode: cut(loc.postcode || (s && s.postcode), 12), street: cut(loc.address_line_1 || loc.address || null, 80),
    closed: !!(s && (s.permanent_closure === true || s.temporary_closure === true)),
  };
}
// The forecourts whose postcode starts with what was typed ("SA72" or "SA72 6DU"), open ones first.
export function matchStations(list, query) {
  const q = pcOf(query);
  if (q.length < 2) return [];
  return (Array.isArray(list) ? list : []).map(stationOf)
    .filter(x => x.node && pcOf(x.postcode).startsWith(q))
    .sort((a, b) => (a.closed - b.closed) || String(a.brand || a.name).localeCompare(String(b.brand || b.name)));
}
// A station's price for the fuel wanted (E10 is standard unleaded, E5 super; B7 diesel), in pence a litre.
// Prices typed in pounds (1.429) are turned into pence; anything outside 90p–£2.50 is taken as a mistake.
export function ffPriceOf(rec, want = "E10") {
  const list = Array.isArray(rec && rec.fuel_prices) ? rec.fuel_prices : [];
  const pick = t => list.find(p => p && String(p.fuel_type || "").toUpperCase() === t);
  const p = pick(want) || (want === "E10" ? pick("E5") : null);
  if (!p) return null;
  let v = num(p.price);
  if (v == null) return null;
  if (v > 0 && v < 10) v = v * 100;
  if (v < 90 || v > 250) return null;
  return { fuel: String(p.fuel_type).toUpperCase(), pence: Math.round(v * 10) / 10, at: cut(p.price_last_updated || p.price_change_effective_timestamp, 40) };
}
// "2026-12-06 14:30:00" (UTC), as Fuel Finder wants its timestamps.
export const ffStamp = ms => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
// The station's price: from the prices changed since `sinceMs` (or every price when it's null).
async function ffPriceFor(cfg, node, fuel, sinceMs) {
  let found = null;
  const query = sinceMs ? `&effective-start-timestamp=${enc(ffStamp(sinceMs))}` : "";
  await ffBatches(cfg, "/pfs/fuel-prices", query, list => {
    for (const r of list) if (r && r.node_id === node) { const p = ffPriceOf(r, fuel); if (p) found = p; }
    return !sinceMs && !!found;   // a full read can stop once the station's found
  });
  return found;
}
// Check the station's price; a new one becomes the fuel price (pounds a litre) the costs use.
async function ffRefresh(cfg, link, full = false) {
  try {
    const stale = !link.ff_price || !link.ff_price_at || Date.now() - (Date.parse(link.ff_price_at) || 0) > FF_FULL_DAYS * 86400000;
    const since = full || stale || !link.ff_checked_at ? null : (Date.parse(link.ff_checked_at) || 0) - 30 * 60000;
    const p = await ffPriceFor(cfg, link.ff_node, link.ff_fuel || "E10", since);
    const patch = { ff_checked_at: iso(Date.now()), ff_error: null };
    if (p) { patch.ff_price = p.pence; patch.ff_price_at = p.at || iso(Date.now()); patch.fuel_price = Math.round(p.pence * 10) / 1000; }
    else if (!since) patch.ff_error = "Fuel Finder hasn't got a price for that station at the moment.";
    await putLink(patch);
    return p;
  } catch (e) {
    await putLink({ ff_error: ffText(e) }).catch(() => {});
    throw e;
  }
}

// ── The scheduler ───────────────────────────────────────────────────────────
async function cron(cfg) {
  const link = await getLink();
  const out = {};
  if (link && link.vehicle_id && link.status === "ok" && ready(cfg)) {
    if (hooked(link, HOOK_QUIET_MS)) out.car = "webhook";   // deliveries are arriving: no need to ask
    else if (!pollDue(link, CRON_GAP_MS)) out.car = "fresh";
    else { try { out.car = (await poll(cfg, link, "cron")).status; } catch (e) { out.car = e.code || "error"; } }
  }
  if (link && link.reg && cfg.dvlaKey && Date.now() - (Date.parse(link.dvla_at || "") || 0) >= DVLA_EVERY_MS) {
    try { await dvlaRefresh(cfg, link); out.dvla = "ok"; } catch (e) { out.dvla = e.code || "error"; }
  }
  if (link && link.ff_node && ffReady(cfg) && Date.now() - (Date.parse(link.ff_checked_at || "") || 0) >= FF_EVERY_MS) {
    try { out.fuel = (await ffRefresh(cfg, link)) ? "price" : "same"; } catch (e) { out.fuel = e.code || "error"; }
  }
  return out;
}

// ── Requests ────────────────────────────────────────────────────────────────
const ID_RE = /^[A-Za-z0-9._-]{8,100}$/;
const SECRET_RE = /^[\x21-\x7e]{8,200}$/;
const DVLA_KEY_RE = /^[A-Za-z0-9]{20,64}$/;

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
    if (/\/webhook\/?$/.test(url.pathname)) return await webhook(req, cfg);   // Smartcar, signed (v1.40.0)
    const body = await req.json().catch(() => ({}));

    if (body.action === "cron") {   // the database scheduler, not a person
      if (!cfg.cronKey || !sameText(req.headers.get("x-cron-key") || "", cfg.cronKey)) return json({ error: "forbidden" }, 403);
      return json(await cron(cfg));
    }

    const user = await caller(req);
    if (!user) return json({ error: "signin" }, 401);
    const role = await roleOf(user);
    if (!role) return json({ error: "household_only" }, 403);
    const owner = role === "owner";

    if (body.action === "status") {   // no secrets here
      const link = await getLink();
      const linked = !!(link && link.vehicle_id);
      return json({
        owner, twoStep: user.aal === "aal2",
        configured: ready(cfg), appId: !!cfg.appId,
        linked, status: linked ? link.status || null : null,
        make: link ? link.make || null : null, model: link ? link.model || null : null, year: link ? link.year || null : null,
        linkedAt: linked ? link.linked_at || null : null,
        lastPoll: linked ? link.last_poll_at || null : null,
        problem: linked && link.last_error ? String(link.last_error).slice(0, 160) : null,
        permissions: linked && Array.isArray(link.permissions) ? link.permissions : [],
        calls: callsThisMonth(link), callsSoft: CALLS_SOFT, callsHard: CALLS_HARD,
        redirect: redirectUri(),
        webhook: { url: webhookUri(), keySaved: !!cfg.amt, lastAt: link ? link.hook_at || null : null },
        dvla: { configured: !!cfg.dvlaKey, reg: link ? link.reg || null : null, at: link ? link.dvla_at || null : null, problem: link ? link.dvla_error || null : null },
        fuel: {
          configured: ffReady(cfg), node: link ? link.ff_node || null : null, station: link ? link.ff_station || null : null,
          fuel: link ? link.ff_fuel || "E10" : "E10", price: link ? link.ff_price ?? null : null, priceAt: link ? link.ff_price_at || null : null,
          checkedAt: link ? link.ff_checked_at || null : null, problem: link ? link.ff_error || null : null,
        },
      });
    }
    if (body.action === "refresh") {
      const link = await getLink();
      if (!link || !link.vehicle_id || !ready(cfg)) return json({ linked: false });
      if (link.status !== "ok") return json({ linked: true, status: link.status || null });
      if (hooked(link, HOOK_PAGE_MS) || !pollDue(link, REFRESH_GAP_MS)) return json({ linked: true, status: "ok", fresh: true });
      try {
        const r = await poll(cfg, link, "page");
        return json({ linked: true, status: r.status });
      } catch (e) {
        return json({ linked: true, error: e.code || "smartcar", problem: problemText(e) });
      }
    }
    if (body.action === "dvla_check") {
      const link = await getLink();
      if (!link || !link.reg || !cfg.dvlaKey) return json({ configured: false });
      if (Date.now() - (Date.parse(link.dvla_at || "") || 0) < DVLA_PAGE_GAP_MS) return json({ configured: true, fresh: true });
      try { await dvlaRefresh(cfg, link); return json({ configured: true }); }
      catch (e) { return json({ configured: true, error: e.code || "dvla", problem: dvlaText(e) }); }
    }
    if (body.action === "fuel_check") {
      const link = await getLink();
      if (!link || !link.ff_node || !ffReady(cfg)) return json({ configured: false });
      if (Date.now() - (Date.parse(link.ff_checked_at || "") || 0) < FF_PAGE_GAP_MS) return json({ configured: true, fresh: true });
      try { const p = await ffRefresh(cfg, link); return json({ configured: true, changed: !!p }); }
      catch (e) { return json({ configured: true, error: e.code || "fuelfinder", problem: ffText(e) }); }
    }

    if (!owner) return json({ error: "owner_only" }, 403);
    if (user.aal !== "aal2") return json({ error: "two_step" }, 403);

    if (body.action === "config") {
      const clientId = String(body.clientId || "").trim(), secret = String(body.clientSecret || "").trim();
      const appId = String(body.appId || "").trim();
      if (!ID_RE.test(clientId)) return json({ error: "bad_client_id" }, 400);
      if (!appId) return json({ error: "app_id_needed" }, 400);
      if (/^client_/i.test(appId)) return json({ error: "app_id_is_client" }, 400);   // Connect wants the Application ID (v1.38.1)
      if (!ID_RE.test(appId)) return json({ error: "bad_app_id" }, 400);
      if (!SECRET_RE.test(secret)) return json({ error: "bad_secret" }, 400);
      if (clientId === secret) return json({ error: "same_keys" }, 400);
      // Smartcar checks the pair: an app token is only given for the right ID and secret.
      const t = await tokenRequest(clientId, secret);
      if (!t.ok) return json({ error: t.refused ? "keys_refused" : "smartcar" }, 400);
      const stamp = iso(Date.now());
      await upsert("car_config", [
        { key: "app_id", value: appId, updated_at: stamp }, { key: "client_id", value: clientId, updated_at: stamp },
        { key: "client_secret", value: secret, updated_at: stamp },
        { key: "token", value: t.token, updated_at: stamp }, { key: "token_exp", value: String(t.exp), updated_at: stamp },
      ], "key");
      // A different Smartcar app can't see the car's old connection.
      if (cfg.clientId && cfg.clientId !== clientId) await db("PATCH", "car_links?id=eq.1&vehicle_id=not.is.null", { status: "reauth", last_error: null }, "return=minimal");
      return json({ configured: true });
    }
    if (body.action === "link") {
      if (!ready(cfg)) return json({ error: "not_configured" });
      const state = randomToken();
      await putLink({ owner_id: user.id, pending_state: state, pending_at: iso(Date.now()) });
      const q = new URLSearchParams({
        application_id: cfg.appId || cfg.clientId, response_type: "none", redirect_uri: redirectUri(), state,
        external_id: EXTERNAL_ID, mode: "live", approval_prompt: "force", flags: "country:GB",
      });
      return json({ url: `${CONNECT}?${q}` });
    }
    if (body.action === "find") {
      if (!ready(cfg)) return json({ error: "not_configured" });
      try {
        const car = await findCar(cfg, null, user.id);
        return json({ linked: !!car });
      } catch (e) {
        return json({ linked: false, error: e.code || "smartcar", problem: problemText(e) });
      }
    }
    if (body.action === "unlink") {
      await putLink({ sc_user_id: null, vehicle_id: null, status: null, permissions: null, last_error: null, pending_state: null, pending_at: null });
      return json({ linked: false });
    }
    if (body.action === "dvla") {
      const reg = regOf(body.reg);
      const apiKey = String(body.key || "").trim() || cfg.dvlaKey;
      if (!regOk(reg)) return json({ error: "bad_reg" }, 400);
      if (!DVLA_KEY_RE.test(apiKey)) return json({ error: "bad_dvla_key" }, 400);
      let d;
      try { d = await dvlaLookup(apiKey, reg); }
      catch (e) { return json({ error: e.code || "dvla", problem: dvlaText(e) }, 400); }
      const stamp = iso(Date.now());
      if (apiKey !== cfg.dvlaKey) await upsert("car_config", [{ key: "dvla_key", value: apiKey, updated_at: stamp }], "key");
      await putLink({ reg, dvla: d, dvla_at: stamp, dvla_error: null });
      return json({ configured: true, dvla: d });
    }
    if (body.action === "fuel_config") {
      const id = String(body.clientId || "").trim(), secret = String(body.clientSecret || "").trim();
      if (!SECRET_RE.test(id)) return json({ error: "ff_bad_id" }, 400);
      if (!SECRET_RE.test(secret)) return json({ error: "ff_bad_secret" }, 400);
      const t = await ffTokenRequest(id, secret);
      if (!t.ok) return json({ error: ffTokenCode(t) }, 400);
      const stamp = iso(Date.now());
      await upsert("car_config", [
        { key: "ff_client_id", value: id, updated_at: stamp }, { key: "ff_client_secret", value: secret, updated_at: stamp },
        { key: "ff_token", value: t.token, updated_at: stamp }, { key: "ff_token_exp", value: String(t.exp), updated_at: stamp },
      ], "key");
      return json({ configured: true });
    }
    if (body.action === "fuel_find") {
      if (!ffReady(cfg)) return json({ error: "ff_not_configured" }, 400);
      const q = pcOf(body.postcode);
      if (q.length < 2 || q.length > 8) return json({ error: "ff_bad_postcode" }, 400);
      const found = [];
      try { await ffBatches(cfg, "/pfs", "", list => { found.push(...matchStations(list, q)); }); }
      catch (e) { return json({ error: e.code || "fuelfinder", problem: ffText(e, false) }, 400); }
      const seen = new Set();
      const stations = found.filter(x => (seen.has(x.node) ? false : seen.add(x.node))).slice(0, 40);
      return json({ stations });
    }
    if (body.action === "fuel_pick") {
      if (!ffReady(cfg)) return json({ error: "ff_not_configured" }, 400);
      const node = cut(String(body.node || "").trim(), 100);
      if (!node || !/^[A-Za-z0-9._:-]{4,100}$/.test(node)) return json({ error: "ff_bad_station" }, 400);
      const fuel = ["E10", "E5", "B7_STANDARD"].includes(String(body.fuel || "")) ? String(body.fuel) : "E10";
      const station = { name: cut(body.name, 80), brand: cut(body.brand, 40), postcode: cut(body.postcode, 12) };
      await putLink({ ff_node: node, ff_station: station, ff_fuel: fuel, ff_price: null, ff_price_at: null, ff_checked_at: null, ff_error: null });
      try {
        const p = await ffRefresh(cfg, await getLink(), true);
        return json({ picked: true, price: p ? p.pence : null });
      } catch (e) { return json({ picked: true, error: e.code || "fuelfinder", problem: ffText(e) }); }
    }
    if (body.action === "hook_key") {   // the Application Management Token, which signs the webhook (v1.40.0)
      const amt = String(body.amt || "").trim();
      if (!SECRET_RE.test(amt)) return json({ error: "bad_amt" }, 400);
      await upsert("car_config", [{ key: "amt", value: amt, updated_at: iso(Date.now()) }], "key");
      return json({ saved: true, url: webhookUri() });
    }
    if (body.action === "fuel_forget") {
      await putLink({ ff_node: null, ff_station: null, ff_price: null, ff_price_at: null, ff_checked_at: null, ff_error: null });
      return json({ forgotten: true });
    }
    return json({ error: "action" }, 400);
  } catch (e) {
    console.error(String((e && e.message) || e));
    if (req.method === "GET") return backToApp("error");
    return json({ error: "server" }, 500);
  }
}
