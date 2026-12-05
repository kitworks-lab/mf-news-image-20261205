const { createHash } = require('node:crypto');

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_PNG_BYTES = 1_048_576;

interface PngChunkInfo {
  type: string;
  length: number;
  offset: number;
  crc: number;
  computedCrc: number;
}

interface PngValidationOptions {
  expectedWidth?: number;
  expectedHeight?: number;
  maxBytes?: number;
  minWidth?: number;
  minHeight?: number;
  maxWidth?: number;
  maxHeight?: number;
}

interface PngValidationResult {
  valid: true;
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  compressionMethod: number;
  filterMethod: number;
  interlaceMethod: number;
  byteLength: number;
  idatCount: number;
  idatBytes: number;
  chunkCount: number;
  chunks: PngChunkInfo[];
  sha256: string;
}

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function isValidBitDepth(colorType: number, bitDepth: number): boolean {
  switch (colorType) {
    case 0:
      return bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8 || bitDepth === 16;
    case 2:
    case 4:
    case 6:
      return bitDepth === 8 || bitDepth === 16;
    case 3:
      return bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8;
    default:
      return false;
  }
}

function isAsciiLetter(byte: number): boolean {
  return (byte >= 0x41 && byte <= 0x5a) || (byte >= 0x61 && byte <= 0x7a);
}

