import * as THREE from 'three';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import { clamp, hexToRgb, type RGB } from './color';
import { downloadBlob, downloadTextFile } from './export';

export type VoxelMode = 'multi-view' | 'volumetric' | 'inflate' | 'extrude' | 'relief' | 'lathe';
export type VoxelShapeStyle = 'chibi-voxel' | 'organic';
export type CarvingMode = 'soft-sdf' | 'strict';

export interface CropMargins {
  top: number; // percentage 0..35
  sides: number; // percentage 0..35
  bottom: number; // percentage 0..35
}

export type ViewAngle =
  | 'front'
  | 'front-right'
  | 'right'
  | 'back-right'
  | 'back'
  | 'back-left'
  | 'left'
  | 'front-left'
  | 'top'
  | 'bottom';

export interface MultiViewInput {
  source: HTMLImageElement | HTMLCanvasElement;
  angle: ViewAngle;
  flipX?: boolean;
  offsetX?: number;
  offsetY?: number;
  overrideMask?: Uint8Array | null; // 128x128: 0=auto, 1=force keep, 2=force erase
}

export interface PixelCell {
  r: number;
  g: number;
  b: number;
  a: number;
}

export interface SampledImage {
  width: number;
  height: number;
  pixels: (PixelCell | null)[];
  detectedBg: RGB | null;
  bgKind?: 'none' | 'solid' | 'checkerboard';
  pivotX?: number;
}

export interface SampledMultiView {
  angle: ViewAngle;
  flipX: boolean;
  offsetX: number;
  offsetY: number;
  image: SampledImage;
}

export interface Voxel {
  x: number;
  y: number;
  z: number;
  r: number;
  g: number;
  b: number;
  faceMask?: number; // 6-bit mask matching VOXEL_FACES[0..5]
}

export interface VoxelModel {
  voxels: Voxel[]; // exposed surface voxels only (fast rendering & .vox export)
  totalVoxelCount: number; // total solid volume including internal voxels
  sizeX: number;
  sizeY: number;
  sizeZ: number;
  minX: number;
  minY: number;
  minZ: number;
}

export interface VoxelBuildOptions {
  resolution: number;
  depth: number;
  volumeFactor: number; // 0.3..1.4 proportional 3D roundness for volumetric mode
  shapeStyle: VoxelShapeStyle;
  reliefStrength: number; // 0..1 front detail luminance displacement
  mode: VoxelMode;
  removeBackground: boolean;
  bgTolerance: number;
  customBgColor: RGB | null;
  globalChromaKey: boolean; // remove matching bg color even inside enclosed gaps
  useStudioPalette: boolean;
  studioPalette: string[];
  cleanBack: boolean; // infer hair/clothing on back instead of mirroring eyes/face
  mirrorBack: boolean;
  sideShade: number;
  hullTolerance: number; // 0..2 px silhouette dilation for multi-view carving
  hullRounding: number; // 0..1 corner beveling when only orthogonal views exist
  softConsensus: boolean; // allow N-1 matches when >= 4 views are provided
  isolateSubject: boolean; // remove disconnected dark edge slabs and floating dust
  alignBySpine: boolean; // align multi-view silhouettes by torso/head spine centroid
  carvingMode: CarvingMode; // 'soft-sdf' forgives curved/AI turnarounds; 'strict' exact visual hull
}

export interface SampleOptions {
  removeBackground: boolean;
  bgTolerance: number;
  customBgColor: RGB | null;
  globalChromaKey: boolean;
  isolateSubject: boolean;
  useStudioPalette: boolean;
  studioPalette: string[];
  cropMargins?: CropMargins;
  overrideMask?: Uint8Array | null; // 128x128: 0=auto, 1=force keep, 2=force erase
}

export interface CleanedForeground {
  workRes: number;
  workRgb: Uint8Array;
  fgMask: Uint8Array;
  minFx: number;
  maxFx: number;
  minFy: number;
  maxFy: number;
  cropW: number;
  cropH: number;
  detectedBg: RGB | null;
  bgKind: 'none' | 'solid' | 'checkerboard';
  isEmpty: boolean;
}

function findNearestPaletteColor(r: number, g: number, b: number, paletteRgb: RGB[]): RGB {
  let best = paletteRgb[0];
  let bestDist = Infinity;
  for (let i = 0; i < paletteRgb.length; i++) {
    const p = paletteRgb[i];
    const dr = r - p.r;
    const dg = g - p.g;
    const db = b - p.b;
    const dist = dr * dr * 0.299 + dg * dg * 0.587 + db * db * 0.114;
    if (dist < bestDist) {
      bestDist = dist;
      best = p;
    }
  }
  return best;
}

function colorDistSq(a: RGB, b: RGB): number {
  const dr = a.r - b.r;
  const dg = a.g - b.g;
  const db = a.b - b.b;
  return dr * dr + dg * dg + db * db;
}

function rgbToHueSat(r: number, g: number, b: number): { h: number; s: number } {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;
  if (max === 0 || d === 0) return { h: 0, s: 0 };
  const s = d / max;
  let h = 0;
  if (max === rn) h = ((gn - bn) / d) % 6;
  else if (max === gn) h = (bn - rn) / d + 2;
  else h = (rn - gn) / d + 4;
  h *= 60;
  if (h < 0) h += 360;
  return { h, s };
}

function hueDistance(h1: number, h2: number): number {
  const diff = Math.abs(h1 - h2) % 360;
  return diff > 180 ? 360 - diff : diff;
}

type DetectedBg =
  | { kind: 'none'; colors: [] }
  | { kind: 'solid'; colors: [RGB] }
  | { kind: 'checkerboard'; colors: [RGB, RGB] };

function rgbLum(r: number, g: number, b: number): number {
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

function rgbChroma(r: number, g: number, b: number): number {
  return Math.max(r, g, b) - Math.min(r, g, b);
}

/**
 * Inspects the ordered perimeter of the drawn image rectangle:
 * - Already-transparent cutout PNGs (<55% opaque border) return 'none' so black hair/shoes are untouched.
 * - Opaque dual-tone alternating neutral borders return 'checkerboard' ([dark, light]).
 * - Opaque dominant single-color borders return 'solid'.
 */
function detectBorderBackground(
  workRgb: Uint8Array,
  fgMask: Uint8Array,
  res: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  customBgColor: RGB | null
): DetectedBg {
  if (customBgColor) {
    return { kind: 'solid', colors: [customBgColor] };
  }

  const samples: RGB[] = [];
  const pushPx = (x: number, y: number) => {
    const idx = y * res + x;
    if (fgMask[idx] === 1) {
      samples.push({ r: workRgb[idx * 3], g: workRgb[idx * 3 + 1], b: workRgb[idx * 3 + 2] });
    }
  };

  // Ordered perimeter traversal so we can count alternating checkerboard transitions
  for (let x = x0; x <= x1; x++) pushPx(x, y0);
  for (let y = y0 + 1; y <= y1; y++) pushPx(x1, y);
  if (y1 > y0) {
    for (let x = x1 - 1; x >= x0; x--) pushPx(x, y1);
  }
  if (x1 > x0) {
    for (let y = y1 - 1; y > y0; y--) pushPx(x0, y);
  }

  const perimeterCount = Math.max(
    1,
    (x1 - x0 + 1) * (y1 > y0 ? 2 : 1) + Math.max(0, y1 - y0 - 1) * (x1 > x0 ? 2 : 1)
  );
  // Transparent PNG Guard: already-cutout PNGs should never run solid-color bg removal
  if (samples.length < perimeterCount * 0.55) {
    return { kind: 'none', colors: [] };
  }

  const buckets = new Map<string, { count: number; r: number; g: number; b: number }>();
  for (const s of samples) {
    const key = `${s.r >> 4},${s.g >> 4},${s.b >> 4}`;
    const entry = buckets.get(key);
    if (entry) {
      entry.count++;
      entry.r += s.r;
      entry.g += s.g;
      entry.b += s.b;
    } else {
      buckets.set(key, { count: 1, r: s.r, g: s.g, b: s.b });
    }
  }

  const sorted = Array.from(buckets.values()).sort((a, b) => b.count - a.count);
  const b1 = sorted[0];
  if (!b1) return { kind: 'none', colors: [] };

  const c1: RGB = {
    r: Math.round(b1.r / b1.count),
    g: Math.round(b1.g / b1.count),
    b: Math.round(b1.b / b1.count),
  };

  const b2 = sorted[1];
  if (b2) {
    const c2: RGB = {
      r: Math.round(b2.r / b2.count),
      g: Math.round(b2.g / b2.count),
      b: Math.round(b2.b / b2.count),
    };
    const bothNeutral = rgbChroma(c1.r, c1.g, c1.b) <= 26 && rgbChroma(c2.r, c2.g, c2.b) <= 26;
    const dist = Math.sqrt(colorDistSq(c1, c2));
    if (
      bothNeutral &&
      dist > 25 &&
      b1.count >= samples.length * 0.18 &&
      b2.count >= samples.length * 0.18 &&
      b1.count + b2.count >= samples.length * 0.6
    ) {
      const matchTolSq = 32 * 32 * 3;
      let prevState = 0;
      let transitions = 0;
      for (let i = 0; i < samples.length; i++) {
        const s = samples[i];
        const d1 = colorDistSq(s, c1);
        const d2 = colorDistSq(s, c2);
        let state = 0;
        if (d1 <= d2 && d1 <= matchTolSq) state = 1;
        else if (d2 < d1 && d2 <= matchTolSq) state = 2;
        if (state !== 0) {
          if (prevState !== 0 && prevState !== state) transitions++;
          prevState = state;
        }
      }
      if (transitions >= 8) {
        const l1 = rgbLum(c1.r, c1.g, c1.b);
        const l2 = rgbLum(c2.r, c2.g, c2.b);
        return l1 <= l2
          ? { kind: 'checkerboard', colors: [c1, c2] }
          : { kind: 'checkerboard', colors: [c2, c1] };
      }
    }
  }

  if (b1.count >= samples.length * 0.25) {
    return { kind: 'solid', colors: [c1] };
  }
  return { kind: 'none', colors: [] };
}

function rectSumSat(sat: Int32Array, stride: number, maxCoord: number, ax: number, ay: number, bx: number, by: number): number {
  const x0 = Math.max(0, ax);
  const y0 = Math.max(0, ay);
  const x1 = Math.min(maxCoord, bx);
  const y1 = Math.min(maxCoord, by);
  if (x1 < x0 || y1 < y0) return 0;
  return sat[(y1 + 1) * stride + (x1 + 1)] - sat[y0 * stride + (x1 + 1)] - sat[(y1 + 1) * stride + x0] + sat[y0 * stride + x0];
}

/**
 * Connected-component isolation: removes disconnected dark edge cutout slabs
 * (common artifact from phone background-removers) and floating dust specks.
 */
function isolatePrimarySubject(
  workRgb: Uint8Array,
  fgMask: Uint8Array,
  workRes: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number
): void {
  const totalWork = workRes * workRes;
  const labels = new Int32Array(totalWork);
  const queue = new Int32Array(totalWork);

  interface CompInfo {
    id: number;
    area: number;
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
    borderTouchCount: number;
    sumX: number;
    sumSat: number;
    sumLum: number;
    sumLumSq: number;
    isDarkEdgeSlab: boolean;
    score: number;
  }

  const comps: CompInfo[] = [];
  let nextLabel = 1;

  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const startIdx = y * workRes + x;
      if (fgMask[startIdx] === 0 || labels[startIdx] !== 0) continue;

      const id = nextLabel++;
      let head = 0;
      let tail = 0;
      labels[startIdx] = id;
      queue[tail++] = startIdx;

      let area = 0;
      let minX = x;
      let maxX = x;
      let minY = y;
      let maxY = y;
      let borderTouchCount = 0;
      let sumX = 0;
      let sumSat = 0;
      let sumLum = 0;
      let sumLumSq = 0;

      while (head < tail) {
        const idx = queue[head++];
        const cx = idx % workRes;
        const cy = (idx - cx) / workRes;

        area++;
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;
        if (cx === x0 || cx === x1 || cy === y0 || cy === y1) borderTouchCount++;
        sumX += cx;

        const r = workRgb[idx * 3];
        const g = workRgb[idx * 3 + 1];
        const b = workRgb[idx * 3 + 2];
        const maxC = Math.max(r, g, b);
        const minC = Math.min(r, g, b);
        const sat = maxC === 0 ? 0 : (maxC - minC) / maxC;
        const lum = rgbLum(r, g, b);
        sumSat += sat;
        sumLum += lum;
        sumLumSq += lum * lum;

        if (cx > x0) {
          const n = idx - 1;
          if (fgMask[n] === 1 && labels[n] === 0) {
            labels[n] = id;
            queue[tail++] = n;
          }
        }
        if (cx < x1) {
          const n = idx + 1;
          if (fgMask[n] === 1 && labels[n] === 0) {
            labels[n] = id;
            queue[tail++] = n;
          }
        }
        if (cy > y0) {
          const n = idx - workRes;
          if (fgMask[n] === 1 && labels[n] === 0) {
            labels[n] = id;
            queue[tail++] = n;
          }
        }
        if (cy < y1) {
          const n = idx + workRes;
          if (fgMask[n] === 1 && labels[n] === 0) {
            labels[n] = id;
            queue[tail++] = n;
          }
        }
      }

      const borderTouchRatio = borderTouchCount / Math.max(1, area);
      const meanSat = sumSat / area;
      const meanLum = sumLum / area;
      const lumStd = Math.sqrt(Math.max(0, sumLumSq / area - meanLum * meanLum));
      const normCx = (sumX / area - x0) / Math.max(1, x1 - x0);
      const touchesLeftOrRightEdge =
        (minX <= x0 + 1 || maxX >= x1 - 1) && maxY - minY >= (y1 - y0) * 0.35;
      const isDarkEdgeSlab =
        (borderTouchRatio >= 0.04 || touchesLeftOrRightEdge) && meanSat < 0.06 && meanLum < 62;

      const score =
        area *
        (1 + 3.5 * meanSat + 0.015 * lumStd) *
        (1.25 - 0.55 * Math.abs(normCx - 0.5)) *
        (isDarkEdgeSlab ? 0.01 : 1.0);

      comps.push({
        id,
        area,
        minX,
        maxX,
        minY,
        maxY,
        borderTouchCount,
        sumX,
        sumSat,
        sumLum,
        sumLumSq,
        isDarkEdgeSlab,
        score,
      });
    }
  }

  if (comps.length === 0) return;

  let best = comps[0];
  for (let i = 1; i < comps.length; i++) {
    if (comps[i].score > best.score) best = comps[i];
  }

  const keep = new Uint8Array(nextLabel);
  const keepThreshold = Math.max(25, best.area * 0.08);
  for (const c of comps) {
    if (c.id === best.id || (c.area >= keepThreshold && !c.isDarkEdgeSlab)) {
      keep[c.id] = 1;
    }
  }

  for (let y = y0; y <= y1; y++) {
    const rowOff = y * workRes;
    for (let x = x0; x <= x1; x++) {
      const idx = rowOff + x;
      if (fgMask[idx] === 1 && keep[labels[idx]] === 0) {
        fgMask[idx] = 0;
      }
    }
  }
}

