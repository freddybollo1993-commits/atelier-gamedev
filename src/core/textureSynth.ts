import { clamp, generateHarmony, hexToRgb, interpolatePaletteColor, sortPaletteByLuminance } from './color';

export type PatternType = 'fbm' | 'voronoi' | 'bricks' | 'water' | 'scales' | 'checker';
export type ColorMode = 'studio-palette' | 'active-ramp' | 'grayscale';
export type TextureDitherMode = 'none' | 'bayer2' | 'bayer4';

export interface SeamlessTextureParams {
  pattern: PatternType;
  resolution: number;
  scale: number;
  octaves: number;
  seed: number;
  posterize: number;
  normalStrength: number;
  colorMode: ColorMode;
  activePalette: string[];
  activeColor: string;
  ditherMode: TextureDitherMode;
  ditherStrength: number; // 0..1
}

export interface SeamlessTextureOutput {
  heights: Float32Array;
  albedoData: Uint8ClampedArray;
  normalData: Uint8ClampedArray;
  paletteUsed: string[];
}

const BAYER_2X2 = [
  [-0.375, 0.125],
  [0.375, -0.125],
];

const BAYER_4X4 = [
  [-0.46875, 0.03125, -0.34375, 0.15625],
  [0.28125, -0.21875, 0.40625, -0.09375],
  [-0.28125, 0.21875, -0.40625, 0.09375],
  [0.46875, -0.03125, 0.34375, -0.15625],
];

// Deterministic hash for seamless periodic noise
export function hash2D(ix: number, iy: number, seed: number): number {
  let n = Math.imul(ix, 374761393) + Math.imul(iy, 668265263) + Math.imul(seed, 1442695041);
  n = (n ^ (n >>> 13)) >>> 0;
  n = Math.imul(n, 1274126177) >>> 0;
  return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
}

function smoothstep(t: number): number {
  return t * t * (3 - 2 * t);
}

export function periodicValueNoise(u: number, v: number, period: number, seed: number): number {
  const x = u * period;
  const y = v * period;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = smoothstep(x - x0);
  const fy = smoothstep(y - y0);

  const p = Math.max(1, Math.round(period));
  const ix0 = ((x0 % p) + p) % p;
  const iy0 = ((y0 % p) + p) % p;
  const ix1 = (ix0 + 1) % p;
  const iy1 = (iy0 + 1) % p;

  const v00 = hash2D(ix0, iy0, seed);
  const v10 = hash2D(ix1, iy0, seed);
  const v01 = hash2D(ix0, iy1, seed);
  const v11 = hash2D(ix1, iy1, seed);

  const top = v00 + (v10 - v00) * fx;
  const bottom = v01 + (v11 - v01) * fx;
  return top + (bottom - top) * fy;
}

