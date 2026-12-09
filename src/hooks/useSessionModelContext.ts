import { useConfigStore } from "@/stores/useConfigStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { withModelContextWindow } from "@/lib/contextStats";

export function useSessionModelContext() {
  const provider = useSessionStore((s) => s.current?.activeProvider);
  const modelId = useSessionStore((s) => s.current?.activeModelId);
  const stats = useSessionStore((s) => s.current?.contextStats);
  const model = useConfigStore((s) => s.bundle?.resolvedProviders
    .find((p) => p.id === provider)?.models.find((m) => m.id === modelId) ?? null);

  return { model, contextStats: stats && withModelContextWindow(stats, model?.contextWindow) };
}