/**
 * Pure RGBA foreground cleaner (usable both in browser Canvas and Node tests).
 */
export function extractCleanedForegroundFromRgba(
  rgba: Uint8ClampedArray | Uint8Array,
  workRes: number,
  workW: number,
  workH: number,
  workOffX: number,
  workOffY: number,
  options: SampleOptions
): CleanedForeground {
  const totalWork = workRes * workRes;
  const workRgb = new Uint8Array(totalWork * 3);
  const fgMask = new Uint8Array(totalWork);

  for (let i = 0; i < totalWork; i++) {
    const a = rgba[i * 4 + 3];
    workRgb[i * 3] = rgba[i * 4];
    workRgb[i * 3 + 1] = rgba[i * 4 + 1];
    workRgb[i * 3 + 2] = rgba[i * 4 + 2];
    fgMask[i] = a >= 96 ? 1 : 0;
  }

  const rawX0 = workOffX;
  const rawY0 = workOffY;
  const rawX1 = Math.min(workRes - 1, workOffX + workW - 1);
  const rawY1 = Math.min(workRes - 1, workOffY + workH - 1);

  // Optional pre-crop to strip decorative frames, title banners, and ocean floors BEFORE bg detection
  const padSidesPct = clamp(options.cropMargins?.sides ?? 0, 0, 35);
  const padTopPct = clamp(options.cropMargins?.top ?? 0, 0, 35);
  const padBotPct = clamp(options.cropMargins?.bottom ?? 0, 0, 35);
  const padX = Math.floor((workW * padSidesPct) / 100);
  const padTop = Math.floor((workH * padTopPct) / 100);
  const padBot = Math.floor((workH * padBotPct) / 100);

  const canCropX = rawX1 - rawX0 - padX * 2 > 4;
  const canCropY = rawY1 - rawY0 - padTop - padBot > 4;
  const x0 = canCropX ? rawX0 + padX : rawX0;
  const x1 = canCropX ? rawX1 - padX : rawX1;
  const y0 = canCropY ? rawY0 + padTop : rawY0;
  const y1 = canCropY ? rawY1 - padBot : rawY1;

  if (x0 > rawX0 || x1 < rawX1 || y0 > rawY0 || y1 < rawY1) {
    for (let y = 0; y < workRes; y++) {
      const rowOff = y * workRes;
      if (y < y0 || y > y1) {
        fgMask.fill(0, rowOff, rowOff + workRes);
      } else {
        for (let x = 0; x < x0; x++) fgMask[rowOff + x] = 0;
        for (let x = x1 + 1; x < workRes; x++) fgMask[rowOff + x] = 0;
      }
    }
  }

  const detected = detectBorderBackground(
    workRgb,
    fgMask,
    workRes,
    x0,
    y0,
    x1,
    y1,
    options.customBgColor
  );
  const detectedBg: RGB | null = detected.kind === 'none' ? null : detected.colors[0];

  if (options.removeBackground && detected.kind === 'checkerboard') {
    const [bgDark, bgLight] = detected.colors;
    const stride = workRes + 1;
    const satDark = new Int32Array(stride * stride);
    const satLight = new Int32Array(stride * stride);
    const darkTolSq = 22 * 22 * 3;
    const lightSatTolSq = 22 * 22 * 3;

    for (let y = 0; y < workRes; y++) {
      let rowDark = 0;
      let rowLight = 0;
      const curRowOff = (y + 1) * stride;
      const prevRowOff = y * stride;
      for (let x = 0; x < workRes; x++) {
        const idx = y * workRes + x;
        if (fgMask[idx] === 1) {
          const r = workRgb[idx * 3];
          const g = workRgb[idx * 3 + 1];
          const b = workRgb[idx * 3 + 2];
          if (rgbChroma(r, g, b) <= 22) {
            const p = { r, g, b };
            if (colorDistSq(p, bgDark) <= darkTolSq) rowDark++;
            if (colorDistSq(p, bgLight) <= lightSatTolSq) rowLight++;
          }
        }
        satDark[curRowOff + x + 1] = satDark[prevRowOff + x + 1] + rowDark;
        satLight[curRowOff + x + 1] = satLight[prevRowOff + x + 1] + rowLight;
      }
    }

    const lumDark = rgbLum(bgDark.r, bgDark.g, bgDark.b);
    const lumLight = rgbLum(bgLight.r, bgLight.g, bgLight.b);
    const lumMin = lumDark - 18;
    const lumMax = lumLight + 18;
    const lightDirectTol = Math.max(28, options.bgTolerance * 0.7);
    const lightDirectTolSq = lightDirectTol * lightDirectTol * 3;
    const R = 8;

    const isCheckerBgIdx = (idx: number): boolean => {
      if (fgMask[idx] === 0) return false;
      const r = workRgb[idx * 3];
      const g = workRgb[idx * 3 + 1];
      const b = workRgb[idx * 3 + 2];
      if (rgbChroma(r, g, b) > 26) return false;
      const lum = rgbLum(r, g, b);
      if (lum < lumMin || lum > lumMax) return false;
      if (colorDistSq({ r, g, b }, bgLight) <= lightDirectTolSq) return true;
      const x = idx % workRes;
      const y = (idx - x) / workRes;
      const dCnt = rectSumSat(satDark, stride, workRes - 1, x - R, y - R, x + R, y + R);
      const lCnt = rectSumSat(satLight, stride, workRes - 1, x - R, y - R, x + R, y + R);
      return dCnt >= 8 && lCnt >= 14;
    };

    if (options.globalChromaKey) {
      for (let i = 0; i < totalWork; i++) {
        if (isCheckerBgIdx(i)) fgMask[i] = 0;
      }
    } else {
      const visited = new Uint8Array(totalWork);
      const queue = new Int32Array(totalWork);
      let head = 0;
      let tail = 0;

      const enqueue = (x: number, y: number) => {
        if (x < x0 || x > x1 || y < y0 || y > y1) return;
        const idx = y * workRes + x;
        if (!visited[idx] && isCheckerBgIdx(idx)) {
          visited[idx] = 1;
          queue[tail++] = idx;
        }
      };

      for (let x = x0; x <= x1; x++) {
        enqueue(x, y0);
        enqueue(x, y1);
      }
      for (let y = y0; y <= y1; y++) {
        enqueue(x0, y);
        enqueue(x1, y);
      }

      while (head < tail) {
        const idx = queue[head++];
        fgMask[idx] = 0;
        const x = idx % workRes;
        const y = (idx - x) / workRes;
        enqueue(x - 1, y);
        enqueue(x + 1, y);
        enqueue(x, y - 1);
        enqueue(x, y + 1);
      }
    }

    // 1 clean edge pass stripping only neutral pixels close to bgLight (never eats dark hair/shoes)
    const edgeLightTolSq = 34 * 34 * 3;
    const toStrip: number[] = [];
    for (let y = y0; y <= y1; y++) {
      const rowOff = y * workRes;
      for (let x = x0; x <= x1; x++) {
        const idx = rowOff + x;
        if (fgMask[idx] === 0) continue;
        const touchesEmpty =
          (x > 0 && fgMask[idx - 1] === 0) ||
          (x < workRes - 1 && fgMask[idx + 1] === 0) ||
          (y > 0 && fgMask[idx - workRes] === 0) ||
          (y < workRes - 1 && fgMask[idx + workRes] === 0);
        if (!touchesEmpty) continue;

        const r = workRgb[idx * 3];
        const g = workRgb[idx * 3 + 1];
        const b = workRgb[idx * 3 + 2];
        const chroma = rgbChroma(r, g, b);
        const lum = rgbLum(r, g, b);
        if (
          chroma <= 22 &&
          (colorDistSq({ r, g, b }, bgLight) <= edgeLightTolSq ||
            (chroma <= 18 && lum > lumDark + 18 && lum < lumLight + 18))
        ) {
          toStrip.push(idx);
        }
      }
    }
    for (let i = 0; i < toStrip.length; i++) {
      fgMask[toStrip[i]] = 0;
    }
  } else if (options.removeBackground && detected.kind === 'solid') {
    const solidBg = detected.colors[0];
    const tolSq = options.bgTolerance * options.bgTolerance * 3;
    const bgHS = rgbToHueSat(solidBg.r, solidBg.g, solidBg.b);
    const isSaturatedBg = bgHS.s > 0.35;

    const matchesBgIdx = (idx: number): boolean => {
      if (fgMask[idx] === 0) return false;
      const dr = workRgb[idx * 3] - solidBg.r;
      const dg = workRgb[idx * 3 + 1] - solidBg.g;
      const db = workRgb[idx * 3 + 2] - solidBg.b;
      return dr * dr + dg * dg + db * db <= tolSq;
    };

    if (options.globalChromaKey) {
      for (let i = 0; i < totalWork; i++) {
        if (matchesBgIdx(i)) {
          fgMask[i] = 0;
        }
      }
    } else {
      const visited = new Uint8Array(totalWork);
      const queue = new Int32Array(totalWork);
      let head = 0;
      let tail = 0;

      const enqueue = (x: number, y: number) => {
        if (x < x0 || x > x1 || y < y0 || y > y1) return;
        const idx = y * workRes + x;
        if (!visited[idx] && matchesBgIdx(idx)) {
          visited[idx] = 1;
          queue[tail++] = idx;
        }
      };

      for (let x = x0; x <= x1; x++) {
        enqueue(x, y0);
        enqueue(x, y1);
      }
      for (let y = y0; y <= y1; y++) {
        enqueue(x0, y);
        enqueue(x1, y);
      }

      while (head < tail) {
        const idx = queue[head++];
        fgMask[idx] = 0;
        const x = idx % workRes;
        const y = (idx - x) / workRes;
        enqueue(x - 1, y);
        enqueue(x + 1, y);
        enqueue(x, y - 1);
        enqueue(x, y + 1);
      }
    }

    // 2-pass saturated-background fringe removal at high working resolution
    const fringeTol = isSaturatedBg ? options.bgTolerance + 38 : options.bgTolerance + 24;
    const fringeTolSq = fringeTol * fringeTol * 3;
    const toStrip: number[] = [];

    for (let pass = 0; pass < 2; pass++) {
      toStrip.length = 0;
      for (let y = y0; y <= y1; y++) {
        const rowOff = y * workRes;
        for (let x = x0; x <= x1; x++) {
          const idx = rowOff + x;
          if (fgMask[idx] === 0) continue;
          const touchesEmpty =
            (x > 0 && fgMask[idx - 1] === 0) ||
            (x < workRes - 1 && fgMask[idx + 1] === 0) ||
            (y > 0 && fgMask[idx - workRes] === 0) ||
            (y < workRes - 1 && fgMask[idx + workRes] === 0);
          if (!touchesEmpty) continue;

          const r = workRgb[idx * 3];
          const g = workRgb[idx * 3 + 1];
          const b = workRgb[idx * 3 + 2];
          const dr = r - solidBg.r;
          const dg = g - solidBg.g;
          const db = b - solidBg.b;
          let strip = dr * dr + dg * dg + db * db <= fringeTolSq;

          if (!strip && isSaturatedBg) {
            const hs = rgbToHueSat(r, g, b);
            if (hueDistance(hs.h, bgHS.h) <= 30 && hs.s > 0.28) {
              strip = true;
            }
          }

          if (strip) toStrip.push(idx);
        }
      }
      for (let i = 0; i < toStrip.length; i++) {
        fgMask[toStrip[i]] = 0;
      }
      if (toStrip.length === 0) break;
    }

    // 1-pass edge color despill for remaining saturated-bg tint on boundary pixels
    if (isSaturatedBg) {
      const isInterior = new Uint8Array(totalWork);
      for (let y = y0 + 1; y < y1; y++) {
        const rowOff = y * workRes;
        for (let x = x0 + 1; x < x1; x++) {
          const idx = rowOff + x;
          if (fgMask[idx] === 0) continue;
          if (
            fgMask[idx - 1] === 1 &&
            fgMask[idx + 1] === 1 &&
            fgMask[idx - workRes] === 1 &&
            fgMask[idx + workRes] === 1 &&
            fgMask[idx - workRes - 1] === 1 &&
            fgMask[idx - workRes + 1] === 1 &&
            fgMask[idx + workRes - 1] === 1 &&
            fgMask[idx + workRes + 1] === 1
          ) {
            isInterior[idx] = 1;
          }
        }
      }

      const patches: { idx: number; r: number; g: number; b: number }[] = [];
      for (let y = y0; y <= y1; y++) {
        const rowOff = y * workRes;
        for (let x = x0; x <= x1; x++) {
          const idx = rowOff + x;
          if (fgMask[idx] === 0 || isInterior[idx] === 1) continue;
          const hs = rgbToHueSat(workRgb[idx * 3], workRgb[idx * 3 + 1], workRgb[idx * 3 + 2]);
          if (hueDistance(hs.h, bgHS.h) > 38 || hs.s <= 0.22) continue;

          let sr = 0;
          let sg = 0;
          let sb = 0;
          let cnt = 0;
          for (let dy = -1; dy <= 1; dy++) {
            const ny = y + dy;
            if (ny < y0 || ny > y1) continue;
            for (let dx = -1; dx <= 1; dx++) {
              if (dx === 0 && dy === 0) continue;
              const nx = x + dx;
              if (nx < x0 || nx > x1) continue;
              const nIdx = ny * workRes + nx;
              if (isInterior[nIdx] === 1) {
                sr += workRgb[nIdx * 3];
                sg += workRgb[nIdx * 3 + 1];
                sb += workRgb[nIdx * 3 + 2];
                cnt++;
              }
            }
          }
          if (cnt > 0) {
            patches.push({
              idx,
              r: Math.round(sr / cnt),
              g: Math.round(sg / cnt),
              b: Math.round(sb / cnt),
            });
          }
        }
      }
      for (let i = 0; i < patches.length; i++) {
        const p = patches[i];
        workRgb[p.idx * 3] = p.r;
        workRgb[p.idx * 3 + 1] = p.g;
        workRgb[p.idx * 3 + 2] = p.b;
      }
    }
  }

  const ov = options.overrideMask && options.overrideMask.length === 128 * 128 ? options.overrideMask : null;
  const cropSpanX = Math.max(1, x1 - x0 + 1);
  const cropSpanY = Math.max(1, y1 - y0 + 1);

  // Manual Erase (2) BEFORE isolatePrimarySubject so erased waves/banners split cleanly
  if (ov) {
    for (let y = y0; y <= y1; y++) {
      const my = clamp(Math.floor(((y - y0) * 128) / cropSpanY), 0, 127);
      const rowOff = y * workRes;
      const mRowOff = my * 128;
      for (let x = x0; x <= x1; x++) {
        const mx = clamp(Math.floor(((x - x0) * 128) / cropSpanX), 0, 127);
        if (ov[mRowOff + mx] === 2) {
          fgMask[rowOff + x] = 0;
        }
      }
    }
  }

  if (options.isolateSubject) {
    isolatePrimarySubject(workRgb, fgMask, workRes, x0, y0, x1, y1);
  }

  // Manual Restore (1) AFTER isolatePrimarySubject so protected shadows stay solid
  if (ov) {
    for (let y = y0; y <= y1; y++) {
      const my = clamp(Math.floor(((y - y0) * 128) / cropSpanY), 0, 127);
      const rowOff = y * workRes;
      const mRowOff = my * 128;
      for (let x = x0; x <= x1; x++) {
        const mx = clamp(Math.floor(((x - x0) * 128) / cropSpanX), 0, 127);
        if (ov[mRowOff + mx] === 1 && rgba[(rowOff + x) * 4 + 3] >= 32) {
          fgMask[rowOff + x] = 1;
        }
      }
    }
  }

  let minFx = workRes;
  let maxFx = -1;
  let minFy = workRes;
  let maxFy = -1;

  for (let y = y0; y <= y1; y++) {
    const rowOff = y * workRes;
    for (let x = x0; x <= x1; x++) {
      if (fgMask[rowOff + x] === 1) {
        if (x < minFx) minFx = x;
        if (x > maxFx) maxFx = x;
        if (y < minFy) minFy = y;
        if (y > maxFy) maxFy = y;
      }
    }
  }

  if (maxFx < minFx || maxFy < minFy) {
    return {
      workRes,
      workRgb,
      fgMask,
      minFx: 0,
      maxFx: -1,
      minFy: 0,
      maxFy: -1,
      cropW: 0,
      cropH: 0,
      detectedBg,
      bgKind: detected.kind,
      isEmpty: true,
    };
  }

  return {
    workRes,
    workRgb,
    fgMask,
    minFx,
    maxFx,
    minFy,
    maxFy,
    cropW: maxFx - minFx + 1,
    cropH: maxFy - minFy + 1,
    detectedBg,
    bgKind: detected.kind,
    isEmpty: false,
  };
}

