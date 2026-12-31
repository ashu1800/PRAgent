import React, { useEffect, useMemo, useRef, useState } from "react";
import { X, GitBranch, GitFork, Bookmark, ArrowRight } from "lucide-react";
import { useAppStore } from "@/stores/useAppStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { api } from "@/lib/tauri";
import { useI18n } from "@/lib/i18n";
import { useFocusTrap } from "@/lib/useFocusTrap";
import { Checkbox } from "@/components/ui/FormControls";
import { appPrompt } from "@/components/ui/AppDialog";
import { ModalBackdrop } from "@/components/ui/ModalShell";
import { useDelayedPresence } from "@/hooks/useDelayedPresence";
import { useWorktreeAction } from "@/components/layout/useWorktreeAction";
import type { SessionTreeNode } from "@/types/ipc";

interface PositionedNode {
  node: SessionTreeNode;
  depth: number;
}

export const SessionTreeModal: React.FC<{ onClosed?: () => void }> = ({ onClosed }) => {
  const open = useAppStore((s) => s.treeModalOpen);
  const setOpen = useAppStore((s) => s.setTreeModalOpen);
  const { mounted, state } = useDelayedPresence(open);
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
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const dialogRef = useFocusTrap<HTMLDivElement>(open);
  const overlayPressRef = useRef(false);
  const activeLeafRef = useRef(activeLeafId);
  activeLeafRef.current = activeLeafId;
  const activeSessionRef = useRef(sessionId);
  activeSessionRef.current = sessionId;
  const openRef = useRef(open);
  openRef.current = open;
  const optionRefs = useRef<Record<string, HTMLDivElement | null>>({});

  useEffect(() => {
    if (!open || !sessionId) return;
    let cancelled = false;
    setNodes([]);
    setSelectedId(null);
    setActionError(null);
    setLoading(true);
    api
      .sessionGetTree(sessionId)
      .then((list) => {
        if (cancelled) return;
        setNodes(list);
        setSelectedId(activeLeafRef.current);
      })
      .catch((err) => {
        if (!cancelled) setActionError(String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, sessionId]);

  useEffect(() => {
    if (!open && !mounted) onClosed?.();
  }, [mounted, onClosed, open]);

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

  if (!mounted || !sessionId) return null;

  const selectedNode = nodes.find((n) => n.id === selectedId) || null;

  const handleJump = async () => {
    if (!selectedNode || isRunning || hasUnsentMessages || busy) return;
    setBusy(true);
    setActionError(null);
    try {
      await switchBranch(selectedNode.id, summarizeAbandoned);
      if (openRef.current && activeSessionRef.current === sessionId) setOpen(false);
    } catch (err) {
      if (openRef.current && activeSessionRef.current === sessionId) setActionError(String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleFork = async () => {
    if (!selectedNode || isRunning || busy) return;
    setBusy(true);
    setActionError(null);
    try {
      await forkFrom(selectedNode.id);
      if (openRef.current) setOpen(false);
    } catch (err) {
      if (openRef.current) setActionError(String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleWorktreeFork = async () => {
    if (!selectedNode || isRunning || worktreeUnavailable || busy) return;
    setBusy(true);
    try {
      const created = await worktree.run(sourceCwd, async (revision) => {
        if (useSessionStore.getState().current?.sessionId !== sessionId) return false;
        return forkFrom(selectedNode.id, undefined, revision);
      }, true);
      if (created && openRef.current) setOpen(false);
    } finally {
      setBusy(false);
    }
  };

  const handleLabel = async () => {
    if (!selectedNode || busy) return;
    const targetSessionId = sessionId;
    const targetNodeId = selectedNode.id;
    const next = await appPrompt({
      title: t("msg.labelPrompt"),
      defaultValue: selectedNode.label || "",
    });
    if (
      next === null ||
      !openRef.current ||
      activeSessionRef.current !== targetSessionId ||
      useSessionStore.getState().current?.sessionId !== targetSessionId
    ) {
      return;
    }
    setBusy(true);
    setActionError(null);
    try {
      await setLabel(targetNodeId, next.trim() || null);
      if (!openRef.current || activeSessionRef.current !== targetSessionId) return;
      const refreshed = await api.sessionGetTree(targetSessionId);
      if (openRef.current && activeSessionRef.current === targetSessionId) {
        setNodes(refreshed);
      }
    } catch (err) {
      if (openRef.current && activeSessionRef.current === targetSessionId) {
        setActionError(String(err));
      }
    } finally {
      setBusy(false);
    }
  };

  if (!mounted) return null;

  return (
    <ModalBackdrop
      state={state}
      inert={!open || undefined}
      aria-hidden={!open || undefined}
      className="z-50 p-4"
      onMouseDown={(e) => {
        overlayPressRef.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        const startedOnBackdrop = overlayPressRef.current;
        overlayPressRef.current = false;
        if (e.target === e.currentTarget && startedOnBackdrop) {
          setOpen(false);
        }
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal={open ? "true" : undefined}
        aria-labelledby="session-tree-dialog-title"
        data-state={state}
        onClick={(e) => e.stopPropagation()}
        className="pragent-animate-modal relative z-10 flex h-[82vh] w-full max-w-4xl flex-col rounded-[var(--ui-radius-dialog)] border border-bd-subtle bg-elevated dsw-shadow-popover overflow-hidden"
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-bd-divider px-5 py-3.5">
          <div className="flex items-center gap-2">
            <GitBranch className="w-4 h-4 text-accent" />
            <h2 id="session-tree-dialog-title" className="text-sm font-semibold">{t("tree.title")}</h2>
          </div>

          <div className="flex items-center gap-2">
            <input
              type="text"
              aria-label={t("tree.search")}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={t("tree.search")}
              className="pragent-input w-44 px-2.5 py-1 text-xs text-tx-primary"
            />
            <div className="dsw-settings-segmented text-[11px]">
              {(["all", "user", "labeled"] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  aria-pressed={filterMode === m}
                  onClick={() => setFilterMode(m)}
                  data-active={filterMode === m || undefined}
                  className="dsw-settings-segment !h-6 !text-[11px] cursor-pointer"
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
              className="p-1 rounded-md text-tx-muted transition-colors hover:bg-hover hover:text-tx-primary cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Tree Node List + Node Preview Split */}
        <div className="flex flex-1 min-h-0 flex-col md:flex-row overflow-hidden">
          <div
            role="listbox"
            aria-label={t("tree.title")}
            className="flex-1 min-w-0 overflow-y-auto p-3 space-y-0"
          >
            {loading && orderedNodes.length === 0 && (
              <div className="space-y-2 p-1" aria-busy="true">
                {Array.from({ length: 6 }).map((_, i) => (
                  <div key={i} className="flex items-center gap-2 px-2 py-1.5" style={{ paddingLeft: `${8 + (i % 3) * 16}px` }}>
                    <span className="pragent-skeleton h-2 w-2 rounded-full shrink-0" />
                    <span className="pragent-skeleton h-4 w-14 shrink-0" />
                    <span className="pragent-skeleton h-3.5 flex-1" style={{ maxWidth: `${58 + ((i * 19) % 34)}%` }} />
                  </div>
                ))}
              </div>
            )}
            {orderedNodes.map(({ node, depth }, idx) => {
              const isSelected = node.id === selectedId;
              const indent = Math.min(depth, 8);
              return (
                <div
                  key={node.id}
                  ref={(el) => {
                    optionRefs.current[node.id] = el;
                  }}
                  role="option"
                  aria-selected={isSelected}
                  tabIndex={isSelected || (!selectedId && idx === 0) ? 0 : -1}
                  onClick={() => setSelectedId(node.id)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setSelectedId(node.id);
                    } else if (e.key === "ArrowDown") {
                      e.preventDefault();
                      const nextNode = orderedNodes[Math.min(orderedNodes.length - 1, idx + 1)]?.node;
                      if (nextNode) {
                        setSelectedId(nextNode.id);
                        optionRefs.current[nextNode.id]?.focus();
                      }
                    } else if (e.key === "ArrowUp") {
                      e.preventDefault();
                      const prevNode = orderedNodes[Math.max(0, idx - 1)]?.node;
                      if (prevNode) {
                        setSelectedId(prevNode.id);
                        optionRefs.current[prevNode.id]?.focus();
                      }
                    }
                  }}
                  className={`relative flex items-center gap-2 rounded-lg px-2.5 py-2 text-xs cursor-pointer transition-colors ${
                    isSelected
                      ? "bg-[color-mix(in_srgb,var(--ui-text-primary)_7.5%,transparent)] text-tx-primary before:absolute before:left-0 before:top-1.5 before:bottom-1.5 before:w-[2px] before:rounded-full before:bg-accent"
                      : "hover:bg-hover text-tx-secondary"
                  }`}
                >
                  {indent > 0 && (
                    <span
                      aria-hidden="true"
                      className="flex items-center shrink-0 self-stretch"
                      style={{ width: `${indent * 16}px` }}
                    >
                      {Array.from({ length: indent }).map((_, lvl) => (
                        <span
                          key={lvl}
                          className="h-full w-4 border-l border-bd-strong/60 relative"
                        >
                          {lvl === indent - 1 && (
                            <span className="absolute left-0 top-1/2 w-2.5 border-t border-bd-strong/60" />
                          )}
                        </span>
                      ))}
                    </span>
                  )}
                  <span className="relative flex w-3.5 shrink-0 items-center justify-center self-stretch">
                    {idx > 0 && (
                      <span
                        aria-hidden="true"
                        className="absolute left-1/2 -top-2 bottom-1/2 w-px -translate-x-1/2 bg-bd-strong/55"
                      />
                    )}
                    {idx < orderedNodes.length - 1 && (
                      <span
                        aria-hidden="true"
                        className="absolute left-1/2 top-1/2 -bottom-2 w-px -translate-x-1/2 bg-bd-strong/55"
                      />
                    )}
                    <span
                      className={`relative z-[1] h-2 w-2 rounded-full ${
                        node.entryType === "user"
                          ? node.isOnActivePath
                            ? "bg-accent"
                            : "bg-tx-primary/80"
                          : node.entryType === "message" || node.entryType === "assistant"
                            ? node.isOnActivePath
                              ? "border-[1.5px] border-accent bg-elevated"
                              : "border-[1.5px] border-tx-muted bg-elevated"
                            : "h-1.5 w-1.5 bg-bd-strong"
                      }`}
                    />
                  </span>
                  <span className="rounded-[5px] bg-surface px-1.5 py-0.5 font-mono text-[11px] text-tx-muted shrink-0">
                    {node.entryType}
                  </span>
                  {node.label && (
                    <span className="inline-flex items-center gap-0.5 rounded bg-accent-subtle px-1.5 py-0.5 text-[11px] text-accent shrink-0">
                      <Bookmark className="w-2.5 h-2.5" />
                      {node.label}
                    </span>
                  )}
                  <span className="truncate flex-1 text-tx-primary">{node.previewText}</span>
                  <span className="font-mono text-[11px] text-tx-muted shrink-0">{node.id.slice(0, 8)}</span>
                </div>
              );
            })}
          </div>

          <aside className="flex h-44 md:h-auto md:w-80 shrink-0 flex-col border-t md:border-t-0 md:border-l border-bd-divider bg-surface/55 p-3.5 text-xs">
            <div className="mb-2 flex items-center justify-between gap-2 text-[11px] font-medium text-tx-secondary">
              <span>{t("tree.previewTitle")}</span>
              {selectedNode && (
                <span className="font-mono text-[11px] text-tx-muted">{selectedNode.id}</span>
              )}
            </div>
            {selectedNode ? (
              <div className="flex-1 min-h-0 overflow-y-auto space-y-2.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="rounded bg-elevated px-1.5 py-0.5 font-mono text-[11px] text-tx-secondary border border-bd-subtle">
                    {selectedNode.entryType}
                  </span>
                  {selectedNode.label && (
                    <span className="inline-flex items-center gap-0.5 rounded bg-accent-subtle px-1.5 py-0.5 text-[11px] text-accent">
                      <Bookmark className="w-2.5 h-2.5" />
                      {selectedNode.label}
                    </span>
                  )}
                  {selectedNode.timestamp && (
                    <span className="font-mono text-[11px] text-tx-muted">
                      {selectedNode.timestamp}
                    </span>
                  )}
                </div>
                <div className="whitespace-pre-wrap break-words rounded-xl border border-bd-subtle bg-canvas p-2.5 text-[12px] leading-relaxed text-tx-primary">
                  {selectedNode.previewText || "—"}
                </div>
              </div>
            ) : (
              <div className="flex flex-1 items-center justify-center text-center text-[11px] text-tx-muted">
                {t("tree.selectPreviewHint")}
              </div>
            )}
          </aside>
        </div>

        {/* Footer Actions */}
        {actionError && (
          <div role="alert" className="border-t border-bd-subtle bg-danger-bg px-4 py-2 text-xs text-danger">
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
              className="inline-flex items-center gap-1 rounded-lg border border-bd-strong bg-elevated px-3 py-1.5 transition-[background-color,color,transform] hover:bg-hover active:scale-[0.98] disabled:opacity-40 cursor-pointer"
            >
              <Bookmark className="w-3.5 h-3.5" />
              <span>{t("tree.btn.label")}</span>
            </button>
            <button
              type="button"
              disabled={!selectedNode || isRunning || worktree.busy}
              onClick={handleFork}
              className="inline-flex items-center gap-1 rounded-lg border border-bd-strong bg-elevated px-3 py-1.5 transition-[background-color,color,transform] hover:bg-hover active:scale-[0.98] disabled:opacity-40 cursor-pointer"
            >
              <GitFork className="w-3.5 h-3.5" />
              <span>{t("tree.btn.fork")}</span>
            </button>
            <button type="button" disabled={!selectedNode || isRunning || worktreeUnavailable || worktree.busy}
              onClick={() => void handleWorktreeFork()}
              className="inline-flex items-center gap-1 rounded-lg border border-bd-strong bg-elevated px-3 py-1.5 transition-[background-color,color,transform] hover:bg-hover active:scale-[0.98] focus-visible:ring-1 focus-visible:ring-accent disabled:opacity-40 cursor-pointer">
              <GitBranch aria-hidden="true" className="size-3.5" />
              <span>{t(worktree.busy ? "worktree.creating" : "worktree.fork")}</span>
            </button>
            <button
              type="button"
              disabled={!selectedNode || isRunning || hasUnsentMessages}
              onClick={handleJump}
              className="pragent-btn-primary inline-flex items-center gap-1 rounded-lg px-3 py-1.5 font-medium transition-[opacity,transform] active:scale-[0.98] disabled:opacity-40 cursor-pointer"
            >
              <ArrowRight className="w-3.5 h-3.5" />
              <span>{t("tree.btn.jump")}</span>
            </button>
          </div>
        </div>
      </div>
    </ModalBackdrop>
  );
};
