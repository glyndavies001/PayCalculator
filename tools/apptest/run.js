// node run.js <port> <shot name>: opens the app signed in and reports what's on screen and any errors.
// Playwright from the sandbox's tools (or one installed alongside); the system Chrome when there is one.
const { chromium } = (() => { try { return require("/opt/npm-tools/node_modules/playwright"); } catch (e) { return require("playwright"); } })();
const CHROME = require("fs").existsSync("/usr/bin/google-chrome") ? "/usr/bin/google-chrome" : undefined;
(async () => {
  const [port, name] = process.argv.slice(2);
  const browser = await chromium.launch({ executablePath: CHROME, args: ["--no-sandbox"] });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
  const errs = [];
  page.on("pageerror", e => errs.push("pageerror: " + String(e.message).slice(0, 160)));
  page.on("console", m => { if (m.type() === "error") errs.push("console: " + m.text().slice(0, 160)); });
  const seen = [];
  await page.goto("http://localhost:" + port + "/");
  for (let i = 0; i < 16; i++) {
    await page.waitForTimeout(500);
    const t = await page.evaluate(() => (document.body.innerText || "").replace(/\s+/g, " ").slice(0, 70));
    if (seen[seen.length - 1] !== t) seen.push(t);
  }
  console.log("screens in order:\n  " + seen.join("\n  "));
  const react310 = errs.filter(e => /#310|more hooks/i.test(e)).length;
  console.log("errors: " + errs.length + " (React #310: " + react310 + ")");
  [...new Set(errs)].slice(0, 8).forEach(e => console.log("  " + e));
  await page.screenshot({ path: name + ".png" });
  await browser.close();
})();