/**
 * Stage 1 (Browser): renders source onto a high-res working canvas and runs extractCleanedForegroundFromRgba.
 */
function extractCleanedForeground(
  source: HTMLImageElement | HTMLCanvasElement,
  resolution: number,
  options: SampleOptions
): CleanedForeground {
  const res = clamp(Math.round(resolution), 12, 128);
  const workRes = Math.min(384, Math.max(256, res * 4));

  const workCanvas = document.createElement('canvas');
  workCanvas.width = workRes;
  workCanvas.height = workRes;
  const ctx = workCanvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    return {
      workRes,
      workRgb: new Uint8Array(0),
      fgMask: new Uint8Array(0),
      minFx: 0,
      maxFx: -1,
      minFy: 0,
      maxFy: -1,
      cropW: 0,
      cropH: 0,
      detectedBg: null,
      bgKind: 'none',
      isEmpty: true,
    };
  }

  const srcW = source instanceof HTMLImageElement ? source.naturalWidth || source.width : source.width;
  const srcH = source instanceof HTMLImageElement ? source.naturalHeight || source.height : source.height;
  const workScale = Math.min(workRes / Math.max(1, srcW), workRes / Math.max(1, srcH));
  const workW = Math.max(1, Math.min(workRes, Math.round(srcW * workScale)));
  const workH = Math.max(1, Math.min(workRes, Math.round(srcH * workScale)));
  const workOffX = Math.floor((workRes - workW) / 2);
  const workOffY = Math.floor((workRes - workH) / 2);

  ctx.imageSmoothingEnabled = srcW > workRes * 1.5 || srcH > workRes * 1.5;
  ctx.clearRect(0, 0, workRes, workRes);
  ctx.drawImage(source, workOffX, workOffY, workW, workH);

  const imgData = ctx.getImageData(0, 0, workRes, workRes).data;
  return extractCleanedForegroundFromRgba(imgData, workRes, workW, workH, workOffX, workOffY, options);
}

/**
 * Stage 2: pure-foreground area downsampling into an exact dstW x dstH matrix
 * (optionally centered inside a larger canvasW x canvasH frame for single-view mode).
 * Computes spine pivotX (median horizontal midpoint across upper-middle body rows).
 */
export function downsampleCroppedForeground(
  fg: CleanedForeground,
  dstW: number,
  dstH: number,
  options: {
    flipX?: boolean;
    useStudioPalette: boolean;
    studioPalette: string[];
    canvasW?: number;
    canvasH?: number;
  }
): SampledImage {
  const outW = Math.max(1, options.canvasW ?? dstW);
  const outH = Math.max(1, options.canvasH ?? dstH);
  const raw: (PixelCell | null)[] = new Array(outW * outH).fill(null);

  if (fg.isEmpty) {
    return {
      width: outW,
      height: outH,
      pixels: raw,
      detectedBg: fg.detectedBg,
      bgKind: fg.bgKind,
      pivotX: (outW - 1) / 2,
    };
  }

  const drawW = Math.max(1, Math.min(outW, Math.round(dstW)));
  const drawH = Math.max(1, Math.min(outH, Math.round(dstH)));
  const dstOffX = Math.floor((outW - drawW) / 2);
  const dstOffY = Math.floor((outH - drawH) / 2);

  const { workRes, workRgb, fgMask, minFx, maxFx, minFy, maxFy, cropW, cropH } = fg;

  for (let vy = 0; vy < drawH; vy++) {
    const sy0 = clamp(minFy + Math.floor((vy * cropH) / drawH), minFy, maxFy);
    const sy1 = clamp(minFy + Math.max(sy0 - minFy, Math.ceil(((vy + 1) * cropH) / drawH) - 1), sy0, maxFy);

    for (let vx = 0; vx < drawW; vx++) {
      const sx0 = clamp(minFx + Math.floor((vx * cropW) / drawW), minFx, maxFx);
      const sx1 = clamp(minFx + Math.max(sx0 - minFx, Math.ceil(((vx + 1) * cropW) / drawW) - 1), sx0, maxFx);

      let fgCount = 0;
      let totalCount = 0;
      let sumR = 0;
      let sumG = 0;
      let sumB = 0;

      for (let sy = sy0; sy <= sy1; sy++) {
        const rowOff = sy * workRes;
        for (let sx = sx0; sx <= sx1; sx++) {
          const idx = rowOff + sx;
          totalCount++;
          if (fgMask[idx] === 1) {
            fgCount++;
            sumR += workRgb[idx * 3];
            sumG += workRgb[idx * 3 + 1];
            sumB += workRgb[idx * 3 + 2];
          }
        }
      }

      if (totalCount > 0 && fgCount / totalCount >= 0.42) {
        const outX = options.flipX ? dstOffX + (drawW - 1 - vx) : dstOffX + vx;
        raw[(dstOffY + vy) * outW + outX] = {
          r: Math.round(sumR / fgCount),
          g: Math.round(sumG / fgCount),
          b: Math.round(sumB / fgCount),
          a: 255,
        };
      }
    }
  }

  if (options.useStudioPalette && options.studioPalette.length > 0) {
    const paletteRgb = options.studioPalette.map(hexToRgb);
    for (let i = 0; i < raw.length; i++) {
      const c = raw[i];
      if (c) {
        const nearest = findNearestPaletteColor(c.r, c.g, c.b, paletteRgb);
        raw[i] = { r: nearest.r, g: nearest.g, b: nearest.b, a: 255 };
      }
    }
  }

  // Spine centroid: median horizontal midpoint across upper-middle body rows (12%..62%)
  // avoids asymmetric hanging props/aprons at the bottom shifting the character axis.
  const yStart = Math.floor(outH * 0.12);
  const yEnd = Math.min(outH - 1, Math.floor(outH * 0.62));
  const midpoints: number[] = [];
  for (let y = yStart; y <= yEnd; y++) {
    let rowMin = -1;
    let rowMax = -1;
    const rowOff = y * outW;
    for (let x = 0; x < outW; x++) {
      if (raw[rowOff + x]) {
        if (rowMin === -1) rowMin = x;
        rowMax = x;
      }
    }
    if (rowMin !== -1) {
      midpoints.push((rowMin + rowMax) / 2);
    }
  }
  midpoints.sort((a, b) => a - b);
  const pivotX = midpoints.length > 0 ? midpoints[Math.floor(midpoints.length / 2)] : (outW - 1) / 2;

  return { width: outW, height: outH, pixels: raw, detectedBg: fg.detectedBg, bgKind: fg.bgKind, pivotX };
}

/**
 * Single-view high-resolution sampling pipeline (preserves square canvas centering).
 */
export function sampleImageToPixelMatrix(
  source: HTMLImageElement | HTMLCanvasElement,
  resolution: number,
  options: SampleOptions & { flipX?: boolean }
): SampledImage {
  const res = clamp(Math.round(resolution), 12, 128);
  const fg = extractCleanedForeground(source, res, options);
  if (fg.isEmpty) {
    return { width: res, height: res, pixels: new Array(res * res).fill(null), detectedBg: fg.detectedBg };
  }
  const fitScale = res / Math.max(fg.cropW, fg.cropH);
  const drawW = Math.max(1, Math.min(res, Math.round(fg.cropW * fitScale)));
  const drawH = Math.max(1, Math.min(res, Math.round(fg.cropH * fitScale)));

  return downsampleCroppedForeground(fg, drawW, drawH, {
    flipX: options.flipX,
    useStudioPalette: options.useStudioPalette,
    studioPalette: options.studioPalette,
    canvasW: res,
    canvasH: res,
  });
}

function getViewYaw(angle: ViewAngle): number | null {
  switch (angle) {
    case 'front':
      return 0;
    case 'front-right':
      return Math.PI / 4;
    case 'right':
      return Math.PI / 2;
    case 'back-right':
      return (3 * Math.PI) / 4;
    case 'back':
      return Math.PI;
    case 'back-left':
      return (5 * Math.PI) / 4;
    case 'left':
      return (3 * Math.PI) / 2;
    case 'front-left':
      return (7 * Math.PI) / 4;
    case 'top':
    case 'bottom':
      return null;
  }
}

interface CameraBasis {
  kind: 'horizontal' | 'top' | 'bottom';
  camDir: [number, number, number];
  uAxis: [number, number, number];
}

function getViewCameraBasis(angle: ViewAngle): CameraBasis {
  if (angle === 'top') {
    return { kind: 'top', camDir: [0, 1, 0], uAxis: [1, 0, 0] };
  }
  if (angle === 'bottom') {
    return { kind: 'bottom', camDir: [0, -1, 0], uAxis: [1, 0, 0] };
  }
  const yaw = getViewYaw(angle) ?? 0;
  const rawS = Math.sin(yaw);
  const rawC = Math.cos(yaw);
  const s = Math.abs(rawS) < 1e-10 ? 0 : Math.abs(Math.abs(rawS) - 1) < 1e-10 ? Math.sign(rawS) : rawS;
  const c = Math.abs(rawC) < 1e-10 ? 0 : Math.abs(Math.abs(rawC) - 1) < 1e-10 ? Math.sign(rawC) : rawC;
  return {
    kind: 'horizontal',
    camDir: [s, 0, c],
    uAxis: [c, 0, -s],
  };
}

/**
 * Aligns multiple reference views onto a shared 3D height and estimates bounding X/Z spans.
 */
