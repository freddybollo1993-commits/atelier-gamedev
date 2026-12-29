import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import {
  Box,
  Camera,
  Download,
  Grid3x3,
  ImagePlus,
  Pipette,
  RotateCcw,
  RotateCw,
  Trash2,
  Upload,
} from 'lucide-react';
import type { StudioContextProps } from '../../core/types';
import { rgbToHex, type RGB } from '../../core/color';
import { downloadCanvasPng } from '../../core/export';
import {
  buildVoxelGeometry,
  buildVoxelsFromReference,
  createDemoReferenceCanvas,
  exportVoxelGlb,
  exportVoxelMagicaVox,
  exportVoxelObj,
  sampleImageToPixelMatrix,
  type DemoPresetId,
  type SampledImage,
  type VoxelMode,
  type VoxelShapeStyle,
} from '../../core/voxelizer';

const QUICK_RESOLUTIONS = [32, 48, 64, 96, 128];

const MODE_LABELS: Record<VoxelMode, { title: string; hint: string }> = {
  volumetric: {
    title: 'Volumen 3D Real (Personaje / Objeto)',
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
  'dual-view': {
    title: 'Frente + Perfil (2 Vistas)',
    hint: 'Cruza una imagen frontal y otra lateral para tallar el volumen real exacto.',
  },
};

function drawSampledPreview(canvas: HTMLCanvasElement, sampled: SampledImage): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const { width, height, pixels } = sampled;
  const cellW = canvas.width / width;
  const cellH = canvas.height / height;
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const c = pixels[y * width + x];
      if (c) {
        ctx.fillStyle = `rgb(${c.r}, ${c.g}, ${c.b})`;
        ctx.fillRect(Math.floor(x * cellW), Math.floor(y * cellH), Math.ceil(cellW), Math.ceil(cellH));
      }
    }
  }
}

