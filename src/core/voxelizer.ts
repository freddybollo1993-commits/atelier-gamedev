import * as THREE from 'three';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import { clamp, hexToRgb, type RGB } from './color';
import { downloadBlob, downloadTextFile } from './export';

export type VoxelMode = 'inflate' | 'extrude' | 'relief' | 'lathe' | 'dual-view';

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
  voxels: Voxel[];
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
  mode: VoxelMode;
  removeBackground: boolean;
  bgTolerance: number;
  useStudioPalette: boolean;
  studioPalette: string[];
  mirrorBack: boolean;
  sideShade: number; // 0..0.35 subtle depth shading
}

function findNearestPaletteColor(r: number, g: number, b: number, paletteRgb: RGB[]): RGB {
  let best = paletteRgb[0];
  let bestDist = Infinity;
  for (let i = 0; i < paletteRgb.length; i++) {
    const p = paletteRgb[i];
    const dr = r - p.r;
    const dg = g - p.g;
    const db = b - p.b;
    // Perceptual weighting
    const dist = dr * dr * 0.299 + dg * dg * 0.587 + db * db * 0.114;
    if (dist < bestDist) {
      bestDist = dist;
      best = p;
    }
  }
  return best;
}

/**
 * Samples an image or canvas onto a crisp pixel matrix, preserving aspect ratio,
 * optionally removing solid background via edge flood-fill and quantizing to a palette.
 */
export function sampleImageToPixelMatrix(
  source: HTMLImageElement | HTMLCanvasElement,
  resolution: number,
  options: {
    removeBackground: boolean;
    bgTolerance: number;
    useStudioPalette: boolean;
    studioPalette: string[];
  }
): SampledImage {
  const res = clamp(Math.round(resolution), 8, 64);
  const canvas = document.createElement('canvas');
  canvas.width = res;
  canvas.height = res;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    return { width: res, height: res, pixels: new Array(res * res).fill(null) };
  }

  const srcW = source instanceof HTMLImageElement ? source.naturalWidth || source.width : source.width;
  const srcH = source instanceof HTMLImageElement ? source.naturalHeight || source.height : source.height;
  const scale = Math.min(res / Math.max(1, srcW), res / Math.max(1, srcH));
  const drawW = Math.max(1, Math.round(srcW * scale));
  const drawH = Math.max(1, Math.round(srcH * scale));
  const offsetX = Math.floor((res - drawW) / 2);
  const offsetY = Math.floor((res - drawH) / 2);

  // Use smoothing when downscaling high-res photos, crisp when scaling pixel art
  ctx.imageSmoothingEnabled = srcW > res * 2 || srcH > res * 2;
  ctx.clearRect(0, 0, res, res);
  ctx.drawImage(source, offsetX, offsetY, drawW, drawH);

  const imgData = ctx.getImageData(0, 0, res, res).data;
  const raw: (PixelCell | null)[] = new Array(res * res);

  for (let i = 0; i < res * res; i++) {
    const a = imgData[i * 4 + 3];
    if (a < 96) {
      raw[i] = null;
    } else {
      raw[i] = {
        r: imgData[i * 4],
        g: imgData[i * 4 + 1],
        b: imgData[i * 4 + 2],
        a,
      };
    }
  }

  // Edge flood-fill background removal (safe for white eyes/highlights inside the subject!)
  if (options.removeBackground) {
    const corners = [
      raw[0],
      raw[res - 1],
      raw[(res - 1) * res],
      raw[res * res - 1],
    ].filter((c): c is PixelCell => c !== null);

    if (corners.length >= 2) {
      const bgR = Math.round(corners.reduce((acc, c) => acc + c.r, 0) / corners.length);
      const bgG = Math.round(corners.reduce((acc, c) => acc + c.g, 0) / corners.length);
      const bgB = Math.round(corners.reduce((acc, c) => acc + c.b, 0) / corners.length);
      const tolSq = options.bgTolerance * options.bgTolerance * 3;

      const matchesBg = (cell: PixelCell | null): boolean => {
        if (!cell) return false;
        const dr = cell.r - bgR;
        const dg = cell.g - bgG;
        const db = cell.b - bgB;
        return dr * dr + dg * dg + db * db <= tolSq;
      };

      const visited = new Uint8Array(res * res);
      const queue: number[] = [];

      const enqueue = (x: number, y: number) => {
        const idx = y * res + x;
        if (!visited[idx] && matchesBg(raw[idx])) {
          visited[idx] = 1;
          queue.push(idx);
        }
      };

      for (let x = 0; x < res; x++) {
        enqueue(x, 0);
        enqueue(x, res - 1);
      }
      for (let y = 0; y < res; y++) {
        enqueue(0, y);
        enqueue(res - 1, y);
      }

      while (queue.length > 0) {
        const idx = queue.pop()!;
        raw[idx] = null;
        const x = idx % res;
        const y = Math.floor(idx / res);
        if (x > 0) enqueue(x - 1, y);
        if (x < res - 1) enqueue(x + 1, y);
        if (y > 0) enqueue(x, y - 1);
        if (y < res - 1) enqueue(x, y + 1);
      }
    }
  }

  // Optional palette quantization
  if (options.useStudioPalette && options.studioPalette.length > 0) {
    const paletteRgb = options.studioPalette.map(hexToRgb);
    for (let i = 0; i < raw.length; i++) {
      const c = raw[i];
      if (c) {
        const nearest = findNearestPaletteColor(c.r, c.g, c.b, paletteRgb);
        raw[i] = { r: nearest.r, g: nearest.g, b: nearest.b, a: c.a };
      }
    }
  }

  return { width: res, height: res, pixels: raw };
}

