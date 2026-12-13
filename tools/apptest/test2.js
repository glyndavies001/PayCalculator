// Checks from v1.46.2 on: payslips from email added on top by themselves (or to the month they make up for), Undo, no double
// adding, a re-issued copy still asking, and the filing decision for documents from email.
// node test2.js <port>
// Playwright from the sandbox's tools (or one installed alongside); the system Chrome when there is one.
const { chromium } = (() => { try { return require("/opt/npm-tools/node_modules/playwright"); } catch (e) { return require("playwright"); } })();
const CHROME = require("fs").existsSync("/usr/bin/google-chrome") ? "/usr/bin/google-chrome" : undefined;
const OWNER = "00000000-0000-4000-8000-000000000001";
const port = process.argv[2] || "8773";
let pass = 0, fail = 0;
const ok = (cond, what, extra) => { if (cond) pass++; else fail++; console.log((cond ? "  ok   " : "  FAIL ") + what + (cond || extra === undefined ? "" : "  →  " + JSON.stringify(extra))); };

const slipRow = (month, date, f, note = null) => ({ id: "p-" + month.replace(" ", ""), user_id: OWNER, month, date, gross: f[0], net: f[1], tax: f[2], ni: f[3], nest: f[4], sl: f[5], bonus: f[6], ot: f[7], weekend_ot: f[8], holiday_pay: f[9], hourly_allowance: f[10], regular_pay: f[11], note, next_allowance: null });
const OCT = slipRow("Oct 2026", "29/10/2026", [3390.2, 2535.61, 468.4, 187.38, 114.81, 84, 225, 0, 187.49, 0, 192.11, 2785.6]);
const NOV = slipRow("Nov 2026", "30/11/2026", [3091.96, 2359.96, 408.6, 163.52, 102.88, 57, 245, 33.71, 0, 239.25, 181.5, 2392.5]);
const inboxSlip = id => ({ id, user_id: OWNER, kind: "payslip", status: "new", file_path: OWNER + "/" + id + ".pdf", file_name: "PaySlip.pdf", source_id: id + "m:0", subject: "Payslip for Sam for Month ending 28 Nov 2026", from_name: "Xero", from_addr: "noreply@post.xero.com", received_at: "2026-12-10T13:03:07Z", created_at: "2026-12-13T06:50:00Z", note: null, size: 1000 });
const CORRECTION = { month: "Nov 2026", date: "28/11/2026", gross: 27.85, net: 17.03, tax: 5.6, ni: 2.22, nest: 0, sl: 3, bonus: 0, ot: 27.85, weekendOt: 0, holidayPay: 0, hourlyAllowance: 0, regularPay: 0, nextAllowance: null, corrects: "Oct 2026" };
const seed = (payslips, inbox) => ({ profiles: [{ id: OWNER, role: "owner" }], payslips, inbox_items: inbox, auto_done: [], mail_items: [] });

async function open(browser, db, slip) {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const errs = [];
  page.on("pageerror", e => errs.push(String(e.message).slice(0, 150)));
  await page.route("**/api/claude**", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ content: [{ type: "text", text: JSON.stringify(slip) }], usage: { input_tokens: 10, output_tokens: 10 } }) }));
  await page.addInitScript(([d]) => {
    window.__seed = d;
    window.__rpc = { mail_home: { linked: true, status: "ok", synced_at: new Date().toISOString(), needs: 0, waiting: 0, total: 0 } };
    try { localStorage.setItem("vaulted_seen_version", "9.99.99"); } catch (e) {}   // no What's new sheet in the way
  }, [db]);
  await page.goto("http://localhost:" + port + "/");
  return { page, errs };
}
const waitFor = async (page, fn, arg, ms = 15000) => { try { await page.waitForFunction(fn, arg, { timeout: ms }); return true; } catch (e) { return false; } };
const dbOf = page => page.evaluate(() => JSON.parse(JSON.stringify(window.__db)));
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 0.001;

