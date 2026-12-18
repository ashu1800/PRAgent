import React, { memo, useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Folder,
  FolderOpen,
  FolderTree,
  RefreshCw,
  Copy,
  Eye,
  Code2,
  Waypoints,
  Search,
  X,
  AtSign,
  FileDiff,
} from "lucide-react";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { useAppStore } from "@/stores/useAppStore";
import { useI18n } from "@/lib/i18n";
import { highlightCodeHtml, inferLangFromPath } from "@/lib/shiki";
import { safeCopyText } from "@/lib/clipboard";
import { appToast } from "@/lib/toast";
import { appendComposerReference } from "@/lib/composerDraft";
import type { FileLineRange } from "@/lib/filePresentation";
import { MarkdownRenderer } from "@/components/chat/MarkdownRenderer";
import { FileTypeIcon } from "@/components/ui/FileTypeIcon";
import { Tooltip } from "@/components/ui/Tooltip";
import type { FileTreeNode } from "@/types/ipc";
import { SourceNavigation } from "./SourceNavigation";
import { WorkbenchPath } from "./WorkbenchPath";

function filterTreeNodes(
  nodes: FileTreeNode[],
  query: string,
  cache: Record<string, FileTreeNode[]>
): FileTreeNode[] {
  const q = query.trim().toLowerCase();
  if (!q) return nodes;
  const out: FileTreeNode[] = [];
  for (const node of nodes) {
    const rawChildren = node.children ?? cache[node.relPath];
    const filteredChildren = rawChildren ? filterTreeNodes(rawChildren, q, cache) : [];
    const matchesSelf =
      node.name.toLowerCase().includes(q) || node.relPath.toLowerCase().includes(q);
    if (matchesSelf || filteredChildren.length > 0) {
      out.push(
        node.isDir
          ? {
              ...node,
              children: filteredChildren.length > 0 ? filteredChildren : rawChildren,
            }
          : node
      );
    }
  }
  return out;
}

