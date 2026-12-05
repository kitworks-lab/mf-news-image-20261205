const {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} = require('node:fs');
const { join } = require('node:path');
const { MAX_PNG_BYTES, validatePng } = require('./src/png-validator.ts');

const SOURCE_PNG = join(__dirname, 'entry.png');

interface EmitResult {
  outputPath: string;
  validation: {
    valid: true;
    width: number;
    height: number;
    byteLength: number;
    sha256: string;
  };
}

function emitEntry(outputDir?: string): EmitResult {
  const targetDir = outputDir ?? process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  const sourceBytes = readFileSync(SOURCE_PNG);
  const validation = validatePng(sourceBytes, {
    expectedWidth: 1024,
    expectedHeight: 1024,
    maxBytes: MAX_PNG_BYTES,
  });

  if (!existsSync(targetDir)) {
    mkdirSync(targetDir, { recursive: true });
  }

  const outputPath = join(targetDir, 'entry.png');
  const tmpPath = join(targetDir, `.entry.${process.pid}.${validation.sha256.slice(0, 8)}.tmp`);

  try {
    writeFileSync(tmpPath, sourceBytes, { mode: 0o644 });
    chmodSync(tmpPath, 0o644);
    renameSync(tmpPath, outputPath);
    chmodSync(outputPath, 0o644);
  } catch (err) {
    if (existsSync(tmpPath)) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup failure when propagating primary error.
      }
    }
    throw err;
  }

  return { outputPath, validation };
}

if (require.main === module) {
  const { outputPath, validation } = emitEntry();
  console.log(
    `OK entry.png ${validation.width}x${validation.height} ${validation.byteLength} bytes sha256=${validation.sha256} -> ${outputPath}`,
  );
}

module.exports = { emitEntry };
