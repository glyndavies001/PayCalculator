// @ts-nocheck
// Vaulted ⇄ Spotify, read-only: listening stats (v1.36.0 for Glyn; v1.44.0 Hollie too, each their own).
//
// GET  …/spotify/callback?code=…&state=…    Spotify sends them back here after signing in
// POST …/spotify {action:"status"}             what the Spotify page shows about the link (no secrets)
// POST …/spotify {action:"top", range}         top 50 artists and tracks: short_term | medium_term | long_term
// POST …/spotify {action:"recent"}             the last 50 plays (also saved to the log)
// POST …/spotify {action:"meta", tracks, artists}   pictures and genres for the all-time lists
// POST …/spotify {action:"config", clientId, clientSecret}   save the Spotify app's keys (Glyn, two-step)
// POST …/spotify {action:"link"}               the Spotify sign-in address
// POST …/spotify {action:"unlink"}             forget the sign-in; the plays already saved stay
// POST …/spotify {action:"forget"}             remove the history download's plays (v1.44.0)
// POST …/spotify {action:"cron"} + x-cron-key  from the database scheduler, every 30 minutes
//
// People calls need their Supabase login (Authorization: Bearer <jwt>), checked with the Auth API, and
// a household role (profiles.role 'owner' = Glyn or 'partner' = Hollie, which nobody can change from the
// apps). Each works on their own link and plays only. Glyn's link, unlink and forget need a two-step
// session ("two-step" = the login's aal claim is aal2), as before; Hollie has no two-step, so hers don't.
// Only Glyn can change the keys, which are his Spotify app's (Hollie's Spotify email has to be under its
// User Management). One Spotify account can't be linked to both logins. The keys and tokens live in
// spotify_config and spotify_links, which the app can't read. Vaulted only reads from Spotify (scopes
// user-top-read and user-read-recently-played). Spotify's refresh tokens stop working 6 months after
// the sign-in: then the link is marked "reauth" and the app asks for a fresh sign-in.

export const APP_URL = "https://pay-calculator-iota.vercel.app";
const AUTH = "https://accounts.spotify.com/authorize";
const TOKEN = "https://accounts.spotify.com/api/token";
const API = "https://api.spotify.com/v1";
const SCOPES = "user-top-read user-read-recently-played";
const STATE_MINUTES = 20;                  // a sign-in must finish within this
const RANGES = ["short_term", "medium_term", "long_term"];
const META_TRACKS = 20;                    // Spotify lookups per meta call, tracks and artists each
const META_ARTISTS = 20;
const RECHECK_DAYS = 30;                   // a picture Spotify didn't have is asked for again after this
const DAY = 86400000;
const SPOTIFY_ID = /^[A-Za-z0-9]{22}$/;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
const backToApp = result => new Response(null, { status: 302, headers: { Location: `${APP_URL}/?spotify=${result}` } });
const iso = ms => new Date(ms).toISOString();
const enc = encodeURIComponent;
const cut = (s, n = 200) => (s == null || s === "" ? null : String(s).slice(0, n));
const sleep = ms => new Promise(r => setTimeout(r, ms));

export class Dead extends Error {}   // the sign-in has run out or been taken back: sign in again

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
const insertNew = (table, rows, onConflict) => db("POST", `${table}?on_conflict=${onConflict}`, rows, "resolution=ignore-duplicates,return=minimal");
// A PostgREST in.(…) list, each value quoted (names can hold commas and brackets).
export const inList = vals => "in.(" + vals.map(v => '"' + String(v).replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"').join(",") + ")";
// One row per key: a bulk upsert can't change the same row twice.
export const onePer = (rows, keyOf) => [...new Map(rows.map(r => [keyOf(r), r])).values()];

async function getLink(userId) { const rows = await db("GET", `spotify_links?user_id=eq.${userId}&select=*`); return (rows && rows[0]) || null; }
const patchLink = (userId, patch) => db("PATCH", `spotify_links?user_id=eq.${userId}`, patch, "return=minimal");

