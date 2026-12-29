import { useCallback, useEffect, useRef, useState } from 'react';
import {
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
  Trash2,
  Undo2,
} from 'lucide-react';
import type { StudioContextProps } from '../../core/types';
import { downloadCanvasPng, downloadTextFile } from '../../core/export';

type DrawTool = 'pencil' | 'eraser' | 'fill' | 'eyedropper';
type PixelGrid = (string | null)[];

function createEmptyGrid(size: number): PixelGrid {
  return Array<string | null>(size * size).fill(null);
}

function createStarterSprite(size: number): PixelGrid {
  const grid = createEmptyGrid(size);
  if (size !== 16) return grid;

  // Little glowing game crystal sprite (16x16) so the workspace feels alive immediately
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
    '#': '#141013',
    W: '#f7f1e3',
    C: '#45aaf2',
    B: '#4b7bec',
    M: '#845ec2',
    D: '#2c1e31',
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

function drawGridToCanvas(
  canvas: HTMLCanvasElement,
  grid: PixelGrid,
  size: number,
  options?: { showGrid?: boolean; onionGrid?: PixelGrid | null }
): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const w = canvas.width;
  const h = canvas.height;
  const cellW = w / size;
  const cellH = h / size;

  ctx.clearRect(0, 0, w, h);

  // Onion skin (previous frame)
  if (options?.onionGrid && options.onionGrid.length === size * size) {
    ctx.save();
    ctx.globalAlpha = 0.28;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const col = options.onionGrid[y * size + x];
        if (col) {
          ctx.fillStyle = col;
          ctx.fillRect(Math.floor(x * cellW), Math.floor(y * cellH), Math.ceil(cellW), Math.ceil(cellH));
        }
      }
    }
    ctx.restore();
  }

  // Active frame pixels
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const col = grid[y * size + x];
      if (col) {
        ctx.fillStyle = col;
        ctx.fillRect(Math.floor(x * cellW), Math.floor(y * cellH), Math.ceil(cellW), Math.ceil(cellH));
      }
    }
  }

  // Grid overlay
  if (options?.showGrid && cellW >= 6) {
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.09)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = 1; i < size; i++) {
      const px = Math.round(i * cellW) + 0.5;
      const py = Math.round(i * cellH) + 0.5;
      ctx.moveTo(px, 0);
      ctx.lineTo(px, h);
      ctx.moveTo(0, py);
      ctx.lineTo(w, py);
    }
    ctx.stroke();
  }
}

function FrameThumbnail({
  grid,
  size,
  index,
  active,
  onSelect,
}: {
  grid: PixelGrid;
  size: number;
  index: number;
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
      <canvas ref={ref} width={44} height={44} className="checkerboard" style={{ borderRadius: 4, imageRendering: 'pixelated' }} />
      <span style={{ fontSize: 10, color: 'var(--text-secondary)' }}>#{index + 1}</span>
    </button>
  );
}

