import type { PalettePreset } from './types';

export const DEFAULT_PALETTES: PalettePreset[] = [
  {
    id: 'hi-bit-32',
    name: 'Hi-Bit 32-Bit (Rampas)',
    colors: [
      // Acero / Sombra fría
      '#131024', '#2b2847', '#5a5f82', '#9fb1c9',
      // Piel (sombra violeta -> luz cálida)
      '#4f2836', '#9e534f', '#d98f71', '#f7d2ab',
      // Agua / Cian Hi-Bit
      '#12244a', '#1d5b8a', '#35a9c9', '#9ef0e6',
      // Bosque / Musgo
      '#15292c', '#265c4b', '#52a357', '#b7db79',
      // Fuego / Oro
      '#421524', '#9e2b35', '#e67835', '#ffe17d',
    ],
  },
  {
    id: 'atelier-fantasy',
    name: 'Fantasía Indie',
    colors: [
      '#141013',
      '#2c1e31',
      '#513a52',
      '#845ec2',
      '#4b7bec',
      '#45aaf2',
      '#26de81',
      '#a3cb38',
      '#fed330',
      '#fd9644',
      '#fc5c65',
      '#f7f1e3',
    ],
  },
  {
    id: 'pico-inspired',
    name: 'Retro 16-Bit',
    colors: [
      '#0d0c1d',
      '#161b33',
      '#474973',
      '#a69cac',
      '#f1dac4',
      '#e63946',
      '#f4a261',
      '#e9c46a',
      '#2a9d8f',
      '#457b9d',
      '#8ecae6',
      '#b5179e',
    ],
  },
  {
    id: 'moss-ruins',
    name: 'Ruinas de Musgo',
    colors: [
      '#131a18',
      '#21302b',
      '#354f44',
      '#52796f',
      '#84a98c',
      '#cad2c5',
      '#d9ae7e',
      '#b57c4a',
      '#7f4f24',
      '#4a2c1d',
    ],
  },
  {
    id: 'cyber-dusk',
    name: 'Neón Crepuscular',
    colors: [
      '#0b0914',
      '#1b1333',
      '#3c1e5c',
      '#7b2cbf',
      '#c77dff',
      '#ff2a85',
      '#ff758f',
      '#00f5d4',
      '#00bbf9',
      '#fee440',
    ],
  },
];
