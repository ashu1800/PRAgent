import { useEffect, useState } from "react";
import { api } from "@/lib/tauri";
import type { ModelPresets } from "@/types/ipc";

export function useModelPresets(projectCwd: string) {
  const [presets, setPresets] = useState<ModelPresets | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let ignore = false;
    setError(null);
    if (!projectCwd) {
      setPresets(null);
      return () => { ignore = true; };
    }
    setPresets(null);
    void api.configGetModelPresets(projectCwd).then(
      (loaded) => { if (!ignore) setPresets(loaded); },
      (err) => { if (!ignore) setError(String(err)); },
    );
    return () => { ignore = true; };
  }, [projectCwd]);

  return { presets, setPresets, error };
}
