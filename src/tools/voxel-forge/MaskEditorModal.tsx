import { useCallback, useEffect, useRef, useState } from 'react';
import { Eraser, Paintbrush, RotateCcw, Wand2, X } from 'lucide-react';
import { clamp } from '../../core/color';
import {
  extractCleanedForegroundFromRgba,
  type CropMargins,
  type SampleOptions,
} from '../../core/voxelizer';

type MaskTool = 'erase' | 'restore' | 'wand';

interface MaskEditorModalProps {
  source: HTMLImageElement | HTMLCanvasElement;
  label: string;
  cropMargins: CropMargins;
  sampleOptions: SampleOptions;
  initialMask: Uint8Array | null;
  onSave: (mask: Uint8Array | null) => void;
  onClose: () => void;
}

const GRID = 128;

export function MaskEditorModal({
  source,
  label,
  cropMargins,
  sampleOptions,
  initialMask,
  onSave,
  onClose,
}: MaskEditorModalProps) {
  const [tool, setTool] = useState<MaskTool>('erase');
  const [brushSize, setBrushSize] = useState<number>(4);
  const [wandTol, setWandTol] = useState<number>(34);
  const [version, setVersion] = useState<number>(0);

  const displayCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const baseRgbaRef = useRef<Uint8ClampedArray | null>(null);
  const maskRef = useRef<Uint8Array>(
    initialMask && initialMask.length === GRID * GRID
      ? new Uint8Array(initialMask)
      : new Uint8Array(GRID * GRID)
  );
  const isDrawingRef = useRef<boolean>(false);

  // Sample cropped source once onto a 128x128 RGBA buffer aligned with overrideMask
  useEffect(() => {
    const srcW = source instanceof HTMLImageElement ? source.naturalWidth || source.width : source.width;
    const srcH = source instanceof HTMLImageElement ? source.naturalHeight || source.height : source.height;
    const padX = Math.floor((srcW * clamp(cropMargins.sides, 0, 35)) / 100);
    const padTop = Math.floor((srcH * clamp(cropMargins.top, 0, 35)) / 100);
    const padBot = Math.floor((srcH * clamp(cropMargins.bottom, 0, 35)) / 100);

    const sx = srcW - padX * 2 > 8 ? padX : 0;
    const sy = srcH - padTop - padBot > 8 ? padTop : 0;
    const sw = srcW - padX * 2 > 8 ? srcW - padX * 2 : srcW;
    const sh = srcH - padTop - padBot > 8 ? srcH - padTop - padBot : srcH;

    const off = document.createElement('canvas');
    off.width = GRID;
    off.height = GRID;
    const ctx = off.getContext('2d', { willReadFrequently: true });
    if (!ctx) return;
    ctx.clearRect(0, 0, GRID, GRID);
    ctx.drawImage(source, sx, sy, sw, sh, 0, 0, GRID, GRID);
    baseRgbaRef.current = ctx.getImageData(0, 0, GRID, GRID).data;
    setVersion((v) => v + 1);
  }, [source, cropMargins]);

  const redraw = useCallback(() => {
    const canvas = displayCanvasRef.current;
    const rgba = baseRgbaRef.current;
    if (!canvas || !rgba) return;

    const fg = extractCleanedForegroundFromRgba(rgba, GRID, GRID, GRID, 0, 0, {
      ...sampleOptions,
      cropMargins: { top: 0, sides: 0, bottom: 0 },
      overrideMask: maskRef.current,
    });

    const off = document.createElement('canvas');
    off.width = GRID;
    off.height = GRID;
    const oCtx = off.getContext('2d');
    if (!oCtx) return;

    const imgData = oCtx.createImageData(GRID, GRID);
    for (let i = 0; i < GRID * GRID; i++) {
      const kept = fg.fgMask[i] === 1;
      const srcA = rgba[i * 4 + 3];
      imgData.data[i * 4] = rgba[i * 4];
      imgData.data[i * 4 + 1] = rgba[i * 4 + 1];
      imgData.data[i * 4 + 2] = rgba[i * 4 + 2];
      // Show erased/background pixels dimmed at 22% so user can easily restore shadows
      imgData.data[i * 4 + 3] = kept ? 255 : Math.min(srcA, 56);
    }
    oCtx.putImageData(imgData, 0, 0);

    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(off, 0, 0, canvas.width, canvas.height);
  }, [sampleOptions]);

  useEffect(() => {
    redraw();
  }, [redraw, version]);

  const paintBrush = (cx: number, cy: number, value: 1 | 2) => {
    const mask = maskRef.current;
    const r = Math.max(0, brushSize - 1);
    const rSq = r * r + 0.5;
    for (let dy = -r; dy <= r; dy++) {
      const ny = cy + dy;
      if (ny < 0 || ny >= GRID) continue;
      for (let dx = -r; dx <= r; dx++) {
        if (dx * dx + dy * dy > rSq) continue;
        const nx = cx + dx;
        if (nx < 0 || nx >= GRID) continue;
        mask[ny * GRID + nx] = value;
      }
    }
    redraw();
  };

  const applyMagicWand = (sx: number, sy: number) => {
    const rgba = baseRgbaRef.current;
    if (!rgba) return;
    const mask = maskRef.current;
    const startIdx = sy * GRID + sx;
    const tr = rgba[startIdx * 4];
    const tg = rgba[startIdx * 4 + 1];
    const tb = rgba[startIdx * 4 + 2];
    const tolSq = wandTol * wandTol * 3;

    const visited = new Uint8Array(GRID * GRID);
    const queue = new Int32Array(GRID * GRID);
    let head = 0;
    let tail = 0;
    visited[startIdx] = 1;
    queue[tail++] = startIdx;

    while (head < tail) {
      const idx = queue[head++];
      mask[idx] = 2;
      const x = idx % GRID;
      const y = (idx - x) / GRID;
      const tryPush = (nx: number, ny: number) => {
        if (nx < 0 || nx >= GRID || ny < 0 || ny >= GRID) return;
        const nIdx = ny * GRID + nx;
        if (visited[nIdx]) return;
        const dr = rgba[nIdx * 4] - tr;
        const dg = rgba[nIdx * 4 + 1] - tg;
        const db = rgba[nIdx * 4 + 2] - tb;
        if (dr * dr + dg * dg + db * db <= tolSq) {
          visited[nIdx] = 1;
          queue[tail++] = nIdx;
        }
      };
      tryPush(x - 1, y);
      tryPush(x + 1, y);
      tryPush(x, y - 1);
      tryPush(x, y + 1);
    }
    redraw();
  };

  const getCoords = (e: React.PointerEvent<HTMLCanvasElement>): [number, number] => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = clamp(Math.floor(((e.clientX - rect.left) / rect.width) * GRID), 0, GRID - 1);
    const y = clamp(Math.floor(((e.clientY - rect.top) / rect.height) * GRID), 0, GRID - 1);
    return [x, y];
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    const [x, y] = getCoords(e);
    if (tool === 'wand') {
      applyMagicWand(x, y);
      return;
    }
    isDrawingRef.current = true;
    paintBrush(x, y, tool === 'erase' ? 2 : 1);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!isDrawingRef.current || tool === 'wand') return;
    const [x, y] = getCoords(e);
    paintBrush(x, y, tool === 'erase' ? 2 : 1);
  };

  const handlePointerUp = () => {
    isDrawingRef.current = false;
  };

  const handleReset = () => {
    maskRef.current = new Uint8Array(GRID * GRID);
    redraw();
  };

  const handleApply = () => {
    const hasOverride = maskRef.current.some((v) => v !== 0);
    onSave(hasOverride ? new Uint8Array(maskRef.current) : null);
    onClose();
  };

  return (
    <div className="mask-modal-backdrop" onClick={onClose}>
      <div className="mask-modal-card" onClick={(e) => e.stopPropagation()}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
          <div style={{ minWidth: 0 }}>
            <h3 className="panel-title" style={{ margin: 0 }}>
              Editar Máscara Manual
            </h3>
            <div style={{ fontSize: 11, color: 'var(--text-muted)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {label}
            </div>
          </div>
          <button type="button" className="btn btn-icon" onClick={onClose} title="Cerrar">
            <X size={14} />
          </button>
        </div>

        <canvas
          ref={displayCanvasRef}
          width={256}
          height={256}
          className="mask-modal-canvas checkerboard"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
        />

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 6 }}>
          <button
            type="button"
            className={`btn ${tool === 'erase' ? 'btn-active' : ''}`}
            style={{ fontSize: 11, padding: '6px 4px' }}
            onClick={() => setTool('erase')}
          >
            <Eraser size={13} /> Borrar
          </button>
          <button
            type="button"
            className={`btn ${tool === 'restore' ? 'btn-active' : ''}`}
            style={{ fontSize: 11, padding: '6px 4px' }}
            onClick={() => setTool('restore')}
          >
            <Paintbrush size={13} /> Restaurar
          </button>
          <button
            type="button"
            className={`btn ${tool === 'wand' ? 'btn-active' : ''}`}
            style={{ fontSize: 11, padding: '6px 4px' }}
            onClick={() => setTool('wand')}
          >
            <Wand2 size={13} /> Varita
          </button>
        </div>

        {tool === 'wand' ? (
          <div className="field-group" style={{ marginBottom: 0 }}>
            <label className="field-label">
              <span>Tolerancia de varita</span>
              <span className="mono">{wandTol}</span>
            </label>
            <input
              type="range"
              className="field-range"
              min={8}
              max={85}
              value={wandTol}
              onChange={(e) => setWandTol(Number(e.target.value))}
            />
          </div>
        ) : (
          <div className="field-group" style={{ marginBottom: 0 }}>
            <label className="field-label">
              <span>Tamaño del pincel</span>
              <span className="mono">{brushSize} px</span>
            </label>
            <input
              type="range"
              className="field-range"
              min={1}
              max={10}
              value={brushSize}
              onChange={(e) => setBrushSize(Number(e.target.value))}
            />
          </div>
        )}

        <div style={{ fontSize: 11, color: 'var(--text-muted)', lineHeight: 1.35 }}>
          Las zonas atenuadas se descartan del 3D. Usa <strong>Varita</strong> para borrar cielo u olas, y <strong>Restaurar</strong> para recuperar sombras del cuello o tentáculos.
        </div>

        <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
          <button type="button" className="btn" onClick={handleReset}>
            <RotateCcw size={13} /> Reiniciar
          </button>
          <button type="button" className="btn" style={{ marginLeft: 'auto' }} onClick={onClose}>
            Cancelar
          </button>
          <button type="button" className="btn btn-primary" onClick={handleApply}>
            Aplicar máscara
          </button>
        </div>
      </div>
    </div>
  );
}