export function VoxelForgeTool({ activePalette, notify }: StudioContextProps) {
  const [frontSource, setFrontSource] = useState<HTMLImageElement | HTMLCanvasElement>(() =>
    createDemoReferenceCanvas('hero')
  );
  const [frontLabel, setFrontLabel] = useState<string>('Preset: Personaje');
  const [sideSource, setSideSource] = useState<HTMLImageElement | HTMLCanvasElement | null>(null);
  const [sideLabel, setSideLabel] = useState<string>('');
  const [backSource, setBackSource] = useState<HTMLImageElement | HTMLCanvasElement | null>(null);
  const [backLabel, setBackLabel] = useState<string>('');

  const [mode, setMode] = useState<VoxelMode>('volumetric');
  const [shapeStyle, setShapeStyle] = useState<VoxelShapeStyle>('chibi-voxel');
  const [resolution, setResolution] = useState<number>(64);
  const [volumeFactor, setVolumeFactor] = useState<number>(0.75);
  const [reliefStrength, setReliefStrength] = useState<number>(0.45);
  const [depth, setDepth] = useState<number>(12);
  const [removeBackground, setRemoveBackground] = useState<boolean>(true);
  const [bgTolerance, setBgTolerance] = useState<number>(48);
  const [customBgColor, setCustomBgColor] = useState<RGB | null>(null);
  const [globalChromaKey, setGlobalChromaKey] = useState<boolean>(false);
  const [cleanBack, setCleanBack] = useState<boolean>(true);
  const [useStudioPalette, setUseStudioPalette] = useState<boolean>(false);
  const [mirrorBack, setMirrorBack] = useState<boolean>(true);
  const [sideShade, setSideShade] = useState<number>(0.12);

  const [voxelScale, setVoxelScale] = useState<number>(1.0);
  const [roughness, setRoughness] = useState<number>(0.65);
  const [autoRotate, setAutoRotate] = useState<boolean>(true);
  const [showFloorGrid, setShowFloorGrid] = useState<boolean>(true);
  const [wireframe, setWireframe] = useState<boolean>(false);
  const [isDraggingFront, setIsDraggingFront] = useState<boolean>(false);
  const [frameTrigger, setFrameTrigger] = useState<number>(0);

  // Defer heavy numeric sliders so mobile dragging remains responsive
  const deferredResolution = useDeferredValue(resolution);
  const deferredVolumeFactor = useDeferredValue(volumeFactor);
  const deferredReliefStrength = useDeferredValue(reliefStrength);
  const deferredDepth = useDeferredValue(depth);
  const deferredBgTolerance = useDeferredValue(bgTolerance);

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const frontPreviewRef = useRef<HTMLCanvasElement | null>(null);
  const sidePreviewRef = useRef<HTMLCanvasElement | null>(null);
  const backPreviewRef = useRef<HTMLCanvasElement | null>(null);
  const frontInputRef = useRef<HTMLInputElement | null>(null);
  const sideInputRef = useRef<HTMLInputElement | null>(null);
  const backInputRef = useRef<HTMLInputElement | null>(null);

  const rendererRef = useRef<THREE.WebGLRenderer | null>(null);
  const sceneRef = useRef<THREE.Scene | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const controlsRef = useRef<OrbitControls | null>(null);
  const meshRef = useRef<THREE.Mesh | null>(null);
  const gridRef = useRef<THREE.GridHelper | null>(null);

  const { sampledFront, sampledSide, sampledBack, voxelModel } = useMemo(() => {
    const sampleOpts = {
      removeBackground,
      bgTolerance: deferredBgTolerance,
      customBgColor,
      globalChromaKey,
      useStudioPalette,
      studioPalette: activePalette,
    };

    const sFront = sampleImageToPixelMatrix(frontSource, deferredResolution, sampleOpts);
    const sSide = sideSource ? sampleImageToPixelMatrix(sideSource, deferredResolution, sampleOpts) : null;
    const sBack = backSource
      ? sampleImageToPixelMatrix(backSource, deferredResolution, {
          ...sampleOpts,
          customBgColor: null,
        })
      : null;

    const model = buildVoxelsFromReference(sFront, sSide, sBack, {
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
      useStudioPalette,
      studioPalette: activePalette,
      cleanBack,
      mirrorBack,
      sideShade,
    });

    return { sampledFront: sFront, sampledSide: sSide, sampledBack: sBack, voxelModel: model };
  }, [
    frontSource,
    sideSource,
    backSource,
    deferredResolution,
    deferredDepth,
    deferredVolumeFactor,
    shapeStyle,
    deferredReliefStrength,
    mode,
    removeBackground,
    deferredBgTolerance,
    customBgColor,
    globalChromaKey,
    useStudioPalette,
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

  useEffect(() => {
    if (frontPreviewRef.current) {
      drawSampledPreview(frontPreviewRef.current, sampledFront);
    }
  }, [sampledFront]);

  useEffect(() => {
    if (sidePreviewRef.current && sampledSide) {
      drawSampledPreview(sidePreviewRef.current, sampledSide);
    }
  }, [sampledSide]);

  useEffect(() => {
    if (backPreviewRef.current && sampledBack) {
      drawSampledPreview(backPreviewRef.current, sampledBack);
    }
  }, [sampledBack]);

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

    const hemi = new THREE.HemisphereLight(0xf1f5ff, 0x26293d, 1.15);
    scene.add(hemi);

    const keyLight = new THREE.DirectionalLight(0xffffff, 1.55);
    keyLight.position.set(36, 56, 42);
    scene.add(keyLight);

    const fillLight = new THREE.DirectionalLight(0xfff7ed, 0.55);
    fillLight.position.set(0, -10, 28);
    scene.add(fillLight);

    const rimLight = new THREE.DirectionalLight(0xa5b4fc, 0.9);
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

  const loadImageFile = useCallback(
    (file: File, target: 'front' | 'side' | 'back') => {
      if (!file.type.startsWith('image/')) {
        notify('Por favor selecciona un archivo de imagen (PNG, JPG, WebP)');
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        const img = new Image();
        img.onload = () => {
          if (target === 'front') {
            setCustomBgColor(null);
            setFrontSource(img);
            setFrontLabel(file.name);
            setResolution((r) => (r < 48 ? 64 : r));
            setFrameTrigger((t) => t + 1);
            notify(`Referencia cargada: ${file.name}`);
          } else if (target === 'side') {
            setSideSource(img);
            setSideLabel(file.name);
            setMode('dual-view');
            setFrameTrigger((t) => t + 1);
            notify(`Referencia lateral cargada: ${file.name}`);
          } else {
            setBackSource(img);
            setBackLabel(file.name);
            notify(`Vista trasera cargada: ${file.name}`);
          }
        };
        img.src = String(reader.result);
      };
      reader.readAsDataURL(file);
    },
    [notify]
  );

  const handlePickBgFromPreview = (e: React.MouseEvent<HTMLCanvasElement>) => {
    e.stopPropagation();
    const rect = e.currentTarget.getBoundingClientRect();
    const x = Math.floor(((e.clientX - rect.left) / rect.width) * sampledFront.width);
    const y = Math.floor(((e.clientY - rect.top) / rect.height) * sampledFront.height);
    const picked = sampledFront.pixels[y * sampledFront.width + x];
    if (picked) {
      setCustomBgColor({ r: picked.r, g: picked.g, b: picked.b });
      setRemoveBackground(true);
      notify(`Fondo seleccionado: ${rgbToHex(picked)}`);
    }
  };

  const selectPreset = (preset: DemoPresetId, label: string, recommendedMode: VoxelMode, res = 24) => {
    setCustomBgColor(null);
    setFrontSource(createDemoReferenceCanvas(preset));
    setFrontLabel(`Preset: ${label}`);
    setSideSource(null);
    setSideLabel('');
    setBackSource(null);
    setBackLabel('');
    setResolution(res);
    setMode(recommendedMode);
    setFrameTrigger((t) => t + 1);
  };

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

  const activeBgHex = sampledFront.detectedBg ? rgbToHex(sampledFront.detectedBg) : null;

  return (
    <div className="tool-workspace-grid">
      {/* Left column: Reference image & Sculpting settings */}
      <aside className="panel" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <h3 className="panel-title">Imagen de Referencia</h3>

        <div
          className={`dropzone-box ${isDraggingFront ? 'dragging' : ''}`}
          onClick={() => frontInputRef.current?.click()}
          onDragOver={(e) => {
            e.preventDefault();
            setIsDraggingFront(true);
          }}
          onDragLeave={() => setIsDraggingFront(false)}
          onDrop={(e) => {
            e.preventDefault();
            setIsDraggingFront(false);
            const file = e.dataTransfer.files?.[0];
            if (file) loadImageFile(file, 'front');
          }}
        >
          <canvas
            ref={frontPreviewRef}
            width={88}
            height={88}
            className="checkerboard"
            title="Haz clic en un píxel de fondo para eliminarlo"
            onClick={handlePickBgFromPreview}
            style={{
              borderRadius: 6,
              imageRendering: 'pixelated',
              border: '1px solid var(--border-subtle)',
              cursor: 'crosshair',
              flexShrink: 0,
            }}
          />
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: 12, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 5 }}>
              <Upload size={13} /> Subir imagen
            </div>
            <div
              style={{
                fontSize: 11,
                color: 'var(--text-muted)',
                marginTop: 3,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
              title={frontLabel}
            >
              {frontLabel}
            </div>
            <div style={{ fontSize: 10, color: 'var(--text-muted)', marginTop: 3 }}>
              <Pipette size={10} style={{ verticalAlign: 'middle' }} /> Toca el preview para marcar color de fondo
            </div>
          </div>
          <input
            ref={frontInputRef}
            type="file"
            accept="image/*"
            style={{ display: 'none' }}
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) loadImageFile(file, 'front');
              e.target.value = '';
            }}
          />
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 5 }}>
          <button
            type="button"
            className="btn"
            style={{ padding: '6px 3px', fontSize: 11 }}
            onClick={() => selectPreset('hero', 'Personaje', 'volumetric', 24)}
          >
            Héroe
          </button>
          <button
            type="button"
            className="btn"
            style={{ padding: '6px 3px', fontSize: 11 }}
            onClick={() => selectPreset('potion', 'Poción', 'lathe', 24)}
          >
            Poción
          </button>
          <button
            type="button"
            className="btn"
            style={{ padding: '6px 3px', fontSize: 11 }}
            onClick={() => selectPreset('sword', 'Espada', 'extrude', 24)}
          >
            Espada
          </button>
          <button
            type="button"
            className="btn"
            style={{ padding: '6px 3px', fontSize: 11 }}
            onClick={() => selectPreset('slime', 'Slime', 'volumetric', 24)}
          >
            Slime
          </button>
        </div>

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

          {mode === 'dual-view' && (
            <div className="field-group">
              <label className="field-label">
                <span>Vista lateral (Perfil)</span>
                {sideSource && (
                  <button
                    type="button"
                    className="btn btn-icon"
                    style={{ padding: 2 }}
                    onClick={() => {
                      setSideSource(null);
                      setSideLabel('');
                    }}
                    title="Quitar vista lateral"
                  >
                    <Trash2 size={12} />
                  </button>
                )}
              </label>
              <button
                type="button"
                className="btn"
                style={{ width: '100%', justifyContent: 'flex-start', gap: 10 }}
                onClick={() => sideInputRef.current?.click()}
              >
                {sideSource ? (
                  <canvas
                    ref={sidePreviewRef}
                    width={32}
                    height={32}
                    className="checkerboard"
                    style={{ borderRadius: 4, imageRendering: 'pixelated' }}
                  />
                ) : (
                  <ImagePlus size={15} />
                )}
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {sideLabel || 'Cargar imagen lateral...'}
                </span>
              </button>
              <input
                ref={sideInputRef}
                type="file"
                accept="image/*"
                style={{ display: 'none' }}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) loadImageFile(file, 'side');
                  e.target.value = '';
                }}
              />
            </div>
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

              <div className="field-group">
                <label className="field-label">
                  <span>Vista trasera opcional (Espalda)</span>
                  {backSource && (
                    <button
                      type="button"
                      className="btn btn-icon"
                      style={{ padding: 2 }}
                      onClick={() => {
                        setBackSource(null);
                        setBackLabel('');
                      }}
                      title="Quitar vista trasera"
                    >
                      <Trash2 size={12} />
                    </button>
                  )}
                </label>
                <button
                  type="button"
                  className="btn"
                  style={{ width: '100%', justifyContent: 'flex-start', gap: 10 }}
                  onClick={() => backInputRef.current?.click()}
                >
                  {backSource ? (
                    <canvas
                      ref={backPreviewRef}
                      width={28}
                      height={28}
                      className="checkerboard"
                      style={{ borderRadius: 4, imageRendering: 'pixelated' }}
                    />
                  ) : (
                    <ImagePlus size={14} />
                  )}
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 11 }}>
                    {backLabel || 'Cargar imagen trasera...'}
                  </span>
                </button>
                <input
                  ref={backInputRef}
                  type="file"
                  accept="image/*"
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) loadImageFile(file, 'back');
                    e.target.value = '';
                  }}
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
                      <span style={{ color: 'var(--text-muted)' }}>Transparente</span>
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

      {/* Right column: Material & 3D Engine Exports */}
      <aside className="panel" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <div>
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

        <div style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: 14 }}>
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
            Consejo: sube la resolución a <strong>96</strong> o <strong>128</strong> para máximo detalle, y activa <strong>Recortar huecos internos</strong> si tu imagen tiene fondo entre brazos y torso.
          </p>
        </div>
      </aside>
    </div>
  );
}
