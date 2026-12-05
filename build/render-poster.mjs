import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inflateSync } from 'node:zlib';

const require = createRequire(import.meta.url);
const { chromium } = require('F:/earn-bot/node_modules/playwright');
const { MAX_PNG_BYTES, validatePng } = require('../src/png-validator.ts');

const BUILD_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_DIR = dirname(BUILD_DIR);
const POSTER_HTML = join(BUILD_DIR, 'poster.html');
const ENTRY_PNG = join(REPO_DIR, 'entry.png');
// 300x300 QA preview lives outside the repository. Override with `--qa-out <path>` or `--qa-out=<path>`.
function qaOutFromArgv(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--qa-out' && argv[i + 1]) return resolve(argv[i + 1]);
    if (argv[i].startsWith('--qa-out=')) return resolve(argv[i].slice('--qa-out='.length));
  }
  return null;
}
const QA_PREVIEW_PNG = qaOutFromArgv(process.argv.slice(2)) ?? resolve(REPO_DIR, '..', 'qa-v2-300.png');

// Map projection used by poster.html (equirectangular, 580x295 viewBox, 82N..66S).
const MAP_PROJECTION = { W: 580, H: 295, LAT_MAX: 82, LAT_MIN: -66 };

// Placement spec for pins that are pulled off crowded anchors with a leader line.
// `offset`: required direction of the pin circle relative to its anchor.
// `region`: lon/lat box the pin CENTER must fall in; `surface`: land/sea under the center.
const PIN_SPEC = {
  '01': { surface: 'land', note: 'West African coast, nudged inland' },
  '02': { offset: 'NW', region: { lon: [36, 52], lat: [24, 33] }, note: 'northern Arabia / Gulf' },
  '07': { offset: 'NW', region: { lon: [-98, -81], lat: [18, 31] }, surface: 'sea', note: 'Gulf of Mexico' },
  '13': { offset: 'SE', region: { lon: [52, 66], lat: [10, 22] }, surface: 'sea', note: 'Arabian Sea' },
  '14': { offset: 'SE', region: { lon: [-88, -60], lat: [9, 22] }, surface: 'sea', note: 'Caribbean Sea' },
};
const PIN_PAIR_MIN = [{ pair: ['02', '13'], minDist: 26 }];

// The resolved playwright-core may expect a browser revision that is not installed
// (e.g. 1255 while the cache holds 1234). Pick an installed Playwright-managed build
// instead: headless shell first, full Chromium as fallback. System Chrome is never used.
function playwrightBrowsersRoot() {
  const override = process.env.PLAYWRIGHT_BROWSERS_PATH;
  if (override && override !== '0') return resolve(override);
  if (process.platform === 'win32') {
    return join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'ms-playwright');
  }
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Caches', 'ms-playwright');
  return join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'ms-playwright');
}

const EXECUTABLE_LAYOUTS = {
  chromium_headless_shell: {
    win32: ['chrome-headless-shell-win64/chrome-headless-shell.exe'],
    linux: ['chrome-headless-shell-linux64/chrome-headless-shell', 'chrome-linux/headless_shell'],
    darwin: [
      'chrome-headless-shell-mac-arm64/chrome-headless-shell',
      'chrome-headless-shell-mac-x64/chrome-headless-shell',
    ],
  },
  chromium: {
    win32: ['chrome-win64/chrome.exe', 'chrome-win/chrome.exe'],
    linux: ['chrome-linux64/chrome', 'chrome-linux/chrome'],
    darwin: [
      'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
      'chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
      'chrome-mac/Chromium.app/Contents/MacOS/Chromium',
    ],
  },
};

