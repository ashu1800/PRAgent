import React, { memo, useEffect, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Folder,
  FolderOpen,
  RefreshCw,
  Copy,
  Eye,
  Code2,
  Waypoints,
} from "lucide-react";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { useAppStore } from "@/stores/useAppStore";
import { useI18n } from "@/lib/i18n";
import { highlightCodeHtml, inferLangFromPath } from "@/lib/shiki";
import { safeCopyText } from "@/lib/clipboard";
import { toImageDataUrl } from "@/lib/imageData";
import { copyImageOnContextMenu } from "@/lib/imageClipboard";
import { appToast } from "@/lib/toast";
import type { FileLineRange } from "@/lib/filePresentation";
import { MarkdownRenderer } from "@/components/chat/MarkdownRenderer";
import { FileTypeIcon } from "@/components/ui/FileTypeIcon";
import { Tooltip } from "@/components/ui/Tooltip";
import type { FileTreeNode } from "@/types/ipc";
import { SourceNavigation } from "./SourceNavigation";

export const FileTreeTab: React.FC = () => {
  const cwd = useWorkspaceStore((s) => s.cwd);
  const tree = useWorkspaceStore((s) => s.tree);
  const selectedFile = useWorkspaceStore((s) => s.selectedFile);
  const selectedFileRange = useWorkspaceStore((s) => s.selectedFileRange);
  const loadingTree = useWorkspaceStore((s) => s.loadingTree);
  const loadingPreview = useWorkspaceStore((s) => s.loadingPreview);
  const refreshTree = useWorkspaceStore((s) => s.refreshTree);
  const openFilePreview = useWorkspaceStore((s) => s.openFilePreview);
  const resolvedTheme = useAppStore((s) => s.resolvedTheme);

  const [highlightState, setHighlightState] = useState<{ key: string; html: string } | null>(null);
  const [renderMarkdown, setRenderMarkdown] = useState(true);
  const [navigationKey, setNavigationKey] = useState<string>();
  const { t } = useI18n();

  const isMarkdown =
    selectedFile?.relPath.toLowerCase().endsWith(".md") ||
    selectedFile?.relPath.toLowerCase().endsWith(".mdx");
  const range = selectedFile?.kind === "text" ? selectedFileRange : undefined;
  const canNavigate = selectedFile?.kind === "text" && /\.(rs|go|pyi?)$/.test(selectedFile.relPath) && Boolean(selectedFile.revision);
  const fileKey = JSON.stringify([cwd, selectedFile?.relPath, selectedFile?.revision]);
  const navigationOpen = canNavigate && navigationKey === fileKey;
  const highlightKey = `${fileKey}:${resolvedTheme}`;
  const highlightHtml = highlightState?.key === highlightKey ? highlightState.html : null;

  useEffect(() => {
    if (isMarkdown) {
      setRenderMarkdown(true);
    }
  }, [fileKey, isMarkdown]);

  useEffect(() => {
    let cancelled = false;
    if (
      !selectedFile ||
      range ||
      selectedFile.kind !== "text" ||
      !selectedFile.content ||
      selectedFile.content.length > 100_000
    ) {
      return;
    }
    const lang = inferLangFromPath(selectedFile.relPath);
    highlightCodeHtml(selectedFile.content, lang, resolvedTheme)
      .then((out) => {
        if (!cancelled) setHighlightState(out ? { key: highlightKey, html: out } : null);
      })
      .catch(() => {
        if (!cancelled) setHighlightState(null);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedFile, range, resolvedTheme, highlightKey]);

  if (!cwd) {
    return (
      <div className="flex h-full items-center justify-center p-4 text-xs text-tx-muted">
        {t("files.openWs")}
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col">
      {/* Top File Tree */}
      <div
        className={`flex flex-col border-b border-bd-subtle ${
          selectedFile ? "h-[42%]" : "flex-1"
        }`}
      >
        <div className="flex items-center justify-between px-3 py-1.5 border-b border-bd-subtle/60 text-[11px] text-tx-muted">
          <span className="truncate font-mono">{cwd}</span>
          <Tooltip content={t("files.refresh")}>
            <button
              type="button"
              onClick={refreshTree}
              className="p-1 rounded hover:bg-hover hover:text-tx-primary"
              aria-label={t("files.refresh")}
            >
              <RefreshCw className={`w-3 h-3 ${loadingTree ? "animate-spin" : ""}`} />
            </button>
          </Tooltip>
        </div>
        <div className="flex-1 overflow-y-auto p-1.5">
          {tree.map((node) => (
            <TreeNodeRow
              key={`${cwd}:${node.relPath}`}
              node={node}
              depth={0}
              onSelectFile={openFilePreview}
            />
          ))}
        </div>
      </div>

      {/* Bottom File Preview */}
      {selectedFile && (
        <div className={`flex flex-1 min-h-0 flex-col ${isMarkdown && renderMarkdown && !range ? "bg-canvas" : "bg-code"}`}>
          <div className="flex items-center justify-between gap-2 border-b border-bd-subtle bg-surface px-3 py-1.5 text-[11px]">
            <span className="font-mono text-tx-primary truncate flex-1">
              {selectedFile.relPath}
            </span>
            <div className="flex items-center gap-1 shrink-0">
              {canNavigate && (
                <Tooltip content={t("navigation.title")}>
                  <button type="button" aria-label={t("navigation.title")} aria-pressed={navigationOpen}
                    onClick={() => setNavigationKey(navigationOpen ? undefined : fileKey)}
                    className={`rounded p-1.5 hover:bg-hover focus-visible:ring-1 focus-visible:ring-accent ${navigationOpen ? "bg-active text-accent" : "text-tx-secondary"}`}>
                    <Waypoints aria-hidden="true" className="size-3.5" />
                  </button>
                </Tooltip>
              )}
              {isMarkdown && !range && (
                <Tooltip content={renderMarkdown ? t("files.viewSource") : t("files.previewMd")}>
                  <button
                    type="button"
                    onClick={() => setRenderMarkdown((v) => !v)}
                    className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-tx-secondary hover:text-tx-primary hover:bg-hover"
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
              <Tooltip content={t("files.copyPath")}>
                <button
                  type="button"
                  onClick={() => {
                    void safeCopyText(selectedFile.relPath);
                  }}
                  className="p-1 rounded text-tx-muted hover:text-tx-primary hover:bg-hover"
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
              <img
                src={toImageDataUrl({
                  data: selectedFile.content ?? "",
                  mimeType: selectedFile.mimeType ?? "image/png",
                })}
                alt={selectedFile.relPath}
                onContextMenu={copyImageOnContextMenu}
                className="max-w-full rounded border border-bd-subtle"
              />
            ) : selectedFile.kind === "binary" ? (
              <div className="text-xs text-tx-muted">
                {t("files.binary", { size: selectedFile.size })}
              </div>
            ) : range ? (
              <LocatedTextPreview content={selectedFile.content || ""} range={range} />
            ) : isMarkdown && renderMarkdown ? (
              <MarkdownRenderer content={selectedFile.content || ""} />
            ) : highlightHtml ? (
              <div
                className="text-[11px] leading-5 [&>pre]:!bg-transparent [&>pre]:!m-0 [&>pre]:!p-0 [&_code]:font-mono"
                dangerouslySetInnerHTML={{ __html: highlightHtml }}
              />
            ) : (
              <pre className="font-mono text-[11px] leading-5 text-tx-primary whitespace-pre">
                {selectedFile.content || ""}
              </pre>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

function LocatedTextPreview({ content, range }: { content: string; range: FileLineRange }) {
  const target = useRef<HTMLElement>(null);
  const lines = content.replace(/\r\n?/g, "\n").split("\n");
  const start = range.start - 1;
  const end = Math.min(range.end, lines.length);

  useEffect(() => {
    target.current?.scrollIntoView({ block: "center", inline: "nearest" });
  }, [range, content]);

  return (
    <pre className="min-w-max font-mono text-[11px] leading-5 text-tx-primary whitespace-pre">
      {start >= lines.length ? lines.join("\n") : (
        <>
          {start > 0 && `${lines.slice(0, start).join("\n")}\n`}
          <mark ref={target} className="block bg-accent-subtle text-tx-primary" data-source-line={range.start}>
            {`${lines.slice(start, end).join("\n")}\n`}
          </mark>
          {lines.slice(end).join("\n")}
        </>
      )}
    </pre>
  );
}

const TreeNodeRow: React.FC<{
  node: FileTreeNode;
  depth: number;
  onSelectFile: (path: string) => void;
}> = memo(({ node, depth, onSelectFile }) => {
  const expandDir = useWorkspaceStore((s) => s.expandDir);
  // Self-subscribe so a selection change re-renders only the two affected rows, not the whole tree.
  const isSelected = useWorkspaceStore(
    (s) => !node.isDir && s.selectedFile?.relPath === node.relPath
  );
  const [open, setOpen] = useState(false);
  const [children, setChildren] = useState<FileTreeNode[] | undefined>(node.children);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (node.children !== undefined) {
      setChildren(node.children);
      return;
    }
    if (!open || !children) return;
    let cancelled = false;
    void expandDir(node.relPath)
      .then((loaded) => {
        if (!cancelled && mountedRef.current) setChildren(loaded);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [node]);

  const handleClick = async () => {
    if (node.isDir) {
      const next = !open;
      setOpen(next);
      if (next && !children) {
        try {
          const loaded = await expandDir(node.relPath);
          if (mountedRef.current) setChildren(loaded);
        } catch (err) {
          appToast.error(err instanceof Error ? err.message : String(err));
          if (mountedRef.current) setOpen(false);
        }
      }
    } else {
      onSelectFile(node.relPath);
    }
  };

  return (
    <div>
      <button
        type="button"
        onClick={handleClick}
        style={{ paddingLeft: `${depth * 12 + 6}px` }}
        className={`flex w-full items-center gap-1.5 rounded py-1 pr-2 text-left text-xs cursor-pointer transition-colors ${
          isSelected
            ? "bg-active text-accent font-medium"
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
      {node.isDir && open && children && (
        <div>
          {children.map((child) => (
            <TreeNodeRow
              key={child.relPath}
              node={child}
              depth={depth + 1}
              onSelectFile={onSelectFile}
            />
          ))}
        </div>
      )}
    </div>
  );
});
TreeNodeRow.displayName = "TreeNodeRow";