export function PixelEditorTool({ activeColor, setActiveColor, notify }: StudioContextProps) {
  const [size, setSize] = useState<number>(16);
  const [frames, setFrames] = useState<PixelGrid[]>(() => [createStarterSprite(16)]);
  const [activeFrameIdx, setActiveFrameIdx] = useState<number>(0);
  const [tool, setTool] = useState<DrawTool>('pencil');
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
  const isDrawingRef = useRef<boolean>(false);
  const strokeSnapshotRef = useRef<PixelGrid[] | null>(null);

  const currentGrid = frames[activeFrameIdx] ?? createEmptyGrid(size);
  const previousGrid = activeFrameIdx > 0 ? frames[activeFrameIdx - 1] : null;

  // Render main editor canvas
  useEffect(() => {
    if (!mainCanvasRef.current) return;
    drawGridToCanvas(mainCanvasRef.current, currentGrid, size, {
      showGrid,
      onionGrid: onionSkin ? previousGrid : null,
    });
  }, [currentGrid, previousGrid, size, showGrid, onionSkin]);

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

  // Render preview canvas
  useEffect(() => {
    if (!previewCanvasRef.current) return;
    const gridToRender = frames[previewFrameIdx % frames.length] ?? currentGrid;
    drawGridToCanvas(previewCanvasRef.current, gridToRender, size);
  }, [frames, previewFrameIdx, currentGrid, size]);

  const pushHistory = useCallback((snapshot: PixelGrid[]) => {
    setHistory((prev) => [...prev.slice(-39), snapshot]);
    setRedoStack([]);
  }, []);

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
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleUndo, handleRedo]);

  const applyToolAt = useCallback(
    (x: number, y: number, isClickStart: boolean) => {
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
        if (!isClickStart) return;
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

      const paintColor = tool === 'eraser' ? null : activeColor;
      const points: [number, number][] = [[x, y]];
      if (mirrorX) points.push([size - 1 - x, y]);
      if (mirrorY) points.push([x, size - 1 - y]);
      if (mirrorX && mirrorY) points.push([size - 1 - x, size - 1 - y]);

      setFrames((prev) => {
        const target = prev[activeFrameIdx];
        if (!target) return prev;
        let changed = false;
        const nextGrid = [...target];
        for (const [px, py] of points) {
          const idx = py * size + px;
          if (nextGrid[idx] !== paintColor) {
            nextGrid[idx] = paintColor;
            changed = true;
          }
        }
        if (!changed) return prev;
        return prev.map((f, idx) => (idx === activeFrameIdx ? nextGrid : f));
      });
    },
    [tool, size, currentGrid, activeColor, mirrorX, mirrorY, activeFrameIdx, frames, pushHistory, setActiveColor, notify]
  );

  const getCellCoords = (e: React.PointerEvent<HTMLCanvasElement>): [number, number] => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = Math.floor(((e.clientX - rect.left) / rect.width) * size);
    const y = Math.floor(((e.clientY - rect.top) / rect.height) * size);
    return [x, y];
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    isDrawingRef.current = true;
    if (tool === 'pencil' || tool === 'eraser') {
      strokeSnapshotRef.current = frames.map((f) => [...f]);
    }
    const [x, y] = getCellCoords(e);
    applyToolAt(x, y, true);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!isDrawingRef.current) return;
    if (tool !== 'pencil' && tool !== 'eraser') return;
    const [x, y] = getCellCoords(e);
    applyToolAt(x, y, false);
  };

  const handlePointerUp = () => {
    if (isDrawingRef.current && strokeSnapshotRef.current) {
      pushHistory(strokeSnapshotRef.current);
      strokeSnapshotRef.current = null;
    }
    isDrawingRef.current = false;
  };

  const handleResize = (newSize: number) => {
    pushHistory(frames.map((f) => [...f]));
    setSize(newSize);
    setFrames([createEmptyGrid(newSize)]);
    setActiveFrameIdx(0);
    setIsPlaying(false);
    notify(`Lienzo redimensionado a ${newSize}×${newSize}`);
  };

  const handleClearFrame = () => {
    pushHistory(frames.map((f) => [...f]));
    setFrames((prev) => prev.map((f, idx) => (idx === activeFrameIdx ? createEmptyGrid(size) : f)));
  };

  const handleAddFrame = () => {
    pushHistory(frames.map((f) => [...f]));
    setFrames((prev) => [...prev, createEmptyGrid(size)]);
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
    setActiveFrameIdx(activeFrameIdx + 1);
  };

  const handleDeleteFrame = () => {
    if (frames.length <= 1) return;
    pushHistory(frames.map((f) => [...f]));
    setFrames((prev) => prev.filter((_, idx) => idx !== activeFrameIdx));
    setActiveFrameIdx((idx) => Math.max(0, idx - 1));
  };

  const exportCurrentPng = () => {
    const out = document.createElement('canvas');
    out.width = size * exportScale;
    out.height = size * exportScale;
    drawGridToCanvas(out, currentGrid, size);
    downloadCanvasPng(out, `sprite-f${activeFrameIdx + 1}-${size}x${size}@${exportScale}x.png`);
    notify('Sprite PNG exportado');
  };

  const exportSpritesheet = () => {
    const framePx = size * exportScale;
    const sheet = document.createElement('canvas');
    sheet.width = framePx * frames.length;
    sheet.height = framePx;
    const ctx = sheet.getContext('2d');
    if (!ctx) return;

    frames.forEach((grid, fIdx) => {
      for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
          const col = grid[y * size + x];
          if (col) {
            ctx.fillStyle = col;
            ctx.fillRect(fIdx * framePx + x * exportScale, y * exportScale, exportScale, exportScale);
          }
        }
      }
    });

    downloadCanvasPng(sheet, `spritesheet-${frames.length}f-${size}x${size}@${exportScale}x.png`);

    const atlas = {
      meta: {
        app: 'Atelier GameDev',
        image: `spritesheet-${frames.length}f-${size}x${size}@${exportScale}x.png`,
        size: { w: sheet.width, h: sheet.height },
        frameSize: { w: framePx, h: framePx },
        fps,
      },
      frames: frames.map((_, idx) => ({
        filename: `frame_${String(idx + 1).padStart(2, '0')}.png`,
        frame: { x: idx * framePx, y: 0, w: framePx, h: framePx },
        durationMs: Math.round(1000 / fps),
      })),
    };

    downloadTextFile(JSON.stringify(atlas, null, 2), `spritesheet-atlas.json`, 'application/json');
    notify('Spritesheet PNG y Atlas JSON exportados');
  };

  return (
    <div className="tool-workspace-grid">
      {/* Left column: Drawing tools & Canvas config */}
      <aside className="panel">
        <h3 className="panel-title">Herramientas</h3>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginBottom: 14 }}>
          <button type="button" className={`btn ${tool === 'pencil' ? 'btn-active' : ''}`} onClick={() => setTool('pencil')}>
            <Pencil size={14} /> Lápiz (B)
          </button>
          <button type="button" className={`btn ${tool === 'eraser' ? 'btn-active' : ''}`} onClick={() => setTool('eraser')}>
            <Eraser size={14} /> Borrar (E)
          </button>
          <button type="button" className={`btn ${tool === 'fill' ? 'btn-active' : ''}`} onClick={() => setTool('fill')}>
            <PaintBucket size={14} /> Relleno (G)
          </button>
          <button type="button" className={`btn ${tool === 'eyedropper' ? 'btn-active' : ''}`} onClick={() => setTool('eyedropper')}>
            <Pipette size={14} /> Gotero (I)
          </button>
        </div>

        <h3 className="panel-title">Simetría y Guías</h3>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginBottom: 14 }}>
          <button type="button" className={`btn ${mirrorX ? 'btn-active' : ''}`} onClick={() => setMirrorX((v) => !v)}>
            <FlipHorizontal2 size={14} /> Espejo X
          </button>
          <button type="button" className={`btn ${mirrorY ? 'btn-active' : ''}`} onClick={() => setMirrorY((v) => !v)}>
            <FlipVertical2 size={14} /> Espejo Y
          </button>
          <button type="button" className={`btn ${showGrid ? 'btn-active' : ''}`} onClick={() => setShowGrid((v) => !v)}>
            <Grid3x3 size={14} /> Cuadrícula
          </button>
          <button type="button" className={`btn ${onionSkin ? 'btn-active' : ''}`} onClick={() => setOnionSkin((v) => !v)}>
            <Layers size={14} /> Cebolla
          </button>
        </div>

        <div className="field-group">
          <label className="field-label">
            <span>Resolución del sprite</span>
            <span className="mono">
              {size}×{size}
            </span>
          </label>
          <select className="field-select" value={size} onChange={(e) => handleResize(Number(e.target.value))}>
            <option value={8}>8 × 8 (Ícono mini)</option>
            <option value={16}>16 × 16 (Clásico 16px)</option>
            <option value={24}>24 × 24 (RPG / Top-Down)</option>
            <option value={32}>32 × 32 (Detallado)</option>
            <option value={64}>64 × 64 (Alta resolución)</option>
          </select>
        </div>

        <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
          <button type="button" className="btn" style={{ flex: 1 }} onClick={handleUndo} disabled={history.length === 0}>
            <Undo2 size={14} /> Deshacer
          </button>
          <button type="button" className="btn" style={{ flex: 1 }} onClick={handleRedo} disabled={redoStack.length === 0}>
            <Redo2 size={14} /> Rehacer
          </button>
        </div>

        <button type="button" className="btn" style={{ width: '100%', marginTop: 8 }} onClick={handleClearFrame}>
          <Trash2 size={14} /> Limpiar frame actual
        </button>
      </aside>

      {/* Center column: Interactive Pixel Canvas + Frames Strip */}
      <section className="panel" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        <div className="canvas-stage">
          <canvas
            ref={mainCanvasRef}
            width={416}
            height={416}
            className="pixel-canvas checkerboard"
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
          />
          <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
            Frame {activeFrameIdx + 1} de {frames.length} · Color activo:{' '}
            <span className="mono" style={{ color: 'var(--text-primary)' }}>
              {activeColor}
            </span>
          </div>
        </div>

        <div style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: 14 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
            <span className="panel-title" style={{ margin: 0 }}>
              Línea de Frames ({frames.length})
            </span>
            <div style={{ display: 'flex', gap: 6 }}>
              <button type="button" className="btn" onClick={handleAddFrame}>
                <Plus size={14} /> Nuevo
              </button>
              <button type="button" className="btn" onClick={handleDuplicateFrame}>
                <Copy size={14} /> Duplicar
              </button>
              <button type="button" className="btn" onClick={handleDeleteFrame} disabled={frames.length <= 1}>
                <Trash2 size={14} />
              </button>
            </div>
          </div>

          <div className="frames-strip">
            {frames.map((grid, idx) => (
              <FrameThumbnail
                key={idx}
                grid={grid}
                size={size}
                index={idx}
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

      {/* Right column: Animation Preview & Export */}
      <aside className="panel" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        <div>
          <h3 className="panel-title">Vista Previa Animada</h3>
          <div
            className="checkerboard"
            style={{
              height: 156,
              borderRadius: 8,
              border: '1px solid var(--border-subtle)',
              display: 'grid',
              placeItems: 'center',
              marginBottom: 12,
            }}
          >
            <canvas
              ref={previewCanvasRef}
              width={112}
              height={112}
              style={{ imageRendering: 'pixelated' }}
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
          <h3 className="panel-title">Exportación</h3>
          <div className="field-group">
            <label className="field-label">
              <span>Escala de salida</span>
              <span className="mono">{exportScale}×</span>
            </label>
            <select
              className="field-select"
              value={exportScale}
              onChange={(e) => setExportScale(Number(e.target.value))}
            >
              <option value={1}>1× (Nativo {size}px)</option>
              <option value={2}>2× ({size * 2}px)</option>
              <option value={4}>4× ({size * 4}px)</option>
              <option value={8}>8× ({size * 8}px)</option>
            </select>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <button type="button" className="btn btn-primary" onClick={exportCurrentPng}>
              <Download size={14} /> Exportar Frame (PNG)
            </button>
            <button type="button" className="btn" onClick={exportSpritesheet}>
              <Download size={14} /> Spritesheet + Atlas JSON
            </button>
          </div>
        </div>
      </aside>
    </div>
  );
}
