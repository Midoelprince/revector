// Automated engine benchmark. Not part of the app.
// Runs every engine test in a headless Edge or Chrome and compares the numbers with
// scripts/bench-baseline.json. Exits with code 1 when a metric gets worse than the tolerance.
//   npm run build && npm run bench            compare with the baseline
//   npm run bench -- --update                 write the current numbers as the new baseline
// Set REVECTOR_BROWSER to the browser's path if it is not found by itself.
// Suites: big and small (engine-bench.js), degraded and tiny (bench-page.js),
// shapes (shapes-test.js at 900 and 220 px) and sign (sign-test.js).
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const dist = path.join(root, "dist");
const baselineFile = path.join(root, "scripts", "bench-baseline.json");
const resultFile = path.join(root, "bench-results.json");
const update = process.argv.includes("--update");
// relative change allowed before a metric counts as worse; tiny absolute changes are ignored
const TOL = { default: 0.02, nodes: 0.05 };
const ABS = 0.005;
const PAGE_SCRIPTS = ["bench-examples.js", "engine-bench.js", "shapes-test.js", "sign-test.js", "bench-page.js"];

if (!fs.existsSync(path.join(dist, "index.html"))) { console.error("dist/ is missing. Run npm run build first."); process.exit(2); }

function findBrowser() {
  const env = process.env.REVECTOR_BROWSER;
  if (env) return env;
  const pf = process.env["ProgramFiles"] || "C:/Program Files", pf86 = process.env["ProgramFiles(x86)"] || "C:/Program Files (x86)";
  const list = [
    path.join(pf86, "Microsoft/Edge/Application/msedge.exe"), path.join(pf, "Microsoft/Edge/Application/msedge.exe"),
    path.join(pf, "Google/Chrome/Application/chrome.exe"), path.join(pf86, "Google/Chrome/Application/chrome.exe"),
    "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/microsoft-edge",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"
  ];
  const hit = list.find((p) => fs.existsSync(p));
  if (!hit) { console.error("No Edge or Chrome found. Set REVECTOR_BROWSER to its path."); process.exit(2); }
  return hit;
}

