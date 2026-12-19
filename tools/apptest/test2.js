// Checks from v1.46.2 on: payslips from email added on top by themselves (or to the month they make up for), Undo, no double
// adding, a re-issued copy still asking, and the filing decision for documents from email; the Car page (v1.47.x);
// the Calendar page's colours and key (v1.47.4); Post's new look, Claude's flags and Diag's Connections (v1.48.0);
// timesheets from email (v1.49.0).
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
    await page.getByRole("tab", { name: "Done" }).click();   // v1.48.0: Done for you is under Post's Done tab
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

  console.log("G. The Car page's sums (v1.47.0)");
  {
    const { page } = await open(browser, seed([OCT, NOV], []), CORRECTION);
    await waitFor(page, () => !!(window.__fns && window.__fns.carTrips));
    const r = await page.evaluate(() => {
      const F = window.__fns, H = 3600, t0 = 1797000000;
      const rows = [[t0, 1000, 50, null], [t0 + H, 1000.1, 50, null], [t0 + 2 * H, 1012.5, 48, null], [t0 + 3 * H, 1012.4, 48, null], [t0 + 4 * H, 1020.4, 47, null, 51.7, -4.9, true]];
      const trips = F.carTrips(rows);
      const fills = [{ t: (t0 + 10 * H + 1800) * 1000 }, { t: (t0 + 10 * H + 1900) * 1000 }, { t: (t0 + 20 * H) * 1000 }];
      const g = F.carFillGauge([[t0 + 10 * H, null, 30], [t0 + 11 * H, null, 100], [t0 + 30 * H, null, 90]], fills);
      const now = (t0 + 12 * H) * 1000;
      const sRows = [[t0 - 20 * 24 * H, 900, 80, null], [t0 + 10 * H, 1000, 30, null], [t0 + 11 * H, 1010, 100, null]];
      const base = { tank: 54, price: 1.4, fillsFrom: (t0 - 40 * 24 * H) * 1000, now };
      const inTime = F.carStats(sRows, { ...base, fills: [{ t: (t0 + 10 * H + 1800) * 1000, litres: 37, pounds: 52 }] }).last30;
      const early = F.carStats(sRows, { ...base, fills: [{ t: (t0 + 8 * H) * 1000, litres: 37, pounds: 52 }] }).last30;
      const shut = { linked: true, status: "ok", latest_at: new Date(now).toISOString(), latest: { locked: false, doors: [{ open: false }], windows: [{ open: false }], boot: { open: false } } };
      const win = { ...shut, latest: { ...shut.latest, windows: [{ open: true }] } };
      return {
        trips: trips.map(x => [Math.round(x.km * 10) / 10, x.home, x.lat]),
        colours: [F.carLevelColour(100), F.carLevelColour(10), F.carLevelColour(30), F.carLevelColour(50)],
        gauge: Object.keys(g).length, gaugeFirst: g[fills[0].t] || null,
        fillsInTime: inTime && inTime.fills, fillsEarly: early && early.fills,
        alertsShut: F.carAlerts(shut, { now }).map(a => a.title), alertsWin: F.carAlerts(win, { now }).map(a => a.title),
        monday: new Date(F.carWeekStart(new Date(2026, 11, 13, 7, 0).getTime())).toDateString(),
      };
    });
    ok(JSON.stringify(r.trips) === JSON.stringify([[7.9, true, 51.7], [12.4, null, null]]), "drives: newest first, tiny and backwards readings skipped, place kept", r.trips);
    ok(r.colours[0] === "rgb(0,200,140)" && r.colours[1] === "rgb(255,107,138)" && r.colours[2] === "rgb(255,184,74)", "fuel colours: full green, nearly empty red, a quarter amber", r.colours);
    ok(r.gauge === 1 && r.gaugeFirst && r.gaugeFirst.from === 30 && r.gaugeFirst.to === 100, "a fill-up gets its gauge jump, once", r);
    ok(r.fillsInTime === 1 && r.fillsEarly === 2, "a pot payment counts only when it's between the readings either side", [r.fillsInTime, r.fillsEarly]);
    ok(r.alertsShut.length === 0 && r.alertsWin.length === 1 && /window might be open/i.test(r.alertsWin[0]), "Home: no lock alert, an open window still shows", r);
    ok(r.monday === "Mon Dec 07 2026", "a week starts on Monday", r.monday);
    // v1.48.2: the litres each 1% on the gauge really is, from the fill-ups
    const g2 = await page.evaluate(() => {
      const F = window.__fns, H = 3600, t0 = 1797000000;
      if (!F.carGaugeLitres) return null;
      const rows = [[t0, 100, 40], [t0 + H, 102, 100], [t0 + 30 * H, 300, 70], [t0 + 31 * H, 302, 98], [t0 + 50 * H, 500, 50], [t0 + 51 * H, 502, 80],
        [t0 + 70 * H, 700, 30], [t0 + 71 * H, 702, 100], [t0 + 90 * H, 900, 85], [t0 + 91 * H, 902, 100]];
      const at = h => (t0 + h * H + 1800) * 1000;
      const fills = [{ t: at(0), litres: 28.08 }, { t: at(30), litres: 14 }, { t: at(50), litres: 15 }, { t: at(70), litres: 60 }, { t: at(90), litres: 7 }];
      const sRows = [[t0 - 20 * 24 * H, 900, 80, null], [t0 + 10 * H, 1000, 30, null], [t0 + 11 * H, 1010, 100, null]];
      const base = { tank: 54, price: 1.4, fillsFrom: (t0 - 40 * 24 * H) * 1000, now: (t0 + 12 * H) * 1000, fills: [{ t: (t0 + 10 * H + 1800) * 1000, litres: 37, pounds: 52 }] };
      return {
        both: F.carGaugeLitres(rows, fills, 52),
        pending: F.carGaugeLitres(rows, [{ t: at(0), litres: 28.08, pending: true }], 52),
        small: F.carGaugeLitres(rows, [{ t: at(90), litres: 7 }], 52),
        noTank: F.carGaugeLitres(rows, fills, null),
        none: F.carGaugeLitres(rows, [], 52),
        litresAsBefore: Math.round(F.carStats(sRows, base).last30.litres * 10) / 10,
        litresLearnt: Math.round(F.carStats(sRows, { ...base, perPct: 0.45 }).last30.litres * 10) / 10,
        waiting: (() => { const w = F.carStats(sRows.slice(0, 2), base).last30; return [w.fills, Math.round(w.litres * 10) / 10]; })(),
      };
    });
    ok(!!g2 && g2.both && g2.both.fills === 2 && Math.abs(g2.both.perPct - 42.08 / 90) < 1e-9, "litres per 1%: two full fill-ups pooled; a part fill and an impossible one left out", g2 && g2.both);
    ok(!!g2 && g2.pending === null && g2.small === null && g2.none === null, "a pending amount, a small jump or no fill-ups learn nothing", g2);
    ok(!!g2 && g2.noTank && g2.noTank.fills === 3, "with no tank size, only the loose limits apply", g2 && g2.noTank);
    ok(!!g2 && g2.litresAsBefore === 26.2 && g2.litresLearnt === 28, "the 30-day litres use it (the same as before without it)", g2);
    ok(!!g2 && JSON.stringify(g2.waiting) === "[0,27]", "a payment after the car last reported in waits for the gauge (not 64 litres)", g2 && g2.waiting);
    await page.close();
  }

  console.log("H. The Car page itself (v1.47.0)");
  {
    const H = 3600, now = Math.floor(Date.now() / 1000), day = 24 * H;
    const hist = [[now - 8 * day, 57500, 40, null], [now - 7 * day, 57508, 38, null], [now - 6 * day, 57516, 36, null], [now - 3 * day - 2 * H, 57560, 30, null],
      [now - 3 * day - H, 57562, 100, null], [now - 2 * day, 57600, 96, null], [now - day, 57650, 94, null], [now - 1200, 57712.2, 92, null]];
    const latest = { odometer_km: 57712.2, fuel_pct: 92, range_km: 600, lv_pct: 99, lv_status: "OK", locked: false, bonnet_open: false,
      doors: [0, 1].flatMap(r => [0, 1].map(c => ({ r, c, open: false, locked: true }))), windows: [0, 1].flatMap(r => [0, 1].map(c => ({ r, c, open: false }))), boot: { open: false, locked: true } };
    const carHome = { linked: true, status: "ok", make: "KIA", model: "Sportage", year: 2023, latest, latest_at: new Date((now - 1200) * 1000).toISOString(),
      tank_l: 54, fuel_price: 1.329, month_km: 480, costs: { insurance: 45.59 }, prices: [[now - 30 * day, 132.9]],
      pot: { name: "Car", balance: 8512, since: new Date((now - 60 * day) * 1000).toISOString(), tx: [[now - 3 * day - H - 1500, -4900, "fuel", "TESCO PEMBROKE DOCK", "SA72", null, false, false, "Pembroke Dock SA72"]] } };
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
    const errs = [];
    page.on("pageerror", e => errs.push(String(e.message).slice(0, 150)));
    await page.addInitScript(([d, ch, hi]) => {
      window.__seed = d;
      window.__rpc = { car_home: ch, car_history: hi };
      try { localStorage.setItem("vaulted_seen_version", "9.99.99"); } catch (e) {}
    }, [seed([OCT, NOV], []), carHome, hist]);
    await page.goto("http://localhost:" + port + "/");
    await waitFor(page, () => document.body.innerText.includes("Finance"));
    await page.getByText("Car", { exact: true }).first().click();
    const shown = await waitFor(page, () => /\bDrives\b/i.test(document.body.innerText));   // headings show in capitals
    ok(shown, "the Car page has Drives");
    const text = await page.evaluate(() => document.body.innerText);
    ok(/This week: \d+ drives?/.test(text), "with this week's total", (text.match(/This week:[^\n]*/) || [""])[0]);
    ok(!/\bUnlocked\b|\bLocked\b|Lock not known/.test(text), "no locked or unlocked anywhere");
    ok(text.includes("Everything's shut"), "Parked says everything's shut");
    // v1.48.2: £49 at 132.9p took the gauge 30% → 100%, so 92% → full is 8 × 0.5267 L, not 8 × 0.54 (£5.74)
    ok(/About £5\.60 to fill up at 132\.9p a litre/.test(text) && text.includes("Going by your last fill-up"), "the cost to fill up goes by the fill-up",
      (text.match(/About[^\n]*fill up[^\n]*/) || [""])[0]);
    const bar = await page.evaluate(() => { const el = [...document.querySelectorAll("div")].find(d => d.style.width === "92%" && d.style.height === "100%"); return el ? el.style.background : null; });
    ok(!!bar && /rgb\(\s*\d+,\s*(1[6-9]\d|2\d\d),/.test(bar.replace(/\s/g, " ")) && !/255,\s*140,\s*74/.test(bar), "the fuel bar at 92% is green, not orange", bar);
    await page.getByText(/^Fill-ups \(/).first().click();
    const gaugeShown = await waitFor(page, () => /fuel 30% → 100%/.test(document.body.innerText), null, 3000);
    ok(gaugeShown, "the fill-up shows its gauge jump");
    ok(errs.length === 0, "no errors", errs);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: "/tmp/apptest/car-top.png" });
    await page.evaluate(() => window.scrollBy(0, 760));
    await page.screenshot({ path: "/tmp/apptest/car-mid.png" });
    await page.evaluate(() => window.scrollBy(0, 760));
    await page.screenshot({ path: "/tmp/apptest/car-low.png" });
    await page.close();
  }

  console.log("I. The to-do list says Done without names (v1.47.1)");
  {
    const PARTNER = "00000000-0000-4000-8000-000000000002";
    const iso = n => { const d = new Date(); d.setDate(d.getDate() + n); return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"); };
    const at = new Date().toISOString();
    const job = (id, title, kind) => ({ id, title, kind, every_days: kind === "regular" ? 7 : null, due_on: null, notes: null, created_by: OWNER, created_at: at });
    const tick = (id, job_id, n, by) => ({ id, job_id, done_on: iso(n), done_by: by, created_at: at });
    const db = { ...seed([OCT, NOV], []), profiles: [{ id: OWNER, role: "owner" }, { id: PARTNER, role: "partner" }],
      todo_jobs: [job("j1", "Hoover the stairs", "regular"), job("j2", "Clean the oven", "regular"), job("j3", "Paint the fence", "oneoff")],
      todo_ticks: [tick("t1", "j1", -8, PARTNER), tick("t3", "j2", -7, OWNER), tick("t2", "j1", -1, PARTNER), tick("t5", "j3", -1, OWNER), tick("t4", "j2", 0, PARTNER)],
      todo_quotes: [] };
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    const errs = [];
    page.on("pageerror", e => errs.push(String(e.message).slice(0, 150)));
    await page.addInitScript(([d]) => {
      window.__seed = d;
      try { localStorage.setItem("vaulted_seen_version", "9.99.99"); localStorage.setItem("vaulted_cal_tab", "todo"); } catch (e) {}
    }, [db]);
    await page.goto("http://localhost:" + port + "/");
    await waitFor(page, () => document.body.innerText.includes("Finance"));
    await page.getByText("Calendar", { exact: true }).first().click();
    ok(await waitFor(page, () => document.body.innerText.includes("Hoover the stairs")), "the To-do tab lists the jobs");
    const names = /(?:\bby|·)\s+(?:Glyn|Hollie)\b|\b(?:Glyn|Hollie), /;
    const line = t => (t.match(new RegExp("[^\\n]*(?:" + names.source + ")[^\\n]*")) || [""])[0];
    await page.getByText("Show", { exact: true }).first().click();   // open the Done section
    await waitFor(page, () => document.body.innerText.includes("Paint the fence"), null, 3000);
    let text = await page.evaluate(() => document.body.innerText);
    ok(/Every week · done yesterday/.test(text) && /Every week · done today/.test(text), "regular jobs: \"done yesterday\", \"done today\"", text.match(/[^\n]*· done [^\n]*/g));
    ok(/Done yesterday/.test(text), "a finished one-off: \"Done yesterday\"", text.match(/[^\n]*Done yesterday[^\n]*/));
    ok(!names.test(text), "no names on the list", line(text));
    await page.getByText("Clean the oven", { exact: true }).first().click();
    ok(await waitFor(page, () => /✓ Done today/.test(document.body.innerText), null, 5000), "the job's sheet says ✓ Done today");
    text = await page.evaluate(() => document.body.innerText);
    ok(!names.test(text), "no names in the sheet or its history", line(text));
    ok(errs.length === 0, "no errors", errs);
    await page.screenshot({ path: "/tmp/apptest/todo-sheet.png" });
    await page.close();
  }

  console.log("J. The car function runs in London, and a 403 isn't the keys (v1.47.2)");
  {
    const now = Math.floor(Date.now() / 1000);
    const latest = { odometer_km: 57712.2, fuel_pct: 60, range_km: 400, lv_pct: 99, lv_status: "OK", locked: false, bonnet_open: false,
      doors: [0, 1].flatMap(r => [0, 1].map(c => ({ r, c, open: false, locked: true }))), windows: [0, 1].flatMap(r => [0, 1].map(c => ({ r, c, open: false }))), boot: { open: false, locked: true } };
    const carHome = { linked: true, status: "ok", make: "KIA", model: "Sportage", year: 2023, latest, latest_at: new Date((now - 1200) * 1000).toISOString(),
      tank_l: 54, fuel_price: 1.459, month_km: 480, costs: {}, prices: [] };
    const blocked = "Couldn't reach Fuel Finder just now. Vaulted will try again.";
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    const errs = [];
    page.on("pageerror", e => errs.push(String(e.message).slice(0, 150)));
    await page.addInitScript(([d, ch, msg]) => {
      window.__seed = d;
      window.__rpc = { car_home: ch, car_history: [] };
      window.__fn = {
        status: { owner: true, twoStep: true, configured: true, linked: true, status: "ok",
          fuel: { configured: true, node: "n1", station: { name: "TESCO", brand: "TESCO", postcode: "SA72 6DS" }, fuel: "E10", price: 145.9 } },
        refresh: { linked: true, status: "ok", fresh: true },
        fuel_check: { configured: true, error: "ff_blocked", problem: msg },
      };
      try { localStorage.setItem("vaulted_seen_version", "9.99.99"); } catch (e) {}
    }, [seed([OCT, NOV], []), carHome, blocked]);
    await page.goto("http://localhost:" + port + "/");
    await waitFor(page, () => document.body.innerText.includes("Finance"));
    await page.getByText("Car", { exact: true }).first().click();
    ok(await waitFor(page, m => document.body.innerText.includes(m), blocked, 8000), "a turned-away check says it couldn't reach Fuel Finder");
    const text = await page.evaluate(() => document.body.innerText);
    ok(!/didn't accept/i.test(text), "and doesn't blame the keys");
    const fns = await page.evaluate(() => window.__calls.filter(c => /^fn:car/.test(c[0])));
    ok(fns.length > 0 && fns.every(c => c[0] === "fn:car?forceFunctionRegion=eu-west-2"), "every call to the car function runs in London", fns);
    ok(fns.some(c => c[1] === "fuel_check"), "including the fuel check", fns.map(c => c[1]));
    ok(errs.length === 0, "no errors", errs);
    await page.close();
  }

  console.log("K. The Calendar page colours each kind of thing, with a key (v1.47.4)");
  {
    const day = n => { const d = new Date(); d.setDate(d.getDate() + n); return d.toLocaleDateString("en-CA"); };
    const allDay = (id, cal, t, n, more) => ({ id, cal, t, s: day(n), e: day(n + 1), all: true, k: cal === "V" ? "p" : null, rec: 0, by: null, ...more });
    const timed = (id, cal, t, n, a, b, more) => ({ id, cal, t, s: day(n) + "T" + a + ":00Z", e: day(n) + "T" + b + ":00Z", all: false, k: cal === "V" ? "p" : null, rec: 0, by: null, ...more });
    // Some as the calendar function sends them from v1.47.4 (f, c), some as read before it (by their emoji).
    const events = [
      allDay("e1", "V", "💷 Payday", 2, { f: "payday", c: "2" }),
      timed("e2", "V", "💼 Work", 1, "08:15", "17:00"),
      allDay("e3", "V", "🌴 Holiday", 3, { f: "shift" }),
      allDay("e4", "V", "🚗 Car insurance: get quotes now", 4),
      allDay("e5", "V", "🔩 Book the MOT", 4, { f: "car" }),
      allDay("e6", "V", "📋 Clean the gutters", 0),
      allDay("e7", "V", "Bins out", 0, { k: "r", by: OWNER }),
      timed("e8", "G", "Vet", 5, "10:00", "11:00"),
      allDay("e9", "G", "Knitting club", 6, { c: "11" }),
    ];
    const calendars = [{ id: "me@example.com", name: "me@example.com", color: "#9a9cff", on: false, vaulted: false },
      { id: "G", name: "BFG & Baby", color: "#42d692", on: true, vaulted: false }, { id: "V", name: "Vaulted", color: "#9a9cff", on: true, vaulted: true }];
    const want = { "💷 Payday": "rgb(255, 215, 0)", "💼 Work": "rgb(74, 158, 255)", "🌴 Holiday": "rgb(255, 138, 163)", "🚗 Car insurance: get quotes now": "rgb(157, 147, 255)",
      "🔩 Book the MOT": "rgb(255, 140, 74)", "📋 Clean the gutters": "rgb(255, 184, 74)", "Bins out": "rgb(74, 208, 224)", "Vet": "rgb(66, 214, 146)", "Knitting club": "rgb(66, 214, 146)" };
    const barColours = page => page.evaluate(titles => {
      const out = {};
      for (const el of document.querySelectorAll("span")) {
        if (el.children.length || !titles.includes(el.textContent)) continue;
        out[el.textContent] = getComputedStyle(el.parentElement.parentElement.firstElementChild).backgroundColor;
      }
      return out;
    }, Object.keys(want));
    for (const who of ["owner", "partner"]) {
      const home = who === "owner" ? { linked: true, status: "ok", email: "me@example.com", calendars, events, events_at: new Date().toISOString() }
        : { viewer: true, linked: true, status: "ok", calendars: calendars.filter(c => c.on), events, events_at: new Date().toISOString() };
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      const errs = [];
      page.on("pageerror", e => errs.push(String(e.message).slice(0, 150)));
      await page.addInitScript(([d, h, ev]) => {
        window.__seed = d;
        window.__rpc = { cal_home: h, mail_home: { linked: true, status: "ok", synced_at: new Date().toISOString(), needs: 0, waiting: 0, total: 0 } };
        window.__fn = { events: { linked: true, status: "ok", events: ev }, push: { linked: true, status: "ok", added: 0, changed: 0, deleted: 0, same: 0 } };
        try { localStorage.setItem("vaulted_seen_version", "9.99.99"); localStorage.setItem("vaulted_cal_tab", "cal"); } catch (e) {}
      }, [{ ...seed([OCT, NOV], []), profiles: [{ id: OWNER, role: who }] }, home, events]);
      await page.goto("http://localhost:" + port + "/");
      await waitFor(page, () => document.body.innerText.includes("Calendar"));
      await page.getByText("Calendar", { exact: true }).first().click();
      ok(await waitFor(page, () => document.body.innerText.includes("Knitting club")), who + ": the Calendar page lists the next 2 weeks");
      const got = await barColours(page);
      const wrong = Object.keys(want).filter(t => got[t] !== want[t]).map(t => [t, got[t], want[t]]);
      ok(wrong.length === 0, who + ": each kind has its colour; his other calendars keep the calendar's colour, even an event with its own", wrong);
      const key = await page.evaluate(() => { const k = document.querySelector('[aria-label="Colour key"]'); return k ? k.innerText.split("\n").filter(Boolean) : null; });
      ok(JSON.stringify(key) === JSON.stringify(["Payday", "Work", "Holiday", "Renewals", "Car", "To-do", "Reminders", "BFG & Baby"]), who + ": the key lists what's there, in order", key);
      ok(errs.length === 0, who + ": no errors", errs);
      if (who === "owner") await page.screenshot({ path: "/tmp/apptest/cal-colours.png", fullPage: true });
      await page.close();
    }
  }

  console.log("L. Post's new look (v1.48.0): tabs, conversations, swipe, Not needed, the reading sheet, Done, search");
  {
    const now = Date.now(), ago = m => new Date(now - m * 60000).toISOString();
    const mail = (id, o) => ({ gmail_id: id, user_id: OWNER, thread_id: id, from_name: "Someone", from_addr: "someone@example.com", subject: "Hello", snippet: "Hi there", received_at: ago(10),
      labels: ["INBOX"], attachments: [], handled: null, handled_note: null, needs: false, why: null, tag: "info", due: null, cleared_at: null, triaged_at: ago(5), not_needed: false, ...o });
    const rows = [
      mail("k1", { thread_id: "tk", from_name: "Kia Finance", from_addr: "noreply@kia.example", subject: "Settlement Letter", needs: true, why: "Check the settlement figure", tag: "bill", due: "2026-12-30", received_at: ago(120) }),
      mail("k2", { thread_id: "tk", from_name: "Kia Finance", from_addr: "noreply@kia.example", subject: "Settlement Letter", why: "Letter coming", received_at: ago(180) }),
      mail("l1", { thread_id: "tl", from_name: "LR Painting", from_addr: "lr@painting.example", subject: "Re: Contact form", needs: true, why: "Reply with your address", tag: "reply", received_at: ago(1500) }),
      mail("r1", { thread_id: "tr", from_name: "Royal Mail", from_addr: "no-reply@royalmail.example", subject: "Your parcel has been delivered", tag: "delivery", why: "Delivered today", received_at: ago(30) }),
      mail("t1", { thread_id: "tt", from_name: "Tesco Mobile", from_addr: "offers@tesco.example", subject: "A quicker way to replace your SIM", tag: "promo", why: "Advert", labels: ["CATEGORY_PROMOTIONS"], received_at: ago(60 * 24 * 5) }),
      mail("j1", { thread_id: "tj", from_name: "JLI rota", from_addr: "rota@jlitrading.example", subject: "Your Shift Schedule - Week 52", tag: "work", handled: "rota", handled_note: "Week 52's shifts are in your calendar", received_at: ago(70) }),
      mail("g1", { thread_id: "tg", from_name: "Google", from_addr: "no-reply@accounts.google.example", subject: "Security alert", needs: true, why: "New sign-in on Linux", tag: "account", received_at: ago(60 * 30), cleared_at: ago(60 * 24), not_needed: true }),
    ];
    const done = [{ id: "d1", user_id: OWNER, ref: "shifts:52", kind: "shifts", title: "Week 52's shifts are in your calendar", detail: "From the rota email", undo: null, at: ago(65), undone_at: null }];
    const thread = { linked: true, status: "ok", thread: "tk", subject: "Settlement Letter", more: 0, messages: [
      { id: "k2", from: "Kia Finance", addr: "noreply@kia.example", fromMe: false, at: ago(180), text: "Your settlement letter is on its way.", quoted: null, attachments: [], links: [] },
      { id: "k0", from: "Glyn Davies", addr: "me@example.com", fromMe: true, at: ago(150), text: "Thanks, what's the figure?", quoted: null, attachments: [], links: [] },
      { id: "k1", from: "Kia Finance", addr: "noreply@kia.example", fromMe: false, at: ago(120), text: "Your settlement figure is £9,876.54. See https://kia.example/settle for details.",
        quoted: "On Tue, Glyn wrote:\n> Thanks, what's the figure?", attachments: [{ name: "Settlement.pdf", size: 1000 }], links: [{ text: "View your statement", url: "https://kia.example/statement", host: "kia.example" }] },
    ] };
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true });
    const errs = [];
    page.on("pageerror", e => errs.push(String(e.message).slice(0, 150)));
    await page.addInitScript(([d, th, seenAt]) => {
      window.__seed = d;
      window.__asked = [];
      window.__rpc = { mail_home: { linked: true, status: "ok", synced_at: new Date().toISOString(), needs: 2, waiting: 0, total: 7 } };
      window.__fn = { thread: b => { window.__asked.push(b.thread); return b.thread === "tk" ? th : { linked: true, status: "ok", gone: true }; }, check: { linked: true, status: "ok", added: 0 } };
      try { localStorage.setItem("vaulted_seen_version", "9.99.99"); localStorage.setItem("vaulted_mail_seen", String(seenAt)); } catch (e) {}
    }, [{ ...seed([OCT, NOV], []), mail_items: rows, auto_done: done }, thread, now - 45 * 60000]);
    await page.goto("http://localhost:" + port + "/");
    await waitFor(page, () => document.body.innerText.includes("Post"));
    await page.getByText("Post", { exact: true }).first().click();
    ok(await waitFor(page, () => document.body.innerText.includes("Kia Finance")), "Post opens");
    const tabSel = () => page.evaluate(() => { const t = document.querySelector('[role="tab"][aria-selected="true"]'); return t ? t.innerText.replace(/\s+/g, " ").trim() : null; });
    const text = () => page.evaluate(() => document.body.innerText);
    const mailRow = async id => (await dbOf(page)).mail_items.find(x => x.gmail_id === id);
    ok((await tabSel()) === "Needs you 2", "opens on Needs you, with its count", await tabSel());
    let t = await text();
    ok(/2 need you/i.test(t) && t.indexOf("Kia Finance") < t.indexOf("LR Painting"), "the two flagged conversations, the one with a date first");
    ok(/Kia Finance\s*· 2/.test(t), "Kia's two emails are one conversation");
    ok(!t.includes("Royal Mail") && !t.includes("Security alert"), "nothing else is in Needs you");
    await page.screenshot({ path: "/tmp/apptest/post-needs.png" });
    // the reading sheet
    await page.getByText("Kia Finance").first().click();
    ok(await waitFor(page, () => document.body.innerText.includes("Your settlement figure is £9,876.54")), "the sheet shows the conversation from Gmail");
    ok(JSON.stringify(await page.evaluate(() => window.__asked)) === JSON.stringify(["tk"]), "it asked for that conversation");
    t = await text();
    ok(t.includes("Check the settlement figure") && t.includes("Open in Gmail") && t.includes("Not needed"), "Claude's summary and the buttons");
    ok(/\bYou\b/.test(t) && t.includes("Kia Finance · 3 emails"), "his reply shows as You, and the count includes it");
    ok(t.includes("Settlement.pdf"), "the attachment's named");
    ok(!t.includes("> Thanks, what's the figure?"), "quoted text is folded");
    await page.getByRole("button", { name: "Show quoted text" }).click();
    ok((await text()).includes("> Thanks, what's the figure?"), "and shows when asked");
    const links = await page.evaluate(() => [...document.querySelectorAll('[role="dialog"] a')].map(a => [a.innerText.replace(/\s+/g, " ").trim(), a.getAttribute("href"), a.getAttribute("target")]));
    ok(links.some(l => l[1] === "https://kia.example/settle" && l[2] === "_blank"), "a web address in the text is a link", links);
    ok(links.some(l => l[0] === "View your statement kia.example" && l[1] === "https://kia.example/statement"), "the email's links, with where they go", links);
    await page.screenshot({ path: "/tmp/apptest/post-sheet.png" });
    // Not needed, then Undo
    await page.getByRole("button", { name: "Not needed" }).click();
    ok(await waitFor(page, () => (window.__db.mail_items.find(x => x.gmail_id === "k1") || {}).not_needed === true), "Not needed clears it and marks it");
    const k1 = await mailRow("k1"), k2 = await mailRow("k2");
    ok(!!k1.cleared_at && !k2.cleared_at && !k2.not_needed, "only the flagged email in the conversation", [k1, k2]);
    ok(await waitFor(page, () => document.body.innerText.includes("Not needed: Kia Finance")), "with an Undo toast");
    await page.getByRole("button", { name: "Undo" }).first().click();
    ok(await waitFor(page, () => { const r = window.__db.mail_items.find(x => x.gmail_id === "k1"); return r && !r.cleared_at && !r.not_needed; }), "Undo brings it back");
    // swipe LR Painting left
    await waitFor(page, () => document.body.innerText.includes("LR Painting"));
    await page.evaluate(async () => {
      const el = [...document.querySelectorAll("button")].find(b => b.innerText.includes("LR Painting"));
      const r = el.getBoundingClientRect(), y = r.top + r.height / 2;
      const fire = (type, x) => {
        const touch = new Touch({ identifier: 7, target: el, clientX: x, clientY: y });
        el.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true, touches: type === "touchend" ? [] : [touch], targetTouches: type === "touchend" ? [] : [touch], changedTouches: [touch] }));
      };
      fire("touchstart", 330);
      for (const x of [315, 290, 250, 200, 160, 140]) { fire("touchmove", x); await new Promise(res => setTimeout(res, 20)); }
      fire("touchend", 140);
    });
    ok(await waitFor(page, () => !!(window.__db.mail_items.find(x => x.gmail_id === "l1") || {}).cleared_at), "swiping left clears it");
    ok(await waitFor(page, () => { const t = document.querySelector('[role="tab"][aria-selected="true"]'); return t && t.innerText.replace(/\s+/g, " ").trim() === "Needs you 1"; }), "and the count goes down", await tabSel());
    // All post
    await page.getByRole("tab", { name: "All post" }).click();
    ok(await waitFor(page, () => document.body.innerText.includes("Royal Mail")), "All post lists everything");
    t = await text();
    ok(/\bToday\b/i.test(t) && /\bYesterday\b/i.test(t), "by day");
    ok((await page.evaluate(() => document.querySelectorAll('[aria-label="New"]').length)) === 1, "the one email since he last looked has a blue dot");
    ok(t.includes("Week 52's shifts are in your calendar"), "what Vaulted did shows on the email");
    await page.getByLabel("Search your post").fill("royal");
    t = await text();
    ok(t.includes("Royal Mail") && !t.includes("Tesco Mobile") && !t.includes("JLI rota"), "search finds it");
    await page.getByRole("button", { name: "Clear the search" }).click();
    await page.getByRole("button", { name: "Adverts" }).click();
    t = await text();
    ok(t.includes("Tesco Mobile") && !t.includes("Royal Mail"), "Adverts shows just adverts");
    await page.getByRole("button", { name: "Work" }).click();
    t = await text();
    ok(t.includes("JLI rota") && !t.includes("Tesco Mobile"), "Work shows the rota");
    await page.getByRole("button", { name: "All", exact: true }).click();
    await page.screenshot({ path: "/tmp/apptest/post-all.png" });
    // Done
    await page.getByRole("tab", { name: "Done" }).click();
    ok(await waitFor(page, () => /you cleared/i.test(document.body.innerText)), "Done opens");
    t = await text();
    ok(t.includes("Week 52's shifts are in your calendar") && /done for you/i.test(t), "Done for you");
    ok(/LR Painting[\s\S]*Cleared ·/.test(t) && /Google[\s\S]*Not needed ·/.test(t), "You cleared, with which were not needed");
    await page.screenshot({ path: "/tmp/apptest/post-done.png" });
    await page.evaluate(() => { const row = [...document.querySelectorAll("div")].find(d => d.children.length === 2 && d.innerText.includes("LR Painting") && d.innerText.includes("Bring back")); [...row.querySelectorAll("button")].find(b => b.innerText === "Bring back").click(); });
    ok(await waitFor(page, () => !(window.__db.mail_items.find(x => x.gmail_id === "l1") || {}).cleared_at), "Bring back un-clears it");
    // leaving Post keeps when he last looked
    await page.getByRole("button", { name: "Home" }).first().click();
    const seenNow = await page.evaluate(() => Number(localStorage.getItem("vaulted_mail_seen")));
    ok(seenNow > now - 60000, "leaving Post saves when he last looked", seenNow);
    ok(errs.length === 0, "no errors", errs);
    await page.close();
  }

  console.log("M. Post: nothing needs him → All post; an older inbox function → just the email (v1.48.0)");
  {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    const errs = [];
    page.on("pageerror", e => errs.push(String(e.message).slice(0, 150)));
    const row = { gmail_id: "a1", user_id: OWNER, thread_id: "ta", from_name: "Fuel Finder", from_addr: "ff@example.com", subject: "Access restored", snippet: "It works again", received_at: new Date(Date.now() - 3600e3).toISOString(),
      labels: ["INBOX"], attachments: [], handled: null, handled_note: null, needs: false, why: "Fuel Finder works again", tag: "info", due: null, cleared_at: null, triaged_at: new Date().toISOString(), not_needed: false };
    await page.addInitScript(([d]) => {
      window.__seed = d;
      window.__rpc = { mail_home: { linked: true, status: "ok", synced_at: new Date().toISOString(), needs: 0, waiting: 0, total: 1 } };
      window.__fn = { thread: { error: "action" }, read: { linked: true, status: "ok", from: "Fuel Finder", addr: "ff@example.com", at: new Date().toISOString(), text: "Plain old read of the email", attachments: [] } };
      try { localStorage.setItem("vaulted_seen_version", "9.99.99"); } catch (e) {}
    }, [{ ...seed([OCT, NOV], []), mail_items: [row] }]);
    await page.goto("http://localhost:" + port + "/");
    await waitFor(page, () => document.body.innerText.includes("Post"));
    await page.getByText("Post", { exact: true }).first().click();
    ok(await waitFor(page, () => document.body.innerText.includes("Fuel Finder")), "Post opens");
    const sel = await page.evaluate(() => { const t = document.querySelector('[role="tab"][aria-selected="true"]'); return t ? t.innerText.trim() : null; });
    ok(sel === "All post", "on All post", sel);
    await page.getByText("Fuel Finder").first().click();
    ok(await waitFor(page, () => document.body.innerText.includes("Plain old read of the email")), "the sheet falls back to the one email");
    ok((await page.evaluate(() => document.body.innerText)).includes("Fuel Finder works again"), "Claude's line on top, in ice blue");
    ok(errs.length === 0, "no errors", errs);
    await page.close();
  }

  console.log("N. Claude reads new emails on Sonnet 5.5, with what he said wasn't needed (v1.48.0)");
  {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    const errs = [];
    page.on("pageerror", e => errs.push(String(e.message).slice(0, 150)));
    let asked = null;
    await page.route("**/api/claude**", route => {
      asked = route.request().postDataJSON();
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ content: [{ type: "text", text: JSON.stringify({ emails: [
        { n: 1, needs: false, why: "Weekly digest", tag: "info", due: null, bill: null }, { n: 2, needs: false, why: "New sign-in", tag: "account", due: null, bill: null }] }) }], usage: { input_tokens: 10, output_tokens: 10 } }) });
    });
    const base = { user_id: OWNER, labels: ["INBOX"], attachments: [], handled: null, handled_note: null, due: null, snippet: "", excerpt: "x" };
    const rows = [
      { ...base, gmail_id: "n1", thread_id: "n1", from_name: "Basecamp", from_addr: "notify@basecamp.example", subject: "Weekly digest", received_at: new Date().toISOString(), needs: null, why: null, tag: null, triaged_at: null, cleared_at: null, not_needed: false },
      { ...base, gmail_id: "g1", thread_id: "g1", from_name: "Google", from_addr: "no-reply@accounts.google.example", subject: "Security alert", received_at: new Date(Date.now() - 86400e3).toISOString(), needs: true, why: "New sign-in on Linux", tag: "account", triaged_at: new Date().toISOString(), cleared_at: new Date().toISOString(), not_needed: true },
    ];
    await page.addInitScript(([d]) => {
      window.__seed = d;
      window.__rpc = { mail_home: { linked: true, status: "ok", synced_at: new Date().toISOString(), needs: 0, waiting: 1, total: 2 } };
      try { localStorage.setItem("vaulted_seen_version", "9.99.99"); } catch (e) {}
    }, [{ ...seed([OCT, NOV], []), mail_items: rows }]);
    await page.goto("http://localhost:" + port + "/");
    ok(await waitFor(page, () => (window.__db.mail_items.find(x => x.gmail_id === "n1") || {}).triaged_at), "the new email was read");
    ok(asked && asked.model === "claude-sonnet-5-5" && asked.thinking && asked.thinking.type === "between_tools", "on Sonnet 5.5, its lowest setting", asked && { model: asked.model, thinking: asked.thinking });
    const prompt = asked ? asked.messages[0].content : "";
    ok(prompt.includes("Glyn said these recent emails didn't need him") && prompt.includes("- Google <no-reply@accounts.google.example>: Security alert (New sign-in on Linux)"), "what he said wasn't needed is in the prompt", prompt.slice(-600));
    const n1 = (await dbOf(page)).mail_items.find(x => x.gmail_id === "n1");
    ok(n1.triage_model === "claude-sonnet-5-5" && n1.why === "Weekly digest" && n1.needs === false, "saved with the model", n1);
    ok(errs.length === 0, "no errors", errs);
    await page.close();
  }

  console.log("O. Diag: Connections at the top, Diagnostics at the bottom (v1.48.0)");
  for (const who of ["owner", "partner"]) {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    const errs = [];
    page.on("pageerror", e => errs.push(String(e.message).slice(0, 150)));
    await page.addInitScript(([d]) => {
      window.__seed = d;
      window.__rpc = { mail_home: { linked: true, status: "reauth", synced_at: new Date().toISOString(), needs: 0, waiting: 0, total: 0 },
        cal_home: { linked: true, status: "ok", events: [], events_at: new Date(Date.now() - 600000).toISOString() }, spotify_home: { linked: false } };
      try { localStorage.setItem("vaulted_seen_version", "9.99.99"); } catch (e) {}
    }, [{ ...seed([OCT, NOV], []), profiles: [{ id: OWNER, role: who }] }]);
    await page.goto("http://localhost:" + port + "/");
    await waitFor(page, () => !!document.querySelector('[aria-label="Settings and Diag"]'));
    await page.click('[aria-label="Settings and Diag"]');
    ok(await waitFor(page, () => /connections/i.test(document.body.innerText)), who + ": Diag opens");
    const t = await page.evaluate(() => document.body.innerText);
    const order = ["CONNECTIONS", "APP", "ACCOUNT & TWO-STEP", "BACKUP", "DIAGNOSTICS"].map(x => t.toUpperCase().indexOf(x));
    ok(order.every((x, i) => x >= 0 && (i === 0 || x > order[i - 1])), who + ": Connections, App, Account & two-step, Backups … Diagnostics", order);
    ok(t.includes("Monzo") && t.includes("Energy") && t.includes("Spotify"), who + ": Monzo, Energy and Spotify");
    if (who === "owner") {
      ok(t.includes("Gmail") && t.includes("Google needs you to connect again") && t.includes("Google Calendar") && /Updated 10 min ago/.test(t), "owner: Gmail needs him, Calendar's fine", t.slice(0, 400));
      const dots = await page.evaluate(() => [...document.querySelectorAll('[aria-label="Needs you"],[aria-label="OK"],[aria-label="Not connected"]')].map(d => d.getAttribute("aria-label")));
      ok(dots.includes("Needs you") && dots.includes("OK"), "owner: a dot for each", dots);
      await page.getByRole("button", { name: /Gmail/ }).click();
      ok(await waitFor(page, () => /Disconnect|Connect|two-step/i.test(document.body.innerText.split("Gmail")[1] || "")), "owner: tapping Gmail opens its settings");
      await page.screenshot({ path: "/tmp/apptest/diag-owner.png", fullPage: true });
    } else ok(!t.includes("Gmail") && !t.includes("Google Calendar"), "partner: not Glyn's Gmail or Calendar");
    ok(errs.length === 0, who + ": no errors", errs);
    await page.close();
  }

  console.log("P. Timesheets from email (v1.49.0): read, added and marked done; one Claude can't read waits with why");
  {
    const d = new Date(), dd = String(d.getDate()).padStart(2, "0"), mm = String(d.getMonth() + 1).padStart(2, "0");
    const days = [{ date: dd + "/" + mm, day: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getDay()], hours: "9h 15m", holiday: "" }];
    const tsRow = id => ({ id, user_id: OWNER, gmail_id: "g-" + id, subject: "Your Timesheet Summary - 2026-12-14 to 2026-12-20",
      received_at: new Date().toISOString(), body: "Date | Day | In | Out | Hours | Holiday", status: "new", note: null });
    const { page, errs } = await open(browser, { ...seed([OCT, NOV], []), timesheet_emails: [tsRow("t1")] }, days);
    ok(await waitFor(page, () => (window.__db.timesheet_emails || []).some(x => x.id === "t1" && x.status === "done"), null, 20000), "the email was read and marked done");
    const db = await dbOf(page);
    const acc = (db.timesheet_accumulator || [])[0];
    const got = acc && acc.data && (acc.data.days || []).find(x => x.date === days[0].date);
    ok(!!got && near(got.hrs, 9.25), "its day is in the saved hours", acc && acc.data);
    ok(db.auto_done.some(x => /^lock:timesheet:t1:\d+$/.test(x.ref)), "a lock was taken first");
    ok(errs.length === 0, "no errors", errs);
    await page.close();
  }
  {
    const tsRow = { id: "t2", user_id: OWNER, gmail_id: "g-t2", subject: "Your Timesheet Summary - 2026-12-14 to 2026-12-20",
      received_at: new Date().toISOString(), body: "Something else", status: "new", note: null };
    const { page, errs } = await open(browser, { ...seed([OCT, NOV], []), timesheet_emails: [tsRow] }, "Sorry, I can't see a timesheet in that.");
    ok(await waitFor(page, () => (window.__db.timesheet_emails || []).some(x => x.id === "t2" && x.status === "error"), null, 20000), "an unreadable one is marked error");
    const db = await dbOf(page);
    const row = (db.timesheet_emails || []).find(x => x.id === "t2");
    ok(row && /No days found/.test(row.note || ""), "with why", row && row.note);
    ok(!db.auto_done.some(x => /^lock:timesheet:t2:/.test(x.ref)), "its lock was let go");
    ok(errs.length === 0, "no errors", errs);
    await page.close();
  }

  await browser.close();
  console.log("\n" + pass + " passed, " + fail + " failed");
  process.exit(fail ? 1 : 0);
})();
