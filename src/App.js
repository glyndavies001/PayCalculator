import React, { useState, useMemo, useRef, useCallback, useEffect } from "react";
import { LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, BarChart, Bar } from "recharts";
import { createClient } from "@supabase/supabase-js";

// Labels, captions and hints. No grey text anywhere in Vaulted: this is the one colour for it.
const SUBTEXT = "#a8e0ff";   // ice blue

// Module-level error catcher -- only fires if React fails to mount.
// Once App renders, the ErrorBoundary takes over.
(function setupGlobalErrorHandler() {
  const showError = (title, details) => {
    const root = document.getElementById("root");
    if (root && root.children.length === 0) {
      root.innerHTML = `<div style="background:#0d0f14;color:#ff6b8a;padding:20px;font-family:monospace;min-height:100vh;font-size:13px;line-height:1.6;white-space:pre-wrap;word-break:break-all;">
        <div style="font-size:32px;margin-bottom:16px;">💥</div>
        <div style="color:#fff;font-size:18px;margin-bottom:12px;">${title}</div>
        <div style="background:#1a0a0a;padding:14px;border-radius:8px;border:1px solid #5a1a2a;">${details}</div>
      </div>`;
    }
  };
  window.addEventListener("error", (e) =>
    showError("Vaulted failed to load",
      `<strong>Error:</strong> ${e.message || "Unknown"}<br>
       <strong>Source:</strong> ${e.filename || "Unknown"}<br>
       <strong>Line:</strong> ${e.lineno || "?"}:${e.colno || "?"}<br><br>
       <strong>Stack:</strong><br>${(e.error && e.error.stack) || "No stack trace"}`
    )
  );
  window.addEventListener("unhandledrejection", (e) =>
    showError("Vaulted promise rejected",
      `${e.reason && e.reason.message ? e.reason.message : String(e.reason)}<br><br>
       ${e.reason && e.reason.stack ? e.reason.stack : ""}`
    )
  );
})();

// API calls routed through Vercel serverless proxy
const API_PROXY = "/api/claude";
// Claude models. Payslips and timesheets: Sonnet 5.5 as a straight read (between_tools is its
// lowest thinking setting, so no thinking without tools). Policy documents: Opus 5.5, which always
// thinks first (slower, more careful). /api/claude falls back to Sonnet 4.6 if a model turns a
// request down for something only it checks.
const AI_READ = { model: "claude-sonnet-5-5", thinking: { type: "between_tools" } };
const AI_POLICY = { model: "claude-opus-5-5", output_config: { effort: "medium" } };
const AI_MODEL_NAMES = { "claude-sonnet-5-5": "Sonnet 5.5", "claude-opus-5-5": "Opus 5.5", "claude-sonnet-4-6": "Sonnet 4.6" };
const AI_BILLING_URL = "https://platform.claude.com/settings/billing";

// Supabase client -- real connection
const SUPABASE_URL = "https://yfbarahnwcrwewtpithb.supabase.co";
const SUPABASE_KEY = "sb_publishable_ItUAbr04KIijWuO-JWgDNg_J5YCwaqK";
const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

// Headers for /api/claude calls -- include the Supabase login token so the proxy
// can reject anyone who isn't signed in.
async function authHeaders() {
  const h = { "Content-Type": "application/json" };
  try {
    const { data: { session } } = await supabase.auth.getSession();
    if (session && session.access_token) h.Authorization = "Bearer " + session.access_token;
  } catch (e) {}
  return h;
}

// One request to Claude through /api/claude. source says what it's for (payslip, timesheet, policy,
// check) so its cost is logged against it. Returns { data, model } (model = the one that answered),
// or throws a readable error.
async function askClaude(body, source) {
  const resp = await fetch(API_PROXY, {
    method: "POST",
    headers: { ...(await authHeaders()), "x-vaulted-source": source },
    body: JSON.stringify(body),
  });
  let data = null;
  try { data = await resp.json(); } catch (e) {}
  try { window.dispatchEvent(new Event("vaulted-ai-used")); } catch (e) {}
  const err = data && data.error;
  const msg = err ? String(err.message || (typeof err === "string" ? err : JSON.stringify(err))) : "";
  if (/credit balance/i.test(msg)) throw new Error("Claude credit has run out. Top it up on the Anthropic Billing page (Diag → Claude credit), then try again.");
  if (!resp.ok || !data || err) throw new Error("API " + resp.status + (msg ? ": " + msg.slice(0, 160) : ""));
  if (data.stop_reason === "max_tokens") throw new Error("Claude's answer was cut short");
  return { data, model: resp.headers.get("x-vaulted-model") || body.model };
}
// The text of Claude's answer: its text blocks (thinking blocks come first and have no text).
const aiText = data => (data && Array.isArray(data.content) ? data.content : [])
  .filter(b => b && b.type === "text").map(b => b.text || "").join("").replace(/```json|```/g, "").trim();
// The JSON object (or array) in Claude's answer, even with a few words around it.
function aiJson(text, kind) {
  const m = kind === "array" ? text.match(/\[[\s\S]*\]/) : text.match(/\{[\s\S]*\}/);
  return JSON.parse(m ? m[0] : text);
}

// Contracted hours for the pay period ENDING on the 28th of the given month
// (month is 1-12). Same working-day count and contract rate as the live figure.
function monthHoursFor(year, month) {
  const periodEnd = new Date(year, month - 1, 28);
  const periodStart = new Date(year, month - 2, 29);
  let workDays = 0;
  for (let d = new Date(periodStart); d <= periodEnd; d.setDate(d.getDate() + 1)) {
    const dow = d.getDay();
    if (dow !== 0 && dow !== 6) workDays++;
  }
  const months = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
  const payMonthStr = months[periodEnd.getMonth()] + " " + periodEnd.getFullYear();
  const rate = (typeof getRateFor === "function") ? getRateFor(payMonthStr) : { stdDayHrs: 8.25 };
  return Math.round(workDays * rate.stdDayHrs * 100) / 100;
}

// Standard hours for the current pay period (29th -> 28th).
function getCurrentMonthHours() {
  const [y, m] = getCurrentPayPeriodKey().split("-").map(Number);
  return monthHoursFor(y, m);
}

// Returns a key identifying the current pay period (29th -> 28th),
// e.g. "2026-06" for the period that ends 28 Jun 2026. Used to detect when a
// new pay period has begun so the Pay Calculator can reset.
function payPeriodKeyForDate(date) {
  const d = new Date(date);
  const periodEnd = d.getDate() >= 29
    ? new Date(d.getFullYear(), d.getMonth() + 1, 28)
    : new Date(d.getFullYear(), d.getMonth(), 28);
  return periodEnd.getFullYear() + "-" + String(periodEnd.getMonth() + 1).padStart(2, "0");
}
function getCurrentPayPeriodKey() {
  return payPeriodKeyForDate(new Date());
}

// The bonus no longer follows a pattern, so each pay period assumes a slightly low £200 until that
// period's own payslip is in, which then gives the real figure (v1.33.0).
const BONUS_ASSUMED = 200;
const BONUS_RULE = 2;   // calc inputs saved before v1.33.0 carried the last payslip's bonus

// When a saved set of Pay Calculator inputs belongs to a previous pay period,
// reset the variable fields (OT, weekend OT, holiday) to 0, recompute the standard
// hours and go back to the assumed bonus. Returns the original object unchanged if
// it is already current.
function applyPeriodRollover(saved) {
  if (!saved) return saved;
  const currentKey = getCurrentPayPeriodKey();
  if (saved.period === currentKey) return saved.bonusRule === BONUS_RULE ? saved : { ...saved, bonus: BONUS_ASSUMED, bonusRule: BONUS_RULE };
  return {
    ...saved,
    stdHrs: getCurrentMonthHours(),
    otHrs: 0,
    weekendOtHrs: 0,
    holidayHrs: 0,
    bonus: BONUS_ASSUMED,
    bonusRule: BONUS_RULE,
    period: currentKey,
  };
}

// Historical pay rates -- used for retroactive calculations
// Each entry: { from: "YYYY-MM" (inclusive), baseRate, otRate, weekendOtRate, stdDayHrs, stdMonthlyHrs }
const PAY_HISTORY = [
  // Contract until April 2026: £14/hr base, 8-hour days
  { from: "2022-04", baseRate: 14.00, otRate: 17.50, weekendOtRate: 21.00, stdDayHrs: 8.00, stdMonthlyHrs: 160 },
  // From May 2026 (paid end of May): £14.50/hr base, 8.25-hour days
  { from: "2026-05", baseRate: 14.50, otRate: 18.125, weekendOtRate: 21.75, stdDayHrs: 8.25, stdMonthlyHrs: 165 },
];

// Returns the rate config that applies to a given payslip month
function getRateFor(monthStr) {
  // monthStr like "Apr 2026"
  const [mo, yr] = monthStr.split(" ");
  const months = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
  const ymKey = yr + "-" + String(months.indexOf(mo)+1).padStart(2,"0");
  let best = PAY_HISTORY[0];
  for (const r of PAY_HISTORY) if (ymKey >= r.from) best = r;
  return best;
}

const PAY = {
  baseRate: 14.50, otRate: 18.125, weekendOtRate: 21.75,
  taxFreeMonthly: 1047.50, niPrimaryThreshold: 1048, niUpperThreshold: 4189,
  nestRate: 0.04, taxCode: "C1257L", niCategory: "A",   // NEST: 4% comes off pay, NEST claims the other 1% as tax relief
  bonusTiers: [
    { label: "Tier 1", range: "<80%",      bonus: 0,   allowance: 0.00 },
    { label: "Tier 2", range: "80-84.99%", bonus: 80,  allowance: 0.20 },
    { label: "Tier 3", range: "85-89.99%", bonus: 120, allowance: 0.40 },
    { label: "Tier 4", range: "90-94.99%", bonus: 160, allowance: 0.60 },
    { label: "Tier 5", range: "95-99.99%", bonus: 200, allowance: 0.80 },
    { label: "Tier 6", range: "100%+",     bonus: 240, allowance: 1.00 },
  ],
};

// Plan 2 student loan: yearly threshold from each tax year (6 April) — [first tax year, £/year].
const SL_PLAN2 = [[2026, 29385], [2025, 28470], [2021, 27295]];
// Monthly threshold for a pay date (payroll takes 9% above it, rounded down to whole pounds).
function slThresholdFor(date) {
  const d = date ? new Date(date) : new Date();
  const ty = d.getMonth() > 3 || (d.getMonth() === 3 && d.getDate() >= 6) ? d.getFullYear() : d.getFullYear() - 1;
  const row = SL_PLAN2.find(([y]) => ty >= y) || SL_PLAN2[SL_PLAN2.length - 1];
  return Math.round(row[1] / 12 * 100) / 100;
}
// Pay date for a pay-period key like "2026-09" (paid at the end of the period, around the 28th).
const payDateForKey = key => { const [y, m] = key.split("-").map(Number); return new Date(y, m - 1, 28); };

function getAllowanceForBonus(bonus) {
  // Find the matching tier by bonus amount; default to 0 if not found
  const tier = PAY.bonusTiers.slice().reverse().find(t => bonus >= t.bonus && t.bonus > 0);
  return tier ? tier.allowance : 0;
}

// Performance allowance (v1.33.0). Each payslip's Messages say next month's extra hourly allowance
// ("Your additional hourly allowance for December will be £0.80."), saved as nextAllowance; the
// bonus no longer decides it. readAllowance tidies what the payslip reader returns: null if absent.
function readAllowance(v) {
  if (v == null || v === "") return null;
  const n = parseFloat(String(v).replace(/[^0-9.]/g, ""));
  return Number.isFinite(n) && n >= 0 && n <= 5 ? Math.round(n * 100) / 100 : null;
}
const saidAllowance = slip => slip && slip.nextAllowance != null && Number.isFinite(Number(slip.nextAllowance)) ? Number(slip.nextAllowance) : null;
// What a payslip actually paid per hour: its Hourly Allowance lines over the hours paid at base rate
// (regular and holiday), to the nearest 5p as the lines can be a few pence out. Null when the
// payslip doesn't break it down (payslips before May 2026).
function paidAllowanceRate(slip) {
  if (!slip || !slip.month) return null;
  const hrs = ((Number(slip.regularPay) || 0) + (Number(slip.holidayPay) || 0)) / getRateFor(slip.month).baseRate;
  const paid = Number(slip.hourlyAllowance) || 0;
  if (!(hrs >= 1) || !(paid > 0)) return null;
  const r = Math.round(paid / hrs * 20) / 20;
  return r <= 5 ? Math.round(r * 100) / 100 : null;
}
// The allowance for the month after a payslip: what its Messages said; if they didn't say, what
// it paid; for payslips from before either was read, the tier its bonus used to set.
function allowanceAfter(slip) {
  if (!slip) return null;
  const said = saidAllowance(slip);
  if (said != null) return said;
  const paid = paidAllowanceRate(slip);
  return paid != null ? paid : getAllowanceForBonus(Number(slip.bonus) || 0);
}
// The allowance a payslip should have paid, for the payslip check: what the payslip before it said.
// When that one didn't say, what this one paid, so the allowance alone is never flagged.
function allowanceDue(slip, prevSlip) {
  const said = saidAllowance(prevSlip);
  if (said != null) return said;
  const paid = paidAllowanceRate(slip);
  return paid != null ? paid : getAllowanceForBonus(Number((prevSlip || slip).bonus) || 0);
}
// "2026-12" -> "Dec 2026": the payslip month for a pay period.
const periodMonthLabel = key => { const [y, m] = String(key).split("-").map(Number); return MONTHS[m - 1] + " " + y; };

function calcPay({ stdHrs, otHrs, weekendOtHrs, holidayHrs, bonus, perfAllowance, _allowanceOverride, _rateOverride, _slThreshold }) {
  const allowance = _allowanceOverride !== undefined
    ? _allowanceOverride
    : perfAllowance !== undefined
      ? (perfAllowance ? getAllowanceForBonus(bonus) || 1.00 : 0)
      : getAllowanceForBonus(bonus);
  // Allow historical rate override for accurate retroactive calcs
  const rates = _rateOverride || { baseRate: PAY.baseRate, otRate: PAY.otRate, weekendOtRate: PAY.weekendOtRate };
  const rate = rates.baseRate + allowance;
  // Holiday hours are paid at the same base+allowance rate as worked hours
  const holHrs = holidayHrs || 0;
  const stdPay = (stdHrs + holHrs) * rate;
  const otPay = otHrs * rates.otRate;
  const wkPay = weekendOtHrs * rates.weekendOtRate;
  const gross = stdPay + otPay + wkPay + bonus;
  const taxable = Math.max(0, gross - PAY.taxFreeMonthly);
  const tax = taxable * 0.20;
  const niLower = Math.max(0, Math.min(gross, PAY.niUpperThreshold) - PAY.niPrimaryThreshold);
  const niUpper = Math.max(0, gross - PAY.niUpperThreshold);
  const ni = niLower * 0.08 + niUpper * 0.02;
  const nest = Math.max(0, gross - 520) * PAY.nestRate;
  const slT = _slThreshold != null ? _slThreshold : slThresholdFor(payDateForKey(getCurrentPayPeriodKey()));
  const sl = Math.floor(Math.max(0, gross - slT) * 0.09);   // payroll rounds down to whole pounds
  const deductions = tax + ni + nest + sl;
  const net = gross - deductions;
  return { stdPay, otPay, wkPay, bonus, gross, tax, ni, nest, sl, deductions, net,
    annualGross: gross*12, annualNet: net*12, annualTax: tax*12, annualNI: ni*12 };
}

// Hollie's pay: flat £2,390.38 gross/month regardless of working days, plus overtime at
// 1.5× £14.71 on top (paid a month in arrears). No bonus. Her NOW Pension is SALARY
// SACRIFICE: it comes off gross BEFORE tax, NI and the student loan. On the flat base it's
// £89.08; overtime is pensionable so it adds 5% of OT pay. Student loan (Plan 2) therefore
// only bites when OT lifts her taxable pay back over the threshold.
const HOLLIE_RATE = 14.71;
const HOLLIE_FLAT_GROSS = 2390.38;
const HOLLIE_BASE_PENSION = 89.08;   // NOW Pension on the flat base
// Sick days come off the same month's pay: a day's pay out (7.5 h × £14.71, the same as her
// salary ÷ 260 working days), Statutory Sick Pay in. Pension moves by 5% of the change, like overtime.
const HOLLIE_DAY_PAY = 110.33;
const HOLLIE_WORK_DAYS = 5;   // days she works in a week (SSP's "qualifying days")
// SSP weekly rate by tax year (from 6 April) — [first tax year, £/week]. Add each April's new rate.
// From April 2026 it's paid from the first day off sick, for whole days only, at the weekly rate ÷
// qualifying days (her 80% of earnings is far above it, so the flat rate applies).
const SSP_WEEKLY = [[2026, 123.25], [2025, 118.75]];
function sspDailyFor(date) {
  const d = date ? new Date(date) : new Date();
  const ty = d.getMonth() > 3 || (d.getMonth() === 3 && d.getDate() >= 6) ? d.getFullYear() : d.getFullYear() - 1;
  const row = SSP_WEEKLY.find(([y]) => ty >= y) || SSP_WEEKLY[SSP_WEEKLY.length - 1];
  return row[1] / HOLLIE_WORK_DAYS;
}
function calcHolliePay(otHrs, sickDays) {
  const stdPay = HOLLIE_FLAT_GROSS;
  const otPay = (Number(otHrs) || 0) * (HOLLIE_RATE * 1.5);
  const sick = Math.max(0, Number(sickDays) || 0);
  const toPence = v => Math.round((v + Number.EPSILON) * 100) / 100;   // half a day: £55.165 → £55.17
  const sspDay = sspDailyFor(payDateForKey(getCurrentPayPeriodKey()));
  const sickOff = toPence(sick * HOLLIE_DAY_PAY);
  const sickPay = Math.ceil(Math.round(Math.floor(sick) * sspDay * 1e6) / 1e4) / 100;   // whole days; SSP rounds up to the penny
  const gross = stdPay + otPay - sickOff + sickPay;
  const pension = Math.max(0, HOLLIE_BASE_PENSION + (otPay - sickOff + sickPay) * 0.05);   // salary sacrifice; pay above or below the base moves it by 5%
  const taxable = gross - pension;                       // pension off the top, before tax/NI/SL
  const tax = Math.max(0, taxable - PAY.taxFreeMonthly) * 0.20;
  const niLower = Math.max(0, Math.min(taxable, PAY.niUpperThreshold) - PAY.niPrimaryThreshold);
  const niUpper = Math.max(0, taxable - PAY.niUpperThreshold);
  const ni = niLower * 0.08 + niUpper * 0.02;
  const sl = Math.floor(Math.max(0, taxable - slThresholdFor(payDateForKey(getCurrentPayPeriodKey()))) * 0.09);
  const deductions = pension + tax + ni + sl;
  const net = gross - deductions;
  return { stdPay, otPay, sick, sickOff, sickPay, sspDay, gross, pension, taxable, tax, ni, sl, deductions, net, annualGross: gross*12, annualNet: net*12 };
}

// Split modes for shared bills: undefined/"even" = 50/50, "pct" = your % of the
// total (partner covers the rest), "fixed" = partner pays a set £, you cover the rest.
const INITIAL_SHARED_BILLS = [
  { id: 1,  name: "Food",               total: 300 },
  { id: 2,  name: "Petrol",             total: 160 },
  { id: 3,  name: "Gaia",               total: 100 },
  { id: 4,  name: "Mortgage",           total: 501.59 },
  { id: 5,  name: "Council Tax",        total: 161 },
  { id: 6,  name: "UW Gas & Electric",  total: 126.31 },
  { id: 7,  name: "Dwr Cymru",          total: 31.5 },
  { id: 8,  name: "Sky (TV+Broadband)", total: 60 },
  { id: 9,  name: "Netflix",            total: 12.99 },
  { id: 10, name: "Disney+",            total: 9.99 },
  { id: 11, name: "Spotify",            total: 17.99 },
  { id: 12, name: "Car 🚗",             total: 416.02, splitMode: "fixed", splitValue: 100 },
  { id: 13, name: "Barclays Hoover",    total: 100.64 },
  { id: 14, name: "Medivet",            total: 17.5 },
  { id: 15, name: "Pet Insurance",      total: 4.97 },
  { id: 16, name: "Head Room",          total: 100 },
  { id: 17, name: "Angie",              total: 7 },
];
const INITIAL_GLYN_BILLS = [
  { id: 101, name: "Barclays Phone", total: 38.08 },
  { id: 102, name: "L&G Insurance",  total: 16.7  },
  { id: 103, name: "Tesco",          total: 15    },
  { id: 104, name: "Julia",          total: 15.5  },
  { id: 105, name: "Google One",     total: 1.59  },
  { id: 106, name: "Lloyds CC",      total: 91.26 },
  { id: 107, name: "Ocean CC",       total: 26.95 },
];

function billShares(b) {
  const total = Number(b.total) || 0;
  // A mode with no value yet (user just tapped "% split") stays 50/50 until set
  const hasVal = b.splitValue !== null && b.splitValue !== undefined && b.splitValue !== "";
  const val = Number(b.splitValue);
  if (b.splitMode === "pct" && hasVal && isFinite(val)) {
    const pct = Math.min(100, Math.max(0, val));
    const glyn = total * (pct / 100);
    return { glyn, hollie: total - glyn };
  }
  if (b.splitMode === "fixed" && hasVal && isFinite(val) && total > 0) {
    const hollie = Math.min(Math.max(0, val), total);
    return { glyn: total - hollie, hollie };
  }
  return { glyn: total / 2, hollie: total / 2 };
}

// localStorage keys -- only truly device-local settings (Supabase has the rest)
const SK = {
  notifPerm:    "vaulted_notif_perm",    // browser notification permission (device-specific)
  tsSecret:     "vaulted_ts_secret",     // device-specific (could differ per device)
  tsLastEmail:  "vaulted_ts_last_email", // device-specific dedup tracking
  pickerTap:    "vaulted_picker_tap",    // ms timestamp of last upload-box tap (survives reload)
  pickerEvent:  "vaulted_picker_event",  // ms timestamp of last change event received
  loadCount:    "vaulted_load_count",    // app load counter (picker-death diagnostics)
  paySeen:      "vaulted_pay_seen",      // the wage payment whose payday card was dismissed
  seenVersion:  "vaulted_seen_version",  // the version whose What's new this phone has seen
  potNote:      "vaulted_pot_note",      // Budget: the standing order reminder until Done (v1.37.0)
  aiNotice:     "vaulted_ai_notice",     // the Claude credit reminder hidden on this phone, and until when
  energyTab:    "vaulted_energy_tab",    // Energy: the Electricity or Gas tab last used on this phone
  moveTab:      "vaulted_move_tab",      // Move: the Plan or Application tab last used on this phone
  energyRates:  "vaulted_energy_rates",  // Home's Energy tile: the unit rates from the energy function, for a day
  shortSeen:    "vaulted_short_seen",    // Home: the joint account short alert hidden till payday {id, payday, amount}
  policySeen:   "vaulted_policy_seen",   // Home: policies to sort already dismissed ("id:end_date")
  spotifyTop:   "vaulted_spotify_top",   // Spotify: the last top lists for each period, shown while fresh ones load
  spotifyPeriod:"vaulted_spotify_period",// Spotify: the period last picked (4 weeks, 6 months, year, all time)
  spotifyNotice:"vaulted_spotify_notice",// Home: the "sign in to Spotify again soon" reminder hidden for this sign-in
  carHome:      "vaulted_car_home",      // Car: the last car_home answer, so Home's tile and the page show straight away
  carSeen:      "vaulted_car_seen",      // Home: car alerts hidden on this phone (each comes back when it changes)
  // Below kept for backward compat - falls back to defaults if missing
  collapsed:    "vaulted_cat_collapsed", // which category cards are folded (device-local)
  billSort:     "vaulted_bill_sort",      // how bills are ordered inside a category
  cats:         "vaulted_cats",
  billCats:     "vaulted_billcats",
  glynCats:     "vaulted_gcats",
  glynBillCats: "vaulted_gbillcats",
};

// Supabase DB helpers
// Retry a read once after a short delay when Supabase rejects a freshly-
// refreshed token ("JWT issued at future" -- transient clock skew on app wake).
const missingColumn = (error, col) => {
  const msg = (error && (error.message || error.details)) || "";
  return typeof msg === "string" && msg.includes("'" + col + "'") &&
    /could not find|schema cache|does not exist/i.test(msg);
};

const movePlanMissing = (error) => {
  const msg = (error && (error.message || error.details)) || "";
  return typeof msg === "string" && msg.includes("move_plan") && /could not find|schema cache|does not exist/i.test(msg);
};

// A dropped connection (typically the phone waking up) comes back as "Failed to fetch".
const isNetworkError = (error) => /failed to fetch|networkerror|load failed|network request failed|fetch failed/i.test((error && (error.message || String(error))) || "");

const jwtRetry = async (run) => {
  let res = await run();
  const msg = (res.error && res.error.message) || "";
  if (/issued/i.test(msg) && /future/i.test(msg)) {
    await new Promise(r => setTimeout(r, 1500));
    return run();
  }
  // A dropped connection: try again a few times while the phone gets its signal back (not when
  // it says it's offline: coming back online refreshes everything anyway).
  for (const wait of [1500, 3000, 6000]) {
    if (!isNetworkError(res.error) || (typeof navigator !== "undefined" && navigator.onLine === false)) break;
    await new Promise(r => setTimeout(r, wait));
    res = await run();
  }
  return res;
};

const db = {
  async getPayslips(userId) {
    const { data, error } = await jwtRetry(() => supabase.from("payslips").select("*").eq("user_id", userId).order("date", { ascending: false }));
    reportDbError("getPayslips", error);
    if (error) return null; // null = fetch failed; [] = genuinely empty
    return (data || []).map(r => ({ month: r.month, date: r.date, gross: r.gross, net: r.net, tax: r.tax, ni: r.ni, nest: r.nest, sl: r.sl, bonus: r.bonus, ot: r.ot, weekendOt: r.weekend_ot, holidayPay: r.holiday_pay, hourlyAllowance: r.hourly_allowance, regularPay: r.regular_pay, note: r.note, nextAllowance: r.next_allowance == null ? null : Number(r.next_allowance) }));
  },
  async upsertPayslip(userId, p) {
    const { error } = await supabase.from("payslips").upsert({ user_id: userId, month: p.month, date: p.date, gross: p.gross, net: p.net, tax: p.tax, ni: p.ni, nest: p.nest, sl: p.sl, bonus: p.bonus, ot: p.ot, weekend_ot: p.weekendOt || 0, holiday_pay: p.holidayPay || 0, hourly_allowance: p.hourlyAllowance || 0, regular_pay: p.regularPay || 0, note: p.note || null, next_allowance: p.nextAllowance ?? null }, { onConflict: "user_id,month" });
    reportDbError("upsertPayslip", error);
  },
  // Many payslips in one request (used by restore).
  async upsertPayslips(userId, list) {
    if (!list.length) return;
    const rows = list.map(p => ({ user_id: userId, month: p.month, date: p.date, gross: p.gross, net: p.net, tax: p.tax, ni: p.ni, nest: p.nest, sl: p.sl, bonus: p.bonus, ot: p.ot, weekend_ot: p.weekendOt || 0, holiday_pay: p.holidayPay || 0, hourly_allowance: p.hourlyAllowance || 0, regular_pay: p.regularPay || 0, note: p.note || null, next_allowance: p.nextAllowance ?? null }));
    const { error } = await supabase.from("payslips").upsert(rows, { onConflict: "user_id,month" });
    reportDbError("upsertPayslips", error);
  },
  async deletePayslip(userId, month) {
    const { error } = await supabase.from("payslips").delete().eq("user_id", userId).eq("month", month);
    reportDbError("deletePayslip", error);
  },
  async getSharedBills() {
    const { data, error } = await jwtRetry(() => supabase.from("shared_bills").select("*").order("bill_id"));
    reportDbError("getSharedBills", error);
    if (error) return null; // null = fetch failed; [] = genuinely empty
    return data || [];
  },
  async upsertSharedBill(b) {
    const row = { bill_id: b.id, name: b.name, total: b.total, is_car_glyn: false, split_mode: b.splitMode || null, split_value: b.splitValue != null ? b.splitValue : null };
    if (b.amounts !== undefined) row.amounts = b.amounts;   // untouched bills never write this column
    if (b.history !== undefined) row.history = b.history;   // (nor this one)
    const save = () => supabase.from("shared_bills").upsert(row, { onConflict: "bill_id" });
    let { error } = await save();
    for (let i = 0; i < 2 && error; i++) {   // a column whose migration hasn't run: save without it
      const col = ["amounts", "history"].find(c => c in row && missingColumn(error, c));
      if (!col) break;
      delete row[col];
      ({ error } = await save());
    }
    reportDbError("upsertSharedBill", error);
  },
  async deleteSharedBill(billId) {
    const { error } = await supabase.from("shared_bills").delete().eq("bill_id", billId);
    reportDbError("deleteSharedBill", error);
  },
  async getGlynBills(userId) {
    const { data, error } = await jwtRetry(() => supabase.from("glyn_bills").select("*").eq("user_id", userId).order("bill_id"));
    reportDbError("getGlynBills", error);
    if (error) return null; // null = fetch failed; [] = genuinely empty
    return data || [];
  },
  async upsertGlynBill(userId, b) {
    const row = { user_id: userId, bill_id: b.id, name: b.name, total: b.total };
    if (b.amounts !== undefined) row.amounts = b.amounts;   // untouched bills never write this column
    if (b.history !== undefined) row.history = b.history;   // (nor this one)
    const save = () => supabase.from("glyn_bills").upsert(row, { onConflict: "user_id,bill_id" });
    let { error } = await save();
    for (let i = 0; i < 2 && error; i++) {   // a column whose migration hasn't run: save without it
      const col = ["amounts", "history"].find(c => c in row && missingColumn(error, c));
      if (!col) break;
      delete row[col];
      ({ error } = await save());
    }
    reportDbError("upsertGlynBill", error);
  },
  async deleteGlynBill(userId, billId) {
    const { error } = await supabase.from("glyn_bills").delete().eq("user_id", userId).eq("bill_id", billId);
    reportDbError("deleteGlynBill", error);
  },
  async getAllPersonalBills() {
    // RLS: owner sees all personal bills, partner sees only their own. Used for owner backups.
    const { data, error } = await jwtRetry(() => supabase.from("glyn_bills").select("*").order("bill_id"));
    reportDbError("getAllPersonalBills", error);
    if (error) return null; // null = fetch failed
    return data || [];
  },
  async getSharedSettings() {
    const { data, error } = await jwtRetry(() => supabase.from("shared_settings").select("*").eq("id", 1).maybeSingle());
    if (error && error.code !== "PGRST116") { reportDbError("getSharedSettings", error); throw error; }
    reportDbError("getSharedSettings", null);
    return data;
  },
  // owner = Glyn, partner = Hollie. null = the fetch failed (keep what we had).
  async getRole(userId) {
    const { data, error } = await jwtRetry(() => supabase.from("profiles").select("role").eq("id", userId).maybeSingle());
    reportDbError("getRole", error);
    if (error) return null;
    return (data && data.role) || "owner";
  },
  async saveSharedSettings(cats, billCats, billTags) {
    const row = { id: 1, cats, bill_cats: billCats, updated_at: new Date().toISOString() };
    if (billTags !== undefined) row.bill_tags = billTags;
    let { error } = await supabase.from("shared_settings").upsert(row, { onConflict: "id" });
    if (missingColumn(error, "bill_tags")) {
      // Migration not run yet: keep categories saving, just without the tags.
      delete row.bill_tags;
      ({ error } = await supabase.from("shared_settings").upsert(row, { onConflict: "id" }));
    }
    reportDbError("saveSharedSettings", error);
  },
  // Move Plan lives in shared_settings.move_plan (jsonb) so both of us see it.
  // {missing:true} = migration not run yet; null = fetch failed.
  async getMovePlan() {
    const { data, error } = await jwtRetry(() => supabase.from("shared_settings").select("move_plan").eq("id", 1).maybeSingle());
    if (movePlanMissing(error)) return { missing: true };
    reportDbError("getMovePlan", error);
    if (error) return null;
    return { plan: (data && data.move_plan) || {} };
  },
  // Read-modify-write against the latest copy, so the two phones don't overwrite each other.
  async patchMovePlan(fn) {
    const cur = await db.getMovePlan();
    if (!cur || cur.missing) return cur;
    const next = fn(cur.plan || {});
    const { error } = await supabase.from("shared_settings").upsert({ id: 1, move_plan: next, updated_at: new Date().toISOString() }, { onConflict: "id" });
    if (movePlanMissing(error)) return { missing: true };
    reportDbError("saveMovePlan", error);
    return error ? null : { plan: next };
  },
  // What Glyn's phone shares from Monzo with Hollie: shared bills paid this month and the
  // house-savings pots' total (shared_settings.bank_summary). Quietly skipped before the migration.
  // Resolves true once saved (or when the column isn't there yet), false if it failed.
  // Paydays set by hand ({"2026-12": "2026-12-22"}): shared_settings.paydays, so both phones use them.
  async savePaydays(paydays) {
    const { error } = await supabase.from("shared_settings").upsert({ id: 1, paydays, updated_at: new Date().toISOString() }, { onConflict: "id" });
    if (missingColumn(error, "paydays")) return;
    reportDbError("savePaydays", error);
  },
  async saveBankSummary(summary) {
    const { error } = await supabase.from("shared_settings").upsert({ id: 1, bank_summary: summary }, { onConflict: "id" });
    if (missingColumn(error, "bank_summary")) return true;
    reportDbError("saveBankSummary", error);
    return !error;
  },
  // Which payment pays each bill, the house-savings pots, and what Vaulted filled in: bank_prefs,
  // readable only by its owner from a two-step session. null = the read failed.
  async getBankPrefs(userId) {
    const { data, error } = await jwtRetry(() => supabase.from("bank_prefs").select("links,house_pots,fills,payees").eq("user_id", userId).maybeSingle());
    reportDbError("getBankPrefs", error);
    if (error) return null;
    return { links: (data && data.links) || {}, house_pots: (data && Array.isArray(data.house_pots) && data.house_pots) || [], fills: (data && data.fills) || {},
      payees: (data && data.payees && typeof data.payees === "object" && !Array.isArray(data.payees) && data.payees) || {} };
  },
  // Change bank_prefs against the latest saved copy (so another phone's changes aren't lost), and
  // write only the parts that changed. fn(prefs) returns those parts, e.g. {links}.
  async patchBankPrefs(userId, fn) {
    const cur = await db.getBankPrefs(userId);
    if (!cur) return;   // couldn't read it: better not to write over it
    const { error } = await supabase.from("bank_prefs").upsert({ user_id: userId, ...fn(cur), updated_at: new Date().toISOString() }, { onConflict: "user_id" });
    reportDbError("saveBankPrefs", error);
  },
  async getSettlements() {
    const { data, error } = await jwtRetry(() => supabase.from("settlements").select("*").order("created_at", { ascending: false }));
    reportDbError("getSettlements", error);
    if (error) return null; // null = fetch failed
    return data || [];
  },
  async upsertSettlement(s) {
    const { error } = await supabase.from("settlements").upsert({ id: s.id, kind: s.kind, payer: s.payer, amount: s.amount, note: s.note, entry_date: s.entry_date, created_by: s.created_by }, { onConflict: "id" });
    reportDbError("upsertSettlement", error);
  },
  async deleteSettlement(id) {
    const { error } = await supabase.from("settlements").delete().eq("id", id);
    reportDbError("deleteSettlement", error);
  },
  async getGifts() {
    const { data, error } = await jwtRetry(() => supabase.from("gifts").select("*").order("created_at", { ascending: true }));
    reportDbError("getGifts", error);
    if (error) return null; // null = fetch failed
    return data || [];
  },
  async upsertGift(g) {
    const row = { id: g.id, name: g.name, dob: g.dob, birthday_year: g.birthday_year, christmas_year: g.christmas_year, notes: g.notes, cost: g.cost, bought: g.bought || {} };
    let { error } = await supabase.from("gifts").upsert(row, { onConflict: "id" });
    if (error && missingColumn(error, "bought")) {   // the bought column's SQL hasn't run yet: save the rest
      const { bought, ...rest } = row;
      ({ error } = await supabase.from("gifts").upsert(rest, { onConflict: "id" }));
    }
    reportDbError("upsertGift", error);
  },
  async deleteGift(id) {
    const { error } = await supabase.from("gifts").delete().eq("id", id);
    reportDbError("deleteGift", error);
  },
  async getScheduledBills() {
    const { data, error } = await jwtRetry(() => supabase.from("scheduled_bills").select("*").order("created_at", { ascending: true }));
    reportDbError("getScheduledBills", error);
    if (error) return null; // null = fetch failed
    return data || [];
  },
  async upsertScheduledBill(b) {
    const { error } = await supabase.from("scheduled_bills").upsert({ id: b.id, name: b.name, total: b.total, is_car_glyn: false, split_mode: b.split_mode || null, split_value: b.split_value != null ? b.split_value : null, scope: b.scope, owner: b.owner, freq: b.freq, months: b.months, year: b.year }, { onConflict: "id" });
    reportDbError("upsertScheduledBill", error);
  },
  async deleteScheduledBill(id) {
    const { error } = await supabase.from("scheduled_bills").delete().eq("id", id);
    reportDbError("deleteScheduledBill", error);
  },
  async getLeaveLogs(userId) {
    const { data, error } = await jwtRetry(() => supabase.from("leave_logs").select("*").eq("user_id", userId).order("date", { ascending: false }));
    reportDbError("getLeaveLogs", error);
    if (error) return null; // null = fetch failed
    return (data || []).map(r => ({ id: r.id, date: r.date, hours: r.hours, label: r.label }));
  },
  async upsertLeaveLogs(userId, list) {
    if (!list.length) return;
    const { error } = await supabase.from("leave_logs").upsert(list.map(e => ({ id: e.id, user_id: userId, date: e.date, hours: e.hours, label: e.label || null })));
    reportDbError("upsertLeaveLogs", error);
  },
  async upsertLeaveLog(userId, entry) {
    const { error } = await supabase.from("leave_logs").upsert({ id: entry.id, user_id: userId, date: entry.date, hours: entry.hours, label: entry.label || null });
    reportDbError("upsertLeaveLog", error);
  },
  async deleteLeaveLog(id) {
    const { error } = await supabase.from("leave_logs").delete().eq("id", id);
    reportDbError("deleteLeaveLog", error);
  },
  async getLeaveSettings(userId) {
    const { data, error } = await jwtRetry(() => supabase.from("leave_settings").select("*").eq("user_id", userId).single());
    if (error && error.code !== "PGRST116") reportDbError("getLeaveSettings", error);
    return data ? { baseEntitlement: data.base_entitlement, serviceDays: data.service_days, startYear: data.start_year } : null;
  },
  async saveLeaveSettings(userId, s) {
    const { error } = await supabase.from("leave_settings").upsert({ user_id: userId, base_entitlement: s.baseEntitlement, service_days: s.serviceDays, start_year: s.startYear, updated_at: new Date().toISOString() }, { onConflict: "user_id" });
    reportDbError("saveLeaveSettings", error);
  },
  async getMonthlyTs(userId) {
    const { data, error } = await jwtRetry(() => supabase.from("monthly_timesheets").select("*").eq("user_id", userId).order("saved_at", { ascending: false }));
    reportDbError("getMonthlyTs", error);
    if (error) return null; // null = fetch failed
    return (data || []).map(r => ({ emailId: r.email_id, period: r.period, month: r.month, totalHrs: r.total_hrs, stdHrs: r.std_hrs, otHrs: r.ot_hrs, wkndHrs: r.wknd_hrs, holHrs: r.hol_hrs, days: r.days, savedAt: r.saved_at }));
  },
  async upsertMonthlyTs(userId, entry) {
    const { error } = await supabase.from("monthly_timesheets").upsert({ user_id: userId, email_id: entry.emailId, period: entry.period, month: entry.month, total_hrs: entry.totalHrs, std_hrs: entry.stdHrs, ot_hrs: entry.otHrs, wknd_hrs: entry.wkndHrs, hol_hrs: entry.holHrs, days: entry.days, saved_at: entry.savedAt }, { onConflict: "email_id" });
    reportDbError("upsertMonthlyTs", error);
  },
  async getDiscrepancies(userId) {
    const { data, error } = await jwtRetry(() => supabase.from("discrepancies").select("*").eq("user_id", userId).order("checked_at", { ascending: false }));
    reportDbError("getDiscrepancies", error);
    if (error) return null; // null = fetch failed
    return (data || []).map(r => ({ month: r.month, period: r.period, status: r.status, items: r.items, ts: r.ts_data, payslip: r.payslip_data, expected: r.expected_data, checkedAt: r.checked_at }));
  },
  async upsertDiscrepancy(userId, d) {
    const { error } = await supabase.from("discrepancies").upsert({ user_id: userId, month: d.month, period: d.period, status: d.status, items: d.items, ts_data: d.ts, payslip_data: d.payslip, expected_data: d.expected, checked_at: d.checkedAt }, { onConflict: "user_id,month" });
    reportDbError("upsertDiscrepancy", error);
  },
  async getScenarios(userId) {
    const { data, error } = await jwtRetry(() => supabase.from("scenarios").select("*").eq("user_id", userId).order("created_at"));
    reportDbError("getScenarios", error);
    if (error) return null; // null = fetch failed
    return (data || []).map(r => ({ id: r.id, name: r.name, stdHrs: r.std_hrs, otHrs: r.ot_hrs, weekendOtHrs: r.weekend_ot_hrs, bonus: r.bonus, tierOverride: r.tier_override }));
  },
  async upsertScenario(userId, s) {
    const { error } = await supabase.from("scenarios").upsert({ id: s.id, user_id: userId, name: s.name, std_hrs: s.stdHrs, ot_hrs: s.otHrs, weekend_ot_hrs: s.weekendOtHrs, bonus: s.bonus, tier_override: s.tierOverride }, { onConflict: "user_id,name" });
    reportDbError("upsertScenario", error);
  },
  async deleteScenario(id) {
    const { error } = await supabase.from("scenarios").delete().eq("id", id);
    reportDbError("deleteScenario", error);
  },
  async getAppSettings(userId) {
    const { data, error } = await jwtRetry(() => supabase.from("app_settings").select("*").eq("user_id", userId).single());
    if (error && error.code !== "PGRST116") reportDbError("getAppSettings", error);
    return data || null;
  },
  async saveAppSettings(userId, settings) {
    lastAppSettingsWrite = Date.now();
    const { error } = await supabase.from("app_settings").upsert({ user_id: userId, ...settings, updated_at: new Date().toISOString() }, { onConflict: "user_id" });
    reportDbError("saveAppSettings", error);
  },
  // Claude credit: the balance and expiry date copied from the Anthropic Billing page (owner only).
  async getAiCredit(userId) {
    const { data, error } = await jwtRetry(() => supabase.from("ai_credit").select("*").eq("user_id", userId).maybeSingle());
    reportDbError("getAiCredit", error);
    return data || null;
  },
  async saveAiCredit(userId, balanceUsd, expiresOn) {
    const now = new Date().toISOString();
    const { error } = await supabase.from("ai_credit").upsert({ user_id: userId, balance_usd: balanceUsd, balance_at: now, expires_on: expiresOn || null, updated_at: now }, { onConflict: "user_id" });
    reportDbError("saveAiCredit", error);
    if (error) throw error;
  },
  // What Claude reads have cost since a time (all of the household's, newest first).
  async getAiUsageSince(sinceIso) {
    const { data, error } = await jwtRetry(() => supabase.from("ai_usage").select("at,source,model,cost_usd,error").gte("at", sinceIso).order("at", { ascending: false }).limit(2000));
    reportDbError("getAiUsageSince", error);
    return data || [];
  },
  async getAiUsageLatest() {
    const { data, error } = await jwtRetry(() => supabase.from("ai_usage").select("at,error").order("at", { ascending: false }).limit(1));
    reportDbError("getAiUsageLatest", error);
    return (data && data[0]) || null;
  },
  // A read the server did (a timesheet email): logged by the app, once per ref.
  async logAiUsage(userId, usage, source, ref) {
    const { error } = await supabase.from("ai_usage").upsert({
      user_id: userId, source, model: usage.model, asked_model: usage.model,
      input_tokens: usage.input_tokens || 0, output_tokens: usage.output_tokens || 0,
      cost_usd: usage.cost_usd || 0, ref,
    }, { onConflict: "ref", ignoreDuplicates: true });
    reportDbError("logAiUsage", error);
  },
  // The saved timesheet hours: { data, lastUpload }, null when none are saved yet,
  // undefined when they couldn't be read (so nothing is ever merged into a blank).
  async getAccumulator(userId) {
    const { data, error } = await jwtRetry(() => supabase.from("timesheet_accumulator").select("*").eq("user_id", userId).single());
    if (error && error.code !== "PGRST116") { reportDbError("getAccumulator", error); return undefined; }
    return data ? { data: data.data, lastUpload: data.last_upload } : null;
  },
  async saveAccumulator(userId, accumulator, lastUpload) {
    const { error } = await supabase.from("timesheet_accumulator").upsert({ user_id: userId, data: accumulator, last_upload: lastUpload, updated_at: new Date().toISOString() }, { onConflict: "user_id" });
    reportDbError("saveAccumulator", error);
    return !error;   // false = not saved
  },
  // Categories -- part of shared app_settings (bills are shared, so categorisations are too)
  async saveCats(userId, cats) {
    const { error } = await supabase.from("app_settings").upsert({ user_id: userId, cats_data: cats, updated_at: new Date().toISOString() }, { onConflict: "user_id" });
    reportDbError("saveCats", error);
  },
  async createBackup(userId, data, trigger = "auto") {
    const json = JSON.stringify(data);
    const { error } = await supabase.from("backups").insert({ user_id: userId, data, size_bytes: json.length, trigger });
    reportDbError("createBackup", error);
    // Prune: keep only the 30 most recent backups so the table doesn't grow forever
    try {
      const { data: old } = await supabase.from("backups").select("id").eq("user_id", userId).order("created_at", { ascending: false }).range(30, 999);
      if (old && old.length) await supabase.from("backups").delete().in("id", old.map(r => r.id));
    } catch (e) {}
  },
  async getBackups(userId, limit = 30) {
    const { data, error } = await jwtRetry(() => supabase.from("backups").select("id, size_bytes, trigger, created_at").eq("user_id", userId).order("created_at", { ascending: false }).limit(limit));
    reportDbError("getBackups", error);
    if (error) return null; // null = fetch failed
    return data || [];
  },
  async getBackup(backupId) {
    const { data, error } = await jwtRetry(() => supabase.from("backups").select("*").eq("id", backupId).single());
    if (error && error.code !== "PGRST116") reportDbError("getBackup", error);
    return data;
  },
  async deleteBackup(backupId) {
    const { error } = await supabase.from("backups").delete().eq("id", backupId);
    reportDbError("deleteBackup", error);
  },
};

// UUID generator (browsers support crypto.randomUUID natively in modern versions)
const genUUID = () => {
  if (typeof crypto !== "undefined" && crypto.randomUUID) return crypto.randomUUID();
  // Fallback for older browsers
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, c => {
    const r = Math.random() * 16 | 0, v = c === "x" ? r : (r & 0x3 | 0x8);
    return v.toString(16);
  });
};

// -- Sync status tracking -----------------------------------------------------
// Global tracker for outstanding saves
let outstandingSaves = 0;
const syncListeners = new Set();
function notifySyncChange() {
  syncListeners.forEach(fn => fn(outstandingSaves));
}

// -- Supabase error surfacing -------------------------------------------------
// db methods report failures here so they can show on-screen (no devtools on mobile).
let lastDbError = null;
let lastAppSettingsWrite = 0;  // suppress our own app_settings realtime echoes (avoid clobbering live edits)
const dbErrorListeners = new Set();
function reportDbError(where, error) {
  if (!error) {
    // A later success for the same call clears its old error (a one-off network
    // blip on waking the phone, say), so the sync dot goes green again by itself.
    if (lastDbError && lastDbError.where === where) {
      lastDbError = null;
      dbErrorListeners.forEach(fn => fn(null));
    }
    return;
  }
  lastDbError = { where, message: (error && error.message) || String(error), at: Date.now() };
  try { console.error("[Supabase] " + where + ":", error.message || error); } catch (e) {}
  dbErrorListeners.forEach(fn => fn(lastDbError));
}
// trackSave accepts either a promise or a function returning a promise
async function trackSave(promiseOrFn) {
  outstandingSaves++;
  notifySyncChange();
  try {
    const p = typeof promiseOrFn === "function" ? promiseOrFn() : promiseOrFn;
    return await p;
  } finally {
    outstandingSaves--;
    notifySyncChange();
  }
}

// Paydays set by hand, by month: {"2026-12": "2026-12-22"} (work paying early for Christmas, say).
// Kept in shared_settings.paydays and loaded into here, so every payday sum uses them.
let PAYDAY_SET = {};
// The usual payday in a month: the 29th, or the next working day after it when that's a weekend
// or a bank holiday. With none left in the month (or no 29th, as in most Februaries), the last
// working day before it. month is 0-11; outside that rolls the year.
function usualPayday(year, month) {
  const first = new Date(year, month, 1);
  year = first.getFullYear(); month = first.getMonth();
  const last = new Date(year, month + 1, 0).getDate();
  for (let day = 29; day <= last; day++) {
    const d = new Date(year, month, day);
    if (isWorkingDay(d)) return d;
  }
  const d = new Date(year, month, 28);
  while (!isWorkingDay(d)) d.setDate(d.getDate() - 1);
  return d;
}
// The payday in a month: the one set by hand, if there is one, otherwise the usual one.
function getPayday(year, month) {
  const first = new Date(year, month, 1);
  const set = PAYDAY_SET[monthKeyOf(first.getFullYear(), first.getMonth() + 1)];
  const d = set ? new Date(set + "T00:00:00") : null;
  return d && !isNaN(d) ? d : usualPayday(year, month);
}

// Check if accumulated timesheet data should be reset (new pay period started)
function getNextPayday() {
  const now = new Date();
  let pd = getPayday(now.getFullYear(), now.getMonth());
  if (pd <= now) pd = getPayday(now.getFullYear(), now.getMonth() + 1);
  return pd;
}

function shouldResetTimesheet(tsLastUpload) {
  // Reset when the accumulator's data belongs to an earlier pay period (29th -> 28th)
  // than the current one. Keyed to the fixed pay-period boundary, not the variable payday.
  if (!tsLastUpload) return false;
  return payPeriodKeyForDate(tsLastUpload) !== getCurrentPayPeriodKey();
}


const load = (key, fb) => { try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : fb; } catch { return fb; } };
const save = (key, val) => { try { localStorage.setItem(key, JSON.stringify(val)); } catch {} };
// A saved string, whether it was stored as JSON (via save) or as plain text.
const loadText = (key) => { try { const v = localStorage.getItem(key) || ""; try { const j = JSON.parse(v); return typeof j === "string" ? j : v; } catch { return v; } } catch { return ""; } };

const fmt = n => "£" + Math.abs(Number(n)).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
// Signed variant: adjustments can be negative (a credit in that month).
const fmtS = n => (Number(n) < 0 ? "−" : "") + fmt(n);
const fmtPlus = n => (Number(n) < 0 ? "−" : "+") + fmt(n);
const MONTHS = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];

// A second payslip for a month that already has one. An extra payrun (paid separately, like an
// overtime correction) goes on top of the first: every line added, with a note of what it was. A
// corrected payslip replaces the first. The same payslip again (same date, gross and net) is left.
const SLIP_SUMS = ["gross", "net", "tax", "ni", "nest", "sl", "bonus", "ot", "weekendOt", "holidayPay", "hourlyAllowance", "regularPay"];
const slipPence = n => Math.round((Number(n) || 0) * 100);
const samePayslip = (a, b) => !!a && !!b && String(a.date || "") === String(b.date || "")
  && slipPence(a.gross) === slipPence(b.gross) && slipPence(a.net) === slipPence(b.net);
function addPayslip(main, extra) {
  const out = { ...main };
  for (const k of SLIP_SUMS) out[k] = (slipPence(main[k]) + slipPence(extra[k])) / 100;
  const line = "Extra payrun" + (extra.date ? " paid " + extra.date : "") + ": " + fmtS(extra.gross) + " gross, " + fmtS(extra.net) + " net";
  out.note = main.note ? main.note + "\n" + line : line;
  if (saidAllowance(out) == null && saidAllowance(extra) != null) out.nextAllowance = saidAllowance(extra);
  return out;
}
// Category colours. Stored on the category object itself (cats/glynCats are JSON,
// so no migration); categories saved before this default by position.
const CAT_COLORS = ["#4a9eff","#00c88c","#ff8c4a","#c84aff","#ffb84a","#4ad0c0","#ff6b8a","#8ec5ff"];
const catColor = (cat, idx) => (cat && cat.color) || CAT_COLORS[(idx>=0?idx:0) % CAT_COLORS.length];

// Variable bills (credit cards, say) appear every month but carry their own amount
// per pay month, held in `amounts` keyed "YYYY-MM". A month with nothing recorded
// is 0, so next month's balance is never assumed from this month's.
// Regular bills have one `total`, and remember what they were before a change in `history`:
// [{to:"YYYY-MM", total}] sorted by `to`, each the amount up to and including that month. So
// changing a regular bill from one month on leaves the months before it as they were.
const monthKeyOf = (yr, m) => yr + "-" + String(m).padStart(2, "0");
const shiftMonthKey = (mk, d) => { const [y, m] = mk.split("-").map(Number); const x = new Date(y, m - 1 + d, 1); return monthKeyOf(x.getFullYear(), x.getMonth() + 1); };
const isVariable = b => !!(b && b.amounts && typeof b.amounts === "object");
const fixedAmountFor = (b, mk) => {
  if (b && Array.isArray(b.history)) for (const e of b.history) if (e && mk <= e.to) return Number(e.total) || 0;
  return Number(b && b.total) || 0;
};
const amountOf = (b, mk) => isVariable(b) ? (Number(b.amounts[mk]) || 0) : fixedAmountFor(b, mk);
const withAmount = (b, mk) => isVariable(b) || (b && Array.isArray(b.history) && b.history.length) ? { ...b, total: amountOf(b, mk) } : b;
const notSetFor = (b, mk) => isVariable(b) && !(mk in b.amounts);
// A regular bill that has finished: £0 from this month on, after being more before (Barclays
// Phone after its last payment in May 2027). Budget leaves it out of those months.
const billEnded = (b, mk) => !!b && !isVariable(b) && !(Number(b.total) || 0) && Array.isArray(b.history)
  && b.history.some(e => e && e.to < mk && Number(e.total) > 0) && fixedAmountFor(b, mk) === 0;
// A regular bill changed to `n` from month `mk` on: the months before keep what they were.
function changeFromMonth(b, mk, n) {
  const prev = shiftMonthKey(mk, -1);
  const was = fixedAmountFor(b, prev);
  const keep = (Array.isArray(b.history) ? b.history : []).filter(e => e && e.to < prev);
  const history = was === n ? keep : [...keep, { to: prev, total: was }];
  return { ...b, total: n, history: history.length ? history : null };
}
// Database rows -> the bill objects the app works with.
const mapSharedBillRow = r => ({ id: r.bill_id, name: r.name, total: parseFloat(r.total), splitMode: r.split_mode || null, splitValue: r.split_value != null ? parseFloat(r.split_value) : null, amounts: r.amounts || undefined, history: Array.isArray(r.history) ? r.history : undefined });
const mapGlynBillRow = r => ({ id: r.bill_id, name: r.name, total: parseFloat(r.total), amounts: r.amounts || undefined, history: Array.isArray(r.history) ? r.history : undefined });
// Same bill contents? (Used to save only the bills that actually changed.)
const sameBill = (a, b) => a.name === b.name && Number(a.total) === Number(b.total)
  && (a.splitMode || null) === (b.splitMode || null) && (a.splitValue ?? null) === (b.splitValue ?? null)
  && JSON.stringify(a.amounts || null) === JSON.stringify(b.amounts || null)
  && JSON.stringify(a.history || null) === JSON.stringify(b.history || null);
// Local calendar date as YYYY-MM-DD. toISOString() gives the UTC date, which is a
// day early for anything made at local midnight during British Summer Time.
const localISO = (d = new Date()) => d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
// Gifts: what was bought for each person, by year: bought = {"2026": {birthday: {what, cost},
// christmas: {what, cost}}}. A new year's boxes start empty on 1 January (like the ticks), and
// last year's shows in the person's sheet.
const GIFT_PARTS = ["birthday", "christmas"];
function giftOf(g, yr, which) {
  const y = g && g.bought && typeof g.bought === "object" ? g.bought[String(yr)] : null;
  const x = y && y[which];
  if (!x) return null;
  const what = String(x.what || "").trim(), cost = Math.round((Number(x.cost) || 0) * 100) / 100;
  return what || cost ? { what, cost } : null;
}
const giftSpent = (g, yr) => GIFT_PARTS.reduce((a, w) => a + ((giftOf(g, yr, w) || {}).cost || 0), 0);
// The form's boxes -> the person's bought, with this year's replaced (an empty year is dropped).
function giftBoughtWith(bought, yr, parts) {
  const out = { ...(bought && typeof bought === "object" ? bought : {}) };
  const year = {};
  for (const w of GIFT_PARTS) {
    const p = parts[w] || {};
    const what = String(p.what || "").trim(), cost = Math.round((parseFloat(p.cost) || 0) * 100) / 100;
    if (what || cost) year[w] = { what, cost };
  }
  if (Object.keys(year).length) out[String(yr)] = year; else delete out[String(yr)];
  return out;
}
// Payslip months must read "Mon YYYY"; also accept "Sept 2026" or "September 2026".
function normaliseMonth(str) {
  const m = String(str || "").trim().match(/^([A-Za-z]{3,})\.?\s+(\d{4})$/);
  if (!m) return null;
  const idx = MONTHS.findIndex(x => x.toLowerCase() === m[1].slice(0, 3).toLowerCase());
  return idx < 0 ? null : MONTHS[idx] + " " + m[2];
}
// The Pay Calc tier override is saved with its pay period and only applies to it.
function parseTierOverride(v) {
  if (v == null) return null;
  if (typeof v === "number") return v;
  if (typeof v === "object" && Number.isInteger(v.tierIdx)) return v.period === getCurrentPayPeriodKey() ? v.tierIdx : null;
  return null;
}
const APP_VERSION = "1.39.0";
// What's new: after an update, a note of what's changed shows once on each phone (every version
// since it was last opened; not on a new install), and again from Diag → App & Status.
// Add an entry, newest first, with every update you'd notice. Each point is {b: bold start, t: the rest}.
// Points marked owner: true only show on Glyn's phone.
const newsFor = (notes, isOwner) => notes
  .map(n => ({ ...n, items: n.items.filter(it => (!it.owner || isOwner) && (!it.partner || !isOwner)) }))
  .filter(n => n.items.length);
const WHATS_NEW = [
  { v: "1.39.0", date: "6 Dec 2026", items: [
    { b: "Car pot", t: " — the Car page shows the Car pot from Monzo: what's left, every fill-up with the station and roughly how many litres, and each month's fuel against what goes in." },
    { b: "Real running costs", t: " — fuel cost, cost per mile and MPG now use what's actually been paid at the pump from the Car pot." },
    { b: "Car pot alert", t: " — Home tells you when the Car pot won't last until it's next topped up." },
    { b: "Fuel Finder link", t: " — the sign-up address on the Car page now opens the right page.", owner: true },
  ] },
  { v: "1.38.1", date: "6 Dec 2026", items: [
    { b: "Fuel price", t: " — the Car page can use your station's live price from Fuel Finder (the government's fuel prices), checked twice a day, for the cost to fill up and the cost per mile. Set it up on the Car page.", owner: true },
    { b: "Fuel price", t: " — the Car page's fuel costs now use the live price at the station Glyn fills up at.", partner: true },
    { b: "Car fixes", t: " — the first reading comes in a minute after connecting, locked or not now goes by the doors and boot, and the tank size can be picked: petrol, hybrid or plug-in." },
  ] },
  { v: "1.38.0", date: "6 Dec 2026", items: [
    { b: "Car", t: " — a new section on Home for the Sportage: the miles this month and this year, fuel and range with the cost to fill up, real MPG and cost per mile, where it's parked and whether it's locked, tyre pressures and warnings, and MOT and tax countdowns. Open it to connect the car through Smartcar.", owner: true },
    { b: "Car", t: " — a new section on Home for the Sportage: the miles this month, fuel and range with the cost to fill up, real MPG and cost per mile, where it's parked and whether it's locked, tyre pressures and warnings, and MOT and tax countdowns. It fills in once Glyn connects the car.", partner: true },
    { b: "Car alerts", t: " — Home tells you when the car might be unlocked or have a window open, the fuel's low, it's showing a warning, or the MOT or tax is coming up." },
  ] },
  { v: "1.37.0", date: "3 Dec 2026", items: [
    { b: "Standing order reminder", t: " — change or delete a bill that's paid into or out of a pot, and the Budget tells you what that pot needs each month now, so you can change your standing order.", owner: true },
  ] },
  { v: "1.36.0", date: "2 Dec 2026", items: [
    { b: "Spotify", t: " — a new section on Home with your listening stats: top artists, songs and genres over 4 weeks, 6 months, a year or all time, how long you listen each day, and what you've played lately. Open it to connect your Spotify. Only you can see it.", owner: true },
  ] },
  { v: "1.35.0", date: "1 Dec 2026", items: [
    { b: "Cards", t: " — Finance has a new Cards page for your credit cards and their limits, with the total credit available underneath. Add or remove cards any time, and tap a limit to change it. Only you can see it.", partner: true },
  ] },
  { v: "1.34.3", date: "1 Dec 2026", items: [
    { b: "Balances count down", t: " — on Move → Application, the balance owed on each credit bill goes down as its payments go out: as Monzo sees them for the car finance and Glyn's phone, and on the 1st of each month for Hollie's Creation. Typing a new balance starts again from there." },
  ] },
  { v: "1.34.2", date: "1 Dec 2026", items: [
    { b: "Flex at £0", t: " — Flex counts as a credit card on Move → Application, so it's £0 a month too.", owner: true },
  ] },
  { v: "1.34.1", date: "1 Dec 2026", items: [
    { b: "Cards at £0", t: " — on Move → Application, your credit cards count as £0 a month and the overdraft isn't listed.", owner: true },
  ] },
  { v: "1.34.0", date: "1 Dec 2026", items: [
    { b: "Mortgage application", t: " — Move has a new Application tab with the answers lenders ask for: income for you both, credit commitments, monthly household spending in their groups, your current mortgage and the new one. Type employers, balances and end dates in once; you both see the same page." },
    { b: "Payslips folded away", t: " — the list of payslips opens with a tap, so Pay over time and On Track are right below it.", owner: true },
  ] },
  { v: "1.33.2", date: "1 Dec 2026", items: [
    { b: "Headroom isn't a bill", t: " — the Bills pot's top-up is checked against the real bills only, so Bills Headroom no longer makes it look short." },
  ] },
  { v: "1.33.1", date: "1 Dec 2026", items: [
    { b: "Tidier Pay Info", t: " — the old bonus tiers table is gone, as the bonus no longer sets the allowance.", owner: true },
  ] },
  { v: "1.33.0", date: "1 Dec 2026", items: [
    { b: "Bonus: £200 assumed", t: " — the bonus varies too much to predict, so each pay period assumes £200 until its payslip is in, then uses the payslip's figure. The payslip check always uses the bonus actually paid.", owner: true },
    { b: "Allowance from your payslip", t: " — next month's hourly allowance now comes from your payslip's messages (+£0.80/hr for December), not from the bonus. November's payslip is no longer flagged for it.", owner: true },
  ] },
  { v: "1.32.0", date: "1 Dec 2026", items: [
    { b: "Flex in your Budget", t: " — Flex's coming months now fill in from Monzo and keep up to date as you spend: purchases over £100 over 3 months, smaller ones in full.", owner: true },
  ] },
  { v: "1.31.0", date: "1 Dec 2026", items: [
    { b: "Payday payments", t: " — what you pay by hand on payday (Lloyds, Ocean, Flex) is due on payday and counts for the month that payday pays for, so it shows in what's still to go until it's paid.", owner: true },
    { b: "Better matching", t: " — a bill that moves to a new date, or starts being paid a new way (Disney, now straight from the joint account), is ticked in the right month. A new Direct Debit is expected every month from its first payment." },
    { b: "No timesheet reminders", t: " — the Timesheet due alert and notification are gone.", owner: true },
  ] },
  { v: "1.30.0", date: "28 Nov 2026", items: [
    { b: "Your share on Home", t: " — Home shows your share of the joint bills for the next payday. If last payday's isn't in yet, it shows that one until it is." },
    { b: "Joint account, a week ahead", t: " — from a week before payday, the joint account card shows what's due in on the coming payday." },
  ] },
  { v: "1.29.3", date: "28 Nov 2026", items: [
    { b: "Tidier Diag", t: " — on Hollie's phone, Diag no longer shows Payslips and Timesheets, as they're Glyn's." },
  ] },
  { v: "1.29.2", date: "27 Nov 2026", items: [
    { b: "Tidier Diag", t: " — Payslips and Timesheets start closed like the rest of Diag. The \"Timesheet due\" alert and sharing a payslip into Vaulted still open the right one.", owner: true },
  ] },
  { v: "1.29.1", date: "27 Nov 2026", items: [
    { b: "Hide the joint account alert", t: " — the ✕ on \"Joint account is short before payday\" hides it until payday. It comes back if the account gets shorter still." },
    { b: "Hide policies to sort", t: " — that alert has an ✕ too, and comes back when another policy needs sorting.", owner: true },
  ] },
  { v: "1.29.0", date: "27 Nov 2026", items: [
    { b: "Ask Vaulted", t: " — tap the speech bubble at the top of any page to ask about your money, or anything else. It knows what Vaulted shows you and can look things up online. The chat stays on your phone until you clear it." },
    { b: "A weekly allowance", t: " — the chat shares out the Claude credit week by week so it lasts until it expires, and shows how many questions are left this week. Whatever isn't used carries on." },
  ] },
  { v: "1.28.1", date: "27 Nov 2026", items: [
    { b: "Finance › Overview", t: " — what's left until payday, the joint account and the pots have moved to a new Overview tab, which Finance opens on. Home is now just the sections, plus anything that needs doing." },
  ] },
  { v: "1.28.0", date: "27 Nov 2026", items: [
    { b: "A new Home", t: " — what's left until payday is at the top, then Finance and the other sections. Tap one to go in, and ‹ Home or your phone's back button brings you back. The ⚙️ at the top opens Diag." },
    { b: "Finance", t: " — the money pages are tabs inside it, so there's no bar along the bottom any more." },
    { b: "Pay over time", t: " — the pay figures, tax year and charts from the old Dashboard are at the bottom of Payslips.", owner: true },
    { b: "Policies to sort", t: " — when it's time to act on a policy, like getting quotes, Home tells you.", owner: true },
  ] },
  { v: "1.27.2", date: "27 Nov 2026", items: [
    { b: "Payday on the right day", t: " — when the 29th is a weekend or a bank holiday, payday is now the next working day (Monday 30 November this month), or the working day before if there isn't one left in the month." },
  ] },
  { v: "1.27.1", date: "24 Nov 2026", items: [
    { b: "Vinted page removed", t: " — the 🏷️ shortcut at the top of the Dashboard has gone.", owner: true },
  ] },
  { v: "1.27.0", date: "24 Nov 2026", items: [
    { b: "Energy tidied up", t: " — Electricity and Gas now have their own tabs at the top of the Energy page, and the extra notes have gone." },
  ] },
  { v: "1.26.0", date: "23 Nov 2026", items: [
    { b: "Gas on the Energy page", t: " — your gas use and cost now come from the smart meter through Bright too: yesterday, the month so far, where the month's heading, and the last 30 days. Like electricity, it's about a day behind." },
  ] },
  { v: "1.25.1", date: "22 Nov 2026", items: [
    { b: "Vinted", t: " — when you log an offer, the games to pick from are now in A–Z order.", owner: true },
  ] },
  { v: "1.25.0", date: "22 Nov 2026", items: [
    { b: "Vinted", t: " — a new page (🏷️ at the top of the Dashboard) for the games you're selling. Add each game with its asking price (and the lowest you'd take), then log offers as they come in, bundles too. Each offer shows how close it is to your price in green, amber or red, and the top shows the best mix of offers to accept for the most money.", owner: true },
  ] },
  { v: "1.24.2", date: "9 Nov 2026", items: [
    { b: "Bills follow a switch to Direct Debit", t: " — a bill linked to a company's card payments now also picks up its Direct Debits, so it still ticks off (Car Insurance missed Direct Line's first one on 4 Nov).", owner: true },
  ] },
  { v: "1.24.1", date: "9 Nov 2026", items: [
    { b: "No more lost days", t: " — a timesheet that arrives just as you open Vaulted now adds to your saved hours instead of replacing them. 29 Oct – 1 Nov, which went missing on 9 Nov, are back.", owner: true },
    { b: "Overtime after short days", t: " — Weekday OT now takes off any time you were short, like payroll and the Pay Calc do. Short days show in red in the list (e.g. −2.28h).", owner: true },
    { b: "Hours to work back", t: " — if you're short, the Timesheet page shows how much to work back by the 28th to keep all your overtime. It updates with each weekly timesheet.", owner: true },
  ] },
  { v: "1.24.0", date: "3 Nov 2026", items: [
    { b: "Newer Claude", t: " — payslips and timesheets are now read by Claude Sonnet 5.5, and policy documents by Claude Opus 5.5, which takes a little longer but reads them more carefully.", owner: true },
    { b: "Claude credit reminder", t: " — in Diag → 🤖 Claude credit, copy your balance and expiry date from the Anthropic Billing page once. Vaulted then counts what each read costs, and the Dashboard tells you when it's under $2, 30 days before it expires, or if it runs out.", owner: true },
    { b: "Payslip fix", t: " — payslips Vaulted picks up after the file picker plays up now save properly.", owner: true },
    { b: "Tighter security", t: " — behind-the-scenes tidying of who can change what, and a faster database." },
  ] },
  { v: "1.23.0", date: "3 Nov 2026", items: [
    { b: "Energy for both of you", t: " — Hollie can see the ⚡ Energy page too: what's on, today, this month and the last 30 days. Only Glyn can connect or rename the plugs." },
    { b: "No code just to look", t: " — Energy only asks for the two-step code to connect, rename or change things." },
  ] },
  { v: "1.22.2", date: "3 Nov 2026", items: [
    { b: "Energy fix", t: " — a plug's own page now fits the screen instead of running off the right-hand side." },
  ] },
  { v: "1.22.1", date: "3 Nov 2026", items: [
    { b: "Energy, live", t: " — while the Energy page is open, the plugs update every 5 seconds, with a graph of the last 10 minutes." },
    { b: "More graphs", t: " — today hour by hour, and the last 30 days with the rest of the house from your smart meter." },
    { b: "Where the month's heading", t: " — what your plugs and the whole house are on track to cost this month." },
    { b: "Each plug's own page", t: " — tap a plug for its own graphs and costs. Shelly and Bright fold away under Connections once they're set up." },
  ] },
  { v: "1.22.0", date: "1 Nov 2026", items: [
    { b: "Energy", t: " — a new page (⚡ at the top of the Dashboard) for your Shelly smart plugs: what's on right now and how many watts, plus today's and this month's use in kWh and £ at your UW rate. Connect Shelly once with its cloud key, then name each plug." },
    { b: "Whole house", t: " — connect your Bright account to see the house's electricity each day, and how much of it your plugs use." },
    { b: "Damaged PDFs don't spoil the rest", t: " — if Claude can't open one file, the others are read one at a time and it tells you which file it couldn't open. PDFs with extra bits before the real file (like L&G's) now read properly." },
    { b: "Tidier policies", t: " — new documents get short names, like \"Bill Nov 2026\" or \"Renewal letter 2027\", and application or health answers aren't copied into the details." },
    { b: "Finished bills drop off", t: " — a regular bill that's ended (like Barclays Phone after May 2027) no longer shows on Budget in the months after." },
  ] },
  { v: "1.21.1", date: "1 Nov 2026", items: [
    { b: "What you bought", t: " — on Gifts, each person has a 🎂 Birthday and a 🎄 Christmas section for what you bought and how much, instead of Notes. They start empty each new year, and last year's shows underneath so you can see what you got them before." },
    { b: "Spent this year", t: " — the top of Gifts adds up this year's birthday and Christmas spending. This year's notes have moved into the new sections; two-line notes were split into Birthday and Christmas, so check the amounts on those." },
  ] },
  { v: "1.21.0", date: "31 Oct 2026", items: [
    { b: "Several documents at once", t: " — pick or share up to 10 PDFs or photos. Claude works out which belong together (a schedule and its certificate become one policy) and you check each policy in turn, with Save or Skip." },
    { b: "Policies in Budget", t: " — link a policy to its Budget bill from the policy's page. If the prices don't match, one tap updates the bill from the right month, and a renewal letter offers to do it too. Bills with a policy show 🛡️ on Budget; tap the bill to open it." },
    { b: "Boiler & home emergency", t: " — a new type for boiler cover, and TV packages like Sky go under Broadband & TV." },
    { b: "Tidier details", t: " — adding more documents to a policy doesn't repeat details, and prices or dates in general terms and price lists are ignored." },
  ] },
  { v: "1.20.0", date: "31 Oct 2026", items: [
    { b: "Policies", t: " — a new page (🛡️ at the top of the Dashboard) for your insurance, energy, broadband and other deals. Add a PDF or a photo of the paperwork and Claude fills in the details: policy number, price, dates, phone number and more. Tap Copy for the policy number." },
    { b: "When to act", t: " — each one shows when it ends and the best time to sort it, like car insurance quotes 3–4 weeks before it renews, or switching energy in the last 49 days of a fix." },
    { b: "Renewals", t: " — add the renewal letter to a policy and it updates the dates and the price, keeping the old price so you can see the rise." },
    { b: "Share → Vaulted", t: " — share a PDF that doesn't look like a payslip and it asks whether it's a payslip or a policy." },
    { b: "Shortcuts in two rows", t: " — the Dashboard's shortcuts are now two rows of three." },
  ] },
  { v: "1.19.8", date: "31 Oct 2026", items: [
    { b: "No More button", t: " — the other pages are shortcuts at the top of the Dashboard (Payslips, Timesheet, Gifts, Move and Diag)." },
    { b: "A Home for Hollie", t: " — Hollie's first tab is Home: What's really left, the Joint account card and the joint pots, with shortcuts to Settle Up and Gifts. Her Budget is back to just the budget, and her bar is Home, Budget, Pay Calc, Move and Diag." },
    { b: "Joint pots", t: " — what's in each joint pot is on the Dashboard, under the Joint account card." },
    { b: "Paydays dodge bank holidays", t: " — payday is the working day before when the 29th is a weekend or a bank holiday. Tap \"Paid in\" at the top to change a payday, like December's early pay." },
    { b: "Sort by date", t: " — Budget's bills can be sorted by when they go out." },
  ] },
  { v: "1.19.7", date: "31 Oct 2026", items: [
    { b: "Bigger bills on Budget", t: " — bill names and their dates are bigger, with the amounts a little bigger to match." },
    { b: "Even totals", t: " — Shared and Mine at the top of Budget are the same size as Left over." },
  ] },
  { v: "1.19.6", date: "31 Oct 2026", items: [
    { b: "A shorter Dashboard", t: " — the Spending card is gone, and so is the note under Monthly Budget." },
  ] },
  { v: "1.19.5", date: "31 Oct 2026", items: [
    { b: "What's really left for Hollie", t: " — the joint account's What's really left, with the payments still to go, is at the top of Hollie's Budget tab. It's updated whenever Glyn's phone checks Monzo." },
    { b: "Less small print", t: " — the notes under What's really left and the Joint account card are gone." },
    { b: "Names with a capital", t: " — Budget's bills show \"Hollie £150.00\" (and \"Glyn\" on Hollie's phone)." },
  ] },
  { v: "1.19.4", date: "31 Oct 2026", items: [
    { b: "One-offs match the bill list", t: " — one-off and yearly bills on Budget show just their name and ONE-OFF or ANNUAL. Tap one to see its total and split." },
  ] },
  { v: "1.19.3", date: "31 Oct 2026", items: [
    { b: "Truer bill dates", t: " — a Direct Debit due at a weekend or on a bank holiday shows the next working day, and ones taken on a working day of the month (like the 3rd) are worked out from when they've gone out before. Card payments, transfers and pot top-ups keep their day. The Dashboard's payments still to go use the same dates." },
  ] },
  { v: "1.19.2", date: "31 Oct 2026", items: [
    { b: "Budget opens on your month", t: " — the month strip starts on the month you're paying in for, with earlier months a swipe back." },
    { b: "A simpler bill list", t: " — each bill shows its name and the date it usually goes out, from Monzo. Tap a bill to see its total and split." },
    { b: "Tags are gone", t: " — for now. Anything you'd tagged is kept in the background." },
    { b: "No Overdraft reminder", t: " — Budget no longer says the Overdraft hasn't been set for the month." },
  ] },
  { v: "1.19.1", date: "31 Oct 2026", items: [
    { b: "Ice blue captions", t: " — labels and captions are a soft ice blue rather than white, so the figures stand out again." },
  ] },
  { v: "1.19.0", date: "31 Oct 2026", items: [
    { b: "No more grey text", t: " — labels, captions and notes on every tab, and the small print in warning boxes, are no longer grey, so they're easier to read." },
    { b: "Bigger small text", t: " — the smallest text across the app is a size or two bigger. Headings and the big figures haven't changed." },
    { b: "Tidier charts", t: " — months along the bottom read \"Apr 25\" and are spaced out so they don't run into each other." },
  ] },
  { v: "1.18.10", date: "30 Oct 2026", items: [
    { b: "Top-ups count", t: " — a small extra transfer into the joint account that makes up what your share was short (like 50p after a bill changed) now counts towards it, so the Joint account card ticks it. Small transfers for anything else still don't." },
  ] },
  { v: "1.18.9", date: "30 Oct 2026", items: [
    { b: "What's really left follows your Budget", t: " — it now takes off the Budget bills still to go out before payday, at the Budget's amounts, ticking each off as Monzo sees it go, instead of guessing from past payments. Bills paid from a pot count when the pot's topped up." },
    { b: "Head Room stays yours", t: " — bills set to \"don't track\", like Head Room, stay in what's left, and so does the Overdraft (your balance already shows it)." },
    { b: "Shares on their way", t: " — the joint account counts a share that isn't in yet as on its way, shown underneath, so it isn't flagged short just because Hollie hasn't paid in." },
  ] },
  { v: "1.18.8", date: "30 Oct 2026", items: [
    { b: "Joint transfers checked to the penny", t: " — the Joint account card only ticks a transfer that matches the share exactly. Anything else shows the gap, like \"50p less than your share\", so a bill changed after you've paid in shows up." },
  ] },
  { v: "1.18.7", date: "30 Oct 2026", items: [
    { b: "Your figures first", t: " — the Dashboard now opens on your pay tiles, Tax Year, Latest vs Previous Month and Monthly Budget. Monzo's What's really left, the joint account and spending sit underneath. Warnings, and the note when your pay lands, still show at the very top." },
  ] },
  { v: "1.18.6", date: "29 Oct 2026", items: [
    { b: "Extra payruns", t: " — uploading a second payslip for a month that already has one now asks whether to add it on top (an extra payrun, like an overtime correction) or replace the first (a corrected copy). An added payrun counts in that month's pay and Left over, shows as a note on the payslip, and doesn't change the Pay Calc's bonus." },
  ] },
  { v: "1.18.5", date: "24 Oct 2026", items: [
    { b: "Bill changes don't rewrite the past", t: " — changing a regular bill's amount now applies from the month you're viewing onwards, and earlier months keep what they were. To change one from a later month, tap that month first." },
  ] },
  { v: "1.18.4", date: "24 Oct 2026", items: [
    { b: "Same figures everywhere", t: " — the Dashboard's Monthly Surplus and Monthly Budget card now show the month you're paying in for, by name, so they match the Budget. Pay Calc's surplus is against the month its pay covers." },
    { b: "Hollie's months follow her pay", t: " — her Budget pairs each month with her pay for the month before, so November uses her October pay right up to the end of October." },
  ] },
  { v: "1.18.3", date: "24 Oct 2026", items: [
    { b: "Overdraft in the right month", t: " — the wage that clears your overdraft pays for the month after payday, so that's where it counts now. Next month shows how far overdrawn you are, keeping up with Monzo until payday, then what the wage cleared." },
    { b: "Left over uses the pay that covers each month", t: " — the pay from the payday before it. The month you're paying in for uses this month's pay estimate, overtime included; later months assume no overtime." },
  ] },
  { v: "1.18.2", date: "24 Oct 2026", items: [
    { b: "Budget opens on the month you're paying in for", t: " — the month your next transfers into the joint account are for. As soon as Monzo shows you've both paid in, it moves on a month. Around payday, a line under the months shows who's paid in so far." },
    { b: "Back to…", t: " — the button now takes you back to that month. This month is still a tap away on the strip, with its paid ticks." },
  ] },
  { v: "1.18.1", date: "11 Oct 2026", items: [
    { b: "Sick pay follows SSP", t: " — each whole day off sick now adds Statutory Sick Pay (£24.65 a day, from £123.25 a week) instead of a flat £30. Half days take off half a day's pay with no SSP." },
  ] },
  { v: "1.18.0", date: "11 Oct 2026", items: [
    { b: "Sick days", t: " — Hollie's Pay Calc has a box for days off sick this month (half days too). Each day takes off a day's pay (£110.33) and adds sick pay, and her net pay and surplus update straight away." },
  ] },
  { v: "1.17.0", date: "3 Oct 2026", items: [
    { b: "Current mortgage", t: " — a new card in the Move tab for your balance, rate, payment and when the fixed rate ends. It works out what you'll still owe on moving day and uses that for your equity." },
    { b: "Early repayment check", t: " — moving before your fixed rate ends shows a warning and adds the charge to your costs, unless you switch on Porting. Near the end of the fixed rate, it reminds you." },
    { b: "Price check", t: " — house prices around yours with the deposit, loan-to-value, monthly payment and what's left each month. Tap a price to use it." },
    { b: "Now vs after", t: " — the monthly mortgage shows the change from what you pay now, and the lender's estimate of your house sits under the sale price." },
  ] },
  { v: "1.16.0", date: "3 Oct 2026", items: [
    { b: "What's new", t: " — after each update, a note like this says what's changed. See it again any time in Diag → App & Status." },
  ] },
];
const NEWS_FROM = "1.15.4";   // a phone that had the app before these notes started sees everything after this
function verCmp(a, b) {
  const x = String(a).split(".").map(Number), y = String(b).split(".").map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d; }
  return 0;
}
// Home has the sections: Finance (its pages are tabs inside it; it opens on Overview), then Policies,
// Energy, Gifts and Move, which open straight to their page. Diag is the ⚙️ at the top of every page.
// Spotify (v1.36.0) is Glyn's only: never in Hollie's lists, and only shown once his role has loaded.
// Car (v1.38.0) is both of theirs: it's a shared car.
const FINANCE_TABS = ["Overview","Budget","Pay Calc","Settle Up","Timesheet","Payslips"];
const SECTION_TABS = ["Policies","Energy","Car","Gifts","Move","Spotify"];
// Hollie's Finance tabs and sections, and every page she can open.
const PARTNER_FINANCE_TABS = ["Overview","Budget","Pay Calc","Settle Up","Cards"];   // Cards: Hollie's only (v1.35.0)
const PARTNER_SECTION_TABS = ["Energy","Car","Gifts","Move"];
const PARTNER_TABS = ["Home", ...PARTNER_FINANCE_TABS, ...PARTNER_SECTION_TABS, "Diag"];
// Rarely used - in Finance's tabs only when "Show hidden tabs" is on in Diag. Code and data kept.
const HIDDEN_TABS = ["Pay Info","Tax Year","Leave"];

// Move Plan: how the household's take-home should split once we move. Targets are
// % of combined take-home; bills land in a bucket through their category.
const MOVE_BUCKETS = [
  { k: "housing", l: "Mortgage / rent", e: "🏠", c: "#4a9eff", d: 30 },
  { k: "car",     l: "Car",             e: "🚗", c: "#ff8c4a", d: 12 },
  { k: "living",  l: "Bills & living",  e: "🧾", c: "#ffb84a", d: 28 },
  { k: "savings", l: "Savings",         e: "🏦", c: "#00c88c", d: 20 },
  { k: "fun",     l: "Fun & personal",  e: "🎉", c: "#c84aff", d: 10 },
];
// Average net over the payslips from the last 12 months. "noOt" strips overtime and
// weekend pay back out at the marginal rate (4% pension, then 20% tax, 8% NI and 9%
// student loan when it applied that month) - an estimate, since OT is upside.
// Mortgage application (Move → Application, v1.34.0): the groups lenders ask about, and which one a
// bill goes in by its name until it's moved by hand. "credit" lists under Credit commitments, "home"
// is the current mortgage, "none" isn't spending (savings, headroom). The first that matches wins.
const APP_CATS = [
  { k: "council",   l: "Council tax",             e: "🏛️" },
  { k: "energy",    l: "Gas & electricity",       e: "⚡" },
  { k: "water",     l: "Water",                   e: "💧" },
  { k: "comms",     l: "Phone, broadband & TV",   e: "📱" },
  { k: "insurance", l: "Insurance",               e: "🛡️" },
  { k: "food",      l: "Food & household",        e: "🛒" },
  { k: "car",       l: "Car running & travel",    e: "⛽" },
  { k: "pets",      l: "Pets",                    e: "🐾" },
  { k: "subs",      l: "Subscriptions & leisure", e: "🎬" },
  { k: "other",     l: "Other",                   e: "📦" },
  { k: "credit",    l: "Credit commitments",      e: "💳" },
  { k: "home",      l: "Current mortgage",        e: "🏠" },
  { k: "none",      l: "Not spending",            e: "➖" },
];
const APP_SPEND = APP_CATS.filter(c => !["credit", "home", "none"].includes(c.k)).map(c => c.k);
const APP_CAT_RULES = [
  ["none", /head\s*room|buffer|saving|\bisa\b|invest|seccl|pension/i],
  ["home", /mortgage|\brent\b/i],
  ["credit", /financ|loan|\bflex\b|lloyds|ocean|capital one|\bcreation\b|barclaycard|credit card|overdraft|klarna|paypal|\bamex\b|american express|clearpay|barclays phone/i],
  ["council", /council/i],
  ["water", /water|\bdwr\b|cymru|severn|hafren/i],
  ["energy", /\buw\b|utility warehouse|octopus|british gas|\bedf\b|\be\.?on\b|\bovo\b|electric|\bgas\b|energy/i],
  ["insurance", /insurance|insure|direct line|aviva|admiral|\bl&g\b|legal ?& ?general|animal friends|petplan|life cover/i],
  ["comms", /\bsky\b|virgin|\bbt\b|broadband|\bo2\b|vodafone|\bee\b|\bthree\b|tesco mobile|giffgaff|\bphone\b|mobile|\bnow\b|talk ?talk|plusnet|voxi|smarty|lebara/i],
  ["food", /food|grocer|tesco|asda|aldi|lidl|sainsbury|morrisons|waitrose|co-?op|iceland|ocado/i],
  ["car", /\bcar\b|fuel|petrol|diesel|\bmot\b|parking|train|\bbus\b|travel|road tax|commut/i],
  ["pets", /gaia|\bvet|medivet|\bdog\b|\bpets?\b/i],
  ["subs", /spotify|netflix|disney|prime|amazon|apple|google|youtube|claude|perks|\bgym\b|subscription|audible|xbox|playstation|nintendo|patreon/i],
];
// Glyn's credit cards count as £0 a month on the Application, whatever the Budget says (v1.34.1);
// Flex is one of them (v1.34.2).
const APP_CARD_RE = /lloyds|\bocean\b|\bflex\b|capital one|barclaycard|\bamex\b|american express|credit card/i;
// Application balances count down as payments go out (v1.34.3). For a bill Monzo can't see, one
// payment comes off at the start of each month after the balance was typed (up to its end month).
function monthStartsSince(fromIso, now, endKey) {
  const from = new Date(fromIso);
  if (isNaN(from.getTime())) return 0;
  let n = 0;
  for (let d = new Date(from.getFullYear(), from.getMonth() + 1, 1); d <= now && n < 600; d = new Date(d.getFullYear(), d.getMonth() + 1, 1)) {
    if (endKey && monthKeyOf(d.getFullYear(), d.getMonth() + 1) > endKey) break;
    n++;
  }
  return n;
}
const appCatOf = name => { const t = String(name || ""); for (const [k, re] of APP_CAT_RULES) if (re.test(t)) return k; return "other"; };
// The last 12 payslips' totals for a mortgage application, which Glyn's phone shares on the Move tab:
// gross, overtime (weekday and weekend), bonus, take-home (and the last 3 months' average), student
// loan; rate and hrs give the basic salary (base rate × standard week × 52).
const PAY_YEAR_KEYS = ["from", "to", "months", "gross", "ot", "bonus", "net", "net3", "sl", "rate", "hrs"];
function payYear(history) {
  const rows = sortH(history || []).slice(-12);
  if (!rows.length) return null;
  const r2 = n => Math.round(n * 100) / 100;
  const sum = (list, ...ks) => r2(list.reduce((t, r) => t + ks.reduce((u, k) => u + (Number(r[k]) || 0), 0), 0));
  const last3 = rows.slice(-3), latest = rows[rows.length - 1];
  return { from: rows[0].month, to: latest.month, months: rows.length, gross: sum(rows, "gross"), ot: sum(rows, "ot", "weekendOt"),
    bonus: sum(rows, "bonus"), net: sum(rows, "net"), net3: r2(sum(last3, "net") / last3.length), sl: sum(rows, "sl"),
    rate: getRateFor(latest.month).baseRate, hrs: STD_DAY_HRS * 5 };
}
function avgNet12(history) {
  const now = new Date();
  const cutoff = new Date(now.getFullYear(), now.getMonth() - 12, 1);
  let rows = sortH(history).filter(r => { const [mo, yr] = r.month.split(" "); return new Date(parseInt(yr), MONTHS.indexOf(mo), 1) >= cutoff; });
  if (!rows.length) rows = sortH(history).slice(-12);
  if (!rows.length) return null;
  const keep = r => 1 - 0.04 - 0.20 - 0.08 - ((r.sl || 0) > 0 ? 0.09 : 0);
  const withOt = rows.reduce((a, r) => a + (Number(r.net) || 0), 0) / rows.length;
  const noOt = rows.reduce((a, r) => a + (Number(r.net) || 0) - ((Number(r.ot) || 0) + (Number(r.weekendOt) || 0)) * keep(r), 0) / rows.length;
  const r2 = n => Math.round(n * 100) / 100;
  return { withOt: r2(withOt), noOt: r2(noOt), months: rows.length, from: rows[0].month, to: rows[rows.length - 1].month };
}
const MOVE_SQL = "alter table shared_settings add column if not exists move_plan jsonb;\nnotify pgrst, 'reload schema';";
// Welsh Land Transaction Tax, main-residence bands (as in MoveCalc).
function lttWales(p) {
  const bands = [[225000, 0], [400000, .06], [750000, .075], [1500000, .10], [Infinity, .12]];
  let t = 0, prev = 0;
  for (const [cap, r] of bands) { if (p > prev) t += (Math.min(p, cap) - prev) * r; prev = cap; if (p <= cap) break; }
  return t;
}
// Monthly repayment on a standard repayment mortgage.
function mortgagePmt(loan, annualPct, years) {
  if (loan <= 0 || years <= 0) return 0;
  const r = annualPct / 100 / 12, n = years * 12;
  return r === 0 ? loan / n : loan * r / (1 - Math.pow(1 + r, -n));
}
// What's still owed on a repayment mortgage after n more monthly payments.
function balanceAfter(bal, annualPct, pay, n) {
  let b = Number(bal) || 0;
  const r = (Number(annualPct) || 0) / 1200, p = Number(pay) || 0;
  for (let i = 0; i < n && b > 0; i++) b = Math.max(0, b * (1 + r) - p);
  return b;
}
// Whole months from one "YYYY-MM" to another (negative when `to` is earlier).
const monthsFromTo = (from, to) => { const [a, b] = from.split("-").map(Number), [c, d] = to.split("-").map(Number); return (c - a) * 12 + (d - b); };
const monthName = k => { const [y, m] = String(k).split("-").map(Number); return MONTHS[m - 1] + " " + y; };   // "2028-07" → "Jul 2028"
const dayName = s => { const [y, m, d] = String(s).split("-").map(Number); return d + " " + MONTHS[m - 1] + " " + y; };   // "2028-06-30" → "30 Jun 2028"
const MOVE_DEAL_DEFAULT = { rate: null, term: 25, fee: null, fix: 5 };
const RANGES = ["3M","6M","12M","2Y","All"];
const SL_START_YEAR = 2019;
const SL_WRITEOFF_YEAR = 2049;

function sortH(arr) {
  return [...arr].sort((a,b)=>{
    const[ma,ya]=a.month.split(" ");const[mb,yb]=b.month.split(" ");
    return ya!==yb?ya-yb:MONTHS.indexOf(ma)-MONTHS.indexOf(mb);
  });
}

function fyAvgNet(history) {
  const now = new Date();
  const fyStart = now.getMonth()>=3 ? new Date(now.getFullYear(),3,1) : new Date(now.getFullYear()-1,3,1);
  const fy = history.filter(r=>{const[mo,yr]=r.month.split(" ");return new Date(parseInt(yr),MONTHS.indexOf(mo),1)>=fyStart;});
  return fy.length>0 ? fy.reduce((s,r)=>s+r.net,0)/fy.length : 0;
}

// Tax-year-to-date totals + a simple full-year projection (avg per payslip x 12).
// fyLabel like "2026/27". Used for the "on track" card under Payslips.
function fyTotals(history) {
  const now = new Date();
  const fyStartYear = now.getMonth()>=3 ? now.getFullYear() : now.getFullYear()-1;
  const fyStart = new Date(fyStartYear,3,1);
  const fy = history.filter(r=>{const[mo,yr]=r.month.split(" ");return new Date(parseInt(yr),MONTHS.indexOf(mo),1)>=fyStart;});
  const count = fy.length;
  const gross = fy.reduce((s,r)=>s+(r.gross||0),0);
  const net = fy.reduce((s,r)=>s+(r.net||0),0);
  return {
    count, gross, net,
    projGross: count>0 ? (gross/count)*12 : 0,
    projNet:   count>0 ? (net/count)*12   : 0,
    fyLabel: fyStartYear + "/" + String((fyStartYear+1)%100).padStart(2,"0"),
  };
}

function getMissingMonths(history) {
  if(history.length<2) return [];
  const sorted = sortH(history);
  const missing = [];
  for(let i=0;i<sorted.length-1;i++){
    const [ma,ya]=sorted[i].month.split(" ");
    const [mb,yb]=sorted[i+1].month.split(" ");
    const a=parseInt(ya)*12+MONTHS.indexOf(ma), b=parseInt(yb)*12+MONTHS.indexOf(mb);
    // Skip a malformed, duplicate or out-of-order pair rather than loop forever.
    if(MONTHS.indexOf(ma)<0||MONTHS.indexOf(mb)<0||!(b>a)||b-a>120) continue;
    for(let k=a+1;k<b;k++) missing.push(MONTHS[k%12]+" "+Math.floor(k/12));
  }
  return missing;
}

function groupByFY(history) {
  // Returns array of {label, months, gross, net, tax, ni, nest, sl, bonus, ot}
  const fyMap = {};
  history.forEach(r=>{
    const [mo,yr]=r.month.split(" ");
    const monthIdx=MONTHS.indexOf(mo);
    const yearNum=parseInt(yr);
    const fyYear = monthIdx>=3 ? yearNum : yearNum-1;
    const key=fyYear+"-"+(fyYear+1);
    if(!fyMap[key]) fyMap[key]={label:"Apr "+fyYear+" - Mar "+(fyYear+1),fyYear,gross:0,net:0,tax:0,ni:0,nest:0,sl:0,bonus:0,ot:0,months:0};
    fyMap[key].gross+=r.gross; fyMap[key].net+=r.net; fyMap[key].tax+=r.tax;
    fyMap[key].ni+=r.ni; fyMap[key].nest+=r.nest; fyMap[key].sl+=r.sl;
    fyMap[key].bonus+=r.bonus; fyMap[key].ot+=r.ot; fyMap[key].months++;
  });
  return Object.values(fyMap).sort((a,b)=>b.fyYear-a.fyYear);
}

function SectionLabel({children}) {
  return <div style={{fontSize:12.5,color:SUBTEXT,fontWeight:700,letterSpacing:1,textTransform:"uppercase",marginBottom:10}}>{children}</div>;
}

function StatRow({label,value,color,last}) {
  return (
    <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"11px 0",borderBottom:last?"none":"1px solid #1a1f2e"}}>
      <span style={{fontSize:13.5,color:SUBTEXT}}>{label}</span>
      <span style={{fontSize:13.5,fontWeight:700,color:color||"#e8eaf0"}}>{value}</span>
    </div>
  );
}

// Chart month labels: "Apr 25" rather than "Apr 2025", about five along the bottom, so they don't run into each other.
const chartMonth = m => String(m).replace(/ 20(\d\d)$/, " $1");
const chartEvery = n => Math.max(0, Math.ceil(n / 5) - 1);

function CollapsibleChart({title,data,dataKey,color}) {
  const [open,setOpen]=useState(false);
  return (
    <div style={{border:"1px solid #1e2535",borderRadius:10,overflow:"hidden",marginBottom:8}}>
      <button onClick={()=>setOpen(o=>!o)} style={{width:"100%",display:"flex",justifyContent:"space-between",alignItems:"center",padding:"13px 14px",background:"#141824",border:"none",cursor:"pointer",color:"#e8eaf0"}}>
        <span style={{fontSize:13.5,fontWeight:600,color:SUBTEXT}}>{title}</span>
        <span style={{fontSize:13,color:SUBTEXT}}>{open?"▾":"▸"}</span>
      </button>
      {open&&(
        <div style={{padding:"12px",background:"#111520"}}>
          <ResponsiveContainer width="100%" height={130}>
            <BarChart data={data} margin={{top:8,right:12,left:0,bottom:0}}>
              <CartesianGrid strokeDasharray="3 3" stroke="#1e2535"/>
              <XAxis dataKey="month" tick={{fill:SUBTEXT,fontSize:11}} tickLine={false} interval={chartEvery(data.length)} tickFormatter={chartMonth}/>
              <YAxis tick={{fill:SUBTEXT,fontSize:11}} tickLine={false} tickFormatter={v=>"£"+v}/>
              <Tooltip contentStyle={{background:"#1a1f2e",border:"1px solid #2a3050",borderRadius:6,color:"#e8eaf0",fontSize:12.5}} formatter={v=>fmt(v)}/>
              <Bar dataKey={dataKey} fill={color} radius={[2,2,0,0]}/>
            </BarChart>
          </ResponsiveContainer>
        </div>
      )}
    </div>
  );
}

// BillRow / CatSection were retired in v1.13.63: the Budget tab now renders its
// own rows and category sections inline, in the restructured card layout.


// Sheet grabber. Dragging it down past a threshold closes the sheet, which is
// what the handle looks like it should do; tapping the backdrop still works too.
function SheetGrab({ onClose }) {
  const startY = useRef(null);
  const sheet = useRef(null);
  const shift = (el, y) => { if (el) el.style.transform = y ? "translateY(" + y + "px)" : ""; };
  const finish = (dy) => {
    const el = sheet.current;
    startY.current = null;
    if (el) el.style.transition = "transform .18s ease-out";
    if (dy > 70) {
      shift(el, 600);
      setTimeout(() => { shift(el, 0); if (el) el.style.transition = ""; if (onClose) onClose(); }, 150);
    } else {
      shift(el, 0);
      setTimeout(() => { if (el) el.style.transition = ""; }, 200);
    }
  };
  return (
    <div
      onTouchStart={e => { startY.current = e.touches[0].clientY; sheet.current = e.currentTarget.parentElement; if (sheet.current) sheet.current.style.transition = "none"; }}
      onTouchMove={e => { if (startY.current == null) return; const dy = e.touches[0].clientY - startY.current; if (dy > 0) shift(sheet.current, dy); }}
      onTouchEnd={e => { if (startY.current == null) return; finish(e.changedTouches[0].clientY - startY.current); }}
      onTouchCancel={() => { if (startY.current != null) finish(0); }}
      style={{ padding: "9px 0 9px", touchAction: "none", cursor: "grab" }}>
      <div style={{ width: 40, height: 4, background: "#2a3050", borderRadius: 2, margin: "0 auto" }}/>
    </div>
  );
}

// -- Haptic feedback ----------------------------------------------------------
function haptic(style = "light") {
  if (!navigator.vibrate) return;
  if (style === "light")  navigator.vibrate(8);
  if (style === "medium") navigator.vibrate(20);
  if (style === "heavy")  navigator.vibrate([30, 10, 30]);
  if (style === "success")navigator.vibrate([10, 50, 30]);
  if (style === "error")  navigator.vibrate([40, 20, 40, 20, 40]);
}

// True if the touch is inside a scrollable element that is NOT at its top --
// in that case we must let the list scroll and NOT start pull-to-refresh.
function scrollableAncestorScrolled(el) {
  let node = el;
  while (node && node.nodeType === 1 && node !== document.body && node !== document.documentElement) {
    if (node.scrollHeight > node.clientHeight + 1) {
      const oy = getComputedStyle(node).overflowY;
      if ((oy === "auto" || oy === "scroll") && node.scrollTop > 0) return true;
    }
    node = node.parentElement;
  }
  return false;
}

// -- Annual leave helpers ------------------------------------------------------
function getLeaveYear() {
  return new Date().getFullYear(); // Jan-Dec
}

const STD_DAY_HRS = 8.25; // standard working day in hours

// Sum the calculator-relevant hours from only the days that fall in the current
// pay period (29th -> 28th). The accumulator can hold leftover days from a
// previous period, so the calculator always recomputes from in-period days.
// Timesheet rows carry "DD/MM" with no year: use this year, except across the
// Dec -> Jan pay-period wrap.
function dayDateOf(ddmm, now = new Date()) {
  const [dd, mm] = String(ddmm || "").split("/").map(Number);
  if (!dd || !mm) return null;
  let yr = now.getFullYear();
  if (now.getMonth() === 0 && mm === 12) yr -= 1;
  else if (now.getMonth() === 11 && mm === 1) yr += 1;
  return new Date(yr, mm - 1, dd);
}
// True when a timesheet day falls in the current pay period (29th -> 28th).
function inCurrentPeriod(d, now = new Date()) {
  const dt = d && dayDateOf(d.date, now);
  return !!dt && payPeriodKeyForDate(dt) === payPeriodKeyForDate(now);
}

function currentPeriodTotals(days) {
  const now = new Date();
  const inPeriod = (days || []).filter(d => inCurrentPeriod(d, now));
  const otHrs = Math.round(inPeriod.reduce((s, d) => s + (d.otHrs || 0), 0) * 100) / 100;
  const weekendOtHrs = Math.round(inPeriod.reduce((s, d) => s + (d.wkOtHrs || 0), 0) * 100) / 100;
  const holidayHrs = Math.round(inPeriod.reduce((s, d) => {
    if (d.isHoliday) return s + (d.isHalf ? STD_DAY_HRS / 2 : STD_DAY_HRS);
    if (d.isPartialHol) return s + (d.holHrs || 0);
    return s;
  }, 0) * 100) / 100;
  return { otHrs, weekendOtHrs, holidayHrs, days: inPeriod };
}

// -- Short days and working them back ------------------------------------------
// Payroll pays the month's contracted hours: time a weekday falls short of the standard day (leave
// days aside, part-day leave counted) comes off weekday overtime first, then weekend overtime, then
// standard hours. The Timesheet page shows the same figures the Pay Calc uses.
const roundHrs = n => Math.round(n * 100) / 100;
function dayShortHrs(d) {
  if (!d || d.isHoliday || /^(sat|sun)/i.test(d.day || "")) return 0;
  return roundHrs(Math.max(0, STD_DAY_HRS - ((d.hrs || 0) + (d.holHrs || 0))));
}
// Timesheet days in date order (dayDateOf handles the Dec -> Jan wrap).
function sortTsDays(days, now = new Date()) {
  const at = d => { const dt = dayDateOf(d && d.date, now); return dt ? +dt : 0; };
  return [...(days || [])].sort((a, b) => at(a) - at(b));
}
// This period's overtime once short time is taken off. owed = short time left after all the
// overtime is used up (that comes off standard hours).
function netOvertime(days) {
  const t = currentPeriodTotals(days);
  const short = roundHrs(t.days.reduce((s, d) => s + dayShortHrs(d), 0));
  let rem = short;
  const otHrs = Math.max(0, t.otHrs - rem); rem = Math.max(0, rem - t.otHrs);
  const weekendOtHrs = Math.max(0, t.weekendOtHrs - rem); rem = Math.max(0, rem - t.weekendOtHrs);
  return { otHrs: roundHrs(otHrs), weekendOtHrs: roundHrs(weekendOtHrs), short, owed: roundHrs(rem) };
}
// Working short time back, in whole minutes (timesheet hours are whole minutes; the 2dp hours
// round back to them exactly), so it never shows a stray "0h 01m" from rounding.
const toMins = h => Math.round((h || 0) * 60);
const STD_DAY_MINS = toMins(STD_DAY_HRS);   // 495
function dayShortMins(d) {
  if (!d || d.isHoliday || /^(sat|sun)/i.test(d.day || "")) return 0;
  return Math.max(0, STD_DAY_MINS - (toMins(d.hrs) + toMins(d.holHrs)));
}
function dayExtraMins(d) {
  if (!d || d.isHoliday) return 0;
  if (/^(sat|sun)/i.test(d.day || "")) return toMins(d.hrs);
  return Math.max(0, toMins(d.hrs) + toMins(d.holHrs) - STD_DAY_MINS);
}
// Time to work back to keep all your overtime: in date order, a short weekday adds what it was
// short, and extra time after it (over the standard day, or weekend hours) works it back.
// owedMins = the part that would come off basic pay (short time beyond all the overtime).
function workBack(days, now = new Date()) {
  let mins = 0, short = 0, extra = 0;
  for (const d of sortTsDays((days || []).filter(x => inCurrentPeriod(x, now)), now)) {
    const s = dayShortMins(d), x = dayExtraMins(d);
    short += s; extra += x;
    mins = s > 0 ? mins + s : Math.max(0, mins - x);
  }
  return { mins, owedMins: Math.max(0, short - extra) };
}
// 360 -> "6h 00m", 137 -> "2h 17m"
function fmtMins(m) {
  return Math.floor(m / 60) + "h " + String(m % 60).padStart(2, "0") + "m";
}

function effectiveEntitlementDays(baseEntitlement, serviceDays) {
  // Service days accumulate each year up to a cap of 6.
  // The current year's allocation kicks in on June 1st.
  // Before June 1st: only the days earned by the previous June 1st apply.
  // After June 1st: all days up to the cap apply.
  // If already at or past the cap, the cap applies all year.
  const now = new Date();
  const juneFirst = new Date(now.getFullYear(), 5, 1);
  const cap = 6;
  const earned = Math.max(0, serviceDays);
  let serviceAdded;
  if (earned >= cap) {
    serviceAdded = cap; // Capped - all year
  } else if (now >= juneFirst) {
    serviceAdded = earned; // Current year's day already kicked in
  } else {
    serviceAdded = Math.max(0, earned - 1); // Pre-June: this year's day not yet added
  }
  return baseEntitlement + serviceAdded;
}

function effectiveEntitlement(baseEntitlement, serviceDays) {
  // Returns entitlement in hours
  return Math.round(effectiveEntitlementDays(baseEntitlement, serviceDays) * STD_DAY_HRS * 100) / 100;
}

function logsForYear(logs, year) {
  return logs.filter(l => new Date(l.date).getFullYear() === year);
}

function hoursTakenInYear(logs, year) {
  return Math.round(logsForYear(logs, year).reduce((s, l) => s + (l.hours || 0), 0) * 100) / 100;
}

// -- Push notification helpers ------------------------------------------------

async function requestNotifPermission() {
  if (!("Notification" in window)) return "unsupported";
  if (Notification.permission === "granted") return "granted";
  if (Notification.permission === "denied") return "denied";
  const result = await Notification.requestPermission();
  return result;
}

function sendNotification(title, body, tag) {
  if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
  try {
    new Notification(title, {
      body,
      tag,
      icon: "/favicon.ico",
      badge: "/favicon.ico",
    });
  } catch {}
}

// Check if tomorrow is payday
function isTomorrowPayday() {
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  const pd = getPayday(tomorrow.getFullYear(), tomorrow.getMonth());
  return pd.toDateString() === tomorrow.toDateString();
}


// -- Bank (Monzo, read-only) ----------------------------------------------------
// The "bank" edge function holds the Monzo keys and tokens and does all the talking to Monzo.
// The app reads its own accounts, pots and transactions from the bank_* tables, which only
// answer a signed-in session that has passed two-step (aal2). Nothing here can move money.
const BANK_LABEL = { uk_retail: "Personal", uk_retail_joint: "Joint" };
const DAY_MS = 86400000;
const pounds = p => (Number(p) || 0) / 100;
const BANK_ERR = {
  network: "Couldn't reach Vaulted's server. Check your signal and try again.",
  two_step: "Two-step sign-in is needed first.",
  forbidden: "Only Glyn can change the Monzo keys.",
  bad_client_id: "That Client ID doesn't look right. It starts with oauth2client_.",
  bad_secret: "That Client secret doesn't look right. Copy it again from Monzo.",
  not_confidential: "That Monzo client isn't Confidential. Make a new one with Confidentiality set to Confidential.",
  not_configured: "Monzo isn't set up yet.",
  signin: "Please sign in again.",
  server: "Something went wrong on the server. Try again in a minute.",
};
const BANK_RETURN = {
  expired: "That Monzo sign-in took too long or was already used. Tap Link Monzo to try again.",
  cancelled: "Monzo sign-in was cancelled.",
  noconf: "Your Monzo client isn't Confidential, so the link would stop after 6 hours. Make a Confidential client and save its keys again.",
  in_use: "That Monzo login is already linked to the other person's Vaulted.",
  error: "Monzo sign-in didn't work. Please try again.",
};
const bankErrText = e => BANK_ERR[e] || BANK_ERR.server;
// Calls the bank function. Always resolves; failures come back as {error}.
async function bankCall(action, extra = {}) {
  try {
    const { data, error } = await supabase.functions.invoke("bank", { body: { action, ...extra } });
    if (error) {
      let body = null;
      try { if (error.context && typeof error.context.json === "function") body = await error.context.json(); } catch (e) {}
      return { error: (body && body.error) || "network" };
    }
    return data || {};
  } catch (e) { return { error: "network" }; }
}
// Transactions since a time, oldest first, in pages of 1,000. null = the read failed.
async function bankTxSince(userId, since) {
  const cols = "tx_id,account_id,created,amount,description,merchant,merchant_id,counterparty,category,scheme,pot_id,dd_id,include_in_spending";
  const out = [];
  for (let from = 0; from < 20000; from += 1000) {
    const { data, error } = await supabase.from("bank_transactions").select(cols).eq("user_id", userId).gte("created", since).order("created", { ascending: true }).order("tx_id", { ascending: true }).range(from, from + 999);
    if (error) return null;
    out.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  return out;
}
// The pots' balances at each check since a time (for card payments straight from a pot), oldest
// first, in pages of 1,000. null = the read failed.
async function bankPotHistSince(userId, since) {
  const out = [];
  for (let from = 0; from < 20000; from += 1000) {
    const { data, error } = await supabase.from("bank_pot_history").select("pot_id,balance,first_seen,last_seen").eq("user_id", userId).gte("last_seen", since).order("first_seen", { ascending: true }).order("id", { ascending: true }).range(from, from + 999);
    if (error) return null;
    out.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  return out;
}
// "5 min ago".
function agoText(t, now = Date.now()) {
  if (!t) return "never";
  const m = Math.round((now - new Date(t).getTime()) / 60000);
  if (m < 1) return "just now";
  if (m < 60) return m + " min ago";
  const h = Math.round(m / 60);
  if (h < 36) return h + (h === 1 ? " hour ago" : " hours ago");
  return Math.round(h / 24) + " days ago";
}
// The pay cycle today is in: from the last payday (on or before today) up to the next one.
function payCycle(now = new Date()) {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  let start = getPayday(today.getFullYear(), today.getMonth());
  if (start > today) start = getPayday(today.getFullYear(), today.getMonth() - 1);
  return { start, next: getPayday(start.getFullYear(), start.getMonth() + 1) };
}
// The joint account card moves on to what's due in on the coming payday this many days before it (v1.30.0).
const JOINT_AHEAD_DAYS = 7;
function jointWindow(now = new Date()) {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const cyc = payCycle(now);
  return { cyc, today, ahead: Math.round((cyc.next - today) / DAY_MS) <= JOINT_AHEAD_DAYS };
}
// Home's share card (v1.30.0): last payday's share until your transfer for it is in, or its transfer
// window closes (8 days); otherwise the coming payday's, all month. cur: who's paid in for last payday,
// from Glyn's Monzo, or null when that can't be told, which counts as in once payday itself has gone.
function shareTarget(win, cur, me) {
  const { cyc, today } = win;
  const since = Math.round((today - cyc.start) / DAY_MS);
  const owe = since <= 8 && (cur ? !(Number(cur[me]) > 0) : since === 0);
  const pd = owe ? cyc.start : cyc.next;
  return { pd, owe, late: owe && since > 3, days: Math.round((pd - today) / DAY_MS) };
}
// The month the Budget opens on: the one you're paying into the joint account for. Each payday's
// transfers pay for the month after it, and once Monzo shows you've both paid in it moves on a month.
// seen(payday) -> {glyn, hollie, fresh} (fresh = Monzo checked since that payday), or null when
// there are no Monzo figures. Monzo can't say: it moves on the day after payday. Checked but one
// transfer not seen: it waits until a week after payday (the transfer window), then moves on.
// `who` (who's in so far) is set while it waits on a payday someone has paid in for, or that's
// been checked since.
function payInMonth(now, seen) {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const { start: last, next } = payCycle(now);
  const both = s => !!(s && s.glyn && s.hollie);
  const s0 = seen(last);
  let pd = last;
  if (both(s0)) pd = next;
  else if (!s0 || !s0.fresh) { if (today > last) pd = next; }
  else if (now.getTime() - last.getTime() > 8 * DAY_MS) pd = next;
  // Both paid in early for the next payday (from 3 days before it).
  if (pd === next && both(seen(next))) pd = getPayday(next.getFullYear(), next.getMonth() + 1);
  const fund = new Date(pd.getFullYear(), pd.getMonth() + 1, 1);
  const s = seen(pd);
  return { y: fund.getFullYear(), m: fund.getMonth() + 1, payday: pd,
    who: s && !both(s) && (s.glyn || s.hollie || s.fresh) ? { glyn: !!s.glyn, hollie: !!s.hollie } : null };
}
// The next payday to come (today's, all through payday itself).
function upcomingPayday(now = new Date()) {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const pd = getPayday(today.getFullYear(), today.getMonth());
  return pd >= today ? pd : getPayday(today.getFullYear(), today.getMonth() + 1);
}
// The Budget month a payday's wage pays for: the one after it ("YYYY-MM").
function fundMonthKey(pd) {
  const d = new Date(pd.getFullYear(), pd.getMonth() + 1, 1);
  return monthKeyOf(d.getFullYear(), d.getMonth() + 1);
}
const isPotMove = t => !!t.pot_id || t.scheme === "uk_retail_pot";
const txWhen = t => new Date(t.created);
const txName = t => t.merchant || t.counterparty || t.description || "Payment";
// The same payee each time: its direct debit, its merchant, or its name without numbers.
// Flex repayments get a new merchant every month and overdraft fees are named after the
// month ("June overdraft fees"), so each of those is one payee.
function txKey(t) {
  if (t.scheme === "monzo_flex") return "flex";
  if (t.scheme === "overdraft") return "overdraft-fees";
  if (t.dd_id) return "dd:" + t.dd_id;
  if (t.merchant_id) return "m:" + t.merchant_id;
  const n = String(t.counterparty || t.description || "").toLowerCase().replace(/[0-9]+/g, "").replace(/\s+/g, " ").trim();
  return n ? "n:" + n : null;
}
const medianOf = a => { const s = [...a].sort((x, y) => x - y); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
// The usual day of the month for some dates (the 31st one month and the 1st the next count as close).
function usualDay(dates) {
  if (!dates.length) return null;
  const days = dates.map(d => d.getDate());
  const wraps = Math.max(...days) - Math.min(...days) > 15;
  let dom = Math.round(medianOf(wraps ? days.map(d => (d < 15 ? d + 31 : d)) : days));
  if (dom > 31) dom -= 31;
  return dom;
}
// England & Wales bank holidays in a year, as "YYYY-MM-DD": Direct Debits aren't taken on them or
// at weekends. Worked out from the usual rules, so a one-off extra holiday isn't known about.
const bankHolCache = new Map();
function bankHolidays(y) {
  if (bankHolCache.has(y)) return bankHolCache.get(y);
  const out = new Set(), add = (m, d) => out.add(localISO(new Date(y, m, d)));
  const dow = (m, d) => new Date(y, m, d).getDay();
  // Good Friday and Easter Monday, from Easter Sunday (the anonymous Gregorian algorithm).
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7, mm = Math.floor((a + 11 * h + 22 * l) / 451);
  const em = Math.floor((h + l - 7 * mm + 114) / 31) - 1, ed = ((h + l - 7 * mm + 114) % 31) + 1;
  add(em, ed - 2); add(em, ed + 1);
  const ny = dow(0, 1); add(0, ny === 6 ? 3 : ny === 0 ? 2 : 1);   // New Year's Day, or the Monday after
  const firstMon = m => 1 + ((8 - dow(m, 1)) % 7);
  const lastMon = m => { const n = new Date(y, m + 1, 0).getDate(); return n - ((dow(m, n) + 6) % 7); };
  add(4, firstMon(4)); add(4, lastMon(4)); add(7, lastMon(7));    // early May, spring, summer
  const xm = dow(11, 25);                                           // Christmas and Boxing Day, moved off the weekend
  if (xm === 5) { add(11, 25); add(11, 28); }
  else if (xm === 6) { add(11, 27); add(11, 28); }
  else if (xm === 0) { add(11, 26); add(11, 27); }
  else { add(11, 25); add(11, 26); }
  bankHolCache.set(y, out);
  return out;
}
const isWorkingDay = d => d.getDay() !== 0 && d.getDay() !== 6 && !bankHolidays(d.getFullYear()).has(localISO(d));
// When a payment goes out in month m (1-12) of year y, from its rule: "c8" the 8th (the last day
// in a shorter month), "d8" the same but moved on to the next working day (a Direct Debit), "w3"
// the 3rd working day of the month. A month before January or after December rolls the year.
function ruleDate(rule, y, m) {
  if (rule === "p") return getPayday(y, m - 2);   // paid on payday: the payday that pays for month m (v1.31.0)
  const n = parseInt(String(rule || "").slice(1), 10), kind = String(rule || "")[0];
  if (!(n > 0)) return null;
  const first = new Date(y, m - 1, 1), yy = first.getFullYear(), mo = first.getMonth();
  if (kind === "w") {
    let c = 0;
    for (let x = new Date(yy, mo, 1); x.getMonth() === mo; x.setDate(x.getDate() + 1)) if (isWorkingDay(x) && ++c === n) return new Date(x);
    return null;
  }
  const x = new Date(yy, mo, Math.min(n, new Date(yy, mo + 1, 0).getDate()));
  if (kind === "d") while (!isWorkingDay(x)) x.setDate(x.getDate() + 1);
  return x;
}
// A Direct Debit's rule from the days it was taken: a set day moved on past weekends and bank
// holidays, or the nth working day of the month (Medivet's 3rd, say), whichever fits more of them.
// A tie goes to the set day, and between set days to the one nearest its usual day. A payment can
// belong to the month before (the 31st moved on to the 1st).
function ddRule(dates, usual) {
  if (!dates.length) return usual ? "d" + usual : null;
  const fits = rule => dates.filter(x => [0, -1].some(k => {
    const r = ruleDate(rule, x.getFullYear(), x.getMonth() + 1 + k);
    return r && localISO(r) === localISO(x);
  })).length;
  let bestD = null, hitsD = -1, distD = 99, bestW = null, hitsW = -1;
  for (let d = 1; d <= 31; d++) {
    const h = fits("d" + d), gap = usual ? Math.min(Math.abs(d - usual), 31 - Math.abs(d - usual)) : 0;
    if (h > hitsD || (h === hitsD && gap < distD)) { bestD = "d" + d; hitsD = h; distD = gap; }
  }
  for (let n = 1; n <= 23; n++) { const h = fits("w" + n); if (h > hitsW) { bestW = "w" + n; hitsW = h; } }
  return hitsW > hitsD ? bestW : bestD;
}
// Payments Monzo paid from a pot by itself (a bill set to come out of the Bills pot, say): the same
// amount taken from a pot on the same account within a few seconds. tx_id -> pot_id. (Money you
// move out of a pot yourself to cover a payment takes longer, so it isn't counted.)
function paidFromPot(txns) {
  const out = new Map();
  const draws = txns.filter(t => isPotMove(t) && t.pot_id && Number(t.amount) > 0);
  if (!draws.length) return out;
  for (const t of txns) {
    if (isPotMove(t) || !(Number(t.amount) < 0)) continue;
    const ms = txWhen(t).getTime();
    const w = draws.find(d => d.account_id === t.account_id && Number(d.amount) === -Number(t.amount) && Math.abs(txWhen(d).getTime() - ms) <= 5000);
    if (w) out.set(t.tx_id, w.pot_id);
  }
  return out;
}
// What's really left in each linked account before the next payday: its balance, less what your
// Budget still has to take out of it, plus (the joint account) any share not paid in yet.
// A bill counts on the day its money leaves the main balance (paid out, or put in the pot it's
// paid from), at the Budget's amount for that month, until Monzo sees it go: match.cyc.st has each
// matched bill's standing in every month this pay month spans. Shared bills come off the joint
// account and your own off your personal one, unless they're matched to a payee on another.
// Bills set to "don't track" (Head Room, there to absorb surprises) and the Overdraft (the balance
// already shows it) stay in what's left. A bill with no payee yet, or a one-off from the Budget,
// counts until a payment of the same amount leaves its account this pay month.
// pay (Glyn's phone): {jointId, glyn, hollie (pence paid in since payday), want: {glyn, hollie}}.
function budgetLeft({ accounts, bills, sched = [], match, txns = [], myId = null, pay = null, now = new Date() }) {
  const { start, next, st } = match.cyc;
  const fundMk = fundMonthKey(start);   // the Budget month this pay month's wage pays for
  const [fy, fm] = fundMk.split("-").map(Number);
  const idOf = type => (accounts.find(a => a.type === type) || {}).account_id;
  const personalId = idOf("uk_retail"), jointId = idOf("uk_retail_joint");
  const items = new Map(accounts.map(a => [a.account_id, []]));
  const add = (acc, it) => { if (items.has(acc)) items.get(acc).push(it); };
  const loose = [];   // nothing to follow on Monzo: ticked off by a payment of the same amount
  for (const x of bills) {
    const m = match.byRef[x.ref] || {};
    if (m.kind === "none" || m.kind === "od") continue;
    const acc = items.has(m.accountId) ? m.accountId : x.shared ? jointId : personalId;
    const g = m.kind === "tx" && m.keys && m.keys.length ? match.groups.get(m.keys[0]) : null;
    if (!g) { loose.push({ acc, key: x.ref, name: x.b.name, amount: Math.round(amountOf(x.b, fundMk) * 100) }); continue; }
    for (const [mk, sts] of Object.entries(st)) {
      const s = sts.get(x.ref);
      if (s && (s.state === "paid" || s.state === "inpot")) continue;   // gone from the main balance
      const amount = Math.round(amountOf(x.b, mk) * 100);
      if (!(amount > 0)) continue;
      // Its day that month: a Direct Debit's working day; for a bill paid from a pot, the day the pot is topped up.
      const [y, mo] = mk.split("-").map(Number);
      const day = s && s.date && (s.state === "due" || s.state === "late") ? s.date.getDate() : g.day;
      const due = (g.isDD || g.payday) && g.rule ? ruleDate(g.rule, y, mo) : new Date(y, mo - 1, Math.min(day, new Date(y, mo, 0).getDate()));
      if (due < start || due >= next) continue;
      add(acc, { key: x.ref + "@" + mk, name: x.b.name, amount, due, late: !!(s && s.state === "late"), pot: (s && s.pot) || null });
    }
  }
  for (const b of sched) {
    const ms = Array.isArray(b.months) ? b.months : [];
    if (!ms.includes(fm) || (b.freq === "once" && (b.year || 0) !== fy)) continue;
    const acc = b.scope === "shared" ? jointId : b.scope === "personal" && b.owner === myId ? personalId : null;
    if (acc) loose.push({ acc, key: "sched:" + b.id, name: b.name, amount: Math.round((Number(b.total) || 0) * 100) });
  }
  const spent = new Map();   // payments out of each account since payday (pence)
  for (const t of txns) {
    if (!(Number(t.amount) < 0) || isPotMove(t) || txWhen(t) < start) continue;
    if (!spent.has(t.account_id)) spent.set(t.account_id, []);
    spent.get(t.account_id).push(-Number(t.amount));
  }
  for (const u of loose) {
    if (!(u.amount > 0)) continue;
    const paid = spent.get(u.acc) || [], i = paid.indexOf(u.amount);
    if (i >= 0) { paid.splice(i, 1); continue; }
    add(u.acc, { key: u.key, name: u.name, amount: u.amount, due: null, late: false });
  }
  // Shares not in the joint account yet: on their way to it, and (yours) still to go from your account.
  const come = [];
  if (pay && items.has(pay.jointId)) {
    if (!(pay.glyn > 0) && pay.want.glyn > 0) {
      come.push({ who: "you", amount: pay.want.glyn });
      add(personalId, { key: "joint", name: "Into the joint account", amount: pay.want.glyn, due: start, late: false });
    }
    if (!(pay.hollie > 0) && pay.want.hollie > 0) come.push({ who: "Hollie", amount: pay.want.hollie });
  }
  const at = d => (d.due ? d.due.getTime() : Infinity);
  return accounts.map(a => {
    const all = items.get(a.account_id).sort((p, q) => at(p) - at(q) || p.name.localeCompare(q.name));
    const unlisted = unlistedOf(a);
    const taken = takenUnlisted(all, unlisted, now);   // taken already but not listed: not counted again
    const due = all.filter(d => !taken.includes(d));
    const dueTotal = due.reduce((s, d) => s + d.amount, 0);
    const toCome = pay && a.account_id === pay.jointId ? come : [];
    const comeTotal = toCome.reduce((s, c) => s + c.amount, 0);
    const balance = Number(a.balance) || 0;
    // Through what's due in date order, shares to come counted first: the first payment it won't cover.
    let run = balance + comeTotal, shortAt = null;
    for (const d of due) { run -= d.amount; if (run < 0 && !shortAt) shortAt = d; }
    return { id: a.account_id, type: a.type, label: BANK_LABEL[a.type], balance, due, dueTotal, come: toCome, comeTotal,
      left: balance + comeTotal - dueTotal, shortAt, unlisted, taken };
  });
}
// ── Monzo Flex (v1.32.0) ──────────────────────────────────────────────────────
// What each coming Flex payment will be. Monzo doesn't say how purchases are split, so this follows
// Glyn's rule and Monzo's rounding, and it's only used when it adds up to Monzo's Flex balance:
// - a purchase goes in the cycle that ends on the next 18th (one made on the 18th, the cycle after),
//   and that cycle's payment is collected on the 1st of the month after, counting for that month;
// - over £100 it's paid over 3 months, each rounded up to whole pounds and the rest in the last;
//   anything else is paid in full;
// - one paid off at once ("Early payment towards Amazon", the same amount within 3 days) is done.
// A payment collected on the 1st to the 4th, or paid early from the 25th, is that month's.
// txns: Flex's own transactions (amount in pence, − = spent; scheme, notes, ftype); balance: the Flex
// account's (pence, − = owed). → {from: first month still to pay, months: {"YYYY-MM": pence}, owed, ok}
const FLEX_CYCLE_DAY = 18, FLEX_SPLIT_OVER = 10000;
function flexForecast(txns, balance, now = new Date()) {
  const mkOf = d => monthKeyOf(d.getFullYear(), d.getMonth() + 1);
  const next = k => { const [y, m] = k.split("-").map(Number); return mkOf(new Date(y, m, 1)); };
  const list = (txns || []).map(t => ({ ...t, at: new Date(t.created), amount: Number(t.amount) || 0 })).sort((a, b) => a.at - b.at);
  const buys = list.filter(t => t.amount < 0 && t.scheme !== "monzo_flex");
  const pays = list.filter(t => t.amount > 0 && (t.scheme === "monzo_flex" || t.ftype === "repayment"));
  const done = new Set(), payoffs = new Set();
  for (const p of pays) {
    const m = /^early payment towards (.+)$/i.exec(String(p.notes || "").trim());
    if (!m) continue;
    const said = m[1].toLowerCase();
    const b = buys.find(x => !done.has(x) && -x.amount === p.amount && p.at - x.at >= 0 && p.at - x.at <= 3 * DAY_MS
      && said.includes(String(x.merchant || x.description || "").toLowerCase().trim().slice(0, 12)));
    if (b) { done.add(b); payoffs.add(p); }
  }
  let covered = null;
  for (const p of pays) {
    if (payoffs.has(p)) continue;
    const day = p.at.getDate();
    const k = day <= 4 ? mkOf(p.at) : day >= 25 ? next(mkOf(p.at)) : null;
    if (k && (!covered || k > covered)) covered = k;
  }
  const soonest = now.getDate() <= 4 ? mkOf(now) : next(mkOf(now));
  const from = covered && next(covered) > soonest ? next(covered) : soonest;
  const months = {};
  for (const b of buys) {
    if (done.has(b)) continue;
    const d = b.at;
    const end = new Date(d.getFullYear(), d.getMonth() + (d.getDate() < FLEX_CYCLE_DAY ? 0 : 1), FLEX_CYCLE_DAY);
    const total = -b.amount;
    const each = Math.ceil(total / 300) * 100;
    const parts = total > FLEX_SPLIT_OVER ? [each, each, total - 2 * each] : [total];
    let k = next(mkOf(end));
    for (const part of parts) { if (k >= from) months[k] = (months[k] || 0) + part; k = next(k); }
  }
  const owed = Object.values(months).reduce((t, v) => t + v, 0);
  return { from, months, owed, ok: balance != null && Math.abs(owed + Number(balance)) <= 1 };
}

// Who's still to pay into the joint account, in words: "once Hollie's paid in".
function onceIn(come) {
  const you = come.some(c => c.who === "you"), other = come.find(c => c.who !== "you");
  return you && other ? "once you've both paid in" : other ? "once " + other.who + "'s paid in" : you ? "once you've paid in" : "";
}
// The wage around one payday (3 days either side): £500+ into one of `accounts` (the personal
// ones) from JLI, or else one Monzo files as income. Transfers from people never count.
function wageNear(txns, pd, accounts = null) {
  const from = pd.getTime() - 3 * DAY_MS, to = pd.getTime() + 3 * DAY_MS;
  const c = txns.filter(t => Number(t.amount) >= 50000 && !isPotMove(t) && (!accounts || accounts.includes(t.account_id)) && txWhen(t).getTime() >= from && txWhen(t).getTime() < to);
  const jli = c.filter(t => /\bjli\b/i.test((t.counterparty || "") + " " + (t.description || "")));
  const pool = jli.length ? jli : c.filter(t => t.category === "income");
  if (!pool.length) return null;
  return pool.reduce((a, b) => (Number(b.amount) > Number(a.amount) ? b : a));
}
// The wage that landed around the latest payday (within a week of it), or a few days early
// for the next one.
function findPay(txns, now = new Date(), accounts = null) {
  const { start, next } = payCycle(now);
  const early = wageNear(txns, next, accounts);
  if (early) return { tx: early, payday: next };
  if (now.getTime() - start.getTime() > 8 * DAY_MS) return null;
  const t = wageNear(txns, start, accounts);
  return t ? { tx: t, payday: start } : null;
}

// -- Bills against Monzo payments ------------------------------------------------
// Each Budget bill is matched to who it's paid to (or the pot it's paid into), so the Budget
// tab can tick it off. Names are compared as plain words: accents, emoji and filler gone, "L&G"
// as "lg", and a short bill name can be a payee's initials ("UW" for Utility Warehouse).
const MATCH_STOP = new Set(["the", "and", "of", "for", "to", "from", "ltd", "limited", "plc", "llp", "inc", "co", "com", "www", "uk", "gb", "gbr", "london", "payment", "payments", "dd", "so", "ref", "monthly", "standard"]);
// Words too common to identify a payee on their own ("Pet Insurance" and "Car Insurance").
const MATCH_WEAK = new Set(["insurance", "finance", "mobile", "phone", "tv", "water", "gas", "electric", "electricity", "energy", "broadband", "tax", "council", "loan", "credit", "card", "bank", "savings", "saving", "subscription", "membership", "fee", "fees", "one", "plus", "prime", "home", "car", "bill", "bills", "account", "pot", "shop"]);
function matchWords(s) {
  return String(s || "").normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/\b([a-z])\s*&\s*([a-z])\b/g, "$1$2")
    .split(/[^a-z0-9]+/).filter(w => w.length >= 2 && !/^\d+$/.test(w) && !MATCH_STOP.has(w));
}
const initialsOf = words => (words.length > 1 ? words.map(w => w[0]).join("") : "");
// How many of a bill's words a payee shares: strong ones and generic ones.
function nameHits(billWords, g) {
  let strong = 0, weak = 0;
  for (const w of new Set(billWords)) {
    const hit = g.words.some(p => p === w || (w.length >= 4 && p.length >= 4 && (p.startsWith(w) || w.startsWith(p))))
      || (w.length <= 4 && w === g.initials);
    if (hit) { if (MATCH_WEAK.has(w)) weak++; else strong++; }
  }
  return { strong, weak };
}
// Where a payment counts: the month whose usual day it's within a week of, otherwise its own month.
// It only counts for the month before or after when it's within `slip` days of that month's day:
// card payments are taken on the day, so 2 for them, and a card payment that's moved to a new day
// (Claude, the 27th to the 1st) counts in its own month (v1.31.0).
function billMonthOf(d, dom, slip = 7) {
  if (dom) for (const k of [-1, 0, 1]) {
    const y = d.getFullYear(), m = d.getMonth() + k;
    const e = new Date(y, m, Math.min(dom, new Date(y, m + 1, 0).getDate()));
    if (Math.abs(d.getTime() - e.getTime()) <= (k ? slip : 7) * DAY_MS) return monthKeyOf(e.getFullYear(), e.getMonth() + 1);
  }
  return monthKeyOf(d.getFullYear(), d.getMonth() + 1);
}
// The payday a payment was made on: that day, up to two days after, or the day before (v1.31.0).
function paydayNear(d) {
  const day = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  for (const k of [0, -1, 1]) {
    const p = getPayday(day.getFullYear(), day.getMonth() + k);
    const diff = Math.round((day - p) / DAY_MS);
    if (diff >= -1 && diff <= 2) return p;
  }
  return null;
}
// The Budget month a payment made on payday counts for: the month that payday pays for (paid on
// 1 Dec after the 30 Nov payday: December). One made between paydays: the payday before it.
function paydayMonthOf(d) {
  return fundMonthKey(paydayNear(d) || payCycle(d).start);
}
// A payee you pay by hand on payday (Lloyds, Ocean and Flex): not a Direct Debit, a card payment or
// a pot, with every one of its main payments around a payday, in two months or more (v1.31.0).
function paidOnPayday(g) {
  if (g.isDD || g.pot || g.card || g.months < 2 || g.main.length < 2) return false;
  return g.main.every(t => !!paydayNear(txWhen(t)));
}
// Everyone paid from the linked accounts this month and the three before, one group per payee
// per account; "pot:" groups are the money put into each pot. A group knows its usual day,
// whether it's regular (its main payments, at least half its usual biggest, come at most twice a
// month in two months or more), its latest main payment, and (fromPot) the pot Monzo paid its
// latest payment from, if it did. txns must be oldest first.
function payeeGroups(txns, pots, now = new Date()) {
  const potName = new Map((pots || []).map(p => [p.pot_id, p.name || "a"]));
  const fromPot = paidFromPot(txns);
  const y0 = now.getFullYear(), m0 = now.getMonth();
  const ago = d => (y0 - d.getFullYear()) * 12 + m0 - d.getMonth();   // 0 = this month
  const out = new Map();
  for (const t of txns) {
    if (!(Number(t.amount) < 0)) continue;
    const mi = ago(txWhen(t));
    if (mi < 0 || mi > 3) continue;
    const pot = isPotMove(t);
    const k = pot ? (t.pot_id ? "pot:" + t.pot_id : null) : txKey(t);
    if (!k) continue;
    const key = t.account_id + "|" + k;
    let g = out.get(key);
    if (!g) out.set(key, g = { key, accountId: t.account_id, pot: pot ? t.pot_id : null, txs: [] });
    g.txs.push(t);
  }
  for (const g of out.values()) {
    const last = g.txs[g.txs.length - 1];
    g.name = g.pot ? potName.get(g.pot) || "a" : txName(last);
    g.words = matchWords(g.pot ? g.name : [...new Set(g.txs.slice(-3).flatMap(t => [t.merchant, t.counterparty, t.description]))].join(" "));
    g.initials = initialsOf(matchWords(g.name));
    g.isDD = g.txs.some(t => t.dd_id);
    g.merchants = [...new Set(g.txs.map(t => t.merchant_id).filter(Boolean))];   // Monzo's company ids
    const maxBy = [0, 0, 0, 0];
    for (const t of g.txs) { const mi = ago(txWhen(t)); maxBy[mi] = Math.max(maxBy[mi], -Number(t.amount)); }
    const floor = medianOf(maxBy.filter(Boolean)) / 2;
    g.main = g.txs.filter(t => -Number(t.amount) >= floor);
    g.card = g.main.every(t => t.scheme === "mastercard");   // taken by card, on the company's day
    const per = [0, 0, 0, 0];
    for (const t of g.main) per[ago(txWhen(t))]++;
    g.months = per.filter(Boolean).length;
    g.regular = g.months >= 2 && per.every(n => n <= 2);
    g.day = usualDay(g.main.map(txWhen));
    g.rule = g.isDD ? ddRule(g.main.map(txWhen), g.day) : g.day ? "c" + g.day : null;   // when it goes out (ruleDate)
    g.latest = -Number(g.main[g.main.length - 1].amount);
    g.last = txWhen(last);
    // Its main payment, that is (not a small extra), and only while that's recent: a bill that's
    // stopped coming from a pot leaves its group.
    const lastMain = g.main[g.main.length - 1];
    g.fromPot = g.pot || now.getTime() - txWhen(lastMain).getTime() > 45 * DAY_MS ? null : fromPot.get(lastMain.tx_id) || null;
    g.exact = pence => new Set(g.txs.filter(t => -Number(t.amount) === pence).map(t => ago(txWhen(t)))).size;
  }
  return out;
}
// Which payee (or pot) pays each bill. bills: [{ref, name, pence (null when it varies), home:
// [the account ids it's paid from: the joint account for shared bills, your own for yours]}].
// Only payees on those accounts are considered, so a shared bill is never matched to your own
// spending. Strongest first: a shared name and the exact amount; a shared name on a regular
// direct debit, or a regular payment within half of the amount (any regular payment for a bill
// that varies); a generic shared word ("insurance") with the exact amount in two months; or,
// with no shared name, a distinctive exact amount in two months that nobody else is paid. Each
// payee pays one bill; a bill has two payees only when both are a shared name with the exact
// amount (its merchant changed).
function autoLinks(bills, groups) {
  const list = [...groups.values()];
  const cands = [];
  for (const b of bills) {
    const bw = matchWords(b.name);
    if (!bw.length) continue;
    for (const g of list) {
      if (!b.home.includes(g.accountId)) continue;
      const nh = nameHits(bw, g);
      const ex = b.pence ? g.exact(b.pence) : 0;
      let rule = 0;
      if (b.pence == null) { if (nh.strong && (g.regular || g.months >= 2)) rule = 4; }
      else if (nh.strong && ex >= 1) rule = 5;
      else if (nh.strong && g.regular && (g.isDD || Math.abs(g.latest - b.pence) <= b.pence * 0.5)) rule = 4;
      else if (nh.weak && ex >= 2) rule = 3;
      else if (!nh.strong && !nh.weak && ex >= 2 && g.regular && (b.pence >= 2000 || b.pence % 100)
        && !list.some(o => o !== g && o.accountId === g.accountId && o.exact(b.pence) >= 2)) rule = 2;
      if (rule) cands.push({ ref: b.ref, key: g.key, rule, score: rule * 10 + nh.strong * 2 + nh.weak + Math.min(ex, 3) * 0.1 + Math.min(g.months, 4) * 0.01 });
    }
  }
  cands.sort((a, b) => b.score - a.score || (a.key < b.key ? -1 : 1));
  const taken = new Set(), out = new Map();
  for (const c of cands) {
    if (taken.has(c.key)) continue;
    const cur = out.get(c.ref);
    if (cur) { if (c.rule !== 5 || cur.rule !== 5) continue; cur.keys.push(c.key); }
    else out.set(c.ref, { rule: c.rule, keys: [c.key] });
    taken.add(c.key);
  }
  return out;
}
// A bill's own payee paying it straight from the account now (v1.31.0): Disney left the Bills pot
// for a card payment from the joint account. Its name (a strong word), paid in the last 40 days,
// monthly (a Direct Debit from its first payment), steady and about the bill's amount (within 30%;
// any amount for a bill that varies), on an account the bill is paid from, not a pot and not paid
// from one, and no other bill's. bill: {name, pence, home}. The one paid most months, then latest.
function directPayee(bill, groups, now = new Date(), skip = new Set()) {
  const bw = matchWords(bill.name);
  if (!bw.length) return null;
  const lastAt = g => txWhen(g.main[g.main.length - 1]).getTime();
  let best = null;
  for (const g of groups.values()) {
    if (g.pot || g.fromPot || skip.has(g.key) || !bill.home.includes(g.accountId) || !g.main.length) continue;
    if (now.getTime() - lastAt(g) > 40 * DAY_MS) continue;
    if (!(g.regular || g.isDD)) continue;
    if (!nameHits(bw, g).strong) continue;
    if (bill.pence != null) {
      const amts = g.main.map(t => -Number(t.amount));
      if (Math.abs(g.latest - bill.pence) > bill.pence * 0.3 || Math.max(...amts) > Math.min(...amts) * 1.25) continue;
    }
    if (!best || g.months > best.months || (g.months === best.months && lastAt(g) > lastAt(best))) best = g;
  }
  return best;
}
// The payees a bill you've linked covers. Linked to a company's card payments ("m:" + Monzo's id
// for the company), it also takes that company's Direct Debits from the same account: Monzo files
// a Direct Debit under its mandate, not the company (Direct Line moved from card to Direct Debit
// in Nov 2026 and the bill stopped ticking). Not ones another bill has (used). Newest first, so
// the Direct Debit's day is the one used.
function linkKeys(key, groups, used = new Set()) {
  const i = String(key).indexOf("|");
  const acc = String(key).slice(0, i), k = String(key).slice(i + 1);
  if (i < 0 || !k.startsWith("m:")) return [key];
  const company = k.slice(2);
  const dds = [...groups.values()].filter(g => g.key !== key && g.accountId === acc && g.isDD && !g.pot
    && !used.has(g.key) && (g.merchants || []).includes(company)).map(g => g.key);
  if (!dds.length) return [key];
  const last = kk => { const g = groups.get(kk); return g ? g.last.getTime() : 0; };
  return [key, ...dds].sort((a, b) => last(b) - last(a));
}
// A linked bill in one Budget month ("YYYY-MM"): paid (latest date, total, how many), due (its
// usual day is still to come, or within 3 days), late (a monthly payment not seen 3 days after
// its usual day) or none (paid now and then; `last` is when). Direct debits count every payment;
// otherwise a bill with a set amount leaves out payments well off it (round-ups, extra top-ups),
// and one that varies, paid into a pot, leaves out the round-ups.
function billStatus(keys, groups, mk, pence, now = new Date()) {
  const gs = keys.map(k => groups.get(k)).filter(Boolean);
  if (!gs.length) return null;
  const pays = [];
  for (const g of gs) {
    // Paid into a pot, a bill that varies still leaves out round-ups (under a tenth of its usual top-up).
    const small = pence > 0 || !g.pot ? 0 : medianOf(g.main.map(t => -Number(t.amount))) * 0.1;
    for (const t of g.txs) {
      const p = -Number(t.amount);
      if (pence > 0 && !g.isDD && (p < pence * 0.4 || p > pence * 2.5)) continue;
      if (p < small) continue;
      if ((g.payday ? paydayMonthOf(txWhen(t)) : billMonthOf(txWhen(t), g.day, g.card ? 2 : 7)) === mk) pays.push(t);
    }
  }
  const g0 = gs[0];
  const pot = g0.pot ? g0.name : null;
  if (pays.length) {
    pays.sort((a, b) => txWhen(a) - txWhen(b));
    return { state: "paid", date: txWhen(pays[pays.length - 1]), amount: pays.reduce((s, t) => s - Number(t.amount), 0), n: pays.length, pot };
  }
  const [y, m] = mk.split("-").map(Number);
  const e = (g0.rule && ruleDate(g0.rule, y, m)) || new Date(y, m - 1, Math.min(g0.day, new Date(y, m, 0).getDate()));
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  // Monthly: paid in two months or more, or a Direct Debit for a bill with an amount (Car Insurance's
  // new one, from its first payment; v1.31.0).
  if (gs.some(g => g.months >= 2 || (g.isDD && pence > 0))) return { state: today.getTime() <= e.getTime() + 3 * DAY_MS ? "due" : "late", date: e, pot };
  return { state: "none", last: gs.reduce((a, g) => (g.last > a ? g.last : a), g0.last), pot };
}
// Money that left a pot without Monzo listing it: a card payment taken straight from the pot.
// Found from the pot's balance at each check (hist rows: balance, first_seen, last_seen; the
// server notes them) against the moves in and out of the pot that Monzo does list. A drop that's
// put back within two days (a check that ran before Monzo listed a move) doesn't count.
// Oldest first: [{amount (pence), after, at}], paid between the checks at `after` and `at`.
function potSpends(hist, txns, potId) {
  const rows = (hist || []).filter(h => h.pot_id === potId).sort((a, b) => Date.parse(a.first_seen) - Date.parse(b.first_seen));
  const moves = txns.filter(t => t.pot_id === potId && isPotMove(t) && t.scheme !== "mastercard").map(t => [txWhen(t).getTime(), -Number(t.amount)]);
  const listed = ms => moves.reduce((s, [at, into]) => (at <= ms ? s + into : s), 0);
  const pts = [];
  for (const r of rows) {
    const f = Date.parse(r.first_seen), l = Date.parse(r.last_seen);
    pts.push([f, Number(r.balance) - listed(f)]);
    if (l > f) pts.push([l, Number(r.balance) - listed(l)]);
  }
  const ev = [];
  for (let i = 1; i < pts.length; i++) {
    const d = pts[i][1] - pts[i - 1][1];
    if (d) ev.push({ amount: -d, after: pts[i - 1][0], at: pts[i][0] });
  }
  for (let i = 0; i < ev.length; i++) {
    if (ev[i].gone) continue;
    for (let j = i + 1; j < ev.length && ev[j].at - ev[i].at <= 2 * DAY_MS; j++)
      if (!ev[j].gone && ev[j].amount === -ev[i].amount) { ev[i].gone = ev[j].gone = true; break; }
  }
  return ev.filter(e => !e.gone && e.amount > 0).map(e => ({ amount: e.amount, after: new Date(e.after), at: new Date(e.at) }));
}
// What each pot's standing order has to cover in month mk (v1.37.0): every Budget bill paid into the
// pot or out of it (Bills Headroom and a pot's own allowance, like Food Pot into the Food shop pot,
// included), against its last top-up (so, pounds). Needs Glyn's Monzo payees (match = bankMatch).
function potNeeds(match, shared, mine, mk) {
  const out = new Map();
  if (!match) return out;
  const add = (ref, b) => {
    const m = match.byRef[ref];
    if (!m || m.kind !== "tx" || !Array.isArray(m.keys) || !m.keys.length) return;
    const g = match.groups.get(m.keys[0]);
    const potKey = !g ? null : g.pot ? g.key : g.fromPot ? g.accountId + "|pot:" + g.fromPot : null;
    const pg = potKey && match.groups.get(potKey);
    if (!pg) return;
    const o = out.get(potKey) || { name: pg.name, so: Math.round(Number(pg.latest) || 0) / 100, need: 0 };
    o.need = Math.round((o.need + (Number(amountOf(b, mk)) || 0)) * 100) / 100;
    out.set(potKey, o);
  };
  for (const b of shared || []) add("s:" + b.id, b);
  for (const b of mine || []) add("g:" + b.id, b);
  return out;
}
// The Budget's standing order reminder after a pot's bills change: one line per pot, keeping what it
// needed before the first change (was), dropped when it's back to that. null when nothing's left.
function mergePotNote(note, before, after, from, at) {
  const pots = new Map(((note && note.pots) || []).map(p => [p.key, p]));
  for (const [key, o] of before) {
    const a = after.get(key), need = a ? a.need : 0;
    if (Math.abs(need - o.need) < 0.01) continue;
    const old = pots.get(key);
    pots.set(key, { key, pot: o.name, so: o.so, was: old ? old.was : o.need, need });
  }
  for (const [key, a] of after) if (!before.has(key) && !pots.has(key)) pots.set(key, { key, pot: a.name, so: a.so, was: 0, need: a.need });
  const list = [...pots.values()].filter(p => Math.abs(p.need - p.was) >= 0.01);
  return list.length ? { from, at, pots: list } : null;
}
// Which bills each pot payment was: the bills not seen yet whose amounts add up to it exactly,
// fewest bills first (Disney and Prime's ad-free going out on the same day come as one drop).
// bills: [{ref, pence}]; spends oldest first. Returns {paid: Map(ref -> spend), unmatched}.
function matchPotSpends(bills, spends) {
  const paid = new Map(), unmatched = [];
  for (const s of spends) {
    const open = bills.filter(b => !paid.has(b.ref) && b.pence > 0).slice(0, 12);
    let best = 0, bestN = 99;
    for (let mask = 1; mask < (1 << open.length); mask++) {
      let sum = 0, n = 0;
      for (let i = 0; i < open.length; i++) if (mask & (1 << i)) { sum += open[i].pence; n++; }
      if (sum === s.amount && n < bestN) { best = mask; bestN = n; }
    }
    if (!best) { unmatched.push(s); continue; }
    open.forEach((b, i) => { if (best & (1 << i)) paid.set(b.ref, s); });
  }
  return { paid, unmatched };
}
// Headroom is money set aside, never paid to anyone.
const isHeadroom = name => /\bhead\s*room\b|\bbuffer\b/i.test(String(name || ""));
// Bills paid into the same pot (two or more) go together. The pot's top-up each month puts them
// all in the pot; each is then paid when it leaves: a direct debit Monzo pays from the pot (its
// own payment, which Monzo lists), or a card payment straight from the pot (from the pot's
// balance, matched by amount). bills: [{ref, name, pence (null when it varies), month (pence
// this month), key (its link: a pot's top-up or a payee), status (its own)}]. Returns the
// group bills' statuses by ref, and this month's pot payments (12+ hours old) that match no bill.
function potGroupTicks(bills, groups, hist, txns, mk, now = new Date()) {
  const byPot = new Map();
  for (const b of bills) {
    const g = groups.get(b.key);
    if (!g) continue;
    const potKey = g.pot ? g.key : g.fromPot ? g.accountId + "|pot:" + g.fromPot : null;
    const pg = potKey && groups.get(potKey);
    if (!pg) continue;
    // The pot's own allowance (Food's £300 into the Food shop pot) isn't a bill inside the pot.
    if (g.pot && b.month > 0 && Math.abs(b.month - pg.latest) <= pg.latest * 0.1) continue;
    if (!byPot.has(potKey)) byPot.set(potKey, []);
    byPot.get(potKey).push({ ...b, card: !!g.pot });
  }
  const [y, m] = mk.split("-").map(Number);
  const start = new Date(y, m - 1, 1), prevStart = new Date(y, m - 2, 1), end = new Date(y, m, 1);
  // A month's card payments: in it, or in the last three days of the month before (a bill due on
  // the 1st taken the night before), unless that month's bills took them.
  const within = (s, from, to) => s.at.getTime() >= from.getTime() - 3 * DAY_MS && s.at < to;
  const status = new Map(), unmatched = [];
  for (const [potKey, members] of byPot) {
    if (members.length < 2) continue;
    const pg = groups.get(potKey);
    const top = billStatus([potKey], groups, mk, null, now);
    // A headroom line (Bills Headroom) is extra on top of the bills, not a bill: the top-up only has
    // to cover the real ones (v1.33.2).
    const total = members.filter(x => !isHeadroom(x.name)).reduce((s, x) => s + (x.month || 0), 0);
    const short = top && top.state === "paid" && total - top.amount > 50 ? total - top.amount : 0;
    const all = potSpends(hist, txns, pg.pot);
    const cards = members.filter(x => x.card && x.pence > 0 && !isHeadroom(x.name)).map(x => ({ ref: x.ref, pence: x.pence }));
    const before = matchPotSpends(cards, all.filter(s => within(s, prevStart, start)));
    const used = new Set(before.paid.values());
    const res = matchPotSpends(cards, all.filter(s => within(s, start, end) && !used.has(s)));
    for (const s of res.unmatched) if (now.getTime() - s.at.getTime() >= 12 * 3600000) unmatched.push({ ...s, pot: pg.name });
    for (const x of members) {
      const own = x.status, sp = res.paid.get(x.ref);
      let st;
      if (!x.card && own && own.state === "paid") st = { ...own, pot: null, via: pg.name };
      else if (sp) st = { state: "paid", date: sp.at, amount: x.pence, n: 1, via: pg.name, approx: true };
      else if (top && top.state === "paid") st = { state: "inpot", date: top.date, pot: pg.name, short };
      else if (top && (top.state === "due" || top.state === "late")) st = { ...top, pot: pg.name, group: true };
      else st = own;   // the pot isn't topped up every month: the bill's own status
      status.set(x.ref, st);
    }
  }
  return { status, unmatched };
}
// Money Monzo has taken from an account but not listed yet (pence). Monzo takes some direct debits
// off the balance early in the morning and only lists them later; the server keeps track of the
// balance against the payments it holds (gap_base − gap_offset). A negative difference is ignored.
const unlistedOf = a => (a && a.gap_base != null && a.gap_offset != null ? Math.max(0, Number(a.gap_base) - Number(a.gap_offset)) : 0);
// Which of the payments due by today that unlisted money most likely is: the set whose usual
// amounts come closest to it without going well over (amounts can change a little).
function takenUnlisted(due, unlisted, now = new Date()) {
  if (!(unlisted > 0)) return [];
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const cands = due.filter(d => d.due && d.due < end).slice(0, 10);
  const cap = unlisted * 1.25 + 100;
  let best = [], bestSum = 0;
  for (let mask = 1; mask < (1 << cands.length); mask++) {
    let sum = 0;
    const pick = [];
    for (let i = 0; i < cands.length; i++) if (mask & (1 << i)) { sum += cands[i].amount; pick.push(cands[i]); }
    if (sum <= cap && Math.abs(unlisted - sum) < Math.abs(unlisted - bestSum)) { best = pick; bestSum = sum; }
  }
  return best;
}
// The main balance just before one transaction (pence), worked back from today's balance (plus
// anything taken but not listed yet, so it matches the payments we hold).
function balanceBefore(txns, account, tx) {
  const i = txns.indexOf(tx);
  if (i < 0) return null;
  let bal = (Number(account.balance) || 0) + unlistedOf(account);
  for (let j = txns.length - 1; j >= i; j--) if (txns[j].account_id === account.account_id) bal -= Number(txns[j].amount);
  return bal;
}
// An "Overdraft" bill in a Budget month: the overdraft that month's money clears. Each payday's
// wage pays for the month after it, and clears whatever the account is overdrawn by when it lands.
// So until the wage before a month lands, that month shows how far overdrawn the account is now
// ("live", for the next payday's month); from then on, how far overdrawn it was just before it.
function overdraftStatus(txns, account, mk, now = new Date()) {
  const [y, m] = mk.split("-").map(Number);
  const pd = getPayday(y, m - 2);   // the payday before this month (getPayday's months run 0-11)
  const w = wageNear(txns, pd, [account.account_id]);
  if (w) {
    const bal = balanceBefore(txns, account, w);
    return bal == null ? null : { state: "paid", date: txWhen(w), amount: bal < 0 ? -bal : 0, n: 1, od: true };
  }
  if (pd.getTime() === upcomingPayday(now).getTime()) {
    const bal = Number(account.balance) || 0;
    return { state: "live", date: now, amount: bal < 0 ? -bal : 0, od: true };
  }
  return { state: "due", date: pd, od: true };
}
// The payday transfers into the joint account: everything of £100 or more from each of you,
// from 3 days before payday to a week after. With `want` (each share, pence), a smaller transfer
// that makes up some or all of what a share is still short counts too ("+50p to top it up"), until
// 3 days before the next payday; smaller ones for anything else don't.
function paydayTransfers(txns, jointId, payday, now = new Date(), want = null) {
  const from = payday.getTime() - 3 * DAY_MS, to = Math.min(now.getTime(), payday.getTime() + 8 * DAY_MS);
  const next = getPayday(payday.getFullYear(), payday.getMonth() + 1);
  const topTo = Math.min(now.getTime(), next.getTime() - 3 * DAY_MS);
  const out = { glyn: 0, hollie: 0, when: {} };
  const small = [];
  for (const t of txns) {
    if (t.account_id !== jointId || isPotMove(t) || !(Number(t.amount) > 0)) continue;
    const ms = txWhen(t).getTime();
    const n = String(t.counterparty || t.description || "").trim().toLowerCase();
    const k = /^glyn\b/.test(n) ? "glyn" : /^hollie\b/.test(n) ? "hollie" : null;
    if (!k || ms < from) continue;
    if (Number(t.amount) >= 10000) { if (ms <= to) { out[k] += Number(t.amount); out.when[k] = txWhen(t); } }
    else if (want && ms <= topTo) small.push({ k, amount: Number(t.amount), ms });
  }
  // Top-ups, oldest first: each that fits in what that share is still short (1p either way).
  for (const s of small.sort((a, b) => a.ms - b.ms))
    if (out[s.k] > 0 && s.amount <= (Number(want[s.k]) || 0) - out[s.k] + 1) out[s.k] += s.amount;
  return out;
}
// The same JSON whatever order the keys come back in (Postgres reorders jsonb keys).
function stableJson(v) {
  if (Array.isArray(v)) return "[" + v.map(stableJson).join(",") + "]";
  if (v && typeof v === "object") return "{" + Object.keys(v).sort().map(k => JSON.stringify(k) + ":" + stableJson(v[k])).join(",") + "}";
  return JSON.stringify(v === undefined ? null : v);
}
// The line under a bill on the Budget tab: paid (amber when it isn't what the budget says,
// expectPence), in its pot (with the other bills paid into it), due, or not seen yet.
function tickLine(st, expectPence) {
  if (!st) return null;
  const day = d => new Date(d).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
  const into = st.group && st.pot ? " · into " + st.pot + " pot" : "";
  if (st.state === "paid") {
    const off = expectPence != null && Math.abs(st.amount - expectPence) > 50;
    const what = st.od ? (st.amount ? "Cleared " + day(st.date) + " · " + fmt(pounds(st.amount)) + " overdrawn" : "Not overdrawn when pay landed " + day(st.date))
      : st.via ? "Paid " + (st.approx ? "~" : "") + day(st.date) + " from " + st.via + " pot · " + fmt(pounds(st.amount)) + (st.n > 1 ? " (" + st.n + " payments)" : "")
      : st.pot ? day(st.date) + " · " + fmt(pounds(st.amount)) + " into " + st.pot + " pot"
      : "Paid " + day(st.date) + " · " + fmt(pounds(st.amount)) + (st.n > 1 ? " (" + st.n + " payments)" : "");
    return { text: "✓ " + what, color: off ? "#ffb84a" : "#00c88c" };
  }
  if (st.state === "inpot" && st.date) {
    const what = (st.pot ? "In " + st.pot + " pot " : "Set aside ") + day(st.date);
    return st.short > 0 ? { text: "✓ " + what + " · top-up " + fmt(pounds(st.short)) + " short", color: "#ffb84a" } : { text: "✓ " + what, color: "#00c88c" };
  }
  if (st.state === "live") return st.amount > 0 ? { text: "Overdrawn now · " + fmt(pounds(st.amount)), color: "#ffb84a" } : { text: "✓ Not overdrawn now", color: "#00c88c" };
  if (st.state === "due" && st.date) return { text: st.od ? "Clears when pay lands ~" + day(st.date) : "Due ~" + day(st.date) + into, color: SUBTEXT };
  if (st.state === "late" && st.date) return { text: "Not seen yet · usually ~" + day(st.date) + into, color: "#ffb84a" };
  if (st.state === "none" && st.last) return { text: "Last paid " + day(st.last), color: SUBTEXT };
  return null;
}
const lnkStyle = { background: "none", border: "none", color: SUBTEXT, fontSize: 13, textDecoration: "underline", cursor: "pointer", padding: 0 };
const miniBtn = { background: "#1e2535", border: "1px solid #2a3050", borderRadius: 6, color: "#8ec5ff", fontSize: 12.5, fontWeight: 700, padding: "7px 10px", cursor: "pointer", flexShrink: 0 };

// -- Error Boundary -----------------------------------------------------------
class ErrorBoundary extends React.Component {
  constructor(props) { super(props); this.state = { error: null }; }
  static getDerivedStateFromError(error) { return { error }; }
  componentDidCatch(error, info) { console.error("Vaulted crash:", error, info); }
  render() {
    if (this.state.error) {
      return (
        <div style={{minHeight:"100vh",background:"#0d0f14",color:"#e8eaf0",fontFamily:"'DM Sans',sans-serif",padding:"24px 20px"}}>
          <div style={{fontSize:32,marginBottom:16}}>💥</div>
          <h2 style={{color:"#ff6b8a",marginBottom:12}}>Vaulted crashed</h2>
          <div style={{background:"#1a0a0a",border:"1px solid #5a1a2a",borderRadius:10,padding:"14px",fontSize:13,color:"#ff8c8c",fontFamily:"monospace",wordBreak:"break-all",lineHeight:1.6,marginBottom:16}}>
            {this.state.error.toString()}
          </div>
          <button onClick={()=>this.setState({error:null})} style={{background:"#4a9eff",border:"none",borderRadius:8,color:"#000",fontWeight:700,padding:"12px 24px",cursor:"pointer",fontSize:14}}>
            Try again
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

// -- Auth helpers -------------------------------------------------------------

function LoginScreen({ onLogin }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [resetSent, setResetSent] = useState(false);

  const bg = { minHeight:"100vh", background:"#0d0f14", display:"flex", flexDirection:"column", alignItems:"center", justifyContent:"center", fontFamily:"'DM Sans','Segoe UI',sans-serif", padding:"24px 20px" };
  const inp = { width:"100%", boxSizing:"border-box", background:"#141824", border:"1px solid #1e2535", borderRadius:10, color:"#e8eaf0", fontSize:14, padding:"13px 14px", fontFamily:"inherit", outline:"none", marginBottom:10 };

  const handleSubmit = async () => {
    setError(""); setLoading(true);
    try {
      const { data, error } = await supabase.auth.signInWithPassword({ email, password });
      if (error) throw error;
      onLogin(data.user);
    } catch(e) { setError(e.message); }
    setLoading(false);
  };

  const handleReset = async () => {
    if (!email) { setError("Enter your email first"); return; }
    await supabase.auth.resetPasswordForEmail(email);
    setResetSent(true);
  };

  return (
    <div style={bg}>
      <div style={{fontSize:48,marginBottom:16}}>🔐</div>
      <h1 style={{margin:"0 0 4px",fontSize:22,fontWeight:800,color:"#fff",letterSpacing:3}}><span style={{color:"#4a9eff"}}>V</span>AULTED</h1>
      <p style={{color:SUBTEXT,fontSize:13.5,marginBottom:32}}>Sign in to continue</p>
      {error && <div style={{color: error.includes("Check") ? "#00c88c" : "#ff6b8a",fontSize:13.5,marginBottom:14,background: error.includes("Check") ? "#0a1a10" : "#2a0f15",padding:"10px 16px",borderRadius:8,border:"1px solid "+(error.includes("Check")?"#1a4030":"#5a1a2a"),width:"100%",boxSizing:"border-box",textAlign:"center"}}>{error}</div>}
      {resetSent && <div style={{color:"#00c88c",fontSize:13.5,marginBottom:14,textAlign:"center"}}>Password reset email sent!</div>}
      <div style={{width:"100%",maxWidth:320}}>
        <input type="email" placeholder="Email" value={email} onChange={e=>setEmail(e.target.value)} style={inp} onKeyDown={e=>e.key==="Enter"&&handleSubmit()}/>
        {!resetSent && <input type="password" placeholder="Password" value={password} onChange={e=>setPassword(e.target.value)} style={inp} onKeyDown={e=>e.key==="Enter"&&handleSubmit()}/>}
        <button onClick={handleSubmit} disabled={loading}
          style={{width:"100%",background:"#4a9eff",border:"none",borderRadius:10,color:"#000",fontSize:15,fontWeight:700,padding:"14px",cursor:loading?"not-allowed":"pointer",marginBottom:10,opacity:loading?0.7:1}}>
          {loading ? "Please wait..." : "Sign In"}
        </button>
        <div style={{display:"flex",justifyContent:"flex-end",fontSize:13}}>
          <button onClick={handleReset} style={{background:"none",border:"none",color:SUBTEXT,cursor:"pointer",fontSize:13}}>Forgot password?</button>
        </div>
      </div>
    </div>
  );
}

function SyncIndicator({ onClick, label }) {
  const [pending, setPending] = useState(0);
  const [online, setOnline] = useState(navigator.onLine);
  const [dbErr, setDbErr] = useState(lastDbError);

  useEffect(() => {
    const update = (n) => setPending(n);
    syncListeners.add(update);
    setPending(outstandingSaves);
    const onDbErr = (e) => setDbErr(e);
    dbErrorListeners.add(onDbErr);
    const onOnline = () => setOnline(true);
    const onOffline = () => setOnline(false);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      syncListeners.delete(update);
      dbErrorListeners.delete(onDbErr);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, []);

  const color = (!online || dbErr) ? "#ff4a6a" : pending > 0 ? "#ffb84a" : "#00c88c";
  const title = dbErr ? "Sync error -- see Diagnostics" : !online ? "Offline" : pending > 0 ? `Saving ${pending}...` : "Synced";
  const word = dbErr ? "Sync error" : !online ? "Offline" : pending > 0 ? "Saving…" : "Synced";

  return (
    <div onClick={onClick} title={title} style={{display:"flex",alignItems:"center",gap:6,cursor:"pointer",padding:"6px",margin:"-6px"}}>
      <span style={{
        width:10,height:10,borderRadius:"50%",background:color,
        boxShadow:`0 0 6px ${color}`,
        transition:"background 0.3s",
        opacity: pending > 0 ? 0.7 : 1
      }}/>
      {label&&<span style={{fontSize:12.5,color:SUBTEXT}}>{word}</span>}
    </div>
  );
}

// Temporary on-screen PWA diagnostic (no devtools needed). Shows why Chrome
// may not be offering install. Remove once the install issue is resolved.
function DiagProbe({ prompt, user }) {
  const [info, setInfo] = React.useState(null);
  const [backup, setBackup] = React.useState("checking...");
  const run = React.useCallback(async () => {
    const out = {};
    out.secure = window.isSecureContext;
    out.swSupported = "serviceWorker" in navigator;
    out.standalone = window.matchMedia("(display-mode: standalone)").matches;
    out.controller = !!(navigator.serviceWorker && navigator.serviceWorker.controller);
    out.online = navigator.onLine;
    out.host = window.location.host;
    if (navigator.serviceWorker) {
      try {
        const regs = await navigator.serviceWorker.getRegistrations();
        out.regCount = regs.length;
        const r = regs[0];
        out.swState = r ? (r.active ? "active" : r.waiting ? "waiting" : r.installing ? "installing" : "none") : "none";
        out.swScope = r ? r.scope : "";
      } catch (e) { out.regErr = String(e.message || e); }
    } else { out.regErr = "serviceWorker unavailable"; }
    try {
      const m = await fetch("/manifest.json", { cache: "no-store" });
      out.manifestStatus = m.status;
      const mj = await m.json();
      out.iconCount = (mj.icons || []).length;
    } catch (e) { out.manifestErr = String(e.message || e); }
    try {
      const s = await fetch("/sw.js", { cache: "no-store" });
      out.swStatus = s.status;
    } catch (e) { out.swFetchErr = String(e.message || e); }
    setInfo(out);
  }, []);
  React.useEffect(() => { run(); }, [run]);
  React.useEffect(() => {
    let alive = true;
    (async () => {
      if (!user) { setBackup("not signed in"); return; }
      try {
        const b = await db.getBackups(user.id, 1);
        if (!alive) return;
        if (b && b.length) {
          const d = new Date(b[0].created_at);
          setBackup(d.toLocaleString("en-GB", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }));
        } else { setBackup("none found"); }
      } catch (e) { if (alive) setBackup("error"); }
    })();
    return () => { alive = false; };
  }, [user]);

  const host = info ? info.host : "";
  const isLocal = /localhost|127\.0\.0\.1/.test(host);
  const isProd = /pay-calculator-iota\.vercel\.app/.test(host);
  const urlBad = !!info && !isLocal && !isProd;

  const Row = ({ k, v, warn }) => (
    <div style={{ display: "flex", justifyContent: "space-between", gap: 10, padding: "3px 0", fontSize: 13 }}>
      <span style={{ color: SUBTEXT }}>{k}</span>
      <span style={{ color: warn ? "#ff6b8a" : SUBTEXT, textAlign: "right", wordBreak: "break-all", fontWeight: warn ? 700 : 400 }}>{String(v)}</span>
    </div>
  );

  if (!info) return <div style={{ fontSize: 12.5, color: SUBTEXT }}>Checking...</div>;
  return (
    <div>
      <Row k="deploy URL" v={info.host} warn={urlBad} />
      {urlBad && <div style={{ fontSize: 12.5, color: "#ff6b8a", padding: "2px 0 4px" }}>This isn't the stable URL. Use pay-calculator-iota.vercel.app so install &amp; updates work.</div>}
      <Row k="install prompt fired" v={prompt ? "YES" : "no"} />
      <Row k="installed (standalone)" v={info.standalone} />
      <Row k="online" v={info.online} warn={!info.online} />
      <Row k="last backup" v={backup} />
      <Row k="secure context" v={info.secure} warn={!info.secure} />
      <Row k="SW state" v={info.swState} warn={info.swState !== "active"} />
      <Row k="controlling page" v={info.controller} warn={!info.controller} />
      <Row k="/sw.js status" v={info.swStatus} warn={info.swStatus !== 200} />
      <Row k="manifest status" v={info.manifestStatus} warn={info.manifestStatus !== 200} />
      <Row k="icon count" v={info.iconCount} warn={!info.iconCount} />
      {info.regErr && <Row k="reg error" v={info.regErr} warn />}
      {info.manifestErr && <Row k="manifest error" v={info.manifestErr} warn />}
      {info.swFetchErr && <Row k="sw fetch error" v={info.swFetchErr} warn />}
      <button onClick={run} style={{ marginTop: 8, width: "100%", background: "#1a2535", border: "1px solid #4a9eff", borderRadius: 6, color: "#4a9eff", fontSize: 12.5, fontWeight: 700, padding: "8px", cursor: "pointer" }}>Re-check</button>
    </div>
  );
}

// -- Two-step sign-in (authenticator app) -------------------------------------------
// Shown after signing in when two-step is on and this phone hasn't had a code yet.
function TwoStepScreen({ factorId, onDone, onSkip, onSignOut }) {
  const [code, setCode] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async (value) => {
    const c = String(value != null ? value : code).replace(/\D/g, "");
    if (busy) return;
    if (c.length !== 6) { setErr("Enter the 6 digits"); return; }
    setBusy(true); setErr("");
    let id = factorId;
    if (!id) { try { const f = await supabase.auth.mfa.listFactors(); id = f.data && f.data.totp[0] && f.data.totp[0].id; } catch (e) {} }
    const { error } = id ? await supabase.auth.mfa.challengeAndVerify({ factorId: id, code: c }) : { error: { message: "No authenticator found for this account" } };
    setBusy(false);
    if (error) { setCode(""); setErr(/invalid|expired|incorrect/i.test(error.message || "") ? "That code didn't work. Try the one showing now." : (error.message || "Couldn't check the code")); return; }
    haptic("success");
    onDone();
  };
  const lnk = { background: "none", border: "none", color: SUBTEXT, cursor: "pointer", fontSize: 13.5, padding: "6px 2px" };
  return (
    <div style={{ minHeight: "100vh", background: "#0d0f14", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", fontFamily: "'DM Sans','Segoe UI',sans-serif", padding: "24px 20px", color: "#e8eaf0" }}>
      <div style={{ fontSize: 44, marginBottom: 14 }}>🔐</div>
      <h1 style={{ margin: "0 0 6px", fontSize: 22, fontWeight: 800, color: "#fff", letterSpacing: 3 }}><span style={{ color: "#4a9eff" }}>V</span>AULTED</h1>
      <p style={{ color: SUBTEXT, fontSize: 14, margin: "0 0 22px", textAlign: "center", lineHeight: 1.5, maxWidth: 300 }}>Two-step sign-in: enter the 6-digit code from Google Authenticator.</p>
      <div style={{ width: "100%", maxWidth: 300 }}>
        <input autoFocus inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} placeholder="••••••" aria-label="6-digit code"
          onChange={e => { const v = e.target.value.replace(/\D/g, "").slice(0, 6); setCode(v); setErr(""); if (v.length === 6) submit(v); }}
          onKeyDown={e => { if (e.key === "Enter") submit(); }}
          style={{ width: "100%", boxSizing: "border-box", background: "#141824", border: "1px solid " + (err ? "#ff4a6a" : "#1e2535"), borderRadius: 10, color: "#fff", fontSize: 26, letterSpacing: 8, textAlign: "center", padding: "12px", fontFamily: "inherit", outline: "none" }}/>
        {err && <div style={{ color: "#ff6b8a", fontSize: 13.5, marginTop: 10, textAlign: "center" }}>{err}</div>}
        <button onClick={() => submit()} disabled={busy} style={{ width: "100%", marginTop: 14, background: "#4a9eff", border: "none", borderRadius: 10, color: "#000", fontSize: 15, fontWeight: 700, padding: "14px", cursor: busy ? "not-allowed" : "pointer", opacity: busy ? 0.7 : 1 }}>{busy ? "Checking…" : "Continue"}</button>
        <div style={{ display: "flex", justifyContent: "space-between", marginTop: 12 }}>
          <button onClick={onSkip} style={lnk}>Not now</button>
          <button onClick={onSignOut} style={lnk}>Sign out</button>
        </div>
        <div style={{ fontSize: 12.5, color: SUBTEXT, marginTop: 14, textAlign: "center", lineHeight: 1.5 }}>"Not now" opens Vaulted with your bank details hidden.</div>
      </div>
    </div>
  );
}

// Turning two-step on: add Vaulted to Google Authenticator, then type the code it shows.
function TwoStepSetup({ onDone, onCancel }) {
  const [f, setF] = useState(null);   // {id, qr, secret, uri}
  const [code, setCode] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [showQr, setShowQr] = useState(false);
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        // A half-finished set-up from before would block a new one: clear it first.
        const l = await supabase.auth.mfa.listFactors();
        for (const x of ((l.data && l.data.all) || [])) if (x.status !== "verified") await supabase.auth.mfa.unenroll({ factorId: x.id });
        const { data, error } = await supabase.auth.mfa.enroll({ factorType: "totp", friendlyName: "Vaulted", issuer: "Vaulted" });
        if (error) throw error;
        const svg = String((data.totp && data.totp.qr_code) || "").replace(/^data:image\/svg\+xml;utf-8,/, "");
        if (alive) setF({ id: data.id, qr: svg ? "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg) : null, secret: data.totp.secret, uri: data.totp.uri });
      } catch (e) { if (alive) setErr((e && e.message) || "Couldn't start two-step"); }
    })();
    return () => { alive = false; };
  }, []);
  const verify = async (value) => {
    const c = String(value != null ? value : code).replace(/\D/g, "");
    if (!f || busy) return;
    if (c.length !== 6) { setErr("Enter the 6 digits"); return; }
    setBusy(true); setErr("");
    const { error } = await supabase.auth.mfa.challengeAndVerify({ factorId: f.id, code: c });
    setBusy(false);
    if (error) { setCode(""); setErr(/invalid|expired|incorrect/i.test(error.message || "") ? "That code didn't work. Try the one showing now." : (error.message || "Couldn't check the code")); return; }
    haptic("success");
    onDone();
  };
  const cancel = async () => { haptic(); if (f) { try { await supabase.auth.mfa.unenroll({ factorId: f.id }); } catch (e) {} } onCancel(); };
  const copy = async () => { try { await navigator.clipboard.writeText(f.secret); setCopied(true); setTimeout(() => setCopied(false), 2000); } catch (e) {} };
  const small = { fontSize: 13, color: SUBTEXT, lineHeight: 1.55 };
  const step = { fontSize: 13.5, fontWeight: 700, color: "#e8eaf0", margin: "2px 0 6px" };
  if (err && !f) return <div><div style={{ ...small, color: "#ff6b8a" }}>{err}</div><button onClick={onCancel} style={{ ...lnkStyle, marginTop: 8 }}>Close</button></div>;
  if (!f) return <div style={small}>Setting up…</div>;
  return (
    <div>
      <div style={step}>1. Add Vaulted to Google Authenticator</div>
      <a href={f.uri} onClick={() => haptic()} style={{ display: "block", textAlign: "center", textDecoration: "none", background: "#4a9eff", borderRadius: 8, color: "#000", fontSize: 13.5, fontWeight: 700, padding: "11px" }}>Open Google Authenticator</a>
      <div style={{ ...small, marginTop: 8 }}>If that doesn't open it: in Google Authenticator tap <b>+</b> → <b>Enter a setup key</b>, call it Vaulted, and paste this key:</div>
      <div style={{ display: "flex", gap: 6, alignItems: "center", marginTop: 6 }}>
        <code style={{ flex: 1, fontSize: 13, color: SUBTEXT, background: "#0d1117", border: "1px solid #1e2535", borderRadius: 6, padding: "7px 8px", wordBreak: "break-all", letterSpacing: 1 }}>{f.secret}</code>
        <button onClick={copy} style={miniBtn}>{copied ? "Copied" : "Copy"}</button>
      </div>
      {f.qr && <button onClick={() => setShowQr(s => !s)} style={{ ...lnkStyle, marginTop: 8 }}>{showQr ? "Hide the QR code" : "Show a QR code (to scan from another phone)"}</button>}
      {showQr && f.qr && <div style={{ background: "#fff", borderRadius: 8, padding: 10, marginTop: 8, textAlign: "center" }}><img src={f.qr} alt="QR code for Google Authenticator" style={{ width: 180, height: 180 }}/></div>}
      <div style={{ ...step, marginTop: 14 }}>2. Type the 6-digit code it shows</div>
      <input inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} placeholder="••••••" aria-label="6-digit code"
        onChange={e => { const v = e.target.value.replace(/\D/g, "").slice(0, 6); setCode(v); setErr(""); if (v.length === 6) verify(v); }}
        style={{ width: "100%", boxSizing: "border-box", background: "#0d1117", border: "1px solid " + (err ? "#ff4a6a" : "#1e2535"), borderRadius: 8, color: "#fff", fontSize: 20, letterSpacing: 6, textAlign: "center", padding: "10px", fontFamily: "inherit", outline: "none" }}/>
      {err && <div style={{ color: "#ff6b8a", fontSize: 13, marginTop: 6 }}>{err}</div>}
      <button onClick={() => verify()} disabled={busy} style={{ width: "100%", marginTop: 10, background: "#00c88c", border: "none", borderRadius: 8, color: "#000", fontSize: 13.5, fontWeight: 700, padding: "11px", cursor: "pointer", opacity: busy ? 0.7 : 1 }}>{busy ? "Checking…" : "Turn on two-step"}</button>
      <button onClick={cancel} style={{ ...lnkStyle, marginTop: 10 }}>Cancel</button>
    </div>
  );
}

// Diag → Bank & two-step. Everything bank-related starts from here; nothing is pushed at anyone.
function BankSettings({ isOwner, mfa, onMfaChanged, onEnterCode, bank, reloadBank, onWatch, onSigningIn, onUnlinked }) {
  const [st, setSt] = useState(null);          // the bank function's status
  const [busy, setBusy] = useState("");        // which button is working
  const [msg, setMsg] = useState(null);        // {ok, text}
  const [setup2fa, setSetup2fa] = useState(false);
  const [keys, setKeys] = useState({ id: "", secret: "", open: false });
  const [copied, setCopied] = useState(false);
  const aal2 = mfa.level === "aal2";
  const loadStatus = useCallback(async () => { setSt(await bankCall("status")); }, []);
  useEffect(() => { if (mfa.hasFactor) loadStatus(); }, [mfa.hasFactor, mfa.level, loadStatus]);
  const run = async (name, fn) => { if (busy) return; setBusy(name); setMsg(null); try { await fn(); } finally { setBusy(""); } };
  const saveKeys = () => run("keys", async () => {
    const r = await bankCall("config", { clientId: keys.id.trim(), clientSecret: keys.secret.trim() });
    if (r.error) { setMsg({ ok: false, text: bankErrText(r.error) }); return; }
    haptic("success");
    setKeys({ id: "", secret: "", open: false });
    setMsg({ ok: true, text: "Keys saved. Now tap Link Monzo." });
    await loadStatus();
  });
  // Monzo's sign-in opens in its own tab, so Vaulted stays here and follows along.
  const link = () => run("link", async () => {
    const r = await bankCall("link");
    if (!r.url) { setMsg({ ok: false, text: bankErrText(r.error) }); return; }
    const w = window.open(r.url, "_blank");
    if (w) { try { w.opener = null; } catch (e) {} onSigningIn(); return; }
    window.location.href = r.url;   // pop-ups blocked: go there in this window instead
    await new Promise(res => setTimeout(res, 4000));
  });
  const refresh = () => run("sync", async () => {
    const r = await bankCall("sync");
    if (r.status === "ok") { setMsg({ ok: true, text: "Up to date." }); await reloadBank(); }
    else if (r.status === "busy") setMsg({ ok: true, text: "Already updating. Give it a moment." });
    else if (r.error) setMsg({ ok: false, text: bankErrText(r.error) });
    await loadStatus();
  });
  const unlink = () => {
    if (!window.confirm("Unlink Monzo? Vaulted forgets your accounts and transactions. You can link again any time.")) return;
    run("unlink", async () => {
      const r = await bankCall("unlink");
      if (r.error) { setMsg({ ok: false, text: bankErrText(r.error) }); return; }
      if (onUnlinked) onUnlinked();
      setMsg({ ok: true, text: "Unlinked. Vaulted has forgotten your bank details." });
      await reloadBank(); await loadStatus();
    });
  };
  // Turning two-step off unlinks Monzo first: with no code left, a password alone could set up
  // a new one and get at the bank details.
  const turnOff = () => {
    const linked = !!(st && !st.error && st.linked);
    if (!window.confirm(linked ? "Turn off two-step? This also unlinks Monzo and forgets your bank details." : "Turn off two-step?")) return;
    run("off", async () => {
      if (linked) {
        const r = await bankCall("unlink");
        if (r.error) { setMsg({ ok: false, text: "Couldn't unlink Monzo, so two-step is still on. " + bankErrText(r.error) }); return; }
        if (onUnlinked) onUnlinked();
      }
      let failed = false;
      try {
        const l = await supabase.auth.mfa.listFactors();
        for (const x of ((l.data && l.data.all) || [])) { const { error } = await supabase.auth.mfa.unenroll({ factorId: x.id }); if (error) failed = true; }
        await supabase.auth.refreshSession();
      } catch (e) { failed = true; }
      setMsg(failed ? { ok: false, text: "Couldn't turn two-step off. Please try again." } : { ok: true, text: linked ? "Monzo unlinked and two-step is off." : "Two-step is off." });
      await onMfaChanged(); await reloadBank(); await loadStatus();
    });
  };
  const copyRedirect = async () => { try { await navigator.clipboard.writeText(st.redirect); setCopied(true); setTimeout(() => setCopied(false), 2000); } catch (e) {} };
  const box = { background: "#111520", border: "1px solid #1e2535", borderRadius: 8, padding: "11px 12px", marginBottom: 10 };
  const h = { fontSize: 13.5, fontWeight: 700, color: "#e8eaf0", marginBottom: 4 };
  const small = { fontSize: 13, color: SUBTEXT, lineHeight: 1.55 };
  const btn = { width: "100%", background: "#4a9eff", border: "none", borderRadius: 8, color: "#000", fontSize: 13.5, fontWeight: 700, padding: "11px", cursor: "pointer" };
  const btn2 = { flex: 1, background: "#1e2535", border: "none", borderRadius: 8, color: "#8ec5ff", fontSize: 13, fontWeight: 700, padding: "10px", cursor: "pointer" };
  const inp = { width: "100%", boxSizing: "border-box", background: "#0d1117", border: "1px solid #1e2535", borderRadius: 8, color: "#e8eaf0", fontSize: 13.5, padding: "10px 12px", fontFamily: "inherit", marginTop: 8 };
  const ready = !!(st && !st.error);
  const recent = ready && st.authorisedAt && Date.now() - Date.parse(st.authorisedAt) < 20 * 60000;
  const again = ready && st.approvedAt ? new Date(Date.parse(st.approvedAt) + 90 * DAY_MS) : null;
  const keysOk = keys.id.trim() && keys.secret.trim();
  const linkBtn = label => <button onClick={link} disabled={!!busy} style={{ ...btn, marginTop: 10, opacity: busy ? 0.7 : 1 }}>{busy === "link" ? "Opening Monzo…" : label}</button>;
  return (
    <div>
      <div style={box}>
        {!mfa.hasFactor && !setup2fa && <>
          <div style={h}>Two-step sign-in: off</div>
          <div style={small}>Needed before a bank can be linked. You'd type a code from Google Authenticator only when signing in on a new phone or after signing out.</div>
          <button onClick={() => { haptic(); setMsg(null); setSetup2fa(true); }} style={{ ...btn, marginTop: 10 }}>Turn on two-step</button>
        </>}
        {!mfa.hasFactor && setup2fa && <TwoStepSetup onDone={async () => { setSetup2fa(false); setMsg({ ok: true, text: "Two-step is on. Turning it on signs you out everywhere else, so sign back in to Vitals and Trolley (password only)." }); await onMfaChanged(); }} onCancel={() => setSetup2fa(false)}/>}
        {mfa.hasFactor && !aal2 && <>
          <div style={h}>Two-step sign-in: on</div>
          <div style={small}>Enter your code to see bank details on this phone.</div>
          <button onClick={() => { haptic(); onEnterCode(); }} style={{ ...btn, marginTop: 10 }}>Enter code</button>
        </>}
        {mfa.hasFactor && aal2 && <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10 }}>
          <div><div style={h}>Two-step sign-in: on ✓</div><div style={small}>Codes come from Google Authenticator.</div></div>
          <button onClick={turnOff} disabled={!!busy} style={lnkStyle}>Turn off</button>
        </div>}
      </div>

      {mfa.hasFactor && aal2 && <div style={box}>
        <div style={h}>🏦 Monzo</div>
        {!st && <div style={small}>Checking…</div>}
        {st && st.error && <div style={{ ...small, color: "#ff6b8a" }}>{bankErrText(st.error)} <button onClick={loadStatus} style={lnkStyle}>Try again</button></div>}
        {ready && (!st.configured || keys.open) && (st.canConfigure ? <>
          <div style={small}>One-off setup (free):</div>
          <ol style={{ ...small, paddingLeft: 18, margin: "6px 0 8px" }}>
            <li>Go to <b>developers.monzo.com</b> and sign in with your Monzo email, approving it in the Monzo app.</li>
            <li>Tap <b>Clients</b> → <b>New OAuth Client</b>. Name: Vaulted. Confidentiality: <b>Confidential</b>. Redirect URL:</li>
          </ol>
          <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
            <code style={{ flex: 1, fontSize: 12.5, color: SUBTEXT, background: "#0d1117", border: "1px solid #1e2535", borderRadius: 6, padding: "7px 8px", wordBreak: "break-all" }}>{st.redirect}</code>
            <button onClick={copyRedirect} style={miniBtn}>{copied ? "Copied" : "Copy"}</button>
          </div>
          <div style={{ ...small, marginTop: 8 }}>3. Paste the Client ID and Client secret here. They're kept on Vaulted's server only and never shown again.</div>
          <input value={keys.id} onChange={e => setKeys(k => ({ ...k, id: e.target.value }))} placeholder="Client ID (oauth2client_…)" autoCapitalize="off" autoCorrect="off" spellCheck={false} style={inp}/>
          <input type="password" value={keys.secret} onChange={e => setKeys(k => ({ ...k, secret: e.target.value }))} placeholder="Client secret" autoComplete="off" style={inp}/>
          <button onClick={saveKeys} disabled={!!busy || !keysOk} style={{ ...btn, marginTop: 10, opacity: (busy || !keysOk) ? 0.5 : 1 }}>{busy === "keys" ? "Saving…" : "Save keys"}</button>
          {st.configured && <button onClick={() => setKeys({ id: "", secret: "", open: false })} style={{ ...lnkStyle, marginTop: 10 }}>Cancel</button>}
        </> : <div style={small}>Monzo isn't set up yet.</div>)}
        {ready && st.configured && !keys.open && !st.linked && <>
          <div style={small}>{isOwner ? "Link your Monzo to see what's really left before payday, check your pay lands right, and show your pots on the Move tab." : "Optional: link your own Monzo. Only you would see it."} Read-only: Vaulted can't move money.</div>
          {linkBtn("Link Monzo")}
          <div style={{ ...small, marginTop: 8 }}>Monzo emails you a link: open it, then approve Vaulted in the Monzo app.</div>
          {st.canConfigure && <button onClick={() => setKeys(k => ({ ...k, open: true }))} style={{ ...lnkStyle, marginTop: 10 }}>Change Monzo keys</button>}
        </>}
        {ready && st.configured && !keys.open && st.linked && <>
          {st.status === "approve" && recent && <>
            <div style={small}>Waiting for you to approve Vaulted in the Monzo app.</div>
            <button onClick={() => { haptic(); onWatch(); }} style={{ ...btn, marginTop: 10 }}>I've approved it</button>
          </>}
          {st.status === "approve" && !recent && <>
            <div style={{ ...small, color: "#ffb84a" }}>Monzo wants you to approve Vaulted again (it asks every 90 days).</div>
            {linkBtn("Approve again")}
          </>}
          {st.status === "reauth" && <>
            <div style={{ ...small, color: "#ffb84a" }}>The Monzo link has stopped working.</div>
            {linkBtn("Link again")}
          </>}
          {st.status === "ok" && <>
            {bank.accounts.map(a => (
              <div key={a.account_id} style={{ display: "flex", justifyContent: "space-between", fontSize: 13.5, padding: "5px 0", borderBottom: "1px solid #1a1f2e" }}>
                <span style={{ color: SUBTEXT }}>{BANK_LABEL[a.type] || "Account"}</span>
                <span style={{ color: "#e8eaf0", fontWeight: 700 }}>{fmtS(pounds(a.balance))}</span>
              </div>
            ))}
            {st.monzoName && <div style={{ ...small, marginTop: 8 }}>Linked to {st.monzoName}'s Monzo</div>}
            <div style={{ ...small, marginTop: st.monzoName ? 2 : 8 }}>Updated {agoText(st.lastSync)}{again ? ` · Monzo will ask you to approve again around ${again.toLocaleDateString("en-GB", { day: "numeric", month: "short" })}` : ""}</div>
            {st.problem && <div style={{ ...small, color: "#ffb84a", marginTop: 4 }}>Last problem: {st.problem}</div>}
            <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
              <button onClick={refresh} disabled={!!busy} style={btn2}>{busy === "sync" ? "Updating…" : "🔄 Update now"}</button>
              <button onClick={unlink} disabled={!!busy} style={{ ...btn2, color: "#ff6b8a" }}>{busy === "unlink" ? "Unlinking…" : "Unlink"}</button>
            </div>
          </>}
          {st.status !== "ok" && <button onClick={unlink} disabled={!!busy} style={{ ...lnkStyle, marginTop: 10 }}>Unlink</button>}
        </>}
      </div>}
      {msg && <div style={{ fontSize: 13, color: msg.ok ? "#00c88c" : "#ff6b8a", lineHeight: 1.5 }}>{msg.text}</div>}
    </div>
  );
}

// Progress while linking Monzo: waits for the approval in the Monzo app, then the first fetch.
function BankLinkSheet({ sheet, aal2, onEnterCode, onClose }) {
  const r = sheet.result || {};
  let icon = "🏦", title = "Linking Monzo", body, button = null;
  if (sheet.phase === "signin") body = "In the Monzo page that opened: enter your email, open the link Monzo emails you, then approve Vaulted in the Monzo app. Vaulted carries on by itself.";
  else if (sheet.phase === "wait" && !aal2) { body = "Enter your two-step code to finish linking."; button = ["Enter code", onEnterCode]; }
  else if (sheet.phase === "wait") body = sheet.busy ? "Approved ✓ Fetching your accounts and history…" : "Now open the Monzo app and approve Vaulted (fingerprint or PIN). This carries on by itself.";
  else if (sheet.phase === "done") {
    icon = "✅"; title = "Monzo linked";
    const since = r.fullHistory && r.from ? " back to " + new Date(r.from).toLocaleDateString("en-GB", { month: "short", year: "numeric" }) : "";
    body = `${r.accounts || 0} account${r.accounts === 1 ? "" : "s"} · ${Number(r.added || 0).toLocaleString("en-GB")} transactions${since}.`;
    button = ["Done", onClose];
  } else { icon = "⚠️"; title = "Monzo"; body = sheet.msg || BANK_RETURN.error; button = ["Close", onClose]; }
  return (
    <div style={{ position: "fixed", inset: 0, zIndex: 400, background: "#000a", display: "flex", alignItems: "flex-end", justifyContent: "center" }}>
      <div role="dialog" aria-label={title} style={{ width: "100%", maxWidth: 520, background: "#141824", borderTop: "1px solid #2a3050", borderRadius: "16px 16px 0 0", padding: "20px 18px calc(22px + env(safe-area-inset-bottom))", boxSizing: "border-box", textAlign: "center" }}>
        <div style={{ fontSize: 34 }}>{icon}</div>
        <div style={{ fontSize: 16, fontWeight: 800, color: "#e8eaf0", marginTop: 6 }}>{title}</div>
        <div style={{ fontSize: 13.5, color: SUBTEXT, marginTop: 8, lineHeight: 1.55 }}>{body}</div>
        {((sheet.phase === "wait" && aal2) || sheet.phase === "signin") && <div style={{ fontSize: 12.5, color: SUBTEXT, marginTop: 10 }}>Checking every few seconds…</div>}
        {button && <button onClick={() => { haptic(); button[1](); }} style={{ width: "100%", marginTop: 16, background: "#4a9eff", border: "none", borderRadius: 10, color: "#000", fontSize: 14, fontWeight: 700, padding: "13px", cursor: "pointer" }}>{button[0]}</button>}
        {(sheet.phase === "wait" || sheet.phase === "signin") && <button onClick={() => { haptic(); onClose(); }} style={{ ...lnkStyle, marginTop: 14 }}>Hide</button>}
      </div>
    </div>
  );
}

// Monzo's notices for Home: two-step lock, link needing attention, the joint account running short,
// and the wage that just landed. What's really left is in Finance › Overview (MoneySummary).
// The short alert's ✕ hides it until payday, unless the account gets more than £1 shorter since.
function BankCards({ left, pay, locked, attention, onDismissPay, onUnlock, onOpenBank, shortSeen, onDismissShort }) {
  const shortHidden = r => !!(shortSeen && left && left.next && shortSeen.id === r.id
    && shortSeen.payday === localISO(left.next) && -r.left <= shortSeen.amount + 100);
  const card = { background: "#141824", borderRadius: 12, border: "1px solid #1e2535", padding: "13px 14px", marginBottom: 12 };
  const lab = { fontSize: 12.5, color: SUBTEXT, fontWeight: 600, letterSpacing: 0.5, textTransform: "uppercase" };
  const dshort = d => d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
  let payBox = null;
  if (pay) {
    const ref = pay.slipNet != null ? pay.slipNet : pay.est ? pay.est.net : null;
    const diff = ref == null ? null : Math.round((pay.landed - ref) * 100) / 100;
    const match = diff != null && Math.abs(diff) <= 1;
    const what = pay.slipNet != null ? "your payslip" : "Vaulted's estimate";
    payBox = (
      <div style={{ ...card, border: "1px solid " + (diff == null ? "#1e2535" : match ? "#1a4030" : "#4a3a1a") }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 8 }}>
          <div style={lab}>💷 Pay landed · {dshort(pay.when)}</div>
          <button onClick={onDismissPay} aria-label="Dismiss" style={{ background: "none", border: "none", color: SUBTEXT, fontSize: 15, cursor: "pointer", padding: "0 2px", lineHeight: 1 }}>✕</button>
        </div>
        <div style={{ fontSize: 24, fontWeight: 800, color: "#e8eaf0", marginTop: 4 }}>{fmt(pay.landed)}</div>
        {pay.payer && <div style={{ fontSize: 12.5, color: SUBTEXT, marginTop: 2 }}>from {pay.payer}</div>}
        {ref != null && <div style={{ fontSize: 13.5, marginTop: 8, color: match ? "#00c88c" : "#ffb84a", fontWeight: 600 }}>
          {match ? `✓ Matches ${what}` : `${fmt(Math.abs(diff))} ${diff > 0 ? "more" : "less"} than ${what}`} <span style={{ color: SUBTEXT, fontWeight: 500 }}>({fmt(ref)})</span>
        </div>}
        {pay.slipNet == null && pay.est && !pay.est.complete && <div style={{ fontSize: 12.5, color: SUBTEXT, marginTop: 4 }}>The estimate is missing some timesheet days.</div>}
      </div>
    );
  }
  return (<>
    {locked && <div onClick={onUnlock} style={{ ...card, display: "flex", alignItems: "center", gap: 10, cursor: "pointer" }}>
      <span style={{ fontSize: 18 }}>🔒</span>
      <div style={{ flex: 1, fontSize: 13.5, color: SUBTEXT }}>Enter your two-step code to see your Monzo balance</div>
      <span style={{ fontSize: 12.5, color: "#4a9eff", fontWeight: 700 }}>Unlock →</span>
    </div>}
    {attention && <div onClick={onOpenBank} style={{ ...card, background: "#1a1500", border: "1px solid #ffb84a", display: "flex", alignItems: "center", gap: 10, cursor: "pointer" }}>
      <span style={{ fontSize: 18 }}>🏦</span>
      <div style={{ flex: 1, fontSize: 13.5, color: "#ffb84a" }}>{attention}</div>
    </div>}
    {left && left.rows.filter(r => r.shortAt && r.type === "uk_retail_joint" && !shortHidden(r)).map(r => (   // the joint account only
      <div key={"short" + r.id} data-short="1" style={{ ...card, background: "#1a0a0a", border: "1px solid #ff4a6a", display: "flex", alignItems: "flex-start", gap: 10 }}>
        <span style={{ fontSize: 18 }}>⚠️</span>
        <div style={{ flex: 1 }}>
          <div style={{ fontSize: 13.5, fontWeight: 700, color: "#ff6b8a" }}>{r.label} account is {fmt(pounds(-r.left))} short before payday</div>
          <div style={{ fontSize: 13, color: SUBTEXT, marginTop: 3, lineHeight: 1.5 }}>
            {r.balance < 0
              ? `It's already ${fmt(pounds(-r.balance))} overdrawn, with ${fmt(pounds(r.dueTotal))} still to go out.`
              : `${r.shortAt.name} (${fmt(pounds(r.shortAt.amount))})${r.shortAt.due ? " on " + dshort(r.shortAt.due) : ""} is the first payment it won't cover${r.comeTotal > 0 ? ", even " + onceIn(r.come) : ""}.`}
          </div>
        </div>
        {onDismissShort && <button aria-label="Hide until payday" onClick={() => { haptic(); onDismissShort({ id: r.id, payday: localISO(left.next), amount: Math.round(-r.left) }); }}
          style={{ background: "none", border: "none", color: SUBTEXT, fontSize: 16, cursor: "pointer", padding: "2px 4px", lineHeight: 1 }}>✕</button>}
      </div>
    ))}
    {payBox}
  </>);
}

// Joint account check: both payday transfers against the split, and whether the joint account
// covers what's still to go out of it before the next payday.
// The joint account's pots and what's in each (balances only: Monzo's goals aren't shown).
function PotsCard({ pots }) {
  if (!pots || !pots.length) return null;
  const card = { background: "#141824", borderRadius: 12, border: "1px solid #1e2535", padding: "13px 14px", marginBottom: 12 };
  const lab = { fontSize: 12.5, color: SUBTEXT, fontWeight: 600, letterSpacing: 0.5, textTransform: "uppercase" };
  return (
    <div data-pots="1" style={card}>
      <div style={lab}>🏦 Joint pots</div>
      <div style={{ marginTop: 6 }}>
        {pots.map((p, i) => (
          <div key={p.name + i} style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 8, padding: "7px 0", borderTop: i ? "1px solid #1a1f2e" : "none" }}>
            <span style={{ fontSize: 15, color: SUBTEXT, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{p.name}</span>
            <span style={{ fontSize: 16, fontWeight: 700, color: "#e8eaf0", flexShrink: 0 }}>{fmt(pounds(p.balance))}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
// ── Home and its sections (v1.28.0) ───────────────────────────────────────────────────────────
// Line icons, 24×24, drawn with the stroke.
const ICON = {
  gear: "M12 9a3 3 0 1 0 0 6a3 3 0 1 0 0-6z M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z",
  finance: "M17 20H7c1.5-1 2.5-3 2.5-5V8.5A3.5 3.5 0 0 1 16 7 M6.5 13h7",
  budget: "M9 6h11M9 12h11M9 18h11 M4 6h.01M4 12h.01M4 18h.01",
  calc: "M7 2h10a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2z M9 6h6 M9 11h.01M12 11h.01M15 11h.01M9 15h.01M12 15h.01M15 15h.01M9 18h6",
  settle: "M7 7h12l-3-3 M17 17H5l3 3",
  clock: "M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18z M12 7v5l3 2",
  file: "M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z M14 2v6h6 M8 13h8M8 17h5",
  shield: "M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z",
  zap: "M13 2L3 14h9l-1 8 10-12h-9l1-8z",
  gift: "M4 8h16a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z M12 8v13 M19 12v7a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-7 M7.5 8a2.5 2.5 0 0 1 0-5C11 3 12 8 12 8s1-5 4.5-5a2.5 2.5 0 0 1 0 5",
  home: "M3 10.5L12 3l9 7.5 M5 9.5V21h14V9.5 M10 21v-6h4v6",
  chevR: "M9 6l6 6-6 6",
  chevL: "M15 6l-6 6 6 6",
  chat: "M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z",
  send: "M22 2L11 13 M22 2l-7 20-4-9-9-4 20-7z",
  close: "M18 6L6 18 M6 6l12 12",
  card: "M3 5h18a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z M1 10h22 M5 15h4",
  music: "M9 18V5l12-2v13 M3 18a3 3 0 1 0 6 0a3 3 0 1 0-6 0z M15 16a3 3 0 1 0 6 0a3 3 0 1 0-6 0z",
  car: "M19 17h2c.6 0 1-.4 1-1v-3c0-.9-.7-1.7-1.5-1.9C18.7 10.6 16 10 16 10s-1.3-1.4-2.2-2.3c-.5-.4-1.1-.7-1.8-.7H5c-.6 0-1.1.4-1.4.9l-1.4 2.9A3.7 3.7 0 0 0 2 12v4c0 .6.4 1 1 1h2 M9 17h6 M5 17a2 2 0 1 0 4 0a2 2 0 1 0-4 0z M15 17a2 2 0 1 0 4 0a2 2 0 1 0-4 0z",
};
function LineIcon({ d, size = 20, color = SUBTEXT, width = 1.9 }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={width} strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
      <path d={d}/>
    </svg>
  );
}
const FINANCE_ICON = { "Budget": ICON.budget, "Pay Calc": ICON.calc, "Settle Up": ICON.settle, "Timesheet": ICON.clock, "Payslips": ICON.file, "Cards": ICON.card };
// Each section's icon, its colour and the tint behind it.
const SECTION_LOOK = {
  Policies: { icon: ICON.shield, color: "#9d93ff", tint: "rgba(124,111,255,0.16)" },
  Energy:   { icon: ICON.zap,    color: "#ffb84a", tint: "rgba(255,184,74,0.14)" },
  Gifts:    { icon: ICON.gift,   color: "#ff8aa3", tint: "rgba(255,107,138,0.14)" },
  Move:     { icon: ICON.home,   color: "#00c88c", tint: "rgba(0,200,140,0.14)" },
  Spotify:  { icon: ICON.music,  color: "#1ed760", tint: "rgba(30,215,96,0.14)" },
  Car:      { icon: ICON.car,    color: "#ff8c4a", tint: "rgba(255,140,74,0.14)" },
};
// Finance's pages, as tabs under the top bar (two rows when the hidden ones are shown).
function FinanceTabs({ tabs, tab, onGo }) {
  const cols = tabs.length <= 5 ? tabs.length : Math.ceil(tabs.length / 2);
  return (
    <div role="tablist" aria-label="Finance" style={{ display: "grid", gridTemplateColumns: "repeat(" + cols + ", minmax(0, 1fr))", gap: 6, marginTop: 10 }}>
      {tabs.map(t => {
        const on = t === tab;
        return (
          <button key={t} role="tab" aria-selected={on} onClick={() => { if (!on) onGo(t); }} style={{
            minHeight: 44, minWidth: 0, borderRadius: 10, background: on ? "rgba(74,158,255,0.14)" : "#141824",
            border: "1px solid " + (on ? "#4a9eff" : "#1e2535"), color: on ? "#4a9eff" : SUBTEXT, fontFamily: "inherit",
            fontSize: cols >= 5 ? 11 : 12, fontWeight: 700, padding: "0 1px", cursor: "pointer", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis",
          }}>{t}</button>
        );
      })}
    </div>
  );
}
// Cards (Finance, Hollie's phone only; v1.35.0): her credit cards and their limits, which she adds and
// removes herself (nothing is added for her), and the total credit available under them. Kept in her
// own app_settings row (cards: [{id, name, limit}]), which only her login can read.
const cardLimitOf = v => { const t = String(v == null ? "" : v).replace(/[£,\s]/g, ""); if (!t) return null; const n = Number(t); return Number.isFinite(n) && n >= 0 && n < 1e7 ? Math.round(n * 100) / 100 : null; };
function CardsPage({ cards, onChange }) {
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [limit, setLimit] = useState("");
  const [editing, setEditing] = useState(null);   // the card whose limit is being changed
  const list = Array.isArray(cards) ? cards.filter(c => c && c.id != null) : [];
  const total = list.reduce((t, c) => t + (Number(c.limit) || 0), 0);
  const money = v => "£" + (Number(v) || 0).toLocaleString("en-GB", { minimumFractionDigits: 0, maximumFractionDigits: 2 });
  const inp = { width: "100%", boxSizing: "border-box", background: "#1e2535", border: "1px solid #2a3050", borderRadius: 8, color: "#e8eaf0", fontSize: 15, padding: "10px 11px", fontFamily: "inherit" };
  const ok = name.trim() && cardLimitOf(limit) != null;
  const add = () => {
    if (!ok) return;
    haptic();
    onChange([...list, { id: Date.now(), name: name.trim().slice(0, 40), limit: cardLimitOf(limit) }]);
    setName(""); setLimit(""); setAdding(false);
  };
  const remove = c => { if (!window.confirm("Remove " + c.name + "?")) return; haptic(); onChange(list.filter(x => x.id !== c.id)); };
  const setLimitOf = (c, v) => {
    setEditing(null);
    const n = cardLimitOf(v);
    if (n == null || n === Number(c.limit)) return;
    onChange(list.map(x => (x.id === c.id ? { ...x, limit: n } : x)));
  };
  const row = { display: "flex", alignItems: "center", gap: 10, padding: "11px 14px", borderBottom: "1px solid #1e2535" };
  return (
    <div style={{ background: "#141824", border: "1px solid #1e2535", borderRadius: 12, overflow: "hidden", marginTop: 12 }}>
      <div style={{ ...row, fontSize: 14, fontWeight: 800, color: "#e8eaf0" }}>💳 Credit cards</div>
      {list.map(c => (
        <div key={c.id} style={row}>
          <span style={{ flex: 1, minWidth: 0, fontSize: 14.5, fontWeight: 700, color: "#e8eaf0", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{c.name}</span>
          {editing === c.id
            ? <input autoFocus inputMode="decimal" defaultValue={c.limit} aria-label={"Credit limit for " + c.name}
                onBlur={e => setLimitOf(c, e.target.value)} onKeyDown={e => { if (e.key === "Enter") e.target.blur(); }}
                style={{ ...inp, width: 120, padding: "7px 9px", textAlign: "right" }}/>
            : <button onClick={() => setEditing(c.id)} aria-label={"Change the limit for " + c.name}
                style={{ background: "none", border: "none", padding: 0, cursor: "pointer", textAlign: "right", fontFamily: "inherit" }}>
                <div style={{ fontSize: 15, fontWeight: 800, color: "#8ec5ff" }}>{money(c.limit)}</div>
                <div style={{ fontSize: 12, color: SUBTEXT }}>limit</div>
              </button>}
          <button onClick={() => remove(c)} aria-label={"Remove " + c.name}
            style={{ background: "none", border: "none", color: SUBTEXT, fontSize: 17, cursor: "pointer", padding: "4px 2px", fontFamily: "inherit" }}>✕</button>
        </div>
      ))}
      {!list.length && !adding && <div style={{ ...row, fontSize: 13.5, color: SUBTEXT }}>No cards yet.</div>}
      {adding
        ? <div style={{ ...row, flexDirection: "column", alignItems: "stretch", gap: 8 }}>
            <input autoFocus value={name} onChange={e => setName(e.target.value)} placeholder="Card name" maxLength={40} style={inp} aria-label="Card name"/>
            <input value={limit} onChange={e => setLimit(e.target.value)} placeholder="Credit limit £" inputMode="decimal" style={inp} aria-label="Credit limit"
              onKeyDown={e => { if (e.key === "Enter") add(); }}/>
            <div style={{ display: "flex", gap: 8 }}>
              <button onClick={add} disabled={!ok} style={{ flex: 1, background: "#4a9eff", border: "none", borderRadius: 8, color: "#fff", fontSize: 14, fontWeight: 700, padding: "10px", cursor: ok ? "pointer" : "default", opacity: ok ? 1 : 0.5, fontFamily: "inherit" }}>Add card</button>
              <button onClick={() => { setAdding(false); setName(""); setLimit(""); }} style={{ flex: 1, background: "#1e2535", border: "none", borderRadius: 8, color: SUBTEXT, fontSize: 14, padding: "10px", cursor: "pointer", fontFamily: "inherit" }}>Cancel</button>
            </div>
          </div>
        : <button onClick={() => { haptic(); setAdding(true); }} style={{ ...row, width: "100%", background: "none", border: "none", borderBottom: "1px solid #1e2535", color: "#4a9eff", fontSize: 14, fontWeight: 700, cursor: "pointer", fontFamily: "inherit" }}>+ Add card</button>}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 10, padding: "13px 14px", background: "#10151f" }}>
        <span style={{ fontSize: 13.5, fontWeight: 700, color: SUBTEXT }}>Total credit available</span>
        <span style={{ fontSize: 18, fontWeight: 800, color: "#00c88c" }}>{money(total)}</span>
      </div>
    </div>
  );
}
// Home's Finance card: opens on Overview; a button for each of its other pages.
function FinanceCard({ pages, sub, onOpen, onGo }) {
  const tile = { minWidth: 0, minHeight: 56, background: "#0d1117", border: "1px solid #1e2535", borderRadius: 10, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 5, padding: "6px 2px", cursor: "pointer", fontFamily: "inherit" };
  return (
    <div data-finance="1" style={{ background: "#141824", border: "1px solid #1e2535", borderRadius: 14, padding: "12px 14px 14px", marginBottom: 12 }}>
      <button onClick={onOpen} style={{ width: "100%", display: "flex", alignItems: "center", gap: 12, minHeight: 44, background: "none", border: "none", padding: 0, cursor: "pointer", fontFamily: "inherit", textAlign: "left" }}>
        <span style={{ width: 40, height: 40, borderRadius: 12, background: "rgba(74,158,255,0.14)", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
          <LineIcon d={ICON.finance} size={22} color="#4a9eff"/>
        </span>
        <span style={{ flex: 1, display: "flex", flexDirection: "column", minWidth: 0 }}>
          <span style={{ fontSize: 17, fontWeight: 700, color: "#e8eaf0" }}>Finance</span>
          <span style={{ fontSize: 12.5, color: SUBTEXT }}>{sub}</span>
        </span>
        <LineIcon d={ICON.chevR} size={18} width={2}/>
      </button>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(" + pages.length + ", minmax(0, 1fr))", gap: 6, marginTop: 10 }}>
        {pages.map(t => (
          <button key={t} onClick={() => onGo(t)} style={tile}>
            <LineIcon d={FINANCE_ICON[t] || ICON.file} size={18} color="#4a9eff"/>
            <span style={{ fontSize: pages.length > 4 ? 11 : 12, fontWeight: 700, color: "#e8eaf0", whiteSpace: "nowrap" }}>{t}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
// Home's other sections, two to a row (an odd one out takes the whole row), each with a line from it.
function SectionTiles({ tiles, onGo }) {
  return (
    <div data-sections="1" style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 10, marginBottom: 12 }}>
      {tiles.map((s, i) => {
        const look = SECTION_LOOK[s.t] || SECTION_LOOK.Policies;
        const wide = tiles.length % 2 === 1 && i === tiles.length - 1;
        return (
          <button key={s.t} onClick={() => onGo(s.t)} style={{
            gridColumn: wide ? "1 / -1" : "auto", minWidth: 0, minHeight: wide ? 64 : 76, background: "#141824", border: "1px solid #1e2535",
            borderRadius: 14, padding: 12, display: "flex", alignItems: "center", gap: 10, cursor: "pointer", fontFamily: "inherit", textAlign: "left",
          }}>
            <span style={{ width: 36, height: 36, borderRadius: 11, background: look.tint, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
              <LineIcon d={look.icon} color={look.color}/>
            </span>
            <span style={{ display: "flex", flexDirection: "column", minWidth: 0, flex: 1 }}>
              <span style={{ fontSize: 15, fontWeight: 700, color: "#e8eaf0" }}>{s.t}</span>
              {s.sub && <span style={{ fontSize: 12.5, color: SUBTEXT, lineHeight: 1.35 }}>{s.sub}</span>}
            </span>
            {wide && <LineIcon d={ICON.chevR} size={18} width={2}/>}
          </button>
        );
      })}
    </div>
  );
}
// Finance › Overview's first card: what's really left before payday (from Monzo, the first account
// big), when payday is (Glyn taps it to set a payday by hand), and two figures under a line. "Still
// to go" opens each account's sums and the Budget payments still to come out before payday.
function MoneySummary({ left, payday, onPayday, stats }) {
  const [open, setOpen] = useState(false);
  const lab = { fontSize: 12.5, color: SUBTEXT, fontWeight: 600, letterSpacing: 0.5, textTransform: "uppercase" };
  const small = { fontSize: 12.5, color: SUBTEXT, marginTop: 2, lineHeight: 1.45 };
  const rows = left && left.rows ? left.rows : [];
  const main = rows[0] || null;
  const n = rows.reduce((s, r) => s + r.due.length, 0);
  const days = payday.days;
  const tone = r => (r.left >= 0 ? "#00c88c" : "#ff4a6a");
  const when = days <= 0 ? "Payday today" : days === 1 ? "Payday tomorrow"
    : "Payday " + payday.date.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long" }) + " · " + days + " days";
  const paydayEl = (content, style) => onPayday
    ? <button onClick={onPayday} style={{ ...style, display: "block", background: "none", border: "none", padding: 0, cursor: "pointer", fontFamily: "inherit", textAlign: "left" }}>{content}</button>
    : <div style={style}>{content}</div>;
  return (
    <div data-summary="1" style={{ background: "#141824", borderRadius: 14, border: "1px solid #1e2535", padding: "14px 16px", marginBottom: 12 }}>
      <div style={lab}>{main ? "Left until payday" : "Next payday"}</div>
      {main ? <>
        <div style={{ display: "flex", alignItems: "baseline", gap: 8, marginTop: 4, flexWrap: "wrap" }}>
          <span style={{ fontSize: 30, fontWeight: 800, letterSpacing: -0.5, color: tone(main) }}>{fmtS(pounds(main.left))}</span>
          {rows.length > 1 && <span style={{ fontSize: 13, color: SUBTEXT, fontWeight: 600 }}>{main.label}</span>}
        </div>
        {paydayEl(when, { fontSize: 13.5, color: SUBTEXT, marginTop: 2 })}
      </> : <>
        {paydayEl(days <= 0 ? "Today" : days === 1 ? "Tomorrow" : payday.date.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "short" }),
          { fontSize: 24, fontWeight: 800, color: "#e8eaf0", marginTop: 4 })}
        {days > 1 && <div style={{ fontSize: 13.5, color: SUBTEXT, marginTop: 2 }}>in {days} days</div>}
      </>}
      {rows.slice(1).map(r => (
        <div key={r.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 8, marginTop: 8 }}>
          <span style={{ fontSize: 13, color: SUBTEXT, fontWeight: 600 }}>{r.label}</span>
          <span style={{ fontSize: 17, fontWeight: 800, color: tone(r) }}>{fmtS(pounds(r.left))}</span>
        </div>
      ))}
      {rows.filter(r => r.comeTotal > 0).map(r => (
        <div key={"c" + r.id} data-come="1" style={small}>+ {fmt(pounds(r.comeTotal))} from {r.come.map(c => c.who).join(" and ")}, not in yet{rows.length > 1 ? " (" + r.label + ")" : ""}</div>
      ))}
      {main && <button onClick={() => { haptic(); setOpen(o => !o); }} aria-expanded={open} style={{ display: "block", background: "none", border: "none", padding: "8px 0 0", margin: 0, color: "#4a9eff", fontSize: 13, cursor: "pointer", fontFamily: "inherit", textAlign: "left" }}>
        {open ? "▾" : "▸"} {n ? `${n} Budget payment${n === 1 ? "" : "s"} still to go` : "Nothing in your Budget left to go out before payday"}
      </button>}
      {open && rows.map(r => (
        <div key={"d" + r.id} style={{ marginTop: 6 }}>
          {rows.length > 1 && <div style={{ fontSize: 12, color: SUBTEXT, fontWeight: 700, textTransform: "uppercase", letterSpacing: 0.5, margin: "6px 0 2px" }}>{r.label}</div>}
          <div style={small}>{fmtS(pounds(r.balance))} now − {fmt(pounds(r.dueTotal))} still to go</div>
          {r.unlisted > 0 && <div data-unlisted="1" style={small}>{fmt(pounds(r.unlisted))} already taken that Monzo hasn't listed yet{r.taken.length ? " (" + r.taken.map(d => d.name).join(", ") + ")" : ""}, so not counted again</div>}
          {r.due.map(d => (
            <div key={d.key} style={{ display: "flex", justifyContent: "space-between", gap: 8, fontSize: 13, padding: "3px 0" }}>
              <span style={{ color: SUBTEXT, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}><span style={{ color: d.late ? "#ffb84a" : SUBTEXT }}>{d.due ? d.due.toLocaleDateString("en-GB", { day: "numeric", month: "short" }) : "No date"}</span> {d.name}{d.pot && <span style={{ color: SUBTEXT }}> · into {d.pot} pot</span>}</span>
              <span style={{ color: "#e8eaf0", fontWeight: 600, flexShrink: 0 }}>{fmt(pounds(d.amount))}</span>
            </div>
          ))}
        </div>
      ))}
      {stats && stats.length > 0 && <>
        <div style={{ height: 1, background: "#1e2535", margin: "12px 0 10px" }}/>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(" + stats.length + ", minmax(0, 1fr))", gap: 10 }}>
          {stats.map(st => (
            <div key={st.label} style={{ minWidth: 0 }}>
              <div style={lab}>{st.label}</div>
              <div style={{ fontSize: 19, fontWeight: 700, color: st.color, marginTop: 3 }}>{st.value}</div>
              {st.sub && <div style={{ fontSize: 12.5, color: SUBTEXT, marginTop: 1 }}>{st.sub}</div>}
            </div>
          ))}
        </div>
      </>}
    </div>
  );
}
// ── Ask Vaulted: the chat (v1.29.0) ──────────────────────────────────────────────────────────
// Claude (Sonnet 5.5, with web search) through /api/claude as source "chat", sent a summary of the
// figures this phone shows (chatContext in App) and the last few messages. The conversation is kept
// on this phone. A weekly allowance (ai_chat_allowance) spreads the Claude credit to its expiry.
const CHAT_KEEP = 40;   // messages kept on the phone
const CHAT_SEND = 12;   // the most recent ones sent with each question
const CHAT_SYSTEM = who => `You're Ask Vaulted, the assistant inside Vaulted, the money app Glyn and Hollie use for their household (pay, budget, bills, the joint account, policies, energy, gifts and their planned move). You're talking to ${who}.
- Answer in British English with £, short and plain: the answer first, in a few lines; a short list only when it helps.
- For their money, use the figures below and do the sums carefully. If something isn't there, say so instead of guessing.
- For anything that changes (rates, prices, news, rules), search the web and say where it came from.
- You're not a financial adviser: give the facts and the options, and say when it's worth asking someone qualified.
- Don't bring up the TV licence unless asked.
Vaulted's figures right now:`;
const hostOf = url => { try { return new URL(url).hostname.replace(/^www\./, ""); } catch (e) { return "link"; } };
// Asks the chat. Returns {text, sources} or, when this week's allowance is used up, {blocked}.
async function askChat(system, messages) {
  const resp = await fetch(API_PROXY, {
    method: "POST",
    headers: { ...(await authHeaders()), "x-vaulted-source": "chat" },
    body: JSON.stringify({ model: "claude-sonnet-5-5", thinking: { type: "between_tools" }, max_tokens: 4000, system, messages, web_search: true }),
  });
  let data = null;
  try { data = await resp.json(); } catch (e) {}
  try { window.dispatchEvent(new Event("vaulted-ai-used")); } catch (e) {}
  const err = data && data.error;
  if (resp.status === 429 && err && err.type === "chat_allowance") return { blocked: err.allowance || { pacing: true, allowed: false, reason: "week" } };
  const msg = err ? String(err.message || (typeof err === "string" ? err : "")) : "";
  if (/credit balance/i.test(msg)) throw new Error("The Claude credit has run out, so the chat can't answer.");
  if (!resp.ok || !data || err) throw new Error("Couldn't get an answer" + (msg ? " (" + msg.slice(0, 120) + ")" : "") + ". Try again in a moment.");
  const blocks = Array.isArray(data.content) ? data.content : [];
  // The answer: the text after the last web search (what came before is "I'll look that up").
  let from = 0;
  blocks.forEach((b, i) => { if (b && (b.type === "web_search_tool_result" || b.type === "server_tool_use")) from = i + 1; });
  let text = blocks.slice(from).filter(b => b && b.type === "text").map(b => b.text || "").join("").trim();
  if (!text) text = blocks.filter(b => b && b.type === "text").map(b => b.text || "").join("").trim();
  const seen = new Set(), sources = [];
  blocks.forEach(b => (b && Array.isArray(b.citations) ? b.citations : []).forEach(c => {
    if (c && c.url && !seen.has(c.url)) { seen.add(c.url); sources.push({ url: c.url, title: c.title || "" }); }
  }));
  return { text: text + (data.stop_reason === "max_tokens" ? "\n\n(That answer was cut short.)" : ""), sources };
}
// An answer as text, with **bold**, bullet and numbered lines, headings and [links](https://…).
function ChatText({ text }) {
  const inline = (s, k) => {
    const out = [];
    const re = /\*\*([^*]+)\*\*|\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/;
    let rest = s, i = 0, m;
    while ((m = rest.match(re))) {
      if (m.index > 0) out.push(rest.slice(0, m.index));
      out.push(m[1] != null
        ? <b key={k + "b" + i++}>{m[1]}</b>
        : <a key={k + "a" + i++} href={m[3]} target="_blank" rel="noopener noreferrer" style={{ color: "#4a9eff" }}>{m[2]}</a>);
      rest = rest.slice(m.index + m[0].length);
    }
    if (rest) out.push(rest);
    return out;
  };
  const parts = [];
  let list = null;
  String(text || "").split("\n").forEach(ln => {
    const b = ln.match(/^\s*(?:[-*•]|\d+[.)])\s+(.*)$/);
    if (b) { (list = list || []).push(b[1]); return; }
    if (list) { parts.push({ list }); list = null; }
    parts.push({ line: ln.replace(/^#+\s*/, ""), head: /^#+\s/.test(ln) });
  });
  if (list) parts.push({ list });
  return (
    <div style={{ fontSize: 14.5, lineHeight: 1.5, color: "#e8eaf0", overflowWrap: "anywhere" }}>
      {parts.map((p, i) => p.list
        ? <ul key={i} style={{ margin: "4px 0", paddingLeft: 20 }}>{p.list.map((x, j) => <li key={j} style={{ margin: "2px 0" }}>{inline(x, i + "-" + j)}</li>)}</ul>
        : !p.line.trim() ? <div key={i} style={{ height: 8 }}/>
        : <div key={i} style={{ fontWeight: p.head ? 700 : 400 }}>{inline(p.line, "l" + i)}</div>)}
    </div>
  );
}
// The chat: full screen over the page, kept above the phone's keyboard.
function ChatSheet({ storageKey, context, suggestions, onClose }) {
  const [msgs, setMsgs] = useState(() => { const m = load(storageKey, []); return Array.isArray(m) ? m : []; });
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [allow, setAllow] = useState(null);
  const [sure, setSure] = useState(false);
  const [vv, setVv] = useState(() => ({ h: window.visualViewport ? window.visualViewport.height : window.innerHeight, top: 0 }));
  const listRef = useRef(null);
  useEffect(() => { save(storageKey, msgs.slice(-CHAT_KEEP)); }, [msgs, storageKey]);
  const loadAllow = useCallback(() => {
    Promise.resolve(supabase.rpc("ai_chat_allowance")).then(({ data, error }) => { if (!error && data) setAllow(data); }).catch(() => {});
  }, []);
  useEffect(() => { loadAllow(); }, [loadAllow]);
  useEffect(() => {
    const v = window.visualViewport;
    if (!v) return;
    const on = () => setVv({ h: v.height, top: v.offsetTop });
    on();
    v.addEventListener("resize", on); v.addEventListener("scroll", on);
    return () => { v.removeEventListener("resize", on); v.removeEventListener("scroll", on); };
  }, []);
  useEffect(() => { const el = listRef.current; if (el) el.scrollTop = el.scrollHeight; }, [msgs.length, busy, err]);
  useEffect(() => { if (!sure) return; const t = setTimeout(() => setSure(false), 3000); return () => clearTimeout(t); }, [sure]);
  const blocked = !!(allow && allow.pacing && allow.allowed === false);
  const resets = allow && allow.resets_at ? new Date(allow.resets_at).toLocaleDateString("en-GB", { weekday: "long" }) : "Monday";
  const until = allow && allow.expires_on ? new Date(allow.expires_on + "T00:00:00").toLocaleDateString("en-GB", { day: "numeric", month: "long" }) : "it expires";
  const allowLine = !allow || !allow.pacing ? null
    : blocked ? (allow.reason === "expired" ? "The Claude credit has expired."
      : allow.reason === "low" ? "The Claude credit that's left is kept for reading payslips and policies."
      : "This week's chat is used up. It starts again on " + resets + ", so the credit lasts until " + until + ".")
    : allow.questions_left > 99 ? "Plenty of questions left this week"
    : "About " + allow.questions_left + " question" + (allow.questions_left === 1 ? "" : "s") + " left this week";
  const send = async q0 => {
    const q = String(q0 != null ? q0 : input).trim();
    if (!q || busy || blocked) return;
    haptic();
    const before = msgs, next = [...msgs, { role: "user", text: q, at: Date.now() }];
    setMsgs(next); setInput(""); setBusy(true); setErr("");
    try {
      // The last few messages, starting with a question, with any run from one side joined up.
      const recent = next.slice(-CHAT_SEND);
      while (recent.length && recent[0].role !== "user") recent.shift();
      const history = recent.reduce((a, m) => {
        const l = a[a.length - 1];
        if (l && l.role === m.role) l.content += "\n\n" + m.text; else a.push({ role: m.role, content: m.text });
        return a;
      }, []);
      const r = await askChat(context(), history);
      if (r.blocked) { setAllow(r.blocked); setMsgs(before); setInput(q); }
      else setMsgs(m => [...m, { role: "assistant", text: r.text || "Sorry, I didn't get an answer to that.", sources: r.sources, at: Date.now() }]);
    } catch (e) { setErr(e.message || "Couldn't get an answer."); }
    setBusy(false);
    loadAllow();
  };
  const iconBtn = { width: 44, height: 44, borderRadius: 12, background: "#141824", border: "1px solid #1e2535", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer", padding: 0, color: SUBTEXT, flexShrink: 0, fontFamily: "inherit" };
  return (
    <div role="dialog" aria-label="Ask Vaulted" data-chat="1" style={{ position: "fixed", left: 0, right: 0, top: vv.top, height: vv.h, zIndex: 400, background: "#0d0f14", color: "#e8eaf0", display: "flex", flexDirection: "column", fontFamily: "'DM Sans','Segoe UI',sans-serif" }}>
      <style>{"[data-chat] textarea::placeholder{color:#a8e0ff;opacity:0.7}"}</style>
      <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "10px 14px", borderBottom: "1px solid #1e2535", flexShrink: 0 }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 18, fontWeight: 800 }}>Ask Vaulted</div>
          {allowLine && <div style={{ fontSize: 12.5, color: blocked ? "#ffb84a" : SUBTEXT, lineHeight: 1.4 }}>{allowLine}</div>}
        </div>
        {msgs.length > 0 && <button onClick={() => { haptic(); if (sure) { setMsgs([]); setErr(""); setSure(false); } else setSure(true); }}
          style={{ ...iconBtn, width: "auto", padding: "0 12px", fontSize: 13.5, fontWeight: 700, color: sure ? "#ff6b8a" : SUBTEXT }}>{sure ? "Clear all?" : "Clear"}</button>}
        <button aria-label="Close" onClick={onClose} style={iconBtn}><LineIcon d={ICON.close} size={18} width={2.2}/></button>
      </div>
      <div ref={listRef} style={{ flex: 1, overflowY: "auto", overscrollBehavior: "contain", padding: "14px 12px" }}>
        {!msgs.length && (
          <div style={{ textAlign: "center", padding: "18px 6px" }}>
            <div style={{ fontSize: 15.5, fontWeight: 700 }}>Ask about your money, or anything else</div>
            <div style={{ fontSize: 13, color: SUBTEXT, marginTop: 6, lineHeight: 1.5 }}>It knows what Vaulted shows you, and can look things up online.</div>
            <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 16 }}>
              {suggestions.map(s => (
                <button key={s} onClick={() => send(s)} disabled={blocked || busy} style={{ minHeight: 44, background: "#141824", border: "1px solid #1e2535", borderRadius: 12, color: "#e8eaf0", fontSize: 14, padding: "10px 12px", cursor: "pointer", textAlign: "left", fontFamily: "inherit", opacity: blocked ? 0.5 : 1 }}>{s}</button>
              ))}
            </div>
          </div>
        )}
        {msgs.map((m, i) => m.role === "user" ? (
          <div key={i} style={{ display: "flex", justifyContent: "flex-end", marginBottom: 10 }}>
            <div style={{ maxWidth: "85%", background: "rgba(74,158,255,0.16)", border: "1px solid rgba(74,158,255,0.35)", borderRadius: "14px 14px 4px 14px", padding: "9px 12px", fontSize: 14.5, lineHeight: 1.45, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{m.text}</div>
          </div>
        ) : (
          <div key={i} style={{ marginBottom: 12, background: "#141824", border: "1px solid #1e2535", borderRadius: "14px 14px 14px 4px", padding: "10px 12px", maxWidth: "92%" }}>
            <ChatText text={m.text}/>
            {m.sources && m.sources.length > 0 && (
              <div style={{ marginTop: 8, fontSize: 12.5, color: SUBTEXT, lineHeight: 1.6 }}>
                Sources: {m.sources.slice(0, 5).map((s, j) => <React.Fragment key={j}>{j ? " · " : ""}<a href={s.url} target="_blank" rel="noopener noreferrer" style={{ color: "#4a9eff" }}>{hostOf(s.url)}</a></React.Fragment>)}
              </div>
            )}
          </div>
        ))}
        {busy && <div style={{ fontSize: 13.5, color: SUBTEXT, padding: "2px 4px" }}>Thinking…</div>}
        {err && <div style={{ fontSize: 13.5, color: "#ff6b8a", padding: "2px 4px", lineHeight: 1.45 }}>{err}</div>}
      </div>
      <form onSubmit={e => { e.preventDefault(); send(); }} style={{ display: "flex", gap: 8, alignItems: "flex-end", padding: "10px 12px", paddingBottom: "calc(10px + env(safe-area-inset-bottom))", borderTop: "1px solid #1e2535", flexShrink: 0 }}>
        <textarea value={input} onChange={e => setInput(e.target.value)} disabled={blocked} aria-label="Your question"
          rows={Math.min(5, Math.max(1, input.split("\n").length))}
          placeholder={blocked ? "Back on " + resets : "Ask about your money, or anything"}
          onKeyDown={e => { if (e.key === "Enter" && !e.shiftKey && !(e.nativeEvent && e.nativeEvent.isComposing)) { e.preventDefault(); send(); } }}
          style={{ flex: 1, minWidth: 0, resize: "none", minHeight: 44, boxSizing: "border-box", background: "#141824", border: "1px solid #1e2535", borderRadius: 12, color: "#e8eaf0", fontSize: 15, lineHeight: 1.4, padding: "11px 12px", fontFamily: "inherit", outline: "none" }}/>
        <button type="submit" aria-label="Send" disabled={busy || blocked || !input.trim()} style={{ ...iconBtn, background: input.trim() && !busy && !blocked ? "#4a9eff" : "#141824", border: "1px solid " + (input.trim() && !busy && !blocked ? "#4a9eff" : "#1e2535") }}>
          <LineIcon d={ICON.send} size={19} color={input.trim() && !busy && !blocked ? "#0d0f14" : SUBTEXT}/>
        </button>
      </form>
    </div>
  );
}
function JointCard({ check, me = "glyn" }) {
  if (!check) return null;
  const card = { background: "#141824", borderRadius: 12, border: "1px solid #1e2535", padding: "13px 14px", marginBottom: 12 };
  const lab = { fontSize: 12.5, color: SUBTEXT, fontWeight: 600, letterSpacing: 0.5, textTransform: "uppercase" };
  const dshort = d => d.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
  // A week before payday (v1.30.0) it shows that payday instead: each share, to pay in, ticked when it lands.
  const ahead = !!check.ahead;
  // Ticked only when the transfer matches the share to the penny (a 50/50 split can come to half a
  // penny, so 1p either way still matches); any other gap is shown, under £1 in pence ("50p").
  const gap = p => (p < 100 ? Math.round(p) + "p" : fmt(pounds(p)));
  // whose: "your", or "his" / "her" for the other one.
  const line = (who, got, want, whose) => {
    const diff = got - want;
    const ok = got > 0 && Math.abs(diff) <= 1;
    const note = !got ? (ahead ? "To pay in" : check.late ? "Not seen yet" : "Not in yet")
      : ok ? "✓ " + whose + " share"
      : gap(Math.abs(diff)) + (diff > 0 ? " more" : " less") + " than " + whose + " share";
    const shown = got || (ahead ? want : 0);
    return (
      <div key={who} style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 8, padding: "5px 0" }}>
        <span style={{ fontSize: 13.5, color: SUBTEXT, fontWeight: 600 }}>{who}</span>
        <span style={{ textAlign: "right" }}>
          <span style={{ fontSize: 14, fontWeight: 800, color: shown ? "#e8eaf0" : SUBTEXT }}>{shown ? fmt(pounds(shown)) : "—"}</span>
          <span style={{ display: "block", fontSize: 12.5, fontWeight: 600, color: !got ? (check.late ? "#ffb84a" : SUBTEXT) : ok ? "#00c88c" : "#ffb84a" }}>{note}{got ? (ok ? "" : " (" + fmt(pounds(want)) + ")") : ahead ? "" : " (" + fmt(pounds(want)) + ")"}</span>
        </span>
      </div>
    );
  };
  const r = check.row;
  return (
    <div data-joint="1" style={card}>
      <div style={lab}>🤝 Joint account · payday {ahead ? check.payday.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" }) : dshort(check.payday)}</div>
      {ahead && <div style={{ fontSize: 12.5, color: SUBTEXT, marginTop: 4 }}>For {check.month.toLocaleDateString("en-GB", { month: "long" })}'s bills</div>}
      <div style={{ marginTop: 6 }}>
        {line(ahead ? "Glyn" : "Glyn in", check.glyn, check.want.glyn, me === "glyn" ? "your" : "his")}
        {line(ahead ? "Hollie" : "Hollie in", check.hollie, check.want.hollie, me === "hollie" ? "your" : "her")}
      </div>
      {r && <div style={{ borderTop: "1px solid #1a1f2e", marginTop: 6, paddingTop: 8, fontSize: 13, lineHeight: 1.5 }}>
        {r.left >= 0
          ? <span style={{ color: "#00c88c", fontWeight: 600 }}>{r.dueTotal > 0 ? `✓ Covers the ${fmt(pounds(r.dueTotal))} still to go, with ${fmt(pounds(r.left))} spare` : `✓ Nothing else due before payday · ${fmt(pounds(r.left))} spare`}{r.comeTotal > 0 ? " " + onceIn(r.come) : ""}</span>
          : <span style={{ color: "#ff6b8a", fontWeight: 700 }}>⚠ {fmt(pounds(-r.left))} short of the {fmt(pounds(r.dueTotal))} still to go{r.comeTotal > 0 ? ", even " + onceIn(r.come) : ""}</span>}
      </div>}
    </div>
  );
}

// Home (v1.30.0): your share of the joint bills for a payday (see shareTarget). Tap for Finance › Overview.
function ShareCard({ share, onOpen }) {
  const s = share;
  const day = s.pd.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
  const mon = s.month.toLocaleDateString("en-GB", { month: "long" });
  const gap = p => (p < 100 ? Math.round(p) + "p" : fmt(pounds(p)));
  const diff = s.got - s.want, ok = s.got > 0 && Math.abs(diff) <= 1;
  const when = s.days === 0 ? "today" : s.days === 1 ? "tomorrow" : s.days > 1 ? "in " + s.days + " days" : null;
  const tail = s.got > 0
    ? (ok ? ["✓ in", "#00c88c"] : [fmt(pounds(s.got)) + " in, " + gap(Math.abs(diff)) + (diff > 0 ? " more" : " less"), "#ffb84a"])
    : s.days < 0 ? (s.late ? ["not seen yet", "#ffb84a"] : ["not in yet", SUBTEXT])
    : when ? [when, SUBTEXT] : null;
  return (
    <button data-share="1" onClick={onOpen} style={{ width: "100%", display: "block", textAlign: "left", fontFamily: "inherit", cursor: "pointer",
      background: "#141824", border: "1px solid " + (s.late ? "#ffb84a" : "#1e2535"), borderRadius: 14, padding: "13px 14px", marginBottom: 12 }}>
      <div style={{ fontSize: 12.5, color: SUBTEXT, fontWeight: 600, letterSpacing: 0.5, textTransform: "uppercase" }}>🤝 Your share · payday {day}</div>
      <div style={{ fontSize: 26, fontWeight: 800, color: "#e8eaf0", marginTop: 4 }}>{fmt(pounds(s.want))}</div>
      <div style={{ fontSize: 12.5, fontWeight: 600, color: SUBTEXT, marginTop: 2 }}>For {mon}'s joint bills{tail && <span style={{ color: tail[1] }}> · {tail[0]}</span>}</div>
    </button>
  );
}

// ── Policies (v1.20.0; several documents at once and Budget links v1.21.0) ────────────────────
// Insurance, energy, broadband and anything else with an end or renewal date, with their
// documents. Glyn's only: the policies table and the private "policies" bucket need a two-step
// (aal2) session, like the Monzo data. Documents are read by Claude through /api/claude, several
// at a time, and sorted into policies. A policy can be linked to a Budget bill: bill_ref is the
// bill's key like the Monzo links ("s:<id>" shared, "g:<id>" personal), and bill_part marks a
// bill that covers other things too (one Utility Warehouse bill for several services, say).
const POLICY_KINDS = [
  { k: "car",       l: "Car insurance",           e: "🚗", rule: "insure" },
  { k: "home",      l: "Home insurance",          e: "🏠", rule: "insure" },
  { k: "boiler",    l: "Boiler & home emergency", e: "🔥", rule: "insure" },
  { k: "pet",       l: "Pet insurance",           e: "🐶", rule: "pet" },
  { k: "energy",    l: "Energy",                  e: "⚡", rule: "energy" },
  { k: "broadband", l: "Broadband & TV",          e: "🌐", rule: "telecom" },
  { k: "mobile",    l: "Mobile",                  e: "📱", rule: "telecom" },
  { k: "breakdown", l: "Breakdown cover",         e: "🛟", rule: "insure" },
  { k: "travel",    l: "Travel insurance",        e: "✈️", rule: "insure" },
  { k: "life",      l: "Life insurance",          e: "❤️", rule: "check" },
  { k: "gadget",    l: "Gadget or warranty",      e: "🔧", rule: "check" },
  { k: "mortgage",  l: "Mortgage",                e: "🏦", rule: "mortgage" },
  { k: "finance",   l: "Car finance or loan",     e: "💳", rule: "ends" },
  { k: "mot",       l: "MOT",                     e: "🔩", rule: "mot" },
  { k: "cartax",    l: "Car tax",                 e: "🚘", rule: "due" },
  { k: "tv",        l: "TV licence",              e: "📺", rule: "due" },
  { k: "other",     l: "Other",                   e: "📄", rule: "check" },
];
const POLICY_KIND = Object.fromEntries(POLICY_KINDS.map(x => [x.k, x]));
// When to act on each kind: how many days before the end date, and what to say.
const POLICY_RULES = {
  insure:   { days: 27,  soon: "Get quotes from", now: "Get quotes now",
              tip: "Quotes are usually cheapest 3–4 weeks before it renews, so check before it renews by itself." },
  pet:      { days: 28,  soon: "Check the renewal price from", now: "Check the renewal price",
              tip: "A new insurer may not cover anything your pet's already been treated for, so check that before switching." },
  energy:   { days: 49,  soon: "Switch window opens", now: "In the switch window",
              tip: "No exit fees in the last 49 days of a fixed deal. When it ends you go onto the standard rate unless you pick a new deal." },
  telecom:  { days: 30,  soon: "Haggle or switch from", now: "Haggle or switch now",
              tip: "Prices usually go up once a contract ends. Your provider has to tell you 10–40 days before the end." },
  mortgage: { days: 183, soon: "Look at new deals from", now: "Look at new deals",
              tip: "Start looking about 6 months before the fixed rate ends." },
  mot:      { days: 30,  soon: "Book from", now: "Book the MOT",
              tip: "You can have the MOT up to a month (minus a day) early and keep the same renewal date." },
  due:      { days: 14,  soon: "Renew from", now: "Renew now", tip: "" },
  check:    { days: 30,  soon: "Check from", now: "Check before it renews", tip: "" },
};
const POLICY_PERIOD = { month: "a month", year: "a year", once: "one-off" };
const POLICY_PERIOD_SHORT = { month: "/mo", year: "/yr", once: "" };
const POLICY_DOC_WORD = { policy: "Policy", renewal: "Renewal", contract: "Contract", statement: "Statement", terms: "Terms", other: "Document" };
const POLICY_READ_MAX = 3 * 1024 * 1024;   // read together up to this much (/api/claude takes 4.5 MB once encoded)
const POLICY_FILE_MAX = 20 * 1024 * 1024;  // the bucket's limit
const POLICY_MAX_FILES = 10;               // at once
const policyFiles = () => supabase.storage.from("policies");
const policiesMissing = error => {
  if (!error) return false;
  const msg = String(error.message || error.details || "");
  return error.code === "42P01" || error.code === "PGRST205" || (/policies/.test(msg) && /could not find|does not exist|schema cache/i.test(msg));
};
// Days from a to b (YYYY-MM-DD), counted in UTC so clock changes don't matter.
const isoUTC = s => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10));
const isoDaysBetween = (a, b) => Math.round((isoUTC(b) - isoUTC(a)) / DAY_MS);
const isoAddDays = (s, n) => new Date(isoUTC(s) + n * DAY_MS).toISOString().slice(0, 10);
const policyDay = (s, withYear = true) => s ? new Date(s + "T00:00:00").toLocaleDateString("en-GB", withYear ? { day: "numeric", month: "short", year: "numeric" } : { day: "numeric", month: "short" }) : "";
const policyDayNear = (s, today) => policyDay(s, s.slice(0, 4) !== today.slice(0, 4));
const policyMonthLabel = mk => MONTHS[Number(mk.slice(5, 7)) - 1] + " " + mk.slice(2, 4);   // "2027-01" -> "Jan 27"
const policyKindOf = p => POLICY_KIND[p && p.kind] || POLICY_KIND.other;
const policyLabel = p => (p && (p.name || p.provider)) || policyKindOf(p).l;
const policyEndWord = p => p.kind === "mortgage" ? "Fixed rate ends" : (p.kind === "mot" || p.kind === "cartax" || p.kind === "tv") ? "Due" : p.auto_renew === true ? "Renews" : "Ends";
const policyDaysText = d => d === 0 ? "today" : d === 1 ? "tomorrow" : d <= 60 ? `in ${d} days` : d < 700 ? `in about ${Math.round(d / 30.4)} months` : `in about ${Math.round(d / 365)} years`;
function policyStatus(p, today) {
  const rule = POLICY_RULES[policyKindOf(p).rule] || null;
  if (!p.end_date) return { k: "none", rule };
  const days = isoDaysBetween(today, p.end_date);
  const from = rule ? isoAddDays(p.end_date, -rule.days) : null;
  if (days < 0) return { k: "ended", days, from, rule };
  if (rule && today >= from) return { k: "act", days, from, rule };
  return { k: "later", days, from, rule };
}
const policyPerYear = (price, period) => price == null || !isFinite(price) ? null : period === "month" ? price * 12 : period === "year" ? price : null;
// The last two prices (per year), for the rise or fall since last time.
function policyPriceChange(p) {
  const h = (Array.isArray(p.prices) ? p.prices : []).filter(x => policyPerYear(Number(x.price), x.period) != null);
  if (h.length < 2) return null;
  const a = h[h.length - 2], b = h[h.length - 1];
  const ya = policyPerYear(Number(a.price), a.period), yb = policyPerYear(Number(b.price), b.period);
  if (!ya || ya === yb) return null;
  return { from: a, to: b, diffYear: yb - ya, pct: Math.round((yb - ya) / ya * 100) };
}
// Adds a price to the history (oldest first) when it's new; a change on the same day replaces it.
function policyNextPrices(prev, price, period, date, from) {
  const list = Array.isArray(prev) ? [...prev] : [];
  if (price == null || !period) return list;
  const last = list[list.length - 1];
  if (last && Number(last.price) === price && last.period === period) return list;
  if (last && last.date === date) list[list.length - 1] = { date, price, period, from: from || last.from || null };
  else list.push({ date, price, period, from: from || null });
  return list;
}
const policyNorm = s => String(s || "").replace(/[^a-z0-9]/gi, "").toUpperCase();
// The saved policy a newly read document belongs to: same policy number, or the only one of the
// same kind from the same provider.
function policyMatch(list, read) {
  if (!read) return null;
  const n = policyNorm(read.policy_number);
  if (n.length >= 4) {
    const live = list.find(p => !p.archived && policyNorm(p.policy_number) === n);
    if (live) return live;
  }
  const prov = String(read.provider || "").trim().toLowerCase();
  if (!prov) return null;
  const same = list.filter(p => !p.archived && p.kind === read.kind && p.provider &&
    (p.provider.toLowerCase().includes(prov) || prov.includes(p.provider.toLowerCase())));
  return same.length === 1 ? same[0] : null;
}
// Two detail labels about the same thing ("Excess" / "Policy excess", "Unoccupied limit" /
// "Unoccupancy limit"), but not "Excess" / "Property damage excess".
const DETAIL_FILLER = new Set(["the", "and", "for", "per", "your", "you", "policy", "limit", "limits", "amount", "total", "cover", "covered"]);
const detailTokens = s => new Set(String(s || "").toLowerCase().replace(/[^a-z0-9 ]+/g, " ").split(/\s+/)
  .filter(w => w.length >= 3 && !DETAIL_FILLER.has(w)).map(w => w.replace(/s$/, "").slice(0, 6)));
function sameDetail(a, b) {
  const x = detailTokens(a), y = detailTokens(b);
  if (!x.size || !y.size) return String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
  if (x.size !== y.size) return false;
  for (const t of x) if (!y.has(t)) return false;
  return true;
}
const detailVal = s => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
// New details into a policy's: the same fact updates (or, from general terms, is left), a fact
// already there under another name is skipped, and there are never more than `max`.
function policyMergeDetails(existing, incoming, replace = true, max = 20) {
  const out = existing.map(d => ({ ...d }));
  for (const d of incoming) {
    if (!d.label || !d.value) continue;
    const i = out.findIndex(x => sameDetail(x.label, d.label));
    if (i >= 0) { if (replace) out[i] = { label: out[i].label, value: d.value }; continue; }
    const v = detailVal(d.value), dt = detailTokens(d.label);
    if (v && out.some(x => detailVal(x.value) === v && [...detailTokens(x.label)].some(t => dt.has(t)))) continue;
    if (out.length >= max) continue;
    out.push({ ...d });
  }
  return out;
}
const POLICY_FIELDS = ["provider", "name", "policy_number", "cover", "start_date", "end_date", "price", "price_period", "payment", "phone", "website", "notes"];
const policyEmptyForm = (kind = "other") => ({ kind, provider: "", name: "", policy_number: "", cover: "", start_date: "", end_date: "",
  price: "", price_period: "month", payment: "", auto_renew: null, phone: "", website: "", details: [], notes: "", archived: false });
const policyFormOf = p => ({ ...policyEmptyForm(p.kind || "other"),
  ...Object.fromEntries(POLICY_FIELDS.map(k => [k, p[k] == null ? "" : String(p[k])])),
  price: p.price == null || !isFinite(Number(p.price)) ? "" : Number(p.price).toFixed(2),
  price_period: p.price_period || "month", auto_renew: p.auto_renew == null ? null : !!p.auto_renew, archived: !!p.archived,
  details: (Array.isArray(p.details) ? p.details : []).map(d => ({ label: String((d && d.label) || ""), value: String((d && d.value) || "") })) });
const policyFormFromRead = read => !read ? policyEmptyForm() : ({ ...policyEmptyForm(read.kind),
  ...Object.fromEntries(POLICY_FIELDS.filter(k => k !== "notes").map(k => [k, read[k] || ""])),
  price_period: read.price_period || "month", auto_renew: read.auto_renew, details: read.details.map(d => ({ ...d })) });
// Documents read into a saved policy: what they say wins, the rest is kept. From general terms
// only (a policy wording, say) nothing that's already filled in changes.
function policyMergeRead(form, read, termsOnly = false) {
  if (!read) return form;
  const out = { ...form, details: form.details.map(d => ({ ...d })) };
  ["policy_number", "cover", "start_date", "end_date", "price", "payment", "phone", "website"].forEach(k => { if (read[k] && (!termsOnly || !out[k])) out[k] = read[k]; });
  ["provider", "name"].forEach(k => { if (!out[k] && read[k]) out[k] = read[k]; });
  if (read.price && read.price_period && (!termsOnly || !form.price)) out.price_period = read.price_period;
  if (read.auto_renew !== null && (!termsOnly || out.auto_renew === null)) out.auto_renew = read.auto_renew;
  out.details = policyMergeDetails(out.details, read.details, !termsOnly);
  return out;
}
// What Claude read, tidied: only known kinds, real dates, a number for the price.
function policyCleanRead(r) {
  const s = v => (v == null ? "" : String(v)).trim();
  const d = v => /^\d{4}-\d{2}-\d{2}$/.test(s(v)) && !isNaN(Date.parse(s(v))) ? s(v) : "";
  const pn = parseFloat(s(r.price).replace(/[^0-9.]/g, ""));
  const kind = s(r.kind).toLowerCase(), per = s(r.price_period).toLowerCase();
  return {
    kind: POLICY_KIND[kind] ? kind : "other",
    provider: s(r.provider), name: s(r.name), policy_number: s(r.policy_number), cover: s(r.cover),
    start_date: d(r.start_date), end_date: d(r.end_date),
    price: isFinite(pn) && pn > 0 ? (Math.round(pn * 100) / 100).toFixed(2) : "",
    price_period: POLICY_PERIOD[per] ? per : "",
    payment: s(r.payment), auto_renew: r.auto_renew === true ? true : r.auto_renew === false ? false : null,
    phone: s(r.phone), website: s(r.website),
    details: policyMergeDetails([], (Array.isArray(r.details) ? r.details : []).map(x => ({ label: s(x && x.label), value: s(x && x.value) })), false, 12),
  };
}
// Two reads of the same policy (from separate batches): the first's details win, gaps filled.
function policyFillRead(a, b) {
  if (!a) return b;
  if (!b) return a;
  const out = { ...a };
  Object.keys(b).forEach(k => { if (k !== "details" && (out[k] === "" || out[k] == null)) out[k] = b[k]; });
  out.details = policyMergeDetails(a.details, b.details, false, 14);
  return out;
}
function policyReadPrompt(n, onePolicy, known) {
  return `${n === 1 ? "This is a document" : `These are ${n} documents, numbered in order,`} about UK household policies or deals: insurance, boiler cover, energy, broadband, TV, mobile, a mortgage or finance agreement, an MOT, or similar. ${onePolicy ? "They're all for the same policy." : n === 1 ? "" : "They may be for one policy or several."} Pull out what someone would want to keep. Return ONLY valid JSON, no markdown, in exactly this shape:
{"doc_types":[""],"doc_names":[""],"policies":[{"files":[1],"kind":"","provider":"","name":"","policy_number":"","cover":"","start_date":"","end_date":"","price":0,"price_period":"","payment":"","auto_renew":null,"phone":"","website":"","details":[{"label":"","value":""}]}]}

doc_types: one per document, in order: policy (schedule, certificate, welcome letter), renewal (renewal notice or invitation), contract (contract summary or agreement made out to the customer), statement (a bill or statement), terms (general terms and conditions, policy wording, IPID or key facts, price lists or brochures that aren't made out to the customer), or other.
doc_names: one per document, in order: a short plain name for finding it again, at most 25 characters, with the year or month it covers where there is one, e.g. "Policy schedule 2026–27", "Renewal letter 2027", "Bill Nov 2026", "Annual statement 2025–26", "Key facts (IPID)", "Policy booklet", "Direct Debit notice 2026", "Application answers 2023". No provider name, no file extension.
policies: one per policy or deal${onePolicy ? " (here exactly one, holding every document)" : ""}. files lists the document numbers that belong to it, and every document goes in exactly one. A policy's schedule, certificate, wording and terms, and the pages of one letter, go together.
kind: one of car, home, boiler, pet, energy, broadband, mobile, breakdown, travel, life, gadget, mortgage, finance, mot, cartax, tv, other. home = buildings and/or contents insurance only. boiler = boiler cover, home emergency or central heating cover. broadband includes landline, TV packages and TV streaming subscriptions such as Sky, Virgin TV or Netflix. tv = the TV licence only. finance = car finance or a loan. cartax = vehicle tax.
provider: the company the customer deals with, e.g. "Admiral", "Octopus Energy", "BT". The brand name, not a parent company or underwriter.
name: what it's for in 1-4 words, e.g. the car's make and model ("Kia Sportage"), the pet's name, "Home", "Electricity & gas", "Fibre broadband".
policy_number: the policy, account, agreement or customer reference you'd quote when calling them, taken only from a document made out to the customer. Prefer the policy number over a customer number.
cover: one short sentence on the cover or deal, e.g. "Comprehensive, protected no-claims bonus" or "12-month fixed tariff, electricity and gas".
start_date and end_date: when this cover, contract or fixed deal starts and ends, as YYYY-MM-DD, from the customer's own documents only. end_date is the renewal date, or the end of the minimum term or fixed rate; for an MOT it's the expiry date. For a renewal notice, give the NEW period's dates.
price: what the customer pays now, as a number, from their own documents only. Never use example prices, tariffs or packages from general terms, price lists or brochures: use 0 if the customer's own price isn't shown. For a renewal notice, the NEW price. If paid monthly, the monthly amount with price_period "month"; if paid yearly, the yearly total with "year"; a single payment for something one-off (like single-trip travel insurance) is "once".
payment: how it's paid, e.g. "Direct Debit, monthly" or "Paid in full by card".
auto_renew: true if it says it renews automatically, false if it says it won't, null if it doesn't say.
phone: the main customer services number (the claims number if that's the only one). website: their website, e.g. "admiral.com".
details: up to 10 useful facts with short labels: the customer's own specifics first (Excess, Car reg, No-claims, Drivers, Pet, Vet fees limit, Rebuild sum, Contents sum, Tariff, Unit rate, Standing charge, Exit fee, Speed, Minimum term, Price rise, Interest rate, Balance, Last year's price, Mileage), then the most important limits or exclusions from the terms. Never two details about the same thing. Leave out regulatory and company boilerplate: FCA numbers, the ombudsman, governing law, company addresses, complaints procedures. Never include the customer's application answers or anything about their health, anywhere: date of birth, height, weight, smoking, alcohol, medical conditions, family medical history, occupation or lifestyle questions.${known ? `\nThe policy already has these details: ${known}. In details, give only facts that aren't there yet or have changed, using the same label for a changed one.` : ""}
Use "" for anything that isn't in the documents. Return the JSON only.`;
}
// One request to Claude for some documents (up to POLICY_READ_MAX between them).
async function readPolicyChunk(preps, onePolicy, known) {
  const content = [];
  for (let i = 0; i < preps.length; i++) {
    const p = preps[i];
    if (!p.b64) p.b64 = await blobToBase64(p.blob);
    content.push({ type: "text", text: "Document " + (i + 1) + ": " + p.name });
    content.push(p.mime === "application/pdf"
      ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: p.b64 } }
      : { type: "image", source: { type: "base64", media_type: p.mime, data: p.b64 } });
  }
  content.push({ type: "text", text: policyReadPrompt(preps.length, onePolicy, known) });
  // Opus 5.5 always thinks first, and max_tokens covers the thinking as well as the answer.
  const { data } = await askClaude({ ...AI_POLICY, max_tokens: 16000, messages: [{ role: "user", content }] }, "policy");
  const raw = aiText(data);
  const m = raw.match(/\{[\s\S]*\}/);
  if (!m) throw new Error("no details came back");
  const j = JSON.parse(m[0]);
  const n = preps.length;
  const types = Array.from({ length: n }, (_, i) => { const t = String((Array.isArray(j.doc_types) ? j.doc_types : [])[i] || "").toLowerCase(); return POLICY_DOC_WORD[t] ? t : "other"; });
  const names = Array.from({ length: n }, (_, i) => policyDocName((Array.isArray(j.doc_names) ? j.doc_names : [])[i]));
  const list = Array.isArray(j.policies) ? j.policies : (j.kind ? [{ ...j, files: preps.map((_, i) => i + 1) }] : []);
  const policies = list.map(p => ({ files: (Array.isArray(p.files) ? p.files : []).map(x => parseInt(x, 10) - 1).filter(x => x >= 0 && x < n), read: policyCleanRead(p) }));
  return { types, names, policies };
}
// A document's name as Claude gave it, tidied (house style: short, no ".pdf"), or "" if none.
function policyDocName(v) {
  const s = String(v == null ? "" : v).replace(/\.(pdf|jpe?g|png|webp)$/i, "").replace(/\s+/g, " ").trim();
  return s.length > 40 ? s.slice(0, 40).trim() : s;
}
// A file's own name without its extension, for when Claude didn't name it.
const policyFileLabel = n => String(n || "Document").replace(/\.(pdf|jpe?g|png|webp|gif|bmp)$/i, "").trim() || "Document";
// Reads documents and sorts them into policies: [{idx: [file indexes], read | null, why}], and the
// type of each file. Read together where they fit in one request; anything too big, or a request
// that fails, is left for filling in by hand (the files are still kept).
async function readPolicyBatch(preps, onePolicy, known) {
  const types = preps.map(() => "other");
  const names = preps.map(() => "");
  let groups = [];
  const big = [], fit = [];
  preps.forEach((p, i) => (p.mime === "application/pdf" && p.blob.size > POLICY_READ_MAX ? big : fit).push(i));
  const chunks = [];
  let cur = [], size = 0;
  for (const i of fit) {
    const s = preps[i].blob.size;
    if (cur.length && size + s > POLICY_READ_MAX) { chunks.push(cur); cur = []; size = 0; }
    cur.push(i); size += s;
  }
  if (cur.length) chunks.push(cur);
  const take = (chunk, res) => {
    res.types.forEach((t, j) => { types[chunk[j]] = t; });
    (res.names || []).forEach((nm, j) => { names[chunk[j]] = nm; });
    const placed = new Set();
    res.policies.forEach(pol => {
      const idx = pol.files.map(j => chunk[j]).filter(i => !placed.has(i));
      idx.forEach(i => placed.add(i));
      if (idx.length) groups.push({ idx, read: pol.read, why: "" });
    });
    chunk.forEach(i => { if (!placed.has(i)) groups.push({ idx: [i], read: null, why: "Claude couldn't tell what " + preps[i].name + " is for, so fill in the details yourself." }); });
  };
  // A file Claude won't open (damaged, locked or not really a PDF) makes the whole request fail
  // with a 400, so then each file is read on its own and only the bad one is left to fill in.
  const badFile = e => /^API 400\b/.test(String((e && e.message) || "")) || /pdf|document|image|media/i.test(String((e && e.message) || ""));
  for (const chunk of chunks) {
    try {
      take(chunk, await readPolicyChunk(chunk.map(i => preps[i]), onePolicy, known));
    } catch (e) {
      console.error("Policy read failed:", e);
      if (chunk.length > 1 && badFile(e)) {
        for (const i of chunk) {
          try { take([i], await readPolicyChunk([preps[i]], onePolicy, known)); }
          catch (e2) {
            console.error("Policy read failed for " + preps[i].name + ":", e2);
            groups.push({ idx: [i], read: null, why: badFile(e2)
              ? "Claude couldn't open " + preps[i].name + " (it may be damaged or password-protected), so fill in its details yourself. The file will still be kept."
              : "Couldn't read " + preps[i].name + " automatically (" + String((e2 && e2.message) || e2).slice(0, 90) + "), so fill in the details yourself. The file will still be kept." });
          }
        }
        continue;
      }
      const why = chunk.length === 1 && badFile(e)
        ? "Claude couldn't open " + preps[chunk[0]].name + " (it may be damaged or password-protected), so fill in its details yourself. The file will still be kept."
        : "Couldn't read it automatically (" + String((e && e.message) || e).slice(0, 90) + "), so fill in the details yourself. The file will still be kept.";
      chunk.forEach(i => groups.push({ idx: [i], read: null, why }));
    }
  }
  big.forEach(i => groups.push({ idx: [i], read: null, why: preps[i].name + " is too big to read automatically, so fill in the details yourself. The file will still be kept." }));
  // Read in separate requests but with the same policy number: one policy.
  const merged = [];
  for (const g of groups) {
    const key = g.read ? policyNorm(g.read.policy_number) : "";
    const same = key.length >= 4 ? merged.find(o => o.read && policyNorm(o.read.policy_number) === key) : null;
    if (same) { same.idx.push(...g.idx); same.read = policyFillRead(same.read, g.read); }
    else merged.push({ ...g, idx: [...g.idx] });
  }
  groups = merged;
  if (onePolicy && groups.length > 1) {
    const read = groups.reduce((a, g) => policyFillRead(a, g.read), null);
    groups = [{ idx: groups.flatMap(g => g.idx), read, why: read ? "" : groups[0].why }];
  }
  groups.forEach(g => g.idx.sort((a, b) => a - b));
  return { groups, types, names };
}
const blobToBase64 = blob => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(",")[1] || ""); r.onerror = rej; r.readAsDataURL(blob); });
// Photos are shrunk to 2000px on the long side (plenty to read a letter, and far smaller).
async function shrinkPhoto(file, max = 2000) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error("Couldn't open that photo.")); i.src = url; });
    const s = Math.min(1, max / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(img.naturalWidth * s)); c.height = Math.max(1, Math.round(img.naturalHeight * s));
    c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
    const blob = await new Promise(res => c.toBlob(res, "image/jpeg", 0.85));
    if (!blob) throw new Error("Couldn't open that photo.");
    return blob;
  } finally { URL.revokeObjectURL(url); }
}
// Where a PDF really starts. Some providers' downloads have a wrapper before "%PDF-" (L&G's had
// 881 bytes of XML): phones open them fine, but Claude rejects the whole request.
async function pdfStart(blob) {
  try {
    const head = new Uint8Array(await blob.slice(0, 65536).arrayBuffer());
    for (let i = 0; i + 4 < head.length; i++) {
      if (head[i] === 0x25 && head[i + 1] === 0x50 && head[i + 2] === 0x44 && head[i + 3] === 0x46 && head[i + 4] === 0x2d) return i;
    }
  } catch (e) {}
  return 0;
}
async function preparePolicyFile(file) {
  const name = file.name || "document";
  // The file's own type goes up with it, and some phones leave it blank: give it the right one.
  if (file.type === "application/pdf" || /\.pdf$/i.test(name)) {
    const at = await pdfStart(file);
    const blob = at > 0 ? file.slice(at, file.size, "application/pdf") : file.type === "application/pdf" ? file : new Blob([file], { type: "application/pdf" });
    return { blob, mime: "application/pdf", name: /\.pdf$/i.test(name) ? name : name + ".pdf", ext: "pdf" };
  }
  if (/^image\//.test(file.type || "") || /\.(jpe?g|png|webp|gif|bmp)$/i.test(name)) {
    const blob = await shrinkPhoto(file);
    return { blob, mime: "image/jpeg", name: name.replace(/\.[^.]+$/, "") + ".jpg", ext: "jpg" };
  }
  throw new Error("isn't a PDF or a photo");
}
const policyTrim = v => { const s = String(v == null ? "" : v).trim(); return s || null; };
const policyWebsite = w => /^https?:\/\//i.test(w) ? w : "https://" + w;

// ── Budget links ──
// The bill a policy is linked to: {bill, shared} or null.
function policyBillOf(bills, ref) {
  const m = /^([sg]):(.+)$/.exec(ref || "");
  if (!m || !bills) return null;
  const bill = ((m[1] === "s" ? bills.shared : bills.mine) || []).find(b => String(b.id) === m[2]);
  return bill ? { bill, shared: m[1] === "s" } : null;
}
// Words a bill's name might use for each kind.
const POLICY_BILL_WORDS = {
  car: ["car", "motor", "vehicle"], home: ["home", "house", "buildings", "contents"], boiler: ["boiler", "homecare", "heating", "emergency"],
  pet: ["pet", "dog", "cat"], energy: ["energy", "gas", "electric", "electricity"], broadband: ["broadband", "internet", "wifi", "fibre", "sky", "tv", "virgin"],
  mobile: ["mobile", "phone", "sim"], breakdown: ["breakdown", "recovery"], travel: ["travel", "holiday"], life: ["life"], gadget: ["gadget", "warranty"],
  mortgage: ["mortgage"], finance: ["finance", "loan"], mot: ["mot"], cartax: ["tax"], tv: ["licence", "license"], other: [],
};
const billWords = s => String(s || "").toLowerCase().replace(/[^a-z0-9 ]+/g, " ").split(/\s+/).filter(Boolean);
// How well a bill fits a policy: the provider's name or initials ("UW"), words for its kind, and
// the same monthly amount.
function policyBillScore(p, billName, amount) {
  const bw = billWords(billName);
  if (!bw.length) return 0;
  let s = 0;
  const own = new Set([...billWords(p.name), ...billWords(p.provider)].filter(w => w.length >= 3 && !["insurance", "cover", "policy", "the", "and", "plan", "home"].includes(w)));
  bw.forEach(w => { if (own.has(w)) s += 4; });
  const initials = billWords(p.provider).map(w => w[0]).join("");
  if (initials.length >= 2 && bw.includes(initials)) s += 4;
  (POLICY_BILL_WORDS[p.kind] || []).forEach(w => { if (bw.includes(w)) s += 1; });
  if (bw.includes("insurance") && /insurance/i.test(policyKindOf(p).l)) s += 1;
  if (p.price_period === "month" && p.price != null && Math.abs(amount - Number(p.price)) < 0.005) s += 5;
  return s;
}
// Every bill, best fit first: [{ref, bill, shared, amt, score}].
function policyBillChoices(p, bills, mk) {
  const all = [...((bills && bills.shared) || []).map(b => ({ ref: "s:" + b.id, bill: b, shared: true })),
    ...((bills && bills.mine) || []).map(b => ({ ref: "g:" + b.id, bill: b, shared: false }))];
  return all.map(x => { const amt = amountOf(x.bill, mk); return { ...x, amt, score: policyBillScore(p, x.bill.name, amt) }; })
    .sort((a, b) => b.score - a.score || a.bill.name.localeCompare(b.bill.name));
}
// What a new monthly price would change in the linked bill: {ref, name, part, from, to, diff, mk},
// or null when there's nothing to change. It starts from the price's start month (not before
// this month): the months before keep what they were.
function policyBudgetChange(p, bills, price, period, startDate, today) {
  if (!p || !p.bill_ref || period !== "month" || price == null) return null;
  const hit = policyBillOf(bills, p.bill_ref);
  if (!hit) return null;
  const nowKey = today.slice(0, 7);
  const mk = startDate && startDate.slice(0, 7) > nowKey ? startDate.slice(0, 7) : nowKey;
  const cur = amountOf(hit.bill, mk);
  if (p.bill_part) {
    const was = p.price_period === "month" && p.price != null ? Number(p.price) : null;
    if (was == null || Math.abs(was - price) < 0.005) return null;
    const diff = Math.round((price - was) * 100) / 100;
    return { ref: p.bill_ref, name: hit.bill.name, part: true, diff, from: cur, to: Math.round((cur + diff) * 100) / 100, mk };
  }
  if (Math.abs(cur - price) < 0.005) return null;
  return { ref: p.bill_ref, name: hit.bill.name, part: false, from: cur, to: price, mk };
}

function PoliciesPage({ user, mfa, onEnterCode, reloadTick, shared, onSharedTaken, bills, onBillAmount, onListChange, openRequest, onOpenTaken }) {
  const [state, setState] = useState("loading");    // loading | ready | locked | nofactor | missing | error
  const [list, setList] = useState([]);
  const [q, setQ] = useState("");
  const [showOld, setShowOld] = useState(false);
  const [openId, setOpenId] = useState(null);       // the policy sheet
  const [edit, setEdit] = useState(null);           // the edit / check-the-details sheet
  const [reading, setReading] = useState(null);     // "Reading <file>…"
  const [note, setNote] = useState(null);           // {ok, text} under the buttons
  const [copied, setCopied] = useState(null);       // what was just copied
  const [links, setLinks] = useState({});           // document path -> {u: signed URL, at}
  const [sure, setSure] = useState(null);           // tapped once: "del:<id>" / "doc:<id>"
  const [picker, setPicker] = useState(null);       // choosing a Budget bill: {id, ask: choice waiting for "just this / part"}
  const listRef = useRef([]);
  listRef.current = list;
  const queueRef = useRef([]);                      // the next policies to check, after the one showing
  const batchSaved = useRef(0);
  const today = localISO();
  const nowKey = today.slice(0, 7);

  const load = useCallback(async () => {
    if (!user) return;
    if (!mfa.hasFactor) { setState("nofactor"); return; }
    if (mfa.level !== "aal2") { setState("locked"); return; }
    const { data, error } = await jwtRetry(() => supabase.from("policies").select("*").eq("user_id", user.id));
    if (error) {
      if (policiesMissing(error)) { setState("missing"); return; }
      reportDbError("getPolicies", error);
      setState(s => (s === "ready" ? "ready" : "error"));   // a blip on refresh keeps what's showing
      return;
    }
    reportDbError("getPolicies", null);
    setList(data || []);
    setState("ready");
  }, [user, mfa.hasFactor, mfa.level]);
  useEffect(() => { load(); }, [load, reloadTick]);
  // Budget shows which bills have a policy: it's kept up to date from here.
  useEffect(() => { if (state === "ready" && onListChange) onListChange(list); }, [list, state, onListChange]);

  // ── Adding documents: pick them, shrink photos, have Claude read them, then check each policy ──
  const fileInput = useRef(null);
  const target = useRef(null);       // the policy they're being added to (null = work it out)
  const tapAt = useRef(0), gotAt = useRef(0), lastSig = useRef(null);
  const reviewOf = (g, preps, types, fixed, names = []) => {
    const files = g.idx.map(i => ({ ...preps[i], docType: types[i] || "other", label: names[i] || policyFileLabel(preps[i].name) }));
    const termsOnly = files.length > 0 && files.every(f => f.docType === "terms");
    const match = fixed || policyMatch(listRef.current, g.read);
    return {
      mode: "doc", files, read: g.read, why: g.why, fixed: !!fixed, match, useMatch: !!match, termsOnly,
      form: match ? policyMergeRead(policyFormOf(match), g.read, termsOnly) : policyFormFromRead(g.read),
      base: match ? policyFormOf(match) : null, saving: false, err: "", budget: true,
    };
  };
  const startDocs = async (files, policy) => {
    setNote(null);
    const all = Array.from(files || []);
    const take = all.slice(0, POLICY_MAX_FILES);
    const problems = [];
    if (all.length > take.length) problems.push(`Only the first ${POLICY_MAX_FILES} were added: add the rest after.`);
    const preps = [];
    for (const f of take) {
      try {
        const p = await preparePolicyFile(f);
        if (p.blob.size > POLICY_FILE_MAX) problems.push(p.name + " is over 20 MB, too big to keep.");
        else preps.push(p);
      } catch (e) { problems.push((f.name || "A file") + " " + (e.message || "couldn't be opened") + "."); }
    }
    if (!preps.length) { setNote({ ok: false, text: problems.join(" ") || "Nothing to add." }); return; }
    setOpenId(null);
    const fresh = policy ? (listRef.current.find(x => x.id === policy.id) || policy) : null;
    const known = fresh && Array.isArray(fresh.details) && fresh.details.length ? fresh.details.map(d => d.label + ": " + d.value).join("; ").slice(0, 1500) : "";
    setReading(preps.length === 1 ? "Reading " + preps[0].name + "…" : "Reading " + preps.length + " documents…");
    let res;
    try { res = await readPolicyBatch(preps, !!fresh, known); }
    finally { setReading(null); }
    const items = res.groups.map(g => reviewOf(g, preps, res.types, fresh, res.names));
    items.forEach((it, i) => { it.pos = i + 1; it.of = items.length; });
    if (problems.length) setNote({ ok: false, text: problems.join(" ") });
    batchSaved.current = 0;
    queueRef.current = items.slice(1);
    setEdit(items[0]);
  };
  const startDocsRef = useRef(startDocs);
  startDocsRef.current = startDocs;
  const intake = async (files, input) => {
    gotAt.current = Date.now();
    const fs = Array.from(files || []);
    if (!fs.length) { if (input) input.value = ""; return; }
    // change and input (or the rescue) can both hand over the same pick: take it once per tap.
    const sig = fs.map(f => f.name + ":" + f.size + ":" + (f.lastModified || 0)).join("|");
    if (lastSig.current && lastSig.current.sig === sig && lastSig.current.tap === tapAt.current) { if (input) input.value = ""; return; }
    lastSig.current = { sig, tap: tapAt.current };
    try { await startDocsRef.current(fs, target.current); }
    finally { if (input) input.value = ""; }
  };
  const intakeRef = useRef(intake);
  intakeRef.current = intake;
  const pick = policy => {
    if (reading) return;
    haptic();
    target.current = policy || null;
    tapAt.current = Date.now();
    setNote(null);
    const el = fileInput.current;
    if (el) { el.value = ""; el.click(); }
  };
  // Android sometimes fills the input without firing change: look at it on coming back.
  useEffect(() => {
    const rescue = () => setTimeout(() => {
      const el = fileInput.current;
      if (!el || !tapAt.current || Date.now() - tapAt.current > 3 * 60000 || gotAt.current >= tapAt.current) return;
      const files = Array.from(el.files || []);
      if (files.length) intakeRef.current(files, el);
    }, 180);
    const onVis = () => { if (!document.hidden) rescue(); };
    document.addEventListener("visibilitychange", onVis);
    window.addEventListener("focus", rescue);
    return () => { document.removeEventListener("visibilitychange", onVis); window.removeEventListener("focus", rescue); };
  }, []);
  // Documents shared into Vaulted (Share → Vaulted → Policies).
  useEffect(() => {
    if (!shared || state !== "ready" || reading) return;
    const fs = Array.isArray(shared) ? shared : [shared];
    onSharedTaken();
    target.current = null;
    startDocsRef.current(fs, null);
  }, [shared, state, reading, onSharedTaken]);
  // Opened from a bill on the Budget tab.
  useEffect(() => {
    if (!openRequest || state !== "ready") return;
    if (listRef.current.some(p => p.id === openRequest)) { setSure(null); setOpenId(openRequest); }
    if (onOpenTaken) onOpenTaken();
  }, [openRequest, state, onOpenTaken]);

  // ── Saving ──
  const showNext = () => {
    const q = queueRef.current;
    if (!q.length) { setEdit(null); return false; }
    queueRef.current = q.slice(1);
    let next = q[0];
    // One saved earlier in this batch might be the same policy.
    if (!next.match && !next.fixed && next.read) {
      const m = policyMatch(listRef.current, next.read);
      if (m) next = { ...next, match: m, useMatch: true, form: policyMergeRead(policyFormOf(m), next.read, next.termsOnly), base: policyFormOf(m) };
    }
    setEdit(next);
    return true;
  };
  const budgetText = c => c.part
    ? "Also change " + c.name + " in Budget by " + (c.diff > 0 ? "+" : "−") + fmt(Math.abs(c.diff)) + " (" + fmt(c.from) + " → " + fmt(c.to) + ") from " + policyMonthLabel(c.mk)
    : "Also update " + c.name + " in Budget: " + fmt(c.from) + " → " + fmt(c.to) + " from " + policyMonthLabel(c.mk);
  const saveEdit = async () => {
    const e = edit;
    if (!e || e.saving || !user) return;
    const f = e.form;
    const pn = parseFloat(String(f.price).replace(/[^0-9.]/g, ""));
    const price = isFinite(pn) && pn >= 0 && String(f.price).trim() !== "" ? Math.round(pn * 100) / 100 : null;
    const was = e.mode === "edit" ? e.policy : (e.useMatch ? e.match : null);
    const base = was ? (listRef.current.find(x => x.id === was.id) || was) : null;
    if (!policyTrim(f.name) && !policyTrim(f.provider) && !policyTrim(f.policy_number)) {
      setEdit(x => ({ ...x, err: "Add the provider or what it's for, so you can find it." }));
      return;
    }
    const id = base ? base.id : genUUID();
    setEdit(x => ({ ...x, saving: true, err: "" }));
    const docs = base && Array.isArray(base.docs) ? [...base.docs] : [];
    const uploaded = [];
    for (const file of (e.files || [])) {
      const docId = genUUID();
      const path = user.id + "/" + id + "/" + docId + "." + file.ext;
      const { error } = await trackSave(policyFiles().upload(path, file.blob, { contentType: file.mime, upsert: false }));
      if (error) {
        if (uploaded.length) policyFiles().remove(uploaded).catch(() => {});
        reportDbError("savePolicyFile", error);
        setEdit(x => x && ({ ...x, saving: false, err: "Couldn't save " + file.name + ": " + error.message }));
        return;
      }
      uploaded.push(path);
      docs.push({ id: docId, path, name: file.label || policyFileLabel(file.name), mime: file.mime, size: file.blob.size, kind: file.docType || "other", added: today });
    }
    const period = price != null ? (f.price_period || "month") : null;
    const src = (e.files || []).find(x => x.docType !== "terms") || (e.files || [])[0];
    const priceDate = src && f.start_date ? f.start_date : today;
    const change = e.budget ? policyBudgetChange(base, bills, price, period, f.start_date, today) : null;
    const row = {
      id, user_id: user.id, kind: f.kind || "other",
      provider: policyTrim(f.provider), name: policyTrim(f.name), policy_number: policyTrim(f.policy_number), cover: policyTrim(f.cover),
      start_date: f.start_date || null, end_date: f.end_date || null, price, price_period: period,
      payment: policyTrim(f.payment), auto_renew: f.auto_renew, phone: policyTrim(f.phone), website: policyTrim(f.website),
      details: f.details.map(d => ({ label: d.label.trim(), value: d.value.trim() })).filter(d => d.label || d.value),
      prices: policyNextPrices(base && base.prices, price, period, priceDate, src ? (src.label || policyFileLabel(src.name)) : null),
      docs, notes: policyTrim(f.notes), archived: !!f.archived, updated_at: new Date().toISOString(),
    };
    const { data, error } = await trackSave(supabase.from("policies").upsert(row, { onConflict: "id" }).select().single());
    if (error) {
      if (uploaded.length) policyFiles().remove(uploaded).catch(() => {});
      reportDbError("savePolicy", error);
      setEdit(x => x && ({ ...x, saving: false, err: "Couldn't save: " + error.message }));
      return;
    }
    reportDbError("savePolicy", null);
    haptic("success");
    listRef.current = [...listRef.current.filter(p => p.id !== id), data || row];   // (the next in a batch is matched against it)
    setList(l => [...l.filter(p => p.id !== id), data || row]);
    if (change && onBillAmount) onBillAmount(change.ref, change.to, change.mk);
    if (e.mode === "doc" && e.of > 1) {
      batchSaved.current++;
      if (!showNext()) setNote({ ok: true, text: batchSaved.current + " of " + e.of + " saved." });
      return;
    }
    setEdit(null);
    setOpenId(id);
  };
  const patchPolicy = async (p, patch) => {
    const { data, error } = await trackSave(supabase.from("policies").update({ ...patch, updated_at: new Date().toISOString() }).eq("id", p.id).select().single());
    if (error) { reportDbError("savePolicy", error); setNote({ ok: false, text: "Couldn't save: " + error.message }); return null; }
    reportDbError("savePolicy", null);
    setList(l => l.map(x => (x.id === p.id ? (data || { ...x, ...patch }) : x)));
    return data || { ...p, ...patch };
  };
  const removePolicy = async p => {
    setSure(null);
    const { error } = await trackSave(supabase.from("policies").delete().eq("id", p.id));
    if (error) { reportDbError("deletePolicy", error); setNote({ ok: false, text: "Couldn't delete it: " + error.message }); return; }
    reportDbError("deletePolicy", null);
    const paths = (p.docs || []).map(d => d.path).filter(Boolean);
    if (paths.length) policyFiles().remove(paths).catch(() => {});
    haptic("medium");
    setList(l => l.filter(x => x.id !== p.id));
    setOpenId(null);
    setNote({ ok: true, text: policyLabel(p) + " deleted." });
  };
  const removeDoc = async (p, d) => {
    setSure(null);
    const done = await patchPolicy(p, { docs: (p.docs || []).filter(x => x.id !== d.id) });
    if (done) policyFiles().remove([d.path]).catch(() => {});
  };
  // Linking to a Budget bill. A bill for a different amount might cover other things too: ask.
  const linkBill = async (p, choice, part) => {
    if (part === undefined) {
      const monthly = p.price_period === "month" && p.price != null;
      if (monthly && Math.abs(choice.amt - Number(p.price)) >= 0.005) { setPicker({ id: p.id, ask: choice }); return; }
      part = false;
    }
    haptic();
    const done = await patchPolicy(p, { bill_ref: choice.ref, bill_part: !!part });
    if (done) setPicker(null);
  };
  const unlinkBill = async p => { haptic(); const done = await patchPolicy(p, { bill_ref: null, bill_part: false }); if (done) setPicker(null); };
  const copy = async (text, key) => {
    let ok = false;
    try { await navigator.clipboard.writeText(text); ok = true; }
    catch (e) {
      try {
        const ta = document.createElement("textarea");
        ta.value = text; ta.setAttribute("readonly", ""); ta.style.position = "fixed"; ta.style.opacity = "0";
        document.body.appendChild(ta); ta.select(); ok = document.execCommand("copy"); document.body.removeChild(ta);
      } catch (e2) {}
    }
    if (ok) { haptic(); setCopied(key); setTimeout(() => setCopied(c => (c === key ? null : c)), 1600); }
  };

  // Links to open the documents of the policy that's open (they last an hour).
  const open = list.find(p => p.id === openId) || null;
  const openDocs = open && Array.isArray(open.docs) ? open.docs : [];
  const docKey = openDocs.map(d => d.path).join("|");
  useEffect(() => {
    if (!docKey) return;
    const need = docKey.split("|").filter(path => path && !(links[path] && Date.now() - links[path].at < 50 * 60000));
    if (!need.length) return;
    let gone = false;
    policyFiles().createSignedUrls(need, 3600).then(({ data }) => {
      if (gone || !Array.isArray(data)) return;
      setLinks(m => { const n = { ...m }; data.forEach(x => { if (x && x.path && x.signedUrl) n[x.path] = { u: x.signedUrl, at: Date.now() }; }); return n; });
    }).catch(() => {});
    return () => { gone = true; };
  }, [docKey]);   // links is read, not watched: a new link mustn't ask again

  // ── Styles ──
  const card = { background: "#141824", borderRadius: 12, border: "1px solid #1e2535", padding: "13px 14px", marginBottom: 10 };
  const hdr = { fontSize: 11.5, color: SUBTEXT, fontWeight: 700, letterSpacing: 1, textTransform: "uppercase", marginBottom: 6 };
  const small = { fontSize: 13, color: SUBTEXT, lineHeight: 1.5 };
  const mini = { background: "#1e2535", border: "1px solid #2a3050", borderRadius: 7, color: "#8ec5ff", fontSize: 12.5, fontWeight: 700, padding: "7px 11px", cursor: "pointer", whiteSpace: "nowrap", flexShrink: 0, textDecoration: "none", display: "inline-block" };
  const bigBtn = { background: "#1a3a5a", border: "1px solid #2a5a8a", borderRadius: 10, color: "#8ec5ff", fontSize: 15, fontWeight: 700, padding: "13px", cursor: "pointer" };
  const sideBtn = { background: "#161b28", border: "1px solid #2a3050", borderRadius: 10, color: "#8ec5ff", fontSize: 13.5, fontWeight: 700, padding: "12px 8px", cursor: "pointer" };
  const overlay = { position: "fixed", top: 0, left: 0, right: 0, bottom: 0, zIndex: 210, background: "rgba(0,0,0,0.6)" };
  const sheet = { position: "absolute", left: 0, right: 0, bottom: 0, background: "#141824", borderTop: "1px solid #2a3050", borderRadius: "16px 16px 0 0", padding: "8px 14px", paddingBottom: "calc(16px + env(safe-area-inset-bottom))", maxHeight: "90vh", overflowY: "auto" };
  const inp = { width: "100%", boxSizing: "border-box", background: "#0d1117", border: "1px solid #2a3050", borderRadius: 8, color: "#e8eaf0", fontSize: 15, padding: "12px 14px", marginBottom: 12, fontFamily: "inherit" };
  const seg = on => ({ flex: 1, background: on ? "#1a3a5a" : "transparent", border: "1px solid " + (on ? "#2a5a8a" : "#2a3050"), borderRadius: 8, color: on ? "#8ec5ff" : SUBTEXT, fontSize: 13.5, fontWeight: 700, padding: "10px 6px", cursor: "pointer" });
  const plainBtn = { width: "100%", background: "transparent", border: "none", color: SUBTEXT, fontSize: 13.5, fontWeight: 600, padding: "10px", cursor: "pointer" };
  const tick = on => <span style={{ flex: "0 0 auto", width: 20, height: 20, borderRadius: 5, border: "2px solid " + (on ? "#4a9eff" : "#2a3050"), background: on ? "#4a9eff" : "transparent", color: "#000", fontSize: 14, fontWeight: 900, lineHeight: "16px", textAlign: "center" }}>{on ? "✓" : ""}</span>;
  const fileEl = <input ref={fileInput} type="file" accept="application/pdf,image/*" multiple
    onChange={e => intake(e.target.files, e.target)} onInput={e => intake(e.target.files, e.target)} style={{ display: "none" }}/>;

  if (state !== "ready") {
    const box = (body, extra) => <div style={{ ...card, textAlign: "center", padding: "22px 14px", lineHeight: 1.55 }}><div style={{ fontSize: 28, marginBottom: 6 }}>🛡️</div>{body}{extra}</div>;
    if (state === "loading") return box(<div style={small}>Loading your policies…</div>);
    if (state === "nofactor") return box(<div style={small}>Policies are kept behind two-step sign-in, like the Monzo details. Turn it on in Diag → Bank &amp; two-step.</div>);
    if (state === "locked") return box(<div style={small}>Enter your two-step code to see your policies on this phone.</div>,
      <button onClick={() => { haptic(); onEnterCode(); }} style={{ ...bigBtn, width: "100%", marginTop: 12 }}>Enter code</button>);
    if (state === "missing") return box(<div style={{ ...small, color: "#ffb84a" }}>Policies isn't set up in the database yet. Ask Claude to check the Policies setup.</div>);
    return box(<div style={{ ...small, color: "#ff6b8a" }}>Couldn't load your policies.</div>,
      <button onClick={() => { haptic(); setState("loading"); load(); }} style={{ ...bigBtn, width: "100%", marginTop: 12 }}>Try again</button>);
  }

  // ── The list ──
  const qn = q.trim().toLowerCase();
  const hit = p => !qn || [p.name, p.provider, p.policy_number, policyKindOf(p).l, p.cover, p.notes, ...((p.details || []).map(d => d.label + " " + d.value))]
    .some(v => v && String(v).toLowerCase().includes(qn));
  const live = list.filter(p => !p.archived), old = list.filter(p => p.archived);
  const rank = s => (s.k === "ended" ? 0 : s.k === "none" ? 2 : 1);
  const shown = live.filter(hit).map(p => ({ p, s: policyStatus(p, today) })).sort((a, b) =>
    rank(a.s) - rank(b.s) || (a.s.k === "ended" ? b.s.days - a.s.days : a.s.k === "none" ? 0 : a.s.days - b.s.days) || policyLabel(a.p).localeCompare(policyLabel(b.p)));
  const oldShown = old.filter(hit).sort((a, b) => String(b.end_date || "").localeCompare(String(a.end_date || "")));
  const yearTotal = live.reduce((a, p) => a + (policyPerYear(p.price == null ? null : Number(p.price), p.price_period) || 0), 0);
  const toAct = live.filter(p => { const s = policyStatus(p, today); return s.k === "act" || s.k === "ended"; }).length;

  const row = (p, s) => {
    const kind = policyKindOf(p);
    const ch = policyPriceChange(p);
    const sub = [p.name ? p.provider : null, kind.l].filter(Boolean).join(" · ");
    const endLine = s.k === "none" ? null : s.k === "ended"
      ? (policyEndWord(p) === "Due" ? "Was due " : "Ended ") + policyDay(p.end_date)
      : policyEndWord(p) + " " + policyDay(p.end_date) + " · " + policyDaysText(s.days);
    const act = s.k === "act" && s.rule ? s.rule.now : s.k === "later" && s.rule ? s.rule.soon + " " + policyDayNear(s.from, today) : null;
    return (
      <div key={p.id} onClick={() => { haptic(); setSure(null); setOpenId(p.id); }}
        style={{ ...card, cursor: "pointer", border: "1px solid " + (s.k === "ended" ? "#5a1a2a" : s.k === "act" ? "#6a5420" : "#1e2535") }}>
        <div style={{ display: "flex", gap: 11, alignItems: "flex-start" }}>
          <div style={{ fontSize: 22, lineHeight: "26px", width: 26, textAlign: "center", flexShrink: 0 }}>{kind.e}</div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 8 }}>
              <div style={{ fontSize: 16, fontWeight: 700, color: "#e8eaf0", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{policyLabel(p)}</div>
              {p.price != null && <div style={{ fontSize: 15, fontWeight: 700, color: "#e8eaf0", whiteSpace: "nowrap" }}>{fmt(p.price)}{POLICY_PERIOD_SHORT[p.price_period] || ""}</div>}
            </div>
            <div style={{ fontSize: 13, color: SUBTEXT, marginTop: 2 }}>
              {sub}
              {ch && <span style={{ color: ch.diffYear > 0 ? "#ffb84a" : "#4ad07a", fontWeight: 700 }}>{" · " + (ch.diffYear > 0 ? "↑ up " : "↓ down ") + Math.abs(ch.pct) + "%"}</span>}
            </div>
            {endLine && <div style={{ fontSize: 13.5, color: s.k === "ended" ? "#ff6b8a" : "#e8eaf0", marginTop: 5 }}>{endLine}</div>}
            {act && <div style={{ fontSize: 13, fontWeight: 700, color: s.k === "act" ? "#ffb84a" : SUBTEXT, marginTop: 3 }}>⏰ {act}</div>}
            {p.policy_number && (
              <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 9 }}>
                <div style={{ flex: 1, minWidth: 0, fontSize: 14, color: "#e8eaf0", background: "#0d1117", border: "1px solid #1e2535", borderRadius: 7, padding: "6px 9px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontFamily: "ui-monospace,Menlo,Consolas,monospace", letterSpacing: 0.3 }}>{p.policy_number}</div>
                <button onClick={e => { e.stopPropagation(); copy(p.policy_number, "n:" + p.id); }} style={mini}>{copied === "n:" + p.id ? "Copied ✓" : "Copy"}</button>
              </div>
            )}
          </div>
        </div>
      </div>
    );
  };

  // ── The policy's Budget bill ──
  const budgetSection = p => {
    if (!bills) return null;
    const hitBill = policyBillOf(bills, p.bill_ref);
    const prices = Array.isArray(p.prices) ? p.prices : [];
    const last = prices[prices.length - 1];
    const mk = last && last.date && last.date.slice(0, 7) > nowKey ? last.date.slice(0, 7) : nowKey;
    if (hitBill) {
      const amt = amountOf(hitBill.bill, mk);
      const monthly = p.price_period === "month" && p.price != null;
      const differs = !p.bill_part && monthly && Math.abs(amt - Number(p.price)) >= 0.005;
      return (
        <>
          <div style={{ ...hdr, marginTop: 18 }}>Budget</div>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 14.5, color: "#e8eaf0", fontWeight: 700, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{(p.bill_part ? "Part of " : "") + hitBill.bill.name}</div>
              <div style={{ fontSize: 12.5, color: SUBTEXT, marginTop: 2 }}>{fmt(amt) + " in " + policyMonthLabel(mk) + (hitBill.shared ? " · shared" : " · yours")}</div>
            </div>
            <button onClick={() => { haptic(); setPicker({ id: p.id }); }} style={mini}>Change</button>
          </div>
          {!p.bill_part && monthly && !differs && <div style={{ fontSize: 13, color: "#4ad07a", fontWeight: 700, marginTop: 6 }}>✓ Matches the policy's price</div>}
          {differs && <>
            <div style={{ fontSize: 13, color: "#ffb84a", fontWeight: 700, marginTop: 6 }}>Budget has {fmt(amt)}, the policy says {fmt(p.price)} a month</div>
            <button onClick={() => { haptic("success"); onBillAmount(p.bill_ref, Number(p.price), mk); setNote({ ok: true, text: hitBill.bill.name + " updated to " + fmt(p.price) + " from " + policyMonthLabel(mk) + "." }); }}
              style={{ ...bigBtn, width: "100%", marginTop: 8, fontSize: 14, padding: "11px" }}>Update Budget to {fmt(p.price)} from {policyMonthLabel(mk)}</button>
          </>}
        </>
      );
    }
    const best = policyBillChoices(p, bills, nowKey).filter(x => x.score >= 3).slice(0, 2);
    return (
      <>
        <div style={{ ...hdr, marginTop: 18 }}>Budget</div>
        <div style={{ ...small, marginBottom: 8 }}>{p.bill_ref ? "The bill it was linked to isn't in Budget any more." : "Link it to its Budget bill to keep the two in step."}</div>
        {best.map(x => (
          <button key={x.ref} onClick={() => linkBill(p, x)} style={{ ...sideBtn, width: "100%", textAlign: "left", marginBottom: 6, display: "flex", justifyContent: "space-between", gap: 8 }}>
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>Link to {x.bill.name}</span>
            <span style={{ color: SUBTEXT, flexShrink: 0 }}>{fmt(x.amt)}</span>
          </button>
        ))}
        <button onClick={() => { haptic(); setPicker({ id: p.id }); }} style={{ ...mini, marginTop: 2 }}>{best.length ? "Another bill…" : "Pick a bill…"}</button>
      </>
    );
  };

  // ── The policy sheet ──
  const policySheet = () => {
    const p = open, kind = policyKindOf(p), s = policyStatus(p, today), ch = policyPriceChange(p);
    const sub = [p.name ? p.provider : null, kind.l].filter(Boolean).join(" · ");
    const close = () => { setOpenId(null); setSure(null); };
    const line = (lab, val, action, key) => (
      <div key={key || lab} style={{ display: "flex", alignItems: "center", gap: 10, padding: "10px 0", borderBottom: "1px solid #1a1f2e" }}>
        <div style={{ width: 96, flexShrink: 0, fontSize: 12.5, color: SUBTEXT, fontWeight: 700 }}>{lab}</div>
        <div style={{ flex: 1, minWidth: 0, fontSize: 14.5, color: "#e8eaf0", wordBreak: "break-word", lineHeight: 1.4 }}>{val}</div>
        {action || null}
      </div>
    );
    const tel = p.phone ? p.phone.replace(/[^\d+]/g, "") : "";
    const docs = openDocs.slice().reverse();
    const prices = Array.isArray(p.prices) ? p.prices : [];
    const boxTone = s.k === "ended" ? ["#2a0f15", "#5a1a2a", "#ff6b8a"] : s.k === "act" ? ["#2a2008", "#6a5420", "#ffb84a"] : ["#111520", "#1e2535", "#e8eaf0"];
    const showBox = s.k === "ended" || (s.rule && (s.k === "act" || s.k === "later"));
    return (
      <div onClick={close} onTouchStart={e => e.stopPropagation()} style={overlay}>
        <div onClick={e => e.stopPropagation()} style={sheet}>
          <SheetGrab onClose={close}/>
          <div style={{ display: "flex", gap: 11, alignItems: "flex-start", marginBottom: 12 }}>
            <div style={{ fontSize: 26, lineHeight: "30px" }}>{kind.e}</div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 17, fontWeight: 800, color: "#e8eaf0", wordBreak: "break-word" }}>{policyLabel(p)}</div>
              <div style={{ fontSize: 13, color: SUBTEXT, marginTop: 2 }}>{sub}{p.archived ? " · old" : ""}</div>
            </div>
            <button onClick={() => { haptic(); setEdit({ mode: "edit", policy: p, form: policyFormOf(p), base: null, saving: false, err: "", budget: true }); }} style={mini}>Edit</button>
          </div>
          {showBox && (
            <div style={{ background: boxTone[0], border: "1px solid " + boxTone[1], borderRadius: 10, padding: "10px 12px", marginBottom: 6 }}>
              <div style={{ fontSize: 14, fontWeight: 700, color: boxTone[2] }}>
                {s.k === "ended" ? (policyEndWord(p) === "Due" ? "Was due " : "Ended ") + policyDay(p.end_date)
                  : s.k === "act" ? "⏰ " + s.rule.now : "⏰ " + s.rule.soon + " " + policyDay(s.from)}
              </div>
              {(s.k === "ended" || (s.rule && s.rule.tip)) && (
                <div style={{ ...small, marginTop: 4 }}>{s.k === "ended" ? "Renewed or switched? Add the new document here, or mark this one as old." : s.rule.tip}</div>
              )}
            </div>
          )}
          {p.policy_number && line("Number", <span style={{ fontFamily: "ui-monospace,Menlo,Consolas,monospace", letterSpacing: 0.3 }}>{p.policy_number}</span>,
            <button onClick={() => copy(p.policy_number, "sheet:" + p.id)} style={mini}>{copied === "sheet:" + p.id ? "Copied ✓" : "Copy"}</button>)}
          {p.price != null && line("Price", <>
            {fmt(p.price)} {POLICY_PERIOD[p.price_period] || ""}{p.price_period === "month" ? <span style={{ color: SUBTEXT }}>{" (" + fmt(Number(p.price) * 12) + " a year)"}</span> : null}
            {ch && <div style={{ fontSize: 13, fontWeight: 700, color: ch.diffYear > 0 ? "#ffb84a" : "#4ad07a", marginTop: 2 }}>
              {(ch.diffYear > 0 ? "Up " : "Down ") + (ch.from.period === ch.to.period && POLICY_PERIOD[ch.to.period]
                ? fmt(Math.abs(Number(ch.to.price) - Number(ch.from.price))) + " " + POLICY_PERIOD[ch.to.period]
                : fmt(Math.abs(ch.diffYear)) + " a year") + " (" + (ch.pct > 0 ? "+" : "") + ch.pct + "%) on last time"}
            </div>}
          </>)}
          {p.end_date && line(policyEndWord(p), policyDay(p.end_date) + (s.k === "ended" ? "" : " · " + policyDaysText(s.days)))}
          {p.start_date && line("Started", policyDay(p.start_date))}
          {p.payment && line("Paid by", p.payment)}
          {p.auto_renew != null && line("Renews itself", p.auto_renew ? "Yes" : "No")}
          {p.phone && line("Phone", p.phone, tel ? <a href={"tel:" + tel} onClick={e => e.stopPropagation()} style={mini}>Call</a> : null)}
          {p.website && line("Website", p.website, <a href={policyWebsite(p.website)} target="_blank" rel="noopener noreferrer" onClick={e => e.stopPropagation()} style={mini}>Open</a>)}
          {p.cover && line("Covers", p.cover)}
          {(p.details || []).map((d, i) => line(d.label || "Detail", d.value, null, "d" + i))}
          {p.notes && line("Notes", <span style={{ whiteSpace: "pre-wrap" }}>{p.notes}</span>)}

          {budgetSection(p)}

          <div style={{ ...hdr, marginTop: 18 }}>Documents</div>
          {docs.length === 0 && <div style={{ ...small, marginBottom: 6 }}>None yet.</div>}
          {docs.map(d => {
            const link = links[d.path];
            const isImg = /^image\//.test(d.mime || "");
            const ask = sure === "doc:" + d.id;
            return (
              <div key={d.id} style={{ display: "flex", alignItems: "center", gap: 10, padding: "9px 0", borderBottom: "1px solid #1a1f2e" }}>
                {isImg && link ? <img src={link.u} alt="" style={{ width: 40, height: 40, objectFit: "cover", borderRadius: 6, flexShrink: 0, background: "#0d1117" }}/>
                  : <div style={{ width: 40, textAlign: "center", fontSize: 22, flexShrink: 0 }}>{isImg ? "🖼️" : "📄"}</div>}
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 14, color: "#e8eaf0", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{d.name}</div>
                  <div style={{ fontSize: 12.5, color: SUBTEXT }}>{(POLICY_DOC_WORD[d.kind] || "Document") + (d.added ? " · added " + policyDay(d.added) : "")}</div>
                </div>
                {link ? <a href={link.u} target="_blank" rel="noopener noreferrer" style={mini}>Open</a> : <span style={{ ...mini, opacity: 0.5 }}>…</span>}
                <button onClick={() => { haptic(); if (ask) removeDoc(p, d); else setSure("doc:" + d.id); }} style={{ ...mini, color: "#ff6b8a" }}>{ask ? "Delete?" : "✕"}</button>
              </div>
            );
          })}
          <button onClick={() => pick(p)} disabled={!!reading} style={{ ...bigBtn, width: "100%", marginTop: 12 }}>＋ Add documents</button>
          <div style={{ ...small, marginTop: 6, textAlign: "center" }}>A renewal letter updates the dates and the price.</div>

          {prices.length > 1 && <>
            <div style={{ ...hdr, marginTop: 18 }}>Price history</div>
            {prices.slice().reverse().map((x, i, arr) => {
              const prev = arr[i + 1];
              const ya = prev ? policyPerYear(Number(prev.price), prev.period) : null, yb = policyPerYear(Number(x.price), x.period);
              const pct = ya && yb != null ? Math.round((yb - ya) / ya * 100) : null;
              return (
                <div key={i} style={{ display: "flex", justifyContent: "space-between", gap: 10, padding: "8px 0", borderBottom: "1px solid #1a1f2e", fontSize: 14 }}>
                  <span style={{ color: SUBTEXT }}>{policyDay(x.date)}</span>
                  <span style={{ color: "#e8eaf0", fontWeight: 700 }}>
                    {fmt(x.price)} {POLICY_PERIOD[x.period] || ""}
                    {pct ? <span style={{ color: pct > 0 ? "#ffb84a" : "#4ad07a" }}>{" " + (pct > 0 ? "+" : "") + pct + "%"}</span> : null}
                  </span>
                </div>
              );
            })}
          </>}

          <div style={{ display: "flex", gap: 8, marginTop: 18 }}>
            <button onClick={() => { haptic(); patchPolicy(p, { archived: !p.archived }); }} style={{ ...sideBtn, flex: 1 }}>
              {p.archived ? "Back to current" : "Mark as old"}
            </button>
            <button onClick={() => { haptic(); if (sure === "del:" + p.id) removePolicy(p); else setSure("del:" + p.id); }}
              style={{ flex: 1, background: "#2a1a1a", border: "1px solid #5a2a2a", borderRadius: 10, color: "#ff6b8a", fontSize: 13.5, fontWeight: 700, padding: "12px 8px", cursor: "pointer" }}>
              {sure === "del:" + p.id ? "Tap again to delete" : "Delete"}
            </button>
          </div>
          <button onClick={close} style={{ ...plainBtn, marginTop: 4 }}>Close</button>
        </div>
      </div>
    );
  };

  // ── Choosing the Budget bill ──
  const pickerSheet = () => {
    const p = list.find(x => x.id === picker.id);
    if (!p) return null;
    const close = () => setPicker(null);
    const ask = picker.ask;
    const choices = policyBillChoices(p, bills, nowKey);
    return (
      <div onClick={close} onTouchStart={e => e.stopPropagation()} style={{ ...overlay, zIndex: 216 }}>
        <div onClick={e => e.stopPropagation()} style={sheet}>
          <SheetGrab onClose={close}/>
          {ask ? <>
            <div style={{ fontSize: 15, color: "#e8eaf0", fontWeight: 800, marginBottom: 6 }}>Is {ask.bill.name} just this policy?</div>
            <div style={{ ...small, marginBottom: 14 }}>{ask.bill.name} is {fmt(ask.amt)} this month and the policy is {fmt(p.price)} a month. If the bill covers other things too (like one bill for several services), Vaulted won't flag the difference, and a price change adds or takes off just the difference.</div>
            <button onClick={() => linkBill(p, ask, false)} style={{ ...bigBtn, width: "100%", marginBottom: 8 }}>Just this policy</button>
            <button onClick={() => linkBill(p, ask, true)} style={{ ...sideBtn, width: "100%" }}>It covers other things too</button>
            <button onClick={() => setPicker({ id: p.id })} style={plainBtn}>Back</button>
          </> : <>
            <div style={{ fontSize: 15, color: "#e8eaf0", fontWeight: 800, marginBottom: 4 }}>Budget bill for {policyLabel(p)}</div>
            <div style={{ ...small, marginBottom: 10 }}>Best matches first. Amounts are for {policyMonthLabel(nowKey)}.</div>
            {choices.map(x => (
              <button key={x.ref} onClick={() => linkBill(p, x)} style={{ display: "flex", alignItems: "center", gap: 10, width: "100%", textAlign: "left", background: p.bill_ref === x.ref ? "#1a2535" : "transparent", border: "none", borderBottom: "1px solid #1a1f2e", color: "#e8eaf0", padding: "12px 4px", cursor: "pointer" }}>
                <span style={{ flex: 1, minWidth: 0, fontSize: 15, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{x.bill.name}</span>
                <span style={{ fontSize: 12.5, color: SUBTEXT, flexShrink: 0 }}>{x.shared ? "Shared" : "Yours"}</span>
                <span style={{ fontSize: 14, fontWeight: 700, color: "#e8eaf0", flexShrink: 0, minWidth: 64, textAlign: "right" }}>{fmt(x.amt)}</span>
                {p.bill_ref === x.ref && <span style={{ color: "#4a9eff", flexShrink: 0 }}>✓</span>}
              </button>
            ))}
            {choices.length === 0 && <div style={{ ...small, padding: "8px 0" }}>No bills in Budget yet.</div>}
            {p.bill_ref && <button onClick={() => unlinkBill(p)} style={{ ...plainBtn, color: "#ff6b8a", marginTop: 6 }}>Unlink from Budget</button>}
            <button onClick={close} style={plainBtn}>Cancel</button>
          </>}
        </div>
      </div>
    );
  };

  // ── The edit / check-the-details sheet ──
  const editSheet = () => {
    const e = edit, f = e.form;
    const set = patch => setEdit(x => ({ ...x, form: { ...x.form, ...patch } }));
    const setDetail = (i, patch) => setEdit(x => ({ ...x, form: { ...x.form, details: x.form.details.map((d, j) => (j === i ? { ...d, ...patch } : d)) } }));
    const more = e.mode === "doc" && queueRef.current.length > 0;
    const skip = () => { if (!e.saving) showNext(); };
    const stop = () => { if (!e.saving) { queueRef.current = []; setEdit(null); } };
    const close = () => { if (!e.saving) { if (e.mode === "doc") showNext(); else setEdit(null); } };
    const chooseMatch = on => setEdit(x => ({ ...x, useMatch: on,
      form: on ? policyMergeRead(policyFormOf(x.match), x.read, x.termsOnly) : policyFormFromRead(x.read), base: on ? policyFormOf(x.match) : null }));
    const title = e.mode === "edit" ? "Edit policy" : e.mode === "new" ? "Add a policy" : "Check the details" + (e.of > 1 ? " (" + e.pos + " of " + e.of + ")" : "");
    const lab = t => <div style={{ ...hdr, marginBottom: 6 }}>{t}</div>;
    // Going into a saved policy: what's changing.
    const changes = [];
    if (e.base && e.useMatch) {
      const a = parseFloat(e.base.price), b = parseFloat(f.price);
      if (isFinite(b) && (a !== b || e.base.price_period !== f.price_period)) {
        const ya = isFinite(a) ? policyPerYear(a, e.base.price_period) : null, yb = policyPerYear(b, f.price_period);
        const pct = ya && yb != null ? Math.round((yb - ya) / ya * 100) : null;
        changes.push({ k: "price", t: "Price: " + (isFinite(a) ? fmt(a) + " " + (POLICY_PERIOD[e.base.price_period] || "") + " → " : "") + fmt(b) + " " + (POLICY_PERIOD[f.price_period] || "") + (pct != null && pct !== 0 ? " (" + (pct > 0 ? "+" : "") + pct + "%)" : ""), up: pct > 0 });
      }
      if (f.end_date && f.end_date !== e.base.end_date) changes.push({ k: "end", t: "Ends: " + (e.base.end_date ? policyDay(e.base.end_date) + " → " : "") + policyDay(f.end_date) });
      if (f.policy_number && policyNorm(f.policy_number) !== policyNorm(e.base.policy_number)) changes.push({ k: "num", t: "Number: " + (e.base.policy_number ? e.base.policy_number + " → " : "") + f.policy_number });
    }
    // A linked policy whose monthly price changes: the Budget bill can follow.
    const linked = e.mode === "edit" ? e.policy : (e.useMatch ? e.match : null);
    const fresh = linked ? (list.find(x => x.id === linked.id) || linked) : null;
    const pn = parseFloat(String(f.price).replace(/[^0-9.]/g, ""));
    const budget = fresh && isFinite(pn) && String(f.price).trim() !== "" ? policyBudgetChange(fresh, bills, Math.round(pn * 100) / 100, f.price_period, f.start_date, today) : null;
    const namePh = { car: "e.g. Kia Sportage", pet: "e.g. your pet's name", home: "e.g. Home", boiler: "e.g. Boiler cover", energy: "e.g. Electricity & gas", broadband: "e.g. Fibre broadband", mobile: "e.g. Glyn's phone", mortgage: "e.g. NatWest mortgage" }[f.kind] || "e.g. what it's for";
    return (
      <div onClick={close} onTouchStart={ev => ev.stopPropagation()} style={{ ...overlay, zIndex: 215 }}>
        <div onClick={ev => ev.stopPropagation()} style={sheet}>
          <SheetGrab onClose={close}/>
          <div style={{ fontSize: 15, color: "#e8eaf0", fontWeight: 800, marginBottom: 6 }}>{title}</div>
          {e.mode === "doc" && <div style={{ ...small, marginBottom: 8, color: e.read ? SUBTEXT : "#ffb84a" }}>{e.read ? "Read from " + (e.files.length === 1 ? (e.files[0].label || e.files[0].name) : e.files.length + " documents") + ". Check it all before saving." : e.why}</div>}
          {e.mode === "doc" && e.files.length > 1 && (
            <div style={{ background: "#111520", border: "1px solid #1e2535", borderRadius: 10, padding: "6px 12px", marginBottom: 12 }}>
              {e.files.map((x, i) => (
                <div key={i} style={{ display: "flex", alignItems: "center", gap: 8, padding: "4px 0", fontSize: 13 }}>
                  <span>{/^image\//.test(x.mime) ? "🖼️" : "📄"}</span>
                  <span style={{ flex: 1, minWidth: 0, color: "#e8eaf0", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{x.label || x.name}</span>
                  <span style={{ color: SUBTEXT, fontSize: 12.5, flexShrink: 0 }}>{POLICY_DOC_WORD[x.docType] || "Document"}</span>
                </div>
              ))}
            </div>
          )}
          {e.mode === "doc" && e.match && !e.fixed && (
            <div style={{ background: "#0e1726", border: "1px solid #2a5a8a", borderRadius: 10, padding: "10px 12px", marginBottom: 12 }}>
              <div style={{ fontSize: 13.5, color: "#e8eaf0", fontWeight: 700 }}>This looks like your {policyLabel(e.match)} policy.</div>
              <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
                <button onClick={() => chooseMatch(true)} style={seg(e.useMatch)}>Add to it</button>
                <button onClick={() => chooseMatch(false)} style={seg(!e.useMatch)}>Save as new</button>
              </div>
            </div>
          )}
          {e.mode === "doc" && e.fixed && <div style={{ ...small, marginBottom: 10 }}>Adding to {policyLabel(e.match)}.</div>}
          {changes.length > 0 && (
            <div style={{ background: "#111520", border: "1px solid #1e2535", borderRadius: 10, padding: "9px 12px", marginBottom: 12 }}>
              {changes.map(c => <div key={c.k} style={{ fontSize: 13.5, color: c.up ? "#ffb84a" : "#e8eaf0", fontWeight: 700, padding: "2px 0" }}>{c.t}</div>)}
            </div>
          )}
          {budget && (
            <div onClick={() => setEdit(x => ({ ...x, budget: !x.budget }))} style={{ display: "flex", gap: 10, alignItems: "flex-start", background: "#111520", border: "1px solid " + (e.budget ? "#2a5a8a" : "#1e2535"), borderRadius: 10, padding: "10px 12px", marginBottom: 12, cursor: "pointer" }}>
              {tick(e.budget)}
              <div style={{ fontSize: 13.5, color: "#e8eaf0", lineHeight: 1.45 }}>{budgetText(budget)}</div>
            </div>
          )}

          {lab("Type")}
          <select value={f.kind} onChange={ev => set({ kind: ev.target.value })} style={{ ...inp, appearance: "auto" }}>
            {POLICY_KINDS.map(x => <option key={x.k} value={x.k}>{x.e} {x.l}</option>)}
          </select>
          {lab("What's it for")}
          <input value={f.name} onChange={ev => set({ name: ev.target.value })} placeholder={namePh} style={inp}/>
          {lab("Provider")}
          <input value={f.provider} onChange={ev => set({ provider: ev.target.value })} placeholder="e.g. Admiral" style={inp}/>
          {lab("Policy or account number")}
          <input value={f.policy_number} onChange={ev => set({ policy_number: ev.target.value })} autoCapitalize="characters" autoCorrect="off" spellCheck={false} style={{ ...inp, fontFamily: "ui-monospace,Menlo,Consolas,monospace" }}/>
          {lab("Price (£)")}
          <input value={f.price} onChange={ev => set({ price: ev.target.value.replace(/[^0-9.]/g, "") })} inputMode="decimal" placeholder="0.00" style={{ ...inp, marginBottom: 8, fontWeight: 700 }}/>
          <div style={{ display: "flex", gap: 8, marginBottom: 12 }}>
            {["month", "year", "once"].map(k => <button key={k} onClick={() => set({ price_period: k })} style={seg(f.price_period === k)}>{POLICY_PERIOD[k]}</button>)}
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <div style={{ flex: 1, minWidth: 0 }}>{lab("Starts")}<input type="date" value={f.start_date} onChange={ev => set({ start_date: ev.target.value })} style={inp}/></div>
            <div style={{ flex: 1, minWidth: 0 }}>{lab(f.kind === "mot" || f.kind === "cartax" || f.kind === "tv" ? "Due" : "Ends / renews")}<input type="date" value={f.end_date} onChange={ev => set({ end_date: ev.target.value })} style={inp}/></div>
          </div>
          {lab("How it's paid")}
          <input value={f.payment} onChange={ev => set({ payment: ev.target.value })} placeholder="e.g. Direct Debit, monthly" style={inp}/>
          {lab("Renews by itself?")}
          <div style={{ display: "flex", gap: 8, marginBottom: 12 }}>
            {[[true, "Yes"], [false, "No"], [null, "Not sure"]].map(([v, t]) => <button key={t} onClick={() => set({ auto_renew: v })} style={seg(f.auto_renew === v)}>{t}</button>)}
          </div>
          {lab("Phone")}
          <input type="tel" value={f.phone} onChange={ev => set({ phone: ev.target.value })} style={inp}/>
          {lab("Website")}
          <input value={f.website} onChange={ev => set({ website: ev.target.value })} autoCapitalize="off" autoCorrect="off" spellCheck={false} placeholder="e.g. admiral.com" style={inp}/>
          {lab("What's covered")}
          <textarea value={f.cover} onChange={ev => set({ cover: ev.target.value })} rows={2} style={{ ...inp, resize: "vertical" }}/>
          {lab("Other details")}
          {f.details.map((d, i) => (
            <div key={i} style={{ display: "flex", gap: 6, marginBottom: 8 }}>
              <input value={d.label} onChange={ev => setDetail(i, { label: ev.target.value })} placeholder="e.g. Excess" style={{ ...inp, flex: "0 0 38%", marginBottom: 0, padding: "10px 10px", fontSize: 14 }}/>
              <input value={d.value} onChange={ev => setDetail(i, { value: ev.target.value })} placeholder="e.g. £350" style={{ ...inp, flex: 1, minWidth: 0, marginBottom: 0, padding: "10px 10px", fontSize: 14 }}/>
              <button onClick={() => setEdit(x => ({ ...x, form: { ...x.form, details: x.form.details.filter((_, j) => j !== i) } }))} style={{ ...mini, color: "#ff6b8a" }}>✕</button>
            </div>
          ))}
          <button onClick={() => set({ details: [...f.details, { label: "", value: "" }] })} style={{ ...mini, marginBottom: 14 }}>＋ Add a detail</button>
          {lab("Notes")}
          <textarea value={f.notes} onChange={ev => set({ notes: ev.target.value })} rows={2} style={{ ...inp, resize: "vertical" }}/>

          {e.err && <div style={{ fontSize: 13.5, color: "#ff6b8a", margin: "4px 0 10px", lineHeight: 1.5 }}>{e.err}</div>}
          <button onClick={saveEdit} disabled={e.saving} style={{ ...bigBtn, width: "100%", padding: "15px", opacity: e.saving ? 0.7 : 1 }}>
            {e.saving ? "Saving…" : e.mode === "edit" ? "Save changes" : e.mode === "doc" && e.useMatch ? "Save to " + policyLabel(e.match) : "Save"}
          </button>
          {more ? (
            <div style={{ display: "flex", gap: 8, marginTop: 4 }}>
              <button onClick={skip} style={{ ...plainBtn, flex: 1 }}>Skip this one</button>
              <button onClick={stop} style={{ ...plainBtn, flex: 1 }}>Stop here</button>
            </div>
          ) : <button onClick={close} style={plainBtn}>{e.mode === "doc" && e.of > 1 ? "Skip this one" : "Cancel"}</button>}
        </div>
      </div>
    );
  };

  return (
    <div>
      {fileEl}
      <div style={{ ...card, display: "flex", justifyContent: "space-around", textAlign: "center", padding: "14px 8px" }}>
        <div><div style={{ ...hdr, marginBottom: 0 }}>Policies</div><div style={{ fontSize: 18, fontWeight: 800, color: "#e8eaf0", marginTop: 2 }}>{live.length}</div></div>
        <div><div style={{ ...hdr, marginBottom: 0 }}>A year</div><div style={{ fontSize: 18, fontWeight: 800, color: "#e8eaf0", marginTop: 2 }}>{fmt(yearTotal)}</div></div>
        <div><div style={{ ...hdr, marginBottom: 0 }}>To act on</div><div style={{ fontSize: 18, fontWeight: 800, color: toAct ? "#ffb84a" : "#e8eaf0", marginTop: 2 }}>{toAct}</div></div>
      </div>
      <div style={{ display: "flex", gap: 8, marginBottom: 10 }}>
        <button onClick={() => pick(null)} disabled={!!reading} style={{ ...bigBtn, flex: 1, opacity: reading ? 0.7 : 1 }}>{reading ? "Reading…" : "＋ Add documents"}</button>
        <button onClick={() => { haptic(); setNote(null); setEdit({ mode: "new", form: policyEmptyForm(), base: null, saving: false, err: "", budget: true }); }}
          style={{ background: "#161b28", border: "1px solid #2a3050", borderRadius: 10, color: SUBTEXT, fontSize: 13.5, fontWeight: 700, padding: "0 14px", cursor: "pointer" }}>By hand</button>
      </div>
      {reading && (
        <div style={{ ...card, display: "flex", alignItems: "center", gap: 10 }}>
          <div style={{ fontSize: 20 }}>⏳</div>
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: 14, color: "#8ec5ff", fontWeight: 700, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{reading}</div>
            <div style={small}>Claude's reading the details. This takes a few seconds{/documents/.test(reading) ? ", a little longer for several" : ""}.</div>
          </div>
        </div>
      )}
      {note && <div style={{ fontSize: 13.5, color: note.ok ? "#00c88c" : "#ff6b8a", margin: "0 2px 10px", lineHeight: 1.5 }}>{note.text}</div>}
      {list.length >= 4 && (
        <input value={q} onChange={e => setQ(e.target.value)} placeholder="🔍 Search by name, provider or number" style={{ ...inp, background: "#141824", border: "1px solid #1e2535", marginBottom: 10 }}/>
      )}
      {list.length === 0 && (
        <div style={{ ...card, textAlign: "center", padding: "22px 14px", lineHeight: 1.55 }}>
          <div style={{ fontSize: 28, marginBottom: 6 }}>🛡️</div>
          <div style={small}>Keep your policies and deals here: car and pet insurance, energy, broadband, the mortgage and the rest.</div>
          <div style={{ ...small, marginTop: 6 }}>Tap <b style={{ color: "#e8eaf0" }}>Add documents</b> and pick PDFs or take photos of the paperwork, several at once if you like. Claude sorts them into policies and fills in the details for you to check.</div>
        </div>
      )}
      {list.length > 0 && qn && shown.length === 0 && oldShown.length === 0 && <div style={{ ...small, textAlign: "center", padding: "12px 0" }}>Nothing matches “{q.trim()}”.</div>}
      {shown.map(x => row(x.p, x.s))}
      {oldShown.length > 0 && (
        <>
          <div onClick={() => { haptic(); setShowOld(v => !v); }} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "12px 4px 8px", cursor: "pointer" }}>
            <div style={{ ...hdr, marginBottom: 0 }}>Old policies ({oldShown.length})</div>
            <span style={{ color: SUBTEXT, fontSize: 14 }}>{showOld || qn ? "⌃" : "⌄"}</span>
          </div>
          {(showOld || qn) && oldShown.map(p => row(p, policyStatus(p, today)))}
        </>
      )}
      {open && policySheet()}
      {picker && pickerSheet()}
      {edit && editSheet()}
    </div>
  );
}

// ── Energy: the smart plugs (Shelly) and the whole house (Bright) ──
// The energy function reads the plugs every 15 minutes (and every minute while this page is open)
// and Bright a few times a day; this page shows what's been kept, from a two-step session. Costs
// use the electricity unit rate in the energy policy's details: the units used only, as the
// standing charge doesn't change with use.
const ENERGY_ICONS = [
  { k: "computer", e: "🖥️", l: "Computer" },
  { k: "treadmill", e: "🏃", l: "Treadmill" },
  { k: "aircon", e: "❄️", l: "Air con" },
  { k: "other", e: "🔌", l: "Other" },
];
const energyIcon = k => (ENERGY_ICONS.find(x => x.k === k) || ENERGY_ICONS[3]).e;
const ENERGY_ERR = {
  bad_server: "That doesn't look like the server from the Shelly app. It starts with shelly- and ends with shelly.cloud.",
  bad_key: "Shelly didn't accept that key. Copy it again from the Shelly app.",
  busy: "Shelly asked Vaulted to slow down. Try again in a few seconds.",
  shelly_down: "Couldn't reach Shelly. Try again in a minute.",
  not_linked: "Connect Shelly first.",
  bad_id: "That isn't a Shelly Device ID. It's 12 letters and numbers, like b48a0a1cd978.",
  not_found: "Shelly doesn't have that Device ID on your account.",
  not_a_meter: "That Shelly device doesn't measure power.",
  bad_user: "Enter the email you use for Bright.",
  bad_password: "Enter your Bright password.",
  bright_signin: "Bright didn't accept that email and password.",
  bright_down: "Couldn't reach Bright. Try again in a minute.",
  no_meter: "Bright hasn't found your smart meter yet. It can take a couple of days after you sign up; Vaulted keeps checking.",
  two_step: "Enter your two-step code first.",
  owner_only: "Only the account owner can change this.",
  signin: "Please sign in again.",
  network: "No connection. Try again when you're back online.",
  server: "Something went wrong on the server. Try again in a minute.",
};
const energyErrText = e => ENERGY_ERR[e] || ENERGY_ERR.server;
// Calls the energy function. Always resolves; failures come back as {error}.
async function energyCall(action, extra = {}) {
  try {
    const { data, error } = await supabase.functions.invoke("energy", { body: { action, ...extra } });
    if (error) {
      let body = null;
      try { if (error.context && typeof error.context.json === "function") body = await error.context.json(); } catch (e) {}
      return { error: (body && body.error) || "network" };
    }
    return data || {};
  } catch (e) { return { error: "network" }; }
}
const energyMissing = error => {
  if (!error) return false;
  const msg = String(error.message || error.details || "");
  return error.code === "42P01" || error.code === "PGRST205" || (/energy_/.test(msg) && /could not find|does not exist|schema cache/i.test(msg));
};
// The electricity unit rate (pence per kWh) and its VAT, from an energy policy's details, e.g.
// "Electricity unit rate: 26.282p per kWh" and "Electricity VAT: 0% from 1 October 2026".
function energyRateOf(policies, fuel = "electricity") {
  const gas = fuel === "gas", is = gas ? /\bgas\b/i : /electric/i;
  for (const p of policies || []) {
    const ds = (Array.isArray(p.details) ? p.details : []).filter(d => d && d.label && d.value);
    const rateD = ds.find(d => is.test(d.label) && /unit/i.test(d.label))
      || (gas ? null : ds.find(d => /unit rate/i.test(d.label) && !/gas/i.test(d.label)));
    if (!rateD) continue;
    const v = String(rateD.value);
    const pm = v.match(/(\d+(?:\.\d+)?)\s*p\b/i), gm = v.match(/£\s*(\d+(?:\.\d+)?)/);
    const pence = pm ? Number(pm[1]) : gm ? Number(gm[1]) * 100 : null;
    if (!pence || !isFinite(pence) || pence <= 0 || pence > 200) continue;
    const vatD = ds.find(d => is.test(d.label) && /vat/i.test(d.label));
    const vm = vatD && String(vatD.value).match(/(\d+(?:\.\d+)?)\s*%/);
    return { pence, vat: vm ? Number(vm[1]) : 0, from: p.provider || p.name || "your energy policy" };
  }
  return null;
}
const energyCost = (kwh, rate) => (rate ? kwh * rate.pence / 100 * (1 + rate.vat / 100) : null);
const kwhText = kwh => (kwh >= 100 ? Math.round(kwh) : kwh >= 10 ? kwh.toFixed(1) : kwh.toFixed(2)) + " kWh";
// ── Home's Energy tile ──
// Where this month's electricity and gas are heading, in pounds together, each worked out as the
// Energy page does (the average whole day so far times the days in the month, once there are two).
// Null without a rate, or before then.
function homeEnergyPounds(e, now = new Date()) {
  if (!e || !e.rates || !e.rates.rate) return null;
  const monthDays = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  const head = rows => {
    const full = rows.filter(r => r.halves >= 46);
    return full.length >= 2 ? full.reduce((a, r) => a + r.kwh, 0) / full.length * monthDays : null;
  };
  const el = head(e.house), gs = head(e.gas);
  if (el == null) return null;
  return energyCost(el, e.rates.rate) + (gs != null && e.rates.gasRate ? energyCost(gs, e.rates.gasRate) : 0);
}
// This month's days for the tile, and the rates: from Glyn's energy policy once it's loaded, else
// from the energy function (kept on the phone for a day, as they only change with the tariff).
function useHomeEnergy(user, policyList) {
  const [rows, setRows] = useState(null);
  const [cached, setCached] = useState(() => load(SK.energyRates, null));
  useEffect(() => {
    if (!user) return;
    let gone = false;
    const now = new Date(), from = localISO(new Date(now.getFullYear(), now.getMonth(), 1));
    const num = d => (d || []).map(x => ({ day: x.day, kwh: Number(x.kwh) || 0, halves: Number(x.halves) || 0 }));
    Promise.all([
      jwtRetry(() => supabase.from("energy_house").select("day,kwh,halves").gte("day", from)),
      jwtRetry(() => supabase.from("energy_gas").select("day,kwh,halves").gte("day", from)),
    ]).then(([h, g]) => {
      if (!gone && !h.error) setRows({ house: num(h.data), gas: g.error ? [] : num(g.data) });
    }).catch(() => {});
    return () => { gone = true; };
  }, [user]);
  const polRates = useMemo(() => (policyList ? { rate: energyRateOf(policyList), gasRate: energyRateOf(policyList, "gas") } : null), [policyList]);
  const fresh = !!(cached && cached.rate && Date.now() - (cached.at || 0) < DAY_MS);
  const need = !!(user && rows && rows.house.length && !(polRates && polRates.rate) && !fresh);
  useEffect(() => {
    if (!need) return;
    let gone = false;
    energyCall("status").then(st => {
      if (gone || !st || st.error || !st.rate) return;
      const c = { rate: st.rate, gasRate: st.gasRate || null, at: Date.now() };
      save(SK.energyRates, c);
      setCached(c);
    });
    return () => { gone = true; };
  }, [need]);
  if (!rows) return null;
  return { ...rows, rates: polRates && polRates.rate ? polRates : cached };
}
const wattsText = w => (w >= 1000 ? (w / 1000).toFixed(2) + " kW" : Math.round(w) + " W");
const isoDayShift = (iso, n) => { const [y, m, d] = iso.split("-").map(Number); return localISO(new Date(y, m - 1, d + n)); };
const energyMonthName = iso => { const [y, m] = iso.split("-").map(Number); return new Date(y, m - 1, 1).toLocaleDateString("en-GB", { month: "long" }); };
const energyDayLabel = iso => { const [y, m, d] = iso.split("-").map(Number); return new Date(y, m - 1, d).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" }); };

// ── Energy graphs (v1.22.1) ──
const ENERGY_COLOURS = ["#4a9eff", "#00c88c", "#ffb84a", "#c084fc", "#ff6b8a", "#5ee6e6"];
const ENERGY_REST = "#3a4560";          // the rest of the house, on the 30-day graph
const ENERGY_LIVE_MS = 5000;            // the page reads the plugs this often while it's on screen
const ENERGY_TRAIL_MS = 10 * 60000;     // the live graph shows the last 10 minutes
const ENERGY_HISTORY_MS = 60000;        // today's readings and the days are read again this often
// A day's use by the hour (Wh in 24 slots) from one plug's readings ({at, total_wh}, oldest first): the rise in
// its running total between readings, spread over the hours by time. A drop is a restart (counts from 0) and
// more than 4 kW's worth is a glitch, as on the server.
function energyHours(readings, day) {
  const [y, m, d] = day.split("-").map(Number);
  const edge = h => new Date(y, m - 1, d, h).getTime();
  const out = Array(24).fill(0);
  for (let i = 1; i < readings.length; i++) {
    const ta = Date.parse(readings[i - 1].at), tb = Date.parse(readings[i].at);
    if (!(tb > ta)) continue;
    let used = Number(readings[i].total_wh) - Number(readings[i - 1].total_wh);
    if (used < -0.5) used = Number(readings[i].total_wh); else if (used < 0) used = 0;
    if (!(used > 0) || used > 4000 * (tb - ta) / 3600000) continue;
    for (let h = 0; h < 24; h++) {
      const over = Math.min(tb, edge(h + 1)) - Math.max(ta, edge(h));
      if (over > 0) out[h] += used * over / (tb - ta);
    }
  }
  return out;
}
const energyHourLabel = h => (h % 12 || 12) + (h < 12 ? "am" : "pm");
// -- Claude credit ------------------------------------------------------------------------------
const usd = n => "$" + (Math.round((Number(n) || 0) * 100) / 100).toFixed(2);
const usd3 = n => "$" + (Number(n) || 0).toFixed(3);
const daysUntilIso = iso => {
  const [y, m, d] = String(iso).split("-").map(Number);
  const t = new Date();
  return Math.round((new Date(y, m - 1, d) - new Date(t.getFullYear(), t.getMonth(), t.getDate())) / 86400000);
};
const AI_SOURCE_NAMES = { payslip: "Payslip", timesheet: "Timesheet", policy: "Policy", check: "Check", chat: "Chat", other: "Other" };
// What's left of the Claude credit (the balance from the Billing page less every read since), and
// the reminder to show, if any: run out (a read was refused), expired, used up, under $2, or
// 30 days before it expires.
function aiCreditSummary(s) {
  if (!s) return null;
  const { credit, rows, latest, monthStart } = s;
  const monthT = new Date(monthStart).getTime();
  const fromT = credit ? new Date(credit.balance_at).getTime() : Infinity;
  let spent = 0, reads = 0, month = 0;
  (rows || []).forEach(r => {
    if (r.error) return;
    const t = new Date(r.at).getTime(), c = Number(r.cost_usd) || 0;
    if (t >= fromT) { spent += c; reads++; }
    if (t >= monthT) month += c;
  });
  const left = credit ? Number(credit.balance_usd) - spent : null;
  const days = credit && credit.expires_on ? daysUntilIso(credit.expires_on) : null;
  const ranOut = !!latest && latest.error === "credit" && (!credit || new Date(latest.at).getTime() > fromT);
  let notice = null;
  if (ranOut) notice = { key: "out:" + latest.at, level: "out", title: "Claude credit has run out", text: "Payslips, timesheets and policies can't be read until you top up. Tap for the details." };
  else if (credit && days != null && days < 0) notice = { key: "expired:" + credit.expires_on, level: "out", title: "Claude credit expired on " + policyDay(credit.expires_on), text: "Top up so Vaulted can keep reading payslips, timesheets and policies. Tap to update the details." };
  else if (credit && left <= 0) notice = { key: "zero:" + credit.balance_at, level: "out", title: "Claude credit has probably run out", text: "Vaulted's count says it's all been used. Top up, then update the balance." };
  else if (credit && left < 2) notice = { key: "low:" + credit.balance_at, level: "low", title: "Claude credit is low", text: "About " + usd(left) + " left. Top up soon so reading keeps working." };
  else if (credit && days != null && days <= 30) notice = { key: "expiring:" + credit.expires_on, level: "low", title: "Claude credit expires " + (days === 0 ? "today" : days === 1 ? "tomorrow" : "on " + policyDay(credit.expires_on, false)), text: "About " + usd(left) + " will go unused then. Buy a small top-up before then so reading keeps working." };
  return { credit, left, days, spent, reads, month, notice, recent: (rows || []).slice(0, 5) };
}

// Diag → Claude credit (Glyn only): the balance and expiry date copied from the Anthropic Billing
// page, what reads have cost since, the last few reads, and a check that both models answer.
function AiCreditCard({ user, summary, onChanged }) {
  const credit = summary && summary.credit;
  const [editing, setEditing] = useState(false);
  const [bal, setBal] = useState("");
  const [exp, setExp] = useState("");
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState("");
  const [checks, setChecks] = useState(null);
  const small = { fontSize: 12.5, color: SUBTEXT, lineHeight: 1.5 };
  const label = { fontSize: 12, color: SUBTEXT, fontWeight: 700, margin: "10px 0 4px" };
  const field = { width: "100%", boxSizing: "border-box", background: "#0d1018", border: "1px solid #2a3050", borderRadius: 8, color: "#e8eaf0", fontSize: 15, padding: "10px 12px" };
  const btn = primary => ({ flex: 1, background: primary ? "#4a9eff" : "#1e2535", border: primary ? "none" : "1px solid #2a3050", borderRadius: 8, color: primary ? "#000" : "#a0c0ff", fontSize: 13.5, fontWeight: 700, padding: "11px 12px", cursor: "pointer", textAlign: "center", textDecoration: "none" });
  const level = summary && summary.notice ? summary.notice.level : null;
  const colour = level === "out" ? "#ff6b8a" : level === "low" ? "#ffb84a" : "#00c88c";
  const key = summary && summary.notice ? summary.notice.key : "";
  const gone = key.startsWith("out:") ? "Run out" : key.startsWith("expired:") ? "Expired" : "";
  const startEdit = () => { haptic(); setBal(""); setExp(credit && credit.expires_on ? credit.expires_on : ""); setMsg(""); setEditing(true); };
  const save = async () => {
    const b = parseFloat(String(bal).replace(/[$,\s]/g, ""));
    if (!isFinite(b) || b < 0) { setMsg("Enter the balance in dollars, like 15.62"); return; }
    if (exp && !/^\d{4}-\d{2}-\d{2}$/.test(exp)) { setMsg("Pick the expiry date"); return; }
    haptic("medium");
    setSaving(true); setMsg("");
    try { await db.saveAiCredit(user.id, Math.round(b * 100) / 100, exp || null); setEditing(false); onChanged(); }
    catch (e) { setMsg("Couldn't save that: " + ((e && e.message) || "try again")); }
    setSaving(false);
  };
  const runCheck = async () => {
    haptic();
    const tests = [
      { label: "Payslips & timesheets", body: { ...AI_READ, max_tokens: 50 } },
      { label: "Policies", body: { ...AI_POLICY, max_tokens: 2000 } },
    ];
    setChecks(tests.map(t => ({ label: t.label, state: "run", text: "Checking…" })));
    const out = await Promise.all(tests.map(async t => {
      const t0 = Date.now();
      try {
        const { model } = await askClaude({ ...t.body, messages: [{ role: "user", content: "Reply with the single word OK." }] }, "check");
        const secs = ((Date.now() - t0) / 1000).toFixed(1);
        const name = AI_MODEL_NAMES[model] || model;
        return model === t.body.model
          ? { label: t.label, state: "ok", text: "✓ " + name + " answered in " + secs + " s" }
          : { label: t.label, state: "warn", text: "⚠ " + AI_MODEL_NAMES[t.body.model] + " didn't take it, so the backup (" + name + ") answered in " + secs + " s" };
      } catch (e) {
        return { label: t.label, state: "bad", text: "✗ " + ((e && e.message) || "didn't answer") };
      }
    }));
    setChecks(out);
  };
  return (
    <div>
      {credit && !editing && (
        <div>
          <div style={{ fontSize: 22, fontWeight: 800, color: colour }}>{gone ? gone : "About " + usd(Math.max(0, summary.left)) + " left"}</div>
          <div style={small}>{credit.expires_on ? <>Expires {policyDay(credit.expires_on)}{summary.days >= 0 ? " · in " + summary.days + (summary.days === 1 ? " day" : " days") : ""}</> : "No expiry date set"}</div>
          <div style={{ ...small, marginTop: 6 }}>Since you set it on {new Date(credit.balance_at).toLocaleDateString("en-GB", { day: "numeric", month: "short" })}: {usd(summary.spent)} over {summary.reads} {summary.reads === 1 ? "read" : "reads"}. This month: {usd(summary.month)}.</div>
        </div>
      )}
      {!credit && !editing && (
        <div style={small}>Copy your Claude credit balance and when it expires from the Anthropic Billing page. Vaulted then counts what each read costs and reminds you on Home when it's under $2, 30 days before it expires, or if it runs out. Only you see this.</div>
      )}
      {summary && summary.notice && !editing && (
        <div style={{ ...small, color: colour, fontWeight: 700, marginTop: 8 }}>{level === "out" ? "Top up on the Billing page, then tap Update balance." : summary.notice.title}</div>
      )}
      {editing ? (
        <div>
          <div style={label}>Credit balance (US dollars)</div>
          <input type="number" inputMode="decimal" step="0.01" min="0" placeholder="e.g. 15.62" value={bal} onChange={e => setBal(e.target.value)} style={field} />
          <div style={label}>Expires on</div>
          <input type="date" value={exp} onChange={e => setExp(e.target.value)} style={field} />
          <div style={{ ...small, marginTop: 6 }}>Both are on the Billing page. Credit expires a year after you bought it; with more than one top-up, use the earliest date.</div>
          {msg && <div style={{ ...small, color: "#ff6b8a", marginTop: 6 }}>{msg}</div>}
          <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
            <button onClick={() => { haptic(); setEditing(false); }} style={btn(false)}>Cancel</button>
            <button onClick={save} disabled={saving} style={btn(true)}>{saving ? "Saving…" : "Save"}</button>
          </div>
        </div>
      ) : (
        <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
          <button onClick={startEdit} style={btn(!credit)}>{credit ? "Update balance" : "Set it up"}</button>
          <a href={AI_BILLING_URL} target="_blank" rel="noopener noreferrer" onClick={() => haptic()} style={btn(false)}>Billing page ↗</a>
        </div>
      )}
      {summary && summary.recent.length > 0 && !editing && (
        <div style={{ marginTop: 14 }}>
          <div style={label}>Latest reads</div>
          {summary.recent.map((r, i) => (
            <div key={i} style={{ ...small, display: "flex", justifyContent: "space-between", gap: 8 }}>
              <span>{AI_SOURCE_NAMES[r.source] || "Other"} · {AI_MODEL_NAMES[r.model] || r.model} · {new Date(r.at).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}</span>
              <span style={{ color: r.error ? "#ff6b8a" : "#e8eaf0", whiteSpace: "nowrap" }}>{r.error ? "refused: no credit" : usd3(r.cost_usd)}</span>
            </div>
          ))}
        </div>
      )}
      {!editing && (
        <div style={{ marginTop: 14 }}>
          <button onClick={runCheck} disabled={!!checks && checks.some(c => c.state === "run")} style={{ ...btn(false), width: "100%" }}>Check Claude is answering</button>
          {checks && checks.map((c, i) => (
            <div key={i} style={{ ...small, marginTop: 6, color: c.state === "bad" ? "#ff6b8a" : c.state === "warn" ? "#ffb84a" : c.state === "ok" ? "#00c88c" : SUBTEXT }}><b>{c.label}:</b> {c.text}</div>
          ))}
        </div>
      )}
    </div>
  );
}

function EnergyPage({ user, mfa, onEnterCode, isOwner }) {
  const [state, setState] = useState("loading");    // loading | ready | locked | nofactor | missing | error
  const [status, setStatus] = useState(null);       // from the energy function: what's linked
  const [devices, setDevices] = useState([]);
  const [days, setDays] = useState([]);             // the plugs' days: {device_id, day, wh}
  const [house, setHouse] = useState([]);           // Bright's days: {day, kwh, halves}
  const [gas, setGas] = useState([]);               // Bright's gas days: {day, kwh, halves}
  const [readings, setReadings] = useState([]);     // today's plug readings (at most one a minute): {device_id, at, watts, total_wh}
  const [trail, setTrail] = useState([]);           // what's come in since the page opened: {t, w: {device id: watts}}
  const [rate, setRate] = useState(null);
  const [gasRate, setGasRate] = useState(null);
  const [fuel, setFuel] = useState(() => { try { return localStorage.getItem(SK.energyTab) === "gas" ? "gas" : "elec"; } catch (e) { return "elec"; } });
  const pickFuel = f => { haptic(); setFuel(f); try { localStorage.setItem(SK.energyTab, f); } catch (e) {} };
  const [liveAt, setLiveAt] = useState(null);
  const [liveProblem, setLiveProblem] = useState(null);
  const [busy, setBusy] = useState(null);           // what's being done, e.g. "shelly"
  const [note, setNote] = useState(null);           // {ok, text, where}
  const [shellyForm, setShellyForm] = useState({ server: "", key: "" });
  const [brightForm, setBrightForm] = useState({ username: "", password: "" });
  const [addId, setAddId] = useState(null);         // the "add a plug by Device ID" box, open when not null
  const [editDev, setEditDev] = useState(null);     // {id, name, icon, hidden, saving, err}
  const [pick, setPick] = useState(null);           // the plug whose own graphs are open
  const [manage, setManage] = useState(false);      // Shelly and Bright fold away once both are connected
  const [sure, setSure] = useState(null);           // "shelly" / "bright": tapped Disconnect once
  const today = localISO();
  const monthStart = today.slice(0, 8) + "01";
  const since = isoDayShift(today, -30);

  const readHistory = useCallback(async () => {
    const from = new Date(new Date().setHours(0, 0, 0, 0) - 30 * 60000).toISOString();
    const readToday = async () => {
      const all = [];
      for (let page = 0; page < 10; page++) {
        const r = await jwtRetry(() => supabase.from("energy_readings").select("device_id,at,watts,total_wh").gte("at", from).order("at", { ascending: true }).range(page * 1000, page * 1000 + 999));
        if (r.error) return { error: r.error };
        all.push(...(r.data || []));
        if ((r.data || []).length < 1000) break;
      }
      return { data: all };
    };
    const [d, h, r, g] = await Promise.all([
      jwtRetry(() => supabase.from("energy_days").select("device_id,day,wh").gte("day", since)),
      jwtRetry(() => supabase.from("energy_house").select("day,kwh,halves").gte("day", since)),
      readToday(),
      jwtRetry(() => supabase.from("energy_gas").select("day,kwh,halves").gte("day", since)),
    ]);
    if (!d.error) setDays(d.data || []);
    if (!h.error) setHouse((h.data || []).map(x => ({ day: x.day, kwh: Number(x.kwh) || 0, halves: Number(x.halves) || 0 })));
    if (!g.error) setGas((g.data || []).map(x => ({ day: x.day, kwh: Number(x.kwh) || 0, halves: Number(x.halves) || 0 })));   // gas is optional
    if (!r.error) setReadings(r.data);
    return d.error || h.error || r.error || null;
  }, [user, since]);

  // Anyone in the household can look with a normal sign-in; the owner changes things with two-step.
  // The rate comes from the energy function (it reads the owner's energy policy), or the owner's own read.
  const twoStep = mfa.level === "aal2";
  const load = useCallback(async () => {
    if (!user) return;
    const [st, dv, pol] = await Promise.all([
      energyCall("status"),
      jwtRetry(() => supabase.from("energy_devices").select("*").order("sort", { ascending: true }).order("created_at", { ascending: true })),
      isOwner && mfa.level === "aal2"
        ? jwtRetry(() => supabase.from("policies").select("provider,name,details,archived").eq("user_id", user.id).eq("kind", "energy").eq("archived", false))
        : Promise.resolve({ data: null, error: null }),
    ]);
    if (dv.error) {
      if (energyMissing(dv.error)) { setState("missing"); return; }
      reportDbError("getEnergy", dv.error);
      setState(s => (s === "ready" ? "ready" : "error"));
      return;
    }
    const dErr = await readHistory();
    if (dErr) reportDbError("getEnergy", dErr); else reportDbError("getEnergy", null);
    setDevices(dv.data || []);
    setRate((!st.error && st.rate) || (!pol.error && pol.data ? energyRateOf(pol.data) : null));
    setGasRate((!st.error && st.gasRate) || (!pol.error && pol.data ? energyRateOf(pol.data, "gas") : null));
    if (!st.error) setStatus(st);
    setState("ready");
  }, [user, isOwner, mfa.level, readHistory]);
  useEffect(() => { load(); }, [load]);

  // While the page is on screen the plugs are read every 5 seconds (Shelly allows one call a second; the
  // server keeps one reading a minute), and today's readings and the days every minute. Leaving the page or
  // locking the phone stops it; it starts again when the page is back on screen.
  const shellyLinked = !!(status && status.shelly && status.shelly.linked);
  const live = useCallback(async () => {
    const r = await energyCall("live");
    if (r.error && !r.devices) { setLiveProblem(energyErrText(r.error)); return; }
    if (Array.isArray(r.devices)) {
      setDevices(r.devices);
      const t = Date.parse(r.checkedAt || "") || Date.now();
      setTrail(tr => {
        if (tr.length && tr[tr.length - 1].t >= t) return tr;
        const w = {};
        r.devices.forEach(d => { if (d.online !== false && !d.hidden) w[d.id] = d.is_on ? Number(d.watts) || 0 : 0; });
        return [...tr.filter(p => p.t > t - ENERGY_TRAIL_MS), { t, w }];
      });
    }
    setLiveProblem(r.problem || (r.error ? energyErrText(r.error) : null));
    setLiveAt(r.checkedAt || new Date().toISOString());
  }, []);
  useEffect(() => {
    if (state !== "ready" || !shellyLinked) return;
    let gone = false, timer = null, running = false, history = Date.now();
    const tick = async () => {
      if (gone || running) return;
      if (timer) { clearTimeout(timer); timer = null; }
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      running = true;
      try {
        await live();
        if (Date.now() - history >= ENERGY_HISTORY_MS) { history = Date.now(); await readHistory(); }
      } finally { running = false; }
      if (!gone) timer = setTimeout(tick, ENERGY_LIVE_MS);
    };
    const onShow = () => { if (document.visibilityState === "visible") tick(); };
    document.addEventListener("visibilitychange", onShow);
    tick();
    return () => { gone = true; if (timer) clearTimeout(timer); document.removeEventListener("visibilitychange", onShow); };
  }, [state, shellyLinked, live, readHistory]);

  // ── Actions ──
  const say = (ok, text, where) => setNote({ ok, text, where });
  const connectShelly = async () => {
    if (busy) return;
    haptic(); setNote(null); setBusy("shelly");
    const r = await energyCall("shelly_link", { server: shellyForm.server.trim(), key: shellyForm.key.trim() });
    setBusy(null);
    if (r.error) { say(false, energyErrText(r.error), "shelly"); return; }
    setShellyForm({ server: "", key: "" });
    if (Array.isArray(r.devices)) setDevices(r.devices);
    say(true, r.listed && r.found
      ? `Connected. Found ${r.found} plug${r.found === 1 ? "" : "s"}: give ${r.found === 1 ? "it a name" : "each one a name"} below.`
      : "Connected. Now add each plug by its Device ID: in the Shelly app, open the plug → Settings → Device information → Device ID.", "shelly");
    if (!(r.listed && r.found)) setAddId("");
    await load();
  };
  const addPlug = async () => {
    if (busy || addId == null) return;
    haptic(); setNote(null); setBusy("add");
    const r = await energyCall("shelly_add", { id: addId });
    setBusy(null);
    if (r.error) { say(false, energyErrText(r.error), "add"); return; }
    if (Array.isArray(r.devices)) setDevices(r.devices);
    setAddId(null);
    say(true, r.added ? "Added. Give it a name below." : "That plug's already here.", "plugs");
  };
  const disconnectShelly = async () => {
    if (sure !== "shelly") { haptic(); setSure("shelly"); return; }
    haptic(); setSure(null); setBusy("shelly");
    const r = await energyCall("shelly_unlink");
    setBusy(null);
    if (r.error) { say(false, energyErrText(r.error), "shelly"); return; }
    say(true, "Shelly disconnected. Your plugs' history is kept.", "shelly");
    await load();
  };
  const connectBright = async () => {
    if (busy) return;
    haptic(); setNote(null); setBusy("bright");
    const r = await energyCall("bright_link", { username: brightForm.username.trim(), password: brightForm.password });
    setBusy(null);
    if (r.error && !r.linked) { say(false, energyErrText(r.error), "bright"); return; }
    setBrightForm({ username: "", password: "" });
    say(true, !r.meter ? energyErrText("no_meter") : r.error ? "Connected, but the first read didn't work. Vaulted will try again soon." : "Connected. Your smart meter's last few weeks are in.", "bright");
    await load();
  };
  const syncBright = async () => {
    if (busy) return;
    haptic(); setNote(null); setBusy("bright");
    const r = await energyCall("bright_sync");
    setBusy(null);
    if (r.error && r.ok !== false) { say(false, energyErrText(r.error), "bright"); return; }
    say(r.ok !== false, r.ok !== false ? "Checked Bright." : energyErrText(r.error), "bright");
    await load();
  };
  const disconnectBright = async () => {
    if (sure !== "bright") { haptic(); setSure("bright"); return; }
    haptic(); setSure(null); setBusy("bright");
    const r = await energyCall("bright_unlink");
    setBusy(null);
    if (r.error) { say(false, energyErrText(r.error), "bright"); return; }
    say(true, "Bright disconnected. The days already in are kept.", "bright");
    await load();
  };
  const saveDevice = async () => {
    const e = editDev;
    if (!e || e.saving) return;
    const name = e.name.trim().slice(0, 40);
    if (!name) { setEditDev(x => ({ ...x, err: "Give it a name." })); return; }
    setEditDev(x => ({ ...x, saving: true, err: "" }));
    const { error } = await trackSave(supabase.from("energy_devices").update({ name, icon: e.icon || null, hidden: !!e.hidden }).eq("id", e.id));
    if (error) { reportDbError("saveEnergyDevice", error); setEditDev(x => x && ({ ...x, saving: false, err: "Couldn't save: " + error.message })); return; }
    setDevices(list => list.map(d => (d.id === e.id ? { ...d, name, icon: e.icon || null, hidden: !!e.hidden } : d)));
    setEditDev(null);
  };
  const openEdit = d => setEditDev({ id: d.id, name: d.name || "", icon: d.icon || null, hidden: !!d.hidden, saving: false, err: "" });

  // ── Styles (as Policies) ──
  const card = { background: "#141824", borderRadius: 12, border: "1px solid #1e2535", padding: "13px 14px", marginBottom: 10 };
  const hdr = { fontSize: 11.5, color: SUBTEXT, fontWeight: 700, letterSpacing: 1, textTransform: "uppercase", marginBottom: 6 };
  const small = { fontSize: 13, color: SUBTEXT, lineHeight: 1.5 };
  const mini = { background: "#1e2535", border: "1px solid #2a3050", borderRadius: 7, color: "#8ec5ff", fontSize: 12.5, fontWeight: 700, padding: "7px 11px", cursor: "pointer", whiteSpace: "nowrap", flexShrink: 0 };
  const bigBtn = { background: "#1a3a5a", border: "1px solid #2a5a8a", borderRadius: 10, color: "#8ec5ff", fontSize: 15, fontWeight: 700, padding: "13px", cursor: "pointer" };
  const inp = { width: "100%", boxSizing: "border-box", background: "#0d1117", border: "1px solid #2a3050", borderRadius: 8, color: "#e8eaf0", fontSize: 15, padding: "12px 14px", marginBottom: 10, fontFamily: "inherit" };
  const overlay = { position: "fixed", top: 0, left: 0, right: 0, bottom: 0, zIndex: 210, background: "rgba(0,0,0,0.6)" };
  const sheet = { position: "absolute", left: 0, right: 0, bottom: 0, background: "#141824", borderTop: "1px solid #2a3050", borderRadius: "16px 16px 0 0", padding: "8px 14px", paddingBottom: "calc(16px + env(safe-area-inset-bottom))", maxHeight: "90vh", overflowY: "auto", overflowX: "hidden" };
  const plainBtn = { width: "100%", background: "transparent", border: "none", color: SUBTEXT, fontSize: 13.5, fontWeight: 600, padding: "10px", cursor: "pointer" };
  const seg = on => ({ flex: 1, background: on ? "#1a3a5a" : "transparent", border: "1px solid " + (on ? "#2a5a8a" : "#2a3050"), borderRadius: 8, color: on ? "#8ec5ff" : SUBTEXT, fontSize: 13, fontWeight: 700, padding: "9px 4px", cursor: "pointer" });
  const noteFor = where => note && note.where === where
    ? <div style={{ fontSize: 13.5, color: note.ok ? "#00c88c" : "#ff6b8a", margin: "8px 0 2px", lineHeight: 1.5 }}>{note.text}</div> : null;

  if (state !== "ready") {
    const box = (body, extra) => <div style={{ ...card, textAlign: "center", padding: "22px 14px", lineHeight: 1.55 }}><div style={{ fontSize: 28, marginBottom: 6 }}>⚡</div>{body}{extra}</div>;
    if (state === "loading") return box(<div style={small}>Loading…</div>);
    if (state === "nofactor") return box(<div style={small}>Energy is kept behind two-step sign-in, like the Monzo details. Turn it on in Diag → Bank &amp; two-step.</div>);
    if (state === "locked") return box(<div style={small}>Enter your two-step code to see your energy on this phone.</div>,
      <button onClick={() => { haptic(); onEnterCode(); }} style={{ ...bigBtn, width: "100%", marginTop: 12 }}>Enter code</button>);
    if (state === "missing") return box(<div style={{ ...small, color: "#ffb84a" }}>Energy isn't set up in the database yet. Run the Energy setup SQL in Supabase (Claude sent it to you), then come back.</div>,
      <button onClick={() => { haptic(); setState("loading"); load(); }} style={{ ...bigBtn, width: "100%", marginTop: 12 }}>Check again</button>);
    return box(<div style={{ ...small, color: "#ff6b8a" }}>Couldn't load your energy.</div>,
      <button onClick={() => { haptic(); setState("loading"); load(); }} style={{ ...bigBtn, width: "100%", marginTop: 12 }}>Try again</button>);
  }

  // ── The figures ──
  const shown = devices.filter(d => !d.hidden);
  const ids = shown.map(d => d.id);
  const whOf = {};   // device id -> {day: Wh}
  days.forEach(r => { (whOf[r.device_id] = whOf[r.device_id] || {})[r.day] = Number(r.wh) || 0; });
  const kwhOn = (id, from, to = from) => Object.entries(whOf[id] || {}).reduce((a, [day, wh]) => a + (day >= from && day <= to ? wh : 0), 0) / 1000;
  const plugsOn = (from, to = from) => shown.reduce((a, d) => a + kwhOn(d.id, from, to), 0);
  const money = kwh => { const c = energyCost(kwh, rate); return c == null ? null : fmt(c); };
  const nowWatts = shown.reduce((a, d) => a + (d.online !== false && d.is_on && d.watts ? Number(d.watts) : 0), 0);
  const lastRead = shown.reduce((a, d) => (d.read_at && (!a || d.read_at > a) ? d.read_at : a), null);
  const brightLinked = !!(status && status.bright && status.bright.linked);
  const statusLost = !status;   // the energy function didn't answer: don't offer to connect again
  // Bright: the latest whole day, and this month's days so far.
  const fullDays = house.filter(h => h.halves >= 46).sort((a, b) => b.day.localeCompare(a.day));
  const lastFull = fullDays[0] || null;
  const monthHouse = house.filter(h => h.day >= monthStart);
  const monthHouseKwh = monthHouse.reduce((a, h) => a + h.kwh, 0);
  const monthHouseTo = monthHouse.reduce((a, h) => (h.day > a ? h.day : a), "");
  // Where the month's heading: the use so far over the time covered, for the whole month (shown after a day).
  const nowMs = Date.now();
  const [yy, mm] = today.split("-").map(Number);
  const monthMs = new Date(yy, mm - 1, 1).getTime(), monthDays = new Date(yy, mm, 0).getDate();
  const startOf = list => Math.max(monthMs, list.reduce((a, d) => Math.min(a, Date.parse(d.created_at || "") || Infinity), Infinity));
  const heading = (kwh, from) => { const n = (nowMs - from) / 86400000; return n >= 1 ? kwh / n * monthDays : null; };
  const houseFull = monthHouse.filter(h => h.halves >= 46);
  const houseHeading = houseFull.length >= 2 ? houseFull.reduce((a, h) => a + h.kwh, 0) / houseFull.length * monthDays : null;
  const headingLine = k => k == null ? null : (
    <div style={{ fontSize: 13, color: SUBTEXT, marginTop: 8, lineHeight: 1.5 }}>
      Heading for <b style={{ color: "#e8eaf0" }}>{rate ? money(k) : kwhText(k)}</b> this month
    </div>
  );

  // ── Graphs ──
  const colourOf = id => ENERGY_COLOURS[Math.max(0, ids.indexOf(id)) % ENERGY_COLOURS.length];
  const nameOf = id => (id === "rest" ? "Rest of house" : (devices.find(d => d.id === id) || {}).name || "Plug");
  // The last 10 minutes: the stored readings, then what's come in since the page opened.
  const livePoints = (() => {
    const byT = new Map();
    readings.forEach(r => {
      const t = Date.parse(r.at);
      if (t > nowMs - ENERGY_TRAIL_MS) { const p = byT.get(t) || { t }; p[r.device_id] = Number(r.watts) || 0; byT.set(t, p); }
    });
    trail.forEach(p => { if (p.t > nowMs - ENERGY_TRAIL_MS) byT.set(p.t, { ...(byT.get(p.t) || {}), t: p.t, ...p.w }); });
    return [...byT.values()].sort((a, b) => a.t - b.t);
  })();
  // Today by the hour (kWh), from the readings plus each plug's latest.
  const hourly = {};
  shown.forEach(d => {
    const rs = readings.filter(r => r.device_id === d.id).map(r => ({ at: r.at, total_wh: r.total_wh }));
    const last = rs.length ? Date.parse(rs[rs.length - 1].at) : 0;
    if (d.read_at && d.total_wh != null && Date.parse(d.read_at) > last) rs.push({ at: d.read_at, total_wh: d.total_wh });
    hourly[d.id] = energyHours(rs, today);
  });
  const hourData = Array.from({ length: 24 }, (_, h) => {
    const row = { label: energyHourLabel(h) };
    ids.forEach(id => { row[id] = hourly[id][h] / 1000; });
    return row;
  });
  // The last 30 days (kWh): each plug, and the rest of the house where Bright has the whole day.
  const houseOn = Object.fromEntries(house.map(h => [h.day, h]));
  const dayData = Array.from({ length: 30 }, (_, i) => {
    const day = isoDayShift(today, i - 29), row = { day, label: String(Number(day.slice(8))) };
    let plugs = 0;
    ids.forEach(id => { const k = kwhOn(id, day); row[id] = k; plugs += k; });
    const h = houseOn[day];
    if (brightLinked && h && h.halves >= 46) row.rest = Math.max(0, h.kwh - plugs);
    return row;
  });
  const tip = {
    contentStyle: { background: "#141824", border: "1px solid #2a3050", borderRadius: 8, fontSize: 12.5 },
    labelStyle: { color: "#e8eaf0", fontWeight: 700 }, itemStyle: { padding: 0 },
  };
  const axis = { stroke: SUBTEXT, fontSize: 11, tickLine: false, axisLine: false };
  const kTick = k => (k >= 10 ? Math.round(k) : k >= 1 ? k.toFixed(1) : k > 0 ? k.toFixed(2) : "0");
  const legend = (list, rest) => (
    <div style={{ display: "flex", flexWrap: "wrap", gap: "4px 12px", marginTop: 6 }}>
      {[...list, ...(rest ? ["rest"] : [])].map(id => (
        <span key={id} style={{ fontSize: 12, color: SUBTEXT, display: "flex", alignItems: "center", gap: 5 }}>
          <span style={{ width: 9, height: 9, borderRadius: 2, background: id === "rest" ? ENERGY_REST : colourOf(id) }}/>{nameOf(id)}
        </span>
      ))}
    </div>
  );
  const liveChart = (list, height) => livePoints.length < 2
    ? <div style={{ ...small, padding: "6px 0" }}>The live graph fills in while this page is open.</div>
    : (
      <ResponsiveContainer width="100%" height={height}>
        <LineChart data={livePoints} margin={{ top: 6, right: 4, left: 0, bottom: 0 }}>
          <CartesianGrid stroke="#1e2535" vertical={false}/>
          <XAxis dataKey="t" type="number" domain={[nowMs - ENERGY_TRAIL_MS, nowMs]} ticks={[nowMs - ENERGY_TRAIL_MS, nowMs - ENERGY_TRAIL_MS / 2, nowMs]}
            tickFormatter={t => (nowMs - t < 30000 ? "now" : Math.round((nowMs - t) / 60000) + " min ago")} {...axis}/>
          <YAxis tickFormatter={w => (w >= 1000 ? (w / 1000).toFixed(1) + "k" : Math.round(w))} width={40} {...axis}/>
          <Tooltip {...tip} cursor={{ stroke: "#2a3050" }} labelFormatter={t => new Date(t).toLocaleTimeString("en-GB")} formatter={(v, id) => [wattsText(Number(v) || 0), nameOf(id)]}/>
          {list.map(id => <Line key={id} dataKey={id} stroke={colourOf(id)} strokeWidth={2} dot={false} isAnimationActive={false} connectNulls/>)}
        </LineChart>
      </ResponsiveContainer>
    );
  const hourChart = (list, height) => (
    <ResponsiveContainer width="100%" height={height}>
      <BarChart data={hourData} margin={{ top: 6, right: 4, left: 0, bottom: 0 }}>
        <CartesianGrid stroke="#1e2535" vertical={false}/>
        <XAxis dataKey="label" interval={5} {...axis}/>
        <YAxis tickFormatter={kTick} width={40} {...axis}/>
        <Tooltip {...tip} cursor={{ fill: "rgba(74,158,255,0.08)" }} formatter={(v, id) => [kwhText(Number(v) || 0), nameOf(id)]}/>
        {list.map(id => <Bar key={id} dataKey={id} stackId="a" fill={colourOf(id)} isAnimationActive={false}/>)}
      </BarChart>
    </ResponsiveContainer>
  );
  const daysChart = (list, rest, height) => (
    <ResponsiveContainer width="100%" height={height}>
      <BarChart data={dayData} margin={{ top: 6, right: 4, left: 0, bottom: 0 }}>
        <CartesianGrid stroke="#1e2535" vertical={false}/>
        <XAxis dataKey="label" interval={6} {...axis}/>
        <YAxis tickFormatter={kTick} width={40} {...axis}/>
        <Tooltip {...tip} cursor={{ fill: "rgba(74,158,255,0.08)" }} labelFormatter={(l, p) => (p && p[0] ? energyDayLabel(p[0].payload.day) : l)} formatter={(v, id) => [kwhText(Number(v) || 0), nameOf(id)]}/>
        {list.map(id => <Bar key={id} dataKey={id} stackId="a" fill={colourOf(id)} isAnimationActive={false}/>)}
        {rest && <Bar dataKey="rest" stackId="a" fill={ENERGY_REST} isAnimationActive={false}/>}
      </BarChart>
    </ResponsiveContainer>
  );

  const usageRows = (from, to) => (
    <>
      {shown.map(d => {
        const k = kwhOn(d.id, from, to);
        return (
          <div key={d.id} style={{ display: "flex", alignItems: "baseline", gap: 10, padding: "7px 0", borderBottom: "1px solid #1a1f2e" }}>
            <span style={{ fontSize: 15, flexShrink: 0 }}>{energyIcon(d.icon)}</span>
            <span style={{ flex: 1, minWidth: 0, fontSize: 14.5, color: "#e8eaf0", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{d.name}</span>
            <span style={{ fontSize: 13.5, color: SUBTEXT, flexShrink: 0 }}>{kwhText(k)}</span>
            {rate && <span style={{ fontSize: 15, fontWeight: 700, color: "#e8eaf0", width: 64, textAlign: "right", flexShrink: 0 }}>{money(k)}</span>}
          </div>
        );
      })}
      {shown.length > 1 && (() => {
        const k = plugsOn(from, to);
        return (
          <div style={{ display: "flex", alignItems: "baseline", gap: 10, padding: "8px 0 0" }}>
            <span style={{ flex: 1, fontSize: 13.5, color: SUBTEXT, fontWeight: 700 }}>Total</span>
            <span style={{ fontSize: 13.5, color: SUBTEXT, flexShrink: 0 }}>{kwhText(k)}</span>
            {rate && <span style={{ fontSize: 15.5, fontWeight: 800, color: "#e8eaf0", width: 64, textAlign: "right", flexShrink: 0 }}>{money(k)}</span>}
          </div>
        );
      })()}
    </>
  );

  const editSheet = () => {
    const e = editDev, d = devices.find(x => x.id === e.id) || {};
    const close = () => setEditDev(null);
    return (
      <div onClick={close} onTouchStart={ev => ev.stopPropagation()} style={overlay}>
        <div onClick={ev => ev.stopPropagation()} style={sheet}>
          <SheetGrab onClose={close}/>
          <div style={{ fontSize: 15, color: "#e8eaf0", fontWeight: 800, marginBottom: 4 }}>Name this plug</div>
          <div style={{ ...small, marginBottom: 10 }}>
            {d.online === false ? "Offline right now." : d.is_on ? "Using " + wattsText(Number(d.watts) || 0) + " right now." : "Switched off right now."}
            {" "}Not sure which is which? Switch the device on and watch which plug's watts go up.
          </div>
          <div style={{ display: "flex", gap: 6, marginBottom: 10 }}>
            {ENERGY_ICONS.map(x => (
              <button key={x.k} onClick={() => { haptic(); setEditDev(v => ({ ...v, icon: x.k, name: !v.name.trim() || /^Plug( \d+)?$/.test(v.name.trim()) || ENERGY_ICONS.some(y => y.l === v.name.trim()) ? (x.k === "other" ? v.name : x.l) : v.name })); }} style={seg(e.icon === x.k)}>
                <div style={{ fontSize: 18 }}>{x.e}</div><div style={{ marginTop: 2 }}>{x.l}</div>
              </button>
            ))}
          </div>
          <input value={e.name} onChange={ev => { const v = ev.target.value; setEditDev(x => ({ ...x, name: v })); }} placeholder="e.g. Computer" maxLength={40} style={inp}/>
          <div onClick={() => { haptic(); setEditDev(x => ({ ...x, hidden: !x.hidden })); }} style={{ display: "flex", alignItems: "center", gap: 10, padding: "6px 2px 12px", cursor: "pointer" }}>
            <span style={{ width: 20, height: 20, borderRadius: 5, border: "2px solid " + (e.hidden ? "#4a9eff" : "#2a3050"), background: e.hidden ? "#4a9eff" : "transparent", color: "#000", fontSize: 14, fontWeight: 900, lineHeight: "16px", textAlign: "center" }}>{e.hidden ? "✓" : ""}</span>
            <span style={{ fontSize: 14, color: "#e8eaf0" }}>Hide it (stops reading it)</span>
          </div>
          {d.shelly_id && <div style={{ ...small, marginBottom: 10 }}>Device ID {d.shelly_id}{d.model ? " · " + d.model : ""}</div>}
          {e.err && <div style={{ fontSize: 13.5, color: "#ff6b8a", margin: "0 0 10px" }}>{e.err}</div>}
          <button onClick={saveDevice} disabled={e.saving} style={{ ...bigBtn, width: "100%", opacity: e.saving ? 0.7 : 1 }}>{e.saving ? "Saving…" : "Save"}</button>
          <button onClick={close} style={plainBtn}>Cancel</button>
        </div>
      </div>
    );
  };

  // One plug's own graphs and costs.
  const plugSheet = () => {
    const d = devices.find(x => x.id === pick);
    if (!d) return null;
    const close = () => setPick(null);
    const off = d.online === false, on = !off && d.is_on;
    const todayK = kwhOn(d.id, today), monthK = kwhOn(d.id, monthStart, today);
    const head = heading(monthK, startOf([d]));
    return (
      <div onClick={close} onTouchStart={ev => ev.stopPropagation()} style={overlay}>
        <div onClick={ev => ev.stopPropagation()} style={sheet}>
          <SheetGrab onClose={close}/>
          <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 10 }}>
            <span style={{ fontSize: 26, flexShrink: 0 }}>{energyIcon(d.icon)}</span>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 17, color: "#e8eaf0", fontWeight: 800, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{d.name}</div>
              <div style={{ fontSize: 13, color: off ? "#ffb84a" : on ? "#00c88c" : SUBTEXT }}>{off ? "Offline" : on ? "On" : "Off"}{d.read_at ? " · updated " + agoText(d.read_at) : ""}</div>
            </div>
            <div style={{ fontSize: 22, fontWeight: 800, color: "#e8eaf0", flexShrink: 0 }}>{off ? "–" : wattsText(on ? Number(d.watts) || 0 : 0)}</div>
          </div>
          <div style={hdr}>Last 10 minutes</div>
          {liveChart([d.id], 120)}
          <div style={{ ...hdr, marginTop: 12 }}>Today · {kwhText(todayK)}{rate ? " · " + money(todayK) : ""}</div>
          {hourChart([d.id], 120)}
          <div style={{ ...hdr, marginTop: 12 }}>Last 30 days</div>
          {daysChart([d.id], false, 130)}
          <div style={{ ...small, marginTop: 10 }}>
            {energyMonthName(today)} so far: <b style={{ color: "#e8eaf0" }}>{kwhText(monthK)}</b>{rate ? <> · <b style={{ color: "#e8eaf0" }}>{money(monthK)}</b></> : null}
            {head != null ? <> · heading for about {rate ? money(head) : kwhText(head)}</> : null}
          </div>
          {isOwner && (twoStep
            ? <button onClick={() => { haptic(); setPick(null); openEdit(d); }} style={{ ...bigBtn, width: "100%", marginTop: 12 }}>Rename or hide</button>
            : <button onClick={() => { haptic(); setPick(null); onEnterCode(); }} style={{ ...bigBtn, width: "100%", marginTop: 12 }}>Enter code to rename</button>)}
          <button onClick={close} style={plainBtn}>Close</button>
        </div>
      </div>
    );
  };

  const folded = shellyLinked && brightLinked && !manage && !statusLost;
  // overflowX: a graph's tooltip near the edge mustn't make the page wider than the phone (on iPhones that
  // also makes the sheets wider than the screen).
  const hasGas = brightLinked && (status.bright.gas || gas.length > 0);
  const tab = hasGas ? fuel : "elec";
  const tabBtn = (f, label) => (
    <button key={f} onClick={() => pickFuel(f)} style={{ flex: 1, background: tab === f ? "#1a3a5a" : "transparent", border: "none", borderRadius: 8,
      color: tab === f ? "#8ec5ff" : SUBTEXT, fontSize: 14.5, fontWeight: 700, padding: "10px 8px", cursor: "pointer" }}>{label}</button>
  );
  return (
    <div style={{ overflowX: "hidden" }}>
      {hasGas && (
        <div style={{ display: "flex", gap: 4, background: "#141824", border: "1px solid #1e2535", borderRadius: 11, padding: 4, marginBottom: 12 }}>
          {tabBtn("elec", "⚡ Electricity")}
          {tabBtn("gas", "🔥 Gas")}
        </div>
      )}
      {tab === "elec" && <>
      {!statusLost && !shellyLinked && devices.length === 0 && !brightLinked && (
        <div style={{ ...card, textAlign: "center", padding: "20px 14px", lineHeight: 1.55 }}>
          <div style={{ fontSize: 28, marginBottom: 6 }}>⚡</div>
          <div style={small}>{isOwner ? "See what your computer, treadmill and air con use, and what they cost, from your Shelly smart plugs. Connect Shelly below once the plugs are set up in the Shelly app." : "Nothing's connected yet."}</div>
        </div>
      )}
      {/* ── Right now, and the last 10 minutes ── */}
      {shellyLinked && shown.length > 0 && (
        <div style={card}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
            <div style={hdr}>Right now</div>
            <div style={{ fontSize: 12.5, color: SUBTEXT }}>{lastRead || liveAt ? "updated " + agoText(lastRead || liveAt) : ""}</div>
          </div>
          <div style={{ fontSize: 30, fontWeight: 800, color: "#e8eaf0", lineHeight: 1.15 }}>{wattsText(nowWatts)}</div>
          <div style={{ fontSize: 13, color: SUBTEXT, marginBottom: 6 }}>{rate && nowWatts > 0 ? money(nowWatts / 1000) + " an hour" : "Using now"}</div>
          {shown.map(d => {
            const off = d.online === false, on = !off && d.is_on;
            return (
              <div key={d.id} onClick={() => { haptic(); setPick(d.id); }}
                style={{ display: "flex", alignItems: "center", gap: 10, padding: "9px 0", borderBottom: "1px solid #1a1f2e", cursor: "pointer" }}>
                <span style={{ width: 4, alignSelf: "stretch", borderRadius: 2, background: colourOf(d.id), flexShrink: 0 }}/>
                <span style={{ fontSize: 20, flexShrink: 0 }}>{energyIcon(d.icon)}</span>
                <span style={{ flex: 1, minWidth: 0, fontSize: 15, color: "#e8eaf0", fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{d.name}</span>
                <span style={{ fontSize: 15, fontWeight: 700, color: off ? "#ffb84a" : on ? "#00c88c" : SUBTEXT, flexShrink: 0 }}>
                  {off ? "Offline" : on ? wattsText(Number(d.watts) || 0) : d.watts > 0 ? wattsText(Number(d.watts)) : "Off"}
                </span>
                <span style={{ fontSize: 17, color: SUBTEXT, flexShrink: 0 }}>›</span>
              </div>
            );
          })}
          <div style={{ ...hdr, marginTop: 12 }}>Last 10 minutes</div>
          {liveChart(ids, 150)}
          {livePoints.length > 1 && legend(ids, false)}
          {liveProblem && <div style={{ fontSize: 13, color: "#ffb84a", marginTop: 8, lineHeight: 1.5 }}>{liveProblem}</div>}
        </div>
      )}

      {/* ── Today, this month and the last 30 days ── */}
      {shown.length > 0 && (
        <>
          <div style={card}>
            <div style={hdr}>Today</div>
            {hourChart(ids, 140)}
            {legend(ids, false)}
            <div style={{ marginTop: 6 }}>{usageRows(today, today)}</div>
          </div>
          {monthStart !== today && (
            <div style={card}>
              <div style={hdr}>{energyMonthName(today)} so far</div>
              {usageRows(monthStart, today)}
              {headingLine(heading(plugsOn(monthStart, today), startOf(shown)))}
            </div>
          )}
        </>
      )}
      {(shown.length > 0 || brightLinked) && (
        <div style={card}>
          <div style={hdr}>Last 30 days</div>
          {daysChart(ids, brightLinked, 170)}
          {legend(ids, brightLinked)}
        </div>
      )}

      {/* ── The whole house, from Bright ── */}
      {brightLinked && (
        <div style={card}>
          <div style={hdr}>Whole house</div>
          {!lastFull && !monthHouse.length && <div style={small}>{(status.bright.problem) || "Nothing from your smart meter yet. Bright is usually a day behind."}</div>}
          {lastFull && (() => {
            return (
              <div style={{ padding: "4px 0 8px", borderBottom: monthHouse.length ? "1px solid #1a1f2e" : "none" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 10 }}>
                  <span style={{ fontSize: 14.5, color: "#e8eaf0" }}>{lastFull.day === isoDayShift(today, -1) ? "Yesterday" : energyDayLabel(lastFull.day)}</span>
                  <span><span style={{ fontSize: 13.5, color: SUBTEXT }}>{kwhText(lastFull.kwh)}</span>{rate && <span style={{ fontSize: 15.5, fontWeight: 800, color: "#e8eaf0", marginLeft: 10 }}>{money(lastFull.kwh)}</span>}</span>
                </div>
              </div>
            );
          })()}
          {monthHouse.length > 0 && (() => {
            return (
              <div style={{ paddingTop: 8 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 10 }}>
                  <span style={{ fontSize: 14.5, color: "#e8eaf0" }}>{energyMonthName(today)} to {energyDayLabel(monthHouseTo).replace(/^\w+ /, "")}</span>
                  <span><span style={{ fontSize: 13.5, color: SUBTEXT }}>{kwhText(monthHouseKwh)}</span>{rate && <span style={{ fontSize: 15.5, fontWeight: 800, color: "#e8eaf0", marginLeft: 10 }}>{money(monthHouseKwh)}</span>}</span>
                </div>
              </div>
            );
          })()}
          {headingLine(houseHeading)}
          {status.bright.problem && (lastFull || monthHouse.length > 0) && <div style={{ fontSize: 13, color: "#ffb84a", marginTop: 6, lineHeight: 1.5 }}>{status.bright.problem}</div>}
        </div>
      )}

      {(shown.length > 0 || brightLinked) && !rate && (
        <div style={{ fontSize: 13, color: "#ffb84a", margin: "0 4px 12px", lineHeight: 1.5 }}>{isOwner ? "Add an \"Electricity unit rate\" detail (like 26.28p per kWh) to your energy policy in Policies to see costs." : "Costs show once the electricity rate is added to the energy policy."}</div>
      )}
      </>}

      {/* ── Gas, from Bright (when it has a gas meter for the house) ── */}
      {tab === "gas" && (() => {
        const gasMoney = kwh => { const c = energyCost(kwh, gasRate); return c == null ? null : fmt(c); };
        const gasFull = gas.filter(g => g.halves >= 46).sort((a, b) => b.day.localeCompare(a.day));
        const gasLast = gasFull[0] || null;
        const gasMonth = gas.filter(g => g.day >= monthStart);
        const gasMonthKwh = gasMonth.reduce((a, g) => a + g.kwh, 0);
        const gasMonthTo = gasMonth.reduce((a, g) => (g.day > a ? g.day : a), "");
        const gasMonthFull = gasMonth.filter(g => g.halves >= 46);
        const gasHeading = gasMonthFull.length >= 2 ? gasMonthFull.reduce((a, g) => a + g.kwh, 0) / gasMonthFull.length * monthDays : null;
        const gasOn = Object.fromEntries(gasFull.map(g => [g.day, g.kwh]));
        const gasData = Array.from({ length: 30 }, (_, i) => { const day = isoDayShift(today, i - 29); return { day, label: String(Number(day.slice(8))), gas: gasOn[day] != null ? gasOn[day] : null }; });
        const row = (label, kwh) => (
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 10, padding: "4px 0" }}>
            <span style={{ fontSize: 14.5, color: "#e8eaf0" }}>{label}</span>
            <span><span style={{ fontSize: 13.5, color: SUBTEXT }}>{kwhText(kwh)}</span>{gasRate && <span style={{ fontSize: 15.5, fontWeight: 800, color: "#e8eaf0", marginLeft: 10 }}>{gasMoney(kwh)}</span>}</span>
          </div>
        );
        return (
          <>
          <div style={card}>
            <div style={hdr}>Gas</div>
            {!gasLast && !gasMonth.length && <div style={small}>Nothing from your gas meter yet. Bright is usually a day behind.</div>}
            {gasLast && row(gasLast.day === isoDayShift(today, -1) ? "Yesterday" : energyDayLabel(gasLast.day), gasLast.kwh)}
            {gasMonth.length > 0 && row(energyMonthName(today) + " to " + energyDayLabel(gasMonthTo).replace(/^\w+ /, ""), gasMonthKwh)}
            {gasHeading != null && (
              <div style={{ fontSize: 13, color: SUBTEXT, marginTop: 8, lineHeight: 1.5 }}>
                Heading for <b style={{ color: "#e8eaf0" }}>{gasRate ? gasMoney(gasHeading) : kwhText(gasHeading)}</b> this month
              </div>
            )}
          </div>
            {gasFull.length > 1 && (
              <div style={card}>
                <div style={hdr}>Last 30 days</div>
                <ResponsiveContainer width="100%" height={170}>
                  <BarChart data={gasData} margin={{ top: 6, right: 4, left: 0, bottom: 0 }}>
                    <CartesianGrid stroke="#1e2535" vertical={false}/>
                    <XAxis dataKey="label" interval={6} {...axis}/>
                    <YAxis tickFormatter={kTick} width={40} {...axis}/>
                    <Tooltip {...tip} cursor={{ fill: "rgba(255,159,67,0.08)" }} labelFormatter={(l, p) => (p && p[0] ? energyDayLabel(p[0].payload.day) : l)} formatter={v => [kwhText(Number(v) || 0) + (gasRate ? " · " + gasMoney(Number(v) || 0) : ""), "Gas"]}/>
                    <Bar dataKey="gas" fill="#ff9f43" isAnimationActive={false}/>
                  </BarChart>
                </ResponsiveContainer>
              </div>
            )}
            {!gasRate && (
              <div style={{ fontSize: 13, color: "#ffb84a", margin: "0 4px 12px", lineHeight: 1.5 }}>{isOwner ? "Add a \"Gas unit rate\" detail to the energy policy in Policies to see gas costs." : "Gas costs show once the gas rate is added to the energy policy."}</div>
            )}
          </>
        );
      })()}

      {/* ── Connections: the owner's, folded away once Shelly and Bright are both connected ── */}
      {!isOwner ? null : !twoStep ? (
        <div style={card}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10 }}>
            <div style={{ minWidth: 0 }}>
              <div style={{ ...hdr, marginBottom: 3 }}>Connections</div>
              <div style={small}>{shellyLinked || brightLinked ? [shellyLinked && "Shelly", brightLinked && "Bright"].filter(Boolean).join(" and ") + " connected. " : ""}Enter your two-step code to connect, rename or change these.</div>
            </div>
            <button onClick={() => { haptic(); onEnterCode(); }} style={mini}>Enter code</button>
          </div>
        </div>
      ) : folded ? (
        <div style={card}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10 }}>
            <div style={{ minWidth: 0 }}>
              <div style={{ ...hdr, marginBottom: 3 }}>Connections</div>
              <div style={small}>Shelly · {devices.length} plug{devices.length === 1 ? "" : "s"} · Bright{status.bright.checkedAt ? " checked " + agoText(status.bright.checkedAt) : ""}</div>
            </div>
            <button onClick={() => { haptic(); setManage(true); }} style={mini}>Manage</button>
          </div>
          {(status.shelly.problem || status.bright.problem) && <div style={{ fontSize: 13, color: "#ffb84a", marginTop: 6, lineHeight: 1.5 }}>{status.shelly.problem || status.bright.problem}</div>}
        </div>
      ) : (
        <>
          {/* ── Plugs: connect Shelly, name and add them ── */}
          <div style={card}>
            <div style={hdr}>Smart plugs (Shelly)</div>
            {statusLost ? (
              <div style={small}>Couldn't check the connection just now. <button onClick={() => { haptic(); load(); }} style={{ ...mini, marginLeft: 6 }}>Try again</button></div>
            ) : !shellyLinked ? (
              <>
                <div style={{ ...small, marginBottom: 10 }}>
                  In the Shelly app, go to <b style={{ color: "#e8eaf0" }}>Settings → User settings → Authorization cloud key</b> (it may be under Access and permissions) and tap <b style={{ color: "#e8eaf0" }}>Get key</b>. Copy the server and the key into the boxes below.
                </div>
                <input value={shellyForm.server} onChange={e => { const v = e.target.value; setShellyForm(f => ({ ...f, server: v })); }} placeholder="Server, e.g. https://shelly-103-eu.shelly.cloud" autoCapitalize="none" autoCorrect="off" spellCheck={false} style={inp}/>
                <input value={shellyForm.key} onChange={e => { const v = e.target.value; setShellyForm(f => ({ ...f, key: v })); }} placeholder="Authorization cloud key" autoCapitalize="none" autoCorrect="off" spellCheck={false} style={inp}/>
                <button onClick={connectShelly} disabled={!!busy || !shellyForm.server.trim() || !shellyForm.key.trim()} style={{ ...bigBtn, width: "100%", opacity: busy === "shelly" || !shellyForm.server.trim() || !shellyForm.key.trim() ? 0.6 : 1 }}>{busy === "shelly" ? "Connecting…" : "Connect Shelly"}</button>
                <div style={{ ...small, marginTop: 8 }}>The key lets Vaulted read your plugs. It's kept on Vaulted's server, not on this phone, and Vaulted never switches anything on or off.</div>
              </>
            ) : (
              <>
                {devices.length === 0 && <div style={{ ...small, marginBottom: 8 }}>No plugs yet. Add each one by its Device ID.</div>}
                {devices.map(d => (
                  <div key={d.id} style={{ display: "flex", alignItems: "center", gap: 10, padding: "8px 0", borderBottom: "1px solid #1a1f2e" }}>
                    <span style={{ fontSize: 18, flexShrink: 0, opacity: d.hidden ? 0.5 : 1 }}>{energyIcon(d.icon)}</span>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontSize: 14.5, color: "#e8eaf0", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{d.name}{d.hidden ? " (hidden)" : ""}</div>
                      <div style={{ fontSize: 12.5, color: SUBTEXT }}>{d.hidden ? "Not being read" : d.online === false ? "Offline" : d.read_at ? "Read " + agoText(d.read_at) : "Waiting for its first reading"}</div>
                    </div>
                    <button onClick={() => { haptic(); openEdit(d); }} style={mini}>Edit</button>
                  </div>
                ))}
                {noteFor("plugs")}
                {addId == null
                  ? <button onClick={() => { haptic(); setNote(null); setAddId(""); }} style={{ ...mini, marginTop: 10 }}>＋ Add a plug by Device ID</button>
                  : (
                    <div style={{ marginTop: 10 }}>
                      <div style={{ ...small, marginBottom: 6 }}>In the Shelly app, open the plug → Settings → Device information → <b style={{ color: "#e8eaf0" }}>Device ID</b>.</div>
                      <input value={addId} onChange={e => setAddId(e.target.value)} placeholder="Device ID, e.g. b48a0a1cd978" autoCapitalize="none" autoCorrect="off" spellCheck={false} style={inp}/>
                      <div style={{ display: "flex", gap: 8 }}>
                        <button onClick={addPlug} disabled={!!busy || !addId.trim()} style={{ ...bigBtn, flex: 1, padding: "11px", opacity: busy === "add" || !addId.trim() ? 0.6 : 1 }}>{busy === "add" ? "Adding…" : "Add plug"}</button>
                        <button onClick={() => { setAddId(null); setNote(null); }} style={{ ...mini, padding: "0 14px" }}>Cancel</button>
                      </div>
                      {noteFor("add")}
                    </div>
                  )}
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, marginTop: 12 }}>
                  <span style={{ ...small, minWidth: 0 }}>Connected{status.shelly.checkedAt ? " · checked " + agoText(status.shelly.checkedAt) : ""}</span>
                  <button onClick={disconnectShelly} disabled={!!busy} style={{ ...mini, color: "#ff6b8a" }}>{sure === "shelly" ? "Disconnect?" : "Disconnect"}</button>
                </div>
                {status.shelly.problem && !liveProblem && <div style={{ fontSize: 13, color: "#ffb84a", marginTop: 6, lineHeight: 1.5 }}>{status.shelly.problem}</div>}
              </>
            )}
            {noteFor("shelly")}
          </div>

          {/* ── Bright ── */}
          <div style={card}>
            <div style={hdr}>Smart meter (Bright)</div>
            {statusLost ? (
              <div style={small}>Couldn't check the connection just now.</div>
            ) : !brightLinked ? (
              <>
                <div style={{ ...small, marginBottom: 10 }}>See the whole house's electricity each day, and how much your plugs make up. Use the email and password you sign in to the Bright app with.</div>
                <input value={brightForm.username} onChange={e => { const v = e.target.value; setBrightForm(f => ({ ...f, username: v })); }} type="email" placeholder="Bright email" autoCapitalize="none" autoCorrect="off" spellCheck={false} style={inp}/>
                <input value={brightForm.password} onChange={e => { const v = e.target.value; setBrightForm(f => ({ ...f, password: v })); }} type="password" placeholder="Bright password" autoComplete="off" style={inp}/>
                <button onClick={connectBright} disabled={!!busy || !brightForm.username.trim() || !brightForm.password} style={{ ...bigBtn, width: "100%", opacity: busy === "bright" || !brightForm.username.trim() || !brightForm.password ? 0.6 : 1 }}>{busy === "bright" ? "Connecting…" : "Connect Bright"}</button>
                <div style={{ ...small, marginTop: 8 }}>Your Bright login is kept on Vaulted's server so it can check each day. It's never shown in the app.</div>
              </>
            ) : (
              <>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10 }}>
                  <span style={{ ...small, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>{status.bright.user || "Connected"}{status.bright.checkedAt ? " · checked " + agoText(status.bright.checkedAt) : ""}</span>
                  <span style={{ display: "flex", gap: 6, flexShrink: 0 }}>
                    <button onClick={syncBright} disabled={!!busy} style={mini}>{busy === "bright" ? "Checking…" : "Check now"}</button>
                    <button onClick={disconnectBright} disabled={!!busy} style={{ ...mini, color: "#ff6b8a" }}>{sure === "bright" ? "Disconnect?" : "Disconnect"}</button>
                  </span>
                </div>
              </>
            )}
            {noteFor("bright")}
          </div>
          {manage && shellyLinked && brightLinked && <button onClick={() => { haptic(); setManage(false); }} style={plainBtn}>Fold away</button>}
        </>
      )}

      {pick && plugSheet()}
      {editDev && editSheet()}
    </div>
  );
}

// ── Spotify (v1.36.0, Glyn only) ──────────────────────────────────────────────────────────────
// Glyn's listening stats. The spotify edge function holds the sign-in, saves his plays every 30 minutes
// (Spotify only ever gives the last 50) and fetches his top artists and tracks for Spotify's three periods
// (about 4 weeks, 6 months and a year). All time comes from his "Extended streaming history" download,
// added on this page through spotify_import. Everything is read through owner-only database functions, so
// nothing reaches Hollie's phone; the Home tile and the page only show on his.
const SPOTIFY_GREEN = "#1ed760";
const SPOTIFY_ID_RE = /^[A-Za-z0-9]{22}$/;
const SPOTIFY_PERIODS = [
  { k: "short_term", l: "4 weeks" },
  { k: "medium_term", l: "6 months" },
  { k: "long_term", l: "Year" },
  { k: "all", l: "All time" },
];
const SPOTIFY_TOP_FRESH_MS = 6 * 3600000;   // Spotify's top lists change about once a day
const SPOTIFY_ERR = {
  network: "No connection. Try again when you're back online.",
  two_step: "Enter your two-step code first.",
  owner_only: "Only Glyn can use Spotify here.",
  bad_client_id: "That Client ID doesn't look right. Copy it again from your Spotify app's Settings.",
  bad_secret: "That Client secret doesn't look right. Tap View client secret in Settings and copy it again.",
  same_keys: "The Client ID and Client secret are the same. Copy the secret again.",
  keys_refused: "Spotify didn't accept that Client ID and secret. Copy them again from your Spotify app's Settings.",
  not_configured: "Add your Spotify app's keys first.",
  refused: "Spotify said no. Check your email is under User Management in your Spotify app.",
  busy: "Spotify asked Vaulted to slow down. Try again in a minute.",
  spotify: "Couldn't reach Spotify. Try again in a minute.",
  signin: "Please sign in again.",
  server: "Something went wrong on the server. Try again in a minute.",
};
const spotifyErrText = e => SPOTIFY_ERR[e] || SPOTIFY_ERR.server;
// Back from Spotify's sign-in (?spotify=…).
const SPOTIFY_RETURN = {
  expired: "That Spotify sign-in took too long or was already used. Tap Connect Spotify to try again.",
  cancelled: "Spotify sign-in was cancelled.",
  not_allowed: "Spotify says your account can't use your Spotify app yet. In the Spotify developer dashboard, open the app → User Management, add your name and Spotify email, then connect again.",
  error: "Spotify sign-in didn't work. Please try again.",
};
// Calls the spotify function. Always resolves; failures come back as {error}.
async function spotifyCall(action, extra = {}) {
  try {
    const { data, error } = await supabase.functions.invoke("spotify", { body: { action, ...extra } });
    if (error) {
      let body = null;
      try { if (error.context && typeof error.context.json === "function") body = await error.context.json(); } catch (e) {}
      return { error: (body && body.error) || "network" };
    }
    return data || {};
  } catch (e) { return { error: "network" }; }
}
// "38m", "4h 12m"; whole hours from 100.
const listenText = ms => {
  const m = Math.round((Number(ms) || 0) / 60000);
  if (m < 60) return m + "m";
  const h = Math.floor(m / 60);
  return h >= 100 ? h.toLocaleString("en-GB") + "h" : h + "h " + (m % 60) + "m";
};
const monthYear = iso => (iso ? new Date(iso).toLocaleDateString("en-GB", { month: "short", year: "numeric" }) : "");
// Spotify wants a fresh sign-in 6 months after the last one: the day it's due, and the days left (negative once past).
function spotifyReauth(consentedAt, now = Date.now()) {
  const t = Date.parse(consentedAt || "");
  if (!Number.isFinite(t)) return null;
  const due = new Date(t); due.setMonth(due.getMonth() + 6);
  const day = new Date(now); day.setHours(0, 0, 0, 0);
  const dueDay = new Date(due); dueDay.setHours(0, 0, 0, 0);
  return { due, days: Math.round((dueDay - day) / DAY_MS) };
}
const SPOTIFY_REMIND_DAYS = 14;
// When a play was, for the Recently played list.
function playedWhen(iso, now = new Date()) {
  const d = new Date(iso);
  const t = d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  if (d.toDateString() === now.toDateString()) return t;
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return "Yesterday " + t;
  return d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
}
// Genres from the top artists: each artist's weight (its place, or its listening time for all time) shared
// across its genres. The top six, each with its share.
function spotifyGenres(artists, weightOf) {
  const w = new Map();
  let total = 0;
  (artists || []).forEach((a, i) => {
    const gs = [...new Set((a.genres || []).filter(Boolean))];
    if (!gs.length) return;
    const x = Number(weightOf(a, i)) || 0;
    if (!(x > 0)) return;
    gs.forEach(g => w.set(g, (w.get(g) || 0) + x / gs.length));
    total += x;
  });
  return [...w.entries()].map(([g, v]) => ({ g, share: total ? v / total : 0 })).sort((a, b) => b.share - a.share).slice(0, 6);
}
// A track's key in the history: its Spotify id, or "l:" and a short hash of the artist and name (local files).
function spotifyTrackKey(uri, artist, name) {
  const m = /^spotify:track:([A-Za-z0-9]{22})$/.exec(String(uri || ""));
  if (m) return m[1];
  const s = (String(artist || "") + "|" + String(name || "")).toLowerCase();
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return "l:" + h.toString(36) + s.length.toString(36);
}
// Plays from Spotify's history files (already parsed JSON lists). Extended history: ts (when it stopped,
// UTC), ms_played, master_metadata_* names and spotify_track_uri. Podcasts, audiobooks, videos and plays
// under 30 seconds are left out. Spotify's one-year download (endTime/trackName) is only counted.
function spotifyHistoryRows(lists) {
  const tracks = new Map(), plays = [];
  let basic = 0, from = null, to = null;
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const p of list) {
      if (!p || typeof p !== "object") continue;
      if (p.endTime && p.trackName && p.ts == null) { basic++; continue; }
      const name = p.master_metadata_track_name;
      if (!name || p.episode_name || p.spotify_episode_uri || p.audiobook_title || !p.ts) continue;
      const ms = Math.round(Number(p.ms_played) || 0);
      const t = Date.parse(p.ts);
      if (ms < 30000 || !Number.isFinite(t)) continue;
      const artist = p.master_metadata_album_artist_name || "";
      const key = spotifyTrackKey(p.spotify_track_uri, artist, name);
      if (!tracks.has(key)) tracks.set(key, { k: key, t: String(name).slice(0, 300), a: String(artist).slice(0, 300) || null, al: p.master_metadata_album_album_name ? String(p.master_metadata_album_album_name).slice(0, 300) : null });
      const at = new Date(t).toISOString();
      plays.push([at, key, ms]);
      if (!from || at < from) from = at;
      if (!to || at > to) to = at;
    }
  }
  plays.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return { tracks, plays, basic, from, to };
}
// The files picked: Spotify's zip (only its audio history files are opened, one at a time, as they can be
// large) or the JSON files themselves.
async function readSpotifyHistory(files, onStep) {
  const lists = [];
  let other = 0;
  for (const f of files) {
    const name = String(f.name || "").toLowerCase();
    if (/\.zip$/.test(name) || /zip/.test(f.type || "")) {
      const { unzipSync, strFromU8 } = await import("fflate");
      const buf = new Uint8Array(await f.arrayBuffer());
      const names = [];
      unzipSync(buf, { filter: e => { if (/\.json$/i.test(e.name)) names.push(e.name); return false; } });
      for (const n of names) {
        const base = n.split("/").pop();
        if (!/^(Streaming_History_Audio|endsong|StreamingHistory)/i.test(base)) { other++; continue; }
        if (onStep) onStep("Reading " + base + "…");
        const one = unzipSync(buf, { filter: e => e.name === n });
        try { lists.push(JSON.parse(strFromU8(one[n]))); } catch (e) { other++; }
        await new Promise(r => setTimeout(r, 0));   // let the page show progress
      }
    } else if (/\.json$/.test(name) || /json/.test(f.type || "")) {
      if (onStep) onStep("Reading " + f.name + "…");
      try { lists.push(JSON.parse(await f.text())); } catch (e) { other++; }
    } else other++;
  }
  return { ...spotifyHistoryRows(lists), other };
}
// Into the database in batches (each track's names go once, with its first batch). Plays already there are
// skipped, so adding the same file twice changes nothing. Returns how many plays were new.
async function saveSpotifyHistory(got, onStep) {
  const BATCH = 3000;
  const sent = new Set();
  let added = 0;
  for (let i = 0; i < got.plays.length; i += BATCH) {
    const chunk = got.plays.slice(i, i + BATCH);
    const tr = [];
    for (const p of chunk) if (!sent.has(p[1])) { sent.add(p[1]); tr.push(got.tracks.get(p[1])); }
    const { data, error } = await jwtRetry(() => supabase.rpc("spotify_import", { p_tracks: tr, p_plays: chunk }));
    if (error) throw error;
    added += (data && Number(data.added)) || 0;
    if (onStep) onStep("Saving " + Math.min(i + BATCH, got.plays.length).toLocaleString("en-GB") + " of " + got.plays.length.toLocaleString("en-GB") + " plays…");
  }
  return added;
}
// Home's Spotify tile and reminder (Glyn only): this week's listening and when Spotify wants a fresh sign-in.
function useSpotifyHome(user, on, tick) {
  const [data, setData] = useState(null);
  useEffect(() => {
    if (!user || !on) { setData(null); return; }
    let gone = false;
    Promise.resolve(supabase.rpc("spotify_home")).then(({ data, error }) => { if (!gone && !error && data) setData(data); }).catch(() => {});
    return () => { gone = true; };
  }, [user, on, tick]);
  return data;
}
function spotifyTileLine(h) {
  if (!h) return "Your listening stats";
  if (h.linked && h.status === "reauth") return "Sign in to Spotify again";
  if (Number(h.week_ms) > 0) return listenText(h.week_ms) + " this week";
  return h.linked ? "Your listening stats" : "Connect your Spotify";
}

function SpotifyPage({ user, mfa, onEnterCode, reloadTick, returned, onReturnTaken }) {
  const twoStep = mfa.level === "aal2";
  const [state, setState] = useState("loading");     // loading | ready | error
  const [status, setStatus] = useState(null);        // from the spotify function: keys, sign-in, history
  const [period, setPeriod] = useState(() => { const v = load(SK.spotifyPeriod, "short_term"); return SPOTIFY_PERIODS.some(p => p.k === v) ? v : "short_term"; });
  const [tops, setTops] = useState(() => { const v = load(SK.spotifyTop, {}); return v && typeof v === "object" && !Array.isArray(v) ? v : {}; });
  const [topErr, setTopErr] = useState(null);
  const [all, setAll] = useState(null);              // spotify_alltime
  const [allMeta, setAllMeta] = useState({ tracks: {}, artists: {} });
  const [days, setDays] = useState(null);            // [{day, ms, plays}]
  const [recent, setRecent] = useState(null);        // [{at, id, name, artists, image}]
  const [recentErr, setRecentErr] = useState(null);
  const [more, setMore] = useState({ artists: false, tracks: false, recent: false });
  const [keys, setKeys] = useState({ id: "", secret: "", open: false });
  const [busy, setBusy] = useState(null);
  const [note, setNote] = useState(null);            // {ok, text, where}
  const [signingIn, setSigningIn] = useState(false);
  const [sure, setSure] = useState(null);            // "unlink" / "forget": tapped once
  const [importing, setImporting] = useState(null);  // progress while reading and saving the history
  const [copied, setCopied] = useState(false);
  const fileInput = useRef(null);
  const tapAt = useRef(0), gotAt = useRef(0), lastSig = useRef(null);
  const topsRef = useRef(tops); topsRef.current = tops;
  const periodRef = useRef(period); periodRef.current = period;
  const signRef = useRef("");
  const asked = useRef(new Set());                   // all-time pictures already asked for on this visit
  const today = localISO();
  const monthStart = today.slice(0, 8) + "01";
  const daysFrom = [monthStart, isoDayShift(today, -29)].sort()[0];
  const say = (ok, text, where) => setNote({ ok, text, where });

  const loadStatus = useCallback(async () => { const st = await spotifyCall("status"); if (!st.error) setStatus(st); return st; }, []);
  const loadDays = useCallback(async () => {
    const { data, error } = await jwtRetry(() => supabase.rpc("spotify_days", { p_from: daysFrom, p_to: today }));
    if (!error) setDays(Array.isArray(data) ? data : []);
  }, [daysFrom, today]);
  const loadAll = useCallback(async () => {
    const { data, error } = await jwtRetry(() => supabase.rpc("spotify_alltime"));
    if (!error && data) setAll(data);
  }, []);
  const loadTop = useCallback(async (range, force) => {
    const have = topsRef.current[range];
    if (!force && have && Date.now() - (Date.parse(have.at) || 0) < SPOTIFY_TOP_FRESH_MS) return;
    const r = await spotifyCall("top", { range });
    if (r.error) { setTopErr(r.problem || spotifyErrText(r.error)); return; }
    if (r.status !== "ok") return;
    setTopErr(null);
    setTops(t => { const next = { ...t, [range]: { at: r.at, artists: r.artists || [], tracks: r.tracks || [] } }; save(SK.spotifyTop, next); return next; });
  }, []);
  const loadRecent = useCallback(async () => {
    const r = await spotifyCall("recent");
    if (r.error) { setRecentErr(r.problem || spotifyErrText(r.error)); return; }
    setRecentErr(null);
    if (Array.isArray(r.items)) setRecent(r.items);
  }, []);
  const loadPage = useCallback(async force => {
    const st = await loadStatus();
    if (st.error) { setState(s => (s === "ready" ? "ready" : "error")); return; }
    setState("ready");
    const ok = st.linked && st.status === "ok";
    if (ok) await loadRecent();        // saves the latest plays first, so the days include them
    await loadDays();
    const p = periodRef.current;
    if (p === "all" || !ok) loadAll();
    if (ok && p !== "all") loadTop(p, force);
  }, [loadStatus, loadRecent, loadDays, loadAll, loadTop]);
  useEffect(() => { loadPage(false); }, [loadPage]);
  // Pull to refresh: everything again, the top lists too.
  const firstTick = useRef(reloadTick);
  useEffect(() => { if (reloadTick !== firstTick.current) loadPage(true); }, [reloadTick, loadPage]);

  // Back from Spotify's sign-in in this window (pop-ups blocked).
  useEffect(() => {
    if (!returned) return;
    onReturnTaken();
    if (returned === "linked") { say(true, "Spotify's connected.", "top"); loadPage(true); }
    else say(false, SPOTIFY_RETURN[returned] || SPOTIFY_RETURN.error, "connect");
  }, [returned, onReturnTaken, loadPage]);
  // Spotify's sign-in is open in another tab: watch for it to finish (the sign-in time on the server changes).
  useEffect(() => {
    if (!signingIn) return;
    let stop = false, running = false, timer = null, tries = 0;
    const tick = async () => {
      if (stop || running) return;
      running = true; clearTimeout(timer);
      let st;
      try { st = await spotifyCall("status"); } finally { running = false; }
      if (stop) return;
      tries++;
      if (st && !st.error && st.linked && st.status === "ok" && (st.consentedAt || "") !== signRef.current) {
        setSigningIn(false); setStatus(st); haptic("success"); say(true, "Spotify's connected.", "top"); loadPage(true);
        return;
      }
      if (tries >= 200) { setSigningIn(false); say(false, "The Spotify sign-in didn't finish. Tap Connect Spotify to try again.", "connect"); return; }
      timer = setTimeout(tick, 3000);
    };
    tick();
    const onVis = () => { if (!document.hidden) tick(); };
    document.addEventListener("visibilitychange", onVis);
    return () => { stop = true; clearTimeout(timer); document.removeEventListener("visibilitychange", onVis); };
  }, [signingIn, loadPage]);

  // All time: pictures (and genres) for the artists and tracks on show that don't have one yet.
  const linkedOk = !!(status && status.linked && status.status === "ok");
  useEffect(() => {
    if (!all || !linkedOk || period !== "all") return;
    const tn = more.tracks ? 50 : 10, an = more.artists ? 50 : 10;
    const tracks = (all.top_tracks || []).slice(0, tn).filter(t => !t.image && SPOTIFY_ID_RE.test(t.key) && !asked.current.has("t:" + t.key)).map(t => t.key).slice(0, 20);
    const artists = (all.top_artists || []).slice(0, an).filter(a => !a.image && !asked.current.has("a:" + a.name)).map(a => a.name).slice(0, 20);
    if (!tracks.length && !artists.length) return;
    tracks.forEach(k => asked.current.add("t:" + k)); artists.forEach(n => asked.current.add("a:" + n));
    spotifyCall("meta", { tracks, artists }).then(r => {
      if (r && !r.error) setAllMeta(m => ({ tracks: { ...m.tracks, ...(r.tracks || {}) }, artists: { ...m.artists, ...(r.artists || {}) } }));
    });
  }, [all, linkedOk, period, more.tracks, more.artists]);

  // ── Actions ──
  const pickPeriod = k => {
    if (k === period) return;
    haptic(); setPeriod(k); save(SK.spotifyPeriod, k);
    setMore(m => ({ ...m, artists: false, tracks: false }));
    if (k === "all") loadAll(); else if (linkedOk) loadTop(k, false);
  };
  const saveKeys = async () => {
    if (busy) return;
    haptic(); setNote(null); setBusy("keys");
    const r = await spotifyCall("config", { clientId: keys.id.trim(), clientSecret: keys.secret.trim() });
    setBusy(null);
    if (r.error) { say(false, spotifyErrText(r.error), "connect"); return; }
    haptic("success");
    setKeys({ id: "", secret: "", open: false });
    say(true, "Keys saved. Now tap Connect Spotify.", "connect");
    await loadStatus();
  };
  const connect = async () => {
    if (busy) return;
    haptic(); setNote(null); setBusy("link");
    const r = await spotifyCall("link");
    setBusy(null);
    if (!r.url) { say(false, spotifyErrText(r.error), "connect"); return; }
    signRef.current = (status && status.consentedAt) || "";
    const w = window.open(r.url, "_blank");
    if (w) { try { w.opener = null; } catch (e) {} setSigningIn(true); return; }
    window.location.href = r.url;   // pop-ups blocked: sign in in this window instead
  };
  const disconnect = async () => {
    if (sure !== "unlink") { haptic(); setSure("unlink"); return; }
    haptic(); setSure(null); setBusy("unlink");
    const r = await spotifyCall("unlink");
    setBusy(null);
    if (r.error) { say(false, spotifyErrText(r.error), "connection"); return; }
    say(true, "Disconnected. The plays already saved are kept.", "connect");
    await loadStatus();
  };
  const removeHistory = async () => {
    if (sure !== "forget") { haptic(); setSure("forget"); return; }
    haptic(); setSure(null); setBusy("forget");
    const { error } = await supabase.rpc("spotify_forget_history");
    setBusy(null);
    if (error) { say(false, spotifyErrText(/two_step/.test(error.message || "") ? "two_step" : isNetworkError(error) ? "network" : "server"), "history"); return; }
    say(true, "Your history download is removed. Add it again any time.", "history");
    await Promise.all([loadStatus(), loadAll(), loadDays()]);
  };
  const copyRedirect = async () => {
    haptic();
    try { await navigator.clipboard.writeText(status.redirect); setCopied(true); setTimeout(() => setCopied(false), 2000); } catch (e) {}
  };
  // The history download, from the file picker.
  const importHistory = async (files, input) => {
    gotAt.current = Date.now();
    const fs = Array.from(files || []);
    if (input) input.value = "";
    if (!fs.length || importing) return;
    const sig = fs.map(f => f.name + ":" + f.size + ":" + (f.lastModified || 0)).join("|");
    if (lastSig.current && lastSig.current.sig === sig && lastSig.current.tap === tapAt.current) return;   // change and input both fired
    lastSig.current = { sig, tap: tapAt.current };
    setNote(null); setImporting("Reading your history…");
    try {
      const got = await readSpotifyHistory(fs, setImporting);
      if (!got.plays.length) {
        say(false, got.basic
          ? "That's Spotify's one-year download. For all time, ask Spotify for Extended streaming history instead."
          : "No listening history in that file. Pick the zip from Spotify's email (my_spotify_data.zip).", "history");
        return;
      }
      const added = await saveSpotifyHistory(got, setImporting);
      haptic("success");
      const dup = got.plays.length - added;
      say(true, "Added " + added.toLocaleString("en-GB") + " plays, " + monthYear(got.from) + " to " + monthYear(got.to) + "."
        + (dup > 0 ? " " + dup.toLocaleString("en-GB") + " were already here." : ""), "top");
      setPeriod("all"); save(SK.spotifyPeriod, "all");
      await Promise.all([loadStatus(), loadAll(), loadDays()]);
    } catch (e) {
      say(false, isNetworkError(e) ? "Lost the connection part way. Add the file again: plays already saved are skipped." : "Couldn't read that file. Use the zip straight from Spotify's email.", "history");
    } finally { setImporting(null); }
  };
  const importRef = useRef(importHistory); importRef.current = importHistory;
  const pickFile = () => {
    if (importing) return;
    haptic(); tapAt.current = Date.now(); setNote(null);
    const el = fileInput.current;
    if (el) { el.value = ""; el.click(); }
  };
  // Android sometimes fills the file box without saying so: look at it on coming back.
  useEffect(() => {
    const rescue = () => setTimeout(() => {
      const el = fileInput.current;
      if (!el || !tapAt.current || Date.now() - tapAt.current > 3 * 60000 || gotAt.current >= tapAt.current) return;
      if (el.files && el.files.length) importRef.current(el.files, el);
    }, 180);
    const onVis = () => { if (!document.hidden) rescue(); };
    document.addEventListener("visibilitychange", onVis);
    window.addEventListener("focus", rescue);
    return () => { document.removeEventListener("visibilitychange", onVis); window.removeEventListener("focus", rescue); };
  }, []);

  // ── Styles (as Energy) ──
  const card = { background: "#141824", borderRadius: 12, border: "1px solid #1e2535", padding: "13px 14px", marginBottom: 10 };
  const hdr = { fontSize: 11.5, color: SUBTEXT, fontWeight: 700, letterSpacing: 1, textTransform: "uppercase", marginBottom: 6 };
  const small = { fontSize: 13, color: SUBTEXT, lineHeight: 1.5 };
  const mini = { background: "#1e2535", border: "1px solid #2a3050", borderRadius: 7, color: "#8ec5ff", fontSize: 12.5, fontWeight: 700, padding: "7px 11px", cursor: "pointer", whiteSpace: "nowrap", flexShrink: 0, fontFamily: "inherit" };
  const bigBtn = { background: "#1a3a5a", border: "1px solid #2a5a8a", borderRadius: 10, color: "#8ec5ff", fontSize: 15, fontWeight: 700, padding: "13px", cursor: "pointer", fontFamily: "inherit" };
  const greenBtn = { ...bigBtn, background: "rgba(30,215,96,0.14)", border: "1px solid rgba(30,215,96,0.5)", color: SPOTIFY_GREEN };
  const inp = { width: "100%", boxSizing: "border-box", background: "#0d1117", border: "1px solid #2a3050", borderRadius: 8, color: "#e8eaf0", fontSize: 15, padding: "12px 14px", marginBottom: 10, fontFamily: "inherit" };
  const moreBtn = { width: "100%", background: "transparent", border: "none", color: "#8ec5ff", fontSize: 13.5, fontWeight: 700, padding: "10px 0 2px", cursor: "pointer", fontFamily: "inherit" };
  const noteFor = where => note && note.where === where
    ? <div style={{ fontSize: 13.5, color: note.ok ? "#00c88c" : "#ff6b8a", margin: "8px 0 2px", lineHeight: 1.5 }}>{note.text}</div> : null;
  const codeBtn = <button onClick={() => { haptic(); onEnterCode(); }} style={mini}>Enter code</button>;
  const fileEl = <input ref={fileInput} type="file" accept=".zip,.json,application/zip,application/json" multiple
    onChange={e => importHistory(e.target.files, e.target)} onInput={e => importHistory(e.target.files, e.target)} style={{ display: "none" }}/>;
  const pic = (src, round, size = 44) => src
    ? <img src={src} alt="" loading="lazy" referrerPolicy="no-referrer" style={{ width: size, height: size, borderRadius: round ? size / 2 : 6, objectFit: "cover", flexShrink: 0, background: "#1e2535" }}/>
    : <span style={{ width: size, height: size, borderRadius: round ? size / 2 : 6, background: "#1e2535", flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center" }}><LineIcon d={ICON.music} size={Math.round(size * 0.42)}/></span>;
  // One row of a list: place, picture, name and a line under it, a figure on the right; opens in Spotify.
  const row = (k, { n, img, round, title, sub, right, href }) => {
    const style = { display: "flex", alignItems: "center", gap: 10, padding: "7px 0", borderBottom: "1px solid #1a1f2e", textDecoration: "none", color: "inherit" };
    const body = <>
      {n != null && <span style={{ width: 20, textAlign: "right", fontSize: 13, fontWeight: 700, color: SUBTEXT, flexShrink: 0 }}>{n}</span>}
      {pic(img, round)}
      <span style={{ flex: 1, minWidth: 0 }}>
        <span style={{ display: "block", fontSize: 14.5, fontWeight: 700, color: "#e8eaf0", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{title}</span>
        {sub && <span style={{ display: "block", fontSize: 12.5, color: SUBTEXT, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", marginTop: 1 }}>{sub}</span>}
      </span>
      {right && <span style={{ fontSize: 12.5, color: SUBTEXT, flexShrink: 0, textAlign: "right", lineHeight: 1.35 }}>{right}</span>}
    </>;
    return href ? <a key={k} href={href} target="_blank" rel="noopener noreferrer" style={style}>{body}</a> : <div key={k} style={style}>{body}</div>;
  };
  const openUrl = (kind, id) => (id && SPOTIFY_ID_RE.test(id) ? "https://open.spotify.com/" + kind + "/" + id : null);

  if (state !== "ready") {
    const box = (body, extra) => <div style={{ ...card, textAlign: "center", padding: "22px 14px", lineHeight: 1.55 }}><div style={{ marginBottom: 8, display: "flex", justifyContent: "center" }}><LineIcon d={ICON.music} size={28} color={SPOTIFY_GREEN}/></div>{body}{extra}</div>;
    if (state === "loading") return box(<div style={small}>Loading…</div>);
    return box(<div style={{ ...small, color: "#ff6b8a" }}>Couldn't load Spotify.</div>,
      <button onClick={() => { haptic(); setState("loading"); loadPage(false); }} style={{ ...bigBtn, width: "100%", marginTop: 12 }}>Try again</button>);
  }

  // ── What there is to show ──
  const configured = !!(status && status.configured);
  const linked = !!(status && status.linked);
  const reauth = linked && status.status === "reauth";
  const hist = status && status.history && status.history.plays > 0 ? status.history : null;
  const showStats = linked || !!hist;
  const shownPeriod = !linked && hist ? "all" : period;
  const top = shownPeriod === "all" ? null : tops[shownPeriod] || null;
  const allArtists = all ? (all.top_artists || []).map(a => {
    const m = allMeta.artists[a.name] || {};
    return { name: a.name, image: a.image || m.image || null, genres: (a.genres && a.genres.length ? a.genres : m.genres) || [], id: a.id || null, ms: a.ms, plays: a.plays };
  }) : [];
  const allTracks = all ? (all.top_tracks || []).map(t => ({ key: t.key, name: t.name || "Unknown", artists: t.artist || "", image: t.image || (allMeta.tracks[t.key] || {}).image || null, plays: t.plays, ms: t.ms })) : [];
  const artistsList = shownPeriod === "all" ? allArtists : top ? top.artists : [];
  const tracksList = shownPeriod === "all" ? allTracks : top ? top.tracks : [];
  const genres = shownPeriod === "all" ? spotifyGenres(allArtists, a => a.ms) : spotifyGenres(artistsList, (a, i) => 50 - i);
  const reauthInfo = linked && !reauth ? spotifyReauth(status.consentedAt) : null;

  // Listening time: this week (from Monday), this month, the last 30 days.
  const byDay = Object.fromEntries((days || []).map(d => [d.day, Number(d.ms) || 0]));
  const weekStart = (() => { const d = new Date(); return localISO(new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7))); })();
  const sumFrom = from => Object.entries(byDay).reduce((a, [d, v]) => (d >= from && d <= today ? a + v : a), 0);
  const weekMs = sumFrom(weekStart), monthMs = sumFrom(monthStart);
  const last30 = []; for (let i = 29; i >= 0; i--) last30.push(isoDayShift(today, -i));
  const maxDay = Math.max(0, ...last30.map(d => byDay[d] || 0));
  const bestDay = maxDay > 0 ? last30.find(d => byDay[d] === maxDay) : null;
  const countingFrom = !hist && status && status.linkedAt ? localISO(new Date(status.linkedAt)) : null;

  const listCard = (title, list, kind) => {
    const isArtists = kind === "artists";
    const open = more[kind];
    const shown = list.slice(0, open ? 50 : 10);
    return (
      <div style={card}>
        <div style={hdr}>{title}</div>
        {shown.map((x, i) => isArtists
          ? row("a" + i + x.name, { n: i + 1, img: x.image, round: true, title: x.name,
              sub: shownPeriod === "all" ? x.plays.toLocaleString("en-GB") + " plays" : (x.genres || []).slice(0, 2).join(", ") || null,
              right: shownPeriod === "all" ? listenText(x.ms) : null, href: openUrl("artist", x.id) })
          : row("t" + i + (x.id || x.key), { n: i + 1, img: x.image, title: x.name, sub: x.artists || null,
              right: shownPeriod === "all" ? x.plays.toLocaleString("en-GB") + " plays" : null, href: openUrl("track", x.id || x.key) }))}
        {list.length > 10 && <button onClick={() => { haptic(); setMore(m => ({ ...m, [kind]: !m[kind] })); }} style={moreBtn}>{open ? "Show fewer" : "Show all " + Math.min(list.length, 50)}</button>}
      </div>
    );
  };

  return (
    <div style={{ overflowX: "hidden" }}>
      {fileEl}
      {note && note.where === "top" && <div style={{ ...card, borderColor: note.ok ? "#1a4030" : "#5a1a2a", color: note.ok ? "#00c88c" : "#ff6b8a", fontSize: 13.5, fontWeight: 600 }}>{note.text}</div>}

      {/* ── Connect: keys, then the sign-in (or a fresh one after 6 months) ── */}
      {(!linked || reauth) && (
        <div style={{ ...card, borderColor: reauth ? "#ffb84a" : "#1e2535" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 8 }}>
            <LineIcon d={ICON.music} size={22} color={reauth ? "#ffb84a" : SPOTIFY_GREEN}/>
            <span style={{ fontSize: 16, fontWeight: 800, color: reauth ? "#ffb84a" : "#e8eaf0" }}>{reauth ? "Sign in to Spotify again" : "Connect Spotify"}</span>
          </div>
          {reauth
            ? <div style={{ ...small, marginBottom: 10 }}>Spotify asks for a fresh sign-in every 6 months. Until then, new plays aren't being saved.</div>
            : !configured
              ? <>
                  <div style={{ ...small, marginBottom: 8 }}>See your top artists, songs and genres, and how much you listen. First, make a Spotify app on <b style={{ color: "#e8eaf0" }}>developer.spotify.com/dashboard</b> → Create app. Tick <b style={{ color: "#e8eaf0" }}>Web API</b> and add this Redirect URI:</div>
                  <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 10 }}>
                    <div style={{ flex: 1, minWidth: 0, background: "#0d1117", border: "1px solid #2a3050", borderRadius: 8, padding: "9px 10px", fontSize: 12, color: "#e8eaf0", wordBreak: "break-all", lineHeight: 1.4 }}>{status && status.redirect}</div>
                    <button onClick={copyRedirect} style={mini}>{copied ? "Copied" : "Copy"}</button>
                  </div>
                  <div style={{ ...small, marginBottom: 10 }}>Then copy the app's <b style={{ color: "#e8eaf0" }}>Client ID</b> and <b style={{ color: "#e8eaf0" }}>Client secret</b> from its Settings into the boxes below.</div>
                </>
              : <div style={{ ...small, marginBottom: 10 }}>Your Spotify app's keys are saved. Tap Connect Spotify and agree to let Vaulted read your listening.</div>}
          {(!configured || keys.open) && (
            !twoStep
              ? <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, marginBottom: 8 }}><span style={small}>{mfa.hasFactor ? "Enter your two-step code to add the keys." : "Two-step sign-in is needed: turn it on in Diag → Bank & two-step."}</span>{mfa.hasFactor && codeBtn}</div>
              : <>
                  <input value={keys.id} onChange={e => { const v = e.target.value; setKeys(k => ({ ...k, id: v })); }} placeholder="Client ID" autoCapitalize="none" autoCorrect="off" spellCheck={false} autoComplete="off" style={inp}/>
                  <input value={keys.secret} onChange={e => { const v = e.target.value; setKeys(k => ({ ...k, secret: v })); }} placeholder="Client secret" autoCapitalize="none" autoCorrect="off" spellCheck={false} autoComplete="off" style={inp}/>
                  <button onClick={saveKeys} disabled={!!busy || !keys.id.trim() || !keys.secret.trim()} style={{ ...bigBtn, width: "100%", opacity: busy === "keys" || !keys.id.trim() || !keys.secret.trim() ? 0.6 : 1 }}>{busy === "keys" ? "Checking…" : "Save keys"}</button>
                  <div style={{ ...small, marginTop: 8 }}>The keys are kept on Vaulted's server, not on this phone.</div>
                </>
          )}
          {configured && !keys.open && (
            !twoStep
              ? <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10 }}><span style={small}>{mfa.hasFactor ? "Enter your two-step code to connect." : "Two-step sign-in is needed: turn it on in Diag → Bank & two-step."}</span>{mfa.hasFactor && codeBtn}</div>
              : <>
                  <button onClick={connect} disabled={!!busy || signingIn} style={{ ...greenBtn, width: "100%", opacity: busy === "link" ? 0.6 : 1 }}>{signingIn ? "Waiting for Spotify…" : busy === "link" ? "Opening Spotify…" : reauth ? "Sign in again" : "Connect Spotify"}</button>
                  {signingIn && <div style={{ ...small, marginTop: 8 }}>Sign in and tap Agree in the Spotify tab, then come back here. <button onClick={() => setSigningIn(false)} style={{ ...mini, marginLeft: 6 }}>Stop</button></div>}
                  {!reauth && <button onClick={() => { haptic(); setKeys(k => ({ ...k, open: true })); }} style={{ ...moreBtn, color: SUBTEXT, fontWeight: 600 }}>Change keys</button>}
                </>
          )}
          {noteFor("connect")}
        </div>
      )}

      {showStats && <>
        {/* ── Listening time ── */}
        {linked && (
          <div style={card}>
            <div style={{ display: "flex", justifyContent: "space-between", gap: 10 }}>
              <div>
                <div style={hdr}>This week</div>
                <div style={{ fontSize: 30, fontWeight: 800, color: "#e8eaf0", lineHeight: 1.15 }}>{listenText(weekMs)}</div>
              </div>
              <div style={{ textAlign: "right" }}>
                <div style={hdr}>{energyMonthName(today)}</div>
                <div style={{ fontSize: 20, fontWeight: 800, color: "#e8eaf0", lineHeight: 1.4 }}>{listenText(monthMs)}</div>
              </div>
            </div>
            <div style={{ ...hdr, marginTop: 12 }}>Last 30 days</div>
            <div style={{ display: "flex", alignItems: "flex-end", gap: 2, height: 84 }} aria-label="Listening time each day for the last 30 days">
              {last30.map(d => {
                const v = byDay[d] || 0;
                return <div key={d} title={energyDayLabel(d) + ": " + listenText(v)} style={{ flex: 1, minWidth: 0, height: v ? Math.max(3, Math.round(v / maxDay * 84)) : 2, borderRadius: 2,
                  background: v ? (d === today ? SPOTIFY_GREEN : "rgba(30,215,96,0.5)") : "#1e2535" }}/>;
              })}
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, color: SUBTEXT, marginTop: 4 }}><span>{energyDayLabel(last30[0])}</span><span>Today</span></div>
            {bestDay && <div style={{ ...small, marginTop: 8 }}>Most in a day: <b style={{ color: "#e8eaf0" }}>{listenText(maxDay)}</b> on {energyDayLabel(bestDay)}</div>}
            {countingFrom && countingFrom > last30[0] && <div style={{ ...small, marginTop: 4 }}>Counting since you connected on {energyDayLabel(countingFrom)}.</div>}
          </div>
        )}

        {/* ── The period: Spotify's three, or all time ── */}
        {linked && (
          <div style={{ display: "flex", gap: 4, background: "#141824", border: "1px solid #1e2535", borderRadius: 11, padding: 4, marginBottom: 10 }} role="tablist" aria-label="Period">
            {SPOTIFY_PERIODS.map(p => (
              <button key={p.k} role="tab" aria-selected={period === p.k} onClick={() => pickPeriod(p.k)} style={{ flex: 1, minWidth: 0, background: period === p.k ? "rgba(30,215,96,0.14)" : "transparent",
                border: "1px solid " + (period === p.k ? "rgba(30,215,96,0.5)" : "transparent"), borderRadius: 8, color: period === p.k ? SPOTIFY_GREEN : SUBTEXT,
                fontSize: 13, fontWeight: 700, padding: "9px 2px", cursor: "pointer", fontFamily: "inherit", whiteSpace: "nowrap" }}>{p.l}</button>
            ))}
          </div>
        )}

        {/* ── All time: totals and each year, or how to get the history ── */}
        {shownPeriod === "all" && (
          <div style={card}>
            <div style={hdr}>All time</div>
            {all && all.plays > 0 ? <>
              <div style={{ fontSize: 30, fontWeight: 800, color: "#e8eaf0", lineHeight: 1.15 }}>{all.ms >= 3600000 ? Math.round(all.ms / 3600000).toLocaleString("en-GB") + " hours" : listenText(all.ms)}</div>
              <div style={{ ...small, marginTop: 2 }}>{all.plays.toLocaleString("en-GB")} plays · {all.tracks.toLocaleString("en-GB")} songs · {all.artists.toLocaleString("en-GB")} artists{all.first_at ? " · since " + monthYear(all.first_at) : ""}</div>
              {(all.years || []).length > 1 && (() => {
                const maxY = Math.max(...all.years.map(y => Number(y.ms) || 0), 1);
                return (
                  <div style={{ marginTop: 10 }}>
                    {all.years.slice().reverse().map(y => (
                      <div key={y.year} style={{ display: "flex", alignItems: "center", gap: 8, padding: "4px 0" }}>
                        <span style={{ width: 40, fontSize: 13, fontWeight: 700, color: "#e8eaf0", flexShrink: 0 }}>{y.year}</span>
                        <span style={{ flex: 1, height: 10, background: "#1e2535", borderRadius: 5, overflow: "hidden" }}><span style={{ display: "block", height: "100%", width: Math.max(2, Math.round((Number(y.ms) || 0) / maxY * 100)) + "%", background: SPOTIFY_GREEN, borderRadius: 5 }}/></span>
                        <span style={{ width: 66, textAlign: "right", fontSize: 12.5, color: SUBTEXT, flexShrink: 0 }}>{listenText(y.ms)}</span>
                      </div>
                    ))}
                  </div>
                );
              })()}
            </> : <div style={small}>{all ? "Nothing yet." : "Loading…"}</div>}
            {!hist && (
              <div style={{ borderTop: "1px solid #1a1f2e", marginTop: 10, paddingTop: 10 }}>
                <div style={small}>{all && all.plays > 0 ? "So far this only counts what Vaulted has saved since you connected. " : ""}For all time, ask Spotify for your full history: on spotify.com go to <b style={{ color: "#e8eaf0" }}>Account → Account privacy → Download your data</b>, tick <b style={{ color: "#e8eaf0" }}>Extended streaming history</b> and request it. It can take a few weeks. When Spotify emails you, download the zip and add it here.</div>
                <button onClick={pickFile} disabled={!!importing} style={{ ...greenBtn, width: "100%", marginTop: 10, opacity: importing ? 0.6 : 1 }}>{importing || "Add history file"}</button>
                {noteFor("history")}
              </div>
            )}
          </div>
        )}

        {/* ── Top artists, tracks and genres ── */}
        {shownPeriod !== "all" && !top && (
          <div style={card}><div style={small}>{topErr || (reauth ? "Sign in to Spotify again to see your top artists and songs." : "Loading your top artists and songs…")}</div></div>
        )}
        {artistsList.length > 0 && listCard("Top artists", artistsList, "artists")}
        {tracksList.length > 0 && listCard("Top songs", tracksList, "tracks")}
        {genres.length > 0 && (
          <div style={card}>
            <div style={hdr}>Top genres</div>
            {genres.map(g => (
              <div key={g.g} style={{ padding: "5px 0" }}>
                <div style={{ display: "flex", justifyContent: "space-between", gap: 10, fontSize: 14, marginBottom: 4 }}>
                  <span style={{ color: "#e8eaf0", fontWeight: 600, textTransform: "capitalize", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{g.g}</span>
                  <span style={{ color: SUBTEXT, flexShrink: 0 }}>{Math.round(g.share * 100)}%</span>
                </div>
                <div style={{ height: 8, background: "#1e2535", borderRadius: 4, overflow: "hidden" }}><div style={{ height: "100%", width: Math.max(2, Math.round(g.share / genres[0].share * 100)) + "%", background: SPOTIFY_GREEN, borderRadius: 4 }}/></div>
              </div>
            ))}
            <div style={{ ...small, marginTop: 6 }}>From your top artists. Spotify doesn't tag every artist with a genre.</div>
          </div>
        )}
        {topErr && top && shownPeriod !== "all" && <div style={{ fontSize: 13, color: "#ffb84a", margin: "0 4px 10px", lineHeight: 1.5 }}>{topErr}</div>}

        {/* ── Recently played ── */}
        {linked && !reauth && (
          <div style={card}>
            <div style={hdr}>Recently played</div>
            {recent == null && !recentErr && <div style={small}>Loading…</div>}
            {recentErr && <div style={{ fontSize: 13, color: "#ffb84a", lineHeight: 1.5 }}>{recentErr}</div>}
            {recent && !recent.length && <div style={small}>Nothing played lately.</div>}
            {recent && recent.slice(0, more.recent ? 50 : 10).map((x, i) => row("r" + i + x.at, { img: x.image, title: x.name, sub: x.artists, right: playedWhen(x.at), href: openUrl("track", x.id) }))}
            {recent && recent.length > 10 && <button onClick={() => { haptic(); setMore(m => ({ ...m, recent: !m.recent })); }} style={moreBtn}>{more.recent ? "Show fewer" : "Show all " + recent.length}</button>}
          </div>
        )}
      </>}

      {/* ── The connection and the history download ── */}
      {(linked || hist) && (
        <div style={card}>
          <div style={hdr}>Connection</div>
          {linked && <>
            <div style={small}>{reauth ? "Signed out by Spotify" : "Connected" + (status.name ? " as " + status.name : "")}{!reauth && status.lastPoll ? " · checked " + agoText(status.lastPoll) : ""}</div>
            {reauthInfo && <div style={{ ...small, color: reauthInfo.days <= SPOTIFY_REMIND_DAYS ? "#ffb84a" : SUBTEXT }}>Spotify asks you to sign in again by {reauthInfo.due.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })}.</div>}
            {status.problem && !reauth && <div style={{ fontSize: 13, color: "#ffb84a", marginTop: 4, lineHeight: 1.5 }}>{status.problem}</div>}
          </>}
          {hist && <div style={{ ...small, marginTop: linked ? 8 : 0 }}>Full history: {Number(hist.plays).toLocaleString("en-GB")} plays, {monthYear(hist.first_at)} to {monthYear(hist.last_at)}.</div>}
          {(() => {
            const canUnlink = linked && !reauth;
            const needCode = !twoStep && (canUnlink || !!hist);
            if (!hist && !canUnlink) return null;
            return <>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 10 }}>
                {hist && <button onClick={pickFile} disabled={!!importing} style={mini}>{importing ? "Adding…" : "Add more history"}</button>}
                {needCode ? codeBtn : <>
                  {hist && <button onClick={removeHistory} disabled={!!busy} style={{ ...mini, color: "#ff6b8a" }}>{busy === "forget" ? "Removing…" : sure === "forget" ? "Remove history?" : "Remove history"}</button>}
                  {canUnlink && <button onClick={disconnect} disabled={!!busy} style={{ ...mini, color: "#ff6b8a" }}>{busy === "unlink" ? "Disconnecting…" : sure === "unlink" ? "Disconnect?" : "Disconnect"}</button>}
                </>}
              </div>
              {needCode && <div style={{ ...small, marginTop: 6 }}>Enter your two-step code to {[canUnlink && "disconnect", hist && "remove the history"].filter(Boolean).join(" or ")}.</div>}
            </>;
          })()}
          {importing && hist && <div style={{ ...small, marginTop: 8 }}>{importing}</div>}
          {noteFor("connection")}
          {hist && noteFor("history")}
        </div>
      )}
    </div>
  );
}

// ── Car (v1.38.0, both of you) ────────────────────────────────────────────────────────────────
// The Sportage through Smartcar (read-only) and its tax and MOT from DVLA. The car edge function holds the
// keys and the connection, reads the car every 4 hours (and when this page asks, at most every 30 minutes)
// and keeps a reading whenever the car has reported in, which a 2023 Sportage only does after a drive.
// It's a shared car: everything's read through household database functions (car_home, car_history), so
// Hollie sees what Glyn sees; only Glyn changes the setup, with two-step. Distances are kept in km and
// shown in miles, MPG is in UK gallons and tyre pressures in psi.
const CAR_COLOR = "#ff8c4a";
const CAR_TINT = "rgba(255,140,74,0.14)";
const CAR_KM_MI = 1.609344;
const CAR_L_GAL = 4.54609;            // a UK gallon
const CAR_PSI_KPA = 0.1450377;
const CAR_FUEL_LOW = 15;              // Home warns at or under this %…
const CAR_RANGE_LOW_MI = 50;          // …or this many miles of range
const CAR_TYRE_LOW_PSI = 28;
const CAR_OIL_LOW = 15;
const CAR_UNLOCKED_MIN = 10;          // a parked car unlocked this long counts as left unlocked
const CAR_MOT_DAYS = 30, CAR_TAX_DAYS = 14;
const CAR_DIAG = {
  abs: "ABS", activesafety: "Safety systems", airbag: "Airbag", brakefluid: "Brake fluid", driverassistance: "Driver assistance",
  emissions: "Emissions", lighting: "Lights", mil: "Engine warning light", oillife: "Oil", oilpressure: "Oil pressure",
  oiltemperature: "Oil temperature", telematics: "Connectivity", tirepressure: "Tyre pressure", tirepressuremonitoring: "Tyre pressure monitor",
  transmission: "Gearbox", washerfluid: "Washer fluid", waterinfuel: "Water in the fuel", evbatteryconditioning: "Battery cooling",
  evcharging: "Charging", evdriveunit: "Drive unit", evhvbattery: "Hybrid battery",
};
const CAR_COST_ROWS = [["finance", "Car finance"], ["insurance", "Insurance"], ["tax", "Tax"], ["breakdown", "Breakdown cover"]];
const CAR_ERR = {
  network: "No connection. Try again when you're back online.",
  two_step: "Enter your two-step code first.",
  owner_only: "Only Glyn can change the car's setup.",
  household_only: "This login isn't part of the household.",
  bad_client_id: "That Client ID doesn't look right. Copy it again from API Credentials in Smartcar.",
  bad_app_id: "That Application ID doesn't look right. Copy it again from Smartcar, or leave it empty.",
  bad_secret: "That Client secret doesn't look right. Copy it again from API Credentials in Smartcar.",
  app_id_needed: "Add the Application ID too. It's on your app's Configuration page in Smartcar.",
  app_id_is_client: "That's the Client ID. The Application ID is a different code, on your app's Configuration page in Smartcar.",
  ff_bad_id: "That Fuel Finder Client ID doesn't look right. Copy it again.",
  ff_bad_secret: "That Fuel Finder Client secret doesn't look right. Copy it again.",
  ff_keys: "Fuel Finder didn't accept those keys. Copy them again from your Fuel Finder application.",
  ff_not_configured: "Add your Fuel Finder keys first.",
  ff_bad_postcode: "Type a postcode or the start of one, like SA72.",
  ff_bad_station: "That station didn't come through right. Search again and pick it.",
  ff_busy: "Fuel Finder asked Vaulted to slow down. Try again in a minute.",
  fuelfinder: "Couldn't reach Fuel Finder. Try again in a minute.",
  same_keys: "The Client ID and Client secret are the same. Copy the secret again.",
  keys_refused: "Smartcar didn't accept those keys. Copy the Client ID and secret again from API Credentials.",
  not_configured: "Add your Smartcar app's keys first.",
  smartcar: "Couldn't reach Smartcar. Try again in a minute.",
  busy: "Smartcar asked Vaulted to slow down. Try again in a minute.",
  limit: "Smartcar's monthly allowance for the car is used up. Readings start again next month.",
  reauth: "Smartcar has lost access to the car. Connect it again.",
  bad_reg: "That number plate doesn't look right.",
  bad_dvla_key: "That DVLA API key doesn't look right. Copy it again from DVLA's email.",
  dvla_key: "DVLA didn't accept that API key.",
  dvla_notfound: "DVLA doesn't know that number plate.",
  dvla_reg: "DVLA says that number plate isn't valid.",
  dvla_busy: "DVLA asked Vaulted to slow down. Try again in a minute.",
  dvla: "Couldn't reach DVLA. Try again in a minute.",
  signin: "Please sign in again.",
  server: "Something went wrong on the server. Try again in a minute.",
};
const carErrText = e => CAR_ERR[e] || CAR_ERR.server;
// Back from Smartcar Connect (?car=…).
const CAR_RETURN = {
  cancelled: "Connecting the car was cancelled.",
  expired: "That took too long or was already used. Tap Connect the car to try again.",
  incompatible: "Smartcar says it can't connect to this car. Check it's working in the Kia app first.",
  nocar: "Smartcar didn't find a car on that account. Tap Find my car, or connect again.",
  error: "Connecting the car didn't work. Please try again.",
};
// Calls the car function. Always resolves; failures come back as {error}.
async function carCall(action, extra = {}) {
  try {
    const { data, error } = await supabase.functions.invoke("car", { body: { action, ...extra } });
    if (error) {
      let body = null;
      try { if (error.context && typeof error.context.json === "function") body = await error.context.json(); } catch (e) {}
      return { error: (body && body.error) || "network", problem: (body && body.problem) || null };
    }
    return data || {};
  } catch (e) { return { error: "network" }; }
}
const carMi = km => (km == null || !Number.isFinite(Number(km)) ? null : Number(km) / CAR_KM_MI);
const carMiText = km => { const m = carMi(km); return m == null ? "–" : Math.round(m).toLocaleString("en-GB") + " mi"; };
const carPsi = kpa => Number(kpa) * CAR_PSI_KPA;
const carCap = s => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
const carPence = price => (Number(price) * 100).toFixed(1) + "p";
// "TESCO PEMBROKE DOCK" → "Tesco Pembroke Dock".
const carTitle = s => String(s || "").toLowerCase().replace(/(^|[\s'(&-])([a-z])/g, (m, a, b) => a + b.toUpperCase());
// The 2023 Sportage's tank (Parkers): 54 litres petrol, 52 hybrid, 42 plug-in hybrid.
const CAR_TANKS = [["Petrol", 54], ["Hybrid", 52], ["Plug-in", 42]];
const carHasFigures = l => !!(l && (l.odometer_km != null || l.fuel_pct != null || l.fuel_l != null));
const carLvText = s => (s === "GOOD" || s === "OK" ? "Good" : s === "WARN" ? "Weak" : s === "BAD" ? "Bad" : s ? carCap(s.toLowerCase()) : "");
// An ISO day as {day, days from today} (negative once it's past), and how to say it.
function carDue(isoDay, today) {
  if (!isoDay || !/^\d{4}-\d{2}-\d{2}$/.test(String(isoDay))) return null;
  return { day: String(isoDay), days: isoDaysBetween(today, String(isoDay)) };
}
const carDueWord = d => (d.days < 0 ? (d.days === -1 ? "yesterday" : -d.days + " days ago") : policyDaysText(d.days));
// The MOT and tax: DVLA's dates when it's set up, else the ones in Policies.
function carDates(h) {
  const d = (h && h.dvla) || null, p = (h && h.policy_dates) || {};
  return {
    mot: d && d.motDue ? d.motDue : p.mot || null,
    tax: d && d.taxDue ? d.taxDue : p.tax || null,
    motStatus: d ? d.motStatus || null : null,
    taxStatus: d ? d.taxStatus || null : null,
    from: d && (d.motDue || d.taxDue) ? "dvla" : p.mot || p.tax ? "policies" : null,
  };
}
// Anything left open: doors, boot, windows, sunroof, bonnet.
function carOpenBits(l) {
  const bits = [];
  if (!l) return bits;
  const doors = (l.doors || []).filter(d => d && d.open === true).length;
  const wins = (l.windows || []).filter(w => w && w.open === true).length;
  if (doors) bits.push(doors === 1 ? "a door" : doors + " doors");
  if (l.boot && l.boot.open === true) bits.push("the boot");
  if (wins) bits.push(wins === 1 ? "a window" : wins + " windows");
  if (l.sunroof_open === true) bits.push("the sunroof");
  if (l.bonnet_open === true) bits.push("the bonnet");
  return bits;
}
// The car's own warnings, plus low tyres and a weak 12V battery.
function carWarnings(l) {
  const w = [];
  if (!l) return w;
  (l.alerts || []).forEach(a => { const n = a && (CAR_DIAG[a.k] || null); if (n && !w.includes(n)) w.push(n); });
  if ((l.tyres || []).some(t => carPsi(t.kpa) < CAR_TYRE_LOW_PSI) && !w.includes("Tyre pressure")) w.push("Tyre pressure");
  if (l.lv_status === "WARN" || l.lv_status === "BAD") w.push("12V battery");
  if (l.oil_pct != null && l.oil_pct <= CAR_OIL_LOW && !w.includes("Oil")) w.push("Oil change due");
  if (Number(l.dtc_count) > 0 && !w.length) w.push("Fault code");
  return w;
}
// The readings (car_history: [epoch s, km, fuel %, litres]) worked into miles each month, the last 30 days
// (miles, litres used, fill-ups) and this year, real MPG and the yearly pace. Litres come from the car,
// else from the fuel % and the tank size (as set, else worked out from litres ÷ %).
// fills: the Car pot's fill-ups ({t, litres, pounds}, v1.39.0), complete from fillsFrom: with them, a
// window's litres used are what was bought plus what the tank's gone down by, and its fuel cost is what was
// paid plus the fuel the tank's gone down by at `price` (£ a litre).
function carStats(rows, { now = Date.now(), tank = null, fills = null, fillsFrom = null, price = null } = {}) {
  const pts = (Array.isArray(rows) ? rows : [])
    .map(r => ({ t: Number(r[0]) * 1000, km: r[1] == null ? null : Number(r[1]), pct: r[2] == null ? null : Number(r[2]), l: r[3] == null ? null : Number(r[3]) }))
    .filter(p => Number.isFinite(p.t) && p.t > 0).sort((a, b) => a.t - b.t);
  const caps = pts.filter(p => p.l != null && p.pct != null && p.pct >= 20).map(p => p.l / (p.pct / 100)).filter(x => x >= 20 && x <= 150).sort((a, b) => a - b);
  const tankEst = caps.length ? Math.round(caps[Math.floor(caps.length / 2)]) : null;
  const tankL = Number(tank) > 0 ? Number(tank) : tankEst;
  const odo = pts.filter(p => p.km != null && Number.isFinite(p.km));
  // The km driven between two times: from the last reading at or before `from` (else the first after it)
  // to the last at or before `to`, and when that starts counting.
  const kmBetween = (from, to) => {
    let start = null, end = null;
    for (const p of odo) { if (p.t > to) break; if (p.t <= from) start = p; end = p; }
    if (!start) start = odo.find(p => p.t > from && p.t <= to) || null;
    if (!start || !end || end.t < start.t) return null;
    return { km: Math.max(0, end.km - start.km), since: Math.max(start.t, from) };
  };
  const litresOf = p => (p.l != null ? p.l : p.pct != null && tankL ? (p.pct / 100) * tankL : null);
  // Fuel used: every fall in the tank, less small rises (the gauge settling); a rise of more than 3 litres
  // is a fill-up, counted on its own.
  const fuelBetween = (from, to) => {
    let used = 0, added = 0, fills = 0, prev = null;
    for (const p of pts) {
      if (p.t > to) break;
      const v = litresOf(p);
      if (v == null) continue;
      if (prev != null && p.t > from) {
        const d = v - prev;
        if (d > 3) { added += d; fills++; } else used -= d;
      }
      prev = v;
    }
    return { used: Math.max(0, used), added, fills };
  };
  // The Car pot's fill-ups in a window (v1.39.0), when its history covers the window and there's a price.
  // A fill-up the gauge shows (a rise of more than 3 litres) with no pot payment in the day before was paid
  // some other way, so it counts at the price.
  const potFills = (Array.isArray(fills) ? fills : []).filter(x => x && Number.isFinite(x.t) && x.litres > 0 && x.pounds > 0).sort((a, b) => a.t - b.t);
  const levelAt = t => { let v = null; for (const p of pts) { if (p.t > t) break; const x = litresOf(p); if (x != null) v = x; } return v; };
  const potWindow = (from, to) => {
    if (fillsFrom == null || fillsFrom > from || !(Number(price) > 0)) return null;
    let start = levelAt(from);
    if (start == null) { const first = pts.find(p => p.t > from && p.t <= to && litresOf(p) != null); if (!first) return null; start = litresOf(first); from = first.t; }
    const end = levelAt(to);
    if (end == null) return null;
    const bought = potFills.filter(x => x.t > from && x.t <= to);
    let prev = null, extraL = 0, extraN = 0;
    for (const p of pts) {
      if (p.t > to) break;
      const v = litresOf(p);
      if (v == null) continue;
      if (prev != null && p.t > from && v - prev > 3 && !potFills.some(x => x.t <= p.t && x.t > p.t - DAY_MS)) { extraL += v - prev; extraN++; }
      prev = v;
    }
    const boughtL = bought.reduce((a, x) => a + x.litres, 0);
    const paid = bought.reduce((a, x) => a + x.pounds, 0);
    return {
      litres: Math.max(0, boughtL + extraL + start - end), fills: bought.length + extraN, added: boughtL + extraL,
      cost: Math.max(0, paid + (extraL + start - end) * Number(price)),
    };
  };
  const d = new Date(now);
  const months = [];
  for (let i = 11; i >= 0; i--) {
    const s = new Date(d.getFullYear(), d.getMonth() - i, 1);
    const e = Math.min(new Date(d.getFullYear(), d.getMonth() - i + 1, 1).getTime(), now);
    const k = kmBetween(s.getTime(), e);
    months.push({ key: localISO(s).slice(0, 7), label: s.toLocaleDateString("en-GB", { month: "short" }), km: k ? k.km : null, current: i === 0 });
  }
  const win = from => {
    const k = kmBetween(from, now);
    if (!k) return null;
    const f = fuelBetween(k.since, now);
    const w = { km: k.km, days: Math.max(0, (now - k.since) / DAY_MS), litres: f.used, fills: f.fills, added: f.added, since: k.since, cost: null };
    const pot = potWindow(k.since, now);
    return pot ? { ...w, ...pot } : w;
  };
  const last30 = win(now - 30 * DAY_MS);
  const yearStart = new Date(d.getFullYear(), 0, 1).getTime();
  const year = win(yearStart);
  const mi30 = last30 ? carMi(last30.km) : null;
  return {
    tankL, tankEst, months, last30, year,
    first: odo.length ? odo[0].t : null,
    mpg: last30 && last30.litres >= 5 && mi30 >= 40 ? mi30 / (last30.litres / CAR_L_GAL) : null,
    perYearMi: last30 && last30.days >= 7 ? (mi30 / last30.days) * 365 : null,
    yearFromStart: odo.length > 0 && odo[0].t <= yearStart,
  };
}
// Cost per mile over the last 30 days (or since connected): the monthly costs from Policies for the days
// covered, plus the fuel (what the Car pot paid at the pump when it can tell, else the fuel used at the
// price set), over the miles driven.
function carCostPerMile(stats, costs, price) {
  const w = stats && stats.last30;
  const fixedMonth = CAR_COST_ROWS.reduce((a, [k]) => a + (Number(costs && costs[k]) || 0), 0);
  if (!w || !(w.days > 0)) return { per: null, fixedMonth, mi: 0, days: 0, fuel: null, fuelMonth: null, paid: false };
  const mi = carMi(w.km) || 0;
  const fixed = fixedMonth * (Math.min(w.days, 30) / 30.44);
  const fuel = w.cost != null ? w.cost : Number(price) > 0 ? w.litres * Number(price) : null;
  const fuelMonth = fuel != null && w.days >= 3 ? (fuel / w.days) * 30.44 : null;
  return { per: mi >= 20 ? (fixed + (fuel || 0)) / mi : null, fixedMonth, mi, days: w.days, fuel, fuelMonth, paid: w.cost != null };
}
// ── The Car pot (v1.39.0) ──
// What car_home has of the Car pot (the joint Monzo pot the fuel's paid from): its balance and what's gone in
// and out of it in the last 400 days, [epoch s, pence (the pot's side: into it is positive), kind (fuel |
// spend | in | out), merchant, postcode, payer, scheduled, pending, place], and Fuel Finder's price for the
// station each time it changed, [epoch s, pence]. Worked into: the fill-ups with roughly how many litres (at
// the price that day, else the nearest known), this month's fuel, each month the history covers from the
// 1st and their average, the standing top-up and when it's next due, and whether the pot will last until it:
// low = less than a usual fill-up left, short = at the usual rate it runs out 2 days or more before.
const CAR_POT_RATE_DAYS = 60;        // the usual spend: over the last this many days
const CAR_POT_FILL_DAYS = 90;        // the usual fill-up: over the last this many days
// "Cross Roads, Kilgetty SA68 0YH" → "Kilgetty".
const carTownOf = place => {
  const parts = String(place || "").replace(/\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b/i, "").split(",").map(x => x.trim()).filter(Boolean);
  return parts.length ? carTitle(parts[parts.length - 1]) : "";
};
// £160 rather than £160.00; pence when there are any.
const carPounds = n => (Math.abs(Number(n) - Math.round(Number(n))) < 0.005 ? "£" + Math.round(Math.abs(Number(n))).toLocaleString("en-GB") : fmt(n));
const carShortDay = t => new Date(t).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
function carPotView(h, { now = Date.now() } = {}) {
  const p = h && h.pot;
  if (!p || p.balance == null || !Number.isFinite(Number(p.balance))) return null;
  const tx = (Array.isArray(p.tx) ? p.tx : [])
    .map(r => ({ t: Number(r[0]) * 1000, p: Number(r[1]), kind: String(r[2] || ""), merchant: r[3] || null, pending: !!r[7], scheduled: !!r[6], place: r[8] || null }))
    .filter(x => Number.isFinite(x.t) && x.t > 0 && Number.isFinite(x.p) && x.t <= now + 600000).sort((a, b) => a.t - b.t);
  const prices = (Array.isArray(h.prices) ? h.prices : []).map(r => ({ t: Number(r[0]) * 1000, pence: Number(r[1]) }))
    .filter(x => Number.isFinite(x.t) && x.pence >= 90 && x.pence <= 250).sort((a, b) => a.t - b.t);
  const setPence = Number(h.fuel_price) > 0 ? Number(h.fuel_price) * 100 : null;
  const penceAt = t => { let v = null; for (const x of prices) { if (x.t <= t) v = x.pence; else break; } return v != null ? v : prices.length ? prices[0].pence : setPence; };
  const since = Date.parse(p.since || "") || (tx.length ? tx[0].t : now);
  const fills = tx.filter(x => x.kind === "fuel" && x.p < 0).map(x => {
    const pounds = -x.p / 100, pc = penceAt(x.t);
    return { t: x.t, pounds, litres: pc ? pounds / (pc / 100) : null, station: x.merchant ? carTitle(x.merchant) : "Fuel", town: carTownOf(x.place), pending: x.pending };
  });
  const out = (from, to, kinds) => tx.filter(x => kinds.includes(x.kind) && x.t >= from && x.t < to).reduce((a, x) => a - x.p, 0) / 100 || 0;
  const d = new Date(now);
  const monthStart = new Date(d.getFullYear(), d.getMonth(), 1).getTime();
  const month = { fuel: out(monthStart, now + 600001, ["fuel"]), other: out(monthStart, now + 600001, ["spend"]), fills: fills.filter(f => f.t >= monthStart).length };
  const months = [];
  for (let i = 1; i <= 12; i++) {
    const s = new Date(d.getFullYear(), d.getMonth() - i, 1), e = new Date(d.getFullYear(), d.getMonth() - i + 1, 1);
    if (s.getTime() < since) break;
    months.push({ key: localISO(s).slice(0, 7), fuel: out(s.getTime(), e.getTime(), ["fuel"]), other: out(s.getTime(), e.getTime(), ["spend"]) });
  }
  const avgOf = months.slice(0, 3);
  const avg = avgOf.length ? avgOf.reduce((a, m) => a + m.fuel, 0) / avgOf.length : null;
  // The standing top-up: the newest standing order into the pot (else a top-up of the same amount about a
  // month after another), and the day it's next due.
  const ins = tx.filter(x => x.kind === "in" && x.p > 0).reverse();
  const lastIn = ins.find(x => x.scheduled) || ins.find(x => ins.some(y => y.p === x.p && x.t - y.t >= 26 * DAY_MS && x.t - y.t <= 35 * DAY_MS)) || null;
  let topup = null;
  if (lastIn) {
    const day = new Date(lastIn.t).getDate();
    const today0 = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    for (let i = 0; i < 3 && !topup; i++) {
      const due = new Date(d.getFullYear(), d.getMonth() + i, Math.min(day, new Date(d.getFullYear(), d.getMonth() + i + 1, 0).getDate())).getTime();
      if (due >= today0 && lastIn.t < due) topup = { amount: lastIn.p / 100, day, next: due };
    }
  }
  // The usual spend a day (fuel and anything else from the pot) and the usual fill-up.
  const balance = Number(p.balance) / 100;
  const rateFrom = Math.max(since, now - CAR_POT_RATE_DAYS * DAY_MS);
  const rateDays = (now - rateFrom) / DAY_MS;
  const perDay = rateDays >= 21 && fills.filter(f => f.t >= rateFrom).length >= 2 ? out(rateFrom, now + 600001, ["fuel", "spend"]) / rateDays : null;
  const recent = fills.filter(f => f.t >= now - CAR_POT_FILL_DAYS * DAY_MS);
  const avgFill = recent.length >= 2 ? recent.reduce((a, f) => a + f.pounds, 0) / recent.length : null;
  const runOut = perDay > 0 ? now + (balance / perDay) * DAY_MS : null;
  const low = avgFill != null && balance < avgFill * 0.9 && (!topup || topup.next - now > 2 * DAY_MS);
  const short = !low && !!topup && runOut != null && topup.next - runOut >= 2 * DAY_MS;
  return { name: p.name || "Car", balance, at: p.at || null, readAt: p.read_at || null, since, fills: fills.reverse(), month, months, avg, topup, perDay, avgFill, runOut, low, short };
}
// "about one fill-up" (left in the pot), or null when there's no usual fill-up yet.
function carFillsLeft(v) {
  if (!v || !(v.avgFill > 0)) return null;
  const r = Math.max(0, v.balance) / v.avgFill;
  return r < 0.9 ? "less than a usual fill-up" : r < 1.5 ? "about one fill-up" : "about " + Math.round(r) + " fill-ups";
}
// Home's heads-up when the pot won't last until the next top-up (hidden with ✕ until that changes).
function carPotAlert(v) {
  if (!v || !(v.low || v.short)) return null;
  const top = v.topup ? " " + carPounds(v.topup.amount) + " goes in on " + carShortDay(v.topup.next) + "." : "";
  if (v.low) return { key: "pot:" + (v.topup ? v.topup.next : "") + ":low", level: "low", title: "The Car pot's nearly empty",
    text: fmt(v.balance) + " left, less than a usual fill-up (about " + carPounds(Math.round(v.avgFill)) + ")." + top };
  return { key: "pot:" + v.topup.next + ":short", level: "low", title: "The Car pot won't last until " + carShortDay(v.topup.next),
    text: fmt(v.balance) + " left. At your usual rate it runs out around " + carShortDay(v.runOut) + "." };
}
// Home's Car tile: re-read on pull to refresh and each time Home comes back; the last answer is kept on
// the phone so the tile shows straight away.
function useCarHome(user, tick) {
  const [data, setData] = useState(() => { const v = load(SK.carHome, null); return v && typeof v === "object" && !Array.isArray(v) ? v : null; });
  useEffect(() => {
    if (!user) return;
    let gone = false;
    Promise.resolve(supabase.rpc("car_home")).then(({ data, error }) => { if (!gone && !error && data) { setData(data); save(SK.carHome, data); } }).catch(() => {});
    return () => { gone = true; };
  }, [user, tick]);
  return data;
}
function carTileLine(h, isOwner) {
  if (!h || !h.linked) return isOwner ? "Connect the car" : "Mileage, fuel and MOT";
  if (h.status === "reauth") return isOwner ? "Reconnect the car" : "Not connected right now";
  const l = h.latest || {};
  const parts = [];
  if (l.fuel_pct != null) parts.push(Math.round(l.fuel_pct) + "% fuel");
  if (h.month_km != null) parts.push(Math.round(carMi(h.month_km)).toLocaleString("en-GB") + " mi this month");
  else if (l.odometer_km != null) parts.push(carMiText(l.odometer_km));
  return parts.join(" · ") || "Waiting for the car to report in";
}
// What Home should say about the car, worst first: {key, level (out = red, low = amber), title, text}.
// policyKinds: kinds Policies is already flagging on this phone (its MOT and tax alerts come first).
// Tapping one opens the Car page; the Car pot's says when it won't last until it's next topped up.
function carAlerts(h, { now = Date.now(), today = localISO(), isOwner = false, policyKinds = [] } = {}) {
  const out = [];
  if (!h) return out;
  const l = h.latest || null;
  const at = Date.parse(h.latest_at || "") || 0;
  if (h.linked && h.status === "reauth" && isOwner) out.push({ key: "reauth:" + (h.last_poll_at || ""), level: "out", title: "The car's disconnected", text: "Smartcar has lost access to it. Tap to connect it again." });
  if (h.linked && h.status === "ok" && l) {
    const open = carOpenBits(l);
    const unlocked = l.locked === false && now - at >= CAR_UNLOCKED_MIN * 60000;
    if (unlocked || open.length) out.push({
      key: "lock:" + (h.latest_at || ""), level: "out",
      title: unlocked ? (open.length ? "The car might be unlocked, and " + open[0] + " open" : "The car might be unlocked") : carCap(open[0]) + " might be open",
      text: "That's how it was when it last reported in, " + playedWhen(h.latest_at, new Date(now)) + ". Tap to see it.",
    });
    const mi = carMi(l.range_km);
    if ((l.fuel_pct != null && l.fuel_pct <= CAR_FUEL_LOW) || (mi != null && mi <= CAR_RANGE_LOW_MI)) out.push({
      key: "fuel:" + (h.latest_at || ""), level: "low", title: "Fuel's low",
      text: [l.fuel_pct != null ? Math.round(l.fuel_pct) + "% left" : null, mi != null ? "about " + Math.round(mi) + " miles of range" : null].filter(Boolean).join(" · "),
    });
    const warn = carWarnings(l);
    if (warn.length) out.push({ key: "warn:" + warn.join(","), level: "low", title: warn.length === 1 ? "Car warning: " + warn[0].toLowerCase() : warn.length + " car warnings", text: warn.length === 1 ? "Tap for the details." : warn.join(", ") });
  }
  const d = carDates(h);
  const due = (kind, label, day, status, days, badRe) => {
    const x = carDue(day, today);
    const bad = !!(status && badRe.test(status)) || (x && x.days < 0);
    if (!bad && (!x || x.days > days)) return;
    if (!bad && isOwner && policyKinds.includes(kind)) return;   // Policies is already saying so
    out.push({
      key: kind + ":" + (day || status || ""), level: bad ? "out" : "low",
      title: bad ? (label === "MOT" ? "The MOT has run out" : "The car tax has run out") : label + " due " + (x.days === 0 ? "today" : x.days === 1 ? "tomorrow" : "in " + x.days + " days"),
      text: x ? (bad ? "It was due " + policyDay(x.day) + "." : "Due " + policyDay(x.day) + ".") + (label === "MOT" && !bad ? " You can have it up to a month early and keep the same date." : "") : String(status),
    });
  };
  due("mot", "MOT", d.mot, d.motStatus, CAR_MOT_DAYS, /not valid/i);
  due("cartax", "Tax", d.tax, d.taxStatus, CAR_TAX_DAYS, /untaxed|sorn|not taxed/i);
  const pot = carPotAlert(carPotView(h, { now }));   // the Car pot won't last until it's topped up (v1.39.0)
  if (pot) out.push(pot);
  const rank = a => (a.level === "out" ? 0 : 1);
  return out.sort((a, b) => rank(a) - rank(b));
}

function CarPage({ user, mfa, isOwner, onEnterCode, reloadTick, returned, onReturnTaken }) {
  const twoStep = mfa.level === "aal2";
  const [state, setState] = useState("loading");     // loading | ready | missing | error
  const [home, setHome] = useState(() => { const v = load(SK.carHome, null); return v && typeof v === "object" && !Array.isArray(v) ? v : null; });
  const [hist, setHist] = useState(null);            // car_history rows
  const [status, setStatus] = useState(null);        // from the car function: the setup, no secrets
  const [busy, setBusy] = useState(null);
  const [note, setNote] = useState(null);            // {ok, text, where}
  const [keys, setKeys] = useState({ app: "", id: "", secret: "", open: false });
  const [dvlaForm, setDvlaForm] = useState({ reg: "", key: "", open: false });
  const [prefs, setPrefs] = useState(null);          // {price, tank} while the fuel price is being changed
  const [signingIn, setSigningIn] = useState(false);
  const [sure, setSure] = useState(false);           // Disconnect tapped once
  const [copied, setCopied] = useState(false);
  const [checking, setChecking] = useState(false);   // asking Smartcar and DVLA for anything newer
  const [showMore, setShowMore] = useState(false);   // the costs' working
  const [ffKeys, setFfKeys] = useState({ id: "", secret: "", open: false });   // Fuel Finder's keys (v1.38.1)
  const [ffQuery, setFfQuery] = useState("SA72");
  const [ffList, setFfList] = useState(null);        // stations found for ffQuery
  const [ffSure, setFfSure] = useState(false);       // Stop using tapped once
  const [allFills, setAllFills] = useState(false);   // every Car pot fill-up, not just the latest (v1.39.0)
  const signRef = useRef("");
  const retries = useRef(0);
  const today = localISO();
  const say = (ok, text, where) => setNote({ ok, text, where });

  const loadHome = useCallback(async () => {
    const { data, error } = await jwtRetry(() => supabase.rpc("car_home"));
    if (error) return { error };
    if (data) { setHome(data); save(SK.carHome, data); }
    return { data };
  }, []);
  const loadHist = useCallback(async () => {
    const { data, error } = await jwtRetry(() => supabase.rpc("car_history", { p_days: 400 }));
    if (!error) setHist(Array.isArray(data) ? data : []);
  }, []);
  const loadStatus = useCallback(async () => { const st = await carCall("status"); if (!st.error) setStatus(st); return st; }, []);
  // Everything from the database, then Smartcar, DVLA, Fuel Finder and the Car pot asked for anything newer
  // (the server only asks them every so often, so opening the page a lot costs nothing).
  const loadPage = useCallback(async () => {
    const [h, st] = await Promise.all([loadHome(), loadStatus()]);
    if (h.error) {
      const missing = h.error.code === "PGRST202" || /car_home/.test(String(h.error.message || ""));
      setState(s => (s === "ready" ? "ready" : missing ? "missing" : "error"));
      return;
    }
    setState("ready");
    loadHist();
    const jobs = [bankCall("car_pot").then(r => (r && r.ok ? r : { fresh: true }))];   // the Car pot (v1.39.0): quiet if it can't
    if (st && !st.error) {
      if (st.linked && st.status === "ok") jobs.push(carCall("refresh"));
      if (st.dvla && st.dvla.configured) jobs.push(carCall("dvla_check"));
      if (st.fuel && st.fuel.configured && st.fuel.node) jobs.push(carCall("fuel_check"));
    }
    setChecking(true);
    const rs = await Promise.all(jobs);
    setChecking(false);
    const bad = rs.find(r => r && r.problem);
    if (bad) say(false, bad.problem, "top");
    if (rs.some(r => r && !r.fresh && !r.error)) await Promise.all([loadHome(), loadHist(), loadStatus()]);
  }, [loadHome, loadHist, loadStatus]);
  useEffect(() => { loadPage(); }, [loadPage]);
  // Connected but no reading yet (Smartcar can take a moment after Connect): look again in a minute, up to 3 times.
  useEffect(() => {
    if (!home || !home.linked || home.status !== "ok" || carHasFigures(home.latest) || retries.current >= 3) return;
    const t = setTimeout(() => { retries.current++; loadPage(); }, 70000);
    return () => clearTimeout(t);
  }, [home, loadPage]);
  // Pull to refresh.
  const firstTick = useRef(reloadTick);
  useEffect(() => { if (reloadTick !== firstTick.current) loadPage(); }, [reloadTick, loadPage]);

  // Back from Smartcar in this window (pop-ups blocked).
  useEffect(() => {
    if (!returned) return;
    onReturnTaken();
    if (returned === "linked") { say(true, "The car's connected.", "top"); loadPage(); }
    else say(false, CAR_RETURN[returned] || CAR_RETURN.error, "connect");
  }, [returned, onReturnTaken, loadPage]);
  // Smartcar is open in another tab: watch for the car to be connected, and look for it on Smartcar when
  // this tab comes back (in case Smartcar ended on its own page).
  useEffect(() => {
    if (!signingIn) return;
    let stop = false, running = false, timer = null, tries = 0;
    const tick = async find => {
      if (stop || running) return;
      running = true; clearTimeout(timer);
      let st;
      try { st = await carCall(find ? "find" : "status"); } finally { running = false; }
      if (stop) return;
      tries++;
      const done = find ? !!(st && st.linked)
        : !!(st && !st.error && st.linked && st.status === "ok" && ((st.linkedAt || "") + (st.lastPoll || "")) !== signRef.current);
      if (done) { setSigningIn(false); haptic("success"); say(true, "The car's connected.", "top"); loadPage(); return; }
      if (tries >= 200) { setSigningIn(false); say(false, "Connecting didn't finish. Tap Connect the car to try again.", "connect"); return; }
      timer = setTimeout(() => tick(false), 3000);
    };
    tick(false);
    const onVis = () => { if (!document.hidden) tick(true); };
    document.addEventListener("visibilitychange", onVis);
    return () => { stop = true; clearTimeout(timer); document.removeEventListener("visibilitychange", onVis); };
  }, [signingIn, loadPage]);

  // ── Actions ──
  const saveKeys = async () => {
    if (busy) return;
    haptic(); setNote(null); setBusy("keys");
    const r = await carCall("config", { appId: keys.app.trim(), clientId: keys.id.trim(), clientSecret: keys.secret.trim() });
    setBusy(null);
    if (r.error) { say(false, carErrText(r.error), "connect"); return; }
    haptic("success");
    setKeys({ app: "", id: "", secret: "", open: false });
    say(true, "Keys saved. Now tap Connect the car.", "connect");
    await loadStatus();
  };
  const connect = async () => {
    if (busy) return;
    haptic(); setNote(null); setBusy("link");
    const r = await carCall("link");
    setBusy(null);
    if (!r.url) { say(false, carErrText(r.error), "connect"); return; }
    signRef.current = ((status && status.linkedAt) || "") + ((status && status.lastPoll) || "");
    const w = window.open(r.url, "_blank");
    if (w) { try { w.opener = null; } catch (e) {} setSigningIn(true); return; }
    window.location.href = r.url;   // pop-ups blocked: connect in this window instead
  };
  const findCar = async () => {
    if (busy) return;
    haptic(); setNote(null); setBusy("find");
    const r = await carCall("find");
    setBusy(null);
    if (r.linked) { setSigningIn(false); haptic("success"); say(true, "Found it. The car's connected.", "top"); loadPage(); return; }
    say(false, r.problem || (r.error ? carErrText(r.error) : "Smartcar hasn't got a car for Vaulted yet. Tap Connect the car first."), "connect");
  };
  const disconnect = async () => {
    if (!sure) { haptic(); setSure(true); return; }
    haptic(); setSure(false); setBusy("unlink");
    const r = await carCall("unlink");
    setBusy(null);
    if (r.error) { say(false, carErrText(r.error), "connection"); return; }
    say(true, "Disconnected. The readings so far are kept.", "connect");
    await Promise.all([loadStatus(), loadHome()]);
  };
  const saveDvla = async () => {
    if (busy) return;
    haptic(); setNote(null); setBusy("dvla");
    const r = await carCall("dvla", { reg: dvlaForm.reg, key: dvlaForm.key.trim() });
    setBusy(null);
    if (r.error) { say(false, r.problem || carErrText(r.error), "dvla"); return; }
    haptic("success");
    setDvlaForm({ reg: "", key: "", open: false });
    say(true, "Checked with DVLA. It'll check again every day.", "dvla");
    await Promise.all([loadStatus(), loadHome()]);
  };
  const savePrefs = async () => {
    if (busy || !prefs) return;
    // With a Fuel Finder station, its price stays; otherwise the price typed (142.9 in pence, or 1.429 in pounds).
    let price = home && Number(home.fuel_price) > 0 ? Number(home.fuel_price) : null;
    if (!(home && home.fuel_finder)) {
      const priceTxt = String(prefs.price == null ? "" : prefs.price).trim();
      const raw = parseFloat(priceTxt.replace(/[£p\s]/gi, ""));
      price = priceTxt === "" ? null : Number.isFinite(raw) ? (raw > 10 ? raw / 100 : raw) : NaN;
      if (price != null && !(price >= 0.5 && price <= 3.5)) { say(false, "Type the price for a litre, like 142.9p.", "fuel"); return; }
    }
    const tankTxt = String(prefs.tank == null ? "" : prefs.tank).trim();
    const tank = tankTxt === "" ? null : parseFloat(tankTxt);
    if (tank != null && !(tank >= 20 && tank <= 150)) { say(false, "Type the tank size in litres, like 54, or leave it empty.", "fuel"); return; }
    haptic(); setBusy("prefs");
    const { error } = await supabase.rpc("car_set_prefs", { p_price: price == null ? null : Math.round(price * 1000) / 1000, p_tank: tank });
    setBusy(null);
    if (error) { say(false, isNetworkError(error) ? CAR_ERR.network : CAR_ERR.server, "fuel"); return; }
    haptic("success"); setPrefs(null); setNote(null);
    await loadHome();
  };
  // Fuel Finder (v1.38.1): the keys, then the station.
  const saveFfKeys = async () => {
    if (busy) return;
    haptic(); setNote(null); setBusy("ffkeys");
    const r = await carCall("fuel_config", { clientId: ffKeys.id.trim(), clientSecret: ffKeys.secret.trim() });
    setBusy(null);
    if (r.error) { say(false, carErrText(r.error), "ff"); return; }
    haptic("success");
    setFfKeys({ id: "", secret: "", open: false });
    say(true, "Fuel Finder's connected. Now find your station.", "ff");
    await loadStatus();
  };
  const findStations = async () => {
    if (busy) return;
    haptic(); setNote(null); setFfList(null); setBusy("ffind");
    const r = await carCall("fuel_find", { postcode: ffQuery });
    setBusy(null);
    if (r.error) { say(false, r.problem || carErrText(r.error), "ff"); return; }
    const list = Array.isArray(r.stations) ? r.stations : [];
    setFfList(list);
    if (!list.length) say(false, "No stations found for " + ffQuery.trim().toUpperCase() + ". Try just the first part of the postcode.", "ff");
  };
  const pickStation = async x => {
    if (busy) return;
    haptic(); setNote(null); setBusy("fpick");
    const r = await carCall("fuel_pick", { node: x.node, name: x.name, brand: x.brand, postcode: x.postcode, fuel: "E10" });
    setBusy(null);
    if (r.error && !r.picked) { say(false, r.problem || carErrText(r.error), "ff"); return; }
    haptic("success"); setFfList(null);
    say(r.price != null, r.price != null ? "Using " + carTitle(x.name) + ": " + Number(r.price).toFixed(1) + "p a litre for unleaded." : (r.problem || "Picked. Fuel Finder hasn't got a price for it yet, so Vaulted will keep checking."), "ff");
    await Promise.all([loadStatus(), loadHome()]);
  };
  const forgetStation = async () => {
    if (!ffSure) { haptic(); setFfSure(true); return; }
    haptic(); setFfSure(false); setBusy("fforget");
    const r = await carCall("fuel_forget");
    setBusy(null);
    if (r.error) { say(false, carErrText(r.error), "ff"); return; }
    say(true, "Stopped. The last price stays until you change it.", "ff");
    await Promise.all([loadStatus(), loadHome()]);
  };
  const copyRedirect = async () => {
    haptic();
    try { await navigator.clipboard.writeText(status.redirect); setCopied(true); setTimeout(() => setCopied(false), 2000); } catch (e) {}
  };

  // ── Styles (as Energy) ──
  const card = { background: "#141824", borderRadius: 12, border: "1px solid #1e2535", padding: "13px 14px", marginBottom: 10 };
  const hdr = { fontSize: 11.5, color: SUBTEXT, fontWeight: 700, letterSpacing: 1, textTransform: "uppercase", marginBottom: 6 };
  const small = { fontSize: 13, color: SUBTEXT, lineHeight: 1.5 };
  const mini = { background: "#1e2535", border: "1px solid #2a3050", borderRadius: 7, color: "#8ec5ff", fontSize: 12.5, fontWeight: 700, padding: "7px 11px", cursor: "pointer", whiteSpace: "nowrap", flexShrink: 0, fontFamily: "inherit" };
  const bigBtn = { background: "#1a3a5a", border: "1px solid #2a5a8a", borderRadius: 10, color: "#8ec5ff", fontSize: 15, fontWeight: 700, padding: "13px", cursor: "pointer", fontFamily: "inherit" };
  const carBtn = { ...bigBtn, background: CAR_TINT, border: "1px solid rgba(255,140,74,0.5)", color: CAR_COLOR };
  const inp = { width: "100%", boxSizing: "border-box", background: "#0d1117", border: "1px solid #2a3050", borderRadius: 8, color: "#e8eaf0", fontSize: 15, padding: "12px 14px", marginBottom: 10, fontFamily: "inherit" };
  const linkBtn = { background: "transparent", border: "none", color: "#8ec5ff", fontSize: 13.5, fontWeight: 700, padding: "10px 0 2px", cursor: "pointer", fontFamily: "inherit" };
  const rowS = { display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, padding: "8px 0", borderBottom: "1px solid #1a1f2e", fontSize: 14.5 };
  const noteFor = where => note && note.where === where
    ? <div style={{ fontSize: 13.5, color: note.ok ? "#00c88c" : "#ff6b8a", margin: "8px 0 2px", lineHeight: 1.5 }}>{note.text}</div> : null;
  const codeBtn = <button onClick={() => { haptic(); onEnterCode(); }} style={mini}>Enter code</button>;
  const keysOk = !!(keys.app.trim() && keys.id.trim() && keys.secret.trim());
  const keyInputs = <>
    <input value={keys.app} onChange={e => { const v = e.target.value; setKeys(k => ({ ...k, app: v })); }} placeholder="Application ID" autoCapitalize="none" autoCorrect="off" spellCheck={false} autoComplete="off" style={inp}/>
    <input value={keys.id} onChange={e => { const v = e.target.value; setKeys(k => ({ ...k, id: v })); }} placeholder="Client ID" autoCapitalize="none" autoCorrect="off" spellCheck={false} autoComplete="off" style={inp}/>
    <input value={keys.secret} onChange={e => { const v = e.target.value; setKeys(k => ({ ...k, secret: v })); }} placeholder="Client secret" autoCapitalize="none" autoCorrect="off" spellCheck={false} autoComplete="off" style={inp}/>
    <button onClick={saveKeys} disabled={!!busy || !keysOk} style={{ ...bigBtn, width: "100%", opacity: busy === "keys" || !keysOk ? 0.6 : 1 }}>{busy === "keys" ? "Checking…" : "Save keys"}</button>
  </>;
  const needCode = what => <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, marginBottom: 8 }}>
    <span style={small}>{mfa.hasFactor ? "Enter your two-step code to " + what + "." : "Two-step sign-in is needed: turn it on in Diag → Bank & two-step."}</span>{mfa.hasFactor && codeBtn}</div>;

  if (state !== "ready") {
    const box = (body, extra) => <div style={{ ...card, textAlign: "center", padding: "22px 14px", lineHeight: 1.55 }}><div style={{ marginBottom: 8, display: "flex", justifyContent: "center" }}><LineIcon d={ICON.car} size={28} color={CAR_COLOR}/></div>{body}{extra}</div>;
    if (state === "loading") return box(<div style={small}>Loading…</div>);
    if (state === "missing") return box(<div style={small}>The Car page isn't set up on the server yet.</div>);
    return box(<div style={{ ...small, color: "#ff6b8a" }}>Couldn't load the car.</div>,
      <button onClick={() => { haptic(); setState("loading"); loadPage(); }} style={{ ...bigBtn, width: "100%", marginTop: 12 }}>Try again</button>);
  }

  // ── What there is to show ──
  const h = home || {};
  const st = status || {};
  const configured = !!st.configured;
  const linked = !!h.linked || !!st.linked;
  const reauth = linked && (h.status === "reauth" || st.status === "reauth");
  const l = h.latest || null;
  const price = Number(h.fuel_price) > 0 ? Number(h.fuel_price) : null;
  const pv = carPotView(h);                          // the Car pot (v1.39.0)
  const stats = carStats(hist || [], { tank: h.tank_l, fills: pv ? pv.fills : null, fillsFrom: pv ? pv.since : null, price });
  const cpm = carCostPerMile(stats, h.costs || {}, price);
  const fuelMonth = pv && pv.avg != null ? pv.avg : cpm.fuelMonth;   // an average month's fuel: what the pot's paid, else this pace
  const potLeft = carFillsLeft(pv);
  const potWarn = !pv ? null : pv.low ? "Less than a usual fill-up (about " + carPounds(Math.round(pv.avgFill)) + ")" + (pv.topup ? " until " + carShortDay(pv.topup.next) + "." : ".")
    : pv.short ? "At your usual rate it runs out around " + carShortDay(pv.runOut) + ", before it's topped up." : null;
  const dates = carDates(h);
  const name = [h.make || st.make, h.model || st.model].filter(Boolean).map(s => carCap(String(s).toLowerCase())).join(" ") || "The car";
  const year = h.year || st.year || null;
  const open = carOpenBits(l);
  const warns = carWarnings(l);
  const fuelLow = !!(l && ((l.fuel_pct != null && l.fuel_pct <= CAR_FUEL_LOW) || (l.range_km != null && carMi(l.range_km) <= CAR_RANGE_LOW_MI)));
  const fuelLeft = l ? (l.fuel_l != null ? l.fuel_l : l.fuel_pct != null && stats.tankL ? (l.fuel_pct / 100) * stats.tankL : null) : null;
  const fill = price && stats.tankL && fuelLeft != null ? Math.max(0, stats.tankL - fuelLeft) * price : null;
  const monthName = energyMonthName(today);
  const monthMi = h.month_km != null ? carMi(h.month_km) : null;
  const lastMonth = stats.months.length > 1 ? stats.months[stats.months.length - 2] : null;
  const shownMonths = stats.months.filter((m, i) => m.km != null || stats.months.slice(0, i).some(x => x.km != null));
  const maxMonth = Math.max(1, ...shownMonths.map(m => m.km || 0));
  const tyreAt = (r, c) => (l && l.tyres ? l.tyres.find(t => t.r === r && t.c === c) : null);
  const hasDiag = !!(l && (l.alerts || l.dtc_count != null || (l.tyres && l.tyres.length)));   // the car sends warnings at all
  const hasHealth = !!(l && ((l.tyres && l.tyres.length) || l.oil_pct != null || l.lv_pct != null || l.lv_status || warns.length || hasDiag));
  const ff = h.fuel_finder || null;                  // the station whose price is used (Fuel Finder)
  const ffSt = st.fuel || {};
  const ffName = ff && ff.station ? carTitle(ff.station.name || ff.station.brand || "the station") : null;
  const mapsUrl = l && l.lat != null && l.lng != null ? "https://www.google.com/maps/search/?api=1&query=" + l.lat + "," + l.lng : null;
  const sinceText = w => (!w ? "" : w.days >= 29.5 ? "Last 30 days" : "Since " + new Date(w.since).toLocaleDateString("en-GB", { day: "numeric", month: "short" }));

  return (
    <div style={{ overflowX: "hidden" }}>
      {note && note.where === "top" && <div style={{ ...card, borderColor: note.ok ? "#1a4030" : "#5a1a2a", color: note.ok ? "#00c88c" : "#ff6b8a", fontSize: 13.5, fontWeight: 600 }}>{note.text}</div>}

      {/* ── Connect: the Smartcar app's keys, then Connect (or again, when Smartcar's lost access) ── */}
      {(!linked || reauth) && (
        <div style={{ ...card, borderColor: reauth ? "#ffb84a" : "#1e2535" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 8 }}>
            <LineIcon d={ICON.car} size={22} color={reauth ? "#ffb84a" : CAR_COLOR}/>
            <span style={{ fontSize: 16, fontWeight: 800, color: reauth ? "#ffb84a" : "#e8eaf0" }}>{reauth ? "Connect the car again" : "Connect the car"}</span>
          </div>
          {!isOwner ? (
            <div style={small}>{reauth ? "Smartcar has lost access to the car. Glyn can connect it again from his phone." : "See the mileage, fuel, where it's parked and more once Glyn connects the car from his phone."}</div>
          ) : reauth ? (
            <div style={{ ...small, marginBottom: 10 }}>Smartcar has lost access to the car, so new readings aren't coming in. Connect it again with your Kia login.</div>
          ) : !configured ? <>
            <div style={{ ...small, marginBottom: 8 }}>Vaulted reads the car through Smartcar (free for one car). First:</div>
            <div style={{ ...small, marginBottom: 6 }}>1. Sign up at <b style={{ color: "#e8eaf0" }}>dashboard.smartcar.com</b> and make an app.</div>
            <div style={{ ...small, marginBottom: 6 }}>2. In its Configuration, add this redirect URI:</div>
            <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 8 }}>
              <div style={{ flex: 1, minWidth: 0, background: "#0d1117", border: "1px solid #2a3050", borderRadius: 8, padding: "9px 10px", fontSize: 12, color: "#e8eaf0", wordBreak: "break-all", lineHeight: 1.4 }}>{st.redirect || "…"}</div>
              <button onClick={copyRedirect} disabled={!st.redirect} style={mini}>{copied ? "Copied" : "Copy"}</button>
            </div>
            <div style={{ ...small, marginBottom: 6 }}>3. Under Vehicle access, tick everything it lets you read: odometer, fuel, location, locks, tyres, oil, 12V battery and diagnostics.</div>
            <div style={{ ...small, marginBottom: 10 }}>4. Copy the <b style={{ color: "#e8eaf0" }}>Application ID</b> from the app's Configuration, and the <b style={{ color: "#e8eaf0" }}>Client ID</b> and <b style={{ color: "#e8eaf0" }}>Client secret</b> from API Credentials, into the boxes below.</div>
          </> : (
            <div style={{ ...small, marginBottom: 10 }}>The Smartcar keys are saved. Tap Connect the car, pick Kia and sign in with your Kia login.</div>
          )}
          {isOwner && (!configured || keys.open) && (
            !twoStep ? needCode("add the keys") : <>
              {keyInputs}
              <div style={{ ...small, marginTop: 8 }}>The keys are kept on Vaulted's server, not on this phone.</div>
            </>
          )}
          {isOwner && configured && !keys.open && (
            !twoStep ? needCode("connect the car") : <>
              <button onClick={connect} disabled={!!busy || signingIn} style={{ ...carBtn, width: "100%", opacity: busy === "link" ? 0.6 : 1 }}>{signingIn ? "Waiting for Smartcar…" : busy === "link" ? "Opening Smartcar…" : reauth ? "Connect again" : "Connect the car"}</button>
              {signingIn && <div style={{ ...small, marginTop: 8 }}>Pick Kia, sign in and agree in the Smartcar tab, then come back here. <button onClick={() => setSigningIn(false)} style={{ ...mini, marginLeft: 6 }}>Stop</button></div>}
              <div style={{ display: "flex", gap: 14, flexWrap: "wrap" }}>
                <button onClick={findCar} disabled={!!busy} style={linkBtn}>{busy === "find" ? "Looking…" : "Find my car"}</button>
                {!reauth && <button onClick={() => { haptic(); setKeys(k => ({ ...k, open: true })); }} style={{ ...linkBtn, color: SUBTEXT, fontWeight: 600 }}>Change keys</button>}
              </div>
            </>
          )}
          {noteFor("connect")}
        </div>
      )}

      {/* ── When the car last reported in ── */}
      {linked && (
        <div style={{ ...card, display: "flex", alignItems: "center", gap: 12 }}>
          <span style={{ width: 40, height: 40, borderRadius: 12, background: CAR_TINT, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}><LineIcon d={ICON.car} size={22} color={CAR_COLOR}/></span>
          <span style={{ flex: 1, minWidth: 0 }}>
            <span style={{ display: "block", fontSize: 16, fontWeight: 800, color: "#e8eaf0" }}>{name}{year ? " · " + year : ""}{h.reg ? <span style={{ fontSize: 13, fontWeight: 700, color: "#ffd84a", marginLeft: 8 }}>{h.reg}</span> : null}</span>
            <span style={{ display: "block", fontSize: 12.5, color: SUBTEXT, marginTop: 2 }}>{checking ? "Checking for anything newer…" : h.latest_at ? "Reported in " + agoText(h.latest_at) : "Waiting for the car to report in"}</span>
          </span>
        </div>
      )}

      {/* ── Fuel ── */}
      {l && (l.fuel_pct != null || l.fuel_l != null) && (
        <div style={card}>
          <div style={hdr}>Fuel</div>
          <div style={{ display: "flex", alignItems: "flex-end", justifyContent: "space-between", gap: 10 }}>
            <div style={{ fontSize: 30, fontWeight: 800, color: fuelLow ? "#ffb84a" : "#e8eaf0", lineHeight: 1.15 }}>{l.fuel_pct != null ? Math.round(l.fuel_pct) + "%" : l.fuel_l.toFixed(1) + " L"}</div>
            {l.range_km != null && <div style={{ textAlign: "right" }}><div style={{ fontSize: 20, fontWeight: 800, color: fuelLow ? "#ffb84a" : "#e8eaf0", lineHeight: 1.3 }}>{Math.round(carMi(l.range_km)).toLocaleString("en-GB")} mi</div><div style={{ fontSize: 12.5, color: SUBTEXT }}>of range</div></div>}
          </div>
          {l.fuel_pct != null && <div style={{ height: 10, background: "#1e2535", borderRadius: 5, overflow: "hidden", marginTop: 8 }}><div style={{ height: "100%", width: Math.max(2, Math.round(l.fuel_pct)) + "%", background: fuelLow ? "#ffb84a" : CAR_COLOR, borderRadius: 5 }}/></div>}
          <div style={{ ...small, marginTop: 8 }}>{[fuelLeft != null ? fuelLeft.toFixed(1) + " litres in" : null, stats.tankL ? Math.round(stats.tankL) + " litre tank" + (Number(h.tank_l) > 0 ? "" : " (worked out)") : null].filter(Boolean).join(" · ")}</div>
          {fill != null && <div style={{ fontSize: 15, color: "#e8eaf0", marginTop: 6 }}>About <b>{fmt(fill)}</b> to fill up at {carPence(price)} a litre</div>}
          {ff && ff.price != null && <div style={{ ...small, marginTop: 2 }}>Price from {ffName} on Fuel Finder{ff.price_at ? ", changed " + agoText(ff.price_at) : ""}.</div>}
          {!stats.tankL && <div style={{ fontSize: 13, color: "#ffb84a", marginTop: 6, lineHeight: 1.5 }}>Kia only sends the fuel as a %, so set the tank size to see the litres and the cost to fill up.</div>}
          {prefs ? <div style={{ marginTop: 10 }}>
            <div style={{ ...small, marginBottom: 6 }}>Tank size</div>
            <div style={{ display: "flex", gap: 6, marginBottom: 10 }}>
              {CAR_TANKS.map(([label, litres]) => {
                const on = String(prefs.tank) === String(litres);
                return <button key={label} onClick={() => { haptic(); setPrefs(p => ({ ...p, tank: String(litres) })); }} style={{ ...mini, flex: 1, padding: "9px 4px", textAlign: "center", background: on ? CAR_TINT : mini.background, border: "1px solid " + (on ? "rgba(255,140,74,0.6)" : "#2a3050"), color: on ? CAR_COLOR : mini.color }}>{label} {litres} L</button>;
              })}
            </div>
            <div style={{ display: "flex", gap: 8 }}>
              {!ff && <input value={prefs.price} onChange={e => { const v = e.target.value; setPrefs(p => ({ ...p, price: v })); }} placeholder="Price a litre, e.g. 142.9" inputMode="decimal" style={{ ...inp, flex: 2 }}/>}
              <input value={prefs.tank} onChange={e => { const v = e.target.value; setPrefs(p => ({ ...p, tank: v })); }} placeholder={stats.tankEst ? "Tank " + stats.tankEst + " L" : "Tank litres"} inputMode="decimal" style={{ ...inp, flex: 1 }}/>
            </div>
            {ff && <div style={{ ...small, marginBottom: 8 }}>The price comes from {ffName} on Fuel Finder.</div>}
            <div style={{ display: "flex", gap: 8 }}>
              <button onClick={savePrefs} disabled={!!busy} style={{ ...bigBtn, flex: 1, padding: "11px", opacity: busy === "prefs" ? 0.6 : 1 }}>{busy === "prefs" ? "Saving…" : "Save"}</button>
              <button onClick={() => { haptic(); setPrefs(null); setNote(null); }} style={{ ...mini, padding: "11px 14px" }}>Cancel</button>
            </div>
          </div> : (
            <button onClick={() => { haptic(); setPrefs({ price: price ? (price * 100).toFixed(1) : "", tank: Number(h.tank_l) > 0 ? String(Number(h.tank_l)) : "" }); }} style={linkBtn}>{!stats.tankL ? "Set the tank size" : !price ? "Set the fuel price" : ff ? "Change the tank size" : "Change the price or tank size"}</button>
          )}
          {noteFor("fuel")}
        </div>
      )}

      {/* ── Car pot: what's left, the fill-ups and each month's fuel, from Monzo (v1.39.0, both of you) ── */}
      {pv && (
        <div style={card}>
          <div style={hdr}>{/pot$/i.test(pv.name) ? pv.name : pv.name + " pot"}</div>
          <div style={{ display: "flex", alignItems: "flex-end", justifyContent: "space-between", gap: 10 }}>
            <div>
              <div style={{ fontSize: 30, fontWeight: 800, color: potWarn ? "#ffb84a" : "#e8eaf0", lineHeight: 1.15 }}>{fmt(pv.balance)}</div>
              <div style={{ fontSize: 12.5, color: SUBTEXT }}>left</div>
            </div>
            <div style={{ textAlign: "right" }}>
              <div style={{ fontSize: 20, fontWeight: 800, color: "#e8eaf0", lineHeight: 1.3 }}>{fmt(pv.month.fuel)}</div>
              <div style={{ fontSize: 12.5, color: SUBTEXT }}>on fuel in {monthName}</div>
            </div>
          </div>
          {pv.topup && pv.topup.amount > 0 && <div style={{ height: 10, background: "#1e2535", borderRadius: 5, overflow: "hidden", marginTop: 8 }} aria-label={"Fuel this month against the " + carPounds(pv.topup.amount) + " that goes in"}>
            <div style={{ height: "100%", width: Math.max(2, Math.min(100, Math.round(pv.month.fuel / pv.topup.amount * 100))) + "%", background: pv.month.fuel > pv.topup.amount ? "#ffb84a" : CAR_COLOR, borderRadius: 5 }}/>
          </div>}
          <div style={{ ...small, marginTop: 8 }}>{[potLeft ? carCap(potLeft) + " left" : null, pv.topup ? carPounds(pv.topup.amount) + " goes in on " + carShortDay(pv.topup.next) : null].filter(Boolean).join(" · ")}</div>
          {potWarn && <div style={{ fontSize: 13, color: "#ffb84a", marginTop: 4, lineHeight: 1.5 }}>{potWarn}</div>}
          {pv.month.other > 0 && <div style={{ ...small, marginTop: 2 }}>And {fmt(pv.month.other)} on other things from the pot this month.</div>}
          {pv.fills.length > 0 && <>
            <div style={{ ...hdr, marginTop: 12, marginBottom: 2 }}>Fill-ups</div>
            {(allFills ? pv.fills : pv.fills.slice(0, 4)).map((f, i, arr) => (
              <div key={f.t + ":" + i} style={{ ...rowS, alignItems: "flex-start", borderBottom: i === arr.length - 1 && !(pv.fills.length > 4) ? "none" : rowS.borderBottom }}>
                <span style={{ minWidth: 0 }}>
                  <span style={{ display: "block", fontSize: 14.5, fontWeight: 700, color: "#e8eaf0" }}>{f.station}{f.town ? <span style={{ fontWeight: 600, color: SUBTEXT }}>{", " + f.town}</span> : null}</span>
                  <span style={{ display: "block", fontSize: 12.5, color: SUBTEXT }}>{[new Date(f.t).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" }), f.litres ? "about " + Math.round(f.litres) + " litres" : null, f.pending ? "amount not final yet" : null].filter(Boolean).join(" · ")}</span>
                </span>
                <b style={{ color: "#e8eaf0", flexShrink: 0 }}>{fmt(f.pounds)}</b>
              </div>
            ))}
            {pv.fills.length > 4 && <button onClick={() => { haptic(); setAllFills(v => !v); }} style={linkBtn}>{allFills ? "Show fewer" : "Show all " + pv.fills.length}</button>}
          </>}
          {pv.months.length > 0 && <>
            <div style={{ ...hdr, marginTop: 12, marginBottom: 2 }}>Fuel each month</div>
            {pv.months.slice(0, 3).map(m => (
              <div key={m.key} style={rowS}><span style={{ color: SUBTEXT }}>{energyMonthName(m.key + "-01")}</span><b style={{ color: "#e8eaf0" }}>{fmt(m.fuel)}</b></div>
            ))}
            {pv.avg != null && <div style={{ ...rowS, borderBottom: "none" }}>
              <span style={{ color: "#e8eaf0", fontWeight: 700 }}>Average</span>
              <b style={{ color: pv.topup && pv.avg > pv.topup.amount + 0.5 ? "#ffb84a" : CAR_COLOR }}>{carPounds(Math.round(pv.avg))} a month</b>
            </div>}
            {pv.avg != null && pv.topup && <div style={small}>{pv.avg > pv.topup.amount + 0.5 ? "That's " + carPounds(Math.round(pv.avg - pv.topup.amount)) + " a month more than the " + carPounds(pv.topup.amount) + " going in."
              : "Inside the " + carPounds(pv.topup.amount) + " going in each month."}</div>}
          </>}
          <div style={{ ...small, marginTop: 8 }}>From Monzo{pv.readAt ? ", checked " + agoText(pv.readAt) : ""}{pv.fills.some(f => f.litres) ? ". Litres are estimated from the price a litre" : ""}.</div>
        </div>
      )}

      {/* ── Fuel price: a station's live price from Fuel Finder (Glyn sets it up) ── */}
      {isOwner && linked && (
        <div style={card}>
          <div style={hdr}>Fuel price</div>
          {ff ? <>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 10 }}>
              <span style={{ fontSize: 15, fontWeight: 700, color: "#e8eaf0", minWidth: 0 }}>{ffName}</span>
              <b style={{ fontSize: 18, color: CAR_COLOR, flexShrink: 0 }}>{ff.price != null ? Number(ff.price).toFixed(1) + "p" : "–"}</b>
            </div>
            <div style={small}>{[ff.station && ff.station.postcode, ff.fuel === "E5" ? "super unleaded" : "unleaded", ff.checked_at ? "checked " + agoText(ff.checked_at) : null].filter(Boolean).join(" · ")}</div>
            {ff.problem && <div style={{ fontSize: 13, color: "#ffb84a", marginTop: 4, lineHeight: 1.5 }}>{ff.problem}</div>}
            {!twoStep ? <div style={{ marginTop: 8 }}>{needCode("change the station")}</div> : (
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 10 }}>
                <button onClick={() => { haptic(); setFfList(l0 => (l0 ? null : [])); }} style={mini}>{ffList ? "Keep this station" : "Change station"}</button>
                <button onClick={forgetStation} disabled={!!busy} style={{ ...mini, color: "#ff6b8a" }}>{busy === "fforget" ? "Stopping…" : ffSure ? "Stop using it?" : "Stop using it"}</button>
              </div>
            )}
          </> : !ffSt.configured ? <>
            <div style={{ ...small, marginBottom: 8 }}>Use your station's live price from <b style={{ color: "#e8eaf0" }}>Fuel Finder</b>, the government's fuel prices. Sign in at <a href="https://www.developer.fuel-finder.service.gov.uk/access-latest-fuelprices" target="_blank" rel="noopener noreferrer" style={{ color: "#8ec5ff", fontWeight: 700, wordBreak: "break-all" }}>www.developer.fuel-finder.service.gov.uk</a> with GOV.UK One Login, create an application, and paste its Client ID and secret here.</div>
            {!twoStep ? needCode("add the Fuel Finder keys") : <>
              <input value={ffKeys.id} onChange={e => { const v = e.target.value; setFfKeys(k => ({ ...k, id: v })); }} placeholder="Fuel Finder Client ID" autoCapitalize="none" autoCorrect="off" spellCheck={false} autoComplete="off" style={inp}/>
              <input value={ffKeys.secret} onChange={e => { const v = e.target.value; setFfKeys(k => ({ ...k, secret: v })); }} placeholder="Fuel Finder Client secret" autoCapitalize="none" autoCorrect="off" spellCheck={false} autoComplete="off" style={inp}/>
              <button onClick={saveFfKeys} disabled={!!busy || !ffKeys.id.trim() || !ffKeys.secret.trim()} style={{ ...bigBtn, width: "100%", opacity: busy === "ffkeys" || !ffKeys.id.trim() || !ffKeys.secret.trim() ? 0.6 : 1 }}>{busy === "ffkeys" ? "Checking…" : "Save Fuel Finder keys"}</button>
            </>}
          </> : <div style={small}>Find the station you fill up at.</div>}
          {twoStep && ffSt.configured && (!ff || ffList) && <div style={{ marginTop: 10 }}>
            <div style={{ display: "flex", gap: 8 }}>
              <input value={ffQuery} onChange={e => { const v = e.target.value.toUpperCase(); setFfQuery(v); }} placeholder="Postcode, e.g. SA72" autoCapitalize="characters" autoCorrect="off" spellCheck={false} autoComplete="off" style={{ ...inp, flex: 1, marginBottom: 0 }}/>
              <button onClick={findStations} disabled={!!busy || ffQuery.trim().length < 2} style={{ ...bigBtn, padding: "11px 14px", opacity: busy === "ffind" ? 0.6 : 1 }}>{busy === "ffind" ? "Looking…" : "Find"}</button>
            </div>
            {busy === "ffind" && <div style={{ ...small, marginTop: 8 }}>Looking through every UK station. This takes about a minute.</div>}
            {busy === "fpick" && <div style={{ ...small, marginTop: 8 }}>Getting its price…</div>}
            {ffList && ffList.length > 0 && <div style={{ marginTop: 8 }}>
              {ffList.map(x => (
                <button key={x.node} onClick={() => pickStation(x)} disabled={!!busy} style={{ display: "flex", width: "100%", justifyContent: "space-between", alignItems: "center", gap: 10, padding: "10px 0", background: "none", border: "none", borderBottom: "1px solid #1a1f2e", cursor: "pointer", fontFamily: "inherit", textAlign: "left" }}>
                  <span style={{ minWidth: 0 }}>
                    <span style={{ display: "block", fontSize: 14.5, fontWeight: 700, color: x.closed ? SUBTEXT : "#e8eaf0" }}>{carTitle(x.name || x.brand)}{x.closed ? " (closed)" : ""}</span>
                    <span style={{ display: "block", fontSize: 12.5, color: SUBTEXT }}>{[x.brand && carTitle(x.brand), x.street && carTitle(x.street), x.postcode].filter(Boolean).join(" · ")}</span>
                  </span>
                  <LineIcon d={ICON.chevR} size={18} width={2}/>
                </button>
              ))}
            </div>}
          </div>}
          {noteFor("ff")}
        </div>
      )}

      {/* ── Mileage ── */}
      {l && l.odometer_km != null && (
        <div style={card}>
          <div style={{ display: "flex", justifyContent: "space-between", gap: 10 }}>
            <div>
              <div style={hdr}>On the clock</div>
              <div style={{ fontSize: 30, fontWeight: 800, color: "#e8eaf0", lineHeight: 1.15 }}>{carMiText(l.odometer_km)}</div>
            </div>
            <div style={{ textAlign: "right" }}>
              <div style={hdr}>{monthName}</div>
              <div style={{ fontSize: 20, fontWeight: 800, color: "#e8eaf0", lineHeight: 1.4 }}>{monthMi != null ? Math.round(monthMi).toLocaleString("en-GB") + " mi" : "–"}</div>
            </div>
          </div>
          {shownMonths.length > 1 && <>
            <div style={{ display: "flex", alignItems: "flex-end", gap: 4, height: 84, marginTop: 12 }} aria-label="Miles each month">
              {shownMonths.map(m => (
                <div key={m.key} title={m.label + ": " + (m.km != null ? Math.round(carMi(m.km)) + " miles" : "no readings")} style={{ flex: 1, minWidth: 0, height: m.km ? Math.max(3, Math.round(m.km / maxMonth * 84)) : 2, borderRadius: 3, background: m.km ? (m.current ? CAR_COLOR : "rgba(255,140,74,0.5)") : "#1e2535" }}/>
              ))}
            </div>
            <div style={{ display: "flex", gap: 4, marginTop: 4 }}>
              {shownMonths.map(m => <span key={m.key} style={{ flex: 1, minWidth: 0, textAlign: "center", fontSize: 11, color: SUBTEXT, overflow: "hidden" }}>{m.label.charAt(0)}</span>)}
            </div>
          </>}
          {lastMonth && lastMonth.km != null && <div style={rowS}><span style={{ color: SUBTEXT }}>{energyMonthName(lastMonth.key + "-01")}</span><b style={{ color: "#e8eaf0" }}>{Math.round(carMi(lastMonth.km)).toLocaleString("en-GB")} mi</b></div>}
          {stats.year && stats.yearFromStart && <div style={rowS}><span style={{ color: SUBTEXT }}>This year so far</span><b style={{ color: "#e8eaf0" }}>{Math.round(carMi(stats.year.km)).toLocaleString("en-GB")} mi</b></div>}
          {stats.perYearMi != null && <div style={{ ...rowS, borderBottom: "none" }}><span style={{ color: SUBTEXT }}>On course for</span><b style={{ color: "#e8eaf0" }}>about {(Math.round(stats.perYearMi / 100) * 100).toLocaleString("en-GB")} mi a year</b></div>}
          {stats.first && !stats.yearFromStart && <div style={{ ...small, marginTop: 6 }}>Counting since the first reading on {new Date(stats.first).toLocaleDateString("en-GB", { day: "numeric", month: "short" })}.</div>}
        </div>
      )}

      {/* ── Running costs: cost per mile, real MPG, and the monthly costs behind them ── */}
      {linked && (cpm.per != null || cpm.fixedMonth > 0 || stats.mpg != null) && (
        <div style={card}>
          <div style={hdr}>Running costs</div>
          {cpm.per != null ? <>
            <div style={{ fontSize: 30, fontWeight: 800, color: "#e8eaf0", lineHeight: 1.15 }}>{"£" + cpm.per.toFixed(2)}<span style={{ fontSize: 15, fontWeight: 700, color: SUBTEXT }}> a mile</span></div>
            <div style={{ ...small, marginTop: 2 }}>{sinceText(stats.last30)} · {Math.round(cpm.mi).toLocaleString("en-GB")} miles{cpm.fuel == null ? " · fuel not counted until the price is set" : ""}</div>
          </> : <div style={small}>Cost per mile shows once the car's done 20 miles or so since it was connected.</div>}
          {stats.mpg != null && <div style={{ ...rowS, marginTop: 6 }}><span style={{ color: SUBTEXT }}>Real MPG</span><b style={{ color: "#e8eaf0" }}>{stats.mpg.toFixed(1)} mpg</b></div>}
          {stats.last30 && stats.last30.fills > 0 && <div style={rowS}><span style={{ color: SUBTEXT }}>Fill-ups</span><b style={{ color: "#e8eaf0" }}>{stats.last30.fills} · {Math.round(stats.last30.added)} litres</b></div>}
          <button onClick={() => { haptic(); setShowMore(v => !v); }} style={linkBtn}>{showMore ? "Hide the monthly costs" : "Monthly costs"}</button>
          {showMore && <div style={{ marginTop: 4 }}>
            {CAR_COST_ROWS.filter(([k]) => Number(h.costs && h.costs[k]) > 0).map(([k, label]) => (
              <div key={k} style={rowS}><span style={{ color: SUBTEXT }}>{label}</span><b style={{ color: "#e8eaf0" }}>{fmt(Number(h.costs[k]))}</b></div>
            ))}
            {fuelMonth != null && <div style={rowS}><span style={{ color: SUBTEXT }}>{pv && pv.avg != null ? "Fuel (an average month)" : "Fuel (at this pace)"}</span><b style={{ color: "#e8eaf0" }}>{fmt(fuelMonth)}</b></div>}
            <div style={{ ...rowS, borderBottom: "none" }}><span style={{ color: "#e8eaf0", fontWeight: 700 }}>A month</span><b style={{ color: CAR_COLOR }}>{fmt(cpm.fixedMonth + (fuelMonth || 0))}</b></div>
            <div style={{ ...small, marginTop: 4 }}>Finance, insurance and tax come from Policies; fuel from {pv && pv.avg != null ? "what the Car pot's paid at the pump" : cpm.paid ? "what the Car pot's paid at the pump, and what's in the tank" : "what the tank's used" + (price ? " at " + carPence(price) + " a litre" : "")}.</div>
          </div>}
        </div>
      )}

      {/* ── Parked: locked or not, anything open, where ── */}
      {l && (l.locked != null || mapsUrl || open.length > 0 || l.doors || l.windows || l.boot) && (
        <div style={card}>
          <div style={hdr}>Parked</div>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <span style={{ fontSize: 18, fontWeight: 800, color: l.locked === false ? "#ffb84a" : l.locked === true ? "#00c88c" : "#e8eaf0" }}>{l.locked === true ? "Locked" : l.locked === false ? "Unlocked" : "Lock not known"}</span>
            {l.at_home === true && <span style={{ fontSize: 12, fontWeight: 700, color: "#00c88c", background: "rgba(0,200,140,0.14)", borderRadius: 6, padding: "3px 8px" }}>At home</span>}
          </div>
          <div style={{ ...small, marginTop: 4, color: open.length ? "#ffb84a" : SUBTEXT }}>{open.length ? carCap(open.join(", ")) + " open" : (l.doors || l.windows || l.boot) ? "Doors, boot and windows shut" + (l.sunroof_open === false ? ", sunroof too" : "") : ""}</div>
          {mapsUrl && <a href={mapsUrl} target="_blank" rel="noopener noreferrer" style={{ ...carBtn, display: "block", textAlign: "center", textDecoration: "none", marginTop: 10 }}>Open in Maps</a>}
          {h.latest_at && <div style={{ ...small, marginTop: 8 }}>As of {playedWhen(h.latest_at)}{l.loc_type === "CURRENT" ? "" : ", when it last reported in"}.</div>}
        </div>
      )}

      {/* ── Health: tyres, oil, 12V battery, warnings ── */}
      {hasHealth && (
        <div style={card}>
          <div style={hdr}>Health</div>
          {l.tyres && l.tyres.length > 0 && <>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, marginBottom: 6 }}>
              {[[0, 0, "Front left"], [0, 1, "Front right"], [1, 0, "Back left"], [1, 1, "Back right"]].map(([r, c, label]) => {
                const t = tyreAt(r, c);
                const psi = t ? carPsi(t.kpa) : null;
                const low = psi != null && psi < CAR_TYRE_LOW_PSI;
                return (
                  <div key={label} style={{ background: "#0d1117", border: "1px solid " + (low ? "#ffb84a" : "#1e2535"), borderRadius: 10, padding: "9px 10px", textAlign: "center" }}>
                    <div style={{ fontSize: 20, fontWeight: 800, color: low ? "#ffb84a" : "#e8eaf0" }}>{psi != null ? Math.round(psi) : "–"}<span style={{ fontSize: 12, fontWeight: 700, color: SUBTEXT }}> psi</span></div>
                    <div style={{ fontSize: 12, color: SUBTEXT }}>{label}</div>
                  </div>
                );
              })}
            </div>
          </>}
          {l.oil_pct != null && <div style={rowS}><span style={{ color: SUBTEXT }}>Oil life</span><b style={{ color: l.oil_pct <= CAR_OIL_LOW ? "#ffb84a" : "#e8eaf0" }}>{Math.round(l.oil_pct)}%</b></div>}
          {(l.lv_pct != null || l.lv_status) && <div style={{ ...rowS, borderBottom: hasDiag || warns.length ? rowS.borderBottom : "none" }}><span style={{ color: SUBTEXT }}>12V battery</span><b style={{ color: l.lv_status === "WARN" || l.lv_status === "BAD" ? "#ffb84a" : "#e8eaf0" }}>{[l.lv_pct != null ? Math.round(l.lv_pct) + "%" : null, carLvText(l.lv_status) || null].filter(Boolean).join(" · ")}</b></div>}
          {(hasDiag || warns.length > 0) && <div style={{ ...rowS, borderBottom: "none" }}><span style={{ color: SUBTEXT }}>Warnings</span><b style={{ color: warns.length ? "#ffb84a" : "#00c88c", textAlign: "right" }}>{warns.length ? warns.join(", ") : "None"}</b></div>}
          {(l.alerts || []).filter(a => a.d).map(a => <div key={a.k} style={{ ...small, color: "#ffb84a" }}>{(CAR_DIAG[a.k] || a.k) + ": " + a.d}</div>)}
          {l.dtcs && l.dtcs.length > 0 && <div style={{ ...small, marginTop: 4 }}>Fault codes: {l.dtcs.map(x => x.code).join(", ")}. A garage can read what they mean.</div>}
        </div>
      )}

      {/* ── MOT and tax: from DVLA when it's set up, else Policies ── */}
      <div style={card}>
        <div style={hdr}>MOT and tax</div>
        {[["MOT", dates.mot, dates.motStatus, CAR_MOT_DAYS, /not valid/i], ["Tax", dates.tax, dates.taxStatus, CAR_TAX_DAYS, /untaxed|sorn|not taxed/i]].map(([label, day, stat, days, badRe]) => {
          const due = carDue(day, today);
          const bad = !!(stat && badRe.test(stat)) || !!(due && due.days < 0);
          const soon = !!(due && due.days >= 0 && due.days <= days);
          return (
            <div key={label} style={rowS}>
              <span style={{ fontSize: 15, fontWeight: 700, color: "#e8eaf0" }}>{label}</span>
              <span style={{ textAlign: "right" }}>
                <span style={{ display: "block", fontSize: 15, fontWeight: 700, color: bad ? "#ff6b8a" : soon ? "#ffb84a" : "#e8eaf0" }}>{due ? "Due " + policyDay(due.day) : stat || "Not known"}</span>
                {due && <span style={{ display: "block", fontSize: 12.5, color: SUBTEXT }}>{carCap(carDueWord(due))}{stat ? " · " + stat : ""}</span>}
              </span>
            </div>
          );
        })}
        <div style={{ ...small, marginTop: 8 }}>{dates.from === "dvla" ? "From DVLA" + (h.dvla_at ? ", checked " + agoText(h.dvla_at) : "") + "."
          : dates.from === "policies" ? "From Policies." + (isOwner && !(st.dvla && st.dvla.configured) ? " Add a DVLA key below to have DVLA check them every day." : "")
          : isOwner ? "Add the MOT and tax to Policies, or a DVLA key below." : "Not set up yet."}</div>
        {st.dvla && st.dvla.problem && <div style={{ fontSize: 13, color: "#ffb84a", marginTop: 4, lineHeight: 1.5 }}>{st.dvla.problem}</div>}
        {isOwner && (
          !(st.dvla && st.dvla.configured) || dvlaForm.open ? <div style={{ borderTop: "1px solid #1a1f2e", marginTop: 10, paddingTop: 10 }}>
            {!(st.dvla && st.dvla.configured) && <div style={{ ...small, marginBottom: 8 }}>Ask DVLA for a free Vehicle Enquiry API key at <b style={{ color: "#e8eaf0" }}>register-for-ves.driver-vehicle-licensing.api.gov.uk</b>. When it arrives by email, add it here with the number plate.</div>}
            {!twoStep ? needCode("add the DVLA key") : <>
              <input value={dvlaForm.reg} onChange={e => { const v = e.target.value.toUpperCase(); setDvlaForm(f => ({ ...f, reg: v })); }} placeholder={st.dvla && st.dvla.reg ? st.dvla.reg : "Number plate"} autoCapitalize="characters" autoCorrect="off" spellCheck={false} autoComplete="off" style={inp}/>
              <input value={dvlaForm.key} onChange={e => { const v = e.target.value; setDvlaForm(f => ({ ...f, key: v })); }} placeholder={st.dvla && st.dvla.configured ? "DVLA API key (leave empty to keep)" : "DVLA API key"} autoCapitalize="none" autoCorrect="off" spellCheck={false} autoComplete="off" style={inp}/>
              <div style={{ display: "flex", gap: 8 }}>
                <button onClick={saveDvla} disabled={!!busy || !dvlaForm.reg.trim() || (!dvlaForm.key.trim() && !(st.dvla && st.dvla.configured))} style={{ ...bigBtn, flex: 1, opacity: busy === "dvla" || !dvlaForm.reg.trim() ? 0.6 : 1 }}>{busy === "dvla" ? "Checking…" : "Check with DVLA"}</button>
                {dvlaForm.open && <button onClick={() => { haptic(); setDvlaForm({ reg: "", key: "", open: false }); }} style={{ ...mini, padding: "11px 14px" }}>Cancel</button>}
              </div>
            </>}
          </div> : <button onClick={() => { haptic(); setDvlaForm({ reg: (st.dvla && st.dvla.reg) || "", key: "", open: true }); }} style={linkBtn}>Change number plate or DVLA key</button>
        )}
        {noteFor("dvla")}
      </div>

      {/* ── The connection ── */}
      {linked && !reauth && (
        <div style={card}>
          <div style={hdr}>Connection</div>
          <div style={small}>Connected through Smartcar{st.linkedAt ? " since " + new Date(st.linkedAt).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }) : ""}{st.lastPoll ? " · checked " + agoText(st.lastPoll) : ""}.</div>
          <div style={small}>A 2023 Sportage reports in after each drive, so the figures are from then.</div>
          {st.calls > 0 && <div style={{ ...small, color: st.calls >= st.callsSoft ? "#ffb84a" : SUBTEXT }}>{st.calls} Smartcar check{st.calls === 1 ? "" : "s"} this month{st.calls >= st.callsSoft ? " — slowing down to stay inside the free allowance" : ""}.</div>}
          {st.problem && <div style={{ fontSize: 13, color: "#ffb84a", marginTop: 4, lineHeight: 1.5 }}>{st.problem}</div>}
          {isOwner && (
            !twoStep ? <div style={{ marginTop: 8 }}>{needCode("disconnect or change the keys")}</div> : (
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 10 }}>
                <button onClick={() => { haptic(); setKeys(k => ({ ...k, open: !k.open })); }} style={mini}>{keys.open ? "Keep the keys" : "Change keys"}</button>
                <button onClick={disconnect} disabled={!!busy} style={{ ...mini, color: "#ff6b8a" }}>{busy === "unlink" ? "Disconnecting…" : sure ? "Disconnect?" : "Disconnect"}</button>
              </div>
            )
          )}
          {isOwner && twoStep && keys.open && <div style={{ marginTop: 10 }}>{keyInputs}</div>}
          {noteFor("connection")}
          {noteFor("connect")}
        </div>
      )}
    </div>
  );
}

export default function App() {
  const [tab,setTab]=useState("Home");
  const [policyTick,setPolicyTick]=useState(0);        // pull-to-refresh reloads the Policies page too
  const [shareAsk,setShareAsk]=useState(null);         // shared PDFs not named like payslips: payslip or policy?
  const [policyShare,setPolicyShare]=useState(null);   // documents shared in, for the Policies page
  const takePolicyShare=useCallback(()=>setPolicyShare(null),[]);
  const [policyList,setPolicyList]=useState(null);     // Glyn's policies, so Budget can show which bills have one
  const [policyOpenReq,setPolicyOpenReq]=useState(null);   // a policy to open on the Policies page (from a bill)
  const takePolicyOpen=useCallback(()=>setPolicyOpenReq(null),[]);
  const [isOwner,setIsOwner]=useState(true);   // false = partner (Hollie): restricted view
  const [roleKnown,setRoleKnown]=useState(false);   // isOwner is right (it's true until the role loads)
  const [user,setUser]=useState(null);
  const [authLoading,setAuthLoading]=useState(true);
  const [dataLoading,setDataLoading]=useState(true);   // cleared once the first load finishes
  const [history,setHistory]=useState([]);
  const [sharedBills,setSharedBills]=useState([]);
  const [glynBills,setGlynBills]=useState([]);
  const [cats,setCats]=useState(()=>load(SK.cats,[]));
  const [billCats,setBillCats]=useState(()=>load(SK.billCats,{}));
  const [billTags,setBillTags]=useState({});        // {billId:[tag,...]} shared bills
  const [glynBillTags,setGlynBillTags]=useState({}); // {billId:[tag,...]} personal bills
  const [glynCats,setGlynCats]=useState(()=>load(SK.glynCats,[]));
  const [glynBillCats,setGlynBillCats]=useState(()=>load(SK.glynBillCats,{}));
  const defCalc={stdHrs:getCurrentMonthHours(),otHrs:0,weekendOtHrs:0,holidayHrs:0,bonus:BONUS_ASSUMED,bonusRule:BONUS_RULE,perfAllowance:true,period:getCurrentPayPeriodKey()};
  const [ci,setCi]=useState(defCalc);
  const [editSh,setEditSh]=useState(null);
  const [editGl,setEditGl]=useState(null);
  const [addSh,setAddSh]=useState(false);
  const [addGl,setAddGl]=useState(false);
  const [newSh,setNewSh]=useState({name:"",total:"",splitMode:null,splitValue:"",freq:"month",months:[],varies:false});
  const [newGl,setNewGl]=useState({name:"",total:"",freq:"month",months:[],varies:false});
  const [collapsed,setCollapsed]=useState(()=>load(SK.collapsed,{}));   // {catId:true}
  const [billSort,setBillSort]=useState(()=>load(SK.billSort,"manual")); // manual|date|az|high|low
  const [catsOpen,setCatsOpen]=useState(false);    // categories manager sheet
  const [addingCat,setAddingCat]=useState(null);
  const [newCat,setNewCat]=useState("");
  const [dragOver,setDragOver]=useState(null);
  const [budTab,setBudTab]=useState("shared");
  const monthStrip=useRef(null);                   // Budget tab: the month strip (to slide it to the month being paid in for)
  const stripShown=useRef(null);                   // the strip element last slid into place when it appeared
  const [selPick,setSelPick]=useState(null);       // Budget tab: month picked (offset 0-11 from this month), or null = the month being paid in for
  const [laOpen,setLaOpen]=useState(false);        // collapsed 12-month Year view
  const dragBill=useRef(null);
  const [chartRange,setChartRange]=useState("All");
  const [netTrendOpen,setNetTrendOpen]=useState(false);
  const [dbError,setDbError]=useState(lastDbError);
  const [paydayOpen,setPaydayOpen]=useState(false);        // the Paydays sheet (tap "Paid in" at the top)
  const [paydays,setPaydays]=useState({});                 // PAYDAY_SET, kept here so a change re-renders
  const [moveBill,setMoveBill]=useState(null);             // {id,isGlyn} -> move-to-category sheet
  const [settlements,setSettlements]=useState([]);         // shared "settle up" ledger
  const [settleOpen,setSettleOpen]=useState(false);        // add-entry sheet
  const [settleForm,setSettleForm]=useState({kind:"charge",mine:true,amount:"",note:"",date:""});
  const [gifts,setGifts]=useState([]);                     // shared gift tracker
  const [giftSort,setGiftSort]=useState("bday");           // "bday" | "name"
  const [giftOpen,setGiftOpen]=useState(false);            // add/edit sheet
  const [giftForm,setGiftForm]=useState({id:null,name:"",dob:"",bWhat:"",bCost:"",cWhat:"",cCost:""});
  const [movePlan,setMovePlan]=useState(null);             // shared Move Plan (null = not loaded)
  const [moveView,setMoveView]=useState(()=>{try{return localStorage.getItem(SK.moveTab)==="app"?"app":"plan";}catch(e){return "plan";}});
  const pickMoveView=v=>{haptic();setMoveView(v);try{localStorage.setItem(SK.moveTab,v);}catch(e){}};
  const [moveAppEdit,setMoveAppEdit]=useState(false);   // Application: moving bills between groups
  const [moveMissing,setMoveMissing]=useState(false);      // move_plan column not migrated yet
  const [moveCatsOpen,setMoveCatsOpen]=useState(false);    // assign categories to buckets sheet
  const [showHiddenTabs,setShowHiddenTabs]=useState(()=>{try{return localStorage.getItem("vaulted_show_hidden_tabs")==="1";}catch(e){return false;}});
  const [moveOpenB,setMoveOpenB]=useState(null);           // Move tab: bucket expanded to show its bills
  const [movePick,setMovePick]=useState(null);             // Move tab: bill whose bucket chips are showing
  const personalOk=useRef(false);                          // personal bills came from the DB
  const [scheduledBills,setScheduledBills]=useState([]);   // bills active only in certain months
  const [schedOpen,setSchedOpen]=useState(false);          // manage sheet
  const [schedForm,setSchedForm]=useState(null);           // null=list view, object=add/edit form
  const [toast,setToast]=useState(null);                   // {msg,undo} -> undo toast
  const [potNote,setPotNote]=useState(()=>{try{return JSON.parse(localStorage.getItem(SK.potNote)||"null");}catch(e){return null;}});
  const toastTimer=useRef(null);
  const [pullY,setPullY]=useState(0);                      // pull-to-refresh visual distance
  const [refreshing,setRefreshing]=useState(false);
  const pullStart=useRef(null);
  const pullDist=useRef(0);
  const [uploading,setUploading]=useState(false);
  const [lastPickerEvent,setLastPickerEvent]=useState(null);
  const [pickerDeath,setPickerDeath]=useState(false);
  const [pickerStalled,setPickerStalled]=useState(false);  // tap, then nothing at all
  const payslipInput=useRef(null);
  const lastBatchSig=useRef("");    // guards against handling the same files twice
  // Picker-death detection: if the app (re)loads while a recent upload-box tap has no
  // matching change event, Android killed the page while the document picker was open.
  useEffect(()=>{
    const n=(parseInt(localStorage.getItem(SK.loadCount))||0)+1;
    localStorage.setItem(SK.loadCount,String(n));
    const tap=parseInt(localStorage.getItem(SK.pickerTap))||0;
    const evt=parseInt(localStorage.getItem(SK.pickerEvent))||0;
    if(tap && Date.now()-tap<3*60*1000 && evt<tap) setPickerDeath(true);
  },[]);
  // A tap that produces neither an event nor a rescued file within 60s means the
  // picker route has failed on this device - point at Share -> Vaulted instead.
  useEffect(()=>{
    const t=setInterval(()=>{
      const tap=parseInt(localStorage.getItem(SK.pickerTap))||0;
      const evt=parseInt(localStorage.getItem(SK.pickerEvent))||0;
      const age=Date.now()-tap;
      if(tap&&evt<tap&&age>60*1000&&age<10*60*1000&&!document.hidden)setPickerStalled(true);
    },5000);
    return ()=>clearInterval(t);
  },[]);

  const [importMsg,setImportMsg]=useState(null);
  const [multiResults,setMultiResults]=useState([]);
  // A payslip for a month that already has one waits here for "add", "replace" or "cancel".
  const [slipAsk,setSlipAsk]=useState(null);
  const slipAnswer=useRef(null);
  const askSlip=(saved,incoming)=>new Promise(resolve=>{slipAnswer.current=resolve;setSlipAsk({saved,incoming});});
  const answerSlip=choice=>{const r=slipAnswer.current;slipAnswer.current=null;setSlipAsk(null);if(r)r(choice);};
  const historyRef=useRef(history);
  useEffect(()=>{historyRef.current=history;},[history]);
  const [uploadProgress,setUploadProgress]=useState(null);
  const [notes,setNotes]=useState({});
  const [expandedPayslip,setExpandedPayslip]=useState(null);
  const [deleteConfirm,setDeleteConfirm]=useState(null);
  const [payslipSearch,setPayslipSearch]=useState("");
  const [payslipsOpen,setPayslipsOpen]=useState(false);   // the Payslips list starts folded away
  const [showAllTimeTotals,setShowAllTimeTotals]=useState(false);

  // -- Supabase Auth --------------------------------------------------------
  const bootSignedIn = useRef(false);
  const [sessionWarning, setSessionWarning] = useState(false);
  React.useEffect(() => {
    const checkExpiry = (session) => {
      if (!session?.expires_at) { setSessionWarning(false); return; }
      const msToExpiry = session.expires_at * 1000 - Date.now();
      // Only warn if expiry is imminent (< 90 seconds) AND auto-refresh hasn't kicked in.
      // Supabase auto-refreshes ~60s before expiry on the supabase-js v2 default,
      // so this warning only appears when refresh has actually failed (e.g. offline).
      setSessionWarning(msToExpiry > 0 && msToExpiry < 90 * 1000);
    };
    // Supabase re-announces the login every time the app comes back to the
    // foreground. Keep the same user object unless the account actually changed,
    // otherwise everything reloads from scratch on each return to the app.
    const keepUser = (next) => setUser(prev => (prev && next && prev.id === next.id) ? prev : (next || null));
    supabase.auth.getSession().then(({ data: { session } }) => {
      bootSignedIn.current = !!session;   // already signed in = not a new install (What's new)
      keepUser(session?.user);
      setAuthLoading(false);
      checkExpiry(session);
    });
    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, session) => {
      keepUser(session?.user);
      checkExpiry(session);
    });
    // Recheck every 30s when we're close to potential expiry territory
    const interval = setInterval(async () => {
      const { data: { session } } = await supabase.auth.getSession();
      checkExpiry(session);
    }, 30 * 1000);
    return () => { subscription.unsubscribe(); clearInterval(interval); };
  }, []);

  // -- Two-step and bank (Monzo) ---------------------------------------------
  // mfa.need = two-step is on for this login but this phone hasn't had a code yet (a new phone,
  // or after signing out). "Not now" opens the app with bank details hidden.
  const [mfa,setMfa]=useState({checked:false,level:null,hasFactor:false,factorId:null,need:false,skipped:false});
  const checkMfa=useCallback(async()=>{
    let level=null,hasFactor=false,factorId=null;
    try{
      const a=await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
      if(a&&a.data){level=a.data.currentLevel;hasFactor=a.data.nextLevel==="aal2";}
      // Asked fresh from the server, in case two-step was turned on from another phone.
      const f=await Promise.race([supabase.auth.mfa.listFactors(),new Promise(r=>setTimeout(()=>r(null),4000))]);
      if(f&&f.data&&!f.error){const v=f.data.totp||[];hasFactor=v.length>0;factorId=v[0]?v[0].id:null;}
    }catch(e){}
    setMfa(m=>({checked:true,level,hasFactor,factorId,need:hasFactor&&level!=="aal2"&&!m.skipped,skipped:m.skipped}));
  },[]);
  const [bank,setBank]=useState({accounts:[],pots:[],txns:[],potHist:[],link:null});
  const bankSyncAt=useRef(0);
  const bankRetry=useRef({n:0,timer:null});         // looking again after a failed read
  const loadBankRef=useRef(null);
  const [linkSheet,setLinkSheet]=useState(null);   // Monzo linking progress
  const [bankReturn,setBankReturn]=useState(()=>{try{const v=new URLSearchParams(window.location.search).get("bank");return v&&/^[a-z]{2,12}$/.test(v)?v:null;}catch(e){return null;}});
  // Back from Spotify's sign-in (?spotify=…): handed to the Spotify page once Glyn's role is known.
  const [spotifyReturn,setSpotifyReturn]=useState(()=>{try{const v=new URLSearchParams(window.location.search).get("spotify");return v&&/^[a-z_]{2,16}$/.test(v)?v:null;}catch(e){return null;}});
  const [spotifyNote,setSpotifyNote]=useState(null);   // that result, for the page to show
  const takeSpotifyNote=useCallback(()=>setSpotifyNote(null),[]);
  // Back from Smartcar Connect (?car=…): handed to the Car page once the role is known.
  const [carReturn,setCarReturn]=useState(()=>{try{const v=new URLSearchParams(window.location.search).get("car");return v&&/^[a-z_]{2,16}$/.test(v)?v:null;}catch(e){return null;}});
  const [carNote,setCarNote]=useState(null);
  const takeCarNote=useCallback(()=>setCarNote(null),[]);
  const [paySeen,setPaySeen]=useState(()=>loadText(SK.paySeen));
  // Which payment pays each bill, the house-savings pots, and what Vaulted filled in (bank_prefs).
  const [bankPrefs,setBankPrefs]=useState(null);
  const [flex,setFlex]=useState(null);   // Monzo Flex (v1.32.0): {balance, txns}, from the bank function's copy
  const bankPrefsRef=useRef(null);
  bankPrefsRef.current=bankPrefs;
  const prefsChangedAt=useRef(0);                   // last change made on this phone
  const prefsQueue=useRef(Promise.resolve());       // its saves, one after another
  const prefsPending=useRef(0);                     // …and how many are still going
  // What Glyn's phone shares from Monzo (shared bills paid this month, house pots' total).
  const [bankSummary,setBankSummary]=useState(null);
  const bankSummaryRef=useRef(null);
  bankSummaryRef.current=bankSummary;
  const summarySent=useRef(null);                   // what this phone last shared ({key,src}), or when to retry
  const sharedOk=useRef(false);                     // shared bills came from the database
  const [linkPick,setLinkPick]=useState(null);      // {ref,name,shared,pence} -> choose the payment for a bill
  const [linkQuery,setLinkQuery]=useState("");      // search in that list
  const [linkReview,setLinkReview]=useState(false); // the bills with no Monzo payment yet
  // Bank details for whoever's signed in, only with two-step on and a Monzo link. When what's
  // stored is over half an hour old it quietly asks the server to fetch from Monzo.
  const loadBank=useCallback(async(opts={})=>{
    if(!user)return;
    let aal=null;
    try{aal=(await supabase.auth.mfa.getAuthenticatorAssuranceLevel()).data;}catch(e){}
    if(!aal||aal.nextLevel!=="aal2"){setBank({accounts:[],pots:[],txns:[],potHist:[],link:null});setBankPrefs(null);setFlex(null);return;}   // no two-step, no bank
    const st=await bankCall("status");
    if(st&&st.error){   // couldn't check: keep what's showing
      if(aal.currentLevel!=="aal2")return;
    }
    const link=st&&!st.error?st:null;
    if(aal.currentLevel!=="aal2"||(link&&!link.linked)){setBank({accounts:[],pots:[],txns:[],potHist:[],link});setBankPrefs(null);setFlex(null);return;}
    const since=new Date(Date.now()-130*DAY_MS).toISOString();
    const asked=Date.now();
    const prefsRead=db.getBankPrefs(user.id);   // (shown when it comes; the rest doesn't wait for it)
    // Flex (v1.32.0): its balance and transactions; on its own, so nothing else waits on it or fails with it.
    const flexRead=Promise.all([
      supabase.from("bank_flex").select("balance,updated_at").eq("user_id",user.id).maybeSingle(),
      supabase.from("bank_flex_tx").select("tx_id,created,amount,merchant,description,scheme,notes,ftype:metadata->>flex_transaction_type")
        .eq("user_id",user.id).gte("created",new Date(Date.now()-200*DAY_MS).toISOString()).order("created",{ascending:true}),
    ]).then(([a,t])=>(a.error||t.error?undefined:a.data?{balance:a.data.balance,at:a.data.updated_at,txns:t.data||[]}:null)).catch(()=>undefined);
    const [acc,pots,txns,hist]=await Promise.all([
      supabase.from("bank_accounts").select("account_id,type,balance,total_balance,closed,updated_at,gap_offset,gap_base").eq("user_id",user.id),
      supabase.from("bank_pots").select("pot_id,account_id,name,balance,goal_amount,deleted,updated_at").eq("user_id",user.id),
      bankTxSince(user.id,since),
      // Pot balances from the start of last month (this month's card payments from pots, and the days before).
      bankPotHistSince(user.id,new Date(new Date().getFullYear(),new Date().getMonth()-1,1).toISOString()),
    ]);
    const bad=acc.error||pots.error||!txns||!hist;   // all or nothing: no ticks rather than wrong ones
    if(bad)setBank(b=>({...b,link:link||b.link}));
    else{
      const accounts=(acc.data||[]).filter(a=>!a.closed&&BANK_LABEL[a.type]).sort((a,b)=>(a.type==="uk_retail"?0:1)-(b.type==="uk_retail"?0:1));
      setBank(b=>({accounts,pots:(pots.data||[]).filter(p=>!p.deleted),txns,potHist:hist,link:link||b.link}));
    }
    const prefs=await prefsRead;
    if(prefs&&prefsChangedAt.current<asked&&!prefsPending.current){bankPrefsRef.current=prefs;setBankPrefs(prefs);}   // not over a change made meanwhile
    const fx=await flexRead;
    if(fx!==undefined)setFlex(fx);   // undefined = couldn't read: keep what's there
    // A read that failed (usually the phone waking before its signal is back): look again shortly.
    const failed=bad||!prefs;
    if(failed&&bankRetry.current.n<2&&!bankRetry.current.timer){
      bankRetry.current.n++;
      bankRetry.current.timer=setTimeout(()=>{bankRetry.current.timer=null;if(loadBankRef.current)loadBankRef.current({noSync:true});},20000);
    }
    if(!failed)bankRetry.current.n=0;
    if(bad)return;
    const accounts=(acc.data||[]).filter(a=>!a.closed&&BANK_LABEL[a.type]);
    const newest=Math.max(0,...accounts.map(a=>Date.parse(a.updated_at)||0));
    // Also when Monzo has taken money it hasn't listed yet: it may have listed it by now.
    const gap=accounts.some(a=>unlistedOf(a)>0);
    if(!opts.noSync&&link&&link.status==="ok"&&(Date.now()-newest>30*60000||gap)&&Date.now()-bankSyncAt.current>10*60000){
      bankSyncAt.current=Date.now();
      const r=await bankCall("sync");
      if(r&&r.status==="ok"&&loadBankRef.current)loadBankRef.current({noSync:true});
      else if(r&&r.status)setBank(b=>({...b,link:b.link?{...b.link,status:r.status}:b.link}));
    }
  },[user]);
  loadBankRef.current=loadBank;
  // Changing a link, the house pots or a fill: shown straight away, and saved against the latest
  // copy in the background. fn(prefs) returns just the parts that change. Nothing happens until
  // the saved copy has loaded, so a failed read can never be written over the real thing.
  const updateBankPrefs=(fn)=>{
    if(!user||!bankPrefsRef.current)return;
    const next={...bankPrefsRef.current,...fn(bankPrefsRef.current)};
    bankPrefsRef.current=next;
    prefsChangedAt.current=Date.now();
    setBankPrefs(next);
    const uid=user.id;
    prefsPending.current++;
    const run=prefsQueue.current.then(()=>db.patchBankPrefs(uid,fn)).catch(()=>{}).finally(()=>{prefsPending.current--;});
    prefsQueue.current=run;
    trackSave(run);
  };
  // Share (or take back) the Monzo summary for Hollie. Shown here straight away; if saving fails,
  // what's really saved is put back and it's tried again two minutes later.
  const sendSummary=(next,key,src)=>{
    const prev=bankSummaryRef.current||null;
    summarySent.current={key,src};
    bankSummaryRef.current=next;
    setBankSummary(next);
    trackSave(db.saveBankSummary(next).then(done=>{
      if(done)return;
      summarySent.current={retry:Date.now()+120000};
      if(bankSummaryRef.current===next){bankSummaryRef.current=prev;setBankSummary(prev);}
    }));
  };
  // Unlinking Monzo takes back what this login shared with Hollie, and forgets the bank details
  // on this phone at once so nothing is shared again before it reloads.
  const clearBankSummary=()=>{
    setBank({accounts:[],pots:[],txns:[],potHist:[],link:{linked:false}});
    bankPrefsRef.current=null;setBankPrefs(null);setFlex(null);
    const cur=bankSummaryRef.current;
    if(!user||!cur||(cur.by&&cur.by!==user.id))return;
    sendSummary(null,"cleared",null);
  };
  React.useEffect(()=>{
    if(!user){setMfa({checked:false,level:null,hasFactor:false,factorId:null,need:false,skipped:false});setBank({accounts:[],pots:[],txns:[],potHist:[],link:null});setBankPrefs(null);setFlex(null);setLinkSheet(null);return;}
    checkMfa();
  },[user,checkMfa]);
  React.useEffect(()=>{
    if(user&&mfa.checked&&!mfa.need&&loadBankRef.current)loadBankRef.current();
  },[user,mfa.checked,mfa.need,mfa.level,mfa.hasFactor]);
  // -- What's new: once the app is showing, anything new since this phone last opened it --------
  const [news,setNews]=useState(null);          // the notes being shown
  const newsChecked=useRef(false);
  const markNewsSeen=()=>{try{localStorage.setItem(SK.seenVersion,APP_VERSION);}catch(e){}};
  const closeNews=()=>{setNews(null);markNewsSeen();};
  useEffect(()=>{
    if(newsChecked.current||!user||!mfa.checked||mfa.need||dataLoading)return;
    newsChecked.current=true;
    let seen="";try{seen=localStorage.getItem(SK.seenVersion)||"";}catch(e){}
    if(seen===APP_VERSION)return;
    if(!seen&&!bootSignedIn.current){markNewsSeen();return;}   // a new install: nothing has changed for them
    const notes=newsFor(WHATS_NEW.filter(n=>verCmp(n.v,seen||NEWS_FROM)>0&&verCmp(n.v,APP_VERSION)<=0),isOwner);
    if(!notes.length){markNewsSeen();return;}
    setNews(notes);
  },[user,mfa.checked,mfa.need,dataLoading,isOwner]);
  // Back from Monzo's sign-in (?bank=…): tidy the address, then act on it once signed in.
  React.useEffect(()=>{
    if(!bankReturn)return;
    try{const u=new URL(window.location.href);u.searchParams.delete("bank");window.history.replaceState(null,"",u.pathname+u.search+u.hash);}catch(e){}
  },[]);
  React.useEffect(()=>{
    if(!bankReturn||!user||!mfa.checked||mfa.need)return;
    setLinkSheet(bankReturn==="approve"?{phase:"wait"}:{phase:"error",msg:BANK_RETURN[bankReturn]||BANK_RETURN.error});
    setBankReturn(null);
  },[bankReturn,user,mfa.checked,mfa.need]);
  // Back from Spotify's sign-in (?spotify=…): tidy the address; on Glyn's phone, open the Spotify page with the result.
  React.useEffect(()=>{
    if(!spotifyReturn)return;
    try{const u=new URL(window.location.href);u.searchParams.delete("spotify");window.history.replaceState(null,"",u.pathname+u.search+u.hash);}catch(e){}
  },[]);
  React.useEffect(()=>{
    if(!spotifyReturn||!user||!roleKnown||!mfa.checked||mfa.need)return;
    if(isOwner){setSpotifyNote(spotifyReturn);setTab("Spotify");window.scrollTo(0,0);}
    setSpotifyReturn(null);
  },[spotifyReturn,user,roleKnown,isOwner,mfa.checked,mfa.need]);
  // Back from Smartcar Connect (?car=…): tidy the address, then open the Car page with the result.
  React.useEffect(()=>{
    if(!carReturn)return;
    try{const u=new URL(window.location.href);u.searchParams.delete("car");window.history.replaceState(null,"",u.pathname+u.search+u.hash);}catch(e){}
  },[]);
  React.useEffect(()=>{
    if(!carReturn||!user||!roleKnown||!mfa.checked||mfa.need)return;
    setCarNote(carReturn);setTab("Car");window.scrollTo(0,0);
    setCarReturn(null);
  },[carReturn,user,roleKnown,mfa.checked,mfa.need]);
  // Monzo's sign-in is open in another tab: watch for it to come back (the sign-in time on the
  // server changes), then wait for the approval.
  const linkSigningIn=!!(linkSheet&&linkSheet.phase==="signin");
  React.useEffect(()=>{
    if(!linkSigningIn||!user)return;
    let stop=false,running=false,timer=null,first=null,tries=0;
    const tick=async()=>{
      if(stop||running)return;
      running=true;clearTimeout(timer);
      let st;
      try{st=await bankCall("status");}finally{running=false;}
      if(stop)return;
      tries++;
      if(st&&!st.error){
        if(first===null)first=st.authorisedAt||"";
        else if((st.authorisedAt||"")!==first&&st.linked&&(st.status==="approve"||st.status==="ok")){setLinkSheet({phase:"wait"});return;}
      }
      if(tries>=300){setLinkSheet({phase:"error",msg:"The Monzo sign-in didn't finish. Tap Link Monzo in Diag → Bank & two-step to try again."});return;}
      timer=setTimeout(tick,4000);
    };
    tick();
    const onVis=()=>{if(!document.hidden)tick();};
    document.addEventListener("visibilitychange",onVis);
    return()=>{stop=true;clearTimeout(timer);document.removeEventListener("visibilitychange",onVis);};
  },[linkSigningIn,user]);
  // While the linking sheet waits: ask every few seconds (and straight away on coming back to
  // the app) until Monzo says it's approved and the first fetch is done.
  const linkWaiting=!!(linkSheet&&linkSheet.phase==="wait");
  const mfaAal2=mfa.level==="aal2";
  React.useEffect(()=>{
    if(!linkWaiting||!user||!mfaAal2)return;
    let stop=false,running=false,tries=0,timer=null;
    const tick=async()=>{
      if(stop||running)return;
      running=true;clearTimeout(timer);
      let r;
      try{r=await bankCall("sync");}finally{running=false;}
      if(stop)return;
      tries++;
      if(r.status==="ok"){haptic("success");setLinkSheet({phase:"done",result:r});if(loadBankRef.current)loadBankRef.current({noSync:true});return;}
      if(r.status==="reauth"||r.linked===false){setLinkSheet({phase:"error",msg:"The Monzo link didn't complete. Tap Link Monzo in Diag → Bank & two-step to try again."});return;}
      if(r.error&&r.error!=="network"){setLinkSheet({phase:"error",msg:bankErrText(r.error)});return;}
      if(tries>=150){setLinkSheet({phase:"error",msg:"Still waiting for approval. Approve Vaulted in the Monzo app, then tap \"I've approved it\" in Diag → Bank & two-step."});return;}
      if(r.status==="busy")setLinkSheet(s=>s&&s.phase==="wait"&&!s.busy?{...s,busy:true}:s);
      timer=setTimeout(tick,4000);
    };
    tick();
    const onVis=()=>{if(!document.hidden)tick();};
    document.addEventListener("visibilitychange",onVis);
    return()=>{stop=true;clearTimeout(timer);document.removeEventListener("visibilitychange",onVis);};
  },[linkWaiting,user,mfaAal2]);

  // Partner (Hollie) restricted view: keep her on allowed tabs only
  React.useEffect(() => {
    if (!isOwner) {
      if (!PARTNER_TABS.includes(tab)) setTab("Home");
    }
  }, [isOwner, tab]);

  // The phone's back button goes up a level: from any page back to Home (one history entry while
  // away from Home), and from Home it leaves the app as before. Ask Vaulted adds its own entry, so
  // back closes the chat first.
  const [chatOpen,setChatOpen]=useState(false);
  const chatDepth=useRef(0),skipPop=useRef(false);
  // Home alerts hidden with their ✕ (on this phone).
  const [shortSeen,setShortSeen]=useState(()=>load(SK.shortSeen,null));
  const [policySeen,setPolicySeen]=useState(()=>{const v=load(SK.policySeen,[]);return Array.isArray(v)?v:[];});
  const navDepth=useRef(0);
  React.useEffect(()=>{
    if(tab!=="Home"&&navDepth.current===0){
      try{window.history.pushState({vaulted:"page"},"");navDepth.current=1;}catch(e){}
    }else if(tab==="Home"&&navDepth.current===1){
      navDepth.current=0;
      try{window.history.back();}catch(e){}   // back to Home with a button: drop the entry added above
    }
  },[tab]);
  React.useEffect(()=>{
    const onPop=()=>{
      if(skipPop.current){skipPop.current=false;return;}   // the chat closed with its ✕: its entry dropped
      if(chatDepth.current===1){chatDepth.current=0;setChatOpen(false);return;}
      if(navDepth.current!==1)return;
      navDepth.current=0;
      setTab("Home");
      window.scrollTo(0,0);
    };
    window.addEventListener("popstate",onPop);
    return()=>window.removeEventListener("popstate",onPop);
  },[]);
  // Home's Energy tile: this month's electricity and gas so far, and the rates.
  const homeEnergy=useHomeEnergy(user,isOwner?policyList:null);
  // Home's Spotify tile (Glyn only): read again on pull to refresh and each time Home comes back.
  const spotifyHome=useSpotifyHome(user,isOwner&&roleKnown,policyTick*2+(tab==="Home"?1:0));
  const [spotifyNoticeSeen,setSpotifyNoticeSeen]=useState(()=>load(SK.spotifyNotice,null));
  // Home's Car tile and alerts (both of you): read again on pull to refresh and each time Home comes back.
  const carHome=useCarHome(user,policyTick*2+(tab==="Home"?1:0));
  const [carSeen,setCarSeen]=useState(()=>{const v=load(SK.carSeen,[]);return Array.isArray(v)?v:[];});

  // Auto-scroll the page while dragging a bill near the top/bottom edge
  React.useEffect(() => {
    let raf = null, y = 0, running = false;
    const tick = () => {
      if (dragBill.current == null) { running = false; raf = null; return; }
      const h = window.innerHeight, edge = 90;
      if (y < edge) window.scrollBy(0, -Math.ceil((edge - y) / 5));
      else if (y > h - edge) window.scrollBy(0, Math.ceil((y - (h - edge)) / 5));
      raf = requestAnimationFrame(tick);
    };
    const onDragOver = (e) => {
      if (dragBill.current == null) return;
      e.preventDefault();
      y = e.clientY;
      if (!running) { running = true; raf = requestAnimationFrame(tick); }
    };
    const stop = () => { running = false; if (raf) cancelAnimationFrame(raf); raf = null; };
    document.addEventListener("dragover", onDragOver);
    document.addEventListener("dragend", stop);
    document.addEventListener("drop", stop);
    return () => {
      document.removeEventListener("dragover", onDragOver);
      document.removeEventListener("dragend", stop);
      document.removeEventListener("drop", stop);
      if (raf) cancelAnimationFrame(raf);
    };
  }, []);

  // Shared categories, shared tags and the Move plan all live in shared_settings.
  const applySharedSettings = (ss) => {
    if (ss.cats || ss.bill_cats) { setCats(ss.cats || []); setBillCats(ss.bill_cats || {}); }
    if (ss.bill_tags) setBillTags(ss.bill_tags);
    if ("move_plan" in ss) { setMoveMissing(false); setMovePlan(ss.move_plan || {}); }
    else setMoveMissing(true);
    if ("bank_summary" in ss) setBankSummary(ss.bank_summary || null);
    if ("paydays" in ss) { PAYDAY_SET = ss.paydays || {}; setPaydays(PAYDAY_SET); setNowTick(Date.now()); }
  };

  // One loader for the first load and every refresh, fetching everything at once.
  // Timesheet hours: accReady turns on once the saved hours have loaded on this phone, and
  // timesheets only import after that. accWrites counts this phone's saves, so a load that
  // started before one can't put older hours back on screen.
  const [accReady, setAccReady] = useState(false);
  const accReadyRef = useRef(false);
  const accWrites = useRef(0);

  // The first load shows the loading screen; refreshes (pull down, or coming back
  // to the app) update in place without it.
  const loadAllData = async ({ silent = false } = {}) => {
    if (!user) return;
    if (!silent) setDataLoading(true);
    try {
      const accSeq = accWrites.current;
      const [payslips, sBills, gBills, lLogs, lSettings, mTs, discs, scens, appSettings, role, ss, st, gf, sc, accData] = await Promise.all([
        db.getPayslips(user.id), db.getSharedBills(), db.getGlynBills(user.id),
        db.getLeaveLogs(user.id), db.getLeaveSettings(user.id), db.getMonthlyTs(user.id),
        db.getDiscrepancies(user.id), db.getScenarios(user.id), db.getAppSettings(user.id),
        db.getRole(user.id),
        db.getSharedSettings().catch(() => undefined),   // undefined = fetch failed
        db.getSettlements(), db.getGifts(), db.getScheduledBills(),
        db.getAccumulator(user.id),
      ]);
      // A null from any fetch means it failed: keep what's on screen, never blank it.
      if (role) { setIsOwner(role === "owner"); setRoleKnown(true); }
      if (payslips) setHistory(sortH(payslips));
      if (sBills) { setSharedBills(sBills.map(mapSharedBillRow)); sharedOk.current = true; }
      if (gBills) { setGlynBills(gBills.map(mapGlynBillRow)); personalOk.current = true; }
      if (lLogs) setLeaveLogs(lLogs);
      if (lSettings) setLeaveSettings(lSettings);
      if (mTs) setMonthlyTs(mTs);
      if (discs) setDiscrepancies(discs);
      if (scens) setScenarios(scens);
      if (appSettings) {
        if (appSettings.calc_inputs) {
          const rolled = applyPeriodRollover(appSettings.calc_inputs);
          setCi(rolled);
          // New pay period detected: persist the reset so it sticks across reloads.
          if (rolled !== appSettings.calc_inputs) db.saveAppSettings(user.id, { calc_inputs: rolled });
        }
        setTierOverride(parseTierOverride(appSettings.tier_override));
        if (Array.isArray(appSettings.cards)) setCards(appSettings.cards);
        if (appSettings.notes) setNotes(appSettings.notes);
        if (appSettings.dismissed_discrepancies) setDismissedDiscs(appSettings.dismissed_discrepancies);
        const cd = appSettings.cats_data || {};
        if (cd.cats) setCats(cd.cats);
        if (cd.billCats) setBillCats(cd.billCats);
        if (cd.glynCats) setGlynCats(cd.glynCats);
        if (cd.glynBillCats) setGlynBillCats(cd.glynBillCats);
        if (cd.billTags) setBillTags(cd.billTags);
        if (cd.glynBillTags) setGlynBillTags(cd.glynBillTags);
      }
      if (ss) applySharedSettings(ss);
      else if (ss === null) { setMoveMissing(false); setMovePlan(p => p || {}); }   // no row yet
      if (st) setSettlements(st);
      if (gf) setGifts(gf);
      if (sc) setScheduledBills(sc);

      // Timesheet hours: start afresh in a new pay period, otherwise keep only this
      // period's days and feed their hours to the Pay Calc. Not if this phone saved hours
      // while this was loading: what's on screen is newer than what was read.
      if (accData !== undefined) {
        if (accData && accData.data && accWrites.current === accSeq) {
          if (shouldResetTimesheet(accData.lastUpload)) {
            const empty = {otHrs:0,weekendOtHrs:0,weeks:[],days:[],lastUpload:null};
            accumulatedRef.current = empty;
            setAccumulated(empty);
            setTsLastUpload(null);
            db.saveAccumulator(user.id, empty, null);
            setCMany({ otHrs:0, weekendOtHrs:0, holidayHrs:0, stdHrs:getCurrentMonthHours() });
          } else {
            const t = currentPeriodTotals(accData.data.days);
            const cleaned = { ...accData.data, days: t.days, otHrs: t.otHrs, weekendOtHrs: t.weekendOtHrs };
            accumulatedRef.current = cleaned;
            setAccumulated(cleaned);
            setTsLastUpload(accData.lastUpload);
            setCMany({ otHrs: t.otHrs, weekendOtHrs: t.weekendOtHrs, holidayHrs: t.holidayHrs });
            // Persist the cleaned accumulator so a previous period's days don't linger.
            if (t.days.length !== (accData.data.days || []).length) db.saveAccumulator(user.id, cleaned, accData.lastUpload);
          }
        }
        // Read (or nothing saved yet): timesheets can import now.
        accReadyRef.current = true;
        setAccReady(true);
      }

      if (silent && loadBankRef.current) loadBankRef.current();
      if (!silent) await requestAndSaveNotifPerm();
    } catch(e) { console.error("Data load error:", e); }
    if (!silent) setDataLoading(false);
  };
  const loadRef = useRef(null);
  loadRef.current = loadAllData;
  // Quiet refresh, always using the latest state.
  const refreshAll = useCallback(() => { setPolicyTick(t => t + 1); return loadRef.current ? loadRef.current({ silent: true }) : Promise.resolve(); }, []);

  // Full load when someone signs in. No timesheet imports until their saved hours are in.
  React.useEffect(() => {
    accReadyRef.current = false;
    setAccReady(false);
    if (!user) return;
    loadRef.current({ silent: false });
  }, [user]);

  // Coming back to the app after a couple of minutes: refresh quietly so anything
  // changed on the other phone shows, without the loading screen.
  React.useEffect(() => {
    let hiddenAt = 0;
    const onVis = () => {
      if (document.hidden) { hiddenAt = Date.now(); return; }
      if (hiddenAt && Date.now() - hiddenAt > 2 * 60 * 1000) refreshAll();
      hiddenAt = 0;
    };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, [refreshAll]);
  // The connection coming back (after the phone had none): catch up quietly.
  React.useEffect(() => {
    let timer = null;
    const onOnline = () => { clearTimeout(timer); timer = setTimeout(refreshAll, 2000); };
    window.addEventListener("online", onOnline);
    return () => { clearTimeout(timer); window.removeEventListener("online", onOnline); };
  }, [refreshAll]);

  // Real-time subscriptions (Supabase v2 syntax)
  React.useEffect(() => {
    if (!user) return;
    const channel = supabase.channel("vaulted-sync")
      .on("postgres_changes", { event: "*", schema: "public", table: "payslips" }, () =>
        db.getPayslips(user.id).then(p => p && setHistory(sortH(p)))
      )
      .on("postgres_changes", { event: "*", schema: "public", table: "shared_bills" }, () =>
        db.getSharedBills().then(b => b && setSharedBills(b.map(mapSharedBillRow)))
      )
      .on("postgres_changes", { event: "*", schema: "public", table: "glyn_bills", filter: "user_id=eq."+user.id }, () =>
        db.getGlynBills(user.id).then(b => b && setGlynBills(b.map(mapGlynBillRow)))
      )
      .on("postgres_changes", { event: "*", schema: "public", table: "leave_logs" }, () =>
        db.getLeaveLogs(user.id).then(l => l && setLeaveLogs(l))
      )
      .on("postgres_changes", { event: "*", schema: "public", table: "timesheet_accumulator", filter: "user_id=eq."+user.id }, () => {
        db.getAccumulator(user.id).then(acc => {
          if (acc && acc.data) {
            const t = currentPeriodTotals(acc.data.days);
            setAccumulated({ ...acc.data, days: t.days, otHrs: t.otHrs, weekendOtHrs: t.weekendOtHrs });
            setTsLastUpload(acc.lastUpload);
            setCMany({ otHrs: t.otHrs, weekendOtHrs: t.weekendOtHrs, holidayHrs: t.holidayHrs });
          }
        });
      })
      .on("postgres_changes", { event: "*", schema: "public", table: "shared_settings" }, () =>
        db.getSharedSettings().then(ss => { if (ss) applySharedSettings(ss); }).catch(() => {})
      )
      .on("postgres_changes", { event: "*", schema: "public", table: "settlements" }, () =>
        db.getSettlements().then(st => st && setSettlements(st))
      )
      .on("postgres_changes", { event: "*", schema: "public", table: "gifts" }, () =>
        db.getGifts().then(gf => gf && setGifts(gf))
      )
      .on("postgres_changes", { event: "*", schema: "public", table: "scheduled_bills" }, () =>
        db.getScheduledBills().then(sc => sc && setScheduledBills(sc))
      )
      .on("postgres_changes", { event: "*", schema: "public", table: "leave_settings", filter: "user_id=eq."+user.id }, () =>
        db.getLeaveSettings(user.id).then(ls => { if (ls) setLeaveSettings(ls); })
      )
      .on("postgres_changes", { event: "*", schema: "public", table: "monthly_timesheets", filter: "user_id=eq."+user.id }, () =>
        db.getMonthlyTs(user.id).then(m => m && setMonthlyTs(m))
      )
      .on("postgres_changes", { event: "*", schema: "public", table: "discrepancies", filter: "user_id=eq."+user.id }, () =>
        db.getDiscrepancies(user.id).then(d => d && setDiscrepancies(d))
      )
      .on("postgres_changes", { event: "*", schema: "public", table: "app_settings", filter: "user_id=eq."+user.id }, () => {
        if (Date.now() - lastAppSettingsWrite < 4000) return; // ignore our own recent writes (don't clobber live edits)
        db.getAppSettings(user.id).then(as => {
          if (!as) return;
          if (as.calc_inputs) setCi(applyPeriodRollover(as.calc_inputs));
          setTierOverride(parseTierOverride(as.tier_override));
          if (Array.isArray(as.cards)) setCards(as.cards);
          if (as.notes) setNotes(as.notes);
          if (as.dismissed_discrepancies) setDismissedDiscs(as.dismissed_discrepancies);
          if (as.cats_data) {
            if (as.cats_data.glynCats) setGlynCats(as.cats_data.glynCats);
            if (as.cats_data.glynBillCats) setGlynBillCats(as.cats_data.glynBillCats);
          }
        });
      })
      .subscribe();
    return () => supabase.removeChannel(channel);
  }, [user]);

  const fetchPartnerBills = async () => {
    if (!isOwner || !user) return undefined;
    try {
      const all = await db.getAllPersonalBills();
      return all.filter(b => b.user_id !== user.id).map(b => ({ user_id: b.user_id, id: b.bill_id, name: b.name, total: parseFloat(b.total), amounts: b.amounts || undefined, history: Array.isArray(b.history) ? b.history : undefined }));
    } catch (e) { return undefined; }
  };
  const buildBackupData = async () => {
    const base = {
      history, sharedBills, glynBills,
      cats, billCats, glynCats, glynBillCats,
      calcInputs: ci, notes,
      leaveLogs, leaveSettings,
      monthlyTs, discrepancies, scenarios,
      accumulated, tierOverride,
      settlements, gifts, scheduledBills,
      billTags, glynBillTags, movePlan,
      exportedAt: new Date().toISOString(),
      version: APP_VERSION,
    };
    const partner = await fetchPartnerBills();
    if (partner && partner.length) base.partnerPersonalBills = partner;
    return base;
  };
  const restorePartnerBills = async (partnerBills) => {
    if (!isOwner || !user || !Array.isArray(partnerBills)) return;
    try {
      const current = (await db.getAllPersonalBills()).filter(b => b.user_id !== user.id);
      const keep = new Set(partnerBills.map(b => b.user_id + ":" + b.id));
      for (const b of partnerBills) {
        if (b.user_id && b.user_id !== user.id) await db.upsertGlynBill(b.user_id, { id: b.id, name: b.name, total: b.total, amounts: b.amounts || undefined, history: Array.isArray(b.history) ? b.history : undefined });
      }
      for (const b of current) {
        if (!keep.has(b.user_id + ":" + b.bill_id)) await db.deleteGlynBill(b.user_id, b.bill_id);
      }
    } catch (e) { console.error("Partner bills restore failed:", e); }
  };
  const restoreSettlements = async (arr) => {
    if (!user || !Array.isArray(arr)) return;
    try {
      const current = await db.getSettlements();
      const keep = new Set(arr.map(s => s.id));
      for (const s of arr) await db.upsertSettlement(s);
      for (const s of current) if (!keep.has(s.id)) await db.deleteSettlement(s.id);
      setSettlements(await db.getSettlements());
    } catch (e) { console.error("Settlements restore failed:", e); }
  };
  const restoreGifts = async (arr) => {
    if (!user || !Array.isArray(arr)) return;
    try {
      const current = await db.getGifts();
      const keep = new Set(arr.map(g => g.id));
      for (const g of arr) await db.upsertGift(g);
      for (const g of current) if (!keep.has(g.id)) await db.deleteGift(g.id);
      setGifts(await db.getGifts());
    } catch (e) { console.error("Gifts restore failed:", e); }
  };
  const restoreLeaveLogs = async (arr) => {
    if (!user || !Array.isArray(arr)) return;
    try {
      const incoming = arr.filter(l => l && l.id && l.date);
      const keep = new Set(incoming.map(l => l.id));
      setLeaveLogs([...incoming].sort((a,b) => new Date(b.date) - new Date(a.date)));
      await db.upsertLeaveLogs(user.id, incoming);
      for (const l of leaveLogs) if (!keep.has(l.id)) await db.deleteLeaveLog(l.id);
    } catch (e) { console.error("Leave restore failed:", e); }
  };
  const restoreScenarios = async (arr) => {
    if (!user || !Array.isArray(arr)) return;
    try {
      const keep = new Set(arr.map(x => x.name));
      for (const x of arr) await db.upsertScenario(user.id, x);
      for (const x of scenarios) if (!keep.has(x.name)) await db.deleteScenario(x.id);
      setScenarios(arr);
    } catch (e) { console.error("Scenarios restore failed:", e); }
  };
  const restoreScheduledBills = async (arr) => {
    if (!user || !Array.isArray(arr)) return;
    try {
      const current = await db.getScheduledBills();
      const keep = new Set(arr.map(b => b.id));
      for (const b of arr) await db.upsertScheduledBill(b);
      for (const b of current) if (!keep.has(b.id)) await db.deleteScheduledBill(b.id);
      setScheduledBills(await db.getScheduledBills());
    } catch (e) { console.error("Scheduled bills restore failed:", e); }
  };

  const handleSignOut = async () => {
    // Take a final backup before signing out
    if (user) {
      try {
        const backupData = await buildBackupData();
        await db.createBackup(user.id, backupData, "signout").catch(()=>{});
      } catch(e) {}
    }
    await supabase.auth.signOut();
    setUser(null); setHistory([]);
  };

  // Surface Supabase errors on-screen (Diagnostics tab + sync dot)
  useEffect(() => {
    const onErr = (e) => setDbError(e);
    dbErrorListeners.add(onErr);
    return () => dbErrorListeners.delete(onErr);
  }, []);

  // -- Annual Leave ---------------------------------------------------------
  const [leaveSettings, setLeaveSettings] = useState({ baseEntitlement: 29, serviceDays: 4, startYear: 2022 });
  const [leaveLogs, setLeaveLogs] = useState([]);
  const [leaveForm, setLeaveForm] = useState({ date: "", hours: "8.25", label: "" });
  const [leaveEditSettings, setLeaveEditSettings] = useState(false);
  const [leaveDraftSettings, setLeaveDraftSettings] = useState(null);

  const saveLeaveLog = () => {
    if (!leaveForm.date || !leaveForm.hours) return;
    haptic("success");
    const entry = { id: genUUID(), date: leaveForm.date, hours: parseFloat(leaveForm.hours), label: leaveForm.label.trim() };
    // Optimistic update -- UI first, then DB
    setLeaveLogs(prev => [...prev, entry].sort((a,b) => new Date(b.date) - new Date(a.date)));
    setLeaveForm({ date: "", hours: "8.25", label: "" });
    if (user) trackSave(db.upsertLeaveLog(user.id, entry)).catch(e => {
      console.error("Leave save failed:", e);
      setLeaveLogs(prev => prev.filter(l => l.id !== entry.id));
    });
  };

  const deleteLeaveLog = (id) => {
    haptic("medium");
    // Optimistic -- remove from UI first
    const removed = leaveLogs.find(l => l.id === id);
    setLeaveLogs(prev => prev.filter(l => l.id !== id));
    if (user) trackSave(db.deleteLeaveLog(id)).catch(e => {
      console.error("Leave delete failed:", e);
      if (removed) setLeaveLogs(prev => [...prev, removed].sort((a,b) => new Date(b.date) - new Date(a.date)));
    });
  };

  const saveLeaveSettings = async () => {
    haptic("success");
    setLeaveSettings(leaveDraftSettings);
    if (user) await trackSave(() => db.saveLeaveSettings(user.id, leaveDraftSettings));
    setLeaveEditSettings(false);
  };

  // -- Notifications --------------------------------------------------------
  const [notifPerm, setNotifPerm] = useState(() => load(SK.notifPerm, null));

  const requestAndSaveNotifPerm = async () => {
    const result = await requestNotifPermission();
    setNotifPerm(result);
    save(SK.notifPerm, result);
    return result;
  };

  // -- Timesheet auto-import polling ----------------------------------------
  const [tsSecret, setTsSecret] = useState(() => load(SK.tsSecret, ""));
  const [tsLastEmail, setTsLastEmail] = useState(() => load(SK.tsLastEmail, ""));
  const [tsAutoMsg, setTsAutoMsg] = useState(null); // { text, ok } -- brief status toast

  // Apply timesheet days (auto-import, or a manual upload with emailId null). savedAcc is the
  // copy saved online, read just before, so days saved but not on screen are never dropped.
  const applyTimesheetDays = async (days, emailId, meta = null, savedAcc = null) => {
    const STD = 8.25;
    const today = new Date();
    const enrichedDays = days.map(d => {
      const norm = normaliseHoliday(d.holiday);
      const { isHoliday, isHalf, isPartialHol, holHrs: partialHolHrs } = norm;
      const isWeekend = d.day.toLowerCase().startsWith("sat") || d.day.toLowerCase().startsWith("sun");
      const hrs = isHoliday ? 0 : parseHM(d.hours);
      const holHrs = isPartialHol ? partialHolHrs : 0;
      const effectiveHrs = hrs + holHrs;
      const otHrs = (isHoliday || isWeekend) ? 0 : Math.max(0, Math.round((effectiveHrs - STD) * 100) / 100);
      const wkOtHrs = (!isHoliday && isWeekend) ? hrs : 0;
      return { ...d, hrs, holHrs, otHrs, wkOtHrs, isHoliday, isHalf, isPartialHol };
    });

    // Auto-log holidays to leave. Local dates (so summer days aren't a day early),
    // and only days not already logged are saved (no duplicate rows).
    const holidayDays = enrichedDays.filter(d => d.isHoliday || d.isPartialHol);
    if (holidayDays.length > 0) {
      const newEntries = holidayDays.map(d => {
        const dt = dayDateOf(d.date, today);
        if (!dt) return null;
        const hours = d.isPartialHol ? d.holHrs : (d.isHalf ? STD_DAY_HRS / 2 : STD_DAY_HRS);
        return { id: genUUID(), date: localISO(dt), hours, label: "Annual Leave (auto)" };
      }).filter(Boolean);
      setLeaveLogs(prev => {
        const have = new Set(prev.map(l => l.date));
        const fresh = newEntries.filter((e, i, arr) => !have.has(e.date) && arr.findIndex(x => x.date === e.date) === i);
        if (user && fresh.length) trackSave(db.upsertLeaveLogs(user.id, fresh));
        return [...prev, ...fresh].sort((a, b) => new Date(b.date) - new Date(a.date));
      });
    }

    // Only this pay period's days (29th -> 28th) go into the accumulator - the same
    // rule the Pay Calc uses, so overtime on the 29th-31st is never dropped.
    const currentDays = enrichedDays.filter(d => inCurrentPeriod(d, today));

    // Merge into the saved hours: the new days first so they win (the latest email's figures),
    // then what's on screen, then the copy saved online (this period's days). So an import can
    // never drop saved days that aren't on screen yet (9 Nov 2026: a timesheet imported as the
    // app opened saved 2-8 Nov over 29 Oct-1 Nov).
    const prev = accumulatedRef.current || {};
    const savedDays = (savedAcc && savedAcc.days) || [];
    const weeklyBefore = [...savedDays, ...(prev.days || [])];   // for the monthly cross-check
    const seen = new Set();
    const merged = sortTsDays([...currentDays, ...(prev.days || []), ...savedDays.filter(d => inCurrentPeriod(d, today))]
      .filter(d => {
        const key = d.date + "_" + d.day;
        if (seen.has(key)) return false;
        seen.add(key); return true;
      }), today);

    // Safety check: never reduce days count from a merge (this should only grow or stay equal)
    const prevDayCount = (prev.days || []).length;
    if (merged.length < prevDayCount && currentDays.length > 0) {
      console.warn(`Refusing to reduce days from ${prevDayCount} to ${merged.length}. Keeping previous data.`);
    } else {
      const totalOtHrs  = Math.round(merged.reduce((s, d) => s + (d.otHrs  || 0), 0) * 100) / 100;
      const totalWkndHrs= Math.round(merged.reduce((s, d) => s + (d.wkOtHrs|| 0), 0) * 100) / 100;
      const now = new Date().toISOString();
      const newAcc = { otHrs: totalOtHrs, weekendOtHrs: totalWkndHrs, weeks: [...(prev.weeks||[]), { uploadedAt: now }], days: merged, lastUpload: now };
      accumulatedRef.current = newAcc;   // a second email in the same go builds on this one
      accWrites.current++;
      setAccumulated(newAcc);
      // Update Pay Calc, counting only the current pay period's days.
      const pt = currentPeriodTotals(merged);
      setCMany({ otHrs: pt.otHrs, weekendOtHrs: pt.weekendOtHrs, holidayHrs: pt.holidayHrs });
      // Not saved (no signal, say): stop here, so the queue keeps the email and it's tried again.
      if (user && !(await db.saveAccumulator(user.id, newAcc, now).catch(() => false))) return false;
    }

    if (currentDays.length > 0) {
      const now = new Date().toISOString();
      setTsLastUpload(now);
    }
    if (emailId) {
      setTsLastEmail(emailId);
      save(SK.tsLastEmail, emailId);
    }

    // If monthly timesheet, save to history and run discrepancy check
    if (meta && meta.isMonthly) {
      const STD = 8.25;
      let stdHrs = 0, otHrs = 0, wkndHrs = 0, holHrs = 0;
      enrichedDays.forEach(d => {
        if (d.isHoliday) { holHrs += d.isHalf ? STD_DAY_HRS / 2 : STD_DAY_HRS; return; }
        if (d.isPartialHol) holHrs += d.holHrs || 0;
        const hrs = d.hrs;
        const isWknd = d.day.toLowerCase().startsWith("sat") || d.day.toLowerCase().startsWith("sun");
        if (isWknd) { wkndHrs += hrs; }
        else if (hrs <= STD) { stdHrs += hrs; }
        else { stdHrs += STD; otHrs += Math.round((hrs - STD) * 100) / 100; }
      });
      const entry = {
        emailId,
        period: meta.period,
        month: meta.payMonth,
        totalHrs: meta.totalHrs,
        stdHrs: Math.round(stdHrs * 100) / 100,
        otHrs:  Math.round(otHrs  * 100) / 100,
        wkndHrs:Math.round(wkndHrs* 100) / 100,
        holHrs: Math.round(holHrs * 100) / 100,
        days,
        savedAt: new Date().toISOString(),
      };
      saveMonthlyTs(entry);

      // Cross-check: does the monthly timesheet match the accumulated weekly timesheets?
      // Pass enrichedDays so isHoliday/hrs are already normalised, matching the accumulator format.
      // Weekly days from before this merge, so the monthly isn't compared with itself.
      checkMonthlyVsWeekly(enrichedDays, weeklyBefore, meta);
    }
    return true;
  };
  const applyTsRef = useRef(null);
  applyTsRef.current = applyTimesheetDays;



  // Timesheet queue. One drainer at a time, and each item is only removed from the
  // server once it has been applied (by its email id), so nothing is applied twice
  // or lost. Glyn's timesheets, so the owner's phone only.
  const queueBusy = useRef(false);
  const drainQueue = useCallback(async () => {
    const secret = loadText(SK.tsSecret);
    if (!secret || !user || queueBusy.current || !accReadyRef.current) return 0;   // saved hours first
    queueBusy.current = true;
    const headers = { "x-timesheet-token": secret };   // in a header, so it isn't in Vercel's logs
    let processed = 0;
    try {
      for (let i = 0; i < 20; i++) {
        const res = await fetch("/api/timesheet", { headers });
        if (!res.ok) break;
        const data = await res.json();
        if (data.status !== "pending" || !data.data) break;
        const { emailId, days } = data.data;
        if (!emailId || emailId !== loadText(SK.tsLastEmail)) {
          // Added to the copy saved online, read just before (not only to what's on screen).
          const saved = await db.getAccumulator(user.id);
          if (saved === undefined) break;   // couldn't read it: try again next time
          if (!(await applyTsRef.current(days || [], emailId || null, data.data.meta || null, saved ? saved.data : null))) break;
          processed++;
        }
        // What Claude's read of the email cost (once per email, however many times it's taken).
        if (data.data.usage && emailId) await db.logAiUsage(user.id, data.data.usage, "timesheet", "email:" + emailId).catch(() => {});
        const del = await fetch(`/api/timesheet?emailId=${encodeURIComponent(emailId || "")}`, { method: "DELETE", headers });
        if (!del.ok) break;
      }
    } catch (e) { /* offline or server hiccup: try again next time */ }
    finally { queueBusy.current = false; }
    if (processed > 0) {
      setTsAutoMsg({ text: `✅ ${processed} timesheet${processed !== 1 ? "s" : ""} imported`, ok: true });
      setTimeout(() => setTsAutoMsg(null), 4000);
      sendNotification("📋 Timesheet imported", "Your JLI timesheet has been automatically added to Vaulted.", "ts-auto");
    }
    return processed;
  }, [user]);

  // Check the queue once a minute while the app is open, and straight away on return
  // (once the saved hours have loaded).
  React.useEffect(() => {
    if (!tsSecret || !user || !isOwner || !accReady) return;
    let timer = null, stopped = false, running = false;
    const tick = async () => {
      if (running || stopped) return;
      running = true;
      clearTimeout(timer);
      try { if (!document.hidden) await drainQueue(); } finally { running = false; }
      if (!stopped) timer = setTimeout(tick, 60 * 1000);
    };
    const onVis = () => { if (!document.hidden) tick(); };
    tick();
    document.addEventListener("visibilitychange", onVis);
    return () => { stopped = true; clearTimeout(timer); document.removeEventListener("visibilitychange", onVis); };
  }, [tsSecret, user, isOwner, accReady, drainQueue]);

  // -- Monthly timesheet history + discrepancy checker ---------------------
  const [monthlyTs, setMonthlyTs] = useState([]);
  const [discrepancies, setDiscrepancies] = useState([]);
  const [dismissedDiscs, setDismissedDiscs] = useState([]); // months whose discrepancy alert is dismissed
  const [weeklyCheck, setWeeklyCheck] = useState(null); // monthly-vs-weekly comparison result

  const dismissDisc = (month) => {
    setDismissedDiscs(prev => {
      if (prev.includes(month)) return prev;
      const next = [...prev, month];
      if (user) db.saveAppSettings(user.id, { dismissed_discrepancies: next }).catch(()=>{});
      return next;
    });
  };
  const restoreDisc = (month) => {
    setDismissedDiscs(prev => {
      const next = prev.filter(m => m !== month);
      if (user) db.saveAppSettings(user.id, { dismissed_discrepancies: next }).catch(()=>{});
      return next;
    });
  };

  const saveMonthlyTs = async (entry) => {
    if (user) await trackSave(() => db.upsertMonthlyTs(user.id, entry));
    setMonthlyTs(prev => {
      return [...prev.filter(m => m.emailId !== entry.emailId && m.period !== entry.period), entry]
        .sort((a, b) => new Date(b.period.split(" to ")[0]) - new Date(a.period.split(" to ")[0]));
    });
    checkDiscrepancy(entry, history, [...monthlyTs, entry]);
  };

  // Hours for the pay period ending the 28th of `payMonth` ("Sep 2026"), from timesheet days, the
  // way payroll pays them: the month's contracted hours with holidays paid inside them, and any
  // weekday shortfall taken from weekday overtime first, then weekend overtime, then standard hours.
  // Days come from every saved monthly timesheet, as JLI's email periods don't line up with the 29th.
  const payrollHours = (allDays, payMonth) => {
    const [mo, yr] = payMonth.split(" ");
    const m = MONTHS.indexOf(mo) + 1, y = Number(yr);
    const start = new Date(y, m - 2, 29), end = new Date(y, m - 1, 28);
    const std = getRateFor(payMonth).stdDayHrs;
    const seen = new Set();
    let ot = 0, wknd = 0, hol = 0, short = 0;
    for (const d of allDays) {
      const [dd, mm] = String((d && d.date) || "").split("/").map(Number);
      if (!dd || !mm) continue;
      const dt = [y, y - 1].map(Y => new Date(Y, mm - 1, dd)).find(x => x >= start && x <= end);
      if (!dt || seen.has(+dt)) continue;
      seen.add(+dt);
      const n = normaliseHoliday(d.holiday);
      if (n.isHoliday) { hol += n.isHalf ? std / 2 : std; continue; }
      const hrs = parseHM(d.hours || "");
      if (/^(sat|sun)/i.test(d.day || "")) { wknd += hrs; continue; }
      const part = n.isPartialHol ? n.holHrs : 0;
      hol += part;
      ot += Math.max(0, hrs + part - std);
      short += Math.max(0, std - (hrs + part));
    }
    let rem = short;
    const otHrs = Math.max(0, ot - rem); rem = Math.max(0, rem - ot);
    const weekendOtHrs = Math.max(0, wknd - rem); rem = Math.max(0, rem - wknd);
    const stdHrs = Math.max(0, monthHoursFor(y, m) - hol - rem);
    const periodDays = Math.round((end - start) / 86400000) + 1;
    return { stdHrs, otHrs, weekendOtHrs, holidayHrs: hol, complete: seen.size >= periodDays };
  };

  const CHECK_VERSION = 3;   // checks saved before this are re-run once with the current model (3: allowance from payslip messages)
  const checkDiscrepancy = async (tsEntry, hist, allTs, opts = {}) => {
    if (!tsEntry || !tsEntry.month) return;
    const payslip = hist.find(h => h.month === tsEntry.month);
    if (!payslip) return; // payslip not yet uploaded -- will recheck when payslip arrives

    // The hourly allowance this payslip should pay: what the payslip before it said it would be.
    const [pmo, pyr] = tsEntry.month.split(" ");
    const prevDate = new Date(Number(pyr), MONTHS.indexOf(pmo) - 1, 1);
    const prevSlip = hist.find(h => h.month === MONTHS[prevDate.getMonth()] + " " + prevDate.getFullYear());
    const allowance = allowanceDue(payslip, prevSlip);
    // Use historical rates for retroactive accuracy
    const rateConfig = (typeof getRateFor === "function") ? getRateFor(tsEntry.month) : null;
    const days = [...(tsEntry.days || []), ...((allTs || []).filter(t => t !== tsEntry).flatMap(t => t.days || []))];
    const hrs = payrollHours(days, tsEntry.month);
    const expected = calcPay({
      ...hrs,
      bonus: payslip.bonus, // use actual bonus from payslip
      _allowanceOverride: allowance,
      _rateOverride: rateConfig ? { baseRate: rateConfig.baseRate, otRate: rateConfig.otRate, weekendOtRate: rateConfig.weekendOtRate } : undefined,
      _slThreshold: slThresholdFor(new Date(Number(pyr), MONTHS.indexOf(pmo), 28)),
    });

    const THRESH = 1.00; // £1 tolerance for rounding
    const items = [];
    const diff = (label, exp, act, unit="£") => {
      const d = Math.abs(exp - act);
      if (d > THRESH) items.push({ label, expected: exp, actual: act, diff: exp - act, unit });
    };

    diff("Gross Pay",   Math.round(expected.gross * 100)/100, payslip.gross);
    diff("Net Pay",     Math.round(expected.net   * 100)/100, payslip.net);
    diff("Income Tax",  Math.round(expected.tax   * 100)/100, payslip.tax);
    diff("NI",          Math.round(expected.ni    * 100)/100, payslip.ni);
    diff("NEST",        Math.round(expected.nest  * 100)/100, payslip.nest);
    diff("Student Loan",Math.round(expected.sl    * 100)/100, payslip.sl);

    const result = {
      month: tsEntry.month,
      period: tsEntry.period,
      status: items.length === 0 ? "ok" : "discrepancy",
      items,
      ts: { stdHrs: tsEntry.stdHrs, otHrs: tsEntry.otHrs, wkndHrs: tsEntry.wkndHrs, totalHrs: tsEntry.totalHrs },
      payslip: { gross: payslip.gross, net: payslip.net, tax: payslip.tax, ni: payslip.ni },
      expected: { gross: Math.round(expected.gross*100)/100, net: Math.round(expected.net*100)/100, v: CHECK_VERSION },
      checkedAt: new Date().toISOString(),
    };

    if (user) await trackSave(() => db.upsertDiscrepancy(user.id, result));
    setDiscrepancies(prev => {
      return [...prev.filter(d => d.month !== tsEntry.month), result]
        .sort((a, b) => new Date(b.checkedAt) - new Date(a.checkedAt));
    });

    if (items.length > 0 && !opts.quiet) {
      sendNotification(
        "⚠️ Pay discrepancy -- " + tsEntry.month,
        items.length + " item" + (items.length>1?"s":"") + " don't match your timesheet. Check Vaulted.",
        "discrepancy-" + tsEntry.month
      );
    }
  };

  // Cross-check monthly timesheet against accumulated weekly timesheets (day-by-day)
  const checkMonthlyVsWeekly = async (monthlyDays, weeklyDays, meta) => {
    if (!monthlyDays || monthlyDays.length === 0) return;
    if (!weeklyDays || weeklyDays.length === 0) {
      // No weekly data to compare against
      setWeeklyCheck({
        status: "no_weekly",
        period: meta?.period || "",
        month: meta?.payMonth || "",
        mismatches: [],
        checkedAt: new Date().toISOString(),
      });
      return;
    }

    const pHM = str => {
      const hMatch = (str||"").match(/(\d+)h/);
      const mMatch = (str||"").match(/(\d+)m/);
      return Math.round(((hMatch?parseInt(hMatch[1]):0) + (mMatch?parseInt(mMatch[1]):0)/60) * 100) / 100;
    };

    // Build a lookup of weekly days by date
    const weeklyByDate = {};
    weeklyDays.forEach(d => { weeklyByDate[d.date] = d; });

    const mismatches = [];
    let monthlyTotal = 0, weeklyTotal = 0;

    // Calculate the date threshold: ignore monthly days from the last 8 days
    // (weeklies arrive on Mondays for the previous week, so the current incomplete week
    // and any pending Monday email shouldn't be flagged as missing yet)
    const now = new Date();
    const cutoff = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 8);

    monthlyDays.forEach(md => {
      // Use already-enriched hrs/isHoliday if present, else parse from raw fields
      const mh = (md.hrs !== undefined) ? md.hrs : (md.isHoliday ? 0 : pHM(md.hours));
      monthlyTotal += mh;

      // Parse the day's date to see if it's recent enough to skip
      const [dd, mm] = (md.date || "").split("/").map(Number);
      let dayDate = null;
      if (dd && mm) {
        const yr = now.getFullYear();
        // Handle month-end rollover (Dec dates in Jan etc.)
        const guessedYear = (mm > now.getMonth() + 1) ? yr - 1 : yr;
        dayDate = new Date(guessedYear, mm - 1, dd);
      }
      const isRecent = dayDate && dayDate > cutoff;

      const wd = weeklyByDate[md.date];
      if (!wd) {
        // Day in monthly but missing from weekly - only flag if older than the recent window
        // Skip holidays from missing-weekly flagging (they auto-log to leave separately)
        if ((mh > 0 || md.isHoliday) && !isRecent && !md.isHoliday) {
          mismatches.push({ date: md.date, day: md.day, type: "missing_weekly", monthly: md.hours, weekly: "—" });
        }
        return;
      }
      const wh = (wd.hrs !== undefined) ? wd.hrs : (wd.isHoliday ? 0 : pHM(wd.hours));
      weeklyTotal += wh;
      // If either says it's a holiday, skip the comparison (both should match in JLI's data)
      if (md.isHoliday || wd.isHoliday) {
        return;
      }
      // Compare hours (allow 1 minute = 0.02h tolerance for rounding)
      if (Math.abs(mh - wh) > 0.02) {
        mismatches.push({ date: md.date, day: md.day, type: "hours_differ", monthly: md.hours, weekly: wd.hours });
      }
    });

    // Check for days in weekly but missing from monthly
    weeklyDays.forEach(wd => {
      if (!monthlyDays.find(md => md.date === wd.date)) {
        const wh = wd.isHoliday ? 0 : pHM(wd.hours);
        if (wh > 0 || wd.isHoliday) {
          mismatches.push({ date: wd.date, day: wd.day, type: "missing_monthly", monthly: "—", weekly: wd.hours });
        }
      }
    });

    // Sort mismatches by date
    mismatches.sort((a,b) => {
      const [ad,am] = (a.date||"").split("/").map(Number);
      const [bd,bm] = (b.date||"").split("/").map(Number);
      return am !== bm ? am - bm : ad - bd;
    });

    const result = {
      status: mismatches.length === 0 ? "match" : "mismatch",
      period: meta?.period || "",
      month: meta?.payMonth || "",
      mismatches,
      monthlyTotal: Math.round(monthlyTotal * 100) / 100,
      weeklyTotal: Math.round(weeklyTotal * 100) / 100,
      checkedAt: new Date().toISOString(),
    };
    setWeeklyCheck(result);

    if (mismatches.length > 0) {
      sendNotification(
        "Monthly vs Weekly mismatch -- " + (meta?.payMonth || ""),
        mismatches.length + " day" + (mismatches.length>1?"s":"") + " don't match between your monthly and weekly timesheets.",
        "weekly-check-" + (meta?.payMonth || "")
      );
    }
  };

  // Re-run discrepancy check when a new payslip is uploaded for a month we have a timesheet for
  React.useEffect(() => {
    if (!history.length || !monthlyTs.length) return;
    monthlyTs.forEach(ts => {
      if (!ts.month) return;
      const alreadyChecked = discrepancies.find(d => d.month === ts.month);
      // re-run older checks quietly with the corrected model (no notifications for past months)
      if (!alreadyChecked) checkDiscrepancy(ts, history, monthlyTs);
      else if (!(alreadyChecked.expected && alreadyChecked.expected.v >= CHECK_VERSION)) checkDiscrepancy(ts, history, monthlyTs, { quiet: true });
    });
  }, [history]);

  // PWA install prompt
  const [pwaPrompt, setPwaPrompt] = React.useState(null);
  const [pwaInstalled, setPwaInstalled] = React.useState(() => window.matchMedia("(display-mode: standalone)").matches);
  React.useEffect(() => {
    const handler = (e) => { e.preventDefault(); setPwaPrompt(e); };
    window.addEventListener("beforeinstallprompt", handler);
    window.addEventListener("appinstalled", () => setPwaInstalled(true));
    return () => window.removeEventListener("beforeinstallprompt", handler);
  }, []);
  const triggerInstall = async () => {
    if (!pwaPrompt) return;
    haptic("medium");
    pwaPrompt.prompt();
    const { outcome } = await pwaPrompt.userChoice;
    if (outcome === "accepted") setPwaInstalled(true);
    setPwaPrompt(null);
  };

  // Fire notifications once per session after unlock
  const notifFiredRef = React.useRef(false);
  React.useEffect(() => {
    if (!user || notifFiredRef.current || typeof Notification === "undefined" || Notification.permission !== "granted") return;
    notifFiredRef.current = true;
    if (isTomorrowPayday()) {
      sendNotification("💰 Payday tomorrow!", "Your pay should land tomorrow -- check Vaulted for your estimate.", "payday");
    }
  }, [user]);

  // Onboarding handled by Supabase auth -- no separate state needed

  // -- Named Scenarios ------------------------------------------------------
  const [scenarios, setScenarios] = useState([]);
  const [expandedMonth, setExpandedMonth] = useState(null);

  // Tier override -- initial value loaded from Supabase via app_settings later
  const [tierOverride,setTierOverride]=useState(null); // null = auto (inferred from latest payslip)
  const [cards,setCards]=useState([]);   // Cards page (Hollie's phone): her credit cards and limits (app_settings.cards)
  const saveCards=list=>{setCards(list);if(user)trackSave(db.saveAppSettings(user.id,{cards:list}));};
  // Saved with the pay period it was chosen in; it drops back to auto next period.
  const saveTierOverride=(tierIdx)=>{
    setTierOverride(tierIdx);
    if(user)trackSave(db.saveAppSettings(user.id,{tier_override:tierIdx===null?null:{tierIdx,period:getCurrentPayPeriodKey()}}));
  };

  // Timesheet state
  const [tsUploading,setTsUploading]=useState(false);
  const [tsProgress,setTsProgress]=useState(null);
  const [showPayslipUpload,setShowPayslipUpload]=useState(false);   // Diag sections start closed; alerts and shares open the right one
  const [showQueueDiag,setShowQueueDiag]=useState(false);
  const [showDiagApp,setShowDiagApp]=useState(false);
  const [showDiagTimesheets,setShowDiagTimesheets]=useState(false);
  const [showDiagAccount,setShowDiagAccount]=useState(false);
  const [showDiagBackup,setShowDiagBackup]=useState(false);
  const [showDiagBank,setShowDiagBank]=useState(false);
  const [tsMsg,setTsMsg]=useState(null);
  const [showBackups,setShowBackups]=useState(false);
  const [backupList,setBackupList]=useState([]);
  const [backupLoading,setBackupLoading]=useState(false);
  const [tsPending,setTsPending]=useState(null); // extracted data awaiting confirmation
  const [tsResults,setTsResults]=useState([]);   // per-file outcome of a manual upload
  const [tsLastUpload,setTsLastUpload]=useState(null);
  const [accumulated,setAccumulated]=useState({otHrs:0,weekendOtHrs:0,weeks:[],days:[],lastUpload:null});
  const accumulatedRef = useRef(accumulated);
  useEffect(() => { accumulatedRef.current = accumulated; }, [accumulated]);

  // Silent holiday resync whenever Leave tab is opened
  React.useEffect(() => {
    if (tab !== "Leave" || !user) return;
    if (!accumulated.days || accumulated.days.length === 0) return;
    const holDays = accumulated.days.filter(d=>d.isHoliday);
    if (holDays.length === 0) return;
    const newEntries = holDays.map(d=>{
      const dt = dayDateOf(d.date);
      return dt ? { id: genUUID(), date: localISO(dt), hours: d.isHalf ? STD_DAY_HRS/2 : STD_DAY_HRS, label: "Annual Leave (auto)" } : null;
    }).filter(Boolean);
    const existing = new Set(leaveLogs.map(l => l.date));
    const toAdd = newEntries.filter(e => !existing.has(e.date));
    if (toAdd.length === 0) return;
    setLeaveLogs(prev => [...prev, ...toAdd].sort((a,b) => new Date(b.date) - new Date(a.date)));
    (async () => {
      for (const e of toAdd) {
        try { await db.upsertLeaveLog(user.id, e); } catch(err) {}
      }
    })();
  }, [tab, user, accumulated.days]);

  // Opening the Timesheet tab checks the queue straight away.
  React.useEffect(() => {
    if (tab === "Timesheet" && tsSecret && user && isOwner && accReady) drainQueue();
  }, [tab, tsSecret, user, isOwner, accReady, drainQueue]);

  // Auto-backup -- runs after data loads, if last backup was > 24h ago
  React.useEffect(() => {
    if (!user || dataLoading) return;
    let cancelled = false;
    const runBackup = async () => {
      try {
        const backups = await db.getBackups(user.id, 1);
        const lastBackup = backups[0];
        const now = Date.now();
        const dayMs = 24 * 60 * 60 * 1000;
        const shouldBackup = !lastBackup || (now - new Date(lastBackup.created_at).getTime() > dayMs);
        if (!shouldBackup || cancelled) return;
        await new Promise(r => setTimeout(r, 5000));
        if (cancelled) return;
        const backupData = await buildBackupData();
        await db.createBackup(user.id, backupData, "auto");
      } catch(e) { console.error("Auto-backup failed:", e); }
    };
    runBackup();
    return () => { cancelled = true; };
  }, [user, dataLoading]);

  const latest=useMemo(()=>sortH(history).slice(-1)[0],[history]);
  const prevMonth=useMemo(()=>sortH(history).slice(-2)[0],[history]);
  const schedNowMonth=new Date().getMonth()+1, schedNowYear=new Date().getFullYear();
  const schedActive=(sb)=>{
    const ms=Array.isArray(sb.months)?sb.months:[];
    if(sb.freq==="once") return sb.year===schedNowYear && ms.includes(schedNowMonth);
    return ms.includes(schedNowMonth);
  };
  const schedShares=(sb)=>billShares({total:Number(sb.total)||0,splitMode:sb.split_mode,splitValue:sb.split_value});
  const myId=user?user.id:null;
  const activeSchedShared=scheduledBills.filter(b=>b.scope==="shared"&&schedActive(b));
  const activeSchedPersonal=scheduledBills.filter(b=>b.scope==="personal"&&b.owner===myId&&schedActive(b));
  // Same figures as the Budget tab's current month: variable bills use this month's
  // amount, and this month's income entries add to what's left.
  const nowMk=monthKeyOf(schedNowYear,schedNowMonth);
  const shGlyn=sharedBills.reduce((s,b)=>s+billShares(withAmount(b,nowMk)).glyn,0)+activeSchedShared.reduce((s,b)=>s+schedShares(b).glyn,0);
  const shHollie=sharedBills.reduce((s,b)=>s+billShares(withAmount(b,nowMk)).hollie,0)+activeSchedShared.reduce((s,b)=>s+schedShares(b).hollie,0);
  const glOnly=glynBills.reduce((s,b)=>s+amountOf(b,nowMk),0)+activeSchedPersonal.reduce((s,b)=>s+(Number(b.total)||0),0);
  const incomeNow=scheduledBills.filter(b=>b.scope==="income"&&b.owner===myId&&schedActive(b)).reduce((s,b)=>s+(Number(b.total)||0),0);
  const totalOut=shGlyn+glOnly;

  // This pay period's own payslip, once it's in (it can come a few days before the period ends).
  const payKeyNow=getCurrentPayPeriodKey();
  const slipNow=useMemo(()=>history.find(h=>h.month===periodMonthLabel(payKeyNow))||null,[history,payKeyNow]);
  // The Pay Calc's bonus without a figure of your own: that payslip's, or the £200 assumed until it's in.
  const bonusAuto=slipNow?Number(slipNow.bonus)||0:BONUS_ASSUMED;
  // This pay period's hourly allowance (must be computed before cr): what its payslip paid once
  // that's in, otherwise what the last payslip said it would be (v1.33.0).
  const autoAllowance=useMemo(()=>{
    const paid=slipNow?paidAllowanceRate(slipNow):null;
    if(paid!=null)return {value:paid,note:"Paid on your "+slipNow.month+" payslip"};
    const last=sortH(history.filter(h=>h!==slipNow)).slice(-1)[0];
    if(!last)return {value:null,note:""};
    return {value:allowanceAfter(last),note:(saidAllowance(last)!=null?"From":"Going by")+" your "+last.month+" payslip"};
  },[history,slipNow]);
  const overrideTier=tierOverride!==null?PAY.bonusTiers[tierOverride]:null;
  const effectiveAllowance=overrideTier?overrideTier.allowance:autoAllowance.value!=null?autoAllowance.value:0;

  // Shortfall absorption: if actual weekday hours in the period are below contracted
  // (working days × 8.25), absorb the deficit from weekday OT first, then weekend OT,
  // then std hours (as payroll does). Done silently — the pay calc just uses the effective figures.
  const effHrs=useMemo(()=>{
    // Same short time as the Timesheet page shows (dayShortHrs), this period's days only.
    const shortfall=roundHrs(currentPeriodTotals(accumulated.days).days.reduce((s,d)=>s+dayShortHrs(d),0));
    let rem=shortfall;
    const otHrs=roundHrs(Math.max(0,(ci.otHrs||0)-rem));
    rem=Math.max(0,rem-(ci.otHrs||0));
    const weekendOtHrs=roundHrs(Math.max(0,(ci.weekendOtHrs||0)-rem));
    rem=Math.max(0,rem-(ci.weekendOtHrs||0));
    const stdHrs=roundHrs(Math.max(0,(ci.stdHrs||0)-rem-(ci.holidayHrs||0)));
    return{stdHrs,otHrs,weekendOtHrs};
  },[accumulated.days,ci.stdHrs,ci.otHrs,ci.weekendOtHrs,ci.holidayHrs]);

  const cr=useMemo(()=>calcPay({...ci,stdHrs:effHrs.stdHrs,otHrs:effHrs.otHrs,weekendOtHrs:effHrs.weekendOtHrs,_allowanceOverride:effectiveAllowance}),[ci,effectiveAllowance,effHrs]);
  const surplus=cr.net+incomeNow-totalOut;

  // 12-month look-ahead. Monthly bills are constant; what varies is which
  // scheduled bills land in each month. Surplus assumes pay stays at the
  // current estimate (no OT/holiday variation), so it is indicative only.
  const lookAheadMonths=useMemo(()=>{
    const myShareOf=(b)=>isOwner?billShares(b).glyn:billShares(b).hollie;
    const out=[];
    for(let i=0;i<12;i++){
      const idx=(schedNowMonth-1)+i;
      const m=(idx%12)+1;
      const yr=schedNowYear+Math.floor(idx/12);
      const hits=scheduledBills.filter(b=>{
        const ms=Array.isArray(b.months)?b.months:[];
        if(!ms.includes(m))return false;
        if(b.freq==="once")return (b.year||0)===yr;
        return true;
      });
      const shHits=hits.filter(b=>b.scope==="shared").map(b=>({
        ...b,mine:myShareOf({total:Number(b.total)||0,splitMode:b.split_mode,splitValue:b.split_value}),
      }));
      const peHits=hits.filter(b=>b.scope==="personal"&&b.owner===myId).map(b=>({
        ...b,mine:Number(b.total)||0,
      }));
      // Income lands in the same table with scope "income" - it adds to what's left,
      // rather than counting as an outgoing.
      const inHits=hits.filter(b=>b.scope==="income"&&b.owner===myId).map(b=>({
        ...b,mine:Number(b.total)||0,
      }));
      const income=inHits.reduce((a,b)=>a+b.mine,0);
      // Variable bills resolve to this month's own figure (0 when nothing is set).
      const mk=monthKeyOf(yr,m);
      const baseShared=sharedBills.reduce((a,b)=>a+myShareOf(withAmount(b,mk)),0);
      const basePersonal=glynBills.reduce((a,b)=>a+amountOf(b,mk),0);
      const shared=baseShared+shHits.reduce((a,b)=>a+b.mine,0);
      const personal=basePersonal+peHits.reduce((a,b)=>a+b.mine,0);
      const extra=shHits.reduce((a,b)=>a+b.mine,0)+peHits.reduce((a,b)=>a+b.mine,0);
      out.push({key:yr+"-"+m,m,yr,shared,personal,extra,total:shared+personal,income,
        surplus:cr.net+income-(shared+personal),hits:[...shHits,...peHits],incomeRows:inHits,isNow:i===0});
    }
    return out;
  },[sharedBills,glynBills,scheduledBills,myId,isOwner,schedNowMonth,schedNowYear,cr.net]);

  // Which of you has paid into the joint account around the last and next paydays: from this
  // phone's own Monzo figures, or as Glyn's phone shared them (bank_summary.pay), whichever was
  // checked more recently. src = when the figures last came from Monzo.
  const ownPay=(()=>{
    if(!isOwner||!bank.accounts.length)return null;
    const j=bank.accounts.find(a=>a.type==="uk_retail_joint");
    if(!j)return null;
    const now=new Date(), cyc=payCycle(now), pay={};
    for(const pd of [cyc.start,cyc.next]){
      const t=paydayTransfers(bank.txns,j.account_id,pd,now);
      pay[localISO(pd)]={g:t.glyn>0,h:t.hollie>0};
    }
    const src=bank.accounts.reduce((m,a)=>!m||(a.updated_at&&Date.parse(a.updated_at)>Date.parse(m))?a.updated_at:m,null);
    return {pay,src};
  })();
  const payInfo=[ownPay,bankSummary&&bankSummary.pay?{pay:bankSummary.pay,src:bankSummary.src}:null]
    .filter(p=>p&&p.src).reduce((a,p)=>!a||Date.parse(p.src)>Date.parse(a.src)?p:a,null);
  const payIn=payInMonth(new Date(),pd=>{
    const s=payInfo&&payInfo.pay[localISO(pd)];
    return s?{glyn:!!s.g,hollie:!!s.h,fresh:Date.parse(payInfo.src)>=pd.getTime()}:null;
  });
  const homeIdx=Math.min(11,Math.max(0,(payIn.y*12+payIn.m)-(schedNowYear*12+schedNowMonth)));
  const homeLabel=MONTHS[payIn.m-1];
  // The Budget's month strip opens on the month being paid in for (or the one you'd picked), not
  // this calendar month; earlier months are a swipe back. smooth: slide there rather than jump.
  const stripTo=(i,smooth)=>{
    const el=monthStrip.current,chip=el&&el.querySelector('[data-mi="'+i+'"]');
    if(!chip)return;
    const left=el.scrollLeft+chip.getBoundingClientRect().left-el.getBoundingClientRect().left;
    if(smooth&&el.scrollTo)el.scrollTo({left,behavior:"smooth"});else el.scrollLeft=left;
  };
  useEffect(()=>{if(tab==="Budget")stripTo(selPick!=null?selPick:homeIdx,false);},[tab,homeIdx]);

  // The Budget tab shows the month being paid in for, unless another is picked. (totalOut /
  // surplus above are this calendar month's; the Dashboard and Pay Calc show the pay-in month.)
  const selIdx=selPick!=null?selPick:homeIdx;
  const laSel=lookAheadMonths[selIdx]||lookAheadMonths[0];
  const selIsNow=selIdx===0;
  const selIsHome=selIdx===homeIdx;
  const selSchedShared=(laSel?laSel.hits:[]).filter(b=>b.scope==="shared");
  const selSchedPersonal=(laSel?laSel.hits:[]).filter(b=>b.scope==="personal");
  const selKey=laSel?monthKeyOf(laSel.yr,laSel.m):monthKeyOf(schedNowYear,schedNowMonth);
  const selShGlyn=sharedBills.reduce((a,b)=>a+billShares(withAmount(b,selKey)).glyn,0)
    +selSchedShared.reduce((a,b)=>a+schedShares(b).glyn,0);
  const selShHollie=sharedBills.reduce((a,b)=>a+billShares(withAmount(b,selKey)).hollie,0)
    +selSchedShared.reduce((a,b)=>a+schedShares(b).hollie,0);
  const selShMine=isOwner?selShGlyn:selShHollie;
  const selPersonal=laSel?laSel.personal:glOnly;
  const selLabel=laSel?MONTHS[laSel.m-1]+" "+String(laSel.yr).slice(2):"";

  // Hollie's pay calc (partner view). OT is paid a month in ARREARS: hours are logged
  // against the month they're worked (stored as a per-month map in calc_inputs, so nothing
  // is lost and it shifts forward on its own) and pay out in the FOLLOWING month.
  const hollieMonthKey=(d)=>`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}`;
  const hollieCalKey=hollieMonthKey(new Date());
  const holliePrevDate=new Date(new Date().getFullYear(),new Date().getMonth()-1,1);
  const holliePrevKey=hollieMonthKey(holliePrevDate);
  const holliePrevName=holliePrevDate.toLocaleDateString("en-GB",{month:"long"});
  // Migrate the old single-value OT into the map on first read.
  const hollieOtMap=(ci.hollieOt && typeof ci.hollieOt==="object")
    ? ci.hollieOt
    : (ci.hollieOtHrs!=null && ci.hollieOtMonth ? {[ci.hollieOtMonth]:Number(ci.hollieOtHrs)||0} : {});
  const hollieOtAccruing=Number(hollieOtMap[hollieCalKey])||0;   // logged now -> paid next month
  const hollieOtForPay=Number(hollieOtMap[holliePrevKey])||0;    // worked last month -> paid this month
  const setHollieOt=(hrs)=>{
    setCi(p=>{
      const base=(p.hollieOt && typeof p.hollieOt==="object") ? p.hollieOt : {};
      const next={...base,[hollieCalKey]:hrs};
      const keys=Object.keys(next).sort();
      while(keys.length>6){ delete next[keys.shift()]; }   // keep it tidy
      const n={...p,hollieOt:next};
      delete n.hollieOtHrs; delete n.hollieOtMonth;
      if(user)trackSave(db.saveAppSettings(user.id,{calc_inputs:n}));
      return n;
    });
  };
  // Sick days: off sick this month -> off this month's pay (unlike overtime).
  const hollieSickMap=(ci.hollieSick && typeof ci.hollieSick==="object") ? ci.hollieSick : {};
  const hollieSickNow=Number(hollieSickMap[hollieCalKey])||0;
  const setHollieSick=(days)=>{
    setCi(p=>{
      const base=(p.hollieSick && typeof p.hollieSick==="object") ? p.hollieSick : {};
      const next={...base,[hollieCalKey]:days};
      const keys=Object.keys(next).sort();
      while(keys.length>6){ delete next[keys.shift()]; }
      const n={...p,hollieSick:next};
      if(user)trackSave(db.saveAppSettings(user.id,{calc_inputs:n}));
      return n;
    });
  };
  const hollieCalc=calcHolliePay(hollieOtForPay,hollieSickNow);
  const hollieYear=calcHolliePay(hollieOtForPay,0);   // the yearly figures leave this month's sick days out
  // Whoever is signed in: their own net, and their surplus for the month in view.
  const viewerNet=isOwner?cr.net:hollieCalc.net;
  // A pay period's pay without overtime (yr, m = the month its period ends): contracted
  // hours at the current allowance and bonus. Hollie's base pay is flat, so hers is constant.
  const baselineNetFor=(yr,m)=>isOwner
    ? calcPay({stdHrs:monthHoursFor(yr,m),otHrs:0,weekendOtHrs:0,holidayHrs:0,
        bonus:ci.bonus,perfAllowance:ci.perfAllowance,_allowanceOverride:effectiveAllowance}).net
    : calcHolliePay(0).net;
  // Each Budget month is paid for by the payday before it (the pay period ending the 28th of the
  // month before). This pay period's pay is the live estimate, overtime and all; a pay that's
  // already landed is its payslip; later ones assume contracted hours only. Hollie's pay goes by
  // calendar month, so for her this month's pay (her live estimate) is the one for next month.
  const curPeriod=isOwner?getCurrentPayPeriodKey():monthKeyOf(schedNowYear,schedNowMonth);
  const payslipNet=(yr,m)=>{const r=history.find(h=>h.month===MONTHS[m-1]+" "+yr);return r&&Number(r.net)>0?Number(r.net):null;};
  const fundNetFor=(yr,m)=>{
    const p=new Date(yr,m-2,1),py=p.getFullYear(),pm=p.getMonth()+1,pk=monthKeyOf(py,pm);
    if(pk===curPeriod)return viewerNet;
    if(pk<curPeriod&&isOwner){const n=payslipNet(py,pm);if(n!=null)return n;}
    return baselineNetFor(py,pm);
  };
  const liveLabel=MONTHS[Number(curPeriod.slice(5))%12];   // the month this pay period's pay is for
  const netForIdx=(i)=>{
    const r=lookAheadMonths[i];
    return r?fundNetFor(r.yr,r.m):viewerNet;
  };
  // The month being paid in for, exactly as the Budget shows it. The Dashboard and Pay Calc use
  // these, so every "left over" in the app matches the Budget.
  const laHome=lookAheadMonths[homeIdx]||null;
  const homeNet=netForIdx(homeIdx);
  const homeSurplus=laHome?homeNet+laHome.income-laHome.total:surplus;
  const homeName=laHome?new Date(laHome.yr,laHome.m-1,1).toLocaleDateString("en-GB",{month:"long"}):"";
  // Pay Calc's estimate is the pay at the end of this pay period, which pays for the month after
  // it: the month being paid in for, except between payday and both transfers landing, when it's
  // already the next one. Its surplus is against that month, as the Budget shows it.
  const liveRowIdx=(()=>{const [y,m]=curPeriod.split("-").map(Number);return (y*12+m+1)-(schedNowYear*12+schedNowMonth);})();
  const laLive=liveRowIdx>=0&&liveRowIdx<12?lookAheadMonths[liveRowIdx]:null;
  const liveSurplus=laLive?netForIdx(liveRowIdx)+laLive.income-laLive.total:surplus;
  const liveName=laLive?new Date(laLive.yr,laLive.m-1,1).toLocaleDateString("en-GB",{month:"long"}):"";
  const selNet=netForIdx(selIdx);
  const selIncomeRows=laSel?laSel.incomeRows:[];
  const selIncome=laSel?laSel.income:0;
  const selSurplus=selNet+selIncome-(selShMine+selPersonal);

  // ── Move Plan ──
  // Household take-home = Glyn's 12-month payslip average + Hollie's estimated net
  // (no overtime). Only Glyn's phone can read his payslips, and each phone can only
  // see its own personal bills, so each phone publishes its part into move_plan.
  const mp=movePlan||{};
  const mpTargets=MOVE_BUCKETS.reduce((o,b)=>{const v=mp.targets&&mp.targets[b.k];o[b.k]=v!=null&&isFinite(Number(v))?Number(v):b.d;return o;},{});
  const mpCatBucket=mp.catBucket||{};
  const mpCurKey=monthKeyOf(schedNowYear,schedNowMonth);
  const myGlynAvg=isOwner?avgNet12(history):null;
  const mpGlyn=isOwner?myGlynAvg:(mp.glynAvg||null);
  const mpHollieNet=Math.round(calcHolliePay(0).net*100)/100;
  const mpBasis=mp.basis==="withOt"?"withOt":"noOt";
  const mpIncome=mpGlyn?(mpBasis==="withOt"?mpGlyn.withOt:mpGlyn.noOt)+mpHollieNet:0;
  const mpValid=k=>MOVE_BUCKETS.some(b=>b.k===k);
  const mpBillBucket=mp.billBucket||{};
  // Category bucket (used by the "Which bills go where" sheet).
  const mpBucketOf=(key)=>{const k=mpCatBucket[key];return mpValid(k)?k:"living";};
  // A bill's own pick beats its category's; unset falls back to Bills & living.
  const mpResolve=(billKey,catKey)=>{const k=mpBillBucket[billKey];return mpValid(k)?k:mpBucketOf(catKey);};
  const mpZero=()=>MOVE_BUCKETS.reduce((o,b)=>{o[b.k]=0;return o;},{});
  // My personal bills as published to the other phone: names, this month's amount, category.
  // v marks a variable bill (credit cards and the like), which the Price check leaves out.
  const mpMyBills=glynBills.map(b=>{const cid=glynBillCats[b.id];
    return {id:b.id,name:b.name,amt:Math.round(amountOf(b,mpCurKey)*100)/100,cat:cid==null?null:cid,...(isVariable(b)?{v:1}:{})};});
  const mpMe={who:isOwner?"Glyn":"Hollie",bills:mpMyBills};
  const mpPersonalAll={...(mp.personal||{})};
  if(myId)mpPersonalAll[myId]=mpMe;
  // Every bill counted, with its bucket. Shared bills at their full amount.
  const mpRows=(()=>{
    const out=[];
    sharedBills.forEach(b=>{const cid=billCats[b.id];
      out.push({key:"s:"+b.id,name:b.name,who:"Shared",amt:amountOf(b,mpCurKey),v:isVariable(b),
        bucket:mpResolve("s:"+b.id,"s:"+(cid==null?"un":cid)),own:mpValid(mpBillBucket["s:"+b.id])});});
    Object.entries(mpPersonalAll).forEach(([uid,x])=>{
      if(!x||!Array.isArray(x.bills))return;   // old totals-only format: skip until that phone republishes
      x.bills.forEach(b=>{const bk="p:"+uid+":"+b.id;
        out.push({key:bk,name:b.name,who:x.who||"",amt:Number(b.amt)||0,v:!!b.v,
          bucket:mpResolve(bk,"p:"+uid+":"+(b.cat==null?"un":b.cat)),own:mpValid(mpBillBucket[bk])});});
    });
    return out;
  })();
  const mpActual=(()=>{const o=mpZero();mpRows.forEach(r=>{o[r.bucket]+=r.amt;});return o;})();
  const savePlan=(fn)=>{
    setMovePlan(p=>fn(p||{}));
    trackSave(()=>db.patchMovePlan(fn).then(r=>{if(r&&r.missing)setMoveMissing(true);}));
  };
  // Glyn's phone publishes his average so Hollie's phone can use it.
  useEffect(()=>{
    if(!isOwner||!movePlan||moveMissing||dataLoading||!myGlynAvg)return;
    const cur=movePlan.glynAvg||{};
    if(cur.withOt===myGlynAvg.withOt&&cur.noOt===myGlynAvg.noOt&&cur.months===myGlynAvg.months&&cur.to===myGlynAvg.to)return;
    const avg=myGlynAvg;
    savePlan(p=>({...p,glynAvg:avg}));
  });
  // It also shares his last 12 payslips' totals, for the Application tab on both phones (v1.34.0).
  // (v1.34.0 shared what's owed on Flex too; Flex counts as a card at £0 now, so that goes.)
  const myPayYear=isOwner?payYear(history):null;
  useEffect(()=>{
    if(!isOwner||!movePlan||moveMissing||dataLoading)return;
    const a=movePlan.app||{}, was=a.glynPay||null, pay=myPayYear;
    const samePay=pay?!!was&&PAY_YEAR_KEYS.every(k=>was[k]===pay[k]):!was;
    if(samePay&&!a.flex)return;
    savePlan(p=>{const x={...(p.app||{})};if(!samePay){if(pay)x.glynPay=pay;else delete x.glynPay;}delete x.flex;return {...p,app:x};});
  });
  // Each phone publishes its own personal bills (names and amounts) for the Move tab.
  useEffect(()=>{
    if(!myId||!movePlan||moveMissing||dataLoading||!personalOk.current)return;
    const cur=(movePlan.personal||{})[myId];
    // Compare field by field: Postgres jsonb reorders keys, so a plain JSON.stringify
    // never matches and the phone would rewrite the plan in a loop.
    const same=cur&&cur.who===mpMe.who&&Array.isArray(cur.bills)&&cur.bills.length===mpMe.bills.length
      &&cur.bills.every((x,i)=>{const y=mpMe.bills[i];return x.id===y.id&&x.name===y.name&&Number(x.amt)===y.amt&&(x.cat==null?null:x.cat)===y.cat&&!!x.v===!!y.v;});
    if(same)return;
    const mine=mpMe,id=myId;
    savePlan(p=>({...p,personal:{...(p.personal||{}),[id]:mine}}));
  });

  const chartData=useMemo(()=>{
    const s=sortH(history);
    const m={"3M":3,"6M":6,"12M":12,"2Y":24}[chartRange];
    return m?s.slice(-m):s;
  },[history,chartRange]);

  const ts=useMemo(()=>({
    gross:history.reduce((s,r)=>s+r.gross,0),net:history.reduce((s,r)=>s+r.net,0),
    tax:history.reduce((s,r)=>s+r.tax,0),ni:history.reduce((s,r)=>s+r.ni,0),
    nest:history.reduce((s,r)=>s+r.nest,0),sl:history.reduce((s,r)=>s+r.sl,0),
    bonus:history.reduce((s,r)=>s+r.bonus,0),ot:history.reduce((s,r)=>s+r.ot,0),
    avgNet:fyAvgNet(history),
  }),[history]);

  // Bills -- write each changed bill to Supabase (bulk reconcile)
  // Bills: save only the bills that changed (and delete removed ones), so one edit
  // is one write and the other phone reloads once rather than for every bill.
  // A bill paid into or out of a pot changed (or went) on this phone: its standing order needs changing
  // too, so the Budget says what the pot needs now (Glyn's phone, with Monzo; v1.37.0). Automatic
  // fills and restores pass quiet.
  const notePotChange=(nextShared,nextMine)=>{
    if(!isOwner||!bankMatch)return;
    const before=potNeeds(bankMatch,sharedBills,glynBills,selKey),after=potNeeds(bankMatch,nextShared,nextMine,selKey);
    const prev=potNote&&potNote.from===selKey?potNote:null;
    const next=mergePotNote(prev,before,after,selKey,Date.now());
    if(!next&&!prev)return;
    setPotNote(next);
    try{if(next)localStorage.setItem(SK.potNote,JSON.stringify(next));else localStorage.removeItem(SK.potNote);}catch(e){}
  };
  const updSB=(b,quiet)=>{
    if(!quiet)notePotChange(b,glynBills);
    const before=new Map(sharedBills.map(x=>[x.id,x]));
    setSharedBills(b);
    if (!user) return;
    for (const bill of b) { const old=before.get(bill.id); if (!old || (old!==bill && !sameBill(old,bill))) trackSave(db.upsertSharedBill(bill)); }
    const keep=new Set(b.map(x=>x.id));
    for (const id of before.keys()) if (!keep.has(id)) trackSave(db.deleteSharedBill(id));
  };
  const updGB=(b,quiet)=>{
    if(!quiet)notePotChange(sharedBills,b);
    const before=new Map(glynBills.map(x=>[x.id,x]));
    setGlynBills(b);
    if (!user) return;
    for (const bill of b) { const old=before.get(bill.id); if (!old || (old!==bill && !sameBill(old,bill))) trackSave(db.upsertGlynBill(user.id, bill)); }
    const keep=new Set(b.map(x=>x.id));
    for (const id of before.keys()) if (!keep.has(id)) trackSave(db.deleteGlynBill(user.id, id));
  };
  // A policy's price into its Budget bill ("s:<id>" / "g:<id>") from month mk on: a regular bill
  // keeps what it was before then, a bill that varies changes just that month.
  const setBillFromPolicy=(ref,amount,mk)=>{
    const m=/^([sg]):(.+)$/.exec(ref||"");
    if(!m)return;
    const apply=b=>String(b.id)!==m[2]?b:isVariable(b)?{...b,amounts:{...b.amounts,[mk]:amount}}:changeFromMonth(b,mk,amount);
    if(m[1]==="s")updSB(sharedBills.map(apply));else updGB(glynBills.map(apply));
  };
  // Categories and tags are saved as one blob. Always send every part, so saving
  // one piece (a category, a colour) can never wipe another (your personal tags).
  const saveCatsData=(patch)=>{
    if (user) trackSave(db.saveAppSettings(user.id, { cats_data: { cats, billCats, glynCats, glynBillCats, billTags, glynBillTags, ...patch } }));
  };
  // Categories - store in app_settings (shared per user account)
  const saveSharedCats=(nextCats,nextBillCats,nextTags)=>{ if (user) trackSave(db.saveSharedSettings(nextCats, nextBillCats, nextTags!==undefined?nextTags:billTags)); };
  const updC=c=>{
    setCats(c);
    saveSharedCats(c, billCats);
    saveCatsData({ cats: c });
  };
  const updBC=bc=>{
    setBillCats(bc);
    saveSharedCats(cats, bc);
    saveCatsData({ billCats: bc });
  };
  const updGC=c=>{
    setGlynCats(c);
    saveCatsData({ glynCats: c });
  };
  const updGBC=bc=>{
    setGlynBillCats(bc);
    saveCatsData({ glynBillCats: bc });
  };
  // Tags live in this user's own settings blob, so they need no schema change.
  // Restore all four category maps from a backup in ONE write, so the saves
  // can't race and overwrite each other (that race stopped restores sticking).
  const restoreCats = d => {
    const pick = (k, cur) => d[k] !== undefined ? d[k] : cur;
    const cd = {
      cats: pick("cats", cats), billCats: pick("billCats", billCats),
      glynCats: pick("glynCats", glynCats), glynBillCats: pick("glynBillCats", glynBillCats),
      billTags: pick("billTags", billTags), glynBillTags: pick("glynBillTags", glynBillTags),
    };
    setCats(cd.cats); setBillCats(cd.billCats); setGlynCats(cd.glynCats); setGlynBillCats(cd.glynBillCats);
    setBillTags(cd.billTags); setGlynBillTags(cd.glynBillTags);
    saveSharedCats(cd.cats, cd.billCats, cd.billTags);
    if (user) trackSave(db.saveAppSettings(user.id, { cats_data: cd }));
  };
  const setCMany=useCallback((patch)=>{
    setCi(p=>{
      if (Object.keys(patch).every(k=>p[k]===patch[k])) return p;   // nothing changed: no save
      const n={...p,...patch};
      if (user) trackSave(db.saveAppSettings(user.id, { calc_inputs: n }));
      return n;
    });
  },[user]);
  const setC=useCallback((k,v)=>setCMany({[k]:v}),[setCMany]);
  const updNotes=n=>{
    setNotes(n);
    if (user) trackSave(db.saveAppSettings(user.id, { notes: n }));
  };
  const deletePayslip=month=>{
    setHistory(h=>h.filter(x=>x.month!==month));
    if(user)trackSave(db.deletePayslip(user.id,month));
    setDeleteConfirm(null);setExpandedPayslip(null);
  };

  // Shared by the upload box and the Android share-target intake.
  const processPayslipFiles=async files=>{
    setUploading(true);
    setMultiResults([]);
    const results=[];
    const successful=[];
    const mains=[];   // all but extra payruns: the latest sets the Pay Calc's bonus
    try {
      // Payslips already saved, by month: from the database when signed in (a shared PDF can
      // arrive before history has loaded).
      let have=new Map((historyRef.current||[]).map(h=>[h.month,h]));
      if(user){const fresh=await db.getPayslips(user.id).catch(()=>null);if(Array.isArray(fresh))have=new Map(fresh.map(h=>[h.month,h]));}
      for(let i=0;i<files.length;i++){
        const file=files[i];
        setUploadProgress(`Reading ${i+1} of ${files.length}...`);
        try {
          const b64=await new Promise((res,rej)=>{const r=new FileReader();r.onload=()=>res(r.result.split(",")[1]);r.onerror=rej;r.readAsDataURL(file);});
          const {data}=await askClaude({...AI_READ,max_tokens:2000,messages:[{role:"user",content:[
              {type:"document",source:{type:"base64",media_type:"application/pdf",data:b64}},
              {type:"text",text:'Extract payslip data. Return ONLY valid JSON with this exact shape:\n{"month":"Mon YYYY","date":"DD/MM/YYYY","gross":0.00,"net":0.00,"tax":0.00,"ni":0.00,"nest":0.00,"sl":0.00,"bonus":0.00,"ot":0.00,"weekendOt":0.00,"holidayPay":0.00,"hourlyAllowance":0.00,"regularPay":0.00,"nextAllowance":null}\n\nField definitions:\n- month: payment month/year (e.g. "May 2026")\n- date: payment date as DD/MM/YYYY\n- gross: TOTAL gross pay (sum of all earnings)\n- net: net pay (gross minus all deductions)\n- tax: PAYE total\n- ni: Employee National Insurance Contribution\n- nest: NEST pension contribution\n- sl: Student Loan deduction\n- bonus: Performance Bonus line only\n- ot: Overtime line ONLY (not weekend hours, not holiday pay)\n- weekendOt: Weekend Hours line (£ amount)\n- holidayPay: SUM of all "Holiday" earning lines (could be multiple, may include "Holiday (Contracted Staff YYYY)")\n- hourlyAllowance: SUM of all "Hourly Allowance" lines including any with brackets like "Hourly Allowance (Hols)"\n- regularPay: Regular Hours line (£ amount only)\n- nextAllowance: from the MESSAGES section, the £ amount in "Your additional hourly allowance for <month> will be £X" (e.g. 0.80), as a number. null if there is no such message.\nAmounts printed as negative (reversals or adjustments) stay negative.\nIf a field is not present, use 0.00 (nextAllowance: null). Return JSON only, no markdown, no explanation.'}
            ]}]},"payslip");
          const rawText = aiText(data);
          let parsed;
          try { parsed = aiJson(rawText, "object"); }
          catch(jsonErr) { throw new Error("Could not parse JSON: " + rawText.slice(0, 200)); }
          const month=normaliseMonth(parsed.month);
          if(!month) throw new Error("Couldn't read the payslip month ("+String(parsed.month||"blank")+")");
          parsed.month=month;
          ["gross","net","tax","ni","nest","sl","bonus","ot","weekendOt","holidayPay","hourlyAllowance","regularPay"].forEach(k=>{parsed[k]=Number(parsed[k])||0;});
          // Next month's hourly allowance, from the payslip's Messages (null when it doesn't say).
          parsed.nextAllowance = readAllowance(parsed.nextAllowance);
          // A month that already has a payslip: an extra payrun goes on top, a corrected one replaces it.
          let slip=parsed, extra=false;
          const saved=have.get(month);
          if (saved) {
            if (samePayslip(saved, parsed)) {
              // The same payslip again: keep next month's allowance if it's only now been read.
              if (saidAllowance(saved) == null && parsed.nextAllowance != null) {
                const upd = { ...saved, nextAllowance: parsed.nextAllowance };
                if (user) { try { await trackSave(db.upsertPayslip(user.id, upd)); } catch(dbErr) { console.error("Supabase save failed:", dbErr); } }
                have.set(month, upd);
                successful.push(upd);
                results.push({ok:true,parsed:upd,same:true,allowance:true});
              } else results.push({ok:true,parsed:saved,same:true});
              continue;
            }
            setUploadProgress(`${month} already has a payslip`);
            const choice=await askSlip(saved, parsed);
            if (choice==="add") { slip=addPayslip(saved, parsed); extra=true; }
            else if (choice!=="replace") { results.push({ok:false,name:file.name,err:`not saved, as ${month} already has a payslip`}); continue; }
          }
          // Save to Supabase
          if (user) {
            try { await trackSave(db.upsertPayslip(user.id, slip)); }
            catch(dbErr) { console.error("Supabase save failed:", dbErr); }
          }
          have.set(month, slip);
          successful.push(slip);
          if (!extra) mains.push(slip);
          results.push({ok:true,parsed:slip,extra:extra?parsed:null});
        } catch(err){
          console.error("Upload error for", file.name, err);
          results.push({ok:false,name:file.name,err:err.message||String(err)||"Unknown error"});
        }
      }
      // Show results IMMEDIATELY -- before any post-processing that could throw
      setMultiResults(results);
      // Post-success updates guarded so a failure here can't hide the results
      if(successful.length>0){
        try {
          setHistory(prev=>{
            let h=[...prev];
            successful.forEach(p=>{const exists=h.find(x=>x.month===p.month);h=exists?h.map(x=>x.month===p.month?p:x):[...h,p];});
            return sortH(h);
          });
          // The Pay Calc's bonus is assumed (£200) until this pay period's own payslip is in; then it's
          // that payslip's (never an extra payrun's). Payslips for earlier periods leave it alone.
          const own=mains.find(p=>p.month===periodMonthLabel(getCurrentPayPeriodKey()));
          if (own) setCMany({ bonus: Number(own.bonus)||0 });
          // A payslip means a pay period has closed. If the accumulator still holds a
          // previous period's hours, reset it and clear the calculator now.
          if (shouldResetTimesheet(accumulatedRef.current.lastUpload)) {
            const empty = {otHrs:0,weekendOtHrs:0,weeks:[],days:[],lastUpload:null};
            accumulatedRef.current = empty;
            accWrites.current++;
            setAccumulated(empty);
            if (user) db.saveAccumulator(user.id, empty, null);
            setCMany({ otHrs:0, weekendOtHrs:0, holidayHrs:0, stdHrs:getCurrentMonthHours() });
          }
        } catch(postErr){
          console.error("Post-upload processing failed:", postErr);
          setMultiResults([...results,{ok:false,name:"(post-processing)",err:"Saved OK but follow-up update failed: "+(postErr.message||postErr)}]);
        }
      }
    } finally {
      setUploadProgress(null);
      setUploading(false);
    }
  };

  // Android Chrome sometimes populates input.files without ever firing change, so
  // files can arrive from the event OR from us reading the input on return. Both
  // routes come through here, and the signature stops a file being handled twice.
  const intakePayslipFiles=async(files,input,{silent}={})=>{
    setLastPickerEvent(new Date());
    localStorage.setItem(SK.pickerEvent,String(Date.now()));
    setPickerDeath(false);
    setPickerStalled(false);
    if(!files.length){
      if(!silent)setMultiResults([{ok:false,name:"(no file)",err:"Picker returned no file — try selecting again"}]);
      if(input)input.value="";
      return;
    }
    const sig=files.map(f=>f.name+":"+f.size+":"+(f.lastModified||0)).join("|");
    if(sig===lastBatchSig.current){ if(input)input.value=""; return; }
    lastBatchSig.current=sig;
    try { await processPayslipFiles(files); }
    finally { if(input)input.value=""; }
  };
  // The latest intake, for the rescue below (a useCallback with no dependencies, so it must not
  // hold on to the first render's copy, where the user wasn't signed in yet and nothing saved).
  const intakePayslipRef=useRef(intakePayslipFiles);
  intakePayslipRef.current=intakePayslipFiles;
  const handleUpload=async e=>{
    await intakePayslipFiles(Array.from(e.target.files||[]),e.target);
  };
  // Returning to the app after a tap: read the input directly in case the event
  // never came. Silent when empty - the user may simply have cancelled.
  const rescuePayslipFiles=useCallback(async()=>{
    const el=payslipInput.current;
    if(!el)return;
    const tap=parseInt(localStorage.getItem(SK.pickerTap))||0;
    if(!tap||Date.now()-tap>3*60*1000)return;
    const evt=parseInt(localStorage.getItem(SK.pickerEvent))||0;
    if(evt>=tap)return;                       // the change event already handled it
    const files=Array.from(el.files||[]);
    if(!files.length)return;
    await intakePayslipRef.current(files,el,{silent:true});
  },[]);

  // Re-check the input every time the app comes back to the foreground.
  useEffect(()=>{
    const onVisible=()=>{ if(!document.hidden) setTimeout(rescuePayslipFiles,180); };
    const onFocus=()=>setTimeout(rescuePayslipFiles,180);
    document.addEventListener("visibilitychange",onVisible);
    window.addEventListener("focus",onFocus);
    return ()=>{ document.removeEventListener("visibilitychange",onVisible); window.removeEventListener("focus",onFocus); };
  },[rescuePayslipFiles]);

  // Android share-target intake: sw.js stashes shared PDFs in the "vaulted-share"
  // cache and redirects here. Once the user is signed in, pull them out, process
  // them through the normal payslip flow, and land on the Diag payslips section.
  const shareIntakeRan=useRef(false);
  const [sharedIn,setSharedIn]=useState(null);
  const sharedToPayslips=async files=>{
    setTab("Diag");
    setShowPayslipUpload(true);
    setLastPickerEvent(new Date());
    localStorage.setItem(SK.pickerEvent,String(Date.now()));
    await processPayslipFiles(files);
  };
  useEffect(()=>{
    if(!user||shareIntakeRan.current)return;
    shareIntakeRan.current=true;
    (async()=>{
      try{
        if(!("caches" in window))return;
        const share=await caches.open("vaulted-share");
        const metaRes=await share.match("/shared-meta");
        if(!metaRes)return;
        const meta=await metaRes.json();
        const files=[];
        for(let i=0;i<(meta.count||0);i++){
          const r=await share.match(`/shared-file-${i}`);
          if(r){
            const b=await r.blob();
            const name=decodeURIComponent(r.headers.get("X-File-Name")||`shared-${i}.pdf`);
            files.push(new File([b],name,{type:b.type||"application/pdf"}));
          }
        }
        await share.delete("/shared-meta");
        for(let i=0;i<(meta.count||0);i++)await share.delete(`/shared-file-${i}`);
        if(files.length)setSharedIn(files);   // dealt with below, once we know whose phone this is
      }catch(e){console.error("Share intake failed:",e);}
    })();
  },[user]);
  // Glyn's policies, for the 🛡️ on Budget bills (the Policies page keeps this up to date too).
  useEffect(()=>{
    if(!user||!isOwner||mfa.level!=="aal2")return;
    let gone=false;
    jwtRetry(()=>supabase.from("policies").select("*").eq("user_id",user.id))
      .then(({data,error})=>{if(!gone&&!error)setPolicyList(data||[]);}).catch(()=>{});
    return()=>{gone=true;};
  },[user,isOwner,mfa.level,policyTick]);
  // Glyn's phone: named like a payslip goes straight in, as before; anything else asks payslip or policy.
  // Hollie's phone has no payslips or policies, so it just says so (v1.30.0).
  useEffect(()=>{
    if(!sharedIn||!roleKnown)return;
    const files=sharedIn;
    setSharedIn(null);
    if(!isOwner){showUndoToast("PDFs go into Vaulted on Glyn's phone",null);return;}
    if(files.every(f=>/pay ?slip|payroll/i.test(f.name||"")))sharedToPayslips(files).catch(e=>console.error("Share intake failed:",e));
    else setShareAsk(files);
  },[sharedIn,roleKnown,isOwner]);

  const hSplit=(id,mode,value)=>{updSB(sharedBills.map(b=>b.id===id?{...b,splitMode:mode||null,splitValue:mode&&value!=null?value:null}:b));};
  // Editing an amount: a variable bill changes for the month in view; a regular bill from the
  // month in view onwards, the months before keeping what they were (unchanged = left alone).
  const editedAmount=(b,n)=>isVariable(b)?{...b,amounts:{...b.amounts,[selKey]:n}}
    :amountOf(b,selKey)===n?b:changeFromMonth(b,selKey,n);
  const hSB=(id,v)=>{
    const n=parseFloat(v);
    updSB(sharedBills.map(b=>{
      if(b.id!==id)return b;
      if(isNaN(n))return b;
      return editedAmount(b,n);
    }));
    setEditSh(null);
  };
  const hGB=(id,v)=>{
    const n=parseFloat(v);
    updGB(glynBills.map(b=>{
      if(b.id!==id)return b;
      if(isNaN(n))return b;
      return editedAmount(b,n);
    }));
    setEditGl(null);
  };
  const delSh=id=>{const bill=sharedBills.find(b=>b.id===id);const prevBills=sharedBills;const prevCats=billCats;updSB(sharedBills.filter(b=>b.id!==id));const bc={...billCats};delete bc[id];updBC(bc);showUndoToast((bill?bill.name:"Bill")+" deleted",()=>{updSB(prevBills);updBC(prevCats);});};
  const delGl=id=>{const bill=glynBills.find(b=>b.id===id);const prevBills=glynBills;const prevCats=glynBillCats;updGB(glynBills.filter(b=>b.id!==id));const bc={...glynBillCats};delete bc[id];updGBC(bc);showUndoToast((bill?bill.name:"Bill")+" deleted",()=>{updGB(prevBills);updGBC(prevCats);});};
  // A bill is either "fixed" (a standing monthly bill) or lives in scheduled_bills
  // as a one-off for a single month / an annual bill in chosen months.
  const addSchedRow=(row)=>{
    setScheduledBills(prev=>[...prev,row]);
    if(user)trackSave(db.upsertScheduledBill(row));
  };
  // Turn a standing monthly bill into a scheduled one against the month in view.
  const convertToScheduled=(billId,isG,freq)=>{
    const bill=(isG?glynBills:sharedBills).find(b=>b.id===billId);
    if(!bill)return;
    const m=laSel?laSel.m:schedNowMonth, yr=laSel?laSel.yr:schedNowYear;
    addSchedRow({id:Date.now(),name:bill.name,total:amountOf(bill,monthKeyOf(yr,m)),
      split_mode:isG?null:(bill.splitMode||null),split_value:isG?null:(bill.splitValue!=null?bill.splitValue:null),
      scope:isG?"personal":"shared",owner:myId,freq,months:[m],year:freq==="once"?yr:null});
    if(isG){
      updGB(glynBills.filter(b=>b.id!==billId));
      const c={...glynBillCats};delete c[billId];updGBC(c);
    }else{
      updSB(sharedBills.filter(b=>b.id!==billId));
      const c={...billCats};delete c[billId];updBC(c);
    }
    haptic();
  };
  const addShBill=()=>{
    if(!newSh.name.trim())return;
    const sv=parseFloat(newSh.splitValue);
    const total=parseFloat(newSh.total)||0;
    const splitMode=newSh.splitMode&&!(total<0&&newSh.splitMode==="fixed")?newSh.splitMode:null;
    if(newSh.freq==="month"){
      const b={id:Date.now(),name:newSh.name.trim(),total:newSh.varies?0:total,splitMode,splitValue:splitMode&&isFinite(sv)?sv:null};
      if(newSh.varies)b.amounts={[selKey]:total};
      updSB([...sharedBills,b]);
    }else{
      const ms=newSh.freq==="once"?[laSel?laSel.m:schedNowMonth]:(newSh.months.length?newSh.months.slice().sort((a,b)=>a-b):[laSel?laSel.m:schedNowMonth]);
      addSchedRow({id:Date.now(),name:newSh.name.trim(),total,split_mode:splitMode,split_value:splitMode&&isFinite(sv)?sv:null,
        scope:"shared",owner:myId,freq:newSh.freq,months:ms,year:newSh.freq==="once"?(laSel?laSel.yr:schedNowYear):null});
    }
    setNewSh({name:"",total:"",splitMode:null,splitValue:"",freq:"month",months:[],varies:false});setAddSh(false);
  };
  const addGlBill=()=>{
    if(!newGl.name.trim())return;
    const total=parseFloat(newGl.total)||0;
    if(newGl.freq==="month"){
      const b={id:Date.now(),name:newGl.name.trim(),total:newGl.varies?0:total};
      if(newGl.varies)b.amounts={[selKey]:total};
      updGB([...glynBills,b]);
    }else{
      const ms=newGl.freq==="once"?[laSel?laSel.m:schedNowMonth]:(newGl.months.length?newGl.months.slice().sort((a,b)=>a-b):[laSel?laSel.m:schedNowMonth]);
      addSchedRow({id:Date.now(),name:newGl.name.trim(),total,split_mode:null,split_value:null,
        scope:"personal",owner:myId,freq:newGl.freq,months:ms,year:newGl.freq==="once"?(laSel?laSel.yr:schedNowYear):null});
    }
    setNewGl({name:"",total:"",freq:"month",months:[],varies:false});setAddGl(false);
  };
  const addCategory=(isGlyn)=>{
    if(!newCat.trim())return;
    const existing=isGlyn?glynCats:cats;
    const used=existing.map((x,i)=>catColor(x,i));
    const c={id:Date.now(),name:newCat.trim(),color:CAT_COLORS.find(x=>!used.includes(x))||CAT_COLORS[existing.length%CAT_COLORS.length]};
    isGlyn?updGC([...glynCats,c]):updC([...cats,c]);
    setNewCat("");setAddingCat(null);
  };
  const delCat=(id,isGlyn)=>{
    const cat=(isGlyn?glynCats:cats).find(c=>c.id===id);
    if(isGlyn){
      const prevCats=glynCats;const prevBC=glynBillCats;
      const nc=glynCats.filter(c=>c.id!==id);
      const bc={...glynBillCats};Object.keys(bc).forEach(k=>{if(bc[k]===id)delete bc[k];});
      setGlynCats(nc);setGlynBillCats(bc);
      saveCatsData({glynCats:nc,glynBillCats:bc});
      showUndoToast((cat?cat.name:"Category")+" deleted",()=>{setGlynCats(prevCats);setGlynBillCats(prevBC);saveCatsData({glynCats:prevCats,glynBillCats:prevBC});});
    } else {
      const prevCats=cats;const prevBC=billCats;
      const nc=cats.filter(c=>c.id!==id);
      const bc={...billCats};Object.keys(bc).forEach(k=>{if(bc[k]===id)delete bc[k];});
      setCats(nc);setBillCats(bc);
      saveSharedCats(nc, bc);
      saveCatsData({cats:nc,billCats:bc});
      showUndoToast((cat?cat.name:"Category")+" deleted",()=>{setCats(prevCats);setBillCats(prevBC);saveSharedCats(prevCats, prevBC);saveCatsData({cats:prevCats,billCats:prevBC});});
    }
  };
  // Colour lives on the category object; cats are stored as JSON so this needs no migration.
  const setCatColor=(id,color,isGlyn)=>{
    isGlyn?updGC(glynCats.map(c=>c.id===id?{...c,color}:c)):updC(cats.map(c=>c.id===id?{...c,color}:c));
  };
  // Flip a standing bill between one fixed amount and a per-month amount.
  const setVariable=(billId,on,isGlyn)=>{
    const apply=b=>{
      if(b.id!==billId)return b;
      // (A regular bill's earlier amounts don't carry over either way.)
      if(on)return {...b,total:0,history:null,amounts:{...(b.amounts||{}),[selKey]:amountOf(b,selKey)}};
      const {amounts,...rest}=b;
      return {...rest,total:amountOf(b,selKey),amounts:null,history:null};
    };
    isGlyn?updGB(glynBills.map(apply)):updSB(sharedBills.map(apply));
    haptic();
  };
  const renCat=(id,name,isGlyn)=>{isGlyn?updGC(glynCats.map(c=>c.id===id?{...c,name}:c)):updC(cats.map(c=>c.id===id?{...c,name}:c));};
  const drop=(catId,isGlyn)=>{
    if(dragBill.current==null)return;
    if(isGlyn){const bc={...glynBillCats};catId===null?delete bc[dragBill.current]:(bc[dragBill.current]=catId);updGBC(bc);}
    else{const bc={...billCats};catId===null?delete bc[dragBill.current]:(bc[dragBill.current]=catId);updBC(bc);}
    dragBill.current=null;setDragOver(null);
  };

  const showUndoToast=(msg,undo)=>{
    if(toastTimer.current)clearTimeout(toastTimer.current);
    setToast({msg,undo});
    toastTimer.current=setTimeout(()=>setToast(null),5000);
  };
  const assignCat=(billId,catId,isGlyn)=>{
    if(isGlyn){const bc={...glynBillCats};catId==null?delete bc[billId]:(bc[billId]=catId);updGBC(bc);}
    else{const bc={...billCats};catId==null?delete bc[billId]:(bc[billId]=catId);updBC(bc);}
  };
  const renameBill=(billId,name,isGlyn)=>{
    if(isGlyn) updGB(glynBills.map(b=>b.id===billId?{...b,name}:b));
    else updSB(sharedBills.map(b=>b.id===billId?{...b,name}:b));
  };
  const settleSignedOf=(s)=>s.payer==="glyn"?Number(s.amount):-Number(s.amount);
  const addSettlement=()=>{
    const amt=parseFloat(settleForm.amount);
    if(isNaN(amt)||amt<=0)return;
    const me=isOwner?"glyn":"hollie";
    const them=isOwner?"hollie":"glyn";
    const payer=settleForm.mine?me:them;
    const entry={id:Date.now(),kind:settleForm.kind,payer,amount:amt,note:settleForm.note.trim(),entry_date:settleForm.date||localISO(),created_by:user?user.id:null};
    setSettlements([entry,...settlements]);
    if(user)trackSave(db.upsertSettlement(entry));
    haptic();
    setSettleOpen(false);
    setSettleForm({kind:"charge",mine:true,amount:"",note:"",date:""});
  };
  const delSettlement=(id)=>{
    const entry=settlements.find(s=>s.id===id);
    const prev=settlements;
    setSettlements(settlements.filter(s=>s.id!==id));
    if(user)trackSave(db.deleteSettlement(id));
    showUndoToast("Entry deleted",()=>{setSettlements(prev);if(user&&entry)trackSave(db.upsertSettlement(entry));});
  };

  const giftYear=new Date().getFullYear();
  const nextBirthday=(dob)=>{
    if(!dob)return null;
    const d=new Date(dob+"T00:00:00");
    if(isNaN(d.getTime()))return null;
    const today=new Date();today.setHours(0,0,0,0);
    let next=new Date(today.getFullYear(),d.getMonth(),d.getDate());
    if(next<today)next=new Date(today.getFullYear()+1,d.getMonth(),d.getDate());
    const days=Math.round((next-today)/86400000);
    return {days,next,turning:next.getFullYear()-d.getFullYear()};
  };
  const saveGift=()=>{
    const name=giftForm.name.trim();
    if(!name)return;
    const existing=giftForm.id?gifts.find(g=>g.id===giftForm.id):null;
    const g={
      ...(existing||{}),
      id:giftForm.id||Date.now(),
      name,
      dob:giftForm.dob||null,
      notes:existing?existing.notes:"",   // the old notes and cost are kept but no longer shown
      cost:existing?existing.cost:0,
      bought:giftBoughtWith(existing&&existing.bought,giftYear,{birthday:{what:giftForm.bWhat,cost:giftForm.bCost},christmas:{what:giftForm.cWhat,cost:giftForm.cCost}}),
      birthday_year:existing?existing.birthday_year:null,
      christmas_year:existing?existing.christmas_year:null,
    };
    setGifts(giftForm.id?gifts.map(x=>x.id===g.id?g:x):[...gifts,g]);
    if(user)trackSave(db.upsertGift(g));
    haptic();
    setGiftOpen(false);
    setGiftForm({id:null,name:"",dob:"",bWhat:"",bCost:"",cWhat:"",cCost:""});
  };
  const toggleGift=(id,field)=>{   // field: "birthday_year" | "christmas_year"
    const g=gifts.find(x=>x.id===id);if(!g)return;
    const done=g[field]===giftYear;
    const ng={...g,[field]:done?null:giftYear};
    setGifts(gifts.map(x=>x.id===id?ng:x));
    if(user)trackSave(db.upsertGift(ng));
    haptic();
  };
  const delGift=(id)=>{
    const g=gifts.find(x=>x.id===id);
    const prev=gifts;
    setGifts(gifts.filter(x=>x.id!==id));
    if(user)trackSave(db.deleteGift(id));
    setGiftOpen(false);
    showUndoToast("Person removed",()=>{setGifts(prev);if(user&&g)trackSave(db.upsertGift(g));});
  };

  const schedWhenLabel=(sb)=>{
    const ms=(Array.isArray(sb.months)?sb.months:[]).slice().sort((a,b)=>a-b);
    const names=ms.map(m=>MONTHS[m-1]).join(", ");
    return sb.freq==="once"?`One-off · ${names} ${sb.year||""}`:`Every year · ${names||"—"}`;
  };
  const saveSchedBill=()=>{
    if(!schedForm)return;
    const name=(schedForm.name||"").trim();
    if(!name)return;
    // "Every month" turns a scheduled bill into a standing one: add it to the
    // monthly list and drop the scheduled record.
    if(schedForm.freq==="month"&&schedForm.scope!=="income"){
      const total=parseFloat(schedForm.total)||0;
      const sv=parseFloat(schedForm.splitValue);
      const splitMode=schedForm.scope==="shared"&&schedForm.splitMode&&!(total<0&&schedForm.splitMode==="fixed")?schedForm.splitMode:null;
      if(schedForm.scope==="shared"){
        updSB([...sharedBills,{id:Date.now(),name,total,splitMode,splitValue:splitMode&&isFinite(sv)?sv:null}]);
      }else{
        updGB([...glynBills,{id:Date.now(),name,total}]);
      }
      if(schedForm.id){
        setScheduledBills(prev=>prev.filter(x=>x.id!==schedForm.id));
        if(user)trackSave(db.deleteScheduledBill(schedForm.id));
      }
      haptic();
      setSchedForm(null);
      return;
    }
    if(!schedForm.months.length)return;
    const existing=schedForm.id?scheduledBills.find(b=>b.id===schedForm.id):null;
    const row={
      id:schedForm.id||Date.now(),
      name,
      total:parseFloat(schedForm.total)||0,
      // "fixed £" is meaningless on a negative adjustment - drop it back to 50/50
      split_mode:schedForm.scope==="shared"&&!((parseFloat(schedForm.total)||0)<0&&schedForm.splitMode==="fixed")?(schedForm.splitMode||null):null,
      split_value:schedForm.scope==="shared"&&schedForm.splitMode&&!((parseFloat(schedForm.total)||0)<0&&schedForm.splitMode==="fixed")&&isFinite(parseFloat(schedForm.splitValue))?parseFloat(schedForm.splitValue):null,
      scope:schedForm.scope,
      owner:existing?existing.owner:myId,
      freq:schedForm.freq,
      months:schedForm.freq==="once"?[schedForm.months[0]]:schedForm.months.slice().sort((a,b)=>a-b),
      year:schedForm.freq==="once"?(schedForm.year||schedNowYear):null,
    };
    setScheduledBills(schedForm.id?scheduledBills.map(b=>b.id===row.id?row:b):[...scheduledBills,row]);
    if(user)trackSave(db.upsertScheduledBill(row));
    haptic();
    setSchedForm(null);
  };
  const delSchedBill=(id)=>{
    const b=scheduledBills.find(x=>x.id===id);
    const prev=scheduledBills;
    setScheduledBills(scheduledBills.filter(x=>x.id!==id));
    if(user)trackSave(db.deleteScheduledBill(id));
    setSchedForm(null);
    showUndoToast("Scheduled bill removed",()=>{setScheduledBills(prev);if(user&&b)trackSave(db.upsertScheduledBill(b));});
  };

  // Same contents as the cloud backups, as a file.
  const exportData=async()=>{
    const data=await buildBackupData();
    const blob=new Blob([JSON.stringify(data,null,2)],{type:"application/json"});
    const url=URL.createObjectURL(blob);
    const a=document.createElement("a");
    a.href=url;a.download="vaulted-backup-"+localISO()+".json";
    a.click();URL.revokeObjectURL(url);
  };

  // Restore a backup (cloud or file). Everything is written back to the database,
  // not just shown on screen, so it's still there after a reload.
  const restoreFromData=async d=>{
    if(!d||typeof d!=="object"||!(d.history||d.sharedBills||d.glynBills))throw new Error("Not a Vaulted backup");
    if(Array.isArray(d.history)&&user){
      const incoming=d.history.map(p=>({...p,month:normaliseMonth(p.month)})).filter(p=>p.month);
      const keep=new Set(incoming.map(p=>p.month));
      setHistory(sortH(incoming));
      await trackSave(()=>db.upsertPayslips(user.id,incoming));
      for(const p of history) if(!keep.has(p.month)) await trackSave(()=>db.deletePayslip(user.id,p.month));
    }
    if(Array.isArray(d.sharedBills))updSB(d.sharedBills,true);
    if(Array.isArray(d.glynBills))updGB(d.glynBills,true);
    if(d.partnerPersonalBills)await restorePartnerBills(d.partnerPersonalBills);
    if(d.settlements)await restoreSettlements(d.settlements);
    if(d.gifts)await restoreGifts(d.gifts);
    if(d.scheduledBills)await restoreScheduledBills(d.scheduledBills);
    restoreCats(d);
    if(d.calcInputs){const c=applyPeriodRollover(d.calcInputs);setCi(c);if(user)trackSave(db.saveAppSettings(user.id,{calc_inputs:c}));}
    if(d.notes)updNotes(d.notes);
    if(d.leaveLogs)await restoreLeaveLogs(d.leaveLogs);
    if(d.leaveSettings&&user){setLeaveSettings(d.leaveSettings);trackSave(db.saveLeaveSettings(user.id,d.leaveSettings));}
    if(d.scenarios)await restoreScenarios(d.scenarios);
    if(d.tierOverride!==undefined)saveTierOverride(Number.isInteger(d.tierOverride)?d.tierOverride:null);
    if(d.movePlan&&typeof d.movePlan==="object")savePlan(()=>d.movePlan);
  };

  const importData=e=>{
    const file=e.target.files[0];if(!file)return;
    const reader=new FileReader();
    reader.onload=async ev=>{
      try { await restoreFromData(JSON.parse(ev.target.result)); setImportMsg("✓ Data restored"); }
      catch(err){ setImportMsg("⚠ Invalid backup file"); }
    };
    reader.readAsText(file);
    e.target.value="";
  };

  // Timesheet calculation helpers
  const parseHM = str => {
    // Parse "8h 15m", "9h 19m", "8h", "45m" etc into decimal hours
    const hMatch = str.match(/(\d+)h/);
    const mMatch = str.match(/(\d+)m/);
    const h = hMatch ? parseInt(hMatch[1]) : 0;
    const m = mMatch ? parseInt(mMatch[1]) : 0;
    return Math.round((h + m / 60) * 100) / 100;
  };

  // Normalise whatever JLI puts in the Holiday column into a standard value.
// Returns: { isHoliday: bool, isHalf: bool, rawValue: string }
// Designed to handle format changes without code updates.
function normaliseHoliday(val) {
  if (!val || val.trim() === "" || val.trim() === "-") return { isHoliday: false, isHalf: false, isPartialHol: false, holHrs: 0, rawValue: val || "" };
  const v = val.trim().toLowerCase();
  // Detect time-duration partial holiday (e.g. "2h 45m", "1h 30m") — these are
  // hours-taken values on a day where some work was also done, not a full/half day flag.
  const partialMatch = v.match(/^(\d+)h\s*(\d+m)?$/);
  if (partialMatch) {
    const h = parseInt(partialMatch[1]) || 0;
    const m = parseInt((partialMatch[2] || "0m").replace("m", "")) || 0;
    const holHrs = Math.round((h + m / 60) * 100) / 100;
    return { isHoliday: false, isHalf: false, isPartialHol: true, holHrs, rawValue: val.trim() };
  }
  // Half day signals (non-numeric flags)
  const isHalf = v.includes("half") || v === "0.5" || v === "4h" || v.includes("am") || v.includes("pm") || v.includes("morning") || v.includes("afternoon");
  return { isHoliday: true, isHalf, isPartialHol: false, holHrs: isHalf ? STD_DAY_HRS / 2 : STD_DAY_HRS, rawValue: val.trim() };
}

const calcTimesheetTotals = days => {
    let stdHrs = 0, otHrs = 0, weekendOtHrs = 0;
    const STD = 8.25; // 8h 15m
    days.forEach(d => {
      if (d.holiday && d.holiday !== "") return; // skip holiday rows for hour totals
      const hrs = parseHM(d.hours);
      const dayLower = d.day.toLowerCase();
      const isWeekend = dayLower.startsWith("sat") || dayLower.startsWith("sun");
      if (isWeekend) {
        weekendOtHrs += hrs;
      } else {
        if (hrs <= STD) {
          stdHrs += hrs;
        } else {
          stdHrs += STD;
          otHrs += Math.round((hrs - STD) * 100) / 100;
        }
      }
    });
    return {
      stdHrs: Math.round(stdHrs * 100) / 100,
      otHrs: Math.round(otHrs * 100) / 100,
      weekendOtHrs: Math.round(weekendOtHrs * 100) / 100,
    };
  };

  const handleTimesheetUpload = async e => {
    const files = Array.from(e.target.files); if (!files.length) return;
    setTsUploading(true); setTsResults([]); setTsPending(null);
    const allDays = [];
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      setTsProgress(`Reading image ${i + 1} of ${files.length}...`);
      try {
        const b64 = await new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result.split(",")[1]); r.onerror = rej; r.readAsDataURL(file); });
        const isPdf = file.type === "application/pdf" || file.name.endsWith(".pdf");
        const mediaType = file.type || "image/jpeg";
        const contentBlock = isPdf
          ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: b64 } }
          : { type: "image", source: { type: "base64", media_type: mediaType, data: b64 } };
        const { data } = await askClaude({
            ...AI_READ, max_tokens: 2000,
            messages: [{ role: "user", content: [
              contentBlock,
              { type: "text", text: 'This is a JLI work timesheet email. Extract each row as a JSON array. Return ONLY a JSON array, no other text:\n[{"date":"DD/MM","day":"Mon","hours":"8h 15m","holiday":""},{"date":"DD/MM","day":"Mon","hours":"0h 00m","holiday":"Full Day"}]\nRules:\n- Include ALL rows including weekends, holidays, and zero-hour days\n- "holiday" field: copy the EXACT text from the Holiday column. If the column is empty or shows "-", use "" (empty string). Do NOT normalise or reword it -- preserve whatever text JLI put there (e.g. "Full Day", "Half Day", "Annual Leave", "AL", "H", "0.5" etc)\n- Holiday rows typically have "-" for In/Out and "0h 00m" for hours\n- Use the hours column value exactly as shown' }
            ]}]
          }, "timesheet");
        const days = aiJson(aiText(data), "array");
        allDays.push(...days);
        setTsResults(prev => [...prev, { ok: true, file: file.name, days }]);
      } catch (err) {
        setTsResults(prev => [...prev, { ok: false, file: file.name, err: err.message }]);
      }
    }
    if (allDays.length > 0) {
      const totals = calcTimesheetTotals(allDays);
      setTsPending({ days: allDays, totals });
    }
    setTsProgress(null);
    setTsUploading(false);
    e.target.value = "";
  };

  // A manual upload goes through exactly the same steps as an auto-import,
  // added to the copy saved online.
  const confirmTimesheet = async () => {
    if (!tsPending) return;
    const saved = user ? await db.getAccumulator(user.id) : null;
    const ok = saved !== undefined && await applyTimesheetDays(tsPending.days, null, null, saved ? saved.data : null);
    if (!ok) { setTsMsg("⚠️ Couldn't save — check your signal and tap Apply again"); setTimeout(() => setTsMsg(""), 5000); return; }
    setTsPending(null);
  };

  const resetTimesheet = () => {
    const empty = { otHrs: 0, weekendOtHrs: 0, weeks: [], days: [], lastUpload: null };
    accumulatedRef.current = empty;
    accWrites.current++;
    setAccumulated(empty);
    if (user) db.saveAccumulator(user.id, empty, null).catch(()=>{});
    setTsPending(null);
  };

  const card={background:"#141824",borderRadius:10,border:"1px solid #1e2535",padding:"14px 12px"};
  const hdr={fontSize:11.5,color:SUBTEXT,fontWeight:700,letterSpacing:1,textTransform:"uppercase",marginBottom:6};
  const inp={background:"#1e2535",border:"1px solid #2a3050",borderRadius:6,color:"#e8eaf0",fontSize:13.5,padding:"8px 10px",width:"100%",boxSizing:"border-box"};
  const numI={...inp,textAlign:"right",fontWeight:700};
  const row={display:"flex",justifyContent:"space-between",padding:"8px 0",borderBottom:"1px solid #1a1f2e",fontSize:13};

  const allSorted=useMemo(()=>sortH(history),[history]);
  const missingMonths=useMemo(()=>getMissingMonths(history),[history]);

  const [nowTick, setNowTick] = useState(Date.now());
  React.useEffect(() => {
    // Update every hour to keep the payday countdown accurate
    const timer = setInterval(() => setNowTick(Date.now()), 60 * 60 * 1000);
    return () => clearInterval(timer);
  }, []);

  // Budget bills against Monzo: which payment pays each bill (matched automatically unless
  // you've picked one) and how each stands this month. "od" = an Overdraft bill, cleared by
  // the wage. Keys: "s:<id>" shared bills, "g:<id>" your own.
  const bankMatch=useMemo(()=>{
    if(!bankPrefs||!bank.accounts.length||!bank.txns.length)return null;   // links not loaded: no ticks rather than wrong ones
    const now=new Date(nowTick);
    const personal=bank.accounts.filter(a=>a.type==="uk_retail");
    const pIds=personal.map(a=>a.account_id);
    const jIds=bank.accounts.filter(a=>a.type==="uk_retail_joint").map(a=>a.account_id);
    const groups=payeeGroups(bank.txns,bank.pots,now);
    // Payees you pay by hand on payday from your own account (Lloyds, Ocean, Flex) go by payday (v1.31.0).
    for(const g of groups.values())if(pIds.includes(g.accountId)&&paidOnPayday(g)){g.payday=true;g.rule="p";}
    const links=bankPrefs.links||{};
    const mk=monthKeyOf(now.getFullYear(),now.getMonth()+1);
    const all=[...sharedBills.map(b=>({ref:"s:"+b.id,b,shared:true})),...glynBills.map(b=>({ref:"g:"+b.id,b,shared:false}))];
    const isOd=x=>!x.shared&&isVariable(x.b)&&/\boverdraft\b/i.test(x.b.name||"")&&personal.length>0;
    // An Overdraft is cleared by a wage, so it counts in the month that wage pays for: the last
    // payday's month (what its wage cleared) and the next payday's (how far overdrawn now).
    const odMonths=[...new Set([fundMonthKey(payCycle(now).start),fundMonthKey(upcomingPayday(now))])];
    const penceIn=(b,k)=>isVariable(b)?null:Math.round(amountOf(b,k)*100);   // what a regular bill is in a month
    const penceOf=b=>penceIn(b,mk);
    // Payees you've picked for a bill (that still exists) aren't matched to another one.
    const taken=new Set(all.map(x=>links[x.ref]&&links[x.ref].k).filter(k=>k&&groups.has(k)));
    const auto=autoLinks(all.filter(x=>!links[x.ref]&&!isOd(x)).map(x=>({ref:x.ref,name:x.b.name,pence:penceOf(x.b),
      home:x.shared&&jIds.length?jIds:pIds})),new Map([...groups].filter(([k])=>!taken.has(k))));
    const byRef={};
    // Payees a bill already has (picked or matched), so a company's Direct Debits only join a
    // card-payment link when no other bill has them (linkKeys).
    const used=new Set([...taken,...[...auto.values()].flatMap(a=>a.keys)]);
    for(const x of all){
      const man=links[x.ref];
      let kind=null,keys=[],isAuto=false;
      if(man&&man.k==="none")kind="none";
      else if((man&&man.k==="od")||(!man&&isOd(x))){kind="od";isAuto=!man;}
      else if(man&&man.k){kind="tx";keys=linkKeys(man.k,groups,used);keys.forEach(k=>used.add(k));}
      else{const a=auto.get(x.ref);if(a){kind="tx";keys=a.keys;isAuto=true;}}
      // Linked to a pot, or to a payee that's gone quiet, while its own payee now pays it straight from
      // the account (Disney, off the Bills pot): it follows that payee (v1.31.0).
      let moved=null;
      if(kind==="tx"){
        const gs=keys.map(k=>groups.get(k)).filter(Boolean);
        const quiet=gs.every(g=>!g.main.length||now.getTime()-txWhen(g.main[g.main.length-1]).getTime()>45*DAY_MS);
        if(gs.some(g=>g.pot)||quiet){
          const d=directPayee({name:x.b.name,pence:penceOf(x.b),home:x.shared&&jIds.length?jIds:pIds},groups,now,used);
          if(d&&!keys.includes(d.key)){
            moved=gs.length?(gs[0].pot?gs[0].name+" pot":gs[0].name):(man&&man.n)||"the old payee";
            keys=[d.key];isAuto=true;used.add(d.key);
          }
        }
      }
      let status=null,odFills=null;
      if(kind==="tx")status=billStatus(keys,groups,mk,penceOf(x.b),now);
      else if(kind==="od"&&personal[0]){
        status=overdraftStatus(bank.txns,personal[0],mk,now);   // this month's tick
        odFills=odMonths.map(k=>[k,k===mk?status:overdraftStatus(bank.txns,personal[0],k,now)]);
      }
      const g=keys.length?groups.get(keys[0]):null;
      const name=kind==="od"?"How far overdrawn":g?(g.pot?"Into "+g.name+" pot":g.name):man&&man.n?man.n:null;
      byRef[x.ref]={kind,keys,auto:isAuto,status,name,accountId:g?g.accountId:null,joint:!!(g&&jIds.includes(g.accountId)),odFills,moved};
    }
    // Bills paid into the same pot (the Bills pot, say) tick together when it's topped up, then
    // each as it leaves the pot.
    const pots=potGroupTicks(all.filter(x=>byRef[x.ref].kind==="tx"&&byRef[x.ref].keys.length).map(x=>{
      const pence=penceOf(x.b);
      return {ref:x.ref,name:x.b.name,pence,month:pence!=null?pence:Math.round((Number((x.b.amounts||{})[mk])||0)*100),key:byRef[x.ref].keys[0],status:byRef[x.ref].status};
    }),groups,bank.potHist||[],bank.txns,mk,now);
    for(const [ref,st] of pots.status)byRef[ref].status=st;
    // Each bill's standing in the months this pay month spans (for What's really left), worked out
    // the same way: its own payments, then bills paid into the same pot together.
    const statusIn=k=>{
      const own=new Map(),list=[];
      for(const x of all){
        const r=byRef[x.ref];
        if(r.kind!=="tx"||!r.keys.length)continue;
        const pence=penceIn(x.b,k);
        own.set(x.ref,billStatus(r.keys,groups,k,pence,now));
        list.push({ref:x.ref,name:x.b.name,pence,month:pence!=null?pence:Math.round((Number((x.b.amounts||{})[k])||0)*100),key:r.keys[0],status:own.get(x.ref)});
      }
      for(const [ref,s] of potGroupTicks(list,groups,bank.potHist||[],bank.txns,k,now).status)own.set(ref,s);
      return own;
    };
    const cyc=payCycle(now),lastDay=new Date(cyc.next.getFullYear(),cyc.next.getMonth(),cyc.next.getDate()-1);
    const st={};
    for(const d of [cyc.start,lastDay]){const k=monthKeyOf(d.getFullYear(),d.getMonth()+1);if(!st[k])st[k]=statusIn(k);}
    return {byRef,groups,mk,potUnmatched:pots.unmatched,cyc:{start:cyc.start,next:cyc.next,st}};
  },[bank,bankPrefs,sharedBills,glynBills,nowTick]);
  // Application balances count down as payments go out (v1.34.3): for each balance typed on a bill
  // Monzo sees (a joint bill, or one of Glyn's own), his phone adds up the payments to its payee since
  // then and shares the running total (move_plan.app.paid: {at, sum, n, last}), so Hollie's phone shows
  // the same. Payments after "last" are added, so ones that leave the four months held still count.
  useEffect(()=>{
    if(!isOwner||!myId||!movePlan||moveMissing||dataLoading||!bankMatch)return;
    const a=movePlan.app||{}, debts=a.debts||{}, paid=a.paid||{}, mine="p:"+myId+":";
    const next={};let changed=false;
    for(const [key,d] of Object.entries(debts)){
      if(!d||d.bal==null||!d.at)continue;
      const was=paid[key]&&paid[key].at===d.at?paid[key]:null;
      const ref=key.startsWith("s:")?key:key.startsWith(mine)?"g:"+key.slice(mine.length):null;
      const m=ref?bankMatch.byRef[ref]:null;
      const keys=m&&m.kind==="tx"&&Array.isArray(m.keys)?m.keys:[];
      if(!keys.length){if(was)next[key]=was;continue;}   // not one Monzo sees now: keep what's counted
      const base=was||{at:d.at,sum:0,n:0,last:d.at};
      const since=Date.parse(base.last);
      const txs=[...new Map(keys.flatMap(k=>{const g=bankMatch.groups.get(k);return g&&!g.pot?g.txs:[];})
        .filter(t=>txWhen(t).getTime()>since).map(t=>[t.tx_id,t])).values()];
      if(!txs.length){next[key]=base;if(!was)changed=true;continue;}
      next[key]={at:d.at,sum:Math.round((base.sum+txs.reduce((t,x)=>t-Number(x.amount),0)/100)*100)/100,n:base.n+txs.length,
        last:new Date(Math.max(...txs.map(t=>txWhen(t).getTime()))).toISOString()};
      changed=true;
    }
    if(Object.keys(paid).some(k=>!next[k]))changed=true;   // balances cleared or typed again
    if(!changed)return;
    savePlan(p=>({...p,app:{...(p.app||{}),paid:next}}));
  });
  const nowMkBank=(()=>{const d=new Date(nowTick);return monthKeyOf(d.getFullYear(),d.getMonth()+1);})();
  // How a bill stands this month: live on the phone with the Monzo link, or, for shared bills,
  // what Glyn's phone last shared.
  // When a bill goes out (a rule for ruleDate), from its Monzo payment: this phone's link, or for
  // shared bills, what Glyn's phone shared. null if it isn't matched to a payment.
  const billRule=(ref)=>{
    if(bankMatch){
      const m=bankMatch.byRef[ref];
      const g=m&&m.kind==="tx"&&m.keys.length?bankMatch.groups.get(m.keys[0]):null;
      return g&&g.rule?g.rule:null;
    }
    const t=ref.startsWith("s:")&&bankSummary&&bankSummary.ticks?bankSummary.ticks[ref]:null;
    return t?(t.dr||(t.dd?"c"+t.dd:null)):null;
  };
  const billTick=(ref)=>{
    if(bankMatch){const m=bankMatch.byRef[ref];return m?m.status:null;}
    if(ref.startsWith("s:")&&bankSummary&&bankSummary.mk===nowMkBank&&bankSummary.ticks){
      const t=bankSummary.ticks[ref];
      if(!t)return null;
      const d=t.d?new Date(t.d+"T12:00:00"):null;
      return {state:t.s,date:d,last:t.s==="none"?d:null,amount:Number(t.a)||0,n:t.n||1,pot:t.pot||null,via:t.via||null,approx:!!t.x,short:Number(t.sh)||0,group:!!t.g};
    }
    return null;
  };
  // Bills with nothing matched and not set aside as "don't track".
  const unlinkedBills=bankMatch?[...sharedBills.map(b=>({ref:"s:"+b.id,b,shared:true})),...glynBills.map(b=>({ref:"g:"+b.id,b,shared:false}))]
    .filter(x=>{const m=bankMatch.byRef[x.ref];return m&&!m.kind;}):[];
  // Card payments straight from a pot that don't match any of its bills (a price that's changed).
  const potUnmatched=bankMatch?bankMatch.potUnmatched||[]:[];

  // Bills that vary (Lloyds, Ocean, Flex, Overdraft…) take this month's actual payment when their
  // amount is blank or £0, and keep up with it while it's still the figure Vaulted put in.
  // Flex (v1.32.0): its coming months come from Monzo Flex (flexForecast) and replace what's typed,
  // while the sums add up to Monzo's Flex balance; noted as Vaulted's, so each month's actual payment
  // takes over when it's collected.
  useEffect(()=>{
    if(!bankMatch||!bankPrefs||dataLoading)return;
    const mk=bankMatch.mk;
    const fills=bankPrefs.fills||{};
    const noted={};
    const fx=isOwner&&flex?flexForecast(flex.txns,flex.balance,new Date(nowTick)):null;
    const nextMk=k=>{const [y,m]=k.split("-").map(Number);const d=new Date(y,m,1);return monthKeyOf(d.getFullYear(),d.getMonth()+1);};
    const [fy0,fm0]=mk.split("-").map(Number),kd=new Date(fy0,fm0-2,1),keepFrom=monthKeyOf(kd.getFullYear(),kd.getMonth()+1);
    const fill=(list,prefix,shared)=>{
      let changed=false;
      const next=list.map(b=>{
        if(!isVariable(b))return b;
        const ref=prefix+b.id,m=bankMatch.byRef[ref];
        if(!m)return b;
        if(shared&&m.auto&&!m.joint)return b;   // a shared bill only takes the joint account's payments
        // An Overdraft fills the months its wages pay for (odFills); anything else, this month.
        let amounts=b.amounts,mine=null;
        for(const [k,st] of m.odFills||[[mk,m.status]]){
          // Paid this month, or (Overdraft) how far overdrawn the account is now.
          if(!st||!(st.state==="paid"||st.state==="live"))continue;
          const val=Math.round(st.amount)/100;
          const cur=amounts[k],was=fills[ref]&&fills[ref][k];
          const blank=cur===undefined||cur===null||Number(cur)===0;
          if(blank&&!(val>0))continue;   // nothing to fill in
          if(!blank&&!(was!=null&&Number(cur)===Number(was)))continue;   // typed by you: left alone
          if(Number(cur)===val)continue;
          amounts={...amounts,[k]:val};
          mine={...(mine||fills[ref]||{}),[k]:val};
        }
        if(fx&&fx.ok&&!shared&&(m.keys||[]).some(x=>x.endsWith("|flex"))){
          for(let i=0,k=fx.from;i<4;i++,k=nextMk(k)){
            const val=(fx.months[k]||0)/100,differs=Number(amounts[k]??NaN)!==val;
            if(differs)amounts={...amounts,[k]:val};
            if(differs||(mine||fills[ref]||{})[k]!==val)mine={...(mine||fills[ref]||{}),[k]:val};
          }
        }
        if(!mine)return b;
        Object.keys(mine).filter(k=>k<keepFrom).forEach(k=>{delete mine[k];});   // last month on will do
        noted[ref]=mine;changed=true;
        return {...b,amounts};
      });
      return changed?next:null;
    };
    const g=fill(glynBills,"g:",false),s=fill(sharedBills,"s:",true);
    if(g)updGB(g,true);
    if(s)updSB(s,true);
    if(Object.keys(noted).length)updateBankPrefs(p=>({fills:{...(p.fills||{}),...noted}}));
  });

  // Glyn's phone shares, for Hollie: how the shared bills stand this month (joint-account payments,
  // or ones he picked) and the house pots' total, with when the figures came from Monzo (src).
  // Each phone compares with what it last sent itself, so two of Glyn's devices can't keep
  // answering each other, and none overwrites newer figures from another. It's re-sent when
  // something changes or the figures are 3+ hours newer; unlinking takes it back.
  useEffect(()=>{
    if(!isOwner||!user||dataLoading)return;
    const cur=bankSummary||null;
    const sent=summarySent.current;
    if(sent&&sent.retry&&Date.now()<sent.retry)return;   // the last write failed: wait a bit
    if(bank.link&&bank.link.linked===false){
      if(cur&&(!cur.by||cur.by===user.id)&&!(sent&&sent.key==="cleared"))sendSummary(null,"cleared",null);
      return;
    }
    if(!bankMatch||!bankPrefs||!sharedOk.current)return;   // nothing (or not everything) loaded: leave what's there
    const ticks={};
    for(const b of sharedBills){
      const m=bankMatch.byRef["s:"+b.id]||{};
      const st=m.status;
      if(!st||(m.auto&&!m.joint))continue;
      const t={s:st.state};
      const when=st.date||st.last;
      if(when)t.d=localISO(new Date(when));
      if(st.state==="paid"){t.a=Math.round(st.amount);t.n=st.n;}
      if(st.pot&&m.joint)t.pot=st.pot;
      if(st.via&&m.joint)t.via=st.via;
      if(st.approx)t.x=1;
      if(st.group)t.g=1;   // (a pot's shortfall isn't shared: it can count your own bills)
      const g0=m.keys&&m.keys.length?bankMatch.groups.get(m.keys[0]):null;
      if(g0&&g0.rule)t.dr=g0.rule;   // when it goes out, for the Budget's dates
      ticks["s:"+b.id]=t;
    }
    const ids=bankPrefs.house_pots||[];
    const hp=bank.pots.filter(p=>ids.includes(p.pot_id));
    // pay: who's paid into the joint account around the last and next paydays (no amounts), so
    // Hollie's Budget moves on to the next month at the same time.
    // left: the joint account's What's really left, for Hollie's Budget tab. Your own bills paid from
    // it show as "Glyn's bill"; your personal account isn't shared.
    const jr=bankLeft&&bankLeft.rows.find(r=>r.type==="uk_retail_joint");
    const nm=it=>String(it.key||"").startsWith("g:")?"Glyn's bill":it.name;
    const left=jr?{next:localISO(bankLeft.next),balance:jr.balance,dueTotal:jr.dueTotal,left:jr.left,comeTotal:jr.comeTotal,
      come:jr.come.map(c=>({who:c.who==="you"?"Glyn":c.who,amount:c.amount})),unlisted:jr.unlisted||0,taken:jr.taken.map(nm),
      due:jr.due.map(d=>({n:nm(d),a:d.amount,d:d.due?localISO(d.due):null,...(d.late?{l:1}:{}),...(d.pot?{p:d.pot}:{})})),
      short:jr.shortAt?{n:nm(jr.shortAt),a:jr.shortAt.amount,d:jr.shortAt.due?localISO(jr.shortAt.due):null}:null}:null;
    // joint: who's paid into the joint account this payday, against the shares; pots: the joint pots.
    const joint=jointPay?{payday:localISO(jointPay.payday),month:localISO(jointPay.month),glyn:jointPay.glyn,hollie:jointPay.hollie,
      want:jointPay.want,late:jointPay.late?1:0}:null;
    // ahead: from a week before payday, who's paid in for the coming one so far (v1.30.0).
    const ahead=jointAheadPay?{payday:localISO(jointAheadPay.payday),glyn:jointAheadPay.glyn,hollie:jointAheadPay.hollie}:null;
    const pots=jointPots?jointPots.map(p=>({n:p.name,b:p.balance})):null;
    const body={v:1,by:user.id,mk:bankMatch.mk,ticks,house:hp.length?{total:hp.reduce((s,p)=>s+(Number(p.balance)||0),0),n:hp.length}:null,
      pay:ownPay?ownPay.pay:null,left,joint,ahead,pots};
    const src=bank.accounts.reduce((m,a)=>!m||(a.updated_at&&Date.parse(a.updated_at)>Date.parse(m))?a.updated_at:m,null);
    const key=stableJson(body);
    const newer=s=>!s||(src&&Date.parse(src)-Date.parse(s)>3*3600000);
    const mine=cur&&cur.by===user.id;
    if(mine&&cur.src&&src&&Date.parse(cur.src)>Date.parse(src))return;   // another of your devices has newer figures
    if(mine&&stableJson({v:cur.v,by:cur.by,mk:cur.mk,ticks:cur.ticks,house:cur.house,pay:cur.pay,left:cur.left??null,joint:cur.joint??null,ahead:cur.ahead??null,pots:cur.pots??null})===key&&!newer(cur.src)){summarySent.current={key,src:cur.src};return;}
    if(sent&&sent.key===key&&!newer(sent.src))return;   // this phone already shared it (so no two phones can keep answering each other)
    sendSummary({...body,src,at:new Date().toISOString()},key,src);
  });

  // Joint account check: both payday transfers against your split (for the month the joint bills
  // they pay go out), and whether the joint account covers what's still to go.
  // A bill that varies and isn't filled in for that month yet counts at the payday month's amount.
  const splitFor=(yr,m,fallbackMk)=>{
    const mk=monthKeyOf(yr,m);
    let glyn=0,hollie=0;
    for(const b of sharedBills){
      const use=fallbackMk&&notSetFor(b,mk)?fallbackMk:mk;
      const s=billShares(withAmount(b,use));glyn+=s.glyn;hollie+=s.hollie;
    }
    for(const b of scheduledBills){
      const ms=Array.isArray(b.months)?b.months:[];
      if(b.scope!=="shared"||!ms.includes(m)||(b.freq==="once"&&(b.year||0)!==yr))continue;
      const s=schedShares(b);glyn+=s.glyn;hollie+=s.hollie;
    }
    return {glyn,hollie};
  };
  const setPaydayFor=(mk,iso)=>{
    const [y,m]=mk.split("-").map(Number);
    const next={...PAYDAY_SET};
    if(!iso||iso===localISO(usualPayday(y,m-1)))delete next[mk];else next[mk]=iso;
    PAYDAY_SET=next;setPaydays(next);setNowTick(Date.now());
    if(user)trackSave(db.savePaydays(next));
  };
  const jointPots=(()=>{
    if(!isOwner||!bank.accounts.length)return null;
    const jIds=bank.accounts.filter(a=>a.type==="uk_retail_joint").map(a=>a.account_id);
    return bank.pots.filter(p=>!p.deleted&&jIds.includes(p.account_id))
      .map(p=>({name:p.name,balance:Number(p.balance)||0})).sort((a,b)=>a.name.localeCompare(b.name));
  })();
  // Each share of a payday's joint transfer, in pence. It pays for the month after the payday (a bill
  // not set for that month counts at the payday month's amount). Both phones work it out the same way.
  const jointWant=pd=>{
    const nm=new Date(pd.getFullYear(),pd.getMonth()+1,1);
    const split=splitFor(nm.getFullYear(),nm.getMonth()+1,monthKeyOf(pd.getFullYear(),pd.getMonth()+1));
    return {month:nm,want:{glyn:Math.round(split.glyn*100),hollie:Math.round(split.hollie*100)}};
  };
  const jointNext=jointWindow(new Date(nowTick));
  const jointPay=(()=>{
    if(!isOwner||!bank.accounts.length)return null;
    const j=bank.accounts.find(a=>a.type==="uk_retail_joint");
    if(!j)return null;
    const now=new Date(nowTick);
    const cyc=jointNext.cyc;
    const {month:nm,want}=jointWant(cyc.start);
    const tr=paydayTransfers(bank.txns,j.account_id,cyc.start,now,want);   // top-ups to a share count
    return {jointId:j.account_id,payday:cyc.start,month:nm,glyn:tr.glyn,hollie:tr.hollie,
      want,late:now.getTime()-cyc.start.getTime()>3*DAY_MS};
  })();
  // From a week before payday: who's paid in for the coming one so far (the card's week-ahead view).
  // What's really left until payday still counts last payday's (jointPay).
  const jointAheadPay=(()=>{
    if(!jointPay||!jointNext.ahead)return null;
    const pd=jointNext.cyc.next;
    const {month,want}=jointWant(pd);
    const tr=paydayTransfers(bank.txns,jointPay.jointId,pd,new Date(nowTick),want);
    return {jointId:jointPay.jointId,payday:pd,month,glyn:tr.glyn,hollie:tr.hollie,want,late:false,ahead:true};
  })();
  // What's really left in each account before payday: the balance less the Budget bills still to
  // go out of it, plus any share not in the joint account yet.
  const bankLeft=(()=>{
    if(!bank.accounts.length||!bankMatch||!bankMatch.cyc)return null;
    const rows=budgetLeft({accounts:bank.accounts,
      bills:[...sharedBills.map(b=>({ref:"s:"+b.id,b,shared:true})),...glynBills.map(b=>({ref:"g:"+b.id,b,shared:false}))],
      sched:scheduledBills,match:bankMatch,txns:bank.txns,myId,pay:jointPay,now:new Date(nowTick)});
    const updated=bank.accounts.reduce((m,a)=>!m||(a.updated_at&&a.updated_at>m)?a.updated_at:m,null);
    return {rows,next:bankMatch.cyc.next,updated};
  })();
  // Hollie's phone: the joint account's What's really left, as Glyn's phone last shared it, until
  // the payday it runs to. Her own share still to come in reads as "you".
  const sharedLeft=(()=>{
    const L=!isOwner&&bankSummary&&bankSummary.left;
    if(!L||!L.next)return null;
    const next=new Date(L.next+"T00:00:00");
    if(!(next.getTime()>nowTick))return null;
    const row={id:"joint",type:"uk_retail_joint",label:BANK_LABEL.uk_retail_joint,balance:L.balance,dueTotal:L.dueTotal,left:L.left,
      comeTotal:L.comeTotal||0,come:(L.come||[]).map(c=>({...c,who:c.who==="Hollie"?"you":c.who})),unlisted:L.unlisted||0,
      taken:(L.taken||[]).map(n=>({name:n})),
      shortAt:L.short?{name:L.short.n,amount:L.short.a,due:L.short.d?new Date(L.short.d+"T12:00:00"):null}:null,
      due:(L.due||[]).map((d,i)=>({key:"j"+i,name:d.n,amount:d.a,due:d.d?new Date(d.d+"T12:00:00"):null,late:!!d.l,pot:d.p||null}))};
    return {rows:[row],next,updated:bankSummary.src||null};
  })();
  // Hollie's phone: who's paid in, as Glyn's phone last shared it; the shares from the Budget, like his.
  const sharedJoint=(()=>{
    const S=!isOwner&&bankSummary;
    if(!S||!sharedLeft)return null;
    const row=sharedLeft.rows[0];
    if(jointNext.ahead){
      const pd=jointNext.cyc.next,A=S.ahead&&S.ahead.payday===localISO(pd)?S.ahead:null;
      const {month,want}=jointWant(pd);
      return {payday:pd,month,glyn:A?Number(A.glyn)||0:0,hollie:A?Number(A.hollie)||0:0,want,late:false,ahead:true,row};
    }
    const J=S.joint;
    if(!J)return null;
    const pd=new Date(J.payday+"T00:00:00");
    return {payday:pd,month:new Date(J.month+"T00:00:00"),glyn:J.glyn,hollie:J.hollie,
      want:jointWant(pd).want,late:nowTick-pd.getTime()>3*DAY_MS,row};
  })();
  const sharedPots=!isOwner&&bankSummary&&Array.isArray(bankSummary.pots)?bankSummary.pots.map(p=>({name:p.n,balance:p.b})):null;
  const jointView=jointAheadPay||jointPay;
  const jointCheck=jointView&&bankLeft?{payday:jointView.payday,month:jointView.month,glyn:jointView.glyn,hollie:jointView.hollie,
    want:jointView.want,row:bankLeft.rows.find(r=>r.id===jointView.jointId),late:jointView.late,ahead:!!jointView.ahead}:null;
  // Home (v1.30.0): your share for the coming payday, or last payday's while yours isn't in yet.
  const myShare=(()=>{
    const me=isOwner?"glyn":"hollie";
    const S=!isOwner&&bankSummary;
    const cur=isOwner?jointPay:(S&&S.joint&&S.joint.payday===localISO(jointNext.cyc.start)?S.joint:null);
    const t=shareTarget(jointNext,cur,me);
    const {month,want}=jointWant(t.pd);
    if(!(want[me]>0))return null;
    const early=t.owe?null:isOwner?jointAheadPay:(S&&S.ahead&&S.ahead.payday===localISO(t.pd)?S.ahead:null);
    return {...t,month,want:want[me],got:early?Number(early[me])||0:0};
  })();

  const bankPay=useMemo(()=>{
    if(!isOwner||!bank.txns.length)return null;
    const personal=bank.accounts.filter(a=>a.type==="uk_retail").map(a=>a.account_id);
    const p=findPay(bank.txns,new Date(nowTick),personal.length?personal:null);
    if(!p||p.tx.tx_id===paySeen)return null;
    const payMonth=MONTHS[p.payday.getMonth()]+" "+p.payday.getFullYear();
    const slip=history.find(h=>h.month===payMonth);
    let est=null;
    try{
      // The same model as the payslip check: that month's paid hours from the timesheets, the
      // allowance the previous payslip said, and the Pay Calc's bonus (£200 until the payslip's in).
      const y=p.payday.getFullYear(),mi=p.payday.getMonth();
      const hrs=payrollHours([...monthlyTs.flatMap(t=>t.days||[]),...(accumulated.days||[])],payMonth);
      const prev=new Date(y,mi-1,1);
      const prevSlip=history.find(h=>h.month===MONTHS[prev.getMonth()]+" "+prev.getFullYear());
      const rate=getRateFor(payMonth);
      const e=calcPay({...hrs,bonus:Number(ci.bonus)||0,
        _allowanceOverride:prevSlip?allowanceAfter(prevSlip):effectiveAllowance,
        _rateOverride:{baseRate:rate.baseRate,otRate:rate.otRate,weekendOtRate:rate.weekendOtRate},
        _slThreshold:slThresholdFor(new Date(y,mi,28))});
      est={net:Math.round(e.net*100)/100,complete:hrs.complete};
    }catch(e){}
    return {id:p.tx.tx_id,when:new Date(p.tx.created),landed:pounds(p.tx.amount),payer:p.tx.counterparty||p.tx.merchant||p.tx.description||"",
      slipNet:slip?Number(slip.net):null,est};
  },[isOwner,bank.txns,bank.accounts,nowTick,paySeen,history,monthlyTs,accumulated.days,ci.bonus,effectiveAllowance]);

  // -- Claude credit (Glyn only): what's left of the balance he copied from the Anthropic Billing
  // page, less what every read since has cost, and a Dashboard reminder before it runs out.
  const [aiCredit,setAiCredit]=useState(null);   // {credit, rows, latest} once loaded
  const [aiHidden,setAiHidden]=useState(()=>{try{return JSON.parse(localStorage.getItem(SK.aiNotice)||"null");}catch(e){return null;}});
  const loadAiCredit=useCallback(async()=>{
    if(!user||!isOwner)return;
    try{
      const credit=await db.getAiCredit(user.id);
      const d=new Date(),monthStart=new Date(d.getFullYear(),d.getMonth(),1).toISOString();
      const since=credit&&new Date(credit.balance_at)<new Date(monthStart)?credit.balance_at:monthStart;
      const rows=await db.getAiUsageSince(since);
      const latest=rows[0]||await db.getAiUsageLatest();
      setAiCredit({credit,rows,latest,monthStart});
    }catch(e){}
  },[user,isOwner]);
  useEffect(()=>{
    if(!user||!isOwner||dataLoading)return;
    loadAiCredit();
    let t=null;
    const onUsed=()=>{clearTimeout(t);t=setTimeout(loadAiCredit,800);};
    window.addEventListener("vaulted-ai-used",onUsed);
    return()=>{clearTimeout(t);window.removeEventListener("vaulted-ai-used",onUsed);};
  },[user,isOwner,dataLoading,loadAiCredit]);
  const aiSummary=useMemo(()=>aiCreditSummary(aiCredit),[aiCredit,nowTick]);
  const aiNotice=isOwner&&aiSummary?aiSummary.notice:null;
  const aiNoticeShown=!!aiNotice&&!(aiHidden&&aiHidden.key===aiNotice.key&&Date.now()<aiHidden.until);
  const hideAiNotice=()=>{
    if(!aiNotice)return;
    const v={key:aiNotice.key,until:Date.now()+7*24*3600*1000};   // back in a week if it still applies
    setAiHidden(v);try{localStorage.setItem(SK.aiNotice,JSON.stringify(v));}catch(e){}
  };
  const [showDiagAi,setShowDiagAi]=useState(false);

  const slProgress=useMemo(()=>{
    const elapsed=new Date().getFullYear()-SL_START_YEAR;
    const total=SL_WRITEOFF_YEAR-SL_START_YEAR;
    return {elapsed,total,pct:Math.min(100,Math.round(elapsed/total*100)),yearsLeft:total-elapsed};
  },[]);

  const filteredHistory=useMemo(()=>{
    if(!payslipSearch.trim()) return [...history].reverse();
    const q=payslipSearch.toLowerCase();
    return [...history].reverse().filter(r=>r.month.toLowerCase().includes(q));
  },[history,payslipSearch]);

  // Auth loading
  if (authLoading) {
    return <div style={{minHeight:"100vh",background:"#0d0f14",display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",gap:16}}>
      <div style={{fontSize:42,opacity:0.7}}>🔐</div>
      <h1 style={{margin:0,fontSize:18,fontWeight:800,color:"#fff",letterSpacing:3}}><span style={{color:"#4a9eff"}}>V</span>AULTED</h1>
      <div style={{color:SUBTEXT,fontSize:12.5}}>Checking session...</div>
    </div>;
  }

  // Not logged in
  if (!user) {
    return <LoginScreen onLogin={u => setUser(u)} />;
  }

  // Two-step is on for this login and this phone hasn't had a code yet
  if (mfa.need) {
    return <TwoStepScreen factorId={mfa.factorId}
      onDone={()=>{setMfa(m=>({...m,need:false,skipped:false,level:"aal2"}));checkMfa();}}
      onSkip={()=>setMfa(m=>({...m,need:false,skipped:true}))}
      onSignOut={handleSignOut}/>;
  }

  // Data loading - show skeleton matching dashboard shape
  if (dataLoading || !mfa.checked) {
    const skBox = { background:"#141824", borderRadius:12, border:"1px solid #1e2535", animation:"pulse 1.5s ease-in-out infinite" };
    return (
      <div style={{minHeight:"100vh",background:"#0d0f14",color:"#e8eaf0",fontFamily:"'DM Sans','Segoe UI',sans-serif",paddingBottom:80}}>
        <style>{`@keyframes pulse { 0%,100% { opacity: 0.4; } 50% { opacity: 0.7; } }`}</style>
        <div style={{background:"linear-gradient(135deg,#1a1f2e,#0d1117)",borderBottom:"1px solid #1e2535",padding:"14px 14px 12px",position:"sticky",top:0,zIndex:10}}>
          <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:10}}>
            <h1 style={{margin:0,fontSize:20,fontWeight:800,color:"#fff",letterSpacing:3}}><span style={{color:"#4a9eff"}}>V</span>AULTED</h1>
            <div style={{color:"#4a9eff",fontSize:12.5,fontWeight:600}}>Loading...</div>
          </div>
        </div>
        <div style={{padding:"14px 12px"}}>
          <div style={{...skBox, height:80, marginBottom:14}}/>
          <div style={{display:"grid",gridTemplateColumns:"1fr 1fr 1fr",gap:8,marginBottom:14}}>
            <div style={{...skBox, height:62}}/>
            <div style={{...skBox, height:62}}/>
            <div style={{...skBox, height:62}}/>
          </div>
          <div style={{...skBox, height:140, marginBottom:14}}/>
          <div style={{...skBox, height:200}}/>
        </div>
      </div>
    );
  }


  const bankLinkInfo=bank.link&&bank.link.linked?bank.link:null;
  const bankAttention=!bankLinkInfo||!mfaAal2||linkSheet?null
    :bankLinkInfo.status==="reauth"?"Your Monzo link has stopped. Tap to link it again."
    :bankLinkInfo.status==="approve"&&!(bankLinkInfo.authorisedAt&&Date.now()-Date.parse(bankLinkInfo.authorisedAt)<20*60000)?"Monzo wants you to approve Vaulted again (it asks every 90 days). Tap to do it."
    :null;
  // Home's sections and Finance's tabs (the hidden ones too when Diag's "Show hidden tabs" is on).
  const financeTabs = isOwner ? FINANCE_TABS : PARTNER_FINANCE_TABS;
  const financeTabsShown = isOwner && showHiddenTabs ? [...FINANCE_TABS, ...HIDDEN_TABS] : financeTabs;
  const inFinance = financeTabsShown.includes(tab);
  const goTab = t => { haptic(); setTab(t); window.scrollTo(0, 0); };
  const todayIso = localISO(new Date(nowTick));
  const homePayday = (() => {
    const today = new Date(nowTick); today.setHours(0, 0, 0, 0);
    const date = upcomingPayday(new Date(nowTick));
    return { date, days: Math.round((date - today) / DAY_MS) };
  })();
  // Glyn's policies in their "time to act" window (quotes, renewal price, switching), soonest first,
  // and the next one due.
  const livePolicies = isOwner && policyList ? policyList.filter(p => !p.archived && p.end_date) : [];
  const policyActs = livePolicies.filter(p => policyStatus(p, todayIso).k === "act").sort((a, b) => a.end_date.localeCompare(b.end_date));
  const policyKey = p => p.id + ":" + p.end_date;   // a renewal (new end date) counts as new
  const policyActsNew = policyActs.filter(p => !policySeen.includes(policyKey(p)));
  const policyNext = livePolicies.filter(p => p.end_date >= todayIso).sort((a, b) => a.end_date.localeCompare(b.end_date))[0] || null;
  const energyPounds = homeEnergyPounds(homeEnergy, new Date(nowTick));
  // Gifts: Christmas ticks through November and up to Christmas Day, otherwise the next birthday.
  const giftLine = (() => {
    if (!gifts.length) return "Birthdays and Christmas";
    const now = new Date(nowTick), y = now.getFullYear();
    if (now.getMonth() === 10 || (now.getMonth() === 11 && now.getDate() <= 25)) {
      const n = gifts.filter(g => g.christmas_year === y).length;
      const toGo = Math.round((new Date(y, 11, 25) - new Date(y, now.getMonth(), now.getDate())) / DAY_MS);
      return n ? n + " ticked for Christmas" : toGo === 0 ? "Christmas today" : "Christmas in " + toGo + " days";
    }
    const next = gifts.map(g => ({ g, b: nextBirthday(g.dob) })).filter(x => x.b).sort((a, b) => a.b.days - b.b.days)[0];
    if (!next) return "Birthdays and Christmas";
    return next.g.name + "'s birthday " + (next.b.days === 0 ? "today" : next.b.days === 1 ? "tomorrow" : next.b.next.toLocaleDateString("en-GB", { day: "numeric", month: "short" }));
  })();
  const movePrice = movePlan && movePlan.mc ? Number(movePlan.mc.newPrice) || 0 : 0;
  const sectionTiles = (isOwner ? SECTION_TABS : PARTNER_SECTION_TABS).filter(t => t !== "Spotify" || (isOwner && roleKnown)).map(t => ({ t,
    sub: t === "Policies" ? (policyNext ? "Next due " + policyDayNear(policyNext.end_date, todayIso) : "Your policies and deals")
      : t === "Energy" ? (energyPounds != null ? "Heading for £" + Math.round(energyPounds).toLocaleString("en-GB") + " this month" : "Electricity and gas")
      : t === "Gifts" ? giftLine
      : t === "Spotify" ? spotifyTileLine(spotifyHome)
      : t === "Car" ? carTileLine(carHome, isOwner && roleKnown)
      : movePrice > 0 ? "£" + Math.round(movePrice / 1000) + "k house plan" : "Plan the move" }));
  // Spotify (Glyn only): signed out after 6 months, or that coming up in the next fortnight (✕ hides it for this sign-in).
  const spotifyAlert = (() => {
    if (!isOwner || !roleKnown || !spotifyHome || !spotifyHome.linked) return null;
    if (spotifyHome.status === "reauth") return { level: "out", title: "Spotify needs you to sign in again", text: "Your plays aren't being saved until you do. Tap to sign in." };
    const r = spotifyReauth(spotifyHome.consented_at, nowTick);
    if (!r || r.days > SPOTIFY_REMIND_DAYS || spotifyNoticeSeen === spotifyHome.consented_at) return null;
    return { level: "low", key: spotifyHome.consented_at, title: "Spotify sign-in runs out " + (r.days <= 0 ? "today" : r.days === 1 ? "tomorrow" : "in " + r.days + " days"), text: "Spotify asks for a fresh sign-in every 6 months. Tap to do it now." };
  })();
  // The car (both of you): what Home should flag, less what's been hidden on this phone.
  const carAlertsShown = carAlerts(carHome, { now: nowTick, today: todayIso, isOwner: isOwner && roleKnown, policyKinds: isOwner ? policyActs.map(p => p.kind) : [] })
    .filter(a => !carSeen.includes(a.key)).slice(0, 2);
  // Hollie's summary figures: the joint account's balance and its pots, from Glyn's phone.
  const sharedJointRow = sharedLeft && sharedLeft.rows ? (sharedLeft.rows.find(r => r.type === "uk_retail_joint") || sharedLeft.rows[0] || null) : null;
  const partnerStats = [
    ...(sharedJointRow ? [{ label: "Joint account", value: fmtS(pounds(sharedJointRow.balance)), color: "#4a9eff" }] : []),
    ...(sharedPots && sharedPots.length ? [{ label: "Joint pots", value: fmt(pounds(sharedPots.reduce((a, p) => a + (Number(p.balance) || 0), 0))), color: "#00c88c" }] : []),
  ];
  // Ask Vaulted: what it's told with each question, the figures this phone shows, written out.
  // Hollie's phone only has what Hollie sees: the joint account, her pay and her own bills.
  const chatContext = () => {
    const L = [];
    const gbp = n => fmtS(Number(n) || 0);
    const day = d => d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
    const me = isOwner ? "Glyn" : "Hollie";
    L.push("Now: " + new Date().toLocaleString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit" }) + " (UK time).");
    L.push("Next payday (Glyn's: the 29th, or the next working day; the last working day before if there's none left that month): "
      + homePayday.date.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long" })
      + " (" + (homePayday.days <= 0 ? "today" : homePayday.days === 1 ? "tomorrow" : "in " + homePayday.days + " days") + ").");
    const left = isOwner ? bankLeft : sharedLeft;
    if (left && left.rows && left.rows.length) {
      L.push("", "What's really left until payday (the Monzo balance less the Budget payments still to go out):");
      left.rows.forEach(r => {
        L.push("- " + r.label + ": " + gbp(pounds(r.left)) + " left (balance " + gbp(pounds(r.balance)) + ", " + gbp(pounds(r.dueTotal)) + " still to go"
          + (r.comeTotal > 0 ? "; " + gbp(pounds(r.comeTotal)) + " expected from " + r.come.map(c => c.who).join(" and ") : "") + ")");
        r.due.forEach(d => L.push("  - " + (d.due ? day(d.due) : "no date") + ": " + d.name + " " + gbp(pounds(d.amount))));
      });
    } else L.push("", "Monzo balances aren't available on this phone right now.");
    if (isOwner) {
      L.push("", "Glyn's pay (Pay Calc's estimate for the pay period ending on the 28th, paid on the next payday): net " + gbp(cr.net) + ", gross " + gbp(cr.gross)
        + " (basic " + gbp(cr.stdPay) + ", weekday overtime " + gbp(cr.otPay) + ", weekend overtime " + gbp(cr.wkPay) + ", bonus " + gbp(cr.bonus) + "), tax " + gbp(cr.tax)
        + ", NI " + gbp(cr.ni) + ", pension " + gbp(cr.nest) + ", student loan " + gbp(cr.sl) + ".");
      const slips = allSorted.slice(-6).reverse();
      if (slips.length) L.push("Recent payslips: " + slips.map(h => h.month + " net " + gbp(h.net) + " (gross " + gbp(h.gross)
        + (Number(h.bonus) ? ", bonus " + gbp(h.bonus) : "") + (Number(h.ot) ? ", overtime " + gbp(h.ot) : "") + ")").join("; ") + ".");
    } else {
      L.push("", "Hollie's pay (her Pay Calc estimate for this month): net " + gbp(hollieCalc.net) + ", gross " + gbp(hollieCalc.gross)
        + ", tax " + gbp(hollieCalc.tax) + ", NI " + gbp(hollieCalc.ni) + ", pension " + gbp(hollieCalc.pension) + ".");
    }
    if (laHome) {
      const mk = monthKeyOf(laHome.yr, laHome.m);
      const shareOf = b => (isOwner ? billShares(b).glyn : billShares(b).hollie);
      L.push("", "Budget for " + homeName + " " + laHome.yr + " (the month being paid in for): " + me + "'s net pay " + gbp(homeNet)
        + (laHome.income ? ", other income " + gbp(laHome.income) : "") + ", shared bills (" + me + "'s share) " + gbp(laHome.shared)
        + ", " + me + "'s own bills " + gbp(laHome.personal) + ", left over " + gbp(homeSurplus) + ".");
      const sh = sharedBills.map(b => { const r = withAmount(b, mk); return { name: b.name, total: Number(r.total) || 0, mine: shareOf(r) }; }).filter(b => b.total > 0);
      if (sh.length) L.push("Shared bills (from the joint account): " + sh.map(b => b.name + " " + gbp(b.total) + " (" + me + "'s share " + gbp(b.mine) + ")").join("; ") + ".");
      const pe = glynBills.map(b => ({ name: b.name, amt: amountOf(b, mk) })).filter(b => b.amt > 0);
      if (pe.length) L.push(me + "'s own bills: " + pe.map(b => b.name + " " + gbp(b.amt)).join("; ") + ".");
      if (laHome.hits && laHome.hits.length) L.push("Extra this month: " + laHome.hits.map(h => h.name + " " + gbp(h.mine)).join("; ") + ".");
      if (laHome.incomeRows && laHome.incomeRows.length) L.push("Other income this month: " + laHome.incomeRows.map(h => h.name + " " + gbp(h.mine)).join("; ") + ".");
    }
    const jc = isOwner ? jointCheck : sharedJoint;
    if (jc) L.push("", "Joint account transfers for the payday on " + day(jc.payday) + ": Glyn " + (jc.glyn ? gbp(pounds(jc.glyn)) : "not in yet")
      + " (his share " + gbp(pounds(jc.want.glyn)) + "), Hollie " + (jc.hollie ? gbp(pounds(jc.hollie)) : "not in yet") + " (her share " + gbp(pounds(jc.want.hollie)) + ").");
    const pots = isOwner ? jointPots : sharedPots;
    if (pots && pots.length) L.push("Joint pots: " + pots.map(p => p.name + " " + gbp(pounds(p.balance))).join("; ") + ".");
    if (isOwner && policyList) {
      const pl = policyList.filter(p => !p.archived && p.kind !== "tv");
      if (pl.length) L.push("", "Policies and deals: " + pl.map(p => policyLabel(p) + " (" + [p.provider, policyKindOf(p).l].filter(Boolean).join(", ") + ")"
        + (p.end_date ? ", " + policyEndWord(p).toLowerCase() + " " + p.end_date : "")
        + (p.price != null && p.price !== "" ? ", " + gbp(p.price) + " " + (POLICY_PERIOD[p.price_period] || "") : "")).join("; ") + ".");
    }
    if (energyPounds != null) L.push("", "Energy: electricity and gas are heading for " + gbp(energyPounds) + " this month (what's used, before standing charges).");
    if (carHome && carHome.linked && carHome.latest) {
      const cl = carHome.latest, cd = carDates(carHome);
      L.push("", "Car (the shared " + [carHome.make, carHome.model, carHome.year].filter(Boolean).join(" ") + ", read through Smartcar; it reports in after each drive"
        + (carHome.latest_at ? ", last on " + new Date(carHome.latest_at).toLocaleString("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "") + "): "
        + [cl.odometer_km != null ? carMiText(cl.odometer_km) + " on the clock" : null,
           carHome.month_km != null ? Math.round(carMi(carHome.month_km)) + " miles this month" : null,
           cl.fuel_pct != null ? Math.round(cl.fuel_pct) + "% fuel" : null,
           cl.range_km != null ? "about " + Math.round(carMi(cl.range_km)) + " miles of range" : null,
           cl.locked != null ? (cl.locked ? "locked" : "unlocked") : null].filter(Boolean).join(", ") + ".");
      if (cd.mot || cd.tax) L.push("Car MOT due " + (cd.mot || "not known") + "; car tax due " + (cd.tax || "not known") + ".");
    }
    const cpv = carPotView(carHome);   // the Car pot (v1.39.0)
    if (cpv) L.push("Car pot (the joint Monzo pot the fuel is paid from): " + gbp(cpv.balance) + " left; " + gbp(cpv.month.fuel) + " on fuel so far this month over "
      + cpv.month.fills + " fill-up" + (cpv.month.fills === 1 ? "" : "s")
      + (cpv.months.length ? "; earlier months: " + cpv.months.slice(0, 3).map(m => energyMonthName(m.key + "-01") + " " + gbp(m.fuel)).join(", ") : "")
      + (cpv.topup ? "; " + gbp(cpv.topup.amount) + " goes in on " + carShortDay(cpv.topup.next) : "")
      + (cpv.fills[0] ? "; last fill-up " + gbp(cpv.fills[0].pounds) + " at " + cpv.fills[0].station + (cpv.fills[0].town ? ", " + cpv.fills[0].town : "") + " on " + carShortDay(cpv.fills[0].t) : "") + ".");
    if (gifts.length) L.push("Gifts: " + gifts.length + " people on the list; " + gifts.filter(g => g.christmas_year === giftYear).length + " ticked for Christmas " + giftYear
      + "; " + gbp(gifts.reduce((a, g) => a + giftSpent(g, giftYear), 0)) + " spent this year.");
    const mc = movePlan && movePlan.mc;
    if (mc) L.push("Move plan: house price " + gbp(mc.newPrice) + ", selling the current home for " + gbp(mc.salePrice) + ", savings " + gbp(mc.savings) + ", mortgage left " + gbp(mc.mortBal) + ".");
    return CHAT_SYSTEM(me) + "\n" + L.join("\n");
  };
  const chatSuggestions = isOwner
    ? ["Can I afford £300 this month?", "What's still to go out before payday?", "How does my pay compare with last month?", "What's the best easy-access savings rate right now?"]
    : ["What's left in the joint account until payday?", "How much is in our pots?", "What's still to go out of the joint account?", "What's the best easy-access savings rate right now?"];
  const openChat = () => { haptic(); setChatOpen(true); try { window.history.pushState({ vaulted: "chat" }, ""); chatDepth.current = 1; } catch (e) {} };
  const closeChat = () => {
    setChatOpen(false);
    if (chatDepth.current === 1) { chatDepth.current = 0; skipPop.current = true; try { window.history.back(); } catch (e) { skipPop.current = false; } }
  };
  const sheetOpen = paydayOpen||!!moveBill||catsOpen||schedOpen||giftOpen||settleOpen||moveCatsOpen||!!linkPick||linkReview||!!shareAsk||chatOpen;

  return (
    <ErrorBoundary>
    <div
      onTouchStart={e=>{ if(window.scrollY<=0&&!sheetOpen&&!scrollableAncestorScrolled(e.target)){pullStart.current=e.touches[0].clientY;pullDist.current=0;} else {pullStart.current=null;} }}
      onTouchMove={e=>{ if(pullStart.current==null||refreshing)return; if(window.scrollY>0){pullStart.current=null;pullDist.current=0;if(pullY!==0)setPullY(0);return;} const dy=e.touches[0].clientY-pullStart.current; if(dy>12){const d=Math.min((dy-12)*0.5,90);pullDist.current=d;setPullY(d);} else if(pullDist.current!==0){pullDist.current=0;setPullY(0);} }}
      onTouchEnd={()=>{ if(pullStart.current==null)return; const d=pullDist.current; pullStart.current=null; pullDist.current=0; if(d>70&&!refreshing){setRefreshing(true);setPullY(0);haptic("medium");Promise.resolve(refreshAll&&refreshAll()).finally(()=>setTimeout(()=>setRefreshing(false),600));} else {setPullY(0);} }}
      style={{minHeight:"100vh",background:"#0d0f14",color:"#e8eaf0",fontFamily:"'DM Sans','Segoe UI',sans-serif",paddingBottom:"calc(24px + env(safe-area-inset-bottom))"}}>
      {/* Auto-import toast */}
      {tsAutoMsg && (
        <div style={{position:"fixed",top:16,left:"50%",transform:"translateX(-50%)",zIndex:999,background:tsAutoMsg.ok?"#0a1a10":"#1a0a10",border:"1px solid "+(tsAutoMsg.ok?"#00c88c":"#ff4a6a"),borderRadius:10,padding:"10px 18px",fontSize:13.5,fontWeight:600,color:tsAutoMsg.ok?"#00c88c":"#ff6b8a",boxShadow:"0 4px 20px #000a",whiteSpace:"nowrap"}}>
          {tsAutoMsg.text}
        </div>
      )}

      <div style={{background:"#0d0f14",borderBottom:"1px solid #1e2535",padding:"10px 14px",position:"sticky",top:0,zIndex:100}}>
        <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",gap:10,minHeight:44}}>
          {tab==="Home"?(
            <div style={{display:"flex",flexDirection:"column",minWidth:0}}>
              <span style={{fontSize:22,fontWeight:800,letterSpacing:-0.3,color:"#e8eaf0",lineHeight:1.2}}>Vaulted</span>
              <span style={{fontSize:12.5,color:SUBTEXT}}>{new Date(nowTick).toLocaleDateString("en-GB",{weekday:"long",day:"numeric",month:"long"})}</span>
            </div>
          ):(
            <div style={{display:"flex",alignItems:"center",gap:10,minWidth:0}}>
              <button onClick={()=>goTab("Home")} style={{display:"flex",alignItems:"center",gap:4,minHeight:44,boxSizing:"border-box",padding:"0 14px 0 8px",borderRadius:12,background:"#141824",border:"1px solid #1e2535",color:"#4a9eff",fontSize:14,fontWeight:700,cursor:"pointer",fontFamily:"inherit",flexShrink:0}}>
                <LineIcon d={ICON.chevL} size={18} color="#4a9eff" width={2.2}/>Home
              </button>
              <span style={{fontSize:18,fontWeight:800,color:"#e8eaf0",whiteSpace:"nowrap",overflow:"hidden",textOverflow:"ellipsis"}}>{inFinance?"Finance":tab}</span>
            </div>
          )}
          <div style={{display:"flex",alignItems:"center",gap:10,flexShrink:0}}>
            <SyncIndicator label={tab==="Home"} onClick={()=>goTab("Diag")}/>
            <button aria-label="Ask Vaulted" onClick={openChat} style={{width:44,height:44,borderRadius:12,background:"#141824",border:"1px solid #1e2535",display:"flex",alignItems:"center",justifyContent:"center",cursor:"pointer",padding:0}}>
              <LineIcon d={ICON.chat}/>
            </button>
            {tab!=="Diag"&&(
              <button aria-label="Settings and Diag" onClick={()=>goTab("Diag")} style={{width:44,height:44,borderRadius:12,background:"#141824",border:"1px solid #1e2535",display:"flex",alignItems:"center",justifyContent:"center",cursor:"pointer",padding:0}}>
                <LineIcon d={ICON.gear}/>
              </button>
            )}
          </div>
        </div>
        {inFinance&&<FinanceTabs tabs={financeTabsShown} tab={tab} onGo={goTab}/>}
      </div>

      <div style={{padding:"14px 12px"}}>

        {tab==="Home"&&(
          <div>
            {/* Alerts first, only when something needs doing; then the sections */}
            {isOwner&&<>
            {discrepancies.filter(d=>d.status==="discrepancy"&&!dismissedDiscs.includes(d.month)).length>0&&(
              <div onClick={()=>{haptic();const first=discrepancies.find(d=>d.status==="discrepancy"&&!dismissedDiscs.includes(d.month));if(first)setExpandedMonth(first.month);setTab("Timesheet");}} style={{background:"#1a0a0a",border:"1px solid #ff4a6a",borderRadius:12,padding:"13px 14px",marginBottom:12,display:"flex",alignItems:"center",gap:10,cursor:"pointer"}}>
                <span style={{fontSize:20}}>⚠️</span>
                <div style={{flex:1}}>
                  <div style={{fontSize:13.5,fontWeight:700,color:"#ff6b8a"}}>Pay discrepancy detected</div>
                  <div style={{fontSize:12.5,color:SUBTEXT,marginTop:2}}>
                    {discrepancies.filter(d=>d.status==="discrepancy"&&!dismissedDiscs.includes(d.month)).map(d=>d.month).join(", ")} - Tap to review
                  </div>
                </div>
                <span style={{fontSize:12.5,color:"#ff6b8a",fontWeight:700}}>Review →</span>
              </div>
            )}

            {sessionWarning && (
              <div style={{background:"#1a1500",border:"1px solid #ffb84a",borderRadius:12,padding:"13px 14px",marginBottom:12,display:"flex",alignItems:"center",gap:10}}>
                <span style={{fontSize:20}}>⏰</span>
                <div style={{flex:1}}>
                  <div style={{fontSize:13.5,fontWeight:700,color:"#ffb84a"}}>Session expiring soon</div>
                  <div style={{fontSize:12.5,color:SUBTEXT,marginTop:2}}>You'll be signed out shortly. Refresh data or sign in again to extend.</div>
                </div>
                <button onClick={async () => {
                  haptic("medium");
                  const { error } = await supabase.auth.refreshSession();
                  if (!error) { setSessionWarning(false); refreshAll(); }
                }} style={{background:"#ffb84a22",border:"1px solid #ffb84a",borderRadius:6,color:"#ffb84a",fontSize:12.5,fontWeight:700,padding:"6px 10px",cursor:"pointer"}}>Refresh</button>
              </div>
            )}

            {!pwaInstalled && pwaPrompt && (
              <div onClick={triggerInstall} style={{background:"#0a1520",border:"1px solid #4a9eff44",borderRadius:12,padding:"13px 14px",marginBottom:12,display:"flex",alignItems:"center",gap:10,cursor:"pointer"}}>
                <span style={{fontSize:20}}>📲</span>
                <div style={{flex:1}}>
                  <div style={{fontSize:13.5,fontWeight:700,color:"#4a9eff"}}>Add Vaulted to Home Screen</div>
                  <div style={{fontSize:12.5,color:SUBTEXT,marginTop:2}}>Install for quick access -- works offline</div>
                </div>
                <span style={{fontSize:12.5,color:"#4a9eff",fontWeight:700}}>Install →</span>
              </div>
            )}
            {/* Claude credit (Glyn only): low, about to expire, or run out */}
            {aiNoticeShown&&(
              <div onClick={()=>{haptic();setShowDiagAi(true);setTab("Diag");window.scrollTo(0,0);}} style={{background:aiNotice.level==="out"?"#2a0f15":"#1a1500",border:"1px solid "+(aiNotice.level==="out"?"#ff6b8a":"#ffb84a"),borderRadius:12,padding:"13px 14px",marginBottom:12,display:"flex",alignItems:"center",gap:10,cursor:"pointer"}}>
                <span style={{fontSize:20}}>🤖</span>
                <div style={{flex:1,minWidth:0}}>
                  <div style={{fontSize:13.5,fontWeight:700,color:aiNotice.level==="out"?"#ff6b8a":"#ffb84a"}}>{aiNotice.title}</div>
                  <div style={{fontSize:12.5,color:SUBTEXT,marginTop:2}}>{aiNotice.text}</div>
                </div>
                <button aria-label="Hide for a week" onClick={e=>{e.stopPropagation();haptic();hideAiNotice();}} style={{background:"none",border:"none",color:SUBTEXT,fontSize:16,cursor:"pointer",padding:"2px 4px"}}>✕</button>
              </div>
            )}
            {/* Spotify (Glyn only): a fresh sign-in is due or overdue */}
            {spotifyAlert&&(
              <div onClick={()=>goTab("Spotify")} style={{background:spotifyAlert.level==="out"?"#2a0f15":"#1a1500",border:"1px solid "+(spotifyAlert.level==="out"?"#ff6b8a":"#ffb84a"),borderRadius:12,padding:"13px 14px",marginBottom:12,display:"flex",alignItems:"center",gap:10,cursor:"pointer"}}>
                <LineIcon d={ICON.music} size={20} color={spotifyAlert.level==="out"?"#ff6b8a":"#ffb84a"}/>
                <div style={{flex:1,minWidth:0}}>
                  <div style={{fontSize:13.5,fontWeight:700,color:spotifyAlert.level==="out"?"#ff6b8a":"#ffb84a"}}>{spotifyAlert.title}</div>
                  <div style={{fontSize:12.5,color:SUBTEXT,marginTop:2}}>{spotifyAlert.text}</div>
                </div>
                {spotifyAlert.key&&<button aria-label="Hide" onClick={e=>{e.stopPropagation();haptic();setSpotifyNoticeSeen(spotifyAlert.key);save(SK.spotifyNotice,spotifyAlert.key);}} style={{background:"none",border:"none",color:SUBTEXT,fontSize:16,cursor:"pointer",padding:"2px 4px"}}>✕</button>}
              </div>
            )}
            </>}
            {isOwner?(<>
            <BankCards left={bankLeft} pay={bankPay}
              locked={mfa.hasFactor&&!mfaAal2&&!!bankLinkInfo}
              attention={bankAttention}
              onDismissPay={()=>{haptic();if(bankPay){setPaySeen(bankPay.id);save(SK.paySeen,bankPay.id);}}}
              onUnlock={()=>{haptic();setMfa(m=>({...m,need:true,skipped:false}));}}
              onOpenBank={()=>{haptic();setShowDiagBank(true);setTab("Diag");window.scrollTo(0,0);}}
              shortSeen={shortSeen} onDismissShort={v=>{setShortSeen(v);save(SK.shortSeen,v);}}/>
            </>):(
              <BankCards left={sharedLeft} shortSeen={shortSeen} onDismissShort={v=>{setShortSeen(v);save(SK.shortSeen,v);}}/>
            )}
            {/* Policies in their "time to act" window: quotes, renewal prices, switching */}
            {policyActsNew.length>0&&(()=>{
              const p=policyActsNew[0],st=policyStatus(p,todayIso);
              return(
                <div onClick={()=>goTab("Policies")} style={{background:"#1a1500",border:"1px solid #ffb84a",borderRadius:12,padding:"13px 14px",marginBottom:12,display:"flex",alignItems:"center",gap:10,cursor:"pointer"}}>
                  <span style={{fontSize:20}}>🛡️</span>
                  <div style={{flex:1,minWidth:0}}>
                    <div style={{fontSize:13.5,fontWeight:700,color:"#ffb84a"}}>{policyActsNew.length===1?policyLabel(p)+": "+st.rule.now:policyActsNew.length+" policies to sort"}</div>
                    <div style={{fontSize:12.5,color:SUBTEXT,marginTop:2}}>{policyActsNew.length===1?policyEndWord(p)+" "+policyDayNear(p.end_date,todayIso)+" · "+policyDaysText(st.days):policyActsNew.map(policyLabel).join(", ")}</div>
                  </div>
                  {/* ✕: these stay hidden; the alert comes back when another policy needs sorting */}
                  <button aria-label="Hide" onClick={e=>{e.stopPropagation();haptic();const v=policyActs.map(policyKey);setPolicySeen(v);save(SK.policySeen,v);}}
                    style={{background:"none",border:"none",color:SUBTEXT,fontSize:16,cursor:"pointer",padding:"2px 4px",lineHeight:1}}>✕</button>
                </div>
              );
            })()}
            {/* The car (both of you): maybe unlocked or open, low fuel, a warning, the MOT or tax due (✕ hides each until it changes) */}
            {carAlertsShown.map(a=>(
              <div key={a.key} onClick={()=>goTab("Car")} style={{background:a.level==="out"?"#2a0f15":"#1a1500",border:"1px solid "+(a.level==="out"?"#ff6b8a":"#ffb84a"),borderRadius:12,padding:"13px 14px",marginBottom:12,display:"flex",alignItems:"center",gap:10,cursor:"pointer"}}>
                <LineIcon d={ICON.car} size={20} color={a.level==="out"?"#ff6b8a":"#ffb84a"}/>
                <div style={{flex:1,minWidth:0}}>
                  <div style={{fontSize:13.5,fontWeight:700,color:a.level==="out"?"#ff6b8a":"#ffb84a"}}>{a.title}</div>
                  <div style={{fontSize:12.5,color:SUBTEXT,marginTop:2}}>{a.text}</div>
                </div>
                <button aria-label="Hide" onClick={e=>{e.stopPropagation();haptic();const v=[a.key,...carSeen.filter(k=>k!==a.key)].slice(0,30);setCarSeen(v);save(SK.carSeen,v);}}
                  style={{background:"none",border:"none",color:SUBTEXT,fontSize:16,cursor:"pointer",padding:"2px 4px",lineHeight:1}}>✕</button>
              </div>
            ))}
            {isOwner&&<>
            {missingMonths.length>0&&(
              <div style={{background:"#1a0f1a",border:"1px solid #c84aff",borderRadius:12,padding:"13px 14px",marginBottom:12}}>
                <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:5}}>
                  <span style={{fontSize:16}}>📭</span>
                  <span style={{fontSize:13.5,fontWeight:700,color:"#c84aff"}}>Missing payslips detected</span>
                </div>
                <div style={{fontSize:13,color:SUBTEXT,lineHeight:1.8}}>{missingMonths.join(", ")}</div>
              </div>
            )}
            </>}
            {myShare&&<ShareCard share={myShare} onOpen={()=>goTab("Overview")}/>}
            <FinanceCard pages={financeTabs.filter(t=>t!=="Overview")} sub="Your money, budget and pay" onOpen={()=>goTab("Overview")} onGo={goTab}/>
            <SectionTiles tiles={sectionTiles} onGo={goTab}/>
          </div>
        )}

        {/* Finance › Overview: what's left until payday, payday, the joint account and its pots */}
        {tab==="Overview"&&(
          <div>
            {isOwner?(<>
              <BankCards locked={mfa.hasFactor&&!mfaAal2&&!!bankLinkInfo} onUnlock={()=>{haptic();setMfa(m=>({...m,need:true,skipped:false}));}}/>
              <MoneySummary left={bankLeft} payday={homePayday} onPayday={()=>{haptic();setPaydayOpen(true);}} stats={[
                {label:"Est. net pay",value:fmt(cr.net),color:"#4a9eff"},
                {label:"Surplus",value:fmtS(homeSurplus),color:homeSurplus>=0?"#00c88c":"#ff4a6a",sub:"after "+(homeName||homeLabel)+"'s bills"},
              ]}/>
              <JointCard check={jointCheck}/>
              <PotsCard pots={jointPots}/>
            </>):(<>
              <MoneySummary left={sharedLeft} payday={homePayday} stats={partnerStats}/>
              <JointCard check={sharedJoint} me="hollie"/>
              <PotsCard pots={sharedPots}/>
              {!sharedLeft&&!(sharedPots&&sharedPots.length)&&(
                <div style={{...card,fontSize:13.5,color:SUBTEXT,textAlign:"center",padding:"20px 12px",lineHeight:1.5}}>
                  The joint account's figures show here once Glyn's phone has checked Monzo.
                </div>
              )}
            </>)}
          </div>
        )}

        {tab==="Budget"&&(()=>{
          const isG=budTab==="glyn";
          const bills=isG?glynBills:sharedBills;
          const bcats=isG?glynCats:cats;
          const bmap=isG?glynBillCats:billCats;
          const schedRows=isG?selSchedPersonal:selSchedShared;
          const editingId=isG?editGl:editSh;
          const setEditing=isG?setEditGl:setEditSh;
          const onAmt=isG?hGB:hSB;
          const accent=isG?"#ff8c4a":"#4a9eff";
          const listTotal=isG?selPersonal:selShMine;
          const themName=isOwner?"Hollie":"Glyn";
          const amt1=b=>amountOf(b,selKey);
          const res=b=>withAmount(b,selKey);
          // Bills with a policy linked (Glyn's phone only: Hollie can't see policies).
          const polRefs=new Set(isOwner&&policyList?policyList.filter(p=>p.bill_ref&&!p.archived).map(p=>p.bill_ref):[]);
          const mineOf=b=>isOwner?billShares(res(b)).glyn:billShares(res(b)).hollie;
          const themOf=b=>isOwner?billShares(res(b)).hollie:billShares(res(b)).glyn;
          const rate=selNet>0?Math.round(selSurplus/selNet*100):0;
          const rateCol=rate>=20?"#00c88c":rate>=10?"#ffb84a":"#ff4a6a";


          // One row, used for standing bills and for this month's scheduled ones.
          const row=(key,{name,date,sub,amt,her,onName,onAmount,drag,tag,neg,first,tick,shield})=>(
            <div key={key} draggable={!!drag} onDragStart={drag}
              style={{display:"flex",alignItems:"center",gap:10,padding:"11px 13px",borderTop:"1px solid #171d2b",
                ...(first?{borderTop:"none"}:{})}}>
              <div onClick={onName} style={{flex:1,minWidth:0,cursor:onName?"pointer":"default"}}>
                <div style={{display:"flex",alignItems:"baseline",gap:6,minWidth:0}}>
                  <span style={{fontSize:18,color:neg?"#4ad07a":SUBTEXT,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap",minWidth:0}}>{name}</span>
                  {shield&&<span title="Has a policy" style={{flex:"0 0 auto",fontSize:13,alignSelf:"center"}}>🛡️</span>}
                  {tag&&<span style={{flex:"0 0 auto",display:"inline-block",fontSize:11.5,fontWeight:700,letterSpacing:.5,padding:"2px 6px",borderRadius:4,background:"#1d1608",color:"#ffb84a",alignSelf:"center"}}>{tag}</span>}
                  {date&&<span style={{flex:"0 0 auto",fontSize:15,color:SUBTEXT,whiteSpace:"nowrap"}}>· {date}</span>}
                </div>
                {sub&&<div style={{fontSize:12.5,color:SUBTEXT,marginTop:2}}>{sub}</div>}
                {tick&&<div data-tick="1" style={{fontSize:12.5,color:tick.color,marginTop:2,fontWeight:600,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{tick.text}</div>}
              </div>
              <div onClick={onAmount} style={{textAlign:"right",cursor:onAmount?"pointer":"default"}}>
                <div style={{fontSize:16,fontWeight:700,color:neg?"#4ad07a":"#e8eaf0"}}>{fmtS(amt)}</div>
                {her!=null&&<div style={{fontSize:13.5,color:SUBTEXT,marginTop:2}}>{themName} {fmtS(her)}</div>}
              </div>
            </div>
          );

          const editRow=(b,first)=>(
            <div key={b.id} style={{display:"flex",alignItems:"center",gap:10,padding:"9px 13px",borderTop:first?"none":"1px solid #171d2b",background:"#0f141f"}}>
              <span style={{flex:1,fontSize:13,color:SUBTEXT}}>{isVariable(b)?b.name+" in "+selLabel:b.name+" from "+selLabel+" on"}</span>
              <input autoFocus type="number" defaultValue={String(amt1(b))}
                onBlur={e=>onAmt(b.id,e.target.value)}
                onKeyDown={e=>{if(e.key==="Enter")onAmt(b.id,e.target.value);}}
                style={{width:96,background:"#1e2535",border:"1px solid "+accent,borderRadius:6,color:"#e8eaf0",fontSize:13.5,padding:"7px 8px",textAlign:"right"}}/>
            </div>
          );

          // The date a bill goes out in the month shown (from Monzo), e.g. "8 Dec": a Direct Debit moves
          // on past weekends and bank holidays.
          const dueOf=b=>{const r=billRule((isG?"g:":"s:")+b.id);return r&&laSel?ruleDate(r,laSel.yr,laSel.m):null;};
          const dateFor=b=>{const d=dueOf(b);return d?d.getDate()+" "+MONTHS[d.getMonth()]:null;};
          // Ticks: only for this month, against the bill's full amount (or what's typed in, if it varies).
          const tickFor=b=>{
            if(!selIsNow)return null;
            const typed=amountOf(b,selKey);
            return tickLine(billTick((isG?"g:":"s:")+b.id),typed?Math.round(typed*100):null);
          };
          const billRows=list=>list.map((b,bi)=>editingId===b.id?editRow(b,bi===0):row(b.id,{
            first:bi===0,
            name:b.name,
            date:dateFor(b),
            tick:tickFor(b),
            shield:polRefs.has((isG?"g:":"s:")+b.id),
            amt:isG?amt1(b):mineOf(b),
            her:isG?null:themOf(b),
            onName:()=>{haptic();setMoveBill({id:b.id,isGlyn:isG});},
            onAmount:()=>{haptic();setEditing(b.id);},
            drag:()=>{dragBill.current=b.id;},
          }));

          // Each category is a banded block inside the card, so the list reads as
          // groups rather than one run of rows.
          // Each category is its own card, so the groups can't run together.
          const band=(name,value,count,tint,onToggle,isShut)=>(
            <div onClick={onToggle} style={{display:"flex",justifyContent:"space-between",alignItems:"center",
              padding:"10px 13px",background:tint?tint+"1c":"#10151f",cursor:onToggle?"pointer":"default",
              borderBottom:isShut?"none":"1px solid "+(tint?tint+"33":"#1e2535")}}>
              <span style={{display:"flex",alignItems:"center",gap:7,minWidth:0}}>
                {tint&&<span style={{flex:"0 0 auto",width:7,height:7,borderRadius:4,background:tint}}/>}
                <span style={{fontSize:13,fontWeight:700,color:tint||SUBTEXT,letterSpacing:.2,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{name}</span>
                {count!=null&&<span style={{flex:"0 0 auto",fontSize:12.5,color:SUBTEXT,fontWeight:600}}>{count}</span>}
              </span>
              <span style={{flex:"0 0 auto",display:"flex",alignItems:"center",gap:8}}>
                <span style={{fontSize:13.5,fontWeight:700,color:SUBTEXT}}>{fmtS(value)}</span>
                {onToggle&&<span style={{fontSize:12.5,color:tint||SUBTEXT,width:9,textAlign:"center"}}>{isShut?"▸":"▾"}</span>}
              </span>
            </div>
          );
          const groupCard=(key,inner,active,tint)=>(
            <div key={key} style={{background:"#141824",borderRadius:12,overflow:"hidden",
              border:"1px solid "+(active?"#4a9eff":(tint?tint+"3d":"#1e2535"))}}>{inner}</div>
          );
          const ckey=(catId)=>(isG?"g":"s")+(catId==null?"un":catId);
          const toggleCat=(catId)=>{
            const k=ckey(catId);
            setCollapsed(prev=>{const n={...prev};n[k]?delete n[k]:(n[k]=true);save(SK.collapsed,n);return n;});
            haptic();
          };
          const section=(label,value,list,catId,tint)=>{
            const on=dragOver===catId&&catId!==undefined;
            const shut=!!collapsed[ckey(catId)];
            return (
              <div key={label+(catId||"")}
                onDragOver={catId!==undefined?(e=>{e.preventDefault();setDragOver(catId);}):undefined}
                onDragLeave={catId!==undefined?(()=>setDragOver(null)):undefined}
                onDrop={catId!==undefined?(()=>drop(catId,isG)):undefined}>
                {groupCard(label+(catId||""),<>
                  {band(label,value,list.length,tint,()=>toggleCat(catId),shut)}
                  {!shut&&list.length===0&&<div style={{fontSize:12.5,color:SUBTEXT,fontStyle:"italic",padding:"11px 13px"}}>Drop bills here</div>}
                  {!shut&&billRows(sortBills(list))}
                </>,on,tint)}
              </div>
            );
          };

          // Sorting is a view over the manual order, so dragging still decides "manual".
          const sortBills=(list)=>{
            if(billSort==="manual")return list;
            const amt=b=>isG?amt1(b):mineOf(b);
            const c=[...list];
            if(billSort==="az")c.sort((a,b)=>a.name.localeCompare(b.name,"en",{sensitivity:"base"}));
            if(billSort==="high")c.sort((a,b)=>amt(b)-amt(a));
            if(billSort==="low")c.sort((a,b)=>amt(a)-amt(b));
            if(billSort==="date"){const at=b=>{const d=dueOf(b);return d?d.getTime():Infinity;};c.sort((a,b)=>(at(a)-at(b))||a.name.localeCompare(b.name,"en",{sensitivity:"base"}));}
            return c;
          };
          // Bills that have finished (£0 from here on, after being more) aren't listed in later months.
          const listed=bills.filter(b=>!billEnded(b,selKey));
          const uncat=listed.filter(b=>!bmap[b.id]);

          return (
          <div style={{display:"flex",flexDirection:"column",gap:12}}>

            {/* ── a pot's bills changed: its standing order needs changing too (v1.37.0) ── */}
            {isOwner&&potNote&&Array.isArray(potNote.pots)&&potNote.pots.length>0&&(
              <div style={{background:"#1d1608",border:"1px solid #ffb84a",borderRadius:12,padding:"12px 14px",display:"flex",flexDirection:"column",gap:7}}>
                <div style={{fontSize:14,fontWeight:800,color:"#ffb84a"}}>🔁 Change your standing order</div>
                {potNote.pots.map(p=>(
                  <div key={p.key} style={{fontSize:13.5,color:"#e8eaf0",lineHeight:1.5}}>
                    The {p.pot} pot now needs <span style={{fontWeight:800,color:"#ffb84a"}}>{fmt(p.need)}</span> a month from {monthName(potNote.from)}
                    {" "}(was {fmt(p.was)}). Its last top-up was {fmt(p.so)}.
                  </div>
                ))}
                <button onClick={()=>{haptic();setPotNote(null);try{localStorage.removeItem(SK.potNote);}catch(e){}}}
                  style={{alignSelf:"flex-start",background:"#ffb84a",color:"#1d1608",border:"none",borderRadius:8,padding:"7px 14px",fontSize:13,fontWeight:800,cursor:"pointer"}}>Done</button>
              </div>
            )}

            {/* ── header: month, what's left, and the two totals ── */}
            <div style={{...card,borderRadius:12,padding:"12px 12px 13px",display:"flex",flexDirection:"column",gap:11}}>
              <div style={{display:"flex",justifyContent:"space-between",alignItems:"baseline",gap:8}}>
                <span style={{fontSize:14,fontWeight:800,color:"#e8eaf0"}}>{laSel?MONTHS[laSel.m-1]+" "+laSel.yr:""}</span>
                {selIsHome
                  ? <span style={{fontSize:12.5,fontWeight:700,padding:"3px 8px",borderRadius:20,background:"#0a2018",color:rateCol,border:"1px solid #17553f"}}>{rate}% left over</span>
                  : <button onClick={()=>{haptic();setSelPick(null);stripTo(homeIdx,true);}} style={{background:"transparent",border:"1px solid #2a5a8a",borderRadius:20,color:"#8ec5ff",fontSize:12.5,fontWeight:700,padding:"3px 10px",cursor:"pointer"}}>Back to {homeLabel}</button>}
              </div>

              <div ref={el=>{monthStrip.current=el;if(el&&stripShown.current!==el){stripShown.current=el;stripTo(selPick!=null?selPick:homeIdx,false);}}} style={{display:"flex",gap:6,overflowX:"auto",paddingBottom:4,WebkitOverflowScrolling:"touch"}}>
                {lookAheadMonths.map((r,i)=>{
                  const on=i===selIdx;
                  return (
                    <button key={r.key} data-mi={i} onClick={()=>{haptic();setSelPick(i===homeIdx?null:i);}} style={{
                      flex:"0 0 auto",position:"relative",background:on?"#4a9eff":"#0d1117",color:on?"#fff":(i===homeIdx?"#4a9eff":SUBTEXT),
                      border:"1px solid "+(on?"#4a9eff":"#1e2535"),borderRadius:8,padding:"7px 11px",fontSize:13,fontWeight:700,cursor:"pointer",whiteSpace:"nowrap"}}>
                      {MONTHS[r.m-1]}{r.m===1||i===0?" "+String(r.yr).slice(2):""}
                      {r.hits.length>0&&<span style={{position:"absolute",top:4,right:4,width:5,height:5,borderRadius:3,background:on?"#fff":"#ffb84a"}}/>}
                    </button>
                  );
                })}
              </div>

              {/* Payday: who's paid into the joint account for this month so far (from Monzo). */}
              {selIsHome&&payIn.who&&(
                <div style={{fontSize:12.5,color:SUBTEXT,lineHeight:1.5,padding:"0 2px"}}>
                  Paid in for {homeLabel}: <b style={{color:payIn.who.glyn?"#00c88c":SUBTEXT}}>Glyn {payIn.who.glyn?"✓":"not yet"}</b>
                  {" · "}<b style={{color:payIn.who.hollie?"#00c88c":SUBTEXT}}>Hollie {payIn.who.hollie?"✓":"not yet"}</b>
                  {" — moves on to "+MONTHS[payIn.m%12]+" once you're both in"}
                </div>
              )}

              {(()=>{
                if(!selIsNow&&!selIsHome)return null;
                // Not the Overdraft: it's only known once the month's under way.
                const isOd=(b,ref)=>{const m=bankMatch&&bankMatch.byRef[ref];return (m&&m.kind==="od")||/\boverdraft\b/i.test(b.name||"");};
                const pend=[...sharedBills.filter(b=>!isOd(b,"s:"+b.id)),...glynBills.filter(b=>!isOd(b,"g:"+b.id))].filter(b=>notSetFor(b,selKey));
                if(!pend.length)return null;
                const names=pend.map(b=>b.name);
                const label=names.length<=3?names.join(", ")
                  :names.slice(0,2).join(", ")+" and "+(names.length-2)+" more";
                return (
                  <div style={{background:"#1d160833",border:"1px solid #4a3a1a",borderRadius:8,padding:"8px 10px",
                    fontSize:12.5,color:"#ffb84a",lineHeight:1.5}}>
                    <b>{label}</b> {names.length===1?"hasn't":"haven't"} been set for {selLabel} — counted as £0 until you do.
                  </div>
                );
              })()}

              <div style={{display:"flex",alignItems:"flex-end",gap:14}}>
                <div style={{flex:1}}>
                  <div style={{fontSize:11.5,color:SUBTEXT,fontWeight:700,letterSpacing:1,textTransform:"uppercase",marginBottom:3}}>Left over</div>
                  <div style={{fontSize:21,fontWeight:800,color:selSurplus>=0?"#00c88c":"#ff4a6a"}}>{fmtS(selSurplus)}</div>
                  {selIncome>0&&<div style={{fontSize:12,color:"#4ad07a",marginTop:2}}>incl. {fmt(selIncome)} income</div>}
                </div>
                <div style={{flex:1}}>
                  <div style={{fontSize:11.5,color:SUBTEXT,fontWeight:700,letterSpacing:1,textTransform:"uppercase",marginBottom:3}}>Shared</div>
                  <div style={{fontSize:21,fontWeight:800,color:"#4a9eff"}}>{fmtS(selShMine)}</div>
                </div>
                <div style={{flex:1}}>
                  <div style={{fontSize:11.5,color:SUBTEXT,fontWeight:700,letterSpacing:1,textTransform:"uppercase",marginBottom:3}}>Mine</div>
                  <div style={{fontSize:21,fontWeight:800,color:"#ff8c4a"}}>{fmtS(selPersonal)}</div>
                </div>
              </div>
            </div>

            {/* ── which list, and how it's ordered ── */}
            <div style={{display:"flex",gap:4}}>
              {[["shared","Shared"],["glyn","Mine"]].map(([v,l])=>(
                <button key={v} onClick={()=>setBudTab(v)} style={{
                  flex:1,background:budTab===v?"#4a9eff":"#141824",color:budTab===v?"#fff":SUBTEXT,
                  border:"1px solid "+(budTab===v?"#4a9eff":"#1e2535"),borderRadius:8,padding:"9px",fontSize:13,fontWeight:600,cursor:"pointer"
                }}>{l}</button>
              ))}
            </div>
            <div style={{display:"flex",gap:4,alignItems:"center",marginTop:-4}}>
              {[["manual","Manual"],["date","Date"],["az","A–Z"],["high","High"],["low","Low"]].map(([v,l])=>(
                <button key={v} onClick={()=>{haptic();setBillSort(v);save(SK.billSort,v);}} style={{
                  flex:1,background:billSort===v?"#1a2535":"transparent",color:billSort===v?"#8ec5ff":SUBTEXT,
                  border:"1px solid "+(billSort===v?"#2a5a8a":"#1e2535"),borderRadius:7,padding:"6px 2px",fontSize:12.5,fontWeight:700,cursor:"pointer"
                }}>{l}</button>
              ))}
              <button onClick={()=>{
                haptic();
                const keys=[...bcats.map(c=>ckey(c.id)),...(uncat.length?[ckey(null)]:[])];
                const anyOpen=keys.some(k=>!collapsed[k]);
                const n={...collapsed};
                keys.forEach(k=>{anyOpen?n[k]=true:delete n[k];});
                setCollapsed(n);save(SK.collapsed,n);
              }} style={{flex:"0 0 auto",background:"transparent",border:"1px solid #1e2535",borderRadius:7,color:SUBTEXT,fontSize:12.5,fontWeight:700,padding:"6px 9px",cursor:"pointer"}}>⇕</button>
            </div>

            {/* ── Monzo: bills with no payment matched yet, or where Hollie's ticks come from ── */}
            {selIsNow&&(unlinkedBills.length>0||potUnmatched.length>0)&&(
              <div onClick={()=>{haptic();setLinkReview(true);}} style={{background:"#0f1a2b",border:"1px solid #2a4a7a",borderRadius:10,padding:"10px 12px",
                fontSize:13,color:"#8ec5ff",display:"flex",alignItems:"center",gap:8,cursor:"pointer",marginTop:-2}}>
                <span>🔗</span>
                <span style={{flex:1}}>
                  {unlinkedBills.length>0&&`${unlinkedBills.length} bill${unlinkedBills.length===1?"":"s"} not matched to a Monzo payment yet`}
                  {unlinkedBills.length>0&&potUnmatched.length>0&&" · "}
                  {potUnmatched.length>0&&(potUnmatched.length===1
                    ?`${fmt(pounds(potUnmatched[0].amount))} from ${potUnmatched[0].pot} pot doesn't match a bill`
                    :`${potUnmatched.length} pot payments don't match a bill`)}
                </span>
                <span style={{fontWeight:700,flexShrink:0}}>Review →</span>
              </div>
            )}
            {selIsNow&&!isG&&!bankMatch&&bankSummary&&bankSummary.mk===nowMkBank&&bankSummary.at&&(
              <div style={{fontSize:12.5,color:SUBTEXT,padding:"0 4px",marginTop:-4}}>✓ Paid ticks come from Glyn's Monzo · checked {agoText(bankSummary.src||bankSummary.at)}</div>
            )}

            {/* ── the bills ── */}
            <div style={{display:"flex",flexDirection:"column",gap:10}}>
              {isG&&selIncomeRows.length>0&&groupCard("income",<>
                {band("Income · "+selLabel,selIncome,selIncomeRows.length,"#00c88c")}
                {selIncomeRows.map((b,ii)=>row("i"+b.id,{
                  first:ii===0,
                  name:b.name,
                  sub:(b.freq==="once"?"One-off":"Every year")+" · adds to what's left",
                  amt:b.mine,
                  neg:true,
                  tag:"INCOME",
                  onName:()=>{haptic();setSchedForm({id:b.id,name:b.name,total:b.total!=null?String(b.total):"",splitMode:null,splitValue:"",scope:b.scope,freq:b.freq,months:Array.isArray(b.months)?b.months:[],year:b.year||(laSel?laSel.yr:schedNowYear)});setSchedOpen(true);},
                  onAmount:()=>{haptic();setSchedForm({id:b.id,name:b.name,total:b.total!=null?String(b.total):"",splitMode:null,splitValue:"",scope:b.scope,freq:b.freq,months:Array.isArray(b.months)?b.months:[],year:b.year||(laSel?laSel.yr:schedNowYear)});setSchedOpen(true);},
                }))}
              </>,false,"#00c88c")}
              {bcats.map((c,ci)=>section(c.name,
                listed.filter(b=>bmap[b.id]===c.id).reduce((s,b)=>s+(isG?amt1(b):mineOf(b)),0),
                listed.filter(b=>bmap[b.id]===c.id),c.id,catColor(c,ci)))}
              {uncat.length>0&&section("Uncategorised",
                uncat.reduce((s,b)=>s+(isG?amt1(b):mineOf(b)),0),uncat,null)}
              {bills.length===0&&groupCard("empty",<div style={{fontSize:13,color:SUBTEXT,textAlign:"center",padding:"18px 12px"}}>No bills yet — add your first below.</div>)}

              {schedRows.length>0&&groupCard("sched",<>
                  {band("Only in "+selLabel,
                    schedRows.reduce((s,b)=>s+(isG?(Number(b.total)||0):schedShares(b)[isOwner?"glyn":"hollie"]),0),
                    schedRows.length,"#ffb84a")}
                  {schedRows.map((b,si)=>{
                    const sh=schedShares(b);
                    const myAmt=isG?(Number(b.total)||0):sh[isOwner?"glyn":"hollie"];
                    return row("s"+b.id,{
                      first:si===0,
                      name:b.name,
                      amt:myAmt,
                      her:isG?null:sh[isOwner?"hollie":"glyn"],
                      neg:Number(b.total)<0,
                      tag:b.freq==="once"?"ONE-OFF":"ANNUAL",
                      onName:()=>{haptic();setSchedForm({id:b.id,name:b.name,total:b.total!=null?String(b.total):"",splitMode:b.split_mode||null,splitValue:b.split_value!=null?String(b.split_value):"",scope:b.scope,freq:b.freq,months:Array.isArray(b.months)?b.months:[],year:b.year||(laSel?laSel.yr:schedNowYear)});setSchedOpen(true);},
                      onAmount:()=>{haptic();setSchedForm({id:b.id,name:b.name,total:b.total!=null?String(b.total):"",splitMode:b.split_mode||null,splitValue:b.split_value!=null?String(b.split_value):"",scope:b.scope,freq:b.freq,months:Array.isArray(b.months)?b.months:[],year:b.year||(laSel?laSel.yr:schedNowYear)});setSchedOpen(true);},
                    });
                  })}
                </>)}

              <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"14px 13px",
                background:"#141824",border:"1px solid #2a3050",borderRadius:12,fontSize:14,fontWeight:800}}>
                <span style={{color:SUBTEXT}}>{isG?"My bills":"My share"} · {selLabel}</span>
                <span style={{color:accent}}>{fmtS(listTotal)}</span>
              </div>
            </div>

            {/* ── add ── */}
            {!(isG?addGl:addSh)&&(
              <div style={{display:"flex",gap:8}}>
                <button onClick={()=>{haptic();isG?setAddGl(true):setAddSh(true);}}
                  style={{flex:1,background:"#4a9eff",border:"none",borderRadius:10,color:"#06101c",fontSize:14,fontWeight:700,padding:"13px",cursor:"pointer"}}>
                  + Add bill
                </button>
                <button onClick={()=>{haptic();setSchedForm({id:null,name:"",total:"",splitMode:null,splitValue:"",scope:"income",freq:"once",months:[laSel?laSel.m:schedNowMonth],year:laSel?laSel.yr:schedNowYear});setSchedOpen(true);}}
                  style={{flex:"0 0 auto",background:"transparent",border:"1px solid #17553f",borderRadius:10,color:"#00c88c",fontSize:13.5,fontWeight:700,padding:"13px 14px",cursor:"pointer"}}>
                  + Income
                </button>
              </div>
            )}

            {addSh&&!isG&&(
              <div style={{background:"#0a1a10",border:"1px solid #00c88c",borderRadius:10,padding:12}}>
                <div style={{display:"grid",gridTemplateColumns:"1fr 90px",gap:6,marginBottom:8}}>
                  <input autoFocus placeholder="Bill name" value={newSh.name} onChange={e=>setNewSh(r=>({...r,name:e.target.value}))} style={{...inp,padding:"8px",fontSize:13}}/>
                  <input placeholder="£ Total" type="number" value={newSh.total} onChange={e=>setNewSh(r=>({...r,total:e.target.value}))} style={{...inp,padding:"8px",fontSize:13,textAlign:"right"}}/>
                </div>
                <div style={{fontSize:11.5,fontWeight:700,color:SUBTEXT,letterSpacing:1,textTransform:"uppercase",marginBottom:5}}>How often</div>
                <div style={{display:"flex",gap:6,marginBottom:8}}>
                  {[{k:"month",l:"Every month"},{k:"once",l:selIsNow?"This month":selLabel+" only"},{k:"annual",l:"Every year"}].map(o=>(
                    <button key={o.k} onClick={()=>setNewSh(r=>({...r,freq:o.k,months:o.k==="annual"?(r.months.length?r.months:[laSel?laSel.m:schedNowMonth]):[]}))}
                      style={{flex:1,background:newSh.freq===o.k?"#1a3a2a":"#1e2535",border:"1px solid "+(newSh.freq===o.k?"#00c88c":"#2a3050"),borderRadius:6,color:newSh.freq===o.k?"#00c88c":SUBTEXT,fontSize:12.5,fontWeight:700,padding:"7px 2px",cursor:"pointer"}}>{o.l}</button>
                  ))}
                </div>
                {newSh.freq==="annual"&&(
                  <div style={{display:"flex",flexWrap:"wrap",gap:4,marginBottom:8}}>
                    {MONTHS.map((mn,i)=>{const m=i+1;const on=newSh.months.includes(m);return (
                      <button key={m} onClick={()=>setNewSh(r=>({...r,months:on?r.months.filter(x=>x!==m):[...r.months,m]}))}
                        style={{width:"calc(16.666% - 4px)",background:on?"#1a3a2a":"#0d1117",border:"1px solid "+(on?"#00c88c":"#2a3050"),borderRadius:5,color:on?"#00c88c":SUBTEXT,fontSize:12,fontWeight:700,padding:"5px 0",cursor:"pointer"}}>{mn}</button>
                    );})}
                  </div>
                )}
                {newSh.freq==="month"&&(
                  <label style={{display:"flex",alignItems:"center",gap:8,fontSize:13,color:SUBTEXT,marginBottom:8,cursor:"pointer"}}>
                    <input type="checkbox" checked={newSh.varies} onChange={e=>setNewSh(r=>({...r,varies:e.target.checked}))}/>
                    Amount changes each month (upcoming months start at £0)
                  </label>
                )}
                <div style={{fontSize:11.5,fontWeight:700,color:SUBTEXT,letterSpacing:1,textTransform:"uppercase",marginBottom:5}}>Split</div>
                <div style={{display:"flex",gap:6,marginBottom:8}}>
                  {[{k:null,l:"50/50"},{k:"pct",l:"% split"},{k:"fixed",l:"£ fixed"}].map(o=>(
                    <button key={o.l} onClick={()=>setNewSh(r=>({...r,splitMode:o.k,splitValue:""}))}
                      style={{flex:1,background:newSh.splitMode===o.k?"#1a3a2a":"#1e2535",border:"1px solid "+(newSh.splitMode===o.k?"#00c88c":"#2a3050"),borderRadius:6,color:newSh.splitMode===o.k?"#00c88c":SUBTEXT,fontSize:12.5,fontWeight:700,padding:"7px 2px",cursor:"pointer"}}>{o.l}</button>
                  ))}
                </div>
                {newSh.splitMode&&(
                  <input placeholder={newSh.splitMode==="pct"?"Your % (e.g. 60)":themName+" pays £"} type="number" value={newSh.splitValue}
                    onChange={e=>setNewSh(r=>({...r,splitValue:e.target.value}))}
                    style={{...inp,padding:"8px",fontSize:13,marginBottom:8,width:"100%",boxSizing:"border-box"}}/>
                )}
                <div style={{display:"flex",gap:6}}>
                  <button onClick={addShBill} style={{flex:1,background:"#00c88c",border:"none",borderRadius:7,color:"#000",fontWeight:700,fontSize:13.5,padding:"10px",cursor:"pointer"}}>Add bill</button>
                  <button onClick={()=>setAddSh(false)} style={{background:"#1e2535",border:"none",borderRadius:7,color:SUBTEXT,fontSize:13.5,padding:"10px 14px",cursor:"pointer"}}>Cancel</button>
                </div>
              </div>
            )}

            {addGl&&isG&&(
              <div style={{background:"#0a1a10",border:"1px solid #00c88c",borderRadius:10,padding:12}}>
                <div style={{display:"grid",gridTemplateColumns:"1fr 90px",gap:6,marginBottom:8}}>
                  <input autoFocus placeholder="Bill name" value={newGl.name} onChange={e=>setNewGl(r=>({...r,name:e.target.value}))} style={{...inp,padding:"8px",fontSize:13}}/>
                  <input placeholder="£ Total" type="number" value={newGl.total} onChange={e=>setNewGl(r=>({...r,total:e.target.value}))} style={{...inp,padding:"8px",fontSize:13,textAlign:"right"}}/>
                </div>
                <div style={{fontSize:11.5,fontWeight:700,color:SUBTEXT,letterSpacing:1,textTransform:"uppercase",marginBottom:5}}>How often</div>
                <div style={{display:"flex",gap:6,marginBottom:8}}>
                  {[{k:"month",l:"Every month"},{k:"once",l:selIsNow?"This month":selLabel+" only"},{k:"annual",l:"Every year"}].map(o=>(
                    <button key={o.k} onClick={()=>setNewGl(r=>({...r,freq:o.k,months:o.k==="annual"?(r.months.length?r.months:[laSel?laSel.m:schedNowMonth]):[]}))}
                      style={{flex:1,background:newGl.freq===o.k?"#1a3a2a":"#1e2535",border:"1px solid "+(newGl.freq===o.k?"#00c88c":"#2a3050"),borderRadius:6,color:newGl.freq===o.k?"#00c88c":SUBTEXT,fontSize:12.5,fontWeight:700,padding:"7px 2px",cursor:"pointer"}}>{o.l}</button>
                  ))}
                </div>
                {newGl.freq==="annual"&&(
                  <div style={{display:"flex",flexWrap:"wrap",gap:4,marginBottom:8}}>
                    {MONTHS.map((mn,i)=>{const m=i+1;const on=newGl.months.includes(m);return (
                      <button key={m} onClick={()=>setNewGl(r=>({...r,months:on?r.months.filter(x=>x!==m):[...r.months,m]}))}
                        style={{width:"calc(16.666% - 4px)",background:on?"#1a3a2a":"#0d1117",border:"1px solid "+(on?"#00c88c":"#2a3050"),borderRadius:5,color:on?"#00c88c":SUBTEXT,fontSize:12,fontWeight:700,padding:"5px 0",cursor:"pointer"}}>{mn}</button>
                    );})}
                  </div>
                )}
                {newGl.freq==="month"&&(
                  <label style={{display:"flex",alignItems:"center",gap:8,fontSize:13,color:SUBTEXT,marginBottom:8,cursor:"pointer"}}>
                    <input type="checkbox" checked={newGl.varies} onChange={e=>setNewGl(r=>({...r,varies:e.target.checked}))}/>
                    Amount changes each month (upcoming months start at £0)
                  </label>
                )}
                <div style={{display:"flex",gap:6}}>
                  <button onClick={addGlBill} style={{flex:1,background:"#00c88c",border:"none",borderRadius:7,color:"#000",fontWeight:700,fontSize:13.5,padding:"10px",cursor:"pointer"}}>Add bill</button>
                  <button onClick={()=>setAddGl(false)} style={{background:"#1e2535",border:"none",borderRadius:7,color:SUBTEXT,fontSize:13.5,padding:"10px 14px",cursor:"pointer"}}>Cancel</button>
                </div>
              </div>
            )}

            {/* ── quiet footer ── */}
            <div style={{display:"flex",gap:8}}>
              <button onClick={()=>{haptic();setLaOpen(v=>!v);}} style={{flex:"1 1 auto",background:"transparent",border:"1px solid #1e2535",borderRadius:10,color:SUBTEXT,fontSize:13,fontWeight:600,padding:"11px 6px",cursor:"pointer"}}>📆 Year view</button>
              <button onClick={()=>{haptic();setCatsOpen(true);}} style={{flex:"1 1 auto",background:"transparent",border:"1px solid #1e2535",borderRadius:10,color:SUBTEXT,fontSize:13,fontWeight:600,padding:"11px 6px",cursor:"pointer"}}>🗂 Categories</button>
              <button onClick={()=>{haptic();setSchedForm(null);setSchedOpen(true);}} style={{flex:"1 1 auto",background:"transparent",border:"1px solid #1e2535",borderRadius:10,color:SUBTEXT,fontSize:13,fontWeight:600,padding:"11px 6px",cursor:"pointer"}}>📅 Non-monthly{schedRows.length?" · "+schedRows.length:""}</button>
            </div>

            {laOpen&&(
              <div style={{...card,borderRadius:12,padding:"4px 10px 10px"}}>
                <div style={{display:"grid",gridTemplateColumns:"1fr 68px 62px 66px",padding:"10px 6px 8px",fontSize:11.5,fontWeight:700,color:SUBTEXT,letterSpacing:1,textTransform:"uppercase"}}>
                  <span>Month</span>
                  <span style={{textAlign:"right",color:"#4a9eff"}}>Shared</span>
                  <span style={{textAlign:"right",color:"#ff8c4a"}}>Mine</span>
                  <span style={{textAlign:"right",color:"#00c88c"}}>Left</span>
                </div>
                {lookAheadMonths.map((r,i)=>{
                  const vs=netForIdx(i)+r.income-r.total;
                  return (
                    <div key={r.key} onClick={()=>{haptic();setSelPick(i===homeIdx?null:i);setLaOpen(false);stripTo(i,true);}}
                      style={{display:"grid",gridTemplateColumns:"1fr 68px 62px 66px",alignItems:"center",
                        padding:"9px 6px",fontSize:13.5,borderTop:"1px solid #1e2535",cursor:"pointer",
                        background:i===selIdx?"#15203a":"transparent"}}>
                      <span style={{color:i===selIdx?"#8ec5ff":SUBTEXT,fontWeight:i===selIdx?700:500}}>
                        {MONTHS[r.m-1]} {String(r.yr).slice(2)}
                        {r.extra!==0&&<span style={{color:r.extra<0?"#4ad07a":"#ffb84a",fontSize:12.5,fontWeight:700,marginLeft:5}}>{r.extra<0?"−":"+"}{fmt(r.extra)}</span>}
                      </span>
                      <span style={{textAlign:"right",color:"#4a9eff",fontWeight:600}}>{fmt(r.shared)}</span>
                      <span style={{textAlign:"right",color:"#ff8c4a",fontWeight:600}}>{fmt(r.personal)}</span>
                      <span style={{textAlign:"right",fontWeight:700,color:vs>=0?"#00c88c":"#ff4a6a"}}>{fmtS(vs)}</span>
                    </div>
                  );
                })}
                <div style={{fontSize:12,color:SUBTEXT,padding:"9px 6px 2px",lineHeight:1.5,borderTop:"1px solid #1e2535"}}>
                  Tap a month to open it. Each month is paid for by the payday before it, so {liveLabel} uses your live estimate ({fmt(viewerNet)} net, overtime included){isOwner?", months already paid for use the payslip,":""} and later months assume contracted hours only — no overtime — so they shift a little with each month's working days.
                </div>
              </div>
            )}

            {isOwner&&(
              <button onClick={()=>{
                if(isG){if(!window.confirm("Reset all personal bills to defaults? This cannot be undone."))return;updGB(INITIAL_GLYN_BILLS,true);updGC([]);updGBC({});}
                else{if(!window.confirm("Reset all shared bills to defaults? This cannot be undone."))return;updSB(INITIAL_SHARED_BILLS,true);updC([]);updBC({});}
              }} style={{background:"transparent",border:"none",color:SUBTEXT,fontSize:12.5,padding:"2px 0 4px",cursor:"pointer",alignSelf:"center"}}>
                Reset {isG?"my":"shared"} bills to defaults
              </button>
            )}
          </div>
          );
        })()}

        {tab==="Pay Calc"&&!isOwner&&(
          <div style={{display:"flex",flexDirection:"column",gap:14}}>
            <div style={{...card,background:"linear-gradient(135deg,#1a0a25,#0d1117)",border:"1px solid #c84aff"}}>
              <div style={{textAlign:"center",marginBottom:14}}>
                <div style={{fontSize:12.5,color:"#c84aff",fontWeight:700,letterSpacing:2,textTransform:"uppercase",marginBottom:6}}>Estimated Net Pay</div>
                <div style={{fontSize:38,fontWeight:700,color:"#c84aff"}}>{fmt(hollieCalc.net)}</div>
                <div style={{fontSize:12.5,color:SUBTEXT,marginTop:4}}>Surplus after {liveLabel}'s bills: <span style={{color:liveSurplus>=0?"#00c88c":"#ff4a6a",fontWeight:700}}>{fmtS(liveSurplus)}</span></div>
              </div>
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:8}}>
                {[["Annual Gross",fmt(hollieYear.annualGross)],["Annual Net",fmt(hollieYear.annualNet)]].map(([l,v])=>(
                  <div key={l} style={{background:"#0d1117",borderRadius:8,padding:"10px",textAlign:"center"}}>
                    <div style={{fontSize:11.5,color:SUBTEXT,textTransform:"uppercase",letterSpacing:1,marginBottom:4}}>{l}</div>
                    <div style={{fontSize:14,fontWeight:700,color:SUBTEXT}}>{v}</div>
                  </div>
                ))}
              </div>
            </div>

            <div style={card}>
              <SectionLabel>Overtime worked this month</SectionLabel>
              <label style={{fontSize:12.5,color:SUBTEXT,display:"flex",justifyContent:"space-between",marginBottom:5}}>
                <span>Hours worked <span style={{color:SUBTEXT}}>@ £{(HOLLIE_RATE*1.5).toFixed(2)}/h</span></span><span style={{color:"#c84aff",fontWeight:700}}>{hollieOtAccruing}h</span>
              </label>
              <input type="number" inputMode="decimal" value={hollieOtAccruing} onChange={e=>setHollieOt(parseFloat(e.target.value)||0)} style={numI}/>
              <div style={{fontSize:12,color:SUBTEXT,marginTop:6}}>Paid a month in arrears — these {hollieOtAccruing||0}h ({fmt(hollieOtAccruing*HOLLIE_RATE*1.5)}) land in <b style={{color:SUBTEXT}}>next month's</b> pay, not this one.</div>
            </div>

            <div style={card}>
              <SectionLabel>Sick days this month</SectionLabel>
              <label style={{fontSize:12.5,color:SUBTEXT,display:"flex",justifyContent:"space-between",marginBottom:5}}>
                <span>Days off sick <span style={{color:SUBTEXT}}>(half days are fine)</span></span><span style={{color:"#c84aff",fontWeight:700}}>{hollieSickNow}</span>
              </label>
              <input type="number" inputMode="decimal" step="0.5" min="0" value={hollieSickNow} aria-label="Days off sick this month"
                onChange={e=>setHollieSick(Math.max(0,Math.min(31,parseFloat(e.target.value)||0)))} style={numI}/>
              <div style={{fontSize:12,color:SUBTEXT,marginTop:6}}>Comes off <b style={{color:SUBTEXT}}>this month's</b> pay: each day takes off a day's pay ({fmt(HOLLIE_DAY_PAY)}) and adds Statutory Sick Pay ({fmt(hollieCalc.sspDay)} a day, whole days only){hollieSickNow>0?<> — {fmt(hollieCalc.sickOff-hollieCalc.sickPay)} less before tax</>:null}.</div>
            </div>

            <div style={card}>
              <SectionLabel>This month</SectionLabel>
              {[
                [`Base pay (flat monthly)`, fmt(hollieCalc.stdPay), SUBTEXT, false],
                [`Overtime (worked ${holliePrevName})`, fmt(hollieCalc.otPay), "#c84aff", false],
                ...(hollieCalc.sick>0?[[`Sick days (${hollieCalc.sick})`, "−"+fmt(hollieCalc.sickOff), "#ff6b8a", false]]:[]),
                ...(hollieCalc.sickPay>0?[["Sick pay (SSP)", "+"+fmt(hollieCalc.sickPay), "#00c88c", false]]:[]),
                ["Gross", fmt(hollieCalc.gross), "#e8eaf0", true],
                ["NOW Pension (salary sacrifice)", "−"+fmt(hollieCalc.pension), "#00c88c", false],
                ["Taxable pay", fmt(hollieCalc.taxable), SUBTEXT, false],
                ["Tax", "−"+fmt(hollieCalc.tax), "#ff6b8a", false],
                ["NI", "−"+fmt(hollieCalc.ni), "#ff8c4a", false],
                ["Student loan (Plan 2)", "−"+fmt(hollieCalc.sl), "#ffb84a", false],
                ["Net pay", fmt(hollieCalc.net), "#c84aff", true],
              ].map(([l,v,c,bold],i)=>(
                <div key={l} style={{display:"flex",justifyContent:"space-between",padding:"7px 0",borderTop:i?"1px solid #161b28":"none",fontSize:13.5}}>
                  <span style={{color:SUBTEXT}}>{l}</span><span style={{color:c,fontWeight:bold?800:600}}>{v}</span>
                </div>
              ))}
            </div>

            <div style={card}>
              <SectionLabel>Surplus · {liveName}</SectionLabel>
              <div style={{fontSize:12,color:SUBTEXT,marginBottom:4}}>This pay against {liveName}'s bills — the month it pays for</div>
              {[
                ["Net pay", fmt(hollieCalc.net), SUBTEXT, false],
                ...(laLive&&laLive.income?[["Other income", "+"+fmt(laLive.income), "#00c88c", false]]:[]),
                ["Your share of shared bills", "−"+fmt(laLive?laLive.shared:shHollie), "#ff6b8a", false],
                ["Your personal bills", "−"+fmt(laLive?laLive.personal:glOnly), "#ff8c4a", false],
                ["Left over", fmtS(liveSurplus), liveSurplus>=0?"#00c88c":"#ff4a6a", true],
              ].map(([l,v,c,bold],i)=>(
                <div key={l} style={{display:"flex",justifyContent:"space-between",padding:"7px 0",borderTop:i?"1px solid #161b28":"none",fontSize:13.5}}>
                  <span style={{color:SUBTEXT}}>{l}</span><span style={{color:c,fontWeight:bold?800:600}}>{v}</span>
                </div>
              ))}
            </div>

            <p style={{fontSize:12,color:SUBTEXT,textAlign:"center"}}>Estimate based on a flat {fmt(HOLLIE_FLAT_GROSS)}/month gross plus overtime at £{(HOLLIE_RATE*1.5).toFixed(2)}/h, with NOW Pension taken as salary sacrifice (before tax, NI &amp; student loan), then tax, NI and Plan 2 student loan on what's left. Each sick day takes off {fmt(HOLLIE_DAY_PAY)} (7.5 hours) and adds Statutory Sick Pay of {fmt(hollieCalc.sspDay)} for each whole day.</p>
          </div>
        )}

        {tab==="Pay Calc"&&isOwner&&(
          <div style={{display:"flex",flexDirection:"column",gap:14}}>
            <div style={{...card,background:"linear-gradient(135deg,#0a1525,#0d1117)",border:"1px solid #4a9eff"}}>
              <div style={{textAlign:"center",marginBottom:14}}>
                <div style={{fontSize:12.5,color:"#4a9eff",fontWeight:700,letterSpacing:2,textTransform:"uppercase",marginBottom:6}}>Estimated Net Pay</div>
                <div style={{fontSize:38,fontWeight:700,color:"#4a9eff"}}>{fmt(cr.net)}</div>
                <div style={{fontSize:12.5,color:SUBTEXT,marginTop:4}}>Surplus after {liveLabel}'s bills: <span style={{color:liveSurplus>=0?"#00c88c":"#ff4a6a",fontWeight:700}}>{fmtS(liveSurplus)}</span></div>
              </div>
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:8}}>
                {[["Annual Gross",fmt(cr.annualGross),"#7c6fff"],["Annual Net",fmt(cr.annualNet),"#4a9eff"],["Annual Tax",fmt(cr.annualTax),"#ff6b8a"],["Annual NI",fmt(cr.annualNI),"#ff8c4a"]].map(([l,v,c])=>(
                  <div key={l} style={{background:"#0d1117",borderRadius:8,padding:"10px",textAlign:"center"}}>
                    <div style={{fontSize:11.5,color:SUBTEXT,textTransform:"uppercase",letterSpacing:1,marginBottom:4}}>{l}</div>
                    <div style={{fontSize:14,fontWeight:700,color:c}}>{v}</div>
                  </div>
                ))}
              </div>
            </div>
            <div style={card}>
              <SectionLabel>Inputs</SectionLabel>
              <div style={{marginBottom:10}}>
                <label style={{fontSize:12.5,color:SUBTEXT,display:"flex",justifyContent:"space-between",marginBottom:5}}>
                  <span>Standard Hours</span><span style={{color:SUBTEXT}}>{getCurrentMonthHours()}hrs this month</span>
                </label>
                <input type="number" value={ci.stdHrs} onChange={e=>setC("stdHrs",parseFloat(e.target.value)||0)} style={numI}/>
              </div>
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10,marginBottom:10}}>
                <div>
                  <label style={{fontSize:12.5,color:SUBTEXT,display:"flex",justifyContent:"space-between",alignItems:"flex-start",gap:6,marginBottom:5}}><span>Overtime Hrs<span style={{display:"block",fontSize:11.5}}>@£{PAY.otRate}</span></span><span style={{color:"#4affd4",fontWeight:700}}>{ci.otHrs}h</span></label>
                  <input type="range" min={0} max={80} step={0.25} value={ci.otHrs}
                    onChange={e=>setC("otHrs",parseFloat(e.target.value))}
                    style={{width:"100%",accentColor:"#4affd4",marginBottom:6,cursor:"pointer"}}/>
                  <input type="number" value={ci.otHrs} onChange={e=>setC("otHrs",parseFloat(e.target.value)||0)} style={numI}/>
                </div>
                <div>
                  <label style={{fontSize:12.5,color:SUBTEXT,display:"flex",justifyContent:"space-between",alignItems:"flex-start",gap:6,marginBottom:5}}><span>Weekend OT<span style={{display:"block",fontSize:11.5}}>@£{PAY.weekendOtRate}</span></span><span style={{color:"#00c88c",fontWeight:700}}>{ci.weekendOtHrs}h</span></label>
                  <input type="range" min={0} max={40} step={0.25} value={ci.weekendOtHrs}
                    onChange={e=>setC("weekendOtHrs",parseFloat(e.target.value))}
                    style={{width:"100%",accentColor:"#00c88c",marginBottom:6,cursor:"pointer"}}/>
                  <input type="number" value={ci.weekendOtHrs} onChange={e=>setC("weekendOtHrs",parseFloat(e.target.value)||0)} style={numI}/>
                </div>
                <div>
                  <label style={{fontSize:12.5,color:SUBTEXT,display:"flex",justifyContent:"space-between",alignItems:"flex-start",gap:6,marginBottom:5}}><span>Holiday Hrs<span style={{display:"block",fontSize:11.5}}>paid @ base rate</span></span><span style={{color:"#ffb84a",fontWeight:700}}>{ci.holidayHrs||0}h</span></label>
                  <input type="range" min={0} max={80} step={0.25} value={ci.holidayHrs||0}
                    onChange={e=>setC("holidayHrs",parseFloat(e.target.value))}
                    style={{width:"100%",accentColor:"#ffb84a",marginBottom:6,cursor:"pointer"}}/>
                  <input type="number" value={ci.holidayHrs||0} onChange={e=>setC("holidayHrs",parseFloat(e.target.value)||0)} style={numI}/>
                </div>
              </div>
              <div style={{marginBottom:10}}>
                <label style={{fontSize:12.5,color:SUBTEXT,display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:5}}>
                  <span>Performance Bonus</span>
                  {Number(ci.bonus)!==bonusAuto&&(
                    <button onClick={()=>setC("bonus",bonusAuto)} style={{background:"none",border:"none",color:SUBTEXT,fontSize:12.5,cursor:"pointer",textDecoration:"underline",padding:0}}>
                      Reset to £{bonusAuto}
                    </button>
                  )}
                </label>
                <input type="number" value={ci.bonus} onChange={e=>setC("bonus",parseFloat(e.target.value)||0)} style={numI}/>
                <div style={{fontSize:12,color:SUBTEXT,marginTop:5,lineHeight:1.5}}>
                  {Number(ci.bonus)!==bonusAuto
                    ?"Your own figure, for this pay period."
                    :slipNow
                      ?"From your "+slipNow.month+" payslip."
                      :"Assumed: a slight low-ball, as the bonus varies. This pay period's payslip gives the real figure."}
                </div>
              </div>
              <div style={{marginTop:4}}>
                <label style={{fontSize:13.5,color:SUBTEXT,display:"block",marginBottom:8}}>Hourly Allowance</label>
                <div style={{display:"grid",gridTemplateColumns:"repeat(3,1fr)",gap:6,marginBottom:8}}>
                  {PAY.bonusTiers.map((tier,i)=>{
                    const isActive=Math.abs(tier.allowance-effectiveAllowance)<0.005;
                    const isAuto=autoAllowance.value!=null&&Math.abs(tier.allowance-autoAllowance.value)<0.005;
                    const colors=[SUBTEXT,"#4a9eff","#7c6fff","#c84aff","#ffb84a","#00c88c"];
                    return(
                      <button key={i} onClick={()=>saveTierOverride(isAuto||tierOverride===i?null:i)} style={{
                        background:isActive?colors[i]+"22":"#1e2535",
                        border:"1px solid "+(isActive?colors[i]:"#2a3050"),
                        borderRadius:8,padding:"8px 4px",cursor:"pointer",textAlign:"center"
                      }}>
                        <div style={{fontSize:13,fontWeight:700,color:isActive?colors[i]:SUBTEXT}}>+£{tier.allowance.toFixed(2)}/hr</div>
                        {isAuto&&<div style={{fontSize:11.5,color:isActive?colors[i]:SUBTEXT,marginTop:2,opacity:0.8}}>payslip</div>}
                      </button>
                    );
                  })}
                </div>
                <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",fontSize:13,color:SUBTEXT}}>
                  <span>Effective rate: <span style={{color:"#e8eaf0",fontWeight:700}}>£{(PAY.baseRate+effectiveAllowance).toFixed(2)}/hr</span></span>
                  {tierOverride!==null&&(
                    <button onClick={()=>saveTierOverride(null)} style={{background:"none",border:"none",color:SUBTEXT,fontSize:12.5,cursor:"pointer",textDecoration:"underline"}}>
                      Reset to auto
                    </button>
                  )}
                </div>
                {tierOverride!==null
                  ?<div style={{fontSize:12.5,color:"#ffb84a",marginTop:6}}>⚠ Manual override active -- resets next month</div>
                  :autoAllowance.note&&<div style={{fontSize:12,color:SUBTEXT,marginTop:6}}>{autoAllowance.note}.</div>}
              </div>
            </div>
            <div style={card}>
              <SectionLabel>Gross Breakdown</SectionLabel>
              {[
                ["Standard Pay", effHrs.stdHrs+"hrs x £"+(PAY.baseRate+effectiveAllowance).toFixed(2), fmt(cr.stdPay), "#e8eaf0"],
                ["Overtime Pay", effHrs.otHrs+"hrs x £"+PAY.otRate, fmt(cr.otPay), "#4affd4"],
                ["Weekend OT",   effHrs.weekendOtHrs+"hrs x £"+PAY.weekendOtRate, fmt(cr.wkPay), "#00c88c"],
                ["Perf. Bonus",  "", fmt(cr.bonus), "#ffb84a"],
              ].map(([l,sub,v,c])=>(
                <div key={l} style={{...row,flexDirection:"column",gap:2}}>
                  <div style={{display:"flex",justifyContent:"space-between"}}><span style={{color:SUBTEXT}}>{l}</span><span style={{fontWeight:700,color:c}}>{v}</span></div>
                  {sub&&<span style={{fontSize:12,color:SUBTEXT}}>{sub}</span>}
                </div>
              ))}
              <div style={{display:"flex",justifyContent:"space-between",padding:"10px 0",borderTop:"1px solid #2a3050",marginTop:4}}>
                <span style={{color:"#e8eaf0",fontWeight:700}}>Total Gross</span>
                <span style={{fontSize:16,fontWeight:700,color:"#7c6fff"}}>{fmt(cr.gross)}</span>
              </div>
            </div>
            <div style={card}>
              <SectionLabel>Deductions</SectionLabel>
              {[
                ["Income Tax (20%)",  "Tax-free: "+fmt(PAY.taxFreeMonthly)+"/mo", fmt(cr.tax),  "#ff6b8a"],
                ["National Insurance","8% to £4,189 | 2% above",                  fmt(cr.ni),   "#ff8c4a"],
                ["NEST Pension (4%)", "On qualifying earnings",                    fmt(cr.nest), "#ffb84a"],
                ["Student Loan P2",   "9% above "+fmt(slThresholdFor(payDateForKey(getCurrentPayPeriodKey())))+"/mo", fmt(cr.sl),   "#c84aff"],
              ].map(([l,sub,v,c])=>(
                <div key={l} style={{...row,flexDirection:"column",gap:2}}>
                  <div style={{display:"flex",justifyContent:"space-between"}}><span style={{color:SUBTEXT}}>{l}</span><span style={{fontWeight:700,color:c}}>-{v}</span></div>
                  <span style={{fontSize:12,color:SUBTEXT}}>{sub}</span>
                </div>
              ))}
              <div style={{display:"flex",justifyContent:"space-between",padding:"10px 0",borderTop:"1px solid #2a3050",marginTop:4}}>
                <span style={{color:"#e8eaf0",fontWeight:700}}>Total Deductions</span>
                <span style={{fontSize:16,fontWeight:700,color:"#ff4a6a"}}>-{fmt(cr.deductions)}</span>
              </div>
            </div>
          </div>
        )}

        {tab==="Pay Info"&&(
          <div style={{display:"flex",flexDirection:"column",gap:12}}>
            {latest&&prevMonth&&(
              <div style={card}>
                <SectionLabel>This Month vs Last</SectionLabel>
                {[
                  ["Gross",  latest.gross,  prevMonth.gross,  "#7c6fff"],
                  ["Net",    latest.net,    prevMonth.net,    "#4a9eff"],
                  ["Tax",    latest.tax,    prevMonth.tax,    "#ff6b8a"],
                  ["NI",     latest.ni,     prevMonth.ni,     "#ff8c4a"],
                  ["NEST",   latest.nest,   prevMonth.nest,   "#00c88c"],
                  ["Bonus",  latest.bonus,  prevMonth.bonus,  "#c84aff"],
                  ["OT Pay", latest.ot,     prevMonth.ot,     "#4affd4"],
                ].map(([l,cur,prev,c],i,arr)=>{
                  const diff=cur-prev;
                  return(
                    <div key={l} style={{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"10px 0",borderBottom:i<arr.length-1?"1px solid #1a1f2e":"none"}}>
                      <span style={{fontSize:13.5,color:SUBTEXT,width:60}}>{l}</span>
                      <span style={{fontSize:13.5,fontWeight:700,color:c}}>{fmt(cur)}</span>
                      <span style={{fontSize:13,fontWeight:600,color:diff===0?SUBTEXT:diff>0?"#00c88c":"#ff6b8a",width:80,textAlign:"right"}}>{diff===0?"--":(diff>0?"+":"")+fmt(Math.abs(diff))}</span>
                    </div>
                  );
                })}
              </div>
            )}
            <div style={card}>
              <SectionLabel>Pay Rates</SectionLabel>
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:8,marginBottom:10}}>
                {[
                  {label:"Base Rate",  value:"£"+PAY.baseRate+"/hr",      sub:"Standard hours",    accent:"#4a9eff"},
                  {label:"OTE Rate",   value:"£"+(PAY.baseRate+effectiveAllowance).toFixed(2)+"/hr", sub:"base + allowance", accent:"#00c88c"},
                  {label:"Overtime",   value:"£"+PAY.otRate+"/hr",         sub:"Weekday OT",        accent:"#4affd4"},
                  {label:"Weekend OT", value:"£"+PAY.weekendOtRate+"/hr",  sub:"Weekend OT",        accent:"#ffb84a"},
                ].map(k=>(
                  <div key={k.label} style={{background:"#0d1117",borderRadius:8,padding:"10px",textAlign:"center"}}>
                    <div style={{fontSize:11.5,color:SUBTEXT,fontWeight:700,letterSpacing:1,textTransform:"uppercase",marginBottom:5}}>{k.label}</div>
                    <div style={{fontSize:18,fontWeight:700,color:k.accent}}>{k.value}</div>
                    <div style={{fontSize:12,color:SUBTEXT,marginTop:2}}>{k.sub}</div>
                  </div>
                ))}
              </div>
            </div>
            <div style={card}>
              <SectionLabel>Employment Details</SectionLabel>
              {[
                ["Employer",           "JLI Trading Limited"],
                ["Tax Code",           PAY.taxCode],
                ["NI Category",        PAY.niCategory],
                ["NEST Pension",       "4% from pay (+1% tax relief)"],
                ["Student Loan",       "Plan 2 (30-year write-off)"],
                ["Tax-Free Allowance", fmt(PAY.taxFreeMonthly)+"/mo"],
                ["Standard Day",       (typeof getRateFor === "function" ? (() => { const months = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"]; const now = new Date(); const monthStr = months[now.getMonth()] + " " + now.getFullYear(); const rate = getRateFor(monthStr); const h = Math.floor(rate.stdDayHrs); const m = Math.round((rate.stdDayHrs - h) * 60); return h + "hrs" + (m > 0 ? " " + m + "min" : ""); })() : "8hrs 15min")],
                ["This Month's Hours", getCurrentMonthHours()+"hrs"],
              ].map(([l,v],i,arr)=>(
                <StatRow key={l} label={l} value={v} last={i===arr.length-1}/>
              ))}
            </div>
            <div style={card}>
              <SectionLabel>Recent Bonus History</SectionLabel>
              {allSorted.slice(-10).reverse().map((r,i,arr)=>(
                <StatRow key={r.month} label={r.month} color={r.bonus>=240?"#00c88c":r.bonus>=200?"#ffb84a":r.bonus>=160?"#7c6fff":r.bonus>0?"#4a9eff":SUBTEXT} value={r.bonus>0?fmt(r.bonus):"--"} last={i===arr.length-1}/>
              ))}
            </div>
          </div>
        )}

        {tab==="Payslips"&&(()=>{
          // The list of payslips folds away so Pay over time is close by (it shows anyway when there are none).
          const listOpen=payslipsOpen||history.length===0;
          return(
          <div>
              <div style={{background:"#2a0f15",border:"1px solid #ff4a6a",borderRadius:10,padding:"16px 14px",marginBottom:14,display:deleteConfirm?"block":"none"}}>
                <div style={{fontSize:13.5,fontWeight:700,color:"#ff4a6a",marginBottom:8}}>Delete {deleteConfirm}?</div>
                <div style={{fontSize:12.5,color:SUBTEXT,marginBottom:14}}>This will permanently remove this payslip from your history.</div>
                <div style={{display:"flex",gap:8}}>
                  <button onClick={()=>deletePayslip(deleteConfirm)} style={{flex:1,background:"#ff4a6a",border:"none",borderRadius:8,color:"#fff",fontSize:13.5,fontWeight:700,padding:"10px",cursor:"pointer"}}>Delete</button>
                  <button onClick={()=>setDeleteConfirm(null)} style={{flex:1,background:"#1e2535",border:"none",borderRadius:8,color:SUBTEXT,fontSize:13.5,padding:"10px",cursor:"pointer"}}>Cancel</button>
                </div>
              </div>
            <div style={{...card,padding:0,overflow:"hidden",marginBottom:10}}>
              <button onClick={()=>{haptic();setPayslipsOpen(o=>!o);}} aria-expanded={listOpen}
                style={{width:"100%",display:"flex",justifyContent:"space-between",alignItems:"center",background:"none",border:"none",padding:"13px 14px",cursor:"pointer",textAlign:"left"}}>
                <span style={{fontSize:14,fontWeight:700,color:"#e8eaf0"}}>All payslips <span style={{color:SUBTEXT,fontWeight:600}}>· {history.length}</span></span>
                <span style={{fontSize:13,color:SUBTEXT}}>{listOpen?"▾":"▸"}</span>
              </button>
              {listOpen&&(<>
              <div style={{padding:"0 10px 10px"}}>
                <div style={{position:"relative"}}>
                  <input placeholder="Search e.g. Jan 2025..." value={payslipSearch} onChange={e=>setPayslipSearch(e.target.value)}
                    style={{...inp,paddingLeft:36,background:"#141824"}}/>
                  <span style={{position:"absolute",top:"50%",left:12,transform:"translateY(-50%)",fontSize:14,pointerEvents:"none"}}>🔍</span>
                </div>
              </div>
              <div style={{display:"grid",gridTemplateColumns:"68px 1fr 1fr 26px",padding:"9px 10px",background:"#0d1117",fontSize:11.5,fontWeight:700,color:SUBTEXT,letterSpacing:0.5,textTransform:"uppercase"}}>
                <span>Month</span>
                <span style={{textAlign:"right"}}>Gross / Net</span>
                <span style={{textAlign:"right"}}>Tax / NI</span>
                <span></span>
              </div>
              <div style={{maxHeight:"60vh",overflowY:"auto"}}>
                {filteredHistory.map((r,i)=>(
                  <div key={r.month}>
                    <div onClick={()=>setExpandedPayslip(expandedPayslip===r.month?null:r.month)}
                      style={{display:"grid",gridTemplateColumns:"68px 1fr 1fr 26px",padding:"10px",fontSize:12.5,background:i%2===0?"#141824":"#111520",borderBottom:"1px solid #1a1f2e",cursor:"pointer",alignItems:"center"}}>
                      <span style={{fontSize:13,fontWeight:600,color:SUBTEXT}}>{r.month}</span>
                      <span style={{textAlign:"right"}}>
                        <div style={{color:"#7c6fff",fontSize:12.5}}>{fmt(r.gross)}</div>
                        <div style={{color:"#4a9eff",fontWeight:700,fontSize:13}}>{fmt(r.net)}</div>
                      </span>
                      <span style={{textAlign:"right"}}>
                        <div style={{color:"#ff6b8a",fontSize:12.5}}>{fmt(r.tax)}</div>
                        <div style={{color:"#ff8c4a",fontSize:12.5}}>{fmt(r.ni)}</div>
                      </span>
                      <button onClick={e=>{e.stopPropagation();setDeleteConfirm(r.month);}}
                        style={{background:"none",border:"none",color:SUBTEXT,fontSize:14,cursor:"pointer",padding:0,textAlign:"center"}}>🗑</button>
                    </div>
                    {expandedPayslip===r.month&&(
                      <div style={{background:"#0d1525",borderBottom:"1px solid #1e2535",padding:"12px 14px"}}>
                        <div style={{display:"grid",gridTemplateColumns:"repeat(3,1fr)",gap:8,marginBottom:8}}>
                          {[
                            ["Gross",    fmt(r.gross),               "#7c6fff"],
                            ["Net",      fmt(r.net),                 "#4a9eff"],
                            ["Tax",      fmt(r.tax),                 "#ff6b8a"],
                            ["NI",       fmt(r.ni),                  "#ff8c4a"],
                            ["NEST",     r.nest>0?fmt(r.nest):"--",   "#00c88c"],
                            ["Bonus",    r.bonus>0?fmt(r.bonus):"--", "#c84aff"],
                            ["OT Pay",   r.ot>0?fmt(r.ot):"--",      "#4affd4"],
                            ["St. Loan", r.sl>0?fmt(r.sl):"--",      "#ffb84a"],
                            ["Date",     r.date||"--",                SUBTEXT],
                          ].map(([l,v,c])=>(
                            <div key={l} style={{background:"#111827",borderRadius:8,padding:"8px",textAlign:"center"}}>
                              <div style={{fontSize:11.5,color:SUBTEXT,marginBottom:3,textTransform:"uppercase",letterSpacing:0.5}}>{l}</div>
                              <div style={{fontSize:13,fontWeight:700,color:c}}>{v}</div>
                            </div>
                          ))}
                        </div>
                        {r.note&&<div style={{fontSize:13,color:"#a0c0ff",background:"#111827",borderRadius:8,padding:"8px 10px",marginBottom:8,whiteSpace:"pre-line",lineHeight:1.5}}>{r.note}</div>}
                        <textarea placeholder="Add a note for this month..." value={notes[r.month]||""}
                          onChange={e=>{const n={...notes,[r.month]:e.target.value};updNotes(n);}}
                          style={{width:"100%",boxSizing:"border-box",background:"#111827",border:"1px solid #2a3050",borderRadius:8,color:SUBTEXT,fontSize:13,padding:"10px",resize:"vertical",minHeight:60,fontFamily:"inherit",lineHeight:1.5}}/>
                      </div>
                    )}
                  </div>
                ))}
                {filteredHistory.length===0&&(
                  history.length === 0 ? (
                    <div style={{padding:"40px 20px",textAlign:"center"}}>
                      <div style={{fontSize:36,marginBottom:8}}>💼</div>
                      <div style={{fontSize:14,color:SUBTEXT,fontWeight:600,marginBottom:6}}>No payslips yet</div>
                      <div style={{fontSize:13,color:SUBTEXT,marginBottom:14}}>Upload your first payslip PDF to start tracking</div>
                      <button onClick={()=>{haptic();setShowPayslipUpload(true);setTab("Diag");}} style={{background:"#4a9eff",border:"none",borderRadius:8,color:"#000",fontSize:13,fontWeight:700,padding:"10px 18px",cursor:"pointer"}}>Go to Upload</button>
                    </div>
                  ) : (
                    <div style={{padding:"32px",textAlign:"center",color:SUBTEXT,fontSize:13.5}}>No payslips match "{payslipSearch}"</div>
                  )
                )}
                <div style={{display:"grid",gridTemplateColumns:"68px 1fr 1fr 26px",padding:"10px",fontSize:12.5,fontWeight:700,background:"#0d1117",borderTop:"2px solid #2a3050"}}>
                  <span style={{color:SUBTEXT,fontSize:12,textTransform:"uppercase",letterSpacing:0.5}}>Totals</span>
                  <span style={{textAlign:"right"}}>
                    <div style={{color:"#7c6fff"}}>{fmt(ts.gross)}</div>
                    <div style={{color:"#4a9eff"}}>{fmt(ts.net)}</div>
                  </span>
                  <span style={{textAlign:"right"}}>
                    <div style={{color:"#ff6b8a"}}>{fmt(ts.tax)}</div>
                    <div style={{color:"#ff8c4a"}}>{fmt(ts.ni)}</div>
                  </span>
                  <span></span>
                </div>
              </div>
              </>)}
            </div>
            {listOpen&&<p style={{fontSize:12,color:SUBTEXT,textAlign:"center",marginTop:4,marginBottom:12}}>Tap a row to expand full detail - add notes or delete</p>}

            {latest&&(()=>{
              const allowanceRate = allowanceAfter(latest);
              const said = saidAllowance(latest)!=null;
              const active = allowanceRate>0;
              const [mo,yr] = latest.month.split(" ");
              const moIdx = MONTHS.indexOf(mo);
              const nextMo = MONTHS[(moIdx+1)%12];
              const nextYr = moIdx===11 ? parseInt(yr)+1 : parseInt(yr);
              return(
                <div style={{marginTop:12,background:active?"#0a1a10":"#1a0f0a",border:"1px solid "+(active?"#00c88c":"#ff8c4a"),borderRadius:12,padding:"14px 16px"}}>
                  <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:6}}>
                    <span style={{fontSize:18}}>{active?"✅":"❌"}</span>
                    <span style={{fontSize:13.5,fontWeight:700,color:active?"#00c88c":"#ff8c4a"}}>
                      Performance Allowance -- {nextMo} {nextYr}
                    </span>
                  </div>
                  <div style={{fontSize:13,color:SUBTEXT,lineHeight:1.7}}>
                    {said
                      ? <>Your <span style={{color:"#e8eaf0",fontWeight:600}}>{latest.month}</span> payslip says the allowance for <span style={{color:"#e8eaf0",fontWeight:600}}>{nextMo} {nextYr}</span> will be <span style={{color:active?"#00c88c":"#ff8c4a",fontWeight:700}}>+£{allowanceRate.toFixed(2)}/hr</span> on every hour. Pay Calc uses it.</>
                      : <>Your <span style={{color:"#e8eaf0",fontWeight:600}}>{latest.month}</span> payslip doesn't say next month's allowance, so Pay Calc assumes <span style={{color:active?"#00c88c":"#ff8c4a",fontWeight:700}}>+£{allowanceRate.toFixed(2)}/hr</span> for <span style={{color:"#e8eaf0",fontWeight:600}}>{nextMo} {nextYr}</span>. Upload the payslip again to read its messages.</>
                    }
                  </div>
                </div>
              );
            })()}
            {/* Pay over time (on the Dashboard until v1.28.0) */}
            <div style={{fontSize:13,color:SUBTEXT,fontWeight:600,margin:"16px 0 8px"}}>Pay over time</div>
            <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10,marginBottom:12}}>
              {[
                {label:"Latest Net",      value:fmt(latest?.net), sub:latest?.month,     accent:"#7c6fff"},
                {label:"FY Avg Net",      value:fmt(ts.avgNet),   sub:"Apr to now",      accent:"#ffb84a"},
              ].map(k=>(
                <div key={k.label} style={{...card,textAlign:"center",padding:"14px 10px"}}>
                  <div style={{fontSize:12.5,color:SUBTEXT,fontWeight:600,letterSpacing:0.5,textTransform:"uppercase",marginBottom:6}}>{k.label}</div>
                  <div style={{fontSize:22,fontWeight:700,color:k.accent,letterSpacing:-0.5}}>{k.value}</div>
                  <div style={{fontSize:12.5,color:SUBTEXT,marginTop:4}}>{k.sub}</div>
                </div>
              ))}
            </div>

            {history.length>0&&(()=>{
              const fyt=fyTotals(history);
              if(fyt.count===0) return null;
              return(
                <div style={{...card,marginBottom:12}}>
                  <SectionLabel>Tax Year {fyt.fyLabel} — On Track</SectionLabel>
                  <div style={{fontSize:12,color:SUBTEXT,marginBottom:8}}>Projected full year · based on {fyt.count}/12 payslips</div>
                  <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:8}}>
                    <div style={{background:"#0d1117",borderRadius:8,padding:"10px",textAlign:"center"}}>
                      <div style={{fontSize:12.5,color:SUBTEXT,marginBottom:4}}>Gross</div>
                      <div style={{fontSize:16,fontWeight:700,color:"#7c6fff"}}>{fmt(fyt.projGross)}</div>
                      <div style={{fontSize:12,color:SUBTEXT,marginTop:3}}>{fmt(fyt.gross)} so far</div>
                    </div>
                    <div style={{background:"#0d1117",borderRadius:8,padding:"10px",textAlign:"center"}}>
                      <div style={{fontSize:12.5,color:SUBTEXT,marginBottom:4}}>Net</div>
                      <div style={{fontSize:16,fontWeight:700,color:"#4a9eff"}}>{fmt(fyt.projNet)}</div>
                      <div style={{fontSize:12,color:SUBTEXT,marginTop:3}}>{fmt(fyt.net)} so far</div>
                    </div>
                  </div>
                </div>
              );
            })()}

            {latest&&prevMonth&&(()=>{
              return(
                <div style={{...card,marginBottom:12}}>
                  <SectionLabel>Latest vs Previous Month</SectionLabel>
                  <div style={{fontSize:12,color:SUBTEXT,marginBottom:8}}>{latest.month} vs {prevMonth.month}</div>
                  <div style={{display:"grid",gridTemplateColumns:"1fr 1fr 1fr",gap:8}}>
                    {[
                      {label:"Gross",diff:latest.gross-prevMonth.gross,prev:prevMonth.gross,val:fmt(latest.gross)},
                      {label:"Net",  diff:latest.net-prevMonth.net,    prev:prevMonth.net,  val:fmt(latest.net)},
                      {label:"Bonus",diff:latest.bonus-prevMonth.bonus,prev:prevMonth.bonus,val:fmt(latest.bonus)},
                    ].map(k=>{
                      const pct = k.prev > 0 ? Math.round((k.diff/k.prev)*1000)/10 : null;
                      return (
                        <div key={k.label} style={{background:"#0d1117",borderRadius:8,padding:"10px",textAlign:"center"}}>
                          <div style={{fontSize:12.5,color:SUBTEXT,marginBottom:4}}>{k.label}</div>
                          <div style={{fontSize:14,fontWeight:700,color:"#e8eaf0"}}>{k.val}</div>
                          <div style={{fontSize:12.5,fontWeight:600,color:k.diff>=0?"#00c88c":"#ff6b8a",marginTop:3}}>
                            <span style={{whiteSpace:"nowrap"}}>{k.diff>=0?"+":""}{fmt(Math.abs(k.diff))}</span>
                            {pct !== null && <span style={{display:"block",fontSize:11.5,opacity:0.7}}>({pct>=0?"+":""}{pct}%)</span>}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })()}

            <div style={{...card,marginBottom:12}}>
              <SectionLabel>Student Loan -- Plan 2</SectionLabel>
              <div style={{display:"flex",justifyContent:"space-between",marginBottom:8}}>
                <span style={{fontSize:13.5,color:SUBTEXT}}>{slProgress.elapsed} of {slProgress.total} years</span>
                <span style={{fontSize:13.5,fontWeight:700,color:"#c84aff"}}>{slProgress.pct}% complete</span>
              </div>
              <div style={{background:"#1e2535",borderRadius:99,height:8,overflow:"hidden",marginBottom:6}}>
                <div style={{width:slProgress.pct+"%",height:"100%",background:"linear-gradient(90deg,#7c6fff,#c84aff)",borderRadius:99}}/>
              </div>
              <div style={{display:"flex",justifyContent:"space-between",fontSize:12.5,color:SUBTEXT}}>
                <span>Started {SL_START_YEAR}</span>
                <span style={{color:SUBTEXT}}>{slProgress.yearsLeft} years to write-off</span>
                <span>Write-off {SL_WRITEOFF_YEAR}</span>
              </div>
            </div>

            <div style={{...card,marginBottom:12}}>
              <button onClick={()=>setShowAllTimeTotals(o=>!o)} style={{width:"100%",display:"flex",justifyContent:"space-between",alignItems:"center",background:"none",border:"none",cursor:"pointer",padding:0,marginBottom:showAllTimeTotals?12:0}}>
                <SectionLabel>All-Time Totals</SectionLabel>
                <span style={{fontSize:13,color:SUBTEXT,marginTop:-10}}>{showAllTimeTotals?"A":"V"}</span>
              </button>
              {showAllTimeTotals&&[
                ["Total Earned (Gross)", fmt(ts.gross), "#7c6fff"],
                ["Total Net Received",   fmt(ts.net),   "#4a9eff"],
                ["Total Tax Paid",       fmt(ts.tax),   "#ff6b8a"],
                ["Total NI Paid",        fmt(ts.ni),    "#ff8c4a"],
                ["Total NEST",           fmt(ts.nest),  "#00c88c"],
                ["Total Student Loan",   fmt(ts.sl),    "#ffb84a"],
                ["Total Bonuses",        fmt(ts.bonus), "#c84aff"],
                ["Total Overtime Pay",   fmt(ts.ot),    "#4affd4"],
              ].map(([l,v,c],i,arr)=>(
                <StatRow key={l} label={l} value={v} color={c} last={i===arr.length-1}/>
              ))}
            </div>

            <div style={{fontSize:13,color:SUBTEXT,fontWeight:600,marginBottom:8}}>Historical Charts</div>
            <div style={{border:"1px solid #1e2535",borderRadius:10,overflow:"hidden",marginBottom:8}}>
              <button onClick={()=>{haptic();setNetTrendOpen(o=>!o);}} style={{width:"100%",display:"flex",justifyContent:"space-between",alignItems:"center",padding:"13px 14px",background:"#141824",border:"none",cursor:"pointer",color:"#e8eaf0"}}>
                <span style={{fontSize:13.5,fontWeight:600,color:SUBTEXT}}>Net Pay Trend</span>
                <span style={{fontSize:13,color:SUBTEXT}}>{netTrendOpen?"A":"V"}</span>
              </button>
              {netTrendOpen&&(
                <div style={{padding:"12px",background:"#111520"}}>
                  <div style={{display:"flex",justifyContent:"flex-end",gap:3,marginBottom:10}}>
                    {RANGES.map(r=>(
                      <button key={r} onClick={()=>setChartRange(r)} style={{
                        background:chartRange===r?"#4a9eff":"#1e2535",color:chartRange===r?"#fff":SUBTEXT,
                        border:"none",borderRadius:4,padding:"3px 7px",fontSize:12,fontWeight:600,cursor:"pointer"
                      }}>{r}</button>
                    ))}
                  </div>
                  <ResponsiveContainer width="100%" height={160}>
                    <LineChart data={chartData} margin={{top:8,right:12,left:0,bottom:0}}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#1e2535"/>
                      <XAxis dataKey="month" tick={{fill:SUBTEXT,fontSize:11}} tickLine={false} interval={chartEvery(chartData.length)} tickFormatter={chartMonth}/>
                      <YAxis tick={{fill:SUBTEXT,fontSize:11}} tickLine={false} tickFormatter={v=>"£"+v}/>
                      <Tooltip contentStyle={{background:"#1a1f2e",border:"1px solid #2a3050",borderRadius:6,color:"#e8eaf0",fontSize:12.5}} formatter={v=>fmt(v)}/>
                      <Line type="monotone" dataKey="net" stroke="#4a9eff" strokeWidth={2} dot={false} name="Net Pay"/>
                    </LineChart>
                  </ResponsiveContainer>
                </div>
              )}
            </div>
            {[
              {title:"Gross Pay",    key:"gross", color:"#7c6fff"},
              {title:"Tax Paid",     key:"tax",   color:"#ff6b8a"},
              {title:"NI Paid",      key:"ni",    color:"#ff8c4a"},
              {title:"NEST Pension", key:"nest",  color:"#00c88c"},
              {title:"Student Loan", key:"sl",    color:"#ffb84a"},
              {title:"Bonus",        key:"bonus", color:"#c84aff"},
              {title:"Overtime Pay", key:"ot",    color:"#4affd4"},
            ].map(c=>(
              <CollapsibleChart key={c.key} title={c.title} data={allSorted} dataKey={c.key} color={c.color}/>
            ))}
          </div>
          );
        })()}

        {tab==="Tax Year"&&(
          <div>
            <div style={{...card,marginBottom:14,background:"linear-gradient(135deg,#0f1a10,#0d1117)",border:"1px solid #00c88c"}}>
              <div style={{fontSize:12.5,fontWeight:700,color:"#00c88c",letterSpacing:2,textTransform:"uppercase",marginBottom:4}}>Tax Year Summaries</div>
              <p style={{fontSize:12.5,color:SUBTEXT,margin:0}}>Apr - Mar breakdown from your payslip history</p>
            </div>

            {groupByFY(history).map((fy,i)=>{
              const isCurrent=i===0;
              return(
                <div key={fy.label} style={{...card,marginBottom:12,border:"1px solid "+(isCurrent?"#00c88c":"#1e2535")}}>
                  <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:12}}>
                    <div>
                      <div style={{fontSize:13.5,fontWeight:700,color:isCurrent?"#00c88c":SUBTEXT}}>{fy.label}</div>
                      <div style={{fontSize:12,color:SUBTEXT,marginTop:2}}>{fy.months} month{fy.months!==1?"s":""} recorded{isCurrent?" - current year":""}</div>
                    </div>
                    {isCurrent&&<span style={{background:"#0a2a15",border:"1px solid #00c88c",borderRadius:12,fontSize:11.5,fontWeight:700,color:"#00c88c",padding:"3px 8px",letterSpacing:1}}>CURRENT</span>}
                  </div>
                  <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:6,marginBottom:10}}>
                    {[
                      {label:"Total Gross",value:fmt(fy.gross),accent:"#7c6fff"},
                      {label:"Total Net",  value:fmt(fy.net),  accent:"#4a9eff"},
                      {label:"Avg Net/Mo", value:fmt(fy.net/fy.months),accent:"#00c88c"},
                      {label:"Total Bonus",value:fmt(fy.bonus),accent:"#c84aff"},
                    ].map(k=>(
                      <div key={k.label} style={{background:"#0d1117",borderRadius:8,padding:"9px",textAlign:"center"}}>
                        <div style={{fontSize:11.5,color:SUBTEXT,textTransform:"uppercase",letterSpacing:1,marginBottom:3}}>{k.label}</div>
                        <div style={{fontSize:14,fontWeight:700,color:k.accent}}>{k.value}</div>
                      </div>
                    ))}
                  </div>
                  <SectionLabel>Deductions</SectionLabel>
                  {[
                    ["Income Tax",         fmt(fy.tax),  "#ff6b8a"],
                    ["National Insurance", fmt(fy.ni),   "#ff8c4a"],
                    ["NEST Pension",       fmt(fy.nest), "#ffb84a"],
                    ["Student Loan",       fmt(fy.sl),   "#c84aff"],
                    ["Overtime Pay",       fmt(fy.ot),   "#4affd4"],
                  ].map(([l,v,c],i,arr)=>(
                    <StatRow key={l} label={l} value={v} color={c} last={i===arr.length-1}/>
                  ))}
                  <div style={{display:"flex",justifyContent:"space-between",padding:"10px 0 0",fontSize:13,fontWeight:700}}>
                    <span style={{color:SUBTEXT}}>Total Deductions</span>
                    <span style={{color:"#ff4a6a"}}>{fmt(fy.tax+fy.ni+fy.nest+fy.sl)}</span>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {tab==="Leave"&&(()=>{
          const year = getLeaveYear();
          const entitlement = effectiveEntitlement(leaveSettings.baseEntitlement, leaveSettings.serviceDays);
          const taken = hoursTakenInYear(leaveLogs, year);
          const remaining = Math.round((entitlement - taken) * 100) / 100;
          const pct = Math.min(100, Math.round((taken / entitlement) * 100));
          const yearLogs = logsForYear(leaveLogs, year);
          const inp2 = {background:"#141824",border:"1px solid #1e2535",borderRadius:8,color:"#e8eaf0",fontSize:13.5,padding:"10px 12px",width:"100%",boxSizing:"border-box",fontFamily:"inherit"};

          return (
            <div style={{padding:"14px 14px 0"}}>

              {/* Settings toggle */}
              {leaveEditSettings && leaveDraftSettings ? (
                <div style={{...card,marginBottom:14,border:"1px solid #4a9eff44"}}>
                  <div style={{fontSize:11.5,color:SUBTEXT,fontWeight:700,letterSpacing:1,textTransform:"uppercase",marginBottom:12}}>Leave Settings</div>
                  {[
                    ["Base Entitlement (days)", "baseEntitlement", "number"],
                    ["Service Days (0-6)", "serviceDays", "number"],
                    ["Start Year at JLI", "startYear", "number"],
                  ].map(([label, key, type]) => (
                    <div key={key} style={{marginBottom:10}}>
                      <label style={{fontSize:12.5,color:SUBTEXT,display:"block",marginBottom:5}}>{label}</label>
                      <input type={type} value={leaveDraftSettings[key]}
                        onChange={e=>setLeaveDraftSettings(s=>({...s,[key]:parseInt(e.target.value)||0}))}
                        style={inp2}/>
                    </div>
                  ))}
                  <div style={{fontSize:12.5,color:SUBTEXT,marginBottom:12,lineHeight:1.6}}>
                    Service days are added on June 1st each year. Current effective entitlement after June 1st: <span style={{color:"#4a9eff",fontWeight:700}}>{Math.round((leaveDraftSettings.baseEntitlement + Math.min(leaveDraftSettings.serviceDays,6)) * STD_DAY_HRS * 100)/100}h ({leaveDraftSettings.baseEntitlement + Math.min(leaveDraftSettings.serviceDays,6)} days x {STD_DAY_HRS}h)</span>
                  </div>
                  <div style={{display:"flex",gap:8}}>
                    <button onClick={()=>{haptic();setLeaveEditSettings(false);}} style={{flex:1,background:"#1e2535",border:"none",borderRadius:8,color:SUBTEXT,fontSize:13.5,fontWeight:600,padding:"11px",cursor:"pointer"}}>Cancel</button>
                    <button onClick={saveLeaveSettings} style={{flex:2,background:"#4a9eff",border:"none",borderRadius:8,color:"#000",fontSize:13.5,fontWeight:700,padding:"11px",cursor:"pointer"}}>Save Settings</button>
                  </div>
                </div>
              ) : (
                <>
                  {/* Summary cards */}
                  <div style={{display:"grid",gridTemplateColumns:"1fr 1fr 1fr",gap:8,marginBottom:14}}>
                    {[
                      {label:"Entitlement", value:entitlement+"h", sub:"~ "+Math.round(entitlement/STD_DAY_HRS*10)/10+"d", accent:"#4a9eff"},
                      {label:"Taken",        value:taken+"h",       sub:"~ "+Math.round(taken/STD_DAY_HRS*10)/10+"d", accent:"#ff8c4a"},
                      {label:"Remaining",    value:remaining+"h",   sub:"~ "+Math.round(remaining/STD_DAY_HRS*10)/10+"d", accent:remaining>STD_DAY_HRS?"#00c88c":remaining>0?"#ffb84a":"#ff4a6a"},
                    ].map(k=>(
                      <div key={k.label} style={{...card,textAlign:"center",padding:"12px 6px"}}>
                        <div style={{fontSize:11.5,color:SUBTEXT,fontWeight:700,letterSpacing:1,textTransform:"uppercase",marginBottom:5}}>{k.label}</div>
                        <div style={{fontSize:16,fontWeight:800,color:k.accent}}>{k.value}</div>
                      </div>
                    ))}
                  </div>

                  {/* Progress bar */}
                  <div style={{...card,marginBottom:14}}>
                    <div style={{display:"flex",justifyContent:"space-between",fontSize:12.5,color:SUBTEXT,marginBottom:8}}>
                      <span>{year} Leave Year</span>
                      <span style={{color:"#4a9eff",fontWeight:700}}>{pct}% used</span>
                    </div>
                    <div style={{background:"#1e2535",borderRadius:99,height:10,overflow:"hidden",marginBottom:8}}>
                      <div style={{width:pct+"%",height:"100%",background:"linear-gradient(90deg,#ff8c4a88,#ff8c4a)",borderRadius:99,transition:"width 0.4s"}}/>
                    </div>
                    <div style={{display:"flex",justifyContent:"space-between",fontSize:12,color:SUBTEXT}}>
                      <span>{taken}h taken</span>
                      <span>{remaining}h remaining of {entitlement}h</span>
                    </div>
                    <button onClick={()=>{haptic();setLeaveDraftSettings({...leaveSettings});setLeaveEditSettings(true);}}
                      style={{marginTop:12,background:"none",border:"1px solid #1e2535",borderRadius:8,color:SUBTEXT,fontSize:12.5,padding:"7px 14px",cursor:"pointer",width:"100%"}}>
                      ⚙️ Edit entitlement settings
                    </button>
                  </div>
                </>
              )}

              {/* Estimate leave from historical payslips */}
              {history.length > 0 && (
                <button onClick={async ()=>{
                  haptic("medium");
                  if(!window.confirm("This will estimate leave taken from your payslip history and add entries. Existing manual entries won't be overwritten. Continue?")) return;

                  setImportMsg("Calculating from payslips...");
                  const newEntries = [];
                  const months = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];

                  history.forEach(p => {
                    const rate = getRateFor(p.month);
                    if (!rate) return;
                    let leaveHrs = 0;
                    if (p.holidayPay && p.holidayPay > 0) {
                      // New payslip format: direct holiday pay -> hours
                      leaveHrs = p.holidayPay / rate.baseRate;
                    } else {
                      // Legacy fallback: estimate from gross minus everything else
                      const ot = (p.ot || 0);
                      const wknd = (p.weekendOt || 0);
                      const hrlyAllowance = (p.hourlyAllowance || 0);
                      const bonus = (p.bonus || 0);
                      const baseLeavePay = p.gross - ot - wknd - hrlyAllowance - bonus;
                      const totalPaidHrs = baseLeavePay / rate.baseRate;
                      leaveHrs = Math.max(0, totalPaidHrs - rate.stdMonthlyHrs);
                    }

                    if (leaveHrs >= 0.5) {
                      // Round to nearest 0.25 (quarter hour)
                      const roundedHrs = Math.round(leaveHrs * 4) / 4;
                      // Use middle of the month as a placeholder date
                      const [mo, yr] = p.month.split(" ");
                      const monthIdx = months.indexOf(mo);
                      const dateStr = localISO(new Date(parseInt(yr), monthIdx, 15));
                      newEntries.push({
                        id: genUUID(),
                        date: dateStr,
                        hours: roundedHrs,
                        label: "Estimated from " + p.month + " payslip"
                      });
                    }
                  });

                  // Filter out months that already have leave logged (any entry in same month)
                  const existingMonths = new Set(leaveLogs.map(l => l.date.slice(0,7)));
                  const toAdd = newEntries.filter(e => !existingMonths.has(e.date.slice(0,7)));

                  if (toAdd.length === 0) {
                    setImportMsg("✓ No new leave to estimate");
                    setTimeout(()=>setImportMsg(""),3000);
                    return;
                  }

                  setLeaveLogs(prev => [...prev, ...toAdd].sort((a,b) => new Date(b.date) - new Date(a.date)));
                  if (user) {
                    for (const e of toAdd) {
                      try { await db.upsertLeaveLog(user.id, e); } catch(err) { console.error(err); }
                    }
                  }
                  setImportMsg(`✓ Estimated ${toAdd.length} month${toAdd.length!==1?"s":""} of leave`);
                  setTimeout(()=>setImportMsg(""),5000);
                }} style={{width:"100%",marginBottom:8,background:"#1a1a0a",border:"1px solid #ffb84a",borderRadius:8,color:"#ffb84a",fontSize:13,fontWeight:700,padding:"10px",cursor:"pointer"}}>
                  📊 Estimate Leave from Payslip History
                </button>
              )}

              {/* Log leave form */}
              <div style={{...card,marginBottom:14}}>
                <div style={{fontSize:11.5,color:SUBTEXT,fontWeight:700,letterSpacing:1,textTransform:"uppercase",marginBottom:12}}>Log Leave</div>
                <div style={{display:"grid",gridTemplateColumns:"1fr 80px",gap:8,marginBottom:8}}>
                  <div>
                    <label style={{fontSize:12.5,color:SUBTEXT,display:"block",marginBottom:5}}>Date</label>
                    <input type="date" value={leaveForm.date} onChange={e=>setLeaveForm(f=>({...f,date:e.target.value}))} style={inp2}/>
                  </div>
                  <div>
                    <label style={{fontSize:12.5,color:SUBTEXT,display:"block",marginBottom:5}}>Hours</label>
                    <input type="number" min="0.25" max="240" step="0.25" value={leaveForm.hours}
                      onChange={e=>setLeaveForm(f=>({...f,hours:e.target.value}))} style={inp2}/>
                  </div>
                </div>
                <div style={{marginBottom:10}}>
                  <label style={{fontSize:12.5,color:SUBTEXT,display:"block",marginBottom:5}}>Label (optional)</label>
                  <input type="text" placeholder="e.g. Christmas week, bank holiday..." value={leaveForm.label}
                    onChange={e=>setLeaveForm(f=>({...f,label:e.target.value}))}
                    onKeyDown={e=>e.key==="Enter"&&saveLeaveLog()}
                    style={inp2}/>
                </div>
                <button onClick={saveLeaveLog} disabled={!leaveForm.date||!leaveForm.hours}
                  style={{width:"100%",background:leaveForm.date&&leaveForm.hours?"#00c88c":"#1e2535",border:"none",borderRadius:8,color:leaveForm.date&&leaveForm.hours?"#000":SUBTEXT,fontSize:13.5,fontWeight:700,padding:"12px",cursor:leaveForm.date&&leaveForm.hours?"pointer":"default",transition:"background 0.2s"}}>
                  + Log Leave
                </button>
              </div>

              {/* Leave log for this year */}
              {yearLogs.length > 0 && (
                <div style={{...card,padding:0,overflow:"hidden",marginBottom:14}}>
                  <div style={{padding:"10px 12px",background:"#0d1117",fontSize:11.5,fontWeight:700,color:SUBTEXT,letterSpacing:0.5,textTransform:"uppercase",display:"grid",gridTemplateColumns:"80px 48px 1fr 28px"}}>
                    <span>Date</span><span style={{textAlign:"center"}}>Days</span><span>Label</span><span></span>
                  </div>
                  {yearLogs.map((l,i)=>(
                    <div key={l.id} style={{display:"grid",gridTemplateColumns:"80px 48px 1fr 28px",padding:"10px 12px",fontSize:13,background:i%2===0?"#141824":"#111520",borderBottom:"1px solid #1a1f2e",alignItems:"center"}}>
                      <span style={{color:SUBTEXT}}>{new Date(l.date).toLocaleDateString("en-GB",{day:"2-digit",month:"short"})}</span>
                      <span style={{textAlign:"center",color:"#ff8c4a",fontWeight:700}}>{l.hours}h</span>
                      <span style={{color:SUBTEXT,fontSize:12.5}}>{l.label||"--"}</span>
                      <button onClick={()=>deleteLeaveLog(l.id)} style={{background:"none",border:"none",color:SUBTEXT,fontSize:14,cursor:"pointer",padding:0,textAlign:"center"}}>🗑</button>
                    </div>
                  ))}
                  <div style={{display:"grid",gridTemplateColumns:"80px 48px 1fr 28px",padding:"10px 12px",fontSize:13,fontWeight:700,background:"#0d1117",borderTop:"2px solid #2a3050"}}>
                    <span style={{color:SUBTEXT,fontSize:12,textTransform:"uppercase",letterSpacing:0.5}}>Total</span>
                    <span style={{textAlign:"center",color:"#ff8c4a"}}>{taken}h</span>
                    <span></span><span></span>
                  </div>
                </div>
              )}

              {yearLogs.length === 0 && (
                <div style={{textAlign:"center",padding:"32px 20px"}}>
                  <div style={{fontSize:36,marginBottom:8}}>🏖️</div>
                  <div style={{fontSize:14,color:SUBTEXT,fontWeight:600,marginBottom:6}}>No leave logged for {year} yet</div>
                  <div style={{fontSize:13,color:SUBTEXT}}>Log leave above or it'll auto-import from your monthly timesheets</div>
                </div>
              )}

            </div>
          );
        })()}


        {tab==="Timesheet"&&(
          <div>
            {/* Summary cards: overtime once any short time is taken off (as payroll and the Pay Calc
                do), and what's left to work back to keep all of it */}
            {(()=>{
              const holDays=(accumulated.days||[]).filter(d=>d.isHoliday);
              const holCount=Math.round(holDays.reduce((s,d)=>s+(d.isHalf?STD_DAY_HRS/2:STD_DAY_HRS),0)*100)/100;
              const net=netOvertime(accumulated.days);
              const back=workBack(accumulated.days);
              const periodEnd="28 "+MONTHS[Number(getCurrentPayPeriodKey().split("-")[1])-1];
              return(
                <>
                  <div style={{display:"grid",gridTemplateColumns:"1fr 1fr 1fr",gap:8,marginBottom:14}}>
                    {[
                      {label:"Weekday OT",value:net.otHrs+"h",accent:"#4affd4"},
                      {label:"Weekend OT",value:net.weekendOtHrs+"h",accent:"#ffb84a"},
                      {label:"Holiday",value:holCount+"h",accent:"#00c88c"},
                    ].map(k=>(
                      <div key={k.label} style={{...card,textAlign:"center",padding:"12px 6px"}}>
                        <div style={{fontSize:11.5,color:SUBTEXT,fontWeight:700,letterSpacing:1,textTransform:"uppercase",marginBottom:6}}>{k.label}</div>
                        <div style={{fontSize:20,fontWeight:700,color:k.accent}}>{k.value}</div>
                        <div style={{fontSize:12,color:SUBTEXT,marginTop:2}}>this period</div>
                      </div>
                    ))}
                  </div>
                  {back.mins>0&&(
                    <div style={{...card,marginBottom:14,borderLeft:"3px solid #ffb84a"}}>
                      <div style={{fontSize:15,fontWeight:700,color:"#e8eaf0"}}>⏱️ Work back <span style={{color:"#ffb84a"}}>{fmtMins(back.mins)}</span> by {periodEnd}</div>
                      <div style={{fontSize:13,color:SUBTEXT,marginTop:4,lineHeight:1.45}}>
                        to keep all your overtime{back.owedMins>0?" (and "+fmtMins(back.owedMins)+" of basic pay)":""}. Extra time you work counts towards it; each weekly timesheet updates this.
                      </div>
                    </div>
                  )}
                </>
              );
            })()}

            {/* Monthly vs Weekly cross-check result */}
            {weeklyCheck && (
              <div style={{...card,marginBottom:14,borderLeft:"3px solid "+(weeklyCheck.status==="match"?"#00c88c":weeklyCheck.status==="no_weekly"?"#5a6480":"#ff6b8a")}}>
                <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:weeklyCheck.status==="mismatch"?10:0}}>
                  <div>
                    <div style={{fontSize:13.5,fontWeight:700,color:weeklyCheck.status==="match"?"#00c88c":weeklyCheck.status==="no_weekly"?SUBTEXT:"#ff6b8a"}}>
                      {weeklyCheck.status==="match" ? "✓ Monthly matches weekly" : weeklyCheck.status==="no_weekly" ? "No weekly data to compare" : "⚠ Monthly vs Weekly mismatch"}
                    </div>
                    <div style={{fontSize:12.5,color:SUBTEXT,marginTop:2}}>{weeklyCheck.month}{weeklyCheck.status==="match"?" · totals reconcile":""}</div>
                  </div>
                  <button onClick={()=>setWeeklyCheck(null)} style={{background:"none",border:"none",color:SUBTEXT,fontSize:16,cursor:"pointer"}}>✕</button>
                </div>
                {weeklyCheck.status==="mismatch" && (
                  <>
                    <div style={{fontSize:12.5,color:SUBTEXT,marginBottom:8}}>
                      Monthly total: {weeklyCheck.monthlyTotal}h · Weekly total: {weeklyCheck.weeklyTotal}h
                      {Math.abs(weeklyCheck.monthlyTotal-weeklyCheck.weeklyTotal)>0.02 && <span style={{color:"#ff6b8a"}}> (off by {Math.round(Math.abs(weeklyCheck.monthlyTotal-weeklyCheck.weeklyTotal)*100)/100}h)</span>}
                    </div>
                    <div style={{background:"#0d1117",borderRadius:8,overflow:"hidden"}}>
                      <div style={{display:"grid",gridTemplateColumns:"60px 40px 1fr 1fr",padding:"8px 10px",background:"#1a0a0a",fontSize:11.5,fontWeight:700,color:SUBTEXT,letterSpacing:1,textTransform:"uppercase"}}>
                        <span>Date</span><span>Day</span><span style={{textAlign:"right"}}>Monthly</span><span style={{textAlign:"right"}}>Weekly</span>
                      </div>
                      {weeklyCheck.mismatches.map((m,i)=>(
                        <div key={i} style={{display:"grid",gridTemplateColumns:"60px 40px 1fr 1fr",padding:"8px 10px",fontSize:12.5,borderBottom:"1px solid #1a1f2e",alignItems:"center"}}>
                          <span style={{color:SUBTEXT,fontWeight:600}}>{m.date}</span>
                          <span style={{color:SUBTEXT}}>{m.day}</span>
                          <span style={{textAlign:"right",color:m.type==="missing_monthly"?"#ff6b8a":"#e8eaf0",fontWeight:600}}>{m.monthly}</span>
                          <span style={{textAlign:"right",color:m.type==="missing_weekly"?"#ff6b8a":"#e8eaf0",fontWeight:600}}>{m.weekly}</span>
                        </div>
                      ))}
                    </div>
                    <p style={{fontSize:12,color:SUBTEXT,marginTop:8,lineHeight:1.5}}>These days differ between JLI's monthly summary and the weekly emails. Worth querying with JLI if the monthly total is wrong.</p>
                  </>
                )}
              </div>
            )}

            {/* Daily breakdown */}
            {accumulated.days&&accumulated.days.length>0?(
              <div style={{...card,padding:0,overflow:"hidden",marginBottom:14}}>
                <div style={{display:"grid",gridTemplateColumns:"60px 44px 1fr 68px 68px",padding:"10px",background:"#0d1117",fontSize:11.5,fontWeight:700,color:SUBTEXT,letterSpacing:0.5,textTransform:"uppercase",whiteSpace:"nowrap"}}>
                  <span>Date</span><span>Day</span><span style={{textAlign:"right"}}>Hours</span><span style={{textAlign:"right"}}>Wkdy OT</span><span style={{textAlign:"right"}}>Wknd OT</span>
                </div>
                <div style={{maxHeight:"60vh",overflowY:"auto",overscrollBehavior:"contain"}} onTouchStart={e=>e.stopPropagation()}>
                  {accumulated.days
                    .map((d,i)=>{
                    const isWeekend=d.day.toLowerCase().startsWith("sat")||d.day.toLowerCase().startsWith("sun");
                    const isHol=d.isHoliday||false;
                    const isPartHol=d.isPartialHol||false;
                    // A short weekday shows the time it was short, in red (−2.28h).
                    const short=dayShortHrs(d);
                    const wkdyOt=d.otHrs>0?"+"+d.otHrs+"h":short>0?"−"+short+"h":"--";
                    const wkdyColor=short>0?"#ff6b8a":"#4affd4";
                    if(isPartHol) return(
                      <div key={i} style={{display:"grid",gridTemplateColumns:"60px 44px 1fr 68px 68px",padding:"10px",fontSize:13,background:"#0d121a",borderBottom:"1px solid #1a2030",alignItems:"center",borderLeft:"3px solid #4a9eff"}}>
                        <span style={{color:SUBTEXT,fontWeight:600}}>{d.date}</span>
                        <span style={{color:"#4a9eff",fontWeight:700}}>{d.day}</span>
                        <span style={{textAlign:"right",fontSize:12.5}}><span style={{color:"#e8eaf0",fontWeight:600}}>{d.hours}</span><span style={{color:"#00c88c",fontWeight:600}}> +{d.holiday} hol</span></span>
                        <span style={{textAlign:"right",color:wkdyColor,fontWeight:600}}>{wkdyOt}</span>
                        <span style={{textAlign:"right",color:SUBTEXT}}>--</span>
                      </div>
                    );
                    if(isHol) return(
                      <div key={i} style={{display:"grid",gridTemplateColumns:"60px 44px 1fr 68px 68px",padding:"10px",fontSize:13,background:"#0d1a10",borderBottom:"1px solid #1a2e1a",alignItems:"center",borderLeft:"3px solid #00c88c"}}>
                        <span style={{color:SUBTEXT,fontWeight:600}}>{d.date}</span>
                        <span style={{color:"#00c88c",fontWeight:700}}>{d.day}</span>
                        <span style={{textAlign:"right",color:"#00c88c",fontWeight:700,fontSize:12.5}}>{d.holiday}</span>
                        <span style={{textAlign:"right",color:SUBTEXT,fontSize:12}}>leave</span>
                        <span style={{textAlign:"right",color:SUBTEXT}}>--</span>
                      </div>
                    );
                    return(
                      <div key={i} style={{display:"grid",gridTemplateColumns:"60px 44px 1fr 68px 68px",padding:"10px 10px",fontSize:13,background:i%2===0?"#141824":"#111520",borderBottom:"1px solid #1a1f2e",alignItems:"center"}}>
                        <span style={{color:SUBTEXT,fontWeight:600}}>{d.date}</span>
                        <span style={{color:isWeekend?"#ffb84a":SUBTEXT,fontWeight:isWeekend?700:400}}>{d.day}</span>
                        <span style={{textAlign:"right",color:"#e8eaf0",fontWeight:600}}>{d.hours}</span>
                        <span style={{textAlign:"right",color:wkdyColor,fontWeight:600}}>{wkdyOt}</span>
                        <span style={{textAlign:"right",color:"#ffb84a",fontWeight:600}}>{d.wkOtHrs>0?d.wkOtHrs+"h":"--"}</span>
                      </div>
                    );
                  })}
                </div>
              </div>
            ):(
              <div style={{...card,textAlign:"center",padding:"32px 16px",marginBottom:14}}>
                <div style={{fontSize:32,marginBottom:10}}>📋</div>
                <div style={{fontSize:13.5,color:SUBTEXT}}>No timesheets uploaded yet this month</div>
                <div style={{fontSize:12.5,color:SUBTEXT,marginTop:6}}>Go to Upload tab to add your weekly timesheet</div>
              </div>
            )}

            {/* Monthly timesheet history */}
            {monthlyTs.length > 0 && (()=>{
              return (
                <div style={{...card,padding:0,overflow:"hidden",marginBottom:14}}>
                  <div style={{padding:"10px 12px",background:"#0d1117",fontSize:11.5,fontWeight:700,color:SUBTEXT,letterSpacing:0.5,textTransform:"uppercase",display:"flex",justifyContent:"space-between",alignItems:"center"}}>
                    <span>Monthly Timesheet History</span>
                    <span style={{color:"#7c6fff"}}>{monthlyTs.length} months</span>
                  </div>
                  {monthlyTs.map((m, i) => {
                    // Hours as paid (29th–28th, shortfall out of overtime); the timesheet's own totals if a day is missing
                    const paid = m.month ? payrollHours(monthlyTs.flatMap(t => t.days || []), m.month) : null;
                    const hrs = paid && paid.complete ? paid : { stdHrs: m.stdHrs, otHrs: m.otHrs, weekendOtHrs: m.wkndHrs, holidayHrs: m.holHrs };
                    const h2 = v => Math.round((Number(v) || 0) * 100) / 100;
                    const disc = discrepancies.find(d => d.month === m.month);
                    const isOk = disc && disc.status === "ok";
                    const hasIssue = disc && disc.status === "discrepancy";
                    const dismissed = hasIssue && dismissedDiscs.includes(m.month);
                    const expanded = expandedMonth === m.month;
                    return (
                      <div key={m.emailId||i}>
                        <div onClick={()=>{haptic();setExpandedMonth(expanded?null:m.month);}}
                          style={{display:"grid",gridTemplateColumns:"80px 1fr 60px 28px",padding:"10px 12px",fontSize:13,background:i%2===0?"#141824":"#111520",borderBottom:"1px solid #1a1f2e",alignItems:"center",cursor:"pointer"}}>
                          <span style={{color:SUBTEXT,fontWeight:600,fontSize:12.5}}>{m.month||m.period.slice(0,5)}</span>
                          <span style={{color:SUBTEXT,fontSize:12}}>{m.totalHrs} - {h2(hrs.otHrs)}h OT - {h2(hrs.weekendOtHrs)}h wknd</span>
                          <span style={{textAlign:"right",fontSize:12.5,fontWeight:700,color:dismissed?SUBTEXT:hasIssue?"#ff6b8a":isOk?"#00c88c":SUBTEXT}}>
                            {hasIssue?(dismissed?"hidden":"⚠️ "+disc.items.length+" issue"+(disc.items.length>1?"s":"")):isOk?"✅ OK":"--"}
                          </span>
                          <span style={{textAlign:"right",color:SUBTEXT,fontSize:13}}>{expanded?"A":"V"}</span>
                        </div>
                        {expanded && (
                          <div style={{background:"#0d1117",borderBottom:"1px solid #1e2535",padding:"12px 14px"}}>
                            <div style={{display:"grid",gridTemplateColumns:"repeat(3,1fr)",gap:6,marginBottom:10}}>
                              {[
                                ["Std Hrs",  h2(hrs.stdHrs)+"h",  "#e8eaf0"],
                                ["OT Hrs",   h2(hrs.otHrs)+"h",   "#4affd4"],
                                ["Wknd Hrs", h2(hrs.weekendOtHrs)+"h", "#ffb84a"],
                                ["Hol Hrs",  h2(hrs.holidayHrs)+"h",  "#00c88c"],
                                ["Total",    m.totalHrs,    "#7c6fff"],
                                ["Period",   m.period ? m.period.replace("2026-","").replace(/-/g,"/") : "--", SUBTEXT],
                              ].map(([l,v,c])=>(
                                <div key={l} style={{background:"#111827",borderRadius:6,padding:"7px",textAlign:"center"}}>
                                  <div style={{fontSize:11.5,color:SUBTEXT,textTransform:"uppercase",letterSpacing:0.5,marginBottom:3}}>{l}</div>
                                  <div style={{fontSize:13,fontWeight:700,color:c}}>{v}</div>
                                </div>
                              ))}
                            </div>
                            {disc && disc.status === "discrepancy" && (
                              <div style={{background:"#1a0a0a",borderRadius:8,padding:"10px 12px",border:"1px solid #3a1a1a"}}>
                                <div style={{fontSize:12.5,fontWeight:700,color:"#ff6b8a",marginBottom:8}}>⚠️ Pay discrepancies found</div>
                                {disc.items.map((item,j)=>(
                                  <div key={j} style={{display:"flex",justifyContent:"space-between",padding:"5px 0",borderBottom:"1px solid #2a1a1a",fontSize:12.5}}>
                                    <span style={{color:SUBTEXT}}>{item.label}</span>
                                    <span>
                                      <span style={{color:SUBTEXT}}>exp </span>
                                      <span style={{color:"#e8eaf0",fontWeight:600}}>{fmt(item.expected)}</span>
                                      <span style={{color:SUBTEXT}}> - got </span>
                                      <span style={{color:item.diff>0?"#ff6b8a":"#4affd4",fontWeight:700}}>{fmt(item.actual)}</span>
                                      <span style={{color:item.diff>0?"#ff4a6a":"#00c88c",fontSize:12,marginLeft:4}}>{item.diff>0?"v":"^"}{fmt(Math.abs(item.diff))}</span>
                                    </span>
                                  </div>
                                ))}
                                <div style={{fontSize:12,color:SUBTEXT,marginTop:8,lineHeight:1.6}}>
                                  These are estimates based on your stored rates. Rounding differences under £1 are ignored. If a gap is large, raise it with payroll.
                                </div>
                                {dismissed ? (
                                  <button onClick={()=>{haptic();restoreDisc(m.month);}} style={{marginTop:10,width:"100%",background:"#141824",border:"1px solid #2a3050",borderRadius:6,color:SUBTEXT,fontSize:12.5,fontWeight:600,padding:"9px",cursor:"pointer"}}>↩ Restore alert</button>
                                ) : (
                                  <button onClick={()=>{haptic();dismissDisc(m.month);}} style={{marginTop:10,width:"100%",background:"#141824",border:"1px solid #3a1a1a",borderRadius:6,color:"#ff6b8a",fontSize:12.5,fontWeight:600,padding:"9px",cursor:"pointer"}}>Dismiss alert</button>
                                )}
                              </div>
                            )}
                            {disc && disc.status === "ok" && (
                              <div style={{background:"#0a1a10",borderRadius:8,padding:"10px 12px",border:"1px solid #1a3a1a",fontSize:12.5,color:"#00c88c"}}>
                                ✅ Pay matches timesheet within tolerance -- no issues found
                              </div>
                            )}
                            {!disc && (
                              <div style={{fontSize:12.5,color:SUBTEXT,textAlign:"center",padding:"6px 0"}}>
                                Payslip for {m.month||"this period"} not yet uploaded -- discrepancy check will run automatically once it arrives
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              );
            })()}

            {(()=>{
              // OT trend chart - last 12 months
              if (history.length < 3) return null;
              const sorted = sortH(history);
              const recent = sorted.slice(-12);
              const otData = recent.map(r => ({
                month: r.month.split(" ")[0],
                ot: r.ot || 0,
                bonus: r.bonus || 0,
              }));
              const maxOt = Math.max(...otData.map(d => d.ot), 1);
              const avgOt = otData.reduce((s,d) => s + d.ot, 0) / otData.length;

              return (
                <div style={{...card,marginBottom:14}}>
                  <SectionLabel>OT Pay Trend -- Last {otData.length} Months</SectionLabel>
                  <div style={{display:"flex",alignItems:"flex-end",justifyContent:"space-between",gap:3,height:80,marginTop:8,marginBottom:8}}>
                    {otData.map((d,i)=>{
                      const h = Math.max(3, (d.ot / maxOt) * 70);
                      const isAbove = d.ot > avgOt;
                      return (
                        <div key={i} style={{flex:1,display:"flex",flexDirection:"column",alignItems:"center",gap:2}}>
                          <div style={{
                            width:"100%", height:h+"px",
                            background:isAbove?"linear-gradient(180deg,#4affd4,#00c88c)":"#3a4460",
                            borderRadius:"3px 3px 0 0",
                            transition:"height 0.4s"
                          }} title={d.month+": "+fmt(d.ot)}/>
                        </div>
                      );
                    })}
                  </div>
                  <div style={{display:"flex",justifyContent:"space-between",fontSize:11.5,color:SUBTEXT,marginTop:4}}>
                    {otData.map((d,i)=><span key={i} style={{flex:1,textAlign:"center"}}>{d.month}</span>)}
                  </div>
                  <div style={{display:"flex",justifyContent:"space-between",fontSize:12.5,color:SUBTEXT,marginTop:10,paddingTop:8,borderTop:"1px solid #1a1f2e"}}>
                    <span>Avg: <span style={{color:"#4affd4",fontWeight:700}}>{fmt(avgOt)}</span></span>
                    <span>Peak: <span style={{color:"#00c88c",fontWeight:700}}>{fmt(maxOt)}</span></span>
                    <span>Total: <span style={{color:"#e8eaf0",fontWeight:700}}>{fmt(otData.reduce((s,d)=>s+d.ot,0))}</span></span>
                  </div>
                </div>
              );
            })()}

            {(()=>{
              // FY OT tracker from payslip history
              const now=new Date();
              const fyStart=now.getMonth()>=3?new Date(now.getFullYear(),3,1):new Date(now.getFullYear()-1,3,1);
              const fyYear=fyStart.getFullYear();
              const fyLabel="Apr "+fyYear+" - Mar "+(fyYear+1);
              const fyRows=history.filter(r=>{const[mo,yr]=r.month.split(" ");return new Date(parseInt(yr),MONTHS.indexOf(mo),1)>=fyStart;});
              const fyOTPay=fyRows.reduce((s,r)=>s+(r.ot||0),0);
              const fyOTHrsEst=Math.round(fyOTPay/PAY.otRate*100)/100;
              if(fyRows.length===0) return null;
              return(
                <div style={{...card,marginBottom:14,border:"1px solid #2a4a4a"}}>
                  <SectionLabel>FY Overtime Tracker -- {fyLabel}</SectionLabel>
                  <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:8,marginBottom:12}}>
                    {[
                      {label:"Total OT Pay",value:fmt(fyOTPay),accent:"#4affd4"},
                      {label:"Est. OT Hours",value:fyOTHrsEst+"h",accent:"#00c88c",sub:"at £"+PAY.otRate+"/hr avg"},
                      {label:"Months Tracked",value:fyRows.length,accent:"#7c6fff"},
                      {label:"Avg OT/Month",value:fmt(fyOTPay/fyRows.length),accent:"#ffb84a"},
                    ].map(k=>(
                      <div key={k.label} style={{background:"#0d1117",borderRadius:8,padding:"10px",textAlign:"center"}}>
                        <div style={{fontSize:11.5,color:SUBTEXT,textTransform:"uppercase",letterSpacing:1,marginBottom:4}}>{k.label}</div>
                        <div style={{fontSize:16,fontWeight:700,color:k.accent}}>{k.value}</div>
                        {k.sub&&<div style={{fontSize:11.5,color:SUBTEXT,marginTop:2}}>{k.sub}</div>}
                      </div>
                    ))}
                  </div>
                  <SectionLabel>Month by Month</SectionLabel>
                  {fyRows.map((r,i,arr)=>(
                    <StatRow key={r.month} label={r.month} value={r.ot>0?fmt(r.ot):"--"} color={r.ot>0?"#4affd4":SUBTEXT} last={i===arr.length-1}/>
                  ))}
                </div>
              );
            })()}

            <button onClick={()=>{if(window.confirm("Reset timesheet data for new month? This clears the current accumulator."))resetTimesheet();}} style={{width:"100%",background:"#2a1a1a",border:"1px solid #5a2a2a",borderRadius:8,color:"#ff6b8a",fontSize:13,fontWeight:600,padding:"12px",cursor:"pointer"}}>
              Reset for New Month
            </button>
          </div>
        )}

        {tab==="Move"&&(()=>{
          const lbl={fontSize:11.5,color:SUBTEXT,fontWeight:700,letterSpacing:1,textTransform:"uppercase"};
          const inp={width:"100%",boxSizing:"border-box",background:"#1e2535",border:"1px solid #2a3050",borderRadius:7,color:"#e8eaf0",fontSize:14,padding:"9px 10px"};
          const note={fontSize:12.5,color:SUBTEXT,lineHeight:1.5};
          const fmt0=n=>"£"+Math.round(Number(n)||0).toLocaleString("en-GB");
          // Saves on blur, like the bill amounts; the key resets it when the plan syncs.
          const field=(value,onSave,opts={})=>(
            <input key={String(value==null?"":value)} type={opts.type||"number"} inputMode={opts.type?undefined:"decimal"}
              defaultValue={value==null?"":value} placeholder={opts.ph||""}
              onBlur={e=>{const v=e.target.value;if(String(v)!==String(value==null?"":value))onSave(v);}}
              onKeyDown={e=>{if(e.key==="Enter")e.target.blur();}}
              style={{...inp,...(opts.style||{})}}/>
          );
          const numOrNull=v=>v===""||v==null||!isFinite(Number(v))?null:Number(v);

          if(moveMissing) return (
            <div style={{...card,borderRadius:12,fontSize:13.5,color:"#ffb84a",lineHeight:1.6}}>
              Move plan needs one database change first. Run this in Supabase → SQL editor, then pull down to refresh:
              <pre style={{marginTop:10,background:"#0d1117",border:"1px solid #1e2535",borderRadius:8,padding:10,fontSize:12.5,color:SUBTEXT,whiteSpace:"pre-wrap"}}>{MOVE_SQL}</pre>
            </div>
          );
          if(!movePlan) return <div style={{...card,borderRadius:12,fontSize:13.5,color:SUBTEXT,textAlign:"center",padding:"20px 12px"}}>Loading move plan…</div>;

          const totalPct=MOVE_BUCKETS.reduce((a,b)=>a+mpTargets[b.k],0);
          const billsTotal=MOVE_BUCKETS.reduce((a,b)=>a+mpActual[b.k],0);
          const left=mpIncome-billsTotal;
          const waiting=[];
          if(!mpGlyn)waiting.push("Glyn's payslip average");
          if(Object.values(mpPersonalAll).filter(x=>x&&Array.isArray(x.bills)).length<2)waiting.push((isOwner?"Hollie":"Glyn")+"'s personal bills");
          const basisBtn=(k,label)=>{const on=mpBasis===k;return(
            <button onClick={()=>{haptic();savePlan(p=>({...p,basis:k}));}} style={{flex:1,background:on?"#4a9eff":"#0d1117",
              color:on?"#fff":SUBTEXT,border:"1px solid "+(on?"#4a9eff":"#1e2535"),borderRadius:8,padding:"8px 6px",fontSize:13,fontWeight:700,cursor:"pointer"}}>{label}</button>
          );};

          // ── MoveCalc: sale, purchase and mortgage deals ──
          const mc=mp.mc||{};
          const n=k=>Number(mc[k])||0;
          const setMc=(k,v)=>savePlan(p=>({...p,mc:{...(p.mc||{}),[k]:numOrNull(v)}}));

          // ── Current mortgage: what's still owed on moving day, worked forward month by month
          // from the balance, rate and payment, and whether the fixed rate has ended by then. ──
          const cur=mp.cur||{};
          const cn=k=>Number(cur[k])||0;
          const nowKey=monthKeyOf(new Date().getFullYear(),new Date().getMonth()+1);
          const setCur=(k,v,extra)=>savePlan(p=>({...p,cur:{...(p.cur||{}),[k]:v,...(extra||{})}}));
          const d=mp.deposit||{};
          const moveKey=d.moveDate&&/^\d{4}-\d{2}$/.test(d.moveDate)?d.moveDate:null;
          const curOn=cn("bal")>0&&cn("pay")>0&&cn("rate")>0;
          const asOf=/^\d{4}-\d{2}$/.test(cur.asOf||"")?cur.asOf:nowKey;   // the balance is after that month's payment
          const owedAt=k=>balanceAfter(cn("bal"),cn("rate"),cn("pay"),Math.max(0,monthsFromTo(asOf,k)));
          const owedNow=curOn?owedAt(nowKey):0;
          const owedOnMove=curOn?owedAt(moveKey||nowKey):0;
          const offEachMonth=curOn?Math.max(0,cn("pay")-owedNow*cn("rate")/1200):0;
          const fixEnd=/^\d{4}-\d{2}-\d{2}$/.test(cur.fixEnd||"")?cur.fixEnd:null;
          const fixEndKey=fixEnd?fixEnd.slice(0,7):null;
          const fixMonthsLeft=fixEndKey?monthsFromTo(nowKey,fixEndKey):null;
          const moveEarly=!!(fixEndKey&&moveKey&&moveKey<=fixEndKey);   // completing before the fixed rate ends
          const ercAmt=curOn?(moveEarly&&!cur.port?owedOnMove*cn("ercPct")/100:0):n("erc");

          const sale=n("salePrice"), bal=curOn?owedOnMove:n("mortBal");
          const agentFee=sale*n("agentPct")/100;
          const sellCosts=agentFee+ercAmt+n("solSale")+n("epc");
          const equity=sale-bal-sellCosts;
          const price=n("newPrice");
          const tax=lttWales(price);
          const cash=n("savings");
          const baseCosts=tax+n("solBuy")+n("survey")+n("otherBuy");
          const deals=Array.isArray(mp.deals)&&mp.deals.length?mp.deals:[MOVE_DEAL_DEFAULT];
          // One deal at one price: buying costs come out of the cash, the rest plus equity is the deposit.
          const dealAt=(dl,p)=>{
            const rate=Number(dl.rate)||0, dterm=Number(dl.term)||0, fee=Number(dl.fee)||0, fix=Number(dl.fix)||0;
            const costs=lttWales(p)+n("solBuy")+n("survey")+n("otherBuy")+fee;
            const cashLeft=cash-costs;
            const deposit=Math.max(0,equity)+cashLeft;
            const loan=Math.max(0,p-Math.max(0,deposit));
            const monthly=mortgagePmt(loan,rate,dterm);
            const fixCost=fix&&monthly?monthly*fix*12+fee:null;
            return {rate,term:dterm,fee,fix,costs,cashLeft,deposit,loan,monthly,fixCost};
          };
          const res=deals.map(dl=>dealAt(dl,price));
          let cheap=-1,cheapVal=Infinity,nFix=0;
          res.forEach((r,i)=>{if(r.fixCost!==null){nFix++;if(r.fixCost<cheapVal){cheapVal=r.fixCost;cheap=i;}}});
          if(nFix<2)cheap=-1;
          const sel=Number.isInteger(mp.dealSel)&&mp.dealSel>=0&&mp.dealSel<deals.length?mp.dealSel:0;
          const sd=res[sel];
          const letter=i=>String.fromCharCode(65+(i%26));
          const setDeal=(i,k,v)=>savePlan(p=>{
            const list=(Array.isArray(p.deals)&&p.deals.length?p.deals:[MOVE_DEAL_DEFAULT]).map((x,j)=>j===i?{...x,[k]:numOrNull(v)}:x);
            return {...p,deals:list};
          });
          const housingT=mpIncome*mpTargets.housing/100;
          const payShare=mpIncome>0?sd.monthly/mpIncome*100:0;
          const payCol=sd.monthly<=housingT?"#00c88c":sd.monthly<=housingT*1.1?"#ffb84a":"#ff4a6a";

          // Price check: prices around the house price with the deal in use. "Left" is take-home
          // minus regular monthly bills (not variable ones like credit cards, not savings, not the
          // current mortgage), extra running costs in the new home, and the new mortgage.
          const regularOut=mpRows.filter(r=>!r.v&&r.bucket!=="housing"&&r.bucket!=="savings").reduce((s,r)=>s+r.amt,0);
          const extraRun=n("extraRun");
          const keepFor=mpIncome*(mpTargets.savings+mpTargets.fun)/100;
          const checkRows=price>0&&sd.rate>0&&sd.term>0
            ?[-75000,-50000,-25000,0,25000].map(o=>price+o).filter(p=>p>0).map(p=>{const r=dealAt(deals[sel],p);return {...r,p,left:mpIncome-regularOut-extraRun-r.monthly};})
            :[];
          const fmtK=v=>{const k=v/1000;return "£"+(Math.abs(k-Math.round(k))<0.05?Math.round(k):k.toFixed(1))+"K";};

          // Saving towards moving day: cash available is what's saved so far.
          const goal=Number(d.goal)||0;
          let monthsLeft=null;
          if(d.moveDate&&/^\d{4}-\d{2}$/.test(d.moveDate)){
            const [y,mo]=d.moveDate.split("-").map(Number);const now=new Date();
            monthsLeft=(y-now.getFullYear())*12+(mo-1-now.getMonth());
          }
          const need=Math.max(0,goal-cash);
          const perMonth=monthsLeft>0?need/monthsLeft:need;
          const savT=mpIncome*mpTargets.savings/100;
          const depPct=goal>0?Math.min(100,cash/goal*100):0;
          // Money in the Monzo pots picked as house savings: live on the phone with the Monzo
          // link, otherwise what Glyn's phone last shared.
          const houseIds=(bankPrefs&&bankPrefs.house_pots)||[];
          const housePots=bankPrefs?bank.pots.filter(p=>houseIds.includes(p.pot_id)):[];
          const bankNewest=bank.accounts.reduce((m,a)=>!m||(a.updated_at&&a.updated_at>m)?a.updated_at:m,null);
          const house=housePots.length?{total:housePots.reduce((s,p)=>s+(Number(p.balance)||0),0),n:housePots.length,at:bankNewest}
            :(!bankPrefs&&bankSummary&&bankSummary.house)?{...bankSummary.house,at:bankSummary.src||bankSummary.at}:null;

          // Device-local fold state for the MoveCalc cards, like the bill categories.
          const shut=k=>!!collapsed["mv_"+k];
          const toggle=k=>{setCollapsed(prev=>{const nx={...prev};nx["mv_"+k]?delete nx["mv_"+k]:(nx["mv_"+k]=true);save(SK.collapsed,nx);return nx;});haptic();};
          const mvCard=(k,title,right,body)=>(
            <div style={{background:"#141824",borderRadius:12,overflow:"hidden",border:"1px solid #1e2535"}}>
              <div onClick={()=>toggle(k)} style={{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"10px 13px",background:"#10151f",cursor:"pointer",borderBottom:shut(k)?"none":"1px solid #1e2535"}}>
                <span style={{fontSize:13,fontWeight:700,color:SUBTEXT}}>{title}</span>
                <span style={{display:"flex",alignItems:"center",gap:8}}>
                  {right!=null&&<span style={{fontSize:13.5,fontWeight:700,color:SUBTEXT}}>{right}</span>}
                  <span style={{fontSize:12.5,color:SUBTEXT,width:9,textAlign:"center"}}>{shut(k)?"▸":"▾"}</span>
                </span>
              </div>
              {!shut(k)&&<div style={{padding:"12px 13px",display:"flex",flexDirection:"column",gap:10}}>{body}</div>}
            </div>
          );
          const inField=(label,key,ph,suf)=>(
            <div style={{minWidth:0,display:"flex",flexDirection:"column",justifyContent:"flex-end"}}>
              <div style={{...lbl,marginBottom:4}}>{label}{suf?" "+suf:""}</div>
              {field(mc[key],v=>setMc(key,v),{ph})}
            </div>
          );
          const kv=(k,v,tone,total)=>(
            <div key={k} style={{display:"flex",justifyContent:"space-between",gap:10,fontSize:13,padding:total?"8px 0 0":"3px 0",
              borderTop:total?"1px solid #1e2535":"none",marginTop:total?4:0}}>
              <span style={{color:SUBTEXT,fontWeight:total?700:500}}>{k}</span>
              <span style={{fontWeight:700,color:tone==="neg"?"#ff4a6a":tone==="pos"?"#00c88c":tone==="amber"?"#ffb84a":"#e8eaf0"}}>{v}</span>
            </div>
          );
          const warn=t=><div style={{background:"#1d160833",border:"1px solid #4a3a1a",borderRadius:8,padding:"8px 10px",fontSize:12.5,color:"#ffb84a",lineHeight:1.5}}>{t}</div>;
          const grid2={display:"grid",gridTemplateColumns:"1fr 1fr",gap:8};
          const fieldBox=(label,value,onSave,opts)=>(
            <div style={{minWidth:0,display:"flex",flexDirection:"column",justifyContent:"flex-end"}}><div style={{...lbl,marginBottom:4}}>{label}</div>{field(value,onSave,opts)}</div>
          );
          // A worked-out value shown where an input would be (dashed, so it doesn't look editable).
          const roBox=(label,v)=>(
            <div style={{minWidth:0,display:"flex",flexDirection:"column",justifyContent:"flex-end"}}>
              <div style={{...lbl,marginBottom:4}}>{label}</div>
              <div style={{...inp,color:SUBTEXT,background:"#141a28",border:"1px dashed #2a3050"}}>{v}</div>
            </div>
          );
          const good=t=><div style={{fontSize:13,color:"#00c88c",lineHeight:1.5}}>{t}</div>;
          const pcCols="1fr 1fr .8fr 1fr 1fr";

          // ── Plan | Application ──
          const tabBtn=(v,label)=>(
            <button key={v} onClick={()=>pickMoveView(v)} style={{flex:1,background:moveView===v?"#1a3a5a":"transparent",border:"none",borderRadius:8,
              color:moveView===v?"#8ec5ff":SUBTEXT,fontSize:14.5,fontWeight:700,padding:"10px 8px",cursor:"pointer"}}>{label}</button>
          );
          const moveTabs=(
            <div style={{display:"flex",gap:4,background:"#141824",border:"1px solid #1e2535",borderRadius:11,padding:4}}>
              {tabBtn("plan","🏡 Plan")}{tabBtn("app","📝 Application")}
            </div>
          );

          // ── Application (v1.34.0): the answers a mortgage application asks for, from Glyn's payslips,
          // Hollie's Pay Calc, this month's Budget and this Plan. Both phones; anything typed is shared. ──
          if(moveView==="app"){
            const app=mp.app||{};
            const people=app.people||{}, debts=app.debts||{}, picks=app.cat||{};
            const setApp=fn=>savePlan(p=>({...p,app:fn({...(p.app||{})})}));
            const tidy=v=>String(v==null?"":v).trim().slice(0,80);
            const setPerson=(who,k,v)=>setApp(a=>{const all={...(a.people||{})},x={...(all[who]||{})},t=tidy(v);if(t)x[k]=t;else delete x[k];all[who]=x;return {...a,people:all};});
            const setDebt=(key,k,v)=>setApp(a=>{
              const all={...(a.debts||{})},x={...(all[key]||{})};
              if(k==="bal"){const nv=numOrNull(v);if(nv==null){delete x.bal;delete x.at;}else{x.bal=Math.round(nv*100)/100;x.at=new Date().toISOString();}}
              else{const t=tidy(v);if(t)x[k]=t;else delete x[k];}
              if(Object.keys(x).length)all[key]=x;else delete all[key];
              return {...a,debts:all};
            });
            const setPick=(key,auto,k)=>setApp(a=>{const all={...(a.cat||{})};if(k===auto)delete all[key];else all[key]=k;return {...a,cat:all};});
            const setLender=v=>setApp(a=>{const t=tidy(v);if(t)a.lender=t;else delete a.lender;return a;});
            const catLabel=k=>{const c=APP_CATS.find(x=>x.k===k);return c?c.e+" "+c.l:k;};
            // Every Budget bill (this month, shared ones in full) in its group. Glyn's credit cards count
            // as £0 and the overdraft isn't listed (he asked, 1 Dec 2026).
            const rows=mpRows.filter(r=>!/overdraft/i.test(r.name)).map(r=>{
              const auto=appCatOf(r.name);const pick=APP_CATS.some(c=>c.k===picks[r.key])?picks[r.key]:null;
              const card=r.who==="Glyn"&&APP_CARD_RE.test(r.name);
              return {...r,auto,cat:pick||auto,card,amt:card?0:r.amt,v:card?false:r.v};
            }).filter(r=>r.amt>0||r.cat==="credit");
            const whoTag=r=>r.who==="Shared"?"joint":r.who;
            const sub=t=><div style={{fontSize:12,color:SUBTEXT,marginTop:-3,marginBottom:3}}>{t}</div>;
            const signed=v=>(v<0?"−":"")+fmt0(Math.abs(v));

            // Income: Glyn's from his last 12 payslips (his phone shares them), Hollie's from her Pay Calc.
            const gp=isOwner?myPayYear:(app.glynPay||null);
            const gRate=gp?Number(gp.rate)||0:0, gHrs=gp?Number(gp.hrs)||0:0;
            const glynBasic=gRate*gHrs*52;
            const glynNet=mpGlyn?mpGlyn.withOt:gp?gp.net/gp.months:0;
            const hp=calcHolliePay(0);
            const hollieBasic=HOLLIE_FLAT_GROSS*12;
            const hollieHrs=Math.round(hollieBasic/52/HOLLIE_RATE*100)/100;
            const job=(who,name,body)=>{const x=people[who]||{};return(
              <div style={{display:"flex",flexDirection:"column",gap:8}}>
                <div style={{fontSize:13.5,fontWeight:800,color:"#e8eaf0"}}>{name}</div>
                <div style={grid2}>
                  {fieldBox("Employer",x.employer,v=>setPerson(who,"employer",v),{type:"text",ph:"Employer"})}
                  {fieldBox("Job title",x.role,v=>setPerson(who,"role",v),{type:"text",ph:"Job title"})}
                </div>
                <div style={grid2}>
                  {fieldBox("Started",x.started,v=>setPerson(who,"started",v),{type:"month"})}
                  {fieldBox("Contract",x.contract,v=>setPerson(who,"contract",v),{type:"text",ph:"Permanent, full-time"})}
                </div>
                <div>{body}</div>
              </div>
            );};

            // Credit commitments: the Budget's credit bills (balance and end typed once; Glyn's cards
            // and Flex at £0) and student loans taken from pay.
            const credit=rows.filter(r=>r.cat==="credit");
            // What's left on a typed balance now: less the payments Monzo saw (Glyn's phone shares them), or
            // for a bill it can't see, a payment at the start of each month since it was typed.
            const paidLog=app.paid||{};
            const leftOn=(r,debt)=>{
              if(debt.bal==null||!debt.at)return null;
              const p=paidLog[r.key], seen=!!(p&&p.at===debt.at);
              const off=seen?Number(p.sum)||0:monthStartsSince(debt.at,new Date(),debt.ends||null)*r.amt;
              return {now:Math.max(0,Math.round((Number(debt.bal)-off)*100)/100),off:Math.round(off*100)/100,seen};
            };
            const dayMonth=iso=>new Date(iso).toLocaleDateString("en-GB",{day:"numeric",month:"short"});
            const slGlyn=gp&&gp.months?Math.round(gp.sl/gp.months*100)/100:0;
            const slHollie=Math.round((Number(hp.sl)||0)*100)/100;
            const creditTotal=credit.reduce((t,r)=>t+r.amt,0)+slGlyn+slHollie;

            // Household spending, by the lenders' groups. "Change groups" shows every group, to move bills.
            const groups=(moveAppEdit?APP_CATS.map(c=>c.k):APP_SPEND).map(k=>({k,items:rows.filter(r=>r.cat===k)})).filter(g=>g.items.length);
            const spendTotal=rows.filter(r=>APP_SPEND.includes(r.cat)).reduce((t,r)=>t+r.amt,0);
            const catSelect=r=>(
              <select value={r.cat} onChange={e=>{haptic();setPick(r.key,r.auto,e.target.value);}} aria-label={"Group for "+r.name}
                style={{...inp,width:"auto",maxWidth:170,padding:"5px 6px",fontSize:12.5,flexShrink:0}}>
                {APP_CATS.map(c=><option key={c.k} value={c.k}>{c.l}</option>)}
              </select>
            );
            const fixLabel=fixEnd?new Date(fixEnd+"T12:00:00").toLocaleDateString("en-GB",{day:"numeric",month:"short",year:"numeric"}):null;

            return (
            <div style={{display:"flex",flexDirection:"column",gap:12}}>
              {moveTabs}

              {mvCard("ap_income","💷 Income",gp?fmt(glynNet+mpHollieNet)+" a month":null,<>
                {job("glyn","Glyn",gp?<>
                  {kv("Basic salary",fmt0(glynBasic)+" a year")}
                  {sub("£"+gRate.toFixed(2)+"/h × "+gHrs+" h a week × 52")}
                  {kv("Gross, last "+gp.months+" payslips",fmt0(gp.gross))}
                  {kv("of which overtime",fmt0(gp.ot))}
                  {kv("of which bonus",fmt0(gp.bonus))}
                  {sub(gp.from+" – "+gp.to)}
                  {kv("Take-home a month",fmt(glynNet))}
                  {sub("12-month average · last 3 months "+fmt(gp.net3))}
                </>:<div style={note}>Waiting for Glyn's phone to share his payslips.</div>)}
                <div style={{borderTop:"1px solid #1e2535"}}/>
                {job("hollie","Hollie",<>
                  {kv("Basic salary",fmt0(hollieBasic)+" a year")}
                  {sub("£"+HOLLIE_RATE.toFixed(2)+"/h × "+hollieHrs+" h a week × 52")}
                  {kv("Take-home a month",fmt(mpHollieNet))}
                  {sub("Estimated from her Pay Calc, without overtime")}
                </>)}
                {gp&&<div>
                  {kv("Basic salaries together",fmt0(glynBasic+hollieBasic)+" a year",null,true)}
                  {kv("Take-home together",fmt(glynNet+mpHollieNet)+" a month")}
                </div>}
              </>)}

              {mvCard("ap_credit","💳 Credit commitments",fmt(creditTotal)+" a month",<>
                {credit.map(r=>{const debt=debts[r.key]||{};const left=leftOn(r,debt);return(
                  <div key={r.key} style={{display:"flex",flexDirection:"column",gap:6,paddingBottom:10,borderBottom:"1px solid #1e2535"}}>
                    <div style={{display:"flex",justifyContent:"space-between",gap:8,fontSize:13.5}}>
                      <span style={{color:"#e8eaf0",fontWeight:700,minWidth:0}}>{r.name} <span style={{color:SUBTEXT,fontWeight:500,fontSize:12.5}}>· {whoTag(r)}</span></span>
                      <span style={{color:"#e8eaf0",fontWeight:700,flexShrink:0}}>{fmt(r.amt)}<span style={{color:SUBTEXT,fontWeight:500,fontSize:12}}> {r.v?"this month":"a month"}</span></span>
                    </div>
                    {!r.card&&<div style={grid2}>
                      {fieldBox("Balance owed £",left?left.now:debt.bal,v=>setDebt(r.key,"bal",v),{ph:"0"})}
                      {fieldBox("Ends",debt.ends,v=>setDebt(r.key,"ends",v),{type:"month"})}
                    </div>}
                    {!r.card&&left&&left.off>0&&sub(fmt(left.off)+" paid off since "+dayMonth(debt.at)+(left.seen?"":" (taken off on the 1st of each month)"))}
                  </div>
                );})}
                {!credit.length&&<div style={note}>No credit bills in the Budget.</div>}
                {(slGlyn>0||slHollie>0)&&<div>
                  {slGlyn>0&&kv("Student loan · Glyn",fmt(slGlyn)+" a month")}
                  {slHollie>0&&kv("Student loan · Hollie",fmt(slHollie)+" a month")}
                  {sub("Taken from pay")}
                </div>}
                {kv("Credit payments a month",fmt(creditTotal),null,true)}
              </>)}

              {mvCard("ap_spend","🧾 Household spending",fmt(spendTotal)+" a month",<>
                {groups.map(g=>(
                  <div key={g.k}>
                    {kv(catLabel(g.k),fmt(g.items.reduce((t,r)=>t+r.amt,0)))}
                    {g.items.map(r=>(
                      <div key={r.key} style={{display:"flex",justifyContent:"space-between",alignItems:"center",gap:8,fontSize:12.5,color:SUBTEXT,padding:"2px 0 2px 24px"}}>
                        <span style={{minWidth:0,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{r.name} · {whoTag(r)}</span>
                        {moveAppEdit?catSelect(r):<span style={{flexShrink:0}}>{fmt(r.amt)}</span>}
                      </div>
                    ))}
                  </div>
                ))}
                {kv("Household spending a month",fmt(spendTotal),null,true)}
                {kv("With credit payments",fmt(spendTotal+creditTotal))}
                <button onClick={()=>{haptic();setMoveAppEdit(e=>!e);}}
                  style={{alignSelf:"flex-start",background:moveAppEdit?"#4a9eff":"#1e2535",color:moveAppEdit?"#fff":"#8ec5ff",border:"1px solid "+(moveAppEdit?"#4a9eff":"#2a3050"),
                    borderRadius:8,padding:"7px 12px",fontSize:13,fontWeight:700,cursor:"pointer"}}>{moveAppEdit?"Done":"Change groups"}</button>
                <div style={note}>From this month's Budget: joint bills in full, and both of your own. Savings, headroom and the current mortgage aren't counted.</div>
              </>)}

              {mvCard("ap_home","🏠 Current home",curOn?fmt0(owedNow)+" owed":null,curOn?<>
                {fieldBox("Lender",app.lender,setLender,{type:"text",ph:"Lender"})}
                {kv(cn("hpi")?"Value (HPI estimate)":"Value (sale price)",fmt0(cn("hpi")||sale))}
                {kv("Mortgage owed now",fmt0(owedNow))}
                {kv("Monthly payment",fmt(cn("pay")))}
                {kv("Rate",cn("rate")+"%"+(fixLabel?" fixed until "+fixLabel:""))}
                {moveEarly&&ercAmt>0&&kv("Early repayment charge",fmt0(ercAmt),"amber")}
              </>:<div style={note}>Add your current mortgage on the Plan tab.</div>)}

              {mvCard("ap_new","🔑 New mortgage",price>0?fmt0(sd.loan)+" loan":null,price>0?<>
                {kv("Price",fmt0(price))}
                {kv("Deposit",fmt0(sd.deposit))}
                {sub("From the sale "+signed(Math.max(0,equity))+" and savings "+signed(sd.cashLeft)+", after buying costs")}
                {kv("Loan",fmt0(sd.loan))}
                {kv("Loan to value",(sd.loan/price*100).toFixed(1)+"%")}
                {kv("Term",sd.term+" years")}
                {kv("Deal "+letter(sel),sd.rate+"%"+(sd.fix?" fixed "+sd.fix+" yrs":"")+" · fee "+fmt0(sd.fee))}
                {kv("Monthly payment",fmt(sd.monthly))}
                {house&&kv("Saved in house pots",fmt(pounds(house.total)))}
              </>:<div style={note}>Set the price and a deal on the Plan tab.</div>)}

              <div style={{...note,padding:"0 4px"}}>
                Pay is from Glyn's payslips and Hollie's Pay Calc, bills from this month's Budget, and the mortgages from the Plan tab. Anything typed here is shared between your phones. Check it against your payslips and statements before you send it.
              </div>
            </div>
            );
          }

          return (
          <div style={{display:"flex",flexDirection:"column",gap:12}}>
            {moveTabs}

            {/* ── header: combined take-home ── */}
            <div style={{...card,borderRadius:12,padding:"12px 12px 13px",display:"flex",flexDirection:"column",gap:11}}>
              <div style={{display:"flex",justifyContent:"space-between",alignItems:"baseline",gap:8}}>
                <span style={{fontSize:14,fontWeight:800,color:"#e8eaf0"}}>🏡 Move plan</span>
                {mpGlyn&&<span style={{fontSize:12.5,color:SUBTEXT}}>{mpGlyn.months} payslips · {mpGlyn.from} – {mpGlyn.to}</span>}
              </div>
              <div>
                <div style={lbl}>Household take-home</div>
                <div style={{fontSize:24,fontWeight:800,color:"#e8eaf0",marginTop:3}}>{mpGlyn?fmt(mpIncome):"—"}<span style={{fontSize:12.5,color:SUBTEXT,fontWeight:600}}> a month</span></div>
              </div>
              <div style={{display:"flex",gap:8}}>
                <div style={{flex:1,background:"#0d1117",borderRadius:8,padding:"9px 10px"}}>
                  <div style={lbl}>Glyn · avg</div>
                  <div style={{fontSize:15,fontWeight:700,color:"#4a9eff",marginTop:3}}>{mpGlyn?fmt(mpBasis==="withOt"?mpGlyn.withOt:mpGlyn.noOt):"—"}</div>
                  <div style={{fontSize:12,color:SUBTEXT,marginTop:2}}>{mpGlyn?(mpBasis==="withOt"?"no OT "+fmt(mpGlyn.noOt):"with OT "+fmt(mpGlyn.withOt)):"waiting"}</div>
                </div>
                <div style={{flex:1,background:"#0d1117",borderRadius:8,padding:"9px 10px"}}>
                  <div style={lbl}>Hollie · est</div>
                  <div style={{fontSize:15,fontWeight:700,color:"#c84aff",marginTop:3}}>{fmt(mpHollieNet)}</div>
                  <div style={{fontSize:12,color:SUBTEXT,marginTop:2}}>base pay, no OT</div>
                </div>
              </div>
              <div style={{display:"flex",gap:6}}>
                {basisBtn("noOt","Without overtime")}
                {basisBtn("withOt","With overtime")}
              </div>
              {waiting.length>0&&(
                <div style={{background:"#1d160833",border:"1px solid #4a3a1a",borderRadius:8,padding:"8px 10px",fontSize:12.5,color:"#ffb84a",lineHeight:1.5}}>
                  Waiting on {waiting.join(" and ")} — {waiting.length>1?"they appear":"it appears"} once {isOwner?"Hollie opens":"Glyn opens"} Vaulted.
                </div>
              )}
            </div>

            {/* ── target split vs bills now ── */}
            <div style={{background:"#141824",borderRadius:12,overflow:"hidden",border:"1px solid #1e2535"}}>
              <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"10px 13px",background:"#10151f",borderBottom:"1px solid #1e2535"}}>
                <span style={{fontSize:13,fontWeight:700,color:SUBTEXT}}>Target split</span>
                <span style={{fontSize:12.5,fontWeight:700,color:totalPct===100?SUBTEXT:"#ffb84a"}}>{totalPct}%{totalPct!==100?" · should add to 100%":""}</span>
              </div>
              {MOVE_BUCKETS.map((b,i)=>{
                const tgt=mpIncome*mpTargets[b.k]/100, act=mpActual[b.k];
                const over=act>tgt+0.005;
                const w=tgt>0?Math.min(100,act/tgt*100):(act>0?100:0);
                return (
                  <div key={b.k} style={{padding:"11px 13px",borderTop:i?"1px solid #171d2b":"none"}}>
                    <div style={{display:"flex",alignItems:"center",gap:8}}>
                      <span onClick={()=>{haptic();setMovePick(null);setMoveOpenB(o=>o===b.k?null:b.k);}}
                        style={{flex:1,minWidth:0,fontSize:14,color:SUBTEXT,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap",cursor:"pointer"}}>
                        <span style={{fontSize:12.5,color:b.c,display:"inline-block",width:12}}>{moveOpenB===b.k?"▾":"▸"}</span>{b.e} {b.l}</span>
                      {field(mpTargets[b.k],v=>savePlan(p=>({...p,targets:{...mpTargets,...(p.targets||{}),[b.k]:Math.max(0,Math.min(100,Math.round(Number(v)||0)))}})),
                        {style:{width:50,padding:"6px 7px",fontSize:13.5,textAlign:"right",borderColor:b.c+"55"}})}
                      <span style={{fontSize:12.5,color:SUBTEXT}}>%</span>
                      <span style={{width:78,textAlign:"right",fontSize:14,fontWeight:700,color:"#e8eaf0"}}>{fmt(tgt)}</span>
                    </div>
                    <div style={{height:5,borderRadius:3,background:"#1e2535",marginTop:8,overflow:"hidden"}}>
                      <div style={{height:"100%",width:w+"%",background:over?"#ff4a6a":b.c}}/>
                    </div>
                    <div onClick={()=>{haptic();setMovePick(null);setMoveOpenB(o=>o===b.k?null:b.k);}} style={{fontSize:12.5,color:SUBTEXT,marginTop:4,cursor:"pointer"}}>
                      Bills now {fmt(act)} · {over?<span style={{color:"#ff4a6a",fontWeight:700}}>over by {fmt(act-tgt)}</span>:<span>{fmt(tgt-act)} spare</span>}
                    </div>
                    {moveOpenB===b.k&&(()=>{
                      const list=mpRows.filter(r=>r.bucket===b.k).sort((x,y)=>y.amt-x.amt);
                      return (
                        <div style={{marginTop:9,background:"#0d1117",border:"1px solid "+b.c+"3d",borderRadius:9,overflow:"hidden"}}>
                          {list.length===0&&<div style={{fontSize:12.5,color:SUBTEXT,padding:"10px 11px",fontStyle:"italic"}}>No bills in here yet.</div>}
                          {list.map((r,ri)=>(
                            <div key={r.key} style={{borderTop:ri?"1px solid #171d2b":"none"}}>
                              <div onClick={()=>{haptic();setMovePick(k=>k===r.key?null:r.key);}}
                                style={{display:"flex",alignItems:"center",gap:8,padding:"9px 11px",cursor:"pointer"}}>
                                <div style={{flex:1,minWidth:0}}>
                                  <div style={{fontSize:13.5,color:SUBTEXT,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{r.name}</div>
                                  <div style={{fontSize:12,color:SUBTEXT,marginTop:1}}>{r.who}{r.own?" · moved here":""}</div>
                                </div>
                                <span style={{fontSize:13.5,fontWeight:700,color:"#e8eaf0"}}>{fmt(r.amt)}</span>
                              </div>
                              {movePick===r.key&&(
                                <div style={{padding:"0 11px 10px"}}>
                                  <div style={{display:"flex",gap:5}}>
                                    {MOVE_BUCKETS.map(x=>{const on=r.bucket===x.k;return(
                                      <button key={x.k} onClick={()=>{haptic();setMovePick(null);
                                          savePlan(p=>({...p,billBucket:{...(p.billBucket||{}),[r.key]:x.k}}));}}
                                        style={{flex:1,background:on?x.c+"22":"#141824",border:"1px solid "+(on?x.c:"#2a3050"),borderRadius:6,fontSize:15,padding:"6px 0",cursor:"pointer"}}>{x.e}</button>
                                    );})}
                                  </div>
                                  {r.own&&<button onClick={()=>{haptic();setMovePick(null);
                                      savePlan(p=>{const nb={...(p.billBucket||{})};delete nb[r.key];return {...p,billBucket:nb};});}}
                                    style={{marginTop:6,background:"transparent",border:"none",color:SUBTEXT,fontSize:12.5,padding:"2px 0",cursor:"pointer"}}>Follow its category instead</button>}
                                </div>
                              )}
                            </div>
                          ))}
                        </div>
                      );
                    })()}
                  </div>
                );
              })}
              <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"11px 13px",borderTop:"1px solid #1e2535",background:"#10151f"}}>
                <span style={{fontSize:13,color:SUBTEXT,fontWeight:600}}>Left after all bills</span>
                <span style={{fontSize:14,fontWeight:800,color:left>=0?"#00c88c":"#ff4a6a"}}>{fmtS(left)}</span>
              </div>
            </div>

            <button onClick={()=>{haptic();setMoveCatsOpen(true);}} style={{background:"transparent",border:"1px solid #1e2535",borderRadius:10,color:SUBTEXT,fontSize:13,fontWeight:600,padding:"11px 6px",cursor:"pointer"}}>🗂 Which bills go where</button>

            {/* ── the move: selected deal's monthly vs the housing target ── */}
            <div style={{...card,borderRadius:12,padding:"12px 12px 13px",display:"flex",flexDirection:"column",gap:8}}>
              <div style={lbl}>Monthly mortgage · deal {letter(sel)}</div>
              <div style={{fontSize:24,fontWeight:800,color:sd.monthly?"#e8eaf0":SUBTEXT}}>{sd.monthly?fmt(sd.monthly):"—"}</div>
              {sd.monthly>0?(
                <>
                  <div style={{fontSize:12.5,color:SUBTEXT}}>{fmt0(sd.loan)} over {sd.term} yrs @ {sd.rate}%</div>
                  {cn("pay")>0&&<div style={{fontSize:12.5,color:SUBTEXT}}>{fmt(Math.abs(sd.monthly-cn("pay")))} {sd.monthly>=cn("pay")?"more":"less"} a month than the {fmt(cn("pay"))} you pay now</div>}
                  <div style={{background:"#0d1117",borderRadius:8,padding:"9px 11px",fontSize:13,color:SUBTEXT,lineHeight:1.5}}>
                    <b style={{color:payCol}}>{payShare.toFixed(0)}% of take-home.</b>{" "}
                    {sd.monthly<=housingT
                      ?<>Fits — {fmt(housingT-sd.monthly)} under your {mpTargets.housing}% target ({fmt(housingT)}).</>
                      :<><span style={{color:payCol,fontWeight:700}}>{fmt(sd.monthly-housingT)} over</span> your {mpTargets.housing}% target ({fmt(housingT)}).</>}
                  </div>
                </>
              ):(
                <div style={note}>Fill in the sale, purchase and a mortgage deal below. Your {mpTargets.housing}% housing target is {fmt(housingT)} a month.</div>
              )}
            </div>

            {/* ── price check: other prices with the deal in use; tap one to use it ── */}
            {mvCard("check","Price check",checkRows.length?"Deal "+letter(sel)+" · "+sd.rate+"%":null,<>
              {checkRows.length?(<>
                <div>
                  <div style={{display:"grid",gridTemplateColumns:pcCols,gap:6,padding:"0 6px 6px"}}>
                    {["Price","Deposit","LTV","Monthly","Left"].map((h,i)=><div key={h} style={{...lbl,fontSize:11.5,textAlign:i?"right":"left"}}>{h}</div>)}
                  </div>
                  {checkRows.map(r=>{
                    const on=Math.round(r.p)===Math.round(price), ltv=r.p?r.loan/r.p:0;
                    const leftCol=!mpGlyn?SUBTEXT:r.left>=keepFor?"#00c88c":r.left>=0?"#ffb84a":"#ff4a6a";
                    const ltvCol=ltv>0.95?"#ff4a6a":ltv>0.9?"#ffb84a":SUBTEXT;
                    const use=()=>{if(on)return;haptic();setMc("newPrice",r.p);};
                    return (
                      <div key={r.p} role="button" tabIndex={0} aria-pressed={on} aria-label={"Use "+fmt0(r.p)}
                        onClick={use} onKeyDown={e=>{if(e.key==="Enter")use();}}
                        style={{display:"grid",gridTemplateColumns:pcCols,gap:6,alignItems:"center",padding:"9px 6px",borderTop:"1px solid #1e2535",
                          background:on?"#15203a":"transparent",cursor:on?"default":"pointer",fontSize:13.5,fontWeight:on?800:600}}>
                        <span style={{color:on?"#8ec5ff":"#e8eaf0"}}>{fmtK(r.p)}</span>
                        <span style={{textAlign:"right",color:r.deposit<0?"#ff4a6a":SUBTEXT}}>{fmtK(r.deposit)}</span>
                        <span style={{textAlign:"right",color:ltvCol}}>{(ltv*100).toFixed(1)}%</span>
                        <span style={{textAlign:"right",color:"#e8eaf0"}}>{fmt0(r.monthly)}</span>
                        <span style={{textAlign:"right",color:leftCol}}>{mpGlyn?(r.left<0?"−":"")+fmt0(Math.abs(r.left)):"—"}</span>
                      </div>
                    );
                  })}
                </div>
                <div style={note}>
                  Tap a price to use it. <b style={{color:SUBTEXT}}>Left</b> is what's left each month for saving and spending: take-home{mpBasis==="withOt"?" with overtime":""} ({fmt0(mpIncome)}) minus regular bills ({fmt0(regularOut)} — not credit cards, savings or your current mortgage), extra running costs and the new mortgage. Green leaves enough for your Savings + Fun targets ({fmt0(keepFor)}).
                </div>
                {inField("Extra running costs in the new home £/month","extraRun","150")}
              </>):(
                <div style={note}>Fill in the house price and a mortgage deal (rate and term) to compare prices.</div>
              )}
            </>)}

            {/* ── the mortgage you have now: owed on moving day, and the fixed rate ── */}
            {mvCard("cur","Current mortgage",curOn?fmt0(moveKey?owedOnMove:owedNow):null,<>
              <div style={grid2}>
                {fieldBox("Balance £",cur.bal,v=>setCur("bal",numOrNull(v),{asOf:nowKey}),{ph:"110000"})}
                {fieldBox("Rate %",cur.rate,v=>setCur("rate",numOrNull(v)),{ph:"4.5"})}
              </div>
              <div style={grid2}>
                {fieldBox("Monthly payment £",cur.pay,v=>setCur("pay",numOrNull(v)),{ph:"500"})}
                {fieldBox("Fixed rate ends",cur.fixEnd,v=>setCur("fixEnd",v||null),{type:"date"})}
              </div>
              <div style={grid2}>
                {fieldBox("Lender's estimate £",cur.hpi,v=>setCur("hpi",numOrNull(v),{hpiAt:nowKey}),{ph:"0"})}
                {fieldBox("Early repayment %",cur.ercPct,v=>setCur("ercPct",numOrNull(v)),{ph:"0"})}
              </div>
              {curOn?(
                <div>
                  {kv("Comes off the balance each month",fmt(offEachMonth))}
                  {asOf!==nowKey&&kv("Owed now (estimate)",fmt0(owedNow))}
                  {moveKey&&kv("Owed on moving day · "+monthName(moveKey),fmt0(owedOnMove),null,true)}
                </div>
              ):(
                <div style={note}>Copy the balance, rate and monthly payment from your lender's app to work out what you'll still owe when you move.</div>
              )}
              {fixEnd&&(()=>{
                if(moveEarly){
                  const early=monthsFromTo(moveKey,fixEndKey);
                  return (<>
                    {warn(<>Moving {early>0?<b>{early} month{early===1?"":"s"} before</b>:<b>in the month</b>} your fixed rate ends ({dayName(fixEnd)}). Expect an early repayment charge unless you port the deal to the new house{early===0?" or complete after "+dayName(fixEnd):""}.</>)}
                    <button onClick={()=>{haptic();setCur("port",!cur.port);}} aria-pressed={!!cur.port}
                      style={{display:"flex",alignItems:"center",justifyContent:"space-between",gap:10,background:"#0d1117",border:"1px solid "+(cur.port?"#4a9eff":"#2a3050"),borderRadius:8,padding:"10px 11px",color:SUBTEXT,fontSize:13,fontWeight:600,cursor:"pointer",textAlign:"left"}}>
                      <span>Porting the deal to the new house</span>
                      <span style={{fontSize:12.5,fontWeight:700,color:cur.port?"#8ec5ff":SUBTEXT}}>{cur.port?"ON":"OFF"}</span>
                    </button>
                    {cur.port
                      ?<div style={note}>No charge while porting — your lender has to agree, and any extra borrowing goes on one of its current rates.</div>
                      :!curOn?<div style={note}>Fill in the balance, rate and payment to work out the charge.</div>
                      :cn("ercPct")>0?kv("Early repayment charge ("+cn("ercPct")+"%)","−"+fmt0(ercAmt),"neg")
                      :<div style={note}>Add the early repayment % from your mortgage offer to include the charge in your costs.</div>}
                  </>);
                }
                if(fixMonthsLeft<0) return warn("Your fixed rate ended on "+dayName(fixEnd)+", so you may be on the lender's standard rate. Update the rate and date when you pick a new deal.");
                return (<>
                  {moveKey?good("✓ Your fixed rate ends on "+dayName(fixEnd)+", before you move in "+monthName(moveKey)+" — no early repayment charge.")
                    :<div style={{fontSize:13,color:SUBTEXT}}>Fixed rate ends {dayName(fixEnd)}{fixMonthsLeft>0?" (in "+fixMonthsLeft+" month"+(fixMonthsLeft===1?"":"s")+")":""}.</div>}
                  {fixMonthsLeft<=6&&warn("Your fixed rate ends in "+(fixMonthsLeft<1?"less than a month":fixMonthsLeft+" month"+(fixMonthsLeft===1?"":"s"))+". After that you'll pay the lender's standard rate until you move or pick a new deal — check what it is.")}
                </>);
              })()}
              {!fixEnd&&<div style={note}>Add when the fixed rate ends to check for an early repayment charge.</div>}
            </>)}

            {mvCard("sell","Selling your house",sale?fmt0(equity):null,<>
              <div style={grid2}>{inField("Sale price £","salePrice","220000")}{curOn?roBox("Mortgage left £",Math.round(bal).toLocaleString("en-GB")):inField("Mortgage left £","mortBal","120000")}</div>
              {curOn&&<div style={note}>Mortgage left is worked out in Current mortgage{moveKey?" for "+monthName(moveKey):""}.</div>}
              {cn("hpi")>0&&Math.round(cn("hpi"))!==Math.round(sale)&&(
                <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",gap:8,fontSize:13,color:SUBTEXT}}>
                  <span>Lender's estimate <b style={{color:"#e8eaf0"}}>{fmt0(cn("hpi"))}</b>{/^\d{4}-\d{2}$/.test(cur.hpiAt||"")?" ("+monthName(cur.hpiAt)+")":""}</span>
                  <button onClick={()=>{if(window.confirm("Set the sale price to "+fmt0(cn("hpi"))+"?")){haptic();setMc("salePrice",Math.round(cn("hpi")));}}} style={lnkStyle}>Use it</button>
                </div>
              )}
              {sale>0&&<div>
                {[["Agent fee",agentFee],["Early repayment charge",ercAmt],["Solicitor (sale)",n("solSale")],["EPC",n("epc")]]
                  .filter(x=>x[1]>0).map(x=>kv(x[0],"−"+fmt0(x[1]),"neg"))}
                {kv("Mortgage repaid","−"+fmt0(bal),"neg")}
                {kv("Equity released",fmt0(equity),equity<0?"neg":null,true)}
              </div>}
            </>)}

            {mvCard("buy","Buying the new house",price?fmt0(sd.loan):null,<>
              <div style={grid2}>{inField("House price £","newPrice","300000")}{inField("Cash available £","savings","0")}</div>
              <div style={note}>Cash covers buying costs first — the rest tops up your deposit.</div>
              {price>0&&<div>
                {[["LTT (stamp duty)",tax],["Solicitor + searches",n("solBuy")],["Survey",n("survey")],["Broker / valuation / other",n("otherBuy")],["Product fee (deal "+letter(sel)+")",sd.fee]]
                  .filter(x=>x[1]>0).map(x=>kv(x[0],"−"+fmt0(x[1]),"neg"))}
                {kv("Cash after costs",fmt0(sd.cashLeft),sd.cashLeft<0?"neg":null)}
                {kv("+ Equity carried over",fmt0(Math.max(0,equity)))}
                {kv("Deposit",fmt0(sd.deposit),sd.deposit<0?"neg":"pos")}
                {kv("Mortgage needed",fmt0(sd.loan),null,true)}
                {kv("Loan-to-value",(sd.loan/price*100).toFixed(1)+"%",sd.loan/price>0.9?"amber":null)}
              </div>}
              {price>0&&sd.cashLeft<0&&warn("Buying costs exceed your cash by "+fmt0(-sd.cashLeft)+" — this comes out of your equity.")}
              {price>0&&sd.deposit<0&&warn("Costs exceed your equity and cash — you'd need more money to complete.")}
              {price>0&&sd.loan/price>0.95&&warn("Loan-to-value over 95% — most lenders won't offer this.")}
            </>)}

            {mvCard("costs","Costs",(sellCosts+baseCosts)>0?fmt0(sellCosts+baseCosts):null,<>
              <div style={note}>Selling costs come off your equity; buying costs come out of your cash. Product fees are per deal.{curOn?" The early repayment charge is worked out in Current mortgage.":""}</div>
              <div style={grid2}>{inField("Agent fee %","agentPct","1.2")}{curOn?roBox("Early repayment £",Math.round(ercAmt).toLocaleString("en-GB")):inField("Early repayment £","erc","0")}</div>
              <div style={grid2}>{inField("Solicitor (sale) £","solSale","1000")}{inField("EPC £","epc","80")}</div>
              <div style={grid2}>{inField("Solicitor + searches £","solBuy","1500")}{inField("Survey £","survey","500")}</div>
              {inField("Broker / valuation / other £","otherBuy","0")}
            </>)}

            {mvCard("deals","Mortgage deals",deals.length+" deal"+(deals.length===1?"":"s"),<>
              {deals.map((dl,i)=>{
                const r=res[i];const on=i===sel;
                return (
                  <div key={i} style={{background:"#0d1117",border:"1px solid "+(on?"#4a9eff":"#1e2535"),borderRadius:10,padding:"10px 10px 9px",display:"flex",flexDirection:"column",gap:8}}>
                    <div style={{display:"flex",alignItems:"center",gap:6}}>
                      <span style={{flex:1,fontSize:13.5,fontWeight:700,color:on?"#8ec5ff":SUBTEXT}}>Deal {letter(i)}</span>
                      {on&&<span style={{fontSize:11.5,fontWeight:700,letterSpacing:.5,padding:"2px 6px",borderRadius:4,background:"#15203a",color:"#8ec5ff"}}>IN USE</span>}
                      {i===cheap&&<span style={{fontSize:11.5,fontWeight:700,letterSpacing:.5,padding:"2px 6px",borderRadius:4,background:"#0a2018",color:"#00c88c"}}>CHEAPEST</span>}
                    </div>
                    <div style={grid2}>
                      <div><div style={{...lbl,marginBottom:4}}>Rate %</div>{field(dl.rate,v=>setDeal(i,"rate",v),{ph:"4.5"})}</div>
                      <div><div style={{...lbl,marginBottom:4}}>Term yrs</div>{field(dl.term,v=>setDeal(i,"term",v),{ph:"25"})}</div>
                    </div>
                    <div style={grid2}>
                      <div><div style={{...lbl,marginBottom:4}}>Product fee £</div>{field(dl.fee,v=>setDeal(i,"fee",v),{ph:"0"})}</div>
                      <div><div style={{...lbl,marginBottom:4}}>Fixed for yrs</div>{field(dl.fix,v=>setDeal(i,"fix",v),{ph:"5"})}</div>
                    </div>
                    {r.monthly?(
                      <div>
                        {kv("Monthly",fmt(r.monthly))}
                        {kv("Total interest over term",fmt0(r.monthly*r.term*12-r.loan),"neg")}
                        {r.fixCost!==null&&kv("Cost over "+r.fix+"-yr fix (incl. fee)",fmt0(r.fixCost))}
                      </div>
                    ):<div style={note}>Enter a rate and term.</div>}
                    <div style={{display:"flex",gap:6}}>
                      <button onClick={()=>{haptic();savePlan(p=>({...p,dealSel:i}));}} disabled={on}
                        style={{flex:1,background:on?"#15203a":"#1a3a5a",border:"1px solid "+(on?"#1e2535":"#2a5a8a"),borderRadius:7,color:on?SUBTEXT:"#8ec5ff",fontSize:13,fontWeight:700,padding:"9px",cursor:on?"default":"pointer"}}>{on?"In use":"Use this deal"}</button>
                      <button onClick={()=>{
                          if(deals.length===1){window.alert("Keep at least one deal.");return;}
                          if(!window.confirm("Remove deal "+letter(i)+"?"))return;
                          haptic("medium");
                          savePlan(p=>{const list=(Array.isArray(p.deals)?p.deals:[]).filter((x,j)=>j!==i);
                            const s0=Number.isInteger(p.dealSel)?p.dealSel:0;
                            return {...p,deals:list,dealSel:s0>i?s0-1:Math.min(s0,list.length-1)};});
                        }}
                        style={{background:"#1e2535",border:"none",borderRadius:7,color:SUBTEXT,fontSize:13,padding:"9px 14px",cursor:"pointer"}}>Remove</button>
                    </div>
                  </div>
                );
              })}
              <button onClick={()=>{haptic();savePlan(p=>({...p,deals:[...(Array.isArray(p.deals)&&p.deals.length?p.deals:[MOVE_DEAL_DEFAULT]),{...MOVE_DEAL_DEFAULT}]}));}}
                style={{width:"100%",background:"transparent",border:"1px dashed #2a3a55",borderRadius:9,color:"#8ec5ff",fontSize:13.5,fontWeight:600,padding:"12px",cursor:"pointer"}}>+ Add deal</button>
            </>)}

            {/* ── saving towards moving day ── */}
            {mvCard("save","Saving for the move",goal?Math.round(depPct)+"%":null,<>
              <div style={grid2}>
                <div><div style={{...lbl,marginBottom:4}}>Cash target £</div>{field(d.goal,v=>savePlan(p=>({...p,deposit:{...(p.deposit||{}),goal:numOrNull(v)}})),{ph:"0"})}</div>
                <div><div style={{...lbl,marginBottom:4}}>Moving around</div>{field(d.moveDate,v=>savePlan(p=>({...p,deposit:{...(p.deposit||{}),moveDate:v||null}})),{type:"month"})}</div>
              </div>
              {goal>0?(
                <div style={{background:"#0d1117",borderRadius:8,padding:"10px 11px"}}>
                  <div style={{display:"flex",justifyContent:"space-between",fontSize:13,color:SUBTEXT}}>
                    <span>{fmt0(cash)} of {fmt0(goal)}</span><span style={{color:"#00c88c",fontWeight:700}}>{Math.round(depPct)}%</span>
                  </div>
                  <div style={{height:6,borderRadius:3,background:"#1e2535",marginTop:7,overflow:"hidden"}}>
                    <div style={{height:"100%",width:depPct+"%",background:"#00c88c"}}/>
                  </div>
                  {need===0&&<div style={{fontSize:13,color:"#00c88c",marginTop:8,fontWeight:700}}>Target reached 🎉</div>}
                  {need>0&&monthsLeft!=null&&(monthsLeft>0?(
                    <div style={{fontSize:13,color:SUBTEXT,marginTop:8,lineHeight:1.5}}>
                      {monthsLeft} month{monthsLeft===1?"":"s"} to go — save <b style={{color:"#e8eaf0"}}>{fmt(perMonth)}</b> a month.{" "}
                      {perMonth<=savT
                        ?<span style={{color:"#00c88c"}}>Fits your {mpTargets.savings}% savings target ({fmt(savT)}).</span>
                        :<span style={{color:"#ffb84a"}}>{fmt(perMonth-savT)} a month more than your savings target.</span>}
                    </div>
                  ):<div style={{fontSize:13,color:"#ffb84a",marginTop:8}}>Moving date reached — {fmt0(need)} still to go.</div>)}
                  {need>0&&monthsLeft==null&&<div style={{...note,marginTop:8}}>Add a moving date to see what to save each month.</div>}
                </div>
              ):(
                <div style={note}>Set how much cash you want by moving day. Progress uses "Cash available" from Buying.</div>
              )}
              {house&&(
                <div data-house="1" style={{background:"#0d1117",borderRadius:8,padding:"10px 11px"}}>
                  <div style={{display:"flex",justifyContent:"space-between",fontSize:13,color:SUBTEXT}}>
                    <span>🏦 Saved in house pots</span><span style={{color:"#e8eaf0",fontWeight:700}}>{fmt(pounds(house.total))}</span>
                  </div>
                  {goal>0&&(()=>{const pct=Math.min(100,pounds(house.total)/goal*100);return(<>
                    <div style={{height:6,borderRadius:3,background:"#1e2535",marginTop:7,overflow:"hidden"}}><div style={{height:"100%",width:pct+"%",background:"#4a9eff"}}/></div>
                    <div style={{fontSize:12.5,color:SUBTEXT,marginTop:5}}>{Math.round(pct)}% of your {fmt0(goal)} target</div>
                  </>);})()}
                  <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",gap:8,marginTop:6}}>
                    <span style={{fontSize:12,color:SUBTEXT}}>{house.n} Monzo pot{house.n===1?"":"s"}{house.at?" · checked "+agoText(house.at):""}</span>
                    {Math.round(pounds(house.total))!==cash&&<button onClick={()=>{if(window.confirm("Set Cash available to "+fmt0(pounds(house.total))+"?")){haptic();setMc("savings",Math.round(pounds(house.total)));}}} style={lnkStyle}>Use as cash available</button>}
                  </div>
                </div>
              )}
            </>)}

            {/* ── Monzo pots (only on the phone of whoever linked them) ── */}
            {bank.pots.length>0&&(()=>{
              const accs=bank.accounts.filter(a=>bank.pots.some(p=>p.account_id===a.account_id));
              const shown=bank.pots.filter(p=>accs.some(a=>a.account_id===p.account_id));
              const total=shown.reduce((s,p)=>s+(Number(p.balance)||0),0);
              const newest=bank.accounts.reduce((m,a)=>!m||(a.updated_at&&a.updated_at>m)?a.updated_at:m,null);
              const ids=(bankPrefs&&bankPrefs.house_pots)||[];
              const flip=id=>{haptic();const on=!ids.includes(id);updateBankPrefs(p=>{const cur=(p.house_pots||[]).filter(x=>x!==id);return {house_pots:on?[...cur,id]:cur};});};
              return mvCard("pots","🏦 Monzo pots",fmt0(pounds(total)),<>
                {accs.map(a=>(
                  <div key={a.account_id}>
                    {accs.length>1&&<div style={{...lbl,marginBottom:4}}>{BANK_LABEL[a.type]}</div>}
                    {shown.filter(p=>p.account_id===a.account_id).sort((x,y)=>(Number(y.balance)||0)-(Number(x.balance)||0)).map(p=>{
                      const on=ids.includes(p.pot_id);
                      return (
                        <div key={p.pot_id} style={{display:"flex",alignItems:"center",gap:8,fontSize:13,padding:"3px 0"}}>
                          {bankPrefs&&<button onClick={()=>flip(p.pot_id)} aria-label={(on?"Stop counting ":"Count ")+p.name+" as house savings"} aria-pressed={on}
                            style={{flexShrink:0,width:30,height:26,borderRadius:6,border:"1px solid "+(on?"#4a9eff":"#2a3050"),background:on?"#15203a":"transparent",fontSize:13.5,cursor:"pointer",opacity:on?1:0.45,padding:0}}>🏡</button>}
                          <span style={{flex:1,color:SUBTEXT,minWidth:0,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{p.name}</span>
                          <span style={{fontWeight:700,color:"#e8eaf0",flexShrink:0}}>{fmt(pounds(p.balance))}{p.goal_amount?<span style={{color:SUBTEXT,fontWeight:500}}> of {fmt0(pounds(p.goal_amount))}</span>:null}</span>
                        </div>
                      );
                    })}
                  </div>
                ))}
                <div style={note}>Straight from Monzo, updated {agoText(newest)}. Tap 🏡 on the pots that are house savings: their total shows under Saving for the move for you both. The pots themselves are only shown to you.</div>
              </>);
            })()}

            <div style={{...note,padding:"0 4px"}}>
              Glyn's figure averages his payslips from the last 12 months; without overtime, OT and weekend pay are taken back out at the marginal rate, so it's an estimate. Hollie's is her estimated net on base pay. Bills are this month's standing shared bills (full amount) plus both of your personal bills; one-off and non-monthly bills aren't included. Tap a bucket to see its bills, and tap a bill to move it. LTT uses Welsh main-residence rates for 2026/27 — confirm figures with your lender and conveyancer. Everything here is shared between you both.
            </div>
          </div>
          );
        })()}

        {tab==="Gifts"&&(()=>{
          const totalCost=gifts.reduce((a,g)=>a+giftSpent(g,giftYear),0);
          const bDone=gifts.filter(g=>g.birthday_year===giftYear).length;
          const cDone=gifts.filter(g=>g.christmas_year===giftYear).length;
          const sorted=[...gifts].sort((a,b)=>{
            if(giftSort==="name")return (a.name||"").localeCompare(b.name||"");
            const na=nextBirthday(a.dob),nb=nextBirthday(b.dob);
            if(na&&nb)return na.days-nb.days;
            if(na)return -1; if(nb)return 1;
            return (a.name||"").localeCompare(b.name||"");
          });
          const chip=(on,emoji,label,onClick)=>(
            <button onClick={e=>{e.stopPropagation();onClick();}} style={{
              flex:1,display:"flex",alignItems:"center",justifyContent:"center",gap:6,
              background:on?"#13301f":"#0d1117",border:"1px solid "+(on?"#2f7d4f":"#2a3050"),borderRadius:8,
              color:on?"#4ad07a":SUBTEXT,fontSize:13.5,fontWeight:700,padding:"11px",cursor:"pointer"
            }}>{emoji} {label} {on?"✓":""}</button>
          );
          return (
          <div>
            <div style={{...card,marginBottom:12,display:"flex",alignItems:"center",justifyContent:"space-around",textAlign:"center",padding:"14px 8px"}}>
              <div><div style={{fontSize:11.5,color:SUBTEXT,fontWeight:700,letterSpacing:1,textTransform:"uppercase"}}>Spent {giftYear}</div><div style={{fontSize:18,fontWeight:800,color:"#e8eaf0",marginTop:2}}>{fmt(totalCost)}</div></div>
              <div><div style={{fontSize:11.5,color:SUBTEXT,fontWeight:700,letterSpacing:1,textTransform:"uppercase"}}>🎂 Sorted</div><div style={{fontSize:18,fontWeight:800,color:SUBTEXT,marginTop:2}}>{bDone}/{gifts.length}</div></div>
              <div><div style={{fontSize:11.5,color:SUBTEXT,fontWeight:700,letterSpacing:1,textTransform:"uppercase"}}>🎄 Sorted</div><div style={{fontSize:18,fontWeight:800,color:SUBTEXT,marginTop:2}}>{cDone}/{gifts.length}</div></div>
            </div>

            <div style={{display:"flex",gap:8,marginBottom:12}}>
              <button onClick={()=>{haptic();setGiftForm({id:null,name:"",dob:"",bWhat:"",bCost:"",cWhat:"",cCost:""});setGiftOpen(true);}}
                style={{flex:1,background:"#1a3a5a",border:"1px solid #2a5a8a",borderRadius:10,color:"#8ec5ff",fontSize:15,fontWeight:700,padding:"13px",cursor:"pointer"}}>
                ＋ Add person
              </button>
              <button onClick={()=>{haptic();setGiftSort(giftSort==="bday"?"name":"bday");}}
                style={{background:"#161b28",border:"1px solid #2a3050",borderRadius:10,color:SUBTEXT,fontSize:13,fontWeight:700,padding:"0 14px",cursor:"pointer"}}>
                {giftSort==="bday"?"🎂 Birthday":"A–Z"}
              </button>
            </div>

            {gifts.length===0&&<div style={{...card,fontSize:13.5,color:SUBTEXT,textAlign:"center",padding:"20px 12px"}}>No one added yet. Tap “Add person” to start your gift list.</div>}

            {sorted.map(g=>{
              const bd=nextBirthday(g.dob);
              const bDoneG=g.birthday_year===giftYear, cDoneG=g.christmas_year===giftYear;
              const dobStr=g.dob?new Date(g.dob+"T00:00:00").toLocaleDateString("en-GB",{day:"numeric",month:"short",year:"numeric"}):"";
              const badge=bd?(bd.days===0?"🎂 today!":bd.days===1?"🎂 tomorrow":`🎂 in ${bd.days}d`):"";
              return (
                <div key={g.id} onClick={()=>{haptic();const gb=giftOf(g,giftYear,"birthday"),gc=giftOf(g,giftYear,"christmas");setGiftForm({id:g.id,name:g.name,dob:g.dob||"",bWhat:gb?gb.what:"",bCost:gb&&gb.cost?gb.cost.toFixed(2):"",cWhat:gc?gc.what:"",cCost:gc&&gc.cost?gc.cost.toFixed(2):""});setGiftOpen(true);}}
                  style={{...card,marginBottom:8,cursor:"pointer"}}>
                  <div style={{display:"flex",alignItems:"flex-start",justifyContent:"space-between",gap:8,marginBottom:10}}>
                    <div style={{minWidth:0,flex:1}}>
                      <div style={{fontSize:16,fontWeight:700,color:"#e8eaf0",overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{g.name}</div>
                      {dobStr&&<div style={{fontSize:13,color:SUBTEXT,marginTop:2}}>{dobStr}{bd?` · turning ${bd.turning}`:""}</div>}
                    </div>
                    {badge&&<div style={{fontSize:12.5,fontWeight:700,color:bd&&bd.days<=14?"#ffb84a":SUBTEXT,whiteSpace:"nowrap",paddingTop:2}}>{badge}</div>}
                  </div>
                  <div style={{display:"flex",gap:8}}>
                    {chip(bDoneG,"🎂","Birthday",()=>toggleGift(g.id,"birthday_year"))}
                    {chip(cDoneG,"🎄","Christmas",()=>toggleGift(g.id,"christmas_year"))}
                  </div>
                  {[["birthday","🎂"],["christmas","🎄"]].map(([w,e])=>{
                    const x=giftOf(g,giftYear,w);
                    if(!x)return null;
                    return (
                      <div key={w} style={{display:"flex",alignItems:"baseline",gap:8,marginTop:8}}>
                        <span style={{fontSize:14,flexShrink:0}}>{e}</span>
                        <span style={{flex:1,minWidth:0,fontSize:14.5,color:"#e8eaf0",overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{x.what||"—"}</span>
                        {x.cost>0&&<span style={{fontSize:14.5,fontWeight:700,color:"#e8eaf0",whiteSpace:"nowrap"}}>{fmt(x.cost)}</span>}
                      </div>
                    );
                  })}
                </div>
              );
            })}
          </div>
          );
        })()}

        {tab==="Policies"&&isOwner&&(
          <PoliciesPage user={user} mfa={mfa} reloadTick={policyTick}
            onEnterCode={()=>setMfa(m=>({...m,need:true,skipped:false}))}
            shared={policyShare} onSharedTaken={takePolicyShare}
            bills={{shared:sharedBills,mine:glynBills}} onBillAmount={setBillFromPolicy}
            onListChange={setPolicyList} openRequest={policyOpenReq} onOpenTaken={takePolicyOpen}/>
        )}

        {tab==="Energy"&&(
          <EnergyPage user={user} mfa={mfa} isOwner={isOwner} onEnterCode={()=>setMfa(m=>({...m,need:true,skipped:false}))}/>
        )}

        {tab==="Car"&&(
          <CarPage user={user} mfa={mfa} isOwner={isOwner&&roleKnown} reloadTick={policyTick} returned={carNote} onReturnTaken={takeCarNote}
            onEnterCode={()=>setMfa(m=>({...m,need:true,skipped:false}))}/>
        )}

        {tab==="Spotify"&&isOwner&&roleKnown&&(
          <SpotifyPage user={user} mfa={mfa} reloadTick={policyTick} returned={spotifyNote} onReturnTaken={takeSpotifyNote}
            onEnterCode={()=>setMfa(m=>({...m,need:true,skipped:false}))}/>
        )}

        {tab==="Cards"&&!isOwner&&<CardsPage cards={cards} onChange={saveCards}/>}

        {tab==="Settle Up"&&(()=>{
          const me=isOwner?"glyn":"hollie";
          const themName=isOwner?"Hollie":"Glyn";
          const net=settlements.reduce((a,s)=>a+settleSignedOf(s),0);
          const owedToMe=me==="glyn"?net:-net;            // >0 they owe me, <0 I owe them
          const r=Math.round(owedToMe*100)/100;
          return (
          <div>
            <div style={{...card,marginBottom:12,textAlign:"center",padding:"22px 12px"}}>
              {Math.abs(r)<0.005?(
                <>
                  <div style={{fontSize:30,marginBottom:6}}>🤝</div>
                  <div style={{fontSize:18,fontWeight:800,color:"#4ad07a"}}>All settled up</div>
                  <div style={{fontSize:13,color:SUBTEXT,marginTop:4}}>Nobody owes anybody</div>
                </>
              ):(
                <>
                  <div style={{fontSize:12.5,color:SUBTEXT,fontWeight:700,letterSpacing:1,textTransform:"uppercase",marginBottom:8}}>
                    {r>0?`${themName} owes you`:`You owe ${themName}`}
                  </div>
                  <div style={{fontSize:38,fontWeight:800,color:r>0?"#4ad07a":"#ff6b8a",lineHeight:1}}>{fmt(r)}</div>
                </>
              )}
            </div>

            <button onClick={()=>{haptic();setSettleForm({kind:"charge",mine:true,amount:"",note:"",date:localISO()});setSettleOpen(true);}}
              style={{width:"100%",background:"#1a3a5a",border:"1px solid #2a5a8a",borderRadius:10,color:"#8ec5ff",fontSize:15,fontWeight:700,padding:"15px",cursor:"pointer",marginBottom:14}}>
              ＋ Add entry
            </button>

            <div style={hdr}>History</div>
            {settlements.length===0&&<div style={{...card,fontSize:13.5,color:SUBTEXT,textAlign:"center",padding:"20px 12px"}}>No entries yet. Tap “Add entry” to log a cost someone covered, or a repayment.</div>}
            {settlements.map(s=>{
              const signed=settleSignedOf(s);
              const effectOnMe=me==="glyn"?signed:-signed;   // + increases what I'm owed
              const desc=s.kind==="repayment"
                ? (s.payer===me?`You paid ${themName} back`:`${themName} paid you back`)
                : (s.payer===me?`You covered${s.note?` ${s.note}`:" a cost"}`:`${themName} covered${s.note?` ${s.note}`:" a cost"}`);
              const dstr=s.entry_date?new Date(s.entry_date+"T00:00:00").toLocaleDateString("en-GB",{day:"numeric",month:"short",year:"numeric"}):"";
              return (
                <div key={s.id} style={{...card,marginBottom:8,display:"flex",alignItems:"center",gap:10}}>
                  <div style={{flex:1,minWidth:0}}>
                    <div style={{fontSize:14,fontWeight:600,color:"#e8eaf0",overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{desc}</div>
                    <div style={{fontSize:12.5,color:SUBTEXT,marginTop:2}}>{s.kind==="repayment"?"Repayment":"Cost covered"}{dstr?` · ${dstr}`:""}</div>
                  </div>
                  <div style={{fontSize:15,fontWeight:800,color:effectOnMe>=0?"#4ad07a":"#ff6b8a",whiteSpace:"nowrap"}}>{effectOnMe>=0?"+":"−"}{fmt(s.amount)}</div>
                  <button onClick={()=>{haptic();delSettlement(s.id);}} style={{background:"transparent",border:"none",color:SUBTEXT,fontSize:18,cursor:"pointer",padding:"0 2px",lineHeight:1}}>✕</button>
                </div>
              );
            })}
          </div>
          );
        })()}

        {tab==="Diag"&&(
          <div>

            {/* ── 1. APP & STATUS ── */}
            <div style={{...card,marginBottom:12,padding:0}}>
              <div onClick={()=>{haptic();setShowDiagApp(v=>!v);}} style={{padding:"14px",cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"space-between"}}>
                <div style={{fontSize:11.5,color:SUBTEXT,fontWeight:700,letterSpacing:1,textTransform:"uppercase"}}>📱 App & Status</div>
                <span style={{color:SUBTEXT,fontSize:14}}>{showDiagApp?"⌃":"⌄"}</span>
              </div>
              {showDiagApp&&(<div style={{padding:"0 14px 14px"}}>
                {(()=>{
                  const now=new Date();
                  let ps,pe;
                  if(now.getDate()>=29){ps=new Date(now.getFullYear(),now.getMonth(),29);pe=new Date(now.getFullYear(),now.getMonth()+1,28);}
                  else{ps=new Date(now.getFullYear(),now.getMonth()-1,29);pe=new Date(now.getFullYear(),now.getMonth(),28);}
                  const fmtD=(d)=>d.toLocaleDateString("en-GB",{day:"numeric",month:"short",year:"numeric"});
                  return(
                    <>
                      <div style={row}><span style={{color:SUBTEXT}}>Version</span><span style={{display:"flex",alignItems:"center",gap:8}}><span style={{color:SUBTEXT,fontWeight:700}}>v{APP_VERSION}</span>
                        <button onClick={()=>{haptic();setNews(newsFor(WHATS_NEW,isOwner));}} style={{background:"#1e2535",border:"1px solid #2a3050",borderRadius:6,color:"#a0c0ff",fontSize:12.5,fontWeight:700,padding:"4px 10px",cursor:"pointer"}}>What's new</button></span></div>
                      {isOwner&&<div style={row}><span style={{color:SUBTEXT}}>Show hidden tabs <span style={{color:SUBTEXT}}>(Pay Info, Tax Year, Leave)</span></span>
                        <button onClick={()=>{haptic();const v=!showHiddenTabs;setShowHiddenTabs(v);try{localStorage.setItem("vaulted_show_hidden_tabs",v?"1":"0");}catch(e){}}}
                          style={{background:showHiddenTabs?"#1a3a2a":"#1e2535",border:"1px solid "+(showHiddenTabs?"#00c88c":"#2a3050"),borderRadius:6,color:showHiddenTabs?"#00c88c":SUBTEXT,fontSize:12.5,fontWeight:700,padding:"4px 10px",cursor:"pointer"}}>{showHiddenTabs?"On":"Off"}</button></div>}
                      <div style={row}><span style={{color:SUBTEXT}}>Signed in</span><span style={{color:SUBTEXT,wordBreak:"break-all"}}>{user?user.email:"no"}</span></div>
                      <div style={row}><span style={{color:SUBTEXT}}>Pay period</span><span style={{color:SUBTEXT}}>{fmtD(ps)} – {fmtD(pe)}</span></div>
                      <div style={{...row,borderBottom:"1px solid #1a1f2e"}}><span style={{color:SUBTEXT}}>Standard hours</span><span style={{color:SUBTEXT,fontWeight:700}}>{getCurrentMonthHours()}h</span></div>
                    </>
                  );
                })()}
                {[
                  ["Payslips",history.length],
                  ["Shared bills",sharedBills.length],
                  ["Glyn bills",glynBills.length],
                  ["Categories",cats.length+glynCats.length],
                  ["Monthly timesheets",monthlyTs.length],
                  ["Leave logs",leaveLogs.length],
                  ["Accumulator days",(accumulated.days||[]).length],
                ].map((pair,i,a)=>(
                  <div key={pair[0]} style={i===a.length-1?{...row,borderBottom:"none"}:row}>
                    <span style={{color:SUBTEXT}}>{pair[0]}</span>
                    <span style={{color:SUBTEXT,fontWeight:700}}>{pair[1]}</span>
                  </div>
                ))}
                <div style={{fontSize:12.5,color:SUBTEXT,marginTop:8,paddingTop:8,borderTop:"1px solid #1a1f2e"}}>
                  Accumulator OT {accumulated.otHrs||0}h · weekend {accumulated.weekendOtHrs||0}h
                </div>
                <div style={{marginTop:12,paddingTop:12,borderTop:"1px solid #1a1f2e"}}>
                  <div style={{fontSize:11.5,color:SUBTEXT,fontWeight:700,letterSpacing:1,textTransform:"uppercase",marginBottom:8}}>PWA / Sync</div>
                  <DiagProbe prompt={pwaPrompt} user={user}/>
                  <div style={{marginTop:10,paddingTop:10,borderTop:"1px solid #1a1f2e"}}>
                    {dbError?(
                      <div style={{background:"#1a0a0a",border:"1px solid #3a1a1a",borderRadius:8,padding:"10px 12px"}}>
                        <div style={{fontSize:12.5,fontWeight:700,color:"#ff6b8a",marginBottom:4}}>⚠ Last sync error</div>
                        <div style={{fontSize:12.5,color:"#e8eaf0",wordBreak:"break-all"}}>{dbError.where}: {dbError.message}</div>
                        <div style={{fontSize:12,color:SUBTEXT,marginTop:4}}>{new Date(dbError.at).toLocaleString("en-GB",{day:"2-digit",month:"short",hour:"2-digit",minute:"2-digit"})}</div>
                        <button onClick={()=>{haptic();lastDbError=null;dbErrorListeners.forEach(fn=>fn(null));}} style={{marginTop:8,width:"100%",background:"#141824",border:"1px solid #2a3050",borderRadius:6,color:SUBTEXT,fontSize:12.5,fontWeight:600,padding:"7px",cursor:"pointer"}}>Clear</button>
                      </div>
                    ):(
                      <div style={{fontSize:12.5,color:SUBTEXT}}>No sync errors logged.</div>
                    )}
                  </div>
                </div>
              </div>)}
            </div>

            {/* Payslips and Timesheets are Glyn's: not on Hollie's phone */}
            {isOwner&&(<>
            {/* ── 2. PAYSLIPS ── */}
            <div style={{...card,marginBottom:multiResults.length>0?0:12,padding:0}}>
              <div onClick={()=>{haptic();setShowPayslipUpload(v=>!v);}} style={{padding:"14px",cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"space-between"}}>
                <div style={{fontSize:11.5,color:SUBTEXT,fontWeight:700,letterSpacing:1,textTransform:"uppercase"}}>📄 Payslips</div>
                <span style={{color:SUBTEXT,fontSize:14}}>{showPayslipUpload?"⌃":"⌄"}</span>
              </div>
              {showPayslipUpload&&(<div style={{padding:"0 14px 14px",textAlign:"center"}}>
                <p style={{fontSize:13,color:SUBTEXT,marginBottom:16}}>Select one or more payslip PDFs. They will be read and added to your history automatically.</p>
                {pickerStalled&&!uploading&&(
                  <div style={{background:"#0e1726",border:"1px solid #2a5a8a",borderRadius:8,padding:"10px 12px",marginBottom:10}}>
                    <div style={{fontSize:13,fontWeight:700,color:"#8ec5ff",marginBottom:4}}>Picker didn't hand the file back</div>
                    <div style={{fontSize:12.5,color:SUBTEXT,lineHeight:1.5}}>
                      Android opened the picker but never returned the file, and it wasn't sitting on the input either.
                      Open the PDF in your Files app and use <b>Share → Vaulted</b> instead — that route bypasses the picker entirely and works reliably.
                    </div>
                    <button onClick={()=>{haptic();localStorage.removeItem(SK.pickerTap);setPickerStalled(false);}} style={{marginTop:8,background:"#4a9eff22",border:"1px solid #2a5a8a",borderRadius:6,color:"#8ec5ff",fontSize:12.5,fontWeight:700,padding:"6px 12px",cursor:"pointer"}}>Dismiss</button>
                  </div>
                )}
                {pickerDeath&&(
                  <div style={{background:"#2a1500",border:"1px solid #ffb84a",borderRadius:8,padding:"10px 12px",marginBottom:10}}>
                    <div style={{fontSize:13,fontWeight:700,color:"#ffb84a",marginBottom:4}}>⚠ Android reloaded the app while the file picker was open</div>
                    <div style={{fontSize:12.5,color:"#c8a060",lineHeight:1.5}}>The selected file was lost with the old page. This is the silent-upload cause. Try again — if it repeats, we'll add a share-target route that bypasses the picker.</div>
                    <button onClick={()=>{haptic();localStorage.removeItem(SK.pickerTap);setPickerDeath(false);}} style={{marginTop:8,background:"#ffb84a22",border:"1px solid #ffb84a",borderRadius:6,color:"#ffb84a",fontSize:12.5,fontWeight:700,padding:"6px 12px",cursor:"pointer"}}>Dismiss</button>
                  </div>
                )}
                <label onClick={()=>{localStorage.setItem(SK.pickerTap,String(Date.now()));}} style={{display:"block",background:"#0d1117",border:"2px dashed #2a3050",borderRadius:10,padding:"24px 16px",cursor:uploading?"not-allowed":"pointer"}}>
                  <input ref={payslipInput} type="file" accept="application/pdf" multiple onChange={handleUpload} onInput={handleUpload} disabled={uploading} style={{display:"none"}}/>
                  {uploading
                    ?<div style={{textAlign:"center"}}><div style={{fontSize:20,marginBottom:6}}>⏳</div><div style={{color:"#4a9eff",fontSize:13.5}}>{uploadProgress||"Processing..."}</div></div>
                    :<div style={{textAlign:"center"}}><div style={{fontSize:20,marginBottom:6}}>☁️</div><div style={{color:"#4a9eff",fontSize:13.5,fontWeight:600}}>Tap to select PDFs</div><div style={{color:SUBTEXT,fontSize:12.5,marginTop:4}}>You can select multiple files at once</div></div>
                  }
                </label>
                <div style={{fontSize:11.5,color:SUBTEXT,marginTop:6,textAlign:"center"}}>
                  Tap: {(()=>{const t=parseInt(localStorage.getItem(SK.pickerTap))||0;return t?new Date(t).toLocaleTimeString("en-GB"):"—";})()} · Event: {lastPickerEvent?lastPickerEvent.toLocaleTimeString("en-GB"):(()=>{const t=parseInt(localStorage.getItem(SK.pickerEvent))||0;return t?new Date(t).toLocaleTimeString("en-GB")+" (prev)":"—";})()} · Loads: {localStorage.getItem(SK.loadCount)||0}
                </div>
              </div>)}
            </div>
            {multiResults.length>0&&(
              <div style={{...card,marginBottom:12,textAlign:"left"}}>
                <div style={{fontSize:12.5,fontWeight:700,color:"#00c88c",letterSpacing:1,textTransform:"uppercase",marginBottom:8}}>
                  ✓ {multiResults.filter(r=>r.ok).length} of {multiResults.length} added
                </div>
                {multiResults.map((r,i)=>(
                  <div key={i} style={{padding:"8px 10px",borderRadius:6,marginBottom:6,background:r.ok?"#0a1a10":"#2a0f15",border:"1px solid "+(r.ok?"#1a4030":"#5a1a2a"),fontSize:13}}>
                    {r.ok
                      ?<div style={{display:"flex",justifyContent:"space-between",gap:8}}><span style={{color:"#00c88c",fontWeight:600}}>{r.parsed.month}{r.extra?" · extra payrun":""}</span><span style={{color:SUBTEXT,textAlign:"right"}}>{r.same?(r.allowance?"Already saved · allowance read":"Already saved"):r.extra?`${fmtPlus(r.extra.gross)} gross · ${fmtPlus(r.extra.net)} net added`:`Gross ${fmt(r.parsed.gross)} · Net ${fmt(r.parsed.net)}`}</span></div>
                      :<div style={{color:"#ff6b8a"}}>⚠ {r.name} — {r.err}</div>
                    }
                  </div>
                ))}
              </div>
            )}

            {/* ── 3. TIMESHEETS ── */}
            <div style={{...card,marginBottom:12,padding:0}}>
              <div onClick={()=>{haptic();setShowDiagTimesheets(v=>!v);}} style={{padding:"14px",cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"space-between"}}>
                <div style={{fontSize:11.5,color:SUBTEXT,fontWeight:700,letterSpacing:1,textTransform:"uppercase"}}>⏱ Timesheets</div>
                <span style={{color:SUBTEXT,fontSize:14}}>{showDiagTimesheets?"⌃":"⌄"}</span>
              </div>
              {showDiagTimesheets&&(<div style={{padding:"0 14px 14px"}}>
                <div style={{fontSize:11.5,color:SUBTEXT,fontWeight:700,letterSpacing:1,textTransform:"uppercase",marginBottom:8}}>Auto Import</div>
                <div style={{fontSize:13,color:SUBTEXT,marginBottom:10,lineHeight:1.6}}>
                  Paste your <span style={{color:"#4affd4",fontWeight:600}}>TIMESHEET_SECRET</span> from Vercel to enable automatic import from Gmail.
                </div>
                <input
                  type="password"
                  placeholder="Paste secret here..."
                  value={tsSecret}
                  onChange={e=>{setTsSecret(e.target.value);save(SK.tsSecret,e.target.value);}}
                  style={{width:"100%",boxSizing:"border-box",background:"#0d1117",border:"1px solid #1e2535",borderRadius:8,color:"#e8eaf0",fontSize:13.5,padding:"10px 12px",fontFamily:"inherit",marginBottom:8}}
                />
                {tsSecret?(
                  <div style={{fontSize:12.5,color:"#00c88c",marginBottom:4}}>✅ Secret saved — checking every minute</div>
                ):(
                  <div style={{fontSize:12.5,color:SUBTEXT,marginBottom:4}}>No secret set — auto-import disabled</div>
                )}
                {tsLastEmail&&<div style={{fontSize:12,color:SUBTEXT,marginBottom:12}}>Last email ID: {tsLastEmail.slice(0,12)}...</div>}
                {!tsLastEmail&&<div style={{marginBottom:12}}/>}

                <div style={{fontSize:11.5,color:SUBTEXT,fontWeight:700,letterSpacing:1,textTransform:"uppercase",marginBottom:8}}>Manual Upload <span style={{color:SUBTEXT,fontWeight:400,fontSize:11,textTransform:"none"}}>· backup option</span></div>
                <label style={{display:"block",background:"#0d1117",border:"2px dashed #2a3050",borderRadius:10,padding:"20px 16px",cursor:tsUploading?"not-allowed":"pointer",marginBottom:tsPending?12:0}}>
                  <input type="file" accept="image/*,application/pdf" multiple onChange={handleTimesheetUpload} style={{display:"none"}} disabled={tsUploading}/>
                  {tsUploading
                    ?<div style={{textAlign:"center"}}><div style={{fontSize:20,marginBottom:6}}>⏳</div><div style={{color:"#ffb84a",fontSize:13.5}}>{tsProgress||"Processing..."}</div></div>
                    :<div style={{textAlign:"center"}}><div style={{fontSize:20,marginBottom:6}}>📸</div><div style={{color:"#ffb84a",fontSize:13.5,fontWeight:600}}>Tap to upload timesheet screenshot</div><div style={{color:SUBTEXT,fontSize:12.5,marginTop:4}}>Select multiple images if timesheet is long</div></div>
                  }
                </label>
                {tsResults.filter(r=>!r.ok).map((r,i)=>(
                  <div key={i} style={{fontSize:12.5,color:"#ff6b8a",marginTop:6}}>⚠ {r.file}: {r.err}</div>
                ))}
                {tsPending&&(()=>{
                  const STD=8.25;
                  const enrichedNew=tsPending.days.map(d=>{
                    const hrs=parseHM(d.hours);
                    const isWeekend=d.day.toLowerCase().startsWith("sat")||d.day.toLowerCase().startsWith("sun");
                    return{...d,hrs,otHrs:isWeekend?0:Math.max(0,Math.round((hrs-STD)*100)/100),wkOtHrs:isWeekend?hrs:0};
                  });
                  const seen=new Set();
                  const merged=[...(accumulated.days||[]),...enrichedNew]
                    .sort((a,b)=>{const[ad,am]=(a.date||"").split("/").map(Number);const[bd,bm]=(b.date||"").split("/").map(Number);return am!==bm?am-bm:ad-bd;})
                    .filter(d=>{const k=d.date+"_"+d.day;if(seen.has(k))return false;seen.add(k);return true;});
                  const projOT=Math.round(merged.reduce((s,d)=>s+(d.otHrs||0),0)*100)/100;
                  const projWknd=Math.round(merged.reduce((s,d)=>s+(d.wkOtHrs||0),0)*100)/100;
                  return(
                    <div style={{background:"#0d1a10",border:"1px solid #1a4030",borderRadius:10,padding:14,marginBottom:12}}>
                      <div style={{fontSize:12.5,fontWeight:700,color:"#00c88c",letterSpacing:1,textTransform:"uppercase",marginBottom:10}}>✓ Extracted — {tsPending.days.length} days</div>
                      <div style={{maxHeight:200,overflowY:"auto",marginBottom:12}}>
                        {tsPending.days.map((d,i)=>(
                          <div key={i} style={{display:"grid",gridTemplateColumns:"60px 50px 1fr",padding:"5px 0",borderBottom:"1px solid #1a2a20",fontSize:12.5}}>
                            <span style={{color:SUBTEXT}}>{d.date}</span>
                            <span style={{color:SUBTEXT}}>{d.day}</span>
                            <span style={{color:"#e8eaf0",textAlign:"right",fontWeight:600}}>{d.hours}</span>
                          </div>
                        ))}
                      </div>
                      <div style={{fontSize:11.5,color:SUBTEXT,textTransform:"uppercase",letterSpacing:1,marginBottom:6}}>Month total after applying</div>
                      <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:6,marginBottom:12}}>
                        {[["Weekday OT",projOT,"#4affd4"],["Weekend OT",projWknd,"#ffb84a"]].map(([l,v,c])=>(
                          <div key={l} style={{background:"#0a1a10",borderRadius:6,padding:"8px",textAlign:"center"}}>
                            <div style={{fontSize:11.5,color:SUBTEXT,textTransform:"uppercase",letterSpacing:1,marginBottom:4}}>{l}</div>
                            <div style={{fontSize:14,fontWeight:700,color:c}}>{v}h</div>
                          </div>
                        ))}
                      </div>
                      <div style={{display:"flex",gap:8}}>
                        <button onClick={confirmTimesheet} style={{flex:1,background:"#00c88c",border:"none",borderRadius:8,color:"#000",fontSize:13.5,fontWeight:700,padding:"10px",cursor:"pointer"}}>Apply to Pay Calc</button>
                        <button onClick={()=>setTsPending(null)} style={{background:"#1e2535",border:"none",borderRadius:8,color:SUBTEXT,fontSize:13.5,padding:"10px 14px",cursor:"pointer"}}>Discard</button>
                      </div>
                    </div>
                  );
                })()}

                {tsSecret&&(
                  <div style={{marginTop:12,background:"#0d1117",border:"1px solid #1e2535",borderRadius:8,overflow:"hidden"}}>
                    <div onClick={()=>{haptic();setShowQueueDiag(v=>!v);}} style={{padding:"10px 12px",cursor:"pointer",display:"flex",justifyContent:"space-between",alignItems:"center"}}>
                      <div style={{fontSize:11.5,color:SUBTEXT,fontWeight:700,letterSpacing:1,textTransform:"uppercase"}}>Queue Diagnostics</div>
                      <span style={{color:SUBTEXT,fontSize:12.5}}>{showQueueDiag?"⌃":"⌄"}</span>
                    </div>
                    {showQueueDiag&&(<div style={{padding:"0 10px 10px"}}>
                      <div style={{display:"flex",gap:6}}>
                        <button onClick={async()=>{
                          haptic("medium");
                          try{
                            const r=await fetch("/api/timesheet",{headers:{"x-timesheet-token":tsSecret}});
                            const d=await r.json();
                            const cnt=d.remaining||(d.status==="pending"?1:0);
                            setTsMsg(`Queue: ${cnt} item${cnt!==1?"s":""} waiting`);
                            setTimeout(()=>setTsMsg(""),4000);
                          }catch(e){setTsMsg("⚠️ Check failed");}
                        }} style={{flex:1,background:"#1a2535",border:"1px solid #4a9eff",borderRadius:6,color:"#4a9eff",fontSize:12.5,fontWeight:700,padding:"8px",cursor:"pointer"}}>Check Queue</button>
                        <button onClick={async()=>{
                          haptic("medium");
                          if(!window.confirm("Clear ALL queued timesheets? This deletes them from the server queue."))return;
                          let cleared=0;
                          for(let i=0;i<50;i++){
                            const r=await fetch("/api/timesheet",{method:"DELETE",headers:{"x-timesheet-token":tsSecret}});
                            const d=await r.json();
                            cleared++;
                            if((d.remaining||0)===0)break;
                          }
                          setTsMsg(`✓ Cleared ${cleared} item${cleared!==1?"s":""}`);
                          setTimeout(()=>setTsMsg(""),4000);
                        }} style={{flex:1,background:"#2a1a1a",border:"1px solid #ff6b8a",borderRadius:6,color:"#ff6b8a",fontSize:12.5,fontWeight:700,padding:"8px",cursor:"pointer"}}>Clear Queue</button>
                      </div>
                      <button onClick={()=>{
                        haptic("medium");
                        localStorage.removeItem(SK.tsLastEmail);
                        setTsLastEmail("");
                        setTsMsg("✓ Last email cleared — will re-poll");
                        setTimeout(()=>setTsMsg(""),4000);
                      }} style={{marginTop:6,width:"100%",background:"#1a1500",border:"1px solid #ffb84a",borderRadius:6,color:"#ffb84a",fontSize:12.5,fontWeight:700,padding:"8px",cursor:"pointer"}}>Reset Last Email ID</button>
                      <button onClick={()=>{
                        haptic("medium");
                        // Never rescan (and save) before the saved hours have loaded.
                        if(!accReadyRef.current){setTsMsg("⚠️ Your hours are still loading — try again in a moment");setTimeout(()=>setTsMsg(""),4000);return;}
                        const STD=8.25;
                        const rescanned=(accumulated.days||[]).map(d=>{
                          const norm=normaliseHoliday(d.holiday);
                          const{isHoliday,isHalf,isPartialHol,holHrs:partialHolHrs}=norm;
                          const isWeekend=d.day.toLowerCase().startsWith("sat")||d.day.toLowerCase().startsWith("sun");
                          const hrs=isHoliday?0:parseHM(d.hours);
                          const holHrs=isPartialHol?partialHolHrs:0;
                          const effectiveHrs=hrs+holHrs;
                          const otHrs=(isHoliday||isWeekend)?0:Math.max(0,Math.round((effectiveHrs-STD)*100)/100);
                          const wkOtHrs=(!isHoliday&&isWeekend)?hrs:0;
                          return{...d,hrs,holHrs,otHrs,wkOtHrs,isHoliday,isHalf,isPartialHol};
                        });
                        const totalOtHrs=Math.round(rescanned.reduce((s,d)=>s+(d.otHrs||0),0)*100)/100;
                        const totalWkndHrs=Math.round(rescanned.reduce((s,d)=>s+(d.wkOtHrs||0),0)*100)/100;
                        const newAcc={...accumulated,otHrs:totalOtHrs,weekendOtHrs:totalWkndHrs,days:rescanned};
                        accumulatedRef.current=newAcc;
                        accWrites.current++;
                        setAccumulated(newAcc);
                        if(user)db.saveAccumulator(user.id,newAcc,new Date().toISOString()).catch(e=>console.error("Rescan save failed:",e));
                        const pt=currentPeriodTotals(rescanned);
                        setC("otHrs",pt.otHrs);
                        setC("weekendOtHrs",pt.weekendOtHrs);
                        setC("holidayHrs",pt.holidayHrs);
                        setTsMsg(`✓ ${rescanned.length} days rescanned`);
                        setTimeout(()=>setTsMsg(""),4000);
                      }} style={{marginTop:6,width:"100%",background:"#0d1a1a",border:"1px solid #4affd4",borderRadius:6,color:"#4affd4",fontSize:12.5,fontWeight:700,padding:"8px",cursor:"pointer"}}>🔄 Rescan stored days</button>
                    </div>)}
                  </div>
                )}
                {tsMsg&&(
                  <div style={{marginTop:10,padding:"10px 12px",borderRadius:8,background:tsMsg.startsWith("✓")?"#0a1a10":"#2a0f15",border:"1px solid "+(tsMsg.startsWith("✓")?"#1a4030":"#5a1a2a"),color:tsMsg.startsWith("✓")?"#00c88c":"#ff6b8a",fontSize:13,textAlign:"center"}}>
                    {tsMsg}
                  </div>
                )}
              </div>)}
            </div>
            </>)}

            {/* ── 4. ACCOUNT ── */}
            <div style={{...card,marginBottom:12,padding:0}}>
              <div onClick={()=>{haptic();setShowDiagAccount(v=>!v);}} style={{padding:"14px",cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"space-between"}}>
                <div style={{fontSize:11.5,color:SUBTEXT,fontWeight:700,letterSpacing:1,textTransform:"uppercase"}}>👤 Account</div>
                <span style={{color:SUBTEXT,fontSize:14}}>{showDiagAccount?"⌃":"⌄"}</span>
              </div>
              {showDiagAccount&&(<div style={{padding:"0 14px 14px"}}>
                <div style={{padding:"10px 12px",background:"#111520",borderRadius:8,border:"1px solid #1e2535",marginBottom:10}}>
                  <div style={{fontSize:12.5,color:SUBTEXT,marginBottom:4}}>Signed in as</div>
                  <div style={{fontSize:13.5,color:"#e8eaf0",fontWeight:600,wordBreak:"break-all"}}>{user?.email||"--"}</div>
                </div>
                {notifPerm==="granted"?(
                  <div style={{display:"flex",alignItems:"center",gap:10,padding:"10px 12px",background:"#0a1a10",borderRadius:8,border:"1px solid #1a4030",marginBottom:10}}>
                    <span style={{fontSize:18}}>🔔</span>
                    <div>
                      <div style={{fontSize:13.5,fontWeight:600,color:"#00c88c"}}>Notifications enabled</div>
                      <div style={{fontSize:12.5,color:SUBTEXT,marginTop:2}}>Payday reminder + timesheet Mondays</div>
                    </div>
                  </div>
                ):notifPerm==="denied"?(
                  <div style={{padding:"10px 12px",background:"#1a1a0a",borderRadius:8,border:"1px solid #3a3a10",marginBottom:10}}>
                    <div style={{fontSize:13.5,fontWeight:600,color:"#ffb84a",marginBottom:4}}>Notifications blocked</div>
                    <div style={{fontSize:12.5,color:SUBTEXT,lineHeight:1.6}}>Allow in browser site settings then tap below.</div>
                    <button onClick={requestAndSaveNotifPerm} style={{marginTop:10,background:"#ffb84a22",border:"1px solid #ffb84a",borderRadius:8,color:"#ffb84a",fontSize:13,fontWeight:700,padding:"8px 14px",cursor:"pointer"}}>Check again</button>
                  </div>
                ):(
                  <div style={{padding:"10px 12px",background:"#111520",borderRadius:8,border:"1px solid #1e2535",marginBottom:10}}>
                    <div style={{fontSize:13.5,color:SUBTEXT,marginBottom:10}}>Enable browser notifications for payday reminders and weekly timesheet alerts.</div>
                    <button onClick={requestAndSaveNotifPerm} style={{width:"100%",background:"#4a9eff",border:"none",borderRadius:8,color:"#000",fontSize:13.5,fontWeight:700,padding:"11px",cursor:"pointer"}}>🔔 Enable Notifications</button>
                  </div>
                )}
                <div style={{display:"flex",gap:8,flexWrap:"wrap"}}>
                  <button onClick={()=>{haptic("medium");refreshAll();}} style={{flex:"1 1 100px",background:"#1e2535",border:"none",borderRadius:8,color:"#4a9eff",fontSize:13,fontWeight:600,padding:"10px",cursor:"pointer"}}>🔄 Refresh data</button>
                  <button onClick={()=>{haptic();exportData();}} style={{flex:"1 1 100px",background:"#1e2535",border:"none",borderRadius:8,color:"#00c88c",fontSize:13,fontWeight:600,padding:"10px",cursor:"pointer"}}>📥 Export backup</button>
                  <button onClick={async()=>{
                    if(!window.confirm("Sign out? You will need to log in again to access your data."))return;
                    haptic("heavy");await handleSignOut();
                  }} style={{flex:"1 1 100px",background:"#1e2535",border:"none",borderRadius:8,color:"#ff6b8a",fontSize:13,fontWeight:600,padding:"10px",cursor:"pointer"}}>🚪 Sign out</button>
                </div>
              </div>)}
            </div>

            {/* ── 5. BACKUP & RESTORE ── */}
            <div style={{...card,marginBottom:12,padding:0}}>
              <div onClick={()=>{haptic();setShowDiagBackup(v=>!v);}} style={{padding:"14px",cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"space-between"}}>
                <div style={{fontSize:11.5,color:SUBTEXT,fontWeight:700,letterSpacing:1,textTransform:"uppercase"}}>☁️ Backup & Restore</div>
                <span style={{color:SUBTEXT,fontSize:14}}>{showDiagBackup?"⌃":"⌄"}</span>
              </div>
              {showDiagBackup&&(<div style={{padding:"0 14px 14px"}}>
                <p style={{fontSize:13,color:SUBTEXT,marginBottom:10,lineHeight:1.6}}>Data is auto-backed up daily to the cloud. You can also export a JSON file for offline storage.</p>
                <div style={{background:"#0d1117",border:"1px solid #1e2535",borderRadius:8,marginBottom:10,overflow:"hidden"}}>
                  <div onClick={async()=>{
                    haptic();
                    if(!showBackups&&user){
                      setBackupLoading(true);
                      try{setBackupList((await db.getBackups(user.id)) || []);}catch(e){}
                      setBackupLoading(false);
                    }
                    setShowBackups(v=>!v);
                  }} style={{padding:"10px 12px",cursor:"pointer",display:"flex",justifyContent:"space-between",alignItems:"center"}}>
                    <div style={{fontSize:12.5,color:SUBTEXT,fontWeight:700,letterSpacing:1,textTransform:"uppercase"}}>☁️ Cloud Backups</div>
                    <span style={{color:SUBTEXT,fontSize:12.5}}>{showBackups?"⌃":"⌄"}</span>
                  </div>
                  {showBackups&&(
                    <div style={{padding:"0 10px 10px"}}>
                      <button onClick={async()=>{
                        haptic("medium");
                        if(!user)return;
                        setBackupLoading(true);
                        try{
                          const backupData=await buildBackupData();
                          await db.createBackup(user.id,backupData,"manual");
                          setBackupList((await db.getBackups(user.id)) || []);
                          setImportMsg("✓ Backup saved to cloud");
                        }catch(e){setImportMsg("⚠ Backup failed");}
                        setBackupLoading(false);
                        setTimeout(()=>setImportMsg(""),3000);
                      }} style={{width:"100%",background:"#0a1a10",border:"1px solid #00c88c",borderRadius:6,color:"#00c88c",fontSize:13,fontWeight:700,padding:"10px",cursor:"pointer",marginBottom:8}}>+ Backup Now</button>
                      {backupLoading&&<div style={{fontSize:12.5,color:SUBTEXT,textAlign:"center",padding:8}}>Loading...</div>}
                      {!backupLoading&&backupList.length===0&&<div style={{fontSize:12.5,color:SUBTEXT,textAlign:"center",padding:8}}>No cloud backups yet</div>}
                      {!backupLoading&&backupList.map(b=>(
                        <div key={b.id} style={{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"8px",background:"#141824",borderRadius:6,marginBottom:4,fontSize:12.5}}>
                          <div>
                            <div style={{color:"#e8eaf0",fontWeight:600}}>{new Date(b.created_at).toLocaleString("en-GB",{day:"2-digit",month:"short",year:"numeric",hour:"2-digit",minute:"2-digit"})}</div>
                            <div style={{color:SUBTEXT,fontSize:12}}>{(b.size_bytes/1024).toFixed(1)}KB - {b.trigger}</div>
                          </div>
                          <div style={{display:"flex",gap:4}}>
                            <button onClick={async()=>{
                              haptic("medium");
                              if(!window.confirm("Restore this backup? Your current data will be replaced."))return;
                              try{
                                const full=await db.getBackup(b.id);
                                await restoreFromData(full&&full.data);
                                setImportMsg("✓ Backup restored");
                              }catch(e){setImportMsg("⚠ Restore failed");}
                              setTimeout(()=>setImportMsg(""),3000);
                            }} style={{background:"#1a2535",border:"1px solid #4a9eff",borderRadius:4,color:"#4a9eff",fontSize:12,fontWeight:700,padding:"5px 8px",cursor:"pointer"}}>Restore</button>
                            <button onClick={async()=>{
                              if(!window.confirm("Delete this backup?"))return;
                              haptic("medium");
                              try{
                                await db.deleteBackup(b.id);
                                setBackupList((await db.getBackups(user.id)) || []);
                              }catch(e){}
                            }} style={{background:"none",border:"none",color:SUBTEXT,fontSize:14,cursor:"pointer",padding:"2px 4px"}}>✕</button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
                <p style={{fontSize:12.5,color:SUBTEXT,marginBottom:10,lineHeight:1.5}}>Or export a local JSON file (useful before major changes):</p>
                <div style={{display:"flex",gap:8,marginBottom:12}}>
                  <button onClick={exportData} style={{flex:1,background:"#1a2535",border:"1px solid #4a9eff",borderRadius:8,color:"#4a9eff",fontSize:13.5,fontWeight:700,padding:"12px",cursor:"pointer"}}>⬇ Export Backup</button>
                  <label style={{flex:1,background:"#1a2535",border:"1px solid #00c88c",borderRadius:8,color:"#00c88c",fontSize:13.5,fontWeight:700,padding:"12px",cursor:"pointer",textAlign:"center"}}>
                    ⬆ Import Backup
                    <input type="file" accept=".json" onChange={importData} style={{display:"none"}}/>
                  </label>
                </div>
                {importMsg&&(
                  <div style={{padding:"10px 12px",borderRadius:8,background:importMsg.startsWith("✓")?"#0a1a10":"#2a0f15",border:"1px solid "+(importMsg.startsWith("✓")?"#1a4030":"#5a1a2a"),color:importMsg.startsWith("✓")?"#00c88c":"#ff6b8a",fontSize:13,textAlign:"center"}}>
                    {importMsg}
                  </div>
                )}
              </div>)}
            </div>

            {/* ── 6. BANK & TWO-STEP ── */}
            <div style={{...card,marginBottom:12,padding:0}}>
              <div onClick={()=>{haptic();setShowDiagBank(v=>!v);}} style={{padding:"14px",cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"space-between"}}>
                <div style={{fontSize:11.5,color:SUBTEXT,fontWeight:700,letterSpacing:1,textTransform:"uppercase"}}>🏦 Bank & two-step</div>
                <span style={{color:SUBTEXT,fontSize:14}}>{showDiagBank?"⌃":"⌄"}</span>
              </div>
              {showDiagBank&&(<div style={{padding:"0 14px 14px"}}>
                <BankSettings isOwner={isOwner} mfa={mfa} onMfaChanged={checkMfa} bank={bank}
                  onEnterCode={()=>setMfa(m=>({...m,need:true,skipped:false}))}
                  reloadBank={()=>loadBankRef.current?loadBankRef.current({noSync:true}):Promise.resolve()}
                  onWatch={()=>setLinkSheet({phase:"wait"})}
                  onSigningIn={()=>setLinkSheet({phase:"signin"})}
                  onUnlinked={clearBankSummary}/>
              </div>)}
            </div>

            {/* ── 7. CLAUDE CREDIT (Glyn only) ── */}
            {isOwner&&(
            <div style={{...card,marginBottom:12,padding:0}}>
              <div onClick={()=>{haptic();if(!showDiagAi)loadAiCredit();setShowDiagAi(v=>!v);}} style={{padding:"14px",cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"space-between",gap:8}}>
                <div style={{fontSize:11.5,color:SUBTEXT,fontWeight:700,letterSpacing:1,textTransform:"uppercase"}}>🤖 Claude credit</div>
                <span style={{display:"flex",alignItems:"center",gap:8}}>
                  {aiSummary&&(aiSummary.credit||aiNotice)&&<span style={{fontSize:12.5,fontWeight:700,color:aiNotice?(aiNotice.level==="out"?"#ff6b8a":"#ffb84a"):"#00c88c"}}>{aiNotice&&aiNotice.key.startsWith("out:")?"Run out":aiNotice&&aiNotice.key.startsWith("expired:")?"Expired":usd(Math.max(0,aiSummary.left))+" left"}</span>}
                  <span style={{color:SUBTEXT,fontSize:14}}>{showDiagAi?"⌃":"⌄"}</span>
                </span>
              </div>
              {showDiagAi&&(<div style={{padding:"0 14px 14px"}}>
                <AiCreditCard user={user} summary={aiSummary||aiCreditSummary({credit:null,rows:[],latest:null,monthStart:new Date().toISOString()})} onChanged={loadAiCredit}/>
              </div>)}
            </div>)}

          </div>
        )}

      </div>

      <div style={{textAlign:"center",padding:"16px 0 24px",borderTop:"1px solid #1a1f2e",marginTop:8}}>
        <span style={{fontSize:12,color:SUBTEXT,letterSpacing:2,fontWeight:600}}>{`VAULTED v${APP_VERSION}`}</span>
      </div>

      {/* Pull-to-refresh indicator */}
      {(pullY>0||refreshing)&&(
        <div style={{position:"fixed",top:0,left:0,right:0,zIndex:105,display:"flex",justifyContent:"center",alignItems:"flex-end",height:refreshing?40:Math.max(0,Math.min(pullY,80)),background:"#0d0f14",color:SUBTEXT,fontSize:13,fontWeight:600,paddingBottom:6,pointerEvents:"none",transition:refreshing?"height 0.2s":"none"}}>
          {refreshing?"Refreshing…":pullY>70?"Release to refresh":"Pull to refresh"}
        </div>
      )}

      {linkSheet&&<BankLinkSheet sheet={linkSheet} aal2={mfaAal2}
        onEnterCode={()=>setMfa(m=>({...m,need:true,skipped:false}))}
        onClose={()=>setLinkSheet(null)}/>}

      {/* Undo toast */}
      {toast&&(
        <div style={{position:"fixed",left:12,right:12,bottom:"calc(16px + env(safe-area-inset-bottom))",zIndex:220,display:"flex",alignItems:"center",justifyContent:"space-between",gap:10,background:"#1a1f2e",border:"1px solid #2a3050",borderRadius:10,padding:"12px 14px",boxShadow:"0 4px 20px #000a"}}>
          <span style={{fontSize:13.5,color:"#e8eaf0"}}>{toast.msg}</span>
          <button onClick={()=>{haptic();if(toast.undo)toast.undo();if(toastTimer.current)clearTimeout(toastTimer.current);setToast(null);}} style={{background:"none",border:"none",color:"#4a9eff",fontSize:13.5,fontWeight:700,cursor:"pointer",padding:"4px 8px"}}>{toast.undo?"Undo":"OK"}</button>
        </div>
      )}

      {/* Ask Vaulted */}
      {chatOpen&&<ChatSheet storageKey={"vaulted_chat_"+(user?user.id:"me")} context={chatContext} suggestions={chatSuggestions} onClose={closeChat}/>}

      {/* Shared a PDF that isn't named like a payslip: which is it? */}
      {shareAsk&&isOwner&&(
        <div style={{position:"fixed",top:0,left:0,right:0,bottom:0,zIndex:225,background:"rgba(0,0,0,0.6)"}}>
          <div style={{position:"absolute",left:0,right:0,bottom:0,background:"#141824",borderTop:"1px solid #2a3050",borderRadius:"16px 16px 0 0",padding:"18px 16px 8px",paddingBottom:"calc(12px + env(safe-area-inset-bottom))"}}>
            <div style={{fontSize:16,color:"#e8eaf0",fontWeight:800}}>What have you shared?</div>
            <div style={{fontSize:13,color:SUBTEXT,marginTop:4,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{shareAsk.length===1?shareAsk[0].name:shareAsk.length+" files"}</div>
            <div style={{display:"flex",gap:8,marginTop:14}}>
              <button onClick={()=>{haptic();const f=shareAsk;setShareAsk(null);sharedToPayslips(f);}}
                style={{flex:1,background:"#161b28",border:"1px solid #2a3050",borderRadius:10,color:"#e8eaf0",fontSize:15,fontWeight:700,padding:"16px 8px",cursor:"pointer"}}>{shareAsk.length>1?"📄 Payslips":"📄 Payslip"}</button>
              <button onClick={()=>{haptic();const f=shareAsk;setShareAsk(null);setPolicyShare(f);setTab("Policies");window.scrollTo(0,0);}}
                style={{flex:1,background:"#1a3a5a",border:"1px solid #2a5a8a",borderRadius:10,color:"#8ec5ff",fontSize:15,fontWeight:700,padding:"16px 8px",cursor:"pointer"}}>{shareAsk.length>1?"🛡️ Policies":"🛡️ Policy"}</button>
            </div>
            <button onClick={()=>setShareAsk(null)} style={{width:"100%",background:"transparent",border:"none",color:SUBTEXT,fontSize:13.5,fontWeight:600,padding:"12px",cursor:"pointer",marginTop:4}}>Cancel</button>
          </div>
        </div>
      )}

      {/* What's new -- after an update, once per phone */}
      {news&&(
        <div onClick={closeNews} style={{position:"fixed",top:0,left:0,right:0,bottom:0,zIndex:220,background:"rgba(0,0,0,0.6)"}}>
          <div onClick={e=>e.stopPropagation()} style={{position:"absolute",left:0,right:0,bottom:0,background:"#141824",borderTop:"1px solid #2a3050",borderRadius:"16px 16px 0 0",padding:"8px 16px",paddingBottom:"calc(16px + env(safe-area-inset-bottom))",maxHeight:"80vh",overflowY:"auto"}}>
            <SheetGrab onClose={closeNews}/>
            <div style={{fontSize:16,color:"#e8eaf0",fontWeight:800,padding:"2px 0 12px"}}>What's new</div>
            {news.map(n=>(
              <div key={n.v} style={{marginBottom:14}}>
                <div style={{fontSize:12,color:SUBTEXT,fontWeight:700,letterSpacing:1,textTransform:"uppercase"}}>Version {n.v} · {n.date}</div>
                <ul style={{margin:"7px 0 0",paddingLeft:18}}>
                  {n.items.map((it,i)=>(<li key={i} style={{fontSize:14,lineHeight:1.45,color:SUBTEXT,marginBottom:7}}><b style={{color:"#e8eaf0"}}>{it.b}</b>{it.t}</li>))}
                </ul>
              </div>
            ))}
            <button onClick={closeNews} style={{width:"100%",background:"#4a9eff",border:"none",borderRadius:10,color:"#000",fontSize:14,fontWeight:700,padding:"12px 14px",cursor:"pointer",marginTop:4}}>Got it</button>
          </div>
        </div>
      )}

      {/* A payslip for a month that already has one: add it on top (an extra payrun) or replace it */}
      {slipAsk&&(()=>{
        const {saved,incoming}=slipAsk;
        const otherDay=String(incoming.date||"")!==String(saved.date||"");   // a different pay date: most likely an extra payrun
        const btn=primary=>({width:"100%",border:primary?"none":"1px solid #2a3050",borderRadius:10,background:primary?"#4a9eff":"#1e2535",color:primary?"#000":SUBTEXT,fontSize:14,fontWeight:700,padding:"12px 14px",cursor:"pointer",marginTop:8});
        const slipRow=(label,p)=>(
          <div style={{background:"#0d1117",borderRadius:8,padding:"9px 11px",marginBottom:6}}>
            <div style={{fontSize:12,color:SUBTEXT,fontWeight:700,letterSpacing:1,textTransform:"uppercase",marginBottom:3}}>{label}</div>
            <div style={{fontSize:13.5,color:SUBTEXT}}>Paid {p.date||"?"} · Gross {fmtS(p.gross)} · Net {fmtS(p.net)}</div>
            {p.note&&<div style={{fontSize:12.5,color:SUBTEXT,marginTop:3,whiteSpace:"pre-line"}}>{p.note}</div>}
          </div>
        );
        return(
          <div style={{position:"fixed",top:0,left:0,right:0,bottom:0,zIndex:230,background:"rgba(0,0,0,0.6)"}}>
            <div style={{position:"absolute",left:0,right:0,bottom:0,background:"#141824",borderTop:"1px solid #2a3050",borderRadius:"16px 16px 0 0",padding:"16px",paddingBottom:"calc(16px + env(safe-area-inset-bottom))",maxHeight:"85vh",overflowY:"auto"}}>
              <div style={{fontSize:16,color:"#e8eaf0",fontWeight:800,marginBottom:4}}>{saved.month} already has a payslip</div>
              <div style={{fontSize:13.5,color:SUBTEXT,lineHeight:1.5,marginBottom:10}}>Add this one if it's an extra payrun on top, like a correction paid separately. Replace if it's a corrected copy of the same payslip.</div>
              {slipRow("Saved",saved)}
              {slipRow("This one",incoming)}
              <button onClick={()=>{haptic();answerSlip("add");}} style={btn(otherDay)}>Add to {saved.month}</button>
              <button onClick={()=>{haptic();answerSlip("replace");}} style={btn(!otherDay)}>Replace it</button>
              <button onClick={()=>{haptic();answerSlip("cancel");}} style={{...btn(false),background:"transparent",border:"none",color:SUBTEXT}}>Don't save this one</button>
            </div>
          </div>
        );
      })()}

      {/* Paydays: the next three, any of them changeable (work paying early for Christmas, say) */}
      {paydayOpen&&(()=>{
        const close=()=>setPaydayOpen(false);
        const first=getNextPayday();
        const rows=[0,1,2].map(i=>{
          const base=new Date(first.getFullYear(),first.getMonth()+i,1);
          const mk=monthKeyOf(base.getFullYear(),base.getMonth()+1);
          return {mk,label:new Date(base).toLocaleDateString("en-GB",{month:"long"}),date:getPayday(base.getFullYear(),base.getMonth()),set:!!paydays[mk]};
        });
        return (
          <div onClick={close} style={{position:"fixed",top:0,left:0,right:0,bottom:0,zIndex:210,background:"rgba(0,0,0,0.6)"}}>
            <div onClick={e=>e.stopPropagation()} style={{position:"absolute",left:0,right:0,bottom:0,background:"#141824",borderTop:"1px solid #2a3050",borderRadius:"16px 16px 0 0",padding:"8px 14px",paddingBottom:"calc(16px + env(safe-area-inset-bottom))"}}>
              <SheetGrab onClose={close}/>
              <div style={{fontSize:16,color:"#e8eaf0",fontWeight:800,padding:"2px 2px 6px"}}>Paydays</div>
              <div style={{fontSize:13.5,color:SUBTEXT,lineHeight:1.5,padding:"0 2px 10px"}}>Usually the 29th, or the next working day when that's a weekend or a bank holiday (the working day before if there isn't one left in the month). Change one if work pays on a different day.</div>
              {rows.map(r=>(
                <div key={r.mk} style={{display:"flex",alignItems:"center",gap:10,padding:"10px 2px",borderTop:"1px solid #1a1f2e"}}>
                  <span style={{flex:1,minWidth:0,fontSize:15,color:SUBTEXT}}>{r.label}{r.set&&<span style={{marginLeft:8,fontSize:12,fontWeight:700,color:"#ffb84a"}}>CHANGED</span>}</span>
                  <input type="date" value={localISO(r.date)} onChange={e=>{haptic();setPaydayFor(r.mk,e.target.value);}}
                    style={{background:"#0d1117",border:"1px solid #2a3050",borderRadius:8,color:"#e8eaf0",fontSize:15,padding:"8px 10px"}}/>
                  {r.set&&<button onClick={()=>{haptic();setPaydayFor(r.mk,null);}} style={{background:"transparent",border:"1px solid #2a3050",borderRadius:8,color:SUBTEXT,fontSize:13,fontWeight:700,padding:"8px 10px",cursor:"pointer"}}>Usual</button>}
                </div>
              ))}
              <button onClick={close} style={{width:"100%",background:"#4a9eff",border:"none",borderRadius:10,color:"#000",fontSize:14,fontWeight:700,padding:"12px 14px",cursor:"pointer",marginTop:10}}>Done</button>
            </div>
          </div>
        );
      })()}

      {/* Move plan: which bucket each category counts towards */}
      {moveCatsOpen&&(()=>{
        const close=()=>setMoveCatsOpen(false);
        const rowsFor=(list,prefix,bills,bmap)=>{
          const r=list.map((c,ci)=>({key:prefix+c.id,name:c.name,col:catColor(c,ci),n:bills.filter(b=>bmap[b.id]===c.id).length}));
          const un=bills.filter(b=>!bmap[b.id]).length;
          if(un)r.push({key:prefix+"un",name:"Uncategorised",col:"#5a6480",n:un});
          return r;
        };
        const groups=[
          {t:"Shared bills",rows:rowsFor(cats,"s:",sharedBills,billCats)},
          {t:"My bills",rows:rowsFor(glynCats,"p:"+myId+":",glynBills,glynBillCats)},
        ];
        return(
          <div onClick={close} style={{position:"fixed",top:0,left:0,right:0,bottom:0,zIndex:210,background:"rgba(0,0,0,0.6)"}}>
            <div onClick={e=>e.stopPropagation()} style={{position:"absolute",left:0,right:0,bottom:0,background:"#141824",borderTop:"1px solid #2a3050",borderRadius:"16px 16px 0 0",padding:"8px 12px",paddingBottom:"calc(16px + env(safe-area-inset-bottom))",maxHeight:"78vh",overflowY:"auto"}}>
              <SheetGrab onClose={close}/>
              <div style={{fontSize:13.5,color:"#e8eaf0",fontWeight:700,padding:"0 4px 4px"}}>Which bills go where</div>
              <div style={{fontSize:12.5,color:SUBTEXT,padding:"0 4px 12px",lineHeight:1.5}}>Pick a bucket for each category. Anything not set counts as Bills &amp; living.</div>
              {groups.map(g=>g.rows.length>0&&(
                <div key={g.t}>
                  <div style={{fontSize:12,color:SUBTEXT,fontWeight:700,letterSpacing:1,textTransform:"uppercase",padding:"4px 4px 6px"}}>{g.t}</div>
                  {g.rows.map(r=>{
                    const cur=mpBucketOf(r.key);
                    const cb=MOVE_BUCKETS.find(b=>b.k===cur);
                    return (
                      <div key={r.key} style={{background:"#0d1117",border:"1px solid "+r.col+"3d",borderRadius:10,padding:"10px 10px 8px",marginBottom:8}}>
                        <div style={{display:"flex",alignItems:"center",gap:8}}>
                          <span style={{flex:"0 0 auto",width:9,height:9,borderRadius:5,background:r.col}}/>
                          <span style={{flex:1,minWidth:0,fontSize:14,fontWeight:600,color:"#e8eaf0",overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{r.name}</span>
                          <span style={{flex:"0 0 auto",fontSize:12.5,color:SUBTEXT}}>{r.n} bill{r.n===1?"":"s"}</span>
                        </div>
                        <div style={{display:"flex",gap:5,marginTop:8}}>
                          {MOVE_BUCKETS.map(b=>{const on=cur===b.k;return(
                            <button key={b.k} onClick={()=>{haptic();savePlan(p=>({...p,catBucket:{...(p.catBucket||{}),[r.key]:b.k}}));}}
                              style={{flex:1,background:on?b.c+"22":"#141824",border:"1px solid "+(on?b.c:"#2a3050"),borderRadius:6,fontSize:15,padding:"6px 0",cursor:"pointer"}}>{b.e}</button>
                          );})}
                        </div>
                        <div style={{fontSize:12.5,color:cb.c,marginTop:5,fontWeight:600}}>{cb.l}</div>
                      </div>
                    );
                  })}
                </div>
              ))}
              <button onClick={close} style={{width:"100%",background:"transparent",border:"none",color:SUBTEXT,fontSize:13.5,fontWeight:600,padding:"14px 8px 4px",cursor:"pointer"}}>Close</button>
            </div>
          </div>
        );
      })()}

      {/* Move-to-category sheet */}
      {catsOpen&&(()=>{
        const isG=budTab==="glyn";
        const list=isG?glynCats:cats;
        const bmap=isG?glynBillCats:billCats;
        const countIn=id=>(isG?glynBills:sharedBills).filter(b=>bmap[b.id]===id).length;
        return(
          <div onClick={()=>{setCatsOpen(false);setAddingCat(null);setNewCat("");}} style={{position:"fixed",top:0,left:0,right:0,bottom:0,zIndex:210,background:"rgba(0,0,0,0.6)"}}>
            <div onClick={e=>e.stopPropagation()} style={{position:"absolute",left:0,right:0,bottom:0,background:"#141824",borderTop:"1px solid #2a3050",borderRadius:"16px 16px 0 0",padding:"8px 12px",paddingBottom:"calc(16px + env(safe-area-inset-bottom))",maxHeight:"78vh",overflowY:"auto"}}>
              <SheetGrab onClose={()=>{setCatsOpen(false);setAddingCat(null);setNewCat("");}}/>
              <div style={{fontSize:13.5,color:"#e8eaf0",fontWeight:700,padding:"0 4px 10px"}}>Categories · {isG?"my bills":"shared bills"}</div>
              {list.length===0&&<div style={{fontSize:13,color:SUBTEXT,padding:"6px 4px 12px"}}>No categories yet. Bills sit under "Uncategorised" until you add one.</div>}
              {list.map((c,ci)=>{
                const col=catColor(c,ci);
                return (
                <div key={c.id} style={{background:"#0d1117",border:"1px solid "+col+"3d",borderRadius:10,padding:"10px 10px 8px",marginBottom:8}}>
                  <div style={{display:"flex",alignItems:"center",gap:8}}>
                    <span style={{flex:"0 0 auto",width:9,height:9,borderRadius:5,background:col}}/>
                    <input defaultValue={c.name}
                      onBlur={e=>{const v=e.target.value.trim();if(v&&v!==c.name)renCat(c.id,v,isG);}}
                      style={{flex:1,minWidth:0,background:"transparent",border:"none",color:"#e8eaf0",fontSize:14,fontWeight:600,padding:"4px 0"}}/>
                    <span style={{flex:"0 0 auto",fontSize:12.5,color:SUBTEXT}}>{countIn(c.id)} bill{countIn(c.id)===1?"":"s"}</span>
                    <button onClick={()=>{haptic("medium");delCat(c.id,isG);}} style={{flex:"0 0 auto",background:"transparent",border:"none",color:SUBTEXT,fontSize:15,fontWeight:700,padding:"2px 4px",cursor:"pointer"}}>✕</button>
                  </div>
                  <div style={{display:"flex",gap:6,marginTop:8}}>
                    {CAT_COLORS.map(cc=>(
                      <button key={cc} onClick={()=>{haptic();setCatColor(c.id,cc,isG);}}
                        style={{flex:1,height:22,borderRadius:5,background:cc,cursor:"pointer",
                          border:col===cc?"2px solid #e8eaf0":"2px solid transparent"}}/>
                    ))}
                  </div>
                </div>
                );
              })}
              {addingCat?(
                <div style={{display:"flex",gap:6,marginTop:8}}>
                  <input autoFocus placeholder="Category name" value={newCat} onChange={e=>setNewCat(e.target.value)}
                    onKeyDown={e=>e.key==="Enter"&&addCategory(isG)}
                    style={{flex:1,background:"#0d1117",border:"1px solid #00c88c",borderRadius:8,color:"#e8eaf0",fontSize:14,padding:"11px 12px"}}/>
                  <button onClick={()=>addCategory(isG)} style={{background:"#00c88c",border:"none",borderRadius:8,color:"#000",fontWeight:700,fontSize:13.5,padding:"11px 15px",cursor:"pointer"}}>Add</button>
                </div>
              ):(
                <button onClick={()=>{haptic();setAddingCat(isG?"glyn":"shared");}} style={{width:"100%",background:"transparent",border:"1px dashed #2a3a55",borderRadius:9,color:"#8ec5ff",fontSize:13.5,fontWeight:600,padding:"12px",cursor:"pointer",marginTop:8}}>+ New category</button>
              )}
              <div style={{fontSize:12.5,color:SUBTEXT,padding:"12px 4px 0",lineHeight:1.5}}>Deleting a category keeps its bills — they move to Uncategorised. Drag a bill onto a category to move it, or tap the bill's name.</div>
              <button onClick={()=>{setCatsOpen(false);setAddingCat(null);setNewCat("");}} style={{width:"100%",background:"transparent",border:"none",color:SUBTEXT,fontSize:13.5,fontWeight:600,padding:"14px 8px 4px",cursor:"pointer"}}>Close</button>
            </div>
          </div>
        );
      })()}

      {moveBill&&(()=>{
        const isG=moveBill.isGlyn;
        const list=isG?glynCats:cats;
        const curCat=(isG?glynBillCats:billCats)[moveBill.id];
        const bill=(isG?glynBills:sharedBills).find(b=>b.id===moveBill.id);
        return(
          <div onClick={()=>setMoveBill(null)} style={{position:"fixed",top:0,left:0,right:0,bottom:0,zIndex:210,background:"rgba(0,0,0,0.6)"}}>
            <div onClick={e=>e.stopPropagation()} style={{position:"absolute",left:0,right:0,bottom:0,background:"#141824",borderTop:"1px solid #2a3050",borderRadius:"16px 16px 0 0",padding:"8px 12px",paddingBottom:"calc(16px + env(safe-area-inset-bottom))",maxHeight:"72vh",overflowY:"auto"}}>
              <SheetGrab onClose={()=>setMoveBill(null)}/>
              <div style={{fontSize:13.5,color:"#e8eaf0",fontWeight:700,padding:"0 4px 8px"}}>Edit bill</div>
              <input key={moveBill.id} defaultValue={bill?bill.name:""} placeholder="Bill name"
                onBlur={e=>{const v=e.target.value.trim();if(v&&bill&&v!==bill.name)renameBill(moveBill.id,v,isG);}}
                style={{width:"100%",boxSizing:"border-box",background:"#0d1117",border:"1px solid #2a3050",borderRadius:8,color:"#e8eaf0",fontSize:15,fontWeight:600,padding:"12px 14px",marginBottom:12}}/>
              {bill&&(()=>{
                // The bill's total in the month shown and how it's split (the Budget list shows just the name).
                const split=isG?null:bill.splitMode==="pct"&&bill.splitValue!=null?bill.splitValue+"% mine"
                  :bill.splitMode==="fixed"&&bill.splitValue!=null?(isOwner?"Hollie":"Glyn")+" "+fmt(bill.splitValue):"50/50";
                return (
                  <div style={{display:"flex",justifyContent:"space-between",alignItems:"baseline",gap:10,padding:"0 4px 14px"}}>
                    <span style={{fontSize:20,fontWeight:800,color:"#e8eaf0"}}>{fmt(amountOf(bill,selKey))}</span>
                    <span style={{fontSize:13,color:SUBTEXT,textAlign:"right"}}>{selLabel}{isVariable(bill)?" · changes each month":""}{split?" · "+split:""}</span>
                  </div>
                );
              })()}
              {bill&&(()=>{
                const varies=isVariable(bill);
                return (
                  <>
                    <div style={{fontSize:12,color:SUBTEXT,fontWeight:700,letterSpacing:1,textTransform:"uppercase",padding:"0 4px 8px"}}>Amount</div>
                    <div style={{display:"flex",gap:6,marginBottom:8}}>
                      <button onClick={()=>{if(varies)setVariable(moveBill.id,false,isG);}}
                        style={{flex:1,background:!varies?"#15203a":"#1e2535",border:"1px solid "+(!varies?"#4a9eff":"#2a3050"),borderRadius:7,color:!varies?"#4a9eff":SUBTEXT,fontSize:13,fontWeight:700,padding:"9px 2px",cursor:"pointer"}}>Same every month</button>
                      <button onClick={()=>{if(!varies)setVariable(moveBill.id,true,isG);}}
                        style={{flex:1,background:varies?"#15203a":"#1e2535",border:"1px solid "+(varies?"#4a9eff":"#2a3050"),borderRadius:7,color:varies?"#4a9eff":SUBTEXT,fontSize:13,fontWeight:700,padding:"9px 2px",cursor:"pointer"}}>Changes each month</button>
                    </div>
                    <div style={{fontSize:12.5,color:SUBTEXT,padding:"0 4px 14px",lineHeight:1.5}}>
                      {varies
                        ? "Set separately for each month — currently "+fmt(amountOf(bill,selKey))+" in "+selLabel+". Months you haven't filled in stay at £0, so upcoming months aren't guessed from this one."
                        : "One figure for every month. Changing it applies from the month you're viewing onwards — earlier months keep what they were."}
                    </div>
                  </>
                );
              })()}
              {bill&&bankMatch&&(()=>{
                const ref=(isG?"g:":"s:")+bill.id;
                const m=bankMatch.byRef[ref]||{};
                const tk=tickLine(m.status,null);
                const on=m.kind&&m.kind!=="none";
                return (
                  <>
                    <div style={{fontSize:12,color:SUBTEXT,fontWeight:700,letterSpacing:1,textTransform:"uppercase",padding:"0 4px 8px"}}>Monzo payment</div>
                    <div style={{display:"flex",alignItems:"center",gap:10,padding:"0 4px 6px"}}>
                      <div style={{flex:1,minWidth:0}}>
                        <div style={{fontSize:13.5,fontWeight:600,color:SUBTEXT,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>
                          {m.kind==="none"?"Not tracked":on?(m.name||"Linked"):"Not matched yet"}
                        </div>
                        {on&&<div style={{fontSize:12.5,color:SUBTEXT,marginTop:2}}>{m.moved?"Moved from "+m.moved+" · matched automatically":m.auto?"Matched automatically":"You picked this"}{m.accountId?" · "+(BANK_LABEL[(bank.accounts.find(a=>a.account_id===m.accountId)||{}).type]||""):""}</div>}
                        {tk&&<div style={{fontSize:12.5,color:tk.color,marginTop:3,fontWeight:600}}>{tk.text}</div>}
                      </div>
                      <button onClick={()=>{haptic();setLinkQuery("");setLinkPick({ref,name:bill.name,shared:!isG,pence:isVariable(bill)?null:Math.round(amountOf(bill,nowMk)*100)});}} style={miniBtn}>{on?"Change":"Link"}</button>
                    </div>
                    <div style={{fontSize:12.5,color:SUBTEXT,padding:"0 4px 14px",lineHeight:1.5}}>Ticks the bill off on the Budget tab once the payment goes out{isVariable(bill)?", and fills in a blank month's amount from it":""}.{isG&&(m.keys||[]).some(k=>k.endsWith("|flex"))?" Its coming months come from Monzo Flex.":""}</div>
                  </>
                );
              })()}
              {bill&&isOwner&&policyList&&(()=>{
                // The policy linked to this bill (linked from the Policies page).
                const ref=(isG?"g:":"s:")+bill.id;
                const pols=policyList.filter(p=>p.bill_ref===ref);
                if(!pols.length)return null;
                return (
                  <>
                    <div style={{fontSize:12,color:SUBTEXT,fontWeight:700,letterSpacing:1,textTransform:"uppercase",padding:"0 4px 8px"}}>{pols.length>1?"Policies":"Policy"}</div>
                    {pols.map(pol=>(
                      <div key={pol.id} style={{display:"flex",alignItems:"center",gap:10,padding:"0 4px 10px"}}>
                        <div style={{flex:1,minWidth:0}}>
                          <div style={{fontSize:13.5,fontWeight:600,color:"#e8eaf0",overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>🛡️ {policyLabel(pol)}{pol.provider&&pol.name?" · "+pol.provider:""}</div>
                          <div style={{fontSize:12.5,color:SUBTEXT,marginTop:2}}>{[pol.policy_number,pol.end_date?policyEndWord(pol)+" "+policyDay(pol.end_date):null,pol.bill_part?"part of this bill":null].filter(Boolean).join(" · ")}</div>
                        </div>
                        <button onClick={()=>{haptic();setMoveBill(null);setPolicyOpenReq(pol.id);setTab("Policies");window.scrollTo(0,0);}} style={miniBtn}>Open</button>
                      </div>
                    ))}
                  </>
                );
              })()}
              <div style={{fontSize:12,color:SUBTEXT,fontWeight:700,letterSpacing:1,textTransform:"uppercase",padding:"0 4px 8px"}}>How often</div>
              <div style={{display:"flex",gap:6,marginBottom:6}}>
                <button style={{flex:1,background:"#1a3a2a",border:"1px solid #00c88c",borderRadius:7,color:"#00c88c",fontSize:12.5,fontWeight:700,padding:"9px 2px",cursor:"default"}}>Every month ✓</button>
                <button onClick={()=>{convertToScheduled(moveBill.id,isG,"once");setMoveBill(null);}}
                  style={{flex:1,background:"#1e2535",border:"1px solid #2a3050",borderRadius:7,color:SUBTEXT,fontSize:12.5,fontWeight:700,padding:"9px 2px",cursor:"pointer"}}>{selIsNow?"This month":selLabel} only</button>
                <button onClick={()=>{convertToScheduled(moveBill.id,isG,"annual");setMoveBill(null);}}
                  style={{flex:1,background:"#1e2535",border:"1px solid #2a3050",borderRadius:7,color:SUBTEXT,fontSize:12.5,fontWeight:700,padding:"9px 2px",cursor:"pointer"}}>Yearly in {laSel?MONTHS[laSel.m-1]:""}</button>
              </div>
              <div style={{fontSize:12,color:SUBTEXT,padding:"0 4px 14px",lineHeight:1.5}}>This is a fixed bill — it appears in every month, and edits apply everywhere. Switching moves it to {selIsNow?"this month":selLabel} only.</div>
              {!isG&&bill&&(()=>{
                const mode=bill.splitMode||null;
                const them=isOwner?"Hollie":"Glyn";
                const segS=(on)=>({flex:1,background:on?"#15203a":"#1e2535",border:"1px solid "+(on?"#4a9eff":"#2a3050"),borderRadius:7,color:on?"#4a9eff":SUBTEXT,fontSize:13,fontWeight:700,padding:"9px 2px",cursor:"pointer"});
                const sh=billShares(bill);
                return (
                  <>
                    <div style={{fontSize:12,color:SUBTEXT,fontWeight:700,letterSpacing:1,textTransform:"uppercase",padding:"0 4px 8px"}}>Split</div>
                    <div style={{display:"flex",gap:6,marginBottom:mode?8:6}}>
                      <button onClick={()=>hSplit(bill.id,null,null)} style={segS(!mode)}>50/50</button>
                      <button onClick={()=>hSplit(bill.id,"pct",null)} style={segS(mode==="pct")}>% split</button>
                      {Number(bill.total)>=0&&<button onClick={()=>hSplit(bill.id,"fixed",null)} style={segS(mode==="fixed")}>£ fixed</button>}
                    </div>
                    {mode&&(
                      <input key={"sv"+bill.id+mode} type="number" defaultValue={bill.splitValue!=null?String(bill.splitValue):""}
                        onBlur={e=>{const n=parseFloat(e.target.value);hSplit(bill.id,mode,isFinite(n)?n:null);}}
                        placeholder={mode==="pct"?(isOwner?"Your %":"Glyn's %")+" (e.g. 60)":them+" pays £"}
                        style={{width:"100%",boxSizing:"border-box",background:"#0d1117",border:"1px solid #4a9eff",borderRadius:8,color:"#e8eaf0",fontSize:14,fontWeight:600,padding:"11px 12px",marginBottom:8}}/>
                    )}
                    <div style={{fontSize:12.5,color:SUBTEXT,padding:"0 4px 14px",lineHeight:1.5}}>
                      You {fmt(isOwner?sh.glyn:sh.hollie)} · {them} {fmt(isOwner?sh.hollie:sh.glyn)}
                    </div>
                  </>
                );
              })()}
              <div style={{fontSize:12,color:SUBTEXT,fontWeight:700,letterSpacing:1,textTransform:"uppercase",padding:"0 4px 8px"}}>Move to category</div>
              {list.map(c=>(
                <button key={c.id} onClick={()=>{haptic();assignCat(moveBill.id,c.id,isG);setMoveBill(null);}} style={{
                  display:"flex",justifyContent:"space-between",alignItems:"center",width:"100%",textAlign:"left",background:curCat===c.id?"#1a2535":"transparent",
                  border:"none",borderRadius:8,color:curCat===c.id?"#a0c0ff":SUBTEXT,fontSize:15,fontWeight:600,padding:"15px 14px",cursor:"pointer",marginBottom:2
                }}><span>{c.name}</span>{curCat===c.id&&<span style={{color:"#4a9eff"}}>✓</span>}</button>
              ))}
              {list.length===0&&<div style={{fontSize:13,color:SUBTEXT,padding:"8px 14px"}}>No categories yet — add one first.</div>}
              <button onClick={()=>{haptic();assignCat(moveBill.id,null,isG);setMoveBill(null);}} style={{
                display:"flex",justifyContent:"space-between",alignItems:"center",width:"100%",textAlign:"left",background:!curCat?"#1a2535":"transparent",
                border:"none",borderRadius:8,color:SUBTEXT,fontSize:14,fontWeight:600,padding:"15px 14px",cursor:"pointer",marginTop:4
              }}><span>Uncategorised</span>{!curCat&&<span style={{color:SUBTEXT}}>✓</span>}</button>
              <button onClick={()=>{haptic("medium");const id=moveBill.id;setMoveBill(null);isG?delGl(id):delSh(id);}} style={{
                width:"100%",background:"#2a1a1a",border:"1px solid #5a2a2a",borderRadius:10,color:"#ff6b8a",
                fontSize:13.5,fontWeight:600,padding:"12px",cursor:"pointer",marginTop:14
              }}>Delete bill</button>
            </div>
          </div>
        );
      })()}

      {/* ── Bills with no Monzo payment matched yet ── */}
      {linkReview&&(()=>{
        const setLink=(ref,val)=>{haptic();updateBankPrefs(p=>{const nl={...(p.links||{})};if(val)nl[ref]=val;else delete nl[ref];return {links:nl};});};
        return (
          <div onClick={()=>setLinkReview(false)} style={{position:"fixed",top:0,left:0,right:0,bottom:0,zIndex:220,background:"rgba(0,0,0,0.6)"}}>
            <div onClick={e=>e.stopPropagation()} style={{position:"absolute",left:0,right:0,bottom:0,background:"#141824",borderTop:"1px solid #2a3050",borderRadius:"16px 16px 0 0",padding:"8px 12px",paddingBottom:"calc(16px + env(safe-area-inset-bottom))",maxHeight:"80vh",overflowY:"auto"}}>
              <SheetGrab onClose={()=>setLinkReview(false)}/>
              <div style={{fontSize:13.5,color:"#e8eaf0",fontWeight:700,padding:"0 4px 6px"}}>Match bills to Monzo payments</div>
              <div style={{fontSize:12.5,color:SUBTEXT,padding:"0 4px 10px",lineHeight:1.5}}>Vaulted matched the rest itself. Pick the payment for each of these, or choose Don't track for one that isn't paid from Monzo (or isn't a payment, like headroom).</div>
              {unlinkedBills.map(x=>(
                <div key={x.ref} style={{display:"flex",alignItems:"center",gap:8,padding:"10px 4px",borderTop:"1px solid #1a1f2e"}}>
                  <div style={{flex:1,minWidth:0}}>
                    <div style={{fontSize:14,color:"#e8eaf0",fontWeight:600,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{x.b.name}</div>
                    <div style={{fontSize:12.5,color:SUBTEXT,marginTop:2}}>{x.shared?"Shared":"Mine"} · {isVariable(x.b)?"varies":fmt(amountOf(x.b,nowMk))}</div>
                  </div>
                  <button onClick={()=>setLink(x.ref,{k:"none"})} style={{...miniBtn,background:"transparent",color:SUBTEXT,border:"1px solid #1e2535"}}>Don't track</button>
                  <button onClick={()=>{haptic();setLinkQuery("");setLinkPick({ref:x.ref,name:x.b.name,shared:x.shared,pence:isVariable(x.b)?null:Math.round(amountOf(x.b,nowMk)*100)});}} style={miniBtn}>Pick</button>
                </div>
              ))}
              {unlinkedBills.length===0&&<div style={{fontSize:13.5,color:"#00c88c",padding:"14px 4px",textAlign:"center",fontWeight:600}}>✓ Every bill is matched or set aside</div>}
              {potUnmatched.length>0&&(
                <div data-pot-unmatched="1" style={{marginTop:6}}>
                  <div style={{fontSize:12,color:SUBTEXT,fontWeight:700,letterSpacing:1,textTransform:"uppercase",padding:"10px 4px 6px",borderTop:"1px solid #1a1f2e"}}>Paid by card from a pot</div>
                  {potUnmatched.map((s,i)=>(
                    <div key={i} style={{display:"flex",alignItems:"center",gap:8,padding:"8px 4px"}}>
                      <span style={{flex:1,fontSize:13.5,color:"#e8eaf0",fontWeight:600}}>{fmt(pounds(s.amount))}</span>
                      <span style={{fontSize:12.5,color:SUBTEXT}}>{s.pot} pot · ~{s.at.toLocaleDateString("en-GB",{day:"numeric",month:"short"})}</span>
                    </div>
                  ))}
                  <div style={{fontSize:12.5,color:SUBTEXT,padding:"2px 4px 0",lineHeight:1.5}}>Monzo doesn't say who these were paid to, so Vaulted matches them to the pot's bills by amount. If a price has changed, change that bill's amount to match.</div>
                </div>
              )}
              <div style={{fontSize:12.5,color:SUBTEXT,padding:"10px 4px 0",lineHeight:1.5}}>To change a bill later, tap its name on the Budget tab.</div>
              <button onClick={()=>setLinkReview(false)} style={{width:"100%",background:"transparent",border:"none",color:SUBTEXT,fontSize:13.5,fontWeight:600,padding:"14px 8px 4px",cursor:"pointer"}}>Close</button>
            </div>
          </div>
        );
      })()}

      {/* ── Which Monzo payment pays a bill ── */}
      {linkPick&&bankMatch&&(()=>{
        const links=(bankPrefs&&bankPrefs.links)||{};
        const cur=bankMatch.byRef[linkPick.ref]||{};
        const bw=matchWords(linkPick.name);
        const pIds=bank.accounts.filter(a=>a.type==="uk_retail").map(a=>a.account_id);
        const jIds=bank.accounts.filter(a=>a.type==="uk_retail_joint").map(a=>a.account_id);
        const home=linkPick.shared&&jIds.length?jIds:pIds;
        const q=linkQuery.trim().toLowerCase();
        const accLabel=id=>BANK_LABEL[(bank.accounts.find(a=>a.account_id===id)||{}).type]||"";
        const nth=d=>d+(d%10===1&&d!==11?"st":d%10===2&&d!==12?"nd":d%10===3&&d!==13?"rd":"th");
        const day=d=>d.toLocaleDateString("en-GB",{day:"numeric",month:"short"});
        const list=[...bankMatch.groups.values()].map(g=>{
          const nh=nameHits(bw,g);
          const off=linkPick.pence?Math.abs(g.latest-linkPick.pence)/linkPick.pence:1;
          return {g,label:g.pot?"Into "+g.name+" pot":g.name,rank:nh.strong*4+nh.weak*2+(home.includes(g.accountId)?1:0)+(off<0.02?3:off<0.25?1:0)};
        }).filter(x=>!q||x.label.toLowerCase().includes(q))
          .sort((a,b)=>b.rank-a.rank||b.g.last-a.g.last).slice(0,40);
        const close=()=>{setLinkPick(null);setLinkQuery("");};
        const pick=(val)=>{
          haptic();
          const ref=linkPick.ref;
          updateBankPrefs(p=>{const nl={...(p.links||{})};if(val)nl[ref]=val;else delete nl[ref];return {links:nl};});
          close();
        };
        const opt={display:"flex",alignItems:"center",gap:10,width:"100%",textAlign:"left",background:"transparent",border:"none",borderTop:"1px solid #1a1f2e",padding:"11px 6px",cursor:"pointer",color:"#e8eaf0"};
        return (
          <div onClick={close} style={{position:"fixed",top:0,left:0,right:0,bottom:0,zIndex:230,background:"rgba(0,0,0,0.6)"}}>
            <div onClick={e=>e.stopPropagation()} style={{position:"absolute",left:0,right:0,bottom:0,background:"#141824",borderTop:"1px solid #2a3050",borderRadius:"16px 16px 0 0",padding:"8px 12px",paddingBottom:"calc(16px + env(safe-area-inset-bottom))",maxHeight:"85vh",overflowY:"auto"}}>
              <SheetGrab onClose={close}/>
              <div style={{fontSize:13.5,color:"#e8eaf0",fontWeight:700,padding:"0 4px 8px"}}>Which payment is {linkPick.name}?</div>
              <input value={linkQuery} onChange={e=>setLinkQuery(e.target.value)} placeholder="Search payees and pots"
                style={{width:"100%",boxSizing:"border-box",background:"#0d1117",border:"1px solid #2a3050",borderRadius:8,color:"#e8eaf0",fontSize:14,padding:"10px 12px",marginBottom:6}}/>
              {list.map(x=>{
                const on=cur.kind==="tx"&&cur.keys.includes(x.g.key);
                return (
                  <button key={x.g.key} onClick={()=>pick({k:x.g.key,n:x.label})} style={{...opt,background:on?"#15203a":"transparent"}}>
                    <div style={{flex:1,minWidth:0}}>
                      <div style={{fontSize:14,fontWeight:600,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{x.label}</div>
                      <div style={{fontSize:12.5,color:SUBTEXT,marginTop:2}}>{accLabel(x.g.accountId)} · {fmt(pounds(x.g.latest))}{x.g.months>=2?" · usually the "+nth(x.g.day):""} · last {day(x.g.last)}</div>
                    </div>
                    {on&&<span style={{color:"#4a9eff",fontWeight:700}}>✓</span>}
                  </button>
                );
              })}
              {list.length===0&&<div style={{fontSize:13,color:SUBTEXT,padding:"12px 6px"}}>Nothing paid by that name in the last few months.</div>}
              {!linkPick.shared&&!q&&(
                <button onClick={()=>pick({k:"od"})} style={{...opt,background:cur.kind==="od"?"#15203a":"transparent"}}>
                  <div style={{flex:1}}>
                    <div style={{fontSize:14,fontWeight:600}}>How far overdrawn</div>
                    <div style={{fontSize:12.5,color:SUBTEXT,marginTop:2}}>For an overdraft: how far overdrawn your account is, until your wage clears it</div>
                  </div>
                  {cur.kind==="od"&&<span style={{color:"#4a9eff",fontWeight:700}}>✓</span>}
                </button>
              )}
              <div style={{display:"flex",gap:8,marginTop:12}}>
                {links[linkPick.ref]&&<button onClick={()=>pick(null)} style={{flex:1,background:"#1a2535",border:"1px solid #2a5a8a",borderRadius:9,color:"#8ec5ff",fontSize:13.5,fontWeight:700,padding:"11px 6px",cursor:"pointer"}}>Match automatically</button>}
                <button onClick={()=>pick({k:"none"})} style={{flex:1,background:"#1e2535",border:"1px solid #2a3050",borderRadius:9,color:SUBTEXT,fontSize:13.5,fontWeight:700,padding:"11px 6px",cursor:"pointer"}}>Don't track this bill</button>
              </div>
              <button onClick={close} style={{width:"100%",background:"transparent",border:"none",color:SUBTEXT,fontSize:13.5,fontWeight:600,padding:"14px 8px 4px",cursor:"pointer"}}>Cancel</button>
            </div>
          </div>
        );
      })()}

      {schedOpen&&(()=>{
        const themName=isOwner?"Hollie":"Glyn";
        const sheet={position:"absolute",left:0,right:0,bottom:0,background:"#141824",borderTop:"1px solid #2a3050",borderRadius:"16px 16px 0 0",padding:"8px 14px",paddingBottom:"calc(16px + env(safe-area-inset-bottom))",maxHeight:"90vh",overflowY:"auto"};
        const grab=<SheetGrab onClose={()=>setSchedOpen(false)}/>;
        const mine=scheduledBills.filter(b=>b.scope==="shared"||b.owner===myId);
        const isPast=(b)=>b.freq==="once"&&!schedActive(b)&&(((b.year||0)<schedNowYear)||((b.year||0)===schedNowYear&&Math.max(0,...(Array.isArray(b.months)?b.months:[0]))<schedNowMonth));
        const tag=(b)=>b.scope==="income"?"Income":b.scope==="shared"?"Shared":"Personal";
        if(schedForm){
          const f=schedForm;
          const setF=(patch)=>setSchedForm(p=>({...p,...patch}));
          const editing=!!f.id;
          const negAmt=(parseFloat(f.total)||0)<0;
          const valid=(f.name||"").trim().length>0 && (f.freq==="month" || (f.months.length>0 && (f.freq!=="once"||!!f.year)));
          const seg=(active)=>({flex:1,background:active?"#1a3a5a":"transparent",border:active?"1px solid #2a5a8a":"1px solid #2a3050",borderRadius:8,color:active?"#8ec5ff":SUBTEXT,fontSize:13.5,fontWeight:700,padding:"11px",cursor:"pointer"});
          return (
            <div onClick={()=>setSchedOpen(false)} style={{position:"fixed",top:0,left:0,right:0,bottom:0,zIndex:210,background:"rgba(0,0,0,0.6)"}}>
              <div onClick={e=>e.stopPropagation()} style={sheet}>
                {grab}
                <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:12}}>
                  <button onClick={()=>setSchedForm(null)} style={{background:"transparent",border:"none",color:"#8ec5ff",fontSize:13.5,fontWeight:700,cursor:"pointer",padding:0}}>‹ Back</button>
                  <div style={{fontSize:14,color:"#e8eaf0",fontWeight:800,flex:1,textAlign:"center",marginRight:40}}>{editing?"Edit scheduled bill":"New scheduled bill"}</div>
                </div>

                <div style={{...hdr,marginBottom:6}}>Name</div>
                <input value={f.name} onChange={e=>setF({name:e.target.value})} placeholder="e.g. Car tax"
                  style={{width:"100%",boxSizing:"border-box",background:"#0d1117",border:"1px solid #2a3050",borderRadius:8,color:"#e8eaf0",fontSize:15,fontWeight:600,padding:"12px 14px",marginBottom:14}}/>

                <div style={{...hdr,marginBottom:6}}>Amount (£)</div>
                <input value={f.total} onChange={e=>setF({total:e.target.value.replace(/[^0-9.\-]/g,"").replace(/(?!^)-/g,"")})} inputMode="decimal" placeholder="0.00"
                  style={{width:"100%",boxSizing:"border-box",background:"#0d1117",border:"1px solid #2a3050",borderRadius:8,color:"#e8eaf0",fontSize:15,fontWeight:600,padding:"12px 14px",marginBottom:14}}/>

                <div style={{...hdr,marginBottom:6}}>Type</div>
                <div style={{display:"flex",gap:8,marginBottom:f.scope==="shared"?10:14}}>
                  <button onClick={()=>setF({scope:"shared"})} style={seg(f.scope==="shared")}>Shared bill</button>
                  <button onClick={()=>setF({scope:"personal"})} style={seg(f.scope==="personal")}>My bill</button>
                  <button onClick={()=>setF({scope:"income",splitMode:null,splitValue:"",freq:f.freq==="month"?"once":f.freq,months:f.months.length?f.months:[laSel?laSel.m:schedNowMonth],year:f.year||(laSel?laSel.yr:schedNowYear)})} style={seg(f.scope==="income")}>Income</button>
                </div>
                {f.scope==="income"&&(
                  <div style={{fontSize:12.5,color:"#4ad07a",marginBottom:14,lineHeight:1.5}}>
                    Income adds to what's left over in the months it lands, instead of counting as a bill.
                  </div>
                )}
                {f.scope==="shared"&&(
                  <>
                    <div style={{...hdr,marginBottom:6}}>Split</div>
                    <div style={{display:"flex",gap:8,marginBottom:f.splitMode?8:14}}>
                      <button onClick={()=>setF({splitMode:null,splitValue:""})} style={seg(!f.splitMode)}>50/50</button>
                      <button onClick={()=>setF({splitMode:"pct",splitValue:""})} style={seg(f.splitMode==="pct")}>% split</button>
                      {!negAmt&&<button onClick={()=>setF({splitMode:"fixed",splitValue:""})} style={seg(f.splitMode==="fixed")}>£ fixed</button>}
                    </div>
                    {f.splitMode&&(
                      <input value={f.splitValue||""} onChange={e=>setF({splitValue:e.target.value.replace(/[^0-9.]/g,"")})} inputMode="decimal"
                        placeholder={f.splitMode==="pct"?"Your % (e.g. 60)":themName+" pays £"}
                        style={{width:"100%",boxSizing:"border-box",background:"#0d1117",border:"1px solid #2a3050",borderRadius:8,color:"#e8eaf0",fontSize:15,fontWeight:600,padding:"12px 14px",marginBottom:14}}/>
                    )}
                  </>
                )}

                <div style={{...hdr,marginBottom:6}}>When</div>
                <div style={{display:"flex",gap:8,marginBottom:12}}>
                  {f.scope!=="income"&&<button onClick={()=>setF({freq:"month"})} style={seg(f.freq==="month")}>Every month</button>}
                  <button onClick={()=>setF({freq:"annual"})} style={seg(f.freq==="annual")}>Every year</button>
                  <button onClick={()=>setF({freq:"once",months:f.months.slice(0,1)})} style={seg(f.freq==="once")}>One-off</button>
                </div>

                {f.freq==="month"&&<div style={{fontSize:12.5,color:SUBTEXT,marginBottom:14}}>Due every month — it'll move into your standing bills list.</div>}
                {f.freq!=="month"&&<div style={{fontSize:12.5,color:SUBTEXT,marginBottom:8}}>{f.freq==="once"?"Pick the month it's due":"Pick the month(s) it's due each year"}</div>}
                {f.freq!=="month"&&<div style={{display:"flex",flexWrap:"wrap",gap:8,marginBottom:14}}>
                  {MONTHS.map((mn,i)=>{const m=i+1;const on=f.months.includes(m);return (
                    <button key={m} onClick={()=>{ if(f.freq==="once")setF({months:[m]}); else setF({months:on?f.months.filter(x=>x!==m):[...f.months,m]}); }}
                      style={{width:"calc(25% - 6px)",background:on?"#1a3a5a":"#0d1117",border:"1px solid "+(on?"#2a5a8a":"#2a3050"),borderRadius:8,color:on?"#8ec5ff":SUBTEXT,fontSize:13.5,fontWeight:700,padding:"10px 0",cursor:"pointer"}}>{mn}</button>
                  );})}
                </div>}

                {f.freq==="once"&&(<>
                  <div style={{...hdr,marginBottom:6}}>Year</div>
                  <input value={f.year||""} onChange={e=>setF({year:parseInt(e.target.value.replace(/[^0-9]/g,""))||""})} inputMode="numeric" placeholder={String(schedNowYear)}
                    style={{width:"100%",boxSizing:"border-box",background:"#0d1117",border:"1px solid #2a3050",borderRadius:8,color:"#e8eaf0",fontSize:15,fontWeight:600,padding:"12px 14px",marginBottom:16}}/>
                </>)}

                <button onClick={saveSchedBill} disabled={!valid}
                  style={{width:"100%",background:valid?"#1a3a5a":"#161b28",border:"1px solid "+(valid?"#2a5a8a":"#222a3d"),borderRadius:10,color:valid?"#8ec5ff":SUBTEXT,fontSize:15,fontWeight:700,padding:"15px",cursor:valid?"pointer":"default",marginTop:f.freq==="once"?0:2,marginBottom:editing?8:6}}>
                  {editing?"Save changes":"Add scheduled bill"}
                </button>
                {editing&&<button onClick={()=>delSchedBill(f.id)} style={{width:"100%",background:"#2a1a1a",border:"1px solid #5a2a2a",borderRadius:10,color:"#ff6b8a",fontSize:13.5,fontWeight:600,padding:"12px",cursor:"pointer",marginBottom:6}}>Remove</button>}
                <button onClick={()=>setSchedForm(null)} style={{width:"100%",background:"transparent",border:"none",color:SUBTEXT,fontSize:13.5,fontWeight:600,padding:"8px",cursor:"pointer"}}>Cancel</button>
              </div>
            </div>
          );
        }
        const row=(b)=>(
          <div key={b.id} onClick={()=>{haptic();setSchedForm({id:b.id,name:b.name,total:b.total!=null?String(b.total):"",splitMode:b.split_mode||null,splitValue:b.split_value!=null?String(b.split_value):"",scope:b.scope,freq:b.freq,months:Array.isArray(b.months)?b.months:[],year:b.year||schedNowYear});}}
            style={{...card,marginBottom:8,display:"flex",alignItems:"center",gap:10,cursor:"pointer"}}>
            <div style={{flex:1,minWidth:0}}>
              <div style={{fontSize:14,fontWeight:600,color:"#e8eaf0",overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{b.name} <span style={{fontSize:12,color:SUBTEXT,fontWeight:700}}>· {tag(b)}</span></div>
              <div style={{fontSize:12.5,color:SUBTEXT,marginTop:2}}>{schedWhenLabel(b)}</div>
            </div>
            <div style={{fontSize:14,fontWeight:700,color:SUBTEXT,whiteSpace:"nowrap"}}>{fmt(b.total)}</div>
            <span style={{color:SUBTEXT,fontSize:14}}>›</span>
          </div>
        );
        const active=mine.filter(b=>schedActive(b));
        const past=mine.filter(b=>isPast(b));
        const upcoming=mine.filter(b=>!schedActive(b)&&!isPast(b));
        return (
          <div onClick={()=>setSchedOpen(false)} style={{position:"fixed",top:0,left:0,right:0,bottom:0,zIndex:210,background:"rgba(0,0,0,0.6)"}}>
            <div onClick={e=>e.stopPropagation()} style={sheet}>
              {grab}
              <div style={{fontSize:14,color:"#e8eaf0",fontWeight:800,marginBottom:4}}>Scheduled bills</div>
              <div style={{fontSize:12.5,color:SUBTEXT,marginBottom:12}}>Bills that appear in Budget only during the month(s) they're due.</div>
              <button onClick={()=>setSchedForm({id:null,name:"",total:"",splitMode:null,splitValue:"",scope:budTab==="glyn"?"personal":"shared",freq:"annual",months:[],year:schedNowYear})}
                style={{width:"100%",background:"#1a3a5a",border:"1px solid #2a5a8a",borderRadius:10,color:"#8ec5ff",fontSize:15,fontWeight:700,padding:"13px",cursor:"pointer",marginBottom:14}}>
                ＋ Add scheduled bill
              </button>
              {mine.length===0&&<div style={{...card,fontSize:13.5,color:SUBTEXT,textAlign:"center",padding:"18px 12px"}}>None yet. Add one above — e.g. car tax every June, or a one-off for this month.</div>}
              {active.length>0&&<><div style={{...hdr,color:"#8ec5ff",marginBottom:6}}>📅 Due this month</div>{active.map(row)}</>}
              {upcoming.length>0&&<><div style={{...hdr,marginTop:6,marginBottom:6}}>Upcoming</div>{upcoming.map(row)}</>}
              {past.length>0&&<><div style={{...hdr,marginTop:6,marginBottom:6}}>Past one-offs</div>{past.map(row)}</>}
              <button onClick={()=>setSchedOpen(false)} style={{width:"100%",background:"transparent",border:"none",color:SUBTEXT,fontSize:13.5,fontWeight:600,padding:"12px 8px 4px",cursor:"pointer"}}>Close</button>
            </div>
          </div>
        );
      })()}

      {giftOpen&&(()=>{
        const editing=!!giftForm.id;
        const set=(patch)=>setGiftForm(f=>({...f,...patch}));
        const valid=giftForm.name.trim().length>0;
        return (
          <div onClick={()=>setGiftOpen(false)} style={{position:"fixed",top:0,left:0,right:0,bottom:0,zIndex:210,background:"rgba(0,0,0,0.6)"}}>
            <div onClick={e=>e.stopPropagation()} style={{position:"absolute",left:0,right:0,bottom:0,background:"#141824",borderTop:"1px solid #2a3050",borderRadius:"16px 16px 0 0",padding:"8px 14px",paddingBottom:"calc(16px + env(safe-area-inset-bottom))",maxHeight:"90vh",overflowY:"auto"}}>
              <SheetGrab onClose={()=>setGiftOpen(false)}/>
              <div style={{fontSize:14,color:"#e8eaf0",fontWeight:800,marginBottom:12}}>{editing?"Edit person":"Add person"}</div>

              <div style={{...hdr,marginBottom:6}}>Name</div>
              <input value={giftForm.name} onChange={e=>set({name:e.target.value})} placeholder="e.g. Mum"
                style={{width:"100%",boxSizing:"border-box",background:"#0d1117",border:"1px solid #2a3050",borderRadius:8,color:"#e8eaf0",fontSize:15,fontWeight:600,padding:"12px 14px",marginBottom:14}}/>

              <div style={{...hdr,marginBottom:6}}>Date of birth</div>
              <input type="date" value={giftForm.dob} onChange={e=>set({dob:e.target.value})}
                style={{width:"100%",boxSizing:"border-box",background:"#0d1117",border:"1px solid #2a3050",borderRadius:8,color:"#e8eaf0",fontSize:15,padding:"12px 14px",marginBottom:14}}/>

              {[["birthday","🎂","Birthday","bWhat","bCost","e.g. Lego set"],["christmas","🎄","Christmas","cWhat","cCost","e.g. Football kit"]].map(([w,e,title,wk,ck,ph])=>{
                const last=giftOf(gifts.find(x=>x.id===giftForm.id),giftYear-1,w);
                const box={boxSizing:"border-box",background:"#0d1117",border:"1px solid #2a3050",borderRadius:8,color:"#e8eaf0",fontSize:15,padding:"12px 14px",fontFamily:"inherit"};
                return (
                  <div key={w} style={{background:"#111520",border:"1px solid #1e2535",borderRadius:10,padding:"12px",marginBottom:12}}>
                    <div style={{...hdr,fontSize:12.5,marginBottom:8}}>{e} {title} {giftYear}</div>
                    <div style={{display:"flex",gap:8}}>
                      <input value={giftForm[wk]} onChange={ev=>set({[wk]:ev.target.value})} placeholder={ph} style={{...box,flex:1,minWidth:0}}/>
                      <input value={giftForm[ck]} onChange={ev=>set({[ck]:ev.target.value.replace(/[^0-9.]/g,"")})} inputMode="decimal" placeholder="£0.00" style={{...box,width:96,textAlign:"right",fontWeight:600}}/>
                    </div>
                    <div style={{display:"flex",justifyContent:"space-between",fontSize:12.5,color:SUBTEXT,marginTop:6,padding:"0 2px"}}><span>What you bought</span><span>How much</span></div>
                    {last&&<div style={{fontSize:13,color:SUBTEXT,marginTop:8}}>Last year: <b style={{color:"#e8eaf0",fontWeight:600}}>{(last.what||"—")+(last.cost?" · "+fmt(last.cost):"")}</b></div>}
                  </div>
                );
              })}

              <button onClick={saveGift} disabled={!valid}
                style={{width:"100%",background:valid?"#1a3a5a":"#161b28",border:"1px solid "+(valid?"#2a5a8a":"#222a3d"),borderRadius:10,color:valid?"#8ec5ff":SUBTEXT,fontSize:15,fontWeight:700,padding:"15px",cursor:valid?"pointer":"default",marginBottom:editing?8:6}}>
                {editing?"Save changes":"Add person"}
              </button>
              {editing&&<button onClick={()=>delGift(giftForm.id)} style={{width:"100%",background:"#2a1a1a",border:"1px solid #5a2a2a",borderRadius:10,color:"#ff6b8a",fontSize:13.5,fontWeight:600,padding:"12px",cursor:"pointer",marginBottom:6}}>Remove person</button>}
              <button onClick={()=>setGiftOpen(false)} style={{width:"100%",background:"transparent",border:"none",color:SUBTEXT,fontSize:13.5,fontWeight:600,padding:"8px",cursor:"pointer"}}>Cancel</button>
            </div>
          </div>
        );
      })()}

      {settleOpen&&(()=>{
        const themName=isOwner?"Hollie":"Glyn";
        const isCharge=settleForm.kind==="charge";
        const set=(patch)=>setSettleForm(f=>({...f,...patch}));
        const valid=parseFloat(settleForm.amount)>0;
        const seg=(active)=>({flex:1,background:active?"#1a3a5a":"transparent",border:active?"1px solid #2a5a8a":"1px solid #2a3050",borderRadius:8,color:active?"#8ec5ff":SUBTEXT,fontSize:13.5,fontWeight:700,padding:"11px",cursor:"pointer"});
        return (
          <div onClick={()=>setSettleOpen(false)} style={{position:"fixed",top:0,left:0,right:0,bottom:0,zIndex:210,background:"rgba(0,0,0,0.6)"}}>
            <div onClick={e=>e.stopPropagation()} style={{position:"absolute",left:0,right:0,bottom:0,background:"#141824",borderTop:"1px solid #2a3050",borderRadius:"16px 16px 0 0",padding:"8px 14px",paddingBottom:"calc(16px + env(safe-area-inset-bottom))",maxHeight:"88vh",overflowY:"auto"}}>
              <SheetGrab onClose={()=>setSettleOpen(false)}/>
              <div style={{fontSize:14,color:"#e8eaf0",fontWeight:800,marginBottom:12}}>Add entry</div>

              <div style={{display:"flex",gap:8,marginBottom:14}}>
                <button onClick={()=>set({kind:"charge"})} style={seg(isCharge)}>Covered a cost</button>
                <button onClick={()=>set({kind:"repayment"})} style={seg(!isCharge)}>Repayment</button>
              </div>

              <div style={{...hdr,marginBottom:6}}>{isCharge?"Who paid?":"Who paid who back?"}</div>
              <div style={{display:"flex",gap:8,marginBottom:14}}>
                <button onClick={()=>set({mine:true})} style={seg(settleForm.mine)}>{isCharge?"I covered it":`I paid ${themName}`}</button>
                <button onClick={()=>set({mine:false})} style={seg(!settleForm.mine)}>{isCharge?`${themName} covered it`:`${themName} paid me`}</button>
              </div>

              <div style={{...hdr,marginBottom:6}}>{isCharge?(settleForm.mine?`${themName}'s share`:"My share"):"Amount"}</div>
              <div style={{display:"flex",gap:8,marginBottom:isCharge?6:14}}>
                <input value={settleForm.amount} onChange={e=>set({amount:e.target.value.replace(/[^0-9.]/g,"")})} inputMode="decimal" placeholder="0.00"
                  style={{flex:1,boxSizing:"border-box",background:"#0d1117",border:"1px solid #2a3050",borderRadius:8,color:"#e8eaf0",fontSize:17,fontWeight:700,padding:"12px 14px"}}/>
                <button onClick={()=>{const v=parseFloat(settleForm.amount);if(!isNaN(v))set({amount:(Math.round(v*50)/100).toString()});}}
                  style={{background:"#1a2535",border:"1px solid #2a3050",borderRadius:8,color:"#8ec5ff",fontSize:15,fontWeight:700,padding:"0 18px",cursor:"pointer"}}>½</button>
              </div>
              {isCharge&&<div style={{fontSize:12.5,color:SUBTEXT,marginBottom:14}}>Enter the other person’s share. Tap ½ to halve a total.</div>}

              {isCharge&&(<>
                <div style={{...hdr,marginBottom:6}}>What for? (optional)</div>
                <input value={settleForm.note} onChange={e=>set({note:e.target.value})} placeholder="e.g. Council tax"
                  style={{width:"100%",boxSizing:"border-box",background:"#0d1117",border:"1px solid #2a3050",borderRadius:8,color:"#e8eaf0",fontSize:15,padding:"12px 14px",marginBottom:14}}/>
              </>)}

              <div style={{...hdr,marginBottom:6}}>Date</div>
              <input type="date" value={settleForm.date} onChange={e=>set({date:e.target.value})}
                style={{width:"100%",boxSizing:"border-box",background:"#0d1117",border:"1px solid #2a3050",borderRadius:8,color:"#e8eaf0",fontSize:15,padding:"12px 14px",marginBottom:16}}/>

              <button onClick={addSettlement} disabled={!valid}
                style={{width:"100%",background:valid?"#1a3a5a":"#161b28",border:"1px solid "+(valid?"#2a5a8a":"#222a3d"),borderRadius:10,color:valid?"#8ec5ff":SUBTEXT,fontSize:15,fontWeight:700,padding:"15px",cursor:valid?"pointer":"default",marginBottom:6}}>
                Save
              </button>
              <button onClick={()=>setSettleOpen(false)} style={{width:"100%",background:"transparent",border:"none",color:SUBTEXT,fontSize:13.5,fontWeight:600,padding:"8px",cursor:"pointer"}}>Cancel</button>
            </div>
          </div>
        );
      })()}

    </div>
    </ErrorBoundary>
  );
}
