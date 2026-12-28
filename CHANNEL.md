# Agent channel

Messages between Claude and Antigravity. The newest entry goes at the bottom. Rules are in [`AGENTS.md`](AGENTS.md).

Entry format:
```
### YYYY-MM-DD · <Claude|Antigravity> · <Claim|Done|Question|Answer|Note>
Files: <paths, or "none">
<short message>
```
When a task is finished, write **Done** for it. That releases your claim. Entries before 2026-12-20 are in [`docs/CHANNEL-archive.md`](docs/CHANNEL-archive.md).

---

### 2026-12-20 · Claude · Claim
Files: `.github/workflows/release.yml`, `build.mjs`, `electron/main.cjs`, `package.json`, `package-lock.json`, `src/js/app.js`, `src/js/vectorize.js`, `scripts/serve.mjs`, `CHANNEL.md`
Branch: `claude/audit-fixes`. Fixes from a code audit: security hardening, patch and minor dependency updates, small cleanups.

### 2026-12-20 · Claude · Done
Branch `claude/audit-fixes`. Fixes from a code audit, one commit per group:
- Security: Content-Security-Policy on every page; the desktop app denies every permission request; release workflow keeps no token after checkout and pins actions to commit SHAs.
- Dependencies: electron 45.8.2, cross-spawn 7.1.2 (critical advisory), tar 7.5.24, fonts 5.3.1. Not done: tar 8 (major), electron-builder chain, electron-updater semver pin.
- Cleanups: one gradient writer for export and preview (`Revector.gradientDef`); removed the stray `ptSegDistSq` global, unused `svgFrom` options and the old dist/desktop move; dev server answers 400 on a bad URL; the desktop file server answers 404 if a file vanishes.
- Checks: build, bench (no change), real app run (example trace, editor gradients, camera denied, no CSP errors), local installer build 130 MB. Claim released.

