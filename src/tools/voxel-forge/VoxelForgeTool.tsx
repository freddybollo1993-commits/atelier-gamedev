import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import {
  Box,
  Camera,
  Crop,
  Download,
  FlipHorizontal2,
  Grid3x3,
  ImagePlus,
  Layers,
  Pipette,
  RotateCcw,
  RotateCw,
  Sparkles,
  Trash2,
  Upload,
  Wand2,
} from 'lucide-react';
import type { StudioContextProps } from '../../core/types';
import { rgbToHex, type RGB } from '../../core/color';
import { downloadCanvasPng } from '../../core/export';
import {
  extractSharedHiBitPalette,
  renderVoxelTurnaroundCanvases,
  stylizeSampledImageHiBit,
  type DitherMode,
  type TurnaroundAngle,
} from '../../core/hibit';
import { loadThreeObjectFromFile, voxelizeThreeObject } from '../../core/meshVoxelizer';
import {
  buildVoxelGeometry,
  buildVoxelsFromMultiView,
  buildVoxelsFromReference,
  createDemoMultiViewSet,
  createDemoReferenceCanvas,
  exportVoxelGlb,
  exportVoxelMagicaVox,
  exportVoxelObj,
  sampleImageToPixelMatrix,
  sampleMultiViewSet,
  type CarvingMode,
  type DemoPresetId,
  type SampledImage,
  type ViewAngle,
  type VoxelMode,
  type VoxelShapeStyle,
} from '../../core/voxelizer';
import { MaskEditorModal } from './MaskEditorModal';

interface ReferenceViewItem {
  id: string;
  source: HTMLImageElement | HTMLCanvasElement;
  label: string;
  angle: ViewAngle;
  flipX: boolean;
  offsetX: number;
  offsetY: number;
  overrideMask: Uint8Array | null;
  isDemo?: boolean;
}

const QUICK_RESOLUTIONS = [32, 48, 64, 96, 128];

const VIEW_ANGLE_OPTIONS: { value: ViewAngle; label: string; short: string }[] = [
  { value: 'front', label: 'Frente (0°)', short: 'Frente' },
  { value: 'front-right', label: '3/4 Der (45°)', short: '3/4 Der' },
  { value: 'right', label: '← Mira a la Izquierda (90°)', short: '← Izq.' },
  { value: 'back-right', label: '3/4 Atrás Der (135°)', short: '3/4 A.Der' },
  { value: 'back', label: 'Atrás / Espalda (180°)', short: 'Atrás' },
  { value: 'back-left', label: '3/4 Atrás Izq (225°)', short: '3/4 A.Izq' },
  { value: 'left', label: 'Mira a la Derecha → (270°)', short: 'Der. →' },
  { value: 'front-left', label: '3/4 Izq (315°)', short: '3/4 Izq' },
  { value: 'top', label: 'Arriba (Top)', short: 'Arriba' },
  { value: 'bottom', label: 'Abajo (Bottom)', short: 'Abajo' },
];

const ANGLE_PRIORITY: ViewAngle[] = [
  'front',
  'right',
  'back',
  'left',
  'top',
  'front-right',
  'back-right',
  'back-left',
  'front-left',
  'bottom',
];

const ANGLE_SHORT_MAP = Object.fromEntries(
  VIEW_ANGLE_OPTIONS.map((o) => [o.value, o.short])
) as Record<ViewAngle, string>;

const MODE_LABELS: Record<VoxelMode, { title: string; hint: string }> = {
  'multi-view': {
    title: 'Multi-Ángulo 3D (Visual Hull)',
    hint: 'Talla el volumen cruzando 2 o más ángulos y proyecta cada color desde la vista más directa con Z-buffer.',
  },
  volumetric: {
    title: 'Volumen 3D Real (1 Vista)',
    hint: 'Esculpe secciones equilibradas por cada parte con separación de extremidades, relieve y espalda limpia.',
  },
  inflate: {
    title: 'Inflado por Silueta (Cojín)',
    hint: 'Redondea el volumen según la distancia al borde con grosor máximo manual.',
  },
  extrude: {
    title: 'Extrusión Plana (Ítems / Armas)',
    hint: 'Grosor uniforme estilo espada, escudo, moneda o ícono retro 3D.',
  },
  relief: {
    title: 'Relieve por Luminancia',
    hint: 'Usa luces y sombras de la referencia para esculpir relieve.',
  },
  lathe: {
    title: 'Revolución 360° (Cilíndrico)',
    hint: 'Gira la silueta 360° — ideal para pociones, copas, barriles o torres.',
  },
};

function inferAngleFromFilename(name: string, usedAngles: Set<ViewAngle>): ViewAngle {
  const lower = name.toLowerCase();
  let match: ViewAngle | null = null;

  if (/45|front[_\s-]?right|frente[_\s-]?der/.test(lower)) match = 'front-right';
  else if (/135|back[_\s-]?right|atras[_\s-]?der/.test(lower)) match = 'back-right';
  else if (/225|back[_\s-]?left|atras[_\s-]?izq/.test(lower)) match = 'back-left';
  else if (/315|front[_\s-]?left|frente[_\s-]?izq/.test(lower)) match = 'front-left';
  else if (/back|atras|espalda|rear|180/.test(lower)) match = 'back';
  else if (/right|derecha|\bder\b|90/.test(lower)) match = 'right';
  else if (/left|izquierda|\bizq\b|270/.test(lower)) match = 'left';
  else if (/top|arriba|cenital/.test(lower)) match = 'top';
  else if (/bottom|abajo|inferior/.test(lower)) match = 'bottom';
  else if (/front|frente|\b0\b/.test(lower)) match = 'front';
  else if (/side|perfil|lateral/.test(lower)) {
    match = usedAngles.has('right') ? 'left' : 'right';
  }

  if (match) return match;
  return ANGLE_PRIORITY.find((a) => !usedAngles.has(a)) ?? 'front';
}

