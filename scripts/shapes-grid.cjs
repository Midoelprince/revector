// Shape recognition grid. Not part of the app.
// node scripts/shapes-grid.cjs src/js/vectorize.js [sizes, default 220,500] [name filter regex]
// A size is the picture's side in pixels; 900@60 draws the shapes 60 px big (frame) inside a 900 px picture.
// Lists every shape that did not come out with the expected straight lines (l) and curves (c).
const fs = require("fs"), vm = require("vm");
globalThis.ImageData = class { constructor(d, w, h) { this.data = d; this.width = w; this.height = h; } };
vm.runInThisContext(fs.readFileSync(process.argv[2], "utf8"));
const R = globalThis.Revector;
const sizes = (process.argv[3] || "500,220").split(",").map((s) => { const [side, frame] = s.split("@").map(Number); return { side, frame: frame || side }; });
const inside = (P, x, y) => { let c = false; for (let i = 0, j = P.length - 1; i < P.length; j = i++) { const [xi, yi] = P[i], [xj, yj] = P[j]; if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) c = !c; } return c; };
const render = (S, F, test) => { const d = new Uint8ClampedArray(S * S * 4).fill(255), o = (S - F) >> 1; for (let y = 0; y < F; y++) for (let x = 0; x < F; x++) { let cov = 0; for (let sy = 0; sy < 3; sy++) for (let sx = 0; sx < 3; sx++) if (test((x + (sx + 0.5) / 3 + 0.3) / F - 0.5, (y + (sy + 0.5) / 3 + 0.2) / F - 0.5)) cov++; const t = cov / 9, p = ((y + o) * S + x + o) * 4; d[p] = 255 - t * 226 | 0; d[p + 1] = 255 - t * 202 | 0; d[p + 2] = 255 - t * 168 | 0; d[p + 3] = 255; } return { data: d, width: S, height: S }; };
const star = (n, R0, ratio, rot) => { const p = []; for (let i = 0; i < 2 * n; i++) { const a = rot + i * Math.PI / n, rr = i % 2 ? R0 * ratio : R0; p.push([Math.cos(a) * rr, Math.sin(a) * rr]); } return p; };
const reg = (n, r, rot) => { const p = []; for (let i = 0; i < n; i++) { const a = rot + i * 2 * Math.PI / n; p.push([Math.cos(a) * r, Math.sin(a) * r]); } return p; };
const rr = (w, h, r, rot) => (u, v) => { const cu = Math.cos(rot) * u + Math.sin(rot) * v, cv = -Math.sin(rot) * u + Math.cos(rot) * v; const qx = Math.abs(cu) - w + r, qy = Math.abs(cv) - h + r; return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r < 0; };
const ell = (a, b, rot) => (u, v) => { const cu = Math.cos(rot) * u + Math.sin(rot) * v, cv = -Math.sin(rot) * u + Math.cos(rot) * v; return (cu / a) ** 2 + (cv / b) ** 2 < 1; };
const rots = process.env.ROTS ? process.env.ROTS.split(",").map(Number) : [0, 0.13, 0.41, 0.77, 1.18, 2.35];
const cases = [];
for (let k = 3; k <= 15; k++) for (const ratio of [0.4, 0.55, 0.7]) if (ratio < Math.cos(Math.PI / k) - 0.1) for (const rot of rots) cases.push([`star${k} r${ratio} rot${rot}`, ((P) => (u, v) => inside(P, u, v))(star(k, 0.42, ratio, rot)), [2*k+"l 0c"]]);
const polyKind = (k) => k === 3 ? "triangle" : k === 4 ? "quadrilateral" : "polygon-" + k;
for (let k = 3; k <= 12; k++) for (const rot of rots) cases.push([`reg${k} rot${rot}`, ((P) => (u, v) => inside(P, u, v))(reg(k, 0.38, rot)), [k+"l 0c"]]);
for (const rot of rots) {
  cases.push([`square rot${rot}`, rr(0.3, 0.3, 0, rot), ["4l 0c"]]);
  cases.push([`rect rot${rot}`, rr(0.38, 0.2, 0, rot), ["4l 0c"]]);
  cases.push([`rrect rot${rot}`, rr(0.38, 0.22, 0.07, rot), ["4l 4c"]]);
  cases.push([`ellipse rot${rot}`, ell(0.4, 0.22, rot), ["0l 4c"]]);
}
cases.push(["circle", ell(0.38, 0.38, 0), ["0l 4c"]]);
// must keep curves ("curves": anything with at least one curve): squashed circles, also small in a big picture, flowers, blob, heart
for (const q of [1.04, 1.055]) for (const r of [0.38, 0.033]) cases.push([`squashed circle q${q} r${r}`, ell(r * q, r, 0.37), ["curves"]]);
for (const k of [11, 13, 15]) cases.push([`flower${k}`, (u, v) => Math.hypot(u, v) < 0.35 * (1 + 0.15 * Math.cos(k * Math.atan2(v, u))), ["curves"]]);
cases.push(["blob", (u, v) => { const a = Math.atan2(v, u); return Math.hypot(u, v) < 0.3 * (1 + 0.2 * Math.sin(2 * a) + 0.12 * Math.cos(3 * a + 1)); }, ["curves"]]);
cases.push(["heart", (u, v) => { const x = u / 0.3, y = -v / 0.3; return (x * x + y * y - 1) ** 3 - x * x * y * y * y < 0; }, ["curves"]]);
const want = process.argv[4] ? new RegExp(process.argv[4]) : null;
for (const { side: S, frame } of sizes) {
  let ok = 0, tot = 0; const miss = [];
  for (const [name, test, kinds] of cases) {
    if (want && !want.test(name)) continue;
    // under 100 px the petals of these two are 3 px bumps, which no tracer can tell from star points
    if (frame < 100 && /^flower1[35]/.test(name)) continue;
    const res = R.trace(render(S, frame, test), { colors: 2 });
    const lum = (c) => parseInt(c.slice(1, 3), 16) + parseInt(c.slice(3, 5), 16) + parseInt(c.slice(5, 7), 16); const L = res.layers.slice().sort((a, b) => lum(a.color) - lum(b.color))[0];
    let got = "none"; if (L && L.shapes[0]) { const sg = L.shapes[0].contours[0].segs, nl = sg.filter((g) => g.l).length; got = nl + "l " + (sg.length - nl) + "c"; }
    tot++; if (kinds.includes(got) || (kinds[0] === "curves" && !/ 0c$/.test(got) && got !== "none")) ok++; else miss.push(`${name}=${got}`);
  }
  console.log(`size ${frame === S ? S : S + "@" + frame}: ${ok}/${tot}`); console.log("  miss: " + miss.join(", ")); const by = {}; miss.forEach((m) => { const g = m.split(" ")[0]; by[g] = (by[g] || 0) + 1; }); console.log("  by group: " + JSON.stringify(by));
}