/**
 * Computes distance (in pixels) from each solid pixel to the nearest silhouette boundary.
 * Used for smooth organic 3D inflation of 2D reference silhouettes.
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

  // Forward pass (Chamfer 2D distance)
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

  // Backward pass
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

function shadeColor(cell: PixelCell, factor: number): RGB {
  return {
    r: clamp(Math.round(cell.r * factor), 0, 255),
    g: clamp(Math.round(cell.g * factor), 0, 255),
    b: clamp(Math.round(cell.b * factor), 0, 255),
  };
}

/**
 * Generates a 3D VoxelModel from a front reference image (and optional side view image).
 */
export function buildVoxelsFromReference(
  front: SampledImage,
  side: SampledImage | null,
  options: VoxelBuildOptions
): VoxelModel {
  const { width, height, pixels } = front;
  const maxDepth = clamp(Math.round(options.depth), 1, 24);
  const voxelMap = new Map<string, Voxel>();

  const put = (x: number, y: number, z: number, rgb: RGB) => {
    const key = `${x},${y},${z}`;
    if (!voxelMap.has(key)) {
      voxelMap.set(key, { x, y, z, r: rgb.r, g: rgb.g, b: rgb.b });
    }
  };

  const effectiveMode: VoxelMode = options.mode === 'dual-view' && !side ? 'inflate' : options.mode;

  if (effectiveMode === 'dual-view' && side) {
    // Visual Hull intersection: solid wherever front[x, y] AND side[z, y] are solid
    for (let y = 0; y < height; y++) {
      const vy = height - 1 - y;
      for (let x = 0; x < width; x++) {
        const fCell = pixels[y * width + x];
        if (!fCell) continue;
        for (let z = 0; z < side.width; z++) {
          const sCell = side.pixels[y * side.width + z];
          if (!sCell) continue;
          // Blend front/side color slightly based on proximity to center vs edges
          const distFront = Math.abs(z - side.width / 2) / Math.max(1, side.width / 2);
          const distSide = Math.abs(x - width / 2) / Math.max(1, width / 2);
          const col = distFront >= distSide ? fCell : sCell;
          put(x, vy, z, col);
        }
      }
    }
  } else if (effectiveMode === 'lathe') {
    // 360° rotational voxel sculpting around the silhouette's vertical center axis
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

    for (let y = 0; y < height; y++) {
      const vy = height - 1 - y;
      let maxRadius = 0;
      const radiusColor = new Map<number, PixelCell>();

      for (let x = 0; x < width; x++) {
        const cell = pixels[y * width + x];
        if (!cell) continue;
        const r = Math.round(Math.abs(x - centerX));
        if (r > maxRadius) maxRadius = r;
        // Prefer right-side or outermost pixel color for that radial ring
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
              // Fallback to nearest defined ring color
              for (let step = 1; step <= rLimit && !cell; step++) {
                cell = radiusColor.get(sampleR - step) ?? radiusColor.get(sampleR + step);
              }
            }
            if (cell) {
              put(Math.round(centerX) + dx, vy, dz, cell);
            }
          }
        }
      }
    }
  } else if (effectiveMode === 'inflate') {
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
        // Spherical/ellipsoidal profile: sqrt(1 - (1 - norm)^2) gives plump, smooth 3D volume
        const profile = Math.sqrt(Math.max(0.02, 1 - (1 - norm) * (1 - norm)));
        const localHalf = Math.max(0, Math.round(profile * halfMax));

        for (let z = -localHalf; z <= localHalf; z++) {
          const isOuter = Math.abs(z) === localHalf;
          const shade = isOuter ? 1 : 1 - options.sideShade * 0.65;
          put(x, vy, z, shadeColor(cell, shade));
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
            put(x, vy, z, shadeColor(cell, shade));
          }
        } else {
          for (let z = 0; z < layers; z++) {
            const shade = z === layers - 1 ? 1 : 1 - options.sideShade * (1 - z / layers);
            put(x, vy, z, shadeColor(cell, shade));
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
          put(x, vy, z, shadeColor(cell, shade));
        }
      }
    }
  }

  const voxels = Array.from(voxelMap.values());
  if (voxels.length === 0) {
    return { voxels: [], sizeX: 0, sizeY: 0, sizeZ: 0, minX: 0, minY: 0, minZ: 0 };
  }

  let minX = Infinity,
    maxX = -Infinity,
    minY = Infinity,
    maxY = -Infinity,
    minZ = Infinity,
    maxZ = -Infinity;

  for (const v of voxels) {
    if (v.x < minX) minX = v.x;
    if (v.x > maxX) maxX = v.x;
    if (v.y < minY) minY = v.y;
    if (v.y > maxY) maxY = v.y;
    if (v.z < minZ) minZ = v.z;
    if (v.z > maxZ) maxZ = v.z;
  }

  // Re-center X and Z around 0, keep Y resting cleanly at 0 (floor level for game engines!)
  const cx = (minX + maxX) / 2;
  const cz = (minZ + maxZ) / 2;
  for (const v of voxels) {
    v.x = Math.round(v.x - cx);
    v.y = v.y - minY;
    v.z = Math.round(v.z - cz);
  }

  return {
    voxels,
    sizeX: maxX - minX + 1,
    sizeY: maxY - minY + 1,
    sizeZ: maxZ - minZ + 1,
    minX: Math.round(minX - cx),
    minY: 0,
    minZ: Math.round(minZ - cz),
  };
}

