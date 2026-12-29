import * as THREE from 'three';
import { clamp, hslToRgb, rgbToHsl, shiftHueToward, type RGB } from './color';
import type { PixelCell, SampledImage, VoxelModel } from './voxelizer';

export type DitherMode = 'none' | 'bayer2' | 'bayer4';

export interface HiBitStyleOptions {
  enabled: boolean;
  maxColors: number;
  hueShiftStrength: number; // 0..1
  ditherMode: DitherMode;
  ditherStrength: number; // 0..0.8
}

export type TurnaroundAngle = 'front' | 'right' | 'back' | 'left';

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

// Exact linear -> sRGB 8-bit LUT for converting WebGLRenderTarget pixels to Canvas PNG sRGB
const LINEAR_TO_SRGB_LUT = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
  const c = i / 255;
  const s = c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
  LINEAR_TO_SRGB_LUT[i] = clamp(Math.round(s * 255), 0, 255);
}

interface HistBin {
  r: number;
  g: number;
  b: number;
  count: number;
}

function splitBox(bins: HistBin[]): [HistBin[], HistBin[]] | null {
  if (bins.length < 2) return null;

  let minR = 255;
  let maxR = 0;
  let minG = 255;
  let maxG = 0;
  let minB = 255;
  let maxB = 0;
  let totalCount = 0;

  for (let i = 0; i < bins.length; i++) {
    const b = bins[i];
    if (b.r < minR) minR = b.r;
    if (b.r > maxR) maxR = b.r;
    if (b.g < minG) minG = b.g;
    if (b.g > maxG) maxG = b.g;
    if (b.b < minB) minB = b.b;
    if (b.b > maxB) maxB = b.b;
    totalCount += b.count;
  }

  const rRange = maxR - minR;
  const gRange = maxG - minG;
  const bRange = maxB - minB;
  const channel: 'r' | 'g' | 'b' =
    gRange >= rRange && gRange >= bRange ? 'g' : rRange >= bRange ? 'r' : 'b';

  const sorted = [...bins].sort((a, b) => a[channel] - b[channel]);
  const half = totalCount / 2;
  let acc = 0;
  let splitIdx = 1;
  for (let i = 0; i < sorted.length - 1; i++) {
    acc += sorted[i].count;
    if (acc >= half) {
      splitIdx = i + 1;
      break;
    }
  }
  return [sorted.slice(0, splitIdx), sorted.slice(splitIdx)];
}

function boxPriority(bins: HistBin[]): number {
  if (bins.length < 2) return 0;
  let minR = 255;
  let maxR = 0;
  let minG = 255;
  let maxG = 0;
  let minB = 255;
  let maxB = 0;
  let count = 0;
  for (let i = 0; i < bins.length; i++) {
    const b = bins[i];
    if (b.r < minR) minR = b.r;
    if (b.r > maxR) maxR = b.r;
    if (b.g < minG) minG = b.g;
    if (b.g > maxG) maxG = b.g;
    if (b.b < minB) minB = b.b;
    if (b.b > maxB) maxB = b.b;
    count += b.count;
  }
  const maxRange = Math.max(maxR - minR, maxG - minG, maxB - minB);
  return maxRange * Math.sqrt(count);
}

/**
 * Extracts ONE unified Hi-Bit palette across 1 or more turnaround views using
 * a fast 5-bit RGB histogram + Median-Cut clustering, with optional cool-shadow / warm-highlight hue shift.
 */
