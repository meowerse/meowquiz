/**
 * Minimal QR encoder: byte mode, error correction level M, versions 1-6 (up to 106 bytes), which
 * is plenty for a join link. Hand-written because a QR package is a dependency for ~100 lines;
 * checked against `qrencode` + `zbarimg` (see qr.test.ts). Returns the module matrix.
 */

// [data codewords per block, EC codewords per block, blocks] for level M.
const VERSIONS: [number, number, number][] = [
  [16, 10, 1],
  [28, 16, 1],
  [44, 26, 1],
  [32, 18, 2],
  [43, 24, 2],
  [27, 16, 4],
];
const ALIGN: number[][] = [[], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34]];

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i += 1) {
  EXP[i] = x;
  LOG[x] = i;
  x <<= 1;
  if (x & 256) x ^= 0x11d;
}
for (let i = 255; i < 512; i += 1) EXP[i] = EXP[i - 255] ?? 0;

const mul = (a: number, b: number): number =>
  a === 0 || b === 0 ? 0 : (EXP[(LOG[a] ?? 0) + (LOG[b] ?? 0)] ?? 0);

function reedSolomon(data: number[], degree: number): number[] {
  let gen = [1];
  for (let i = 0; i < degree; i += 1) {
    const next = Array.from({ length: gen.length + 1 }, () => 0);
    gen.forEach((g, j) => {
      next[j] = (next[j] ?? 0) ^ g;
      next[j + 1] = (next[j + 1] ?? 0) ^ mul(g, EXP[i] ?? 0);
    });
    gen = next;
  }
  const rem = Array.from({ length: degree }, () => 0);
  for (const byte of data) {
    const factor = byte ^ (rem.shift() ?? 0);
    rem.push(0);
    for (let i = 0; i < degree; i += 1) rem[i] = (rem[i] ?? 0) ^ mul(gen[i + 1] ?? 0, factor);
  }
  return rem;
}

function bchFormat(data: number): number {
  let rem = data << 10;
  for (let i = 14; i >= 10; i -= 1) if ((rem >> i) & 1) rem ^= 0x537 << (i - 10);
  return ((data << 10) | rem) ^ 0x5412;
}

const MASKS: ((r: number, c: number) => boolean)[] = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

