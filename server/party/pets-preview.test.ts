import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { extractPngFrame } from './png-preview';
import { PetRegistry, readSpriteDimensions } from './pets';

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type: string, data: Buffer): Buffer {
  const out = Buffer.allocUnsafe(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function makeRgbaPng(width: number, height: number, pixel: (x: number, y: number) => [number, number, number, number]): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc(height * (width * 4 + 1));
  for (let y = 0; y < height; y++) {
    const rowOff = y * (width * 4 + 1);
    raw[rowOff] = y % 2 === 0 ? 0 : 1; // alternate None and Sub filter
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = pixel(x, y);
      const off = rowOff + 1 + x * 4;
      if (raw[rowOff] === 0) {
        raw[off] = r;
        raw[off + 1] = g;
        raw[off + 2] = b;
        raw[off + 3] = a;
      } else {
        const [pr, pg, pb, pa] = x > 0 ? pixel(x - 1, y) : [0, 0, 0, 0];
        raw[off] = (r - pr) & 0xff;
        raw[off + 1] = (g - pg) & 0xff;
        raw[off + 2] = (b - pb) & 0xff;
        raw[off + 3] = (a - pa) & 0xff;
      }
    }
  }
  return Buffer.concat([PNG_SIG, makeChunk('IHDR', ihdr), makeChunk('IDAT', deflateSync(raw)), makeChunk('IEND', Buffer.alloc(0))]);
}

describe('extractPngFrame & PetRegistry preview', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('extracts a single frame from a multi-frame RGBA PNG', () => {
    const sheet = makeRgbaPng(8, 8, (x, y) => [x * 10, y * 10, 128, 255]);
    const cropped = extractPngFrame(sheet, 1, 1, 4, 4);
    expect(cropped).not.toBeNull();
    expect(readSpriteDimensions(cropped!)).toEqual({ width: 4, height: 4 });
  });

  it('extracts a compact 192x208 preview from dafeiyu spritesheet.png', () => {
    const sheetPath = join(process.cwd(), 'assets', 'default-pets', 'dafeiyu', 'spritesheet.png');
    if (!existsSync(sheetPath)) return;
    const raw = readFileSync(sheetPath);
    const preview = extractPngFrame(raw, 0, 0, 192, 208);
    expect(preview).not.toBeNull();
    expect(readSpriteDimensions(preview!)).toEqual({ width: 192, height: 208 });
    expect(preview!.length).toBeLessThan(100 * 1024);
    expect(preview!.length).toBeLessThan(raw.length / 20);
  });

  it('persists preview.png on PNG upload and serves getPetPreview', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-party-pet-preview-'));
    tempDirs.push(dir);
    const registry = new PetRegistry(dir, null, null, null);
    const sheet = makeRgbaPng(16, 16, (x, y) => [x, y, 200, 255]);

    const item = registry.saveUploadedPet({
      petId: 'test-pet',
      displayName: 'Test Pet',
      petJsonRaw: JSON.stringify({ frameWidth: 8, frameHeight: 8 }),
      spriteBuffer: sheet,
    });

    expect(item.previewUrl).toMatch(/^\/api\/pets\/test-pet\/preview\?v=\d+$/);
    const preview = registry.getPetPreview('test-pet');
    expect(preview).not.toBeNull();
    expect(preview!.contentType).toBe('image/png');
    expect(preview!.byteSize).toBeGreaterThan(0);
    expect(existsSync(join(dir, 'pets', 'test-pet', 'preview.png'))).toBe(true);
  });
});