export function sampleHeight(
  u: number,
  v: number,
  pattern: PatternType,
  scale: number,
  octaves: number,
  seed: number
): number {
  const wu = ((u % 1) + 1) % 1;
  const wv = ((v % 1) + 1) % 1;

  if (pattern === 'fbm') {
    let value = 0;
    let amp = 0.5;
    let freq = Math.max(2, Math.round(scale));
    let norm = 0;
    for (let o = 0; o < octaves; o++) {
      value += periodicValueNoise(wu, wv, freq, seed + o * 97) * amp;
      norm += amp;
      amp *= 0.5;
      freq *= 2;
    }
    return value / norm;
  }

  if (pattern === 'voronoi') {
    const cells = Math.max(2, Math.round(scale));
    const x = wu * cells;
    const y = wv * cells;
    const gx = Math.floor(x);
    const gy = Math.floor(y);
    let minDist = 999;

    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const cx = ((gx + dx) % cells + cells) % cells;
        const cy = ((gy + dy) % cells + cells) % cells;
        const px = gx + dx + hash2D(cx, cy, seed);
        const py = gy + dy + hash2D(cx, cy, seed + 131);
        const dist = Math.hypot(x - px, y - py);
        if (dist < minDist) minDist = dist;
      }
    }
    return clamp(1 - minDist * 1.15, 0, 1);
  }

  if (pattern === 'bricks') {
    const rows = Math.max(2, Math.round(scale / 2) * 2);
    const cols = Math.max(2, Math.round(scale / 2));
    const ry = wv * rows;
    const rowIdx = Math.floor(ry);
    const offset = rowIdx % 2 === 0 ? 0 : 0.5;
    const rx = wu * cols + offset;
    const fx = rx - Math.floor(rx);
    const fy = ry - rowIdx;
    const mortar = 0.08;
    if (fx < mortar || fy < mortar) return 0.12;
    const brickVariation =
      hash2D(((Math.floor(rx) % cols) + cols) % cols, ((rowIdx % rows) + rows) % rows, seed) * 0.25;
    const bevel = Math.min(1, Math.min(fx - mortar, 1 - fx, fy - mortar, 1 - fy) * 8);
    return clamp(0.45 + brickVariation + bevel * 0.25, 0, 1);
  }

  if (pattern === 'water') {
    const freq = Math.max(2, Math.round(scale));
    const warpX = (periodicValueNoise(wu, wv, freq, seed) - 0.5) * 0.22;
    const warpY = (periodicValueNoise(wu, wv, freq, seed + 71) - 0.5) * 0.22;
    const twopi = Math.PI * 2;
    const px = (wu + warpX) * twopi;
    const py = (wv + warpY) * twopi;

    const w1 = Math.sin(px * freq + Math.cos(py * Math.max(1, Math.round(freq * 0.5))) * 1.4);
    const w2 = Math.cos(py * freq - Math.sin(px * freq) * 0.8);
    const ripple = periodicValueNoise(wu + warpX * 0.5, wv + warpY * 0.5, freq * 2, seed + 211);
    const base = clamp(0.5 + 0.26 * w1 + 0.2 * w2 + (ripple - 0.5) * 0.35, 0, 1);
    // Crisp foam crest highlight near wave peaks
    const foam = base > 0.7 ? Math.pow((base - 0.7) / 0.3, 1.35) * 0.45 : 0;
    return clamp(base * 0.85 + foam, 0, 1);
  }

  if (pattern === 'scales') {
    const rows = Math.max(2, Math.round(scale / 2) * 2);
    const cols = Math.max(2, Math.round(scale));
    const sy = wv * rows;
    const rowIdx = Math.floor(sy);
    let bestHeight = 0.08;

    // Evaluate nearby staggered scale discs (bottom overlaps top)
    for (let dRow = -1; dRow <= 1; dRow++) {
      const r = rowIdx + dRow;
      const rWrapped = ((r % rows) + rows) % rows;
      const rowOffset = rWrapped % 2 === 0 ? 0 : 0.5;
      const sx = wu * cols + rowOffset;
      const colIdx = Math.floor(sx);

      for (let dCol = -1; dCol <= 1; dCol++) {
        const c = colIdx + dCol;
        const cWrapped = ((c % cols) + cols) % cols;
        const centerX = c + 0.5;
        const centerY = r + 0.5;
        const dx = (sx - centerX) * 1.55;
        const dy = (sy - centerY) * 1.15;
        const dist = Math.hypot(dx, dy);
        if (dist <= 0.92) {
          const edge = 1 - dist / 0.92;
          const dome = Math.sqrt(Math.max(0, edge));
          const varAmt = (hash2D(cWrapped, rWrapped, seed) - 0.5) * 0.14;
          const rim = edge < 0.14 ? 0.16 : 0.34 + dome * 0.56 + varAmt;
          // Lower rows sit above upper rows like overlapping fish/roof scales
          if (dRow >= 0 || bestHeight <= 0.12) {
            bestHeight = clamp(Math.max(bestHeight * (dRow > 0 ? 0.2 : 1), rim), 0, 1);
          }
        }
      }
    }
    return bestHeight;
  }

  // Checkerboard
  const tiles = Math.max(2, Math.round(scale / 2) * 2);
  const ix = Math.floor(wu * tiles);
  const iy = Math.floor(wv * tiles);
  return (ix + iy) % 2 === 0 ? 0.85 : 0.2;
}