export function sampleMultiViewSet(
  views: MultiViewInput[],
  resolution: number,
  options: SampleOptions & { alignBySpine?: boolean }
): {
  sampledViews: SampledMultiView[];
  sharedHeight: number;
  estWidthX: number;
  estDepthZ: number;
} {
  const res = clamp(Math.round(resolution), 12, 128);
  if (views.length === 0) {
    return { sampledViews: [], sharedHeight: 0, estWidthX: 0, estDepthZ: 0 };
  }

  const extracted = views.map((v) => ({
    input: v,
    fg: extractCleanedForeground(v.source, res, {
      ...options,
      overrideMask: v.overrideMask ?? null,
    }),
  }));

  const horizontal = extracted.filter(
    (e) => e.input.angle !== 'top' && e.input.angle !== 'bottom' && !e.fg.isEmpty
  );

  let maxAspect = 1;
  for (const h of horizontal) {
    const aspect = h.fg.cropW / Math.max(1, h.fg.cropH);
    if (aspect > maxAspect) maxAspect = aspect;
  }

  const sharedHeight = horizontal.length > 0 ? Math.max(8, Math.round(res / maxAspect)) : res;

  const horizontalSampled = new Map<number, SampledImage>();
  const frontCandidates: number[] = [];
  const sideCandidates: number[] = [];
  const diagCandidates: number[] = [];
  const allHorizWidths: number[] = [];

  for (let i = 0; i < extracted.length; i++) {
    const item = extracted[i];
    if (item.input.angle === 'top' || item.input.angle === 'bottom') continue;
    const aspect = item.fg.isEmpty ? 1 : item.fg.cropW / Math.max(1, item.fg.cropH);
    const drawW = clamp(Math.round(aspect * sharedHeight), 1, res);
    const img = downsampleCroppedForeground(item.fg, drawW, sharedHeight, {
      flipX: item.input.flipX,
      useStudioPalette: options.useStudioPalette,
      studioPalette: options.studioPalette,
    });
    horizontalSampled.set(i, img);

    if (!item.fg.isEmpty) {
      const effectiveW =
        options.alignBySpine && img.pivotX !== undefined
          ? Math.max(
              drawW,
              Math.ceil(Math.max(img.pivotX, drawW - 1 - img.pivotX) * 2) + 1
            )
          : drawW;
      allHorizWidths.push(effectiveW);
      const yaw = getViewYaw(item.input.angle) ?? 0;
      const absCos = Math.abs(Math.cos(yaw));
      const absSin = Math.abs(Math.sin(yaw));
      if (absCos >= 0.7) frontCandidates.push(effectiveW);
      if (absSin >= 0.7) sideCandidates.push(effectiveW);
      if (absCos < 0.7 && absSin < 0.7) diagCandidates.push(effectiveW);
    }
  }

  const avg = (arr: number[]) =>
    arr.length > 0 ? Math.round(arr.reduce((a, b) => a + b, 0) / arr.length) : 0;

  let estWidthX =
    frontCandidates.length > 0
      ? Math.max(...frontCandidates)
      : allHorizWidths.length > 0
        ? Math.max(...allHorizWidths)
        : res;

  const vertical = extracted.filter(
    (e) => (e.input.angle === 'top' || e.input.angle === 'bottom') && !e.fg.isEmpty
  );

  let estDepthZ = estWidthX;
  if (sideCandidates.length > 0) {
    estDepthZ = Math.max(...sideCandidates);
  } else if (diagCandidates.length > 0) {
    estDepthZ = clamp(Math.round(avg(diagCandidates) * 1.12), 4, res);
  } else if (vertical.length > 0) {
    const vFg = vertical[0].fg;
    const zRatio = vFg.cropH / Math.max(1, vFg.cropW);
    estDepthZ = clamp(Math.round(estWidthX * zRatio), 4, res);
  }

  estWidthX = clamp(estWidthX, 4, res);
  estDepthZ = clamp(estDepthZ, 4, res);

  const sampledViews: SampledMultiView[] = extracted.map((item, i) => {
    const horizImg = horizontalSampled.get(i);
    if (horizImg) {
      return {
        angle: item.input.angle,
        flipX: Boolean(item.input.flipX),
        offsetX: item.input.offsetX ?? 0,
        offsetY: item.input.offsetY ?? 0,
        image: horizImg,
      };
    }
    const vertImg = downsampleCroppedForeground(item.fg, estWidthX, estDepthZ, {
      flipX: item.input.flipX,
      useStudioPalette: options.useStudioPalette,
      studioPalette: options.studioPalette,
    });
    return {
      angle: item.input.angle,
      flipX: Boolean(item.input.flipX),
      offsetX: item.input.offsetX ?? 0,
      offsetY: item.input.offsetY ?? 0,
      image: vertImg,
    };
  });

  return { sampledViews, sharedHeight, estWidthX, estDepthZ };
}

/**
 * Computes distance (in pixels) from each solid pixel to the nearest silhouette boundary.
 */
function computeInnerDistanceMap(img: SampledImage): Float32Array {
  const { width, height, pixels } = img;
  const dist = new Float32Array(width * height);
  const INF = 1e6;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      if (!pixels[idx]) {
        dist[idx] = 0;
      } else if (x === 0 || y === 0 || x === width - 1 || y === height - 1) {
        dist[idx] = 1;
      } else {
        dist[idx] = INF;
      }
    }
  }

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      let d = dist[idx];
      if (d === 0) continue;
      if (x > 0) d = Math.min(d, dist[idx - 1] + 1);
      if (y > 0) d = Math.min(d, dist[idx - width] + 1);
      if (x > 0 && y > 0) d = Math.min(d, dist[idx - width - 1] + 1.414);
      if (x < width - 1 && y > 0) d = Math.min(d, dist[idx - width + 1] + 1.414);
      dist[idx] = d;
    }
  }

  for (let y = height - 1; y >= 0; y--) {
    for (let x = width - 1; x >= 0; x--) {
      const idx = y * width + x;
      let d = dist[idx];
      if (d === 0) continue;
      if (x < width - 1) d = Math.min(d, dist[idx + 1] + 1);
      if (y < height - 1) d = Math.min(d, dist[idx + width] + 1);
      if (x < width - 1 && y < height - 1) d = Math.min(d, dist[idx + width + 1] + 1.414);
      if (x > 0 && y < height - 1) d = Math.min(d, dist[idx + width - 1] + 1.414);
      dist[idx] = d;
    }
  }

  return dist;
}

/**
 * Computes internal RGB Sobel gradient magnitude to subtly crease limb/clothing seams in 3D.
 */
function computeSeamMap(img: SampledImage): Float32Array {
  const { width, height, pixels } = img;
  const seam = new Float32Array(width * height);

  const sampleOr = (x: number, y: number, fallback: PixelCell): PixelCell => {
    if (x < 0 || y < 0 || x >= width || y >= height) return fallback;
    return pixels[y * width + x] ?? fallback;
  };

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      const c = pixels[idx];
      if (!c) continue;

      const tl = sampleOr(x - 1, y - 1, c);
      const t = sampleOr(x, y - 1, c);
      const tr = sampleOr(x + 1, y - 1, c);
      const l = sampleOr(x - 1, y, c);
      const r = sampleOr(x + 1, y, c);
      const bl = sampleOr(x - 1, y + 1, c);
      const b = sampleOr(x, y + 1, c);
      const br = sampleOr(x + 1, y + 1, c);

      const gxR = tr.r + 2 * r.r + br.r - (tl.r + 2 * l.r + bl.r);
      const gxG = tr.g + 2 * r.g + br.g - (tl.g + 2 * l.g + bl.g);
      const gxB = tr.b + 2 * r.b + br.b - (tl.b + 2 * l.b + bl.b);

      const gyR = bl.r + 2 * b.r + br.r - (tl.r + 2 * t.r + tr.r);
      const gyG = bl.g + 2 * b.g + br.g - (tl.g + 2 * t.g + tr.g);
      const gyB = bl.b + 2 * b.b + br.b - (tl.b + 2 * t.b + tr.b);

      const mag = Math.hypot(
        (Math.abs(gxR) + Math.abs(gxG) + Math.abs(gxB)) / 3,
        (Math.abs(gyR) + Math.abs(gyG) + Math.abs(gyB)) / 3
      );
      seam[idx] = clamp(mag / 240, 0, 1);
    }
  }

  return seam;
}

/**
 * Local luminance relief (-1..+1 relative to 5x5 foreground neighborhood).
 */
function computeLocalReliefMap(img: SampledImage): Float32Array {
  const { width, height, pixels } = img;
  const lum = new Float32Array(width * height);
  const relief = new Float32Array(width * height);

  for (let i = 0; i < width * height; i++) {
    const c = pixels[i];
    if (c) lum[i] = 0.299 * c.r + 0.587 * c.g + 0.114 * c.b;
  }

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      if (!pixels[idx]) continue;

      let sum = 0;
      let cnt = 0;
      for (let dy = -2; dy <= 2; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= height) continue;
        for (let dx = -2; dx <= 2; dx++) {
          const nx = x + dx;
          if (nx < 0 || nx >= width) continue;
          const nIdx = ny * width + nx;
          if (pixels[nIdx]) {
            sum += lum[nIdx];
            cnt++;
          }
        }
      }

      if (cnt > 0) {
        relief[idx] = clamp((lum[idx] - sum / cnt) / 64, -1, 1);
      }
    }
  }

  return relief;
}

function shadeColor(cell: RGB, factor: number): RGB {
  return {
    r: clamp(Math.round(cell.r * factor), 0, 255),
    g: clamp(Math.round(cell.g * factor), 0, 255),
    b: clamp(Math.round(cell.b * factor), 0, 255),
  };
}

function inferSegmentBackColor(
  pixels: (PixelCell | null)[],
  width: number,
  y: number,
  xStart: number,
  xEnd: number,
  detectedBg: RGB | null
): RGB {
  const segLen = xEnd - xStart + 1;
  const inset = segLen >= 8 ? 2 : segLen >= 4 ? 1 : 0;
  const innerStart = xStart + inset;
  const innerEnd = Math.max(innerStart, xEnd - inset);
  const innerLen = innerEnd - innerStart + 1;
  const edgeSpan = Math.max(1, Math.min(4, Math.floor(innerLen * 0.28)));

  const rawCandidates: PixelCell[] = [];
  for (let i = 0; i < edgeSpan; i++) {
    const left = pixels[y * width + (innerStart + i)];
    const right = pixels[y * width + (innerEnd - i)];
    if (left) rawCandidates.push(left);
    if (right) rawCandidates.push(right);
  }

  if (rawCandidates.length === 0) {
    const mid = pixels[y * width + Math.floor((xStart + xEnd) / 2)];
    return mid ?? { r: 120, g: 120, b: 120 };
  }

  let candidates = rawCandidates;
  if (detectedBg) {
    const bgHS = rgbToHueSat(detectedBg.r, detectedBg.g, detectedBg.b);
    const isSat = bgHS.s > 0.35;
    const filtered = rawCandidates.filter((c) => {
      if (colorDistSq(c, detectedBg) < 60 * 60 * 3) return false;
      if (isSat) {
        const hs = rgbToHueSat(c.r, c.g, c.b);
        if (hueDistance(hs.h, bgHS.h) <= 34 && hs.s > 0.26) return false;
      }
      return true;
    });
    if (filtered.length > 0) candidates = filtered;
  }

  let best = candidates[0];
  let bestScore = Infinity;
  for (let i = 0; i < candidates.length; i++) {
    let score = 0;
    for (let j = 0; j < candidates.length; j++) {
      score += colorDistSq(candidates[i], candidates[j]);
    }
    if (score < bestScore) {
      bestScore = score;
      best = candidates[i];
    }
  }
  return best;
}

export class DenseVoxelVolume {
  readonly data: Uint32Array;
  readonly gridX: number;
  readonly gridY: number;
  readonly gridZ: number;
  readonly ox: number;
  readonly oy: number;
  readonly oz: number;
  readonly strideY: number;

  constructor(minX: number, maxX: number, minY: number, maxY: number, minZ: number, maxZ: number) {
    this.ox = minX;
    this.oy = minY;
    this.oz = minZ;
    this.gridX = Math.max(1, maxX - minX + 1);
    this.gridY = Math.max(1, maxY - minY + 1);
    this.gridZ = Math.max(1, maxZ - minZ + 1);
    this.strideY = this.gridX * this.gridZ;
    this.data = new Uint32Array(this.gridX * this.gridY * this.gridZ);
  }

  set(x: number, y: number, z: number, r: number, g: number, b: number): void {
    const gx = x - this.ox;
    const gy = y - this.oy;
    const gz = z - this.oz;
    if (gx < 0 || gx >= this.gridX || gy < 0 || gy >= this.gridY || gz < 0 || gz >= this.gridZ) {
      return;
    }
    const idx = gy * this.strideY + gz * this.gridX + gx;
    if (this.data[idx] === 0) {
      this.data[idx] = 0x01000000 | ((r & 255) << 16) | ((g & 255) << 8) | (b & 255);
    }
  }

