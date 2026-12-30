import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { Download, Grid2x2, Shuffle } from 'lucide-react';
import type { StudioContextProps } from '../../core/types';
import { clamp } from '../../core/color';
import { downloadCanvasPng } from '../../core/export';
import {
  generateSeamlessTextureBuffers,
  type ColorMode,
  type PatternType,
  type TextureDitherMode,
} from '../../core/textureSynth';

const RESOLUTION_PRESETS = [
  {
    group: 'Pixel Art Retro',
    items: [
      { value: 16, label: '16 × 16 (Micro tile)' },
      { value: 32, label: '32 × 32 (Pixel Art)' },
      { value: 64, label: '64 × 64 (Estándar Retro)' },
    ],
  },
  {
    group: 'Bosses / Tiles HD (128–256)',
    items: [
      { value: 128, label: '128 × 128 (Indie HD)' },
      { value: 192, label: '192 × 192 (Intermedio Hi-Bit)' },
      { value: 256, label: '256 × 256 (Material 2D/3D)' },
    ],
  },
  {
    group: 'Texturas Finas Hi-Bit (256–512)',
    items: [
      { value: 320, label: '320 × 320 (Óptimo agua/espuma/escamas)' },
      { value: 384, label: '384 × 384 (Óptimo detalle Hi-Bit)' },
      { value: 512, label: '512 × 512 (Ilustración/Material máx.)' },
    ],
  },
];

function classifyTextureRange(res: number): string {
  if (res >= 256 && res <= 512) return 'Textura Fina / Ilustración Hi-Bit';
  if (res >= 128) return 'Tile HD / Boss Hi-Bit';
  return 'Tile Pixel Art Clásico';
}

function renderScaledCanvasPng(
  srcCanvas: HTMLCanvasElement,
  scale: number,
  filename: string
): void {
  const s = clamp(Math.round(scale), 1, 4);
  if (s === 1) {
    downloadCanvasPng(srcCanvas, filename);
    return;
  }
  const out = document.createElement('canvas');
  out.width = srcCanvas.width * s;
  out.height = srcCanvas.height * s;
  const ctx = out.getContext('2d');
  if (!ctx) return;
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(srcCanvas, 0, 0, out.width, out.height);
  downloadCanvasPng(out, filename);
}

