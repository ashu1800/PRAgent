import type { PalettePreset } from "../experiencePrefs";

export type Rgb = readonly [number, number, number];

// 首帧、WebGL2 和回退画布使用相同的色带与粒子种子。
const palettes = {
  harness: { dark: [[122, 170, 255], [173, 178, 184]], light: [[65, 118, 230], [151, 157, 166]] },
  aurora: {
    dark: [[34, 211, 238], [59, 130, 246], [139, 92, 246], [232, 121, 185], [251, 146, 60]],
    light: [[14, 165, 233], [79, 114, 246], [139, 92, 246], [217, 70, 166], [245, 130, 56]],
  },
  claude: {
    dark: [[217, 119, 87], [234, 160, 104], [196, 140, 96], [172, 92, 68]],
    light: [[196, 94, 58], [222, 138, 76], [184, 116, 78], [214, 120, 88]],
  },
  deepseek: {
    dark: [[77, 107, 254], [56, 189, 248], [45, 212, 191], [99, 102, 241]],
    light: [[45, 84, 245], [14, 165, 233], [20, 174, 160], [79, 70, 229]],
  },
  forest: {
    dark: [[52, 168, 124], [110, 218, 170], [163, 218, 118], [45, 152, 136]],
    light: [[36, 138, 98], [48, 164, 122], [122, 168, 62], [32, 128, 118]],
  },
  dusk: {
    dark: [[138, 106, 230], [178, 136, 252], [104, 126, 242], [214, 122, 192]],
    light: [[118, 82, 214], [154, 102, 232], [78, 104, 222], [192, 92, 168]],
  },
  rose: {
    dark: [[208, 108, 136], [242, 156, 178], [234, 184, 156], [178, 86, 124]],
    light: [[184, 78, 110], [222, 118, 148], [218, 156, 116], [166, 76, 122]],
  },
} as const satisfies Record<PalettePreset, { light: readonly Rgb[]; dark: readonly Rgb[] }>;

export function paletteStops(preset: PalettePreset, dark: boolean): readonly Rgb[] {
  return dark ? palettes[preset].dark : palettes[preset].light;
}

/** Deterministic pseudo-random in [0, 1). */
export function hash1(i: number): number {
  const s = Math.sin(i * 127.1 + 311.7) * 43758.5453;
  return s - Math.floor(s);
}

// 按 CSS 宽度决定曲线采样数。跨屏时只改变像素密度，不改变构图。
const steps = (spacing: number, min: number, max: number) => (width: number) =>
  Math.max(min, Math.min(max, Math.round(width / spacing)));

export const geometry = {
  harness: { steps: () => 0, rows: 0, particles: 0, stride: 0 },
  aurora: { steps: steps(9.2, 76, 148), rows: 24, particles: 0, stride: 0 },
  claude: { steps: steps(14, 48, 84), rows: 11, particles: 26, stride: 3 },
  deepseek: { steps: steps(9, 72, 128), rows: 3, particles: 84, stride: 4 },
  forest: { steps: steps(18, 36, 64), rows: 4, particles: 30, stride: 5 },
  dusk: { steps: () => 0, rows: 0, particles: 34, stride: 4 },
  rose: { steps: steps(15, 48, 80), rows: 3, particles: 18, stride: 6 },
};