  extractSurfaceModel(): VoxelModel {
    const { data, gridX, gridY, gridZ, ox, oy, oz, strideY } = this;
    let minGx = gridX;
    let maxGx = -1;
    let minGy = gridY;
    let maxGy = -1;
    let minGz = gridZ;
    let maxGz = -1;
    let totalVoxelCount = 0;

    const rawSurface: Voxel[] = [];

    for (let gy = 0; gy < gridY; gy++) {
      const yOff = gy * strideY;
      for (let gz = 0; gz < gridZ; gz++) {
        const zOff = yOff + gz * gridX;
        for (let gx = 0; gx < gridX; gx++) {
          const idx = zOff + gx;
          const packed = data[idx];
          if (packed === 0) continue;

          totalVoxelCount++;
          if (gx < minGx) minGx = gx;
          if (gx > maxGx) maxGx = gx;
          if (gy < minGy) minGy = gy;
          if (gy > maxGy) maxGy = gy;
          if (gz < minGz) minGz = gz;
          if (gz > maxGz) maxGz = gz;

          // Bits match VOXEL_FACES order: 0=+X, 1=-X, 2=+Y, 3=-Y, 4=+Z, 5=-Z
          let faceMask = 0;
          if (gx === gridX - 1 || data[idx + 1] === 0) faceMask |= 1;
          if (gx === 0 || data[idx - 1] === 0) faceMask |= 2;
          if (gy === gridY - 1 || data[idx + strideY] === 0) faceMask |= 4;
          if (gy === 0 || data[idx - strideY] === 0) faceMask |= 8;
          if (gz === gridZ - 1 || data[idx + gridX] === 0) faceMask |= 16;
          if (gz === 0 || data[idx - gridX] === 0) faceMask |= 32;

          if (faceMask !== 0) {
            rawSurface.push({
              x: gx + ox,
              y: gy + oy,
              z: gz + oz,
              r: (packed >>> 16) & 255,
              g: (packed >>> 8) & 255,
              b: packed & 255,
              faceMask,
            });
          }
        }
      }
    }

    if (totalVoxelCount === 0 || rawSurface.length === 0) {
      return {
        voxels: [],
        totalVoxelCount: 0,
        sizeX: 0,
        sizeY: 0,
        sizeZ: 0,
        minX: 0,
        minY: 0,
        minZ: 0,
      };
    }

    const minX = minGx + ox;
    const maxX = maxGx + ox;
    const minY = minGy + oy;
    const maxY = maxGy + oy;
    const minZ = minGz + oz;
    const maxZ = maxGz + oz;

    const shiftX = Math.round((minX + maxX) / 2);
    const shiftZ = Math.round((minZ + maxZ) / 2);

    for (let i = 0; i < rawSurface.length; i++) {
      rawSurface[i].x -= shiftX;
      rawSurface[i].y -= minY;
      rawSurface[i].z -= shiftZ;
    }

    return {
      voxels: rawSurface,
      totalVoxelCount,
      sizeX: maxX - minX + 1,
      sizeY: maxY - minY + 1,
      sizeZ: maxZ - minZ + 1,
      minX: minX - shiftX,
      minY: 0,
      minZ: minZ - shiftZ,
    };
  }
}

function emptyVoxelModel(): VoxelModel {
  return {
    voxels: [],
    totalVoxelCount: 0,
    sizeX: 0,
    sizeY: 0,
    sizeZ: 0,
    minX: 0,
    minY: 0,
    minZ: 0,
  };
}

/**
 * Generates a high-resolution 3D VoxelModel from a single primary view (and optional back view).
 */
export function buildVoxelsFromReference(
  front: SampledImage,
  back: SampledImage | null,
  options: VoxelBuildOptions
): VoxelModel {
  const { width, height, pixels, detectedBg } = front;
  if (width === 0 || height === 0) return emptyVoxelModel();

  const maxDepth = clamp(Math.round(options.depth), 1, 32);
  const effectiveMode: VoxelMode = options.mode === 'multi-view' ? 'volumetric' : options.mode;

  if (effectiveMode === 'volumetric') {
    const distMap = computeInnerDistanceMap(front);
    const seamMap = computeSeamMap(front);
    const reliefMap = computeLocalReliefMap(front);
    const vFactor = clamp(options.volumeFactor, 0.3, 1.4);
    const capRatio = options.shapeStyle === 'chibi-voxel' ? 0.21 : 0.27;
    const pExp = options.shapeStyle === 'chibi-voxel' ? 2.8 : 2.0;
    const maxRelief = Math.max(1, Math.round(Math.max(width, height) * 0.035));
    const zHalfBound = Math.ceil(height * capRatio * vFactor) + maxRelief + 4;

    const vol = new DenseVoxelVolume(0, width - 1, 0, height - 1, -zHalfBound, zHalfBound);

    const rawHalfZ = new Float32Array(width * height);
    const segWidthGrid = new Uint16Array(width * height);
    const backR = new Uint8Array(width * height);
    const backG = new Uint8Array(width * height);
    const backB = new Uint8Array(width * height);

    for (let y = 0; y < height; y++) {
      let x = 0;
      while (x < width) {
        if (!pixels[y * width + x]) {
          x++;
          continue;
        }
        const xStart = x;
        while (x < width && pixels[y * width + x]) x++;
        const xEnd = x - 1;

        const segWidth = xEnd - xStart + 1;
        const centerX = (xStart + xEnd) / 2;
        const radiusX = Math.max(0.75, segWidth / 2);
        const cappedR = Math.min(radiusX, height * capRatio);
        const backRgb = inferSegmentBackColor(pixels, width, y, xStart, xEnd, detectedBg);

        for (let sx = xStart; sx <= xEnd; sx++) {
          const idx = y * width + sx;
          const normX = clamp((sx - centerX) / (radiusX + 0.35), -0.98, 0.98);
          const profile = Math.pow(Math.max(0.04, 1 - Math.pow(Math.abs(normX), pExp)), 1 / pExp) * cappedR;
          const normVert = clamp(distMap[idx] / Math.max(1, cappedR), 0, 1);
          const verticalCap = Math.sqrt(Math.max(0.05, normVert)) * cappedR * 1.12;
          rawHalfZ[idx] = Math.max(
            0.8,
            Math.min(profile, verticalCap) * vFactor * (1 - 0.22 * seamMap[idx])
          );
          segWidthGrid[idx] = segWidth;
          backR[idx] = backRgb.r;
          backG[idx] = backRgb.g;
          backB[idx] = backRgb.b;
        }
      }
    }

    const smoothHalfZ = new Float32Array(rawHalfZ);
    for (let y = 1; y < height - 1; y++) {
      for (let x = 0; x < width; x++) {
        const idx = y * width + x;
        if (!pixels[idx]) continue;
        const up = pixels[idx - width] ? rawHalfZ[idx - width] : 0;
        const dn = pixels[idx + width] ? rawHalfZ[idx + width] : 0;
        smoothHalfZ[idx] = rawHalfZ[idx] * 0.5 + (up + dn) * 0.25;
      }
    }

    const smoothBackR = new Uint8Array(backR);
    const smoothBackG = new Uint8Array(backG);
    const smoothBackB = new Uint8Array(backB);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = y * width + x;
        if (!pixels[idx]) continue;
        const baseW = segWidthGrid[idx];
        let sr = 0;
        let sg = 0;
        let sb = 0;
        let cnt = 0;
        for (let dy = -2; dy <= 2; dy++) {
          const ny = y + dy;
          if (ny < 0 || ny >= height) continue;
          const nIdx = ny * width + x;
          if (!pixels[nIdx]) continue;
          const nw = segWidthGrid[nIdx];
          const ratio = nw / Math.max(1, baseW);
          if (ratio >= 0.7 && ratio <= 1.4) {
            sr += backR[nIdx];
            sg += backG[nIdx];
            sb += backB[nIdx];
            cnt++;
          }
        }
        if (cnt > 0) {
          smoothBackR[idx] = Math.round(sr / cnt);
          smoothBackG[idx] = Math.round(sg / cnt);
          smoothBackB[idx] = Math.round(sb / cnt);
        }
      }
    }

    const rStrength = clamp(options.reliefStrength, 0, 1);

    for (let y = 0; y < height; y++) {
      const vy = height - 1 - y;
      for (let x = 0; x < width; x++) {
        const idx = y * width + x;
        const frontCell = pixels[idx];
        if (!frontCell) continue;

        const reliefDelta = reliefMap[idx] * rStrength * maxRelief;
        const frontZ = Math.max(1, Math.round(smoothHalfZ[idx] + reliefDelta));
        const backZ = Math.max(1, Math.round(smoothHalfZ[idx]));
        const rearCutoff = -Math.max(0, Math.floor(backZ * 0.2));

        let backSample: PixelCell | null = null;
        if (back && back.width > 0 && back.height > 0) {
          const bx = clamp(
            Math.round(((width - 1 - x) / Math.max(1, width - 1)) * (back.width - 1)),
            0,
            back.width - 1
          );
          const by = clamp(
            Math.round((y / Math.max(1, height - 1)) * (back.height - 1)),
            0,
            back.height - 1
          );
          backSample = back.pixels[by * back.width + bx];
        }

        for (let z = -backZ; z <= frontZ; z++) {
          let baseRgb: RGB = frontCell;
          if (back && z < 0 && backSample) {
            baseRgb = backSample;
          } else if (options.cleanBack && z < rearCutoff) {
            baseRgb = { r: smoothBackR[idx], g: smoothBackG[idx], b: smoothBackB[idx] };
          }

          const depthRatio = z >= 0 ? z / frontZ : Math.abs(z) / backZ;
          const shade = 1 - (1 - depthRatio) * options.sideShade * 0.7;
          const c = shadeColor(baseRgb, shade);
          vol.set(x, vy, z, c.r, c.g, c.b);
        }
      }
    }

    return vol.extractSurfaceModel();
  }

  if (effectiveMode === 'lathe') {
    let minSolidX = width;
    let maxSolidX = -1;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if (pixels[y * width + x]) {
          if (x < minSolidX) minSolidX = x;
          if (x > maxSolidX) maxSolidX = x;
        }
      }
    }
    const centerX = maxSolidX >= minSolidX ? (minSolidX + maxSolidX) / 2 : width / 2;
    const centerXi = Math.round(centerX);
    const maxPossibleR = Math.max(1, Math.ceil(width / 2)) + 1;
    const vol = new DenseVoxelVolume(
      centerXi - maxPossibleR,
      centerXi + maxPossibleR,
      0,
      height - 1,
      -maxPossibleR,
      maxPossibleR
    );

    for (let y = 0; y < height; y++) {
      const vy = height - 1 - y;
      let maxRadius = 0;
      const radiusColor = new Map<number, PixelCell>();

      for (let x = 0; x < width; x++) {
        const cell = pixels[y * width + x];
        if (!cell) continue;
        const r = Math.round(Math.abs(x - centerX));
        if (r > maxRadius) maxRadius = r;
        if (x >= centerX || !radiusColor.has(r)) {
          radiusColor.set(r, cell);
        }
      }

      if (maxRadius === 0 && !radiusColor.has(0)) continue;

      const rLimit = Math.min(maxRadius, Math.max(1, Math.ceil(width / 2)));
      for (let dz = -rLimit; dz <= rLimit; dz++) {
        for (let dx = -rLimit; dx <= rLimit; dx++) {
          const dist = Math.hypot(dx, dz);
          if (dist <= rLimit + 0.35) {
            const sampleR = Math.min(rLimit, Math.round(dist));
            let cell = radiusColor.get(sampleR);
            if (!cell) {
              for (let step = 1; step <= rLimit && !cell; step++) {
                cell = radiusColor.get(sampleR - step) ?? radiusColor.get(sampleR + step);
              }
            }
            if (cell) {
              vol.set(centerXi + dx, vy, dz, cell.r, cell.g, cell.b);
            }
          }
        }
      }
    }
    return vol.extractSurfaceModel();
  }

  const zBound = maxDepth + 2;
  const vol = new DenseVoxelVolume(0, width - 1, 0, height - 1, -zBound, zBound);

  if (effectiveMode === 'inflate') {
    const distMap = computeInnerDistanceMap(front);
    let maxDist = 1;
    for (let i = 0; i < distMap.length; i++) {
      if (distMap[i] > maxDist) maxDist = distMap[i];
    }

    const halfMax = Math.max(1, maxDepth / 2);

    for (let y = 0; y < height; y++) {
      const vy = height - 1 - y;
      for (let x = 0; x < width; x++) {
        const idx = y * width + x;
        const cell = pixels[idx];
        if (!cell) continue;

        const norm = clamp(distMap[idx] / maxDist, 0, 1);
        const profile = Math.sqrt(Math.max(0.02, 1 - (1 - norm) * (1 - norm)));
        const localHalf = Math.max(0, Math.round(profile * halfMax));

        for (let z = -localHalf; z <= localHalf; z++) {
          const isOuter = Math.abs(z) === localHalf;
          const shade = isOuter ? 1 : 1 - options.sideShade * 0.65;
          const c = shadeColor(cell, shade);
          vol.set(x, vy, z, c.r, c.g, c.b);
        }
      }
    }
  } else if (effectiveMode === 'relief') {
    for (let y = 0; y < height; y++) {
      const vy = height - 1 - y;
      for (let x = 0; x < width; x++) {
        const cell = pixels[y * width + x];
        if (!cell) continue;
        const lum = (0.299 * cell.r + 0.587 * cell.g + 0.114 * cell.b) / 255;
        const layers = Math.max(1, Math.round(1 + lum * (maxDepth - 1)));

        if (options.mirrorBack) {
          const half = Math.max(0, Math.floor(layers / 2));
          for (let z = -half; z <= half; z++) {
            const shade = Math.abs(z) === half ? 1 : 1 - options.sideShade * 0.5;
            const c = shadeColor(cell, shade);
            vol.set(x, vy, z, c.r, c.g, c.b);
          }
        } else {
          for (let z = 0; z < layers; z++) {
            const shade = z === layers - 1 ? 1 : 1 - options.sideShade * (1 - z / layers);
            const c = shadeColor(cell, shade);
            vol.set(x, vy, z, c.r, c.g, c.b);
          }
        }
      }
    }
  } else {
    const zStart = -Math.floor((maxDepth - 1) / 2);
    const zEnd = zStart + maxDepth - 1;
    for (let y = 0; y < height; y++) {
      const vy = height - 1 - y;
      for (let x = 0; x < width; x++) {
        const cell = pixels[y * width + x];
        if (!cell) continue;
        for (let z = zStart; z <= zEnd; z++) {
          const isCap = z === zStart || z === zEnd;
          const shade = isCap ? 1 : 1 - options.sideShade;
          const c = shadeColor(cell, shade);
          vol.set(x, vy, z, c.r, c.g, c.b);
        }
      }
    }
  }

  return vol.extractSurfaceModel();
}

