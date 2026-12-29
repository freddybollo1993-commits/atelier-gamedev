# Atelier GameDev — Suite de Herramientas Artísticas

Suite web modular creada con **Vite + React + TypeScript** para apoyar el desarrollo de videojuegos con herramientas de creación de arte digital, paletas de color y generación procedural.

## Herramientas incluidas

1. **Estudio de Pixel Art y Sprites** (`src/tools/pixel-editor/`)
   - Resoluciones desde `8×8` hasta `64×64`.
   - Lápiz (`B`), Borrador (`E`), Relleno (`G`), Cuentagotas (`I`), Deshacer/Rehacer (`Ctrl+Z` / `Ctrl+Shift+Z`).
   - Simetría espejo en eje X e Y, cuadrícula y piel de cebolla (*onion skin*).
   - Animación por frames con vista previa en vivo (FPS ajustables).
   - Exportación a **PNG escalado (1×–8×)**, **Spritesheet PNG** y **Atlas JSON**.

2. **Forja Pixel Art 3D (Voxelizador)** (`src/tools/voxel-forge/`)
   - Convierte imágenes de referencia (PNG, JPG, WebP) en modelos voxel 3D en tiempo real.
   - 5 modos de esculpido 3D: **Volumen Orgánico (Inflado)**, **Extrusión Plana**, **Relieve por Luminancia**, **Revolución 360°** y **Frente + Perfil (Visual Hull 2 vistas)**.
   - Eliminación automática de fondo sólido, cuantización opcional a la paleta activa del estudio y malla optimizada sin caras ocultas.
   - Visor 3D interactivo (Three.js) y exportación a **`.GLB` (Godot / Unity / Blender)**, **`.VOX` (MagicaVoxel)**, **`.OBJ`** y **render PNG transparente**.

3. **Forja de Paletas y Armonías** (`src/tools/palette-forge/`)
   - Armonías clásicas (análoga, complementaria, tríada, tétrada, monocromática) y **rampa Hue-Shift para pixel art**.
   - Bloqueo individual de colores, orden por luminancia y presets integrados.
   - Sincronización en un clic con el resto de herramientas del estudio.
   - Exportación a **`.gpl` (Aseprite / GIMP)**, **`.hex`**, **`.json`** y **`.css`**.

3. **Sintetizador de Texturas Tileables** (`src/tools/texture-synth/`)
   - Algoritmos matemáticos sin costuras (*seamless*): Ruido Fractal (FBM), Voronoi Celular, Ladrillos y Damero.
   - Cuantización (*posterize*) para acabados estilizados o pixel art, usando la paleta activa del estudio.
   - Generación en tiempo real de **Normal Map** sin costuras mediante filtro Sobel periódico.
   - Vista previa **3×3** para validar repetición y exportación en **PNG**.

## Requisitos y ejecución

```bash
npm install
npm run dev
```

En Windows PowerShell, si la política de ejecución bloquea `npm.ps1`, utiliza `npm.cmd`:

```powershell
npm.cmd install
npm.cmd run dev
```

### Compilación para producción

```bash
npm run build
```

## Cómo añadir una nueva herramienta artística

El proyecto está organizado con un registro extensible:

1. Crea una carpeta dentro de `src/tools/<tu-herramienta>/`.
2. Exporta un componente React que reciba `StudioContextProps` (`activePalette`, `activeColor`, `setActiveColor`, `setActivePalette`, `notify`).
3. Registra la herramienta en `src/tools/registry.ts` dentro de `ART_TOOLS`.

Ideas para siguientes módulos:
- **Editor de Tilesets y Autotiling (9-slice / Wang tiles)**
- **Generador de Efectos y Partículas 2D (exportación a spritesheet)**
- **Constructor de Elementos de UI / Marcos 9-patch e íconos**
- **Generador de Shaders / Mapas de Dithering**
