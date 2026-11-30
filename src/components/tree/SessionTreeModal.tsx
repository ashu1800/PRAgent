import React, { useEffect, useMemo, useState } from "react";
import { X, GitBranch, GitFork, Bookmark, ArrowRight } from "lucide-react";
import { useAppStore } from "@/stores/useAppStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { api } from "@/lib/tauri";
import { useI18n } from "@/lib/i18n";
import { useFocusTrap } from "@/lib/useFocusTrap";
import { Checkbox } from "@/components/ui/FormControls";
import { appPrompt } from "@/components/ui/AppDialog";
import { useWorktreeAction } from "@/components/layout/useWorktreeAction";
import type { SessionTreeNode } from "@/types/ipc";

interface PositionedNode {
  node: SessionTreeNode;
  depth: number;
}

export const SessionTreeModal: React.FC = () => {
  const open = useAppStore((s) => s.treeModalOpen);
  const setOpen = useAppStore((s) => s.setTreeModalOpen);
  const sessionId = useSessionStore((s) => s.current?.sessionId ?? null);
  const sourceCwd = useSessionStore((s) => s.current?.cwd ?? "");
  const worktreeUnavailable = useSessionStore((s) => Boolean(s.current?.worktreeUnavailable));
  const activeLeafId = useSessionStore((s) => s.current?.activeLeafId ?? null);
  const hasUnsentMessages = useSessionStore((s) => Boolean(s.current?.recoveredInputs?.length));
  const isRunning = useSessionStore((s) => s.isRunning);
  const switchBranch = useSessionStore((s) => s.switchBranch);
  const forkFrom = useSessionStore((s) => s.forkFrom);
  const setLabel = useSessionStore((s) => s.setLabel);
  const { t } = useI18n();
  const worktree = useWorktreeAction();

  const [nodes, setNodes] = useState<SessionTreeNode[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [filterMode, setFilterMode] = useState<"all" | "user" | "labeled">("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [summarizeAbandoned, setSummarizeAbandoned] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const dialogRef = useFocusTrap<HTMLDivElement>(open);

  useEffect(() => {
    if (!open || !sessionId) return;
    let cancelled = false;
    setActionError(null);
    api
      .sessionGetTree(sessionId)
      .then((list) => {
        if (cancelled) return;
        setNodes(list);
        setSelectedId(activeLeafId);
      })
      .catch((err) => {
        if (!cancelled) setActionError(String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [open, sessionId]);

  // DFS flatten with indentation depth to visualize branches clearly
  const orderedNodes = useMemo<PositionedNode[]>(() => {
    const childrenMap = new Map<string | null, SessionTreeNode[]>();
    for (const n of nodes) {
      const list = childrenMap.get(n.parentId) || [];
      list.push(n);
      childrenMap.set(n.parentId, list);
    }
    const result: PositionedNode[] = [];
    const visit = (parentId: string | null, depth: number) => {
      const kids = childrenMap.get(parentId) || [];
      for (let i = 0; i < kids.length; i++) {
        const kid = kids[i];
        const nextDepth = kids.length > 1 && i > 0 ? depth + 1 : depth;
        result.push({ node: kid, depth: nextDepth });
        visit(kid.id, nextDepth);
      }
    };
    visit(null, 0);
    const q = searchQuery.trim().toLowerCase();
    return result.filter(({ node }) => {
      if (filterMode === "user" && node.entryType !== "user") return false;
      if (filterMode === "labeled" && !node.label) return false;
      if (
        q &&
        !node.previewText.toLowerCase().includes(q) &&
        !(node.label || "").toLowerCase().includes(q) &&
        !node.id.toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [nodes, filterMode, searchQuery]);

  if (!open || !sessionId) return null;

  const selectedNode = nodes.find((n) => n.id === selectedId) || null;

  const handleJump = async () => {
    if (!selectedNode || isRunning || hasUnsentMessages) return;
    setActionError(null);
    try {
      await switchBranch(selectedNode.id, summarizeAbandoned);
      setOpen(false);
    } catch (err) {
      setActionError(String(err));
    }
  };

  const handleFork = async () => {
    if (!selectedNode || isRunning) return;
    setActionError(null);
    try {
      await forkFrom(selectedNode.id);
      setOpen(false);
    } catch (err) {
      setActionError(String(err));
    }
  };

  const handleWorktreeFork = async () => {
    if (!selectedNode || isRunning || worktreeUnavailable) return;
    const created = await worktree.run(sourceCwd, async (revision) => {
      if (useSessionStore.getState().current?.sessionId !== sessionId) return false;
      return forkFrom(selectedNode.id, undefined, revision);
    }, true);
    if (created) setOpen(false);
  };

  const handleLabel = async () => {
    if (!selectedNode) return;
    const next = await appPrompt({
      title: t("msg.labelPrompt"),
      defaultValue: selectedNode.label || "",
    });
    if (next === null) return;
    setActionError(null);
    try {
      await setLabel(selectedNode.id, next.trim() || null);
      const refreshed = await api.sessionGetTree(sessionId);
      setNodes(refreshed);
    } catch (err) {
      setActionError(String(err));
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 backdrop-blur-[2px] p-4">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="session-tree-dialog-title"
        className="flex h-[80vh] w-full max-w-3xl flex-col rounded-[var(--ui-radius-dialog)] bg-elevated dsw-shadow-popover overflow-hidden"
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b-[0.5px] border-bd-divider px-5 py-3.5">
          <div className="flex items-center gap-2">
            <GitBranch className="w-4 h-4 text-accent" />
            <h2 id="session-tree-dialog-title" className="text-sm font-semibold">{t("tree.title")}</h2>
          </div>

          <div className="flex items-center gap-2">
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={t("tree.search")}
              className="w-40 rounded-md border border-bd-subtle bg-surface px-2 py-1 text-xs focus:outline-none focus:border-bd-focus"
            />
            <div className="flex rounded-lg border border-bd-subtle bg-surface p-0.5 text-[11px]">
              {(["all", "user", "labeled"] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => setFilterMode(m)}
                  className={`rounded-md px-2 py-0.5 ${
                    filterMode === m ? "bg-elevated text-tx-primary shadow-sm" : "text-tx-muted"
                  }`}
                >
                  {m === "all"
                    ? t("tree.filter.all")
                    : m === "user"
                      ? t("tree.filter.user")
                      : t("tree.filter.labeled")}
                </button>
              ))}
            </div>
            <button
              type="button"
              aria-label={t("chat.dismiss")}
              onClick={() => setOpen(false)}
              className="p-1 rounded-md text-tx-muted hover:bg-hover hover:text-tx-primary"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Tree Node List */}
        <div className="flex-1 overflow-y-auto p-3 space-y-1">
          {orderedNodes.map(({ node, depth }) => {
            const isSelected = node.id === selectedId;
            return (
              <div
                key={node.id}
                role="button"
                tabIndex={0}
                onClick={() => setSelectedId(node.id)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    setSelectedId(node.id);
                  }
                }}
                style={{ marginLeft: `${Math.min(depth, 8) * 18}px` }}
                className={`flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-xs cursor-pointer border transition-colors ${
                  isSelected
                    ? "border-accent bg-active"
                    : "border-transparent hover:bg-hover"
                }`}
              >
                <span
                  className={`h-2 w-2 rounded-full shrink-0 ${
                    node.isOnActivePath ? "bg-accent" : "bg-bd-strong"
                  }`}
                />
                <span className="rounded bg-surface px-1.5 py-0.5 font-mono text-[10px] text-tx-secondary shrink-0">
                  {node.entryType}
                </span>
                {node.label && (
                  <span className="inline-flex items-center gap-0.5 rounded bg-accent-subtle px-1.5 py-0.5 text-[10px] text-accent shrink-0">
                    <Bookmark className="w-2.5 h-2.5" />
                    {node.label}
                  </span>
                )}
                <span className="truncate flex-1 text-tx-primary">{node.previewText}</span>
                <span className="font-mono text-[10px] text-tx-muted shrink-0">{node.id}</span>
              </div>
            );
          })}
        </div>

        {/* Footer Actions */}
        {actionError && (
          <div className="border-t border-bd-subtle bg-danger-bg px-4 py-2 text-xs text-danger">
            {actionError}
          </div>
        )}
        {hasUnsentMessages && (
          <p className="border-t border-bd-subtle px-4 py-2 text-xs text-tx-secondary">{t("queue.resolveBeforeBranch")}</p>
        )}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-bd-subtle bg-surface px-4 py-3 text-xs">
          <label className="group flex items-center gap-2 text-tx-secondary cursor-pointer select-none">
            <Checkbox
              checked={summarizeAbandoned}
              onChange={(checked) => setSummarizeAbandoned(checked)}
            />
            <span>{t("tree.summarizeAbandoned")}</span>
          </label>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={!selectedNode}
              onClick={handleLabel}
              className="inline-flex items-center gap-1 rounded-lg border border-bd-strong bg-elevated px-3 py-1.5 hover:bg-hover disabled:opacity-40"
            >
              <Bookmark className="w-3.5 h-3.5" />
              <span>{t("tree.btn.label")}</span>
            </button>
            <button
              type="button"
              disabled={!selectedNode || isRunning || worktree.busy}
              onClick={handleFork}
              className="inline-flex items-center gap-1 rounded-lg border border-bd-strong bg-elevated px-3 py-1.5 hover:bg-hover disabled:opacity-40"
            >
              <GitFork className="w-3.5 h-3.5" />
              <span>{t("tree.btn.fork")}</span>
            </button>
            <button type="button" disabled={!selectedNode || isRunning || worktreeUnavailable || worktree.busy}
              onClick={() => void handleWorktreeFork()}
              className="inline-flex items-center gap-1 rounded-lg border border-bd-strong bg-elevated px-3 py-1.5 hover:bg-hover focus-visible:ring-1 focus-visible:ring-accent disabled:opacity-40">
              <GitBranch aria-hidden="true" className="size-3.5" />
              <span>{t(worktree.busy ? "worktree.creating" : "worktree.fork")}</span>
            </button>
            <button
              type="button"
              disabled={!selectedNode || isRunning || hasUnsentMessages}
              onClick={handleJump}
              className="inline-flex items-center gap-1 rounded-lg bg-brand text-brand-fg px-3 py-1.5 font-medium hover:opacity-90 disabled:opacity-40"
            >
              <ArrowRight className="w-3.5 h-3.5" />
              <span>{t("tree.btn.jump")}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
