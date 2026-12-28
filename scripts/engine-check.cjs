// Engine robustness check. Not part of the app.
// node scripts/engine-check.cjs src/js/vectorize.js
// Traces odd pictures (1 px, empty, noise, checkerboards, long strips) with six option sets. Nothing may
// throw, no export may hold NaN, and tracing again with the colours the first trace found, as the editor
// does after every setting change, must give the same drawing. The picture's own corners must stay sharp at
// every corner setting.
const fs = require("fs"), vm = require("vm");
vm.runInThisContext(fs.readFileSync(process.argv[2] || "src/js/vectorize.js", "utf8"));
const R = globalThis.Revector;
let seed = 7;
const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
const paints = {
  clear: () => [0, 0, 0, 0], flat: () => [200, 30, 40, 255], noise: () => [rnd() * 255, rnd() * 255, rnd() * 255, 255],
  alpha: () => [200, 10, 10, rnd() * 255], bits: () => rnd() < 0.5 ? [0, 0, 0, 255] : [255, 255, 255, 255],
  check: (x, y) => (x + y) & 1 ? [0, 0, 0, 255] : [255, 255, 255, 255],
  tiles: (x, y) => ((x >> 3) + (y >> 3)) & 1 ? [0, 90, 200, 255] : [255, 240, 0, 255]
};
const picture = (width, height, paint) => {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data.set(paint(x, y), (y * width + x) * 4);
  return { data, width, height };
};
const options = [{}, { layering: "stacked" }, { colors: 2 }, { iconLogoMode: true }, { detail: 4, corners: 4 }, { detail: 0, corners: 0, layering: "stacked", transparent: [0] }];
let runs = 0, bad = 0;
for (const [w, h] of [[1, 1], [2, 1], [1, 9], [2, 2], [3, 3], [5, 40], [64, 64], [810, 20], [4, 900], [830, 60]]) for (const name in paints) for (const o of options) {
  runs++;
  try {
    const session = R.createSession(picture(w, h, paints[name])), first = session.trace(o), svg = R.toSVG(first, {});
    if (/NaN|Infinity|undefined/.test(svg + R.toPDF(first, {}) + R.toEPS(first, {}) + R.toDXF(first, {}))) throw new Error("bad number in an export");
    const again = session.trace(Object.assign({}, o, { centers: first.clusters.map((c) => c.rgb) }));
    if (R.toSVG(again, {}) !== svg) throw new Error("tracing again with the same colours changed the drawing");
    // undo after a change of the number of colours
    session.trace(Object.assign({}, o, { colors: 5 }));
    const undone = session.trace(Object.assign({}, o, { centers: first.clusters.map((c) => c.rgb) }));
    if (R.toSVG(undone, {}) !== svg) throw new Error("undoing a colour change does not give the first drawing back");
    // colours of the caller's own choice are taken as given
    if (session.trace(Object.assign({}, o, { centers: [[0, 0, 0], [250, 250, 250]] })).clusters.length !== 2) throw new Error("given colours were not used");
  } catch (e) { bad++; console.log(`${w}x${h} ${name} ${JSON.stringify(o)}: ${e.message}`); }
}
for (const size of [200, 1000]) for (const layering of ["cutouts", "stacked"]) for (let corners = 0; corners < 5; corners++) {
  runs++;
  const r = R.trace(picture(size, size, (x, y) => x + 0.6 * y < size / 2 ? [230, 60, 60, 255] : [250, 250, 250, 255]), { corners, layering });
  const paths = r.layers.map((L) => R.shapeToPath(L.shapes[0])).join("");
  const lost = [[0, 0], [size, 0], [size, size], [0, size]].filter(([x, y]) => !paths.includes(`L${x} ${y}`));
  if (lost.length) { bad++; console.log(`${size}px ${layering} corners ${corners}: lost the picture corner ${lost.join(" and ")}`); }
}
// a black drawing saved as JPEG: its black drifts by a few levels, but it is one colour
{
  runs++;
  const drift = (x, y) => Math.round(7 + 3 * Math.sin(x / 23) * Math.cos(y / 31));
  const r = R.trace(picture(400, 400, (x, y) => (x - 200) ** 2 + (y - 200) ** 2 < 150 ** 2 ? [drift(x, y), drift(x, y), drift(x, y) + 2, 255] : [255, 255, 255, 255]), {});
  if (r.clusters.length !== 2) { bad++; console.log("uneven black: " + r.clusters.map((c) => c.color).join(" ") + ", expected 2 colours"); }
}
// near-black paints that differ on purpose stay apart
{
  runs++;
  const r = R.trace(picture(400, 400, (x, y) => y < 100 ? [255, 255, 255, 255] : x < 200 ? [0, 0, 0, 255] : [24, 24, 24, 255]), {});
  if (r.clusters.length !== 3) { bad++; console.log("black next to #181818: " + r.clusters.map((c) => c.color).join(" ") + ", expected 3 colours"); }
}
console.log(`${bad ? "FAIL" : "PASS"}: ${runs - bad}/${runs}`);
process.exitCode = bad ? 1 : 0;
