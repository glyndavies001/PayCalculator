/**
 * Vaulted inbox (v1.45.0). Sends Glyn's payslips from Xero, and PDFs from the providers in his Vaulted
 * Policies, to Vaulted's inbox function, which unlocks the payslips and lists everything for his phone.
 *
 * Setting it up: script.google.com → New project → paste this over what's there → put the key in
 * VAULTED_INBOX_KEY (it's in the database: inbox_config, key 'inbox_key'; never commit it) → pick
 * setUpVaultedInbox at the top and Run → allow it to read Gmail and connect to an external service.
 * It then runs every 30 minutes. Each email is sent once (the script remembers which; Vaulted does too),
 * and its thread gets the Gmail label "Vaulted-sent" so you can see what went.
 */
const VAULTED_INBOX_URL = "https://yfbarahnwcrwewtpithb.supabase.co/functions/v1/inbox";
const VAULTED_INBOX_KEY = "PASTE-THE-KEY-HERE";
const VAULTED_SENT_LABEL = "Vaulted-sent";
const VAULTED_MAX_BYTES = 8 * 1024 * 1024;   // bigger PDFs are left for adding by hand

function vaultedInbox() {
  const props = PropertiesService.getScriptProperties();
  const done = JSON.parse(props.getProperty("vaultedDone") || "[]");
  const seen = new Set(done);
  const label = GmailApp.getUserLabelByName(VAULTED_SENT_LABEL) || GmailApp.createLabel(VAULTED_SENT_LABEL);
  try {
    // Payslips: Xero's emails ("Payslip for … for Month ending …") with the PDF attached.
    vaultedSend_("payslip", "from:post.xero.com subject:payslip has:attachment filename:pdf newer_than:40d", label, seen, done);
    // Policy documents: PDFs from the providers in Vaulted's Policies (their web domains and names).
    const r = UrlFetchApp.fetch(VAULTED_INBOX_URL + "?what=search", { headers: { "x-inbox-key": VAULTED_INBOX_KEY }, muteHttpExceptions: true });
    if (r.getResponseCode() !== 200) { console.warn("Vaulted search terms: " + r.getResponseCode() + " " + r.getContentText().slice(0, 200)); return; }
    const terms = JSON.parse(r.getContentText());
    const who = (terms.domains || []).map(d => "from:" + d).concat((terms.names || []).map(n => 'from:"' + n + '"'));
    if (who.length) vaultedSend_("policy", "has:attachment filename:pdf newer_than:30d -from:post.xero.com {" + who.join(" ") + "}", label, seen, done);
  } finally {
    props.setProperty("vaultedDone", JSON.stringify(done.slice(-250)));
  }
}

// Each PDF attached to the emails found, once. Your own emails (a forward, say) are left out. An email
// that didn't go (Vaulted busy, no connection) is tried again next time.
function vaultedSend_(kind, query, label, seen, done) {
  const me = String(Session.getEffectiveUser().getEmail() || "").toLowerCase();
  GmailApp.search(query, 0, 20).forEach(thread => {
    let sent = false;
    thread.getMessages().forEach(msg => {
      const id = msg.getId();
      if (seen.has(id)) return;
      const ok = me && msg.getFrom().toLowerCase().indexOf(me) >= 0 ? true : vaultedPost_(kind, msg);
      if (!ok) return;
      seen.add(id); done.push(id); sent = true;
    });
    if (sent) thread.addLabel(label);
  });
}

// true when Vaulted has it (or turned it down for good: not a PDF, too big); false to try again.
function vaultedPost_(kind, msg) {
  const pdfs = msg.getAttachments({ includeInlineImages: false })
    .filter(a => /\.pdf$/i.test(a.getName()) || a.getContentType() === "application/pdf");
  let ok = true;
  pdfs.forEach((a, i) => {
    if (!ok || a.getSize() > VAULTED_MAX_BYTES) return;
    try {
      const res = UrlFetchApp.fetch(VAULTED_INBOX_URL, {
        method: "post", contentType: "application/json", muteHttpExceptions: true,
        headers: { "x-inbox-key": VAULTED_INBOX_KEY },
        payload: JSON.stringify({
          kind: kind, id: msg.getId() + ":" + i, from: msg.getFrom(), subject: msg.getSubject(),
          date: msg.getDate().toISOString(), fileName: a.getName(), pdf: Utilities.base64Encode(a.getBytes()),
        }),
      });
      const code = res.getResponseCode();
      if (code === 403 || code === 429 || code >= 500) { ok = false; console.warn("Vaulted " + kind + ": " + code + " " + res.getContentText().slice(0, 200)); }
    } catch (e) { ok = false; console.warn("Vaulted " + kind + ": " + e); }
  });
  return ok;
}

// Run once: every 30 minutes from now on, and once straight away.
function setUpVaultedInbox() {
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === "vaultedInbox").forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger("vaultedInbox").timeBased().everyMinutes(30).create();
  vaultedInbox();
}
