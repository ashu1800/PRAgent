import { useLayoutEffect, useState } from "react";
import { isSendFlightLocked } from "@/lib/sendFlight";
import { transitionView } from "@/lib/viewTransition";
import type { MainView } from "@/stores/useAppStore";

/** 只有画布的可见性参与快照。标签状态、会话数据和命令仍同步提交。 */
export function useCanvasScene(view: MainView, home: boolean) {
  const [scene, setScene] = useState({ view, home });
  const switching = scene.view !== view;
  const enteringChat = view === "chat" && scene.home && !home;
  const animate = (switching || enteringChat) && !isSendFlightLocked() &&
    (!navigator.userActivation || navigator.userActivation.hasBeenActive);

  useLayoutEffect(() => {
    if (scene.view === view && scene.home === home) return;
    let active = true;
    const commit = () => {
      if (active) setScene({ view, home });
    };
    if (!animate) return commit();
    const cancelPending = transitionView(switching ? "main" : "home", commit);
    return () => {
      active = false;
      cancelPending?.();
    };
  }, [view, home, scene, switching, animate]);

  // 发送时让气泡在本次提交立即占位，飞行副本不能被整页快照盖住。
  return animate ? scene : { view, home };
}
