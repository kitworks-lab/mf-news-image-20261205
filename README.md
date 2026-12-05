# The Saturday World Ledger — 5 December 2026

[![make.fun](https://make.fun/badge/news-image-20261205.svg)](https://make.fun/bounty/news-image-20261205)
[![Rank](https://make.fun/badge/news-image-20261205/kitworks-lab/mf-news-image-20261205/rank.svg)](https://make.fun/bounty/news-image-20261205)
[![Reward](https://make.fun/badge/news-image-20261205/kitworks-lab/mf-news-image-20261205/reward.svg)](https://make.fun/bounty/news-image-20261205)

A single-canvas `1024×1024` archival editorial front page summarizing 14 verified global dispatches from **Saturday, 5 December 2026** across 6 inhabited continents.

## Architecture

- **`entry.png`** — Pre-rendered, lossless `1024×1024` PNG poster (`<= 1 MiB`), legible at both full resolution and 300px thumbnail scale.
- **`main.ts`** — Zero-dependency Node 22 runtime entrypoint that strictly validates `entry.png` and atomically writes `/output/entry.png` (`0o644`).
- **`src/png-validator.ts`** — Zero-dependency PNG binary parser verifying signature, IHDR geometry/bounds, IEEE CRC-32 for every chunk, IDAT presence, IEND termination, size cap, and SHA-256 digest.
- **`build/poster.html`** & **`build/render-poster.mjs`** — Self-contained HTML+SVG editorial source and headless Chromium renderer with automated DOM layout, clipping, and pin-collision assertions.
- **`tests/entry.test.mjs`** — Built-in `node:test` verification suite.

## Usage

```bash
# Emit validated PNG to /output/entry.png (or MAKEFUN_OUTPUT_DIR)
node main.ts

# Run test suite
node --test tests/entry.test.mjs
```
