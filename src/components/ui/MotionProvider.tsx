import { useEffect, useState, type ReactNode } from "react";
import { LazyMotion, MotionConfig, type FeatureBundle } from "motion/react";
import { MotionEnabledContext } from "@/lib/useMotionEnabled";

function createFeatureLoader() {
  // LazyMotion 在挂载时只调用一次 loader。保持 Provider 和子树身份稳定，
  // 即使首次交互早于模块下载，也不会重建已获得焦点的输入框或菜单。
  let activate!: (features: FeatureBundle) => void;
  const features = new Promise<FeatureBundle>((resolve) => { activate = resolve; });
  return { load: () => features, activate };
}

export function MotionProvider({ children }: { children: ReactNode }) {
  const [loader] = useState(createFeatureLoader);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    if (ready) return;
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
  }, [loader, ready]);

  return (
    <MotionEnabledContext.Provider value={ready}>
      <MotionConfig reducedMotion="never" skipAnimations={false}>
        <LazyMotion features={loader.load} strict>{children}</LazyMotion>
      </MotionConfig>
    </MotionEnabledContext.Provider>
  );
}
