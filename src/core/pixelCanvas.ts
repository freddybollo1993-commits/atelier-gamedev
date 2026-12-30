import { blendHexColors, clamp, hexToRgb, rgbToHex, shiftColorHiBit } from './color';
import { extractSharedHiBitPalette, stylizeSampledImageHiBit, type DitherMode } from './hibit';
import type { PixelCell, SampledImage } from './voxelizer';

export type BrushShape = 'circle' | 'square';
export type DitherPattern = 'checker50' | 'bayer2' | 'bayer4';
export type StrokeTool = 'pencil' | 'eraser' | 'dither' | 'shade' | 'aa';

export interface PixelLayer {
  id: string;
  name: string;
  visible: boolean;
  opacity: number; // 0..1
  data: Uint32Array;
}

export interface PixelFrame {
  id: string;
  name: string;
  layers: PixelLayer[];
}

export interface StrokePixelParams {
  tool: StrokeTool;
  activeColorHex: string;
  activeColorPacked: number;
  ditherPattern?: DitherPattern;
  ditherDensity?: number;
  shadeDirection?: 'shadow' | 'highlight';
  shadeStrength?: number;
  visitedMask?: Uint8Array;
  colorCache?: Map<number, number>;
}

const IS_LITTLE_ENDIAN =
  new Uint8Array(new Uint32Array([0x11223344]).buffer)[0] === 0x44;

const BAYER_2X2_INT = [
  [0, 2],
  [3, 1],
];

const BAYER_4X4_INT = [
  [0, 8, 2, 10],
  [12, 4, 14, 6],
  [3, 11, 1, 9],
  [15, 7, 13, 5],
];