function buildDilatedMask(img: SampledImage, radius: number): Uint8Array {
  const { width, height, pixels } = img;
  const mask = new Uint8Array(width * height);
  const r = clamp(Math.round(radius), 0, 2);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!pixels[y * width + x]) continue;
      if (r === 0) {
        mask[y * width + x] = 1;
      } else {
        const y0 = Math.max(0, y - r);
        const y1 = Math.min(height - 1, y + r);
        const x0 = Math.max(0, x - r);
        const x1 = Math.min(width - 1, x + r);
        for (let ny = y0; ny <= y1; ny++) {
          const rowOff = ny * width;
          for (let nx = x0; nx <= x1; nx++) {
            mask[rowOff + nx] = 1;
          }
        }
      }
    }
  }
  return mask;
}

/**
 * 2D signed distance field (Chamfer): positive inside solid pixels, negative outside, clamped to [-16, 16].
 */
function computeSignedDistanceField2D(img: SampledImage): Float32Array {
  const { width, height, pixels } = img;
  const total = width * height;
  const inner = new Float32Array(total);
  const outer = new Float32Array(total);
  const INF = 1e6;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      if (pixels[idx]) {
        inner[idx] = x === 0 || y === 0 || x === width - 1 || y === height - 1 ? 1 : INF;
        outer[idx] = 0;
      } else {
        inner[idx] = 0;
        outer[idx] = INF;
      }
    }
  }

  const runChamfer = (arr: Float32Array) => {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = y * width + x;
        let d = arr[idx];
        if (d === 0) continue;
        if (x > 0) d = Math.min(d, arr[idx - 1] + 1);
        if (y > 0) d = Math.min(d, arr[idx - width] + 1);
        if (x > 0 && y > 0) d = Math.min(d, arr[idx - width - 1] + 1.414);
        if (x < width - 1 && y > 0) d = Math.min(d, arr[idx - width + 1] + 1.414);
        arr[idx] = d;
      }
    }
    for (let y = height - 1; y >= 0; y--) {
      for (let x = width - 1; x >= 0; x--) {
        const idx = y * width + x;
        let d = arr[idx];
        if (d === 0) continue;
        if (x < width - 1) d = Math.min(d, arr[idx + 1] + 1);
        if (y < height - 1) d = Math.min(d, arr[idx + width] + 1);
        if (x < width - 1 && y < height - 1) d = Math.min(d, arr[idx + width + 1] + 1.414);
        if (x > 0 && y < height - 1) d = Math.min(d, arr[idx + width - 1] + 1.414);
        arr[idx] = d;
      }
    }
  };

  runChamfer(inner);
  runChamfer(outer);

  const sdf = new Float32Array(total);
  for (let i = 0; i < total; i++) {
    sdf[i] = pixels[i] ? Math.min(16, inner[i]) : -Math.min(16, outer[i]);
  }
  return sdf;
}

/**
 * True Multi-Angle 3D Voxel Reconstruction:
 * 1) Space Carving (Soft SDF for forgiving AI/photo turnarounds, or Strict binary Visual Hull).
 * 2) Single-pass surface extraction with exact 6-bit faceMask and 3x3x3 outward surface normals.
 * 3) Orthographic Z-buffer visibility & normal-dot-camera coloring from the best photo angle.
 */
export function buildVoxelsFromMultiView(
  sampledViews: SampledMultiView[],
  dims: { sharedHeight: number; estWidthX: number; estDepthZ: number },
  options: VoxelBuildOptions
): VoxelModel {
  if (sampledViews.length === 0) return emptyVoxelModel();

  const hasDepthConstraint = sampledViews.some((v) => {
    const yaw = getViewYaw(v.angle);
    if (yaw === null) return true; // top or bottom
    return Math.abs(Math.sin(yaw)) >= 0.35;
  });

  if (sampledViews.length === 1 || !hasDepthConstraint) {
    const frontView = sampledViews.find((v) => v.angle === 'front') ?? sampledViews[0];
    const backView = sampledViews.find((v) => v.angle === 'back' && v !== frontView) ?? null;
    return buildVoxelsFromReference(frontView.image, backView?.image ?? null, {
      ...options,
      mode: options.mode === 'multi-view' ? 'volumetric' : options.mode,
    });
  }

  const sizeX = Math.max(4, Math.round(dims.estWidthX));
  const sizeY = Math.max(4, Math.round(dims.sharedHeight));
  const sizeZ = Math.max(4, Math.round(dims.estDepthZ));
  const minVX = -Math.floor((sizeX - 1) / 2);
  const minVZ = -Math.floor((sizeZ - 1) / 2);
  const strideY = sizeX * sizeZ;

  // Put front view first for fastest early silhouette rejection
  const ordered = [...sampledViews].sort((a, b) => {
    if (a.angle === 'front') return -1;
    if (b.angle === 'front') return 1;
    return 0;
  });

  const useSoftSdf = options.carvingMode === 'soft-sdf';

  const preparedViews = ordered.map((v) => {
    const basis = getViewCameraBasis(v.angle);
    const centerU =
      (options.alignBySpine && v.image.pivotX !== undefined ? v.image.pivotX : (v.image.width - 1) / 2) -
      (v.offsetX ?? 0);
    return {
      angle: v.angle,
      image: v.image,
      w: v.image.width,
      h: v.image.height,
      centerU,
      halfH: (v.image.height - 1) / 2,
      offX: v.offsetX ?? 0,
      offY: v.offsetY ?? 0,
      basis,
      silMask: useSoftSdf ? null : buildDilatedMask(v.image, options.hullTolerance),
      sdf2D: useSoftSdf ? computeSignedDistanceField2D(v.image) : null,
    };
  });

  const viewCount = preparedViews.length;
  const requiredVotes = viewCount >= 4 && options.softConsensus ? viewCount - 1 : viewCount;
  const maxMisses = viewCount - requiredVotes;
  const softMargin = 0.6 + clamp(options.hullTolerance, 0, 3) * 1.1;

  const occ = new Uint8Array(sizeX * sizeY * sizeZ);

  // 1) Space Carving Pass
  for (let gy = 0; gy < sizeY; gy++) {
    const vy = gy;
    const pyHoriz = sizeY - 1 - vy;
    const yOff = gy * strideY;

    for (let gz = 0; gz < sizeZ; gz++) {
      const vz = gz + minVZ;
      const zOff = yOff + gz * sizeX;

      for (let gx = 0; gx < sizeX; gx++) {
        const vx = gx + minVX;
        let solid = true;

        if (useSoftSdf) {
          let min1 = Infinity;
          let min2 = Infinity;
          let sum = 0;

          for (let k = 0; k < viewCount; k++) {
            const pv = preparedViews[k];
            let px = 0;
            let py = 0;
            if (pv.basis.kind === 'horizontal') {
              const u = vx * pv.basis.uAxis[0] + vz * pv.basis.uAxis[2];
              px = Math.round(u + pv.centerU);
              py = pyHoriz - pv.offY;
            } else if (pv.basis.kind === 'top') {
              px = Math.round(vx + pv.centerU);
              py = Math.round(vz + pv.halfH - pv.offY);
            } else {
              px = Math.round(vx + pv.centerU);
              py = Math.round(-vz + pv.halfH - pv.offY);
            }

            let d: number;
            if (px >= 0 && px < pv.w && py >= 0 && py < pv.h) {
              d = pv.sdf2D![py * pv.w + px];
            } else {
              const outX = px < 0 ? -px : px >= pv.w ? px - pv.w + 1 : 0;
              const outY = py < 0 ? -py : py >= pv.h ? py - pv.h + 1 : 0;
              d = -Math.min(16, Math.max(outX, outY, 1));
            }

            sum += d;
            if (d < min1) {
              min2 = min1;
              min1 = d;
            } else if (d < min2) {
              min2 = d;
            }
          }

          const avgD = sum / viewCount;
          if (viewCount >= 4 && options.softConsensus) {
            solid =
              min2 >= -softMargin * 0.65 &&
              avgD >= -0.25 &&
              min1 >= -(softMargin * 3.5 + 3.0);
          } else {
            solid = min1 >= -softMargin && avgD >= 0;
          }
        } else {
          let misses = 0;
          for (let k = 0; k < viewCount; k++) {
            const pv = preparedViews[k];
            let px = 0;
            let py = 0;

            if (pv.basis.kind === 'horizontal') {
              const u = vx * pv.basis.uAxis[0] + vz * pv.basis.uAxis[2];
              px = Math.round(u + pv.centerU);
              py = pyHoriz - pv.offY;
            } else if (pv.basis.kind === 'top') {
              px = Math.round(vx + pv.centerU);
              py = Math.round(vz + pv.halfH - pv.offY);
            } else {
              px = Math.round(vx + pv.centerU);
              py = Math.round(-vz + pv.halfH - pv.offY);
            }

            const hit =
              px >= 0 && px < pv.w && py >= 0 && py < pv.h && pv.silMask![py * pv.w + px] === 1;

            if (!hit) {
              misses++;
              if (misses > maxMisses) {
                solid = false;
                break;
              }
            }
          }
        }

        if (solid) {
          occ[zOff + gx] = 1;
        }
      }
    }
  }

  // Optional corner beveling when no diagonal views exist
  const hasDiagonalView = preparedViews.some((pv) => {
    const yaw = getViewYaw(pv.angle);
    if (yaw === null) return false;
    const absCos = Math.abs(Math.cos(yaw));
    const absSin = Math.abs(Math.sin(yaw));
    return absCos < 0.7 && absSin < 0.7;
  });

  const rounding = clamp(options.hullRounding, 0, 1);
  if (rounding > 0.01 && !hasDiagonalView) {
    const threshold = 2.0 - rounding;
    const xCenterArr = new Float32Array(sizeX * sizeZ);
    const xHalfArr = new Float32Array(sizeX * sizeZ);
    const zCenterArr = new Float32Array(sizeX * sizeZ);
    const zHalfArr = new Float32Array(sizeX * sizeZ);
    const toClear: number[] = [];

    for (let gy = 0; gy < sizeY; gy++) {
      const yOff = gy * strideY;
      xHalfArr.fill(0);
      zHalfArr.fill(0);

      // Compute connected X-runs per Z row
      for (let gz = 0; gz < sizeZ; gz++) {
        const rowOff = gz * sizeX;
        let gx = 0;
        while (gx < sizeX) {
          if (occ[yOff + rowOff + gx] === 0) {
            gx++;
            continue;
          }
          const x0 = gx;
          while (gx < sizeX && occ[yOff + rowOff + gx] === 1) gx++;
          const x1 = gx - 1;
          const cx = (x0 + x1) / 2;
          const half = Math.max(0.5, (x1 - x0 + 1) / 2);
          for (let rx = x0; rx <= x1; rx++) {
            xCenterArr[rowOff + rx] = cx;
            xHalfArr[rowOff + rx] = half;
          }
        }
      }

      // Compute connected Z-runs per X column
      for (let gx = 0; gx < sizeX; gx++) {
        let gz = 0;
        while (gz < sizeZ) {
          if (occ[yOff + gz * sizeX + gx] === 0) {
            gz++;
            continue;
          }
          const z0 = gz;
          while (gz < sizeZ && occ[yOff + gz * sizeX + gx] === 1) gz++;
          const z1 = gz - 1;
          const cz = (z0 + z1) / 2;
          const half = Math.max(0.5, (z1 - z0 + 1) / 2);
          for (let rz = z0; rz <= z1; rz++) {
            zCenterArr[rz * sizeX + gx] = cz;
            zHalfArr[rz * sizeX + gx] = half;
          }
        }
      }

      for (let gz = 0; gz < sizeZ; gz++) {
        const rowOff = gz * sizeX;
        for (let gx = 0; gx < sizeX; gx++) {
          const idx = yOff + rowOff + gx;
          if (occ[idx] === 0) continue;
          const xh = xHalfArr[rowOff + gx];
          const zh = zHalfArr[rowOff + gx];
          // Preserve very thin details (swords, handles, antennas)
          if (xh < 2 || zh < 2) continue;
          const nx = (gx - xCenterArr[rowOff + gx]) / xh;
          const nz = (gz - zCenterArr[rowOff + gx]) / zh;
          if (nx * nx + nz * nz > threshold) {
            toClear.push(idx);
          }
        }
      }
    }

    for (let i = 0; i < toClear.length; i++) {
      occ[toClear[i]] = 0;
    }
  }

  // 2) Surface Extraction + 3x3x3 Outward Normals
  interface SurfaceRec {
    gx: number;
    gy: number;
    gz: number;
    vx: number;
    vy: number;
    vz: number;
    nx: number;
    ny: number;
    nz: number;
    faceMask: number;
  }

  const surface: SurfaceRec[] = [];
  let totalVoxelCount = 0;
  let minGx = sizeX;
  let maxGx = -1;
  let minGy = sizeY;
  let maxGy = -1;
  let minGz = sizeZ;
  let maxGz = -1;

  for (let gy = 0; gy < sizeY; gy++) {
    const yOff = gy * strideY;
    for (let gz = 0; gz < sizeZ; gz++) {
      const zOff = yOff + gz * sizeX;
      for (let gx = 0; gx < sizeX; gx++) {
        const idx = zOff + gx;
        if (occ[idx] === 0) continue;

        totalVoxelCount++;
        if (gx < minGx) minGx = gx;
        if (gx > maxGx) maxGx = gx;
        if (gy < minGy) minGy = gy;
        if (gy > maxGy) maxGy = gy;
        if (gz < minGz) minGz = gz;
        if (gz > maxGz) maxGz = gz;

        let faceMask = 0;
        if (gx === sizeX - 1 || occ[idx + 1] === 0) faceMask |= 1;
        if (gx === 0 || occ[idx - 1] === 0) faceMask |= 2;
        if (gy === sizeY - 1 || occ[idx + strideY] === 0) faceMask |= 4;
        if (gy === 0 || occ[idx - strideY] === 0) faceMask |= 8;
        if (gz === sizeZ - 1 || occ[idx + sizeX] === 0) faceMask |= 16;
        if (gz === 0 || occ[idx - sizeX] === 0) faceMask |= 32;

        if (faceMask === 0) continue;

        // 3x3x3 neighborhood outward normal estimate
        let nx = 0;
        let ny = 0;
        let nz = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const ngy = gy + dy;
          if (ngy < 0 || ngy >= sizeY) continue;
          const nyOff = ngy * strideY;
          for (let dz = -1; dz <= 1; dz++) {
            const ngz = gz + dz;
            if (ngz < 0 || ngz >= sizeZ) continue;
            const nzOff = nyOff + ngz * sizeX;
            for (let dx = -1; dx <= 1; dx++) {
              if (dx === 0 && dy === 0 && dz === 0) continue;
              const ngx = gx + dx;
              if (ngx < 0 || ngx >= sizeX) continue;
              if (occ[nzOff + ngx] === 1) {
                nx -= dx;
                ny -= dy;
                nz -= dz;
              }
            }
          }
        }

        let len = Math.hypot(nx, ny, nz);
        if (len < 1e-4) {
          nx = ((faceMask & 1) ? 1 : 0) - ((faceMask & 2) ? 1 : 0);
          ny = ((faceMask & 4) ? 1 : 0) - ((faceMask & 8) ? 1 : 0);
          nz = ((faceMask & 16) ? 1 : 0) - ((faceMask & 32) ? 1 : 0);
          len = Math.hypot(nx, ny, nz) || 1;
        }

        surface.push({
          gx,
          gy,
          gz,
          vx: gx + minVX,
          vy: gy,
          vz: gz + minVZ,
          nx: nx / len,
          ny: ny / len,
          nz: nz / len,
          faceMask,
        });
      }
    }
  }

  if (totalVoxelCount === 0 || surface.length === 0) return emptyVoxelModel();

  // 3) Orthographic Z-Buffer per View
  const zBuffers = preparedViews.map((pv) => {
    const zb = new Float32Array(pv.w * pv.h);
    zb.fill(-Infinity);
    return zb;
  });

  for (let i = 0; i < surface.length; i++) {
    const s = surface[i];
    const pyHoriz = sizeY - 1 - s.vy;

    for (let k = 0; k < viewCount; k++) {
      const pv = preparedViews[k];
      let px = 0;
      let py = 0;
      if (pv.basis.kind === 'horizontal') {
        px = Math.round(s.vx * pv.basis.uAxis[0] + s.vz * pv.basis.uAxis[2] + pv.centerU);
        py = pyHoriz - pv.offY;
      } else if (pv.basis.kind === 'top') {
        px = Math.round(s.vx + pv.centerU);
        py = Math.round(s.vz + pv.halfH - pv.offY);
      } else {
        px = Math.round(s.vx + pv.centerU);
        py = Math.round(-s.vz + pv.halfH - pv.offY);
      }

      if (px >= 0 && px < pv.w && py >= 0 && py < pv.h) {
        const depth =
          s.vx * pv.basis.camDir[0] + s.vy * pv.basis.camDir[1] + s.vz * pv.basis.camDir[2];
        const zIdx = py * pv.w + px;
        if (depth > zBuffers[k][zIdx]) {
          zBuffers[k][zIdx] = depth;
        }
      }
    }
  }

  // 4) Photo-Consistent Surface Coloring
  const fallbackSearchRadius = Math.max(2, Math.round(options.hullTolerance) + 1);
  const sampleNearestColor = (img: SampledImage, px: number, py: number): PixelCell | null => {
    if (px >= 0 && px < img.width && py >= 0 && py < img.height) {
      const direct = img.pixels[py * img.width + px];
      if (direct) return direct;
    }
    let best: PixelCell | null = null;
    let bestDistSq = Infinity;
    const y0 = Math.max(0, py - fallbackSearchRadius);
    const y1 = Math.min(img.height - 1, py + fallbackSearchRadius);
    const x0 = Math.max(0, px - fallbackSearchRadius);
    const x1 = Math.min(img.width - 1, px + fallbackSearchRadius);

    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const c = img.pixels[y * img.width + x];
        if (!c) continue;
        const dSq = (x - px) * (x - px) + (y - py) * (y - py);
        if (dSq < bestDistSq) {
          bestDistSq = dSq;
          best = c;
        }
      }
    }
    return best;
  };

  const shiftX = Math.round((minGx + maxGx) / 2) + minVX;
  const shiftZ = Math.round((minGz + maxGz) / 2) + minVZ;

  const voxels: Voxel[] = new Array(surface.length);
  for (let i = 0; i < surface.length; i++) {
    const s = surface[i];
    const pyHoriz = sizeY - 1 - s.vy;

    let bestScore = -Infinity;
    let bestColor: RGB | null = null;

    for (let k = 0; k < viewCount; k++) {
      const pv = preparedViews[k];
      let px = 0;
      let py = 0;
      if (pv.basis.kind === 'horizontal') {
        px = Math.round(s.vx * pv.basis.uAxis[0] + s.vz * pv.basis.uAxis[2] + pv.centerU);
        py = pyHoriz - pv.offY;
      } else if (pv.basis.kind === 'top') {
        px = Math.round(s.vx + pv.centerU);
        py = Math.round(s.vz + pv.halfH - pv.offY);
      } else {
        px = Math.round(s.vx + pv.centerU);
        py = Math.round(-s.vz + pv.halfH - pv.offY);
      }

      const color = sampleNearestColor(pv.image, px, py);
      if (!color) continue;

      const dot =
        s.nx * pv.basis.camDir[0] + s.ny * pv.basis.camDir[1] + s.nz * pv.basis.camDir[2];
      const depth =
        s.vx * pv.basis.camDir[0] + s.vy * pv.basis.camDir[1] + s.vz * pv.basis.camDir[2];
      const zFront =
        px >= 0 && px < pv.w && py >= 0 && py < pv.h ? zBuffers[k][py * pv.w + px] : -Infinity;
      const visible = depth >= zFront - 2.2;

      const score =
        visible && dot > 0.08
          ? 20 + dot
          : visible && dot >= -0.15
            ? 10 + dot
            : dot > 0
              ? 2 + dot
              : dot;
      if (score > bestScore) {
        bestScore = score;
        bestColor = color;
      }
    }

    const col = bestColor ?? { r: 160, g: 160, b: 170 };
    voxels[i] = {
      x: s.vx - shiftX,
      y: s.vy - minGy,
      z: s.vz - shiftZ,
      r: col.r,
      g: col.g,
      b: col.b,
      faceMask: s.faceMask,
    };
  }

  return {
    voxels,
    totalVoxelCount,
    sizeX: maxGx - minGx + 1,
    sizeY: maxGy - minGy + 1,
    sizeZ: maxGz - minGz + 1,
    minX: minGx + minVX - shiftX,
    minY: 0,
    minZ: minGz + minVZ - shiftZ,
  };
}