export function extractSharedHiBitPalette(
  images: SampledImage[],
  maxColors = 32,
  hueShiftStrength = 0.35
): RGB[] {
  const targetColors = clamp(Math.round(maxColors), 6, 64);
  const HIST_SIZE = 32768; // 32 * 32 * 32
  const counts = new Uint32Array(HIST_SIZE);
  const sumR = new Float64Array(HIST_SIZE);
  const sumG = new Float64Array(HIST_SIZE);
  const sumB = new Float64Array(HIST_SIZE);

  for (let k = 0; k < images.length; k++) {
    const pixels = images[k].pixels;
    for (let i = 0; i < pixels.length; i++) {
      const p = pixels[i];
      if (!p) continue;
      const key = ((p.r >> 3) << 10) | ((p.g >> 3) << 5) | (p.b >> 3);
      counts[key]++;
      sumR[key] += p.r;
      sumG[key] += p.g;
      sumB[key] += p.b;
    }
  }

  const bins: HistBin[] = [];
  for (let key = 0; key < HIST_SIZE; key++) {
    const cnt = counts[key];
    if (cnt === 0) continue;
    bins.push({
      r: sumR[key] / cnt,
      g: sumG[key] / cnt,
      b: sumB[key] / cnt,
      count: cnt,
    });
  }

  if (bins.length === 0) return [];

  const boxes: HistBin[][] = [bins];
  while (boxes.length < targetColors) {
    let bestIdx = -1;
    let bestScore = 0;
    for (let i = 0; i < boxes.length; i++) {
      const score = boxPriority(boxes[i]);
      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
    if (bestIdx === -1 || bestScore <= 0) break;
    const split = splitBox(boxes[bestIdx]);
    if (!split) break;
    boxes.splice(bestIdx, 1, split[0], split[1]);
  }

  const hStrength = clamp(hueShiftStrength, 0, 1);

  return boxes.map((box) => {
    let rAcc = 0;
    let gAcc = 0;
    let bAcc = 0;
    let tot = 0;
    for (let i = 0; i < box.length; i++) {
      const b = box[i];
      rAcc += b.r * b.count;
      gAcc += b.g * b.count;
      bAcc += b.b * b.count;
      tot += b.count;
    }
    const base: RGB = {
      r: clamp(Math.round(rAcc / Math.max(1, tot)), 0, 255),
      g: clamp(Math.round(gAcc / Math.max(1, tot)), 0, 255),
      b: clamp(Math.round(bAcc / Math.max(1, tot)), 0, 255),
    };

    if (hStrength <= 0.01) return base;

    const hsl = rgbToHsl(base);
    const lum = (0.299 * base.r + 0.587 * base.g + 0.114 * base.b) / 255;

    // Keep neutral light/mid grays clean; allow deep darks & chromatic hues to gain Hi-Bit temperature
    if (hsl.s < 8 && lum >= 0.25) return base;

    if (lum < 0.45) {
      const amt = ((0.45 - lum) / 0.45) * hStrength * 0.45;
      const h = shiftHueToward(hsl.h, 250, amt);
      const s = hsl.s < 45 && lum > 0.12 ? clamp(hsl.s + amt * 22, 0, 96) : hsl.s;
      return hslToRgb({ h, s, l: hsl.l });
    }
    if (lum > 0.55) {
      const amt = ((lum - 0.55) / 0.45) * hStrength * 0.4;
      const h = shiftHueToward(hsl.h, 50, amt);
      return hslToRgb({ h, s: hsl.s, l: hsl.l });
    }
    return base;
  });
}

function nearestPerceptualColor(r: number, g: number, b: number, palette: RGB[]): RGB {
  let best = palette[0];
  let bestDist = Infinity;
  for (let i = 0; i < palette.length; i++) {
    const p = palette[i];
    const dr = r - p.r;
    const dg = g - p.g;
    const db = b - p.b;
    const d = dr * dr * 0.299 + dg * dg * 0.587 + db * db * 0.114;
    if (d < bestDist) {
      bestDist = d;
      best = p;
    }
  }
  return best;
}

/**
 * Quantizes a SampledImage onto a shared Hi-Bit palette with controlled edge-aware Bayer dithering.
 * Silhouette boundaries and high-contrast internal edges (eyes, outlines) skip dithering to stay crisp.
 */
export function stylizeSampledImageHiBit(
  image: SampledImage,
  palette: RGB[],
  options: { ditherMode: DitherMode; ditherStrength: number }
): SampledImage {
  if (palette.length === 0) return image;
  const { width, height, pixels } = image;
  const out: (PixelCell | null)[] = new Array(width * height).fill(null);
  const useDither = options.ditherMode !== 'none' && options.ditherStrength > 0.01;
  const strengthScale = options.ditherStrength * 52;

  for (let y = 0; y < height; y++) {
    const rowOff = y * width;
    for (let x = 0; x < width; x++) {
      const idx = rowOff + x;
      const p = pixels[idx];
      if (!p) continue;

      let r = p.r;
      let g = p.g;
      let b = p.b;

      if (useDither) {
        const isSilhouetteEdge =
          x === 0 ||
          x === width - 1 ||
          y === 0 ||
          y === height - 1 ||
          !pixels[idx - 1] ||
          !pixels[idx + 1] ||
          !pixels[idx - width] ||
          !pixels[idx + width];

        let protectEdge = isSilhouetteEdge;
        if (!protectEdge) {
          const neighbors = [pixels[idx - 1]!, pixels[idx + 1]!, pixels[idx - width]!, pixels[idx + width]!];
          for (let n = 0; n < 4; n++) {
            const nb = neighbors[n];
            const avgDiff = (Math.abs(r - nb.r) + Math.abs(g - nb.g) + Math.abs(b - nb.b)) / 3;
            if (avgDiff > 95) {
              protectEdge = true;
              break;
            }
          }
        }

        if (!protectEdge) {
          const bVal =
            options.ditherMode === 'bayer2' ? BAYER_2X2[y & 1][x & 1] : BAYER_4X4[y & 3][x & 3];
          const bias = bVal * strengthScale;
          r = clamp(r + bias, 0, 255);
          g = clamp(g + bias, 0, 255);
          b = clamp(b + bias, 0, 255);
        }
      }

      const mapped = nearestPerceptualColor(r, g, b, palette);
      out[idx] = { r: mapped.r, g: mapped.g, b: mapped.b, a: 255 };
    }
  }

  return { ...image, pixels: out };
}

/**
 * Renders an exact orthographic 4-angle Hi-Bit turnaround sheet at native pixel resolution
 * using 0x MSAA WebGLRenderTarget and upscales strictly with Nearest-Neighbor integer scaling.
 */
export function renderVoxelTurnaroundCanvases(
  renderer: THREE.WebGLRenderer,
  mesh: THREE.Mesh,
  model: VoxelModel,
  options: {
    nativeSize: number;
    integerScale: number;
    angles?: TurnaroundAngle[];
  }
): {
  views: { angle: TurnaroundAngle; canvas: HTMLCanvasElement }[];
  sheetCanvas: HTMLCanvasElement;
} {
  const nativeSize = clamp(Math.round(options.nativeSize), 64, 512);
  const scale = clamp(Math.round(options.integerScale), 1, 8);
  const angles: TurnaroundAngle[] = options.angles ?? ['front', 'right', 'back', 'left'];

  const renderTarget = new THREE.WebGLRenderTarget(nativeSize, nativeSize, {
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter,
    format: THREE.RGBAFormat,
    type: THREE.UnsignedByteType,
    samples: 0,
  });

  const tempScene = new THREE.Scene();
  const clonedMesh = new THREE.Mesh(mesh.geometry, mesh.material);
  tempScene.add(clonedMesh);

  // Hi-Bit lighting: cool indigo ambient shadows, warm sunlit key, crisp rim
  const hemi = new THREE.HemisphereLight(0xdbeafe, 0x3b3366, 1.15);
  tempScene.add(hemi);

  const keyLight = new THREE.DirectionalLight(0xfff3d6, 1.55);
  keyLight.position.set(28, 42, 34);
  tempScene.add(keyLight);

  const fillLight = new THREE.DirectionalLight(0xfff7ed, 0.45);
  fillLight.position.set(0, -10, 28);
  tempScene.add(fillLight);

  const rimLight = new THREE.DirectionalLight(0x93c5fd, 0.85);
  rimLight.position.set(-34, 24, -30);
  tempScene.add(rimLight);

  const maxDim = Math.max(model.sizeX, model.sizeY, model.sizeZ, 8);
  const span = maxDim * 0.56;
  const dist = maxDim * 2.5 + 16;
  const cy = model.sizeY * 0.5;
  const camera = new THREE.OrthographicCamera(-span, span, span, -span, 0.1, dist * 4);

  const prevTarget = renderer.getRenderTarget();
  const prevClearColor = new THREE.Color();
  renderer.getClearColor(prevClearColor);
  const prevClearAlpha = renderer.getClearAlpha();
  const prevToneMapping = renderer.toneMapping;

  renderer.toneMapping = THREE.NoToneMapping;
  renderer.setClearColor(0x000000, 0);
  renderer.setRenderTarget(renderTarget);

  const pixelBuffer = new Uint8Array(nativeSize * nativeSize * 4);
  const scaledSize = nativeSize * scale;
  const views: { angle: TurnaroundAngle; canvas: HTMLCanvasElement }[] = [];

  for (let i = 0; i < angles.length; i++) {
    const angle = angles[i];
    if (angle === 'front') camera.position.set(0, cy, dist);
    else if (angle === 'right') camera.position.set(dist, cy, 0);
    else if (angle === 'back') camera.position.set(0, cy, -dist);
    else camera.position.set(-dist, cy, 0);
    camera.lookAt(0, cy, 0);
    camera.updateProjectionMatrix();

    renderer.clear();
    renderer.render(tempScene, camera);
    renderer.readRenderTargetPixels(renderTarget, 0, 0, nativeSize, nativeSize, pixelBuffer);

    const nativeCanvas = document.createElement('canvas');
    nativeCanvas.width = nativeSize;
    nativeCanvas.height = nativeSize;
    const nCtx = nativeCanvas.getContext('2d')!;
    const imgData = nCtx.createImageData(nativeSize, nativeSize);

    // Flip vertically (WebGL bottom-up -> Canvas top-down) and encode linear -> sRGB
    for (let dstY = 0; dstY < nativeSize; dstY++) {
      const srcY = nativeSize - 1 - dstY;
      for (let x = 0; x < nativeSize; x++) {
        const si = (srcY * nativeSize + x) * 4;
        const di = (dstY * nativeSize + x) * 4;
        const a = pixelBuffer[si + 3];
        if (a < 16) {
          imgData.data[di] = 0;
          imgData.data[di + 1] = 0;
          imgData.data[di + 2] = 0;
          imgData.data[di + 3] = 0;
        } else {
          imgData.data[di] = LINEAR_TO_SRGB_LUT[pixelBuffer[si]];
          imgData.data[di + 1] = LINEAR_TO_SRGB_LUT[pixelBuffer[si + 1]];
          imgData.data[di + 2] = LINEAR_TO_SRGB_LUT[pixelBuffer[si + 2]];
          imgData.data[di + 3] = 255;
        }
      }
    }
    nCtx.putImageData(imgData, 0, 0);

    const scaledCanvas = document.createElement('canvas');
    scaledCanvas.width = scaledSize;
    scaledCanvas.height = scaledSize;
    const sCtx = scaledCanvas.getContext('2d')!;
    sCtx.imageSmoothingEnabled = false;
    sCtx.drawImage(nativeCanvas, 0, 0, scaledSize, scaledSize);

    views.push({ angle, canvas: scaledCanvas });
  }

  // Restore renderer state & free GPU renderTarget
  renderer.setRenderTarget(prevTarget);
  renderer.setClearColor(prevClearColor, prevClearAlpha);
  renderer.toneMapping = prevToneMapping;
  renderTarget.dispose();

  const sheetCanvas = document.createElement('canvas');
  sheetCanvas.width = scaledSize * views.length;
  sheetCanvas.height = scaledSize;
  const shCtx = sheetCanvas.getContext('2d')!;
  shCtx.imageSmoothingEnabled = false;
  for (let i = 0; i < views.length; i++) {
    shCtx.drawImage(views[i].canvas, i * scaledSize, 0);
  }

  return { views, sheetCanvas };
}
