import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Blend,
  Circle,
  Copy,
  Download,
  Eraser,
  Eye,
  EyeOff,
  FlipHorizontal2,
  FlipVertical2,
  Grid3x3,
  Layers,
  Layers2,
  Merge,
  Minus,
  PaintBucket,
  Pause,
  Pencil,
  Pipette,
  Play,
  Plus,
  Redo2,
  Sparkles,
  Square,
  SunMoon,
  Trash2,
  Undo2,
  Upload,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type { StudioContextProps } from '../../core/types';
import { clamp, shiftColorHiBit } from '../../core/color';
import { downloadCanvasPng, downloadTextFile } from '../../core/export';
import {
  applyAutoOutline,
  applyStrokePixel,
  blitPackedToCanvas,
  cloneFrames,
  compositeLayers,
  constrainBoxSquare,
  createEmptyBuffer,
  createEmptyLayer,
  createPixelUid,
  createStarterBuffer,
  drawBresenhamLine,
  drawEllipsePoints,
  drawRectPoints,
  flipPixelBufferH,
  flipPixelBufferV,
  floodFillBuffer,
  hexToPacked,
  importImageToHiBitBuffer,
  packedToHex,
  resizePixelBuffer,
  shiftPixelBuffer,
  snapLineEndpoint,
  stampBrush,
  type BrushShape,
  type DitherPattern,
  type PixelFrame,
  type PixelLayer,
} from '../../core/pixelCanvas';

type DrawTool =
  | 'pencil'
  | 'eraser'
  | 'line'
  | 'rect'
  | 'ellipse'
  | 'fill'
  | 'eyedropper'
  | 'dither'
  | 'shade'
  | 'aa';

interface HistorySnapshot {
  width: number;
  height: number;
  frames: PixelFrame[];
  activeFrameIdx: number;
  activeLayerIdx: number;
  isTurnaround: boolean;
}

interface ResolutionPreset {
  label: string;
  w: number;
  h: number;
}

const RESOLUTION_GROUPS: { group: string; items: ResolutionPreset[] }[] = [
  {
    group: 'Clásico / Sprites',
    items: [
      { label: '8 × 8 (Ícono mini)', w: 8, h: 8 },
      { label: '16 × 16 (Clásico 16px)', w: 16, h: 16 },
      { label: '24 × 24 (RPG / Top-Down)', w: 24, h: 24 },
      { label: '32 × 32 (Detallado)', w: 32, h: 32 },
      { label: '64 × 64 (Personaje HD)', w: 64, h: 64 },
    ],
  },
  {
    group: 'Bosses / Criaturas Hi-Bit (128–256)',
    items: [
      { label: '128 × 128 (Boss base)', w: 128, h: 128 },
      { label: '192 × 192 (Criatura grande)', w: 192, h: 192 },
      { label: '256 × 256 (Boss máx. / Retrato base)', w: 256, h: 256 },
    ],
  },
  {
    group: 'Retratos / Ilustraciones Hi-Bit (256–512)',
    items: [
      { label: '320 × 320 (Óptimo texturas)', w: 320, h: 320 },
      { label: '384 × 384 (Óptimo detalle)', w: 384, h: 384 },
      { label: '512 × 512 (Ilustración máx.)', w: 512, h: 512 },
    ],
  },
  {
    group: 'Base de Juego Web (16:9)',
    items: [
      { label: '320 × 180 (Base retro 16:9)', w: 320, h: 180 },
      { label: '480 × 270 (Base indie 16:9)', w: 480, h: 270 },
      { label: '640 × 360 (Base Hi-Bit 16:9)', w: 640, h: 360 },
    ],
  },
];

function classifyResolution(w: number, h: number): string {
  if (
    (w === 320 && h === 180) ||
    (w === 480 && h === 270) ||
    (w === 640 && h === 360)
  ) {
    return 'Base Juego 16:9';
  }
  const maxDim = Math.max(w, h);
  const minDim = Math.min(w, h);
  if (w === h && minDim >= 256 && maxDim <= 512) return 'Retrato / Ilustración Hi-Bit';
  if (w === h && minDim >= 128 && maxDim <= 256) return 'Boss / Criatura Hi-Bit';
  if (maxDim <= 64) return 'Sprite Clásico';
  return 'Personalizado';
}

function defaultZoomForDimensions(w: number, h: number): number {
  const maxFit = Math.min(Math.floor(512 / Math.max(1, w)), Math.floor(480 / Math.max(1, h)));
  return clamp(maxFit, 1, 24);
}

function createInitialFrame(width: number, height: number): PixelFrame {
  return {
    id: createPixelUid('frame'),
    name: '#1',
    layers: [
      {
        id: createPixelUid('layer'),
        name: 'Base',
        visible: true,
        opacity: 1,
        data: createStarterBuffer(width, height),
      },
    ],
  };
}

function createEmptyFrame(width: number, height: number, name: string): PixelFrame {
  return {
    id: createPixelUid('frame'),
    name,
    layers: [createEmptyLayer(width, height, 'Capa 1')],
  };
}

function drawCompositeToCanvas(
  canvas: HTMLCanvasElement,
  compositeBuf: Uint32Array,
  width: number,
  height: number,
  options?: {
    showGrid?: boolean;
    onionBuf?: Uint32Array | null;
    overlayBuf?: Uint32Array | null;
    offscreen?: HTMLCanvasElement;
  }
): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const cw = canvas.width;
  const ch = canvas.height;
  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0, 0, cw, ch);

  const off = options?.offscreen ?? document.createElement('canvas');

  if (options?.onionBuf && options.onionBuf.length === width * height) {
    blitPackedToCanvas(off, options.onionBuf, width, height);
    ctx.save();
    ctx.globalAlpha = 0.24;
    ctx.drawImage(off, 0, 0, cw, ch);
    ctx.restore();
  }

  blitPackedToCanvas(off, compositeBuf, width, height);
  ctx.drawImage(off, 0, 0, cw, ch);

  if (options?.overlayBuf && options.overlayBuf.length === width * height) {
    blitPackedToCanvas(off, options.overlayBuf, width, height);
    ctx.drawImage(off, 0, 0, cw, ch);
  }

  const cellW = cw / width;
  const cellH = ch / height;
  if (options?.showGrid && cellW >= 5 && cellH >= 5) {
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = 1; x < width; x++) {
      const px = Math.round(x * cellW) + 0.5;
      ctx.moveTo(px, 0);
      ctx.lineTo(px, ch);
    }
    for (let y = 1; y < height; y++) {
      const py = Math.round(y * cellH) + 0.5;
      ctx.moveTo(0, py);
      ctx.lineTo(cw, py);
    }
    ctx.stroke();
  }
}

function FrameThumbnail({
  frame,
  width,
  height,
  active,
  onSelect,
}: {
  frame: PixelFrame;
  width: number;
  height: number;
  active: boolean;
  onSelect: () => void;
}) {
  const ref = useRef<HTMLCanvasElement | null>(null);
  const offRef = useRef<HTMLCanvasElement | null>(null);

  const thumbSize = useMemo(() => {
    const scale = Math.min(56 / Math.max(1, width), 44 / Math.max(1, height));
    return {
      tw: Math.max(16, Math.round(width * scale)),
      th: Math.max(16, Math.round(height * scale)),
    };
  }, [width, height]);

  useEffect(() => {
    if (!ref.current) return;
    if (!offRef.current) offRef.current = document.createElement('canvas');
    const comp = compositeLayers(frame.layers, width, height);
    drawCompositeToCanvas(ref.current, comp, width, height, {
      offscreen: offRef.current,
    });
  }, [frame, width, height, thumbSize.tw, thumbSize.th]);

  return (
    <button type="button" className={`frame-thumb ${active ? 'active' : ''}`} onClick={onSelect}>
      <canvas
        ref={ref}
        width={thumbSize.tw}
        height={thumbSize.th}
        className="checkerboard"
        style={{
          width: thumbSize.tw,
          height: thumbSize.th,
          borderRadius: 4,
          imageRendering: 'pixelated',
        }}
      />
      <span
        style={{
          fontSize: 10,
          color: 'var(--text-secondary)',
          maxWidth: 60,
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
        }}
      >
        {frame.name}
      </span>
    </button>
  );
}

