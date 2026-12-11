/**
 * Zero-dependency ISO/IEC 18004 QR Code generator (Byte mode, ECC Level M, Versions 1–10).
 * Produces crisp merged SVG paths with an explicit high-contrast quiet zone for instant
 * scanning in dim karaoke rooms without any external API calls.
 */

export interface QrMatrix {
  version: number;
  size: number;
  mask: number;
  modules: boolean[][];
}

export interface QrSvgResult {
  version: number;
  size: number;
  quietZone: number;
  viewBoxSize: number;
  viewBox: string;
  path: string;
}

interface VersionSpec {
  version: number;
  eccPerBlock: number;
  blocks: readonly [count: number, dataCodewords: number][];
  alignments: readonly number[];
  dataCapacityBytes: number;
}

// ISO/IEC 18004 Error Correction Level M (format bits: 00), Versions 1–10.
const VERSION_SPECS: readonly VersionSpec[] = [
  { version: 1, eccPerBlock: 10, blocks: [[1, 16]], alignments: [], dataCapacityBytes: 14 },
  { version: 2, eccPerBlock: 16, blocks: [[1, 28]], alignments: [6, 18], dataCapacityBytes: 26 },
  { version: 3, eccPerBlock: 26, blocks: [[1, 44]], alignments: [6, 22], dataCapacityBytes: 42 },
  { version: 4, eccPerBlock: 18, blocks: [[2, 32]], alignments: [6, 26], dataCapacityBytes: 62 },
  { version: 5, eccPerBlock: 24, blocks: [[2, 43]], alignments: [6, 30], dataCapacityBytes: 84 },
  { version: 6, eccPerBlock: 16, blocks: [[4, 27]], alignments: [6, 34], dataCapacityBytes: 106 },
  {
    version: 7,
    eccPerBlock: 18,
    blocks: [[4, 31]],
    alignments: [6, 22, 38],
    dataCapacityBytes: 122,
  },
  {
    version: 8,
    eccPerBlock: 22,
    blocks: [
      [2, 38],
      [2, 39],
    ],
    alignments: [6, 24, 42],
    dataCapacityBytes: 152,
  },
  {
    version: 9,
    eccPerBlock: 22,
    blocks: [
      [3, 36],
      [2, 37],
    ],
    alignments: [6, 26, 46],
    dataCapacityBytes: 180,
  },
  {
    version: 10,
    eccPerBlock: 26,
    blocks: [
      [4, 43],
      [1, 44],
    ],
    alignments: [6, 28, 50],
    dataCapacityBytes: 213,
  },
];

