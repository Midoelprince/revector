# Developing Revector

## Project layout

| Path | What it is |
| --- | --- |
| `src/js/vectorize.js` | The tracing engine and the SVG, PDF, EPS and DXF writers |
| `src/js/worker.js` | Runs the engine off the main thread |
| `src/js/app.js` | The editor |
| `src/js/i18n.js` | English and Arabic strings, and the right-to-left switch |
| `src/pages/` | The site pages (home and set-locale) |
| `build.mjs` | Renders the pages into `dist/`. `features.mjs` supplies the feature cards |
| `electron/main.cjs`, `electron/preload.cjs` | The Windows desktop shell and its updater |
| `scripts/` | The local server, the build check, engine tests, and the README hero generator |

## Run the site locally

```bash
npm install
npm run build          # must print "Build check passed: 24 files in dist/." and "Contrast check passed"
node scripts/serve.mjs # http://127.0.0.1:4173
```

If the build fails with a missing font after you switch branches, run `npm install` again.

## Colours and dark mode

Every colour token in `src/css/site.css` has a light value in `:root` and a `light-dark(light, dark)` pair in the `@supports` block below it. The page follows the system setting by default. The switch in the header cycles automatic, light and dark: light or dark is saved in `localStorage` (`theme`), and automatic removes the key, and `i18n.js` applies it before the first paint. The editor is always dark (`color-scheme: dark` on `.app`). The canvas checkerboard, swatches and example thumbnails keep fixed colours, because they show the picture's real colours.

After `npm run build`, `scripts/contrast.mjs` checks the token pairs against WCAG AA (4.5:1 for text, 3:1 for control borders) in both themes. Add new text or background tokens to its `pairs` list.

## Engine tests

After you change `src/js/vectorize.js`, run the automated benchmark:

```bash
npm run build
npm run bench              # compares with scripts/bench-baseline.json; exit code 1 = a metric got worse
npm run bench -- --update  # writes the current numbers as the new baseline
```

