import { describe, expect, it } from 'vitest';
import { generateQrMatrix, generateQrSvg } from '../src/app/shared/util/qr-svg.ts';

function unmaskBit(mask, r, c) {
  switch (mask) {
    case 0:
      return (r + c) % 2 === 0;
    case 1:
      return r % 2 === 0;
    case 2:
      return c % 3 === 0;
    case 3:
      return (r + c) % 3 === 0;
    case 4:
      return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5:
      return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6:
      return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7:
      return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default:
      return false;
  }
}

function isFunctionModuleV1ToV3(version, size, r, c) {
  // Finder + separator + format areas
  if (r <= 8 && c <= 8) return true;
  if (r <= 8 && c >= size - 8) return true;
  if (r >= size - 8 && c <= 8) return true;
  // Timing patterns
  if (r === 6 || c === 6) return true;
  // Single alignment pattern for V2 (18,18) or V3 (22,22)
  if (version === 2 && Math.abs(r - 18) <= 2 && Math.abs(c - 18) <= 2) return true;
  if (version === 3 && Math.abs(r - 22) <= 2 && Math.abs(c - 22) <= 2) return true;
  return false;
}

function decodeBytePayloadSingleBlock(matrix) {
  const { version, size, mask, modules } = matrix;
  const bits = [];
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const c = right - dx;
        if (isFunctionModuleV1ToV3(version, size, r, c)) continue;
        const val = unmaskBit(mask, r, c) ? !modules[r][c] : modules[r][c];
        bits.push(val ? 1 : 0);
      }
    }
    upward = !upward;
  }
  const readInt = (start, len) => {
    let v = 0;
    for (let i = 0; i < len; i++) v = (v << 1) | bits[start + i];
    return v;
  };
  const mode = readInt(0, 4);
  expect(mode).toBe(0b0100);
  const length = readInt(4, 8);
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    bytes[i] = readInt(12 + i * 8, 8);
  }
  return new TextDecoder().decode(bytes);
}

describe('qr-svg generator', () => {
  it('encodes short and typical LAN URLs with valid finder, timing, dark module, and round-trip bits', () => {
    const shortUrl = 'http://192.168.1.5:8040/remote?t=abc123';
    const mat = generateQrMatrix(shortUrl);
    expect(mat.version).toBe(3);
    expect(mat.size).toBe(29);
    // Dark module at (4*v + 9, 8)
    expect(mat.modules[4 * mat.version + 9][8]).toBe(true);
    // Finder centers must be dark 3x3 blocks
    expect(mat.modules[3][3]).toBe(true);
    expect(mat.modules[3][mat.size - 4]).toBe(true);
    expect(mat.modules[mat.size - 4][3]).toBe(true);
    // Timing pattern alternates
    expect(mat.modules[6][8]).toBe(true);
    expect(mat.modules[6][9]).toBe(false);
    // Exact round-trip decode of single-block V3 data payload
    expect(decodeBytePayloadSingleBlock(mat)).toBe(shortUrl);
  });

  it('produces a valid SVG path with 4-module quiet zone for full-length Party Remote URLs', () => {
    const url = 'http://192.168.100.244:8040/remote?t=AbCdEfGhIjKlMnOpQrStUv';
    const svg = generateQrSvg(url, 4);
    expect(svg.version).toBe(4);
    expect(svg.size).toBe(33);
    expect(svg.viewBoxSize).toBe(41);
    expect(svg.viewBox).toBe('0 0 41 41');
    expect(svg.path.startsWith('M4 4h7v1h-7z')).toBe(true);
    expect(svg.path.length).toBeGreaterThan(200);
  });

  it('supports version 7+ URLs with version info blocks', () => {
    const longUrl = `http://192.168.1.42:8040/remote?t=${'x'.repeat(90)}`;
    const mat = generateQrMatrix(longUrl);
    expect(mat.version).toBeGreaterThanOrEqual(7);
    expect(mat.size).toBe(mat.version * 4 + 17);
  });
});
