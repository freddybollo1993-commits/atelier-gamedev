import { Suspense, useCallback, useRef, useState } from 'react';
import { StudioShell } from './components/StudioShell';
import { DEFAULT_PALETTES } from './core/defaultPalettes';
import { ART_TOOLS } from './tools/registry';

export function App() {
  const [activeToolId, setActiveToolId] = useState<string>(ART_TOOLS[0].id);
  const [activePalette, setActivePalette] = useState<string[]>(DEFAULT_PALETTES[0].colors);
  const [activeColor, setActiveColor] = useState<string>(DEFAULT_PALETTES[0].colors[5]);
  const [toast, setToast] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const notify = useCallback((message: string) => {
    setToast(message);
    if (toastTimerRef.current) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null);
    }, 2600);
  }, []);

  const currentTool = ART_TOOLS.find((t) => t.id === activeToolId) ?? ART_TOOLS[0];
  const ToolComponent = currentTool.component;

  return (
    <>
      <StudioShell
        tools={ART_TOOLS}
        activeToolId={currentTool.id}
        onSelectTool={setActiveToolId}
        activePalette={activePalette}
        activeColor={activeColor}
        onSelectColor={setActiveColor}
        onSelectPresetPalette={(colors) => {
          setActivePalette(colors);
          if (colors[0]) setActiveColor(colors[0]);
          notify('Paleta del estudio actualizada');
        }}
      >
        <Suspense
          fallback={
            <div className="panel" style={{ padding: 32, textAlign: 'center', color: 'var(--text-secondary)' }}>
              Cargando módulo artístico...
            </div>
          }
        >
          <ToolComponent
            activePalette={activePalette}
            activeColor={activeColor}
            setActiveColor={setActiveColor}
            setActivePalette={setActivePalette}
            notify={notify}
          />
        </Suspense>
      </StudioShell>

      {toast && <div className="toast-banner">{toast}</div>}
    </>
  );
}
export default App;
