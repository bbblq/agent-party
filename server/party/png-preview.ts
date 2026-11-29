import { deflateSync, inflateSync } from 'node:zlib';

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type: string, data: Buffer): Buffer {
  const out = Buffer.allocUnsafe(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, 'ascii');
  data.copy(out, 8);
  const crc = crc32(out.subarray(4, 8 + data.length));
  out.writeUInt32BE(crc, 8 + data.length);
  return out;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function channelsForColorType(colorType: number): number {
  switch (colorType) {
    case 0:
      return 1; // Grayscale
    case 2:
      return 3; // RGB
    case 3:
      return 1; // Palette
    case 4:
      return 2; // Grayscale + Alpha
    case 6:
      return 4; // RGBA
    default:
      return 0;
  }
}

/**
 * Extracts a single rectangular frame from a non-interlaced PNG buffer without native dependencies.
 * Returns null if the PNG is interlaced, uses <8-bit packing, or is malformed.
 */
export function extractPngFrame(
  pngBuf: Buffer,
  col: number,
  row: number,
  frameWidth: number,
  frameHeight: number,
): Buffer | null {
  if (pngBuf.length < 33 || !pngBuf.subarray(0, 8).equals(PNG_SIG)) return null;

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let plte: Buffer | null = null;
  let trns: Buffer | null = null;
  const idatParts: Buffer[] = [];

  let offset = 8;
  while (offset + 12 <= pngBuf.length) {
    const len = pngBuf.readUInt32BE(offset);
    const type = pngBuf.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > pngBuf.length) return null;
    const data = pngBuf.subarray(dataStart, dataEnd);
    offset = dataEnd + 4;

    if (type === 'IHDR') {
      if (len < 13) return null;
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'PLTE') {
      plte = Buffer.from(data);
    } else if (type === 'tRNS') {
      trns = Buffer.from(data);
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }

  if (width <= 0 || height <= 0 || interlace !== 0) return null;
  if (bitDepth !== 8 && bitDepth !== 16) return null;
  const channels = channelsForColorType(colorType);
  if (channels === 0 || idatParts.length === 0) return null;

  const bpp = Math.max(1, (channels * bitDepth) / 8);
  const srcStride = width * bpp;
  const rawStride = srcStride + 1;

  const sx = Math.max(0, Math.min(width - 1, Math.floor(col) * Math.max(1, Math.floor(frameWidth))));
  const sy = Math.max(0, Math.min(height - 1, Math.floor(row) * Math.max(1, Math.floor(frameHeight))));
  const cw = Math.max(1, Math.min(width - sx, Math.floor(frameWidth)));
  const ch = Math.max(1, Math.min(height - sy, Math.floor(frameHeight)));

  let inflated: Buffer;
  try {
    inflated = inflateSync(Buffer.concat(idatParts));
  } catch {
    return null;
  }

  if (inflated.length < (sy + ch) * rawStride) return null;

  const cropStride = cw * bpp;
  const outRaw = Buffer.allocUnsafe(ch * (cropStride + 1));
  let prev = Buffer.alloc(srcStride);
  let cur = Buffer.allocUnsafe(srcStride);

  const endY = sy + ch;
  for (let y = 0; y < endY; y++) {
    const lineOff = y * rawStride;
    const filter = inflated[lineOff];
    const srcOff = lineOff + 1;

    if (filter === 0) {
      inflated.copy(cur, 0, srcOff, srcOff + srcStride);
    } else if (filter === 1) {
      for (let i = 0; i < srcStride; i++) {
        const left = i >= bpp ? cur[i - bpp] : 0;
        cur[i] = (inflated[srcOff + i] + left) & 0xff;
      }
    } else if (filter === 2) {
      for (let i = 0; i < srcStride; i++) {
        cur[i] = (inflated[srcOff + i] + prev[i]) & 0xff;
      }
    } else if (filter === 3) {
      for (let i = 0; i < srcStride; i++) {
        const left = i >= bpp ? cur[i - bpp] : 0;
        cur[i] = (inflated[srcOff + i] + ((left + prev[i]) >>> 1)) & 0xff;
      }
    } else if (filter === 4) {
      for (let i = 0; i < srcStride; i++) {
        const left = i >= bpp ? cur[i - bpp] : 0;
        const up = prev[i];
        const upLeft = i >= bpp ? prev[i - bpp] : 0;
        cur[i] = (inflated[srcOff + i] + paeth(left, up, upLeft)) & 0xff;
      }
    } else {
      return null;
    }

    if (y >= sy) {
      const dstOff = (y - sy) * (cropStride + 1);
      outRaw[dstOff] = 0; // filter None
      cur.copy(outRaw, dstOff + 1, sx * bpp, sx * bpp + cropStride);
    }

    const tmp = prev;
    prev = cur;
    cur = tmp;
  }

  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(cw, 0);
  ihdr.writeUInt32BE(ch, 4);
  ihdr[8] = bitDepth;
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = deflateSync(outRaw, { level: 6 });
  const chunks: Buffer[] = [PNG_SIG, makeChunk('IHDR', ihdr)];
  if (plte) chunks.push(makeChunk('PLTE', plte));
  if (trns) chunks.push(makeChunk('tRNS', trns));
  chunks.push(makeChunk('IDAT', compressed));
  chunks.push(makeChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(chunks);
}