It opens the site in a headless Edge or Chrome (set `REVECTOR_BROWSER` to the browser's path if it is not found) and runs six suites. The `big`, `small` and `degraded` suites use the 12 example pictures of Revector 3.0, kept in `scripts/bench-examples.js`, so the numbers stay comparable when the showcase pictures in `src/js/examples.js` change.

| Suite | What it traces | Metrics |
|---|---|---|
| `big` | The 12 examples at 7x (over 800 px) | `err`, `bad`, `nodes` |
| `small` | The 12 examples at 3x (the 4x rebuild path) | `err`, `bad`, `nodes` |
| `degraded` | The examples at 5x, blurred 0.8 px and saved as JPEG (quality 0.6) | `err`, `bad`, `edge`, `nodes` |
| `tiny` | A star and a badge icon at 32, 48 and 64 px | `err`, `bad`, `edge`, `nodes` |
| `shapes` | `shapes-test.js` at 900 and 220 px | `wrong` (shapes with the wrong mix of lines and curves), `freeLines` (straight lines in free-form shapes) |
| `sign` | `sign-test.js`, 4 seeds, straight and rotated | `wobble`, `bias`, `err`, `bad`, `nodes` |

Lower is better for every metric. `edge` is the mean distance in source pixels between the traced and the true boundaries. A metric fails when it is more than 2% worse than the baseline (5% for `nodes`). The full per-picture numbers go to `bench-results.json`, which git ignores.

The numbers depend a little on the browser and its version. If `main` itself does not pass on your machine, run `npm run bench -- --update` on `main` first, then switch to your branch. Commit a new baseline only in a PR whose change is meant to move the numbers, and say why in the PR.

To look at one suite by hand:

1. Copy `scripts/engine-bench.js`, `scripts/shapes-test.js` and `scripts/sign-test.js` into `dist/assets/`.
2. Serve the site.
3. Run `__bench`, `__shapeTest` and `__signSuite(Revector)` in the browser console.

Shape recognition at many angles runs in Node, without a browser: `node scripts/shapes-grid.cjs src/js/vectorize.js 120,220,500,900,900@60` (`900@60` means shapes 60 px big inside a 900 px picture). It draws stars with 3 to 15 points, regular polygons with 3 to 12 sides, squares, rectangles, rounded rectangles, ellipses and a circle at six angles, plus shapes that must keep their curves (slightly squashed circles, flowers, a blob and a heart), and lists every shape that did not come out as expected. All of them should pass.

To compare against `main`, run `git show main:src/js/vectorize.js > dist/assets/_vec_main.js`. Clean artwork must stay byte-identical to `main` unless the change is meant for it.

## Build the Windows app

```bash
npm run build
npm run dist
```

The installer (`Revector-Setup-<version>.exe`), the portable app (`Revector-Portable-<version>.exe`), the `.blockmap` and `latest.yml` are written to `release/`.

On Linux the packager needs Wine with 32-bit support and a display: `apt install wine32 xvfb`, then `xvfb-run -a npm run dist`.

`electron` and `electron-builder` must stay in `devDependencies`. electron-builder packs `dependencies` and `optionalDependencies` into the app, so anywhere else they ship the whole build toolchain inside `app.asar`.

### npm overrides

`package.json` forces five versions that the current electron-builder 26 and electron-updater 6 still pin to vulnerable ranges. Each one is limited to the range it fixes.

| Override | Why | Remove when |
|---|---|---|
| `semver@~7.7` to `^7.8.6` | ReDoS in range parsing. This is the only one that ships, inside electron-updater | electron-updater depends on `semver` 7.8.6 or newer |
| `tar@^7` to `^8.1.10` | Symlink and memory advisories, all fixed only in tar 8 | app-builder-lib depends on `tar` 8.1.10 or newer |
| `minimatch@>=9 <11.0.8` to `^11.0.19` | Denial of service and `escape()` advisories | app-builder-lib and @electron/universal depend on `minimatch` 11.0.8 or newer |
| `@electron/asar` to `^4.3.4` | Brings `glob` 14.0.9 instead of glob 7. asar 4 needs Node 22.12 or newer | app-builder-lib depends on `@electron/asar` 4 |
| `glob` under `rimraf@<3` to `^14.0.6` | glob 7 has the `ignore` bypass advisory (GHSA-c6wh-w8c3-cv3g) and no fixed 7.x. The chain is electron-winstaller, then temp, then rimraf 2.6, used only by the Squirrel target, which this project does not build. glob 14 has no callback API, so rimraf 2 would throw on a temp path that contains glob characters such as `*` or `{`. Plain temp paths only call `hasMagic`, which glob 14 keeps | temp or electron-winstaller stops using rimraf 2 |

Check with `npm ls semver tar minimatch @electron/asar glob --all` after an electron-builder or electron-updater upgrade. Drop an override when the packages ask for a fixed version by themselves, then run `npm run dist` from a clean `npm ci` and check the installer still works.

## Publish a release

1. In a pull request, bump the version in `package.json` (line 3), `package-lock.json` (lines 3 and 9) and `README.md` if it names the version. The README badge updates by itself. Merge the pull request.
2. Tag the merge: `git tag vX.Y.Z && git push origin vX.Y.Z`.
3. The **Release** workflow (`.github/workflows/release.yml`) builds the installer and the portable app on Windows. It attaches them, with the `.blockmap` and the `latest.yml` that the in-app updater reads, to the GitHub release.
4. Check the result with `gh release view vX.Y.Z` and `gh api repos/Midoelprince/revector/releases/latest -q .tag_name`.

## README images

- `docs/img/hero-*.png` (the picture at the top of both README files, light and dark) is drawn by `scripts/readme-hero.html` from a real Revector trace. The steps are in its header comment.
- The screenshots in `docs/img/` were taken from the built site at 1440×900.

## Fonts

Only IBM Plex Sans Arabic, JetBrains Mono and Readex Pro (all SIL Open Font License) may be used. They come from npm (`@fontsource`) and are copied into `dist/` with their licences. Readex Pro is for headings and the wordmark only. Never commit the Thmanyah or KO Okies fonts: their licences forbid it.