export function TextureSynthTool({ activePalette, activeColor, notify }: StudioContextProps) {
  const [pattern, setPattern] = useState<PatternType>('water');
  const [resolution, setResolution] = useState<number>(128);
  const [scale, setScale] = useState<number>(6);
  const [octaves, setOctaves] = useState<number>(4);
  const [seed, setSeed] = useState<number>(42);
  const [posterize, setPosterize] = useState<number>(6);
  const [normalStrength, setNormalStrength] = useState<number>(3.0);
  const [colorMode, setColorMode] = useState<ColorMode>('studio-palette');
  const [ditherMode, setDitherMode] = useState<TextureDitherMode>('bayer4');
  const [ditherStrength, setDitherStrength] = useState<number>(0.45);
  const [exportScale, setExportScale] = useState<number>(2);
  const [tilePreview, setTilePreview] = useState<boolean>(true);

  const albedoCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const normalCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const [renderTick, setRenderTick] = useState<number>(0);

  // Defer heavy 512×512 regeneration so sliders remain fluid
  const deferredParams = useDeferredValue({
    pattern,
    resolution,
    scale,
    octaves,
    seed,
    posterize,
    normalStrength,
    colorMode,
    activePalette,
    activeColor,
    ditherMode,
    ditherStrength,
  });

  const paletteUsed = useMemo(() => {
    const out = generateSeamlessTextureBuffers(deferredParams);
    const res = clamp(Math.round(deferredParams.resolution), 16, 512);
    return { out, res };
  }, [deferredParams]);

  useEffect(() => {
    const { out, res } = paletteUsed;

    const albedoCanvas = albedoCanvasRef.current;
    if (albedoCanvas) {
      if (albedoCanvas.width !== res || albedoCanvas.height !== res) {
        albedoCanvas.width = res;
        albedoCanvas.height = res;
      }
      const ctx = albedoCanvas.getContext('2d');
      if (ctx) {
        const img = new ImageData(
          new Uint8ClampedArray(
            out.albedoData.buffer as ArrayBuffer,
            out.albedoData.byteOffset,
            out.albedoData.byteLength
          ),
          res,
          res
        );
        ctx.putImageData(img, 0, 0);
      }
    }

    const normalCanvas = normalCanvasRef.current;
    if (normalCanvas) {
      if (normalCanvas.width !== res || normalCanvas.height !== res) {
        normalCanvas.width = res;
        normalCanvas.height = res;
      }
      const ctx = normalCanvas.getContext('2d');
      if (ctx) {
        const img = new ImageData(
          new Uint8ClampedArray(
            out.normalData.buffer as ArrayBuffer,
            out.normalData.byteOffset,
            out.normalData.byteLength
          ),
          res,
          res
        );
        ctx.putImageData(img, 0, 0);
      }
    }
    setRenderTick((t) => t + 1);
  }, [paletteUsed]);

  // Integer preview scaling for <= 256 (zero mixels); crisp native fit for 320..512
  const previewIsInteger = resolution <= 256;
  const previewIntScale = previewIsInteger ? Math.max(1, Math.floor(256 / resolution)) : 1;
  const previewDisplayPx = previewIsInteger
    ? resolution * previewIntScale
    : Math.min(resolution, 320);

  const exportAlbedo = () => {
    if (!albedoCanvasRef.current) return;
    renderScaledCanvasPng(
      albedoCanvasRef.current,
      exportScale,
      `textura-${pattern}-${resolution}px@${exportScale}x-seed${seed}.png`
    );
    notify(
      `Textura Albedo PNG exportada (${resolution * exportScale}×${resolution * exportScale}px Nearest)`
    );
  };

  const exportNormal = () => {
    if (!normalCanvasRef.current) return;
    renderScaledCanvasPng(
      normalCanvasRef.current,
      exportScale,
      `normal-${pattern}-${resolution}px@${exportScale}x-seed${seed}.png`
    );
    notify(
      `Normal Map PNG exportado (${resolution * exportScale}×${resolution * exportScale}px Nearest)`
    );
  };

  return (
    <div className="tool-two-col">
      {/* Controls */}
      <aside className="panel" style={{ display: 'flex', flexDirection: 'column', gap: 11 }}>
        <h3 className="panel-title">Síntesis Procedural (Tileable)</h3>

        <div className="field-group" style={{ marginBottom: 4 }}>
          <label className="field-label">Algoritmo base</label>
          <select
            className="field-select"
            value={pattern}
            onChange={(e) => setPattern(e.target.value as PatternType)}
          >
            <option value="water">Agua / Espuma Hi-Bit (Olas y crestas)</option>
            <option value="scales">Escamas / Tejas Hi-Bit (Relieve curvo)</option>
            <option value="fbm">Ruido Fractal (FBM — Piedra, Terreno, Musgo)</option>
            <option value="voronoi">Voronoi Celular (Grietas, Roca, Cristal)</option>
            <option value="bricks">Mampostería / Ladrillos (Mazmorras)</option>
            <option value="checker">Damero / Prototipado UV</option>
          </select>
        </div>

        <div className="field-group" style={{ marginBottom: 4 }}>
          <label className="field-label">
            <span>Resolución nativa</span>
            <span className="mono">
              {resolution}×{resolution}
            </span>
          </label>
          <select
            className="field-select"
            value={
              RESOLUTION_PRESETS.some((g) => g.items.some((i) => i.value === resolution))
                ? resolution
                : 'custom'
            }
            onChange={(e) => {
              if (e.target.value !== 'custom') setResolution(Number(e.target.value));
            }}
          >
            {RESOLUTION_PRESETS.map((grp) => (
              <optgroup key={grp.group} label={grp.group}>
                {grp.items.map((item) => (
                  <option key={item.value} value={item.value}>
                    {item.label}
                  </option>
                ))}
              </optgroup>
            ))}
            {!RESOLUTION_PRESETS.some((g) => g.items.some((i) => i.value === resolution)) && (
              <option value="custom">
                Personalizada ({resolution} × {resolution})
              </option>
            )}
          </select>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 4 }}>
            <input
              type="range"
              className="field-range"
              min={16}
              max={512}
              step={16}
              value={resolution}
              onChange={(e) => setResolution(Number(e.target.value))}
            />
            <input
              type="number"
              className="field-input mono"
              style={{ width: 68, padding: '4px 6px' }}
              min={16}
              max={512}
              step={16}
              value={resolution}
              onChange={(e) =>
                setResolution(clamp(Math.round(Number(e.target.value) / 16) * 16 || 16, 16, 512))
              }
            />
          </div>
          <div className="angle-status-pill" style={{ marginTop: 4, marginBottom: 0 }}>
            Rango skill: <strong>{classifyTextureRange(resolution)}</strong>
          </div>
        </div>

        <div className="field-group" style={{ marginBottom: 4 }}>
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
          <div className="field-group" style={{ marginBottom: 4 }}>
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

        <div className="field-group" style={{ marginBottom: 4 }}>
          <label className="field-label">
            <span>Cuantización (Posterize)</span>
            <span className="mono">{posterize >= 32 ? 'Paleta / Suave' : `${posterize} niveles`}</span>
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

        <div className="field-group" style={{ marginBottom: 4 }}>
          <label className="field-label">Dithering controlado Hi-Bit</label>
          <select
            className="field-select"
            value={ditherMode}
            onChange={(e) => setDitherMode(e.target.value as TextureDitherMode)}
          >
            <option value="none">Ninguno (bandas sólidas)</option>
            <option value="bayer2">Bayer 2×2 (trama fina)</option>
            <option value="bayer4">Bayer 4×4 (agua / piedra / espuma)</option>
          </select>
          {ditherMode !== 'none' && (
            <div style={{ marginTop: 4 }}>
              <label className="field-label">
                <span>Intensidad de trama</span>
                <span className="mono">{Math.round(ditherStrength * 100)}%</span>
              </label>
              <input
                type="range"
                className="field-range"
                min={0}
                max={100}
                value={Math.round(ditherStrength * 100)}
                onChange={(e) => setDitherStrength(Number(e.target.value) / 100)}
              />
            </div>
          )}
        </div>

        <div className="field-group" style={{ marginBottom: 4 }}>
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

        <div className="field-group" style={{ marginBottom: 4 }}>
          <label className="field-label">Mapeo de color</label>
          <select
            className="field-select"
            value={colorMode}
            onChange={(e) => setColorMode(e.target.value as ColorMode)}
          >
            <option value="studio-palette">Paleta activa del Estudio</option>
            <option value="active-ramp">Rampa Hi-Bit del color activo (5 tonos)</option>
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

        <div
          style={{
            borderTop: '1px solid var(--border-subtle)',
            paddingTop: 11,
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
          }}
        >
          <div className="field-group" style={{ marginBottom: 2 }}>
            <label className="field-label">
              <span>Exportación Nearest Neighbor</span>
              <span className="mono">{exportScale}×</span>
            </label>
            <select
              className="field-select"
              value={exportScale}
              onChange={(e) => setExportScale(Number(e.target.value))}
            >
              {[1, 2, 3, 4].map((sc) => (
                <option key={sc} value={sc}>
                  {sc}× ({resolution * sc}×{resolution * sc}px)
                </option>
              ))}
            </select>
          </div>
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
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))',
            gap: 18,
          }}
        >
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10 }}>
            <h3 className="panel-title" style={{ margin: 0 }}>
              Albedo / Difuso (
              {previewIsInteger ? `${previewIntScale}× Entero` : `Nativo ${resolution}px`})
            </h3>
            <canvas
              ref={albedoCanvasRef}
              style={{
                width: previewDisplayPx,
                maxWidth: '100%',
                aspectRatio: '1',
                imageRendering: 'pixelated',
                borderRadius: 8,
                border: '1px solid var(--border-strong)',
              }}
            />
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 10 }}>
            <h3 className="panel-title" style={{ margin: 0 }}>
              Normal Map (
              {previewIsInteger ? `${previewIntScale}× Entero` : `Nativo ${resolution}px`})
            </h3>
            <canvas
              ref={normalCanvasRef}
              style={{
                width: previewDisplayPx,
                maxWidth: '100%',
                aspectRatio: '1',
                imageRendering: 'pixelated',
                borderRadius: 8,
                border: '1px solid var(--border-strong)',
              }}
            />
          </div>
        </div>

        {tilePreview && (
          <TiledPreviewBox
            sourceRef={albedoCanvasRef}
            resolution={resolution}
            renderTick={renderTick}
          />
        )}
      </section>
    </div>
  );
}