export async function config() {
  const rows = await db("GET", "spotify_config?select=key,value") || [];
  const c = Object.fromEntries(rows.map(r => [r.key, r.value]));
  return { id: c.client_id || "", secret: c.client_secret || "", cronKey: c.cron_key || "" };
}
const ready = cfg => !!(cfg.id && cfg.secret);
export const redirectUri = () => `${base()}/functions/v1/spotify/callback`;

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
// "owner" (Glyn), "partner" (Hollie) or null.
async function roleOf(user) {
  const rows = (await db("GET", `profiles?id=eq.${user.id}&select=role`)) || [];
  const r = rows[0] && rows[0].role;
  return r === "owner" || r === "partner" ? r : null;
}
// What the page shows as the last problem: nothing from inside the database or Spotify.
function problemText(e) {
  const m = String((e && e.message) || e || "");
  if (e && e.code === "busy") return "Spotify asked Vaulted to slow down. It'll try again shortly.";
  if (e && e.code === "refused") return "Spotify said no. Check the Spotify email is under User Management in the Spotify app.";
  if (/^db /.test(m)) return "Couldn't save to Vaulted's database.";
  if (/token refresh/.test(m)) return "Couldn't renew the Spotify sign-in.";
  return "Couldn't reach Spotify.";
}

// ── Spotify ─────────────────────────────────────────────────────────────────
export async function tokenRequest(cfg, params) {
  const res = await fetch(TOKEN, {
    method: "POST",
    headers: { Authorization: "Basic " + btoa(cfg.id + ":" + cfg.secret), "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params).toString(),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data: data || {} };
}
// A usable access token (they last an hour), renewed when it's nearly out. null = signed out.
// Renewing happens under a lock, so two calls at once don't both spend the refresh token.
const fresh = l => !!(l && l.access_token && l.access_expires && Date.parse(l.access_expires) > Date.now() + 60000);
async function accessToken(link, cfg, force = false) {
  if (!force && fresh(link)) return link.access_token;
  const had = link.access_token;
  for (let attempt = 0; attempt < 24; attempt++) {
    const stamp = iso(Date.now());
    const got = await db("PATCH", `spotify_links?user_id=eq.${link.user_id}&or=(refresh_lock.is.null,refresh_lock.lt.${enc(iso(Date.now() - 30000))})`, { refresh_lock: stamp }, "return=representation");
    if (Array.isArray(got) && got.length === 1) {
      try {
        const cur = got[0];
        Object.assign(link, cur);
        if (cur.access_token && cur.access_token !== had && fresh(cur)) return cur.access_token;   // someone just renewed it
        if (!cur.refresh_token) return null;
        const r = await tokenRequest(cfg, { grant_type: "refresh_token", refresh_token: cur.refresh_token });
        if (!r.ok) {
          // invalid_grant: run out (6 months) or taken back. Spotify says not to retry it.
          if (r.status === 400 && String(r.data.error || "") === "invalid_grant") return null;
          throw new Error(`token refresh ${r.status} ${r.data.error || ""}`.trim());
        }
        const patch = { access_token: r.data.access_token, access_expires: iso(Date.now() + (Number(r.data.expires_in) || 3600) * 1000) };
        if (r.data.refresh_token) patch.refresh_token = r.data.refresh_token;
        await patchLink(link.user_id, patch);
        Object.assign(link, patch);
        return patch.access_token;
      } finally {
        await db("PATCH", `spotify_links?user_id=eq.${link.user_id}&refresh_lock=eq.${enc(stamp)}`, { refresh_lock: null }, "return=minimal").catch(() => {});
      }
    }
    await sleep(500);   // someone else is renewing it: wait for theirs
    const cur = await getLink(link.user_id);
    if (!cur) return null;
    if (cur.access_token && cur.access_token !== had && fresh(cur)) { Object.assign(link, cur); return cur.access_token; }
  }
  throw new Error("token refresh busy");
}
async function sp(token, path, params) {
  const url = new URL(API + path);
  for (const [k, v] of Object.entries(params || {})) url.searchParams.set(k, String(v));
  const res = await fetch(url.toString(), { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } });
  const text = await res.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch (_) { data = {}; }
  return { ok: res.ok, status: res.status, data: data || {} };
}
// A Spotify read with the stored sign-in: renewed once on 401.
async function call(link, cfg, path, params) {
  let token = await accessToken(link, cfg);
  if (!token) throw new Dead("signed out");
  let r = await sp(token, path, params);
  if (r.status === 401) {
    token = await accessToken(link, cfg, true);
    if (!token) throw new Dead("signed out");
    r = await sp(token, path, params);
    if (r.status === 401) throw new Dead("signed out");
  }
  if (r.status === 429) { const e = new Error("Spotify 429"); e.code = "busy"; throw e; }
  if (r.status === 403) { const e = new Error("Spotify 403"); e.code = "refused"; throw e; }
  return r;
}

// The picture nearest 160 px across (albums come at 640, 300 and 64; artists at 640, 320 and 160).
export function pickImage(images) {
  const list = (Array.isArray(images) ? images : []).filter(i => i && i.url);
  if (!list.length) return null;
  const w = i => Number(i.width) || 0;
  const big = list.filter(i => w(i) >= 120).sort((a, b) => w(a) - w(b));
  return (big[0] || [...list].sort((a, b) => w(b) - w(a))[0]).url;
}
// The album's artist, as in Spotify's history files (falls back to the first artist on the track).
const albumArtist = t => (t && t.album && Array.isArray(t.album.artists) && t.album.artists[0]) || (t && Array.isArray(t.artists) && t.artists[0]) || null;
const artistNames = t => (Array.isArray(t && t.artists) ? t.artists : []).map(a => a && a.name).filter(Boolean).join(", ").slice(0, 200);
export function trackRow(userId, t, stamp) {
  const aa = albumArtist(t);
  return {
    user_id: userId, track_key: String(t.id), track: cut(t.name, 300), artist: aa ? cut(aa.name, 300) : null,
    album: t.album ? cut(t.album.name, 300) : null, artist_id: aa ? cut(aa.id, 40) : null,
    image: pickImage(t.album && t.album.images), checked_at: stamp,
  };
}
// Recently played → rows for the log. ms is the track's length (Spotify doesn't say how much was played).
export function recentRows(userId, items, stamp) {
  const tracks = [], plays = [];
  for (const it of items || []) {
    const t = it && it.track;
    const at = it && Date.parse(it.played_at || "");
    if (!t || !t.id || t.type === "episode" || !Number.isFinite(at)) continue;
    tracks.push(trackRow(userId, t, stamp));
    plays.push({ user_id: userId, played_at: iso(at), track_key: String(t.id), source: "l", ms: Math.max(0, Math.round(Number(t.duration_ms) || 0)) });
  }
  return { tracks: onePer(tracks, r => r.track_key), plays: onePer(plays, r => r.played_at + "|" + r.track_key) };
}

// The latest plays into the log. Always the last 50 (what Spotify gives); ones already saved are skipped.
export async function poll(userId, cfg) {
  const link = await getLink(userId);
  if (!link || !link.refresh_token) return { status: "none" };
  if (link.status === "reauth") return { status: "reauth" };
  try {
    const r = await call(link, cfg, "/me/player/recently-played", { limit: 50 });
    if (!r.ok) throw new Error(`recently played ${r.status}`);
    const items = (r.data && r.data.items) || [];
    const stamp = iso(Date.now());
    const { tracks, plays } = recentRows(userId, items, stamp);
    if (tracks.length) await upsert("spotify_tracks", tracks, "user_id,track_key");
    if (plays.length) await insertNew("spotify_plays", plays, "user_id,played_at,track_key,source");
    await patchLink(userId, { last_poll_at: stamp, last_error: null });
    return { status: "ok", items };
  } catch (e) {
    if (e instanceof Dead) { await patchLink(userId, { status: "reauth", last_error: null }); return { status: "reauth" }; }
    await patchLink(userId, { last_error: problemText(e) }).catch(() => {});
    throw e;
  }
}

// Top 50 artists and tracks for one period. Their pictures and genres are kept for the all-time lists.
async function top(userId, cfg, range) {
  const link = await getLink(userId);
  if (!link || !link.refresh_token) return { linked: false };
  if (link.status === "reauth") return { linked: true, status: "reauth" };
  try {
    const [a, t] = await Promise.all([
      call(link, cfg, "/me/top/artists", { limit: 50, time_range: range }),
      call(link, cfg, "/me/top/tracks", { limit: 50, time_range: range }),
    ]);
    if (!a.ok || !t.ok) throw new Error(`top ${a.status}/${t.status}`);
    const stamp = iso(Date.now());
    const artists = ((a.data && a.data.items) || []).filter(x => x && x.id && x.name).map(x => ({
      id: x.id, name: cut(x.name), image: pickImage(x.images),
      genres: Array.isArray(x.genres) ? x.genres.filter(Boolean).slice(0, 8).map(g => cut(g, 60)) : [],
    }));
    const items = ((t.data && t.data.items) || []).filter(x => x && x.id && x.name);
    const tracks = items.map(x => ({ id: x.id, name: cut(x.name), artists: artistNames(x), album: x.album ? cut(x.album.name) : null, image: pickImage(x.album && x.album.images) }));
    try {
      const ar = onePer(artists.map(x => ({ user_id: userId, name: x.name, artist_id: x.id, image: x.image, genres: x.genres, checked_at: stamp })), r => r.name);
      if (ar.length) await upsert("spotify_artists", ar, "user_id,name");
      const tr = onePer(items.map(x => trackRow(userId, x, stamp)), r => r.track_key);
      if (tr.length) await upsert("spotify_tracks", tr, "user_id,track_key");
    } catch (e) { console.error("top keep", String((e && e.message) || e)); }
    return { linked: true, status: "ok", range, at: stamp, artists, tracks };
  } catch (e) {
    if (e instanceof Dead) { await patchLink(userId, { status: "reauth", last_error: null }); return { linked: true, status: "reauth" }; }
    await patchLink(userId, { last_error: problemText(e) }).catch(() => {});
    return { linked: true, error: e.code || "spotify", problem: problemText(e) };
  }
}

// A few at a time; one failing doesn't stop the rest.
async function pool(list, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, list.length) }, async () => {
    while (i < list.length) { const item = list[i++]; await fn(item).catch(e => console.error("meta", String((e && e.message) || e))); }
  }));
}
// Pictures (and genres) for the all-time lists, which come from the history download (names only).
// Tracks: Get Track. Artists: Get Artist, found through one of their tracks. Each is asked once and
// kept; one Spotify didn't have is asked again after RECHECK_DAYS.
async function meta(userId, cfg, body) {
  const out = { tracks: {}, artists: {} };
  const link = await getLink(userId);
  if (!link || !link.refresh_token || link.status === "reauth") return out;
  const keys = [...new Set((Array.isArray(body.tracks) ? body.tracks : []).map(String).filter(k => SPOTIFY_ID.test(k)))].slice(0, 50);
  const names = [...new Set((Array.isArray(body.artists) ? body.artists : []).map(v => String(v || "").slice(0, 300)).filter(Boolean))].slice(0, 50);
  const stamp = iso(Date.now()), stale = Date.now() - RECHECK_DAYS * DAY;
  const wanted = r => !r || (!r.image && !(r.checked_at && Date.parse(r.checked_at) > stale));

  const byKey = new Map();
  if (keys.length) {
    for (const r of (await db("GET", `spotify_tracks?user_id=eq.${userId}&track_key=${enc(inList(keys))}&select=track_key,image,checked_at`)) || []) byKey.set(r.track_key, r);
    await pool(keys.filter(k => wanted(byKey.get(k))).slice(0, META_TRACKS), 4, async k => {
      const r = await call(link, cfg, `/tracks/${k}`);
      if (!r.ok || !r.data || !r.data.id) {
        await db("PATCH", `spotify_tracks?user_id=eq.${userId}&track_key=eq.${enc(k)}`, { checked_at: stamp }, "return=minimal");
        return;
      }
      const row = { ...trackRow(userId, r.data, stamp), track_key: k };   // a relinked track can answer with another id
      await upsert("spotify_tracks", [row], "user_id,track_key");
      byKey.set(k, row);
    });
    for (const k of keys) { const r = byKey.get(k); if (r && r.image) out.tracks[k] = { image: r.image }; }
  }

  if (names.length) {
    const byName = new Map();
    for (const r of (await db("GET", `spotify_artists?user_id=eq.${userId}&name=${enc(inList(names))}&select=name,artist_id,image,genres,checked_at`)) || []) byName.set(r.name, r);
    const need = names.filter(n => wanted(byName.get(n))).slice(0, META_ARTISTS);
    if (need.length) {
      const idOf = new Map(), trackOf = new Map();
      for (const r of (await db("GET", `spotify_tracks?user_id=eq.${userId}&artist=${enc(inList(need))}&select=artist,track_key,artist_id&limit=3000`)) || []) {
        if (r.artist_id && !idOf.has(r.artist)) idOf.set(r.artist, r.artist_id);
        if (SPOTIFY_ID.test(r.track_key) && !trackOf.has(r.artist)) trackOf.set(r.artist, r.track_key);
      }
      await pool(need, 4, async n => {
        let id = idOf.get(n) || null;
        if (!id && trackOf.has(n)) {
          const t = await call(link, cfg, `/tracks/${trackOf.get(n)}`);
          const aa = t.ok && t.data && t.data.id ? albumArtist(t.data) : null;
          if (aa && aa.id) {
            id = aa.id;
            await upsert("spotify_tracks", [{ ...trackRow(userId, t.data, stamp), track_key: trackOf.get(n) }], "user_id,track_key");
          }
        }
        let row = { user_id: userId, name: n, artist_id: id, image: null, genres: null, checked_at: stamp };
        if (id) {
          const a = await call(link, cfg, `/artists/${id}`);
          if (a.ok && a.data && a.data.id) row = { ...row, image: pickImage(a.data.images), genres: Array.isArray(a.data.genres) ? a.data.genres.filter(Boolean).slice(0, 8) : [] };
        }
        await upsert("spotify_artists", [row], "user_id,name");
        byName.set(n, row);
      });
    }
    for (const n of names) {
      const r = byName.get(n);
      if (r && (r.image || (r.genres && r.genres.length))) out.artists[n] = { image: r.image || null, genres: r.genres || [] };
    }
  }
  return out;
}

