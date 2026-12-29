import { hexToRgb } from './color';

export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export function downloadTextFile(content: string, filename: string, mime = 'text/plain;charset=utf-8'): void {
  downloadBlob(new Blob([content], { type: mime }), filename);
}

export function downloadCanvasPng(canvas: HTMLCanvasElement, filename: string): void {
  canvas.toBlob((blob) => {
    if (blob) {
      downloadBlob(blob, filename);
    }
  }, 'image/png');
}

export function formatPaletteGpl(name: string, colors: string[]): string {
  const header = [`GIMP Palette`, `Name: ${name}`, `Columns: 4`, `# Generado con Atelier GameDev`];
  const rows = colors.map((hex, idx) => {
    const { r, g, b } = hexToRgb(hex);
    const pad = (n: number) => String(n).padStart(3, ' ');
    return `${pad(r)} ${pad(g)} ${pad(b)}\tColor ${idx + 1} (${hex})`;
  });
  return [...header, ...rows].join('\n') + '\n';
}

export function formatPaletteHex(colors: string[]): string {
  return colors.map((c) => c.replace(/^#/, '').toLowerCase()).join('\n') + '\n';
}

export function formatPaletteCss(name: string, colors: string[]): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '') || 'palette';
  const lines = colors.map((hex, i) => `  --${slug}-${i + 1}: ${hex};`);
  return `:root {\n${lines.join('\n')}\n}\n`;
}

export function formatPaletteJson(name: string, colors: string[]): string {
  return JSON.stringify(
    {
      name,
      generator: 'Atelier GameDev',
      colors: colors.map((hex, index) => ({
        index,
        hex,
        rgb: hexToRgb(hex),
      })),
    },
    null,
    2
  );
}