// static server: dist/ plus the test scripts under /__bench/
const mime = { ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2", ".json": "application/json" };
const server = http.createServer((req, res) => {
  const p = decodeURIComponent(new URL(req.url, "http://x").pathname);
  let file;
  if (p.startsWith("/__bench/")) { const name = p.slice(9); file = PAGE_SCRIPTS.includes(name) ? path.join(root, "scripts", name) : null; }
  else { file = path.join(dist, p === "/" ? "index.html" : p.slice(1)); if (!file.startsWith(dist)) file = null; }
  if (!file || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { "Content-Type": mime[path.extname(file)] || "application/octet-stream" });
  fs.createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const site = `http://127.0.0.1:${server.address().port}/`;

const profile = fs.mkdtempSync(path.join(os.tmpdir(), "revector-bench-"));
const browser = spawn(findBrowser(), ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--hide-scrollbars", "--force-device-scale-factor=1", "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
let exitCode = 0;
try {
  // the browser writes its debugging port to DevToolsActivePort (on Windows the first process may exit early)
  const portFile = path.join(profile, "DevToolsActivePort");
  for (let i = 0; i < 150 && !fs.existsSync(portFile); i++) await new Promise((r) => setTimeout(r, 200));
  if (!fs.existsSync(portFile)) throw new Error("Browser did not start in 30 s");
  const port = parseInt(fs.readFileSync(portFile, "utf8"), 10);
  const target = await (await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(site)}`, { method: "PUT" })).json();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let nextId = 1; const waiting = new Map();
  ws.onmessage = (m) => { const msg = JSON.parse(m.data); if (msg.id && waiting.has(msg.id)) { waiting.get(msg.id)(msg); waiting.delete(msg.id); } };
  const send = (method, params) => new Promise((r) => { const id = nextId++; waiting.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
  const evaluate = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text);
    return r.result.result.value;
  };
  for (let i = 0; i < 100 && !(await evaluate("!!(window.Revector && window.RevectorExamples)")); i++) await new Promise((r) => setTimeout(r, 200));
  await evaluate(`(async () => { for (const s of ${JSON.stringify(PAGE_SCRIPTS)}) await import('/__bench/' + s); })()`);

  const run = async (label, expr) => { const t0 = Date.now(); const v = await evaluate(expr); console.log(`  ${label.padEnd(9)} ${((Date.now() - t0) / 1000).toFixed(1)} s`); return v; };
  console.log("Running engine suites…");
  const big = await run("big", "__bench({ scale: 7, K: 2 })");
  const small = await run("small", "__bench({ scale: 3, K: 4 })");
  const degraded = await run("degraded", "__degraded(Revector)");
  const tiny = await run("tiny", "__tiny(Revector)");
  const text = await run("text", "__text(Revector)");
  const shapes = await run("shapes", "({ large: __shapeTest(Revector, 900), small: __shapeTest(Revector, 220) })");
  const sign = await run("sign", "__signSuite(Revector)");

  // shapes: count wrong segment mixes, and straight lines in free-form shapes (should be curves)
  let wrong = 0, freeLines = 0; const wrongList = [];
  for (const [size, set] of Object.entries(shapes)) for (const [name, txt] of Object.entries(set)) {
    const m = /^(\d+)l (\d+)c \(want (.+)\)$/.exec(txt);
    if (!m) { wrong++; wrongList.push(`${name}@${size}: ${txt}`); continue; }
    const [nl, nc, want] = [+m[1], +m[2], m[3]];
    if (want === "free") { freeLines += nl; continue; }
    const ok = want.includes("c") ? `${nl}l ${nc}c` === want : `${nl}l` === want && nc === 0;
    if (!ok) { wrong++; wrongList.push(`${name}@${size}: ${txt}`); }
  }
  const strip = (t) => Object.fromEntries(Object.entries(t).filter(([k]) => k !== "ms"));
  const suites = {
    big: strip(big.total), small: strip(small.total), degraded: degraded.total, tiny: tiny.total, text: text.total,
    shapes: { wrong, freeLines },
    sign: { wobble: sign.wobble, bias: sign.bias, err: sign.err, bad: sign.bad, nodes: sign.nodes }
  };
  const result = { date: new Date().toISOString().slice(0, 10), suites, rows: { big: big.rows, small: small.rows, degraded: degraded.rows, tiny: tiny.rows, text: text.rows }, shapesWrong: wrongList };
  fs.writeFileSync(resultFile, JSON.stringify(result, null, 2) + "\n");

  if (update || !fs.existsSync(baselineFile)) {
    fs.writeFileSync(baselineFile, JSON.stringify({ date: result.date, suites }, null, 2) + "\n");
    console.log(`Baseline written: ${path.relative(root, baselineFile)}`);
  } else {
    const base = JSON.parse(fs.readFileSync(baselineFile, "utf8")).suites;
    const lines = [], worse = [];
    for (const [suite, metrics] of Object.entries(suites)) for (const [k, v] of Object.entries(metrics)) {
      const b = base[suite]?.[k];
      if (b == null) { lines.push([suite, k, "-", v, "new"]); continue; }
      const tol = TOL[k] ?? TOL.default, d = v - b, rel = b ? d / Math.abs(b) : d;
      const verdict = d > ABS && rel > tol ? "WORSE" : d < -ABS && -rel > tol ? "better" : "";
      if (verdict === "WORSE") worse.push(`${suite}.${k}`);
      lines.push([suite, k, b, v, verdict + (b ? ` ${rel >= 0 ? "+" : ""}${(rel * 100).toFixed(1)}%` : "")]);
    }
    console.log("\nsuite     metric      baseline     now          change");
    for (const [s, k, b, v, c] of lines) console.log(`${s.padEnd(9)} ${k.padEnd(11)} ${String(b).padEnd(12)} ${String(v).padEnd(12)} ${c}`);
    if (wrongList.length) console.log("\nShapes traced wrong:\n  " + wrongList.join("\n  "));
    if (worse.length) { console.log(`\nFAIL: worse than the baseline in ${worse.join(", ")}.`); exitCode = 1; }
    else console.log("\nPASS: no metric is worse than the baseline.");
  }
  console.log(`Full results: ${path.relative(root, resultFile)}`);
  ws.close();
} catch (e) {
  console.error("Benchmark failed:", e.message); exitCode = 2;
} finally {
  browser.kill(); server.close();
  setTimeout(() => { try { fs.rmSync(profile, { recursive: true, force: true }); } catch {} process.exit(exitCode); }, 500);
}
