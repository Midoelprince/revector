/* Original example pictures for the showcase, drawn as pixels so they can be traced live.
   Each one shows something the tracer has to get right: close tints side by side, sharp tips,
   true circles, thin lines, symmetric patterns, stripes clipped to curves, and hand-made curves. */
(function () {
  "use strict";
  const TAU = Math.PI * 2;
  // points may be given flat [x, y, x, y, ...] or as pairs [[x, y], ...]
  function flat(pts) { return Array.isArray(pts[0]) ? pts.flat() : pts; }
  function poly(c, pts, fill) {
    const p = flat(pts);
    c.beginPath(); c.moveTo(p[0], p[1]);
    for (let i = 2; i < p.length; i += 2) c.lineTo(p[i], p[i + 1]);
    c.closePath(); c.fillStyle = fill; c.fill();
  }
  function circle(c, x, y, r, fill) { c.beginPath(); c.arc(x, y, r, 0, TAU); c.fillStyle = fill; c.fill(); }
  function ellipse(c, x, y, rx, ry, rot, fill) { c.beginPath(); c.ellipse(x, y, rx, ry, rot, 0, TAU); c.fillStyle = fill; c.fill(); }
  function rrect(c, x, y, w, h, r, fill) { c.beginPath(); c.roundRect(x, y, w, h, r); c.fillStyle = fill; c.fill(); }
  function bg(c, w, h, col) { c.fillStyle = col; c.fillRect(0, 0, w, h); }
  function line(c, pts, width, col, cap) {
    const p = flat(pts);
    c.beginPath(); c.moveTo(p[0], p[1]);
    for (let i = 2; i < p.length; i += 2) c.lineTo(p[i], p[i + 1]);
    c.lineWidth = width; c.strokeStyle = col; c.lineCap = cap || "round"; c.lineJoin = "round"; c.stroke();
  }
  function rect(c, x, y, w, h, fill) { c.fillStyle = fill; c.fillRect(x, y, w, h); }
  function ring(c, x, y, r, width, col) { c.beginPath(); c.arc(x, y, r, 0, TAU); c.lineWidth = width; c.strokeStyle = col; c.stroke(); }

  // clip to a path, draw inside it, then restore
  function inside(c, path, draw) { c.save(); c.beginPath(); path(); c.clip(); draw(); c.restore(); }

  const list = [
    // sunset over a lake: close sky tints, a round sun, jagged peaks, reflection strokes
    { name: "sunset-lake", w: 200, h: 140, focus: [0.5, 0.62], draw(c, w, h) {
      bg(c, w, h, "#fde4c3");
      poly(c, [0, 34, 200, 26, 200, 64, 0, 72], "#fcd2a4");
      poly(c, [0, 62, 200, 54, 200, 100, 0, 100], "#f9b98a");
      circle(c, 104, 78, 24, "#f2784b");
      poly(c, [[0, 92], [30, 62], [52, 80], [86, 44], [118, 84], [150, 58], [184, 82], [200, 72], [200, 102], [0, 102]], "#6b4f7d");
      poly(c, [[0, 100], [40, 84], [80, 96], [130, 82], [200, 98], [200, 104], [0, 104]], "#46345f");
      rect(c, 0, 102, 200, 38, "#3f6f99");
      [[78, 108, 52], [86, 115, 36], [94, 122, 22], [99, 129, 12]].forEach(([x, y, l]) => line(c, [[x, y], [x + l, y]], 2.4, "#f6a77c"));
      for (const [x, s] of [[14, 1], [30, 0.8], [176, 1.1], [190, 0.85]]) {
        poly(c, [[x, 100 - 34 * s], [x - 9 * s, 100], [x + 9 * s, 100]], "#243b33");
        rrect(c, x - 1.5, 100, 3, 4, 0.5, "#3b2a24");
      }
      line(c, [[132, 30], [137, 26], [142, 30]], 1.6, "#5a3d55");
      line(c, [[148, 38], [152, 35], [156, 38]], 1.6, "#5a3d55");
    } },
    // hot-air balloon: stripes clipped to a smooth envelope, thin ropes, soft clouds
    { name: "balloon", w: 160, h: 200, focus: [0.5, 0.4], draw(c, w, h) {
      bg(c, w, h, "#dcf0f6");
      ellipse(c, 34, 150, 26, 10, 0, "#ffffff"); ellipse(c, 52, 144, 18, 10, 0, "#ffffff");
      ellipse(c, 128, 46, 22, 8, 0, "#ffffff"); ellipse(c, 142, 40, 14, 8, 0, "#ffffff");
      const env = () => { c.moveTo(80, 18); c.bezierCurveTo(124, 18, 136, 60, 128, 86); c.bezierCurveTo(120, 110, 96, 124, 92, 134); c.lineTo(68, 134); c.bezierCurveTo(64, 124, 40, 110, 32, 86); c.bezierCurveTo(24, 60, 36, 18, 80, 18); c.closePath(); };
      c.beginPath(); env(); c.fillStyle = "#e4572e"; c.fill();
      inside(c, env, () => {
        poly(c, [[52, 0], [66, 0], [74, 140], [64, 140]], "#f6c343");
        poly(c, [[94, 0], [108, 0], [96, 140], [86, 140]], "#f6c343");
        poly(c, [[20, 0], [36, 0], [56, 140], [44, 140]], "#2a9d8f");
        poly(c, [[124, 0], [140, 0], [116, 140], [104, 140]], "#2a9d8f");
      });
      line(c, [[70, 134], [72, 156]], 1.2, "#5c4033"); line(c, [[90, 134], [88, 156]], 1.2, "#5c4033");
      rrect(c, 68, 154, 24, 18, 3, "#8a5a3b");
      line(c, [[68, 160], [92, 160]], 1.4, "#6b4329", "butt");
    } },
    // an owl on a branch: big true circles, a pattern of chevrons, sharp ear tufts
    { name: "owl", w: 160, h: 170, focus: [0.5, 0.36], draw(c, w, h) {
      bg(c, w, h, "#f3efe6");
      line(c, [[6, 150], [154, 140]], 9, "#6b4a32");
      line(c, [[120, 143], [142, 126]], 5, "#6b4a32");
      ellipse(c, 132, 124, 8, 4, -0.6, "#7fb069");
      poly(c, [[44, 40], [50, 14], [66, 34]], "#7a5233");
      poly(c, [[116, 40], [110, 14], [94, 34]], "#7a5233");
      ellipse(c, 80, 92, 46, 56, 0, "#8b5e3c");
      ellipse(c, 80, 106, 30, 38, 0, "#e8cfae");
      for (const [y, xs] of [[88, [68, 80, 92]], [100, [62, 74, 86, 98]], [112, [68, 80, 92]], [124, [74, 86]]])
        xs.forEach((x) => line(c, [[x - 4, y], [x, y + 4], [x + 4, y]], 1.6, "#a47148"));
      ellipse(c, 38, 100, 10, 30, 0.25, "#6e4529"); ellipse(c, 122, 100, 10, 30, -0.25, "#6e4529");
      circle(c, 62, 62, 17, "#ffffff"); circle(c, 98, 62, 17, "#ffffff");
      circle(c, 62, 62, 11, "#f4a259"); circle(c, 98, 62, 11, "#f4a259");
      circle(c, 62, 62, 6, "#1d1d2b"); circle(c, 98, 62, 6, "#1d1d2b");
      circle(c, 65, 59, 2, "#ffffff"); circle(c, 101, 59, 2, "#ffffff");
      poly(c, [[74, 76], [86, 76], [80, 88]], "#e9a23b");
      [[66, 146], [74, 147], [90, 146], [98, 145]].forEach(([x, y]) => ellipse(c, x, y, 3.5, 5, 0, "#e9a23b"));
    } },
    // a city at night: a crescent moon, many small lit windows, straight roof lines
    { name: "night-city", w: 200, h: 140, focus: [0.42, 0.55], draw(c, w, h) {
      bg(c, w, h, "#1b2440");
      poly(c, [0, 70, 200, 60, 200, 140, 0, 140], "#222d52");
      circle(c, 160, 34, 16, "#f6e7b0"); circle(c, 167, 29, 14, "#1b2440");
      [[20, 18], [44, 32], [70, 14], [96, 26], [122, 12], [188, 60], [12, 48], [138, 46]].forEach(([x, y]) => circle(c, x, y, 1.3, "#f6e7b0"));
      const towers = [[6, 70, 28, "#2d3a63"], [36, 50, 24, "#34457a"], [62, 84, 22, "#2d3a63"], [86, 40, 30, "#3b4f8a"], [118, 66, 24, "#34457a"], [144, 78, 28, "#2d3a63"], [174, 58, 22, "#3b4f8a"]];
      for (const [x, y, tw, col] of towers) {
        rect(c, x, y, tw, 120 - y, col);
        for (let wy = y + 6; wy < 112; wy += 9) for (let wx = x + 4; wx + 4 <= x + tw - 3; wx += 7)
          if ((wx * 7 + wy * 3) % 5 !== 0) rect(c, wx, wy, 4, 5, (wx + wy) % 3 ? "#ffd166" : "#f4a259");
      }
      poly(c, [[86, 40], [101, 26], [116, 40]], "#3b4f8a");
      line(c, [[101, 26], [101, 14]], 1.4, "#9aa8d6");
      rect(c, 0, 120, 200, 20, "#14284a");
      [[20, 126, 30], [70, 132, 40], [130, 127, 34], [170, 134, 20]].forEach(([x, y, l]) => line(c, [[x, y], [x + l, y]], 1.6, "#ffd166"));
    } },
    // a cup of coffee: an ellipse rim, a ring handle, latte art, curly steam
    { name: "coffee", w: 160, h: 160, focus: [0.5, 0.45], draw(c, w, h) {
      bg(c, w, h, "#f6e9dc");
      ellipse(c, 78, 128, 58, 14, 0, "#ffffff");
      ellipse(c, 78, 126, 40, 8, 0, "#e9ddd0");
      ring(c, 122, 92, 14, 7, "#c8553d");
      c.beginPath(); c.moveTo(34, 70); c.lineTo(122, 70); c.bezierCurveTo(122, 110, 106, 126, 78, 126); c.bezierCurveTo(50, 126, 34, 110, 34, 70); c.closePath(); c.fillStyle = "#c8553d"; c.fill();
      ellipse(c, 78, 70, 44, 11, 0, "#a8432f");
      ellipse(c, 78, 71, 38, 8.5, 0, "#6b3f22");
      c.beginPath(); c.moveTo(78, 78); c.bezierCurveTo(66, 72, 68, 63, 74, 64); c.bezierCurveTo(77, 64, 78, 67, 78, 68); c.bezierCurveTo(78, 67, 79, 64, 82, 64); c.bezierCurveTo(88, 63, 90, 72, 78, 78); c.fillStyle = "#ead2b6"; c.fill();
      [[62, 54], [78, 50], [94, 54]].forEach(([x, y]) => { c.beginPath(); c.moveTo(x, y); c.bezierCurveTo(x - 8, y - 10, x + 8, y - 16, x, y - 28); c.lineWidth = 3; c.strokeStyle = "#b9a596"; c.lineCap = "round"; c.stroke(); });
      line(c, [[48, 92], [48, 106]], 3, "#e07a5f");
    } },
    // a sailboat: two sharp sails, a curved hull, layered waves, a flag
    { name: "sailboat", w: 180, h: 150, focus: [0.48, 0.5], draw(c, w, h) {
      bg(c, w, h, "#fef6e4");
      circle(c, 140, 36, 18, "#f6bd60");
      poly(c, [[86, 22], [86, 98], [36, 98]], "#ffffff");
      poly(c, [[92, 30], [92, 98], [134, 98]], "#f28482");
      line(c, [[89, 16], [89, 104]], 3, "#3d405b", "butt");
      poly(c, [[89, 16], [104, 20], [89, 24]], "#84a59d");
      c.beginPath(); c.moveTo(30, 104); c.lineTo(150, 104); c.bezierCurveTo(140, 120, 124, 124, 100, 124); c.lineTo(66, 124); c.bezierCurveTo(46, 124, 36, 116, 30, 104); c.closePath(); c.fillStyle = "#3d405b"; c.fill();
      line(c, [[60, 112], [124, 112]], 2, "#f6bd60", "butt");
      c.beginPath(); c.moveTo(0, 122);
      for (let x = 0; x < 180; x += 30) c.quadraticCurveTo(x + 15, 114, x + 30, 122);
      c.lineTo(180, 150); c.lineTo(0, 150); c.closePath(); c.fillStyle = "#5fa8d3"; c.fill();
      c.beginPath(); c.moveTo(0, 134);
      for (let x = 0; x < 180; x += 24) c.quadraticCurveTo(x + 12, 128, x + 24, 134);
      c.lineTo(180, 150); c.lineTo(0, 150); c.closePath(); c.fillStyle = "#3a7ca5"; c.fill();
      line(c, [[30, 40], [35, 36], [40, 40]], 1.6, "#3d405b");
      line(c, [[46, 30], [50, 27], [54, 30]], 1.6, "#3d405b");
    } },
    // a parrot: bright feather layers, a hooked beak, a ringed eye
    { name: "parrot", w: 150, h: 180, focus: [0.48, 0.3], draw(c, w, h) {
      bg(c, w, h, "#eef6e9");
      line(c, [[0, 134], [150, 126]], 8, "#7a5233");
      ellipse(c, 132, 118, 9, 4, -0.5, "#6a994e"); ellipse(c, 18, 124, 9, 4, 0.5, "#6a994e");
      poly(c, [[66, 120], [58, 176], [72, 176], [80, 124]], "#277da1");
      poly(c, [[76, 120], [80, 176], [92, 174], [86, 122]], "#f94144");
      c.beginPath(); c.moveTo(70, 26); c.bezierCurveTo(102, 22, 112, 56, 106, 86); c.bezierCurveTo(100, 118, 82, 130, 70, 128); c.bezierCurveTo(52, 124, 44, 98, 48, 70); c.bezierCurveTo(50, 46, 54, 28, 70, 26); c.closePath(); c.fillStyle = "#f94144"; c.fill();
      c.beginPath(); c.moveTo(84, 66); c.bezierCurveTo(108, 70, 108, 100, 96, 122); c.lineTo(80, 118); c.bezierCurveTo(86, 100, 84, 84, 84, 66); c.closePath(); c.fillStyle = "#f9c74f"; c.fill();
      c.beginPath(); c.moveTo(90, 84); c.bezierCurveTo(106, 92, 104, 112, 96, 122); c.lineTo(88, 120); c.bezierCurveTo(94, 108, 94, 96, 90, 84); c.closePath(); c.fillStyle = "#277da1"; c.fill();
      ellipse(c, 74, 52, 14, 11, 0, "#ffffff");
      circle(c, 76, 52, 5, "#1d1d2b"); circle(c, 77.5, 50.5, 1.6, "#ffffff");
      c.beginPath(); c.moveTo(54, 50); c.bezierCurveTo(38, 50, 34, 66, 42, 76); c.bezierCurveTo(44, 68, 48, 64, 56, 64); c.closePath(); c.fillStyle = "#3a3a46"; c.fill();
      [[66, 132], [78, 132]].forEach(([x, y]) => ellipse(c, x, y, 4, 5, 0, "#5a5a66"));
    } },
    // a mushroom house: a spotted dome, a round door, small windows, grass blades
    { name: "mushroom-house", w: 160, h: 170, focus: [0.5, 0.55], draw(c, w, h) {
      bg(c, w, h, "#e8f1f2");
      ellipse(c, 80, 156, 76, 16, 0, "#90be6d");
      rrect(c, 50, 84, 60, 70, 14, "#f8efe0");
      c.beginPath(); c.moveTo(70, 154); c.lineTo(70, 128); c.arc(80, 128, 10, Math.PI, 0); c.lineTo(90, 154); c.closePath(); c.fillStyle = "#8a5a3b"; c.fill();
      circle(c, 86, 140, 1.6, "#f6bd60");
      circle(c, 62, 110, 6, "#6ec5e9"); ring(c, 62, 110, 6, 2, "#8a5a3b");
      circle(c, 98, 106, 6, "#6ec5e9"); ring(c, 98, 106, 6, 2, "#8a5a3b");
      c.beginPath(); c.moveTo(8, 92); c.bezierCurveTo(14, 30, 50, 12, 80, 12); c.bezierCurveTo(110, 12, 146, 30, 152, 92); c.bezierCurveTo(120, 100, 40, 100, 8, 92); c.closePath(); c.fillStyle = "#d62828"; c.fill();
      [[44, 44, 10], [80, 30, 8], [116, 46, 11], [62, 72, 7], [102, 74, 8], [26, 76, 6], [136, 78, 6]].forEach(([x, y, r]) => circle(c, x, y, r, "#fdf0d5"));
      for (const x of [20, 34, 118, 132, 144]) line(c, [[x, 158], [x - 3, 146]], 2, "#4f772d");
    } },
    // an acoustic guitar: two joined curves, a round sound hole, thin strings and frets
    { name: "guitar", w: 120, h: 200, focus: [0.5, 0.6], draw(c, w, h) {
      bg(c, w, h, "#fff4e6");
      rect(c, 54, 10, 12, 100, "#6f4518");
      rrect(c, 50, 4, 20, 22, 4, "#3e2723");
      [14, 18, 22].forEach((y) => { circle(c, 47, y, 2.4, "#d4a373"); circle(c, 73, y, 2.4, "#d4a373"); });
      for (let y = 34; y < 104; y += 10) line(c, [[54, y], [66, y]], 1.2, "#d4a373", "butt");
      c.beginPath(); c.moveTo(60, 92); c.bezierCurveTo(86, 92, 92, 110, 84, 124); c.bezierCurveTo(80, 130, 82, 134, 88, 140); c.bezierCurveTo(104, 156, 96, 194, 60, 194); c.bezierCurveTo(24, 194, 16, 156, 32, 140); c.bezierCurveTo(38, 134, 40, 130, 36, 124); c.bezierCurveTo(28, 110, 34, 92, 60, 92); c.closePath(); c.fillStyle = "#e09f3e"; c.fill();
      circle(c, 60, 136, 13, "#3e2723"); ring(c, 60, 136, 16, 2.4, "#9e2a2b");
      rrect(c, 46, 168, 28, 6, 2, "#3e2723");
      for (const x of [56, 58.6, 61.4, 64]) line(c, [[x, 10], [x, 170]], 0.7, "#f1f1f1", "butt");
    } },
    // a ringed planet: banded colours clipped to a circle, a tilted ring in front and behind
    { name: "planet", w: 180, h: 140, focus: [0.5, 0.5], draw(c, w, h) {
      bg(c, w, h, "#14122b");
      [[14, 20, 1.4], [40, 110, 1.1], [160, 24, 1.6], [150, 118, 1.2], [24, 70, 1], [170, 76, 1.1], [100, 12, 1.2]].forEach(([x, y, r]) => circle(c, x, y, r, "#fefae0"));
      poly(c, [[30, 34], [32, 30], [34, 34], [32, 38]], "#fefae0");
      c.save(); c.translate(90, 72); c.rotate(-0.35);
      c.beginPath(); c.ellipse(0, 0, 74, 18, 0, Math.PI, Math.PI * 2); c.lineWidth = 7; c.strokeStyle = "#c9a0dc"; c.stroke();
      c.restore();
      const ball = () => c.arc(90, 72, 38, 0, Math.PI * 2);
      c.beginPath(); ball(); c.fillStyle = "#f4a259"; c.fill();
      inside(c, ball, () => {
        c.save(); c.translate(90, 72); c.rotate(-0.35);
        rect(c, -50, -20, 100, 9, "#e76f51"); rect(c, -50, 2, 100, 6, "#f6d186"); rect(c, -50, 18, 100, 10, "#e76f51");
        c.restore();
      });
      c.save(); c.translate(90, 72); c.rotate(-0.35);
      c.beginPath(); c.ellipse(0, 0, 74, 18, 0, 0, Math.PI); c.lineWidth = 7; c.strokeStyle = "#c9a0dc"; c.stroke();
      c.restore();
      circle(c, 150, 40, 7, "#8ecae6");
    } },
    // an eight-pointed star tile: two rotated squares, nested octagons, exact symmetry
    { name: "star-tile", w: 160, h: 160, focus: [0.5, 0.5], draw(c, w, h) {
      bg(c, w, h, "#0f3d3e");
      const sq = (r, rot, col) => { const p = []; for (let i = 0; i < 4; i++) { const a = rot + i * Math.PI / 2; p.push([80 + Math.cos(a) * r, 80 + Math.sin(a) * r]); } poly(c, p, col); };
      const oct = (r, col) => { const p = []; for (let i = 0; i < 8; i++) { const a = Math.PI / 8 + i * Math.PI / 4; p.push([80 + Math.cos(a) * r, 80 + Math.sin(a) * r]); } poly(c, p, col); };
      for (const [x, y] of [[0, 0], [160, 0], [0, 160], [160, 160]]) { circle(c, x, y, 30, "#e9c46a"); circle(c, x, y, 20, "#0f3d3e"); }
      sq(70, 0, "#e9c46a"); sq(70, Math.PI / 4, "#e9c46a");
      sq(60, 0, "#264653"); sq(60, Math.PI / 4, "#264653");
      oct(40, "#2a9d8f");
      sq(30, 0, "#f4f1de"); sq(30, Math.PI / 4, "#f4f1de");
      oct(14, "#e76f51");
    } },
    // a Ramadan lantern: a domed top, arched glass panes, a warm flame, a hanging ring
    { name: "lantern", w: 130, h: 200, focus: [0.5, 0.55], draw(c, w, h) {
      bg(c, w, h, "#1f2a44");
      [[16, 30], [110, 20], [100, 70], [20, 120], [112, 150]].forEach(([x, y]) => circle(c, x, y, 1.4, "#ffe8a3"));
      ring(c, 65, 14, 8, 3, "#d4a017");
      line(c, [[65, 22], [65, 32]], 3, "#d4a017", "butt");
      c.beginPath(); c.moveTo(30, 62); c.bezierCurveTo(34, 40, 50, 32, 65, 32); c.bezierCurveTo(80, 32, 96, 40, 100, 62); c.closePath(); c.fillStyle = "#d4a017"; c.fill();
      rrect(c, 26, 60, 78, 8, 2, "#b8860b");
      poly(c, [[30, 68], [100, 68], [92, 160], [38, 160]], "#b8860b");
      const pane = (x0, x1, top) => { c.beginPath(); c.moveTo(x0, 156); c.lineTo(x0, top + (x1 - x0) / 2); c.arc((x0 + x1) / 2, top + (x1 - x0) / 2, (x1 - x0) / 2, Math.PI, 0); c.lineTo(x1, 156); c.closePath(); };
      c.beginPath(); pane(36, 56, 76); c.fillStyle = "#f6b26b"; c.fill();
      c.beginPath(); pane(58, 72, 76); c.fillStyle = "#ffe08a"; c.fill();
      c.beginPath(); pane(74, 94, 76); c.fillStyle = "#e06666"; c.fill();
      c.beginPath(); c.moveTo(65, 126); c.bezierCurveTo(56, 116, 62, 104, 65, 96); c.bezierCurveTo(68, 104, 74, 116, 65, 126); c.fillStyle = "#e85d04"; c.fill();
      rrect(c, 34, 160, 62, 10, 3, "#d4a017");
      poly(c, [[44, 170], [86, 170], [74, 186], [56, 186]], "#b8860b");
    } }
  ];

  function render(ex, scale) {
    const cv = document.createElement("canvas");
    const s = scale || 2400 / Math.max(ex.w, ex.h);
    cv.width = Math.round(ex.w * s); cv.height = Math.round(ex.h * s);
    const c = cv.getContext("2d");
    c.imageSmoothingEnabled = true; c.imageSmoothingQuality = "high";
    if (s !== 1) c.scale(s, s);
    ex.draw(c, ex.w, ex.h);
    return cv;
  }

  window.RevectorExamples = { list, render, defaultIndex: 0 };
})();
