import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { MAX_PNG_BYTES, crc32, sha256Hex, validatePng } = require('../src/png-validator.ts');

const ROOT_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const ENTRY_PNG = join(ROOT_DIR, 'entry.png');
const MAIN_TS = join(ROOT_DIR, 'main.ts');

test('entry.png passes strict PNG gate validation (1024x1024, <= 1 MiB, valid CRCs)', () => {
  const bytes = readFileSync(ENTRY_PNG);
  const res = validatePng(bytes, {
    expectedWidth: 1024,
    expectedHeight: 1024,
    maxBytes: MAX_PNG_BYTES,
  });

  assert.equal(res.valid, true);
  assert.equal(res.width, 1024);
  assert.equal(res.height, 1024);
  assert.ok(res.byteLength > 0 && res.byteLength <= MAX_PNG_BYTES);
  assert.ok(res.idatCount >= 1);
  assert.equal(res.chunks[0].type, 'IHDR');
  assert.equal(res.chunks[res.chunks.length - 1].type, 'IEND');
  assert.match(res.sha256, /^[0-9a-f]{64}$/);
});

test('validatePng rejects corrupted CRC-32, bad signature, wrong dimensions, and oversized buffer', () => {
  const validBytes = readFileSync(ENTRY_PNG);

  // Corrupted signature
  const badSig = Uint8Array.from(validBytes);
  badSig[0] = 0x00;
  assert.throws(() => validatePng(badSig), /invalid signature/i);

  // Corrupted CRC inside IHDR chunk (IHDR data starts at offset 16, CRC at offset 29)
  const badCrc = Uint8Array.from(validBytes);
  badCrc[30] ^= 0xff;
  assert.throws(() => validatePng(badCrc), /CRC-32 mismatch/i);

  // Dimension mismatch
  assert.throws(
    () => validatePng(validBytes, { expectedWidth: 512, expectedHeight: 512 }),
    /expected width 512/i,
  );

  // Oversize check
  assert.throws(
    () => validatePng(validBytes, { maxBytes: validBytes.byteLength - 1 }),
    /exceeds limit/i,
  );

  // Trailing garbage after IEND
  const trailing = new Uint8Array(validBytes.byteLength + 4);
  trailing.set(validBytes, 0);
  assert.throws(() => validatePng(trailing), /trailing data after IEND/i);
});

test('crc32 matches standard IEEE check value for "123456789"', () => {
  const check = crc32(new TextEncoder().encode('123456789'));
  assert.equal(check, 0xcbf43926);
});

test('main.ts executes deterministically into two fresh output directories with valid permissions', () => {
  const dirA = mkdtempSync(join(tmpdir(), 'mf-news-20261205-a-'));
  const dirB = mkdtempSync(join(tmpdir(), 'mf-news-20261205-b-'));

  try {
    const outA = execFileSync(process.execPath, [MAIN_TS], {
      cwd: ROOT_DIR,
      env: { ...process.env, MAKEFUN_OUTPUT_DIR: dirA },
      encoding: 'utf8',
    });
    const outB = execFileSync(process.execPath, [MAIN_TS], {
      cwd: ROOT_DIR,
      env: { ...process.env, MAKEFUN_OUTPUT_DIR: dirB },
      encoding: 'utf8',
    });

    assert.match(outA.trim(), /^OK entry\.png 1024x1024 \d+ bytes sha256=[0-9a-f]{64} -> /);
    assert.match(outB.trim(), /^OK entry\.png 1024x1024 \d+ bytes sha256=[0-9a-f]{64} -> /);

    const fileA = join(dirA, 'entry.png');
    const fileB = join(dirB, 'entry.png');
    const bytesA = readFileSync(fileA);
    const bytesB = readFileSync(fileB);
    const sourceBytes = readFileSync(ENTRY_PNG);

    assert.equal(sha256Hex(bytesA), sha256Hex(bytesB));
    assert.equal(sha256Hex(bytesA), sha256Hex(sourceBytes));
    assert.ok(bytesA.equals(bytesB));

    if (process.platform !== 'win32') {
      const modeA = statSync(fileA).mode & 0o777;
      const modeB = statSync(fileB).mode & 0o777;
      assert.equal(modeA, 0o644);
      assert.equal(modeB, 0o644);
    } else {
      assert.ok(statSync(fileA).isFile());
      assert.ok(statSync(fileB).isFile());
    }
  } finally {
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});