(async () => {
  const browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] });

  console.log("A. Correction that says it's for October → on top of October, with Undo");
  {
    const { page, errs } = await open(browser, seed([OCT, NOV], [inboxSlip("i1")]), CORRECTION);
    const done = await waitFor(page, () => (window.__db.inbox_items || []).some(x => x.id === "i1" && x.status !== "new"));
    ok(done, "the email's payslip was dealt with");
    const db = await dbOf(page);
    const oct = db.payslips.find(p => p.month === "Oct 2026"), nov = db.payslips.find(p => p.month === "Nov 2026");
    ok(near(oct.gross, 3418.05) && near(oct.net, 2552.64) && near(oct.tax, 474) && near(oct.ni, 189.6) && near(oct.sl, 87) && near(oct.ot, 27.85), "October now includes it", oct);
    ok(/^Extra payrun paid 28\/11\/2026: £27\.85 gross, £17\.03 net$/.test(oct.note || ""), "October's note says so", oct.note);
    ok(near(nov.gross, 3091.96) && !nov.note, "November untouched", nov);
    ok(db.inbox_items.find(x => x.id === "i1").status === "done", "inbox item done");
    const row = db.auto_done.find(x => x.ref === "payslip:i1");
    ok(row && row.title === "Extra payslip added to Oct 2026", "Done for you entry", row && row.title);
    ok(row && /£27\.85 gross, £17\.03 take-home · missed pay from Oct 2026/.test(row.detail), "its detail", row && row.detail);
    ok(row && row.undo && row.undo.payslip && near(row.undo.payslip.gross, 3390.2), "Undo keeps October as it was", row && row.undo);
    ok(db.auto_done.some(x => /^lock:payslip:i1:\d+$/.test(x.ref)), "a lock was taken first");
    // Undo from Post
    await page.getByText("Post", { exact: true }).first().click();
    const seen = await waitFor(page, () => document.body.innerText.includes("Extra payslip added to Oct 2026"));
    ok(seen, "Post lists it under Done for you");
    ok(!(await page.evaluate(() => document.body.innerText.includes("In hand"))), "the lock isn't listed");
    await page.getByRole("button", { name: "Undo" }).first().click();
    const back = await waitFor(page, () => { const o = (window.__db.payslips || []).find(p => p.month === "Oct 2026"); return o && Math.abs(o.gross - 3390.2) < 0.001 && !o.note; });
    ok(back, "Undo put October back");
    const r2 = (await dbOf(page)).auto_done.find(x => x.ref === "payslip:i1");
    ok(r2 && r2.undone_at, "and marked it undone");
    ok(errs.length === 0, "no errors", errs);
    await page.screenshot({ path: "t2-post.png" });
    await page.close();
  }

  console.log("B. The same correction again (a second copy of the email) → not added twice");
  {
    const octWith = { ...OCT, gross: 3418.05, net: 2552.64, tax: 474, ni: 189.6, sl: 87, ot: 27.85, note: "Extra payrun paid 28/11/2026: £27.85 gross, £17.03 net (missed overtime from October)" };
    const { page, errs } = await open(browser, seed([octWith, NOV], [inboxSlip("i2")]), CORRECTION);
    const done = await waitFor(page, () => (window.__db.inbox_items || []).some(x => x.id === "i2" && x.status !== "new"));
    ok(done, "dealt with");
    const db = await dbOf(page);
    const oct = db.payslips.find(p => p.month === "Oct 2026");
    ok(near(oct.gross, 3418.05), "October not added to again", oct.gross);
    ok(db.inbox_items.find(x => x.id === "i2").status === "done", "inbox item done");
    ok(!db.auto_done.some(x => x.ref === "payslip:i2"), "nothing in Done for you");
    ok(errs.length === 0, "no errors", errs);
    await page.close();
  }

  console.log("C. An extra payrun for November on another day, saying nothing → on top of November");
  {
    const extra = { ...CORRECTION, date: "10/12/2026", gross: 50, net: 40, tax: 10, ni: 0, sl: 0, ot: 50, corrects: null };
    const { page, errs } = await open(browser, seed([OCT, NOV], [inboxSlip("i3")]), extra);
    const done = await waitFor(page, () => (window.__db.inbox_items || []).some(x => x.id === "i3" && x.status !== "new"));
    ok(done, "dealt with");
    const db = await dbOf(page);
    const nov = db.payslips.find(p => p.month === "Nov 2026"), oct = db.payslips.find(p => p.month === "Oct 2026");
    ok(near(nov.gross, 3141.96) && near(nov.net, 2399.96) && near(nov.ot, 83.71), "November includes it", nov);
    ok(near(oct.gross, 3390.2), "October untouched");
    const row = db.auto_done.find(x => x.ref === "payslip:i3");
    ok(row && row.title === "Extra payslip added to Nov 2026" && / · paid 10\/12\/2026$/.test(row.detail), "Done for you entry", row);
    ok(errs.length === 0, "no errors", errs);
    await page.close();
  }

  console.log("D. A re-issued copy of November's payslip (same day, nearly the same) → still asks");
  {
    const copy = { ...CORRECTION, date: "30/11/2026", gross: 3095.96, net: 2362.96, tax: 409.4, ni: 163.6, nest: 102.88, sl: 57, bonus: 245, ot: 37.71, corrects: null };
    const { page, errs } = await open(browser, seed([OCT, NOV], [inboxSlip("i4")]), copy);
    const asked = await waitFor(page, () => document.body.innerText.includes("Nov 2026 already has a payslip"));
    ok(asked, "the add-or-replace question shows");
    const db = await dbOf(page);
    ok(near(db.payslips.find(p => p.month === "Nov 2026").gross, 3091.96), "nothing changed before an answer");
    ok(errs.length === 0, "no errors", errs);
    await page.close();
  }

  console.log("E. Filing documents from email: what happens to each");
  {
    const { page } = await open(browser, seed([OCT, NOV], []), CORRECTION);
    await waitFor(page, () => !!window.__fns);
    const r = await page.evaluate(() => {
      const F = window.__fns.autoFileChoice;
      const plan = { id: "hp", provider: "Medivet", kind: "other", name: "Gaia's healthcare plan", archived: false };
      const af = { id: "af", provider: "Animal Friends", kind: "pet", name: "Gaia", policy_number: "PD5155768", archived: false };
      const car = { id: "dl1", provider: "Direct Line", kind: "car", name: "Car", archived: false };
      const ledger = { provider: "Medivet", kind: "pet", name: "Gaia", policy_number: null };
      const st = [{ docType: "statement" }], pol = [{ docType: "policy" }], ren = [{ docType: "renewal" }], oth = [{ docType: "other" }];
      const show = x => (x.why ? "why: " + x.why : x.match ? "match " + x.match.id + (x.statements ? " (attach only)" : "") : "new policy");
      return {
        ledgerOne: show(F([plan, af], ledger, st)),
        ledgerTwo: show(F([plan, { ...plan, id: "hp2", name: "Other plan" }], ledger, st)),
        ledgerNone: show(F([af], ledger, st)),
        renewalByNumber: show(F([plan, af], { provider: "Animal Friends", kind: "pet", policy_number: "PD5155768" }, ren)),
        newProvider: show(F([plan, af], { provider: "Aviva", kind: "home", policy_number: "AV123456" }, pol)),
        sameProviderOtherKind: show(F([car], { provider: "Direct Line", kind: "home", policy_number: "DLH9999" }, pol)),
        otherDocNewProvider: show(F([af], { provider: "Aviva", kind: "home" }, oth)),
        nothingRead: show(F([af], null, pol, "Claude couldn't tell what it is.")),
        afterOneMade: show(F([plan, af, { id: "new1", provider: "Medivet", kind: "pet", name: "Gaia", archived: false }], ledger, pol)),
      };
    });
    ok(r.ledgerOne === "match hp (attach only)", "vet statement → kept with Gaia's healthcare plan, details unchanged", r.ledgerOne);
    ok(/^why: It's a statement/.test(r.ledgerTwo), "statement with two possible policies → left for you", r.ledgerTwo);
    ok(/^why: It's a statement/.test(r.ledgerNone), "statement from a provider with no policy → left for you", r.ledgerNone);
    ok(r.renewalByNumber === "match af", "renewal → updates the policy with that number", r.renewalByNumber);
    ok(r.newProvider === "new policy", "policy document from a new provider → new policy", r.newProvider);
    ok(/^why: It's from Direct Line/.test(r.sameProviderOtherKind), "same provider, can't tell which → no new policy", r.sameProviderOtherKind);
    ok(/^why: Vaulted couldn't tell/.test(r.otherDocNewProvider), "a letter from a new provider → left for you", r.otherDocNewProvider);
    ok(r.nothingRead === "why: Claude couldn't tell what it is.", "nothing read → its own reason", r.nothingRead);
    ok(r.afterOneMade === "match new1", "a second copy in the same run → matches the first, no copy", r.afterOneMade);
    const m = await page.evaluate(() => [window.__fns.monthNum("Oct 2026") < window.__fns.monthNum("Nov 2026"), window.__fns.monthNum("Dec 2026") < window.__fns.monthNum("Jan 2027"), window.__fns.monthNum("nonsense")]);
    ok(m[0] && m[1] && m[2] === null, "months compare by date", m);
    await page.close();
  }

  console.log("F. A crash is saved for Claude to see (v1.46.3)");
  {
    const { page } = await open(browser, seed([OCT, NOV], []), CORRECTION);
    await waitFor(page, () => document.body.innerText.includes("Finance"));
    await page.evaluate(() => { setTimeout(() => { throw new Error("Test crash from test2"); }, 0); });
    const saved = await waitFor(page, () => (window.__db.app_errors || []).some(x => x.message === "Test crash from test2"), null, 5000);
    ok(saved, "the crash went to app_errors");
    const row = (await dbOf(page)).app_errors.find(x => x.message === "Test crash from test2");
    ok(row && row.kind === "error" && /^\d+\.\d+\.\d+$/.test(row.version || "") && !!row.stack && !!row.place, "with its kind, version, place and stack", row);
    await page.evaluate(() => { setTimeout(() => { throw new Error("Test crash from test2"); }, 0); });
    await page.waitForTimeout(1000);
    ok((await dbOf(page)).app_errors.filter(x => x.message === "Test crash from test2").length === 1, "the same crash isn't saved twice");
    await page.evaluate(() => { setTimeout(() => { throw new TypeError("Failed to fetch"); }, 0); });
    await page.waitForTimeout(1000);
    ok(!(await dbOf(page)).app_errors.some(x => x.message === "Failed to fetch"), "a lost connection isn't saved");
    await page.close();
  }

  await browser.close();
  console.log("\n" + pass + " passed, " + fail + " failed");
  process.exit(fail ? 1 : 0);
})();
