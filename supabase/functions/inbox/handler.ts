// @ts-nocheck
// Vaulted ⇄ Glyn's email (v1.45.0). A Google script on his Gmail (scripts/vaulted-inbox.gs) posts PDFs here:
//
// GET  …/inbox?what=search   (x-inbox-key) what to look for: his policy providers' web domains and names
// POST …/inbox {kind, id, from, subject, date, fileName, pdf}   (x-inbox-key; pdf = base64)
//   kind "payslip" (from Xero, locked with a password: unlocked here) or "policy" (kept as sent).
//   Each is kept once per id (Gmail message id + attachment place) in the private inbox bucket at
//   <Glyn's id>/<item id>.pdf, and listed in inbox_items for his phone: payslips are saved there by
//   themselves, policy documents wait under "To check" for him to approve.
// POST …/inbox {kind:"payslip", dry:true, pdf}   checks the password opens it and that the bucket takes a
//   file (added and removed again); nothing is kept.
//
// The key and the payslip password are in inbox_config (server only). Only Glyn (profiles.role 'owner') gets
// items. Nothing here reads the PDFs: Claude reads them from his phone, as when he adds them by hand.

import { PDFDocument, PDFDict, PDFArray, PDFRef, PDFString, PDFHexString } from "npm:@cantoo/pdf-lib@2.11.1";

const MAX_BYTES = 12 * 1024 * 1024;   // the script sends up to 8 MB; the bucket takes 20 MB
const KINDS = ["payslip", "policy"];
// Web domains that aren't one company's (searching them would bring in everyone's emails).
const SHARED_DOMAINS = ["gov.uk", "gov.wales", "nhs.uk", "google.com", "gmail.com", "outlook.com", "hotmail.com", "yahoo.com", "icloud.com", "apple.com"];
// Provider names too short or general to search for by name.
const PLAIN_NAMES = ["mot", "dvla", "hmrc", "council", "tax", "other"];

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-inbox-key",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
const enc = encodeURIComponent;
const cut = (s, n = 300) => (s == null || s === "" ? null : String(s).slice(0, n));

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
async function putFile(path, bytes) {
  const res = await fetch(`${base()}/storage/v1/object/inbox/${path}`, { method: "POST", headers: adminHeaders({ "Content-Type": "application/pdf", "x-upsert": "true" }), body: bytes });
  if (!res.ok) throw new Error(`storage put ${res.status}: ${(await res.text()).slice(0, 200)}`);
}
async function removeFile(path) {
  const res = await fetch(`${base()}/storage/v1/object/inbox`, { method: "DELETE", headers: adminHeaders({ "Content-Type": "application/json" }), body: JSON.stringify({ prefixes: [path] }) });
  if (!res.ok) throw new Error(`storage remove ${res.status}: ${(await res.text()).slice(0, 200)}`);
}

export async function config() {
  const rows = (await db("GET", "inbox_config?select=key,value")) || [];
  const c = Object.fromEntries(rows.map(r => [r.key, r.value]));
  return { key: c.inbox_key || "", password: c.payslip_password || "" };
}
async function ownerId() {
  const rows = (await db("GET", "profiles?role=eq.owner&select=id")) || [];
  return rows.length === 1 ? rows[0].id : null;
}
// Same text, compared without leaking where they differ.
export function sameText(a, b) {
  a = String(a); b = String(b);
  if (!a || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

// ── What the script searches Gmail for ──────────────────────────────────────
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

export async function handler(req) {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const url = new URL(req.url);
  try {
    const cfg = await config();
    if (!cfg.key || !sameText(req.headers.get("x-inbox-key") || "", cfg.key)) return json({ error: "forbidden" }, 403);

    if (req.method === "GET") {
      if (url.searchParams.get("what") !== "search") return json({ ok: true });
      const owner = await ownerId();
      if (!owner) return json({ domains: [], names: [] });
      const pols = (await db("GET", `policies?user_id=eq.${owner}&select=provider,website,archived`)) || [];
      return json(searchTerms(pols));
    }
    if (req.method !== "POST") return json({ error: "method" }, 405);

    const body = await req.json().catch(() => null);
    if (!body || !KINDS.includes(body.kind)) return json({ error: "kind" }, 400);
    let bytes;
    try { bytes = fromBase64(body.pdf); } catch (_) { return json({ error: "not_pdf" }, 400); }
    if (bytes.length > MAX_BYTES) return json({ error: "too_big" }, 413);
    bytes = pdfStart(bytes);
    if (!bytes) return json({ error: "not_pdf" }, 400);
    const owner = await ownerId();
    if (!owner) return json({ error: "no_owner" }, 500);

    let note = null, locked = false;
    if (body.kind === "payslip") {
      const u = await unlockPdf(bytes, cfg.password);
      if (u.error) note = u.error; else { bytes = u.bytes; locked = u.locked; }
    }

    if (body.dry) {   // a check: the password, and that the bucket takes a file; nothing kept
      if (note) return json({ ok: false, note });
      const path = `${owner}/check-${crypto.randomUUID()}.pdf`;
      await putFile(path, bytes);
      await removeFile(path);
      return json({ ok: true, locked, bytes: bytes.length, stored: "added and removed" });
    }

    const id = cut(body.id, 200);
    if (!id) return json({ error: "id" }, 400);
    const have = (await db("GET", `inbox_items?user_id=eq.${owner}&source_id=eq.${enc(id)}&select=id,status`)) || [];
    if (have.length) return json({ ok: true, already: true, status: have[0].status });

    const itemId = crypto.randomUUID();
    const path = note ? null : `${owner}/${itemId}.pdf`;
    if (path) await putFile(path, bytes);
    const when = Date.parse(body.date || "");
    const from = splitFrom(body.from);
    await db("POST", "inbox_items", [{
      id: itemId, user_id: owner, kind: body.kind, source_id: id,
      from_name: from.name, from_addr: from.addr, subject: cut(body.subject, 300),
      received_at: Number.isFinite(when) ? new Date(when).toISOString() : null,
      file_path: path, file_name: cut(body.fileName, 200) || (body.kind === "payslip" ? "Payslip.pdf" : "Document.pdf"),
      size: path ? bytes.length : null, status: note ? "error" : "new", note,
    }], "return=minimal");
    return json({ ok: true, id: itemId, status: note ? "error" : "new", note });
  } catch (e) {
    console.error(String((e && e.message) || e));
    return json({ error: "server" }, 500);
  }
}
