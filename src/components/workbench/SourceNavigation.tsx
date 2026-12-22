import { useEffect, useRef, useState, type ComponentType } from "react";
import { AlertCircle, Crosshair, Info, List, MessageSquarePlus, Search, Type, Waypoints } from "lucide-react";
import { appendComposerReference } from "@/lib/composerDraft";
import { useI18n } from "@/lib/i18n";
import { api } from "@/lib/tauri";
import type { NavigationErrorStatus, NavigationLocation, NavigationMode, NavigationResult } from "@/types/ipc";

const buttonClass = "pragent-wb-action inline-flex items-center gap-1.5";
type NavigationAction = readonly [NavigationMode, ComponentType<{ className?: string }>];
const legacyActions: readonly NavigationAction[] = [
  ["definition", Crosshair],
  ["references", Waypoints],
  ["text", Search],
];
const semanticActions: readonly NavigationAction[] = [
  ["definition", Crosshair],
  ["references", Waypoints],
  ["typeDefinition", Type],
  ["hover", Info],
  ["symbols", List],
  ["diagnostics", AlertCircle],
  ["text", Search],
];
const documentModes: ReadonlySet<NavigationMode> = new Set(["symbols", "diagnostics"]);
const sourcePathPattern = /\.(rs|go|pyi?|ts|tsx|mts|cts)$/i;

export function supportsNavigationPath(path: string): boolean {
  return sourcePathPattern.test(path);
}

function navigationServer(path: string): string {
  if (/\.rs$/i.test(path)) return "rust-analyzer";
  if (/\.(ts|tsx|mts|cts)$/i.test(path)) return "tsserver";
  if (/\.go$/i.test(path)) return "gopls";
  return "pyright-langserver";
}

function supportsSemanticQueries(path: string): boolean {
  return /\.(rs|ts|tsx|mts|cts)$/i.test(path);
}

function isNavigationError(result: NavigationResult): result is { status: NavigationErrorStatus } {
  return (
    result.status !== "found" &&
    result.status !== "hover" &&
    result.status !== "symbols" &&
    result.status !== "diagnostics"
  );
}

