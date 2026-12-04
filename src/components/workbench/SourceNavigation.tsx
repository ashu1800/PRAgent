import { useEffect, useRef, useState } from "react";
import { Crosshair, Search, Waypoints } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { api } from "@/lib/tauri";
import type { NavigationLocation, NavigationMode, NavigationResult } from "@/types/ipc";

const buttonClass = "inline-flex min-h-8 items-center gap-1 rounded border border-bd-subtle px-2 text-xs text-tx-primary hover:bg-hover focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-accent disabled:opacity-50";
const actions = [["definition", Crosshair], ["references", Waypoints], ["text", Search]] as const;

export function SourceNavigation({ cwd, path, revision, content, initialLine, onOpen }: {
  cwd: string;
  path: string;
  revision: string;
  content: string;
  initialLine?: number;
  onOpen: (location: NavigationLocation) => void;
}) {
  const { t } = useI18n();
  const source = useRef<HTMLTextAreaElement>(null);
  const lineCount = Math.max(1, content.split("\n").length);
  const clampedInitialLine = Math.max(1, Math.min(lineCount, initialLine ?? 1));
  const [position, setPosition] = useState({ line: clampedInitialLine, column: 1 });
  const [result, setResult] = useState<NavigationResult>();
  const [pending, setPending] = useState<NavigationMode>();
  const [queryPosition, setQueryPosition] = useState(position);
  const server = path.endsWith(".rs") ? "rust-analyzer" : path.endsWith(".go") ? "gopls" : "pyright-langserver";

  useEffect(() => {
    setResult(undefined);
    setPending(undefined);
    setPosition({ line: clampedInitialLine, column: 1 });
    setQueryPosition({ line: clampedInitialLine, column: 1 });
  }, [cwd, path, revision, clampedInitialLine]);

  useEffect(() => {
    const input = source.current;
    if (!input) return;
    let offset = 0;
    for (let line = 1; line < clampedInitialLine; line += 1) {
      const next = input.value.indexOf("\n", offset);
      if (next < 0) break;
      offset = next + 1;
    }
    input.setSelectionRange(offset, offset);
    input.scrollTop = Math.max(0, clampedInitialLine - 3) * 20;
    input.focus({ preventScroll: true });
  }, [clampedInitialLine]);

  const readPosition = () => {
    const input = source.current;
    if (!input) return position;
    const before = input.value.slice(0, input.selectionStart);
    const lines = before.split("\n");
    return { line: lines.length, column: lines[lines.length - 1].length + 1 };
  };

  const navigate = async (mode: NavigationMode) => {
    if (pending) return;
    const at = readPosition();
    setPosition(at);
    setQueryPosition(at);
    setPending(mode);
    setResult(undefined);
    try {
      setResult(await api.workspaceNavigate(cwd, { path, revision, ...at, mode }));
    } catch {
      setResult({ status: "unavailable" });
    } finally {
      setPending(undefined);
    }
  };

  return (
    <section aria-label={t("navigation.title")} className="space-y-2 text-xs">
      <p className="leading-relaxed text-tx-muted">{t("navigation.scope", { server })}</p>
      <textarea ref={source} aria-label={t("navigation.source")} readOnly value={content} rows={8} wrap="off" spellCheck={false}
        onSelect={() => setPosition(readPosition())}
        className="block min-h-32 w-full resize-y rounded border border-bd-subtle bg-code p-2 font-mono text-[11px] leading-5 text-tx-primary focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-accent" />
      <div className="flex flex-wrap items-center gap-1.5">
        {actions.map(([mode, Icon]) => (
          <button type="button" key={mode} className={buttonClass} disabled={Boolean(pending)} onClick={() => void navigate(mode)}>
            <Icon aria-hidden="true" className="size-3.5 shrink-0" />{t(`navigation.action.${mode}`)}
          </button>
        ))}
        <span className="font-mono tabular-nums text-tx-muted">{t("navigation.position", position)}</span>
      </div>
      {pending && <p role="status" className="text-tx-secondary">{t(pending === "text" ? "navigation.searching" : "navigation.loading")}</p>}
      {result && result.status !== "found" && <p role="alert" className="leading-relaxed text-warning">{t(`navigation.${result.status}`, { server })}</p>}
      {result?.status === "found" && (
        <div className="space-y-1.5 rounded border border-bd-subtle p-2">
          <p role="status" className="font-medium text-tx-primary">{t(`navigation.result.${result.mode}`, { count: result.locations.length })}</p>
          <p className="text-tx-muted">{t("navigation.position", queryPosition)}</p>
          {result.mode === "text" && <p className="text-tx-muted">{t("navigation.textScope")}</p>}
          {result.limited && <p className="text-tx-muted">{t("navigation.limited")}</p>}
          {result.omitted && <p className="text-tx-muted">{t("navigation.omitted")}</p>}
          {result.locations.length > 0 && (
            <ul className="max-h-48 space-y-1 overflow-y-auto">
              {result.locations.map((item, idx) => (
                <li key={`${item.path}:${item.line}:${item.column}:${idx}`}>
                  <button type="button" onClick={() => onOpen(item)} className={`${buttonClass} w-full justify-between break-all text-left font-mono`}>
                    <span>{item.path}</span><span className="shrink-0 text-tx-secondary">{item.line}:{item.column}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
