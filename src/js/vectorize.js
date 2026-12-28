/*
 * Revector tracing engine.
 *
 * Pipeline (all at the picture's own resolution):
 *  1. Edge-preserving smoothing (symmetric nearest neighbour) to calm noise without blurring edges.
 *  2. Color clustering into a palette (automatic count or a fixed one), or reuse of a given palette.
 *  3. De-haloing: anti-aliased transition pixels between two colors are handed to whichever of the
 *     two neighbouring colors they are closest to, so no thin fringe colors remain along edges.
 *  4. Palette cells: clusters can be merged into one cell (their masks become one before tracing)
 *     and cells can be transparent (cut out).
 *  5. Speck removal (tiny regions join the neighbour they share most border with).
 *  6. Tracing, in one of two layerings:
 *     - "cutouts": a planar boundary graph. Every border between two regions is traced and fitted
 *       ONCE and shared by both regions (one walks it forwards, the other backwards), so shapes meet
 *       exactly with no gaps or overlaps. Each region is one compound path (outline + holes).
 *     - "stacked": larger colors lie underneath and extend under the smaller ones.
 *  7. Curve fitting: corners (including very sharp tips) are found on the pixel outline and kept
 *     exactly; the runs between corners are fitted through edge midpoints (which removes stair
 *     steps) with least-squares cubic Bezier curves and straight lines.
 * Works in a page or in a worker.
 */
