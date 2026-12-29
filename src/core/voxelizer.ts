import * as THREE from 'three';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import { clamp, hexToRgb, type RGB } from './color';
import { downloadBlob, downloadTextFile } from './export';

export type VoxelMode = 'volumetric' | 'inflate' | 'extrude' | 'relief' | 'lathe' | 'dual-view';
export type VoxelShapeStyle = 'chibi-voxel' | 'organic';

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
}

export interface Voxel {
  x: number;
  y: number;
  z: number;
  r: number;
  g: number;
  b: number;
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

/**
 * Finds the dominant opaque color along the border of the drawn image rectangle.
 */
function detectBorderBackgroundColor(
  workRgb: Uint8Array,
  fgMask: Uint8Array,
  res: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number
): RGB | null {
  const samples: RGB[] = [];
  const pushPx = (x: number, y: number) => {
    const idx = y * res + x;
    if (fgMask[idx] === 1) {
      samples.push({ r: workRgb[idx * 3], g: workRgb[idx * 3 + 1], b: workRgb[idx * 3 + 2] });
    }
  };

  for (let x = x0; x <= x1; x++) {
    pushPx(x, y0);
    pushPx(x, y1);
  }
  for (let y = y0 + 1; y < y1; y++) {
    pushPx(x0, y);
    pushPx(x1, y);
  }

  const perimeterCount = Math.max(1, (x1 - x0 + 1) * 2 + Math.max(0, y1 - y0 - 1) * 2);
  if (samples.length < perimeterCount * 0.35) {
    return null;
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

  let best: { count: number; r: number; g: number; b: number } | null = null;
  for (const entry of buckets.values()) {
    if (!best || entry.count > best.count) best = entry;
  }

  if (!best || best.count < samples.length * 0.25) return null;
  return {
    r: Math.round(best.r / best.count),
    g: Math.round(best.g / best.count),
    b: Math.round(best.b / best.count),
  };
}

/**
 * Two-stage high-resolution sampling pipeline:
 * 1) Renders onto a high-res working canvas, removes solid background, strips 2-pass color fringe,
 *    and despills saturated chroma bleed from edge pixels BEFORE any downsampling happens.
 * 2) Tightly auto-crops to the foreground bounding box so the entire voxel resolution is used by the subject.
 * 3) Area-downsamples strictly over foreground pixels so zero background color ever bleeds into voxels.
 */
export function sampleImageToPixelMatrix(
  source: HTMLImageElement | HTMLCanvasElement,
  resolution: number,
  options: {
    removeBackground: boolean;
    bgTolerance: number;
    customBgColor: RGB | null;
    globalChromaKey: boolean;
    useStudioPalette: boolean;
    studioPalette: string[];
  }
): SampledImage {
  const res = clamp(Math.round(resolution), 12, 128);
  const workRes = Math.min(384, Math.max(256, res * 4));

  const workCanvas = document.createElement('canvas');
  workCanvas.width = workRes;
  workCanvas.height = workRes;
  const ctx = workCanvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    return { width: res, height: res, pixels: new Array(res * res).fill(null), detectedBg: null };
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
  const totalWork = workRes * workRes;
  const workRgb = new Uint8Array(totalWork * 3);
  const fgMask = new Uint8Array(totalWork);

  for (let i = 0; i < totalWork; i++) {
    const a = imgData[i * 4 + 3];
    workRgb[i * 3] = imgData[i * 4];
    workRgb[i * 3 + 1] = imgData[i * 4 + 1];
    workRgb[i * 3 + 2] = imgData[i * 4 + 2];
    fgMask[i] = a >= 96 ? 1 : 0;
  }

  const x0 = workOffX;
  const y0 = workOffY;
  const x1 = Math.min(workRes - 1, workOffX + workW - 1);
  const y1 = Math.min(workRes - 1, workOffY + workH - 1);

  const detectedBg =
    options.customBgColor ?? detectBorderBackgroundColor(workRgb, fgMask, workRes, x0, y0, x1, y1);

  if (options.removeBackground && detectedBg) {
    const tolSq = options.bgTolerance * options.bgTolerance * 3;
    const bgHS = rgbToHueSat(detectedBg.r, detectedBg.g, detectedBg.b);
    const isSaturatedBg = bgHS.s > 0.35;

    const matchesBgIdx = (idx: number): boolean => {
      if (fgMask[idx] === 0) return false;
      const dr = workRgb[idx * 3] - detectedBg.r;
      const dg = workRgb[idx * 3 + 1] - detectedBg.g;
      const db = workRgb[idx * 3 + 2] - detectedBg.b;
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
          const dr = r - detectedBg.r;
          const dg = g - detectedBg.g;
          const db = b - detectedBg.b;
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

  // Tight auto-crop to foreground bounds so the subject fills the entire voxel resolution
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

  const raw: (PixelCell | null)[] = new Array(res * res).fill(null);
  if (maxFx < minFx || maxFy < minFy) {
    return { width: res, height: res, pixels: raw, detectedBg };
  }

  const cropW = maxFx - minFx + 1;
  const cropH = maxFy - minFy + 1;
  const fitScale = res / Math.max(cropW, cropH);
  const drawW = Math.max(1, Math.min(res, Math.round(cropW * fitScale)));
  const drawH = Math.max(1, Math.min(res, Math.round(cropH * fitScale)));
  const dstOffX = Math.floor((res - drawW) / 2);
  const dstOffY = Math.floor((res - drawH) / 2);

  // Pure-foreground area downsampling (background pixels are strictly excluded from RGB averages)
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
        raw[(dstOffY + vy) * res + (dstOffX + vx)] = {
          r: Math.round(sumR / fgCount),
          g: Math.round(sumG / fgCount),
          b: Math.round(sumB / fgCount),
          a: 255,
        };
      }
    }
  }

  // Optional studio palette quantization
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

  return { width: res, height: res, pixels: raw, detectedBg };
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

/**
 * Estimates a clean back-side color for a horizontal segment while stepping inward from edges
 * and rejecting any color close to the detected background color.
 */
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

class DenseVoxelVolume {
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

          const exposed =
            gx === 0 ||
            gx === gridX - 1 ||
            gy === 0 ||
            gy === gridY - 1 ||
            gz === 0 ||
            gz === gridZ - 1 ||
            data[idx - 1] === 0 ||
            data[idx + 1] === 0 ||
            data[idx - gridX] === 0 ||
            data[idx + gridX] === 0 ||
            data[idx - strideY] === 0 ||
            data[idx + strideY] === 0;

          if (exposed) {
            rawSurface.push({
              x: gx + ox,
              y: gy + oy,
              z: gz + oz,
              r: (packed >>> 16) & 255,
              g: (packed >>> 8) & 255,
              b: packed & 255,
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

/**
 * Generates a high-resolution 3D VoxelModel using a flat Uint32Array volume and single-pass surface extraction.
 */
export function buildVoxelsFromReference(
  front: SampledImage,
  side: SampledImage | null,
  back: SampledImage | null,
  options: VoxelBuildOptions
): VoxelModel {
  const { width, height, pixels, detectedBg } = front;
  if (width === 0 || height === 0) {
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

  const maxDepth = clamp(Math.round(options.depth), 1, 32);
  const effectiveMode: VoxelMode = options.mode === 'dual-view' && !side ? 'volumetric' : options.mode;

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

    // Vertical smoothing on depth profile (weighted 0.5 / 0.25 / 0.25)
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

    // Vertical back-color smoothing across matching segment widths (eliminates horizontal back stripes)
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

  if (effectiveMode === 'dual-view' && side) {
    const vol = new DenseVoxelVolume(0, width - 1, 0, height - 1, 0, side.width - 1);
    for (let y = 0; y < height; y++) {
      const vy = height - 1 - y;
      const sy = clamp(Math.round((y / Math.max(1, height - 1)) * (side.height - 1)), 0, side.height - 1);
      for (let x = 0; x < width; x++) {
        const fCell = pixels[y * width + x];
        if (!fCell) continue;
        for (let z = 0; z < side.width; z++) {
          const sCell = side.pixels[sy * side.width + z];
          if (!sCell) continue;
          const distFront = Math.abs(z - side.width / 2) / Math.max(1, side.width / 2);
          const distSide = Math.abs(x - width / 2) / Math.max(1, width / 2);
          const col = distFront >= distSide ? fCell : sCell;
          vol.set(x, vy, z, col.r, col.g, col.b);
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
    // Classic flat extrude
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
 * Builds an optimized Three.js BufferGeometry with O(1) Uint8Array occupancy culling
 * and explicit Uint32Array index buffer support when vertices exceed 65,535.
 */
export function buildVoxelGeometry(
  model: VoxelModel,
  voxelScale = 1.0
): { geometry: THREE.BufferGeometry; triangleCount: number } {
  const voxels = model.voxels;
  if (voxels.length === 0) {
    return { geometry: new THREE.BufferGeometry(), triangleCount: 0 };
  }

  const { sizeX, sizeY, sizeZ, minX, minY, minZ } = model;
  const cullHidden = voxelScale >= 0.995 && sizeX > 0 && sizeY > 0 && sizeZ > 0;
  const planeXZ = sizeX * sizeZ;
  const occupied = cullHidden ? new Uint8Array(sizeX * sizeY * sizeZ) : null;

  if (occupied) {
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

  // Pass 1: count exposed faces so we can allocate exact typed buffers (zero GC churn)
  let faceCount = 0;
  if (occupied) {
    for (let i = 0; i < voxels.length; i++) {
      const v = voxels[i];
      for (let f = 0; f < 6; f++) {
        const dir = VOXEL_FACES[f].dir;
        if (!isOccupied(v.x + dir[0], v.y + dir[1], v.z + dir[2])) {
          faceCount++;
        }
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
    tmpColor.setRGB(v.r / 255, v.g / 255, v.b / 255, THREE.SRGBColorSpace);
    const cr = tmpColor.r;
    const cg = tmpColor.g;
    const cb = tmpColor.b;

    for (let f = 0; f < 6; f++) {
      const face = VOXEL_FACES[f];
      const dx = face.dir[0];
      const dy = face.dir[1];
      const dz = face.dir[2];

      if (occupied && isOccupied(v.x + dx, v.y + dy, v.z + dz)) continue;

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
