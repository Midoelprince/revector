// Extra engine suites for the automated benchmark (scripts/bench.mjs). Not part of the app.
// Runs in the page next to engine-bench.js, shapes-test.js and sign-test.js.
//   degraded : the examples blurred 0.8 px and saved as JPEG (quality 0.6), like a phone photo or a web copy
//   tiny     : a star and a circle-with-square icon at 32, 48 and 64 px
// Metrics (lower is better): err and bad as in engine-bench.js, edge = mean distance in source pixels
// between the traced boundaries and the true ones (both directions), nodes = curve segments.
(function () {
  // edge pixels: where the colour changes clearly to the right or below
  function edges(d, W, H) {
    const e = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = y * W + x, p = i * 4;
      const diff = (q) => Math.abs(d[p] - d[q]) + Math.abs(d[p + 1] - d[q + 1]) + Math.abs(d[p + 2] - d[q + 2]) > 90;
      if ((x + 1 < W && diff(p + 4)) || (y + 1 < H && diff(p + W * 4))) e[i] = 1;
    }
    return e;
  }
  // two-pass chamfer distance transform (1 / 1.4) to the nearest edge pixel
  function distance(e, W, H) {
    const D = new Float32Array(W * H).fill(1e9);
    for (let i = 0; i < D.length; i++) if (e[i]) D[i] = 0;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = y * W + x; let v = D[i];
      if (x > 0) v = Math.min(v, D[i - 1] + 1);
      if (y > 0) { v = Math.min(v, D[i - W] + 1); if (x > 0) v = Math.min(v, D[i - W - 1] + 1.4); if (x + 1 < W) v = Math.min(v, D[i - W + 1] + 1.4); }
      D[i] = v;
    }
    for (let y = H - 1; y >= 0; y--) for (let x = W - 1; x >= 0; x--) {
      const i = y * W + x; let v = D[i];
      if (x + 1 < W) v = Math.min(v, D[i + 1] + 1);
      if (y + 1 < H) { v = Math.min(v, D[i + W] + 1); if (x + 1 < W) v = Math.min(v, D[i + W + 1] + 1.4); if (x > 0) v = Math.min(v, D[i + W - 1] + 1.4); }
      D[i] = v;
    }
    return D;
  }
  function meanDist(from, D) { let s = 0, n = 0; for (let i = 0; i < from.length; i++) if (from[i]) { s += Math.min(D[i], 50); n++; } return n ? s / n : 0; }

  // trace `src` (a canvas), draw the SVG at W x H and compare with `truth` (a canvas of W x H)
  async function score(R, src, truth, K, opts) {
    const img = src.getContext("2d").getImageData(0, 0, src.width, src.height);
    const res = R.trace(img, Object.assign({ colors: 0, detail: 2, corners: 2, layering: "cutouts" }, opts));
    const W = truth.width, H = truth.height;
    const svg = R.toSVG(res, { width: src.width, height: src.height, hidden: new Set(), colors: res.layers.map((l) => l.color), transparent: new Set() });
    const im = new Image(); im.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg); await im.decode();
    const out = document.createElement("canvas"); out.width = W; out.height = H;
    out.getContext("2d").drawImage(im, 0, 0, W, H);
    const a = truth.getContext("2d").getImageData(0, 0, W, H).data, b = out.getContext("2d").getImageData(0, 0, W, H).data;
    let err = 0, bad = 0;
    for (let i = 0; i < a.length; i += 4) {
      const d = Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
      err += d; if (d > 90) bad++;
    }
    const ea = edges(a, W, H), eb = edges(b, W, H);
    const edge = (meanDist(eb, distance(ea, W, H)) + meanDist(ea, distance(eb, W, H))) / 2 / K;
    const px = W * H;
    return { err: +(err / px).toFixed(3), bad: +(bad / px * 1e4).toFixed(1), edge: +edge.toFixed(3), nodes: res.stats.nodes, colors: res.stats.colors };
  }

  function total(rows) {
    const t = { err: 0, bad: 0, edge: 0, nodes: 0 };
    rows.forEach((r) => { t.err += r.err; t.bad += r.bad; t.edge += r.edge; t.nodes += r.nodes; });
    return { err: +t.err.toFixed(2), bad: +t.bad.toFixed(1), edge: +(t.edge / rows.length).toFixed(3), nodes: t.nodes };
  }

  function canvas(w, h) { const c = document.createElement("canvas"); c.width = w; c.height = h; return c; }

  window.__degraded = async function (R, opts) {
    opts = Object.assign({ scale: 5, K: 2, blur: 0.8, quality: 0.6 }, opts || {});
    const EX = window.RevectorBenchExamples || window.RevectorExamples, rows = [];
    for (const ex of EX.list) {
      const clean = EX.render(ex, opts.scale);
      const blurred = canvas(clean.width, clean.height), bc = blurred.getContext("2d");
      bc.fillStyle = "#fff"; bc.fillRect(0, 0, clean.width, clean.height);
      bc.filter = `blur(${opts.blur}px)`; bc.drawImage(clean, 0, 0);
      const jpg = new Image(); jpg.src = blurred.toDataURL("image/jpeg", opts.quality); await jpg.decode();
      const src = canvas(clean.width, clean.height); src.getContext("2d").drawImage(jpg, 0, 0);
      const truth = canvas(clean.width * opts.K, clean.height * opts.K), tc = truth.getContext("2d");
      tc.scale(opts.scale * opts.K, opts.scale * opts.K); ex.draw(tc, ex.w, ex.h);
      rows.push(Object.assign({ name: ex.name }, await score(R, src, truth, opts.K, opts.trace)));
    }
    return { total: total(rows), rows };
  };

  // small lettering: the strokes are thinner than a pixel
  const TEXTS = [["Baghdad Kitchen 1987", "22px Georgia"], ["Fresh food every day, open until midnight", "13px Arial"], ["مطعم بغداد للمشويات", "20px Arial"], ["Est. 1987 & Sons", "italic 16px Georgia"], ["www.example.com", "11px Arial"]];
  window.__text = async function (R, opts) {
    const K = 8, H = 40, rows = [], jobs = [["#7a1020", "#ffffff"], ["#f4ead5", "#1d3557"]].flatMap(([ink, paper]) => TEXTS.map(([text, font]) => [ink, paper, text, font, 280]));
    // from 800 px on, pictures take another path
    jobs.push(["#7a1020", "#ffffff", TEXTS[1][0], TEXTS[1][1], 900]);
    for (const [ink, paper, text, font, W] of jobs) {
      const draw = (k) => { const c = canvas(W * k, H * k), x = c.getContext("2d", { alpha: false }); x.scale(k, k); x.fillStyle = paper; x.fillRect(0, 0, W, H); x.fillStyle = ink; x.textAlign = "center"; x.textBaseline = "middle"; x.font = font; x.fillText(text, W / 2, H / 2); return c; };
      // drawn large and averaged down: the browser's own small text is hinted and would not match the truth
      const truth = draw(K), src = canvas(W, H), sc = src.getContext("2d"), a = truth.getContext("2d").getImageData(0, 0, W * K, H * K).data, small = sc.createImageData(W, H);
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) for (let c = 0; c < 4; c++) { let s = 0; for (let v = 0; v < K; v++) for (let u = 0; u < K; u++) s += a[((y * K + v) * W * K + x * K + u) * 4 + c]; small.data[(y * W + x) * 4 + c] = Math.round(s / K / K); }
      sc.putImageData(small, 0, 0);
      rows.push(Object.assign({ name: font + " " + ink + " " + W + " px" }, await score(R, src, truth, K, opts)));
    }
    return { total: total(rows), rows };
  };

  const ICONS = {
    star(c, S) {
      c.fillStyle = "#fff"; c.fillRect(0, 0, S, S); c.fillStyle = "#1d3557"; c.beginPath();
      for (let i = 0; i < 10; i++) { const a = -Math.PI / 2 + i * Math.PI / 5, r = i % 2 ? S * 0.18 : S * 0.44; c.lineTo(S / 2 + Math.cos(a) * r, S / 2 + Math.sin(a) * r); }
      c.fill();
    },
    badge(c, S) {
      c.fillStyle = "#fff"; c.fillRect(0, 0, S, S); c.fillStyle = "#1d3557"; c.beginPath(); c.arc(S / 2, S / 2, S * 0.38, 0, 2 * Math.PI); c.fill();
      c.fillStyle = "#e63946"; c.fillRect(S * 0.3, S * 0.3, S * 0.4, S * 0.4);
    }
  };

  window.__tiny = async function (R, opts) {
    opts = Object.assign({ sizes: [32, 48, 64], out: 512 }, opts || {});
    const rows = [];
    for (const [name, draw] of Object.entries(ICONS)) for (const S of opts.sizes) {
      const K = Math.round(opts.out / S);
      const src = canvas(S, S); draw(src.getContext("2d"), S);
      const truth = canvas(S * K, S * K); draw(truth.getContext("2d"), S * K);
      rows.push(Object.assign({ name: name + "@" + S }, await score(R, src, truth, K)));
    }
    return { total: total(rows), rows };
  };
})();