interface FaceDef {
  dir: [number, number, number];
  corners: [number, number, number][];
}

const VOXEL_FACES: FaceDef[] = [
  {
    dir: [1, 0, 0],
    corners: [
      [1, 0, 1],
      [1, 0, 0],
      [1, 1, 0],
      [1, 1, 1],
    ],
  },
  {
    dir: [-1, 0, 0],
    corners: [
      [0, 0, 0],
      [0, 0, 1],
      [0, 1, 1],
      [0, 1, 0],
    ],
  },
  {
    dir: [0, 1, 0],
    corners: [
      [0, 1, 1],
      [1, 1, 1],
      [1, 1, 0],
      [0, 1, 0],
    ],
  },
  {
    dir: [0, -1, 0],
    corners: [
      [0, 0, 0],
      [1, 0, 0],
      [1, 0, 1],
      [0, 0, 1],
    ],
  },
  {
    dir: [0, 0, 1],
    corners: [
      [0, 0, 1],
      [1, 0, 1],
      [1, 1, 1],
      [0, 1, 1],
    ],
  },
  {
    dir: [0, 0, -1],
    corners: [
      [1, 0, 0],
      [0, 0, 0],
      [0, 1, 0],
      [1, 1, 0],
    ],
  },
];

/**
 * Builds an optimized Three.js BufferGeometry using exact precomputed faceMask
 * (zero interior back-faces, zero occupancy array allocation) and Uint32Array indices > 65,535 vertices.
 */