function resolveChromiumExecutable() {
  const root = playwrightBrowsersRoot();
  const entries = existsSync(root) ? readdirSync(root, { withFileTypes: true }) : [];
  for (const kind of ['chromium_headless_shell', 'chromium']) {
    const pattern = new RegExp(`^${kind}-(\\d+)$`);
    const revisions = entries
      .filter((e) => e.isDirectory() && pattern.test(e.name))
      .map((e) => ({ dir: e.name, rev: Number(pattern.exec(e.name)[1]) }))
      .sort((a, b) => b.rev - a.rev);
    for (const { dir, rev } of revisions) {
      for (const rel of EXECUTABLE_LAYOUTS[kind][process.platform] ?? []) {
        const exe = join(root, dir, rel);
        if (existsSync(exe)) return { executablePath: exe, kind, revision: rev };
      }
    }
  }
  throw new Error(
    `No Playwright Chromium build found under ${root} ` +
      '(looked for chromium_headless_shell-* and chromium-*). Run `npx playwright install chromium`.',
  );
}

function analyzePngPixels(pngBytes) {
  const val = validatePng(pngBytes, {
    expectedWidth: 1024,
    expectedHeight: 1024,
    maxBytes: MAX_PNG_BYTES,
  });

  // Concatenate IDAT payloads and inflate to inspect pixel statistics
  const idatBuffers = [];
  for (const chunk of val.chunks) {
    if (chunk.type === 'IDAT') {
      idatBuffers.push(pngBytes.subarray(chunk.offset + 8, chunk.offset + 8 + chunk.length));
    }
  }
  const raw = inflateSync(Buffer.concat(idatBuffers));
  const bpp = val.colorType === 6 ? 4 : val.colorType === 2 ? 3 : 0;
  const stride = val.width * bpp;
  if (bpp === 0 || raw.length !== val.height * (stride + 1)) {
    return { val, pixelStats: null };
  }

  // Reconstruct scanlines (PNG filters 0..4)
  const prev = new Uint8Array(stride);
  const curr = new Uint8Array(stride);
  let minLuma = 255;
  let maxLuma = 0;
  let sumLuma = 0;
  const uniqueSample = new Set();

  function paeth(a, b, c) {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    if (pb <= pc) return b;
    return c;
  }

  for (let y = 0; y < val.height; y++) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart];
    for (let x = 0; x < stride; x++) {
      const f = raw[rowStart + 1 + x];
      const a = x >= bpp ? curr[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      let recon = f;
      if (filter === 1) recon = (f + a) & 0xff;
      else if (filter === 2) recon = (f + b) & 0xff;
      else if (filter === 3) recon = (f + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) recon = (f + paeth(a, b, c)) & 0xff;
      curr[x] = recon;
    }

    if (y % 4 === 0) {
      for (let px = 0; px < val.width; px += 4) {
        const i = px * bpp;
        const r = curr[i];
        const g = curr[i + 1];
        const b = curr[i + 2];
        const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        if (luma < minLuma) minLuma = luma;
        if (luma > maxLuma) maxLuma = luma;
        sumLuma += luma;
        uniqueSample.add(((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3));
      }
    }
    prev.set(curr);
  }

  const samples = (val.height / 4) * (val.width / 4);
  return {
    val,
    pixelStats: {
      minLuma: Number(minLuma.toFixed(1)),
      maxLuma: Number(maxLuma.toFixed(1)),
      meanLuma: Number((sumLuma / samples).toFixed(1)),
      quantizedColors: uniqueSample.size,
    },
  };
}

