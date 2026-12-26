import type { ReactNode } from "react";

type WorkbenchStateTone = "neutral" | "loading" | "error";

interface WorkbenchStateProps {
  children: ReactNode;
  tone?: WorkbenchStateTone;
  className?: string;
  action?: { label: string; onClick: () => void };
}

export function WorkbenchState({ children, tone = "neutral", className = "", action }: WorkbenchStateProps) {
  return (
    <div
      role={tone === "error" ? "alert" : "status"}
      aria-busy={tone === "loading" || undefined}
      data-tone={tone}
      className={`pragent-wb-state ${tone === "loading" ? "pragent-wb-loading" : ""} ${className}`.trim()}
    >
      {children}
      {action && (
        <button type="button" onClick={action.onClick} className="pragent-wb-action shrink-0">
          {action.label}
        </button>
      )}
    </div>
  );
}
