import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { LazyMotion, MotionConfig, type FeatureBundle } from "motion/react";
import { skipViewTransition } from "@/lib/viewTransition";
import { isMotionReduced } from "@/lib/motion";
import { MotionEnabledContext, ReducedEffectsContext } from "@/lib/useMotionEnabled";

function subscribeToMotionPreference(notify: () => void) {
  // useAppStore 已将系统与应用偏好合并。全树共享一次监听，Portal 也使用同一状态。
  const observer = new MutationObserver(notify);
  observer.observe(document.documentElement, { attributeFilter: ["data-motion"] });
  return () => observer.disconnect();
}

function createFeatureLoader() {
  // LazyMotion 在挂载时只调用一次 loader。保持 Provider 和子树身份稳定，
  // 即使首次交互早于模块下载，也不会重建已获得焦点的输入框或菜单。
  let activate!: (features: FeatureBundle) => void;
  const features = new Promise<FeatureBundle>((resolve) => { activate = resolve; });
  return { load: () => features, activate };
}

export function MotionProvider({ children }: { children: ReactNode }) {
  const reduced = useSyncExternalStore(subscribeToMotionPreference, isMotionReduced);
  const [loader] = useState(createFeatureLoader);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    if (reduced) skipViewTransition();
    if (reduced || ready) return;
    let active = true;
    let retries = 1;
    const listen = () => {
      document.addEventListener("pointerover", onIntent, true);
      document.addEventListener("pointerdown", onIntent, true);
      document.addEventListener("keydown", onIntent, true);
    };
    const stopListening = () => {
      document.removeEventListener("pointerover", onIntent, true);
      document.removeEventListener("pointerdown", onIntent, true);
      document.removeEventListener("keydown", onIntent, true);
    };
    function onIntent(event: Event) {
      if (event.type === "pointerover" && !(event.target instanceof Element &&
        event.target.closest("button, [role=tab], [role=button], [role=slider]"))) return;
      stopListening();
      void import("@/lib/motionFeatures").then(({ default: features }) => {
        if (!active) return;
        loader.activate(features);
        setReady(true);
      }).catch(() => {
        // 短暂失败时允许下次交互再尝试一次，全程保持终态可操作。
        if (active && retries-- > 0) listen();
      });
    }
    listen();
    return () => {
      active = false;
      stopListening();
    };
  }, [loader, ready, reduced]);

  return (
    <ReducedEffectsContext.Provider value={reduced}>
      <MotionEnabledContext.Provider value={ready && !reduced}>
        <MotionConfig reducedMotion={reduced ? "always" : "never"} skipAnimations={reduced}>
          <LazyMotion features={loader.load} strict>{children}</LazyMotion>
        </MotionConfig>
      </MotionEnabledContext.Provider>
    </ReducedEffectsContext.Provider>
  );
}