export function PixelEditorTool({
  activeColor,
  setActiveColor,
  setActivePalette,
  notify,
}: StudioContextProps) {
  const [width, setWidth] = useState<number>(16);
  const [height, setHeight] = useState<number>(16);
  const [draftW, setDraftW] = useState<string>('16');
  const [draftH, setDraftH] = useState<string>('16');
  const [preserveOnResize, setPreserveOnResize] = useState<boolean>(true);
  const [zoom, setZoom] = useState<number>(() => defaultZoomForDimensions(16, 16));

  const [frames, setFrames] = useState<PixelFrame[]>(() => [createInitialFrame(16, 16)]);
  const [activeFrameIdx, setActiveFrameIdx] = useState<number>(0);
  const [activeLayerIdx, setActiveLayerIdx] = useState<number>(0);
  const [isTurnaround, setIsTurnaround] = useState<boolean>(false);

  const [tool, setTool] = useState<DrawTool>('pencil');
  const [brushSize, setBrushSize] = useState<number>(1);
  const [brushShape, setBrushShape] = useState<BrushShape>('circle');
  const [shapeFilled, setShapeFilled] = useState<boolean>(false);
  const [ditherPattern, setDitherPattern] = useState<DitherPattern>('bayer2');
  const [ditherDensity, setDitherDensity] = useState<number>(0.5);
  const [shadeMode, setShadeMode] = useState<'shadow' | 'highlight'>('shadow');
  const [mirrorX, setMirrorX] = useState<boolean>(false);
  const [mirrorY, setMirrorY] = useState<boolean>(false);
  const [showGrid, setShowGrid] = useState<boolean>(true);
  const [onionSkin, setOnionSkin] = useState<boolean>(true);
  const [exportScale, setExportScale] = useState<number>(4);

  const [importRemoveBg, setImportRemoveBg] = useState<boolean>(true);
  const [importMaxColors, setImportMaxColors] = useState<number>(32);

  const [history, setHistory] = useState<HistorySnapshot[]>([]);
  const [redoStack, setRedoStack] = useState<HistorySnapshot[]>([]);

  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [fps, setFps] = useState<number>(6);
  const [previewFrameIdx, setPreviewFrameIdx] = useState<number>(0);

  const mainCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const previewCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const offscreenCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const importInputRef = useRef<HTMLInputElement | null>(null);

  const isDrawingRef = useRef<boolean>(false);
  const strokeSnapshotRef = useRef<HistorySnapshot | null>(null);
  const workingBufferRef = useRef<Uint32Array | null>(null);
  const visitedMaskRef = useRef<Uint8Array | null>(null);
  const colorCacheRef = useRef<Map<number, number> | null>(null);
  const lastPointRef = useRef<[number, number] | null>(null);
  const shapeStartRef = useRef<[number, number] | null>(null);
  const shapePreviewBufRef = useRef<Uint32Array | null>(null);

  if (!offscreenCanvasRef.current && typeof document !== 'undefined') {
    offscreenCanvasRef.current = document.createElement('canvas');
  }

  const safeFrameIdx = clamp(activeFrameIdx, 0, Math.max(0, frames.length - 1));
  const activeFrame = frames[safeFrameIdx] ?? frames[0];
  const safeLayerIdx = clamp(activeLayerIdx, 0, Math.max(0, activeFrame.layers.length - 1));
  const activeLayer = activeFrame.layers[safeLayerIdx] ?? activeFrame.layers[0];

  const activeColorPacked = useMemo(() => hexToPacked(activeColor), [activeColor]);

  // Live 5-tone Hi-Bit Hue-Shift Ramp derived from activeColor
  const liveRamp = useMemo(
    () => [
      { label: 'Sombra -2', hex: shiftColorHiBit(activeColor, 'shadow', 0.56) },
      { label: 'Sombra -1', hex: shiftColorHiBit(activeColor, 'shadow', 0.28) },
      { label: 'Base', hex: activeColor },
      { label: 'Luz +1', hex: shiftColorHiBit(activeColor, 'highlight', 0.28) },
      { label: 'Luz +2', hex: shiftColorHiBit(activeColor, 'highlight', 0.56) },
    ],
    [activeColor]
  );

  const currentComposite = useMemo(
    () => compositeLayers(activeFrame.layers, width, height),
    [activeFrame, width, height]
  );

  const ghostComposite = useMemo(() => {
    if (!onionSkin) return null;
    const refIdx = isTurnaround && safeFrameIdx > 0 ? 0 : safeFrameIdx - 1;
    if (refIdx < 0 || !frames[refIdx]) return null;
    return compositeLayers(frames[refIdx].layers, width, height);
  }, [onionSkin, isTurnaround, safeFrameIdx, frames, width, height]);

  const canvasW = width * zoom;
  const canvasH = height * zoom;

  const isIntegerPreview = width <= 200 && height <= 160;
  const previewIntScale = isIntegerPreview
    ? Math.max(1, Math.min(Math.floor(200 / width), Math.floor(150 / height)))
    : 1;
  const previewCanvasW = isIntegerPreview ? width * previewIntScale : width;
  const previewCanvasH = isIntegerPreview ? height * previewIntScale : height;

  const resBadge = classifyResolution(width, height);
  const presetValue = useMemo(() => {
    for (const grp of RESOLUTION_GROUPS) {
      if (grp.items.some((it) => it.w === width && it.h === height)) {
        return `${width}x${height}`;
      }
    }
    return 'custom';
  }, [width, height]);

  const totalLayersAll = useMemo(
    () => Math.max(1, frames.reduce((acc, f) => acc + f.layers.length, 0)),
    [frames]
  );
  const maxHistory = clamp(
    Math.floor(24_000_000 / Math.max(1, width * height * 4 * totalLayersAll)),
    5,
    35
  );

  const captureSnapshot = useCallback(
    (): HistorySnapshot => ({
      width,
      height,
      frames: cloneFrames(frames),
      activeFrameIdx: safeFrameIdx,
      activeLayerIdx: safeLayerIdx,
      isTurnaround,
    }),
    [width, height, frames, safeFrameIdx, safeLayerIdx, isTurnaround]
  );

  const pushHistory = useCallback(
    (snapshot: HistorySnapshot) => {
      setHistory((prev) => [...prev.slice(-(maxHistory - 1)), snapshot]);
      setRedoStack([]);
    },
    [maxHistory]
  );

  const applySnapshot = useCallback((snap: HistorySnapshot) => {
    setWidth(snap.width);
    setHeight(snap.height);
    setDraftW(String(snap.width));
    setDraftH(String(snap.height));
    setFrames(snap.frames);
    setActiveFrameIdx(clamp(snap.activeFrameIdx, 0, Math.max(0, snap.frames.length - 1)));
    const targetFrame =
      snap.frames[clamp(snap.activeFrameIdx, 0, Math.max(0, snap.frames.length - 1))];
    setActiveLayerIdx(
      clamp(snap.activeLayerIdx, 0, Math.max(0, (targetFrame?.layers.length ?? 1) - 1))
    );
    setIsTurnaround(snap.isTurnaround);
  }, []);

  const handleUndo = useCallback(() => {
    if (history.length === 0) return;
    const prevSnap = history[history.length - 1];
    setRedoStack((r) => [...r.slice(-(maxHistory - 1)), captureSnapshot()]);
    setHistory((h) => h.slice(0, -1));
    applySnapshot(prevSnap);
  }, [history, maxHistory, captureSnapshot, applySnapshot]);

  const handleRedo = useCallback(() => {
    if (redoStack.length === 0) return;
    const nextSnap = redoStack[redoStack.length - 1];
    setHistory((h) => [...h.slice(-(maxHistory - 1)), captureSnapshot()]);
    setRedoStack((r) => r.slice(0, -1));
    applySnapshot(nextSnap);
  }, [redoStack, maxHistory, captureSnapshot, applySnapshot]);

  // Render main canvas
  useEffect(() => {
    if (!mainCanvasRef.current) return;
    drawCompositeToCanvas(mainCanvasRef.current, currentComposite, width, height, {
      showGrid,
      onionBuf: ghostComposite,
      offscreen: offscreenCanvasRef.current ?? undefined,
    });
  }, [currentComposite, ghostComposite, width, height, zoom, showGrid]);

  // Animation loop
  useEffect(() => {
    if (!isPlaying || frames.length <= 1) {
      setPreviewFrameIdx(safeFrameIdx);
      return;
    }
    const timer = window.setInterval(() => {
      setPreviewFrameIdx((prev) => (prev + 1) % frames.length);
    }, Math.max(40, Math.round(1000 / fps)));
    return () => window.clearInterval(timer);
  }, [isPlaying, fps, frames.length, safeFrameIdx]);

  // Render preview canvas
  useEffect(() => {
    if (!previewCanvasRef.current) return;
    const targetFrame = frames[previewFrameIdx % frames.length] ?? activeFrame;
    const comp = compositeLayers(targetFrame.layers, width, height);
    drawCompositeToCanvas(previewCanvasRef.current, comp, width, height, {
      offscreen: offscreenCanvasRef.current ?? undefined,
    });
  }, [frames, previewFrameIdx, activeFrame, width, height, previewCanvasW, previewCanvasH]);

  // Keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLSelectElement ||
        e.target instanceof HTMLTextAreaElement
      ) {
        return;
      }
      const key = e.key.toLowerCase();
      if ((e.ctrlKey || e.metaKey) && key === 'z') {
        e.preventDefault();
        if (e.shiftKey) handleRedo();
        else handleUndo();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && key === 'y') {
        e.preventDefault();
        handleRedo();
        return;
      }
      if (key === 'b') setTool('pencil');
      else if (key === 'e') setTool('eraser');
      else if (key === 'l') setTool('line');
      else if (key === 'r') setTool('rect');
      else if (key === 'c') setTool('ellipse');
      else if (key === 'g') setTool('fill');
      else if (key === 'i') setTool('eyedropper');
      else if (key === 'd') setTool('dither');
      else if (key === 's') setTool('shade');
      else if (key === 'a') setTool('aa');
      else if (e.key === '[') setBrushSize((s) => clamp(s - 1, 1, 16));
      else if (e.key === ']') setBrushSize((s) => clamp(s + 1, 1, 16));
      else if (e.key === '+' || e.key === '=') setZoom((z) => clamp(z + 1, 1, 32));
      else if (e.key === '-') setZoom((z) => clamp(z - 1, 1, 32));
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleUndo, handleRedo]);

  const withSymmetry = useCallback(
    (x: number, y: number, fn: (px: number, py: number) => void) => {
      fn(x, y);
      if (mirrorX) fn(width - 1 - x, y);
      if (mirrorY) fn(x, height - 1 - y);
      if (mirrorX && mirrorY) fn(width - 1 - x, height - 1 - y);
    },
    [mirrorX, mirrorY, width, height]
  );

  const renderWorkingPreview = useCallback(
    (workingBuf: Uint32Array, overlayBuf: Uint32Array | null = null) => {
      if (!mainCanvasRef.current) return;
      const previewLayers: PixelLayer[] = activeFrame.layers.map((l, idx) =>
        idx === safeLayerIdx ? { ...l, data: workingBuf } : l
      );
      const comp = compositeLayers(previewLayers, width, height);
      drawCompositeToCanvas(mainCanvasRef.current, comp, width, height, {
        showGrid,
        onionBuf: ghostComposite,
        overlayBuf,
        offscreen: offscreenCanvasRef.current ?? undefined,
      });
    },
    [activeFrame.layers, safeLayerIdx, width, height, showGrid, ghostComposite]
  );

  const stampToolAtPoint = useCallback(
    (buf: Uint32Array, x: number, y: number, shiftHeld: boolean): boolean => {
      if (
        tool !== 'pencil' &&
        tool !== 'eraser' &&
        tool !== 'dither' &&
        tool !== 'shade' &&
        tool !== 'aa'
      ) {
        return false;
      }

      const shadeDir = shiftHeld
        ? shadeMode === 'shadow'
          ? 'highlight'
          : 'shadow'
        : shadeMode;

      let changed = false;
      withSymmetry(x, y, (sx, sy) => {
        stampBrush(width, height, sx, sy, brushSize, brushShape, (px, py) => {
          const hit = applyStrokePixel(buf, width, height, px, py, {
            tool,
            activeColorHex: activeColor,
            activeColorPacked,
            ditherPattern,
            ditherDensity,
            shadeDirection: shadeDir,
            shadeStrength: 0.25,
            visitedMask: visitedMaskRef.current ?? undefined,
            colorCache: colorCacheRef.current ?? undefined,
          });
          if (hit) changed = true;
        });
      });
      return changed;
    },
    [
      tool,
      shadeMode,
      width,
      height,
      brushSize,
      brushShape,
      withSymmetry,
      activeColor,
      activeColorPacked,
      ditherPattern,
      ditherDensity,
    ]
  );

  const rasterizeShapeInto = useCallback(
    (
      buf: Uint32Array,
      start: [number, number],
      end: [number, number],
      shiftHeld: boolean
    ) => {
      buf.fill(0);
      const [x0, y0] = start;
      let [x1, y1] = end;
      if (shiftHeld) {
        if (tool === 'line') [x1, y1] = snapLineEndpoint(x0, y0, x1, y1);
        else if (tool === 'rect' || tool === 'ellipse')
          [x1, y1] = constrainBoxSquare(x0, y0, x1, y1);
      }

      const putPoint = (x: number, y: number) => {
        withSymmetry(x, y, (sx, sy) => {
          if (brushSize > 1 && !(shapeFilled && tool !== 'line')) {
            stampBrush(width, height, sx, sy, brushSize, brushShape, (px, py) => {
              buf[py * width + px] = activeColorPacked;
            });
          } else if (sx >= 0 && sy >= 0 && sx < width && sy < height) {
            buf[sy * width + sx] = activeColorPacked;
          }
        });
      };

      if (tool === 'line') {
        drawBresenhamLine(x0, y0, x1, y1, putPoint);
      } else if (tool === 'rect') {
        drawRectPoints(x0, y0, x1, y1, shapeFilled, putPoint);
      } else if (tool === 'ellipse') {
        drawEllipsePoints(x0, y0, x1, y1, shapeFilled, putPoint);
      }
    },
    [tool, withSymmetry, brushSize, brushShape, shapeFilled, width, height, activeColorPacked]
  );

  const getCellCoords = (e: React.PointerEvent<HTMLCanvasElement>): [number, number] => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = Math.floor(((e.clientX - rect.left) / rect.width) * width);
    const y = Math.floor(((e.clientY - rect.top) / rect.height) * height);
    return [x, y];
  };

  const commitActiveLayerBuffer = useCallback(
    (nextBuf: Uint32Array, snapshot: HistorySnapshot | null) => {
      if (snapshot) pushHistory(snapshot);
      setFrames((prev) =>
        prev.map((f, fIdx) =>
          fIdx === safeFrameIdx
            ? {
                ...f,
                layers: f.layers.map((l, lIdx) =>
                  lIdx === safeLayerIdx ? { ...l, data: nextBuf } : l
                ),
              }
            : f
        )
      );
    },
    [pushHistory, safeFrameIdx, safeLayerIdx]
  );

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const [x, y] = getCellCoords(e);
    if (x < 0 || y < 0 || x >= width || y >= height) return;

    if (tool === 'eyedropper') {
      const picked = packedToHex(currentComposite[y * width + x]);
      if (picked) {
        setActiveColor(picked);
        setTool('pencil');
        notify(`Color capturado: ${picked}`);
      }
      return;
    }

    if (!activeLayer.visible) {
      notify('La capa activa está oculta — actívala para dibujar');
      return;
    }

    if (tool === 'fill') {
      const snap = captureSnapshot();
      const nextBuf = new Uint32Array(activeLayer.data);
      if (floodFillBuffer(nextBuf, width, height, x, y, activeColorPacked)) {
        commitActiveLayerBuffer(nextBuf, snap);
      }
      return;
    }

    e.currentTarget.setPointerCapture(e.pointerId);
    isDrawingRef.current = true;
    strokeSnapshotRef.current = captureSnapshot();

    if (tool === 'line' || tool === 'rect' || tool === 'ellipse') {
      shapeStartRef.current = [x, y];
      const preview = createEmptyBuffer(width, height);
      shapePreviewBufRef.current = preview;
      rasterizeShapeInto(preview, [x, y], [x, y], e.shiftKey);
      if (mainCanvasRef.current) {
        drawCompositeToCanvas(mainCanvasRef.current, currentComposite, width, height, {
          showGrid,
          onionBuf: ghostComposite,
          overlayBuf: preview,
          offscreen: offscreenCanvasRef.current ?? undefined,
        });
      }
      return;
    }

    const working = new Uint32Array(activeLayer.data);
    workingBufferRef.current = working;
    lastPointRef.current = [x, y];
    visitedMaskRef.current =
      tool === 'shade' || tool === 'aa' ? new Uint8Array(width * height) : null;
    colorCacheRef.current =
      tool === 'shade' || tool === 'aa' ? new Map<number, number>() : null;

    if (stampToolAtPoint(working, x, y, e.shiftKey)) {
      renderWorkingPreview(working);
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!isDrawingRef.current) return;
    const [x, y] = getCellCoords(e);

    if (tool === 'line' || tool === 'rect' || tool === 'ellipse') {
      if (!shapeStartRef.current || !shapePreviewBufRef.current) return;
      const cx = clamp(x, 0, width - 1);
      const cy = clamp(y, 0, height - 1);
      rasterizeShapeInto(shapePreviewBufRef.current, shapeStartRef.current, [cx, cy], e.shiftKey);
      if (mainCanvasRef.current) {
        drawCompositeToCanvas(mainCanvasRef.current, currentComposite, width, height, {
          showGrid,
          onionBuf: ghostComposite,
          overlayBuf: shapePreviewBufRef.current,
          offscreen: offscreenCanvasRef.current ?? undefined,
        });
      }
      return;
    }

    if (!workingBufferRef.current || !lastPointRef.current) return;
    const [lx, ly] = lastPointRef.current;
    let changed = false;
    drawBresenhamLine(lx, ly, x, y, (px, py) => {
      if (stampToolAtPoint(workingBufferRef.current!, px, py, e.shiftKey)) {
        changed = true;
      }
    });
    lastPointRef.current = [x, y];
    if (changed) {
      renderWorkingPreview(workingBufferRef.current);
    }
  };

  const handlePointerUp = () => {
    if (!isDrawingRef.current) return;

    if (tool === 'line' || tool === 'rect' || tool === 'ellipse') {
      const overlay = shapePreviewBufRef.current;
      if (overlay) {
        const nextBuf = new Uint32Array(activeLayer.data);
        let anyChanged = false;
        for (let i = 0; i < overlay.length; i++) {
          if (overlay[i] !== 0) {
            nextBuf[i] = overlay[i];
            anyChanged = true;
          }
        }
        if (anyChanged) {
          commitActiveLayerBuffer(nextBuf, strokeSnapshotRef.current);
        }
      }
      shapeStartRef.current = null;
      shapePreviewBufRef.current = null;
      strokeSnapshotRef.current = null;
      isDrawingRef.current = false;
      return;
    }

    if (workingBufferRef.current) {
      commitActiveLayerBuffer(workingBufferRef.current, strokeSnapshotRef.current);
      workingBufferRef.current = null;
    }
    visitedMaskRef.current = null;
    colorCacheRef.current = null;
    lastPointRef.current = null;
    strokeSnapshotRef.current = null;
    isDrawingRef.current = false;
  };

  const applyNewDimensions = (newW: number, newH: number) => {
    const cw = clamp(Math.round(newW), 8, 640);
    const ch = clamp(Math.round(newH), 8, 512);
    setDraftW(String(cw));
    setDraftH(String(ch));
    if (cw === width && ch === height) return;

    pushHistory(captureSnapshot());
    const nextFrames: PixelFrame[] = frames.map((f) => ({
      ...f,
      layers: f.layers.map((l) => ({
        ...l,
        data: resizePixelBuffer(l.data, width, height, cw, ch, preserveOnResize),
      })),
    }));

    setWidth(cw);
    setHeight(ch);
    setZoom(defaultZoomForDimensions(cw, ch));
    setFrames(nextFrames);
    setIsPlaying(false);
    notify(
      `Lienzo ajustado a ${cw}×${ch}px (${classifyResolution(cw, ch)}${preserveOnResize ? ' · contenido conservado' : ''})`
    );
  };

  const handleInitTurnaround = () => {
    pushHistory(captureSnapshot());
    setFrames([
      createEmptyFrame(width, height, 'Frente'),
      createEmptyFrame(width, height, 'Derecha'),
      createEmptyFrame(width, height, 'Atrás'),
      createEmptyFrame(width, height, 'Izquierda'),
    ]);
    setIsTurnaround(true);
    setOnionSkin(true);
    setActiveFrameIdx(0);
    setActiveLayerIdx(0);
    setPreviewFrameIdx(0);
    setIsPlaying(false);
    notify('Plantilla Turnaround (4 Vistas) lista — Frame 1 sirve de guía fantasma');
  };

  const handleImportImageHiBit = (file: File) => {
    if (!file.type.startsWith('image/')) {
      notify('Selecciona una imagen (PNG, JPG o WebP)');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const { buffer, paletteHex } = importImageToHiBitBuffer(img, width, height, {
          removeBackground: importRemoveBg,
          bgTolerance: 42,
          maxColors: importMaxColors,
          hueShiftStrength: 0.32,
          ditherMode: 'bayer2',
          ditherStrength: 0.28,
        });
        commitActiveLayerBuffer(buffer, captureSnapshot());
        notify(
          `Imagen importada a Hi-Bit (${width}×${height}px, ${paletteHex.length} colores)`
        );
      };
      img.src = String(reader.result);
    };
    reader.readAsDataURL(file);
  };

  // Quick canvas finishing actions on active layer
  const transformActiveLayer = (
    fn: (buf: Uint32Array) => Uint32Array,
    label: string
  ) => {
    if (!activeLayer.visible) {
      notify('La capa activa está oculta — actívala para modificar');
      return;
    }
    const nextBuf = fn(activeLayer.data);
    commitActiveLayerBuffer(nextBuf, captureSnapshot());
    notify(label);
  };

  // Layer actions
  const handleAddLayer = () => {
    pushHistory(captureSnapshot());
    const nextLayer = createEmptyLayer(
      width,
      height,
      `Capa ${activeFrame.layers.length + 1}`
    );
    setFrames((prev) =>
      prev.map((f, idx) =>
        idx === safeFrameIdx ? { ...f, layers: [...f.layers, nextLayer] } : f
      )
    );
    setActiveLayerIdx(activeFrame.layers.length);
  };

  const handleDuplicateLayer = () => {
    pushHistory(captureSnapshot());
    const copy: PixelLayer = {
      id: createPixelUid('layer'),
      name: `${activeLayer.name} copia`,
      visible: activeLayer.visible,
      opacity: activeLayer.opacity,
      data: new Uint32Array(activeLayer.data),
    };
    setFrames((prev) =>
      prev.map((f, idx) => {
        if (idx !== safeFrameIdx) return f;
        const layers = [...f.layers];
        layers.splice(safeLayerIdx + 1, 0, copy);
        return { ...f, layers };
      })
    );
    setActiveLayerIdx(safeLayerIdx + 1);
  };

  const handleMoveLayer = (delta: 1 | -1) => {
    const targetIdx = safeLayerIdx + delta;
    if (targetIdx < 0 || targetIdx >= activeFrame.layers.length) return;
    pushHistory(captureSnapshot());
    setFrames((prev) =>
      prev.map((f, idx) => {
        if (idx !== safeFrameIdx) return f;
        const layers = [...f.layers];
        const [moved] = layers.splice(safeLayerIdx, 1);
        layers.splice(targetIdx, 0, moved);
        return { ...f, layers };
      })
    );
    setActiveLayerIdx(targetIdx);
  };

  const handleMergeLayerDown = () => {
    if (safeLayerIdx <= 0) return;
    pushHistory(captureSnapshot());
    const below = activeFrame.layers[safeLayerIdx - 1];
    const mergedData = compositeLayers([below, activeLayer], width, height);
    setFrames((prev) =>
      prev.map((f, idx) => {
        if (idx !== safeFrameIdx) return f;
        const layers = f.layers
          .filter((_, lIdx) => lIdx !== safeLayerIdx)
          .map((l, lIdx) =>
            lIdx === safeLayerIdx - 1 ? { ...l, data: mergedData, opacity: 1 } : l
          );
        return { ...f, layers };
      })
    );
    setActiveLayerIdx(safeLayerIdx - 1);
    notify('Capas combinadas');
  };

  const handleDeleteLayer = () => {
    if (activeFrame.layers.length <= 1) return;
    pushHistory(captureSnapshot());
    setFrames((prev) =>
      prev.map((f, idx) =>
        idx === safeFrameIdx
          ? { ...f, layers: f.layers.filter((_, lIdx) => lIdx !== safeLayerIdx) }
          : f
      )
    );
    setActiveLayerIdx((idx) => Math.max(0, idx - 1));
  };

  const toggleLayerVisibility = (layerIdx: number) => {
    setFrames((prev) =>
      prev.map((f, fIdx) =>
        fIdx === safeFrameIdx
          ? {
              ...f,
              layers: f.layers.map((l, lIdx) =>
                lIdx === layerIdx ? { ...l, visible: !l.visible } : l
              ),
            }
          : f
      )
    );
  };

  const handleLayerOpacityChange = (value: number) => {
    setFrames((prev) =>
      prev.map((f, fIdx) =>
        fIdx === safeFrameIdx
          ? {
              ...f,
              layers: f.layers.map((l, lIdx) =>
                lIdx === safeLayerIdx ? { ...l, opacity: value } : l
              ),
            }
          : f
      )
    );
  };

  // Frame actions
  const handleClearLayer = () => {
    transformActiveLayer(() => createEmptyBuffer(width, height), 'Capa activa limpiada');
  };

  const handleAddFrame = () => {
    pushHistory(captureSnapshot());
    const next = createEmptyFrame(width, height, `#${frames.length + 1}`);
    setFrames((prev) => [...prev, next]);
    setActiveFrameIdx(frames.length);
    setActiveLayerIdx(0);
  };

  const handleDuplicateFrame = () => {
    pushHistory(captureSnapshot());
    const copy: PixelFrame = {
      id: createPixelUid('frame'),
      name: `#${frames.length + 1}`,
      layers: activeFrame.layers.map((l) => ({
        ...l,
        id: createPixelUid('layer'),
        data: new Uint32Array(l.data),
      })),
    };
    setFrames((prev) => {
      const next = [...prev];
      next.splice(safeFrameIdx + 1, 0, copy);
      return next;
    });
    setActiveFrameIdx(safeFrameIdx + 1);
  };

  const handleDeleteFrame = () => {
    if (frames.length <= 1) return;
    pushHistory(captureSnapshot());
    setFrames((prev) => prev.filter((_, idx) => idx !== safeFrameIdx));
    setActiveFrameIdx((idx) => Math.max(0, idx - 1));
    setActiveLayerIdx(0);
  };

  const renderScaledFrame = (frame: PixelFrame, scale: number): HTMLCanvasElement => {
    const out = document.createElement('canvas');
    out.width = width * scale;
    out.height = height * scale;
    const comp = compositeLayers(frame.layers, width, height);
    drawCompositeToCanvas(out, comp, width, height, {
      offscreen: offscreenCanvasRef.current ?? undefined,
    });
    return out;
  };

  const exportCurrentPng = () => {
    const out = renderScaledFrame(activeFrame, exportScale);
    const label = activeFrame.name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    downloadCanvasPng(out, `sprite-${label}-${width}x${height}@${exportScale}x.png`);
    notify(
      `Sprite PNG exportado (${width * exportScale}×${height * exportScale}px Nearest)`
    );
  };

  const exportSeparateFrames = () => {
    frames.forEach((frame, idx) => {
      const out = renderScaledFrame(frame, exportScale);
      const label = frame.name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
      window.setTimeout(() => {
        downloadCanvasPng(out, `vista-${label}-${width}x${height}@${exportScale}x.png`);
      }, idx * 120);
    });
    notify(
      `Exportando ${frames.length} vistas separadas (${width}×${height} @ ${exportScale}× Nearest)`
    );
  };

  const exportSpritesheet = () => {
    const frameW = width * exportScale;
    const frameH = height * exportScale;
    const sheet = document.createElement('canvas');
    sheet.width = frameW * frames.length;
    sheet.height = frameH;
    const ctx = sheet.getContext('2d');
    if (!ctx) return;
    ctx.imageSmoothingEnabled = false;

    frames.forEach((frame, fIdx) => {
      const rendered = renderScaledFrame(frame, exportScale);
      ctx.drawImage(rendered, fIdx * frameW, 0);
    });

    const filename = `spritesheet-${frames.length}f-${width}x${height}@${exportScale}x.png`;
    downloadCanvasPng(sheet, filename);

    const atlas = {
      meta: {
        app: 'Atelier GameDev',
        image: filename,
        size: { w: sheet.width, h: sheet.height },
        frameSize: { w: frameW, h: frameH },
        nativeResolution: { w: width, h: height },
        integerScale: exportScale,
        renderingCss: 'image-rendering: pixelated;',
        fps,
      },
      frames: frames.map((frame, idx) => ({
        filename: `${frame.name.toLowerCase().replace(/[^a-z0-9]+/g, '_')}.png`,
        frame: { x: idx * frameW, y: 0, w: frameW, h: frameH },
        durationMs: Math.round(1000 / fps),
      })),
    };

    downloadTextFile(
      JSON.stringify(atlas, null, 2),
      'spritesheet-atlas.json',
      'application/json'
    );
    notify('Spritesheet PNG y Atlas JSON exportados (Nearest Neighbor)');
  };

  const displayedLayers = [...activeFrame.layers]
    .map((layer, idx) => ({ layer, idx }))
    .reverse();

  return (
    <div className="tool-workspace-grid">
      {/* Left column: Tools, Brush, Resolution (Hi-Bit Ranges) & Actions */}
      <aside className="panel" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div>
          <h3 className="panel-title">Herramientas</h3>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 5 }}>
            <button
              type="button"
              className={`btn ${tool === 'pencil' ? 'btn-active' : ''}`}
              onClick={() => setTool('pencil')}
            >
              <Pencil size={13} /> Lápiz (B)
            </button>
            <button
              type="button"
              className={`btn ${tool === 'eraser' ? 'btn-active' : ''}`}
              onClick={() => setTool('eraser')}
            >
              <Eraser size={13} /> Borrar (E)
            </button>
            <button
              type="button"
              className={`btn ${tool === 'line' ? 'btn-active' : ''}`}
              onClick={() => setTool('line')}
            >
              <Minus size={13} /> Línea (L)
            </button>
            <button
              type="button"
              className={`btn ${tool === 'rect' ? 'btn-active' : ''}`}
              onClick={() => setTool('rect')}
            >
              <Square size={13} /> Rect. (R)
            </button>
            <button
              type="button"
              className={`btn ${tool === 'ellipse' ? 'btn-active' : ''}`}
              onClick={() => setTool('ellipse')}
            >
              <Circle size={13} /> Elipse (C)
            </button>
            <button
              type="button"
              className={`btn ${tool === 'fill' ? 'btn-active' : ''}`}
              onClick={() => setTool('fill')}
            >
              <PaintBucket size={13} /> Relleno (G)
            </button>
            <button
              type="button"
              className={`btn ${tool === 'eyedropper' ? 'btn-active' : ''}`}
              onClick={() => setTool('eyedropper')}
            >
              <Pipette size={13} /> Gotero (I)
            </button>
            <button
              type="button"
              className={`btn ${tool === 'dither' ? 'btn-active' : ''}`}
              onClick={() => setTool('dither')}
            >
              <Grid3x3 size={13} /> Dither (D)
            </button>
            <button
              type="button"
              className={`btn ${tool === 'aa' ? 'btn-active' : ''}`}
              onClick={() => setTool('aa')}
            >
              <Blend size={13} /> AA (A)
            </button>
            <button
              type="button"
              className={`btn ${tool === 'shade' ? 'btn-active' : ''}`}
              onClick={() => setTool('shade')}
              title="Sombra fría / Luz cálida con Hue-Shift (Shift invierte)"
            >
              <SunMoon size={13} /> Shift (S)
            </button>
          </div>
        </div>

        {/* Brush & contextual tool options */}
        <div style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: 10 }}>
          <div className="field-group" style={{ marginBottom: 8 }}>
            <label className="field-label">
              <span>Pincel ([ / ])</span>
              <span className="mono">{brushSize}px</span>
            </label>
            <input
              type="range"
              className="field-range"
              min={1}
              max={16}
              value={brushSize}
              onChange={(e) => setBrushSize(Number(e.target.value))}
            />
          </div>
          <div style={{ display: 'flex', gap: 5, marginBottom: 6 }}>
            <button
              type="button"
              className={`btn ${brushShape === 'circle' ? 'btn-active' : ''}`}
              style={{ flex: 1, padding: '5px 8px' }}
              onClick={() => setBrushShape('circle')}
            >
              <Circle size={12} /> Redondo
            </button>
            <button
              type="button"
              className={`btn ${brushShape === 'square' ? 'btn-active' : ''}`}
              style={{ flex: 1, padding: '5px 8px' }}
              onClick={() => setBrushShape('square')}
            >
              <Square size={12} /> Cuadrado
            </button>
          </div>

          {(tool === 'rect' || tool === 'ellipse') && (
            <div style={{ display: 'flex', gap: 5, marginTop: 6 }}>
              <button
                type="button"
                className={`btn ${!shapeFilled ? 'btn-active' : ''}`}
                style={{ flex: 1, padding: '5px 8px' }}
                onClick={() => setShapeFilled(false)}
              >
                Contorno
              </button>
              <button
                type="button"
                className={`btn ${shapeFilled ? 'btn-active' : ''}`}
                style={{ flex: 1, padding: '5px 8px' }}
                onClick={() => setShapeFilled(true)}
              >
                Relleno
              </button>
            </div>
          )}

          {tool === 'dither' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 6 }}>
              <select
                className="field-select"
                value={ditherPattern}
                onChange={(e) => setDitherPattern(e.target.value as DitherPattern)}
              >
                <option value="checker50">Damero 50%</option>
                <option value="bayer2">Bayer 2×2 (Hi-Bit fino)</option>
                <option value="bayer4">Bayer 4×4 (Gradiente amplio)</option>
              </select>
              <div style={{ display: 'flex', gap: 4 }}>
                {[0.25, 0.5, 0.75].map((d) => (
                  <button
                    key={d}
                    type="button"
                    className={`btn ${Math.abs(ditherDensity - d) < 0.01 ? 'btn-active' : ''}`}
                    style={{ flex: 1, padding: '4px 6px', fontSize: 11 }}
                    onClick={() => setDitherDensity(d)}
                  >
                    {Math.round(d * 100)}%
                  </button>
                ))}
              </div>
            </div>
          )}

          {tool === 'shade' && (
            <div style={{ display: 'flex', gap: 5, marginTop: 6 }}>
              <button
                type="button"
                className={`btn ${shadeMode === 'shadow' ? 'btn-active' : ''}`}
                style={{ flex: 1, padding: '5px 8px' }}
                onClick={() => setShadeMode('shadow')}
              >
                Sombra Fría
              </button>
              <button
                type="button"
                className={`btn ${shadeMode === 'highlight' ? 'btn-active' : ''}`}
                style={{ flex: 1, padding: '5px 8px' }}
                onClick={() => setShadeMode('highlight')}
              >
                Luz Cálida
              </button>
            </div>
          )}
        </div>

        {/* Symmetry & Guides */}
        <div style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: 10 }}>
          <h3 className="panel-title" style={{ marginBottom: 8 }}>Simetría y Guías</h3>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 5 }}>
            <button
              type="button"
              className={`btn ${mirrorX ? 'btn-active' : ''}`}
              onClick={() => setMirrorX((v) => !v)}
            >
              <FlipHorizontal2 size={13} /> Espejo X
            </button>
            <button
              type="button"
              className={`btn ${mirrorY ? 'btn-active' : ''}`}
              onClick={() => setMirrorY((v) => !v)}
            >
              <FlipVertical2 size={13} /> Espejo Y
            </button>
            <button
              type="button"
              className={`btn ${showGrid ? 'btn-active' : ''}`}
              onClick={() => setShowGrid((v) => !v)}
            >
              <Grid3x3 size={13} /> Rejilla
            </button>
            <button
              type="button"
              className={`btn ${onionSkin ? 'btn-active' : ''}`}
              onClick={() => setOnionSkin((v) => !v)}
            >
              <Layers size={13} /> {isTurnaround ? 'Ref. Frente' : 'Cebolla'}
            </button>
          </div>
        </div>

        {/* Hi-Bit Resolution Ranges */}
        <div style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: 10 }}>
          <div className="field-group" style={{ marginBottom: 8 }}>
            <label className="field-label">
              <span>Lienzo nativo</span>
              <span className="mono">
                {width}×{height}
              </span>
            </label>
            <select
              className="field-select"
              value={presetValue}
              onChange={(e) => {
                if (e.target.value === 'custom') return;
                const [nw, nh] = e.target.value.split('x').map(Number);
                applyNewDimensions(nw, nh);
              }}
            >
              {RESOLUTION_GROUPS.map((group) => (
                <optgroup key={group.group} label={group.group}>
                  {group.items.map((item) => (
                    <option key={`${item.w}x${item.h}`} value={`${item.w}x${item.h}`}>
                      {item.label}
                    </option>
                  ))}
                </optgroup>
              ))}
              {presetValue === 'custom' && (
                <option value="custom">
                  Personalizado ({width} × {height})
                </option>
              )}
            </select>
          </div>

          <div className="res-custom-grid">
            <label style={{ fontSize: 11, color: 'var(--text-muted)' }}>
              Ancho (8–640)
              <input
                type="number"
                min={8}
                max={640}
                className="field-input mono"
                value={draftW}
                onChange={(e) => setDraftW(e.target.value)}
              />
            </label>
            <label style={{ fontSize: 11, color: 'var(--text-muted)' }}>
              Alto (8–512)
              <input
                type="number"
                min={8}
                max={512}
                className="field-input mono"
                value={draftH}
                onChange={(e) => setDraftH(e.target.value)}
              />
            </label>
            <button
              type="button"
              className="btn btn-active"
              style={{ alignSelf: 'end', padding: '7px 10px' }}
              onClick={() => applyNewDimensions(Number(draftW) || width, Number(draftH) || height)}
            >
              Aplicar
            </button>
          </div>

          <div className="field-group" style={{ marginTop: 8, marginBottom: 6 }}>
            <label className="field-label">
              <span>Rango rápido cuadrado</span>
              <span className="mono">{width === height ? `${width}px` : `${width}×${height}`}</span>
            </label>
            <input
              type="range"
              className="field-range"
              min={16}
              max={512}
              step={16}
              value={clamp(Math.round(Math.max(width, height) / 16) * 16, 16, 512)}
              onChange={(e) => {
                const v = Number(e.target.value);
                setDraftW(String(v));
                setDraftH(String(v));
              }}
              onPointerUp={(e) => {
                const v = Number((e.target as HTMLInputElement).value);
                applyNewDimensions(v, v);
              }}
            />
          </div>

          <label className="checkbox-row" style={{ marginBottom: 6 }}>
            <input
              type="checkbox"
              checked={preserveOnResize}
              onChange={(e) => setPreserveOnResize(e.target.checked)}
            />
            Conservar dibujo al redimensionar
          </label>
          <div className="angle-status-pill" style={{ marginBottom: 0 }}>
            Rango skill: <strong>{resBadge}</strong>
          </div>
        </div>

        {/* Turnaround & Hi-Bit Import */}
        <div
          style={{
            borderTop: '1px solid var(--border-subtle)',
            paddingTop: 10,
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
          }}
        >
          <button type="button" className="btn btn-active" onClick={handleInitTurnaround}>
            <Sparkles size={13} /> Turnaround (4 Vistas)
          </button>
          <button type="button" className="btn" onClick={() => importInputRef.current?.click()}>
            <Upload size={13} /> Importar Imagen → Hi-Bit
          </button>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
            <label className="checkbox-row" style={{ fontSize: 11 }}>
              <input
                type="checkbox"
                checked={importRemoveBg}
                onChange={(e) => setImportRemoveBg(e.target.checked)}
              />
              Quitar fondo
            </label>
            <select
              className="field-select"
              style={{ width: 92, padding: '4px 6px', fontSize: 11 }}
              value={importMaxColors}
              onChange={(e) => setImportMaxColors(Number(e.target.value))}
            >
              <option value={16}>16 col.</option>
              <option value={24}>24 col.</option>
              <option value={32}>32 col.</option>
              <option value={48}>48 col.</option>
            </select>
          </div>
          <input
            ref={importInputRef}
            type="file"
            accept="image/*"
            style={{ display: 'none' }}
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) handleImportImageHiBit(file);
              e.target.value = '';
            }}
          />
        </div>

        {/* Undo / Redo / Clear */}
        <div style={{ display: 'flex', gap: 6, marginTop: 2 }}>
          <button
            type="button"
            className="btn"
            style={{ flex: 1 }}
            onClick={handleUndo}
            disabled={history.length === 0}
          >
            <Undo2 size={13} /> Deshacer
          </button>
          <button
            type="button"
            className="btn"
            style={{ flex: 1 }}
            onClick={handleRedo}
            disabled={redoStack.length === 0}
          >
            <Redo2 size={13} /> Rehacer
          </button>
        </div>
        <button type="button" className="btn" style={{ width: '100%' }} onClick={handleClearLayer}>
          <Trash2 size={13} /> Limpiar capa activa
        </button>
      </aside>

      {/* Center column: Live Ramp Bar, Quick Transforms, Interactive Canvas, Frames */}
      <section className="panel" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: 8,
          }}
        >
          <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
            {activeFrame.name} · <strong className="mono">{activeLayer.name}</strong> ·{' '}
            <strong className="mono">
              {width}×{height}px
            </strong>{' '}
            ·{' '}
            <span className="mono" style={{ color: 'var(--text-primary)' }}>
              {activeColor}
            </span>
          </span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
            <button
              type="button"
              className="btn btn-icon"
              onClick={() => setZoom((z) => clamp(z - 1, 1, 32))}
              disabled={zoom <= 1}
              title="Reducir zoom entero (-)"
            >
              <ZoomOut size={13} />
            </button>
            <span className="mono" style={{ fontSize: 12, minWidth: 32, textAlign: 'center' }}>
              {zoom}×
            </span>
            <button
              type="button"
              className="btn btn-icon"
              onClick={() => setZoom((z) => clamp(z + 1, 1, 32))}
              disabled={zoom >= 32}
              title="Aumentar zoom entero (+)"
            >
              <ZoomIn size={13} />
            </button>
          </div>
        </div>

        {/* Live 5-Tone Hue-Shift Ramp Bar + Quick Canvas Finishing Actions */}
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: 8,
          }}
        >
          <div className="hibit-ramp-bar">
            {liveRamp.map((tone) => (
              <button
                key={tone.label}
                type="button"
                className={`hibit-ramp-swatch ${tone.hex.toLowerCase() === activeColor.toLowerCase() ? 'active' : ''}`}
                style={{ background: tone.hex }}
                title={`${tone.label}: ${tone.hex}`}
                onClick={() => setActiveColor(tone.hex)}
              />
            ))}
            <button
              type="button"
              className="btn"
              style={{ padding: '4px 8px', fontSize: 11 }}
              onClick={() => {
                setActivePalette(liveRamp.map((t) => t.hex));
                notify('Rampa Hi-Bit de 5 tonos aplicada a la paleta del estudio');
              }}
            >
              Usar rampa
            </button>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn"
              style={{ padding: '4px 8px', fontSize: 11 }}
              onClick={() =>
                transformActiveLayer(
                  (buf) => applyAutoOutline(buf, width, height, 'hue-shadow'),
                  'Auto-contorno Hi-Bit 1px aplicado'
                )
              }
              title="Generar contorno 1px con Hue-Shift frío"
            >
              <Sparkles size={12} /> Contorno 1px
            </button>
            <button
              type="button"
              className="btn btn-icon"
              style={{ padding: 5 }}
              onClick={() =>
                transformActiveLayer((buf) => flipPixelBufferH(buf, width, height), 'Capa volteada H')
              }
              title="Voltear horizontalmente"
            >
              <FlipHorizontal2 size={12} />
            </button>
            <button
              type="button"
              className="btn btn-icon"
              style={{ padding: 5 }}
              onClick={() =>
                transformActiveLayer((buf) => flipPixelBufferV(buf, width, height), 'Capa volteada V')
              }
              title="Voltear verticalmente"
            >
              <FlipVertical2 size={12} />
            </button>
            <button
              type="button"
              className="btn btn-icon"
              style={{ padding: 5 }}
              onClick={() =>
                transformActiveLayer(
                  (buf) => shiftPixelBuffer(buf, width, height, -1, 0),
                  'Capa movida 1px ←'
                )
              }
              title="Mover 1px izquierda"
            >
              <ArrowLeft size={12} />
            </button>
            <button
              type="button"
              className="btn btn-icon"
              style={{ padding: 5 }}
              onClick={() =>
                transformActiveLayer(
                  (buf) => shiftPixelBuffer(buf, width, height, 1, 0),
                  'Capa movida 1px →'
                )
              }
              title="Mover 1px derecha"
            >
              <ArrowRight size={12} />
            </button>
            <button
              type="button"
              className="btn btn-icon"
              style={{ padding: 5 }}
              onClick={() =>
                transformActiveLayer(
                  (buf) => shiftPixelBuffer(buf, width, height, 0, -1),
                  'Capa movida 1px ↑'
                )
              }
              title="Mover 1px arriba"
            >
              <ArrowUp size={12} />
            </button>
            <button
              type="button"
              className="btn btn-icon"
              style={{ padding: 5 }}
              onClick={() =>
                transformActiveLayer(
                  (buf) => shiftPixelBuffer(buf, width, height, 0, 1),
                  'Capa movida 1px ↓'
                )
              }
              title="Mover 1px abajo"
            >
              <ArrowDown size={12} />
            </button>
          </div>
        </div>

        <div
          className="canvas-stage"
          style={{
            overflow: 'auto',
            maxHeight: 540,
            minHeight: 360,
            padding: 12,
            borderRadius: 8,
            background: 'var(--bg-canvas)',
            border: '1px solid var(--border-subtle)',
          }}
        >
          <canvas
            ref={mainCanvasRef}
            width={canvasW}
            height={canvasH}
            style={{ width: canvasW, height: canvasH, flexShrink: 0 }}
            className="pixel-canvas checkerboard"
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
          />
        </div>

        <div style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: 12 }}>
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              marginBottom: 10,
              flexWrap: 'wrap',
              gap: 6,
            }}
          >
            <span className="panel-title" style={{ margin: 0 }}>
              {isTurnaround ? 'Turnaround (4 Vistas)' : `Línea de Frames (${frames.length})`}
            </span>
            <div style={{ display: 'flex', gap: 6 }}>
              <button type="button" className="btn" onClick={handleAddFrame}>
                <Plus size={13} /> Nuevo
              </button>
              <button type="button" className="btn" onClick={handleDuplicateFrame}>
                <Copy size={13} /> Duplicar
              </button>
              <button
                type="button"
                className="btn"
                onClick={handleDeleteFrame}
                disabled={frames.length <= 1}
              >
                <Trash2 size={13} />
              </button>
            </div>
          </div>

          <div className="frames-strip">
            {frames.map((frame, idx) => (
              <FrameThumbnail
                key={frame.id}
                frame={frame}
                width={width}
                height={height}
                active={idx === safeFrameIdx}
                onSelect={() => {
                  setActiveFrameIdx(idx);
                  setActiveLayerIdx((cur) => clamp(cur, 0, frame.layers.length - 1));
                  setPreviewFrameIdx(idx);
                }}
              />
            ))}
          </div>
        </div>
      </section>

      {/* Right column: Layers, Animation Preview & Nearest-Neighbor Export */}
      <aside className="panel" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        {/* Multi-Layer Panel */}
        <div>
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              marginBottom: 8,
            }}
          >
            <h3 className="panel-title" style={{ margin: 0 }}>
              <Layers2 size={13} /> Capas ({activeFrame.layers.length})
            </h3>
            <div style={{ display: 'flex', gap: 4 }}>
              <button
                type="button"
                className="btn btn-icon"
                style={{ padding: 4 }}
                onClick={handleAddLayer}
                title="Nueva capa"
              >
                <Plus size={12} />
              </button>
              <button
                type="button"
                className="btn btn-icon"
                style={{ padding: 4 }}
                onClick={handleDuplicateLayer}
                title="Duplicar capa"
              >
                <Copy size={12} />
              </button>
              <button
                type="button"
                className="btn btn-icon"
                style={{ padding: 4 }}
                onClick={() => handleMoveLayer(1)}
                disabled={safeLayerIdx >= activeFrame.layers.length - 1}
                title="Subir capa"
              >
                <ArrowUp size={12} />
              </button>
              <button
                type="button"
                className="btn btn-icon"
                style={{ padding: 4 }}
                onClick={() => handleMoveLayer(-1)}
                disabled={safeLayerIdx <= 0}
                title="Bajar capa"
              >
                <ArrowDown size={12} />
              </button>
              <button
                type="button"
                className="btn btn-icon"
                style={{ padding: 4 }}
                onClick={handleMergeLayerDown}
                disabled={safeLayerIdx <= 0}
                title="Combinar hacia abajo"
              >
                <Merge size={12} />
              </button>
              <button
                type="button"
                className="btn btn-icon"
                style={{ padding: 4 }}
                onClick={handleDeleteLayer}
                disabled={activeFrame.layers.length <= 1}
                title="Eliminar capa"
              >
                <Trash2 size={12} />
              </button>
            </div>
          </div>

          <div className="layers-list">
            {displayedLayers.map(({ layer, idx }) => (
              <div
                key={layer.id}
                className={`layer-row ${idx === safeLayerIdx ? 'active' : ''}`}
                onClick={() => setActiveLayerIdx(idx)}
              >
                <button
                  type="button"
                  className="btn btn-icon"
                  style={{ padding: 3, border: 'none', background: 'transparent' }}
                  onClick={(e) => {
                    e.stopPropagation();
                    toggleLayerVisibility(idx);
                  }}
                  title={layer.visible ? 'Ocultar capa' : 'Mostrar capa'}
                >
                  {layer.visible ? <Eye size={13} /> : <EyeOff size={13} opacity={0.5} />}
                </button>
                <span className="layer-row-name">{layer.name}</span>
                <span className="mono" style={{ fontSize: 10, color: 'var(--text-muted)' }}>
                  {Math.round(layer.opacity * 100)}%
                </span>
              </div>
            ))}
          </div>

          <div className="field-group" style={{ marginTop: 8, marginBottom: 0 }}>
            <label className="field-label">
              <span>Opacidad capa</span>
              <span className="mono">{Math.round(activeLayer.opacity * 100)}%</span>
            </label>
            <input
              type="range"
              className="field-range"
              min={0}
              max={100}
              value={Math.round(activeLayer.opacity * 100)}
              onChange={(e) => handleLayerOpacityChange(Number(e.target.value) / 100)}
            />
          </div>
        </div>

        {/* Preview */}
        <div style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: 12 }}>
          <h3 className="panel-title">
            {isIntegerPreview ? `Vista Previa (${previewIntScale}× Entero)` : 'Vista Previa (Ajuste)'}
          </h3>
          <div
            className="checkerboard"
            style={{
              height: 158,
              borderRadius: 8,
              border: '1px solid var(--border-subtle)',
              display: 'grid',
              placeItems: 'center',
              marginBottom: 10,
              overflow: 'hidden',
              padding: 4,
            }}
          >
            <canvas
              ref={previewCanvasRef}
              width={previewCanvasW}
              height={previewCanvasH}
              style={{
                maxWidth: '100%',
                maxHeight: '100%',
                width: isIntegerPreview ? previewCanvasW : '100%',
                height: isIntegerPreview ? previewCanvasH : '100%',
                objectFit: 'contain',
                imageRendering: 'pixelated',
              }}
            />
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
            <button
              type="button"
              className={`btn ${isPlaying ? 'btn-active' : 'btn-primary'}`}
              style={{ flex: 1 }}
              onClick={() => setIsPlaying((p) => !p)}
              disabled={frames.length <= 1}
            >
              {isPlaying ? <Pause size={14} /> : <Play size={14} />}
              {isPlaying ? 'Pausar' : 'Reproducir'}
            </button>
          </div>

          <div className="field-group" style={{ marginBottom: 0 }}>
            <label className="field-label">
              <span>Velocidad</span>
              <span className="mono">{fps} FPS</span>
            </label>
            <input
              type="range"
              className="field-range"
              min={2}
              max={24}
              value={fps}
              onChange={(e) => setFps(Number(e.target.value))}
            />
          </div>
        </div>

        {/* Nearest Neighbor Export */}
        <div style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: 12 }}>
          <h3 className="panel-title">Exportación Nearest Neighbor</h3>
          <div className="field-group">
            <label className="field-label">
              <span>Escala entera</span>
              <span className="mono">{exportScale}×</span>
            </label>
            <select
              className="field-select"
              value={exportScale}
              onChange={(e) => setExportScale(Number(e.target.value))}
            >
              {[1, 2, 3, 4, 8].map((sc) => (
                <option key={sc} value={sc}>
                  {sc}× ({width * sc}×{height * sc}px)
                </option>
              ))}
            </select>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
            <button type="button" className="btn btn-primary" onClick={exportCurrentPng}>
              <Download size={14} /> Exportar Frame (PNG)
            </button>
            {frames.length > 1 && (
              <button type="button" className="btn" onClick={exportSeparateFrames}>
                <Download size={14} /> Exportar Vistas Separadas
              </button>
            )}
            <button type="button" className="btn" onClick={exportSpritesheet}>
              <Download size={14} /> Spritesheet + Atlas JSON
            </button>
          </div>
          <p
            style={{
              fontSize: 11,
              color: 'var(--text-muted)',
              marginTop: 9,
              marginBottom: 0,
              lineHeight: 1.45,
            }}
          >
            Zoom y exportación estrictamente enteros (sin <em>mixels</em> ni filtro bilineal). Usa{' '}
            <code className="mono">image-rendering: pixelated;</code> en tu juego web.
          </p>
        </div>
      </aside>
    </div>
  );
}
