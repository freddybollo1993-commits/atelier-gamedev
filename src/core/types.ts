import type { ComponentType } from 'react';

export type ToolCategory = '2d' | 'color' | 'procedural' | '3d';

export interface PalettePreset {
  id: string;
  name: string;
  author?: string;
  colors: string[];
}

export interface StudioContextProps {
  activePalette: string[];
  activeColor: string;
  setActiveColor: (hex: string) => void;
  setActivePalette: (colors: string[]) => void;
  notify: (message: string) => void;
}

export interface ArtToolDefinition {
  id: string;
  name: string;
  shortName: string;
  category: ToolCategory;
  description: string;
  badge: string;
  component: ComponentType<StudioContextProps>;
}
