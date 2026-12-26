import { SquareTerminal } from "lucide-react";
import { Tooltip } from "@/components/ui/Tooltip";
import { useI18n } from "@/lib/i18n";
import { normalizeWorkspacePathKey } from "@/lib/agentHelpers";
import { useAppStore } from "@/stores/useAppStore";
import { useTerminalStore } from "@/stores/useTerminalStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";

export function FileTerminalButton({ path }: { path: string }) {
  const { t } = useI18n();
  const cwd = useWorkspaceStore((s) => s.cwd);
  const busy = useTerminalStore((s) => s.spawning.has(normalizeWorkspacePathKey(cwd)));
  const parts = path.split(/[\\/]/);
  if (!cwd || parts.some((part) => !part || part === "." || part === ".." || part.includes(":"))) return null;
  parts.pop();
  const directory = parts.join("/");
  const label = t("files.newTerminal");
  return (
    <Tooltip content={`${label} · ${directory || cwd}`}>
      <button type="button" className="pragent-wb-icon" aria-label={label} disabled={busy}
        onClick={() => {
          useTerminalStore.setState({ directoryRequest: { cwd, directory } });
          useAppStore.getState().setActiveMainView("terminal");
        }}>
        <SquareTerminal aria-hidden="true" className="size-3.5" />
      </button>
    </Tooltip>
  );
}