function validatePng(
  data: Uint8Array,
  options: PngValidationOptions = {},
): PngValidationResult {
  const maxBytes = options.maxBytes ?? MAX_PNG_BYTES;

  if (data.byteLength === 0) {
    throw new Error('PNG validation failed: buffer is empty');
  }
  if (data.byteLength > maxBytes) {
    throw new Error(
      `PNG validation failed: byte size ${data.byteLength} exceeds limit of ${maxBytes} bytes`,
    );
  }
  if (data.byteLength < PNG_SIGNATURE.length) {
    throw new Error(`PNG validation failed: buffer too small (${data.byteLength} bytes)`);
  }

  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (data[i] !== PNG_SIGNATURE[i]) {
      throw new Error(`PNG validation failed: invalid signature byte at offset ${i}`);
    }
  }

  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const chunks: PngChunkInfo[] = [];
  let offset = PNG_SIGNATURE.length;

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let compressionMethod = 0;
  let filterMethod = 0;
  let interlaceMethod = 0;
  let seenIhdr = false;
  let seenIend = false;
  let idatCount = 0;
  let idatBytes = 0;

  while (offset < data.byteLength) {
    if (seenIend) {
      throw new Error(
        `PNG validation failed: trailing data after IEND chunk (${data.byteLength - offset} bytes)`,
      );
    }
    if (offset + 12 > data.byteLength) {
      throw new Error(`PNG validation failed: truncated chunk header at offset ${offset}`);
    }

    const length = view.getUint32(offset, false);
    if (length > 0x7fffffff) {
      throw new Error(
        `PNG validation failed: chunk length ${length} exceeds 2^31-1 at offset ${offset}`,
      );
    }

    const chunkEnd = offset + 12 + length;
    if (chunkEnd > data.byteLength) {
      throw new Error(
        `PNG validation failed: chunk at offset ${offset} declares ${length} bytes, exceeding EOF`,
      );
    }

    for (let i = 0; i < 4; i++) {
      if (!isAsciiLetter(data[offset + 4 + i])) {
        throw new Error(`PNG validation failed: non-ASCII chunk type at offset ${offset}`);
      }
    }

    const type = String.fromCharCode(
      data[offset + 4],
      data[offset + 5],
      data[offset + 6],
      data[offset + 7],
    );

    const crcInput = data.subarray(offset + 4, offset + 8 + length);
    const computedCrc = crc32(crcInput);
    const storedCrc = view.getUint32(offset + 8 + length, false);

    if (computedCrc !== storedCrc) {
      throw new Error(
        `PNG validation failed: CRC-32 mismatch in ${type} chunk at offset ${offset} ` +
          `(expected 0x${computedCrc.toString(16).padStart(8, '0')}, ` +
          `got 0x${storedCrc.toString(16).padStart(8, '0')})`,
      );
    }

    chunks.push({ type, length, offset, crc: storedCrc, computedCrc });

    if (chunks.length === 1) {
      if (type !== 'IHDR') {
        throw new Error(`PNG validation failed: first chunk must be IHDR, got ${type}`);
      }
      if (length !== 13) {
        throw new Error(`PNG validation failed: IHDR length must be 13, got ${length}`);
      }
      const dataStart = offset + 8;
      width = view.getUint32(dataStart, false);
      height = view.getUint32(dataStart + 4, false);
      bitDepth = data[dataStart + 8];
      colorType = data[dataStart + 9];
      compressionMethod = data[dataStart + 10];
      filterMethod = data[dataStart + 11];
      interlaceMethod = data[dataStart + 12];

      if (width === 0 || height === 0 || width > 0x7fffffff || height > 0x7fffffff) {
        throw new Error(`PNG validation failed: invalid IHDR dimensions ${width}x${height}`);
      }
      if (!isValidBitDepth(colorType, bitDepth)) {
        throw new Error(
          `PNG validation failed: invalid colorType/bitDepth (${colorType}/${bitDepth})`,
        );
      }
      if (compressionMethod !== 0) {
        throw new Error(
          `PNG validation failed: unsupported compression method ${compressionMethod}`,
        );
      }
      if (filterMethod !== 0) {
        throw new Error(`PNG validation failed: unsupported filter method ${filterMethod}`);
      }
      if (interlaceMethod !== 0 && interlaceMethod !== 1) {
        throw new Error(`PNG validation failed: unsupported interlace method ${interlaceMethod}`);
      }
      seenIhdr = true;
    } else if (type === 'IHDR') {
      throw new Error(`PNG validation failed: duplicate IHDR chunk at offset ${offset}`);
    }

    if (type === 'IDAT') {
      idatCount++;
      idatBytes += length;
    } else if (type === 'IEND') {
      if (length !== 0) {
        throw new Error(`PNG validation failed: IEND length must be 0, got ${length}`);
      }
      seenIend = true;
    }

    offset = chunkEnd;
  }

  if (!seenIhdr) {
    throw new Error('PNG validation failed: missing IHDR chunk');
  }
  if (idatCount === 0 || idatBytes === 0) {
    throw new Error('PNG validation failed: missing non-empty IDAT image data');
  }
  if (!seenIend) {
    throw new Error('PNG validation failed: missing IEND chunk');
  }

  if (options.expectedWidth !== undefined && width !== options.expectedWidth) {
    throw new Error(
      `PNG validation failed: expected width ${options.expectedWidth}, got ${width}`,
    );
  }
  if (options.expectedHeight !== undefined && height !== options.expectedHeight) {
    throw new Error(
      `PNG validation failed: expected height ${options.expectedHeight}, got ${height}`,
    );
  }
  if (options.minWidth !== undefined && width < options.minWidth) {
    throw new Error(`PNG validation failed: width ${width} below min ${options.minWidth}`);
  }
  if (options.minHeight !== undefined && height < options.minHeight) {
    throw new Error(`PNG validation failed: height ${height} below min ${options.minHeight}`);
  }
  if (options.maxWidth !== undefined && width > options.maxWidth) {
    throw new Error(`PNG validation failed: width ${width} exceeds max ${options.maxWidth}`);
  }
  if (options.maxHeight !== undefined && height > options.maxHeight) {
    throw new Error(`PNG validation failed: height ${height} exceeds max ${options.maxHeight}`);
  }

  return {
    valid: true,
    width,
    height,
    bitDepth,
    colorType,
    compressionMethod,
    filterMethod,
    interlaceMethod,
    byteLength: data.byteLength,
    idatCount,
    idatBytes,
    chunkCount: chunks.length,
    chunks,
    sha256: sha256Hex(data),
  };
}

module.exports = {
  PNG_SIGNATURE,
  MAX_PNG_BYTES,
  crc32,
  sha256Hex,
  validatePng,
};
