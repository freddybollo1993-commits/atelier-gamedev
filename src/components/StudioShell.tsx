import { Box, Gamepad2, Grid3x3, Layers, Palette } from 'lucide-react';
import type { ArtToolDefinition } from '../core/types';
import { DEFAULT_PALETTES } from '../core/defaultPalettes';

interface StudioShellProps {
  tools: ArtToolDefinition[];
  activeToolId: string;
  onSelectTool: (id: string) => void;
  activePalette: string[];
  activeColor: string;
  onSelectColor: (hex: string) => void;
  onSelectPresetPalette: (colors: string[]) => void;
  children: React.ReactNode;
}

function ToolIcon({ category }: { category: ArtToolDefinition['category'] }) {
  if (category === '2d') return <Grid3x3 size={17} />;
  if (category === '3d') return <Box size={17} />;
  if (category === 'color') return <Palette size={17} />;
  return <Layers size={17} />;
}

export function StudioShell({
  tools,
  activeToolId,
  onSelectTool,
  activePalette,
  activeColor,
  onSelectColor,
  onSelectPresetPalette,
  children,
}: StudioShellProps) {
  const activeTool = tools.find((t) => t.id === activeToolId) ?? tools[0];

  return (
    <div className="studio-layout">
      <aside className="studio-sidebar">
        <div className="brand-header">
          <div className="brand-icon">
            <Gamepad2 size={20} />
          </div>
          <div>
            <div className="brand-title">Atelier GameDev</div>
            <div className="brand-subtitle">Suite Artística 2D/3D</div>
          </div>
        </div>

        <div>
          <div className="sidebar-section-title">Herramientas</div>
          <nav className="tool-nav">
            {tools.map((tool) => {
              const isActive = tool.id === activeTool.id;
              return (
                <button
                  key={tool.id}
                  type="button"
                  className={`tool-nav-btn ${isActive ? 'active' : ''}`}
                  onClick={() => onSelectTool(tool.id)}
                >
                  <span className="tool-nav-main">
                    <span style={{ color: isActive ? 'var(--accent-hover)' : 'var(--text-secondary)' }}>
                      <ToolIcon category={tool.category} />
                    </span>
                    <span style={{ minWidth: 0 }}>
                      <div className="tool-nav-name">{tool.shortName}</div>
                      <div className="tool-nav-desc">{tool.badge}</div>
                    </span>
                  </span>
                </button>
              );
            })}
          </nav>
        </div>

        <div className="palette-dock">
          <div className="palette-dock-header">
            <span>Paleta del Estudio</span>
            <input
              type="color"
              value={activeColor}
              onChange={(e) => onSelectColor(e.target.value)}
              title="Color activo personalizado"
              style={{ width: 22, height: 22, border: 'none', background: 'transparent', cursor: 'pointer', padding: 0 }}
            />
          </div>

          <div className="swatch-grid">
            {activePalette.map((hex, i) => (
              <button
                key={`${hex}-${i}`}
                type="button"
                className={`swatch-btn ${activeColor.toLowerCase() === hex.toLowerCase() ? 'selected' : ''}`}
                style={{ background: hex }}
                title={hex}
                onClick={() => onSelectColor(hex)}
              />
            ))}
          </div>

          <select
            className="field-select"
            aria-label="Cambiar paleta rápida"
            defaultValue=""
            onChange={(e) => {
              const preset = DEFAULT_PALETTES.find((p) => p.id === e.target.value);
              if (preset) {
                onSelectPresetPalette(preset.colors);
              }
            }}
          >
            <option value="" disabled>
              Cargar preset rápido...
            </option>
            {DEFAULT_PALETTES.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} ({p.colors.length})
              </option>
            ))}
          </select>
        </div>
      </aside>

      <div className="studio-main">
        <header className="studio-topbar">
          <div className="topbar-title-group">
            <h1 className="topbar-title">{activeTool.name}</h1>
            <span className="topbar-subtitle">{activeTool.description}</span>
          </div>
          <span className="tool-badge">{activeTool.badge}</span>
        </header>

        <main className="studio-content">{children}</main>
      </div>
    </div>
  );
}
