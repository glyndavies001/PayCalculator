# Vaulted (PayCalculator): notes for Claude

Glyn's household money app (a PWA) on his phone and his partner Hollie's. Glyn works from his Android phone, often by
voice ("Defaulted" means Vaulted, "Holly" means Hollie). Feature notes are in the claude.ai Project "PWA"
(docs `claude/vaulted-*.md`): read the one for the area you're changing.

## How Glyn wants to work
- Keep replies short and simple.
- Check the plan with him before writing any code, and batch changes so Vaulted isn't redeployed constantly.
- Suggest a connector whenever one would really help.

## Every update
- Bump `APP_VERSION` and add a `WHATS_NEW` entry (`owner: true` / `partner: true` for one phone only).
- Mobile first. No grey text: captions use `SUBTEXT` (#a8e0ff).
- localStorage keys use the `vaulted_*` prefix (`SK`); never rename one.
- Code lives in `src/App.js` for now. Glyn agreed (19 Dec 2026) to split it into files: see the Project doc
  `claude/vaulted-cleanup-plan.md` (release 2). Forecasts assume no overtime.

## Before pushing to main (Vercel puts it live on both phones straight away)
1. `CI=true npx react-scripts build`. The build fails on a misplaced React hook (`react-hooks/rules-of-hooks`). In
   App, every hook goes **above** the early returns (session check, login, two-step, loading screen): v1.46.0
   broke that and crashed both phones (React error #310).
2. Open the whole app signed in, with a fake database: `tools/apptest/make.sh`, serve `/tmp/apptest/build`, then
   `node tools/apptest/run.js <port> open` (screens in order and any errors) and `node tools/apptest/test2.js <port>`.
3. After Vercel shows the deployment READY, check `app_errors` for crashes from the new version (`select * from
   app_errors order by at desc limit 20`). Glyn can also just ask "any errors?".

## Never
- Secrets (the payslip password, API keys, cron keys) live only in server-side config tables (`inbox_config`,
  `cal_config`, …). Never in code, the repo, docs or memory.
- Don't commit `build/`, `node_modules/` or `package-lock.json`.
- Don't put made-up rows in live tables. Avoid DELETE and DROP through the Supabase tool: its approval prompt closes
  itself on Glyn's phone.
- Don't decrypt Vercel environment values.

## Where things are
- Supabase project `yfbarahnwcrwewtpithb`. Edge functions in `supabase/functions` (deployed with verify_jwt off;
  each checks the caller itself), migrations in `supabase/migrations`.
- Vercel project `prj_RMmaS6ythArQbSi7uLvGztgAGLEi`, live at pay-calculator-iota.vercel.app; serverless function
  `api/claude.js` (every Claude call goes through it).
- Timesheets (v1.49.0): the inbox function keeps JLI's timesheet emails in `timesheet_emails`; Glyn's phone has Claude
  read each one and adds the days. There's no timesheet secret or queue any more.
- Roles: `profiles.role` is `owner` (Glyn, with two-step) or `partner` (Hollie).