export const FileTreeTab: React.FC = () => {
  const cwd = useWorkspaceStore((s) => s.cwd);
  const tree = useWorkspaceStore((s) => s.tree);
  const dirChildrenCache = useWorkspaceStore((s) => s.dirChildrenCache);
  const fileFilter = useWorkspaceStore((s) => s.fileFilter);
  const setFileFilter = useWorkspaceStore((s) => s.setFileFilter);
  const treeSplitPct = useWorkspaceStore((s) => s.treeSplitPct);
  const setTreeSplitPct = useWorkspaceStore((s) => s.setTreeSplitPct);
  const selectedFile = useWorkspaceStore((s) => s.selectedFile);
  const gitDiff = useWorkspaceStore((s) => s.gitDiff);
  const setSelectedChangeFile = useWorkspaceStore((s) => s.setSelectedChangeFile);
  const selectedFileRange = useWorkspaceStore((s) => s.selectedFileRange);
  const loadingTree = useWorkspaceStore((s) => s.loadingTree);
  const loadingPreview = useWorkspaceStore((s) => s.loadingPreview);
  const refreshTree = useWorkspaceStore((s) => s.refreshTree);
  const openFilePreview = useWorkspaceStore((s) => s.openFilePreview);
  const resolvedTheme = useAppStore((s) => s.resolvedTheme);
  const palettePreset = useAppStore((s) => s.experience.palettePreset);
  const setActiveMainView = useAppStore((s) => s.setActiveMainView);

  const [highlightState, setHighlightState] = useState<{ key: string; html: string } | null>(null);
  const [renderMarkdown, setRenderMarkdown] = useState(true);
  const [navigationKey, setNavigationKey] = useState<string>();
  const [directoryOpen, setDirectoryOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const filterRef = useRef<HTMLInputElement>(null);
  const splitCleanupRef = useRef<(() => void) | null>(null);
  const { t } = useI18n();

  const isMarkdown =
    selectedFile?.relPath.toLowerCase().endsWith(".md") ||
    selectedFile?.relPath.toLowerCase().endsWith(".mdx");
  const range = selectedFile?.kind === "text" ? selectedFileRange : undefined;
  const canNavigate = selectedFile?.kind === "text" && /\.(rs|go|pyi?)$/.test(selectedFile.relPath) && Boolean(selectedFile.revision);
  const fileKey = JSON.stringify([cwd, selectedFile?.relPath, selectedFile?.revision]);
  const navigationOpen = canNavigate && navigationKey === fileKey;
  const previewPath = selectedFile?.relPath ?? "";
  const codePreview = selectedFile?.kind === "text" && !navigationOpen && (!isMarkdown || !renderMarkdown || Boolean(range));
  const highlightKey = `${fileKey}:${resolvedTheme}:${palettePreset}`;
  const highlightHtml = highlightState?.key === highlightKey ? highlightState.html : null;

  const filteredTree = useMemo(
    () => filterTreeNodes(tree, fileFilter, dirChildrenCache),
    [tree, fileFilter, dirChildrenCache]
  );
  const workspaceName = cwd.split(/[\\/]/).filter(Boolean).pop() || cwd;
  const topDirCount = useMemo(() => tree.filter((node) => node.isDir).length, [tree]);
  const topFileCount = useMemo(() => tree.length - topDirCount, [tree, topDirCount]);
  const pendingChangeCount = gitDiff?.files.length ?? 0;

  useEffect(() => {
    if (isMarkdown) {
      setRenderMarkdown(true);
    }
  }, [fileKey, isMarkdown]);

  useEffect(() => {
    let cancelled = false;
    if (
      !selectedFile ||
      selectedFile.kind !== "text" ||
      !selectedFile.content ||
      selectedFile.content.length > 100_000
    ) {
      return;
    }
    const lang = inferLangFromPath(selectedFile.relPath);
    highlightCodeHtml(selectedFile.content, lang, resolvedTheme, palettePreset)
      .then((out) => {
        if (!cancelled) setHighlightState(out ? { key: highlightKey, html: out } : null);
      })
      .catch(() => {
        if (!cancelled) setHighlightState(null);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedFile, resolvedTheme, palettePreset, highlightKey]);

  const quotePathToComposer = (relPath: string, lineRange?: FileLineRange) => {
    const suffix = lineRange
      ? lineRange.end > lineRange.start
        ? `#L${lineRange.start}-L${lineRange.end}`
        : `#L${lineRange.start}`
      : "";
    const mention = `@${relPath}${suffix}`;
    appendComposerReference(mention);
    appToast.success(t("files.quotedToChat"));
  };

  useEffect(() => {
    return () => {
      splitCleanupRef.current?.();
      splitCleanupRef.current = null;
    };
  }, []);

  const onSplitPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !containerRef.current) return;
    e.preventDefault();
    splitCleanupRef.current?.();
    const rect = containerRef.current.getBoundingClientRect();
    if (rect.width <= 0) return;
    const handle = e.currentTarget;
    handle.dataset.dragging = "true";
    const prevCursor = document.body.style.cursor;
    const prevSelect = document.body.style.userSelect;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";

    const onMove = (ev: PointerEvent) => {
      const pct = ((ev.clientX - rect.left) / rect.width) * 100;
      setTreeSplitPct(pct);
    };
    const cleanup = () => {
      delete handle.dataset.dragging;
      window.removeEventListener("blur", cleanup);
      document.body.style.cursor = prevCursor;
      document.body.style.userSelect = prevSelect;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", cleanup);
      window.removeEventListener("pointercancel", cleanup);
      splitCleanupRef.current = null;
    };
    splitCleanupRef.current = cleanup;
    window.addEventListener("blur", cleanup);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", cleanup);
    window.addEventListener("pointercancel", cleanup);
  };

  if (!cwd) {
    return (
      <div className="flex h-full items-center justify-center p-4 text-xs text-tx-muted">
        {t("files.openWs")}
      </div>
    );
  }

  return (
    <div ref={containerRef} data-has-selection={selectedFile ? "true" : "false"} data-directory-open={directoryOpen ? "true" : "false"} className="pragent-file-tree relative flex h-full min-w-0 flex-row overflow-hidden">
      {/* File tree */}
      <div
        data-testid="files-tree-pane"
        style={treeSplitPct === null ? undefined : { width: `${treeSplitPct}%` }}
        className="pragent-files-sidebar flex h-full min-w-[180px] shrink-0 flex-col"
      >
        <div className="pragent-wb-bar">
          <WorkbenchPath path={cwd} />
          <Tooltip content={t("files.refresh")}>
            <button
              type="button"
              onClick={refreshTree}
              className="pragent-wb-icon"
              aria-label={t("files.refresh")}
            >
              <RefreshCw className={`size-[15px] ${loadingTree ? "animate-spin" : ""}`} />
            </button>
          </Tooltip>
        </div>
        <div className="px-[10px] pt-[10px] pb-[6px]">
          <div className="pragent-search-field">
            <Search aria-hidden="true" />
            <input
              ref={filterRef}
              type="text"
              value={fileFilter}
              onChange={(e) => setFileFilter(e.target.value)}
              placeholder={t("files.filterPlaceholder")}
              aria-label={t("files.filterPlaceholder")}
            />
            {fileFilter && (
              <button
                type="button"
                onClick={() => {
                  setFileFilter("");
                  filterRef.current?.focus();
                }}
                aria-label={t("settings.clearSearch")}
                className="pragent-dismiss"
              >
                <X className="size-[14px]" />
              </button>
            )}
          </div>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-[8px] pt-1 pb-3">
          {filteredTree.length === 0 && fileFilter.trim() ? (
            <div className="px-2 py-4 text-center text-[12px] text-tx-secondary">
              {t("files.filterEmpty")}
            </div>
          ) : (
            filteredTree.map((node) => (
              <TreeNodeRow
                key={`${cwd}:${node.relPath}`}
                node={node}
                depth={0}
                forceExpanded={Boolean(fileFilter.trim())}
                onSelectFile={(path) => { setDirectoryOpen(false); void openFilePreview(path); }}
                onQuoteFile={quotePathToComposer}
              />
            ))
          )}
        </div>
      </div>

      {/* Resizable Split Handle */}
      {selectedFile && (
        <div
          data-testid="files-split-handle"
          role="separator"
          aria-orientation="vertical"
          title={t("files.resizeSplitTip")}
          aria-label={t("files.resizeSplitTip")}
          onPointerDown={onSplitPointerDown}
          onDoubleClick={() => setTreeSplitPct((treeSplitPct ?? 26) < 30 ? 45 : 22)}
          className="pragent-file-split relative z-[1] flex shrink-0 cursor-col-resize touch-none items-center justify-center"
        >
          <div className="h-[40px] w-[3px] rounded-full bg-bd-strong transition-colors" />
        </div>
      )}

      {/* File preview / Empty workspace overview */}
      {selectedFile ? (
        <div data-testid="files-preview-pane" className={`pragent-file-preview-pane flex min-h-0 min-w-0 flex-1 flex-col ${isMarkdown && renderMarkdown && !range ? "bg-canvas" : "bg-code"}`}>
          <div className="pragent-wb-bar">
            <WorkbenchPath path={previewPath} />
            <div className="flex shrink-0 items-center gap-[2px]">
              <button type="button" className="pragent-wb-icon pragent-file-directory-toggle" aria-label={t("files.directory")} aria-expanded={directoryOpen} onClick={() => setDirectoryOpen((open) => !open)}>
                <FolderTree aria-hidden="true" className="size-3.5" />
              </button>
              {gitDiff?.files.some((file) => file.path.replace(/\\/g, "/").toLowerCase() === selectedFile.relPath.replace(/\\/g, "/").toLowerCase()) && (
                <Tooltip content={t("files.openInChanges")}>
                  <button
                    type="button"
                    aria-label={t("files.openInChanges")}
                    onClick={() => {
                      setSelectedChangeFile(selectedFile.relPath);
                      setActiveMainView("changes");
                    }}
                    className="pragent-wb-icon"
                  >
                    <FileDiff aria-hidden="true" className="size-3.5" />
                  </button>
                </Tooltip>
              )}
              {canNavigate && (
                <Tooltip content={t("navigation.title")}>
                  <button type="button" aria-label={t("navigation.title")} aria-pressed={navigationOpen}
                    onClick={() => setNavigationKey(navigationOpen ? undefined : fileKey)}
                    className="pragent-wb-icon">
                    <Waypoints aria-hidden="true" className="size-3.5" />
                  </button>
                </Tooltip>
              )}
              {isMarkdown && !range && (
                <Tooltip content={renderMarkdown ? t("files.viewSource") : t("files.previewMd")}>
                  <button
                    type="button"
                    onClick={() => setRenderMarkdown((v) => !v)}
                    className="pragent-wb-icon"
                    aria-label={renderMarkdown ? t("files.viewSource") : t("files.previewMd")}
                  >
                    {renderMarkdown ? (
                      <Code2 className="w-3 h-3" />
                    ) : (
                      <Eye className="w-3 h-3" />
                    )}
                  </button>
                </Tooltip>
              )}
              <Tooltip content={t("files.quoteToChat")}>
                <button
                  type="button"
                  onClick={() => quotePathToComposer(selectedFile.relPath, range)}
                  className="pragent-wb-icon"
                  aria-label={t("files.quoteToChat")}
                >
                  <AtSign className="w-3 h-3" />
                </button>
              </Tooltip>
              <Tooltip content={t("files.copyPath")}>
                <button
                  type="button"
                  onClick={() => {
                    void safeCopyText(selectedFile.relPath);
                  }}
                  className="pragent-wb-icon"
                  aria-label={t("files.copyPath")}
                >
                  <Copy className="w-3 h-3" />
                </button>
              </Tooltip>
            </div>
          </div>

          <div
            className={`min-h-0 flex-1 overflow-auto ${codePreview && !loadingPreview ? "pragent-file-code" : "p-4"}`}
            tabIndex={codePreview ? 0 : undefined}
            role={codePreview ? "region" : undefined}
            aria-label={codePreview ? previewPath : undefined}
          >
            {loadingPreview ? (
              <div className="text-xs text-tx-muted">{t("files.loading")}</div>
            ) : navigationOpen && selectedFile.revision ? (
              <SourceNavigation key={fileKey} cwd={cwd} path={selectedFile.relPath} revision={selectedFile.revision}
                content={selectedFile.content ?? ""} initialLine={range?.start}
                onOpen={({ path, line }) => { setNavigationKey(undefined); void openFilePreview(path, { start: line, end: line }); }} />
            ) : selectedFile.kind === "binary" ? (
              <div className="text-xs text-tx-muted">
                {t("files.binary", { size: selectedFile.size })}
              </div>
            ) : range ? (
              <LocatedTextPreview
                content={selectedFile.content || ""}
                range={range}
                highlightHtml={highlightHtml}
              />
            ) : isMarkdown && renderMarkdown ? (
              <MarkdownRenderer content={selectedFile.content || ""} />
            ) : highlightHtml ? (
              <div
                data-line-numbers="true"
                className="pragent-code-lines"
                dangerouslySetInnerHTML={{ __html: highlightHtml }}
              />
            ) : (
              <div data-line-numbers="true" className="pragent-code-lines">
                <pre className="text-tx-primary">
                  <code>
                    {(selectedFile.content || "").split("\n").map((line, i, arr) => (
                      <React.Fragment key={i}>
                        <span className="line">{line}</span>
                        {i < arr.length - 1 ? "\n" : ""}
                      </React.Fragment>
                    ))}
                  </code>
                </pre>
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="pragent-file-overview flex min-w-0 flex-1 overflow-y-auto bg-canvas px-8 py-5">
          <div className="m-auto w-full max-w-[404px] space-y-5">
            <div className="grid min-w-0 grid-cols-[44px_minmax(0,1fr)] items-center gap-x-3 gap-y-1">
              <div className="row-span-2 inline-flex size-[44px] items-center justify-center rounded-xl border border-bd-subtle bg-surface text-accent-ink">
                <FolderTree className="size-[22px]" strokeWidth={1.65} aria-hidden="true" />
              </div>
              <div className="truncate text-[18px] font-semibold leading-[22px] text-tx-primary" title={workspaceName}>
                {workspaceName}
              </div>
              <div className="truncate font-mono text-[12px] text-tx-secondary" title={cwd}>
                {cwd}
              </div>
              <p className="col-span-full mt-3 text-[13px] leading-relaxed text-tx-secondary">
                {t("files.overview.hint")}
              </p>
            </div>
            <div className="grid grid-cols-3 divide-x divide-bd-subtle border-y border-bd-subtle py-4">
              <div className="px-3 text-center">
                <div className="font-mono text-[15px] font-semibold tabular-nums text-tx-primary">
                  {topDirCount}
                </div>
                <div className="mt-0.5 text-[11px] text-tx-muted">{t("files.overview.dirs")}</div>
              </div>
              <div className="px-3 text-center">
                <div className="font-mono text-[15px] font-semibold tabular-nums text-tx-primary">
                  {topFileCount}
                </div>
                <div className="mt-0.5 text-[11px] text-tx-muted">{t("files.overview.files")}</div>
              </div>
              <div className="px-3 text-center">
                <div className={`font-mono text-[15px] font-semibold tabular-nums ${pendingChangeCount > 0 ? "text-accent-ink" : "text-tx-primary"}`}>
                  {pendingChangeCount}
                </div>
                <div className="mt-0.5 text-[11px] text-tx-muted">{t("files.overview.changes")}</div>
              </div>
            </div>
            {pendingChangeCount > 0 && (
              <button
                type="button"
                onClick={() => setActiveMainView("changes")}
                className="pragent-wb-action inline-flex items-center gap-1.5"
              >
                <FileDiff className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
                <span>{t("files.overview.openChanges")}</span>
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

function LocatedTextPreview({
  content,
  range,
  highlightHtml,
}: {
  content: string;
  range: FileLineRange;
  highlightHtml: string | null;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const lines = content.replace(/\r\n?/g, "\n").split("\n");
  const start = Math.max(1, range.start);
  const end = Math.max(start, Math.min(range.end, lines.length));

  // Build highlighted line HTML with an explicit `<mark data-source-line>` wrapper for target lines.
  const markedHtml = useMemo(() => {
    if (!highlightHtml || start > lines.length) return null;
    if (typeof DOMParser === "undefined") return null;
    const doc = new DOMParser().parseFromString(highlightHtml, "text/html");
    const codeEl = doc.querySelector("code");
    if (!codeEl) return null;
    const lineSpans = Array.from(codeEl.querySelectorAll<HTMLElement>(":scope > span.line"));
    if (lineSpans.length === 0 || start > lineSpans.length) return null;

    const mark = doc.createElement("mark");
    mark.setAttribute("data-source-line", String(start));
    mark.className = "block bg-accent-subtle text-tx-primary";

    const firstTarget = lineSpans[start - 1];
    const lastTarget = lineSpans[Math.min(end, lineSpans.length) - 1];
    codeEl.insertBefore(mark, firstTarget);

    let cursor: ChildNode | null = firstTarget;
    while (cursor) {
      const next: ChildNode | null = cursor.nextSibling;
      mark.appendChild(cursor);
      if (cursor === lastTarget) break;
      cursor = next;
    }
    return codeEl.parentElement?.outerHTML ?? highlightHtml;
  }, [highlightHtml, start, end, lines.length]);

  useEffect(() => {
    const root = containerRef.current;
    if (!root) return;
    const target = root.querySelector<HTMLElement>(`[data-source-line="${start}"]`);
    target?.scrollIntoView({ block: "center", inline: "nearest" });
  }, [range, content, markedHtml, start]);

  if (markedHtml) {
    return (
      <div
        ref={containerRef}
        data-line-numbers="true"
        className="pragent-code-lines"
        dangerouslySetInnerHTML={{ __html: markedHtml }}
      />
    );
  }

  return (
    <div ref={containerRef} data-line-numbers="true" className="pragent-code-lines">
      <pre className="text-tx-primary">
        <code>
          {start > lines.length ? (
            lines.map((line, idx) => (
              <React.Fragment key={idx}>
                <span className="line">{line}</span>
                {idx < lines.length - 1 ? "\n" : ""}
              </React.Fragment>
            ))
          ) : (
            <>
              {start > 1 &&
                lines.slice(0, start - 1).map((line, idx) => (
                  <React.Fragment key={`pre-${idx}`}>
                    <span className="line">{line}</span>
                    {"\n"}
                  </React.Fragment>
                ))}
              <mark
                className="block bg-accent-subtle text-tx-primary"
                data-source-line={start}
              >
                {lines.slice(start - 1, end).map((line, idx) => (
                  <React.Fragment key={`hit-${idx}`}>
                    <span className="line">{line}</span>
                    {idx < end - start || end < lines.length ? "\n" : ""}
                  </React.Fragment>
                ))}
              </mark>
              {end < lines.length &&
                lines.slice(end).map((line, idx) => (
                  <React.Fragment key={`post-${idx}`}>
                    <span className="line">{line}</span>
                    {end + idx < lines.length - 1 ? "\n" : ""}
                  </React.Fragment>
                ))}
            </>
          )}
        </code>
      </pre>
    </div>
  );
}

const TreeNodeRow: React.FC<{
  node: FileTreeNode;
  depth: number;
  forceExpanded?: boolean;
  onSelectFile: (path: string) => void;
  onQuoteFile: (path: string) => void;
}> = memo(({ node, depth, forceExpanded = false, onSelectFile, onQuoteFile }) => {
  const expandDir = useWorkspaceStore((s) => s.expandDir);
  const storedOpen = useWorkspaceStore((s) => Boolean(s.expandedDirs[node.relPath]));
  const setDirExpanded = useWorkspaceStore((s) => s.setDirExpanded);
  const cachedChildren = useWorkspaceStore((s) => s.dirChildrenCache[node.relPath]);
  // Self-subscribe so a selection change re-renders only the two affected rows, not the whole tree.
  const isSelected = useWorkspaceStore(
    (s) => !node.isDir && s.selectedFile?.relPath === node.relPath
  );
  const selectedRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (isSelected && !forceExpanded) {
      selectedRef.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }, [isSelected, forceExpanded]);
  const indent = depth * 16 + 6;
  const children = node.children ?? cachedChildren;
  // 筛选只展开已知的匹配项，不递归读取所有名称匹配的未加载目录。
  const open = storedOpen || (forceExpanded && children != null);
  const loading = node.isDir && open && children == null;
  const { t } = useI18n();

  // 刷新后同路径也会换成新节点，不能继续等旧树的请求。
  useEffect(() => {
    if (!loading) return;
    let cancelled = false;
    void expandDir(node.relPath).catch((err) => {
      if (cancelled) return;
      setDirExpanded(node.relPath, false);
      appToast.error(err instanceof Error ? err.message : String(err));
    });
    return () => { cancelled = true; };
  }, [node, loading, expandDir, setDirExpanded]);

  const handleClick = () => {
    if (node.isDir) {
      setDirExpanded(node.relPath, !storedOpen);
    } else {
      onSelectFile(node.relPath);
    }
  };

  return (
    <div>
      <div className="group/row relative flex items-center">
        <button
          ref={isSelected ? selectedRef : undefined}
          type="button"
          onClick={handleClick}
          aria-expanded={node.isDir ? open : undefined}
          aria-busy={loading || undefined}
          aria-current={isSelected ? "true" : undefined}
          title={node.relPath}
          style={{ paddingLeft: `min(${indent}px, 35%)` }}
          className="pragent-wb-row flex min-w-0 items-center gap-[6px] pr-[30px] text-[13px]"
        >
          {node.isDir ? (
            <>
              {loading ? (
                <RefreshCw aria-hidden="true" className="size-3 shrink-0 animate-spin text-tx-secondary" />
              ) : open ? (
                <ChevronDown className="w-3 h-3 shrink-0 text-tx-muted" />
              ) : (
                <ChevronRight className="w-3 h-3 shrink-0 text-tx-muted" />
              )}
              {open ? (
                <FolderOpen className="size-[16px] shrink-0 text-accent-ink" />
              ) : (
                <Folder className="size-[16px] shrink-0 text-tx-secondary" />
              )}
            </>
          ) : (
            <>
              <span className="w-3 shrink-0" />
              <FileTypeIcon filename={node.name} size={16} />
            </>
          )}
          <span className="truncate">{node.name}</span>
        </button>
        {!node.isDir && (
          <Tooltip content={t("files.quoteToChat")}>
            <button
              type="button"
              aria-label={t("files.quoteToChat")}
              onClick={(e) => {
                e.stopPropagation();
                onQuoteFile(node.relPath);
              }}
              className="pragent-wb-icon absolute right-[2px] opacity-0 transition-opacity group-hover/row:opacity-100 group-focus-within/row:opacity-100 pointer-coarse:opacity-100"
            >
              <AtSign className="size-[14px]" />
            </button>
          </Tooltip>
        )}
      </div>
      {node.isDir && open && children && (
        <div className="pragent-file-children" style={{ "--tree-rail": `${indent + 6}px` } as React.CSSProperties}>
          {children.map((child) => (
            <TreeNodeRow
              key={child.relPath}
              node={child}
              depth={depth + 1}
              forceExpanded={forceExpanded}
              onSelectFile={onSelectFile}
              onQuoteFile={onQuoteFile}
            />
          ))}
        </div>
      )}
    </div>
  );
});
TreeNodeRow.displayName = "TreeNodeRow";