export function generateSeamlessTextureBuffers(
  params: SeamlessTextureParams
): SeamlessTextureOutput {
  const res = clamp(Math.round(params.resolution), 16, 512);
  const total = res * res;
  const heights = new Float32Array(total);
  const useDither = params.ditherMode !== 'none' && params.ditherStrength > 0.01;
  const hasPosterize = params.posterize > 1 && params.posterize < 32;

  for (let y = 0; y < res; y++) {
    const v = y / res;
    const rowOff = y * res;
    for (let x = 0; x < res; x++) {
      let h = sampleHeight(x / res, v, params.pattern, params.scale, params.octaves, params.seed);
      // Apply raw height posterization only when not Bayer-dithering the palette transition
      if (!useDither && hasPosterize) {
        h = Math.round(h * (params.posterize - 1)) / (params.posterize - 1);
      }
      heights[rowOff + x] = clamp(h, 0, 1);
    }
  }

  const paletteUsed =
    params.colorMode === 'active-ramp'
      ? generateHarmony(params.activeColor, 'hibit-material-ramp', 5)
      : params.colorMode === 'studio-palette'
        ? sortPaletteByLuminance(params.activePalette)
        : [];

  const albedoData = new Uint8ClampedArray(total * 4);
  const paletteRgb = paletteUsed.map(hexToRgb);

  // Precompute palette LUT so 512×512 avoids per-pixel hex string parsing
  const lutLevels =
    params.colorMode === 'grayscale' || paletteUsed.length === 0
      ? 0
      : useDither
        ? Math.max(2, hasPosterize ? params.posterize : paletteUsed.length)
        : 256;
  const lutR = new Uint8Array(Math.max(1, lutLevels));
  const lutG = new Uint8Array(Math.max(1, lutLevels));
  const lutB = new Uint8Array(Math.max(1, lutLevels));
  if (lutLevels > 0) {
    for (let k = 0; k < lutLevels; k++) {
      const rgb =
        lutLevels === paletteRgb.length
          ? paletteRgb[k]
          : interpolatePaletteColor(paletteUsed, k / Math.max(1, lutLevels - 1));
      lutR[k] = rgb.r;
      lutG[k] = rgb.g;
      lutB[k] = rgb.b;
    }
  }

  for (let y = 0; y < res; y++) {
    const rowOff = y * res;
    for (let x = 0; x < res; x++) {
      const i = rowOff + x;
      const h = heights[i];
      const bVal = useDither
        ? params.ditherMode === 'bayer2'
          ? BAYER_2X2[y & 1][x & 1]
          : BAYER_4X4[y & 3][x & 3]
        : 0;

      const px = i * 4;
      if (params.colorMode === 'grayscale' || lutLevels === 0) {
        if (useDither) {
          const levels = hasPosterize ? params.posterize : 6;
          const q = clamp(Math.round(h * (levels - 1) + bVal * params.ditherStrength), 0, levels - 1);
          const v = Math.round((q / (levels - 1)) * 255);
          albedoData[px] = v;
          albedoData[px + 1] = v;
          albedoData[px + 2] = v;
        } else {
          const v = Math.round(h * 255);
          albedoData[px] = v;
          albedoData[px + 1] = v;
          albedoData[px + 2] = v;
        }
      } else {
        const idx = useDither
          ? clamp(Math.round(h * (lutLevels - 1) + bVal * params.ditherStrength), 0, lutLevels - 1)
          : clamp(Math.round(h * 255), 0, 255);
        albedoData[px] = lutR[idx];
        albedoData[px + 1] = lutG[idx];
        albedoData[px + 2] = lutB[idx];
      }
      albedoData[px + 3] = 255;
    }
  }

  // Seamless periodic Sobel normal map
  const normalData = new Uint8ClampedArray(total * 4);
  const strength = params.normalStrength;
  const at = (x: number, y: number): number => {
    const wx = ((x % res) + res) % res;
    const wy = ((y % res) + res) % res;
    return heights[wy * res + wx];
  };

  for (let y = 0; y < res; y++) {
    for (let x = 0; x < res; x++) {
      const tl = at(x - 1, y - 1);
      const t = at(x, y - 1);
      const tr = at(x + 1, y - 1);
      const l = at(x - 1, y);
      const r = at(x + 1, y);
      const bl = at(x - 1, y + 1);
      const b = at(x, y + 1);
      const br = at(x + 1, y + 1);

      const dx = (tr + 2 * r + br - (tl + 2 * l + bl)) * strength;
      const dy = (bl + 2 * b + br - (tl + 2 * t + tr)) * strength;
      const dz = 1.0;
      const len = Math.hypot(dx, dy, dz) || 1;

      const nx = -dx / len;
      const ny = -dy / len;
      const nz = dz / len;

      const idx = (y * res + x) * 4;
      normalData[idx] = Math.round((nx * 0.5 + 0.5) * 255);
      normalData[idx + 1] = Math.round((ny * 0.5 + 0.5) * 255);
      normalData[idx + 2] = Math.round((nz * 0.5 + 0.5) * 255);
      normalData[idx + 3] = 255;
    }
  }

  return { heights, albedoData, normalData, paletteUsed };
}