(function (global) {
  "use strict";

  const TRANSPARENT = 255, OUTSIDE = 254;

  // ---------------- color helpers ----------------
  function dist2(a, b) {
    const dr = a[0] - b[0], dg = a[1] - b[1], db = a[2] - b[2];
    return dr * dr * 0.3 + dg * dg * 0.59 + db * db * 0.11;
  }
  // Colour clustering (palette, merging, assigning pixels) can run in OKLab, where equal distances look
  // equally different. RGB treats dark colours as too alike: it merged a dark brown into a dark green
  // and two pale creams into one. On grainy photos OKLab split one colour into two, so quant() turns
  // it on only for pictures without measurable noise. Scaled so black to white matches dist2 x 2.
  let clusterOk = false;
  // flat-paint colours (FLAT_D2) are kept only on clean pictures that are also sharp: on JPEG or blurred ones
  // the many near-identical bins are noise, not paint
  let flatOk = false;
  const LIN = new Float64Array(256);
  for (let i = 0; i < 256; i++) { const c = i / 255; LIN[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); }
  function lin(v) { v = v < 0 ? 0 : v > 255 ? 255 : v; const i = v | 0; return i >= 255 ? LIN[255] : LIN[i] + (LIN[i + 1] - LIN[i]) * (v - i); }
  // Added to the light before the cube root, like the glare of a real screen. Without it OKLab puts black and
  // RGB 3,3,3 as far apart as two clear greys, so the JPEG noise inside a black shape became colours of its own.
  const GLARE = 0.006;
  function oklab(c) {
    const r = lin(c[0]) + GLARE, g = lin(c[1]) + GLARE, b = lin(c[2]) + GLARE;
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    return [0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s, 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s];
  }
  const OK_SCALE = 2 * 255 * 255;
  // measureBlur noise under which a picture counts as clean (artwork, renders, JPEGs: 0; grainy photos: 0.25 and up)
  const OK_NOISE = 0.1;
  function distC(a, b) {
    if (!clusterOk) return dist2(a, b);
    const A = oklab(a), B = oklab(b), dl = A[0] - B[0], da = A[1] - B[1], db = A[2] - B[2];
    return (dl * dl + da * da + db * db) * OK_SCALE;
  }
  function nearest(c, centers) {
    let best = 0, bd = Infinity;
    for (let j = 0; j < centers.length; j++) {
      const d = distC(c, centers[j]);
      if (d < bd) { bd = d; best = j; }
    }
    return best;
  }
  // the picture as one 32-bit word per pixel, to compare whole colours at once
  function pixelWords(d) { return d.byteOffset % 4 ? new Uint32Array(d.slice().buffer) : new Uint32Array(d.buffer, d.byteOffset, d.length >> 2); }
  function hex(c) { return "#" + c.map((v) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, "0")).join(""); }

  // ---------------- 0. hard binarization (thresholding) before tracing ----------------
  // Eliminates anti-aliased gray/transition pixels on the canvas buffer before contour extraction.
  // Detects dominant background color and either performs strict Black & White / two-tone hard
  // binarization (Otsu dynamic threshold) or snaps transition edge pixels strictly to solid colors.
  function binarizeImageData(imgData, opts) {
    const w = imgData.width, h = imgData.height, n = w * h;
    const d = imgData.data;
    if (!n) return imgData;
    const forceBW = opts && (opts.colors === 2 || opts.forceBinarize);

    // 1. Sample border pixels to find the dominant background color
    const borderBins = new Map();
    const addBorder = (idx) => {
      const p = idx * 4;
      if (d[p + 3] < 128) {
        borderBins.set(-1, (borderBins.get(-1) || 0) + 1);
        return;
      }
      const key = ((d[p] >> 3) << 10) | ((d[p + 1] >> 3) << 5) | (d[p + 2] >> 3);
      let b = borderBins.get(key);
      if (!b) { b = { count: 0, r: 0, g: 0, b: 0 }; borderBins.set(key, b); }
      b.count++; b.r += d[p]; b.g += d[p + 1]; b.b += d[p + 2];
    };
    for (let x = 0; x < w; x++) { addBorder(x); addBorder((h - 1) * w + x); }
    for (let y = 1; y < h - 1; y++) { addBorder(y * w); addBorder(y * w + w - 1); }

    let bgR = 255, bgG = 255, bgB = 255, bgCount = 0;
    borderBins.forEach((b, k) => {
      if (k !== -1 && b.count > bgCount) {
        bgCount = b.count;
        bgR = Math.round(b.r / b.count);
        bgG = Math.round(b.g / b.count);
        bgB = Math.round(b.b / b.count);
      }
    });

    // 2. Analyze image chroma and distance from background for dynamic Otsu thresholding
    const hist = new Uint32Array(256);
    const distArr = new Uint8Array(n);
    let chromaPixels = 0, opaquePixels = 0;
    for (let i = 0, p = 0; i < n; i++, p += 4) {
      if (d[p + 3] < 128) {
        d[p + 3] = 0; // Hard-snap alpha channel
        continue;
      }
      d[p + 3] = 255;
      opaquePixels++;
      const r = d[p], g = d[p + 1], b = d[p + 2];
      const maxC = Math.max(r, g, b), minC = Math.min(r, g, b);
      if (maxC - minC > 38) chromaPixels++;
      const dr = r - bgR, dg = g - bgG, db = b - bgB;
      const dist = Math.min(255, Math.round(Math.sqrt(dr * dr + dg * dg + db * db) * 0.57735));
      distArr[i] = dist;
      hist[dist]++;
    }

    // Compute Otsu dynamic threshold on distance from background
    let sumAll = 0;
    for (let t = 0; t < 256; t++) sumAll += t * hist[t];
    let sumB = 0, wB = 0, maxVar = -1, otsuT = 64;
    for (let t = 0; t < 256; t++) {
      wB += hist[t];
      if (wB === 0) continue;
      const wF = opaquePixels - wB;
      if (wF === 0) break;
      sumB += t * hist[t];
      const mB = sumB / wB;
      const mF = (sumAll - sumB) / wF;
      const between = wB * wF * (mB - mF) * (mB - mF);
      if (between > maxVar) { maxVar = between; otsuT = t; }
    }
    const T = Math.max(24, Math.min(180, otsuT));
    // a small coloured accent (a dot on a logo) must survive, so only near-zero chroma counts as monochrome
    const isMonochrome = forceBW || (opaquePixels > 0 && chromaPixels < Math.max(24, opaquePixels * 0.01));

    if (isMonochrome) {
      // Strict Black & White (or two-tone solid foreground/background) hard binarization
      let fgR = 0, fgG = 0, fgB = 0, fgC = 0;
      for (let i = 0, p = 0; i < n; i++, p += 4) {
        if (d[p + 3] === 255 && distArr[i] > T) {
          fgR += d[p]; fgG += d[p + 1]; fgB += d[p + 2]; fgC++;
        }
      }
      if (fgC > 0) {
        fgR = Math.round(fgR / fgC); fgG = Math.round(fgG / fgC); fgB = Math.round(fgB / fgC);
      }
      const bgLum = 0.299 * bgR + 0.587 * bgG + 0.114 * bgB;
      const fgLum = 0.299 * fgR + 0.587 * fgG + 0.114 * fgB;
      const usePureBW = forceBW || (Math.max(bgR, bgG, bgB) - Math.min(bgR, bgG, bgB) < 25 && Math.max(fgR, fgG, fgB) - Math.min(fgR, fgG, fgB) < 25);
      const outBg = usePureBW ? (bgLum >= fgLum ? [255, 255, 255] : [0, 0, 0]) : [bgR, bgG, bgB];
      const outFg = usePureBW ? (bgLum >= fgLum ? [0, 0, 0] : [255, 255, 255]) : [fgR, fgG, fgB];

      for (let i = 0, p = 0; i < n; i++, p += 4) {
        if (d[p + 3] === 0) continue;
        const c = distArr[i] >= T ? outFg : outBg;
        d[p] = c[0]; d[p + 1] = c[1]; d[p + 2] = c[2];
      }
      imgData.__binarized = true;
      return imgData;
    }

    // 3. Multi-color hard edge thresholding: eliminate anti-aliased gray/transition pixels
    // along color boundaries by snapping gradient transition pixels to the nearest local solid plateau
    const src = new Uint8ClampedArray(d);
    const grad = new Float32Array(n);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x, p = i * 4;
        const r = src[p], g = src[p + 1], b = src[p + 2];
        let maxD = 0;
        if (x > 0) { const q = p - 4; maxD = Math.max(maxD, dist2([r, g, b], [src[q], src[q + 1], src[q + 2]])); }
        if (x + 1 < w) { const q = p + 4; maxD = Math.max(maxD, dist2([r, g, b], [src[q], src[q + 1], src[q + 2]])); }
        if (y > 0) { const q = p - w * 4; maxD = Math.max(maxD, dist2([r, g, b], [src[q], src[q + 1], src[q + 2]])); }
        if (y + 1 < h) { const q = p + w * 4; maxD = Math.max(maxD, dist2([r, g, b], [src[q], src[q + 1], src[q + 2]])); }
        grad[i] = maxD;
      }
    }

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x, p = i * 4;
        if (src[p + 3] === 0 || grad[i] < 180) continue;
        // Transition pixel on an anti-aliased ramp: snap to the flattest (most solid) neighbor in a 5x5 window,
        // breaking ties toward foreground (non-background) so thin strokes stay crisp.
        const r = src[p], g = src[p + 1], b = src[p + 2];
        let bestP = p, bestScore = Infinity;
        for (let dy = -2; dy <= 2; dy++) {
          const ny = y + dy;
          if (ny < 0 || ny >= h) continue;
          for (let dx = -2; dx <= 2; dx++) {
            const nx = x + dx;
            if (nx < 0 || nx >= w) continue;
            const ni = ny * w + nx, np = ni * 4;
            if (src[np + 3] === 0) continue;
            if (grad[ni] > grad[i] * 0.65) continue;
            const cd = dist2([r, g, b], [src[np], src[np + 1], src[np + 2]]);
            const bgBias = distArr[ni] >= T ? 0.82 : 1.18;
            const score = (cd + grad[ni] * 2.5) * bgBias;
            if (score < bestScore) { bestScore = score; bestP = np; }
          }
        }
        if (bestP !== p) {
          d[p] = src[bestP]; d[p + 1] = src[bestP + 1]; d[p + 2] = src[bestP + 2];
        }
      }
    }
    imgData.__binarized = true;
    return imgData;
  }

  function binarizeCanvas(srcCanvas, dstCanvas, opts) {
    if (!dstCanvas || typeof dstCanvas.getContext !== "function") {
      opts = dstCanvas;
      dstCanvas = typeof document !== "undefined" ? document.createElement("canvas") : srcCanvas;
    }
    const w = srcCanvas.width, h = srcCanvas.height;
    dstCanvas.width = w; dstCanvas.height = h;
    const ctx = dstCanvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(srcCanvas, 0, 0);
    const imgData = ctx.getImageData(0, 0, w, h);
    binarizeImageData(imgData, opts);
    ctx.putImageData(imgData, 0, 0);
    return dstCanvas;
  }

  // ---------------- local edge reconstruction (small pictures) ----------------
  // Pictures smaller than RECON_MAX on their longest side are rebuilt at RECON_SCALE x before
  // tracing: bilateral denoise -> Otsu snap (binarizeImageData) -> clustering -> per-color signed
  // distance fields, smoothed without letting any source pixel change color, interpolated at 4x.
  // Next to a border the field takes its value from the anti-aliasing (makeCoverage), so the border
  // keeps its sub-pixel position instead of snapping to the pixel grid.
  const RECON_MAX = 800, RECON_SCALE = 4;
  // larger pictures take the 4x path too when they hold this many small letters, up to this many pixels
  const RECON_THIN_MIN = 6, RECON_THIN_MAX = 2.1e6;
  // Straight pixel runs at least this long get their edge placed from the anti-aliasing (shorter
  // runs belong to slanted or curved edges, where the run midpoints already sit on the edge).
  const SUBPIXEL_MIN_RUN = 5;
  // Adaptive simplification: borders between colours closer than SOFT_HI (RGB-like distance) get a
  // looser fit, up to SOFT_MAX times the tolerance at SOFT_LO and below.
  const SOFT_LO = 14, SOFT_HI = 48, SOFT_MAX = 3;
  // Fitting at 4x: the 1/4 keeps the per-source-pixel tolerance; the SDF already removed staircases.
  const RECON_ERR = 0.25;
  // The 4x outline still carries a faint ripple with the period of one source pixel; left alone, the
  // curve fitter breaks it into runs of short straight pieces (the jagged look of small pictures).
  // Extra smoothing passes remove it. Three: measured on the examples at ~450 px, 44% fewer points at
  // the same accuracy; at ~225 px, 31% fewer points for ~4% more error. A fourth: 2 to 3% fewer still.
  const RECON_SMOOTH = 4;

  // How blurred and how noisy is the picture? Measured on the raw pixels.
  //  width: median 10-90% width (px) of strong colour edges, taken across the edge between the
  //         plateaus on either side. Hard pixel art reads ~1, anti-aliased artwork 1-1.6,
  //         a blurred photo or scan 2.5 and up.
  //  noise: median |pixel - mean of its 4 neighbours| (luminance) in flat areas.
  // Returns { width, noise, blur: 0..1 } where blur drives the looser straight-line test.
  function measureBlur(data, w, h) {
    const widths = [];
    const lum = (i) => 0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2];
    const col = (i) => [data[i * 4], data[i * 4 + 1], data[i * 4 + 2]];
    const probe = (get, len) => {
      // plateau averages two samples beyond +-5
      const A = get(-6), A2 = get(-5), B = get(6), B2 = get(5);
      if (!A || !A2 || !B || !B2) return;
      const pa = [(A[0] + A2[0]) / 2, (A[1] + A2[1]) / 2, (A[2] + A2[2]) / 2], pb = [(B[0] + B2[0]) / 2, (B[1] + B2[1]) / 2, (B[2] + B2[2]) / 2];
      const d = [pb[0] - pa[0], pb[1] - pa[1], pb[2] - pa[2]], dd = d[0] * d[0] + d[1] * d[1] + d[2] * d[2];
      if (dd < 80 * 80) return;
      const t = [];
      for (let k = -5; k <= 5; k++) { const c = get(k); t.push(((c[0] - pa[0]) * d[0] + (c[1] - pa[1]) * d[1] + (c[2] - pa[2]) * d[2]) / dd); }
      const cross = (lvl) => { for (let k = 0; k < t.length - 1; k++) if (t[k] < lvl && t[k + 1] >= lvl) return k + (lvl - t[k]) / (t[k + 1] - t[k]); return null; };
      const a = cross(0.1), b = cross(0.9);
      if (a === null || b === null || b < a) return;
      // the ramp must be monotone-ish: no second edge inside the window
      let back = 0;
      for (let k = 0; k < t.length - 1; k++) if (t[k + 1] < t[k] - 0.15) back++;
      if (back) return;
      widths.push(b - a);
    };
    const step = Math.max(2, Math.round(Math.sqrt(w * h) / 220));
    for (let y = 6; y < h - 7; y += step) for (let x = 6; x < w - 7; x += step) {
      const i = y * w + x;
      // a horizontal and a vertical probe where the local gradient peaks
      const gx = Math.abs(lum(i + 1) - lum(i - 1)), gy = Math.abs(lum(i + w) - lum(i - w));
      if (gx > 40 && gx >= Math.abs(lum(i + 2) - lum(i)) && gx >= Math.abs(lum(i) - lum(i - 2)))
        probe((k) => col(i + k), 1);
      if (gy > 40 && gy >= Math.abs(lum(i + 2 * w) - lum(i)) && gy >= Math.abs(lum(i) - lum(i - 2 * w)))
        probe((k) => col(i + k * w), 1);
    }
    const res = [];
    for (let y = 2; y < h - 2; y += step) for (let x = 2; x < w - 2; x += step) {
      const i = y * w + x, c = lum(i), m4 = (lum(i - 1) + lum(i + 1) + lum(i - w) + lum(i + w)) / 4;
      // flat: no strong edge within 2 px
      if (Math.abs(lum(i - 2) - lum(i + 2)) > 24 || Math.abs(lum(i - 2 * w) - lum(i + 2 * w)) > 24) continue;
      res.push(Math.abs(c - m4));
    }
    const median = (v) => { if (!v.length) return 0; const s2 = v.slice().sort((p, q) => p - q); return s2[s2.length >> 1]; };
    const width = widths.length >= 12 ? median(widths) : 0, noise = median(res);
    const blur = Math.max(0, Math.min(1, (width - BLUR_W0) / (BLUR_W1 - BLUR_W0)));
    return { width, noise, blur };
  }

  function bilateralFilter(src, w, h, radius, sigmaS, sigmaR) {
    const out = new Uint8ClampedArray(src), px = pixelWords(src);
    const taps = [], offs = [];
    for (let dy = -radius; dy <= radius; dy++) for (let dx = -radius; dx <= radius; dx++) { taps.push(dx, dy, Math.exp(-(dx * dx + dy * dy) / (2 * sigmaS * sigmaS))); offs.push((dy * w + dx) * 4); }
    const range = new Float32Array((3 * 255 * 255 >> 4) + 1), T = offs.length, size = 2 * radius + 1;
    for (let i = 0; i < range.length; i++) range[i] = Math.exp(-(i << 4) / (2 * sigmaR * sigmaR));
    // tall[x]: how many rows in a row, ending at this one, have the same colour over the whole window
    // width around x. When it reaches the window height the pixel keeps its colour.
    const tall = new Int32Array(w);
    const flat = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      let run = 0;
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        run = x && px[i] === px[i - 1] ? run + 1 : 1;
        if (x < 2 * radius) continue;
        const c = x - radius;
        tall[c] = run < size ? 0 : y && px[i - radius] === px[i - radius - w] ? tall[c] + 1 : 1;
        if (tall[c] >= size) flat[(y - radius) * w + c] = 1;
      }
    }
    for (let y = 0; y < h; y++) {
      const midY = y >= radius && y < h - radius;
      for (let x = 0; x < w; x++) {
        const i = y * w + x, c = i * 4;
        if (flat[i] || src[c + 3] < 128) continue;
        const r0 = src[c], g0 = src[c + 1], b0 = src[c + 2], inside = midY && x >= radius && x < w - radius;
        let sr = 0, sg = 0, sb = 0, sw = 0;
        for (let k = 0; k < T; k++) {
          const t = k * 3;
          if (!inside) { const nx = x + taps[t], ny = y + taps[t + 1]; if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue; }
          const p = c + offs[k];
          if (src[p + 3] < 128) continue;
          const dr = src[p] - r0, dg = src[p + 1] - g0, db = src[p + 2] - b0;
          const wt = taps[t + 2] * range[(dr * dr + dg * dg + db * db) >> 4];
          sr += src[p] * wt; sg += src[p + 1] * wt; sb += src[p + 2] * wt; sw += wt;
        }
        out[c] = sr / sw; out[c + 1] = sg / sw; out[c + 2] = sb / sw;
      }
    }
    return out;
  }

  // Squared distance from every cell to the nearest cell of the other kind (on / off), exact up to
  // SDF_REACH cells and capped there: colorSdf clamps everything farther away anyway.
  const SDF_REACH = 4;
  function nearDist2(on, w, h) {
    const R = SDF_REACH, n = w * h, up = new Uint8Array(n), out = new Uint8Array(n).fill(R * R);
    // vertical distance to the other kind within the column, up to R
    for (let x = 0; x < w; x++) {
      let d = R;
      for (let y = 0, i = x; y < h; y++, i += w) { d = y && on[i] !== on[i - w] ? 1 : Math.min(R, d + (y ? 1 : 0)); up[i] = d; }
      d = R;
      for (let y = h - 1, i = (h - 1) * w + x; y >= 0; y--, i -= w) { d = y < h - 1 && on[i] !== on[i + w] ? 1 : Math.min(R, d + (y < h - 1 ? 1 : 0)); if (d < up[i]) up[i] = d; }
    }
    for (let y = 0; y < h; y++) {
      const o = y * w;
      for (let x = 0; x < w; x++) {
        const i = o + x, k = on[i];
        let best = up[i] * up[i];
        // a column whose own cell is of the other kind is at distance 0 vertically
        for (let dx = 1; dx < R && dx * dx < best; dx++) {
          if (x >= dx) { const g = on[i - dx] !== k ? 0 : up[i - dx], v = dx * dx + g * g; if (v < best) best = v; }
          if (x + dx < w) { const g = on[i + dx] !== k ? 0 : up[i + dx], v = dx * dx + g * g; if (v < best) best = v; }
        }
        out[i] = best;
      }
    }
    return out;
  }

  // Signed distance (in source pixels, + inside) of one color within a padded box, Gaussian-smoothed,
  // then clamped so every source pixel keeps its own sign: thin strokes and single pixels survive.
  // kept small on purpose: stronger smoothing removed more stair steps but rounded every right-angle
  // corner (square windows became blobs); 0.3 keeps squares square and still smooths diagonals
  const SDF_SIGMA = 0.3;
  const SDF_CLAMP = 3.5, SDF_EPS = 0.05;
  // cov (optional): cov(sourceIndex, lab) = share of lab's colour inside that pixel, or -1 when unclear.
  // On pixels right next to the border it replaces the +-0.5 of the binary field, so the border keeps
  // the sub-pixel position the anti-aliasing shows.
  function colorSdf(labels, w, h, lab, box, cov) {
    const [x0, y0, x1, y1] = box, bw = x1 - x0, bh = y1 - y0, m = bw * bh;
    const on = new Uint8Array(m);
    for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) if (labels[(y + y0) * w + x + x0] === lab) on[y * bw + x] = 1;
    const D = nearDist2(on, bw, bh);
    const s = new Float32Array(m);
    for (let i = 0; i < m; i++) {
      let v = on[i] ? Math.sqrt(D[i]) - 0.5 : 0.5 - Math.sqrt(D[i]);
      if (D[i] === 1 && cov) {
        const c = cov((((i / bw) | 0) + y0) * w + (i % bw) + x0, lab);
        if (c >= 0) v = c - 0.5;
      }
      s[i] = v > SDF_CLAMP ? SDF_CLAMP : v < -SDF_CLAMP ? -SDF_CLAMP : v;
    }
    const rad = Math.ceil(SDF_SIGMA * 2), k = [];
    let ks = 0;
    for (let t = -rad; t <= rad; t++) { const g = Math.exp(-t * t / (2 * SDF_SIGMA * SDF_SIGMA)); k.push(g); ks += g; }
    for (let t = 0; t < k.length; t++) k[t] /= ks;
    const tmp = new Float32Array(m), sm = new Float32Array(m);
    // the field is only read next to a border, so cells far from one skip the smoothing
    for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
      if (D[y * bw + x] >= SDF_REACH * SDF_REACH) continue;
      let a = 0;
      for (let t = -rad; t <= rad; t++) { const xx = Math.min(bw - 1, Math.max(0, x + t)); a += s[y * bw + xx] * k[t + rad]; }
      tmp[y * bw + x] = a;
    }
    for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
      if (D[y * bw + x] > 4) { sm[y * bw + x] = on[y * bw + x] ? SDF_CLAMP : -SDF_CLAMP; continue; }
      let a = 0;
      for (let t = -rad; t <= rad; t++) { const yy = Math.min(bh - 1, Math.max(0, y + t)); a += tmp[yy * bw + x] * k[t + rad]; }
      const i = y * bw + x;
      sm[i] = on[i] ? Math.max(a, SDF_EPS) : Math.min(a, -SDF_EPS);
    }
    return sm;
  }

  // Rebuilds a label map at S x: each output pixel takes the color whose smoothed distance field,
  // bilinearly interpolated, is highest there.
  function reconstructLabels(labels, w, h, S, cov) {
    const W = w * S, H = h * S, out = new Uint8Array(W * H);
    const boxes = new Map();
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const l = labels[y * w + x];
      let b = boxes.get(l);
      if (!b) { b = [x, y, x, y]; boxes.set(l, b); }
      if (x < b[0]) b[0] = x; if (x > b[2]) b[2] = x; if (y < b[1]) b[1] = y; if (y > b[3]) b[3] = y;
    }
    const pad = 6, fields = new Map();
    if (boxes.size > 1) boxes.forEach((b, l) => {
      const box = [Math.max(0, b[0] - pad), Math.max(0, b[1] - pad), Math.min(w, b[2] + pad + 1), Math.min(h, b[3] + pad + 1)];
      fields.set(l, { box, s: colorSdf(labels, w, h, l, box, cov) });
    });
    const at = (F, x, y) => {
      const b = F.box;
      if (x < b[0] || y < b[1] || x >= b[2] || y >= b[3]) return -SDF_CLAMP;
      return F.s[(y - b[1]) * (b[2] - b[0]) + x - b[0]];
    };
    const cand = [0, 0, 0, 0], colA = new Int32Array(W), colB = new Int32Array(W), colF = new Float64Array(W);
    for (let X = 0; X < W; X++) { const u = (X + 0.5) / S - 0.5; colA[X] = Math.max(0, Math.floor(u)); colB[X] = Math.min(w - 1, Math.floor(u) + 1); colF[X] = u < 0 ? 0 : Math.min(1, u - Math.floor(u)); }
    // output rows between the same two source rows share their plain stretches, listed once in spans as
    // start, end, label (label -1: a border passes here, decided pixel by pixel)
    const spans = [];
    let spanA = -1, spanB = -1;
    for (let Y = 0; Y < H; Y++) {
      const o = Y * W, v = (Y + 0.5) / S - 0.5, yA = Math.max(0, Math.floor(v)), yB = Math.min(h - 1, Math.floor(v) + 1), fy = v < 0 ? 0 : Math.min(1, v - Math.floor(v));
      const rA = yA * w, rB = yB * w;
      if (yA !== spanA || yB !== spanB) {
        spanA = yA; spanB = yB; spans.length = 0;
        for (let X = 0; X < W;) {
          const s = X, xA = colA[X], xB = colB[X], l = labels[rA + xA];
          while (X < W && colA[X] === xA && colB[X] === xB) X++;
          const plain = l === labels[rA + xB] && l === labels[rB + xA] && l === labels[rB + xB] ? l : -1, k = spans.length;
          if (k && spans[k - 1] === plain) spans[k - 2] = X; else spans.push(s, X, plain);
        }
      }
      for (let q = 0; q < spans.length; q += 3) if (spans[q + 2] >= 0) out.fill(spans[q + 2], o + spans[q], o + spans[q + 1]);
      else for (let X = spans[q]; X < spans[q + 1]; X++) {
        const xA = colA[X], xB = colB[X], fx = colF[X];
        const l00 = labels[rA + xA], l10 = labels[rA + xB], l01 = labels[rB + xA], l11 = labels[rB + xB];
        cand[0] = l00; let nc = 1;
        if (l10 !== l00) cand[nc++] = l10;
        if (l01 !== l00 && l01 !== l10) cand[nc++] = l01;
        if (l11 !== l00 && l11 !== l10 && l11 !== l01) cand[nc++] = l11;
        let best = l00, bv = -Infinity;
        for (let i = 0; i < nc; i++) {
          const l = cand[i], F = fields.get(l);
          const val = (at(F, xA, yA) * (1 - fx) + at(F, xB, yA) * fx) * (1 - fy) + (at(F, xA, yB) * (1 - fx) + at(F, xB, yB) * fx) * fy;
          if (val > bv) { bv = val; best = l; }
        }
        out[Y * W + X] = best;
      }
    }
    return out;
  }

  // ---------------- thin strokes (small pictures) ----------------
  // A pixel map gives every pixel to one colour, so a stroke that covers less than half of its pixels
  // vanishes: small lettering came out in pieces. This step draws the 4x map back at the picture's size,
  // finds the pixels that do not match, and moves the border between their two colours until the drawing
  // has the same share of each colour in every pixel as the picture.
  //  THIN_MISS: difference in share that counts as not matching; THIN_NEAR: how far (px) the second colour
  //  may be (a word that vanished whole has none near: then every colour is tried); THIN_GROW: pixels around the mismatch that are solved with it; THIN_ROUNDS: corrections.
  const THIN_MISS = 0.22, THIN_NEAR = 4, THIN_GROW = 2, THIN_ROUNDS = 24;
  // on blurred or noisy pictures the shares are not the drawing's, so they are left alone
  const THIN_BLUR = 0.05, THIN_NOISE = 3;
  // screen lettering has coloured rims (each third of a pixel is lit on its own), so mixtures may be further off
  const THIN_FAR = 0.3;
  // THIN_GROUP: least part of a group's mixed pixels that belongs to thin strokes. THIN_FAINT: a line that never
  // covers this much of a pixel is a seam between two shapes, not a stroke.
  // THIN_RUN: least number of touching pixels in one thin stroke, unless the whole shape is low or
  // narrow, under THIN_LETTER px, like small lettering.
  const THIN_GROUP = 0.05, THIN_FAINT = 0.4, THIN_RUN = 12, THIN_LETTER = 40;
  // An outline with at least THIN_PART of its length in such pixels: the usual smoothing would close it up, and
  // reading its position from single pixels (curveRefine) would narrow it. THIN_ERR: its fitting tolerance.
  const THIN_PART = 0.4, THIN_SMOOTH = 3, THIN_ERR = 0.5;
  // A colour found only in thin strokes was averaged from pixels mixed with the ground, so it is paler than the
  // ink. Its purest pixels show the ink: the colour moves there, away from the ground. Changes centers in place.
  const INK_EDGE = 0.9, INK_TOP = 0.05, INK_MIN = 1.04, INK_SAME = 400;
  function deepenInk(labels, data, w, h, centers) {
    const n = w * h, K = centers.length, total = new Array(K).fill(0), edge = new Array(K).fill(0), beside = centers.map(() => new Map());
    for (let i = 0; i < n; i++) {
      const l = labels[i], x = i % w, y = (i / w) | 0;
      if (l === TRANSPARENT) continue;
      let out = false;
      for (let yy = Math.max(0, y - 1); yy <= Math.min(h - 1, y + 1); yy++) for (let xx = Math.max(0, x - 1); xx <= Math.min(w - 1, x + 1); xx++) {
        const m = labels[yy * w + xx];
        if (m === l) continue;
        out = true;
        beside[l].set(m, (beside[l].get(m) || 0) + 1);
      }
      total[l]++; if (out) edge[l]++;
    }
    const changed = new Set();
    const old = centers.map((c) => c.slice());
    for (let l = 0; l < K; l++) {
      if (!total[l] || edge[l] < INK_EDGE * total[l]) continue;
      const g = [...beside[l]].sort((a, b) => b[1] - a[1])[0][0];
      if (g === TRANSPARENT || edge[g] >= INK_EDGE * total[g]) continue;
      const a = old[g], d = [0, 1, 2].map((k) => old[l][k] - a[k]), dd = d[0] * d[0] + d[1] * d[1] + d[2] * d[2], pure = [];
      if (dd < 1600) continue;
      for (let i = 0; i < n; i++) if (labels[i] === l && data[i * 4 + 3] > 250) {
        const e = [0, 1, 2].map((k) => data[i * 4 + k] - a[k]), t = (e[0] * d[0] + e[1] * d[1] + e[2] * d[2]) / dd;
        // another colour, not a purer mixture
        if ((e[0] - t * d[0]) ** 2 + (e[1] - t * d[1]) ** 2 + (e[2] - t * d[2]) ** 2 < 0.02 * dd + 100) pure.push([t, i]);
      }
      pure.sort((p, q) => q[0] - p[0]);
      const top = pure.slice(0, Math.max(3, Math.ceil(pure.length * INK_TOP)));
      if (top.length < 3 || top.reduce((s, p) => s + p[0], 0) / top.length < INK_MIN) continue;
      for (let k = 0; k < 3; k++) centers[l][k] = top.reduce((s, p) => s + data[p[1] * 4 + k], 0) / top.length;
      changed.add(l);
    }
    return changed;
  }

  // Lettering has one ink on one ground, but each of its mixed pixels alone may fit other colours as well.
  // For every small shape that lies wholly on one ground colour: the direction its pixels take away from the
  // ground gives the ink, a palette colour or (add) a new one. Labels follow it.
  // For the pixels of shapes as small as body text pairs[i] is
  // 1 + ground * 256 + ink (a hairline seam between two shapes is too faint for that); letters counts those
  // that are largely soft edge.
  const LET_PURE = 100, LET_GROUND = 400, LET_FAR = 1600, LET_OFF = 14, LET_SPREAD = 0.02, LET_MIN = 24, LET_LOW = 24, LET_CRISP = 0.25, LET_SOFT = 0.35, LET_DEEP = 0.6, LET_OVER = 1.08;
  function letterInk(labels, data, w, h, centers, add) {
    const n = w * h, pure = new Uint8Array(n).fill(TRANSPARENT), ground = new Uint8Array(n), seen = new Uint8Array(n), stack = new Int32Array(n);
    const off = (i, c) => (data[i * 4] - c[0]) ** 2 + (data[i * 4 + 1] - c[1]) ** 2 + (data[i * 4 + 2] - c[2]) ** 2;
    for (let i = 0; i < n; i++) if (data[i * 4 + 3] > 250) for (let l = 0; l < centers.length; l++) if (off(i, centers[l]) < LET_PURE) { pure[i] = l; break; }
    for (let i = 0; i < n; i++) if (!seen[i] && pure[i] !== TRANSPARENT) {
      const l = pure[i];
      let top = 0, len = 0;
      stack[len++] = i; seen[i] = 1;
      while (top < len) {
        const j = stack[top++], x = j % w;
        if (x > 0 && !seen[j - 1] && pure[j - 1] === l) { seen[j - 1] = 1; stack[len++] = j - 1; }
        if (x < w - 1 && !seen[j + 1] && pure[j + 1] === l) { seen[j + 1] = 1; stack[len++] = j + 1; }
        if (j >= w && !seen[j - w] && pure[j - w] === l) { seen[j - w] = 1; stack[len++] = j - w; }
        if (j < n - w && !seen[j + w] && pure[j + w] === l) { seen[j + w] = 1; stack[len++] = j + w; }
      }
      if (len >= LET_GROUND) for (let q = 0; q < len; q++) ground[stack[q]] = 1;
    }
    const flat = new Uint32Array(256);
    for (let i = 0; i < n - w; i++) if (i % w < w - 1 && pure[i] === pure[i + 1] && pure[i] === pure[i + w] && pure[i] === pure[i + w + 1]) flat[pure[i]]++;
    const blobs = [];
    seen.fill(0);
    for (let i = 0; i < n; i++) if (!seen[i] && !ground[i]) {
      let top = 0, len = 0, g = -1, ok = true, x0 = w, x1 = 0, y0 = h, y1 = 0;
      stack[len++] = i; seen[i] = 1;
      while (top < len) {
        const j = stack[top++], x = j % w, y = (j / w) | 0;
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        if (data[j * 4 + 3] <= 250) ok = false;
        for (let yy = Math.max(0, y - 1); yy <= Math.min(h - 1, y + 1); yy++) for (let xx = Math.max(0, x - 1); xx <= Math.min(w - 1, x + 1); xx++) {
          const k = yy * w + xx;
          if (ground[k]) { if (g < 0) g = pure[k]; else if (g !== pure[k]) ok = false; }
          else if (!seen[k]) { seen[k] = 1; stack[len++] = k; }
        }
      }
      if (!ok || g < 0 || Math.min(x1 - x0, y1 - y0) >= THIN_LETTER) continue;
      const list = stack.slice(0, len), a = centers[g], sum = [0, 0, 0];
      let far = 0, all = 0;
      for (const j of list) {
        const e = [data[j * 4] - a[0], data[j * 4 + 1] - a[1], data[j * 4 + 2] - a[2]], d = e[0] * e[0] + e[1] * e[1] + e[2] * e[2];
        if (d > far) far = d;
        all += d;
        for (let k = 0; k < 3; k++) sum[k] += e[k];
      }
      const size = Math.hypot(sum[0], sum[1], sum[2]);
      if (far < LET_FAR || !size) continue;
      const u = sum.map((v) => v / size);
      // Colour off the line from ground to ink is a second ink, unless it cancels out over three pixels of a row:
      // the left and right fringes of screen text (ClearType) have opposite colours.
      let stray = 0;
      for (const j of list) {
        const e = [0, 0, 0], x = j % w;
        for (let i = x ? j - 1 : j; i <= (x < w - 1 ? j + 1 : j); i++) if (!ground[i]) for (let k = 0; k < 3; k++) e[k] += (data[i * 4 + k] - a[k]) / 3;
        stray += e[0] * e[0] + e[1] * e[1] + e[2] * e[2] - (e[0] * u[0] + e[1] * u[1] + e[2] * u[2]) ** 2;
      }
      if (stray > LET_SPREAD * all + 4 * len) continue;
      blobs.push({ list, low: Math.min(x1 - x0, y1 - y0) + 1, g, u, far: Math.sqrt(far), ink: -1 });
    }
    // how far the ink of a shape is from the line between its ground and a colour, or Infinity
    const miss = (b, c) => {
      const a = centers[b.g], d = [c[0] - a[0], c[1] - a[1], c[2] - a[2]], len = Math.hypot(d[0], d[1], d[2]), t = d[0] * b.u[0] + d[1] * b.u[1] + d[2] * b.u[2];
      return len * len < LET_FAR || t <= 0 || b.far > len * LET_OVER + 4 ? Infinity : b.far * Math.sqrt(Math.max(0, 1 - (t / len) ** 2));
    };
    const choose = (b) => {
      let best = LET_OFF;
      centers.forEach((c, l) => { const d = l === b.g ? Infinity : miss(b, c); if (d < best) { best = d; b.ink = l; } });
      // a colour that never fills 2 x 2 pixels may be a pale version of a deeper ink in the same direction
      if (b.ink >= 0 && !flat[b.ink]) {
        const a = centers[b.g];
        let deep = dist2(a, centers[b.ink]);
        centers.forEach((c, l) => { if (l !== b.g && miss(b, c) < LET_OFF && dist2(a, c) > deep) { deep = dist2(a, c); b.ink = l; } });
      }
    };
    blobs.forEach(choose);
    if (add) for (;;) {
      // the deepest shape without an ink speaks for all shapes in its direction
      const left = blobs.filter((b) => b.ink < 0).sort((p, q) => q.far - p.far);
      let found = false;
      for (const b of left) {
        if (centers.length >= 32) break;
        const a = centers[b.g], tip = a.map((v, k) => v + b.u[k] * b.far), same = left.filter((o) => o.g === b.g && miss(o, tip) < LET_OFF), px = [];
        for (const o of same) for (const j of o.list) { const t = (data[j * 4] - a[0]) * b.u[0] + (data[j * 4 + 1] - a[1]) * b.u[1] + (data[j * 4 + 2] - a[2]) * b.u[2]; if (t > b.far / 2) px.push([t, j]); }
        if (px.length < LET_MIN) continue;
        px.sort((p, q) => q[0] - p[0]);
        const top = px.slice(0, Math.max(3, Math.ceil(px.length * INK_TOP)));
        const ink = [0, 1, 2].map((k) => top.reduce((s, p) => s + data[p[1] * 4 + k], 0) / top.length);
        let l = centers.findIndex((c, k) => k !== b.g && dist2(c, ink) < INK_SAME);
        if (l < 0) l = centers.push(ink) - 1;
        for (const o of same) o.ink = l;
        found = true;
        break;
      }
      if (!found) break;
    }
    const pairs = new Uint16Array(n);
    let letters = 0;
    for (const b of blobs) if (b.ink >= 0) {
      const a = centers[b.g], c = centers[b.ink], d = [c[0] - a[0], c[1] - a[1], c[2] - a[2]], dd = d[0] * d[0] + d[1] * d[1] + d[2] * d[2];
      let soft = 0;
      const share = (j) => ((data[j * 4] - a[0]) * d[0] + (data[j * 4 + 1] - a[1]) * d[1] + (data[j * 4 + 2] - a[2]) * d[2]) / dd;
      const wrong = b.list.some((j) => labels[j] !== b.g && labels[j] !== b.ink);
      for (const j of b.list) {
        const t = share(j);
        if (wrong) labels[j] = t > 0.5 ? b.ink : b.g;
        if (t < 0.9) soft++;
      }
      if (b.low >= LET_LOW || soft < LET_CRISP * b.list.length || b.far <= LET_DEEP * Math.sqrt(dd)) continue;
      if (soft > LET_SOFT * b.list.length) letters++;
      for (const j of b.list) pairs[j] = 1 + b.g * 256 + b.ink;
    }
    return { pairs, letters };
  }

  // known: the ground and ink of the pixels of lettering, see letterInk
  function matchThin(tl, labels, known, data, w, h, S, colorOf) {
    const n = w * h, W = w * S, pal = new Map();
    const col = (l) => { let c = pal.get(l); if (!c) { c = colorOf(l); pal.set(l, c); } return c; };
    const share = (i, b) => { // share of label b in pixel i of the 4x map
      let k = 0;
      for (let y = 0, o = ((i / w) | 0) * S * W + (i % w) * S; y < S; y++, o += W) for (let x = 0; x < S; x++) if (tl[o + x] === b) k++;
      return k / (S * S);
    };
    // a stroke is thin where a mixed pixel has no pure pixel of one of its two colours beside it: gives the
    // largest share of that colour there, or 0 where the stroke is not thin
    const thinAt = (i, a, b) => {
      const x = i % w, y = (i / w) | 0;
      let lo = 1, hi = 0;
      for (let yy = Math.max(0, y - 1); yy <= Math.min(h - 1, y + 1); yy++) for (let xx = Math.max(0, x - 1); xx <= Math.min(w - 1, x + 1); xx++) {
        const t = mixShare(premulAt(data, yy * w + xx), col(a), col(b), THIN_FAR);
        if (t < 0) continue;
        if (t < lo) lo = t; if (t > hi) hi = t;
      }
      return hi < 0.9 ? hi : lo > 0.1 ? 1 - lo : 0;
    };
    // pairs[i]: 1 + the two labels that pixel i is a mixture of; want[i]: share of the second one
    const pairs = new Int32Array(n), want = new Float32Array(n);
    let list = [];
    const present = new Set(labels);
    for (let i = 0; i < n; i++) {
      const p = premulAt(data, i);
      if (known[i]) {
        const g = (known[i] - 1) >> 8, l = (known[i] - 1) & 255, t = mixShare(p, col(g), col(l), THIN_FAR);
        if (t < 0 || Math.abs(share(i, l) - t) < THIN_MISS) continue;
        pairs[i] = 1 + Math.min(g, l) * 256 + Math.max(g, l); want[i] = l > g ? t : 1 - t; list.push(i);
        continue;
      }
      const own = labels[i], c0 = col(own);
      if ((p[0] - c0[0]) ** 2 + (p[1] - c0[1]) ** 2 + (p[2] - c0[2]) ** 2 + (p[3] - c0[3]) ** 2 < 1600) continue;
      const x = i % w, y = (i / w) | 0, tried = [own];
      let best = -1, bt = 0, bd = Infinity;
      const attempt = (l) => {
        if (tried.includes(l)) return;
        tried.push(l);
        const c = col(l), t = mixShare(p, c0, c, THIN_FAR);
        if (t < 0) return;
        let d = 0;
        for (let k = 0; k < 4; k++) d += (p[k] - c0[k] - t * (c[k] - c0[k])) ** 2;
        if (d < bd) { bd = d; best = l; bt = t; }
      };
      for (let yy = Math.max(0, y - THIN_NEAR); yy <= Math.min(h - 1, y + THIN_NEAR); yy++) for (let xx = Math.max(0, x - THIN_NEAR); xx <= Math.min(w - 1, x + THIN_NEAR); xx++) attempt(labels[yy * w + xx]);
      if (best < 0) present.forEach(attempt);
      if (best < 0 || Math.abs(share(i, best) - bt) < THIN_MISS) continue;
      const a = Math.min(own, best), b = Math.max(own, best);
      pairs[i] = 1 + a * 256 + b; want[i] = best === b ? bt : 1 - bt; list.push(i);
    }
    if (!list.length) return null;
    for (let g = 0, from = 0; g < THIN_GROW; g++) {
      const end = list.length;
      for (; from < end; from++) {
        const i = list[from], x = i % w, y = (i / w) | 0, a = (pairs[i] - 1) >> 8, b = (pairs[i] - 1) & 255;
        for (let yy = Math.max(0, y - 1); yy <= Math.min(h - 1, y + 1); yy++) for (let xx = Math.max(0, x - 1); xx <= Math.min(w - 1, x + 1); xx++) {
          const j = yy * w + xx;
          if (pairs[j] || (labels[j] !== a && labels[j] !== b && !known[j])) continue;
          const t = mixShare(premulAt(data, j), col(a), col(b), THIN_FAR);
          if (t < 0) continue;
          pairs[j] = pairs[i]; want[j] = t; list.push(j);
        }
      }
    }
    // whether the shape of colour l that a group belongs to is low or narrow, like a line of small lettering
    const seen = new Int32Array(n);
    let visit = 0;
    const lettering = (group, l) => {
      const todo = group.slice();
      let x0 = w, x1 = 0, y0 = h, y1 = 0;
      visit++;
      for (const j of todo) seen[j] = visit;
      for (let g = 0; g < todo.length; g++) {
        const x = todo[g] % w, y = (todo[g] / w) | 0;
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        if (Math.min(x1 - x0, y1 - y0) >= THIN_LETTER) return false;
        for (let yy = Math.max(0, y - 1); yy <= Math.min(h - 1, y + 1); yy++) for (let xx = Math.max(0, x - 1); xx <= Math.min(w - 1, x + 1); xx++) {
          const k = yy * w + xx;
          if (seen[k] !== visit && labels[k] === l) { seen[k] = visit; todo.push(k); }
        }
      }
      return true;
    };
    // ordinary borders are already good: keep only the groups of touching pixels that are mostly thin strokes
    const keep = new Uint8Array(n), thinness = new Float32Array(n);
    for (const i of list) if (want[i] > 0.1 && want[i] < 0.9) thinness[i] = thinAt(i, (pairs[i] - 1) >> 8, (pairs[i] - 1) & 255);
    // the point of a star is thin too, but only over a few pixels
    const met = new Uint8Array(n), short = new Uint8Array(n);
    for (const i of list) if (thinness[i] && !met[i]) {
      const run = [i];
      met[i] = 1;
      for (let g = 0; g < run.length; g++) {
        const x = run[g] % w, y = (run[g] / w) | 0;
        for (let yy = Math.max(0, y - 1); yy <= Math.min(h - 1, y + 1); yy++) for (let xx = Math.max(0, x - 1); xx <= Math.min(w - 1, x + 1); xx++) {
          const k = yy * w + xx;
          if (thinness[k] && !met[k]) { met[k] = 1; run.push(k); }
        }
      }
      if (run.length < THIN_RUN) for (const j of run) short[j] = 1;
    }
    for (const i of list) if (!keep[i]) {
      const group = [i];
      let mixed = 0, slender = 0, long = 0, peak = 0, letter = false;
      keep[i] = 1;
      for (let g = 0; g < group.length; g++) {
        const j = group[g], x = j % w, y = (j / w) | 0;
        if (known[j]) letter = true;
        if (want[j] > 0.1 && want[j] < 0.9) { mixed++; if (thinness[j]) { slender++; if (!short[j]) long++; } peak = Math.max(peak, thinness[j]); }
        for (let yy = Math.max(0, y - 1); yy <= Math.min(h - 1, y + 1); yy++) for (let xx = Math.max(0, x - 1); xx <= Math.min(w - 1, x + 1); xx++) {
          const k = yy * w + xx;
          if (pairs[k] && !keep[k]) { keep[k] = 1; group.push(k); }
        }
      }
      if (!letter && (peak < THIN_FAINT || (long < THIN_GROUP * mixed && !(slender && (lettering(group, (pairs[i] - 1) >> 8) || lettering(group, (pairs[i] - 1) & 255)))))) for (const j of group) pairs[j] = 0;
    }
    list = list.filter((i) => pairs[i]);
    if (!list.length) return null;
    // f: the share as a smooth field at 4x; the border is where it crosses one half
    const m = list.length, SS = S * S, f = new Float32Array(m * SS), off = new Float32Array(n), at = [];
    for (let s = 0; s < S; s++) { const u = (s + 0.5) / S - 0.5; at.push(u < 0 ? [-1, -u] : [1, u]); }
    const v9 = new Float64Array(9);
    const spread = (value) => { // adds value(pixel, for pixel), interpolated between pixel centres
      for (let q = 0; q < m; q++) {
        const i = list[q], x = i % w, y = (i / w) | 0;
        for (let k = 0; k < 9; k++) { // the pixel and its 8 neighbours; past the picture's edge, the nearest pixel
          const dx = k % 3 - 1, dy = ((k / 3) | 0) - 1;
          v9[k] = value(i + (x + dx < 0 || x + dx >= w ? 0 : dx) + (y + dy < 0 || y + dy >= h ? 0 : dy * w), i);
        }
        for (let sy = 0, o = q * SS; sy < S; sy++) for (let sx = 0; sx < S; sx++) {
          const dx = at[sx][0], fx = at[sx][1], dy = at[sy][0] * 3, fy = at[sy][1];
          f[o++] += (v9[4] * (1 - fx) + v9[4 + dx] * fx) * (1 - fy) + (v9[4 + dy] * (1 - fx) + v9[4 + dy + dx] * fx) * fy;
        }
      }
    };
    spread((j, i) => pairs[j] === pairs[i] ? want[j] : labels[j] === (pairs[i] - 1) >> 8 ? 0 : labels[j] === ((pairs[i] - 1) & 255) ? 1 : want[i]);
    for (let r = 0; r < THIN_ROUNDS; r++) {
      // a soft border first, then a sharper one: a stroke shared evenly by two pixels is flat at one half
      const gain = 4 + 12 * r / THIN_ROUNDS;
      for (let q = 0; q < m; q++) {
        let s = 0;
        for (let k = q * SS; k < (q + 1) * SS; k++) { const v = (f[k] - 0.5) * gain + 0.5; s += v < 0 ? 0 : v > 1 ? 1 : v; }
        off[list[q]] = (want[list[q]] - s / SS) * 1.5 / gain; // a larger step swings back and forth
      }
      spread((j, i) => pairs[j] === pairs[i] ? off[j] : 0);
    }
    for (let q = 0; q < m; q++) {
      const i = list[q], a = (pairs[i] - 1) >> 8, b = (pairs[i] - 1) & 255, o = ((i / w) | 0) * S * W + (i % w) * S;
      for (let k = 0; k < SS; k++) { const c = o + ((k / S) | 0) * W + k % S; if (tl[c] === a || tl[c] === b) tl[c] = f[q * SS + k] > 0.5 ? b : a; }
    }
    // The result tells which share of an outline runs through thin strokes or next to them.
    const slim = new Uint8Array(n);
    for (const i of list) {
      if (want[i] < 0.1 || want[i] > 0.9 || !thinAt(i, (pairs[i] - 1) >> 8, (pairs[i] - 1) & 255)) continue;
      const x = i % w, y = (i / w) | 0, x0 = Math.max(0, x - 1), x1 = Math.min(w - 1, x + 1), y0 = Math.max(0, y - 1), y1 = Math.min(h - 1, y + 1);
      for (let yy = y0; yy <= y1; yy++) for (let xx = x0; xx <= x1; xx++) slim[yy * w + xx] = 1;
    }
    return (xs, ys) => {
      let k = 0;
      for (let i = 0; i < xs.length; i++) k += slim[Math.min(h - 1, (ys[i] / S) | 0) * w + Math.min(w - 1, (xs[i] / S) | 0)];
      return k / xs.length;
    };
  }

  function scaleShapes(shapes, k) {
    const pt = (p) => [p[0] * k, p[1] * k];
    return shapes.map((s) => Object.assign({}, s, {
      area: s.area * k * k,
      grad: s.grad ? Object.assign({}, s.grad, { x1: s.grad.x1 * k, y1: s.grad.y1 * k, x2: s.grad.x2 * k, y2: s.grad.y2 * k }) : undefined,
      contours: s.contours.map((c) => ({ start: pt(c.start), segs: c.segs.map((g) => g.l ? { l: pt(g.l) } : { c: g.c.map((v) => v * k) }) }))
    }));
  }

  // ---------------- 1. edge-preserving smoothing ----------------
  function snnFilter(src, w, h) {
    const out = new Uint8ClampedArray(src);
    if (w < 3 || h < 3) return out;
    const px = pixelWords(src), offs = [-w * 4, w * 4, -4, 4, -w * 4 - 4, w * 4 + 4, -w * 4 + 4, w * 4 - 4];
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x, v = px[i];
        // inside flat paint the mean is the pixel's own colour
        if (px[i - 1] === v && px[i + 1] === v && px[i - w] === v && px[i + w] === v &&
          px[i - w - 1] === v && px[i - w + 1] === v && px[i + w - 1] === v && px[i + w + 1] === v) continue;
        const c = i * 4;
        if (src[c + 3] < 128) continue;
        const r0 = src[c], g0 = src[c + 1], b0 = src[c + 2];
        let r = r0, g = g0, b = b0;
        for (let k = 0; k < 8; k += 2) {
          const p = c + offs[k], q = c + offs[k + 1];
          const dp = Math.abs(r0 - src[p]) + Math.abs(g0 - src[p + 1]) + Math.abs(b0 - src[p + 2]);
          const dq = Math.abs(r0 - src[q]) + Math.abs(g0 - src[q + 1]) + Math.abs(b0 - src[q + 2]);
          const pick = dp <= dq ? p : q;
          r += src[pick]; g += src[pick + 1]; b += src[pick + 2];
        }
        out[c] = r / 5; out[c + 1] = g / 5; out[c + 2] = b / 5;
      }
    }
    return out;
  }

  // ---------------- 2. clustering ----------------
  // "Real share" means at least 1% of the picture, held mostly in one sharp histogram peak, so the
  // steps of a smooth gradient (spread thinly over many bins) still merge as before.
  const BIG_SHARE = 0.01, KEEP_D2 = 9 * 9 * 0.6, PEAK_SHARE = 0.5;
  // On a clean picture a bin whose pixels are all one exact colour is flat paint, however small its share
  // (a pale snow cap on a pale sky): it keeps its own colour if it is at least FLAT_D2 from every other colour.
  // FLAT_VAR is the largest spread (variance summed over r, g, b) that still counts as one exact colour.
  // FLAT_MIN: fewest pixels for such a colour (on a small icon a few pixels of one exact blend are not paint)
  const FLAT_D2 = 5 * 5 * 0.6, FLAT_VAR = 5, FLAT_MIN = 48;
  function buildBins(data, n) {
    const count = new Uint32Array(32768), sr = new Float64Array(32768), sg = new Float64Array(32768), sb = new Float64Array(32768), sq = new Float64Array(32768);
    let opaque = 0;
    const px = pixelWords(data);
    for (let i = 0; i < n;) {
      // whole runs of one colour at a time
      const s = i, v = px[i++];
      while (i < n && px[i] === v) i++;
      const p = s * 4, m = i - s;
      if (data[p + 3] < 128) continue;
      const r = data[p], g = data[p + 1], b = data[p + 2];
      const k = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
      count[k] += m; sr[k] += r * m; sg[k] += g * m; sb[k] += b * m; sq[k] += (r * r + g * g + b * b) * m; opaque += m;
    }
    const keys = [], cols = [], wts = [], peak = [], flat = [];
    for (let k = 0; k < 32768; k++) {
      if (!count[k]) continue;
      keys.push(k); wts.push(count[k]);
      cols.push([sr[k] / count[k], sg[k] / count[k], sb[k] / count[k]]);
      const mr = sr[k] / count[k], mg = sg[k] / count[k], mb = sb[k] / count[k];
      flat.push(sq[k] / count[k] - mr * mr - mg * mg - mb * mb <= FLAT_VAR);
      // how much of the nearby colour mass sits in this one bin: high for flat paint (even with
      // anti-aliasing or JPEG noise around it), low for a step inside a smooth gradient
      const r5 = k >> 10, g5 = (k >> 5) & 31, b5 = k & 31;
      // (a neighbour heavier than this bin means it is the shoulder of another colour: no peak;
      // lighter neighbours are the spread around this one)
      let around = count[k], top = true;
      for (let dr = -1; dr <= 1; dr++) for (let dg = -1; dg <= 1; dg++) for (let db = -1; db <= 1; db++) {
        const r = r5 + dr, g = g5 + dg, b = b5 + db;
        if ((!dr && !dg && !db) || r < 0 || g < 0 || b < 0 || r > 31 || g > 31 || b > 31) continue;
        const nk = (r << 10) | (g << 5) | b, c = count[nk];
        if (!c) continue;
        // only a neighbour with nearly this colour is part of the same paint
        const dr0 = sr[nk] / c - sr[k] / count[k], dg0 = sg[nk] / c - sg[k] / count[k], db0 = sb[nk] / c - sb[k] / count[k];
        if (dr0 * dr0 * 0.3 + dg0 * dg0 * 0.59 + db0 * db0 * 0.11 >= KEEP_D2) continue;
        if (c > count[k]) top = false; else around += c;
      }
      peak.push(top ? count[k] / around : 0);
    }
    return { keys, cols, wts, peak, flat, opaque };
  }
  function kmeans(bins, centers, iters) {
    const { cols, wts } = bins;
    for (let it = 0; it < iters; it++) {
      const acc = centers.map(() => [0, 0, 0, 0]);
      for (let i = 0; i < cols.length; i++) {
        const j = nearest(cols[i], centers), w = wts[i], c = cols[i], a = acc[j];
        a[0] += c[0] * w; a[1] += c[1] * w; a[2] += c[2] * w; a[3] += w;
      }
      let moved = 0;
      for (let j = 0; j < centers.length; j++) {
        const a = acc[j];
        if (!a[3]) continue;
        const nc = [a[0] / a[3], a[1] / a[3], a[2] / a[3]];
        moved += distC(nc, centers[j]); centers[j] = nc;
      }
      if (moved < 0.25) break;
    }
    return centers;
  }
  // Two colours that each cover a real share of the picture are different paint, not noise or an
  // anti-aliasing blend, even when they are close (white next to a pale tint): they stay apart
  // unless they are nearly identical.
  // per centre: is it solid paint, i.e. a big colour whose single largest bin is a sharp peak
  function solidCenters(bins, centers) {
    const wt = new Array(centers.length).fill(0), top = new Array(centers.length).fill(-1);
    for (let i = 0; i < bins.cols.length; i++) {
      const j = nearest(bins.cols[i], centers);
      wt[j] += bins.wts[i];
      if (top[j] < 0 || bins.wts[i] > bins.wts[top[j]]) top[j] = i;
    }
    const big = Math.max(1, bins.opaque * BIG_SHARE), small = minColour(bins);
    const solid = wt.map((w, j) => w >= big && top[j] >= 0 && bins.peak[top[j]] >= PEAK_SHARE && bins.wts[top[j]] >= 0.3 * w);
    solid.flat = wt.map((w, j) => flatOk && top[j] >= 0 && bins.flat[top[j]] && bins.wts[top[j]] >= Math.max(small, FLAT_MIN) && bins.wts[top[j]] >= 0.3 * w);
    return solid;
  }
  function mergeClose(bins, centers, thr) {
    let changed = true;
    while (changed && centers.length > 1) {
      changed = false;
      const solid = solidCenters(bins, centers);
      outer: for (let a = 0; a < centers.length; a++) {
        for (let b = a + 1; b < centers.length; b++) {
          const d = distC(centers[a], centers[b]);
          if (d < thr && (d < KEEP_D2 || !solid[a] || !solid[b]) && (d < FLAT_D2 || !solid.flat[a] || !solid.flat[b])) {
            centers[a] = [(centers[a][0] + centers[b][0]) / 2, (centers[a][1] + centers[b][1]) / 2, (centers[a][2] + centers[b][2]) / 2];
            centers.splice(b, 1); changed = true; break outer;
          }
        }
      }
    }
    return kmeans(bins, centers, 4);
  }
  const SPARE_D2 = 16 * 16 * 0.6, SPARE_POOL = 1.5;
  // small but real color regions are kept: a color needs only 0.08% of the picture to stand alone
  function minColour(bins) { return Math.max(4, bins.opaque * 0.0008); }
  function autoPalette(bins) {
    const order = bins.cols.map((_, i) => i).sort((a, b) => bins.wts[b] - bins.wts[a]);
    const minCount = minColour(bins);
    const mergeD = 30 * 30 * 0.6;
    const centers = [], weights = [], spare = [];
    const join = (j, c, w) => {
      const tw = weights[j] + w;
      centers[j] = [(centers[j][0] * weights[j] + c[0] * w) / tw, (centers[j][1] * weights[j] + c[1] * w) / tw, (centers[j][2] * weights[j] + c[2] * w) / tw];
      weights[j] = tw;
    };
    for (const i of order) {
      const c = bins.cols[i], w = bins.wts[i];
      let j = -1, bd = Infinity;
      for (let q = 0; q < centers.length; q++) { const d = distC(c, centers[q]); if (d < bd) { bd = d; j = q; } }
      const ownColor = (w >= bins.opaque * BIG_SHARE && bins.peak[i] >= PEAK_SHARE && bd >= KEEP_D2) ||
        (flatOk && w >= Math.max(minCount, FLAT_MIN) && bins.flat[i] && bd >= FLAT_D2);
      if (j >= 0 && w < minCount && bd >= mergeD && centers.length < 32) spare.push(i);
      else if (j >= 0 && ((bd < mergeD && !ownColor) || w < minCount || centers.length >= 32)) join(j, c, w);
      else { centers.push(c.slice()); weights.push(w); }
    }
    // Blur and JPEG spread a small patch of paint over many faint bins, each too small to count.
    // Far-off small bins are pooled by colour; a pool big enough and far from every colour found
    // becomes a colour of its own (a pool that is only an edge blend is dropped again by blendCenters). The rest join their nearest colour.
    const pools = [];
    for (const i of spare) {
      const c = bins.cols[i], w = bins.wts[i];
      let pj = -1, pd = SPARE_D2;
      for (let q = 0; q < pools.length; q++) { const d = distC(c, pools[q].c); if (d < pd) { pd = d; pj = q; } }
      if (pj < 0) pools.push({ c: c.slice(), w, items: [i] });
      else { const P = pools[pj], tw = P.w + w; P.c = P.c.map((v, k) => (v * P.w + c[k] * w) / tw); P.w = tw; P.items.push(i); }
    }
    for (const P of pools) {
      let far = centers.length < 32 && P.w >= minCount * SPARE_POOL;
      for (let q = 0; far && q < centers.length; q++) if (distC(P.c, centers[q]) < mergeD) far = false;
      if (far) { centers.push(P.c); weights.push(P.w); continue; }
      for (const i of P.items) join(nearest(bins.cols[i], centers), bins.cols[i], bins.wts[i]);
    }
    return mergeClose(bins, kmeans(bins, centers, 6), 24 * 24 * 0.6);
  }
  // A blurred or JPEG picture has a band of in-between colour along every edge. When that band is wide
  // enough it becomes a palette colour of its own and is traced as thin slivers. A colour is such a
  // blend when it lies between two other palette colours and almost none of its pixels has its own
  // colour all around it (radius 2): it is dropped, and its pixels go to the nearest remaining colour.
  const BLEND_INTERIOR = 0.12, BLEND_OFF = 14 * 14 * 0.6, BLEND_EARLY_BLUR = 0.5;
  function blendCenters(labels, w, h, centers, solid) {
    const K = centers.length, cnt = new Float64Array(K), inner = new Float64Array(K);
    if (solid.every(Boolean)) return new Set();
    for (let y = 2; y < h - 2; y++) for (let x = 2; x < w - 2; x++) {
      const i = y * w + x, l = labels[i];
      if (l >= K || solid[l]) continue;
      cnt[l]++;
      if (labels[i - 2] === l && labels[i + 2] === l && labels[i - 2 * w] === l && labels[i + 2 * w] === l &&
        labels[i - 1 - w] === l && labels[i + 1 - w] === l && labels[i - 1 + w] === l && labels[i + 1 + w] === l) inner[l]++;
    }
    const drop = new Set();
    for (let c = 0; c < K; c++) {
      if (solid[c] || !cnt[c] || inner[c] > BLEND_INTERIOR * cnt[c]) continue;
      const P = centers[c];
      search: for (let a = 0; a < K; a++) for (let b = a + 1; b < K; b++) {
        if (a === c || b === c || drop.has(a) || drop.has(b)) continue;
        const A = centers[a], B = centers[b], ab = [B[0] - A[0], B[1] - A[1], B[2] - A[2]];
        const L = ab[0] * ab[0] + ab[1] * ab[1] + ab[2] * ab[2];
        if (!L) continue;
        const t = ((P[0] - A[0]) * ab[0] + (P[1] - A[1]) * ab[1] + (P[2] - A[2]) * ab[2]) / L;
        if (t < 0.12 || t > 0.88) continue;
        if (distC(P, [A[0] + ab[0] * t, A[1] + ab[1] * t, A[2] + ab[2] * t]) < BLEND_OFF) { drop.add(c); break search; }
      }
    }
    return drop;
  }
  function fixedPalette(bins, k) {
    const { cols, wts } = bins;
    if (!cols.length) return [[0, 0, 0]];
    let first = 0;
    for (let i = 1; i < wts.length; i++) if (wts[i] > wts[first]) first = i;
    const centers = [cols[first].slice()];
    const dmin = cols.map((c) => distC(c, centers[0]));
    while (centers.length < k && centers.length < cols.length) {
      let bi = -1, bs = -1;
      for (let i = 0; i < cols.length; i++) { const s = dmin[i] * Math.sqrt(wts[i]); if (s > bs) { bs = s; bi = i; } }
      if (bs <= 0) break;
      centers.push(cols[bi].slice());
      for (let i = 0; i < cols.length; i++) dmin[i] = Math.min(dmin[i], distC(cols[i], cols[bi]));
    }
    return kmeans(bins, centers, 12);
  }

  // ---------------- 3. de-haloing ----------------
  // A pixel on a thin strip of its own color, whose cluster color lies between two neighbouring
  // colors (an anti-aliasing blend), is given to the nearer of those two colors.
  function dehalo(labels, data, w, h, centers, passes) {
    const n = w * h, K = centers.length;
    // which cluster colors sit between which pairs: between[l][a*K+b] -> t (0..1) or -1
    const between = [];
    for (let l = 0; l < K; l++) {
      const row = new Float32Array(K * K).fill(-1);
      for (let a = 0; a < K; a++) for (let b = a + 1; b < K; b++) {
        if (a === l || b === l) continue;
        const A = centers[a], B = centers[b], C = centers[l];
        const ab = [B[0] - A[0], B[1] - A[1], B[2] - A[2]];
        const L2 = ab[0] * ab[0] + ab[1] * ab[1] + ab[2] * ab[2];
        if (L2 < 900) continue;
        const t = ((C[0] - A[0]) * ab[0] + (C[1] - A[1]) * ab[1] + (C[2] - A[2]) * ab[2]) / L2;
        if (t < 0.06 || t > 0.94) continue;
        const px = A[0] + ab[0] * t - C[0], py = A[1] + ab[1] * t - C[1], pz = A[2] + ab[2] * t - C[2];
        if (px * px + py * py + pz * pz > L2 * 0.06) continue; // C is not on the A-B blend line
        row[a * K + b] = t; row[b * K + a] = 1 - t;
      }
      between.push(row);
    }
    const isBlend = between.map((row) => row.some((t) => t >= 0));
    if (!isBlend.some(Boolean)) return;
    const cnt = new Int32Array(256), seen = [];
    let src = labels, dst = new Uint8Array(n);
    for (let pass = 0; pass < passes; pass++) {
      dst.set(src);
      let changed = 0;
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const i = y * w + x, l = src[i];
          if (l === TRANSPARENT || !isBlend[l]) continue;
          // fast path: pixels deep inside a region
          if (x > 0 && x < w - 1 && y > 0 && y < h - 1 && src[i - 1] === l && src[i + 1] === l && src[i - w] === l && src[i + w] === l
            && src[i - w - 1] === l && src[i - w + 1] === l && src[i + w - 1] === l && src[i + w + 1] === l) continue;
          seen.length = 0;
          let same = 0;
          for (let dy = -1; dy <= 1; dy++) {
            const yy = y + dy; if (yy < 0 || yy >= h) continue;
            for (let dx = -1; dx <= 1; dx++) {
              if (!dx && !dy) continue;
              const xx = x + dx; if (xx < 0 || xx >= w) continue;
              const q = src[yy * w + xx];
              if (q === l) { same++; continue; }
              if (q === TRANSPARENT) continue;
              if (!cnt[q]) seen.push(q);
              cnt[q]++;
            }
          }
          if (same <= 4 && seen.length >= 2) {
            let best = -1, bestScore = -1;
            const row = between[l];
            for (let s = 0; s < seen.length; s++) for (let r = s + 1; r < seen.length; r++) {
              const a = seen[s], b = seen[r];
              const t = row[a * K + b];
              if (t < 0) continue;
              const score = cnt[a] + cnt[b];
              if (score > bestScore) {
                bestScore = score;
                // pick the side the actual pixel color is closest to
                const p = i * 4, pc = [data[p], data[p + 1], data[p + 2]];
                best = dist2(pc, centers[a]) <= dist2(pc, centers[b]) ? a : b;
              }
            }
            if (best >= 0) { dst[i] = best; changed++; }
          }
          for (const q of seen) cnt[q] = 0;
        }
      }
      const t = src; src = dst; dst = t === labels ? new Uint8Array(n) : t;
      if (!changed) break;
    }
    if (src !== labels) labels.set(src);
  }

  // ---------------- 3b. blend colours of blurred pictures ----------------
  // On a blurred photo or scan, every edge between two paints passes through in-between colours,
  // and a thin line (a 2 px window frame) never reaches its own paint at all. Those in-between
  // colours become palette entries of their own and come out as slivers along edges and as frames
  // in the wrong colour. A palette colour that lies between two others and only appears in thin
  // strips is such a blend: each of its pixels goes to one of the two paints. With only one of
  // them nearby (a thin pale line on green), it takes the other, which restores the line; with
  // both nearby (the edge of a window), it takes the one its own colour is closer to.
  function unblend(labels, data, w, h, centers, blur) {
    const K = centers.length, n = w * h;
    if (K < 3 || blur <= 0) return 0;
    const area = new Int32Array(K), edge = new Int32Array(K);
    const nb = Array.from({ length: K }, () => new Int32Array(K));
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
      const i = y * w + x, l = labels[i];
      if (l === TRANSPARENT) continue;
      area[l]++;
      let border = false;
      for (const j of [i - 1, i + 1, i - w, i + w]) { const q = labels[j]; if (q !== l && q !== TRANSPARENT) { border = true; nb[l][q]++; } }
      if (border) edge[l]++;
    }
    let moved = 0;
    for (let c = 0; c < K; c++) {
      if (!area[c] || edge[c] < UNBLEND_THIN * area[c]) continue; // a real region, not a strip
      // its two most frequent neighbours, and is it a blend of them?
      let a = -1, b = -1;
      for (let q = 0; q < K; q++) { if (q === c) continue; if (a < 0 || nb[c][q] > nb[c][a]) { b = a; a = q; } else if (b < 0 || nb[c][q] > nb[c][b]) b = q; }
      if (a < 0 || b < 0 || !nb[c][b]) continue;
      const A = centers[a], B = centers[b], C = centers[c];
      const d = [B[0] - A[0], B[1] - A[1], B[2] - A[2]], L2 = d[0] * d[0] + d[1] * d[1] + d[2] * d[2];
      if (L2 < 60 * 60) continue;
      const t = ((C[0] - A[0]) * d[0] + (C[1] - A[1]) * d[1] + (C[2] - A[2]) * d[2]) / L2;
      if (t < 0.1 || t > 0.9) continue;
      const o0 = A[0] + d[0] * t - C[0], o1 = A[1] + d[1] * t - C[1], o2 = A[2] + d[2] * t - C[2];
      if (o0 * o0 + o1 * o1 + o2 * o2 > L2 * 0.08) continue; // not on the A-B line
      const src = labels.slice();
      const segOff2 = (px, P, Q) => {
        const u0 = Q[0] - P[0], u1 = Q[1] - P[1], u2 = Q[2] - P[2], uL2 = u0 * u0 + u1 * u1 + u2 * u2;
        if (uL2 < 900) return Infinity;
        const s = Math.max(0, Math.min(1, ((px[0] - P[0]) * u0 + (px[1] - P[1]) * u1 + (px[2] - P[2]) * u2) / uL2));
        return s < 0.12 ? Infinity : dist2(px, [P[0] + u0 * s, P[1] + u1 * s, P[2] + u2 * s]);
      };
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const i = y * w + x;
        if (src[i] !== c) continue;
        let seeA = false, seeB = false;
        const others = [];
        for (let dy = -2; dy <= 2; dy++) {
          const yy = y + dy; if (yy < 0 || yy >= h) continue;
          for (let dx = -2; dx <= 2; dx++) {
            const xx = x + dx; if (xx < 0 || xx >= w) continue;
            const q = src[yy * w + xx];
            if (q === a) seeA = true; else if (q === b) seeB = true;
            else if (q !== c && q !== TRANSPARENT && others.indexOf(q) < 0) others.push(q);
          }
        }
        let to;
        const p = i * 4, px0 = [data[p], data[p + 1], data[p + 2]];
        if (others.length) {
          // a third colour is nearby (red text next to the blend): take the closest colour present
          let bd = Infinity;
          for (const q of others.concat(seeA ? [a] : [], seeB ? [b] : [])) { const dq = dist2(px0, centers[q]); if (dq < bd) { bd = dq; to = q; } }
        } else if (seeA !== seeB) {
          const bg = seeA ? a : b, opp = seeA ? b : a, BG = centers[bg];
          let bestQ = opp, bestD = segOff2(px0, BG, centers[opp]);
          for (let q = 0; q < K; q++) {
            if (q === a || q === b || q === c || !area[q] || edge[q] >= UNBLEND_THIN * area[q]) continue;
            const dq = segOff2(px0, BG, centers[q]);
            if (dq < bestD) { bestD = dq; bestQ = q; }
          }
          to = bestQ === opp ? opp : (dist2(px0, centers[bestQ]) <= dist2(px0, BG) ? bestQ : bg);
        } else {
          const tt = ((px0[0] - A[0]) * d[0] + (px0[1] - A[1]) * d[1] + (px0[2] - A[2]) * d[2]) / L2;
          to = tt < 0.5 ? a : b;
        }
        labels[i] = to; moved++;
      }
    }
    return moved;
  }

  // ---------------- 4. edge vote (v2) ----------------
  // Smooths ragged borders: a pixel with at most 2 same-colored neighbours joins the color that
  // surrounds it (5+ of 8 neighbours, or 4+ when its own color is closer to that one).
  // only specks this small (in source px²) get the looser, smoother fit; letters, windows and
  // icon details are larger and must keep their straight sides and corners
  const SMALL_AREA = 40;
  function edgeVote(labels, data, w, h, centers, passes) {
    const n = w * h, cnt = new Int32Array(256), seen = [];
    const src = new Uint8Array(n);
    for (let pass = 0; pass < passes; pass++) {
      src.set(labels);
      let changed = 0;
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const i = y * w + x, l = src[i];
        if (l === TRANSPARENT || l === OUTSIDE) continue;
        // three direct neighbours of its own colour: it stays (most pixels end here)
        if ((x > 0 && src[i - 1] === l ? 1 : 0) + (x < w - 1 && src[i + 1] === l ? 1 : 0) + (y > 0 && src[i - w] === l ? 1 : 0) + (y < h - 1 && src[i + w] === l ? 1 : 0) > 2) continue;
        seen.length = 0;
        let same = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const yy = y + dy; if (yy < 0 || yy >= h) continue;
          for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue;
            const xx = x + dx; if (xx < 0 || xx >= w) continue;
            const q = src[yy * w + xx];
            if (q === l) { same++; continue; }
            if (q === TRANSPARENT || q === OUTSIDE) continue;
            if (!cnt[q]) seen.push(q);
            cnt[q]++;
          }
        }
        if (same <= 2 && seen.length) {
          let top = seen[0];
          for (const q of seen) if (cnt[q] > cnt[top]) top = q;
          let move = cnt[top] >= 5;
          if (!move && cnt[top] >= 4) {
            const p = i * 4, pc = [data[p], data[p + 1], data[p + 2]];
            move = dist2(pc, centers[top]) < dist2(pc, centers[l]);
          }
          if (move) { labels[i] = top; changed++; }
        }
        for (const q of seen) cnt[q] = 0;
      }
      if (!changed) break;
    }
  }

  // ---------------- 5. speck removal ----------------
  // Returns true when comp then holds the numbered regions of the final labels, as labelComponents gives them.
  function removeSpecks(labels, w, h, minArea, comp, queue) {
    if (minArea <= 1) return false;
    const n = w * h;
    for (let pass = 0; pass < 2; pass++) {
      comp.fill(-1);
      let id = 0, merged = 0;
      for (let s = 0; s < n; s++) {
        if (comp[s] !== -1) continue;
        const size = floodRuns(labels, w, h, comp, queue, s, id);
        if (size < minArea) {
          // a speck: list its pixels (nearest first) and count the colours along its border
          const lab = labels[s];
          let head = 0, tail = 0;
          queue[tail++] = s; comp[s] = -2;
          while (head < tail) {
            const p = queue[head++], x = p % w;
            if (x > 0 && comp[p - 1] === id) { comp[p - 1] = -2; queue[tail++] = p - 1; }
            if (x < w - 1 && comp[p + 1] === id) { comp[p + 1] = -2; queue[tail++] = p + 1; }
            if (p >= w && comp[p - w] === id) { comp[p - w] = -2; queue[tail++] = p - w; }
            if (p < n - w && comp[p + w] === id) { comp[p + w] = -2; queue[tail++] = p + w; }
          }
          const votes = new Map();
          const vote = (q) => { const l = labels[q]; if (l !== lab) votes.set(l, (votes.get(l) || 0) + 1); };
          for (let m = 0; m < tail; m++) {
            const p = queue[m], x = p % w;
            if (x > 0) vote(p - 1);
            if (x < w - 1) vote(p + 1);
            if (p >= w) vote(p - w);
            if (p < n - w) vote(p + w);
          }
          let best = -1, bv = 0;
          votes.forEach((v, k) => { if (v > bv) { bv = v; best = k; } });
          if (best >= 0) { for (let m = 0; m < tail; m++) labels[queue[m]] = best; merged++; }
        }
        id++;
      }
      if (!merged) return true;
    }
    return false;
  }
  // Gives id to the 4-connected region of one label that holds pixel s, whole pixel runs at a time,
  // and returns its size. Pixels whose comp is not -1 are left alone. stack: scratch, one slot per run.
  function floodRuns(labels, w, h, comp, stack, s, id) {
    const lab = labels[s];
    let size = 0, top = 0;
    const open = (p) => {
      const row = p - p % w, end = row + w;
      let a = p, b = p + 1;
      while (a > row && comp[a - 1] === -1 && labels[a - 1] === lab) a--;
      while (b < end && comp[b] === -1 && labels[b] === lab) b++;
      comp.fill(id, a, b);
      stack[top++] = a;
      size += b - a;
      return b;
    };
    open(s);
    while (top) {
      const a = stack[--top], end = a - a % w + w;
      let b = a + 1;
      while (b < end && comp[b] === id) b++;
      if (a >= w) for (let q = a - w; q < b - w; q++) if (labels[q] === lab && comp[q] === -1) q = open(q);
      if (b <= (h - 1) * w) for (let q = a + w; q < b + w; q++) if (labels[q] === lab && comp[q] === -1) q = open(q);
    }
    return size;
  }

  function labelComponents(labels, w, h, comp, queue, onlyMask) {
    const n = w * h;
    comp.fill(-1);
    let id = 0;
    for (let s = 0; s < n; s++) {
      if (comp[s] !== -1 || (onlyMask && !onlyMask[s])) continue;
      floodRuns(labels, w, h, comp, queue, s, id++);
    }
    return id;
  }

  // ---------------- boundary walking ----------------
  const DX = [1, 0, -1, 0], DY = [0, 1, 0, -1];
  // Directed unit edges with the region on the right. Bits per grid vertex: 1 right, 2 down, 4 left, 8 up.
  function buildEdges(labels, w, h) {
    const W = w + 1, ed = new Uint8Array(W * (h + 1));
    // each side between two cells is visited once and gives one edge to each of them
    for (let y = 0; y <= h; y++) {
      const row = y * w, v = y * W, rim = y === 0 || y === h;
      for (let x = 0; x < w; x++) if (rim || labels[row + x - w] !== labels[row + x]) {
        if (y < h) ed[v + x] |= 1;
        if (y > 0) ed[v + x + 1] |= 4;
      }
      if (y === h) break;
      ed[v + W] |= 8; ed[v + w] |= 2;
      for (let x = 1; x < w; x++) if (labels[row + x - 1] !== labels[row + x]) { ed[v + x] |= 2; ed[v + W + x] |= 8; }
    }
    return ed;
  }
  // Walks every loop. At each vertex the turn is fixed by the grid (right, straight, left), which keeps
  // diagonally touching cells apart and ends the loop exactly when it returns to its first edge.
  function walkLoops(ed, w, h, onLoop) {
    const W = w + 1, orig = ed.slice();
    let buf = new Int32Array(1024);
    for (let v0 = 0; v0 < ed.length; v0++) {
      while (ed[v0]) {
        let d = ed[v0] & 1 ? 0 : ed[v0] & 2 ? 1 : ed[v0] & 4 ? 2 : 3;
        let v = v0, x = v % W, y = (v / W) | 0, n = 0;
        const rx = d === 0 ? x : d === 1 ? x - 1 : d === 2 ? x - 1 : x;
        const ry = d === 0 ? y : d === 1 ? y : d === 2 ? y - 1 : y - 1;
        for (;;) {
          if (n >= buf.length) { const nb = new Int32Array(buf.length * 2); nb.set(buf); buf = nb; }
          buf[n++] = v;
          ed[v] &= ~(1 << d);
          x += DX[d]; y += DY[d]; v = y * W + x;
          const oe = orig[v], r = (d + 1) & 3, l = (d + 3) & 3;
          const nd = oe & (1 << r) ? r : oe & (1 << d) ? d : oe & (1 << l) ? l : -1;
          if (nd < 0 || !(ed[v] & (1 << nd))) break;
          d = nd;
        }
        onLoop(buf, n, rx, ry);
      }
    }
  }

  // ---------------- 7. curve fitting ----------------
  function norm(x, y) { const l = Math.hypot(x, y) || 1; return [x / l, y / l]; }
  function bez(p, t) {
    const mt = 1 - t, a = mt * mt * mt, b = 3 * mt * mt * t, c = 3 * mt * t * t, d = t * t * t;
    return [a * p[0] + b * p[2] + c * p[4] + d * p[6], a * p[1] + b * p[3] + c * p[5] + d * p[7]];
  }
  function chordParams(X, Y, first, last) {
    const u = [0];
    for (let i = first + 1; i <= last; i++) u.push(u[u.length - 1] + Math.hypot(X[i] - X[i - 1], Y[i] - Y[i - 1]));
    const tot = u[u.length - 1] || 1;
    return u.map((v) => v / tot);
  }
  function generate(X, Y, first, last, u, t1, t2) {
    const p0 = [X[first], Y[first]], p3 = [X[last], Y[last]];
    let c00 = 0, c01 = 0, c11 = 0, x0 = 0, x1 = 0;
    for (let i = 0; i < u.length; i++) {
      const t = u[i], mt = 1 - t;
      const b0 = mt * mt * mt, b1 = 3 * mt * mt * t, b2 = 3 * mt * t * t, b3 = t * t * t;
      const a1x = t1[0] * b1, a1y = t1[1] * b1, a2x = t2[0] * b2, a2y = t2[1] * b2;
      c00 += a1x * a1x + a1y * a1y; c01 += a1x * a2x + a1y * a2y; c11 += a2x * a2x + a2y * a2y;
      const tx = X[first + i] - (p0[0] * (b0 + b1) + p3[0] * (b2 + b3));
      const ty = Y[first + i] - (p0[1] * (b0 + b1) + p3[1] * (b2 + b3));
      x0 += a1x * tx + a1y * ty; x1 += a2x * tx + a2y * ty;
    }
    const det = c00 * c11 - c01 * c01;
    let al = det ? (x0 * c11 - x1 * c01) / det : 0, ar = det ? (c00 * x1 - c01 * x0) / det : 0;
    const segLen = Math.hypot(p3[0] - p0[0], p3[1] - p0[1]), eps = 1e-6 * segLen;
    if (al < eps || ar < eps || al > segLen * 1.5 || ar > segLen * 1.5) { al = ar = segLen / 3; }
    return [p0[0], p0[1], p0[0] + t1[0] * al, p0[1] + t1[1] * al, p3[0] + t2[0] * ar, p3[1] + t2[1] * ar, p3[0], p3[1]];
  }
  function maxError(X, Y, first, last, b, u) {
    let md = 0, split = (first + last) >> 1;
    for (let i = first + 1; i < last; i++) {
      const p = bez(b, u[i - first]);
      const d = (p[0] - X[i]) ** 2 + (p[1] - Y[i]) ** 2;
      if (d >= md) { md = d; split = i; }
    }
    // also check between samples so a curve cannot bulge away from the outline
    for (let i = first; i < last; i++) {
      const tm = (u[i - first] + u[i + 1 - first]) / 2, p = bez(b, tm);
      const mx = (X[i] + X[i + 1]) / 2, my = (Y[i] + Y[i + 1]) / 2;
      const d = ((p[0] - mx) ** 2 + (p[1] - my) ** 2) * 0.8;
      if (d > md) { md = d; split = Math.min(last - 1, Math.max(first + 1, i)); }
    }
    return [md, split];
  }
  function reparam(X, Y, first, u, b) {
    return u.map((t, i) => {
      const P0 = X[first + i], P1 = Y[first + i], mt = 1 - t, q = bez(b, t);
      const q1x = 3 * (mt * mt * (b[2] - b[0]) + 2 * mt * t * (b[4] - b[2]) + t * t * (b[6] - b[4]));
      const q1y = 3 * (mt * mt * (b[3] - b[1]) + 2 * mt * t * (b[5] - b[3]) + t * t * (b[7] - b[5]));
      const q2x = 6 * (mt * (b[4] - 2 * b[2] + b[0]) + t * (b[6] - 2 * b[4] + b[2]));
      const q2y = 6 * (mt * (b[5] - 2 * b[3] + b[1]) + t * (b[7] - 2 * b[5] + b[3]));
      const num = (q[0] - P0) * q1x + (q[1] - P1) * q1y;
      const den = q1x * q1x + q1y * q1y + (q[0] - P0) * q2x + (q[1] - P1) * q2y;
      return Math.min(1, Math.max(0, den ? t - num / den : t));
    });
  }
  function lineFits(X, Y, first, last, tol2) {
    const x0 = X[first], y0 = Y[first], dx = X[last] - x0, dy = Y[last] - y0, L2 = dx * dx + dy * dy;
    if (!L2) return false;
    for (let i = first + 1; i < last; i++) {
      const cr = (X[i] - x0) * dy - (Y[i] - y0) * dx;
      if ((cr * cr) / L2 > tol2 * 0.3) return false;
      const t = ((X[i] - x0) * dx + (Y[i] - y0) * dy) / L2;
      if (t < -0.05 || t > 1.05) return false;
    }
    return true;
  }
  function fitCubic(X, Y, first, last, t1, t2, err, out, depth, lineErr) {
    const n = last - first + 1;
    if (n < 2) return;
    if (lineFits(X, Y, first, last, lineErr || err)) {
      // Lines get a looser tolerance than curves on the 4x rebuild (lineErr > err). A piece of a run
      // that had to be split lies on a curve, so there it stays a curve that follows the tangents at
      // its ends: as a line it left a kink at each end, and gentle curves became polylines.
      if (depth > 0 && n > 2 && lineErr > err) { const b = generate(X, Y, first, last, chordParams(X, Y, first, last), t1, t2); if (maxError(X, Y, first, last, b, chordParams(X, Y, first, last))[0] < err) { out.push({ c: b.slice(2) }); return; } }
      out.push({ l: [X[last], Y[last]] }); return;
    }
    if (n === 2) {
      const d = Math.hypot(X[last] - X[first], Y[last] - Y[first]) / 3;
      out.push({ c: [X[first] + t1[0] * d, Y[first] + t1[1] * d, X[last] + t2[0] * d, Y[last] + t2[1] * d, X[last], Y[last]] });
      return;
    }
    let u = chordParams(X, Y, first, last);
    let b = generate(X, Y, first, last, u, t1, t2);
    let [md, split] = maxError(X, Y, first, last, b, u);
    if (md < err) { out.push({ c: b.slice(2) }); return; }
    if (md < err * 9) {
      for (let it = 0; it < 6; it++) {
        u = reparam(X, Y, first, u, b);
        b = generate(X, Y, first, last, u, t1, t2);
        [md, split] = maxError(X, Y, first, last, b, u);
        if (md < err) { out.push({ c: b.slice(2) }); return; }
      }
    }
    if (depth > 20 || n < 4) { out.push({ c: b.slice(2) }); return; }
    split = Math.min(last - 1, Math.max(first + 1, split));
    const tc = norm(X[split - 1] - X[split + 1], Y[split - 1] - Y[split + 1]);
    fitCubic(X, Y, first, split, t1, tc, err, out, depth + 1, lineErr);
    fitCubic(X, Y, split, last, [-tc[0], -tc[1]], t2, err, out, depth + 1, lineErr);
  }
  function endTangent(X, Y, from, step, other) {
    const k = Math.min(3, Math.abs(other - from));
    const j = from + step * Math.max(1, k);
    return norm(X[j] - X[from], Y[j] - Y[from]);
  }

  // Corners on a pixel outline: a wide-window test for ordinary corners and a narrow one for sharp tips.
  function findCorners(px, py, n, closed, settings) {
    const isC = new Uint8Array(n);
    if (n < 3) return isC;
    const sc = settings.scale || 1, ns = n / sc;
    const extra = closed ? (ns < 40 ? 38 : ns < 90 ? 22 : ns < 160 ? 10 : 0) : (ns < 12 ? 25 : 0);
    // small loops get a looser threshold, but never so loose that a right angle stops being a corner
    // (unless the user picked a corner setting softer than that)
    const deg = Math.min(settings.cornerDeg + extra, Math.max(settings.cornerDeg, RIGHT_ANGLE_DEG));
    const thr = Math.cos(Math.min(170, deg) * Math.PI / 180);
    const tipThr = Math.cos(Math.min(175, Math.max(settings.cornerDeg + extra, 112)) * Math.PI / 180);
    // windows are measured in source pixels, so at 4x they span 4x as many outline vertices
    const kBig = (ns < 20 ? 2 : ns < 60 ? 3 : 4) * sc, kTip = 2 * sc;
    // non-maximum suppression only within half the measuring window: two real corners can be closer
    // than a full window (both ends of a 4 px letter stem), and a full-window rule kept just one
    const nBig = Math.max(1, kBig >> 1), nTip = Math.max(1, kTip >> 1);
    const at = (i) => closed ? (i + n) % n : Math.max(0, Math.min(n - 1, i));
    const cosAt = (i, k) => {
      const a = at(i - k), b = at(i + k);
      const ax = px[i] - px[a], ay = py[i] - py[a], bx = px[b] - px[i], by = py[b] - py[i];
      const la = Math.hypot(ax, ay), lb = Math.hypot(bx, by);
      return la && lb ? (ax * bx + ay * by) / (la * lb) : 1;
    };
    const big = new Float32Array(n), small = new Float32Array(n), turns = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      big[i] = cosAt(i, kBig); small[i] = cosAt(i, kTip);
      const a = at(i - 1), b = at(i + 1);
      turns[i] = (px[i] - px[a]) * (py[b] - py[i]) - (py[i] - py[a]) * (px[b] - px[i]) ? 1 : 0;
    }
    // only vertices where the outline actually turns can be corners, and only they may suppress a
    // neighbour: in a 2 px notch the sharpest reading sits mid-way along the flat end, which is no corner
    const lo = closed ? 0 : 1, hi = closed ? n : n - 1;
    for (let i = lo; i < hi; i++) {
      if (!turns[i]) continue;
      let hit = false;
      if (big[i] < thr) {
        hit = true;
        for (let j = -nBig; j <= nBig && hit; j++) { if (!j) continue; const q = at(i + j); if (!turns[q]) continue; if (big[q] < big[i] || (big[q] === big[i] && j < 0 && isC[q])) hit = false; }
      }
      if (!hit && small[i] < tipThr) {
        hit = true;
        for (let j = -nTip; j <= nTip && hit; j++) { if (!j) continue; const q = at(i + j); if (!turns[q]) continue; if (small[q] < small[i] || (small[q] === small[i] && j < 0 && isC[q])) hit = false; }
      }
      if (hit) isC[i] = 1;
    }
    return isC;
  }

  // Right angles between a horizontal and a vertical edge. The 4x rebuild rounds them off, and a small one
  // was then fitted as a curve that bent the straight edges beside it. If both edges are straight from
  // SQ_GAP to SQ_ARM source pixels away, the corner is where they meet. The idea that such edges must stay
  // straight comes from PolyFit (Dominici et al., SIGGRAPH 2020). Marks them in isC, returns { i, x, y }.
  const SQ_ARM = 3, SQ_GAP = 1.5;
  function squareCorners(px, py, n, closed, sc, isC) {
    const A = Math.round(SQ_ARM * sc), G = Math.round(SQ_GAP * sc), found = [];
    if (n < 2 * A + 2) return found;
    const at = (i) => (i + n) % n;
    // 1: the outline runs level from a to b, 2: it runs upright, 0: neither
    const run = (a, b) => {
      const dx = Math.abs(px[at(b)] - px[at(a)]), dy = Math.abs(py[at(b)] - py[at(a)]);
      return dx === b - a && !dy ? 1 : dy === b - a && !dx ? 2 : 0;
    };
    let best = null, last = -2;
    for (let i = closed ? 0 : A; i < (closed ? n : n - A); i++) {
      const u = run(i - A, i - G), v = u && run(i + G, i + A);
      if (!v || u === v) continue;
      const p = at(i - A), q = at(i + A), x = u === 1 ? px[q] : px[p], y = u === 1 ? py[p] : py[q];
      const d = Math.abs(px[i] - x) + Math.abs(py[i] - y);
      if (i - last > 1) found.push(best = { i, x, y, d }); // neighbours in a row see the same corner
      else if (d < best.d) Object.assign(best, { i, x, y, d });
      last = i;
    }
    for (const f of found) { for (let k = -G; k <= G; k++) isC[at(f.i + k)] = 0; isC[f.i] = 1; }
    return found;
  }

  function smoothOpen(xs, ys, iters) {
    const n = xs.length;
    if (n < 4) return;
    for (let it = 0; it < iters; it++) {
      let px = xs[0], py = ys[0];
      for (let i = 1; i < n - 1; i++) {
        const nx = (px + 2 * xs[i] + xs[i + 1]) / 4, ny = (py + 2 * ys[i] + ys[i + 1]) / 4;
        px = xs[i]; py = ys[i]; xs[i] = nx; ys[i] = ny;
      }
    }
  }
  function smoothClosed(xs, ys, iters) {
    const n = xs.length, tx = new Float64Array(n), ty = new Float64Array(n);
    for (let it = 0; it < iters; it++) {
      for (let i = 0; i < n; i++) {
        const a = (i - 1 + n) % n, b = (i + 1) % n;
        tx[i] = (xs[a] + 2 * xs[i] + xs[b]) / 4; ty[i] = (ys[a] + 2 * ys[i] + ys[b]) / 4;
      }
      for (let i = 0; i < n; i++) { xs[i] = tx[i]; ys[i] = ty[i]; }
    }
  }

  // Midpoints of the maximal straight pixel runs between vertex a and vertex b (indices may pass n).
  // On a stair-stepped edge these midpoints sit on the true edge line, unlike the step corners.
  function runMids(px, py, a, b, n, xs, ys, refine) {
    let s = a;
    const dir = (i) => { const p = i % n, q = (i + 1) % n; return (Math.sign(px[q] - px[p]) + 1) * 3 + (Math.sign(py[q] - py[p]) + 1); };
    for (let i = a; i < b; i++) {
      if (i + 1 === b || dir(i + 1) !== dir(i)) {
        const p = s % n, q = (i + 1) % n;
        let mx = (px[p] + px[q]) / 2, my = (py[p] + py[q]) / 2;
        if (refine && Math.abs(px[q] - px[p]) + Math.abs(py[q] - py[p]) >= refine.minRun) {
          if (py[p] === py[q]) my += refine.h(Math.min(px[p], px[q]), Math.max(px[p], px[q]), py[p]);
          else if (px[p] === px[q]) mx += refine.v(px[p], Math.min(py[p], py[q]), Math.max(py[p], py[q]));
        }
        xs.push(mx); ys.push(my);
        s = i + 1;
      }
    }
  }

  // Squared distance from point (px, py) to line segment (ax, ay)-(bx, by).
  function ptSegDistSq(px, py, ax, ay, bx, by) {
    const dx = bx - ax, dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    if (lenSq <= 1e-12) return (px - ax) * (px - ax) + (py - ay) * (py - ay);
    const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
    const qx = ax + t * dx, qy = ay + t * dy;
    return (px - qx) * (px - qx) + (py - qy) * (py - qy);
  }

  // Ramer-Douglas-Peucker polyline simplification to strip staircase/wobbly vertices before curve fitting.
  function simplifyDP(xs, ys, tol, closed) {
    const n = xs.length;
    if (n <= 4 || tol <= 0) return { xs, ys };
    const tolSq = tol * tol;
    const keep = new Uint8Array(n);
    if (closed) {
      let i0 = 0, i1 = 0, maxD = -1;
      for (let i = 1; i < n; i++) {
        const d = (xs[i] - xs[0]) ** 2 + (ys[i] - ys[0]) ** 2;
        if (d > maxD) { maxD = d; i1 = i; }
      }
      maxD = -1;
      for (let i = 0; i < n; i++) {
        const d = (xs[i] - xs[i1]) ** 2 + (ys[i] - ys[i1]) ** 2;
        if (d > maxD) { maxD = d; i0 = i; }
      }
      if (i0 === i1) i1 = (i0 + (n >> 1)) % n;
      keep[i0] = 1; keep[i1] = 1;
      const runChain = (start, end) => {
        const idx = [];
        for (let k = start; ; k = (k + 1) % n) { idx.push(k); if (k === end) break; }
        const st = [[0, idx.length - 1]];
        while (st.length) {
          const [a, b] = st.pop();
          if (b - a <= 1) continue;
          const ax = xs[idx[a]], ay = ys[idx[a]], bx = xs[idx[b]], by = ys[idx[b]];
          let best = -1, bi = -1;
          for (let j = a + 1; j < b; j++) {
            const p = idx[j];
            const d = ptSegDistSq(xs[p], ys[p], ax, ay, bx, by);
            if (d > best) { best = d; bi = j; }
          }
          if (best > tolSq && bi !== -1) {
            keep[idx[bi]] = 1;
            st.push([a, bi], [bi, b]);
          }
        }
      };
      runChain(i0, i1);
      runChain(i1, i0);
    } else {
      keep[0] = 1; keep[n - 1] = 1;
      const st = [[0, n - 1]];
      while (st.length) {
        const [a, b] = st.pop();
        if (b - a <= 1) continue;
        const ax = xs[a], ay = ys[a], bx = xs[b], by = ys[b];
        let best = -1, bi = -1;
        for (let j = a + 1; j < b; j++) {
          const d = ptSegDistSq(xs[j], ys[j], ax, ay, bx, by);
          if (d > best) { best = d; bi = j; }
        }
        if (best > tolSq && bi !== -1) {
          keep[bi] = 1;
          st.push([a, bi], [bi, b]);
        }
      }
    }
    const ox = [], oy = [];
    for (let i = 0; i < n; i++) if (keep[i]) { ox.push(xs[i]); oy.push(ys[i]); }
    if (ox.length < (closed ? 4 : 2)) return { xs, ys };
    return { xs: ox, ys: oy };
  }

  // SVGO-style post-tracing path simplification:
  // 1) Straightens near-collinear cubic Béziers into clean line segments.
  // 2) Merges consecutive collinear line segments into a single straight line.
  // 3) Re-fits bumpy multi-segment cubic runs into fewer, smoother cubic Bézier curves.
  function postSimplifySegs(start, segs, closed, settings) {
    if (!segs || !segs.length) return { start, segs };
    const aggressive = !!(settings && settings.iconLogoMode);
    const sc = (settings && settings.scale) || 1;
    const lineTolSq = (aggressive ? 0.36 : 0.09) * sc * sc;
    const mergeErr = (settings ? settings.err : 0.25) * (aggressive ? 1.85 : 1.15);

    // Pass 1: convert nearly straight cubics to lines and drop zero-length steps
    const pass1 = [];
    let cx = start[0], cy = start[1];
    for (let i = 0; i < segs.length; i++) {
      const g = segs[i];
      if (g.l) {
        const ex = g.l[0], ey = g.l[1];
        if (Math.hypot(ex - cx, ey - cy) > 1e-4) {
          pass1.push({ l: [ex, ey] });
          cx = ex; cy = ey;
        }
      } else if (g.c) {
        const [x1, y1, x2, y2, ex, ey] = g.c;
        if (Math.hypot(ex - cx, ey - cy) <= 1e-4 && Math.hypot(x1 - cx, y1 - cy) <= 1e-2) continue;
        const d1 = ptSegDistSq(x1, y1, cx, cy, ex, ey);
        const d2 = ptSegDistSq(x2, y2, cx, cy, ex, ey);
        if (d1 <= lineTolSq && d2 <= lineTolSq) {
          pass1.push({ l: [ex, ey] });
        } else {
          pass1.push(g.arc ? g : { c: [x1, y1, x2, y2, ex, ey] });
        }
        cx = ex; cy = ey;
      }
    }

    // Pass 2: merge consecutive collinear line segments
    const pass2 = [];
    cx = start[0]; cy = start[1];
    let i = 0;
    while (i < pass1.length) {
      if (!pass1[i].l) {
        const c = pass1[i].c;
        pass2.push(pass1[i]);
        cx = c[4]; cy = c[5];
        i++;
        continue;
      }
      const lpts = [[cx, cy], [pass1[i].l[0], pass1[i].l[1]]];
      let j = i + 1;
      while (j < pass1.length && pass1[j].l) {
        lpts.push([pass1[j].l[0], pass1[j].l[1]]);
        j++;
      }
      if (lpts.length === 2) {
        pass2.push({ l: [lpts[1][0], lpts[1][1]] });
        cx = lpts[1][0]; cy = lpts[1][1];
      } else {
        const lx = lpts.map((p) => p[0]), ly = lpts.map((p) => p[1]);
        const simp = simplifyDP(lx, ly, Math.sqrt(lineTolSq), false);
        for (let k = 1; k < simp.xs.length; k++) {
          pass2.push({ l: [simp.xs[k], simp.ys[k]] });
        }
        cx = simp.xs[simp.xs.length - 1];
        cy = simp.ys[simp.ys.length - 1];
      }
      i = j;
    }

    if (!aggressive || pass2.length <= 1) return { start, segs: pass2 };

    // Pass 3 (Icon/Logo smooth mode): consolidate consecutive smooth cubic chains into fewer cubics
    const out = [];
    cx = start[0]; cy = start[1];
    i = 0;
    while (i < pass2.length) {
      if (!pass2[i].c || pass2[i].arc) {
        out.push(pass2[i]);
        const end = pass2[i].l || pass2[i].c.slice(4);
        cx = end[0]; cy = end[1];
        i++;
        continue;
      }
      // Gather contiguous cubics that share smooth tangents at joints
      const chain = [pass2[i]];
      let j = i + 1;
      while (j < pass2.length && pass2[j].c && !pass2[j].arc && chain.length < 6) {
        const prev = chain[chain.length - 1].c;
        const next = pass2[j].c;
        const tIn = norm(prev[4] - prev[2], prev[5] - prev[3]);
        const tOut = norm(next[0] - prev[4], next[1] - prev[5]);
        const dot = tIn[0] * tOut[0] + tIn[1] * tOut[1];
        if (dot < 0.82) break; // preserve intentional sharp corner between curves
        chain.push(pass2[j]);
        j++;
      }
      if (chain.length >= 2) {
        // Sample the chain densely, lightly smooth, and try fitting a single cubic (or fewer cubics)
        const sx = [cx], sy = [cy];
        let px0 = cx, py0 = cy;
        for (const seg of chain) {
          const c = seg.c;
          const b = [px0, py0, c[0], c[1], c[2], c[3], c[4], c[5]];
          for (let s = 1; s <= 6; s++) {
            const p = bez(b, s / 6);
            sx.push(p[0]); sy.push(p[1]);
          }
          px0 = c[4]; py0 = c[5];
        }
        smoothOpen(sx, sy, 1);
        const last = sx.length - 1;
        const tL = endTangent(sx, sy, 0, 1, last);
        const tR = endTangent(sx, sy, last, -1, 0);
        const merged = [];
        fitCubic(sx, sy, 0, last, tL, tR, mergeErr, merged, 0);
        if (merged.length > 0 && merged.length < chain.length) {
          for (const m of merged) out.push(m);
        } else {
          for (const seg of chain) out.push(seg);
        }
        cx = chain[chain.length - 1].c[4];
        cy = chain[chain.length - 1].c[5];
      } else {
        out.push(chain[0]);
        cx = chain[0].c[4];
        cy = chain[0].c[5];
      }
      i = j;
    }
    return { start, segs: out.length ? out : pass2 };
  }

  // ---------------- geometric primitives ----------------
  // A closed outline that matches a circle, an ellipse, a rectangle, a rounded rectangle, a polygon
  // (triangle to 12 sides) or a star (3 to 15 points) within a small tolerance is replaced by that
  // exact shape, at whatever angle or mirroring it was drawn: a round dot becomes a true circle, a
  // square window keeps four straight sides, a star keeps every point sharp.
  const KAPPA = 0.5522847498;
  function polyMoments(px, py) {
    const n = px.length;
    let a = 0, cx = 0, cy = 0, xx = 0, yy = 0, xy = 0;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n, x0 = px[i], y0 = py[i], x1 = px[j], y1 = py[j], c = x0 * y1 - x1 * y0;
      a += c; cx += (x0 + x1) * c; cy += (y0 + y1) * c;
      xx += (x0 * x0 + x0 * x1 + x1 * x1) * c; yy += (y0 * y0 + y0 * y1 + y1 * y1) * c;
      xy += (x0 * y1 + 2 * x0 * y0 + 2 * x1 * y1 + x1 * y0) * c;
    }
    a /= 2;
    if (!a) return null;
    cx /= 6 * a; cy /= 6 * a;
    const sxx = xx / (12 * a) - cx * cx, syy = yy / (12 * a) - cy * cy, sxy = xy / (24 * a) - cx * cy;
    return { area: Math.abs(a), sign: Math.sign(a), cx, cy, sxx, syy, sxy };
  }
  // Distance from (x, y) to a rounded rectangle centred at the origin, axis-aligned in its own frame.
  function roundRectDist(x, y, hw, hh, r) {
    const qx = Math.abs(x) - hw + r, qy = Math.abs(y) - hh + r;
    // Math.hypot is slow and only needed past a corner
    return Math.abs((qx > 0 && qy > 0 ? Math.hypot(qx, qy) : Math.max(qx, qy)) - r);
  }
  function ellipseDist(u, v, a, b) {
    const rho = Math.hypot(u / a, v / b);
    if (!rho) return Math.min(a, b);
    return Math.hypot(u - u / rho, v - v / rho);
  }
  // Builds a closed path in the shape's own frame (centre c, angle th), wound like the source outline.
  function primitivePath(pts, cx, cy, th, ccw) { // ccw: sign of the source outline's area
    const cs = Math.cos(th), sn = Math.sin(th);
    const T = (p) => [cx + p[0] * cs - p[1] * sn, cy + p[0] * sn + p[1] * cs];
    let segs = pts.segs;
    let start = pts.start;
    // keep the source outline's winding (shared borders are walked in both directions)
    const ends = [start, ...segs.map((g) => g.l || [g.c[4], g.c[5]])];
    let a = 0;
    for (let i = 0; i < ends.length - 1; i++) a += ends[i][0] * ends[i + 1][1] - ends[i + 1][0] * ends[i][1];
    if (Math.sign(a) !== ccw) {
      const f = reverseFit({ start, segs });
      start = f.start; segs = f.segs;
    }
    return {
      start: T(start),
      segs: segs.map((g) => g.l ? { l: T(g.l) } : { c: [...T([g.c[0], g.c[1]]), ...T([g.c[2], g.c[3]]), ...T([g.c[4], g.c[5]])] }),
      primitive: pts.kind
    };
  }
  function ellipseSegs(a, b) {
    const k = KAPPA;
    return { kind: a === b ? "circle" : "ellipse", start: [a, 0], segs: [
      { c: [a, b * k, a * k, b, 0, b] }, { c: [-a * k, b, -a, b * k, -a, 0] },
      { c: [-a, -b * k, -a * k, -b, 0, -b] }, { c: [a * k, -b, a, -b * k, a, 0] }] };
  }
  function roundRectSegs(hw, hh, r) {
    const k = KAPPA * r, segs = [];
    if (r <= 0) return { kind: "rectangle", start: [hw, -hh], segs: [{ l: [hw, hh] }, { l: [-hw, hh] }, { l: [-hw, -hh] }, { l: [hw, -hh] }] };
    const side = (x, y) => segs.push({ l: [x, y] });
    const arc = (c) => segs.push({ c });
    side(hw, hh - r); arc([hw, hh - r + k, hw - r + k, hh, hw - r, hh]);
    if (hw > r) side(-hw + r, hh);
    arc([-hw + r - k, hh, -hw, hh - r + k, -hw, hh - r]);
    if (hh > r) side(-hw, -hh + r);
    arc([-hw, -hh + r - k, -hw + r - k, -hh, -hw + r, -hh]);
    if (hw > r) side(hw - r, -hh);
    arc([hw - r + k, -hh, hw, -hh + r - k, hw, -hh + r]);
    return { kind: r >= Math.min(hw, hh) - 1e-6 ? "capsule" : "rounded-rectangle", start: [hw, -hh + r], segs };
  }

  // Distance from (x, y) to a closed polygon given as [[x, y], ...].
  function polyDist(V, x, y) {
    let best = Infinity;
    for (let i = 0; i < V.length; i++) {
      const a = V[i], b = V[(i + 1) % V.length];
      const d = ptSegDistSq(x, y, a[0], a[1], b[0], b[1]);
      if (d < best) best = d;
    }
    return Math.sqrt(best);
  }
  function polyArea(V) {
    let a = 0;
    for (let i = 0; i < V.length; i++) { const p = V[i], q = V[(i + 1) % V.length]; a += p[0] * q[1] - q[0] * p[1]; }
    return a / 2;
  }
  function polygonShape(V, kind) {
    return { kind, start: V[0].slice(), segs: V.slice(1).concat([V[0]]).map((p) => ({ l: p.slice() })) };
  }
  // Convex hull (monotone chain), counter-clockwise in y-down screen terms does not matter here.
  function convexHull(px, py) {
    const pts = [];
    for (let i = 0; i < px.length; i++) pts.push([px[i], py[i]]);
    pts.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
    const lo = [], hi = [];
    for (const p of pts) { while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], p) <= 0) lo.pop(); lo.push(p); }
    for (let i = pts.length - 1; i >= 0; i--) { const p = pts[i]; while (hi.length >= 2 && cross(hi[hi.length - 2], hi[hi.length - 1], p) <= 0) hi.pop(); hi.push(p); }
    lo.pop(); hi.pop();
    return lo.concat(hi);
  }
  // Best k-gon for a convex outline: shrink the hull to k corners (dropping the corner whose removal
  // changes the area least), then refit every side as a straight line through the outline points
  // nearest to it and put each corner where two neighbouring sides cross.
  function fitPolygon(px, py, hull, k, sc) {
    let V = hull.map((p) => p.slice());
    if (V.length < k) return null;
    const triArea = (a, b, c) => Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])) / 2;
    while (V.length > k) {
      let bi = 0, ba = Infinity;
      for (let i = 0; i < V.length; i++) { const a = triArea(V[(i - 1 + V.length) % V.length], V[i], V[(i + 1) % V.length]); if (a < ba) { ba = a; bi = i; } }
      V.splice(bi, 1);
    }
    for (let it = 0; it < 2; it++) {
      // outline edge midpoints sit on the true edge; corners are left out of the side fits
      const groups = V.map(() => []);
      const n = px.length;
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n, x = (px[i] + px[j]) / 2, y = (py[i] + py[j]) / 2;
        let bs = -1, bd = Infinity;
        for (let s = 0; s < k; s++) { const a = V[s], b = V[(s + 1) % k]; const d = ptSegDistSq(x, y, a[0], a[1], b[0], b[1]); if (d < bd) { bd = d; bs = s; } }
        const a = V[bs], b = V[(bs + 1) % k], L = Math.hypot(b[0] - a[0], b[1] - a[1]);
        const t = L ? ((x - a[0]) * (b[0] - a[0]) + (y - a[1]) * (b[1] - a[1])) / (L * L) : 0;
        if (t > 0.12 && t < 0.88) groups[bs].push([x, y]);
      }
      const lines = [];
      for (let s = 0; s < k; s++) {
        const g = groups[s];
        if (g.length < 2) return null;
        let mx = 0, my = 0;
        for (const q of g) { mx += q[0]; my += q[1]; }
        mx /= g.length; my /= g.length;
        let sxx = 0, sxy = 0, syy = 0;
        for (const q of g) { const dx = q[0] - mx, dy = q[1] - my; sxx += dx * dx; sxy += dx * dy; syy += dy * dy; }
        const th = 0.5 * Math.atan2(2 * sxy, sxx - syy);
        lines.push({ mx, my, ux: Math.cos(th), uy: Math.sin(th) });
      }
      const NV = [];
      for (let s = 0; s < k; s++) {
        const A = lines[(s - 1 + k) % k], B = lines[s];
        const cr = A.ux * B.uy - A.uy * B.ux;
        if (Math.abs(cr) < 0.05) return null;
        const t = ((B.mx - A.mx) * B.uy - (B.my - A.my) * B.ux) / cr;
        NV.push([A.mx + A.ux * t, A.my + A.uy * t]);
      }
      V = NV;
    }
    // every side must be a real side, every corner a real corner
    for (let s = 0; s < k; s++) {
      const a = V[(s - 1 + k) % k], b = V[s], c = V[(s + 1) % k];
      if (Math.hypot(c[0] - b[0], c[1] - b[1]) < 3 * sc) return null;
      const u = [a[0] - b[0], a[1] - b[1]], v = [c[0] - b[0], c[1] - b[1]];
      const cos = (u[0] * v[0] + u[1] * v[1]) / (Math.hypot(u[0], u[1]) * Math.hypot(v[0], v[1]));
      if (cos < -0.985) return null; // nearly straight: not a corner
    }
    return V;
  }
  // A star with n points (3 to 15): the distance from the centre rises and falls n times around the
  // outline. The strongest such rhythm gives n and the angle of the first point; the point and valley
  // radii are then tuned to the outline.
  function fitStar(px, py, M, sc, accept) {
    const n = px.length, cx = M.cx, cy = M.cy;
    const BINS = 360, rb = new Float64Array(BINS), hit = new Uint8Array(BINS);
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n, x = (px[i] + px[j]) / 2 - cx, y = (py[i] + py[j]) / 2 - cy;
      const b = Math.floor(((Math.atan2(y, x) + Math.PI * 2) % (Math.PI * 2)) / (Math.PI * 2) * BINS) % BINS;
      const r = Math.hypot(x, y);
      if (r > rb[b]) rb[b] = r;
      hit[b] = 1;
    }
    let filled = 0, mean = 0;
    for (let b = 0; b < BINS; b++) if (hit[b]) { filled++; mean += rb[b]; }
    if (filled < BINS * 0.6) return null;
    mean /= filled;
    let best = null;
    for (let k = 3; k <= 15; k++) {
      let re = 0, im = 0;
      for (let b = 0; b < BINS; b++) { if (!hit[b]) continue; const t = (b + 0.5) / BINS * Math.PI * 2; re += (rb[b] - mean) * Math.cos(k * t); im -= (rb[b] - mean) * Math.sin(k * t); }
      const amp = 2 * Math.hypot(re, im) / filled;
      if (!best || amp > best.amp) best = { k, amp, phase: -Math.atan2(im, re) / k };
    }
    if (!best || best.amp < 0.12 * mean) return null;
    const k = best.k;
    const radiusNear = (ang, pick) => {
      let v = pick === "max" ? 0 : Infinity;
      for (let d = -4; d <= 4; d++) {
        const b = ((Math.round(((ang % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2) / (Math.PI * 2) * BINS) + d) % BINS + BINS) % BINS;
        if (!hit[b]) continue;
        v = pick === "max" ? Math.max(v, rb[b]) : Math.min(v, rb[b]);
      }
      return v;
    };
    let phi = best.phase, R = 0, r = 0;
    for (let i = 0; i < k; i++) { R += radiusNear(phi + i * Math.PI * 2 / k, "max"); r += radiusNear(phi + (i + 0.5) * Math.PI * 2 / k, "min"); }
    R /= k; r /= k;
    if (!(r > 0) || !isFinite(r) || r / R > 0.86) return null;
    const build = (phi, R, r) => {
      const V = [];
      for (let i = 0; i < 2 * k; i++) { const a = phi + i * Math.PI / k, rr = i % 2 ? r : R; V.push([cx + rr * Math.cos(a), cy + rr * Math.sin(a)]); }
      return V;
    };
    // cap: stop once the mean cannot fall below it (the sum only grows), so the result still compares the same
    // the search runs on a sample of the outline (as the rectangle search does); the check at the end uses every point
    const step = Math.max(1, Math.floor(n / 600)), sx = [], sy = [];
    for (let i = 0; i < n; i += step) { sx.push(px[i]); sy.push(py[i]); }
    const ns = sx.length;
    const cost = (V, cap) => { let s = 0; for (let i = 0; i < ns; i++) { s += polyDist(V, sx[i], sy[i]); if (s / ns >= cap) return s / ns; } return s / ns; };
    let V = build(phi, R, r), c = cost(V);
    // small coordinate search on angle and both radii
    let stepA = Math.PI / k / 20, stepR = 0.04 * R;
    for (let it = 0; it < 30 && stepR > 0.02 * sc; it++) {
      let moved = false;
      for (const [dp, dR, dr] of [[stepA, 0, 0], [-stepA, 0, 0], [0, stepR, 0], [0, -stepR, 0], [0, 0, stepR], [0, 0, -stepR]]) {
        const W = build(phi + dp, R + dR, r + dr), cw = cost(W, c);
        if (cw < c) { c = cw; phi += dp; R += dR; r += dr; V = W; moved = true; }
      }
      if (!moved) { stepA /= 2; stepR /= 2; }
    }
    const e = accept((x, y) => polyDist(V, x, y));
    return e < Infinity ? { e, V, k } : null;
  }
  function fitPrimitive(px, py, settings) {
    const n = px.length, sc = settings.scale || 1;
    if (n < 8 || n > 20000 * sc) return null;
    const M = polyMoments(px, py);
    if (!M) return null;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (let i = 0; i < n; i++) { if (px[i] < minX) minX = px[i]; if (px[i] > maxX) maxX = px[i]; if (py[i] < minY) minY = py[i]; if (py[i] > maxY) maxY = py[i]; }
    const size = Math.max(maxX - minX, maxY - minY) / sc;
    if (Math.min(maxX - minX, maxY - minY) / sc < 2.5) return null;
    // tolerance in source pixels (grows slowly with size), plus the half pixel a stair step can stray
    // a blurred picture's outline wanders more around the true shape (see measureBlur)
    const tol = Math.min(1.1, 0.45 + 0.008 * size) * (1 + (settings.blur || 0) * (settings.__primBlur != null ? settings.__primBlur : PRIM_BLUR)) * sc, stair = 0.5;
    const accept = (dist) => {
      let mx = 0, sum = 0;
      const lim = tol + stair, meanLim = 0.45 * tol + 0.35;
      // a miss is final as soon as one point is too far or the sum alone is too big (most outlines are not shapes)
      for (let i = 0; i < n; i++) { const d = dist(px[i], py[i]); if (d > mx) { mx = d; if (mx > lim) return Infinity; } sum += d; if (sum / n > meanLim) return Infinity; }
      return mx <= lim && sum / n <= meanLim ? mx : Infinity;
    };
    const ccw = M.sign;
    const cands = [], mean = (dist) => { let s = 0; for (let i = 0; i < n; i++) s += dist(px[i], py[i]); return s / n; };
    let rounded = null; // mean error of a rounded rectangle whose corners are clearly shorter than its sides
    // ellipse (circle when the axes agree) from the second moments of the filled outline
    {
      const tr = M.sxx + M.syy, det = M.sxx * M.syy - M.sxy * M.sxy, disc = Math.sqrt(Math.max(0, tr * tr / 4 - det));
      const l1 = tr / 2 + disc, l2 = tr / 2 - disc;
      if (l2 > 0) {
        let a = 2 * Math.sqrt(l1), b = 2 * Math.sqrt(l2), th = 0.5 * Math.atan2(2 * M.sxy, M.sxx - M.syy);
        if (a / b < 1.06) { const r = Math.sqrt(M.area / Math.PI); a = b = r; th = 0; }
        const cs = Math.cos(th), sn = Math.sin(th);
        const e = accept((x, y) => { const dx = x - M.cx, dy = y - M.cy; return ellipseDist(dx * cs + dy * sn, -dx * sn + dy * cs, a, b); });
        if (e < Infinity) cands.push({ e: e * (a === b ? 0.9 : 1), path: () => primitivePath(ellipseSegs(a, b), M.cx, M.cy, th, ccw) });
      }
    }
    // rectangle / rounded rectangle at the angle of the smallest bounding box
    {
      let best = null;
      const tryAngle = (th) => {
        const cs = Math.cos(th), sn = Math.sin(th);
        let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
        for (let i = 0; i < n; i++) { const u = px[i] * cs + py[i] * sn, v = -px[i] * sn + py[i] * cs; if (u < x0) x0 = u; if (u > x1) x1 = u; if (v < y0) y0 = v; if (v > y1) y1 = v; }
        const ar = (x1 - x0) * (y1 - y0);
        if (!best || ar < best.ar - 1e-9) best = { ar, th, x0, x1, y0, y1 };
      };
      for (let d = 0; d < 90; d += 1) tryAngle(d * Math.PI / 180);
      const t0 = best.th;
      for (let d = -1; d <= 1; d += 0.1) tryAngle(t0 + d * Math.PI / 180);
      const { th, x0, x1, y0, y1 } = best;
      let hw = (x1 - x0) / 2, hh = (y1 - y0) / 2;
      const cs = Math.cos(th), sn = Math.sin(th), ucx = (x0 + x1) / 2, vcy = (y0 + y1) / 2;
      const cx = ucx * cs - vcy * sn, cy = ucx * sn + vcy * cs;
      // The bounding box of a slanted staircase sits up to ~0.7 px outside the true sides, which
      // throws an area-based radius off; instead search the inset and corner radius that best
      // match the outline (a sample of it, for speed).
      // An outline point far from every box the search below can return (the five insets, any radius)
      // makes the check at the end fail anyway, so the search is skipped. Probes: the point deepest
      // inside the box and a spread of others. The distance moves at most dr when the radius moves dr,
      // so radii tried every g miss the true minimum by at most g / 2.
      let far = false;
      {
        const g = 0.5 * sc, lim = tol + stair + g / 2 + 1e-6, probes = [];
        let deep = 0, deepD = -Infinity;
        for (let i = 0; i < n; i++) { const dx = px[i] - cx, dy = py[i] - cy, dd = Math.min(hw - Math.abs(dx * cs + dy * sn), hh - Math.abs(-dx * sn + dy * cs)); if (dd > deepD) { deepD = dd; deep = i; } }
        probes.push(deep);
        for (let k = 0; k < 16; k++) probes.push(Math.floor(k * n / 16));
        for (const i of probes) {
          const dx = px[i] - cx, dy = py[i] - cy, u = dx * cs + dy * sn, v = -dx * sn + dy * cs;
          let near = false;
          for (let inset = 0; inset <= 0.8 * sc && !near; inset += 0.2 * sc) {
            const w2 = hw - inset, h2 = hh - inset, rmax = Math.min(w2, h2);
            for (let rr = 0; ; rr = Math.min(rr + g, rmax)) { if (roundRectDist(u, v, w2, h2, rr) <= lim) { near = true; break; } if (rr >= rmax) break; }
          }
          if (!near) { far = true; break; }
        }
      }
      if (!far) {
        const step = Math.max(1, Math.floor(n / 600));
        // the sampled points in the box frame, rotated once instead of in each of the ~300 calls below
        const su = [], sv = [];
        for (let i = 0; i < n; i += step) { const dx = px[i] - cx, dy = py[i] - cy; su.push(dx * cs + dy * sn); sv.push(-dx * sn + dy * cs); }
        const meanDist = (w2, h2, rr) => { let sm = 0; for (let k = 0; k < su.length; k++) sm += roundRectDist(su[k], sv[k], w2, h2, rr); return sm / su.length; };
        let r = Math.sqrt(Math.max(0, 4 * hw * hh - M.area) / (4 - Math.PI));
        r = Math.min(r, hw, hh);
        let bestFit = { d: Infinity, inset: 0, r };
        for (let inset = 0; inset <= 0.8 * sc; inset += 0.2 * sc) {
          const w2 = hw - inset, h2 = hh - inset, rmax = Math.min(w2, h2);
          let lo = 0, hi = rmax;
          // the mean distance is unimodal in r: narrow it down by thirds
          for (let it = 0; it < 28; it++) {
            const m1 = lo + (hi - lo) / 3, m2 = hi - (hi - lo) / 3;
            if (meanDist(w2, h2, m1) < meanDist(w2, h2, m2)) hi = m2; else lo = m1;
          }
          const rr = (lo + hi) / 2, d = meanDist(w2, h2, rr);
          if (d < bestFit.d) bestFit = { d, inset, r: rr };
        }
        hw -= bestFit.inset; hh -= bestFit.inset; r = bestFit.r;
        // blur rounds every corner a little: on a blurred picture a small radius is the blur, not the design
        if (r < ((settings.roundMin || 1.0) + (settings.__roundBlur != null ? settings.__roundBlur : ROUND_BLUR) * (settings.blur || 0)) * sc) r = 0;
        const dist = (x, y) => { const dx = x - cx, dy = y - cy; return roundRectDist(dx * cs + dy * sn, -dx * sn + dy * cs, hw, hh, r); };
        const e = accept(dist);
        if (e < Infinity && r > 0 && r < 0.6 * Math.min(hw, hh)) rounded = mean(dist);
        if (e < Infinity) cands.push({ e, path: () => primitivePath(roundRectSegs(hw, hh, r), cx, cy, th, ccw) });
      }
    }
    // polygons: triangle .. 12 sides, for outlines that are convex
    if (settings.polygons !== false) {
      const hull = convexHull(px, py);
      const hullArea = Math.abs(polyArea(hull));
      // convex: fills its hull, up to a quarter of a source pixel along the outline (rounded tips of a small triangle)
      const fills = M.area / hullArea;
      if (hull.length >= 3 && hullArea > 0 && (fills > 0.96 || (fills > 0.9 && hullArea - M.area < 0.25 * sc * n))) {
        for (let k = 3; k <= (fills > 0.96 ? 12 : 5); k++) {
          const V = fitPolygon(px, py, hull, k, sc);
          if (!V) continue;
          let e = accept((x, y) => polyDist(V, x, y));
          // 9 to 12 sides come close to an ellipse: a slightly squashed circle also fits a 12-gon. A true
          // polygon fits at most 0.29 of the ellipse's mean error (measured), squashed circles 0.94 or more.
          if (k >= 9 && e < Infinity) {
            const tr = M.sxx + M.syy, det = M.sxx * M.syy - M.sxy * M.sxy, disc = Math.sqrt(Math.max(0, tr * tr / 4 - det));
            const a = 2 * Math.sqrt(tr / 2 + disc), b = 2 * Math.sqrt(Math.max(0, tr / 2 - disc)), th = 0.5 * Math.atan2(2 * M.sxy, M.sxx - M.syy), cs = Math.cos(th), sn = Math.sin(th);
            let se = 0, sp = 0;
            for (let i = 0; i < n; i++) { const dx = px[i] - M.cx, dy = py[i] - M.cy; se += ellipseDist(dx * cs + dy * sn, -dx * sn + dy * cs, a, b); sp += polyDist(V, px[i], py[i]); }
            if (!(sp < 0.6 * se)) e = Infinity;
          }
          // an octagon follows the small round corners of a rectangle just as closely: only a clearly better one wins
          if (k >= 5 && e < Infinity && rounded !== null && mean((x, y) => polyDist(V, x, y)) > 0.55 * rounded) e = Infinity;
          // the fewest corners that fit wins: a triangle is not also a pentagon
          if (e < Infinity) {
            if (Math.sign(polyArea(V)) !== ccw) V.reverse();
            const kind = k === 3 ? "triangle" : k === 4 ? "quadrilateral" : "polygon-" + k;
            cands.push({ e: e * 1.02, path: () => polygonShape(V, kind) });
            break;
          }
        }
      } else if (hull.length >= 3 && hullArea > 0 && M.area / hullArea < 0.9) {
        // stars: clearly concave outlines with a regular rhythm of points
        const st = fitStar(px, py, M, sc, accept);
        if (st) {
          const V = st.V;
          if (Math.sign(polyArea(V)) !== ccw) V.reverse();
          cands.push({ e: st.e, path: () => polygonShape(V, "star-" + st.k) });
        }
      }
    }
    if (!cands.length) return null;
    cands.sort((p, q) => p.e - q.e);
    return cands[0].path();
  }

  // A side between two corners becomes a straight line, or else a circular arc through both corners,
  // when every edge point lies within tolerance; otherwise null and a free curve is fitted.
  function fitRunPrimitive(xs, ys, settings) {
    const m = xs.length - 1, sc = settings.scale || 1;
    if (m < 1) return null;
    const x0 = xs[0], y0 = ys[0], x1 = xs[m], y1 = ys[m], dx = x1 - x0, dy = y1 - y0, L = Math.hypot(dx, dy);
    if (L < 1e-9) return null;
    const ux = dx / L, uy = dy / L;
    let maxOff = 0;
    for (let i = 1; i < m; i++) maxOff = Math.max(maxOff, Math.abs((xs[i] - x0) * uy - (ys[i] - y0) * ux));
    if (maxOff <= RUN_LINE_TOL * sc) return [{ l: [x1, y1] }];
    if (m < 4 || L < 2 * sc) return null;
    // circle through both ends: its centre lies on the chord's perpendicular bisector, and the
    // condition |Q-C| = |P0-C| is linear in the offset t along that bisector, so least squares is closed form
    const Mx = (x0 + x1) / 2, My = (y0 + y1) / 2, nx = -uy, ny = ux, h2 = (L / 2) * (L / 2);
    let sab = 0, sbb = 0, side = 0;
    for (let i = 1; i < m; i++) {
      const qx = xs[i] - Mx, qy = ys[i] - My, a = qx * qx + qy * qy - h2, b = 2 * (nx * qx + ny * qy);
      sab += a * b; sbb += b * b; side += nx * qx + ny * qy;
    }
    if (!sbb) return null;
    const t = sab / sbb, cx = Mx + t * nx, cy = My + t * ny, R = Math.hypot(x0 - cx, y0 - cy);
    if (R > 60 * sc * Math.max(1, L / (20 * sc))) return null;
    for (let i = 1; i < m; i++) if (Math.abs(Math.hypot(xs[i] - cx, ys[i] - cy) - R) > RUN_ARC_TOL * sc) return null;
    // sweep from the start to the end, going round the side the edge points bulge to
    const a0 = Math.atan2(y0 - cy, x0 - cx), a1 = Math.atan2(y1 - cy, x1 - cx);
    let sw = a1 - a0;
    while (sw <= -Math.PI) sw += 2 * Math.PI;
    while (sw > Math.PI) sw -= 2 * Math.PI;
    const mid = Math.atan2(ys[m >> 1] - cy, xs[m >> 1] - cx);
    let dm = mid - a0;
    while (dm <= -Math.PI) dm += 2 * Math.PI;
    while (dm > Math.PI) dm -= 2 * Math.PI;
    if (Math.sign(dm) !== Math.sign(sw) || Math.abs(dm) > Math.abs(sw)) sw = sw > 0 ? sw - 2 * Math.PI : sw + 2 * Math.PI;
    if (Math.abs(sw) < 12 * Math.PI / 180 || Math.abs(sw) > 1.7 * Math.PI || !isFinite(side)) return null;
    const k = Math.ceil(Math.abs(sw) / (Math.PI / 2)), d = sw / k, hl = (4 / 3) * Math.tan(d / 4) * R, out = [];
    for (let j = 0; j < k; j++) {
      const s = a0 + j * d, e = s + d, cs = Math.cos(s), ss = Math.sin(s), ce = Math.cos(e), se = Math.sin(e);
      const ex = j === k - 1 ? x1 : cx + R * ce, ey = j === k - 1 ? y1 : cy + R * se;
      out.push({ c: [cx + R * cs - hl * ss, cy + R * ss + hl * cs, cx + R * ce + hl * se, cy + R * se - hl * ce, ex, ey], arc: true });
    }
    return out;
  }

  // Fits a run of grid vertices (closed loop or open chain with fixed ends) -> { start, segs }.
  // startAt, endAt: where the ends of an open chain were moved to (see placeJunction), if they were.
  function fitPolyline(px, py, closed, settings, startAt, endAt) {
    const n = px.length;
    const segs = [];
    if (n < 2) return { start: [px[0], py[0]], segs };
    if (closed && settings.shapes !== false) {
      const prim = fitPrimitive(px, py, settings);
      if (prim) return prim;
    }
    const corners = findCorners(px, py, n, closed, settings);
    const square = settings.scale > 1 && settings.cornerDeg <= RIGHT_ANGLE_DEG ? squareCorners(px, py, n, closed, settings.scale, corners) : [];
    // next to a moved end the outline is unreliable: leave it out, unless the chain is too short to spare it
    const near = closed ? 0 : Math.round(JN_NEAR * settings.scale), trim = n - 1 >= 3 * near;
    let from = trim && startAt ? near : 0, to = trim && endAt ? n - 1 - near : n - 1;
    if (!closed) for (let i = 1; i < n - 1; i++) if (i < from || i > to) corners[i] = 0;
    // the picture's own four corners stay sharp whatever the corner setting: rounding one bends the frame
    if (settings.frame) for (let i = closed ? 0 : 1; i < (closed ? n : n - 1); i++) {
      if ((px[i] !== 0 && px[i] !== settings.frame[0]) || (py[i] !== 0 && py[i] !== settings.frame[1])) continue;
      corners[i] = 1;
      if (i <= from) from = 0;
      if (i >= to) to = n - 1;
    }
    const cidx = [];
    if (!closed) { cidx.push(0); for (let i = 1; i < n - 1; i++) if (corners[i]) cidx.push(i); cidx.push(n - 1); }
    else for (let i = 0; i < n; i++) if (corners[i]) cidx.push(i);
    const smooth = Math.max(0, settings.smooth - 1);
    // Corner positions, moved off the pixel grid by the runs that meet there (chain ends stay put:
    // they are shared with other chains and must match exactly).
    const cx = new Float64Array(n), cy = new Float64Array(n);
    for (let i = 0; i < n; i++) { cx[i] = px[i]; cy[i] = py[i]; }
    if (settings.refine) for (const i of cidx) if (closed || (i > 0 && i < n - 1)) cornerShift(px, py, n, closed, i, settings.refine, cx, cy);
    for (const f of square) { cx[f.i] = f.x; cy[f.i] = f.y; }
    if (!closed && startAt) { cx[0] = startAt[0]; cy[0] = startAt[1]; }
    if (!closed && endAt) { cx[n - 1] = endAt[0]; cy[n - 1] = endAt[1]; }
    // kept in grid units on purpose: scaling it with the 4x reconstruction measured worse (0.29 vs 0.25 px)
    const dpTol = settings.iconLogoMode ? 0.55 : 0.25;

    if (closed && !cidx.length) {
      // start at a direction change so no straight run is split in two
      let s0 = 0;
      const d0 = (i) => { const p = i % n, q = (i + 1) % n; return (px[q] - px[p]) * 3 + (py[q] - py[p]); };
      for (let i = 0; i < n; i++) if (d0(i) !== d0(i + n - 1)) { s0 = i; break; }
      let xs = [], ys = [];
      runMids(px, py, s0, s0 + n, n, xs, ys, settings.refine);
      if (xs.length < 4) { xs.length = 0; ys.length = 0; for (let i = 0; i < n; i++) { const j = (i + 1) % n; xs.push((px[i] + px[j]) / 2); ys.push((py[i] + py[j]) / 2); } }
      smoothClosed(xs, ys, smooth);
      if (xs.length > 8) {
        const dp = simplifyDP(xs, ys, dpTol * 0.65, true);
        if (dp.xs.length >= 4) { xs = dp.xs; ys = dp.ys; }
      }
      const m = xs.length, half = m >> 1;
      const X = xs.concat([xs[0]]), Y = ys.concat([ys[0]]);
      const tA = norm(xs[1] - xs[m - 1], ys[1] - ys[m - 1]);
      const tB = norm(xs[half + 1] - xs[half - 1], ys[half + 1] - ys[half - 1]);
      fitCubic(X, Y, 0, half, tA, [-tB[0], -tB[1]], settings.err, segs, 0, settings.lineErr);
      fitCubic(X, Y, half, m, tB, [-tA[0], -tA[1]], settings.err, segs, 0, settings.lineErr);
      return postSimplifySegs([X[0], Y[0]], segs, closed, settings);
    }
    const count = closed ? cidx.length : cidx.length - 1;
    // Line-first: every side between two corners is tested as a straight line fitted through all of
    // its points (not the corner-to-corner chord, which tilts when noise moves one corner). Where two
    // neighbouring sides are both straight, the corner moves to where their lines cross. Chain ends
    // (open chains) stay put: they are shared with other chains.
    const sides = [];
    for (let c = 0; c < count; c++) {
      const a = cidx[c], b = closed ? (c + 1 < cidx.length ? cidx[c + 1] : cidx[0] + n) : cidx[c + 1];
      const mx = [], my = [];
      runMids(px, py, closed ? a : Math.max(a, from), closed ? b : Math.min(b, to), n, mx, my, settings.refine);
      sides.push({ a, b, mx, my, line: settings.lineFirst === false ? null : sideLineFit(mx, my, cx[a % n], cy[a % n], cx[b % n], cy[b % n], settings) });
    }
    if (settings.lineFirst !== false) {
      for (let c = closed ? 0 : 1; c < count; c++) {
        const A = sides[(c - 1 + count) % count].line, B = sides[c].line;
        if (!A || !B) continue;
        const v = sides[c].a % n, hit = crossLines(A, B);
        if (hit && Math.hypot(hit[0] - cx[v], hit[1] - cy[v]) <= LINE_CORNER_MOVE * (settings.scale || 1)) { cx[v] = hit[0]; cy[v] = hit[1]; }
      }
    }
    for (let c = 0; c < count; c++) {
      const { a, b, mx, my, line } = sides[c];
      if (line) { segs.push({ l: [cx[b % n], cy[b % n]] }); continue; }
      let xs = [cx[a % n]].concat(mx), ys = [cy[a % n]].concat(my);
      xs.push(cx[b % n]); ys.push(cy[b % n]);
      const runPrim = settings.shapes !== false && fitRunPrimitive(xs, ys, settings);
      if (runPrim) { for (const g of runPrim) segs.push(g); continue; }
      smoothOpen(xs, ys, smooth);
      if (xs.length > 4) {
        const dp = simplifyDP(xs, ys, dpTol, false);
        xs = dp.xs; ys = dp.ys;
      }
      const last = xs.length - 1;
      if (last === 1) {
        segs.push({ l: [xs[1], ys[1]] });
      } else {
        fitCubic(xs, ys, 0, last, endTangent(xs, ys, 0, 1, last), endTangent(xs, ys, last, -1, 0), settings.err, segs, 0, settings.lineErr);
      }
    }
    return postSimplifySegs([cx[cidx[0] % n], cy[cidx[0] % n]], segs, closed, settings);
  }

  // Straight-side test for line-first fitting. Fits a total-least-squares line through the side's
  // run midpoints and the two corners; the side counts as straight when the points stay close to
  // it (rms and max) and it is long enough to matter. A line within half a pixel of horizontal or
  // vertical over its whole length is snapped exactly to that axis.
  function sideLineFit(xs, ys, x0, y0, x1, y1, settings) {
    const sc = settings.scale || 1;
    const len = Math.hypot(x1 - x0, y1 - y0);
    if (len < LINE_MIN_LEN * sc) return null;
    if (xs.length < 3) { xs = [x0].concat(xs, [x1]); ys = [y0].concat(ys, [y1]); }
    const n = xs.length;
    if (n < 3) return null;
    let mx = 0, my = 0;
    for (let i = 0; i < n; i++) { mx += xs[i]; my += ys[i]; }
    mx /= n; my /= n;
    let sxx = 0, sxy = 0, syy = 0;
    for (let i = 0; i < n; i++) { const dx = xs[i] - mx, dy = ys[i] - my; sxx += dx * dx; sxy += dx * dy; syy += dy * dy; }
    let th = 0.5 * Math.atan2(2 * sxy, sxx - syy);
    let ux = Math.cos(th), uy = Math.sin(th);
    // the fitted direction must agree with the side's own direction (not a short, fat cloud)
    if (Math.abs(ux * (x1 - x0) + uy * (y1 - y0)) < 0.9 * len) return null;
    const blur = settings.blur || 0;
    const rmsTol = (LINE_RMS + LINE_RMS_BLUR * blur) * sc, maxTol = (LINE_MAX + LINE_MAX_BLUR * blur) * sc;
    let ss = 0, mxd = 0;
    for (let i = 0; i < n; i++) { const d = Math.abs((xs[i] - mx) * uy - (ys[i] - my) * ux); ss += d * d; if (d > mxd) mxd = d; }
    if (Math.sqrt(ss / n) > rmsTol || mxd > maxTol) return null;
    // the side's end points must also sit near the line (a bent side has one straight half)
    for (const [x, y] of [[x0, y0], [x1, y1]]) if (Math.abs((x - mx) * uy - (y - my) * ux) > maxTol * 1.5) return null;
    // axis snap: drift over the whole side under LINE_SNAP px
    if (Math.abs(uy) * len < LINE_SNAP * sc) { ux = Math.sign(ux) || 1; uy = 0; }
    else if (Math.abs(ux) * len < LINE_SNAP * sc) { ux = 0; uy = Math.sign(uy) || 1; }
    return { mx, my, ux, uy };
  }
  // Where two fitted lines cross, or null when they are close to parallel.
  function crossLines(A, B) {
    const cr = A.ux * B.uy - A.uy * B.ux;
    if (Math.abs(cr) < 0.25) return null; // under ~15 degrees apart: not a real corner
    const t = ((B.mx - A.mx) * B.uy - (B.my - A.my) * B.ux) / cr;
    return [A.mx + A.ux * t, A.my + A.uy * t];
  }

  // The straight pixel run that ends (dir -1) or starts (dir +1) at vertex i, as [from, to] indices.
  function runAt(px, py, n, closed, i, dir) {
    const at = (k) => closed ? ((k % n) + n) % n : k;
    if (!closed && (i + dir < 0 || i + dir > n - 1)) return null;
    const step = (k) => { const p = at(k), q = at(k + dir); return [Math.sign(px[q] - px[p]), Math.sign(py[q] - py[p])]; };
    const d0 = step(i);
    let j = i + dir, guard = 0;
    while (guard++ < n) {
      if (!closed && (j + dir < 0 || j + dir > n - 1)) break;
      const d = step(j);
      if (d[0] !== d0[0] || d[1] !== d0[1]) break;
      j += dir;
    }
    return [at(i), at(j)];
  }
  function cornerShift(px, py, n, closed, i, refine, cx, cy) {
    let sx = 0, sy = 0, kx = 0, ky = 0;
    for (const dir of [-1, 1]) {
      const r = runAt(px, py, n, closed, i, dir);
      if (!r) continue;
      const p = r[0], q = r[1];
      if (Math.abs(px[q] - px[p]) + Math.abs(py[q] - py[p]) < refine.minRun) continue;
      if (py[p] === py[q] && px[p] !== px[q]) { sy += refine.h(Math.min(px[p], px[q]), Math.max(px[p], px[q]), py[p]); ky++; }
      else if (px[p] === px[q] && py[p] !== py[q]) { sx += refine.v(px[p], Math.min(py[p], py[q]), Math.max(py[p], py[q])); kx++; }
    }
    if (kx) cx[i] = px[i] + sx / kx;
    if (ky) cy[i] = py[i] + sy / ky;
  }

  // Sub-pixel edge placement for pictures traced at their own size. Each boundary between two
  // labels runs along the pixel grid; the anti-aliased colours of the pixels on both sides tell
  // how far the real edge sits from that grid line. Colours are compared premultiplied by alpha,
  // so soft edges against transparency work the same way.
  function premulAt(data, i) { const p = i * 4, a = data[p + 3] / 255; return [data[p] * a, data[p + 1] * a, data[p + 2] * a, data[p + 3]]; }
  // share of colour cb inside pixel colour p that otherwise belongs to ca, or -1 when unclear
  // far: how far off the line between the two colours the pixel may be, as a share of their distance squared
  function mixShare(p, ca, cb, far) {
    const d0 = cb[0] - ca[0], d1 = cb[1] - ca[1], d2 = cb[2] - ca[2], d3 = cb[3] - ca[3];
    const dd = d0 * d0 + d1 * d1 + d2 * d2 + d3 * d3;
    if (dd < 1600) return -1;
    const e0 = p[0] - ca[0], e1 = p[1] - ca[1], e2 = p[2] - ca[2], e3 = p[3] - ca[3];
    const t = (e0 * d0 + e1 * d1 + e2 * d2 + e3 * d3) / dd;
    const r0 = e0 - t * d0, r1 = e1 - t * d1, r2 = e2 - t * d2, r3 = e3 - t * d3;
    // a pixel far off the line between the two colours is mixed with something else: skip it
    if (r0 * r0 + r1 * r1 + r2 * r2 + r3 * r3 > (far || 0.06) * dd + 900) return -1;
    return t < 0 ? 0 : t > 1 ? 1 : t;
  }

  // Coverage for the 4x rebuild of small pictures: share of label lab's colour inside source pixel i,
  // read from the anti-aliasing against the one other label next to it; -1 when unclear (a third
  // colour nearby, colours too close, or the pixel is not a clean mix of the two).
  function makeCoverage(labels, data, w, h, colorOf) {
    const pal = new Map();
    const col = (l) => { let c = pal.get(l); if (!c) { c = colorOf(l); pal.set(l, c); } return c; };
    return (i, lab) => {
      const own = labels[i], x = i % w, y = (i / w) | 0;
      // k = sides of the pixel that face the other colour. With two (a corner, or a step of a
      // slanted edge) the pixel holds the overlap of two half-planes, about the product of their
      // coverages; the field wants one half-plane's, so take the square root (else corners round off).
      let other = -1, k = 0;
      for (const j of [x > 0 ? i - 1 : -1, x + 1 < w ? i + 1 : -1, y > 0 ? i - w : -1, y + 1 < h ? i + w : -1]) {
        if (j < 0 || (labels[j] === lab) === (own === lab)) continue;
        k++; if (own === lab) { if (other >= 0 && labels[j] !== other) return -1; other = labels[j]; }
      }
      if (k < 1 || k > 2) return -1;
      const p = premulAt(data, i);
      if (own !== lab) {
        const t = mixShare(p, col(own), col(lab));
        return t < 0 ? -1 : k === 2 ? 1 - Math.sqrt(1 - t) : t;
      }
      const t = mixShare(p, col(lab), col(other));
      return t < 0 ? -1 : k === 2 ? Math.sqrt(1 - t) : 1 - t;
    };
  }

  function makeRefiner(labels, data, w, h, colorOf, minRun) {
    const MAXSHIFT = 0.6;
    const pre = (i) => premulAt(data, i);
    const pal = new Map();
    const col = (l) => { let c = pal.get(l); if (!c) { c = colorOf(l); pal.set(l, c); } return c; };
    const frac = mixShare;
    // offset of the edge between pixel A and pixel B, measured from their shared side towards B
    function pair(ia, ib) {
      const la = labels[ia], lb = labels[ib];
      if (la === lb) return null;
      const ca = col(la), cb = col(lb);
      const ta = frac(pre(ia), ca, cb), tb = frac(pre(ib), cb, ca);
      if (ta < 0 && tb < 0) return null;
      return (tb < 0 ? 0 : tb) - (ta < 0 ? 0 : ta);
    }
    function avg(list) {
      let sum = 0, k = 0;
      for (const v of list) if (v !== null) { sum += v; k++; }
      if (!k) return 0;
      const m = sum / k;
      return m > MAXSHIFT ? MAXSHIFT : m < -MAXSHIFT ? -MAXSHIFT : m;
    }
    return {
      minRun: minRun,
      // horizontal grid line y, columns x0..x1-1: rows y-1 (above) and y (below); + is down
      h(x0, x1, y) {
        if (y <= 0 || y >= h) return 0;
        const v = [];
        for (let x = x0; x < x1; x++) v.push(pair((y - 1) * w + x, y * w + x));
        return avg(v);
      },
      // vertical grid line x, rows y0..y1-1: columns x-1 (left) and x (right); + is right
      v(x, y0, y1) {
        if (x <= 0 || x >= w) return 0;
        const v = [];
        for (let y = y0; y < y1; y++) v.push(pair(y * w + x - 1, y * w + x));
        return avg(v);
      }
    };
  }

  // Curve refinement: a fitted cubic follows the pixel staircase, which is up to half a pixel off the
  // real edge. The anti-aliasing tells where the edge really is: along the curve's normal, the edge
  // sits where the picture is half one colour and half the other. Each cubic's two inner control
  // points are re-solved (least squares, ends and tangent directions free) to pass through those
  // points. Ends stay put, so shared borders and corners still meet. Skipped when unclear.
  // Run twice: the second pass measures along the normals of the corrected curve.
  const CR_MIN_SIZE = 100, CR_SAMPLES = 24, CR_SAMPLES_MIN = 10, CR_REACH = 1.5, CR_STEP = 0.25, CR_MAXMOVE = 1.3, CR_MIN = 5;
  function makeCurveRefiner(data, w, h, S, colorOf) {
    const pal = new Map();
    const col = (l) => { let c = pal.get(l); if (!c) { c = colorOf(l); pal.set(l, c); } return c; };
    const px4 = [0, 0, 0, 0]; // reused: mixShare reads it before the next call
    // premultiplied colour at a point in source pixels (bilinear between pixel centres)
    function at(x, y) {
      x -= 0.5; y -= 0.5;
      const x0 = Math.max(0, Math.min(w - 1, Math.floor(x))), y0 = Math.max(0, Math.min(h - 1, Math.floor(y)));
      const x1 = Math.min(w - 1, x0 + 1), y1 = Math.min(h - 1, y0 + 1);
      const fx = Math.max(0, Math.min(1, x - x0)), fy = Math.max(0, Math.min(1, y - y0));
      const pa = (y0 * w + x0) * 4, pb = (y0 * w + x1) * 4, pc = (y1 * w + x0) * 4, pd = (y1 * w + x1) * 4;
      const wa = (1 - fx) * (1 - fy) * data[pa + 3] / 255, wb = fx * (1 - fy) * data[pb + 3] / 255, wc = (1 - fx) * fy * data[pc + 3] / 255, wd = fx * fy * data[pd + 3] / 255;
      for (let k = 0; k < 3; k++) px4[k] = data[pa + k] * wa + data[pb + k] * wb + data[pc + k] * wc + data[pd + k] * wd;
      px4[3] = (wa + wb + wc + wd) * 255;
      return px4;
    }
    // signed distance (source pixels) along n from p to where the share of cb crosses one half
    function crossing(px, py, nx, ny, ca, cb) {
      let prev = null, prevD = 0, best = null;
      for (let d = -CR_REACH; d <= CR_REACH + 1e-9; d += CR_STEP) {
        const t = mixShare(at(px + nx * d, py + ny * d), ca, cb);
        if (t < 0) { prev = null; continue; }
        if (prev !== null && (prev - 0.5) * (t - 0.5) <= 0 && prev !== t) {
          const z = prevD + (0.5 - prev) / (t - prev) * CR_STEP;
          if (best === null || Math.abs(z) < Math.abs(best)) best = z;
        }
        prev = t; prevD = d;
      }
      return best;
    }
    // la, lb: the labels on the two sides of the whole border; or sideAt(x, y) (grid units) gives the
    // label at a point, read on both sides of each curve (stacked layers, whose outline borders many colours)
    const refine = (f, la, lb, sideAt) => {
      let ca = null, cb = null;
      if (!sideAt) {
        if (la === lb || la >= OUTSIDE || lb >= OUTSIDE) return f;
        ca = col(la); cb = col(lb);
        if (!ca[3] || !cb[3]) return f;
      }
      let p0 = f.start, out = null;
      for (let s = 0; s < f.segs.length; s++) {
        const seg = f.segs[s];
        if (!seg.c) { p0 = seg.l; continue; }
        const P0 = [p0[0] / S, p0[1] / S], P1 = [seg.c[0] / S, seg.c[1] / S], P2 = [seg.c[2] / S, seg.c[3] / S], P3 = [seg.c[4] / S, seg.c[5] / S];
        p0 = [seg.c[4], seg.c[5]];
        if (sideAt) {
          // the two colours one pixel either side of the curve's middle
          const mx = 0.125 * P0[0] + 0.375 * P1[0] + 0.375 * P2[0] + 0.125 * P3[0], my = 0.125 * P0[1] + 0.375 * P1[1] + 0.375 * P2[1] + 0.125 * P3[1];
          const tx = P3[0] + P2[0] - P1[0] - P0[0], ty = P3[1] + P2[1] - P1[1] - P0[1], tl = Math.hypot(tx, ty);
          if (tl < 1e-6) continue;
          const a = sideAt((mx - ty / tl) * S, (my + tx / tl) * S), b = sideAt((mx + ty / tl) * S, (my - tx / tl) * S);
          if (a === b || a >= OUTSIDE || b >= OUTSIDE) continue;
          ca = col(a); cb = col(b);
          if (!ca[3] || !cb[3]) continue;
        }
        // a short curve crosses few pixels: more samples than that add nothing
        const N = Math.max(CR_SAMPLES_MIN, Math.min(CR_SAMPLES, Math.ceil(2 * Math.hypot(P3[0] - P0[0], P3[1] - P0[1]))));
        let a11 = 0, a12 = 0, a22 = 0, r1x = 0, r1y = 0, r2x = 0, r2y = 0, k = 0;
        for (let i = 1; i < N; i++) {
          const t = i / N, u = 1 - t;
          const bx = u * u * u * P0[0] + 3 * u * u * t * P1[0] + 3 * u * t * t * P2[0] + t * t * t * P3[0];
          const by = u * u * u * P0[1] + 3 * u * u * t * P1[1] + 3 * u * t * t * P2[1] + t * t * t * P3[1];
          let dx = 3 * u * u * (P1[0] - P0[0]) + 6 * u * t * (P2[0] - P1[0]) + 3 * t * t * (P3[0] - P2[0]);
          let dy = 3 * u * u * (P1[1] - P0[1]) + 6 * u * t * (P2[1] - P1[1]) + 3 * t * t * (P3[1] - P2[1]);
          const L = Math.hypot(dx, dy);
          if (L < 1e-6) continue;
          const nx = -dy / L, ny = dx / L, z = crossing(bx, by, nx, ny, ca, cb);
          if (z === null) continue;
          const qx = bx + nx * z, qy = by + ny * z;
          const b1 = 3 * u * u * t, b2 = 3 * u * t * t, b0 = u * u * u, b3 = t * t * t;
          const rx = qx - b0 * P0[0] - b3 * P3[0], ry = qy - b0 * P0[1] - b3 * P3[1];
          a11 += b1 * b1; a12 += b1 * b2; a22 += b2 * b2; r1x += b1 * rx; r1y += b1 * ry; r2x += b2 * rx; r2y += b2 * ry; k++;
        }
        if (k < CR_MIN) continue;
        const det = a11 * a22 - a12 * a12;
        if (Math.abs(det) < 1e-9) continue;
        const N1 = [(a22 * r1x - a12 * r2x) / det, (a22 * r1y - a12 * r2y) / det];
        const N2 = [(a11 * r2x - a12 * r1x) / det, (a11 * r2y - a12 * r1y) / det];
        // keep the change small: the new curve may move at most CR_MAXMOVE source pixels anywhere
        let move = 0;
        for (let i = 1; i < 8; i++) {
          const t = i / 8, b1 = 3 * (1 - t) * (1 - t) * t, b2 = 3 * (1 - t) * t * t;
          move = Math.max(move, Math.hypot(b1 * (N1[0] - P1[0]) + b2 * (N2[0] - P2[0]), b1 * (N1[1] - P1[1]) + b2 * (N2[1] - P2[1])));
        }
        if (move > CR_MAXMOVE) continue;
        if (!out) out = f.segs.slice();
        out[s] = { c: [N1[0] * S, N1[1] * S, N2[0] * S, N2[1] * S, seg.c[4], seg.c[5]] };
      }
      return out ? Object.assign({}, f, { segs: out }) : f;
    };
    return (f, la, lb, sideAt) => {
      const once = refine(f, la, lb, sideAt);
      return once === f ? f : refine(once, la, lb, sideAt);
    };
  }

  function reverseFit(f) {
    const pts = [f.start];
    for (const s of f.segs) pts.push(s.l ? [s.l[0], s.l[1]] : [s.c[4], s.c[5]]);
    const segs = [];
    for (let i = f.segs.length - 1; i >= 0; i--) {
      const s = f.segs[i], to = pts[i];
      segs.push(s.l ? { l: [to[0], to[1]] } : { c: [s.c[2], s.c[3], s.c[0], s.c[1], to[0], to[1]] });
    }
    return { start: pts[pts.length - 1], segs };
  }

  // Small outlines in a big picture. A picture under RECON_MAX is rebuilt at RECON_SCALE x before
  // tracing; a bigger one is traced on its own pixels, where the stair steps of a 60 px star hide its
  // shape. So each closed outline of FINE_MIN to FINE_MAX px gets the same rebuild on its own small patch.
  // Returns fine(pxs, pys, settings): the fitted outline in picture pixels, or null to fit it as it is.
  const FINE_MIN = 9, FINE_MAX = 160;
  function makeFineFitter(labels, data, w, h, colorOf) {
    const S = RECON_SCALE, pad = 3;
    return (pxs, pys, base) => {
      const n = pxs.length;
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, area = 0;
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        if (pxs[i] < x0) x0 = pxs[i]; if (pxs[i] > x1) x1 = pxs[i]; if (pys[i] < y0) y0 = pys[i]; if (pys[i] > y1) y1 = pys[i];
        area += pxs[i] * pys[j] - pxs[j] * pys[i];
      }
      const big = Math.max(x1 - x0, y1 - y0);
      if (big < FINE_MIN || big > FINE_MAX || Math.min(x1 - x0, y1 - y0) < 3) return null;
      const ox = Math.max(0, x0 - pad), oy = Math.max(0, y0 - pad), bw = Math.min(w, x1 + pad) - ox, bh = Math.min(h, y1 + pad) - oy;
      // the filled outline: every vertical step of it flips the cells to its right
      const mask = new Uint8Array(bw * bh);
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        if (pxs[i] === pxs[j] && pxs[i] - ox < bw) mask[(Math.min(pys[i], pys[j]) - oy) * bw + pxs[i] - ox] ^= 1;
      }
      for (let y = 0; y < bh; y++) for (let x = 1; x < bw; x++) mask[y * bw + x] ^= mask[y * bw + x - 1];
      // makeCoverage for inside / outside, with the colours of the real labels on both sides
      const cov = (i, side) => {
        const x = i % bw, y = (i / bw) | 0, own = mask[i], g = (y + oy) * w + x + ox;
        let other = -1, k = 0;
        for (const [ok, a, b] of [[x > 0, i - 1, g - 1], [x + 1 < bw, i + 1, g + 1], [y > 0, i - bw, g - w], [y + 1 < bh, i + bw, g + w]]) {
          if (!ok || mask[a] === own) continue;
          if (other >= 0 && labels[b] !== other) return -1;
          other = labels[b]; k++;
        }
        if (k < 1 || k > 2) return -1;
        const t = mixShare(premulAt(data, g), colorOf(labels[g]), colorOf(other));
        if (t < 0) return -1;
        const mine = k === 2 ? Math.sqrt(1 - t) : 1 - t;
        return own === side ? mine : 1 - mine;
      };
      const W = bw * S, H = bh * S, hi = reconstructLabels(mask, bw, bh, S, cov);
      let best = null, bestArea = 0;
      walkLoops(buildEdges(hi, W, H), W, H, (buf, m, rx, ry) => {
        if (!hi[ry * W + rx]) return;
        const X = new Float64Array(m), Y = new Float64Array(m);
        for (let i = 0; i < m; i++) { X[i] = buf[i] % (W + 1); Y[i] = (buf[i] / (W + 1)) | 0; }
        let a = 0;
        for (let i = 0; i < m; i++) { const j = (i + 1) % m; a += X[i] * Y[j] - X[j] * Y[i]; }
        if (Math.abs(a) > Math.abs(bestArea)) { best = [X, Y]; bestArea = a; }
      });
      // an outline that touches itself falls apart in the rebuild: keep the original
      if (!best || Math.abs(Math.abs(bestArea) / (S * S) - Math.abs(area)) > 0.5 * n) return null;
      if (Math.sign(bestArea) !== Math.sign(area)) { best[0].reverse(); best[1].reverse(); }
      const f = fitPolyline(best[0], best[1], true, Object.assign({}, base, { err: base.err * S * S * RECON_ERR, lineErr: base.lineErr * S * S, smooth: base.smooth + RECON_SMOOTH, scale: S, roundMin: ROUND_MIN_COVERAGE, refine: null, frame: null }));
      const px = (v) => v / S + ox, py = (v) => v / S + oy;
      return Object.assign({}, f, {
        start: [px(f.start[0]), py(f.start[1])],
        segs: f.segs.map((s) => s.l ? { l: [px(s.l[0]), py(s.l[1])] } : Object.assign({}, s, { c: s.c.map((v, i) => i % 2 ? py(v) : px(v)) }))
      });
    };
  }

  // ---------------- 6a. cutouts: shared boundary graph ----------------
  // Meeting points of three or more regions. The pixels there blend three colours, so on the 4x rebuild the
  // outline is unreliable for a pixel or two: the point came out misplaced and bent every border that ends
  // in it. Each border is followed back from its clean part as a straight line, and the point goes where
  // the lines cross. The clean part starts JN_NEAR source pixels from the point and is up to JN_FAR long;
  // it must be straight (rms JN_RMS, or JN_RMS_SHORT for the shortest ones). JN_HOLD ties the point weakly to its
  // old place, which decides when the lines are nearly parallel; it never moves over JN_MOVE pixels.
  const JN_NEAR = 1.5, JN_FAR = 12, JN_RMS = 0.25, JN_RMS_SHORT = 0.4, JN_HOLD = 0.1, JN_MOVE = 3;
  function junctionArm(xs, ys, from, dir, sc) {
    const m = xs.length - 1, a = Math.round(JN_NEAR * sc);
    for (let far = JN_FAR; far >= 3; far--) {
      const b = Math.min(m, far * sc);
      if (b - a < 1.5 * sc) return null;
      let sx = 0, sy = 0, xx = 0, xy = 0, yy = 0;
      for (let k = a; k < b; k++) {
        const i = from + dir * k, x = (xs[i] + xs[i + dir]) / 2, y = (ys[i] + ys[i + dir]) / 2;
        sx += x; sy += y; xx += x * x; xy += x * y; yy += y * y;
      }
      const c = b - a, mx = sx / c, my = sy / c, cxx = xx / c - mx * mx, cxy = xy / c - mx * my, cyy = yy / c - my * my;
      const th = 0.5 * Math.atan2(2 * cxy, cxx - cyy), ux = Math.cos(th), uy = Math.sin(th);
      const rms = Math.sqrt(Math.max(0, cxx * uy * uy - 2 * cxy * ux * uy + cyy * ux * ux));
      if (rms <= (far > 5 ? JN_RMS : JN_RMS_SHORT) * sc) return { mx, my, ux, uy };
    }
    return null;
  }
  // The new place of the junction at (x0, y0), or null to leave it. maxMove is in outline units.
  function placeJunction(x0, y0, arms, W, H, maxMove) {
    if (arms.length < 2) return null;
    let a = JN_HOLD, b = 0, c = JN_HOLD, p = 0, q = 0;
    for (const L of arms) {
      const nx = -L.uy, ny = L.ux, d = nx * (L.mx - x0) + ny * (L.my - y0);
      a += nx * nx; b += nx * ny; c += ny * ny; p += nx * d; q += ny * d;
    }
    // on the picture's frame the point only slides along it
    const onX = x0 <= 0 || x0 >= W, onY = y0 <= 0 || y0 >= H, det = a * c - b * b;
    const dx = onX ? 0 : onY ? p / a : (p * c - q * b) / det, dy = onY ? 0 : onX ? q / c : (a * q - b * p) / det;
    if (Math.hypot(dx, dy) > maxMove) return null;
    return [Math.max(0, Math.min(W, x0 + dx)), Math.max(0, Math.min(H, y0 + dy))];
  }

  function traceCutouts(labels, w, h, settings, comp, queue, say) {
    const W = w + 1;
    if (!settings.compReady) labelComponents(labels, w, h, comp, queue, null);
    const ed = buildEdges(labels, w, h);
    const lab = (x, y) => (x < 0 || y < 0 || x >= w || y >= h) ? OUTSIDE : labels[y * w + x];
    const isJunction = (v) => {
      const x = v % W, y = (v / W) | 0;
      const a = lab(x - 1, y - 1), b = lab(x, y - 1), c = lab(x - 1, y), d = lab(x, y);
      let k = 1;
      if (b !== a) k++;
      if (c !== a && c !== b) k++;
      if (d !== a && d !== b && d !== c) k++;
      if (k >= 3) return true;
      return k === 2 && a === d && b === c && a !== b;
    };
    const edgeKey = (u, v) => { const a = Math.min(u, v), b = Math.max(u, v); return b - a === 1 ? a * 2 : a * 2 + 1; };
    const fitted = new Map();
    const shapes = new Map(); // comp -> { label, contours, area }
    let loops = 0, nodes = 0;
    const vx = (v) => v % W, vy = (v) => (v / W) | 0;
    // the two labels on either side of the grid edge u-v
    const sidesOf = (u, v) => {
      const x0 = Math.min(vx(u), vx(v)), y0 = Math.min(vy(u), vy(v));
      return vy(u) === vy(v) ? [lab(x0, y0 - 1), lab(x0, y0)] : [lab(x0 - 1, y0), lab(x0, y0)];
    };
    const softCache = new Map();
    // a looser, smoother fit for faint borders (factor 1 = unchanged)
    const softer = (base, k) => {
      if (!(k > 1.01)) return base;
      const key = (base === settings.small ? "s" : "b") + k.toFixed(2);
      let st = softCache.get(key);
      if (!st) {
        st = Object.assign({}, base, { err: base.err * k, lineErr: base.lineErr * k, smooth: base.smooth + (k > 2 ? 1 : 0) });
        softCache.set(key, st);
      }
      return st;
    };

    // regions of one colour that touch only at a corner: no third colour, nothing to repair
    const isSaddle = (v) => lab(vx(v) - 1, vy(v) - 1) === lab(vx(v), vy(v)) && lab(vx(v), vy(v) - 1) === lab(vx(v) - 1, vy(v));
    const all = [], junctions = new Map(), seen = new Set(), moved = new Map();
    walkLoops(ed, w, h, (buf, n, rx, ry) => {
      const cell = ry * w + rx;
      let area = 0;
      for (let i = 0; i < n; i++) { const a = buf[i], b = buf[(i + 1) % n]; area += vx(a) * vy(b) - vx(b) * vy(a); }
      // break the loop into chains at junction vertices
      const J = [];
      for (let i = 0; i < n; i++) if (isJunction(buf[i])) J.push(i);
      const chains = [];
      if (!J.length) {
        let m = 0;
        for (let i = 1; i < n; i++) if (buf[i] < buf[m]) m = i;
        const verts = new Int32Array(n + 1);
        for (let i = 0; i <= n; i++) verts[i] = buf[(m + i) % n];
        chains.push({ verts, closed: true });
      } else {
        for (let j = 0; j < J.length; j++) {
          const a = J[j], b = j + 1 < J.length ? J[j + 1] : J[0] + n;
          const verts = new Int32Array(b - a + 1);
          for (let i = a; i <= b; i++) verts[i - a] = buf[i % n];
          chains.push({ verts, closed: false });
        }
      }
      all.push({ cell, area, chains });
      if (settings.scale > 1) for (const { verts: V, closed } of chains) {
        const m = V.length - 1;
        if (closed) continue;
        const key = Math.min(edgeKey(V[0], V[1]), edgeKey(V[m - 1], V[m]));
        if (seen.has(key)) continue; // the region on the other side walks the same border
        seen.add(key);
        const xs = Array.from(V, vx), ys = Array.from(V, vy);
        for (const [i, dir] of [[0, 1], [m, -1]]) {
          if (isSaddle(V[i])) continue;
          let J = junctions.get(V[i]);
          if (!J) junctions.set(V[i], J = { arms: [], shortest: Infinity });
          const arm = junctionArm(xs, ys, i, dir, settings.scale);
          if (arm) J.arms.push(arm);
          J.shortest = Math.min(J.shortest, m);
        }
      }
    });
    junctions.forEach((J, v) => {
      const p = placeJunction(vx(v), vy(v), J.arms, w, h, Math.min(JN_MOVE * settings.scale, J.shortest / 2));
      if (p) moved.set(v, p);
    });
    for (const { cell, area, chains } of all) {
      loops++;
      if (loops % 400 === 0) say(null, "Tracing shared borders…");
      const cid = comp[cell], contour = { start: null, segs: [] };
      for (const ch of chains) {
        const V = ch.verts, m = V.length - 1;
        const e1 = edgeKey(V[0], V[1]), e2 = edgeKey(V[m - 1], V[m]);
        const forward = e1 < e2 || (e1 === e2 && V[0] < V[m]);
        const key = Math.min(e1, e2);
        let f = fitted.get(key);
        if (!f) {
          const seq = forward ? V : V.slice().reverse();
          let pxs, pys;
          if (ch.closed) { pxs = new Float64Array(m); pys = new Float64Array(m); for (let i = 0; i < m; i++) { pxs[i] = vx(seq[i]); pys[i] = vy(seq[i]); } }
          else { pxs = new Float64Array(m + 1); pys = new Float64Array(m + 1); for (let i = 0; i <= m; i++) { pxs[i] = vx(seq[i]); pys[i] = vy(seq[i]); } }
          // v2: a loop that is entirely a small shape (one closed chain) gets the smoother fit
          let fitWith = (ch.closed && settings.small && Math.abs(area) / 2 < SMALL_AREA * settings.scale * settings.scale) ? settings.small : settings;
          const isThin = settings.thin && settings.thinShare(pxs, pys) >= THIN_PART;
          if (isThin) fitWith = settings.thin;
          else if (settings.softness) fitWith = softer(fitWith, settings.softness(sidesOf(seq[0], seq[1])));
          f = (ch.closed && settings.fine && settings.fine(pxs, pys, fitWith)) || fitPolyline(pxs, pys, ch.closed, fitWith, moved.get(seq[0]), moved.get(seq[m]));
          if (settings.curveRefine && !isThin) { const sd = sidesOf(seq[0], seq[1]); f = settings.curveRefine(f, sd[0], sd[1]); }
          if (ch.closed) f = { start: f.start, segs: f.segs, closed: true };
          fitted.set(key, f);
          nodes += f.segs.length;
        }
        const use = forward ? f : reverseFit(f);
        if (!contour.start) contour.start = use.start;
        for (const s of use.segs) contour.segs.push(s);
      }
      let sh = shapes.get(cid);
      if (!sh) { sh = { label: labels[cell], contours: [], area: 0 }; shapes.set(cid, sh); }
      if (area > 0) { sh.contours.unshift(contour); sh.area += area / 2; } else sh.contours.push(contour);
    }
    return { shapes, nodes };
  }

  // ---------------- 6c. gradient fills ----------------
  // A region whose colour changes smoothly (a sky, a shaded button) used to come out as flat bands.
  // Its inner pixels are fitted with a colour plane c = mean + bx*x + by*y per channel. When the plane
  // explains at least GRAD_GAIN of the colour variance and the colour changes by GRAD_SPAN levels or
  // more across the region, the region gets a linear gradient along the plane's main direction.
  // Neighbouring bands of one gradient each fit the same slope, so their shared borders disappear.
  // GRAD_MIN: fewest inner source pixels; GRAD_REACH: gradient ends at +-sqrt(3) standard deviations
  // of the region along the direction (the exact ends for an even spread).
  // A staircase of flat colours merged into one region also fits a plane well, so a candidate must
  // also hold at least GRAD_LEVELS distinct colours, none of them on more than GRAD_TOP of its pixels.
  const GRAD_MIN = 150, GRAD_GAIN = 0.15, GRAD_SPAN = 10, GRAD_REACH = Math.sqrt(3), GRAD_LEVELS = 8, GRAD_TOP = 0.25;
  function addGradients(shapes, labels, w, h, comp, data, sw, S) {
    let maxId = -1;
    shapes.forEach((sh, cid) => { if (sh.label !== TRANSPARENT && cid > maxId) maxId = cid; });
    if (maxId < 0) return 0;
    const A = new Float64Array((maxId + 1) * 18), d = S; // d: an edge pixel is one source pixel from another colour
    // source pixel offset of an inner pixel of a region, or -1
    const inner = (x, y) => {
      const i = y * w + x, l = labels[i];
      if (l === TRANSPARENT || x < d || y < d || x >= w - d || y >= h - d) return -1;
      if (labels[i - d] !== l || labels[i + d] !== l || labels[i - d * w] !== l || labels[i + d * w] !== l) return -1;
      const c = comp[i];
      if (c < 0 || c > maxId) return -1;
      const p = (((y / S) | 0) * sw + ((x / S) | 0)) * 4;
      return data[p + 3] < 128 ? -1 : p;
    };
    // Sums over the inner pixels, whole runs of one region and one colour at a time. Every term is a
    // multiple of 1/4 far below 2^53, so the closed forms give the same sums as pixel by pixel.
    const words = pixelWords(data), sq = (k) => k * (2 * k - 1) * (2 * k + 1) / 12; // sum of (x + 0.5)^2 for x < k
    for (let y = d; y < h - d; y++) {
      const row = y * w, srow = ((y / S) | 0) * sw, Y = y + 0.5;
      for (let x = d; x < w - d;) {
        const i = row + x, l = labels[i], c = comp[i];
        let e = x;
        const col = words[srow + ((x / S) | 0)];
        while (e < w - d) {
          const j = row + e;
          if (labels[j] !== l || labels[j - d] !== l || labels[j + d] !== l || labels[j - d * w] !== l || labels[j + d * w] !== l || comp[j] !== c || words[srow + ((e / S) | 0)] !== col) break;
          e++;
        }
        if (e === x) { x++; continue; }
        const a = x, m = e - a, p = (srow + ((a / S) | 0)) * 4;
        x = e;
        if (l === TRANSPARENT || c < 0 || c > maxId || data[p + 3] < 128) continue;
        const o = c * 18, X1 = (e * e - a * a) / 2;
        A[o] += m; A[o + 1] += X1; A[o + 2] += Y * m; A[o + 3] += sq(e) - sq(a); A[o + 4] += X1 * Y; A[o + 5] += Y * Y * m;
        for (let ch = 0; ch < 3; ch++) { const v = data[p + ch], q = o + 6 + ch * 4; A[q] += v * m; A[q + 1] += X1 * v; A[q + 2] += Y * v * m; A[q + 3] += v * v * m; }
      }
    }
    const cand = new Map();
    shapes.forEach((sh, cid) => {
      if (sh.label === TRANSPARENT || cid > maxId) return;
      const o = cid * 18, n = A[o];
      if (n < GRAD_MIN * S * S) return;
      const mx = A[o + 1] / n, my = A[o + 2] / n;
      const cxx = A[o + 3] / n - mx * mx, cxy = A[o + 4] / n - mx * my, cyy = A[o + 5] / n - my * my;
      const det = cxx * cyy - cxy * cxy;
      if (!(det > 1e-6)) return;
      let flat = 0, plane = 0, gxx = 0, gxy = 0, gyy = 0;
      const B = [], M = [];
      for (let ch = 0; ch < 3; ch++) {
        const q = o + 6 + ch * 4, m = A[q] / n;
        const vx = A[q + 1] / n - mx * m, vy = A[q + 2] / n - my * m, vv = A[q + 3] / n - m * m;
        const bx = (cyy * vx - cxy * vy) / det, by = (cxx * vy - cxy * vx) / det;
        flat += vv; plane += vv - (bx * vx + by * vy);
        B.push([bx, by]); M.push(m);
        gxx += bx * bx; gxy += bx * by; gyy += by * by;
      }
      if (!(flat > 0) || plane > GRAD_GAIN * flat) return;
      // main direction: the larger eigenvector of the summed slope matrix
      const tr = gxx + gyy, l1 = tr / 2 + Math.sqrt(Math.max(0, tr * tr / 4 - (gxx * gyy - gxy * gxy)));
      let dx = gxy, dy = l1 - gxx;
      if (Math.abs(dx) + Math.abs(dy) < 1e-12) { dx = gxx >= gyy ? 1 : 0; dy = 1 - dx; }
      const len = Math.hypot(dx, dy); dx /= len; dy /= len;
      const reach = GRAD_REACH * Math.sqrt(Math.max(0, dx * dx * cxx + 2 * dx * dy * cxy + dy * dy * cyy));
      const c1 = [], c2 = [];
      let span = 0;
      for (let ch = 0; ch < 3; ch++) {
        const k = (B[ch][0] * dx + B[ch][1] * dy) * reach;
        c1.push(M[ch] - k); c2.push(M[ch] + k); span = Math.max(span, Math.abs(2 * k));
      }
      if (span < GRAD_SPAN) return;
      cand.set(cid, { x1: mx - dx * reach, y1: my - dy * reach, x2: mx + dx * reach, y2: my + dy * reach, c1: hex(c1), c2: hex(c2) });
    });
    if (!cand.size) return 0;
    // second pass, candidates only: count each region's distinct colours (one count per source pixel)
    const hist = new Map();
    cand.forEach((_, cid) => hist.set(cid, new Map()));
    for (let y = 0; y < h; y += S) for (let x = 0; x < w; x += S) {
      const m = hist.get(comp[y * w + x]);
      if (!m) continue;
      const p = inner(x, y);
      if (p < 0) continue;
      const k = (data[p] << 16) | (data[p + 1] << 8) | data[p + 2];
      m.set(k, (m.get(k) || 0) + 1);
    }
    let made = 0;
    cand.forEach((g, cid) => {
      const m = hist.get(cid);
      let n = 0, top = 0;
      m.forEach((v) => { n += v; if (v > top) top = v; });
      if (m.size < GRAD_LEVELS || top > GRAD_TOP * n) return;
      shapes.get(cid).grad = g;
      made++;
    });
    return made;
  }

  // ---------------- 6b. stacked ----------------
  function traceStacked(labels, w, h, order, settings, comp, queue, say) {
    const n = w * h, mask = new Uint8Array(n), mlab = new Uint8Array(n);
    const labelAt = (x, y) => { x = Math.floor(x); y = Math.floor(y); return x < 0 || y < 0 || x >= w || y >= h ? OUTSIDE : labels[y * w + x]; };
    const rank = new Int16Array(256).fill(-1);
    order.forEach((l, r) => { rank[l] = r; });
    const out = [];
    let nodes = 0;
    // An outline that no removed colour touches comes back unchanged in the next layer. Its fit reads
    // only the outline and the full label map, so it is fitted once and copied (callers may edit fits).
    const fits = new Map();
    for (let r = 0; r < order.length; r++) {
      say(0.45 + 0.5 * (r / order.length), "Tracing shapes…");
      for (let i = 0; i < n; i++) { const l = labels[i]; const on = l !== TRANSPARENT && rank[l] >= r ? 1 : 0; mask[i] = on; mlab[i] = on; }
      labelComponents(mlab, w, h, comp, queue, mask);
      const ed = buildEdges(mlab, w, h);
      // only keep edges around the mask (the "0" region is not drawn)
      const W = w + 1;
      for (let y = 0; y <= h; y++) for (let x = 0; x <= w; x++) {
        const v = y * W + x;
        let e = ed[v];
        if (!e) continue;
        if ((e & 1) && !(y < h && x < w && mask[y * w + x])) e &= ~1;
        if ((e & 2) && !(y < h && x > 0 && mask[y * w + x - 1])) e &= ~2;
        if ((e & 4) && !(y > 0 && x > 0 && mask[(y - 1) * w + x - 1])) e &= ~4;
        if ((e & 8) && !(y > 0 && x < w && mask[(y - 1) * w + x])) e &= ~8;
        ed[v] = e;
      }
      const shapes = new Map();
      walkLoops(ed, w, h, (buf, len, rx, ry) => {
        const cid = comp[ry * w + rx];
        const pxs = new Float64Array(len), pys = new Float64Array(len);
        let area = 0;
        for (let i = 0; i < len; i++) { pxs[i] = buf[i] % W; pys[i] = (buf[i] / W) | 0; }
        for (let i = 0; i < len; i++) { const j = (i + 1) % len; area += pxs[i] * pys[j] - pxs[j] * pys[i]; }
        const key = Array.prototype.join.call(buf.subarray(0, len), ",");
        let f = fits.get(key);
        if (f) f = structuredClone(f);
        else {
          const isThin = settings.thin && settings.thinShare(pxs, pys) >= THIN_PART;
          const fitWith = isThin ? settings.thin : (settings.small && Math.abs(area) / 2 < SMALL_AREA * settings.scale * settings.scale) ? settings.small : settings;
          f = (settings.fine && settings.fine(pxs, pys, fitWith)) || fitPolyline(pxs, pys, true, fitWith);
          if (settings.curveRefine && !isThin) f = settings.curveRefine(f, 0, 0, labelAt);
          fits.set(key, structuredClone(f));
        }
        nodes += f.segs.length;
        let sh = shapes.get(cid);
        if (!sh) { sh = { contours: [], area: 0 }; shapes.set(cid, sh); }
        if (area > 0) { sh.contours.unshift(f); sh.area += area / 2; } else sh.contours.push(f);
      });
      out.push({ label: order[r], shapes: Array.from(shapes.values()).filter((s) => s.contours.length).sort((a, b) => b.area - a.area) });
    }
    return { layers: out, nodes };
  }

  // ---------------- main entry ----------------
  const DETAIL = [
    { minArea: 40, err: 2.0, smooth: 3 },
    { minArea: 16, err: 1.25, smooth: 2 },
    { minArea: 6, err: 0.8, smooth: 2 },
    { minArea: 3, err: 0.55, smooth: 1 },
    { minArea: 1, err: 0.35, smooth: 1 }
  ];
  const CORNER_DEG = [105, 75, 60, 42, 30];
  const RIGHT_ANGLE_DEG = 80;
  // straight / arc acceptance for a side between corners, in source pixels
  const RUN_LINE_TOL = 0.6, RUN_ARC_TOL = 0.55;
  // Line-first fitting (in source pixels): a side is straight when its points stay within LINE_RMS
  // (rms) and LINE_MAX (max) of the fitted line, more on blurred pictures; sides shorter than
  // LINE_MIN_LEN are left to the curve fitter. A corner may move up to LINE_CORNER_MOVE to where
  // its two straight sides cross; LINE_SNAP is the end-to-end drift under which a line is made
  // exactly horizontal or vertical.
  const LINE_RMS = 0.3, LINE_MAX = 0.6, LINE_RMS_BLUR = 0.25, LINE_MAX_BLUR = 0.6;
  const LINE_MIN_LEN = 6, LINE_CORNER_MOVE = 1.5, LINE_SNAP = 0.5;
  // Edge width (px, 10-90%) at which a picture starts to count as blurred, and is fully blurred.
  const BLUR_W0 = 1.8, BLUR_W1 = 3.3;
  // A palette colour counts as a thin strip when at least this share of its pixels lie on a border.
  const UNBLEND_THIN = 0.55;
  // Extra tolerance for exact shapes on a fully blurred picture (x1 + PRIM_BLUR).
  const PRIM_BLUR = 1.0;
  // Corner radius (px) per unit of blur that still counts as a sharp corner.
  const ROUND_BLUR = 4;
  // Blurred or JPEG-compressed pictures (blur 0..1): specks up to (1 + BLUR_SPECK x blur) times the
  // usual size are removed (ringing leaves small islands), and outlines get BLUR_SMOOTH x blur extra
  // smoothing passes (their edges wobble). Measured on blurred JPEGs: 12% fewer nodes, error +0.4%.
  // A looser fitting tolerance cut more nodes but cost 10% more clearly wrong pixels.
  const BLUR_SPECK = 2, BLUR_SMOOTH = 2;
  // Radius (source px) under which a corner counts as sharp when the 4x rebuild uses anti-aliasing.
  const ROUND_MIN_COVERAGE = 1.75;

  function createSession(img) {
    const w = img.width, h = img.height, n = w * h;
    const data = img.data;
    let quantLast = null; // the last colour analysis
    const blurInfo = measureBlur(data, w, h);
    let comp = null, queue = null, hiComp = null, hiQueue = null, reconCache = null;

    function quant(opts, say, recon) {
      const binFlag = opts.iconLogoMode !== false ? 1 : 0;
      const keyFor = (centers) => (opts.unblend === false ? "nb:" : "") + "k:" + (opts.colors | 0) + (centers ? ":c:" + centers.map((c) => c.map((v) => v.toFixed(2)).join(",")).join(";") : "") + ":b" + binFlag + ":r" + (recon ? 1 : 0);
      const key = keyFor(opts.centers);
      if (quantLast && (quantLast.key === key || quantLast.centersKey === key)) return quantLast;
      // The editor sends the colours it was given back with every later change. Assigning the pixels afresh
      // to them gives slightly different areas, so when the analysis that chose them is no longer at hand
      // (undo, mirror), it is run again; colours it would not choose are taken as given.
      if (opts.centers) {
        const chosen = quant(Object.assign({}, opts, { centers: null }), say, recon);
        if (chosen.centersKey === key) return chosen;
      }
      say(0.04, "Binarizing & smoothing edges…");
      let srcData = recon ? bilateralFilter(data, w, h, 2, 1.5, 28) : data;
      if (!img.__binarized && opts.iconLogoMode !== false) {
        const copy = new Uint8ClampedArray(srcData);
        binarizeImageData({ width: w, height: h, data: copy }, opts);
        srcData = copy;
      }
      const filtered = snnFilter(srcData, w, h);
      say(0.1, "Finding colors…");
      clusterOk = opts.oklab != null ? !!opts.oklab : blurInfo.noise < OK_NOISE;
      flatOk = clusterOk && (opts.__blur != null ? opts.__blur : blurInfo.blur) < BLEND_EARLY_BLUR;
      let centers, bins = null;
      if (opts.centers && opts.centers.length) centers = opts.centers.map((c) => c.slice());
      else {
        bins = buildBins(filtered, n);
        centers = opts.colors > 0 ? fixedPalette(bins, opts.colors) : autoPalette(bins);
      }
      const labels = new Uint8Array(n), words = pixelWords(filtered);
      const assign = () => {
        const lut = new Int16Array(32768).fill(-1);
        // a bin takes the colour nearest its mean, not nearest its corner + 4: with close flat colours the rounded value moved a big area to the wrong one
        if (bins && flatOk) bins.keys.forEach((k, i) => { lut[k] = nearest(bins.cols[i], centers); });
        for (let i = 0; i < n;) {
          const s = i, v = words[i++], p = s * 4;
          while (i < n && words[i] === v) i++;
          if (filtered[p + 3] < 128) { labels.fill(TRANSPARENT, s, i); continue; }
          const k = ((filtered[p] >> 3) << 10) | ((filtered[p + 1] >> 3) << 5) | (filtered[p + 2] >> 3);
          let l = lut[k];
          if (l < 0) { l = nearest([(filtered[p] & 248) + 4, (filtered[p + 1] & 248) + 4, (filtered[p + 2] & 248) + 4], centers); lut[k] = l; }
          labels.fill(l, s, i);
        }
      };
      assign();
      const autoPal = bins && !(opts.colors > 0) && opts.__noBlendDrop !== true;
      // on a soft picture the blend bands are wide: drop their colours before the edge clean-up too
      if (autoPal && centers.length > 2 && (opts.__blur != null ? opts.__blur : blurInfo.blur) >= BLEND_EARLY_BLUR) {
        const drop = blendCenters(labels, w, h, centers, solidCenters(bins, centers));
        if (drop.size) { centers = centers.filter((_, j) => !drop.has(j)); assign(); }
      }
      say(0.2, "Cleaning blended edges…");
      clusterOk = false; flatOk = false;
      dehalo(labels, filtered, w, h, centers, 2);
      say(0.25, "Cleaning edges…"); edgeVote(labels, filtered, w, h, centers, 2);
      const blurNow = opts.__blur != null ? opts.__blur : blurInfo.blur;
      if (opts.unblend !== false && unblend(labels, filtered, w, h, centers, blurNow)) edgeVote(labels, filtered, w, h, centers, 1);
      // blend colours the edge clean-up above could not resolve: drop them (auto palette only)
      if (autoPal && centers.length > 2) {
        const drop = blendCenters(labels, w, h, centers, solidCenters(bins, centers));
        if (drop.size) {
          const keep = centers.map((_, j) => j).filter((j) => !drop.has(j)), remap = new Int16Array(centers.length).fill(-1);
          keep.forEach((j, q) => { remap[j] = q; });
          centers = keep.map((j) => centers[j]);
          for (let i = 0, p = 0; i < n; i++, p += 4) {
            const l = labels[i];
            if (l === TRANSPARENT) continue;
            labels[i] = remap[l] >= 0 ? remap[l] : nearest([filtered[p], filtered[p + 1], filtered[p + 2]], centers);
          }
          edgeVote(labels, filtered, w, h, centers, 1);
        }
      }
      let known = null;
      if (recon && opts.thin !== false && !opts.centers && blurNow <= THIN_BLUR && blurInfo.noise <= THIN_NOISE) {
        centers = centers.map((c) => c.slice());
        const deeper = deepenInk(labels, data, w, h, centers);
        if (autoPal) {
          // several paler versions of one ink are now the same colour: join them
          for (let j = 1; j < centers.length; j++) {
            const q = centers.findIndex((c, k) => k < j && (deeper.has(k) || deeper.has(j)) && dist2(c, centers[j]) < INK_SAME);
            if (q >= 0) for (let i = 0; i < n; i++) if (labels[i] === j) labels[i] = q;
          }
        }
        known = letterInk(labels, data, w, h, centers, autoPal).pairs;
      }
      let counts = new Array(centers.length).fill(0);
      if (known) for (let i = 0; i < n; i++) if (known[i]) counts[(known[i] - 1) & 255] += 1e-6; // lettering too faint to own a pixel keeps its ink
      for (let i = 0; i < n; i++) if (labels[i] !== TRANSPARENT) counts[labels[i]]++;
      if (!opts.centers && counts.some((c) => !c) && counts.some((c) => c)) {
        // colours that lost all their pixels in the clean-up
        const keep = counts.map((_, j) => j).filter((j) => counts[j]), to = new Uint8Array(256).fill(TRANSPARENT);
        keep.forEach((j, k) => { to[j] = k; });
        for (let i = 0; i < n; i++) labels[i] = to[labels[i]];
        if (known) for (let i = 0; i < n; i++) if (known[i]) known[i] = 1 + to[(known[i] - 1) >> 8] * 256 + to[(known[i] - 1) & 255];
        centers = keep.map((j) => centers[j]); counts = keep.map((j) => counts[j]);
      }
      counts = counts.map(Math.round);
      return quantLast = { centers, labels, counts, known, key, centersKey: keyFor(centers) };
    }

    // A picture of RECON_MAX or more is traced at its own size, which breaks strokes thinner than a pixel; one
    // with such lettering goes through the slower 4x path too. Decided once per picture, with automatic
    // colours, so that changing a setting never switches the method.
    let thinFound = null;
    function hasThin(say) {
      if (thinFound === null) {
        thinFound = false;
        if (n <= RECON_THIN_MAX && blurInfo.blur <= THIN_BLUR && blurInfo.noise <= THIN_NOISE) {
          const q = quant({ colors: 0, iconLogoMode: false }, say, false);
          thinFound = letterInk(q.labels.slice(), data, w, h, q.centers.map((c) => c.slice()), true).letters >= RECON_THIN_MIN;
          // the 4x path needs about 9 bytes for each of its pixels: without that memory, stay on the plain one
          if (thinFound) try { hiComp = new Int32Array(n * RECON_SCALE ** 2); hiQueue = new Int32Array(n * RECON_SCALE ** 2); } catch (e) { hiComp = hiQueue = null; thinFound = false; }
        }
      }
      return thinFound;
    }

    function trace(options, progress) {
      const opts = Object.assign({ colors: 0, detail: 2, corners: 2, layering: "cutouts", iconLogoMode: false, reconstruct: true, shapes: true, gradients: true, groups: null, transparent: [] }, options || {});
      const say = progress || function () {};
      const recon = opts.reconstruct !== false && w > 1 && h > 1 && (Math.max(w, h) < RECON_MAX || (opts.thin !== false && hasThin(say)));
      const S = recon ? RECON_SCALE : 1;
      const q = quant(opts, say, recon);
      const K = q.centers.length;
      const groupOf = opts.groups && opts.groups.length === K ? opts.groups : q.centers.map((_, i) => i);
      const G = Math.max(0, ...groupOf) + 1;
      // group colors: count-weighted mean of their member colors
      const gacc = Array.from({ length: G }, () => [0, 0, 0, 0]);
      q.centers.forEach((c, i) => { const a = gacc[groupOf[i]], wt = Math.max(1, q.counts[i]); a[0] += c[0] * wt; a[1] += c[1] * wt; a[2] += c[2] * wt; a[3] += wt; });
      const gcolor = gacc.map((a) => a[3] ? [a[0] / a[3], a[1] / a[3], a[2] / a[3]] : [0, 0, 0]);
      const transparent = new Set(opts.transparent || []);
      const stacked = opts.layering === "stacked";

      const labels = new Uint8Array(n), drawn = new Uint8Array(256).fill(TRANSPARENT);
      groupOf.forEach((g, l) => { if (!(stacked && transparent.has(g))) drawn[l] = g; });
      for (let i = 0; i < n; i++) labels[i] = drawn[q.labels[i]];
      if (!comp || comp.length !== n) { comp = new Int32Array(n); queue = new Int32Array(n); }
      const det = DETAIL[Math.max(0, Math.min(4, opts.detail | 0))];
      say(0.3, "Removing specks…");
      const blurAt = opts.__blur != null ? opts.__blur : blurInfo.blur;
      const bSpeck = opts.__blurSpeck != null ? opts.__blurSpeck : BLUR_SPECK;
      let compReady = removeSpecks(labels, w, h, Math.round(det.minArea * Math.max(1, Math.sqrt(n) / 420) * (1 + bSpeck * blurAt)), comp, queue);

      const border = new Map();
      const vote = (i) => { const l = labels[i]; if (l !== TRANSPARENT) border.set(l, (border.get(l) || 0) + 1); };
      for (let x = 0; x < w; x++) { vote(x); vote((h - 1) * w + x); }
      for (let y = 0; y < h; y++) { vote(y * w); vote(y * w + w - 1); }
      let bg = -1, bv = 0;
      border.forEach((v, l) => { if (v > bv) { bv = v; bg = l; } });
      // cluster most often found along the picture's edge (for "remove background")
      const bcount = new Array(K).fill(0);
      for (let x = 0; x < w; x++) { const a = q.labels[x], b = q.labels[(h - 1) * w + x]; if (a !== TRANSPARENT) bcount[a]++; if (b !== TRANSPARENT) bcount[b]++; }
      for (let y = 0; y < h; y++) { const a = q.labels[y * w], b = q.labels[y * w + w - 1]; if (a !== TRANSPARENT) bcount[a]++; if (b !== TRANSPARENT) bcount[b]++; }
      let bgCluster = -1, bcv = 0;
      bcount.forEach((v, i) => { if (v > bcv) { bcv = v; bgCluster = i; } });

      const colorOf = (l) => l === TRANSPARENT || l === OUTSIDE || !gcolor[l] ? [0, 0, 0, 0] : [gcolor[l][0], gcolor[l][1], gcolor[l][2], 255];
      const subpixel = opts.subpixel !== false;
      let tl = labels, tw = w, th = h, tc = comp, tq = queue, thin = null;
      if (recon) {
        tw = w * S; th = h * S;
        if (!hiComp || hiComp.length !== tw * th) { hiComp = new Int32Array(tw * th); hiQueue = new Int32Array(tw * th); }
        tc = hiComp; tq = hiQueue; compReady = false;
        // the 4x map depends only on the source labels, so slider changes reuse it
        const reconKey = q.key + "|" + groupOf.join(",") + "|" + (stacked ? Array.from(transparent).join(",") : "") + "|" + det.minArea + "|" + subpixel;
        if (reconCache && reconCache.key === reconKey) { tl = reconCache.labels; thin = reconCache.thin; }
        else {
          say(0.34, "Reconstructing edges…");
          tl = reconstructLabels(labels, w, h, S, subpixel ? makeCoverage(labels, data, w, h, colorOf) : null);
          if (subpixel && opts.thin !== false && blurAt <= THIN_BLUR && blurInfo.noise <= THIN_NOISE) {
            const known = new Int32Array(n);
            if (q.known) for (let i = 0; i < n; i++) if (q.known[i]) { const a = drawn[(q.known[i] - 1) >> 8], b = drawn[(q.known[i] - 1) & 255]; if (a !== b) known[i] = 1 + a * 256 + b; }
            thin = matchThin(tl, labels, known, data, w, h, S, colorOf);
          }
          compReady = removeSpecks(tl, tw, th, (S * S) >> 1, tc, tq);
          reconCache = { key: reconKey, labels: tl, thin };
        }
      }

      const tally = new Float64Array(256);
      for (let i = 0; i < tl.length; i++) tally[tl[i]]++;
      const counts = Array.from({ length: G }, (_, g) => g < TRANSPARENT ? tally[g] : 0);
      if (S > 1) for (let g = 0; g < G; g++) counts[g] = counts[g] ? Math.max(1, Math.round(counts[g] / (S * S))) : 0;
      const order = counts.map((c, i) => i).filter((i) => counts[i] > 0).sort((a, b) => counts[b] - counts[a]);
      const smoothMode = !!opts.iconLogoMode;
      const baseErr = det.err * det.err * (smoothMode ? 2.25 : 1) * (recon ? S * S * RECON_ERR : 1);
      const baseSmooth = det.smooth + (smoothMode ? 2 : 0);
      const lineErr = det.err * det.err * (smoothMode ? 2.25 : 1) * S * S;
      // straight-line tolerance stays in source pixels: the 4x curve tolerance is tighter, which made
      // slightly noisy straight edges come out wavy
      const settings = { err: baseErr, lineErr, smooth: baseSmooth + (recon ? RECON_SMOOTH : 0) + Math.round((opts.__blurSmooth != null ? opts.__blurSmooth : BLUR_SMOOTH) * blurAt), cornerDeg: CORNER_DEG[Math.max(0, Math.min(4, opts.corners | 0))], iconLogoMode: smoothMode, scale: S, shapes: opts.shapes !== false, frame: [tw, th] };
      // v2: small shapes get a looser, smoother fit with fewer corners
      const smallDeg = settings.cornerDeg < RIGHT_ANGLE_DEG ? Math.min(RIGHT_ANGLE_DEG, settings.cornerDeg + 20) : Math.min(150, settings.cornerDeg + 30);
      settings.blur = blurAt; settings.compReady = compReady;
      // line-first fitting is for blurred pictures; on clean artwork it measured slightly worse
      settings.lineFirst = opts.lineFirst !== false && settings.blur > 0;
      settings.__primBlur = opts.__primBlur;
      settings.__roundBlur = opts.__roundBlur;
      // the anti-aliasing coverage on the 4x path rounds a sharp corner by about a pixel: keep it sharp
      // a square tilted by under a degree has one stair step per side, which measured as a 1.6 px radius
      settings.roundMin = recon && subpixel ? ROUND_MIN_COVERAGE : 1.75;
      settings.small = { roundMin: settings.roundMin, __roundBlur: settings.__roundBlur, __primBlur: settings.__primBlur, blur: settings.blur, lineFirst: settings.lineFirst, err: settings.err * 2, lineErr: settings.lineErr * 2, smooth: settings.smooth + 1, cornerDeg: smallDeg, iconLogoMode: smoothMode, scale: S, shapes: settings.shapes, frame: settings.frame };
      if (thin) { settings.thinShare = thin; settings.thin = Object.assign({}, settings, { smooth: THIN_SMOOTH, err: settings.err * THIN_ERR, lineErr: settings.lineErr * THIN_ERR }); }
      // Adaptive simplification: a border between two colours that barely differ is poorly pinned
      // down by the pixels (noise moves it about), so it gets up to 3x the fitting tolerance.
      if (opts.adaptive !== false) {
        settings.softness = (pair) => {
          const a = pair[0], b = pair[1];
          if (a === TRANSPARENT || b === TRANSPARENT || a === OUTSIDE || b === OUTSIDE || !gcolor[a] || !gcolor[b]) return 1;
          const d = Math.sqrt(dist2(gcolor[a], gcolor[b]) / 0.6);
          return d >= SOFT_HI ? 1 : d <= SOFT_LO ? SOFT_MAX : 1 + (SOFT_MAX - 1) * (SOFT_HI - d) / (SOFT_HI - SOFT_LO);
        };
      }
      if (S === 1 && subpixel) {
        settings.refine = settings.small.refine = makeRefiner(tl, data, w, h, colorOf, opts.subpixelMinRun || SUBPIXEL_MIN_RUN);
        if (opts.fine !== false) settings.fine = makeFineFitter(tl, data, w, h, colorOf);
      }
      // icons under 100 px have too few anti-aliased pixels per curve: refining measured worse there
      if (subpixel && opts.curveRefine !== false && Math.max(w, h) >= CR_MIN_SIZE) settings.curveRefine = makeCurveRefiner(data, w, h, S, colorOf);

      let layers = [], nodes = 0;
      if (stacked) {
        const r = traceStacked(tl, tw, th, order, settings, tc, tq, say);
        nodes = r.nodes;
        layers = r.layers.map((L) => ({ group: L.label, color: hex(gcolor[L.label]), transparent: false, shapes: L.shapes }));
      } else {
        say(0.45, "Tracing shared borders…");
        const r = traceCutouts(tl, tw, th, settings, tc, tq, say);
        nodes = r.nodes;
        // logo mode asks for flat colours
        if (opts.gradients && !opts.iconLogoMode) { say(0.95, "Fitting gradients…"); addGradients(r.shapes, tl, tw, th, tc, data, w, S); }
        const byLabel = new Map();
        r.shapes.forEach((s) => {
          if (s.label === TRANSPARENT) return;
          if (!byLabel.has(s.label)) byLabel.set(s.label, []);
          byLabel.get(s.label).push(s.grad ? { contours: s.contours, area: s.area, grad: s.grad } : { contours: s.contours, area: s.area });
        });
        layers = order.filter((g) => byLabel.has(g)).map((g) => ({
          group: g, color: hex(gcolor[g]), transparent: transparent.has(g),
          shapes: byLabel.get(g).sort((a, b) => b.area - a.area)
        }));
      }
      if (S > 1) layers.forEach((L) => { L.shapes = scaleShapes(L.shapes, 1 / S); });
      say(1, "Done");
      const shapesTotal = layers.reduce((a, L) => a + (L.transparent ? 0 : L.shapes.length), 0);
      return {
        width: w, height: h,
        layering: stacked ? "stacked" : "cutouts",
        clusters: q.centers.map((c, i) => ({ color: hex(c), rgb: c.slice(), count: q.counts[i] })),
        groupColors: gcolor.map(hex),
        backgroundGroup: bg, backgroundCluster: bgCluster,
        palette: order.map((g) => ({ group: g, color: hex(gcolor[g]), count: counts[g] })),
        layers,
        stats: { colors: order.filter((g) => !transparent.has(g)).length, shapes: shapesTotal, nodes, blur: +settings.blur.toFixed(2), edgeWidth: +blurInfo.width.toFixed(2), noise: +blurInfo.noise.toFixed(2) }
      };
    }
    return { trace, width: w, height: h };
  }

  function trace(img, options, progress) { return createSession(img).trace(options, progress); }

  // ---------------- serialisers ----------------
  function f(v) { return (Math.round(v * 100) / 100).toString(); }
  function contourToPath(c, s) {
    let d = "M" + f(c.start[0] * s) + " " + f(c.start[1] * s);
    for (const g of c.segs) {
      if (g.l) d += "L" + f(g.l[0] * s) + " " + f(g.l[1] * s);
      else d += "C" + f(g.c[0] * s) + " " + f(g.c[1] * s) + " " + f(g.c[2] * s) + " " + f(g.c[3] * s) + " " + f(g.c[4] * s) + " " + f(g.c[5] * s);
    }
    return d + "Z";
  }
  function shapeToPath(shape, s) { return shape.contours.map((c) => contourToPath(c, s || 1)).join(""); }

  function visibleShapes(result, o) {
    const out = [];
    result.layers.forEach((layer, li) => {
      const transparent = o.transparent ? o.transparent.has(li) : layer.transparent;
      if (transparent) return;
      const color = (o.colors && o.colors[li]) || layer.color;
      // a gradient belongs to the traced colour: a recoloured or merged colour is drawn flat
      const grad = o.gradients !== false && color === layer.color;
      layer.shapes.forEach((shape, si) => { if (!o.hidden || !o.hidden.has(li + ":" + si)) out.push({ li, si, shape, color, grad: grad && shape.grad ? shape.grad : null }); });
    });
    return out;
  }
  // Exports are fill-only by default: no strokes (Illustrator-safe, cutter-safe).
  // The one exception is o.gapFill on "cutouts" results: each shape then also gets a
  // same-colour outline one source pixel wide, which hides hairline seams between shapes.
  const GAP_WIDTH = 1;
  const useGap = (result, o) => !!o.gapFill && result.layering === "cutouts";
  function sanitizeExport(text, fmt) {
    if (fmt === "svg") return text.replace(/\s(stroke(-[a-z]+)?)="[^"]*"/g, "").replace(/<(g|path)(?=[\s>\/])/g, '<$1 stroke="none"');
    if (fmt === "eps" || fmt === "pdf") return text.split("\n").filter((l) => !/(setlinewidth|setlinejoin|setlinecap|\bstroke\b|\bRG\b|\bw$|^S$|^1 J 1 j$)/.test(l)).join("\n");
    return text;
  }

  // One <linearGradient> for a shape's grad; fmt formats the coordinates (the editor passes none).
  function gradientDef(id, g, fmt) {
    const n = fmt || String;
    return `<linearGradient id="${id}" gradientUnits="userSpaceOnUse" x1="${n(g.x1)}" y1="${n(g.y1)}" x2="${n(g.x2)}" y2="${n(g.y2)}"><stop offset="0" stop-color="${g.c1}"/><stop offset="1" stop-color="${g.c2}"/></linearGradient>`;
  }

  function toSVG(result, o) {
    o = o || {};
    const W = o.width || result.width, H = o.height || result.height;
    const gap = useGap(result, o);
    let body = "", current = null, defs = "", gi = 0;
    for (const it of visibleShapes(result, o)) {
      if (current !== it.li) {
        if (current !== null) body += "</g>\n";
        body += gap ? `<g fill="${it.color}" stroke="${it.color}" stroke-width="${GAP_WIDTH}" stroke-linejoin="round">` : `<g fill="${it.color}" stroke="none">`;
        current = it.li;
      }
      let fill = "";
      if (it.grad && !gap) {
        const g = it.grad, id = "rg" + gi++;
        defs += gradientDef(id, g, f);
        fill = ` fill="url(#${id})"`;
      }
      body += `<path${fill} fill-rule="evenodd" d="${shapeToPath(it.shape, 1)}"/>`;
    }
    if (current !== null) body += "</g>\n";
    const svg = `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" version="1.1" x="0px" y="0px" width="${W}px" height="${H}px" viewBox="0 0 ${result.width} ${result.height}" preserveAspectRatio="none">\n${defs ? `<defs>${defs}</defs>\n` : ""}${body}</svg>\n`;
    return gap ? svg : sanitizeExport(svg, "svg");
  }

  function rgb01(hx) { return [1, 3, 5].map((i) => parseInt(hx.substr(i, 2), 16) / 255); }
  function psPath(shape, s, H, ops, sy, W) {
    sy = sy || s;
    const X = (v) => f(Math.min(Math.max(v * s, 0), W === undefined ? Infinity : W));
    const Y = (v) => f(Math.min(Math.max(H - v * sy, 0), H));
    let out = "";
    for (const c of shape.contours) {
      out += X(c.start[0]) + " " + Y(c.start[1]) + " " + ops.m + "\n";
      for (const g of c.segs) {
        if (g.l) out += X(g.l[0]) + " " + Y(g.l[1]) + " " + ops.l + "\n";
        else out += X(g.c[0]) + " " + Y(g.c[1]) + " " + X(g.c[2]) + " " + Y(g.c[3]) + " " + X(g.c[4]) + " " + Y(g.c[5]) + " " + ops.c + "\n";
      }
      out += ops.h + "\n";
    }
    return out;
  }
  function toPDF(result, o) {
    o = o || {};
    const W = o.width || result.width, H = o.height || result.height, s = W / result.width, sy = H / result.height;
    const gap = useGap(result, o);
    let content = gap ? `${f(GAP_WIDTH * (s + sy) / 2)} w 1 j\n` : "";
    for (const it of visibleShapes(result, o)) {
      const [r, g, b] = rgb01(it.color);
      content += `${f(r)} ${f(g)} ${f(b)} rg\n`;
      if (gap) content += `${f(r)} ${f(g)} ${f(b)} RG\n`;
      content += psPath(it.shape, s, H, { m: "m", l: "l", c: "c", h: "h" }, sy, W);
      content += gap ? "B*\n" : "f*\n";
    }
    const objs = [
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${f(W)} ${f(H)}] /Contents 4 0 R /Resources << >> >>`,
      `<< /Length ${content.length} >>\nstream\n${content}endstream`
    ];
    let pdf = "%PDF-1.4\n";
    const offs = [];
    objs.forEach((ob, i) => { offs.push(pdf.length); pdf += `${i + 1} 0 obj\n${ob}\nendobj\n`; });
    const xref = pdf.length;
    pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offs.map((v) => String(v).padStart(10, "0") + " 00000 n \n").join("");
    pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return pdf;
  }
  function toEPS(result, o) {
    o = o || {};
    const W = o.width || result.width, H = o.height || result.height, s = W / result.width, sy = H / result.height;
    let ps = `%!PS-Adobe-3.0 EPSF-3.0\n%%BoundingBox: 0 0 ${Math.round(W)} ${Math.round(H)}\n%%HiResBoundingBox: 0 0 ${W.toFixed(4)} ${H.toFixed(4)}\n%%Creator: Revector\n%%Pages: 1\n%%LanguageLevel: 2\n%%EndComments\n%%EndProlog\n%%Page: 1 1\n`;
    const gap = useGap(result, o);
    if (gap) ps += `${f(GAP_WIDTH * (s + sy) / 2)} setlinewidth 1 setlinejoin\n`;
    for (const it of visibleShapes(result, o)) {
      const [r, g, b] = rgb01(it.color);
      ps += `${f(r)} ${f(g)} ${f(b)} setrgbcolor newpath\n`;
      ps += psPath(it.shape, s, H, { m: "moveto", l: "lineto", c: "curveto", h: "closepath" }, sy, W);
      ps += gap ? "gsave eofill grestore stroke\n" : "eofill\n";
    }
    ps += "showpage\n%%Trailer\n%%EOF\n";
    return gap ? ps : sanitizeExport(ps, "eps");
  }
  function flatten(c, s, H) {
    const pts = [[c.start[0] * s, H - c.start[1] * s]];
    let px = c.start[0], py = c.start[1];
    for (const g of c.segs) {
      if (g.l) { pts.push([g.l[0] * s, H - g.l[1] * s]); px = g.l[0]; py = g.l[1]; continue; }
      const b = [px, py, g.c[0], g.c[1], g.c[2], g.c[3], g.c[4], g.c[5]];
      const steps = Math.max(2, Math.min(24, Math.ceil(Math.hypot(b[6] - b[0], b[7] - b[1]) * s / 2)));
      for (let i = 1; i <= steps; i++) { const p = bez(b, i / steps); pts.push([p[0] * s, H - p[1] * s]); }
      px = g.c[4]; py = g.c[5];
    }
    return pts;
  }
  function toDXF(result, o) {
    o = o || {};
    const W = o.width || result.width, H = o.height || result.height, s = W / result.width;
    const L = [];
    const add = (code, val) => { L.push(String(code), String(val)); };
    add(0, "SECTION"); add(2, "HEADER"); add(9, "$ACADVER"); add(1, "AC1009"); add(9, "$INSUNITS"); add(70, 0); add(9, "$EXTMIN"); add(10, 0); add(20, 0); add(9, "$EXTMAX"); add(10, f(W)); add(20, f(H)); add(0, "ENDSEC");
    add(0, "SECTION"); add(2, "ENTITIES");
    for (const it of visibleShapes(result, o)) {
      const layer = "COLOR_" + it.color.slice(1).toUpperCase();
      for (const c of it.shape.contours) {
        add(0, "POLYLINE"); add(8, layer); add(66, 1); add(10, 0); add(20, 0); add(30, 0); add(70, 1);
        for (const p of flatten(c, s, H)) { add(0, "VERTEX"); add(8, layer); add(10, f(p[0])); add(20, f(p[1])); }
        add(0, "SEQEND"); add(8, layer);
      }
    }
    add(0, "ENDSEC"); add(0, "EOF");
    return L.join("\r\n") + "\r\n";
  }

  global.Revector = { trace, createSession, toSVG, gradientDef, toPDF, toEPS, toDXF, shapeToPath, contourToPath, sanitizeExport, binarizeImageData, binarizeCanvas, ptSegDistSq, simplifyDP, postSimplifySegs };
})(typeof self !== "undefined" ? self : globalThis);
