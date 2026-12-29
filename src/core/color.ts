export interface RGB {
  r: number;
  g: number;
  b: number;
}

export interface HSL {
  h: number; // 0..360
  s: number; // 0..100
  l: number; // 0..100
}

export type HarmonyMode =
  | 'analogous'
  | 'complementary'
  | 'triadic'
  | 'split-complementary'
  | 'tetradic'
  | 'monochromatic'
  | 'hue-shift-ramp'
  | 'hibit-material-ramp';

export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function normalizeHex(hex: string): string {
  const clean = hex.trim().replace(/^#/, '');
  if (/^[0-9a-fA-F]{3}$/.test(clean)) {
    return (
      '#' +
      clean
        .split('')
        .map((c) => c + c)
        .join('')
        .toLowerCase()
    );
  }
  if (/^[0-9a-fA-F]{6}$/.test(clean)) {
    return '#' + clean.toLowerCase();
  }
  return '#ffffff';
}

export function hexToRgb(hex: string): RGB {
  const n = normalizeHex(hex).slice(1);
  return {
    r: parseInt(n.slice(0, 2), 16),
    g: parseInt(n.slice(2, 4), 16),
    b: parseInt(n.slice(4, 6), 16),
  };
}

export function rgbToHex({ r, g, b }: RGB): string {
  const toHex = (v: number) => clamp(Math.round(v), 0, 255).toString(16).padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

export function rgbToHsl({ r, g, b }: RGB): HSL {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;
  let h = 0;
  const l = (max + min) / 2;
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));

  if (d !== 0) {
    switch (max) {
      case rn:
        h = ((gn - bn) / d) % 6;
        break;
      case gn:
        h = (bn - rn) / d + 2;
        break;
      case bn:
        h = (rn - gn) / d + 4;
        break;
    }
    h *= 60;
    if (h < 0) h += 360;
  }

  return {
    h: Math.round(h),
    s: Math.round(s * 100),
    l: Math.round(l * 100),
  };
}

export function hslToRgb({ h, s, l }: HSL): RGB {
  const hn = ((h % 360) + 360) % 360;
  const sn = clamp(s, 0, 100) / 100;
  const ln = clamp(l, 0, 100) / 100;

  const c = (1 - Math.abs(2 * ln - 1)) * sn;
  const x = c * (1 - Math.abs(((hn / 60) % 2) - 1));
  const m = ln - c / 2;

  let r1 = 0;
  let g1 = 0;
  let b1 = 0;

  if (hn < 60) {
    r1 = c;
    g1 = x;
  } else if (hn < 120) {
    r1 = x;
    g1 = c;
  } else if (hn < 180) {
    g1 = c;
    b1 = x;
  } else if (hn < 240) {
    g1 = x;
    b1 = c;
  } else if (hn < 300) {
    r1 = x;
    b1 = c;
  } else {
    r1 = c;
    b1 = x;
  }

  return {
    r: Math.round((r1 + m) * 255),
    g: Math.round((g1 + m) * 255),
    b: Math.round((b1 + m) * 255),
  };
}

export function hexToHsl(hex: string): HSL {
  return rgbToHsl(hexToRgb(hex));
}

export function hslToHex(hsl: HSL): string {
  return rgbToHex(hslToRgb(hsl));
}

export function relativeLuminance(hex: string): number {
  const { r, g, b } = hexToRgb(hex);
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
}

/**
 * Shortest-arc circular hue shift toward a target hue (0..360).
 * Ensures cool shadows shift toward indigo (~250°) and warm highlights toward gold (~50°).
 */
export function shiftHueToward(currentHue: number, targetHue: number, factor: number): number {
  const delta = ((targetHue - currentHue + 540) % 360) - 180;
  return (currentHue + delta * clamp(factor, 0, 1) + 360) % 360;
}

/**
 * Shifts a hex color into a Hi-Bit cool shadow or warm highlight step.
 */
export function shiftColorHiBit(
  hex: string,
  direction: 'shadow' | 'highlight',
  strength = 0.28
): string {
  const hsl = hexToHsl(hex);
  const scale = strength / 0.28;
  if (direction === 'shadow') {
    const h = shiftHueToward(hsl.h, 250, strength);
    const l = clamp(hsl.l - 12 * scale, 6, 94);
    const s = clamp(hsl.s + (hsl.l > 30 ? 8 * scale : -4 * scale), 10, 96);
    return hslToHex({ h, s, l });
  }
  const h = shiftHueToward(hsl.h, 50, strength);
  const l = clamp(hsl.l + 12 * scale, 8, 96);
  const s = clamp(hsl.s - (hsl.l > 75 ? 6 * scale : 0), 8, 96);
  return hslToHex({ h, s, l });
}