export function encodeQr(text: string): boolean[][] {
  const bytes = [...new TextEncoder().encode(text)];
  const index = VERSIONS.findIndex(([d, , b]) => d * b >= bytes.length + 2);
  if (index < 0) throw new Error("text too long for the QR encoder");
  const [dataPer, ecPer, blocks] = VERSIONS[index] as [number, number, number];
  const version = index + 1;
  const size = 17 + 4 * version;

  // Bit stream: mode 0100, 8-bit length, data, terminator, padding.
  const bits: number[] = [];
  const push = (value: number, n: number): void => {
    for (let i = n - 1; i >= 0; i -= 1) bits.push((value >> i) & 1);
  };
  push(4, 4);
  push(bytes.length, 8);
  for (const b of bytes) push(b, 8);
  const capacity = dataPer * blocks * 8;
  push(0, Math.min(4, capacity - bits.length));
  while (bits.length % 8) bits.push(0);
  const codewords: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    codewords.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0));
  }
  for (let pad = 0xec; codewords.length < dataPer * blocks; pad ^= 0xec ^ 0x11) codewords.push(pad);

  // Split into blocks, add EC, interleave.
  const dataBlocks = Array.from({ length: blocks }, (_, i) =>
    codewords.slice(i * dataPer, (i + 1) * dataPer),
  );
  const ecBlocks = dataBlocks.map((block) => reedSolomon(block, ecPer));
  const stream: number[] = [];
  for (let i = 0; i < dataPer; i += 1) for (const b of dataBlocks) stream.push(b[i] ?? 0);
  for (let i = 0; i < ecPer; i += 1) for (const b of ecBlocks) stream.push(b[i] ?? 0);
  const payload: number[] = [];
  for (const byte of stream) for (let i = 7; i >= 0; i -= 1) payload.push((byte >> i) & 1);

  // Function patterns.
  const grid = Array.from({ length: size }, () => Array.from({ length: size }, () => false));
  const reserved = Array.from({ length: size }, () => Array.from({ length: size }, () => false));
  const set = (r: number, c: number, dark: boolean): void => {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    (grid[r] as boolean[])[c] = dark;
    (reserved[r] as boolean[])[c] = true;
  };
  const finder = (r0: number, c0: number): void => {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const inside = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        set(r0 + dr, c0 + dc, inside && Math.max(Math.abs(dr - 3), Math.abs(dc - 3)) !== 2);
      }
    }
  };
  finder(0, 0);
  finder(0, size - 7);
  finder(size - 7, 0);
  for (let i = 8; i < size - 8; i += 1) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  const marks = ALIGN[index] ?? [];
  for (const r of marks) {
    for (const c of marks) {
      if (
        (r === 6 && c === 6) ||
        (r === 6 && c === (marks.at(-1) ?? 0)) ||
        (c === 6 && r === (marks.at(-1) ?? 0))
      ) {
        continue;
      }
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          set(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
        }
      }
    }
  }
  set(size - 8, 8, true); // dark module
  const formatCells: [number, number][] = [];
  for (let i = 0; i < 9; i += 1) if (i !== 6) formatCells.push([8, i], [i, 8]);
  for (let i = 0; i < 8; i += 1) formatCells.push([8, size - 1 - i], [size - 1 - i, 8]);
  for (const [r, c] of formatCells) (reserved[r] as boolean[])[c] = true;

  // Data placement, zig-zag from the bottom right, skipping the vertical timing column.
  const cells: [number, number][] = [];
  for (let right = size - 1, up = true; right >= 1; right -= 2, up = !up) {
    if (right === 6) right -= 1;
    for (let i = 0; i < size; i += 1) {
      const r = up ? size - 1 - i : i;
      for (const c of [right, right - 1]) if (!(reserved[r] as boolean[])[c]) cells.push([r, c]);
    }
  }

  const build = (mask: number): boolean[][] => {
    const out = grid.map((row) => [...row]);
    cells.forEach(([r, c], i) => {
      const bit = payload[i] === 1;
      (out[r] as boolean[])[c] = (MASKS[mask] as (r: number, c: number) => boolean)(r, c)
        ? !bit
        : bit;
    });
    const info = bchFormat(mask); // level M = 00, then the 3-bit mask
    const at = (i: number): boolean => ((info >> i) & 1) === 1;
    for (let i = 0; i < 15; i += 1) {
      const a: [number, number] =
        i < 6 ? [i, 8] : i < 8 ? [i + 1, 8] : i < 9 ? [8, 7] : [8, 14 - i];
      const b: [number, number] = i < 8 ? [8, size - 1 - i] : [size - 15 + i, 8];
      (out[a[0]] as boolean[])[a[1]] = at(i);
      (out[b[0]] as boolean[])[b[1]] = at(i);
    }
    return out;
  };

  const penalty = (m: boolean[][]): number => {
    let score = 0;
    for (let r = 0; r < size; r += 1) {
      for (const line of [m[r] as boolean[], m.map((row) => row[r] as boolean)]) {
        let run = 1;
        for (let i = 1; i <= size; i += 1) {
          if (i < size && line[i] === line[i - 1]) run += 1;
          else {
            if (run >= 5) score += run - 2;
            run = 1;
          }
        }
      }
      const below = m[r + 1];
      for (let c = 0; c < size - 1; c += 1) {
        if (!below) break;
        const v = (m[r] as boolean[])[c];
        if (
          v === (m[r] as boolean[])[c + 1] &&
          v === (m[r + 1] as boolean[])[c] &&
          v === (m[r + 1] as boolean[])[c + 1]
        )
          score += 3;
      }
    }
    return score;
  };

  let best = build(0);
  let bestScore = penalty(best);
  for (let mask = 1; mask < 8; mask += 1) {
    const candidate = build(mask);
    const score = penalty(candidate);
    if (score < bestScore) [best, bestScore] = [candidate, score];
  }
  return best;
}
