import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Blend,
  Copy,
  Download,
  Eraser,
  FlipHorizontal2,
  FlipVertical2,
  Grid3x3,
  Layers,
  PaintBucket,
  Pause,
  Pencil,
  Pipette,
  Play,
  Plus,
  Redo2,
  Sparkles,
  SunMoon,
  Trash2,
  Undo2,
  Upload,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type { StudioContextProps } from '../../core/types';
import { blendHexColors, clamp, rgbToHex, shiftColorHiBit } from '../../core/color';
import { downloadCanvasPng, downloadTextFile } from '../../core/export';
import { extractSharedHiBitPalette, stylizeSampledImageHiBit } from '../../core/hibit';
import { sampleImageToPixelMatrix, type PixelCell, type SampledImage } from '../../core/voxelizer';

type DrawTool = 'pencil' | 'eraser' | 'fill' | 'eyedropper' | 'dither' | 'shade' | 'aa';
type PixelGrid = (string | null)[];

function defaultZoomForSize(size: number): number {
  if (size <= 8) return 32;
  if (size <= 16) return 24;
  if (size <= 24) return 16;
  if (size <= 32) return 12;
  if (size <= 64) return 6;
  if (size <= 128) return 3;
  return 2;
}

function createEmptyGrid(size: number): PixelGrid {
  return Array<string | null>(size * size).fill(null);
}

function createStarterSprite(size: number): PixelGrid {
  const grid = createEmptyGrid(size);
  if (size !== 16) return grid;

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

  const legend: Record<string, string> = {
    '#': '#131024',
    W: '#f7d2ab',
    C: '#35a9c9',
    B: '#1d5b8a',
    M: '#5a5f82',
    D: '#2b2847',
  };

  for (let y = 0; y < 16; y++) {
    for (let x = 0; x < 16; x++) {
      const ch = map[y]?.[x];
      if (ch && legend[ch]) {
        grid[y * 16 + x] = legend[ch];
      }
    }
  }
  return grid;
}

function renderGridToNativeCanvas(nativeCanvas: HTMLCanvasElement, grid: PixelGrid, size: number): void {
  if (nativeCanvas.width !== size || nativeCanvas.height !== size) {
    nativeCanvas.width = size;
    nativeCanvas.height = size;
  }
  const ctx = nativeCanvas.getContext('2d');
  if (!ctx) return;
  ctx.clearRect(0, 0, size, size);
  for (let y = 0; y < size; y++) {
    const rowOff = y * size;
    for (let x = 0; x < size; x++) {
      const col = grid[rowOff + x];
      if (col) {
        ctx.fillStyle = col;
        ctx.fillRect(x, y, 1, 1);
      }
    }
  }
}

function drawGridToCanvas(
  canvas: HTMLCanvasElement,
  grid: PixelGrid,
  size: number,
  options?: { showGrid?: boolean; onionGrid?: PixelGrid | null; offscreen?: HTMLCanvasElement }
): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const w = canvas.width;
  const h = canvas.height;
  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0, 0, w, h);

  const off = options?.offscreen ?? document.createElement('canvas');

  // Ghost / Onion skin (reference frame)
  if (options?.onionGrid && options.onionGrid.length === size * size) {
    renderGridToNativeCanvas(off, options.onionGrid, size);
    ctx.save();
    ctx.globalAlpha = 0.25;
    ctx.drawImage(off, 0, 0, w, h);
    ctx.restore();
  }

  // Active frame pixels blitted with strict Nearest-Neighbor
  renderGridToNativeCanvas(off, grid, size);
  ctx.drawImage(off, 0, 0, w, h);

  // Grid overlay only when cells are large enough (>= 5px)
  const cellW = w / size;
  if (options?.showGrid && cellW >= 5) {
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = 1; i < size; i++) {
      const px = Math.round(i * cellW) + 0.5;
      ctx.moveTo(px, 0);
      ctx.lineTo(px, h);
      ctx.moveTo(0, px);
      ctx.lineTo(w, px);
    }
    ctx.stroke();
  }
}

