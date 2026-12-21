// 仅在本地诊断或性能测试主动订阅时计时。样本不包含会话文本、路径或链接。
type Phase = "split" | "parse" | "patch" | "worker" | "highlight" | "fallback" | "longtask" | "input";
type Listener = (phase: Phase, duration: number) => void;
let listener: Listener | undefined;

export function reportContentTiming(phase: Phase, start: number) {
  listener?.(phase, performance.now() - start);
}

export function measureContent<T>(phase: Phase, work: () => T): T {
  if (!listener) return work();
  const start = performance.now();
  try {
    return work();
  } finally {
    listener?.(phase, performance.now() - start);
  }
}

export function observeContentPerformance(report: Listener) {
  listener = report;
  const observers: PerformanceObserver[] = [];
  if (typeof PerformanceObserver !== "undefined") {
    for (const type of ["longtask", "event"]) {
      if (!PerformanceObserver.supportedEntryTypes.includes(type)) continue;
      const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (type === "longtask") report("longtask", entry.duration);
          else report("input", (entry as PerformanceEventTiming).processingStart - entry.startTime);
        }
      });
      observer.observe({ type, durationThreshold: 16 } as PerformanceObserverInit);
      observers.push(observer);
    }
  }
  return () => {
    if (listener === report) listener = undefined;
    for (const observer of observers) observer.disconnect();
  };
}
