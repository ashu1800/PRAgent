// 两种绘制路径共用色带和点阵密度；宽度按 CSS 像素计算，跨屏时不改变构图。
export const AURORA_DARK_STOPS = [
  [34, 211, 238],
  [59, 130, 246],
  [139, 92, 246],
  [232, 121, 185],
  [251, 146, 60],
] as const;

export const AURORA_LIGHT_STOPS = [
  [14, 165, 233],
  [79, 114, 246],
  [139, 92, 246],
  [217, 70, 166],
  [245, 130, 56],
] as const;

export const AURORA_ROWS = 24;
export const auroraColumns = (width: number) => Math.max(76, Math.min(148, Math.round(width / 9.2)));