export function buildVoxelGeometry(
  model: VoxelModel,
  voxelScale = 1.0
): { geometry: THREE.BufferGeometry; triangleCount: number } {
  const voxels = model.voxels;
  if (voxels.length === 0) {
    return { geometry: new THREE.BufferGeometry(), triangleCount: 0 };
  }

  const cullHidden = voxelScale >= 0.995;
  const hasFaceMask = cullHidden && voxels[0].faceMask !== undefined;

  // Legacy occupancy fallback if faceMask wasn't precomputed
  let occupied: Uint8Array | null = null;
  const { sizeX, sizeY, sizeZ, minX, minY, minZ } = model;
  const planeXZ = sizeX * sizeZ;
  if (cullHidden && !hasFaceMask && sizeX > 0 && sizeY > 0 && sizeZ > 0) {
    occupied = new Uint8Array(sizeX * sizeY * sizeZ);
    for (let i = 0; i < voxels.length; i++) {
      const v = voxels[i];
      const gx = v.x - minX;
      const gy = v.y - minY;
      const gz = v.z - minZ;
      if (gx >= 0 && gx < sizeX && gy >= 0 && gy < sizeY && gz >= 0 && gz < sizeZ) {
        occupied[gy * planeXZ + gz * sizeX + gx] = 1;
      }
    }
  }

  const isOccupied = (x: number, y: number, z: number): boolean => {
    if (!occupied) return false;
    const gx = x - minX;
    const gy = y - minY;
    const gz = z - minZ;
    if (gx < 0 || gx >= sizeX || gy < 0 || gy >= sizeY || gz < 0 || gz >= sizeZ) return false;
    return occupied[gy * planeXZ + gz * sizeX + gx] === 1;
  };

  let faceCount = 0;
  if (hasFaceMask) {
    for (let i = 0; i < voxels.length; i++) {
      const m = voxels[i].faceMask ?? 63;
      for (let f = 0; f < 6; f++) {
        if ((m & (1 << f)) !== 0) faceCount++;
      }
    }
  } else if (occupied) {
    for (let i = 0; i < voxels.length; i++) {
      const v = voxels[i];
      for (let f = 0; f < 6; f++) {
        const dir = VOXEL_FACES[f].dir;
        if (!isOccupied(v.x + dir[0], v.y + dir[1], v.z + dir[2])) faceCount++;
      }
    }
  } else {
    faceCount = voxels.length * 6;
  }

  const vertexCount = faceCount * 4;
  const positions = new Float32Array(vertexCount * 3);
  const normals = new Float32Array(vertexCount * 3);
  const colors = new Float32Array(vertexCount * 3);
  const useUint32 = vertexCount > 65535;
  const indices = useUint32 ? new Uint32Array(faceCount * 6) : new Uint16Array(faceCount * 6);

  const tmpColor = new THREE.Color();
  const pad = (1 - voxelScale) / 2;
  let vCursor = 0;
  let iCursor = 0;

  for (let i = 0; i < voxels.length; i++) {
    const v = voxels[i];
    const mask = v.faceMask ?? 63;
    tmpColor.setRGB(v.r / 255, v.g / 255, v.b / 255, THREE.SRGBColorSpace);
    const cr = tmpColor.r;
    const cg = tmpColor.g;
    const cb = tmpColor.b;

    for (let f = 0; f < 6; f++) {
      if (hasFaceMask) {
        if ((mask & (1 << f)) === 0) continue;
      } else if (occupied) {
        const dir = VOXEL_FACES[f].dir;
        if (isOccupied(v.x + dir[0], v.y + dir[1], v.z + dir[2])) continue;
      }

      const face = VOXEL_FACES[f];
      const dx = face.dir[0];
      const dy = face.dir[1];
      const dz = face.dir[2];

      const baseVert = vCursor;
      for (let c = 0; c < 4; c++) {
        const corner = face.corners[c];
        const off = vCursor * 3;
        positions[off] = v.x - 0.5 + pad + corner[0] * voxelScale;
        positions[off + 1] = v.y + pad + corner[1] * voxelScale;
        positions[off + 2] = v.z - 0.5 + pad + corner[2] * voxelScale;
        normals[off] = dx;
        normals[off + 1] = dy;
        normals[off + 2] = dz;
        colors[off] = cr;
        colors[off + 1] = cg;
        colors[off + 2] = cb;
        vCursor++;
      }

      indices[iCursor++] = baseVert;
      indices[iCursor++] = baseVert + 1;
      indices[iCursor++] = baseVert + 2;
      indices[iCursor++] = baseVert;
      indices[iCursor++] = baseVert + 2;
      indices[iCursor++] = baseVert + 3;
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
  geometry.computeBoundingSphere();

  return { geometry, triangleCount: faceCount * 2 };
}

export async function exportVoxelGlb(mesh: THREE.Mesh, filename: string): Promise<void> {
  const exporter = new GLTFExporter();
  const glbBuffer = await new Promise<ArrayBuffer>((resolve, reject) => {
    exporter.parse(
      mesh,
      (result) => {
        if (result instanceof ArrayBuffer) resolve(result);
        else reject(new Error('GLTFExporter did not return binary ArrayBuffer'));
      },
      (err) => reject(err),
      { binary: true }
    );
  });
  downloadBlob(new Blob([glbBuffer], { type: 'model/gltf-binary' }), filename);
}

export function exportVoxelObj(geometry: THREE.BufferGeometry, filename: string): void {
  const pos = geometry.getAttribute('position');
  const norm = geometry.getAttribute('normal');
  const col = geometry.getAttribute('color');
  const index = geometry.getIndex();
  if (!pos || !norm || !col || !index) return;

  const lines: string[] = [
    '# Exportado con Atelier GameDev — Pixel 3D Voxelizer',
    `o VoxelModel`,
  ];

  const tmp = new THREE.Color();
  for (let i = 0; i < pos.count; i++) {
    tmp.setRGB(col.getX(i), col.getY(i), col.getZ(i));
    tmp.convertLinearToSRGB();
    lines.push(
      `v ${pos.getX(i).toFixed(4)} ${pos.getY(i).toFixed(4)} ${pos.getZ(i).toFixed(4)} ${tmp.r.toFixed(4)} ${tmp.g.toFixed(4)} ${tmp.b.toFixed(4)}`
    );
  }
  for (let i = 0; i < norm.count; i++) {
    lines.push(`vn ${norm.getX(i).toFixed(3)} ${norm.getY(i).toFixed(3)} ${norm.getZ(i).toFixed(3)}`);
  }
  for (let i = 0; i < index.count; i += 3) {
    const a = index.getX(i) + 1;
    const b = index.getX(i + 1) + 1;
    const c = index.getX(i + 2) + 1;
    lines.push(`f ${a}//${a} ${b}//${b} ${c}//${c}`);
  }

  downloadTextFile(lines.join('\n') + '\n', filename, 'text/plain;charset=utf-8');
}

export function exportVoxelMagicaVox(model: VoxelModel, filename: string): void {
  if (model.voxels.length === 0) return;

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;

  for (const v of model.voxels) {
    if (v.x < minX) minX = v.x;
    if (v.x > maxX) maxX = v.x;
    if (v.y < minY) minY = v.y;
    if (v.y > maxY) maxY = v.y;
    if (v.z < minZ) minZ = v.z;
    if (v.z > maxZ) maxZ = v.z;
  }

  const sizeX = Math.min(256, maxX - minX + 1);
  const sizeY = Math.min(256, maxZ - minZ + 1);
  const sizeZ = Math.min(256, maxY - minY + 1);

  const palette: RGB[] = [];
  const colorToIndex = new Map<string, number>();

  const getColorIdx = (r: number, g: number, b: number): number => {
    const key = `${r},${g},${b}`;
    const existing = colorToIndex.get(key);
    if (existing !== undefined) return existing;
    if (palette.length < 255) {
      palette.push({ r, g, b });
      const idx = palette.length;
      colorToIndex.set(key, idx);
      return idx;
    }
    let bestIdx = 1;
    let bestDist = Infinity;
    for (let i = 0; i < palette.length; i++) {
      const p = palette[i];
      const d = (r - p.r) ** 2 + (g - p.g) ** 2 + (b - p.b) ** 2;
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i + 1;
      }
    }
    return bestIdx;
  };

  const validVoxels = model.voxels.filter(
    (v) => v.x - minX < 256 && v.z - minZ < 256 && v.y - minY < 256
  );

  const sizeChunkBytes = 12 + 12;
  const xyziContentBytes = 4 + validVoxels.length * 4;
  const xyziChunkBytes = 12 + xyziContentBytes;
  const rgbaChunkBytes = 12 + 256 * 4;
  const childrenBytes = sizeChunkBytes + xyziChunkBytes + rgbaChunkBytes;
  const totalBytes = 8 + 12 + childrenBytes;

  const buffer = new ArrayBuffer(totalBytes);
  const view = new DataView(buffer);
  let offset = 0;

  const writeStr = (s: string) => {
    for (let i = 0; i < s.length; i++) {
      view.setUint8(offset++, s.charCodeAt(i));
    }
  };
  const writeU32 = (n: number) => {
    view.setUint32(offset, n, true);
    offset += 4;
  };

  writeStr('VOX ');
  writeU32(150);

  writeStr('MAIN');
  writeU32(0);
  writeU32(childrenBytes);

  writeStr('SIZE');
  writeU32(12);
  writeU32(0);
  writeU32(sizeX);
  writeU32(sizeY);
  writeU32(sizeZ);

  writeStr('XYZI');
  writeU32(xyziContentBytes);
  writeU32(0);
  writeU32(validVoxels.length);
  for (const v of validVoxels) {
    view.setUint8(offset++, v.x - minX);
    view.setUint8(offset++, v.z - minZ);
    view.setUint8(offset++, v.y - minY);
    view.setUint8(offset++, getColorIdx(v.r, v.g, v.b));
  }

  writeStr('RGBA');
  writeU32(1024);
  writeU32(0);
  for (let i = 0; i < 256; i++) {
    const c = palette[i] ?? { r: 0, g: 0, b: 0 };
    view.setUint8(offset++, c.r);
    view.setUint8(offset++, c.g);
    view.setUint8(offset++, c.b);
    view.setUint8(offset++, 255);
  }

  downloadBlob(new Blob([buffer], { type: 'application/octet-stream' }), filename);
}

export type DemoPresetId = 'hero' | 'potion' | 'sword' | 'slime';

export function createDemoReferenceCanvas(preset: DemoPresetId): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = 16;
  canvas.height = 16;
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;

  const maps: Record<DemoPresetId, { grid: string[]; legend: Record<string, string> }> = {
    hero: {
      grid: [
        '.....HHHHHH.....',
        '....HHHHHHHH....',
        '....HHSSSSHH....',
        '....HSESSEHS....',
        '....HSSSSSSH....',
        '.....SSSSSS.....',
        '....CCCCCCCC....',
        '...CCRRRRRRCC...',
        '...CSRRRRRRSC...',
        '...SSRRRRRRSS...',
        '.....RRRRRR.....',
        '.....BBBBBB.....',
        '.....BB..BB.....',
        '.....BB..BB.....',
        '....DDD..DDD....',
        '................',
      ],
      legend: {
        H: '#3b2417',
        S: '#f4c29f',
        E: '#111827',
        C: '#991b1b',
        R: '#dc2626',
        B: '#1e3a8a',
        D: '#1f2937',
      },
    },
    potion: {
      grid: [
        '......CCCC......',
        '......CccC......',
        '.....GGGGGG.....',
        '......GggG......',
        '......GggG......',
        '.....GggggG.....',
        '....GgWWWWgG....',
        '...GgWLLLLLgG...',
        '...GgWLLLLLgG...',
        '..GgWLLMMMLLgG..',
        '..GgLLMDDDMLgG..',
        '..GgLMDDDDMLgG..',
        '...GgMDDDDMgG...',
        '....GgMMMMgG....',
        '.....GGGGGG.....',
        '................',
      ],
      legend: {
        C: '#8b5e3c',
        c: '#c89b6e',
        G: '#475569',
        g: '#cbd5e1',
        W: '#f8fafc',
        L: '#38bdf8',
        M: '#6366f1',
        D: '#312e81',
      },
    },
    sword: {
      grid: [
        '.............WW.',
        '............WWL.',
        '...........WWLB.',
        '..........WWLBB.',
        '.........WWLBB..',
        '........WWLBB...',
        '.......WWLBB....',
        '......WWLBB.....',
        '...GGWWLBB......',
        '....GGLBB.......',
        '....YGGY........',
        '...HYYGG........',
        '..HHY..GG.......',
        '.HH.............',
        '.GG.............',
        '................',
      ],
      legend: {
        W: '#f8fafc',
        L: '#bae6fd',
        B: '#64748b',
        G: '#f59e0b',
        Y: '#fde047',
        H: '#78350f',
      },
    },
    slime: {
      grid: [
        '................',
        '................',
        '.....GGGGGG.....',
        '...GGLLllllGG...',
        '..GLLWWllllllG..',
        '..GLWllllllllG..',
        '.GGllllllllllGG.',
        '.GllEEllllEEllG.',
        '.GllEEllllEEllG.',
        '.GllllmmmmllllG.',
        '.GllllllllllllG.',
        '.GDDllllllllDDG.',
        '..GDDDDDDDDDDG..',
        '...GGGGGGGGGG...',
        '................',
        '................',
      ],
      legend: {
        G: '#064e3b',
        D: '#059669',
        l: '#34d399',
        L: '#6ee7b7',
        W: '#ecfdf5',
        E: '#0f172a',
        m: '#f472b6',
      },
    },
  };

  const { grid, legend } = maps[preset];
  for (let y = 0; y < 16; y++) {
    for (let x = 0; x < 16; x++) {
      const ch = grid[y]?.[x];
      if (ch && legend[ch]) {
        ctx.fillStyle = legend[ch];
        ctx.fillRect(x, y, 1, 1);
      }
    }
  }
  return canvas;
}

/**
 * Generates 4 geometrically consistent 20x20 views of a voxel adventurer:
 * - front (0°): steel visor, red tunic, golden sword edge on left (-X), blue shield edge on right (+X)
 * - right (90°, +X): blue round shield, face on left (+Z), wooden backpack on right (-Z)
 * - back (180°, -Z): wooden backpack with strap, shield on left (+X), sword on right (-X)
 * - left (270°, -X): golden sword pointing forward (+Z), backpack on left (-Z)
 */
export function createDemoMultiViewSet(): { angle: ViewAngle; label: string; canvas: HTMLCanvasElement }[] {
  const legend: Record<string, string> = {
    M: '#94a3b8', // helmet steel
    m: '#64748b', // helmet shade
    E: '#0f172a', // visor dark
    P: '#ef4444', // crest plume
    R: '#dc2626', // red tunic
    r: '#991b1b', // tunic shade
    G: '#fbbf24', // gold trim / sword
    g: '#d97706', // sword shade
    B: '#2563eb', // blue shield
    b: '#1d4ed8', // shield shade
    W: '#92400e', // wood backpack / handle
    w: '#78350f', // wood shade
    S: '#f4c29f', // skin
    L: '#1e3a8a', // pants
    D: '#1f2937', // boots
  };

  const make = (grid: string[]): HTMLCanvasElement => {
    const canvas = document.createElement('canvas');
    canvas.width = 20;
    canvas.height = 20;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      for (let y = 0; y < 20; y++) {
        for (let x = 0; x < 20; x++) {
          const ch = grid[y]?.[x];
          if (ch && legend[ch]) {
            ctx.fillStyle = legend[ch];
            ctx.fillRect(x, y, 1, 1);
          }
        }
      }
    }
    return canvas;
  };

  // Front (0°): u = +X -> sword on left (-X), shield on right (+X)
  const front = [
    '.........PP.........',
    '........PPPP........',
    '.......MMMMMM.......',
    '......MMMMMMMM......',
    '......MEEEEEEM......',
    '......MSSESSEM......',
    '......MMMMMMMM......',
    '...G...mRRRRm...B...',
    '...G..RRRRRRRR..BB..',
    '...G..RGGGGGRR..BB..',
    '...g..SRRRRRRS..BB..',
    '..WWW.SRRRRRRS..BB..',
    '...W..rRRRRRRr..B...',
    '......GGGGGGGG......',
    '......LLL..LLL......',
    '......LLL..LLL......',
    '......LLL..LLL......',
    '......DDD..DDD......',
    '.....DDDD..DDDD.....',
    '....................',
  ];

  // Right (90°, +X): u = -Z -> front (+Z) on left, back (-Z) on right, shield in center
  const right = [
    '.........PP.........',
    '.......PPPPPP.......',
    '......MMMMMMMM......',
    '.....MMMMMMMMMM.....',
    '.....EEMMMMMMMM.....',
    '.....SSMMMMMMMM.....',
    '......MMMMMMMM......',
    '......mRRRRRmmWW....',
    '......RRRRRRWWWW....',
    '......BBBBBBWWWW....',
    '.....BBBBBBBBWWW....',
    '.....BBGGGGGBWWW....',
    '.....BBBBBBBBWWw....',
    '......BBBBBB.WW.....',
    '......LLLLLL........',
    '......LLLLLL........',
    '......LLLLLL........',
    '......DDDDDD........',
    '.....DDDDDDD........',
    '....................',
  ];

  // Back (180°, -Z): u = -X -> shield on left (+X), sword on right (-X), backpack in center
  const back = [
    '.........PP.........',
    '........PPPP........',
    '.......MMMMMM.......',
    '......MMMMMMMM......',
    '......mmmmmmmm......',
    '......MMMMMMMM......',
    '......mMMMMMMm......',
    '...B...WWWWWW...G...',
    '..BB..WWWWWWWW..G...',
    '..BB..WwGGGGwW..G...',
    '..BB..WWWWWWWW..g...',
    '..BB..WWWWWWWW.WWW..',
    '...B..wWWWWWWw..W...',
    '......GGGGGGGG......',
    '......LLL..LLL......',
    '......LLL..LLL......',
    '......LLL..LLL......',
    '......DDD..DDD......',
    '.....DDDD..DDDD.....',
    '....................',
  ];

  // Left (270°, -X): u = +Z -> back (-Z) on left, front (+Z) on right, sword pointing forward
  const left = [
    '.........PP.........',
    '.......PPPPPP.......',
    '......MMMMMMMM......',
    '.....MMMMMMMMMM.....',
    '.....MMMMMMMMEE.....',
    '.....MMMMMMMMSS.....',
    '......MMMMMMMM......',
    '....WWmmRRRRRm..GG..',
    '....WWWWRRRRRR..GG..',
    '....WWWWRRRRRR.GGG..',
    '....WWWRRRRRRRGGG...',
    '....WWWRRRWWGGGG....',
    '....wWWrrRWWWWg.....',
    '.....WW.GGGGGG......',
    '........LLLLLL......',
    '........LLLLLL......',
    '........LLLLLL......',
    '........DDDDDD......',
    '.......DDDDDDD......',
    '....................',
  ];

  return [
    { angle: 'front', label: 'Demo Frente (0°)', canvas: make(front) },
    { angle: 'right', label: 'Demo Derecha (90°)', canvas: make(right) },
    { angle: 'back', label: 'Demo Atrás (180°)', canvas: make(back) },
    { angle: 'left', label: 'Demo Izquierda (270°)', canvas: make(left) },
  ];
}