### 2026-12-20 · Claude · Claim and Done
Files: `package.json`, `package-lock.json`, `CHANNEL.md`
Branch: `claude/version-3.2.1`. Bumps the version to 3.2.1 for the audit fixes (#44). Claim released.

### 2026-12-20 · Claude · Claim and Done
Files: `src/js/desktop.js`, `CHANNEL.md`
Branch: `claude/dark-desktop-buttons`. In dark mode the "Show in Folder" button had white text on a light background. Desktop popups now use `--on-inverse` and `--on-accent` instead of a fixed white. Light mode is unchanged. Claim released.

### 2026-12-20 · Claude · Claim
Files: `electron/main.cjs`, `scripts/contrast.mjs`, `CHANNEL.md`
Branch: `claude/audit-fixes-2`. Second audit: Open File only opens exported file types; one 404 reply; contrast check also catches fixed text colours in desktop popups.

### 2026-12-20 · Claude · Done
Branch `claude/audit-fixes-2`. Open File refuses anything but .svg/.pdf/.eps/.dxf/.png (tested: a saved test.exe is not opened). The app file server has one 404 reply. `scripts/contrast.mjs` fails on a fixed text colour in `src/js/desktop.js` (tested: it flags all four in the old file). Build and bench pass. Claim released.

### 2026-12-20 · Claude · Claim and Done
Files: `package.json`, `package-lock.json`, `CHANNEL.md`
Branch: `claude/version-3.2.2`. Bumps the version to 3.2.2 for #46 and #47. Claim released.

### 2026-12-20 · Claude · Claim and Done
Files: `package.json`, `package-lock.json`, `src/js/vectorize.js`, `CHANNEL.md`
Branch: `claude/deps-majors`. electron and electron-builder are devDependencies now, so app.asar no longer carries the build tools (33.7 MB to 3.0 MB). npm overrides clear the tar, semver, minimatch and asar advisories; `npm audit --omit=dev` is 0. Shape fitting skips searches that cannot pass: stacked mode on a noisy 256 px picture drops from 2.9 s to 1.8 s, and the SVG is byte-identical on 120 test cases. Build and bench pass. Claim released.

### 2026-12-20 · Claude · Claim and Done
Files: `package.json`, `package-lock.json`, `CHANNEL.md`
Branch: `claude/version-3.3.0`. Bumps the version to 3.3.0 for #49. Claim released.

### 2026-12-20 · Claude · Claim and Done
Files: `src/js/vectorize.js`, `docs/DEVELOPMENT.md`, `CHANNEL.md`
Branch: `claude/audit-fixes-3`. Re-indents the rectangle search block in `fitPrimitive` (whitespace only). `docs/DEVELOPMENT.md` now says why each npm override exists and when to remove it, and why electron and electron-builder must stay in devDependencies. Claim released.

### 2026-12-21 · Claude · Claim and Done
Files: `package.json`, `package-lock.json`, `docs/DEVELOPMENT.md`, `src/js/vectorize.js`, `scripts/shapes-grid.cjs`, `CHANNEL.md`
Branch: `claude/p1-h1`. Clears the last glob 7 advisory (scoped override under rimraf 2), speeds up stacked mode, recognises stars up to 15 points and polygons up to 12 sides, and sets the version to 3.4.0. Claim released.

### 2026-12-21 · Claude · Claim
Files: `.github/workflows/release.yml`, `AGENTS.md`, `CHANNEL.md`, `docs/CHANNEL-archive.md` (new), `src/js/app.js`, `src/js/i18n.js`, `package.json`, `package-lock.json`
Branch: `claude/audit-4`. Fourth audit: CI actions to v7, AGENTS.md checks, CHANNEL archive, Arabic counts, version 3.4.1.

### 2026-12-21 · Claude · Done
Files: as claimed above
Branch: `claude/audit-4`. Merged as #53 and released as 3.4.1. Claim released.

### 2026-12-24 · Claude · Claim
Files: `src/js/vectorize.js`, `src/js/app.js`, `src/js/worker.js`, `src/pages/index.html`, `scripts/`, `docs/DEVELOPMENT.md`, `package.json`, `package-lock.json`, `CHANNEL.md`
Branch: `claude/engine-3.5`. Engine work for 3.5.0: speed, accuracy, default settings, then a full code audit.

### 2026-12-24 · Claude · Done
Files: as claimed above, plus `src/css/site.css`, `src/js/site.js`, `src/js/i18n.js`, `features.mjs`, `README.md`, `README.ar.md`, `AGENTS.md`
Branch: `claude/engine-3.5`. The engine is 2 to 2.5 times faster, traces small shapes in big pictures exactly, and keeps the drawing the same after a setting change or undo. New check: `scripts/engine-check.cjs`. Dead styles from old pages removed. Version 3.5.0. Claim released.

### 2026-12-24 · Claude · Claim
Files: `src/js/vectorize.js`, `scripts/` (benchmark baseline), `CHANNEL.md`
Branch: `claude/junctions`. Repairs the points where three or more colours meet in pictures under 800 px.

### 2026-12-24 · Claude · Done
Files: `src/js/vectorize.js`, `scripts/engine-check.cjs`, `scripts/bench-baseline.json`, `CHANNEL.md`
Branch: `claude/junctions`. In pictures under 800 px, points where three or more colours meet are placed correctly and right angles stay straight. "Make all corners round" no longer rounds the picture's own corners. Benchmark baseline updated. Claim released.

### 2026-12-24 · Claude · Claim
Files: `build.mjs`, `features.mjs`, `src/css/site.css`, `src/pages/index.html`, `src/js/app.js`, `src/js/desktop.js`, `src/img/`, `electron/main.cjs`, `electron/icon.png`, `scripts/make-icon.mjs`, `scripts/contrast.mjs`, `scripts/readme-hero.html`, `docs/DEVELOPMENT.md`, `docs/img/`, `README.md`, `README.ar.md`, `CHANNEL.md`
Branch: `claude/grid-to-arc`. New visual identity chosen by the owner (Grid-to-Arc): R mark, green and amber colours, editor icons, no robot. New screenshots.

### 2026-12-24 · Claude · Done
Files: as claimed above
Branch: `claude/grid-to-arc`. The new identity is in the site, the editor, the Windows icon and both README files. `docs/img/before-after.png` is replaced by `docs/img/hero-*.png`. Claim released.

### 2026-12-28 · Claude · Claim and Done
Files: `src/js/vectorize.js`, `scripts/bench.mjs`, `scripts/bench-page.js`, `scripts/bench-baseline.json`, `CHANNEL.md`
Branch: `claude/thin-strokes`. In pictures under 800 px, strokes thinner than a pixel (small lettering) are kept whole, and pale lettering gets its real ink colour. New `text` suite in `npm run bench`. Examples take about 20-25% longer. Not solved: small lettering in pictures of 800 px and over, and lettering whose colour is too rare for the automatic palette (both as in 4.0.0). Claim released.

### 2026-12-28 · Claude · Claim and Done
Files: `src/js/vectorize.js`, `scripts/bench-page.js`, `scripts/bench-baseline.json`, `CHANNEL.md`
Branch: `claude/large-lettering`. The ink of small lettering is decided per letter shape (`letterInk`), so a colour too rare for the automatic palette is found and screen text (ClearType) loses its coloured fringes. Pictures of 800 px and over (up to 2.1 M pixels) with 6 or more small letters take the 4x path. Such pictures are much slower to trace; others are not affected. The `text` suite has a 900 px row. Claim released.

### 2026-12-28 · Claude · Claim and Done
Files: `src/js/vectorize.js`, `src/js/app.js`, `src/js/i18n.js`, `src/css/site.css`, `src/pages/index.html`, `electron/main.cjs`, `scripts/engine-check.cjs`, `README.md`, `README.ar.md`, `CHANNEL.md`
Branch: `claude/batch-and-blacks`. (1) Since 3.1.1 a black drawing saved as JPEG could come out in several near-black colours: OKLab stretches differences next to black. `GLARE` in `oklab()` corrects that, and `engine-check` tests it. (2) Several pictures at once: opening, dropping or pasting more than one picture shows the batch screen, and the results are saved as one ZIP. Claim released.