function diagnosticSeverityClass(severity: string): string {
  const value = severity.toLowerCase();
  if (value.includes("error")) return "text-danger";
  if (value.includes("warn")) return "text-warning";
  return "text-tx-muted";
}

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
  const server = navigationServer(path);
  const actions = supportsSemanticQueries(path) ? semanticActions : legacyActions;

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
    const caret = readPosition();
    setPosition(caret);
    const at = documentModes.has(mode) ? { line: 1, column: 1 } : caret;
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

  const prepareEdit = () => {
    appendComposerReference(`@${path}#L${position.line}`);
  };

  const errorResult = result && isNavigationError(result) ? result : undefined;
  const successResult = result && !isNavigationError(result) ? result : undefined;

  return (
    <section aria-label={t("navigation.title")} className="space-y-3 text-[12px] text-tx-secondary">
      <p className="leading-relaxed">{t("navigation.scope", { server })}</p>
      <textarea ref={source} aria-label={t("navigation.source")} readOnly value={content} rows={8} wrap="off" spellCheck={false}
        onSelect={() => setPosition(readPosition())}
        className="block min-h-32 w-full resize-y rounded-lg border border-bd-subtle bg-canvas p-3 font-mono text-[13px] leading-[20px] text-tx-primary focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-accent" />
      <div className="flex flex-wrap items-center gap-1.5">
        <button type="button" className={buttonClass} onClick={prepareEdit}>
          <MessageSquarePlus aria-hidden="true" className="size-3.5 shrink-0" />{t("navigation.prepareEdit")}
        </button>
        {actions.map(([mode, Icon]) => (
          <button type="button" key={mode} className={buttonClass} disabled={Boolean(pending)} onClick={() => void navigate(mode)}>
            <Icon aria-hidden="true" className="size-3.5 shrink-0" />{t(`navigation.action.${mode}`)}
          </button>
        ))}
        <span className="font-mono tabular-nums text-tx-muted">{t("navigation.position", position)}</span>
      </div>
      {pending && <p role="status" className="text-tx-secondary">{t(pending === "text" ? "navigation.searching" : "navigation.loading")}</p>}
      {errorResult && <p role="alert" className="leading-relaxed text-warning">{t(`navigation.${errorResult.status}`, { server })}</p>}
      {successResult && (
        <div className="space-y-1.5 rounded border border-bd-subtle p-2">
          {successResult.status === "found" && (
            <>
              <p role="status" className="font-medium text-tx-primary">{t(`navigation.result.${successResult.mode}`, { count: successResult.locations.length })}</p>
              <p className="text-tx-muted">{t("navigation.position", queryPosition)}</p>
              {successResult.mode === "text" && <p className="text-tx-muted">{t("navigation.textScope")}</p>}
              {successResult.limited && <p className="text-tx-muted">{t("navigation.limited")}</p>}
              {successResult.omitted && <p className="text-tx-muted">{t("navigation.omitted")}</p>}
              {successResult.locations.length > 0 && (
                <ul className="max-h-48 space-y-1 overflow-y-auto">
                  {successResult.locations.map((item, idx) => (
                    <li key={`${item.path}:${item.line}:${item.column}:${idx}`}>
                      <button type="button" onClick={() => onOpen(item)} className={`${buttonClass} w-full justify-between break-all text-left font-mono`}>
                        <span>{item.path}</span><span className="shrink-0 text-tx-secondary">{item.line}:{item.column}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
          {successResult.status === "hover" && (
            <>
              <p role="status" className="font-medium text-tx-primary">{t("navigation.result.hover")}</p>
              <p className="text-tx-muted">{t("navigation.position", queryPosition)}</p>
              {successResult.text
                ? <pre className="whitespace-pre-wrap break-words rounded bg-canvas p-2 font-mono text-[11.5px] leading-relaxed text-tx-primary">{successResult.text}</pre>
                : <p className="text-tx-muted">{t("navigation.hoverEmpty")}</p>}
              {successResult.limited && <p className="text-tx-muted">{t("navigation.limited")}</p>}
            </>
          )}
          {successResult.status === "symbols" && (
            <>
              <p role="status" className="font-medium text-tx-primary">{t("navigation.result.symbols", { count: successResult.items.length })}</p>
              {successResult.limited && <p className="text-tx-muted">{t("navigation.limited")}</p>}
              {successResult.items.length > 0 && (
                <ul className="max-h-48 space-y-1 overflow-y-auto">
                  {successResult.items.map((item, idx) => (
                    <li key={`${item.name}:${item.line}:${item.column}:${idx}`}>
                      <button type="button" onClick={() => onOpen({ path, line: item.line, column: item.column })} className={`${buttonClass} w-full justify-between break-all text-left font-mono`}>
                        <span>{item.name}</span><span className="shrink-0 text-tx-secondary">{item.line}:{item.column}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
          {successResult.status === "diagnostics" && (
            <>
              <p role="status" className="font-medium text-tx-primary">{t("navigation.result.diagnostics", { count: successResult.items.length })}</p>
              {successResult.limited && <p className="text-tx-muted">{t("navigation.limited")}</p>}
              {successResult.items.length > 0 && (
                <ul className="max-h-48 space-y-1 overflow-y-auto">
                  {successResult.items.map((item, idx) => (
                    <li key={`${item.line}:${item.column}:${item.severity}:${idx}`}>
                      <button type="button" onClick={() => onOpen({ path, line: item.line, column: item.column })} className={`${buttonClass} w-full items-start justify-between gap-2 text-left`}>
                        <span className="min-w-0 break-words">
                          <span className={`font-mono ${diagnosticSeverityClass(item.severity)}`}>{item.severity}</span>
                          <span className="ml-1.5">{item.message}</span>
                        </span>
                        <span className="shrink-0 font-mono text-tx-secondary">{item.line}:{item.column}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}