function FrameThumbnail({
  grid,
  size,
  label,
  active,
  onSelect,
}: {
  grid: PixelGrid;
  size: number;
  label: string;
  active: boolean;
  onSelect: () => void;
}) {
  const ref = useRef<HTMLCanvasElement | null>(null);
  useEffect(() => {
    if (ref.current) {
      drawGridToCanvas(ref.current, grid, size);
    }
  }, [grid, size]);

  return (
    <button type="button" className={`frame-thumb ${active ? 'active' : ''}`} onClick={onSelect}>
      <canvas
        ref={ref}
        width={48}
        height={48}
        className="checkerboard"
        style={{ borderRadius: 4, imageRendering: 'pixelated' }}
      />
      <span style={{ fontSize: 10, color: 'var(--text-secondary)', maxWidth: 52, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {label}
      </span>
    </button>
  );
}

export function PixelEditorTool({ activeColor, setActiveColor, notify }: StudioContextProps) {
  const [size, setSize] = useState<number>(16);
  const [zoom, setZoom] = useState<number>(() => defaultZoomForSize(16));
  const [frames, setFrames] = useState<PixelGrid[]>(() => [createStarterSprite(16)]);
  const [frameNames, setFrameNames] = useState<string[]>(['#1']);
  const [activeFrameIdx, setActiveFrameIdx] = useState<number>(0);
  const [isTurnaround, setIsTurnaround] = useState<boolean>(false);

  const [tool, setTool] = useState<DrawTool>('pencil');
  const [shadeMode, setShadeMode] = useState<'shadow' | 'highlight'>('shadow');
  const [mirrorX, setMirrorX] = useState<boolean>(false);
  const [mirrorY, setMirrorY] = useState<boolean>(false);
  const [showGrid, setShowGrid] = useState<boolean>(true);
  const [onionSkin, setOnionSkin] = useState<boolean>(true);
  const [exportScale, setExportScale] = useState<number>(4);

  const [history, setHistory] = useState<PixelGrid[][]>([]);
  const [redoStack, setRedoStack] = useState<PixelGrid[][]>([]);

  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [fps, setFps] = useState<number>(6);
  const [previewFrameIdx, setPreviewFrameIdx] = useState<number>(0);

  const mainCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const previewCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const offscreenCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const importInputRef = useRef<HTMLInputElement | null>(null);

  const isDrawingRef = useRef<boolean>(false);
  const strokeSnapshotRef = useRef<PixelGrid[] | null>(null);
  const activeStrokeGridRef = useRef<PixelGrid | null>(null);

  if (!offscreenCanvasRef.current && typeof document !== 'undefined') {
    offscreenCanvasRef.current = document.createElement('canvas');
  }

  const currentGrid = frames[activeFrameIdx] ?? createEmptyGrid(size);
  // In Turnaround mode, always ghost Frame 1 ("Frente") for consistent proportions across angles
  const ghostGrid =
    isTurnaround && activeFrameIdx > 0
      ? frames[0]
      : activeFrameIdx > 0
        ? frames[activeFrameIdx - 1]
        : null;

  const canvasPx = size * zoom;
  const previewScale = Math.max(1, Math.floor(128 / size));
  const previewPx = size * previewScale;

  // Render main editor canvas with strict integer zoom
  useEffect(() => {
    if (!mainCanvasRef.current) return;
    drawGridToCanvas(mainCanvasRef.current, currentGrid, size, {
      showGrid,
      onionGrid: onionSkin ? ghostGrid : null,
      offscreen: offscreenCanvasRef.current ?? undefined,
    });
  }, [currentGrid, ghostGrid, size, zoom, showGrid, onionSkin]);

  // Animation loop for preview
  useEffect(() => {
    if (!isPlaying || frames.length <= 1) {
      setPreviewFrameIdx(activeFrameIdx);
      return;
    }
    const timer = window.setInterval(() => {
      setPreviewFrameIdx((prev) => (prev + 1) % frames.length);
    }, Math.max(40, Math.round(1000 / fps)));
    return () => window.clearInterval(timer);
  }, [isPlaying, fps, frames.length, activeFrameIdx]);

  // Render preview canvas at strict integer Nearest-Neighbor scale
  useEffect(() => {
    if (!previewCanvasRef.current) return;
    const gridToRender = frames[previewFrameIdx % frames.length] ?? currentGrid;
    drawGridToCanvas(previewCanvasRef.current, gridToRender, size, {
      offscreen: offscreenCanvasRef.current ?? undefined,
    });
  }, [frames, previewFrameIdx, currentGrid, size, previewPx]);

  const maxHistory = size >= 128 ? 12 : 40;

  const pushHistory = useCallback(
    (snapshot: PixelGrid[]) => {
      setHistory((prev) => [...prev.slice(-(maxHistory - 1)), snapshot]);
      setRedoStack([]);
    },
    [maxHistory]
  );

  const handleUndo = useCallback(() => {
    setHistory((prev) => {
      if (prev.length === 0) return prev;
      const previous = prev[prev.length - 1];
      setRedoStack((r) => [...r, frames]);
      setFrames(previous);
      setActiveFrameIdx((idx) => Math.min(idx, previous.length - 1));
      return prev.slice(0, -1);
    });
  }, [frames]);

  const handleRedo = useCallback(() => {
    setRedoStack((prev) => {
      if (prev.length === 0) return prev;
      const next = prev[prev.length - 1];
      setHistory((h) => [...h, frames]);
      setFrames(next);
      setActiveFrameIdx((idx) => Math.min(idx, next.length - 1));
      return prev.slice(0, -1);
    });
  }, [frames]);

  // Keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) handleRedo();
        else handleUndo();
        return;
      }
      const key = e.key.toLowerCase();
      if (key === 'b') setTool('pencil');
      else if (key === 'e') setTool('eraser');
      else if (key === 'g') setTool('fill');
      else if (key === 'i') setTool('eyedropper');
      else if (key === 'd') setTool('dither');
      else if (key === 's') setTool('shade');
      else if (key === 'a') setTool('aa');
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleUndo, handleRedo]);

  const paintPointOnGrid = useCallback(
    (grid: PixelGrid, x: number, y: number, shiftHeld: boolean): boolean => {
      const points: [number, number][] = [[x, y]];
      if (mirrorX) points.push([size - 1 - x, y]);
      if (mirrorY) points.push([x, size - 1 - y]);
      if (mirrorX && mirrorY) points.push([size - 1 - x, size - 1 - y]);

      let changed = false;
      for (const [px, py] of points) {
        if (px < 0 || py < 0 || px >= size || py >= size) continue;
        const idx = py * size + px;

        if (tool === 'pencil') {
          if (grid[idx] !== activeColor) {
            grid[idx] = activeColor;
            changed = true;
          }
        } else if (tool === 'eraser') {
          if (grid[idx] !== null) {
            grid[idx] = null;
            changed = true;
          }
        } else if (tool === 'dither') {
          // Controlled 50% checkerboard dither weave
          if ((px + py) % 2 === 0 && grid[idx] !== activeColor) {
            grid[idx] = activeColor;
            changed = true;
          }
        } else if (tool === 'shade') {
          const existing = grid[idx];
          if (!existing) continue;
          const dir = shiftHeld
            ? shadeMode === 'shadow'
              ? 'highlight'
              : 'shadow'
            : shadeMode;
          const shifted = shiftColorHiBit(existing, dir, 0.25);
          if (shifted !== existing) {
            grid[idx] = shifted;
            changed = true;
          }
        } else if (tool === 'aa') {
          const existing = grid[idx];
          let blendTarget = existing;
          if (!blendTarget) {
            // Find nearest painted 4-neighbor for smooth outer-contour AA
            const dirs = [
              [px - 1, py],
              [px + 1, py],
              [px, py - 1],
              [px, py + 1],
            ];
            for (const [nx, ny] of dirs) {
              if (nx >= 0 && nx < size && ny >= 0 && ny < size) {
                const nb = grid[ny * size + nx];
                if (nb) {
                  blendTarget = nb;
                  break;
                }
              }
            }
          }
          if (blendTarget) {
            const mixed = blendHexColors(blendTarget, activeColor, 0.5);
            if (grid[idx] !== mixed) {
              grid[idx] = mixed;
              changed = true;
            }
          }
        }
      }
      return changed;
    },
    [tool, size, activeColor, mirrorX, mirrorY, shadeMode]
  );

  const getCellCoords = (e: React.PointerEvent<HTMLCanvasElement>): [number, number] => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = Math.floor(((e.clientX - rect.left) / rect.width) * size);
    const y = Math.floor(((e.clientY - rect.top) / rect.height) * size);
    return [x, y];
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const [x, y] = getCellCoords(e);
    if (x < 0 || y < 0 || x >= size || y >= size) return;

    if (tool === 'eyedropper') {
      const picked = currentGrid[y * size + x];
      if (picked) {
        setActiveColor(picked);
        setTool('pencil');
        notify(`Color capturado: ${picked}`);
      }
      return;
    }

    if (tool === 'fill') {
      const targetColor = currentGrid[y * size + x];
      if (targetColor === activeColor) return;
      pushHistory(frames.map((f) => [...f]));
      const nextGrid = [...currentGrid];
      const stack: [number, number][] = [[x, y]];
      const visited = new Uint8Array(size * size);

      while (stack.length > 0) {
        const [cx, cy] = stack.pop()!;
        const idx = cy * size + cx;
        if (visited[idx] || nextGrid[idx] !== targetColor) continue;
        visited[idx] = 1;
        nextGrid[idx] = activeColor;
        if (cx > 0) stack.push([cx - 1, cy]);
        if (cx < size - 1) stack.push([cx + 1, cy]);
        if (cy > 0) stack.push([cx, cy - 1]);
        if (cy < size - 1) stack.push([cx, cy + 1]);
      }

      setFrames((prev) => prev.map((f, idx) => (idx === activeFrameIdx ? nextGrid : f)));
      return;
    }

    // Smooth direct-ref painting (avoids cloning 65k arrays on every pointermove at 256×256)
    e.currentTarget.setPointerCapture(e.pointerId);
    isDrawingRef.current = true;
    strokeSnapshotRef.current = frames.map((f) => [...f]);
    const working = [...currentGrid];
    activeStrokeGridRef.current = working;

    if (paintPointOnGrid(working, x, y, e.shiftKey) && mainCanvasRef.current) {
      drawGridToCanvas(mainCanvasRef.current, working, size, {
        showGrid,
        onionGrid: onionSkin ? ghostGrid : null,
        offscreen: offscreenCanvasRef.current ?? undefined,
      });
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!isDrawingRef.current || !activeStrokeGridRef.current) return;
    if (tool === 'fill' || tool === 'eyedropper' || tool === 'shade') return;
    const [x, y] = getCellCoords(e);
    if (paintPointOnGrid(activeStrokeGridRef.current, x, y, e.shiftKey) && mainCanvasRef.current) {
      drawGridToCanvas(mainCanvasRef.current, activeStrokeGridRef.current, size, {
        showGrid,
        onionGrid: onionSkin ? ghostGrid : null,
        offscreen: offscreenCanvasRef.current ?? undefined,
      });
    }
  };

  const handlePointerUp = () => {
    if (isDrawingRef.current && activeStrokeGridRef.current) {
      const committed = activeStrokeGridRef.current;
      if (strokeSnapshotRef.current) {
        pushHistory(strokeSnapshotRef.current);
      }
      setFrames((prev) => prev.map((f, idx) => (idx === activeFrameIdx ? committed : f)));
      strokeSnapshotRef.current = null;
      activeStrokeGridRef.current = null;
    }
    isDrawingRef.current = false;
  };

  const handleResize = (newSize: number) => {
    pushHistory(frames.map((f) => [...f]));
    setSize(newSize);
    setZoom(defaultZoomForSize(newSize));
    setFrames([createEmptyGrid(newSize)]);
    setFrameNames(['#1']);
    setIsTurnaround(false);
    setActiveFrameIdx(0);
    setIsPlaying(false);
    notify(`Lienzo Hi-Bit nativo: ${newSize}×${newSize}px`);
  };

  const handleInitTurnaround = () => {
    pushHistory(frames.map((f) => [...f]));
    setFrames([
      createEmptyGrid(size),
      createEmptyGrid(size),
      createEmptyGrid(size),
      createEmptyGrid(size),
    ]);
    setFrameNames(['Frente', 'Derecha', 'Atrás', 'Izquierda']);
    setIsTurnaround(true);
    setOnionSkin(true);
    setActiveFrameIdx(0);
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
        let sampled: SampledImage;
        if (size <= 128) {
          sampled = sampleImageToPixelMatrix(img, size, {
            removeBackground: true,
            bgTolerance: 42,
            customBgColor: null,
            globalChromaKey: false,
            isolateSubject: true,
            useStudioPalette: false,
            studioPalette: [],
          });
        } else {
          // Direct 256×256 native canvas read preserving crisp aspect ratio
          const off = document.createElement('canvas');
          off.width = size;
          off.height = size;
          const ctx = off.getContext('2d', { willReadFrequently: true });
          const pixels: (PixelCell | null)[] = new Array(size * size).fill(null);
          if (ctx) {
            const sc = Math.min(size / Math.max(1, img.width), size / Math.max(1, img.height));
            const dw = Math.max(1, Math.round(img.width * sc));
            const dh = Math.max(1, Math.round(img.height * sc));
            const ox = Math.floor((size - dw) / 2);
            const oy = Math.floor((size - dh) / 2);
            ctx.imageSmoothingEnabled = img.width > size * 2;
            ctx.clearRect(0, 0, size, size);
            ctx.drawImage(img, ox, oy, dw, dh);
            const data = ctx.getImageData(0, 0, size, size).data;
            for (let i = 0; i < size * size; i++) {
              if (data[i * 4 + 3] >= 96) {
                pixels[i] = { r: data[i * 4], g: data[i * 4 + 1], b: data[i * 4 + 2], a: 255 };
              }
            }
          }
          sampled = { width: size, height: size, pixels, detectedBg: null };
        }

        const palette = extractSharedHiBitPalette([sampled], 32, 0.3);
        const stylized = stylizeSampledImageHiBit(sampled, palette, {
          ditherMode: 'bayer2',
          ditherStrength: 0.25,
        });

        const nextGrid = createEmptyGrid(size);
        for (let i = 0; i < stylized.pixels.length; i++) {
          const p = stylized.pixels[i];
          if (p) nextGrid[i] = rgbToHex(p);
        }

        pushHistory(frames.map((f) => [...f]));
        setFrames((prev) => prev.map((f, idx) => (idx === activeFrameIdx ? nextGrid : f)));
        notify(`Imagen importada a Hi-Bit (${size}×${size}px, 32 colores)`);
      };
      img.src = String(reader.result);
    };
    reader.readAsDataURL(file);
  };

  const handleClearFrame = () => {
    pushHistory(frames.map((f) => [...f]));
    setFrames((prev) => prev.map((f, idx) => (idx === activeFrameIdx ? createEmptyGrid(size) : f)));
  };

  const handleAddFrame = () => {
    pushHistory(frames.map((f) => [...f]));
    setFrames((prev) => [...prev, createEmptyGrid(size)]);
    setFrameNames((prev) => [...prev, `#${prev.length + 1}`]);
    setActiveFrameIdx(frames.length);
  };

  const handleDuplicateFrame = () => {
    pushHistory(frames.map((f) => [...f]));
    const copy = [...currentGrid];
    setFrames((prev) => {
      const next = [...prev];
      next.splice(activeFrameIdx + 1, 0, copy);
      return next;
    });
    setFrameNames((prev) => {
      const next = [...prev];
      next.splice(activeFrameIdx + 1, 0, `#${prev.length + 1}`);
      return next;
    });
    setActiveFrameIdx(activeFrameIdx + 1);
  };

  const handleDeleteFrame = () => {
    if (frames.length <= 1) return;
    pushHistory(frames.map((f) => [...f]));
    setFrames((prev) => prev.filter((_, idx) => idx !== activeFrameIdx));
    setFrameNames((prev) => prev.filter((_, idx) => idx !== activeFrameIdx));
    setActiveFrameIdx((idx) => Math.max(0, idx - 1));
  };

  const renderScaledFrame = (grid: PixelGrid, scale: number): HTMLCanvasElement => {
    const out = document.createElement('canvas');
    out.width = size * scale;
    out.height = size * scale;
    drawGridToCanvas(out, grid, size, { offscreen: offscreenCanvasRef.current ?? undefined });
    return out;
  };

  const exportCurrentPng = () => {
    const out = renderScaledFrame(currentGrid, exportScale);
    const label = (frameNames[activeFrameIdx] ?? `f${activeFrameIdx + 1}`).toLowerCase().replace(/[^a-z0-9]+/g, '-');
    downloadCanvasPng(out, `sprite-${label}-${size}x${size}@${exportScale}x.png`);
    notify(`Sprite PNG exportado (${size * exportScale}×${size * exportScale}px Nearest)`);
  };

  const exportSeparateFrames = () => {
    frames.forEach((grid, idx) => {
      const out = renderScaledFrame(grid, exportScale);
      const label = (frameNames[idx] ?? `f${idx + 1}`).toLowerCase().replace(/[^a-z0-9]+/g, '-');
      window.setTimeout(() => {
        downloadCanvasPng(out, `vista-${label}-${size}x${size}@${exportScale}x.png`);
      }, idx * 120);
    });
    notify(`Exportando ${frames.length} vistas separadas (${size}px @ ${exportScale}× Nearest)`);
  };

  const exportSpritesheet = () => {
    const framePx = size * exportScale;
    const sheet = document.createElement('canvas');
    sheet.width = framePx * frames.length;
    sheet.height = framePx;
    const ctx = sheet.getContext('2d');
    if (!ctx) return;
    ctx.imageSmoothingEnabled = false;

    frames.forEach((grid, fIdx) => {
      const rendered = renderScaledFrame(grid, exportScale);
      ctx.drawImage(rendered, fIdx * framePx, 0);
    });

    downloadCanvasPng(sheet, `spritesheet-${frames.length}f-${size}x${size}@${exportScale}x.png`);

    const atlas = {
      meta: {
        app: 'Atelier GameDev',
        image: `spritesheet-${frames.length}f-${size}x${size}@${exportScale}x.png`,
        size: { w: sheet.width, h: sheet.height },
        frameSize: { w: framePx, h: framePx },
        nativeResolution: { w: size, h: size },
        integerScale: exportScale,
        fps,
      },
      frames: frames.map((_, idx) => ({
        filename: `${(frameNames[idx] ?? `frame_${idx + 1}`).toLowerCase().replace(/[^a-z0-9]+/g, '_')}.png`,
        frame: { x: idx * framePx, y: 0, w: framePx, h: framePx },
        durationMs: Math.round(1000 / fps),
      })),
    };

    downloadTextFile(JSON.stringify(atlas, null, 2), `spritesheet-atlas.json`, 'application/json');
    notify('Spritesheet PNG y Atlas JSON exportados (Nearest Neighbor)');
  };

  return (
    <div className="tool-workspace-grid">
      {/* Left column: Drawing tools & Canvas config */}
      <aside className="panel">
        <h3 className="panel-title">Herramientas</h3>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6, marginBottom: 12 }}>
          <button type="button" className={`btn ${tool === 'pencil' ? 'btn-active' : ''}`} onClick={() => setTool('pencil')}>
            <Pencil size={13} /> Lápiz (B)
          </button>
          <button type="button" className={`btn ${tool === 'eraser' ? 'btn-active' : ''}`} onClick={() => setTool('eraser')}>
            <Eraser size={13} /> Borrar (E)
          </button>
          <button type="button" className={`btn ${tool === 'fill' ? 'btn-active' : ''}`} onClick={() => setTool('fill')}>
            <PaintBucket size={13} /> Relleno (G)
          </button>
          <button type="button" className={`btn ${tool === 'eyedropper' ? 'btn-active' : ''}`} onClick={() => setTool('eyedropper')}>
            <Pipette size={13} /> Gotero (I)
          </button>
        </div>

        <h3 className="panel-title">Acabado Hi-Bit</h3>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6, marginBottom: 8 }}>
          <button type="button" className={`btn ${tool === 'dither' ? 'btn-active' : ''}`} onClick={() => setTool('dither')}>
            <Grid3x3 size={13} /> Dither (D)
          </button>
          <button type="button" className={`btn ${tool === 'aa' ? 'btn-active' : ''}`} onClick={() => setTool('aa')}>
            <Blend size={13} /> AA Man. (A)
          </button>
        </div>
        <div style={{ display: 'flex', gap: 6, marginBottom: 12 }}>
          <button
            type="button"
            className={`btn ${tool === 'shade' ? 'btn-active' : ''}`}
            style={{ flex: 1 }}
            onClick={() => setTool('shade')}
            title="Sombra fría / Luz cálida con Hue-Shift"
          >
            <SunMoon size={13} /> Hue-Shift (S)
          </button>
          {tool === 'shade' && (
            <button
              type="button"
              className="btn"
              onClick={() => setShadeMode((m) => (m === 'shadow' ? 'highlight' : 'shadow'))}
              title="Cambiar entre sombra fría y luz cálida"
            >
              {shadeMode === 'shadow' ? 'Fría' : 'Cálida'}
            </button>
          )}
        </div>

        <h3 className="panel-title">Simetría y Guías</h3>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6, marginBottom: 12 }}>
          <button type="button" className={`btn ${mirrorX ? 'btn-active' : ''}`} onClick={() => setMirrorX((v) => !v)}>
            <FlipHorizontal2 size={13} /> Espejo X
          </button>
          <button type="button" className={`btn ${mirrorY ? 'btn-active' : ''}`} onClick={() => setMirrorY((v) => !v)}>
            <FlipVertical2 size={13} /> Espejo Y
          </button>
          <button type="button" className={`btn ${showGrid ? 'btn-active' : ''}`} onClick={() => setShowGrid((v) => !v)}>
            <Grid3x3 size={13} /> Cuadrícula
          </button>
          <button type="button" className={`btn ${onionSkin ? 'btn-active' : ''}`} onClick={() => setOnionSkin((v) => !v)}>
            <Layers size={13} /> {isTurnaround ? 'Ref. Frente' : 'Cebolla'}
          </button>
        </div>

        <div className="field-group">
          <label className="field-label">
            <span>Lienzo nativo</span>
            <span className="mono">
              {size}×{size}
            </span>
          </label>
          <select className="field-select" value={size} onChange={(e) => handleResize(Number(e.target.value))}>
            <option value={8}>8 × 8 (Ícono mini)</option>
            <option value={16}>16 × 16 (Clásico 16px)</option>
            <option value={24}>24 × 24 (RPG / Top-Down)</option>
            <option value={32}>32 × 32 (Detallado)</option>
            <option value={64}>64 × 64 (Personaje HD)</option>
            <option value={128}>128 × 128 (Boss / Hi-Bit)</option>
            <option value={256}>256 × 256 (Retrato Hi-Bit)</option>
          </select>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 10 }}>
          <button type="button" className="btn btn-active" onClick={handleInitTurnaround}>
            <Sparkles size={13} /> Plantilla Turnaround (4 Vistas)
          </button>
          <button type="button" className="btn" onClick={() => importInputRef.current?.click()}>
            <Upload size={13} /> Importar Imagen → Hi-Bit
          </button>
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

        <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
          <button type="button" className="btn" style={{ flex: 1 }} onClick={handleUndo} disabled={history.length === 0}>
            <Undo2 size={13} /> Deshacer
          </button>
          <button type="button" className="btn" style={{ flex: 1 }} onClick={handleRedo} disabled={redoStack.length === 0}>
            <Redo2 size={13} /> Rehacer
          </button>
        </div>

        <button type="button" className="btn" style={{ width: '100%', marginTop: 6 }} onClick={handleClearFrame}>
          <Trash2 size={13} /> Limpiar frame actual
        </button>
      </aside>

      {/* Center column: Interactive Pixel Canvas (strict integer zoom) + Frames Strip */}
      <section className="panel" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
          <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
            {frameNames[activeFrameIdx] ?? `#${activeFrameIdx + 1}`} · <strong className="mono">{size}×{size}px</strong> · Color:{' '}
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
              title="Reducir zoom entero"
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
              title="Aumentar zoom entero"
            >
              <ZoomIn size={13} />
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
            width={canvasPx}
            height={canvasPx}
            style={{ width: canvasPx, height: canvasPx, flexShrink: 0 }}
            className="pixel-canvas checkerboard"
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
          />
        </div>

        <div style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: 12 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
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
              <button type="button" className="btn" onClick={handleDeleteFrame} disabled={frames.length <= 1}>
                <Trash2 size={13} />
              </button>
            </div>
          </div>

          <div className="frames-strip">
            {frames.map((grid, idx) => (
              <FrameThumbnail
                key={idx}
                grid={grid}
                size={size}
                label={frameNames[idx] ?? `#${idx + 1}`}
                active={idx === activeFrameIdx}
                onSelect={() => {
                  setActiveFrameIdx(idx);
                  setPreviewFrameIdx(idx);
                }}
              />
            ))}
          </div>
        </div>
      </section>

      {/* Right column: Animation Preview & Integer Nearest-Neighbor Export */}
      <aside className="panel" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        <div>
          <h3 className="panel-title">Vista Previa ({previewScale}× Entero)</h3>
          <div
            className="checkerboard"
            style={{
              height: 156,
              borderRadius: 8,
              border: '1px solid var(--border-subtle)',
              display: 'grid',
              placeItems: 'center',
              marginBottom: 12,
              overflow: 'hidden',
            }}
          >
            <canvas
              ref={previewCanvasRef}
              width={previewPx}
              height={previewPx}
              style={{
                width: size === 256 ? 128 : previewPx,
                height: size === 256 ? 128 : previewPx,
                imageRendering: 'pixelated',
              }}
            />
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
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

        <div style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: 14 }}>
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
              <option value={1}>1× (Nativo {size}px)</option>
              <option value={2}>2× ({size * 2}px)</option>
              <option value={3}>3× ({size * 3}px)</option>
              <option value={4}>4× ({size * 4}px)</option>
              <option value={8}>8× ({size * 8}px)</option>
            </select>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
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
          <p style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 10, marginBottom: 0, lineHeight: 1.45 }}>
            Zoom y exportación estrictamente enteros (sin <em>mixels</em> ni filtro bilineal). Usa <code className="mono">image-rendering: pixelated;</code> en tu juego web.
          </p>
        </div>
      </aside>
    </div>
  );
}