function TiledPreviewBox({
  sourceRef,
  resolution,
  renderTick,
}: {
  sourceRef: React.RefObject<HTMLCanvasElement | null>;
  resolution: number;
  renderTick: number;
}) {
  const previewRef = useRef<HTMLCanvasElement | null>(null);
  const tileIntScale = resolution <= 128 ? Math.max(1, Math.floor(128 / resolution)) : 1;
  const tilePx = resolution * tileIntScale;
  const totalCanvasPx = tilePx * 3;

  useEffect(() => {
    const src = sourceRef.current;
    const dst = previewRef.current;
    if (!src || !dst) return;
    if (dst.width !== totalCanvasPx || dst.height !== totalCanvasPx) {
      dst.width = totalCanvasPx;
      dst.height = totalCanvasPx;
    }
    const ctx = dst.getContext('2d');
    if (!ctx) return;

    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, totalCanvasPx, totalCanvasPx);
    for (let y = 0; y < 3; y++) {
      for (let x = 0; x < 3; x++) {
        ctx.drawImage(src, x * tilePx, y * tilePx, tilePx, tilePx);
      }
    }
  }, [sourceRef, resolution, tilePx, totalCanvasPx, renderTick]);

  return (
    <div
      style={{
        borderTop: '1px solid var(--border-subtle)',
        paddingTop: 16,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        gap: 10,
      }}
    >
      <h3 className="panel-title" style={{ margin: 0 }}>
        Prueba de Repetición Continua (3×3 Seamless · {tileIntScale}× por tile)
      </h3>
      <canvas
        ref={previewRef}
        width={totalCanvasPx}
        height={totalCanvasPx}
        style={{
          width: '100%',
          maxWidth: Math.min(480, totalCanvasPx),
          aspectRatio: '1',
          imageRendering: 'pixelated',
          borderRadius: 8,
          border: '1px solid var(--border-strong)',
        }}
      />
    </div>
  );
}
