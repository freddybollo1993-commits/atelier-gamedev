import { useEffect, useMemo, useRef, useState } from 'react';
import { Download, Grid2x2, Shuffle } from 'lucide-react';
import type { StudioContextProps } from '../../core/types';
import { clamp, interpolatePaletteColor, sortPaletteByLuminance } from '../../core/color';
import { downloadCanvasPng } from '../../core/export';

type PatternType = 'fbm' | 'voronoi' | 'bricks' | 'checker';
type ColorMode = 'studio-palette' | 'grayscale';

// Deterministic hash for seamless periodic noise
function hash2D(ix: number, iy: number, seed: number): number {
  let n = Math.imul(ix, 374761393) + Math.imul(iy, 668265263) + Math.imul(seed, 1442695041);
  n = (n ^ (n >>> 13)) >>> 0;
  n = Math.imul(n, 1274126177) >>> 0;
  return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
}

function smoothstep(t: number): number {
  return t * t * (3 - 2 * t);
}

function periodicValueNoise(u: number, v: number, period: number, seed: number): number {
  const x = u * period;
  const y = v * period;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = smoothstep(x - x0);
  const fy = smoothstep(y - y0);

  const p = Math.max(1, Math.round(period));
  const ix0 = ((x0 % p) + p) % p;
  const iy0 = ((y0 % p) + p) % p;
  const ix1 = (ix0 + 1) % p;
  const iy1 = (iy0 + 1) % p;

  const v00 = hash2D(ix0, iy0, seed);
  const v10 = hash2D(ix1, iy0, seed);
  const v01 = hash2D(ix0, iy1, seed);
  const v11 = hash2D(ix1, iy1, seed);

  const top = v00 + (v10 - v00) * fx;
  const bottom = v01 + (v11 - v01) * fx;
  return top + (bottom - top) * fy;
}

function sampleHeight(
  u: number,
  v: number,
  pattern: PatternType,
  scale: number,
  octaves: number,
  seed: number
): number {
  if (pattern === 'fbm') {
    let value = 0;
    let amp = 0.5;
    let freq = Math.max(2, Math.round(scale));
    let norm = 0;
    for (let o = 0; o < octaves; o++) {
      value += periodicValueNoise(u, v, freq, seed + o * 97) * amp;
      norm += amp;
      amp *= 0.5;
      freq *= 2;
    }
    return value / norm;
  }

  if (pattern === 'voronoi') {
    const cells = Math.max(2, Math.round(scale));
    const x = u * cells;
    const y = v * cells;
    const gx = Math.floor(x);
    const gy = Math.floor(y);
    let minDist = 999;

    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const cx = ((gx + dx) % cells + cells) % cells;
        const cy = ((gy + dy) % cells + cells) % cells;
        const px = gx + dx + hash2D(cx, cy, seed);
        const py = gy + dy + hash2D(cx, cy, seed + 131);
        const dist = Math.hypot(x - px, y - py);
        if (dist < minDist) minDist = dist;
      }
    }
    return clamp(1 - minDist * 1.15, 0, 1);
  }

  if (pattern === 'bricks') {
    const rows = Math.max(2, Math.round(scale));
    const cols = Math.max(2, Math.round(scale / 2));
    const ry = v * rows;
    const rowIdx = Math.floor(ry);
    const offset = rowIdx % 2 === 0 ? 0 : 0.5;
    const rx = u * cols + offset;
    const fx = rx - Math.floor(rx);
    const fy = ry - rowIdx;
    const mortar = 0.08;
    if (fx < mortar || fy < mortar) return 0.12;
    const brickVariation = hash2D(((Math.floor(rx) % cols) + cols) % cols, rowIdx % rows, seed) * 0.25;
    const bevel = Math.min(1, Math.min(fx - mortar, 1 - fx, fy - mortar, 1 - fy) * 8);
    return clamp(0.45 + brickVariation + bevel * 0.25, 0, 1);
  }

  // Checkerboard
  const tiles = Math.max(2, Math.round(scale));
  const ix = Math.floor(u * tiles);
  const iy = Math.floor(v * tiles);
  return (ix + iy) % 2 === 0 ? 0.85 : 0.2;
}

