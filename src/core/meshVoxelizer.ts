import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import { clamp, type RGB } from './color';
import { extractSharedHiBitPalette } from './hibit';
import { DenseVoxelVolume, type SampledImage, type VoxelModel } from './voxelizer';

interface CachedTextureData {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

/**
 * Loads a local .glb, .gltf, or .obj file into a Three.js Object3D.
 */
export async function loadThreeObjectFromFile(file: File): Promise<THREE.Object3D> {
  const lower = file.name.toLowerCase();
  if (lower.endsWith('.obj')) {
    const text = await file.text();
    const loader = new OBJLoader();
    return loader.parse(text);
  }
  if (lower.endsWith('.glb') || lower.endsWith('.gltf')) {
    const buffer = await file.arrayBuffer();
    const loader = new GLTFLoader();
    return new Promise<THREE.Object3D>((resolve, reject) => {
      loader.parse(
        buffer,
        '',
        (gltf) => resolve(gltf.scene),
        (err) => reject(err)
      );
    });
  }
  throw new Error('Formato 3D no soportado. Usa .GLB, .GLTF o .OBJ.');
}

function getTexturePixelData(
  tex: THREE.Texture | null | undefined,
  cache: Map<string, CachedTextureData | null>
): CachedTextureData | null {
  if (!tex || !tex.image) return null;
  const cached = cache.get(tex.uuid);
  if (cached !== undefined) return cached;

  if (typeof document === 'undefined') {
    cache.set(tex.uuid, null);
    return null;
  }

  try {
    const img = tex.image as HTMLImageElement | HTMLCanvasElement | ImageBitmap;
    const w = Math.min(512, Math.max(1, Number((img as HTMLImageElement).width || 0)));
    const h = Math.min(512, Math.max(1, Number((img as HTMLImageElement).height || 0)));
    if (w <= 0 || h <= 0) {
      cache.set(tex.uuid, null);
      return null;
    }
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) {
      cache.set(tex.uuid, null);
      return null;
    }
    ctx.drawImage(img as CanvasImageSource, 0, 0, w, h);
    const data = ctx.getImageData(0, 0, w, h).data;
    const entry = { width: w, height: h, data };
    cache.set(tex.uuid, entry);
    return entry;
  } catch {
    cache.set(tex.uuid, null);
    return null;
  }
}

function sampleCachedTexture(texData: CachedTextureData, u: number, v: number): RGB {
  const wu = ((u % 1) + 1) % 1;
  const wv = ((1 - v) % 1 + 1) % 1;
  const x = clamp(Math.floor(wu * texData.width), 0, texData.width - 1);
  const y = clamp(Math.floor(wv * texData.height), 0, texData.height - 1);
  const idx = (y * texData.width + x) * 4;
  return {
    r: texData.data[idx],
    g: texData.data[idx + 1],
    b: texData.data[idx + 2],
  };
}

