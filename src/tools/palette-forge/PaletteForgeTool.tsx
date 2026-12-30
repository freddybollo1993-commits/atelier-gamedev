import { useState } from 'react';
import {
  ArrowDownWideNarrow,
  Check,
  Copy,
  Download,
  Lock,
  Shuffle,
  Sparkles,
  Unlock,
} from 'lucide-react';
import type { StudioContextProps } from '../../core/types';
import {
  generateHarmony,
  normalizeHex,
  relativeLuminance,
  sortPaletteByLuminance,
  type HarmonyMode,
} from '../../core/color';
import { DEFAULT_PALETTES } from '../../core/defaultPalettes';
import {
  downloadTextFile,
  formatPaletteCss,
  formatPaletteGpl,
  formatPaletteHex,
  formatPaletteJson,
} from '../../core/export';

interface SwatchItem {
  hex: string;
  locked: boolean;
}

const HARMONY_LABELS: Record<HarmonyMode, string> = {
  'hue-shift-ramp': 'Rampa Hue-Shift (Frío → Cálido)',
  'hibit-material-ramp': 'Rampa Material Hi-Bit (4–6 tonos)',
  analogous: 'Análoga (Atmósfera)',
  complementary: 'Complementaria (Contraste)',
  triadic: 'Tríada (Estilizada)',
  'split-complementary': 'Complementaria Dividida',
  tetradic: 'Tétrada (Mundo rico)',
  monochromatic: 'Monocromática',
};

function randomHexColor(): string {
  const n = Math.floor(Math.random() * 0xffffff);
  return '#' + n.toString(16).padStart(6, '0');
}