let uidCounter = 1;
export function createPixelUid(prefix = 'id'): string {
  uidCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${uidCounter.toString(36)}`;
}

/**
 * Packs RGBA (0..255) into a Uint32 matching native ImageData byte order.
 * Returns 0 when alpha === 0 so empty/transparent checks are fast integer comparisons.
 */
export function packRgba(r: number, g: number, b: number, a = 255): number {
  const ai = clamp(Math.round(a), 0, 255);
  if (ai === 0) return 0;
  const ri = clamp(Math.round(r), 0, 255);
  const gi = clamp(Math.round(g), 0, 255);
  const bi = clamp(Math.round(b), 0, 255);
  if (IS_LITTLE_ENDIAN) {
    return ((ai << 24) | (bi << 16) | (gi << 8) | ri) >>> 0;
  }
  return ((ri << 24) | (gi << 16) | (bi << 8) | ai) >>> 0;
}

export function unpackRgba(packed: number): { r: number; g: number; b: number; a: number } {
  if (packed === 0) return { r: 0, g: 0, b: 0, a: 0 };
  if (IS_LITTLE_ENDIAN) {
    return {
      r: packed & 0xff,
      g: (packed >>> 8) & 0xff,
      b: (packed >>> 16) & 0xff,
      a: (packed >>> 24) & 0xff,
    };
  }
  return {
    r: (packed >>> 24) & 0xff,
    g: (packed >>> 16) & 0xff,
    b: (packed >>> 8) & 0xff,
    a: packed & 0xff,
  };
}

export function hexToPacked(hex: string, alpha = 255): number {
  const { r, g, b } = hexToRgb(hex);
  return packRgba(r, g, b, alpha);
}

export function packedToHex(packed: number): string | null {
  const { r, g, b, a } = unpackRgba(packed);
  if (a === 0) return null;
  return rgbToHex({ r, g, b });
}

export function createEmptyBuffer(width: number, height: number): Uint32Array {
  return new Uint32Array(Math.max(1, width) * Math.max(1, height));
}

export function cloneLayer(layer: PixelLayer): PixelLayer {
  return {
    ...layer,
    data: new Uint32Array(layer.data),
  };
}

export function cloneFrames(frames: PixelFrame[]): PixelFrame[] {
  return frames.map((frame) => ({
    ...frame,
    layers: frame.layers.map(cloneLayer),
  }));
}

export function createEmptyLayer(width: number, height: number, name = 'Capa 1'): PixelLayer {
  return {
    id: createPixelUid('layer'),
    name,
    visible: true,
    opacity: 1,
    data: createEmptyBuffer(width, height),
  };
}

export function createStarterBuffer(width: number, height: number): Uint32Array {
  const buf = createEmptyBuffer(width, height);
  if (width !== 16 || height !== 16) return buf;

  const map = [
    '................',
    '.......##.......',
    '......#CC#......',
    '.....#CWWC#.....',
    '....#CWBBWC#....',
    '....#CBBBB#.....',
    '...#CBBMMBBC#...',
    '...#CBMMMMBC#...',
    '...#CBMMMMBC#...',
    '....#CBBBB#.....',
    '....#CDDDDC#....',
    '.....#CDDC#.....',
    '......#DD#......',
    '.......##.......',
    '................',
    '................',
  ];

  const legend: Record<string, number> = {
    '#': hexToPacked('#131024'),
    W: hexToPacked('#f7d2ab'),
    C: hexToPacked('#35a9c9'),
    B: hexToPacked('#1d5b8a'),
    M: hexToPacked('#5a5f82'),
    D: hexToPacked('#2b2847'),
  };

  for (let y = 0; y < 16; y++) {
    for (let x = 0; x < 16; x++) {
      const ch = map[y]?.[x];
      if (ch && legend[ch]) {
        buf[y * 16 + x] = legend[ch];
      }
    }
  }
  return buf;
}

export function stampBrush(
  width: number,
  height: number,
  cx: number,
  cy: number,
  brushSize: number,
  brushShape: BrushShape,
  visit: (x: number, y: number) => void
): void {
  const size = clamp(Math.round(brushSize), 1, 16);
  if (size <= 1) {
    if (cx >= 0 && cy >= 0 && cx < width && cy < height) {
      visit(cx, cy);
    }
    return;
  }

  const startOffset = -Math.floor((size - 1) / 2);
  const endOffset = startOffset + size - 1;
  const center = (startOffset + endOffset) / 2;
  const radius = size / 2;
  const radiusSq = radius * radius + 0.05;

  for (let dy = startOffset; dy <= endOffset; dy++) {
    const py = cy + dy;
    if (py < 0 || py >= height) continue;
    for (let dx = startOffset; dx <= endOffset; dx++) {
      const px = cx + dx;
      if (px < 0 || px >= width) continue;
      if (brushShape === 'circle') {
        const rx = dx - center;
        const ry = dy - center;
        if (rx * rx + ry * ry > radiusSq) continue;
      }
      visit(px, py);
    }
  }
}

export function drawBresenhamLine(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  visit: (x: number, y: number) => void
): void {
  let ix0 = Math.round(x0);
  let iy0 = Math.round(y0);
  const ix1 = Math.round(x1);
  const iy1 = Math.round(y1);

  const dx = Math.abs(ix1 - ix0);
  const dy = Math.abs(iy1 - iy0);
  const sx = ix0 < ix1 ? 1 : -1;
  const sy = iy0 < iy1 ? 1 : -1;
  let err = dx - dy;

  for (;;) {
    visit(ix0, iy0);
    if (ix0 === ix1 && iy0 === iy1) break;
    const e2 = err * 2;
    if (e2 > -dy) {
      err -= dy;
      ix0 += sx;
    }
    if (e2 < dx) {
      err += dx;
      iy0 += sy;
    }
  }
}

export function snapLineEndpoint(
  x0: number,
  y0: number,
  x1: number,
  y1: number
): [number, number] {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const dist = Math.hypot(dx, dy);
  if (dist < 0.5) return [x0, y0];
  const angle = Math.atan2(dy, dx);
  const snapped = Math.round(angle / (Math.PI / 4)) * (Math.PI / 4);
  const nx = Math.cos(snapped);
  const ny = Math.sin(snapped);
  // Keep pixel-perfect integer step alignment for 0, 45, 90 degrees
  if (Math.abs(nx) < 0.2) return [x0, y1];
  if (Math.abs(ny) < 0.2) return [x1, y0];
  const step = Math.round(Math.max(Math.abs(dx), Math.abs(dy)));
  return [x0 + Math.sign(nx) * step, y0 + Math.sign(ny) * step];
}

export function constrainBoxSquare(
  x0: number,
  y0: number,
  x1: number,
  y1: number
): [number, number] {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const side = Math.max(Math.abs(dx), Math.abs(dy));
  return [x0 + (dx < 0 ? -side : side), y0 + (dy < 0 ? -side : side)];
}

export function drawRectPoints(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  filled: boolean,
  visit: (x: number, y: number) => void
): void {
  const minX = Math.min(x0, x1);
  const maxX = Math.max(x0, x1);
  const minY = Math.min(y0, y1);
  const maxY = Math.max(y0, y1);

  if (filled || maxX - minX <= 1 || maxY - minY <= 1) {
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        visit(x, y);
      }
    }
    return;
  }

  for (let x = minX; x <= maxX; x++) {
    visit(x, minY);
    visit(x, maxY);
  }
  for (let y = minY + 1; y < maxY; y++) {
    visit(minX, y);
    visit(maxX, y);
  }
}

export function drawEllipsePoints(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  filled: boolean,
  visit: (x: number, y: number) => void
): void {
  const minX = Math.min(x0, x1);
  const maxX = Math.max(x0, x1);
  const minY = Math.min(y0, y1);
  const maxY = Math.max(y0, y1);

  const bw = maxX - minX + 1;
  const bh = maxY - minY + 1;

  if (bw === 1 || bh === 1) {
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        visit(x, y);
      }
    }
    return;
  }

  const cx = (bw - 1) / 2;
  const cy = (bh - 1) / 2;
  const rx = cx + 0.35;
  const ry = cy + 0.35;
  const invRx2 = 1 / (rx * rx);
  const invRy2 = 1 / (ry * ry);

  const mask = new Uint8Array(bw * bh);
  for (let dy = 0; dy < bh; dy++) {
    const ny = dy - cy;
    const nyTerm = ny * ny * invRy2;
    const rowOff = dy * bw;
    for (let dx = 0; dx < bw; dx++) {
      const nx = dx - cx;
      if (nx * nx * invRx2 + nyTerm <= 1) {
        mask[rowOff + dx] = 1;
      }
    }
  }

  if (filled) {
    for (let dy = 0; dy < bh; dy++) {
      const rowOff = dy * bw;
      for (let dx = 0; dx < bw; dx++) {
        if (mask[rowOff + dx]) {
          visit(minX + dx, minY + dy);
        }
      }
    }
    return;
  }

  for (let dy = 0; dy < bh; dy++) {
    const rowOff = dy * bw;
    for (let dx = 0; dx < bw; dx++) {
      if (!mask[rowOff + dx]) continue;
      const isEdge =
        dx === 0 ||
        dx === bw - 1 ||
        dy === 0 ||
        dy === bh - 1 ||
        !mask[rowOff + dx - 1] ||
        !mask[rowOff + dx + 1] ||
        !mask[rowOff - bw + dx] ||
        !mask[rowOff + bw + dx];
      if (isEdge) {
        visit(minX + dx, minY + dy);
      }
    }
  }
}

export function shouldDitherPixel(
  x: number,
  y: number,
  pattern: DitherPattern,
  density = 0.5
): boolean {
  const xm = ((x % 4) + 4) % 4;
  const ym = ((y % 4) + 4) % 4;
  if (pattern === 'checker50') {
    if (density <= 0.3) return (xm & 1) === 0 && (ym & 1) === 0;
    if (density >= 0.7) return ((xm + ym) & 1) === 0 || (xm & 1) === 0;
    return ((xm + ym) & 1) === 0;
  }
  if (pattern === 'bayer2') {
    return (BAYER_2X2_INT[ym & 1][xm & 1] + 0.5) / 4 < density;
  }
  return (BAYER_4X4_INT[ym][xm] + 0.5) / 16 < density;
}

export function floodFillBuffer(
  buf: Uint32Array,
  width: number,
  height: number,
  startX: number,
  startY: number,
  fillColor: number
): boolean {
  if (startX < 0 || startY < 0 || startX >= width || startY >= height) return false;
  const total = width * height;
  const startIdx = startY * width + startX;
  const targetColor = buf[startIdx];
  if (targetColor === fillColor) return false;

  const stack = new Int32Array(total);
  const visited = new Uint8Array(total);
  let sp = 0;
  stack[sp++] = startIdx;
  visited[startIdx] = 1;

  while (sp > 0) {
    const idx = stack[--sp];
    buf[idx] = fillColor;
    const x = idx % width;
    const y = (idx - x) / width;

    if (x > 0) {
      const ni = idx - 1;
      if (!visited[ni] && buf[ni] === targetColor) {
        visited[ni] = 1;
        stack[sp++] = ni;
      }
    }
    if (x < width - 1) {
      const ni = idx + 1;
      if (!visited[ni] && buf[ni] === targetColor) {
        visited[ni] = 1;
        stack[sp++] = ni;
      }
    }
    if (y > 0) {
      const ni = idx - width;
      if (!visited[ni] && buf[ni] === targetColor) {
        visited[ni] = 1;
        stack[sp++] = ni;
      }
    }
    if (y < height - 1) {
      const ni = idx + width;
      if (!visited[ni] && buf[ni] === targetColor) {
        visited[ni] = 1;
        stack[sp++] = ni;
      }
    }
  }
  return true;
}

export function applyStrokePixel(
  buf: Uint32Array,
  width: number,
  height: number,
  x: number,
  y: number,
  params: StrokePixelParams
): boolean {
  if (x < 0 || y < 0 || x >= width || y >= height) return false;
  const idx = y * width + x;

  if (params.tool === 'pencil') {
    if (buf[idx] === params.activeColorPacked) return false;
    buf[idx] = params.activeColorPacked;
    return true;
  }

  if (params.tool === 'eraser') {
    if (buf[idx] === 0) return false;
    buf[idx] = 0;
    return true;
  }

  if (params.tool === 'dither') {
    const pattern = params.ditherPattern ?? 'bayer2';
    const density = params.ditherDensity ?? 0.5;
    if (!shouldDitherPixel(x, y, pattern, density)) return false;
    if (buf[idx] === params.activeColorPacked) return false;
    buf[idx] = params.activeColorPacked;
    return true;
  }

  if (params.visitedMask && params.visitedMask[idx]) {
    return false;
  }

  if (params.tool === 'shade') {
    const existing = buf[idx];
    if (existing === 0) return false;
    let nextPacked: number;
    const cached = params.colorCache?.get(existing);
    if (cached !== undefined) {
      nextPacked = cached;
    } else {
      const hex = packedToHex(existing);
      if (!hex) return false;
      const shiftedHex = shiftColorHiBit(
        hex,
        params.shadeDirection ?? 'shadow',
        params.shadeStrength ?? 0.25
      );
      nextPacked = hexToPacked(shiftedHex);
      params.colorCache?.set(existing, nextPacked);
    }
    if (params.visitedMask) params.visitedMask[idx] = 1;
    if (nextPacked === existing) return false;
    buf[idx] = nextPacked;
    return true;
  }

  // Manual anti-aliasing (AA)
  let blendSource = buf[idx];
  if (blendSource === 0) {
    if (x > 0 && buf[idx - 1] !== 0) blendSource = buf[idx - 1];
    else if (x < width - 1 && buf[idx + 1] !== 0) blendSource = buf[idx + 1];
    else if (y > 0 && buf[idx - width] !== 0) blendSource = buf[idx - width];
    else if (y < height - 1 && buf[idx + width] !== 0) blendSource = buf[idx + width];
  }
  if (blendSource === 0) return false;

  let mixedPacked: number;
  const cached = params.colorCache?.get(blendSource);
  if (cached !== undefined) {
    mixedPacked = cached;
  } else {
    const hex = packedToHex(blendSource);
    if (!hex) return false;
    mixedPacked = hexToPacked(blendHexColors(hex, params.activeColorHex, 0.5));
    params.colorCache?.set(blendSource, mixedPacked);
  }
  if (params.visitedMask) params.visitedMask[idx] = 1;
  if (buf[idx] === mixedPacked) return false;
  buf[idx] = mixedPacked;
  return true;
}

/**
 * Composites visible layers bottom-to-top using Porter-Duff source-over alpha blending.
 */
export function compositeLayers(
  layers: PixelLayer[],
  width: number,
  height: number,
  target?: Uint32Array
): Uint32Array {
  const total = width * height;
  const out = target && target.length === total ? target : new Uint32Array(total);
  out.fill(0);

  const visibleLayers = layers.filter((l) => l.visible && l.opacity > 0.001);
  if (visibleLayers.length === 0) return out;

  // Fast path for single opaque layer
  if (visibleLayers.length === 1 && visibleLayers[0].opacity >= 0.999) {
    if (visibleLayers[0].data.length === total) {
      out.set(visibleLayers[0].data);
    }
    return out;
  }

  for (let li = 0; li < visibleLayers.length; li++) {
    const layer = visibleLayers[li];
    const src = layer.data;
    if (src.length !== total) continue;
    const layerAlpha = clamp(layer.opacity, 0, 1);

    for (let i = 0; i < total; i++) {
      const sp = src[i];
      if (sp === 0) continue;

      if (layerAlpha >= 0.999) {
        const sA = (sp >>> 24) & 0xff;
        if (sA === 255) {
          out[i] = sp;
          continue;
        }
      }

      const s = unpackRgba(sp);
      const sa = (s.a / 255) * layerAlpha;
      if (sa <= 0.001) continue;

      const dp = out[i];
      if (dp === 0) {
        out[i] = packRgba(s.r, s.g, s.b, Math.round(sa * 255));
        continue;
      }

      const d = unpackRgba(dp);
      const da = d.a / 255;
      const outA = sa + da * (1 - sa);
      if (outA <= 0.001) {
        out[i] = 0;
        continue;
      }
      const invOutA = 1 / outA;
      const r = (s.r * sa + d.r * da * (1 - sa)) * invOutA;
      const g = (s.g * sa + d.g * da * (1 - sa)) * invOutA;
      const b = (s.b * sa + d.b * da * (1 - sa)) * invOutA;
      out[i] = packRgba(r, g, b, Math.round(outA * 255));
    }
  }

  return out;
}

export function blitPackedToCanvas(
  canvas: HTMLCanvasElement,
  packed: Uint32Array,
  width: number,
  height: number
): void {
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const view = new Uint8ClampedArray(
    packed.buffer as ArrayBuffer,
    packed.byteOffset,
    packed.byteLength
  );
  const imgData = new ImageData(view, width, height);
  ctx.putImageData(imgData, 0, 0);
}

export function resizePixelBuffer(
  src: Uint32Array,
  oldW: number,
  oldH: number,
  newW: number,
  newH: number,
  preserve: boolean
): Uint32Array {
  const dst = createEmptyBuffer(newW, newH);
  if (!preserve) return dst;

  const offsetX = Math.floor((newW - oldW) / 2);
  const offsetY = Math.floor((newH - oldH) / 2);

  for (let sy = 0; sy < oldH; sy++) {
    const dy = sy + offsetY;
    if (dy < 0 || dy >= newH) continue;
    const sRow = sy * oldW;
    const dRow = dy * newW;
    for (let sx = 0; sx < oldW; sx++) {
      const dx = sx + offsetX;
      if (dx < 0 || dx >= newW) continue;
      dst[dRow + dx] = src[sRow + sx];
    }
  }
  return dst;
}

export function flipPixelBufferH(src: Uint32Array, width: number, height: number): Uint32Array {
  const out = createEmptyBuffer(width, height);
  for (let y = 0; y < height; y++) {
    const rowOff = y * width;
    for (let x = 0; x < width; x++) {
      out[rowOff + (width - 1 - x)] = src[rowOff + x];
    }
  }
  return out;
}

export function flipPixelBufferV(src: Uint32Array, width: number, height: number): Uint32Array {
  const out = createEmptyBuffer(width, height);
  for (let y = 0; y < height; y++) {
    const srcOff = y * width;
    const dstOff = (height - 1 - y) * width;
    for (let x = 0; x < width; x++) {
      out[dstOff + x] = src[srcOff + x];
    }
  }
  return out;
}

export function shiftPixelBuffer(
  src: Uint32Array,
  width: number,
  height: number,
  dx: number,
  dy: number,
  wrap = false
): Uint32Array {
  const out = createEmptyBuffer(width, height);
  for (let y = 0; y < height; y++) {
    let ny = y + dy;
    if (wrap) ny = ((ny % height) + height) % height;
    if (ny < 0 || ny >= height) continue;
    const srcOff = y * width;
    const dstOff = ny * width;
    for (let x = 0; x < width; x++) {
      let nx = x + dx;
      if (wrap) nx = ((nx % width) + width) % width;
      if (nx < 0 || nx >= width) continue;
      out[dstOff + nx] = src[srcOff + x];
    }
  }
  return out;
}

/**
 * Generates a crisp 1px outer contour around opaque pixels using either
 * selective cool-shadow hue shifting (Hi-Bit style) or a solid color.
 */
export function applyAutoOutline(
  src: Uint32Array,
  width: number,
  height: number,
  mode: 'hue-shadow' | 'solid' = 'hue-shadow',
  solidHex = '#131024'
): Uint32Array {
  const out = new Uint32Array(src);
  const solidPacked = hexToPacked(solidHex);
  const colorCache = new Map<string, number>();

  for (let y = 0; y < height; y++) {
    const rowOff = y * width;
    for (let x = 0; x < width; x++) {
      const idx = rowOff + x;
      if (src[idx] !== 0) continue;

      let rSum = 0;
      let gSum = 0;
      let bSum = 0;
      let count = 0;

      if (x > 0 && src[idx - 1] !== 0) {
        const c = unpackRgba(src[idx - 1]);
        rSum += c.r;
        gSum += c.g;
        bSum += c.b;
        count++;
      }
      if (x < width - 1 && src[idx + 1] !== 0) {
        const c = unpackRgba(src[idx + 1]);
        rSum += c.r;
        gSum += c.g;
        bSum += c.b;
        count++;
      }
      if (y > 0 && src[idx - width] !== 0) {
        const c = unpackRgba(src[idx - width]);
        rSum += c.r;
        gSum += c.g;
        bSum += c.b;
        count++;
      }
      if (y < height - 1 && src[idx + width] !== 0) {
        const c = unpackRgba(src[idx + width]);
        rSum += c.r;
        gSum += c.g;
        bSum += c.b;
        count++;
      }

      if (count === 0) continue;

      if (mode === 'solid') {
        out[idx] = solidPacked;
        continue;
      }

      const avgHex = rgbToHex({
        r: Math.round(rSum / count),
        g: Math.round(gSum / count),
        b: Math.round(bSum / count),
      });
      const cached = colorCache.get(avgHex);
      if (cached !== undefined) {
        out[idx] = cached;
      } else {
        const shifted = shiftColorHiBit(avgHex, 'shadow', 0.65);
        const packed = hexToPacked(shifted);
        colorCache.set(avgHex, packed);
        out[idx] = packed;
      }
    }
  }

  return out;
}

function removeBorderConnectedBg(
  pixels: (PixelCell | null)[],
  w: number,
  h: number,
  tolerance: number
): void {
  const borderSamples: { r: number; g: number; b: number }[] = [];
  let transparentBorder = 0;
  let totalBorder = 0;

  const pushSample = (x: number, y: number) => {
    totalBorder++;
    const p = pixels[y * w + x];
    if (!p) {
      transparentBorder++;
      return;
    }
    borderSamples.push(p);
  };

  for (let x = 0; x < w; x++) {
    pushSample(x, 0);
    if (h > 1) pushSample(x, h - 1);
  }
  for (let y = 1; y < h - 1; y++) {
    pushSample(0, y);
    if (w > 1) pushSample(w - 1, y);
  }

  // Respect images that already have transparent borders
  if (totalBorder > 0 && transparentBorder / totalBorder > 0.35) return;
  if (borderSamples.length === 0) return;

  // Quantized mode color on border (5-bit bins)
  const bins = new Map<number, { count: number; r: number; g: number; b: number }>();
  for (let i = 0; i < borderSamples.length; i++) {
    const s = borderSamples[i];
    const key = ((s.r >> 3) << 10) | ((s.g >> 3) << 5) | (s.b >> 3);
    const entry = bins.get(key);
    if (entry) {
      entry.count++;
      entry.r += s.r;
      entry.g += s.g;
      entry.b += s.b;
    } else {
      bins.set(key, { count: 1, r: s.r, g: s.g, b: s.b });
    }
  }

  let best = { count: -1, r: 0, g: 0, b: 0 };
  for (const entry of bins.values()) {
    if (entry.count > best.count) best = entry;
  }
  const bgR = best.r / best.count;
  const bgG = best.g / best.count;
  const bgB = best.b / best.count;
  const tolSq = tolerance * tolerance * 3;

  const isBg = (idx: number): boolean => {
    const p = pixels[idx];
    if (!p) return false;
    const dr = p.r - bgR;
    const dg = p.g - bgG;
    const db = p.b - bgB;
    return dr * dr + dg * dg + db * db <= tolSq;
  };

  const total = w * h;
  const visited = new Uint8Array(total);
  const queue = new Int32Array(total);
  let head = 0;
  let tail = 0;

  const enqueue = (idx: number) => {
    if (visited[idx] || !isBg(idx)) return;
    visited[idx] = 1;
    queue[tail++] = idx;
  };

  for (let x = 0; x < w; x++) {
    enqueue(x);
    if (h > 1) enqueue((h - 1) * w + x);
  }
  for (let y = 1; y < h - 1; y++) {
    enqueue(y * w);
    if (w > 1) enqueue(y * w + (w - 1));
  }

  while (head < tail) {
    const idx = queue[head++];
    pixels[idx] = null;
    const x = idx % w;
    const y = (idx - x) / w;
    if (x > 0) enqueue(idx - 1);
    if (x < w - 1) enqueue(idx + 1);
    if (y > 0) enqueue(idx - w);
    if (y < h - 1) enqueue(idx + w);
  }
}

/**
 * Imports a raster image into a rectangular target buffer (aspect-ratio preserved, zero shearing),
 * with optional border flood-fill background removal and Hi-Bit palette quantization + Bayer dithering.
 */
export function importImageToHiBitBuffer(
  img: HTMLImageElement,
  targetW: number,
  targetH: number,
  options: {
    removeBackground: boolean;
    bgTolerance: number;
    maxColors: number;
    hueShiftStrength: number;
    ditherMode: DitherMode;
    ditherStrength: number;
  }
): { buffer: Uint32Array; paletteHex: string[] } {
  const sc = Math.min(targetW / Math.max(1, img.width), targetH / Math.max(1, img.height));
  const dw = Math.max(1, Math.min(targetW, Math.round(img.width * sc)));
  const dh = Math.max(1, Math.min(targetH, Math.round(img.height * sc)));
  const ox = Math.floor((targetW - dw) / 2);
  const oy = Math.floor((targetH - dh) / 2);

  const off = document.createElement('canvas');
  off.width = dw;
  off.height = dh;
  const ctx = off.getContext('2d', { willReadFrequently: true });
  const buffer = createEmptyBuffer(targetW, targetH);
  if (!ctx) return { buffer, paletteHex: [] };

  ctx.imageSmoothingEnabled = img.width > dw * 2 || img.height > dh * 2;
  ctx.clearRect(0, 0, dw, dh);
  ctx.drawImage(img, 0, 0, dw, dh);

  const raw = ctx.getImageData(0, 0, dw, dh).data;
  const pixels: (PixelCell | null)[] = new Array(dw * dh).fill(null);
  for (let i = 0; i < dw * dh; i++) {
    if (raw[i * 4 + 3] >= 96) {
      pixels[i] = {
        r: raw[i * 4],
        g: raw[i * 4 + 1],
        b: raw[i * 4 + 2],
        a: 255,
      };
    }
  }

  if (options.removeBackground) {
    removeBorderConnectedBg(pixels, dw, dh, clamp(options.bgTolerance, 6, 120));
  }

  const sampled: SampledImage = { width: dw, height: dh, pixels, detectedBg: null };
  const palette = extractSharedHiBitPalette([sampled], options.maxColors, options.hueShiftStrength);
  const stylized = stylizeSampledImageHiBit(sampled, palette, {
    ditherMode: options.ditherMode,
    ditherStrength: options.ditherStrength,
  });

  // Place pixel-by-pixel at (ox + x, oy + y) to avoid rectangular shearing
  for (let y = 0; y < dh; y++) {
    const srcOff = y * dw;
    const dstOff = (oy + y) * targetW + ox;
    for (let x = 0; x < dw; x++) {
      const p = stylized.pixels[srcOff + x];
      if (p) {
        buffer[dstOff + x] = packRgba(p.r, p.g, p.b, 255);
      }
    }
  }

  const paletteHex = palette.map((c) => rgbToHex(c));
  return { buffer, paletteHex };
}