export function TextureSynthTool({ activePalette, notify }: StudioContextProps) {
  const [pattern, setPattern] = useState<PatternType>('fbm');
  const [resolution, setResolution] = useState<number>(64);
  const [scale, setScale] = useState<number>(6);
  const [octaves, setOctaves] = useState<number>(4);
  const [seed, setSeed] = useState<number>(42);
  const [posterize, setPosterize] = useState<number>(6);
  const [normalStrength, setNormalStrength] = useState<number>(3.0);
  const [colorMode, setColorMode] = useState<ColorMode>('studio-palette');
  const [tilePreview, setTilePreview] = useState<boolean>(true);

  const albedoCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const normalCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const heightDataRef = useRef<Float32Array | null>(null);

  const sortedPalette = useMemo(() => sortPaletteByLuminance(activePalette), [activePalette]);

  useEffect(() => {
    const heights = new Float32Array(resolution * resolution);
    for (let y = 0; y < resolution; y++) {
      for (let x = 0; x < resolution; x++) {
        let h = sampleHeight(x / resolution, y / resolution, pattern, scale, octaves, seed);
        if (posterize > 1 && posterize < 32) {
          h = Math.round(h * (posterize - 1)) / (posterize - 1);
        }
        heights[y * resolution + x] = clamp(h, 0, 1);
      }
    }
    heightDataRef.current = heights;

    // Draw albedo
    const albedoCanvas = albedoCanvasRef.current;
    if (albedoCanvas) {
      albedoCanvas.width = resolution;
      albedoCanvas.height = resolution;
      const ctx = albedoCanvas.getContext('2d');
      if (ctx) {
        const img = ctx.createImageData(resolution, resolution);
        for (let i = 0; i < heights.length; i++) {
          const h = heights[i];
          const rgb =
            colorMode === 'studio-palette'
              ? interpolatePaletteColor(sortedPalette, h)
              : { r: Math.round(h * 255), g: Math.round(h * 255), b: Math.round(h * 255) };
          img.data[i * 4] = rgb.r;
          img.data[i * 4 + 1] = rgb.g;
          img.data[i * 4 + 2] = rgb.b;
          img.data[i * 4 + 3] = 255;
        }
        ctx.putImageData(img, 0, 0);
      }
    }

    // Draw seamless normal map (periodic Sobel gradient)
    const normalCanvas = normalCanvasRef.current;
    if (normalCanvas) {
      normalCanvas.width = resolution;
      normalCanvas.height = resolution;
      const ctx = normalCanvas.getContext('2d');
      if (ctx) {
        const img = ctx.createImageData(resolution, resolution);
        const at = (x: number, y: number) => {
          const wx = ((x % resolution) + resolution) % resolution;
          const wy = ((y % resolution) + resolution) % resolution;
          return heights[wy * resolution + wx];
        };

        for (let y = 0; y < resolution; y++) {
          for (let x = 0; x < resolution; x++) {
            const tl = at(x - 1, y - 1);
            const t = at(x, y - 1);
            const tr = at(x + 1, y - 1);
            const l = at(x - 1, y);
            const r = at(x + 1, y);
            const bl = at(x - 1, y + 1);
            const b = at(x, y + 1);
            const br = at(x + 1, y + 1);

            const dx = (tr + 2 * r + br - (tl + 2 * l + bl)) * normalStrength;
            const dy = (bl + 2 * b + br - (tl + 2 * t + tr)) * normalStrength;
            const dz = 1.0;
            const len = Math.hypot(dx, dy, dz) || 1;

            const nx = -dx / len;
            const ny = -dy / len;
            const nz = dz / len;

            const idx = (y * resolution + x) * 4;
            img.data[idx] = Math.round((nx * 0.5 + 0.5) * 255);
            img.data[idx + 1] = Math.round((ny * 0.5 + 0.5) * 255);
            img.data[idx + 2] = Math.round((nz * 0.5 + 0.5) * 255);
            img.data[idx + 3] = 255;
          }
        }
        ctx.putImageData(img, 0, 0);
      }
    }
  }, [pattern, resolution, scale, octaves, seed, posterize, normalStrength, colorMode, sortedPalette]);

  const exportAlbedo = () => {
    if (!albedoCanvasRef.current) return;
    downloadCanvasPng(albedoCanvasRef.current, `textura-${pattern}-${resolution}px-seed${seed}.png`);
    notify('Textura Albedo PNG exportada');
  };

  const exportNormal = () => {
    if (!normalCanvasRef.current) return;
    downloadCanvasPng(normalCanvasRef.current, `normal-${pattern}-${resolution}px-seed${seed}.png`);
    notify('Normal Map PNG exportado');
  };

  return (
    <div className="tool-two-col">
      {/* Controls */}
      <aside className="panel" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <h3 className="panel-title">Síntesis Procedural (Tileable)</h3>

        <div className="field-group">
          <label className="field-label">Algoritmo base</label>
          <select className="field-select" value={pattern} onChange={(e) => setPattern(e.target.value as PatternType)}>
            <option value="fbm">Ruido Fractal (FBM — Piedra, Terreno, Musgo)</option>
            <option value="voronoi">Voronoi Celular (Escamas, Grietas, Agua)</option>
            <option value="bricks">Mampostería / Ladrillos (Mazmorras)</option>
            <option value="checker">Damero / Prototipado UV</option>
          </select>
        </div>

        <div className="field-group">
          <label className="field-label">
            <span>Resolución</span>
            <span className="mono">
              {resolution}×{resolution}
            </span>
          </label>
          <select className="field-select" value={resolution} onChange={(e) => setResolution(Number(e.target.value))}>
            <option value={32}>32 × 32 (Pixel Art)</option>
            <option value={64}>64 × 64 (Estándar Retro)</option>
            <option value={128}>128 × 128 (Indie HD)</option>
            <option value={256}>256 × 256 (Material 2D/3D)</option>
          </select>
        </div>

        <div className="field-group">
          <label className="field-label">
            <span>Escala / Frecuencia</span>
            <span className="mono">{scale}</span>
          </label>
          <input
            type="range"
            className="field-range"
            min={2}
            max={16}
            value={scale}
            onChange={(e) => setScale(Number(e.target.value))}
          />
        </div>

        {pattern === 'fbm' && (
          <div className="field-group">
            <label className="field-label">
              <span>Octavas de detalle</span>
              <span className="mono">{octaves}</span>
            </label>
            <input
              type="range"
              className="field-range"
              min={1}
              max={6}
              value={octaves}
              onChange={(e) => setOctaves(Number(e.target.value))}
            />
          </div>
        )}

        <div className="field-group">
          <label className="field-label">
            <span>Cuantización (Posterize)</span>
            <span className="mono">{posterize >= 32 ? 'Suave' : `${posterize} niveles`}</span>
          </label>
          <input
            type="range"
            className="field-range"
            min={2}
            max={32}
            value={posterize}
            onChange={(e) => setPosterize(Number(e.target.value))}
          />
        </div>

        <div className="field-group">
          <label className="field-label">
            <span>Relieve del Normal Map</span>
            <span className="mono">{normalStrength.toFixed(1)}</span>
          </label>
          <input
            type="range"
            className="field-range"
            min={0.5}
            max={8}
            step={0.5}
            value={normalStrength}
            onChange={(e) => setNormalStrength(Number(e.target.value))}
          />
        </div>

        <div className="field-group">
          <label className="field-label">Mapeo de color</label>
          <select className="field-select" value={colorMode} onChange={(e) => setColorMode(e.target.value as ColorMode)}>
            <option value="studio-palette">Paleta activa del Estudio</option>
            <option value="grayscale">Escala de grises (Heightmap)</option>
          </select>
        </div>

        <div style={{ display: 'flex', gap: 8 }}>
          <button
            type="button"
            className="btn"
            style={{ flex: 1 }}
            onClick={() => setSeed(Math.floor(Math.random() * 99999))}
          >
            <Shuffle size={14} /> Semilla #{seed}
          </button>
          <button
            type="button"
            className={`btn ${tilePreview ? 'btn-active' : ''}`}
            onClick={() => setTilePreview((v) => !v)}
            title="Vista repetida 3×3 para comprobar bordes"
          >
            <Grid2x2 size={14} /> 3×3
          </button>
        </div>

        <div style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
          <button type="button" className="btn btn-primary" onClick={exportAlbedo}>
            <Download size={14} /> Exportar Textura (PNG)
          </button>
          <button type="button" className="btn" onClick={exportNormal}>
            <Download size={14} /> Exportar Normal Map (PNG)
          </button>
        </div>
      </aside>

      {/* Output previews */}
      <section className="panel" style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 18 }}>
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10 }}>
            <h3 className="panel-title" style={{ margin: 0 }}>
              Albedo / Difuso (Tile 1×1)
            </h3>
            <canvas
              ref={albedoCanvasRef}
              style={{
                width: 240,
                height: 240,
                imageRendering: 'pixelated',
                borderRadius: 8,
                border: '1px solid var(--border-strong)',
              }}
            />
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10 }}>
            <h3 className="panel-title" style={{ margin: 0 }}>
              Normal Map (Iluminación 2D/3D)
            </h3>
            <canvas
              ref={normalCanvasRef}
              style={{
                width: 240,
                height: 240,
                imageRendering: 'pixelated',
                borderRadius: 8,
                border: '1px solid var(--border-strong)',
              }}
            />
          </div>
        </div>

        {tilePreview && (
          <TiledPreviewBox sourceRef={albedoCanvasRef} deps={[pattern, resolution, scale, octaves, seed, posterize, colorMode, sortedPalette]} />
        )}
      </section>
    </div>
  );
}

function TiledPreviewBox({
  sourceRef,
  deps,
}: {
  sourceRef: React.RefObject<HTMLCanvasElement | null>;
  deps: unknown[];
}) {
  const previewRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const src = sourceRef.current;
    const dst = previewRef.current;
    if (!src || !dst) return;
    const ctx = dst.getContext('2d');
    if (!ctx) return;

    ctx.imageSmoothingEnabled = false;
    const tileW = dst.width / 3;
    const tileH = dst.height / 3;
    for (let y = 0; y < 3; y++) {
      for (let x = 0; x < 3; x++) {
        ctx.drawImage(src, x * tileW, y * tileH, tileW, tileH);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  return (
    <div style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: 16, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10 }}>
      <h3 className="panel-title" style={{ margin: 0 }}>
        Prueba de Repetición Continua (3×3 Seamless)
      </h3>
      <canvas
        ref={previewRef}
        width={384}
        height={384}
        style={{
          width: '100%',
          maxWidth: 384,
          aspectRatio: '1',
          imageRendering: 'pixelated',
          borderRadius: 8,
          border: '1px solid var(--border-strong)',
        }}
      />
    </div>
  );
}