function makeViewId(): string {
  return `v-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function drawSampledPreview(canvas: HTMLCanvasElement, sampled: SampledImage | undefined): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const cw = canvas.width;
  const ch = canvas.height;
  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0, 0, cw, ch);
  if (!sampled || sampled.width === 0 || sampled.height === 0) return;

  const { width, height, pixels } = sampled;
  const scale = Math.min(cw / width, ch / height);
  const drawW = width * scale;
  const drawH = height * scale;
  const offX = (cw - drawW) / 2;
  const offY = (ch - drawH) / 2;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const c = pixels[y * width + x];
      if (c) {
        ctx.fillStyle = `rgb(${c.r}, ${c.g}, ${c.b})`;
        ctx.fillRect(Math.floor(offX + x * scale), Math.floor(offY + y * scale), Math.ceil(scale), Math.ceil(scale));
      }
    }
  }
}

function ViewThumbnail({
  sampled,
  onPickBg,
}: {
  sampled: SampledImage | undefined;
  onPickBg: (rgb: RGB) => void;
}) {
  const ref = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    if (ref.current) drawSampledPreview(ref.current, sampled);
  }, [sampled]);

  const handleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    e.stopPropagation();
    if (!sampled || sampled.width === 0 || sampled.height === 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const mx = ((e.clientX - rect.left) / rect.width) * e.currentTarget.width;
    const my = ((e.clientY - rect.top) / rect.height) * e.currentTarget.height;
    const scale = Math.min(e.currentTarget.width / sampled.width, e.currentTarget.height / sampled.height);
    const drawW = sampled.width * scale;
    const drawH = sampled.height * scale;
    const offX = (e.currentTarget.width - drawW) / 2;
    const offY = (e.currentTarget.height - drawH) / 2;
    const x = Math.floor((mx - offX) / scale);
    const y = Math.floor((my - offY) / scale);
    if (x < 0 || x >= sampled.width || y < 0 || y >= sampled.height) return;
    const picked = sampled.pixels[y * sampled.width + x];
    if (picked) {
      onPickBg({ r: picked.r, g: picked.g, b: picked.b });
    }
  };

  return (
    <canvas
      ref={ref}
      width={72}
      height={72}
      className="view-card-thumb checkerboard"
      title="Toca un píxel de fondo para eliminarlo"
      onClick={handleClick}
    />
  );
}

function readImageFromFile(file: File): Promise<{ img: HTMLImageElement; name: string }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => resolve({ img, name: file.name });
      img.onerror = () => reject(new Error(`No se pudo cargar ${file.name}`));
      img.src = String(reader.result);
    };
    reader.onerror = () => reject(new Error(`No se pudo leer ${file.name}`));
    reader.readAsDataURL(file);
  });
}

function hasDepthAngle(items: ReferenceViewItem[]): boolean {
  return items.length >= 2 && items.some((v) => v.angle !== 'front' && v.angle !== 'back');
}

export function VoxelForgeTool({ activePalette, notify }: StudioContextProps) {
  const [views, setViews] = useState<ReferenceViewItem[]>(() => [
    {
      id: makeViewId(),
      source: createDemoReferenceCanvas('hero'),
      label: 'Preset: Personaje',
      angle: 'front',
      flipX: false,
      offsetX: 0,
      offsetY: 0,
      overrideMask: null,
      isDemo: true,
    },
  ]);

  const [mode, setMode] = useState<VoxelMode>('volumetric');
  const [carvingMode, setCarvingMode] = useState<CarvingMode>('soft-sdf');
  const [shapeStyle, setShapeStyle] = useState<VoxelShapeStyle>('chibi-voxel');
  const [resolution, setResolution] = useState<number>(64);
  const [volumeFactor, setVolumeFactor] = useState<number>(0.75);
  const [reliefStrength, setReliefStrength] = useState<number>(0.45);
  const [depth, setDepth] = useState<number>(12);
  const [hullTolerance, setHullTolerance] = useState<number>(1);
  const [hullRounding, setHullRounding] = useState<number>(0.35);
  const [softConsensus, setSoftConsensus] = useState<boolean>(true);
  const [isolateSubject, setIsolateSubject] = useState<boolean>(true);
  const [alignBySpine, setAlignBySpine] = useState<boolean>(true);

  const [cropTop, setCropTop] = useState<number>(0);
  const [cropSides, setCropSides] = useState<number>(0);
  const [cropBottom, setCropBottom] = useState<number>(0);
  const [editingMaskViewId, setEditingMaskViewId] = useState<string | null>(null);
  const [importedMeshRoot, setImportedMeshRoot] = useState<THREE.Object3D | null>(null);
  const [importedMeshName, setImportedMeshName] = useState<string>('');

  const [removeBackground, setRemoveBackground] = useState<boolean>(true);
  const [bgTolerance, setBgTolerance] = useState<number>(48);
  const [customBgColor, setCustomBgColor] = useState<RGB | null>(null);
  const [globalChromaKey, setGlobalChromaKey] = useState<boolean>(false);
  const [cleanBack, setCleanBack] = useState<boolean>(true);
  const [useStudioPalette, setUseStudioPalette] = useState<boolean>(false);
  const [hiBitEnabled, setHiBitEnabled] = useState<boolean>(true);
  const [hiBitColors, setHiBitColors] = useState<number>(32);
  const [hiBitHueShift, setHiBitHueShift] = useState<number>(0.35);
  const [ditherMode, setDitherMode] = useState<DitherMode>('bayer2');
  const [ditherStrength, setDitherStrength] = useState<number>(0.25);
  const [turnaroundNativeSize, setTurnaroundNativeSize] = useState<number>(256);
  const [turnaroundScale, setTurnaroundScale] = useState<number>(2);
  const [mirrorBack, setMirrorBack] = useState<boolean>(true);
  const [sideShade, setSideShade] = useState<number>(0.12);

  const [voxelScale, setVoxelScale] = useState<number>(1.0);
  const [roughness, setRoughness] = useState<number>(0.65);
  const [autoRotate, setAutoRotate] = useState<boolean>(true);
  const [showFloorGrid, setShowFloorGrid] = useState<boolean>(true);
  const [wireframe, setWireframe] = useState<boolean>(false);
  const [isDragging, setIsDragging] = useState<boolean>(false);
  const [frameTrigger, setFrameTrigger] = useState<number>(0);

  const deferredResolution = useDeferredValue(resolution);
  const deferredVolumeFactor = useDeferredValue(volumeFactor);
  const deferredReliefStrength = useDeferredValue(reliefStrength);
  const deferredDepth = useDeferredValue(depth);
  const deferredBgTolerance = useDeferredValue(bgTolerance);
  const deferredHullTolerance = useDeferredValue(hullTolerance);
  const deferredHullRounding = useDeferredValue(hullRounding);
  const deferredHiBitColors = useDeferredValue(hiBitColors);
  const deferredHiBitHueShift = useDeferredValue(hiBitHueShift);
  const deferredDitherStrength = useDeferredValue(ditherStrength);

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const mainInputRef = useRef<HTMLInputElement | null>(null);
  const appendInputRef = useRef<HTMLInputElement | null>(null);
  const meshInputRef = useRef<HTMLInputElement | null>(null);

  const rendererRef = useRef<THREE.WebGLRenderer | null>(null);
  const sceneRef = useRef<THREE.Scene | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const controlsRef = useRef<OrbitControls | null>(null);
  const meshRef = useRef<THREE.Mesh | null>(null);
  const gridRef = useRef<THREE.GridHelper | null>(null);

  const cropMargins = useMemo(
    () => ({ top: cropTop, sides: cropSides, bottom: cropBottom }),
    [cropTop, cropSides, cropBottom]
  );

  const sampleOpts = useMemo(
    () => ({
      removeBackground,
      bgTolerance: deferredBgTolerance,
      customBgColor,
      globalChromaKey,
      isolateSubject,
      useStudioPalette,
      studioPalette: activePalette,
      cropMargins,
    }),
    [
      removeBackground,
      deferredBgTolerance,
      customBgColor,
      globalChromaKey,
      isolateSubject,
      useStudioPalette,
      activePalette,
      cropMargins,
    ]
  );

  const { sampledById, detectedBg, detectedBgKind, voxelModel } = useMemo(() => {
    const map = new Map<string, SampledImage>();

    if (importedMeshRoot) {
      const model = voxelizeThreeObject(importedMeshRoot, {
        resolution: deferredResolution,
        hiBitEnabled,
        hiBitColors: deferredHiBitColors,
        hiBitHueShift: deferredHiBitHueShift,
        useStudioPalette,
        studioPalette: activePalette,
      });
      return {
        sampledById: map,
        detectedBg: null,
        detectedBgKind: 'none' as const,
        voxelModel: model,
      };
    }

    const buildOpts = {
      resolution: deferredResolution,
      depth: deferredDepth,
      volumeFactor: deferredVolumeFactor,
      shapeStyle,
      reliefStrength: deferredReliefStrength,
      mode,
      removeBackground,
      bgTolerance: deferredBgTolerance,
      customBgColor,
      globalChromaKey,
      isolateSubject,
      alignBySpine,
      carvingMode,
      useStudioPalette,
      studioPalette: activePalette,
      cleanBack,
      mirrorBack,
      sideShade,
      hullTolerance: deferredHullTolerance,
      hullRounding: deferredHullRounding,
      softConsensus,
    };

    if (mode === 'multi-view' && views.length >= 2) {
      const mvResult = sampleMultiViewSet(
        views.map((v) => ({
          source: v.source,
          angle: v.angle,
          flipX: v.flipX,
          offsetX: v.offsetX,
          offsetY: v.offsetY,
          overrideMask: v.overrideMask,
        })),
        deferredResolution,
        { ...sampleOpts, alignBySpine }
      );

      let workingViews = mvResult.sampledViews;
      if (hiBitEnabled && !useStudioPalette) {
        const sharedPalette = extractSharedHiBitPalette(
          workingViews.map((sv) => sv.image),
          deferredHiBitColors,
          deferredHiBitHueShift
        );
        workingViews = workingViews.map((sv) => ({
          ...sv,
          image: stylizeSampledImageHiBit(sv.image, sharedPalette, {
            ditherMode,
            ditherStrength: deferredDitherStrength,
          }),
        }));
      }

      workingViews.forEach((sv, idx) => {
        map.set(views[idx].id, sv.image);
      });
      const primarySample =
        workingViews.find((sv) => sv.angle === 'front')?.image ??
        workingViews.find((sv) => sv.image.detectedBg !== null)?.image ??
        null;

      const model = buildVoxelsFromMultiView(
        workingViews,
        {
          sharedHeight: mvResult.sharedHeight,
          estWidthX: mvResult.estWidthX,
          estDepthZ: mvResult.estDepthZ,
        },
        buildOpts
      );
      return {
        sampledById: map,
        detectedBg: primarySample?.detectedBg ?? null,
        detectedBgKind: primarySample?.bgKind ?? 'none',
        voxelModel: model,
      };
    }

    // Single-view (or optional front + back) pipeline
    const rawSamples = views.map((v) =>
      sampleImageToPixelMatrix(v.source, deferredResolution, {
        ...sampleOpts,
        flipX: v.flipX,
        overrideMask: v.overrideMask,
      })
    );
    const finalSamples =
      hiBitEnabled && !useStudioPalette
        ? (() => {
            const sharedPalette = extractSharedHiBitPalette(
              rawSamples,
              deferredHiBitColors,
              deferredHiBitHueShift
            );
            return rawSamples.map((img) =>
              stylizeSampledImageHiBit(img, sharedPalette, {
                ditherMode,
                ditherStrength: deferredDitherStrength,
              })
            );
          })()
        : rawSamples;

    views.forEach((v, idx) => {
      map.set(v.id, finalSamples[idx]);
    });

    const primaryItem = views.find((v) => v.angle === 'front') ?? views[0];
    const backItem = views.find((v) => v.angle === 'back' && v.id !== primaryItem?.id) ?? null;
    const primarySample = primaryItem ? map.get(primaryItem.id) ?? null : null;
    const backSample = backItem ? map.get(backItem.id) ?? null : null;

    const model = primarySample
      ? buildVoxelsFromReference(primarySample, backSample, buildOpts)
      : {
          voxels: [],
          totalVoxelCount: 0,
          sizeX: 0,
          sizeY: 0,
          sizeZ: 0,
          minX: 0,
          minY: 0,
          minZ: 0,
        };

    return {
      sampledById: map,
      detectedBg: primarySample?.detectedBg ?? null,
      detectedBgKind: primarySample?.bgKind ?? 'none',
      voxelModel: model,
    };
  }, [
    importedMeshRoot,
    views,
    mode,
    carvingMode,
    sampleOpts,
    deferredResolution,
    deferredDepth,
    deferredVolumeFactor,
    shapeStyle,
    deferredReliefStrength,
    deferredHullTolerance,
    deferredHullRounding,
    softConsensus,
    isolateSubject,
    alignBySpine,
    removeBackground,
    deferredBgTolerance,
    customBgColor,
    globalChromaKey,
    useStudioPalette,
    hiBitEnabled,
    deferredHiBitColors,
    deferredHiBitHueShift,
    ditherMode,
    deferredDitherStrength,
    activePalette,
    cleanBack,
    mirrorBack,
    sideShade,
  ]);

  const { geometry, triangleCount } = useMemo(
    () => buildVoxelGeometry(voxelModel, voxelScale),
    [voxelModel, voxelScale]
  );

  useEffect(() => {
    return () => {
      geometry.dispose();
    };
  }, [geometry]);

  // Initialize Three.js scene once
  useEffect(() => {
    const container = viewportRef.current;
    if (!container) return;

    const scene = new THREE.Scene();
    sceneRef.current = scene;

    const width = container.clientWidth || 640;
    const height = container.clientHeight || 420;

    const camera = new THREE.PerspectiveCamera(40, width / height, 0.1, 1200);
    camera.position.set(56, 44, 68);
    cameraRef.current = camera;

    const renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: true,
      preserveDrawingBuffer: true,
    });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setSize(width, height);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.05;
    container.innerHTML = '';
    container.appendChild(renderer.domElement);
    rendererRef.current = renderer;

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.autoRotate = true;
    controls.autoRotateSpeed = 1.8;
    controls.target.set(0, 24, 0);
    controlsRef.current = controls;

    // Hi-Bit lighting: cool indigo shadows, warm sunlit key, crisp rim
    const hemi = new THREE.HemisphereLight(0xdbeafe, 0x2e254d, 1.15);
    scene.add(hemi);

    const keyLight = new THREE.DirectionalLight(0xfff3d6, 1.55);
    keyLight.position.set(36, 56, 42);
    scene.add(keyLight);

    const fillLight = new THREE.DirectionalLight(0xfff7ed, 0.45);
    fillLight.position.set(0, -10, 28);
    scene.add(fillLight);

    const rimLight = new THREE.DirectionalLight(0x93c5fd, 0.9);
    rimLight.position.set(-42, 30, -36);
    scene.add(rimLight);

    const floorGrid = new THREE.GridHelper(128, 64, 0x525d82, 0x262d42);
    floorGrid.position.y = -0.01;
    scene.add(floorGrid);
    gridRef.current = floorGrid;

    const material = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.65,
      metalness: 0.05,
    });

    const mesh = new THREE.Mesh(new THREE.BufferGeometry(), material);
    scene.add(mesh);
    meshRef.current = mesh;

    const resizeObserver = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const w = Math.max(100, entry.contentRect.width);
      const h = Math.max(100, entry.contentRect.height);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
    });
    resizeObserver.observe(container);

    let rafId = 0;
    const animate = () => {
      rafId = window.requestAnimationFrame(animate);
      controls.update();
      renderer.render(scene, camera);
    };
    animate();

    return () => {
      window.cancelAnimationFrame(rafId);
      resizeObserver.disconnect();
      controls.dispose();
      material.dispose();
      mesh.geometry.dispose();
      floorGrid.geometry.dispose();
      if (Array.isArray(floorGrid.material)) {
        floorGrid.material.forEach((m) => m.dispose());
      } else {
        floorGrid.material.dispose();
      }
      renderer.dispose();
      rendererRef.current = null;
      sceneRef.current = null;
      meshRef.current = null;
      controlsRef.current = null;
    };
  }, []);

  const fitCameraToModel = useCallback(() => {
    const camera = cameraRef.current;
    const controls = controlsRef.current;
    if (!camera || !controls) return;
    const maxDim = Math.max(voxelModel.sizeX, voxelModel.sizeY, voxelModel.sizeZ, 12);
    const fovRad = (camera.fov * Math.PI) / 180;
    const dist = (maxDim / (2 * Math.tan(fovRad / 2))) * 1.55;
    const cy = voxelModel.sizeY * 0.48;
    camera.position.set(dist * 0.62, cy + dist * 0.32, dist * 0.78);
    controls.target.set(0, cy, 0);
    controls.update();
  }, [voxelModel.sizeX, voxelModel.sizeY, voxelModel.sizeZ]);

  useEffect(() => {
    const mesh = meshRef.current;
    if (!mesh) return;
    mesh.geometry = geometry;
  }, [geometry]);

  useEffect(() => {
    fitCameraToModel();
  }, [fitCameraToModel, frameTrigger, deferredResolution]);

  useEffect(() => {
    if (controlsRef.current) {
      controlsRef.current.autoRotate = autoRotate;
    }
  }, [autoRotate]);

  useEffect(() => {
    if (gridRef.current) {
      gridRef.current.visible = showFloorGrid;
    }
  }, [showFloorGrid]);

  useEffect(() => {
    const mat = meshRef.current?.material;
    if (mat instanceof THREE.MeshStandardMaterial) {
      mat.roughness = roughness;
      mat.wireframe = wireframe;
      mat.needsUpdate = true;
    }
  }, [roughness, wireframe]);

  const handleUploadFiles = useCallback(
    async (fileList: FileList | File[], forceAppend: boolean) => {
      const files = Array.from(fileList).filter((f) => f.type.startsWith('image/'));
      if (files.length === 0) {
        notify('Selecciona una o más imágenes (PNG, JPG, WebP)');
        return;
      }

      try {
        const loaded = await Promise.all(files.map(readImageFromFile));
        const shouldReplaceDemo = !forceAppend && views.every((v) => v.isDemo);
        const baseItems = shouldReplaceDemo ? [] : views;
        const usedAngles = new Set<ViewAngle>(baseItems.map((v) => v.angle));

        const added: ReferenceViewItem[] = loaded.map(({ img, name }) => {
          const angle = inferAngleFromFilename(name, usedAngles);
          usedAngles.add(angle);
          return {
            id: makeViewId(),
            source: img,
            label: name,
            angle,
            flipX: false,
            offsetX: 0,
            offsetY: 0,
            overrideMask: null,
            isDemo: false,
          };
        });

        const nextViews = [...baseItems, ...added];
        if (shouldReplaceDemo) setCustomBgColor(null);
        setImportedMeshRoot(null);
        setImportedMeshName('');
        setViews(nextViews);
        setResolution((r) => (r < 48 ? 64 : r));
        if (hasDepthAngle(nextViews)) {
          setMode('multi-view');
          setCarvingMode('soft-sdf');
          if (nextViews.length >= 4) setSoftConsensus(true);
        }
        setFrameTrigger((t) => t + 1);
        notify(
          added.length === 1
            ? `Vista agregada: ${added[0].label} (${ANGLE_SHORT_MAP[added[0].angle]})`
            : `${added.length} ángulos cargados para tallado 3D`
        );
      } catch {
        notify('No se pudo leer una o más imágenes');
      }
    },
    [views, notify]
  );

  const handleImportMeshFile = async (file: File) => {
    try {
      const obj = await loadThreeObjectFromFile(file);
      setImportedMeshRoot(obj);
      setImportedMeshName(file.name);
      setResolution((r) => (r < 48 ? 64 : r));
      setFrameTrigger((t) => t + 1);
      notify(`Modelo 3D cargado para voxelizar: ${file.name}`);
    } catch {
      notify('No se pudo leer el modelo 3D (.GLB, .GLTF o .OBJ)');
    }
  };

  const selectSinglePreset = (preset: DemoPresetId, label: string, recommendedMode: VoxelMode, res = 24) => {
    setCustomBgColor(null);
    setImportedMeshRoot(null);
    setImportedMeshName('');
    setCropTop(0);
    setCropSides(0);
    setCropBottom(0);
    setViews([
      {
        id: makeViewId(),
        source: createDemoReferenceCanvas(preset),
        label: `Preset: ${label}`,
        angle: 'front',
        flipX: false,
        offsetX: 0,
        offsetY: 0,
        overrideMask: null,
        isDemo: true,
      },
    ]);
    setResolution(res);
    setMode(recommendedMode);
    setFrameTrigger((t) => t + 1);
  };

  const selectDemoMultiView = () => {
    setCustomBgColor(null);
    setImportedMeshRoot(null);
    setImportedMeshName('');
    setCropTop(0);
    setCropSides(0);
    setCropBottom(0);
    const demoSet = createDemoMultiViewSet();
    setViews(
      demoSet.map((d) => ({
        id: makeViewId(),
        source: d.canvas,
        label: d.label,
        angle: d.angle,
        flipX: false,
        offsetX: 0,
        offsetY: 0,
        overrideMask: null,
        isDemo: true,
      }))
    );
    setResolution(24);
    setMode('multi-view');
    setCarvingMode('strict');
    setSoftConsensus(false);
    setHullTolerance(0);
    setHullRounding(0.2);
    setFrameTrigger((t) => t + 1);
    notify('Demo 4 Vistas cargada (Frente, Perfil Izq., Atrás, Perfil Der.)');
  };

  const updateViewAngle = (id: string, angle: ViewAngle) => {
    setViews((prev) => prev.map((v) => (v.id === id ? { ...v, angle } : v)));
  };

  const nudgeViewOffset = (id: string, dx: number, dy: number) => {
    setViews((prev) =>
      prev.map((v) =>
        v.id === id
          ? {
              ...v,
              offsetX: dx === 0 && dy === 0 ? 0 : Math.max(-24, Math.min(24, v.offsetX + dx)),
              offsetY: dx === 0 && dy === 0 ? 0 : Math.max(-24, Math.min(24, v.offsetY + dy)),
            }
          : v
      )
    );
  };

  const toggleViewFlipX = (id: string) => {
    setViews((prev) => prev.map((v) => (v.id === id ? { ...v, flipX: !v.flipX } : v)));
  };

  const removeView = (id: string) => {
    setViews((prev) => (prev.length <= 1 ? prev : prev.filter((v) => v.id !== id)));
  };

  const handleClearViews = () => {
    selectSinglePreset('hero', 'Personaje', 'volumetric', 24);
    notify('Vistas reiniciadas al preset inicial');
  };

  const handlePickBg = useCallback(
    (rgb: RGB) => {
      setCustomBgColor(rgb);
      setRemoveBackground(true);
      notify(`Fondo seleccionado: ${rgbToHex(rgb)}`);
    },
    [notify]
  );

  const handleExportGlb = async () => {
    if (!meshRef.current || voxelModel.voxels.length === 0) return;
    try {
      await exportVoxelGlb(meshRef.current, `modelo-voxel-${mode}-${deferredResolution}px.glb`);
      notify('Modelo 3D .GLB exportado (Godot / Unity / Blender)');
    } catch {
      notify('No se pudo exportar el archivo .GLB');
    }
  };

  const handleExportObj = () => {
    if (voxelModel.voxels.length === 0) return;
    exportVoxelObj(geometry, `modelo-voxel-${mode}-${deferredResolution}px.obj`);
    notify('Modelo 3D .OBJ exportado con colores por vértice');
  };

  const handleExportVox = () => {
    if (voxelModel.voxels.length === 0) return;
    exportVoxelMagicaVox(voxelModel, `modelo-voxel-${mode}-${deferredResolution}px.vox`);
    notify('Archivo .VOX exportado para MagicaVoxel');
  };

  const handleExportSnapshot = () => {
    const renderer = rendererRef.current;
    const scene = sceneRef.current;
    const camera = cameraRef.current;
    if (!renderer || !scene || !camera) return;
    const prevGrid = gridRef.current?.visible ?? false;
    if (gridRef.current) gridRef.current.visible = false;
    renderer.render(scene, camera);
    downloadCanvasPng(renderer.domElement, `render-voxel-3d-${mode}.png`);
    if (gridRef.current) gridRef.current.visible = prevGrid;
    notify('Render 3D PNG transparente guardado');
  };

  const handleExportTurnaroundSheet = () => {
    const renderer = rendererRef.current;
    const mesh = meshRef.current;
    if (!renderer || !mesh || voxelModel.voxels.length === 0) return;
    const { sheetCanvas } = renderVoxelTurnaroundCanvases(renderer, mesh, voxelModel, {
      nativeSize: turnaroundNativeSize,
      integerScale: turnaroundScale,
    });
    downloadCanvasPng(
      sheetCanvas,
      `turnaround-4vistas-${turnaroundNativeSize}px@${turnaroundScale}x.png`
    );
    notify(
      `Hoja Turnaround Hi-Bit exportada (${turnaroundNativeSize * 4 * turnaroundScale}×${turnaroundNativeSize * turnaroundScale}px)`
    );
  };

  const handleExportTurnaroundSeparate = () => {
    const renderer = rendererRef.current;
    const mesh = meshRef.current;
    if (!renderer || !mesh || voxelModel.voxels.length === 0) return;
    const labels: Record<TurnaroundAngle, string> = {
      front: 'frente',
      right: 'derecha',
      back: 'atras',
      left: 'izquierda',
    };
    const { views: outViews } = renderVoxelTurnaroundCanvases(renderer, mesh, voxelModel, {
      nativeSize: turnaroundNativeSize,
      integerScale: turnaroundScale,
    });
    outViews.forEach((v, idx) => {
      window.setTimeout(() => {
        downloadCanvasPng(
          v.canvas,
          `vista-${labels[v.angle]}-${turnaroundNativeSize}px@${turnaroundScale}x.png`
        );
      }, idx * 120);
    });
    notify(`Descargando 4 vistas separadas (${turnaroundNativeSize}px @ ${turnaroundScale}× Nearest)`);
  };

  const activeBgHex = detectedBg ? rgbToHex(detectedBg) : null;
  const activeDepthCarving = hasDepthAngle(views);

  return (
    <div className="tool-workspace-grid">
      {/* Left column: Multi-angle references & Sculpting settings */}
      <aside className="panel" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <h3 className="panel-title" style={{ margin: 0 }}>
            Referencias ({views.length})
          </h3>
          {views.length > 1 && (
            <button
              type="button"
              className="btn"
              style={{ padding: '3px 7px', fontSize: 10 }}
              onClick={handleClearViews}
            >
              Limpiar vistas
            </button>
          )}
        </div>

        <div
          className={`dropzone-box ${isDragging ? 'dragging' : ''}`}
          onClick={() => mainInputRef.current?.click()}
          onDragOver={(e) => {
            e.preventDefault();
            setIsDragging(true);
          }}
          onDragLeave={() => setIsDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setIsDragging(false);
            if (e.dataTransfer.files?.length) {
              void handleUploadFiles(e.dataTransfer.files, false);
            }
          }}
        >
          <div
            style={{
              width: 38,
              height: 38,
              borderRadius: 8,
              background: 'var(--accent-soft)',
              color: 'var(--accent-hover)',
              display: 'grid',
              placeItems: 'center',
              flexShrink: 0,
            }}
          >
            <Upload size={18} />
          </div>
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: 12, fontWeight: 600 }}>Subir 1 o varias imágenes</div>
            <div style={{ fontSize: 10, color: 'var(--text-muted)', marginTop: 2, lineHeight: 1.3 }}>
              Arrastra varios ángulos a la vez (frente, perfil, atrás, arriba) · PNG, JPG o WebP
            </div>
          </div>
          <input
            ref={mainInputRef}
            type="file"
            accept="image/*"
            multiple
            style={{ display: 'none' }}
            onChange={(e) => {
              if (e.target.files?.length) {
                void handleUploadFiles(e.target.files, false);
              }
              e.target.value = '';
            }}
          />
        </div>

        <div className="views-list">
          {views.map((view) => (
            <div key={view.id} className="view-card">
              <ViewThumbnail sampled={sampledById.get(view.id)} onPickBg={handlePickBg} />
              <div className="view-card-body">
                <div className="view-card-top">
                  <span className="view-card-name" title={view.label}>
                    {view.label}
                  </span>
                </div>
                <div className="view-card-controls">
                  <select
                    className="field-select"
                    value={view.angle}
                    onChange={(e) => updateViewAngle(view.id, e.target.value as ViewAngle)}
                  >
                    {VIEW_ANGLE_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className={`btn btn-icon ${view.overrideMask ? 'btn-active' : ''}`}
                    style={{ padding: 5 }}
                    onClick={() => setEditingMaskViewId(view.id)}
                    title="Editar máscara manual (Borrar / Restaurar / Varita)"
                  >
                    <Wand2 size={12} />
                  </button>
                  <button
                    type="button"
                    className={`btn btn-icon ${view.flipX ? 'btn-active' : ''}`}
                    style={{ padding: 5 }}
                    onClick={() => toggleViewFlipX(view.id)}
                    title="Voltear horizontalmente"
                  >
                    <FlipHorizontal2 size={12} />
                  </button>
                  <button
                    type="button"
                    className="btn btn-icon"
                    style={{ padding: 5 }}
                    onClick={() => removeView(view.id)}
                    disabled={views.length <= 1}
                    title="Eliminar vista"
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
                {views.length >= 2 && (
                  <div className="view-nudge-row">
                    <span>Ajuste:</span>
                    <button
                      type="button"
                      className="view-nudge-btn"
                      onClick={() => nudgeViewOffset(view.id, -2, 0)}
                      title="Mover silueta a la izquierda"
                    >
                      ←
                    </button>
                    <button
                      type="button"
                      className="view-nudge-btn"
                      onClick={() => nudgeViewOffset(view.id, 2, 0)}
                      title="Mover silueta a la derecha"
                    >
                      →
                    </button>
                    <button
                      type="button"
                      className="view-nudge-btn"
                      onClick={() => nudgeViewOffset(view.id, 0, 2)}
                      title="Mover silueta arriba"
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      className="view-nudge-btn"
                      onClick={() => nudgeViewOffset(view.id, 0, -2)}
                      title="Mover silueta abajo"
                    >
                      ↓
                    </button>
                    <button
                      type="button"
                      className="view-nudge-btn mono"
                      onClick={() => nudgeViewOffset(view.id, 0, 0)}
                      title="Reiniciar ajuste a (0, 0)"
                      style={{ marginLeft: 'auto' }}
                    >
                      {view.offsetX},{view.offsetY}
                    </button>
                  </div>
                )}
              </div>
            </div>
          ))}
        </div>

        <button
          type="button"
          className="btn"
          style={{ width: '100%' }}
          onClick={() => appendInputRef.current?.click()}
        >
          <ImagePlus size={14} /> Agregar otro ángulo
        </button>
        <input
          ref={appendInputRef}
          type="file"
          accept="image/*"
          multiple
          style={{ display: 'none' }}
          onChange={(e) => {
            if (e.target.files?.length) {
              void handleUploadFiles(e.target.files, true);
            }
            e.target.value = '';
          }}
        />

        <button
          type="button"
          className={`btn ${importedMeshRoot ? 'btn-active' : ''}`}
          style={{ width: '100%', fontSize: 11 }}
          onClick={() => meshInputRef.current?.click()}
        >
          <Box size={13} /> Importar 3D (.GLB / .OBJ → Pixel 3D)
        </button>
        <input
          ref={meshInputRef}
          type="file"
          accept=".glb,.gltf,.obj"
          style={{ display: 'none' }}
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) void handleImportMeshFile(file);
            e.target.value = '';
          }}
        />

        {importedMeshRoot && (
          <div className="angle-status-pill" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, marginBottom: 0 }}>
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              <strong>3D:</strong> {importedMeshName}
            </span>
            <button
              type="button"
              className="btn"
              style={{ padding: '2px 6px', fontSize: 10, flexShrink: 0 }}
              onClick={() => {
                setImportedMeshRoot(null);
                setImportedMeshName('');
              }}
            >
              Volver a 2D
            </button>
          </div>
        )}

        <div style={{ fontSize: 10, color: 'var(--text-muted)', marginTop: -4 }}>
          <Pipette size={10} style={{ verticalAlign: 'middle' }} /> Toca una miniatura para marcar su color de fondo
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 5 }}>
          <button
            type="button"
            className="btn"
            style={{ padding: '5px 2px', fontSize: 10 }}
            onClick={() => selectSinglePreset('hero', 'Personaje', 'volumetric', 24)}
          >
            Héroe
          </button>
          <button
            type="button"
            className="btn"
            style={{ padding: '5px 2px', fontSize: 10 }}
            onClick={() => selectSinglePreset('potion', 'Poción', 'lathe', 24)}
          >
            Poción
          </button>
          <button
            type="button"
            className="btn"
            style={{ padding: '5px 2px', fontSize: 10 }}
            onClick={() => selectSinglePreset('sword', 'Espada', 'extrude', 24)}
          >
            Espada
          </button>
          <button
            type="button"
            className="btn"
            style={{ padding: '5px 2px', fontSize: 10 }}
            onClick={() => selectSinglePreset('slime', 'Slime', 'volumetric', 24)}
          >
            Slime
          </button>
        </div>

        <button
          type="button"
          className="btn btn-active"
          style={{ width: '100%', fontSize: 11 }}
          onClick={selectDemoMultiView}
        >
          <Box size={13} /> Probar Demo 4 Vistas (0° / 90° / 180° / 270°)
        </button>

        <div style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: 12 }}>
          <h3 className="panel-title">Esculpido 3D</h3>

          <div className="field-group">
            <label className="field-label">Modo de volumen</label>
            <select
              className="field-select"
              value={mode}
              onChange={(e) => setMode(e.target.value as VoxelMode)}
            >
              {(Object.keys(MODE_LABELS) as VoxelMode[]).map((k) => (
                <option key={k} value={k}>
                  {MODE_LABELS[k].title}
                </option>
              ))}
            </select>
            <span style={{ fontSize: 11, color: 'var(--text-muted)', lineHeight: 1.35 }}>
              {MODE_LABELS[mode].hint}
            </span>
          </div>

          {mode === 'multi-view' && (
            <>
              <div className="angle-status-pill">
                {activeDepthCarving ? (
                  <>
                    <strong>{views.length} ángulos activos:</strong>{' '}
                    {views.map((v) => ANGLE_SHORT_MAP[v.angle]).join(', ')}
                  </>
                ) : (
                  <>
                    Agrega una vista lateral (Derecha / Izquierda), diagonal o Arriba para tallar profundidad real; mientras tanto usa volumen automático.
                  </>
                )}
              </div>

              <div className="field-group">
                <label className="field-label">Modo de tallado</label>
                <select
                  className="field-select"
                  value={carvingMode}
                  onChange={(e) => setCarvingMode(e.target.value as CarvingMode)}
                >
                  <option value="soft-sdf">Tallado Suave SDF (Recomendado IA / fotos)</option>
                  <option value="strict">Intersección Estricta (Hojas exactas)</option>
                </select>
              </div>

              <div className="field-group">
                <label className="field-label">
                  <span>Tolerancia de alineación</span>
                  <span className="mono">{hullTolerance} px</span>
                </label>
                <input
                  type="range"
                  className="field-range"
                  min={0}
                  max={2}
                  step={1}
                  value={hullTolerance}
                  onChange={(e) => setHullTolerance(Number(e.target.value))}
                />
              </div>

              <div className="field-group">
                <label className="field-label">
                  <span>Suavizado de esquinas</span>
                  <span className="mono">{Math.round(hullRounding * 100)}%</span>
                </label>
                <input
                  type="range"
                  className="field-range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={hullRounding}
                  onChange={(e) => setHullRounding(Number(e.target.value))}
                />
              </div>

              {views.length >= 4 && (
                <label className="checkbox-row" style={{ marginBottom: 8 }}>
                  <input
                    type="checkbox"
                    checked={softConsensus}
                    onChange={(e) => setSoftConsensus(e.target.checked)}
                  />
                  <span>Consenso flexible ({views.length - 1} de {views.length} vistas)</span>
                </label>
              )}

              <label className="checkbox-row" style={{ marginBottom: 10 }}>
                <input
                  type="checkbox"
                  checked={alignBySpine}
                  onChange={(e) => setAlignBySpine(e.target.checked)}
                />
                <span>Alinear por eje del torso</span>
              </label>
            </>
          )}

          <div className="field-group">
            <label className="field-label">
              <span>Resolución Voxel</span>
              <span className="mono">
                {resolution}×{resolution}
              </span>
            </label>
            <input
              type="range"
              className="field-range"
              min={16}
              max={128}
              step={4}
              value={resolution}
              onChange={(e) => setResolution(Number(e.target.value))}
            />
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(5, 1fr)', gap: 4, marginTop: 4 }}>
              {QUICK_RESOLUTIONS.map((resOpt) => (
                <button
                  key={resOpt}
                  type="button"
                  className={`btn ${resolution === resOpt ? 'btn-active' : ''}`}
                  style={{ padding: '4px 2px', fontSize: 10 }}
                  onClick={() => setResolution(resOpt)}
                >
                  {resOpt}
                </button>
              ))}
            </div>
          </div>

          {mode === 'volumetric' && (
            <>
              <div className="field-group">
                <label className="field-label">Estilo de volumen</label>
                <select
                  className="field-select"
                  value={shapeStyle}
                  onChange={(e) => setShapeStyle(e.target.value as VoxelShapeStyle)}
                >
                  <option value="chibi-voxel">Voxel / Chibi (Caras nítidas)</option>
                  <option value="organic">Orgánico / Redondo</option>
                </select>
              </div>

              <div className="field-group">
                <label className="field-label">
                  <span>Volumen / Redondez 3D</span>
                  <span className="mono">{Math.round(volumeFactor * 100)}%</span>
                </label>
                <input
                  type="range"
                  className="field-range"
                  min={0.3}
                  max={1.4}
                  step={0.05}
                  value={volumeFactor}
                  onChange={(e) => setVolumeFactor(Number(e.target.value))}
                />
              </div>

              <div className="field-group">
                <label className="field-label">
                  <span>Relieve de detalles</span>
                  <span className="mono">{Math.round(reliefStrength * 100)}%</span>
                </label>
                <input
                  type="range"
                  className="field-range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={reliefStrength}
                  onChange={(e) => setReliefStrength(Number(e.target.value))}
                />
              </div>

              <label className="checkbox-row" style={{ marginBottom: 8 }}>
                <input
                  type="checkbox"
                  checked={cleanBack}
                  onChange={(e) => setCleanBack(e.target.checked)}
                />
                <span>Espalda limpia (envuelve cabello/ropa atrás)</span>
              </label>
            </>
          )}

          {(mode === 'inflate' || mode === 'extrude' || mode === 'relief') && (
            <div className="field-group">
              <label className="field-label">
                <span>Profundidad / Grosor</span>
                <span className="mono">{depth} vox</span>
              </label>
              <input
                type="range"
                className="field-range"
                min={1}
                max={32}
                value={depth}
                onChange={(e) => setDepth(Number(e.target.value))}
              />
            </div>
          )}

          <div style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: 10, marginTop: 4 }}>
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={removeBackground}
                onChange={(e) => setRemoveBackground(e.target.checked)}
              />
              <span>Quitar fondo automáticamente</span>
            </label>

            {removeBackground && (
              <>
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    marginTop: 8,
                    fontSize: 11,
                    color: 'var(--text-secondary)',
                  }}
                >
                  <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    Fondo detectado:
                    {activeBgHex ? (
                      <span
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 4,
                          padding: '1px 6px',
                          borderRadius: 4,
                          background: 'var(--bg-canvas)',
                          border: '1px solid var(--border-subtle)',
                        }}
                      >
                        <span
                          style={{
                            width: 10,
                            height: 10,
                            borderRadius: 2,
                            background: activeBgHex,
                            display: 'inline-block',
                          }}
                        />
                        <span className="mono">{activeBgHex}</span>
                      </span>
                    ) : (
                      <span style={{ color: 'var(--text-muted)' }}>
                        {detectedBgKind === 'checkerboard' ? 'Cuadrícula' : 'Transparente'}
                      </span>
                    )}
                    {detectedBgKind === 'checkerboard' && activeBgHex && (
                      <span style={{ fontSize: 10, color: 'var(--accent-hover)' }}>(cuadrícula)</span>
                    )}
                  </span>
                  {customBgColor && (
                    <button
                      type="button"
                      className="btn"
                      style={{ padding: '2px 6px', fontSize: 10 }}
                      onClick={() => setCustomBgColor(null)}
                    >
                      Auto
                    </button>
                  )}
                </div>

                <div className="field-group" style={{ marginTop: 8 }}>
                  <label className="field-label">
                    <span>Tolerancia de fondo</span>
                    <span className="mono">{bgTolerance}</span>
                  </label>
                  <input
                    type="range"
                    className="field-range"
                    min={8}
                    max={110}
                    value={bgTolerance}
                    onChange={(e) => setBgTolerance(Number(e.target.value))}
                  />
                </div>

                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={globalChromaKey}
                    onChange={(e) => setGlobalChromaKey(e.target.checked)}
                  />
                  <span>Recortar huecos internos (chroma key)</span>
                </label>
              </>
            )}

            <label className="checkbox-row" style={{ marginTop: 8 }}>
              <input
                type="checkbox"
                checked={isolateSubject}
                onChange={(e) => setIsolateSubject(e.target.checked)}
              />
              <span>Aislar sujeto principal (limpiar bordes/ruido)</span>
            </label>

            <div style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: 10, marginTop: 10 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
                <span style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-secondary)', display: 'flex', alignItems: 'center', gap: 5 }}>
                  <Crop size={12} /> Recorte de marco / escena
                </span>
                <div style={{ display: 'flex', gap: 4 }}>
                  <button
                    type="button"
                    className="btn"
                    style={{ padding: '2px 6px', fontSize: 10 }}
                    onClick={() => {
                      setCropTop(14);
                      setCropSides(5);
                      setCropBottom(0);
                    }}
                    title="Quitar título superior (14%) y marcos laterales (5%)"
                  >
                    Marco
                  </button>
                  <button
                    type="button"
                    className="btn"
                    style={{ padding: '2px 6px', fontSize: 10 }}
                    onClick={() => {
                      setCropTop(0);
                      setCropSides(0);
                      setCropBottom(0);
                    }}
                  >
                    0%
                  </button>
                </div>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 6 }}>
                <div>
                  <div style={{ fontSize: 10, color: 'var(--text-muted)', display: 'flex', justifyContent: 'space-between' }}>
                    <span>Arr.</span>
                    <span className="mono">{cropTop}%</span>
                  </div>
                  <input type="range" className="field-range" min={0} max={35} value={cropTop} onChange={(e) => setCropTop(Number(e.target.value))} />
                </div>
                <div>
                  <div style={{ fontSize: 10, color: 'var(--text-muted)', display: 'flex', justifyContent: 'space-between' }}>
                    <span>Lad.</span>
                    <span className="mono">{cropSides}%</span>
                  </div>
                  <input type="range" className="field-range" min={0} max={35} value={cropSides} onChange={(e) => setCropSides(Number(e.target.value))} />
                </div>
                <div>
                  <div style={{ fontSize: 10, color: 'var(--text-muted)', display: 'flex', justifyContent: 'space-between' }}>
                    <span>Aba.</span>
                    <span className="mono">{cropBottom}%</span>
                  </div>
                  <input type="range" className="field-range" min={0} max={35} value={cropBottom} onChange={(e) => setCropBottom(Number(e.target.value))} />
                </div>
              </div>
            </div>

            <label className="checkbox-row" style={{ marginTop: 8 }}>
              <input
                type="checkbox"
                checked={useStudioPalette}
                onChange={(e) => setUseStudioPalette(e.target.checked)}
              />
              <span>Adaptar a la paleta del Estudio</span>
            </label>

            {mode === 'relief' && (
              <label className="checkbox-row" style={{ marginTop: 8 }}>
                <input
                  type="checkbox"
                  checked={mirrorBack}
                  onChange={(e) => setMirrorBack(e.target.checked)}
                />
                <span>Relieve simétrico (doble cara)</span>
              </label>
            )}
          </div>
        </div>
      </aside>

      {/* Center column: Interactive Three.js 3D Viewport */}
      <section className="panel" style={{ padding: 12, display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
          <span className="panel-title" style={{ margin: 0 }}>
            <Box size={14} /> Visor Voxel 3D Interactivo
          </span>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <button
              type="button"
              className={`btn ${autoRotate ? 'btn-active' : ''}`}
              onClick={() => setAutoRotate((v) => !v)}
              title="Auto-rotación"
            >
              <RotateCw size={13} /> Rotar
            </button>
            <button
              type="button"
              className={`btn ${showFloorGrid ? 'btn-active' : ''}`}
              onClick={() => setShowFloorGrid((v) => !v)}
              title="Mostrar cuadrícula de suelo"
            >
              <Grid3x3 size={13} /> Suelo
            </button>
            <button type="button" className="btn" onClick={fitCameraToModel} title="Centrar cámara">
              <RotateCcw size={13} /> Centrar
            </button>
          </div>
        </div>

        <div className="voxel-viewport-shell">
          <div ref={viewportRef} className="voxel-viewport-canvas" />
          <div className="voxel-stats-bar">
            <span>
              Vóxeles:{' '}
              <strong className="mono">
                {voxelModel.voxels.length.toLocaleString()} / {voxelModel.totalVoxelCount.toLocaleString()}
              </strong>
            </span>
            <span>
              Triángulos: <strong className="mono">{triangleCount.toLocaleString()}</strong>
            </span>
            <span>
              Tamaño:{' '}
              <strong className="mono">
                {voxelModel.sizeX}×{voxelModel.sizeY}×{voxelModel.sizeZ}
              </strong>
            </span>
          </div>
        </div>

        <div style={{ fontSize: 11, color: 'var(--text-muted)', textAlign: 'center' }}>
          Arrastra para orbitar · Pellizca / rueda para zoom · Malla optimizada sin caras ocultas
        </div>
      </section>

      {/* Right column: Hi-Bit Style, Material & Exports */}
      <aside className="panel" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <div>
          <h3 className="panel-title">
            <Sparkles size={13} /> Acabado Hi-Bit (32-Bit)
          </h3>

          <label className="checkbox-row" style={{ marginBottom: 10 }}>
            <input
              type="checkbox"
              checked={hiBitEnabled}
              onChange={(e) => setHiBitEnabled(e.target.checked)}
              disabled={useStudioPalette}
            />
            <span>Paleta unificada + Hue-Shift</span>
          </label>

          {hiBitEnabled && !useStudioPalette && (
            <>
              <div className="field-group">
                <label className="field-label">
                  <span>Colores compartidos</span>
                  <span className="mono">{hiBitColors}</span>
                </label>
                <input
                  type="range"
                  className="field-range"
                  min={12}
                  max={64}
                  step={4}
                  value={hiBitColors}
                  onChange={(e) => setHiBitColors(Number(e.target.value))}
                />
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 4, marginTop: 4 }}>
                  {[16, 24, 32, 48].map((cnt) => (
                    <button
                      key={cnt}
                      type="button"
                      className={`btn ${hiBitColors === cnt ? 'btn-active' : ''}`}
                      style={{ padding: '4px 2px', fontSize: 10 }}
                      onClick={() => setHiBitColors(cnt)}
                    >
                      {cnt}
                    </button>
                  ))}
                </div>
              </div>

              <div className="field-group">
                <label className="field-label">
                  <span>Hue-Shift (Frío / Cálido)</span>
                  <span className="mono">{Math.round(hiBitHueShift * 100)}%</span>
                </label>
                <input
                  type="range"
                  className="field-range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={hiBitHueShift}
                  onChange={(e) => setHiBitHueShift(Number(e.target.value))}
                />
              </div>

              <div className="field-group">
                <label className="field-label">Dithering controlado</label>
                <select
                  className="field-select"
                  value={ditherMode}
                  onChange={(e) => setDitherMode(e.target.value as DitherMode)}
                >
                  <option value="none">Sin dithering (Limpio)</option>
                  <option value="bayer2">Bayer 2×2 (Sutil Hi-Bit)</option>
                  <option value="bayer4">Bayer 4×4 (Textura clásica)</option>
                </select>
              </div>

              {ditherMode !== 'none' && (
                <div className="field-group">
                  <label className="field-label">
                    <span>Intensidad dithering</span>
                    <span className="mono">{Math.round(ditherStrength * 100)}%</span>
                  </label>
                  <input
                    type="range"
                    className="field-range"
                    min={0.05}
                    max={0.8}
                    step={0.05}
                    value={ditherStrength}
                    onChange={(e) => setDitherStrength(Number(e.target.value))}
                  />
                </div>
              )}
            </>
          )}
        </div>

        <div style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: 12 }}>
          <h3 className="panel-title">Estilo y Material</h3>

          <div className="field-group">
            <label className="field-label">
              <span>Separación de bloques</span>
              <span className="mono">{voxelScale >= 0.995 ? 'Sólido' : `${Math.round(voxelScale * 100)}%`}</span>
            </label>
            <input
              type="range"
              className="field-range"
              min={0.88}
              max={1.0}
              step={0.02}
              value={voxelScale}
              onChange={(e) => setVoxelScale(Number(e.target.value))}
            />
          </div>

          <div className="field-group">
            <label className="field-label">
              <span>Sombreado lateral</span>
              <span className="mono">{Math.round(sideShade * 100)}%</span>
            </label>
            <input
              type="range"
              className="field-range"
              min={0}
              max={0.35}
              step={0.05}
              value={sideShade}
              onChange={(e) => setSideShade(Number(e.target.value))}
            />
          </div>

          <div className="field-group">
            <label className="field-label">
              <span>Rugosidad (Roughness)</span>
              <span className="mono">{roughness.toFixed(2)}</span>
            </label>
            <input
              type="range"
              className="field-range"
              min={0.15}
              max={1.0}
              step={0.05}
              value={roughness}
              onChange={(e) => setRoughness(Number(e.target.value))}
            />
          </div>

          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={wireframe}
              onChange={(e) => setWireframe(e.target.checked)}
            />
            <span>Vista alambre (Wireframe)</span>
          </label>
        </div>

        <div style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: 12 }}>
          <h3 className="panel-title">
            <Layers size={13} /> Turnaround 4 Vistas (Hi-Bit)
          </h3>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6, marginBottom: 8 }}>
            <div className="field-group" style={{ marginBottom: 0 }}>
              <label className="field-label">Lienzo nativo</label>
              <select
                className="field-select"
                value={turnaroundNativeSize}
                onChange={(e) => setTurnaroundNativeSize(Number(e.target.value))}
              >
                <option value={128}>128×128 (Boss)</option>
                <option value={256}>256×256 (Hi-Bit)</option>
                <option value={320}>320×320 (Óptimo)</option>
                <option value={384}>384×384 (Detalle)</option>
              </select>
            </div>
            <div className="field-group" style={{ marginBottom: 0 }}>
              <label className="field-label">Escala entera</label>
              <select
                className="field-select"
                value={turnaroundScale}
                onChange={(e) => setTurnaroundScale(Number(e.target.value))}
              >
                <option value={1}>1× (Nativo)</option>
                <option value={2}>2× (Nearest)</option>
                <option value={3}>3× (Nearest)</option>
                <option value={4}>4× (Nearest)</option>
              </select>
            </div>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <button
              type="button"
              className="btn btn-primary"
              onClick={handleExportTurnaroundSheet}
              disabled={voxelModel.voxels.length === 0}
            >
              <Download size={14} /> Hoja Turnaround 4 Vistas (PNG)
            </button>
            <button
              type="button"
              className="btn"
              onClick={handleExportTurnaroundSeparate}
              disabled={voxelModel.voxels.length === 0}
            >
              <Download size={14} /> 4 Vistas Separadas (PNG)
            </button>
          </div>
        </div>

        <div style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: 12 }}>
          <h3 className="panel-title">Exportar Modelo 3D</h3>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <button
              type="button"
              className="btn btn-primary"
              onClick={handleExportGlb}
              disabled={voxelModel.voxels.length === 0}
            >
              <Download size={14} /> Exportar .GLB (Godot / Unity / Blender)
            </button>
            <button
              type="button"
              className="btn"
              onClick={handleExportVox}
              disabled={voxelModel.voxels.length === 0}
            >
              <Download size={14} /> Exportar .VOX (MagicaVoxel)
            </button>
            <button
              type="button"
              className="btn"
              onClick={handleExportObj}
              disabled={voxelModel.voxels.length === 0}
            >
              <Download size={14} /> Exportar .OBJ (Vertex Color)
            </button>
            <button
              type="button"
              className="btn"
              onClick={handleExportSnapshot}
              disabled={voxelModel.voxels.length === 0}
            >
              <Camera size={14} /> Captura 3D (PNG Transparente)
            </button>
          </div>
          <p style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 10, marginBottom: 0, lineHeight: 1.45 }}>
            Consejo: sube vistas de <strong>Frente, Derecha, Atrás e Izquierda</strong> (o prueba la <strong>Demo 4 Vistas</strong>) y sube la resolución a <strong>64–128</strong> para un modelo 3D mucho más fiel.
          </p>
        </div>
      </aside>

      {editingMaskViewId && (() => {
        const targetView = views.find((v) => v.id === editingMaskViewId);
        if (!targetView) return null;
        return (
          <MaskEditorModal
            source={targetView.source}
            label={targetView.label}
            cropMargins={cropMargins}
            sampleOptions={sampleOpts}
            initialMask={targetView.overrideMask}
            onSave={(mask) => {
              setViews((prev) =>
                prev.map((v) => (v.id === targetView.id ? { ...v, overrideMask: mask } : v))
              );
              notify(mask ? `Máscara aplicada a ${targetView.label}` : `Máscara reiniciada en ${targetView.label}`);
            }}
            onClose={() => setEditingMaskViewId(null)}
          />
        );
      })()}
    </div>
  );
}
