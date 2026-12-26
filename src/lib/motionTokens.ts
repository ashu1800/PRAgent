// 动效时间以毫秒保存，CSS 对应值见 styles/tokens.css。
export const durations = {
  press: 80,
  fast: 120,
  standard: 180,
  layout: 240,
  panel: 300,
  page: 360,
} as const;

export const springs = {
  precise: { type: "spring", stiffness: 520, damping: 42, mass: 0.8 },
  snappy: { type: "spring", stiffness: 460, damping: 32, mass: 0.8 },
  natural: { type: "spring", stiffness: 320, damping: 30, mass: 1 },
  soft: { type: "spring", stiffness: 220, damping: 28, mass: 1 },
} as const;

export const easeOut: [number, number, number, number] = [0.22, 1, 0.36, 1];
export const easeIn: [number, number, number, number] = [0.4, 0, 1, 1];

// 弹窗进场时控件已经可聚焦，文字从第一帧起保持足够的对比度。仅退场淡出。
export const modalVariants = {
  hidden: { opacity: 0, y: 10, scale: 0.985 },
  enter: { opacity: 1, y: 0, scale: 1 },
  exit: { opacity: 0, y: 6, scale: 0.99 },
};

export const modalEnterTransition = { duration: durations.panel / 1000, ease: easeOut };
export const exitTransition = { duration: durations.fast / 1000, ease: easeIn };
export const shadeTransition = { duration: durations.standard / 1000, ease: easeOut };
