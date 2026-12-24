// Draws the Revector mark and writes the desktop icons:
//   build/icon.ico    (installer, .exe and taskbar icon; 16 to 256 px)
//   electron/icon.png (window icon)
// No extra packages: shapes are drawn by hand and saved with Node's zlib.
// Run: npm run icons
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const TILE = [0x0b, 0x14, 0x12];
const MARK = [0x2e, 0xc4, 0x9a];
const SPARK = [0xf5, 0xa6, 0x23];

// The mark in its own 64 x 64 units. Same shapes as `MARK` in build.mjs: three pixel blocks and an arc that form an R.
function cubic(p0, p1, p2, p3, n) {
  const out = [];
  for (let i = 1; i <= n; i++) {
    const t = i / n, u = 1 - t;
    out.push([u * u * u * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t * t * t * p3[0],
      u * u * u * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t * t * t * p3[1]]);
  }
  return out;
}
const BLOCKS = [[8, 20], [20, 32], [8, 44]]; // each 12 x 12
const ARC = [[20, 8], [39, 8], ...cubic([39, 8], [48.39, 8], [56, 15.61], [56, 25], 24), ...cubic([56, 25], [56, 32.6], [51, 39], [44.1, 41.2], 24),
  ...cubic([44.1, 41.2], [46.8, 45.4], [50.8, 47.6], [56, 48], 24), [56, 56], ...cubic([56, 56], [44.2, 55.6], [35.5, 48.2], [34.5, 36.5], 24),
  [34.5, 31.5], [39, 31.5], ...cubic([39, 31.5], [42.59, 31.5], [45.5, 28.59], [45.5, 25], 24), ...cubic([45.5, 25], [45.5, 21.41], [42.59, 18.5], [39, 18.5], 24), [20, 18.5]];

function inPolygon(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function toRoundRect(px, py, x, y, w, h, r) {
  const qx = Math.abs(px - (x + w / 2)) - (w / 2 - r);
  const qy = Math.abs(py - (y + h / 2)) - (h / 2 - r);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

// Mark size on the tile. The small sizes are picked so that a pixel block fills whole pixels (3, 4, 5 and 8 px).
const MARK_SCALE = { 16: 1, 24: 8 / 9, 32: 5 / 6, 48: 8 / 9 };

// The colour of the icon at one point, or null where it is see-through.
// The mark is centred on the dark tile. Sizes of 24 px and under leave out the amber anchor point.
function colourAt(x, y, size) {
  if (toRoundRect(x, y, 0, 0, 64, 64, 14) > 0) return null;
  const k = MARK_SCALE[size] ?? 5 / 6;
  const mx = (x - 32) / k + 32, my = (y - 32) / k + 32;
  if (size > 24 && mx >= 35 && mx < 41 && my >= 22 && my < 28) return SPARK;
  if (BLOCKS.some(([bx, by]) => mx >= bx && mx < bx + 12 && my >= by && my < by + 12) || inPolygon(mx, my, ARC)) return MARK;
  return TILE;
}

function draw(size) {
  const samples = size >= 128 ? 4 : 6; // sub-samples per pixel side, for smooth edges
  const scale = size / 64;
  const pixels = Buffer.alloc(size * size * 4);
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0, g = 0, b = 0, hit = 0;
      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const c = colourAt((px + (sx + 0.5) / samples) / scale, (py + (sy + 0.5) / samples) / scale, size);
          if (c) { r += c[0]; g += c[1]; b += c[2]; hit++; }
        }
      }
      const at = (py * size + px) * 4;
      if (hit) {
        pixels[at] = Math.round(r / hit);
        pixels[at + 1] = Math.round(g / hit);
        pixels[at + 2] = Math.round(b / hit);
        pixels[at + 3] = Math.round((hit / (samples * samples)) * 255);
      }
    }
  }
  return pixels;
}

const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  crcTable[n] = c >>> 0;
}
function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "ascii");
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, tail]);
}
function png(size, pixels) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;  // bits per channel
  header[9] = 6;  // colour type: RGBA
  const rows = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    pixels.copy(rows, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", zlib.deflateSync(rows, { level: 9 })),
    chunk("IEND", Buffer.alloc(0))
  ]);
}

function ico(images) {
  const head = Buffer.alloc(6 + images.length * 16);
  head.writeUInt16LE(0, 0);
  head.writeUInt16LE(1, 2); // 1 = icon
  head.writeUInt16LE(images.length, 4);
  let offset = head.length;
  images.forEach((image, i) => {
    const at = 6 + i * 16;
    head[at] = image.size >= 256 ? 0 : image.size;     // 0 means 256
    head[at + 1] = image.size >= 256 ? 0 : image.size;
    head.writeUInt16LE(1, at + 4);                     // colour planes
    head.writeUInt16LE(32, at + 6);                    // bits per pixel
    head.writeUInt32LE(image.data.length, at + 8);
    head.writeUInt32LE(offset, at + 12);
    offset += image.data.length;
  });
  return Buffer.concat([head, ...images.map((image) => image.data)]);
}

const sizes = [16, 24, 32, 48, 64, 128, 256];
const images = sizes.map((size) => ({ size, data: png(size, draw(size)) }));

fs.mkdirSync(path.join(root, "build"), { recursive: true });
fs.writeFileSync(path.join(root, "build", "icon.ico"), ico(images));
fs.writeFileSync(path.join(root, "electron", "icon.png"), images[images.length - 1].data);
console.log("Wrote build/icon.ico (" + sizes.join(", ") + " px) and electron/icon.png");
