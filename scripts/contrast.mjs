// Checks WCAG contrast of the site's colour tokens in the light and the dark theme. Runs after every build.
// Reads the light-dark() pairs from src/css/site.css and exits with code 1 if a pair is below its minimum.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const css = fs.readFileSync(path.join(root, "src", "css", "site.css"), "utf8");

const tokens = {};
for (const m of css.matchAll(/--([\w-]+):\s*light-dark\((#[0-9a-f]{3,6}),\s*(#[0-9a-f]{3,6})\)/gi)) tokens[m[1]] = [m[2], m[3]];
const ed = {}; // the editor is always dark
for (const m of css.matchAll(/--(ed-[\w-]+):\s*(#[0-9a-f]{3,6})/gi)) ed[m[1]] = m[2];

function lum(hex) {
  let h = hex.slice(1); if (h.length === 3) h = [...h].map((c) => c + c).join("");
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function ratio(a, b) { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); }

// [foreground, background, minimum]: 4.5 for text, 3 for control borders
const pairs = [
  ["text", "bg-page", 4.5], ["text", "surface", 4.5], ["text", "surface-sunken", 4.5],
  ["text-muted", "bg-page", 4.5], ["text-muted", "surface", 4.5], ["text-muted", "surface-sunken", 4.5],
  ["accent", "bg-page", 4.5], ["accent", "surface", 4.5], ["accent", "accent-tint", 4.5],
  ["spark", "bg-page", 4.5], ["spark", "surface", 4.5], ["on-action", "action", 4.5], ["on-action", "action-hover", 4.5], ["on-accent", "accent", 4.5],
  ["on-inverse", "inverse", 4.5], ["on-inverse", "inverse-hover", 4.5],
  ["control-border", "surface", 3], ["control-border", "bg-page", 3]
];
const edPairs = [
  ["ed-text", "ed-panel", 4.5], ["ed-muted", "ed-panel", 4.5], ["ed-link", "ed-panel", 4.5],
  ["ed-on-accent", "ed-accent", 4.5], ["ed-on-accent", "ed-accent-hover", 4.5]
];

const fails = [];
let checked = 0;
for (const [fg, bg, min] of pairs) {
  if (!tokens[fg] || !tokens[bg]) { fails.push(`missing token --${tokens[fg] ? bg : fg}`); continue; }
  ["light", "dark"].forEach((theme, i) => {
    const r = ratio(tokens[fg][i], tokens[bg][i]); checked++;
    if (r < min) fails.push(`${theme}: --${fg} on --${bg} is ${r.toFixed(2)}:1, needs ${min}:1`);
  });
}
for (const [fg, bg, min] of edPairs) {
  if (!ed[fg] || !ed[bg]) { fails.push(`missing token --${ed[fg] ? bg : fg}`); continue; }
  const r = ratio(ed[fg], ed[bg]); checked++;
  if (r < min) fails.push(`editor: --${fg} on --${bg} is ${r.toFixed(2)}:1, needs ${min}:1`);
}

// The desktop popups (src/js/desktop.js) sit on theme colours; a fixed text colour there breaks one theme.
const desktopJs = fs.readFileSync(path.join(root, "src", "js", "desktop.js"), "utf8");
for (const m of desktopJs.matchAll(/[{;]color:#[0-9a-f]{3,6}\b/gi)) fails.push(`src/js/desktop.js: fixed text colour "${m[0].slice(1)}"; use a theme token such as var(--on-inverse)`);

if (fails.length) { console.error("Contrast check failed:\n  " + fails.join("\n  ")); process.exit(1); }
console.log(`Contrast check passed: ${checked} colour pairs.`);
