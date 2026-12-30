import React, { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ChevronRight,
  Folder,
  FolderOpen,
  FolderTree,
  RefreshCw,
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
import { highlightCodeHtml, inferLangFromPath, peekHighlightedHtml } from "@/lib/shiki";
import { useCopiedState, CopyCheckIcon } from "@/components/ui/CopyFeedback";
import { appToast } from "@/lib/toast";
import { appendComposerReference } from "@/lib/composerDraft";
import { formatComposerFileReference } from "@/lib/composerEditor";
import type { FileLineRange } from "@/lib/filePresentation";
import { MarkdownRenderer } from "@/components/chat/MarkdownRenderer";
import { FileTypeIcon } from "@/components/ui/FileTypeIcon";
import { Collapse } from "@/components/ui/Collapse";
import { Tooltip } from "@/components/ui/Tooltip";
import type { FileTreeNode } from "@/types/ipc";
import { SourceNavigation, supportsNavigationPath } from "./SourceNavigation";
import { WorkbenchState } from "./WorkbenchState";
import { WorkbenchPath } from "./WorkbenchPath";
import { FileTerminalButton } from "./FileTerminalButton";

const TREE_ROW = "button[data-tree-path]";
const MAX_READING_POSITIONS = 16;
type ReadingPosition = { content: string; top: number; left: number };

function focusTreeRow(row: HTMLButtonElement | null | undefined) {
  row?.focus({ preventScroll: true });
  row?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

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

export const FileTreeTab: React.FC<{ visible: boolean }> = ({ visible }) => {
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
  const refreshSelectedFile = useWorkspaceStore((s) => s.refreshSelectedFile);
  const openFilePreview = useWorkspaceStore((s) => s.openFilePreview);
  const resolvedTheme = useAppStore((s) => s.resolvedTheme);
  const palettePreset = useAppStore((s) => s.experience.palettePreset);
  const setActiveMainView = useAppStore((s) => s.setActiveMainView);

  const [highlightState, setHighlightState] = useState<{ key: string; content: string; html: string } | null>(null);
  const [renderMarkdown, setRenderMarkdown] = useState(true);
  const copiedPath = useCopiedState();
  const [navigationKey, setNavigationKey] = useState<string>();
  const [directoryOpen, setDirectoryOpen] = useState(false);
  const [focusPreview, setFocusPreview] = useState(false);
  const directoryId = useId();
  const containerRef = useRef<HTMLDivElement>(null);
  const directoryRef = useRef<HTMLDivElement>(null);
  const directoryToggle = useRef<HTMLButtonElement>(null);
  const filterRef = useRef<HTMLInputElement>(null);
  const previewRef = useRef<HTMLDivElement>(null);
  const readingBarRef = useRef<HTMLDivElement>(null);
  const readingPositions = useRef(new Map<string, ReadingPosition>());
  const positionedRangeKey = useRef<string | null>(null);
  const splitCleanupRef = useRef<(() => void) | null>(null);
  const { t } = useI18n();

  const isMarkdown =
    selectedFile?.relPath.toLowerCase().endsWith(".md") ||
    selectedFile?.relPath.toLowerCase().endsWith(".mdx");
  const range = selectedFile?.kind === "text" ? selectedFileRange : undefined;
  const canNavigate = selectedFile?.kind === "text" && supportsNavigationPath(selectedFile.relPath) && Boolean(selectedFile.revision);
  const fileKey = JSON.stringify([cwd, selectedFile?.relPath, selectedFile?.revision]);
  const navigationOpen = canNavigate && navigationKey === fileKey;
  const previewPath = selectedFile?.relPath ?? "";
  const content = selectedFile?.content ?? "";
  const codePreview = selectedFile?.kind === "text" && !navigationOpen && (!isMarkdown || !renderMarkdown || Boolean(range));
  const readyCode = codePreview && !loadingPreview;
  const lang = inferLangFromPath(previewPath);
  const highlightInput = readyCode && content.length <= 100_000 ? content : "";
  const highlightKey = `${lang}:${resolvedTheme}:${palettePreset}`;
  const highlightHtml = useMemo(() => {
    if (!highlightInput) return null;
    if (highlightState?.key === highlightKey && highlightState.content === highlightInput) return highlightState.html;
    return peekHighlightedHtml(highlightInput, lang, resolvedTheme, palettePreset);
  }, [highlightInput, highlightKey, highlightState, lang, resolvedTheme, palettePreset]);

  const filtering = Boolean(fileFilter.trim());
  const filteredTree = useMemo(
    () => filterTreeNodes(tree, fileFilter, dirChildrenCache),
    [tree, fileFilter, dirChildrenCache]
  );
  const workspaceName = cwd.split(/[\\/]/).filter(Boolean).pop() || cwd;
  const topDirCount = useMemo(() => tree.filter((node) => node.isDir).length, [tree]);
  const topFileCount = useMemo(() => tree.length - topDirCount, [tree, topDirCount]);
  const pendingChangeCount = gitDiff?.files.length ?? 0;

  const showReadingProgress = Boolean(selectedFile && !loadingPreview && !navigationOpen && isMarkdown && renderMarkdown && !range);

  useEffect(() => {
    if (!visible || !cwd) return;
    const syncWorkspace = () => {
      void refreshTree();
      void refreshSelectedFile();
    };
    syncWorkspace();
    const timer = window.setInterval(syncWorkspace, 3_000);
    window.addEventListener("focus", syncWorkspace);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", syncWorkspace);
    };
  }, [visible, cwd, refreshTree, refreshSelectedFile]);

  useEffect(() => {
    if (readingBarRef.current) {
      readingBarRef.current.style.transform = "scaleX(0)";
    }
  }, [fileKey, showReadingProgress]);

  useEffect(() => {
    if (isMarkdown) setRenderMarkdown(true);
  }, [fileKey, isMarkdown]);

  useEffect(() => {
    if (!visible) setDirectoryOpen(false);
  }, [visible]);

  useEffect(() => {
    if (!highlightInput || highlightHtml || !visible) return;
    const controller = new AbortController();
    highlightCodeHtml(highlightInput, lang, resolvedTheme, palettePreset, "preview", {
      signal: controller.signal,
      priority: "visible",
    }).then((html) => {
      if (!controller.signal.aborted && html) setHighlightState({ key: highlightKey, content: highlightInput, html });
    });
    return () => controller.abort();
  }, [highlightInput, highlightHtml, highlightKey, lang, resolvedTheme, palettePreset, visible]);

  useLayoutEffect(() => {
    const view = previewRef.current;
    if (!visible || !readyCode || !view || !selectedFile) return;
    const positions = readingPositions.current;
    const previous = positions.get(previewPath);
    const position = previous?.content === content ? previous : { content, top: 0, left: 0 };
    const rangeKey = range ? JSON.stringify([previewPath, range.start, range.end]) : null;
    if (range && rangeKey !== null && positionedRangeKey.current !== rangeKey) {
      positionedRangeKey.current = rangeKey;
      // 行号链接只在定位目标（文件或行号范围）变化时落下，后台刷新不抢占用户滚动。
      const mark = view.querySelector<HTMLElement>("mark[data-source-line]");
      const lineHeight = mark?.firstElementChild?.getBoundingClientRect().height ?? 0;
      position.top = mark ? view.scrollTop + mark.getBoundingClientRect().top - view.getBoundingClientRect().top - 2 * lineHeight : 0;
      position.left = 0;
    }
    // Shiki 换上高亮 DOM 时可能夹紧滚动条，用同一份位置在绘制前校正。
    view.scrollTop = position.top;
    view.scrollLeft = position.left;
    positions.delete(previewPath);
    positions.set(previewPath, position);
    if (positions.size > MAX_READING_POSITIONS) positions.delete(positions.keys().next().value!);
  }, [visible, readyCode, selectedFile, previewPath, content, range, highlightHtml]);

  useLayoutEffect(() => {
    if (!directoryOpen || !directoryToggle.current?.getClientRects().length) return;
    const current = directoryRef.current?.querySelector<HTMLButtonElement>(`${TREE_ROW}[aria-current="true"]`);
    if (current) focusTreeRow(current);
    else filterRef.current?.focus({ preventScroll: true });
  }, [directoryOpen]);

  useLayoutEffect(() => {
    if (!focusPreview) return;
    setFocusPreview(false);
    if (visible && directoryToggle.current?.getClientRects().length) previewRef.current?.focus({ preventScroll: true });
  }, [focusPreview, visible]);

  const selectFile = useCallback(async (path: string) => {
    const result = await openFilePreview(path);
    if (result === "file") {
      setDirectoryOpen(false);
      setFocusPreview(true);
    } else if (result === null) {
      appToast.error(t("files.openError", { path }));
    }
  }, [openFilePreview, t]);

  const quotePathToComposer = useCallback((relPath: string, lineRange?: FileLineRange) => {
    const suffix = lineRange
      ? lineRange.end > lineRange.start
        ? `#L${lineRange.start}-L${lineRange.end}`
        : `#L${lineRange.start}`
      : "";
    const mention = `${formatComposerFileReference(relPath)}${suffix ? ` ${suffix}` : ""}`;
    appendComposerReference(mention);
    appToast.success(t("files.quotedToChat"));
  }, [t]);

  const closeDirectory = () => {
    setDirectoryOpen(false);
    directoryToggle.current?.focus({ preventScroll: true });
  };

  const onDirectoryKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const { key, target, currentTarget } = event;
    if (target === filterRef.current) {
      if (key !== "Enter" && key !== "ArrowDown" && key !== "ArrowUp") return;
      const rows = Array.from(currentTarget.querySelectorAll<HTMLButtonElement>(TREE_ROW));
      const files = filtering ? rows.filter((row) => !row.hasAttribute("aria-expanded")) : [];
      if (key === "Enter") {
        if (!files.length) return;
        event.preventDefault();
        if (files.length === 1) files[0].click();
        else focusTreeRow(files[0]);
      } else {
        const entries = files.length ? files : rows;
        event.preventDefault();
        focusTreeRow(key === "ArrowDown" ? entries[0] : entries[entries.length - 1]);
      }
      return;
    }
    if (!["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Home", "End"].includes(key)) return;
    const rows = Array.from(currentTarget.querySelectorAll<HTMLButtonElement>(TREE_ROW));
    const at = rows.indexOf(target as HTMLButtonElement);
    if (at < 0) return;
    const row = rows[at];
    event.preventDefault();
    if (key === "ArrowRight") {
      const expanded = row.getAttribute("aria-expanded");
      if (expanded === "false") row.click();
      else if (expanded === "true" && rows[at + 1]?.dataset.treePath?.startsWith(`${row.dataset.treePath}/`)) focusTreeRow(rows[at + 1]);
    } else if (key === "ArrowLeft") {
      if (!filtering && row.getAttribute("aria-expanded") === "true") row.click();
      else {
        const currentPath = row.dataset.treePath ?? "";
        const slash = currentPath.lastIndexOf("/");
        const parentPath = slash > 0 ? currentPath.slice(0, slash) : "";
        focusTreeRow(parentPath ? rows.find((item) => item.dataset.treePath === parentPath) : undefined);
      }
    } else if (key === "ArrowUp" && at === 0) {
      filterRef.current?.focus({ preventScroll: true });
    } else {
      const next = key === "Home" ? 0 : key === "End" ? rows.length - 1 : at + (key === "ArrowDown" ? 1 : -1);
      focusTreeRow(rows[next]);
    }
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
    return <WorkbenchState className="h-full p-4">{t("files.openWs")}</WorkbenchState>;
  }

  return (
    <div
      ref={containerRef}
      data-has-selection={Boolean(selectedFile)}
      data-directory-open={directoryOpen}
      className="pragent-file-tree relative flex h-full min-w-0 flex-row overflow-hidden"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing || !directoryOpen || !directoryToggle.current?.getClientRects().length) return;
        event.preventDefault();
        event.stopPropagation();
        closeDirectory();
      }}
    >
      {/* File tree */}
      <div
        ref={directoryRef}
        id={directoryId}
        data-testid="files-tree-pane"
        role="group"
        aria-label={t("files.directory")}
        onKeyDown={onDirectoryKeyDown}
        style={treeSplitPct === null ? undefined : { width: `${treeSplitPct}%` }}
        className="pragent-files-sidebar flex h-full min-w-[180px] shrink-0 flex-col"
      >
        <div className="pragent-wb-bar">
          <WorkbenchPath path={cwd} />
          <Tooltip content={t("files.refresh")}>
            <button
              type="button"
              disabled={loadingTree}
              onClick={refreshTree}
              className="pragent-wb-icon disabled:opacity-50"
              aria-label={t("files.refresh")}
              aria-busy={loadingTree}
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
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-[8px] pt-1 pb-3">
          {filteredTree.length === 0 && filtering ? (
            <WorkbenchState className="px-2 py-4">{t("files.filterEmpty")}</WorkbenchState>
          ) : (
            filteredTree.map((node) => (
              <TreeNodeRow
                key={`${cwd}:${node.relPath}`}
                node={node}
                depth={0}
                forceExpanded={filtering}
                onSelectFile={selectFile}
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
              <button
                ref={directoryToggle}
                type="button"
                className="pragent-wb-icon pragent-file-directory-toggle"
                aria-label={t("files.directory")}
                aria-controls={directoryId}
                aria-expanded={directoryOpen}
                onClick={() => directoryOpen ? closeDirectory() : setDirectoryOpen(true)}
              >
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
              <FileTerminalButton path={selectedFile.relPath} />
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
                    void navigator.clipboard?.writeText(selectedFile.relPath).then(
                      () => copiedPath.markCopied(),
                      () => {},
                    );
                  }}
                  className="pragent-wb-icon"
                  aria-label={t("files.copyPath")}
                >
                  <CopyCheckIcon copied={copiedPath.copied} size={12} />
                </button>
              </Tooltip>
            </div>
          </div>

          {showReadingProgress && (
            <div aria-hidden="true" className="pragent-reading-progress">
              <div ref={readingBarRef} className="pragent-reading-progress-fill" />
            </div>
          )}

          <div
            ref={previewRef}
            className={`pragent-file-preview-body min-h-0 flex-1 overflow-auto overscroll-contain ${readyCode ? "pragent-file-code" : "p-4"}`}
            tabIndex={codePreview ? 0 : -1}
            role="region"
            aria-label={previewPath}
            aria-busy={loadingPreview || undefined}
            onScroll={({ currentTarget }) => {
              if (showReadingProgress && readingBarRef.current) {
                const max = currentTarget.scrollHeight - currentTarget.clientHeight;
                const ratio = max > 0 ? Math.min(1, Math.max(0, currentTarget.scrollTop / max)) : 0;
                readingBarRef.current.style.transform = `scaleX(${ratio.toFixed(4)})`;
              }
              if (!visible || !readyCode) return;
              const position = readingPositions.current.get(previewPath);
              if (!position) return;
              position.top = currentTarget.scrollTop;
              position.left = currentTarget.scrollLeft;
            }}
          >
            {loadingPreview ? (
              <WorkbenchState tone="loading" className="h-full w-full items-stretch justify-start p-5">
                <span className="sr-only">{t("files.loading")}</span>
                <div className="space-y-3" aria-hidden="true">
                  <div className="pragent-skeleton h-4 w-2/5" />
                  <div className="pragent-skeleton h-3.5 w-4/5" />
                  <div className="pragent-skeleton h-3.5 w-3/5" />
                  <div className="pragent-skeleton h-3.5 w-11/12" />
                  <div className="pragent-skeleton h-3.5 w-1/2" />
                  <div className="pragent-skeleton h-3.5 w-3/4" />
                </div>
              </WorkbenchState>
            ) : navigationOpen && selectedFile.revision ? (
              <SourceNavigation key={fileKey} cwd={cwd} path={selectedFile.relPath} revision={selectedFile.revision}
                content={content} initialLine={range?.start}
                onOpen={({ path, line }) => { setNavigationKey(undefined); void openFilePreview(path, { start: line, end: line }); }} />
            ) : selectedFile.kind === "binary" ? (
              <WorkbenchState className="h-full">{t("files.binary", { size: selectedFile.size })}</WorkbenchState>
            ) : range ? (
              <LocatedTextPreview
                content={content}
                range={range}
                highlightHtml={highlightHtml}
              />
            ) : isMarkdown && renderMarkdown ? (
              <MarkdownRenderer content={content} />
            ) : highlightHtml ? (
              <div
                key="shiki"
                data-line-numbers="true"
                className="pragent-code-lines pragent-code-fade-in"
                dangerouslySetInnerHTML={{ __html: highlightHtml }}
              />
            ) : (
              <div data-line-numbers="true" className="pragent-code-lines">
                <pre className="text-tx-primary">
                  <code>
                    {content.split("\n").map((line, i, arr) => (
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
              <div className="pragent-file-emblem row-span-2 inline-flex size-[44px] items-center justify-center border text-accent-ink">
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
            <div className="grid grid-cols-3 divide-x divide-bd-subtle border-y border-bd-subtle py-4 text-[12px] text-tx-secondary">
              <div className="px-3 text-center">
                <div className="font-mono text-[17px] font-semibold tabular-nums text-tx-primary">
                  {topDirCount}
                </div>
                <div className="mt-1">{t("files.overview.dirs")}</div>
              </div>
              <div className="px-3 text-center">
                <div className="font-mono text-[17px] font-semibold tabular-nums text-tx-primary">
                  {topFileCount}
                </div>
                <div className="mt-1">{t("files.overview.files")}</div>
              </div>
              <div className="px-3 text-center">
                <div className={`font-mono text-[17px] font-semibold tabular-nums ${pendingChangeCount > 0 ? "text-accent-ink" : "text-tx-primary"}`}>
                  {pendingChangeCount}
                </div>
                <div className="mt-1">{t("files.overview.changes")}</div>
              </div>
            </div>
            {pendingChangeCount > 0 && (
              <button
                type="button"
                onClick={() => setActiveMainView("changes")}
                className="pragent-wb-action inline-flex items-center gap-1.5"
              >
                <FileDiff className="size-[15px] text-accent-ink" aria-hidden="true" />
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
  const lines = useMemo(() => content.replace(/\r\n?/g, "\n").split("\n"), [content]);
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

  if (markedHtml) {
    return (
      <div
        data-line-numbers="true"
        className="pragent-code-lines"
        dangerouslySetInnerHTML={{ __html: markedHtml }}
      />
    );
  }

  return (
    <div data-line-numbers="true" className="pragent-code-lines">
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
          data-tree-path={node.relPath}
          title={node.relPath}
          style={{ paddingLeft: `min(${indent}px, 35%)` }}
          className="pragent-wb-row flex min-w-0 items-center gap-[6px] pr-[30px] text-[13px]"
        >
          {node.isDir ? (
            <>
              {loading ? (
                <RefreshCw aria-hidden="true" className="size-[12px] shrink-0 motion-safe:animate-spin text-accent-ink" />
              ) : (
                <ChevronRight
                  aria-hidden="true"
                  className={`size-[12px] shrink-0 text-tx-secondary transition-transform duration-[var(--ui-dur-snap)] ease-[var(--ui-ease-out)] ${open ? "rotate-90" : ""}`}
                />
              )}
              {open ? (
                <FolderOpen className="size-[16px] shrink-0 text-accent-ink" />
              ) : (
                <Folder className="size-[16px] shrink-0 text-tx-secondary" />
              )}
            </>
          ) : (
            <>
              <span className="w-[12px] shrink-0" />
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
      {node.isDir && (
        <Collapse open={open && Boolean(children)}>
          <div className="pragent-file-children" style={{ "--tree-rail": `${indent + 6}px` } as React.CSSProperties}>
            {(children ?? []).map((child) => (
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
        </Collapse>
      )}
    </div>
  );
});
TreeNodeRow.displayName = "TreeNodeRow";
