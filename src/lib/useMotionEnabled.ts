import { createContext, useContext } from "react";

// 旧的 CSS、WAAPI 和逐帧引擎在 Motion 的布局包就位后启用。
export const MotionEnabledContext = createContext(false);

export function useMotionEnabled(): boolean {
  return useContext(MotionEnabledContext);
}