// ── The scheduler, every 30 minutes ───────────────────────────────────────
export async function cron(cfg) {
  const rows = await db("GET", "spotify_links?status=eq.ok&refresh_token=not.is.null&select=user_id") || [];
  const results = [];
  for (const { user_id } of rows) {
    try { results.push((await poll(user_id, cfg)).status); }
    catch (e) { results.push("error"); console.error("cron", String((e && e.message) || e)); }
  }
  return { checked: rows.length, results };
}

// ── Spotify sends them back here ─────────────────────────────────────────
async function callback(url, cfg) {
  const state = url.searchParams.get("state") || "";
  if (!state) return backToApp("error");
  const rows = await db("GET", `spotify_links?pending_state=eq.${enc(state)}&select=*`);
  const link = rows && rows[0];
  if (!link) return backToApp("expired");
  const used = await db("PATCH", `spotify_links?user_id=eq.${link.user_id}&pending_state=eq.${enc(state)}`, { pending_state: null, pending_at: null }, "return=representation");
  if (!Array.isArray(used) || used.length !== 1) return backToApp("expired");   // single use
  if (!link.pending_at || Date.now() - Date.parse(link.pending_at) > STATE_MINUTES * 60000) return backToApp("expired");
  const err = url.searchParams.get("error");
  if (err) return backToApp(err === "access_denied" ? "cancelled" : "error");
  const code = url.searchParams.get("code");
  if (!code || !ready(cfg)) return backToApp("error");
  const r = await tokenRequest(cfg, { grant_type: "authorization_code", code, redirect_uri: redirectUri() });
  if (!r.ok || !r.data.access_token || !r.data.refresh_token) {
    await patchLink(link.user_id, { last_error: `Spotify sign-in failed (${r.status})` }).catch(() => {});
    return backToApp("error");
  }
  // Whose Spotify it is. In development mode, a 403 means this account isn't on the app's user list.
  const me = await sp(r.data.access_token, "/me");
  if (me.status === 403) return backToApp("not_allowed");
  // One Spotify account per login (v1.44.0): not one that's already connected to the other login.
  if (me.ok && me.data && me.data.id) {
    const other = await db("GET", `spotify_links?spotify_id=eq.${enc(cut(me.data.id, 80))}&user_id=neq.${link.user_id}&refresh_token=not.is.null&select=user_id`);
    if (Array.isArray(other) && other.length) return backToApp("taken");
  }
  const now = Date.now();
  await patchLink(link.user_id, {
    access_token: r.data.access_token, refresh_token: r.data.refresh_token,
    access_expires: iso(now + (Number(r.data.expires_in) || 3600) * 1000), scope: cut(r.data.scope, 300),
    spotify_id: me.ok ? cut(me.data.id, 80) : link.spotify_id || null,
    spotify_name: me.ok ? cut(me.data.display_name || me.data.id, 80) : link.spotify_name || null,
    consented_at: iso(now), linked_at: link.linked_at || iso(now), status: "ok", last_error: null,
  });
  try { await poll(link.user_id, cfg); } catch (e) { console.error("first poll", String((e && e.message) || e)); }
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
      if (!ready(cfg)) return json({ checked: 0, results: [] });
      return json(await cron(cfg));
    }

    const user = await caller(req);
    if (!user) return json({ error: "signin" }, 401);
    const role = await roleOf(user);
    if (!role) return json({ error: "owner_only" }, 403);

    if (body.action === "status") {   // no secrets here
      const link = await getLink(user.id);
      const linked = !!(link && link.refresh_token);
      const hist = ((await db("GET", `spotify_history?user_id=eq.${user.id}&select=plays,first_at,last_at,imported_at`)) || [])[0] || null;
      return json({
        configured: ready(cfg), twoStep: user.aal === "aal2", linked,
        status: linked ? link.status || null : null,
        name: linked ? link.spotify_name || null : null,
        consentedAt: linked ? link.consented_at || null : null,
        linkedAt: link ? link.linked_at || null : null,
        lastPoll: linked ? link.last_poll_at || null : null,
        problem: linked && link.last_error ? String(link.last_error).slice(0, 160) : null,
        redirect: redirectUri(),
        history: hist,
      });
    }
    if (body.action === "top") {
      if (!ready(cfg)) return json({ linked: false });
      return json(await top(user.id, cfg, RANGES.includes(body.range) ? body.range : "short_term"));
    }
    if (body.action === "recent") {
      if (!ready(cfg)) return json({ linked: false });
      try {
        const r = await poll(user.id, cfg);
        if (r.status !== "ok") return json({ linked: r.status !== "none", status: r.status, items: [] });
        return json({
          linked: true, status: "ok",
          items: (r.items || []).filter(i => i && i.track && i.track.id && i.track.type !== "episode" && i.played_at).map(i => ({
            at: i.played_at, id: i.track.id, name: cut(i.track.name), artists: artistNames(i.track), image: pickImage(i.track.album && i.track.album.images),
          })),
        });
      } catch (e) {
        return json({ linked: true, error: e.code || "spotify", problem: problemText(e) });
      }
    }
    if (body.action === "meta") {
      if (!ready(cfg)) return json({ tracks: {}, artists: {} });
      return json(await meta(user.id, cfg, body));
    }

    if (role === "owner" && user.aal !== "aal2") return json({ error: "two_step" }, 403);

    if (body.action === "config") {
      if (role !== "owner") return json({ error: "owner_only" }, 403);
      const id = String(body.clientId || "").trim(), secret = String(body.clientSecret || "").trim();
      if (!/^[A-Za-z0-9]{20,64}$/.test(id)) return json({ error: "bad_client_id" }, 400);
      if (!/^[A-Za-z0-9]{20,64}$/.test(secret)) return json({ error: "bad_secret" }, 400);
      if (id === secret) return json({ error: "same_keys" }, 400);
      // Spotify checks the pair: an app token is only given for the right ID and secret.
      const test = await tokenRequest({ id, secret }, { grant_type: "client_credentials" });
      if (!test.ok && String(test.data.error || "") === "invalid_client") return json({ error: "keys_refused" }, 400);
      const stamp = iso(Date.now());
      await upsert("spotify_config", [{ key: "client_id", value: id, updated_at: stamp }, { key: "client_secret", value: secret, updated_at: stamp }], "key");
      if (cfg.id && cfg.id !== id) await db("PATCH", "spotify_links?refresh_token=not.is.null", { status: "reauth", last_error: null }, "return=minimal");
      return json({ configured: true });
    }
    if (body.action === "link") {
      if (!ready(cfg)) return json({ error: "not_configured" });
      const state = randomToken();
      await upsert("spotify_links", [{ user_id: user.id, pending_state: state, pending_at: iso(Date.now()) }], "user_id");
      const q = new URLSearchParams({ client_id: cfg.id, response_type: "code", redirect_uri: redirectUri(), scope: SCOPES, state });
      return json({ url: `${AUTH}?${q}` });
    }
    if (body.action === "unlink") {
      await db("DELETE", `spotify_links?user_id=eq.${user.id}`, null, "return=minimal");
      return json({ linked: false });
    }
    if (body.action === "forget") {   // the history download: its plays and its summary (the live plays stay)
      await db("DELETE", `spotify_plays?user_id=eq.${user.id}&source=eq.i`, null, "return=minimal");
      await db("DELETE", `spotify_history?user_id=eq.${user.id}`, null, "return=minimal");
      return json({ removed: true });
    }
    return json({ error: "action" }, 400);
  } catch (e) {
    console.error(String((e && e.message) || e));
    if (req.method === "GET") return backToApp("error");
    return json({ error: "server" }, 500);
  }
}
