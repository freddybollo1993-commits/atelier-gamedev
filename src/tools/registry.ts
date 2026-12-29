import type { ArtToolDefinition } from '../core/types';
import { PixelEditorTool } from './pixel-editor/PixelEditorTool';
import { PaletteForgeTool } from './palette-forge/PaletteForgeTool';
import { TextureSynthTool } from './texture-synth/TextureSynthTool';

/**
 * Registro central de herramientas artísticas de la suite.
 * Para añadir una nueva herramienta (ej. editor de partículas, tilesets, UI),
 * crea su módulo en `src/tools/<nombre>/` y regístrala aquí.
 */
export const ART_TOOLS: ArtToolDefinition[] = [
  {
    id: 'pixel-editor',
    name: 'Estudio de Pixel Art y Sprites',
    shortName: 'Pixel Art',
    category: '2d',
    badge: '2D / Atlas',
    description: 'Dibuja sprites con simetría, frames animados, piel de cebolla y exportación a Spritesheet + Atlas JSON.',
    component: PixelEditorTool,
  },
  {
    id: 'palette-forge',
    name: 'Forja de Paletas y Armonías',
    shortName: 'Paletas',
    category: 'color',
    badge: 'Color',
    description: 'Crea rampas hue-shift y armonías listas para compartir en toda la suite o exportar (.gpl, .hex, JSON, CSS).',
    component: PaletteForgeTool,
  },
  {
    id: 'texture-synth',
    name: 'Sintetizador de Texturas Tileables',
    shortName: 'Texturas',
    category: 'procedural',
    badge: 'Procedural',
    description: 'Genera materiales sin costuras (FBM, Voronoi, ladrillos) y Normal Maps listos para motores 2D y 3D.',
    component: TextureSynthTool,
  },
];