export function PaletteForgeTool({
  activePalette,
  setActivePalette,
  setActiveColor,
  notify,
}: StudioContextProps) {
  const [paletteName, setPaletteName] = useState<string>('Mi Paleta Indie');
  const [baseColor, setBaseColor] = useState<string>('#7c6df0');
  const [mode, setMode] = useState<HarmonyMode>('hue-shift-ramp');
  const [count, setCount] = useState<number>(8);
  const [swatches, setSwatches] = useState<SwatchItem[]>(() =>
    activePalette.slice(0, 8).map((hex) => ({ hex, locked: false }))
  );

  const regenerate = (nextBase = baseColor, nextMode = mode, nextCount = count) => {
    const generated = generateHarmony(nextBase, nextMode, nextCount);
    setSwatches((prev) =>
      generated.map((hex, i) => {
        const existing = prev[i];
        if (existing?.locked) return existing;
        return { hex, locked: false };
      })
    );
  };

  const handleRandomBase = () => {
    const next = randomHexColor();
    setBaseColor(next);
    regenerate(next, mode, count);
  };

  const toggleLock = (index: number) => {
    setSwatches((prev) => prev.map((s, i) => (i === index ? { ...s, locked: !s.locked } : s)));
  };

  const updateSwatchColor = (index: number, hex: string) => {
    setSwatches((prev) => prev.map((s, i) => (i === index ? { ...s, hex: normalizeHex(hex) } : s)));
  };

  const handleSortLuminance = () => {
    const sorted = sortPaletteByLuminance(swatches.map((s) => s.hex));
    setSwatches(sorted.map((hex) => ({ hex, locked: false })));
  };

  const handleApplyToStudio = () => {
    const colors = swatches.map((s) => s.hex);
    setActivePalette(colors);
    if (colors[0]) setActiveColor(colors[0]);
    notify(`Paleta "${paletteName}" aplicada a todo el estudio`);
  };

  const copyHex = async (hex: string) => {
    try {
      await navigator.clipboard.writeText(hex);
      notify(`Copiado ${hex}`);
    } catch {
      notify(`Color seleccionado: ${hex}`);
    }
    setActiveColor(hex);
  };

  const hexList = swatches.map((s) => s.hex);
  const slug =
    paletteName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)/g, '') || 'paleta';

  return (
    <div className="tool-two-col">
      {/* Controls panel */}
      <aside className="panel" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <div>
          <h3 className="panel-title">Generador de Armonías</h3>

          <div className="field-group">
            <label className="field-label">Nombre de la paleta</label>
            <input
              type="text"
              className="field-input"
              value={paletteName}
              onChange={(e) => setPaletteName(e.target.value)}
            />
          </div>

          <div className="field-group">
            <label className="field-label">
              <span>Color base</span>
              <span className="mono">{baseColor}</span>
            </label>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                type="color"
                value={baseColor}
                onChange={(e) => {
                  setBaseColor(e.target.value);
                  regenerate(e.target.value, mode, count);
                }}
                style={{ width: 44, height: 34, border: 'none', background: 'transparent', cursor: 'pointer' }}
              />
              <button type="button" className="btn" style={{ flex: 1 }} onClick={handleRandomBase}>
                <Shuffle size={14} /> Color aleatorio
              </button>
            </div>
          </div>

          <div className="field-group">
            <label className="field-label">Regla de armonía</label>
            <select
              className="field-select"
              value={mode}
              onChange={(e) => {
                const nextMode = e.target.value as HarmonyMode;
                setMode(nextMode);
                const nextCount =
                  nextMode === 'hibit-material-ramp' ? Math.max(4, Math.min(6, count)) : count;
                if (nextCount !== count) setCount(nextCount);
                regenerate(baseColor, nextMode, nextCount);
              }}
            >
              {(Object.keys(HARMONY_LABELS) as HarmonyMode[]).map((k) => (
                <option key={k} value={k}>
                  {HARMONY_LABELS[k]}
                </option>
              ))}
            </select>
          </div>

          <div className="field-group">
            <label className="field-label">
              <span>Cantidad de colores</span>
              <span className="mono">{count}</span>
            </label>
            <input
              type="range"
              className="field-range"
              min={4}
              max={mode === 'hibit-material-ramp' ? 6 : 16}
              value={count}
              onChange={(e) => {
                const nextCount = Number(e.target.value);
                setCount(nextCount);
                regenerate(baseColor, mode, nextCount);
              }}
            />
          </div>

          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" className="btn btn-primary" style={{ flex: 1 }} onClick={() => regenerate()}>
              <Sparkles size={14} /> Regenerar
            </button>
            <button type="button" className="btn" onClick={handleSortLuminance} title="Ordenar por luminancia">
              <ArrowDownWideNarrow size={14} />
            </button>
          </div>
        </div>

        <div style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: 14 }}>
          <h3 className="panel-title">Presets Artísticos</h3>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {DEFAULT_PALETTES.map((preset) => (
              <button
                key={preset.id}
                type="button"
                className="btn"
                style={{ justifyContent: 'space-between', padding: '8px 10px' }}
                onClick={() => {
                  setPaletteName(preset.name);
                  setCount(preset.colors.length);
                  setSwatches(preset.colors.map((hex) => ({ hex, locked: false })));
                }}
              >
                <span>{preset.name}</span>
                <span style={{ display: 'flex', gap: 2 }}>
                  {preset.colors.slice(0, 6).map((c) => (
                    <span
                      key={c}
                      style={{
                        width: 10,
                        height: 10,
                        borderRadius: 2,
                        background: c,
                        display: 'inline-block',
                      }}
                    />
                  ))}
                </span>
              </button>
            ))}
          </div>
        </div>

        <div style={{ borderTop: '1px solid var(--border-subtle)', paddingTop: 14 }}>
          <h3 className="panel-title">Exportar Paleta</h3>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
            <button
              type="button"
              className="btn"
              onClick={() => {
                downloadTextFile(formatPaletteGpl(paletteName, hexList), `${slug}.gpl`);
                notify('Exportado en formato .GPL (Aseprite/GIMP)');
              }}
            >
              <Download size={13} /> .GPL
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => {
                downloadTextFile(formatPaletteHex(hexList), `${slug}.hex`);
                notify('Exportado en formato .HEX');
              }}
            >
              <Download size={13} /> .HEX
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => {
                downloadTextFile(formatPaletteJson(paletteName, hexList), `${slug}.json`, 'application/json');
                notify('Exportado en formato .JSON');
              }}
            >
              <Download size={13} /> .JSON
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => {
                downloadTextFile(formatPaletteCss(paletteName, hexList), `${slug}.css`, 'text/css');
                notify('Exportado en formato CSS');
              }}
            >
              <Download size={13} /> .CSS
            </button>
          </div>
        </div>
      </aside>

      {/* Swatches board */}
      <section className="panel" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
          <div>
            <h3 className="panel-title" style={{ marginBottom: 4 }}>
              Muestrario — {paletteName}
            </h3>
            <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              Bloquea tonos clave antes de regenerar o haz clic en un color para copiarlo.
            </span>
          </div>
          <button type="button" className="btn btn-primary" onClick={handleApplyToStudio}>
            <Check size={14} /> Usar en todo el Estudio
          </button>
        </div>

        {/* Continuous gradient / ramp preview */}
        <div
          style={{
            display: 'flex',
            height: 28,
            borderRadius: 8,
            overflow: 'hidden',
            border: '1px solid var(--border-subtle)',
          }}
        >
          {swatches.map((s, idx) => (
            <div key={idx} style={{ flex: 1, background: s.hex }} title={s.hex} />
          ))}
        </div>

        <div className="palette-cards-grid">
          {swatches.map((swatch, idx) => {
            const isLight = relativeLuminance(swatch.hex) > 0.62;
            return (
              <div key={idx} className="palette-card">
                <div className="palette-card-color" style={{ background: swatch.hex }}>
                  <button
                    type="button"
                    className="btn btn-icon"
                    style={{
                      background: isLight ? 'rgba(0,0,0,0.22)' : 'rgba(255,255,255,0.16)',
                      border: 'none',
                      color: isLight ? '#111' : '#fff',
                    }}
                    onClick={() => toggleLock(idx)}
                    title={swatch.locked ? 'Desbloquear color' : 'Bloquear color'}
                  >
                    {swatch.locked ? <Lock size={13} /> : <Unlock size={13} />}
                  </button>
                </div>

                <div className="palette-card-meta">
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 4 }}>
                    <span className="mono" style={{ fontSize: 12, fontWeight: 600 }}>
                      {swatch.hex.toUpperCase()}
                    </span>
                    <button
                      type="button"
                      className="btn btn-icon"
                      style={{ padding: 4 }}
                      onClick={() => copyHex(swatch.hex)}
                      title="Copiar y usar color"
                    >
                      <Copy size={12} />
                    </button>
                  </div>
                  <input
                    type="color"
                    value={swatch.hex}
                    onChange={(e) => updateSwatchColor(idx, e.target.value)}
                    style={{ width: '100%', height: 22, border: 'none', background: 'transparent', cursor: 'pointer' }}
                  />
                </div>
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
}
