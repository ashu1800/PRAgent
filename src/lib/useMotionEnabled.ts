import { createContext, useContext } from "react";

// 旧的 CSS、WAAPI 和逐帧引擎只受用户偏好控制，不等待 Motion 的布局包。
export const MotionEnabledContext = createContext(false);
export const ReducedEffectsContext = createContext(false);

export function useMotionEnabled(): boolean {
  return useContext(MotionEnabledContext);
}

export function useReducedEffects(): boolean {
  return useContext(ReducedEffectsContext);
}