function nearestColor(r: number, g: number, b: number, palette: RGB[]): RGB {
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

function hexStringToRgb(hex: string): RGB {
  const clean = hex.trim().replace(/^#/, '');
  const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean;
  return {
    r: parseInt(full.slice(0, 2), 16) || 0,
    g: parseInt(full.slice(2, 4), 16) || 0,
    b: parseInt(full.slice(4, 6), 16) || 0,
  };
}

/**
 * Voxelizes any Three.js Object3D (.GLB/.GLTF/.OBJ) into a clean, Hi-Bit quantized VoxelModel
 * preserving textures, vertex colors, and multi-material groups.
 */
export function voxelizeThreeObject(
  root: THREE.Object3D,
  options: {
    resolution: number;
    hiBitEnabled: boolean;
    hiBitColors: number;
    hiBitHueShift: number;
    useStudioPalette: boolean;
    studioPalette: string[];
  }
): VoxelModel {
  root.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(root);
  if (box.isEmpty()) {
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

  const res = clamp(Math.round(options.resolution), 16, 128);
  const size = new THREE.Vector3();
  const center = new THREE.Vector3();
  box.getSize(size);
  box.getCenter(center);

  const maxAxis = Math.max(size.x, size.y, size.z, 1e-4);
  const scale = (res - 2) / maxAxis;

  const gridX = Math.max(2, Math.ceil(size.x * scale) + 2);
  const gridY = Math.max(2, Math.ceil(size.y * scale) + 2);
  const gridZ = Math.max(2, Math.ceil(size.z * scale) + 2);

  const halfX = Math.floor(gridX / 2);
  const halfZ = Math.floor(gridZ / 2);
  const vol = new DenseVoxelVolume(-halfX, -halfX + gridX - 1, 0, gridY - 1, -halfZ, -halfZ + gridZ - 1);

  const meshes: THREE.Mesh[] = [];
  let totalTriangles = 0;
  root.traverse((obj) => {
    if (obj instanceof THREE.Mesh && obj.geometry) {
      meshes.push(obj);
      const idx = obj.geometry.getIndex();
      const pos = obj.geometry.getAttribute('position');
      if (idx) totalTriangles += Math.floor(idx.count / 3);
      else if (pos) totalTriangles += Math.floor(pos.count / 3);
    }
  });

  const sampleDensity = totalTriangles > 40000 ? 1.1 : 1.6;
  const texCache = new Map<string, CachedTextureData | null>();
  const fallbackRgb: RGB = { r: 159, g: 177, b: 201 };

  const vA = new THREE.Vector3();
  const vB = new THREE.Vector3();
  const vC = new THREE.Vector3();
  const tmpColor = new THREE.Color();
  const matColor = new THREE.Color();

  const toVoxelSpace = (v: THREE.Vector3) => {
    v.x = (v.x - center.x) * scale;
    v.y = (v.y - box.min.y) * scale + 0.5;
    v.z = (v.z - center.z) * scale;
  };

  for (let mIdx = 0; mIdx < meshes.length; mIdx++) {
    const mesh = meshes[mIdx];
    const geo = mesh.geometry;
    const posAttr = geo.getAttribute('position');
    if (!posAttr) continue;
    const uvAttr = geo.getAttribute('uv');
    const colAttr = geo.getAttribute('color');
    const indexAttr = geo.getIndex();
    const matWorld = mesh.matrixWorld;

    const triCount = indexAttr ? Math.floor(indexAttr.count / 3) : Math.floor(posAttr.count / 3);
    const groups = geo.groups.length > 0 ? geo.groups : [{ start: 0, count: triCount * 3, materialIndex: 0 }];

    for (let gIdx = 0; gIdx < groups.length; gIdx++) {
      const grp = groups[gIdx];
      const rawMat = Array.isArray(mesh.material)
        ? mesh.material[grp.materialIndex ?? 0] ?? mesh.material[0]
        : mesh.material;
      const stdMat = rawMat as THREE.MeshStandardMaterial | THREE.MeshBasicMaterial | undefined;
      const texData = stdMat && 'map' in stdMat ? getTexturePixelData(stdMat.map, texCache) : null;

      let hasMatColor = false;
      if (stdMat && 'color' in stdMat && stdMat.color instanceof THREE.Color) {
        matColor.copy(stdMat.color).convertLinearToSRGB();
        hasMatColor = true;
      }

      const startTri = Math.floor(grp.start / 3);
      const endTri = Math.min(triCount, Math.ceil((grp.start + grp.count) / 3));

      for (let t = startTri; t < endTri; t++) {
        const i0 = indexAttr ? indexAttr.getX(t * 3) : t * 3;
        const i1 = indexAttr ? indexAttr.getX(t * 3 + 1) : t * 3 + 1;
        const i2 = indexAttr ? indexAttr.getX(t * 3 + 2) : t * 3 + 2;

        vA.fromBufferAttribute(posAttr, i0).applyMatrix4(matWorld);
        vB.fromBufferAttribute(posAttr, i1).applyMatrix4(matWorld);
        vC.fromBufferAttribute(posAttr, i2).applyMatrix4(matWorld);
        toVoxelSpace(vA);
        toVoxelSpace(vB);
        toVoxelSpace(vC);

        const e1 = vA.distanceTo(vB);
        const e2 = vA.distanceTo(vC);
        const e3 = vB.distanceTo(vC);
        const maxEdge = Math.max(e1, e2, e3);
        const steps = clamp(Math.ceil(maxEdge * sampleDensity), 1, res);

        const hasUv = Boolean(texData && uvAttr);
        const u0 = hasUv ? uvAttr!.getX(i0) : 0;
        const v0 = hasUv ? uvAttr!.getY(i0) : 0;
        const u1 = hasUv ? uvAttr!.getX(i1) : 0;
        const v1 = hasUv ? uvAttr!.getY(i1) : 0;
        const u2 = hasUv ? uvAttr!.getX(i2) : 0;
        const v2 = hasUv ? uvAttr!.getY(i2) : 0;

        for (let su = 0; su <= steps; su++) {
          const w1 = steps === 0 ? 0 : su / steps;
          const vMax = steps - su;
          for (let sv = 0; sv <= vMax; sv++) {
            const w2 = steps === 0 ? 0 : sv / steps;
            const w0 = 1 - w1 - w2;

            const px = vA.x * w0 + vB.x * w1 + vC.x * w2;
            const py = vA.y * w0 + vB.y * w1 + vC.y * w2;
            const pz = vA.z * w0 + vB.z * w1 + vC.z * w2;

            let r = fallbackRgb.r;
            let g = fallbackRgb.g;
            let b = fallbackRgb.b;

            if (hasUv && texData) {
              const tc = sampleCachedTexture(
                texData,
                u0 * w0 + u1 * w1 + u2 * w2,
                v0 * w0 + v1 * w1 + v2 * w2
              );
              r = tc.r;
              g = tc.g;
              b = tc.b;
            } else if (colAttr) {
              tmpColor.setRGB(
                colAttr.getX(i0) * w0 + colAttr.getX(i1) * w1 + colAttr.getX(i2) * w2,
                colAttr.getY(i0) * w0 + colAttr.getY(i1) * w1 + colAttr.getY(i2) * w2,
                colAttr.getZ(i0) * w0 + colAttr.getZ(i1) * w1 + colAttr.getZ(i2) * w2
              );
              tmpColor.convertLinearToSRGB();
              r = clamp(Math.round(tmpColor.r * 255), 0, 255);
              g = clamp(Math.round(tmpColor.g * 255), 0, 255);
              b = clamp(Math.round(tmpColor.b * 255), 0, 255);
            } else if (hasMatColor) {
              r = clamp(Math.round(matColor.r * 255), 0, 255);
              g = clamp(Math.round(matColor.g * 255), 0, 255);
              b = clamp(Math.round(matColor.b * 255), 0, 255);
            }

            vol.set(Math.round(px), Math.round(py), Math.round(pz), r, g, b);
          }
        }
      }
    }
  }

  const model = vol.extractSurfaceModel();
  if (model.voxels.length === 0) return model;

  let targetPalette: RGB[] | null = null;
  if (options.useStudioPalette && options.studioPalette.length > 0) {
    targetPalette = options.studioPalette.map(hexStringToRgb);
  } else if (options.hiBitEnabled) {
    const pseudoImg: SampledImage = {
      width: model.voxels.length,
      height: 1,
      pixels: model.voxels.map((v) => ({ r: v.r, g: v.g, b: v.b, a: 255 })),
      detectedBg: null,
    };
    targetPalette = extractSharedHiBitPalette(
      [pseudoImg],
      options.hiBitColors,
      options.hiBitHueShift
    );
  }

  if (targetPalette && targetPalette.length > 0) {
    for (let i = 0; i < model.voxels.length; i++) {
      const v = model.voxels[i];
      const q = nearestColor(v.r, v.g, v.b, targetPalette);
      v.r = q.r;
      v.g = q.g;
      v.b = q.b;
    }
  }

  return model;
}