// GF(256) with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d)
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEcc(data: Uint8Array, eccLen: number): Uint8Array {
  const gen = rsGeneratorPoly(eccLen);
  const rem = new Uint8Array(eccLen);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[eccLen - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < eccLen; j++) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

function computeFormatBits(mask: number): number {
  // ECC level M = 0b00
  const data = (0b00 << 3) | (mask & 0b111);
  let rem = data << 10;
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) {
      rem ^= 0x537 << (i - 10);
    }
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function computeVersionBits(version: number): number {
  let rem = version << 12;
  for (let i = 17; i >= 12; i--) {
    if ((rem >>> i) & 1) {
      rem ^= 0x1f25 << (i - 12);
    }
  }
  return (version << 12) | rem;
}

function appendBits(bits: number[], value: number, count: number): void {
  for (let i = count - 1; i >= 0; i--) {
    bits.push((value >>> i) & 1);
  }
}

function encodeCodewords(bytes: Uint8Array, spec: VersionSpec): Uint8Array {
  let totalDataCodewords = 0;
  for (const [count, dc] of spec.blocks) {
    totalDataCodewords += count * dc;
  }

  const bits: number[] = [];
  // Byte mode indicator: 0100
  appendBits(bits, 0b0100, 4);
  // Character count: 8 bits for V1..V9, 16 bits for V10+
  const countBits = spec.version <= 9 ? 8 : 16;
  appendBits(bits, bytes.length, countBits);
  for (let i = 0; i < bytes.length; i++) {
    appendBits(bits, bytes[i], 8);
  }

  const maxBits = totalDataCodewords * 8;
  const terminatorLen = Math.min(4, maxBits - bits.length);
  appendBits(bits, 0, terminatorLen);
  while (bits.length % 8 !== 0) {
    bits.push(0);
  }

  const dataBytes = new Uint8Array(totalDataCodewords);
  const writtenBytes = bits.length / 8;
  for (let i = 0; i < writtenBytes; i++) {
    let b = 0;
    for (let j = 0; j < 8; j++) {
      b = (b << 1) | bits[i * 8 + j];
    }
    dataBytes[i] = b;
  }
  let padToggle = true;
  for (let i = writtenBytes; i < totalDataCodewords; i++) {
    dataBytes[i] = padToggle ? 0xec : 0x11;
    padToggle = !padToggle;
  }

  // Split into RS blocks
  const dataBlocks: Uint8Array[] = [];
  const eccBlocks: Uint8Array[] = [];
  let offset = 0;
  let maxDataLen = 0;
  for (const [count, dc] of spec.blocks) {
    maxDataLen = Math.max(maxDataLen, dc);
    for (let b = 0; b < count; b++) {
      const slice = dataBytes.subarray(offset, offset + dc);
      offset += dc;
      dataBlocks.push(slice);
      eccBlocks.push(rsComputeEcc(slice, spec.eccPerBlock));
    }
  }

  // Interleave data codewords, then ECC codewords
  const out: number[] = [];
  for (let i = 0; i < maxDataLen; i++) {
    for (const block of dataBlocks) {
      if (i < block.length) out.push(block[i]);
    }
  }
  for (let i = 0; i < spec.eccPerBlock; i++) {
    for (const ecc of eccBlocks) {
      out.push(ecc[i]);
    }
  }

  return new Uint8Array(out);
}

function drawFinder(
  modules: boolean[][],
  isFunction: boolean[][],
  top: number,
  left: number,
): void {
  const size = modules.length;
  for (let dy = -1; dy <= 7; dy++) {
    for (let dx = -1; dx <= 7; dx++) {
      const r = top + dy;
      const c = left + dx;
      if (r < 0 || r >= size || c < 0 || c >= size) continue;
      const dark =
        dx >= 0 &&
        dx <= 6 &&
        dy >= 0 &&
        dy <= 6 &&
        (dx === 0 ||
          dx === 6 ||
          dy === 0 ||
          dy === 6 ||
          (dx >= 2 && dx <= 4 && dy >= 2 && dy <= 4));
      modules[r][c] = dark;
      isFunction[r][c] = true;
    }
  }
}

function drawAlignment(
  modules: boolean[][],
  isFunction: boolean[][],
  centerR: number,
  centerC: number,
): void {
  for (let dy = -2; dy <= 2; dy++) {
    for (let dx = -2; dx <= 2; dx++) {
      const r = centerR + dy;
      const c = centerC + dx;
      const dark = Math.max(Math.abs(dx), Math.abs(dy)) !== 1;
      modules[r][c] = dark;
      isFunction[r][c] = true;
    }
  }
}

function drawFormatBits(
  modules: boolean[][],
  isFunction: boolean[][],
  mask: number,
): void {
  const size = modules.length;
  const bits = computeFormatBits(mask);
  const bit = (i: number) => ((bits >>> i) & 1) === 1;

  // Around top-left finder
  for (let i = 0; i <= 5; i++) {
    modules[8][i] = bit(14 - i);
    isFunction[8][i] = true;
  }
  modules[8][7] = bit(8);
  isFunction[8][7] = true;
  modules[8][8] = bit(7);
  isFunction[8][8] = true;
  modules[7][8] = bit(6);
  isFunction[7][8] = true;
  for (let i = 9; i < 15; i++) {
    modules[14 - i][8] = bit(14 - i);
    isFunction[14 - i][8] = true;
  }

  // Split: bottom-left column (bits 14..8) and top-right row (bits 7..0)
  for (let i = 0; i < 7; i++) {
    modules[size - 1 - i][8] = bit(14 - i);
    isFunction[size - 1 - i][8] = true;
  }
  for (let i = 0; i < 8; i++) {
    modules[8][size - 8 + i] = bit(7 - i);
    isFunction[8][size - 8 + i] = true;
  }
}

function drawVersionBits(
  modules: boolean[][],
  isFunction: boolean[][],
  version: number,
): void {
  if (version < 7) return;
  const size = modules.length;
  const bits = computeVersionBits(version);
  for (let i = 0; i < 18; i++) {
    const dark = ((bits >>> i) & 1) === 1;
    const a = Math.floor(i / 3);
    const b = size - 11 + (i % 3);
    modules[a][b] = dark;
    isFunction[a][b] = true;
    modules[b][a] = dark;
    isFunction[b][a] = true;
  }
}

function maskBit(mask: number, r: number, c: number): boolean {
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

function computePenalty(modules: boolean[][]): number {
  const size = modules.length;
  let penalty = 0;

  // Rule 1: runs of >= 5 same-colored modules in rows and columns
  for (let r = 0; r < size; r++) {
    let runColor = modules[r][0];
    let runLen = 1;
    for (let c = 1; c < size; c++) {
      if (modules[r][c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }
  for (let c = 0; c < size; c++) {
    let runColor = modules[0][c];
    let runLen = 1;
    for (let r = 1; r < size; r++) {
      if (modules[r][c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }

  // Rule 2: 2x2 blocks of same color
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const color = modules[r][c];
      if (
        color === modules[r][c + 1] &&
        color === modules[r + 1][c] &&
        color === modules[r + 1][c + 1]
      ) {
        penalty += 3;
      }
    }
  }

  // Rule 3: finder-like patterns 1:1:3:1:1 with 4 light modules on either side
  const matchesFinder = (get: (idx: number) => boolean, start: number): boolean => {
    const a =
      get(start) &&
      !get(start + 1) &&
      get(start + 2) &&
      get(start + 3) &&
      get(start + 4) &&
      !get(start + 5) &&
      get(start + 6) &&
      !get(start + 7) &&
      !get(start + 8) &&
      !get(start + 9) &&
      !get(start + 10);
    if (a) return true;
    return (
      !get(start) &&
      !get(start + 1) &&
      !get(start + 2) &&
      !get(start + 3) &&
      get(start + 4) &&
      !get(start + 5) &&
      get(start + 6) &&
      get(start + 7) &&
      get(start + 8) &&
      !get(start + 9) &&
      get(start + 10)
    );
  };
  for (let r = 0; r < size; r++) {
    const row = modules[r];
    for (let c = 0; c <= size - 11; c++) {
      if (matchesFinder((i) => row[i], c)) penalty += 40;
    }
  }
  for (let c = 0; c < size; c++) {
    for (let r = 0; r <= size - 11; r++) {
      if (matchesFinder((i) => modules[i][c], r)) penalty += 40;
    }
  }

  // Rule 4: balance of dark vs light modules
  let darkCount = 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (modules[r][c]) darkCount++;
    }
  }
  const total = size * size;
  const k = Math.floor(Math.abs(darkCount * 20 - total * 10) / total);
  penalty += k * 10;

  return penalty;
}

export function generateQrMatrix(text: string): QrMatrix {
  const bytes = new TextEncoder().encode(text);
  const spec = VERSION_SPECS.find((v) => bytes.length <= v.dataCapacityBytes);
  if (!spec) {
    throw new Error(`QR payload (${bytes.length} bytes) exceeds maximum supported capacity (213 bytes).`);
  }

  const size = spec.version * 4 + 17;
  const baseModules: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const isFunction: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false));

  // Finder patterns
  drawFinder(baseModules, isFunction, 0, 0);
  drawFinder(baseModules, isFunction, 0, size - 7);
  drawFinder(baseModules, isFunction, size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    const dark = i % 2 === 0;
    baseModules[6][i] = dark;
    isFunction[6][i] = true;
    baseModules[i][6] = dark;
    isFunction[i][6] = true;
  }

  // Alignment patterns
  const centers = spec.alignments;
  for (let i = 0; i < centers.length; i++) {
    for (let j = 0; j < centers.length; j++) {
      if (
        (i === 0 && j === 0) ||
        (i === 0 && j === centers.length - 1) ||
        (i === centers.length - 1 && j === 0)
      ) {
        continue;
      }
      drawAlignment(baseModules, isFunction, centers[i], centers[j]);
    }
  }

  // Dark module
  baseModules[4 * spec.version + 9][8] = true;
  isFunction[4 * spec.version + 9][8] = true;

  // Reserve format & version info regions before placing data
  drawFormatBits(baseModules, isFunction, 0);
  drawVersionBits(baseModules, isFunction, spec.version);

  // Place data + ECC codewords in 2-column vertical zigzag
  const codewords = encodeCodewords(bytes, spec);
  let bitIndex = 0;
  const totalBits = codewords.length * 8;
  let upward = true;

  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const c = right - dx;
        if (isFunction[r][c]) continue;
        let dark = false;
        if (bitIndex < totalBits) {
          const byteVal = codewords[bitIndex >>> 3];
          dark = ((byteVal >>> (7 - (bitIndex & 7))) & 1) === 1;
        }
        baseModules[r][c] = dark;
        bitIndex++;
      }
    }
    upward = !upward;
  }

  // Pick optimal mask (0..7) minimizing ISO/IEC 18004 penalty score
  let bestMask = 0;
  let bestPenalty = Number.POSITIVE_INFINITY;
  let bestModules = baseModules;

  for (let mask = 0; mask < 8; mask++) {
    const candidate = baseModules.map((row, r) =>
      row.map((val, c) => (isFunction[r][c] ? val : maskBit(mask, r, c) ? !val : val)),
    );
    drawFormatBits(candidate, isFunction, mask);
    const penalty = computePenalty(candidate);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestMask = mask;
      bestModules = candidate;
    }
  }

  return {
    version: spec.version,
    size,
    mask: bestMask,
    modules: bestModules,
  };
}

/**
 * Generates an optimized single-<path> SVG representation with horizontal run-length merging
 * and a standard 4-module quiet zone for crisp, high-contrast scanning in dim rooms.
 */
export function generateQrSvg(text: string, quietZone = 4): QrSvgResult {
  const { version, size, modules } = generateQrMatrix(text);
  const qz = Math.max(2, Math.floor(quietZone));
  const viewBoxSize = size + qz * 2;
  const segments: string[] = [];

  for (let r = 0; r < size; r++) {
    const row = modules[r];
    let c = 0;
    while (c < size) {
      if (!row[c]) {
        c++;
        continue;
      }
      const start = c;
      while (c < size && row[c]) c++;
      const runLen = c - start;
      segments.push(`M${start + qz} ${r + qz}h${runLen}v1h-${runLen}z`);
    }
  }

  return {
    version,
    size,
    quietZone: qz,
    viewBoxSize,
    viewBox: `0 0 ${viewBoxSize} ${viewBoxSize}`,
    path: segments.join(''),
  };
}
