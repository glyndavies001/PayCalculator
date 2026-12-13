// HARNESS: no network. A small in-memory database behind the same calls the app makes.
const __calls = (typeof window !== "undefined" ? (window.__calls = window.__calls || []) : []);
const __db = () => (window.__db = window.__db || {});
const __q = table => {
  const st = { op: "select", filters: [], ins: [], nots: [], single: false, row: null, opts: null };
  const run = () => {
    const rows = __db()[table] || (__db()[table] = []);
    const like = (v, pat) => new RegExp("^" + pat.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/%/g, ".*") + "$").test(String(v));
    const hit = r => st.filters.every(([c, v]) => String(r[c]) === String(v)) && st.ins.every(([c, l]) => l.map(String).includes(String(r[c]))) && st.nots.every(([c, pat]) => !like(r[c], pat));
    __calls.push([table, st.op, JSON.stringify(st.row || null).slice(0, 200), JSON.stringify(st.filters)]);
    if (st.op === "select") { const d = rows.filter(hit); return { data: st.single ? d[0] || null : d, error: null }; }
    if (st.op === "upsert" || st.op === "insert") {
      const list = Array.isArray(st.row) ? st.row : [st.row];
      const keys = st.opts && st.opts.onConflict ? st.opts.onConflict.split(",") : ["id"];
      const out = [];
      list.forEach(r => {
        const i = rows.findIndex(x => keys.every(k => r[k] !== undefined && String(x[k]) === String(r[k])));
        if (i >= 0) { if (st.opts && st.opts.ignoreDuplicates) return; rows[i] = { ...rows[i], ...r }; out.push(rows[i]); }
        else { const n = { id: "id" + Math.random().toString(36).slice(2), at: new Date().toISOString(), ...r }; rows.push(n); out.push(n); }
      });
      return { data: st.single ? out[0] || null : out, error: null };
    }
    if (st.op === "update") { const d = rows.filter(hit); d.forEach(r => Object.assign(r, st.row)); return { data: st.single ? d[0] || null : d, error: null }; }
    if (st.op === "delete") { const keep = rows.filter(r => !hit(r)); __db()[table] = keep; return { data: null, error: null }; }
    return { data: null, error: null };
  };
  const chain = new Proxy({}, { get(_, prop) {
    if (prop === "then") return (res, rej) => Promise.resolve(run()).then(res, rej);
    return (...args) => {
      if (prop === "upsert" || prop === "insert" || prop === "update") { st.op = prop; st.row = args[0]; st.opts = args[1] || null; }
      else if (prop === "in") st.ins.push([args[0], args[1]]);
      else if (prop === "not" && args[1] === "like") st.nots.push([args[0], args[2]]);
      else if (prop === "delete") st.op = "delete";
      else if (prop === "eq") st.filters.push([args[0], args[1]]);
      else if (prop === "single" || prop === "maybeSingle") st.single = true;
      return chain;
    };
  } });
  return chain;
};
const supabase = { from: t => __q(t),
  storage: { from: b => ({ upload: async (p) => { __calls.push([b, "upload", p]); return { error: null }; }, remove: async (p) => { __calls.push([b, "remove", JSON.stringify(p)]); return { error: null }; },
    createSignedUrls: async p => ({ data: p.map(x => ({ path: x, signedUrl: "https://example.invalid/" + x })) }), download: async () => ({ data: new Blob(["%PDF-1.4"], { type: "application/pdf" }), error: null }) }) },
  auth: { getSession: async () => { await new Promise(r => setTimeout(r, 150)); return { data: { session: window.__session || null } }; }, onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }), refreshSession: async () => ({ data: {}, error: null }), signOut: async () => ({ error: null }), mfa: { getAuthenticatorAssuranceLevel: async () => ({ data: { currentLevel: "aal2", nextLevel: "aal2" } }), listFactors: async () => ({ data: { totp: [{ id: "f1", status: "verified" }], all: [{ id: "f1", status: "verified" }] } }) } },
  channel: () => ({ on() { return this; }, subscribe() { return this; } }), removeChannel() {},
  rpc: async (name) => { __calls.push(["rpc", name]); const r = (window.__rpc || {})[name]; return { data: r === undefined ? null : r, error: null }; },
  functions: { invoke: async (fn, { body }) => { __calls.push(["fn:" + fn, body.action]); const f = (window.__fn || {})[body.action]; return { data: typeof f === "function" ? f(body) : f || {}, error: null }; } } };
void createClient;