interface FaceDef {
  dir: [number, number, number];
  corners: [number, number, number][];
}

const VOXEL_FACES: FaceDef[] = [
  // +X (right)
  {
    dir: [1, 0, 0],
    corners: [
      [1, 0, 1],
      [1, 0, 0],
      [1, 1, 0],
      [1, 1, 1],
    ],
  },
  // -X (left)
  {
    dir: [-1, 0, 0],
    corners: [
      [0, 0, 0],
      [0, 0, 1],
      [0, 1, 1],
      [0, 1, 0],
    ],
  },
  // +Y (top)
  {
    dir: [0, 1, 0],
    corners: [
      [0, 1, 1],
      [1, 1, 1],
      [1, 1, 0],
      [0, 1, 0],
    ],
  },
  // -Y (bottom)
  {
    dir: [0, -1, 0],
    corners: [
      [0, 0, 0],
      [1, 0, 0],
      [1, 0, 1],
      [0, 0, 1],
    ],
  },
  // +Z (front)
  {
    dir: [0, 0, 1],
    corners: [
      [0, 0, 1],
      [1, 0, 1],
      [1, 1, 1],
      [0, 1, 1],
    ],
  },
  // -Z (back)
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
 * Builds an optimized Three.js BufferGeometry with hidden-face culling and linear vertex colors.
 */
export function buildVoxelGeometry(
  model: VoxelModel,
  voxelScale = 1.0
): { geometry: THREE.BufferGeometry; triangleCount: number } {
  const occupied = new Set<string>();
  const cullHidden = voxelScale >= 0.995;

  if (cullHidden) {
    for (const v of model.voxels) {
      occupied.add(`${v.x},${v.y},${v.z}`);
    }
  }

  const positions: number[] = [];
  const normals: number[] = [];
  const colors: number[] = [];
  const indices: number[] = [];

  const tmpColor = new THREE.Color();
  const pad = (1 - voxelScale) / 2;
  let vertCursor = 0;

  for (const v of model.voxels) {
    tmpColor.setRGB(v.r / 255, v.g / 255, v.b / 255, THREE.SRGBColorSpace);

    for (const face of VOXEL_FACES) {
      if (cullHidden) {
        const nx = v.x + face.dir[0];
        const ny = v.y + face.dir[1];
        const nz = v.z + face.dir[2];
        if (occupied.has(`${nx},${ny},${nz}`)) continue;
      }

      for (const [cx, cy, cz] of face.corners) {
        positions.push(
          v.x - 0.5 + pad + cx * voxelScale,
          v.y + pad + cy * voxelScale,
          v.z - 0.5 + pad + cz * voxelScale
        );
        normals.push(face.dir[0], face.dir[1], face.dir[2]);
        colors.push(tmpColor.r, tmpColor.g, tmpColor.b);
      }

      indices.push(
        vertCursor,
        vertCursor + 1,
        vertCursor + 2,
        vertCursor,
        vertCursor + 2,
        vertCursor + 3
      );
      vertCursor += 4;
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geometry.setIndex(indices);
  geometry.computeBoundingSphere();

  return { geometry, triangleCount: indices.length / 3 };
}

/**
 * Exports the 3D voxel mesh as a binary glTF 2.0 (.glb) file ready for Godot, Unity, Blender, Unreal.
 */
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

/**
 * Exports the voxel geometry as Wavefront .OBJ with per-vertex sRGB colors (v x y z r g b).
 */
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

/**
 * Exports a genuine MagicaVoxel .vox (v150) binary file.
 * MagicaVoxel uses Z-up coordinate space: (voxX = x, voxY = z, voxZ = y).
 */
export function exportVoxelMagicaVox(model: VoxelModel, filename: string): void {
  if (model.voxels.length === 0) return;

  let minX = Infinity,
    maxX = -Infinity,
    minY = Infinity,
    maxY = -Infinity,
    minZ = Infinity,
    maxZ = -Infinity;

  for (const v of model.voxels) {
    if (v.x < minX) minX = v.x;
    if (v.x > maxX) maxX = v.x;
    if (v.y < minY) minY = v.y;
    if (v.y > maxY) maxY = v.y;
    if (v.z < minZ) minZ = v.z;
    if (v.z > maxZ) maxZ = v.z;
  }

  const sizeX = Math.min(256, maxX - minX + 1);
  const sizeY = Math.min(256, maxZ - minZ + 1); // MagicaVoxel Y = depth
  const sizeZ = Math.min(256, maxY - minY + 1); // MagicaVoxel Z = height

  // Build up-to-255 color palette (1-indexed in .vox)
  const palette: RGB[] = [];
  const colorToIndex = new Map<string, number>();

  const getColorIdx = (r: number, g: number, b: number): number => {
    const key = `${r},${g},${b}`;
    const existing = colorToIndex.get(key);
    if (existing !== undefined) return existing;
    if (palette.length < 255) {
      palette.push({ r, g, b });
      const idx = palette.length; // 1..255
      colorToIndex.set(key, idx);
      return idx;
    }
    // Nearest existing palette color if >255 unique colors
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

  const sizeChunkBytes = 12 + 12; // header + 3 uint32
  const xyziContentBytes = 4 + validVoxels.length * 4;
  const xyziChunkBytes = 12 + xyziContentBytes;
  const rgbaChunkBytes = 12 + 256 * 4;
  const childrenBytes = sizeChunkBytes + xyziChunkBytes + rgbaChunkBytes;
  const totalBytes = 8 + 12 + childrenBytes; // "VOX " + version + MAIN header + children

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

  // Header
  writeStr('VOX ');
  writeU32(150);

  // MAIN chunk
  writeStr('MAIN');
  writeU32(0);
  writeU32(childrenBytes);

  // SIZE chunk
  writeStr('SIZE');
  writeU32(12);
  writeU32(0);
  writeU32(sizeX);
  writeU32(sizeY);
  writeU32(sizeZ);

  // XYZI chunk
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

  // RGBA chunk (256 entries)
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

export type DemoPresetId = 'potion' | 'sword' | 'slime';

/**
 * Generates built-in crisp reference canvases so users can experiment with 3D sculpting right away.
 */
export function createDemoReferenceCanvas(preset: DemoPresetId): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = 16;
  canvas.height = 16;
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;

  const maps: Record<DemoPresetId, { grid: string[]; legend: Record<string, string> }> = {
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