async function main() {
  const chromiumBuild = resolveChromiumExecutable();
  console.error(
    `Using ${chromiumBuild.kind}-${chromiumBuild.revision}: ${chromiumBuild.executablePath}`,
  );
  // launch() (not launchPersistentContext) always runs on a throwaway temp profile.
  const browser = await chromium.launch({
    executablePath: chromiumBuild.executablePath,
    headless: true,
  });
  const consoleErrors = [];
  const pageErrors = [];
  const externalRequests = [];

  try {
    const context = await browser.newContext({
      viewport: { width: 1024, height: 1024 },
      deviceScaleFactor: 1,
    });
    const page = await context.newPage();

    await page.route('**/*', (route) => {
      const url = route.request().url();
      if (url.startsWith('file://') || url.startsWith('data:')) {
        route.continue();
      } else {
        externalRequests.push(url);
        route.abort();
      }
    });

    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });
    page.on('pageerror', (err) => {
      pageErrors.push(err.message);
    });

    const posterUrl = pathToFileURL(POSTER_HTML).href;
    await page.goto(posterUrl, { waitUntil: 'load' });
    await page.evaluate(() => document.fonts.ready);

    // Comprehensive DOM, overflow, clipping, viewport bounds, and map pin collision audit
    const audit = await page.evaluate(({ proj, pinSpec, pairMin }) => {
      const poster = document.getElementById('poster');
      const pRect = poster.getBoundingClientRect();

      const rootCheck = {
        width: pRect.width,
        height: pRect.height,
        scrollWidth: poster.scrollWidth,
        scrollHeight: poster.scrollHeight,
        docScrollWidth: document.documentElement.scrollWidth,
        docScrollHeight: document.documentElement.scrollHeight,
      };

      const clippingViolations = [];
      const clipSelectors = [
        '.card',
        '.lead-text',
        '.lead-title',
        '.lead-body',
        '.spotlight-title',
        '.spotlight-body',
        '.wire-title',
        '.wire-body',
        '.card-kicker',
        '.masthead',
        '.masthead-title',
        '.masthead-eyebrow',
        '.masthead-sub',
        '.date-plaque',
        '.footer',
      ];
      for (const sel of clipSelectors) {
        for (const node of document.querySelectorAll(sel)) {
          const sw = node.scrollWidth;
          const cw = node.clientWidth;
          const sh = node.scrollHeight;
          const ch = node.clientHeight;
          if (sh > ch + 1 || sw > cw + 1) {
            clippingViolations.push({
              selector: sel,
              text: (node.textContent || '').trim().slice(0, 60),
              scrollWidth: sw,
              clientWidth: cw,
              scrollHeight: sh,
              clientHeight: ch,
            });
          }
        }
      }

      const boundsViolations = [];
      const boundSelectors = [
        '.masthead',
        '.hero-deck',
        '.map-frame',
        '.spotlight-deck',
        '.wire-deck',
        '.card',
        '.footer',
      ];
      for (const sel of boundSelectors) {
        for (const node of document.querySelectorAll(sel)) {
          const r = node.getBoundingClientRect();
          if (r.left < -0.5 || r.top < -0.5 || r.right > 1024.5 || r.bottom > 1024.5) {
            boundsViolations.push({
              selector: sel,
              left: Number(r.left.toFixed(1)),
              top: Number(r.top.toFixed(1)),
              right: Number(r.right.toFixed(1)),
              bottom: Number(r.bottom.toFixed(1)),
            });
          }
        }
      }

      // Check card-to-card overlaps
      const cardRects = Array.from(document.querySelectorAll('.card')).map((el, i) => {
        const r = el.getBoundingClientRect();
        return { index: i + 1, left: r.left, top: r.top, right: r.right, bottom: r.bottom };
      });
      const cardOverlaps = [];
      for (let i = 0; i < cardRects.length; i++) {
        for (let j = i + 1; j < cardRects.length; j++) {
          const a = cardRects[i];
          const b = cardRects[j];
          const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
          const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
          if (overlapX > 0.5 && overlapY > 0.5) {
            cardOverlaps.push({ a: a.index, b: b.index, overlapX, overlapY });
          }
        }
      }

      // Check map pin circle overlaps
      const pins = Array.from(document.querySelectorAll('circle.map-pin-circle')).map((c) => ({
        id: c.getAttribute('data-pin'),
        cx: Number(c.getAttribute('cx')),
        cy: Number(c.getAttribute('cy')),
        r: Number(c.getAttribute('r')),
      }));
      const pinOverlaps = [];
      let minPinDist = Infinity;
      let minPinPair = null;
      for (let i = 0; i < pins.length; i++) {
        for (let j = i + 1; j < pins.length; j++) {
          const a = pins[i];
          const b = pins[j];
          const dist = Math.hypot(a.cx - b.cx, a.cy - b.cy);
          const minAllowed = a.r + b.r + 1.5; // include stroke halo
          if (dist < minPinDist) {
            minPinDist = dist;
            minPinPair = `${a.id}-${b.id}`;
          }
          if (dist < minAllowed) {
            pinOverlaps.push({
              pair: `${a.id}-${b.id}`,
              dist: Number(dist.toFixed(2)),
              minAllowed,
            });
          }
        }
      }

      // Pin geography: exact anchors, anchor coverage or leader+dot, regions, land/sea
      const landShapes = Array.from(document.querySelectorAll('#layer-land polygon.land-shape'));
      const onLand = (x, y) => landShapes.some((poly) => poly.isPointInFill(new DOMPoint(x, y)));
      const toLon = (x) => (x / proj.W) * 360 - 180;
      const toLat = (y) => proj.LAT_MAX - (y / proj.H) * (proj.LAT_MAX - proj.LAT_MIN);
      const pinGeoViolations = [];
      const pinTable = [];
      for (const c of document.querySelectorAll('circle.map-pin-circle')) {
        const id = c.getAttribute('data-pin');
        const lon = Number(c.getAttribute('data-lon'));
        const lat = Number(c.getAttribute('data-lat'));
        const ax = Number(c.getAttribute('data-ax'));
        const ay = Number(c.getAttribute('data-ay'));
        const cx = Number(c.getAttribute('cx'));
        const cy = Number(c.getAttribute('cy'));
        const r = Number(c.getAttribute('r'));
        const sw = Number(c.getAttribute('stroke-width'));
        const expAx = ((lon + 180) / 360) * proj.W;
        const expAy = ((proj.LAT_MAX - lat) / (proj.LAT_MAX - proj.LAT_MIN)) * proj.H;
        const anchorErr = Math.hypot(ax - expAx, ay - expAy);
        const offset = Math.hypot(cx - ax, cy - ay);
        const leader = document.querySelector(`line.map-pin-leader[data-pin="${id}"]`);
        const dot = document.querySelector(`circle.map-pin-anchor[data-pin="${id}"]`);
        const fail = (msg) => pinGeoViolations.push({ pin: id, issue: msg });

        if (anchorErr > 0.05) fail(`anchor ${anchorErr.toFixed(3)}px off projected lon/lat`);
        if (leader || dot) {
          if (!leader || !dot) fail('leader line and anchor dot must come together');
          else {
            const lx1 = Number(leader.getAttribute('x1'));
            const ly1 = Number(leader.getAttribute('y1'));
            const lx2 = Number(leader.getAttribute('x2'));
            const ly2 = Number(leader.getAttribute('y2'));
            const startErr = Math.hypot(lx1 - ax, ly1 - ay);
            const endGap = Math.abs(Math.hypot(lx2 - cx, ly2 - cy) - (r + sw / 2));
            const dotErr = Math.hypot(Number(dot.getAttribute('cx')) - ax, Number(dot.getAttribute('cy')) - ay);
            if (startErr > 0.05) fail(`leader starts ${startErr.toFixed(2)}px from anchor`);
            if (endGap > 0.1) fail(`leader ends ${endGap.toFixed(2)}px from circle edge`);
            if (dotErr > 0.05) fail(`anchor dot ${dotErr.toFixed(2)}px from anchor`);
          }
        } else if (offset > r - 3) {
          fail(`offset ${offset.toFixed(2)}px leaves anchor uncovered without a leader`);
        }

        const spec = pinSpec[id] || {};
        const cLon = toLon(cx);
        const cLat = toLat(cy);
        const centerSurface = onLand(cx, cy) ? 'land' : 'sea';
        if (spec.offset) {
          const wantX = spec.offset.includes('E') ? 1 : -1;
          const wantY = spec.offset.includes('S') ? 1 : -1;
          if (Math.sign(cx - ax) !== wantX || Math.sign(cy - ay) !== wantY) {
            fail(`offset direction is not ${spec.offset}`);
          }
        }
        if (spec.region) {
          const [lo0, lo1] = spec.region.lon;
          const [la0, la1] = spec.region.lat;
          if (cLon < lo0 || cLon > lo1 || cLat < la0 || cLat > la1) {
            fail(`center ${cLon.toFixed(1)},${cLat.toFixed(1)} outside ${spec.note}`);
          }
        }
        if (spec.surface && spec.surface !== centerSurface) {
          fail(`center is over ${centerSurface}, expected ${spec.surface}`);
        }

        pinTable.push({
          pin: id,
          lon,
          lat,
          anchor: [Number(ax.toFixed(2)), Number(ay.toFixed(2))],
          center: [Number(cx.toFixed(2)), Number(cy.toFixed(2))],
          centerLonLat: [Number(cLon.toFixed(2)), Number(cLat.toFixed(2))],
          offsetPx: Number(offset.toFixed(2)),
          mode: leader ? 'leader' : 'anchor-inside-circle',
          anchorSurface: onLand(ax, ay) ? 'land' : 'sea/coast',
          centerSurface,
        });
      }
      const pinById = Object.fromEntries(pins.map((p) => [p.id, p]));
      const pairChecks = pairMin.map(({ pair: [a, b], minDist }) => {
        const pa = pinById[a];
        const pb = pinById[b];
        const dist = Math.hypot(pa.cx - pb.cx, pa.cy - pb.cy);
        if (dist < minDist) {
          pinGeoViolations.push({ pin: `${a}-${b}`, issue: `${dist.toFixed(2)}px < ${minDist}px` });
        }
        return { pair: `${a}-${b}`, dist: Number(dist.toFixed(2)), minDist };
      });

      // Typography + bottom breathing room per card tier
      const typography = {};
      for (const sel of ['.lead-title', '.lead-body', '.spotlight-title', '.spotlight-body', '.wire-title', '.wire-body']) {
        const sizes = new Set();
        for (const node of document.querySelectorAll(sel)) {
          const cs = getComputedStyle(node);
          sizes.add(`${cs.fontSize}/${cs.lineHeight}/${cs.fontWeight}`);
        }
        typography[sel] = Array.from(sizes);
      }
      const bottomRoom = {};
      const bottomRoomViolations = [];
      for (const tier of ['.lead-card', '.spotlight-card', '.wire-card']) {
        let minGap = Infinity;
        for (const card of document.querySelectorAll(tier)) {
          const cs = getComputedStyle(card);
          const innerBottom = card.getBoundingClientRect().bottom - parseFloat(cs.borderBottomWidth);
          const contentBottom = innerBottom - parseFloat(cs.paddingBottom);
          let maxChildBottom = -Infinity;
          for (const n of card.querySelectorAll('.card-meta, .wire-meta, h2, h3, p, .lead-art, .spotlight-art')) {
            maxChildBottom = Math.max(maxChildBottom, n.getBoundingClientRect().bottom);
          }
          const gap = innerBottom - maxChildBottom;
          minGap = Math.min(minGap, gap);
          if (maxChildBottom > contentBottom + 0.5) {
            bottomRoomViolations.push({
              card: (card.querySelector('.pin-pill') || {}).textContent,
              gapPx: Number(gap.toFixed(2)),
              paddingBottom: parseFloat(cs.paddingBottom),
            });
          }
        }
        bottomRoom[tier] = Number(minGap.toFixed(2));
      }

      return {
        rootCheck,
        cardCount: cardRects.length,
        pinCount: pins.length,
        minPinDist: Number(minPinDist.toFixed(2)),
        minPinPair,
        pairChecks,
        clippingViolations,
        boundsViolations,
        cardOverlaps,
        pinOverlaps,
        pinGeoViolations,
        pinTable,
        typography,
        minBottomRoomPx: bottomRoom,
        bottomRoomViolations,
      };
    }, { proj: MAP_PROJECTION, pinSpec: PIN_SPEC, pairMin: PIN_PAIR_MIN });

    // Capture exact 1024x1024 lossless PNG
    await page.screenshot({
      path: ENTRY_PNG,
      type: 'png',
      clip: { x: 0, y: 0, width: 1024, height: 1024 },
      animations: 'disabled',
    });

    // Capture 300x300 QA thumbnail preview outside repository
    mkdirSync(dirname(QA_PREVIEW_PNG), { recursive: true });
    const thumbPage = await context.newPage();
    await thumbPage.setViewportSize({ width: 300, height: 300 });
    const pngBase64 = readFileSync(ENTRY_PNG).toString('base64');
    await thumbPage.setContent(
      `<!DOCTYPE html><html><body style="margin:0;padding:0;width:300px;height:300px;overflow:hidden;"><img src="data:image/png;base64,${pngBase64}" style="width:300px;height:300px;display:block;" /></body></html>`,
      { waitUntil: 'load' },
    );
    await thumbPage.screenshot({
      path: QA_PREVIEW_PNG,
      type: 'png',
      clip: { x: 0, y: 0, width: 300, height: 300 },
    });
    await thumbPage.close();

    // Assert all quality gates
    const failures = [];
    if (consoleErrors.length > 0) failures.push(`Console errors: ${JSON.stringify(consoleErrors)}`);
    if (pageErrors.length > 0) failures.push(`Page errors: ${JSON.stringify(pageErrors)}`);
    if (externalRequests.length > 0) {
      failures.push(`External requests blocked: ${JSON.stringify(externalRequests)}`);
    }
    if (
      audit.rootCheck.width !== 1024 ||
      audit.rootCheck.height !== 1024 ||
      audit.rootCheck.scrollWidth > 1024 ||
      audit.rootCheck.scrollHeight > 1024 ||
      audit.rootCheck.docScrollWidth > 1024 ||
      audit.rootCheck.docScrollHeight > 1024
    ) {
      failures.push(`Root dimensions/overflow violation: ${JSON.stringify(audit.rootCheck)}`);
    }
    if (audit.cardCount !== 14) failures.push(`Expected 14 cards, found ${audit.cardCount}`);
    if (audit.pinCount !== 14) failures.push(`Expected 14 map pins, found ${audit.pinCount}`);
    if (audit.clippingViolations.length > 0) {
      failures.push(`Text/card clipping violations: ${JSON.stringify(audit.clippingViolations)}`);
    }
    if (audit.boundsViolations.length > 0) {
      failures.push(`Viewport bounds violations: ${JSON.stringify(audit.boundsViolations)}`);
    }
    if (audit.cardOverlaps.length > 0) {
      failures.push(`Card overlap violations: ${JSON.stringify(audit.cardOverlaps)}`);
    }
    if (audit.pinOverlaps.length > 0) {
      failures.push(`Map pin overlap violations: ${JSON.stringify(audit.pinOverlaps)}`);
    }
    if (audit.pinGeoViolations.length > 0) {
      failures.push(`Map pin geography violations: ${JSON.stringify(audit.pinGeoViolations)}`);
    }
    if (audit.bottomRoomViolations.length > 0) {
      failures.push(`Card bottom padding intrusions: ${JSON.stringify(audit.bottomRoomViolations)}`);
    }

    const pngBytes = readFileSync(ENTRY_PNG);
    const { val, pixelStats } = analyzePngPixels(pngBytes);
    const qaBytes = readFileSync(QA_PREVIEW_PNG);
    const qaVal = validatePng(qaBytes, { expectedWidth: 300, expectedHeight: 300 });

    const report = {
      status: failures.length === 0 ? 'PASS' : 'FAIL',
      browser: { ...chromiumBuild, version: browser.version(), headless: true },
      entryPng: {
        path: ENTRY_PNG,
        width: val.width,
        height: val.height,
        bytes: val.byteLength,
        kilobytes: Number((val.byteLength / 1024).toFixed(2)),
        sha256: val.sha256,
        chunks: val.chunks.map((c) => `${c.type}(${c.length})`),
        pixelStats,
      },
      qaPreviewPng: {
        path: QA_PREVIEW_PNG,
        width: qaVal.width,
        height: qaVal.height,
        bytes: qaVal.byteLength,
      },
      domAudit: audit,
      runtimeChecks: {
        consoleErrors: consoleErrors.length,
        pageErrors: pageErrors.length,
        externalRequests: externalRequests.length,
      },
      failures,
    };

    console.log(JSON.stringify(report, null, 2));

    if (failures.length > 0) {
      process.exitCode = 1;
    }
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
