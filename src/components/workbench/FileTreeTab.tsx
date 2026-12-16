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
import { toImageDataUrl } from "@/lib/imageData";
import { copyImageOnContextMenu } from "@/lib/imageClipboard";
import { appToast } from "@/lib/toast";
import { appendComposerReference } from "@/lib/composerDraft";
import type { FileLineRange } from "@/lib/filePresentation";
import { MarkdownRenderer } from "@/components/chat/MarkdownRenderer";
import { FileTypeIcon } from "@/components/ui/FileTypeIcon";
import { ImagePreviewModal, type PreviewImageData } from "@/components/ui/ImagePreviewModal";
import { Tooltip } from "@/components/ui/Tooltip";
import type { FileTreeNode } from "@/types/ipc";
import { SourceNavigation } from "./SourceNavigation";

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
  const [previewImage, setPreviewImage] = useState<PreviewImageData | null>(null);
  const [directoryOpen, setDirectoryOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const splitCleanupRef = useRef<(() => void) | null>(null);
  const { t } = useI18n();

  const isMarkdown =
    selectedFile?.relPath.toLowerCase().endsWith(".md") ||
    selectedFile?.relPath.toLowerCase().endsWith(".mdx");
  const range = selectedFile?.kind === "text" ? selectedFileRange : undefined;
  const canNavigate = selectedFile?.kind === "text" && /\.(rs|go|pyi?)$/.test(selectedFile.relPath) && Boolean(selectedFile.revision);
  const fileKey = JSON.stringify([cwd, selectedFile?.relPath, selectedFile?.revision]);
  const navigationOpen = canNavigate && navigationKey === fileKey;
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
    setPreviewImage(null);
  }, [fileKey]);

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
    const prevCursor = document.body.style.cursor;
    const prevSelect = document.body.style.userSelect;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";

    const onMove = (ev: PointerEvent) => {
      const pct = ((ev.clientX - rect.left) / rect.width) * 100;
      setTreeSplitPct(pct);
    };
    const cleanup = () => {
      document.body.style.cursor = prevCursor;
      document.body.style.userSelect = prevSelect;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", cleanup);
      window.removeEventListener("pointercancel", cleanup);
      splitCleanupRef.current = null;
    };
    splitCleanupRef.current = cleanup;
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
        style={selectedFile ? { width: `${treeSplitPct}%` } : undefined}
        className={`flex h-full min-w-[180px] shrink-0 flex-col border-r-[0.5px] border-bd-divider ${
          selectedFile ? "" : "w-[264px]"
        }`}
      >
        <div className="flex items-center justify-between gap-1.5 px-3 py-1.5 border-b border-bd-subtle/60 text-[11px] text-tx-muted">
          <span className="truncate font-mono">{cwd}</span>
          <Tooltip content={t("files.refresh")}>
            <button
              type="button"
              onClick={refreshTree}
              className="p-1 rounded hover:bg-hover hover:text-tx-primary cursor-pointer"
              aria-label={t("files.refresh")}
            >
              <RefreshCw className={`w-3 h-3 ${loadingTree ? "animate-spin" : ""}`} />
            </button>
          </Tooltip>
        </div>
        <div className="px-2 py-1 border-b border-bd-subtle/50">
          <div className="flex h-6 items-center gap-1.5 rounded-md border border-bd-subtle bg-surface/80 px-2 focus-within:border-bd-focus">
            <Search className="w-3 h-3 shrink-0 text-tx-muted" />
            <input
              type="text"
              value={fileFilter}
              onChange={(e) => setFileFilter(e.target.value)}
              placeholder={t("files.filterPlaceholder")}
              aria-label={t("files.filterPlaceholder")}
              className="w-full min-w-0 bg-transparent text-[11px] text-tx-primary placeholder:text-tx-muted focus:outline-none"
            />
            {fileFilter && (
              <button
                type="button"
                onClick={() => setFileFilter("")}
                aria-label={t("settings.clearSearch")}
                className="text-tx-muted hover:text-tx-primary cursor-pointer"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>
        </div>
        <div className="flex-1 overflow-y-auto p-1.5">
          {filteredTree.length === 0 && fileFilter.trim() ? (
            <div className="px-2 py-4 text-center text-[11px] text-tx-muted">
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
          onPointerDown={onSplitPointerDown}
          onDoubleClick={() => setTreeSplitPct(treeSplitPct < 30 ? 45 : 22)}
          className="group relative w-1.5 shrink-0 cursor-col-resize border-x-[0.5px] border-bd-divider bg-surface/40 transition-colors hover:bg-accent/15 touch-none"
        >
          <div className="my-auto ml-[2px] h-9 w-[1.5px] rounded-full bg-bd-strong/70 group-hover:bg-accent transition-colors" />
        </div>
      )}

      {/* File preview / Empty workspace overview */}
      {selectedFile ? (
        <div data-testid="files-preview-pane" className={`pragent-file-preview-pane flex min-h-0 min-w-0 flex-1 flex-col ${isMarkdown && renderMarkdown && !range ? "bg-canvas" : "bg-code"}`}>
          <div className="flex items-center justify-between gap-2 border-b-[0.5px] border-bd-divider bg-surface/75 px-3 py-1.5 text-[11px]">
            <span className="font-mono text-tx-primary truncate flex-1">
              {selectedFile.relPath}
            </span>
            <div className="flex items-center gap-1 shrink-0">
              <button type="button" className="pragent-file-directory-toggle rounded p-1 text-tx-secondary hover:bg-hover" aria-label={t("files.directory")} aria-expanded={directoryOpen} onClick={() => setDirectoryOpen((open) => !open)}>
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
                    className="rounded p-1 text-tx-secondary hover:bg-hover hover:text-accent focus-visible:ring-1 focus-visible:ring-accent cursor-pointer"
                  >
                    <FileDiff aria-hidden="true" className="size-3.5" />
                  </button>
                </Tooltip>
              )}
              {canNavigate && (
                <Tooltip content={t("navigation.title")}>
                  <button type="button" aria-label={t("navigation.title")} aria-pressed={navigationOpen}
                    onClick={() => setNavigationKey(navigationOpen ? undefined : fileKey)}
                    className={`rounded p-1 hover:bg-hover focus-visible:ring-1 focus-visible:ring-accent cursor-pointer ${navigationOpen ? "bg-active text-accent" : "text-tx-secondary"}`}>
                    <Waypoints aria-hidden="true" className="size-3.5" />
                  </button>
                </Tooltip>
              )}
              {isMarkdown && !range && (
                <Tooltip content={renderMarkdown ? t("files.viewSource") : t("files.previewMd")}>
                  <button
                    type="button"
                    onClick={() => setRenderMarkdown((v) => !v)}
                    className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-tx-secondary hover:text-tx-primary hover:bg-hover cursor-pointer"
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
                  className="p-1 rounded text-tx-muted hover:text-accent hover:bg-hover cursor-pointer"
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
                  className="p-1 rounded text-tx-muted hover:text-tx-primary hover:bg-hover cursor-pointer"
                  aria-label={t("files.copyPath")}
                >
                  <Copy className="w-3 h-3" />
                </button>
              </Tooltip>
            </div>
          </div>

          <div className="flex-1 overflow-auto p-3">
            {loadingPreview ? (
              <div className="text-xs text-tx-muted">{t("files.loading")}</div>
            ) : navigationOpen && selectedFile.revision ? (
              <SourceNavigation key={fileKey} cwd={cwd} path={selectedFile.relPath} revision={selectedFile.revision}
                content={selectedFile.content ?? ""} initialLine={range?.start}
                onOpen={({ path, line }) => { setNavigationKey(undefined); void openFilePreview(path, { start: line, end: line }); }} />
            ) : selectedFile.kind === "image" && selectedFile.content ? (
              <button
                type="button"
                aria-label={t("files.previewImage", { name: selectedFile.relPath })}
                onClick={() => setPreviewImage({
                  data: selectedFile.content!,
                  mimeType: selectedFile.mimeType ?? "image/png",
                  name: selectedFile.relPath,
                })}
                className="group/image relative mx-auto block max-w-full cursor-zoom-in rounded-xl focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2"
              >
                <img
                  src={toImageDataUrl({
                    data: selectedFile.content,
                    mimeType: selectedFile.mimeType ?? "image/png",
                  })}
                  alt={selectedFile.relPath}
                  onContextMenu={copyImageOnContextMenu}
                  className="block max-h-[min(70vh,720px)] max-w-full rounded-xl border-[0.5px] border-bd-strong/80 object-contain shadow-[0_2px_10px_rgba(0,0,0,0.06)] dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.06),0_3px_12px_rgba(0,0,0,0.28)]"
                />
                <span className="pointer-events-none absolute inset-0 grid place-items-center rounded-xl bg-black/0 text-white opacity-0 transition-[background-color,opacity] duration-150 group-hover/image:bg-black/20 group-hover/image:opacity-100 group-focus-visible/image:bg-black/20 group-focus-visible/image:opacity-100">
                  <span className="rounded-full bg-black/60 px-3 py-1.5 text-xs font-medium shadow-lg">{t("files.previewImageAction")}</span>
                </span>
              </button>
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
                className="pragent-code-lines text-[11px] leading-5 [&_code]:font-mono"
                dangerouslySetInnerHTML={{ __html: highlightHtml }}
              />
            ) : (
              <div data-line-numbers="true" className="pragent-code-lines text-[11px] leading-5">
                <pre className="font-mono text-[11px] leading-5 text-tx-primary whitespace-pre">
                  <code>
                    {(selectedFile.content || "").split("\n").map((line, i, arr) => (
                      <span key={i} className="line">
                        {line}
                        {i < arr.length - 1 ? "\n" : ""}
                      </span>
                    ))}
                  </code>
                </pre>
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="pragent-file-overview flex flex-1 min-w-0 items-center justify-center bg-canvas px-8">
          <div className="w-full max-w-[380px] space-y-5">
            <div className="space-y-2">
              <div className="inline-flex h-10 w-10 items-center justify-center rounded-xl border-[0.5px] border-bd-subtle bg-surface text-accent">
                <FolderTree className="h-4 w-4" strokeWidth={1.65} aria-hidden="true" />
              </div>
              <div className="text-[16px] font-semibold tracking-tight text-tx-primary">
                {workspaceName}
              </div>
              <div className="truncate font-mono text-[11px] text-tx-muted" title={cwd}>
                {cwd}
              </div>
              <p className="text-[12.5px] leading-relaxed text-tx-secondary">
                {t("files.overview.hint")}
              </p>
            </div>
            <div className="grid grid-cols-3 divide-x divide-bd-divider rounded-xl border-[0.5px] border-bd-subtle bg-surface/65 py-3">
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
                <div className={`font-mono text-[15px] font-semibold tabular-nums ${pendingChangeCount > 0 ? "text-accent" : "text-tx-primary"}`}>
                  {pendingChangeCount}
                </div>
                <div className="mt-0.5 text-[11px] text-tx-muted">{t("files.overview.changes")}</div>
              </div>
            </div>
            {pendingChangeCount > 0 && (
              <button
                type="button"
                onClick={() => setActiveMainView("changes")}
                className="inline-flex items-center gap-1.5 rounded-lg border-[0.5px] border-bd-strong bg-surface px-3 py-1.5 text-[12px] font-medium text-tx-primary transition-colors hover:bg-hover cursor-pointer"
              >
                <FileDiff className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
                <span>{t("files.overview.openChanges")}</span>
              </button>
            )}
          </div>
        </div>
      )}
      <ImagePreviewModal image={previewImage} onClose={() => setPreviewImage(null)} />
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
        className="pragent-code-lines min-w-max text-[11px] leading-5 [&_code]:font-mono"
        dangerouslySetInnerHTML={{ __html: markedHtml }}
      />
    );
  }

  return (
    <div ref={containerRef} data-line-numbers="true" className="pragent-code-lines min-w-max text-[11px] leading-5">
      <pre className="font-mono text-[11px] leading-5 text-tx-primary whitespace-pre">
        <code>
          {start > lines.length ? (
            lines.map((line, idx) => (
              <span key={idx} className="line">
                {line}
                {idx < lines.length - 1 ? "\n" : ""}
              </span>
            ))
          ) : (
            <>
              {start > 1 &&
                lines.slice(0, start - 1).map((line, idx) => (
                  <span key={`pre-${idx}`} className="line">
                    {line}
                    {"\n"}
                  </span>
                ))}
              <mark
                className="block bg-accent-subtle text-tx-primary"
                data-source-line={start}
              >
                {lines.slice(start - 1, end).map((line, idx) => (
                  <span key={`hit-${idx}`} className="line">
                    {line}
                    {idx < end - start || end < lines.length ? "\n" : ""}
                  </span>
                ))}
              </mark>
              {end < lines.length &&
                lines.slice(end).map((line, idx) => (
                  <span key={`post-${idx}`} className="line">
                    {line}
                    {end + idx < lines.length - 1 ? "\n" : ""}
                  </span>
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
  const open = forceExpanded ? true : storedOpen;
  const children = node.children ?? cachedChildren;
  const { t } = useI18n();
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!node.isDir || !open || node.children !== undefined || cachedChildren !== undefined) {
      return;
    }
    let cancelled = false;
    void expandDir(node.relPath).catch(() => {
      if (!cancelled && mountedRef.current) setDirExpanded(node.relPath, false);
    });
    return () => {
      cancelled = true;
    };
  }, [node.isDir, node.relPath, node.children, cachedChildren, open, expandDir, setDirExpanded]);

  const handleClick = async () => {
    if (node.isDir) {
      const next = !storedOpen;
      setDirExpanded(node.relPath, next);
      if (next && !children) {
        try {
          await expandDir(node.relPath);
        } catch (err) {
          appToast.error(err instanceof Error ? err.message : String(err));
          if (mountedRef.current) setDirExpanded(node.relPath, false);
        }
      }
    } else {
      onSelectFile(node.relPath);
    }
  };

  return (
    <div>
      <div className="group/row relative flex items-center">
        <button
          type="button"
          onClick={handleClick}
          style={{ paddingLeft: `${depth * 12 + 6}px` }}
          className={`relative flex w-full items-center gap-1.5 rounded-md py-1 pr-6 text-left text-xs cursor-pointer transition-colors ${
            isSelected
              ? "bg-[color-mix(in_srgb,var(--ui-text-primary)_7.5%,transparent)] text-tx-primary font-medium before:absolute before:left-0 before:top-1 before:bottom-1 before:w-[2px] before:rounded-full before:bg-accent"
              : "text-tx-secondary hover:bg-hover hover:text-tx-primary"
          }`}
        >
          {node.isDir ? (
            <>
              {open ? (
                <ChevronDown className="w-3 h-3 shrink-0 text-tx-muted" />
              ) : (
                <ChevronRight className="w-3 h-3 shrink-0 text-tx-muted" />
              )}
              {open ? (
                <FolderOpen className="w-3.5 h-3.5 shrink-0 text-accent" />
              ) : (
                <Folder className="w-3.5 h-3.5 shrink-0 text-tx-muted" />
              )}
            </>
          ) : (
            <>
              <span className="w-3 shrink-0" />
              <FileTypeIcon filename={node.name} size={14} />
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
              className="absolute right-1 top-1/2 -translate-y-1/2 grid h-5 w-5 place-items-center rounded text-tx-muted opacity-0 transition-opacity group-hover/row:opacity-100 hover:bg-hover-solid hover:text-accent cursor-pointer"
            >
              <AtSign className="w-3 h-3" />
            </button>
          </Tooltip>
        )}
      </div>
      {node.isDir && open && children && (
        <div>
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