/**
 * Linearly blends two hex colors (used for manual pixel-art anti-aliasing).
 */
export function blendHexColors(hexA: string, hexB: string, t = 0.5): string {
  const a = hexToRgb(hexA);
  const b = hexToRgb(hexB);
  const k = clamp(t, 0, 1);
  return rgbToHex({
    r: Math.round(a.r + (b.r - a.r) * k),
    g: Math.round(a.g + (b.g - a.g) * k),
    b: Math.round(a.b + (b.b - a.b) * k),
  });
}

/**
 * Generates an artistic color palette tailored for game development.
 * Includes classic harmonies plus temperature-aware Hi-Bit hue-shifting ramps (cool shadows, warm highlights).
 */
export function generateHarmony(baseHex: string, mode: HarmonyMode, count = 8): string[] {
  const base = hexToHsl(baseHex);
  const colors: string[] = [];

  if (mode === 'hue-shift-ramp' || mode === 'hibit-material-ramp') {
    const steps = mode === 'hibit-material-ramp' ? clamp(Math.round(count), 4, 6) : count;
    const isMaterial = mode === 'hibit-material-ramp';
    for (let i = 0; i < steps; i++) {
      const t = steps === 1 ? 0.5 : i / (steps - 1); // 0 = shadow, 1 = highlight
      const centered = (t - 0.5) * 2; // -1 .. +1
      const h =
        centered < 0
          ? shiftHueToward(base.h, 250, Math.abs(centered) * (isMaterial ? 0.48 : 0.42))
          : shiftHueToward(base.h, 50, centered * (isMaterial ? 0.46 : 0.42));
      const lightness = isMaterial
        ? clamp(10 + t * 82, 8, 95)
        : clamp(12 + t * 78, 8, 94);
      const saturation = isMaterial
        ? clamp(base.s + (1 - Math.abs(centered)) * 16 - (centered > 0.5 ? 16 : 6), 14, 96)
        : clamp(base.s + (1 - Math.abs(centered)) * 12 - Math.abs(centered) * 14, 14, 96);
      colors.push(hslToHex({ h, s: saturation, l: lightness }));
    }
    return colors;
  }

  const offsetsByMode: Record<Exclude<HarmonyMode, 'hue-shift-ramp' | 'hibit-material-ramp'>, number[]> = {
    analogous: [-35, -18, 0, 18, 35],
    complementary: [0, 180],
    triadic: [0, 120, 240],
    'split-complementary': [0, 150, 210],
    tetradic: [0, 90, 180, 270],
    monochromatic: [0],
  };

  const offsets = offsetsByMode[mode];
  for (let i = 0; i < count; i++) {
    const hueOffset = offsets[i % offsets.length];
    const step = Math.floor(i / offsets.length);
    const totalSteps = Math.max(1, Math.ceil(count / offsets.length));
    const lightnessDelta = totalSteps === 1 ? 0 : (step / (totalSteps - 1) - 0.5) * 42;
    const satDelta = step % 2 === 0 ? 0 : -10;
    colors.push(
      hslToHex({
        h: base.h + hueOffset,
        s: clamp(base.s + satDelta, 15, 95),
        l: clamp(base.l + lightnessDelta, 14, 88),
      })
    );
  }

  return colors;
}

export function sortPaletteByLuminance(colors: string[]): string[] {
  return [...colors].sort((a, b) => relativeLuminance(a) - relativeLuminance(b));
}

export function interpolatePaletteColor(palette: string[], t: number): RGB {
  if (palette.length === 0) return { r: 255, g: 255, b: 255 };
  const clamped = clamp(t, 0, 1);
  if (palette.length === 1) return hexToRgb(palette[0]);
  const scaled = clamped * (palette.length - 1);
  const idx = Math.floor(scaled);
  const frac = scaled - idx;
  const c1 = hexToRgb(palette[idx]);
  const c2 = hexToRgb(palette[Math.min(idx + 1, palette.length - 1)]);
  return {
    r: Math.round(c1.r + (c2.r - c1.r) * frac),
    g: Math.round(c1.g + (c2.g - c1.g) * frac),
    b: Math.round(c1.b + (c2.b - c1.b) * frac),
  };
}
