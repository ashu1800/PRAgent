import { useEffect, useState } from "react";
import { ArrowUp, ChevronDown, ChevronUp, CornerDownRight, FastForward, Pencil, X } from "lucide-react";
import { useSessionStore } from "@/stores/useSessionStore";
import { stripAttachedFilesXml } from "@/lib/agentHelpers";
import { useI18n } from "@/lib/i18n";
import { toImageDataUrl } from "@/lib/imageData";
import type { QueuedInput } from "@/types/ipc";

type QueueType = "steer" | "followUp";
type QueueEdit = { mode: QueueType; id: string; text: string };
const EMPTY_QUEUE: QueuedInput[] = [];

export function QueueBanner() {
  const sessionId = useSessionStore((s) => s.current?.sessionId);
  return sessionId ? <SessionQueue key={sessionId} /> : null;
}

function SessionQueue() {
  const steeringQueue = useSessionStore((s) => s.steeringQueue);
  const followUpQueue = useSessionStore((s) => s.followUpQueue);
  const recovered = useSessionStore((s) => s.current?.recoveredInputs ?? EMPTY_QUEUE);
  const isRunning = useSessionStore((s) => s.isRunning);
  const workspaceAvailable = useSessionStore((s) => !s.current?.worktreeUnavailable);
  const sendRecovered = useSessionStore((s) => s.sendRecovered);
  const discardRecovered = useSessionStore((s) => s.discardRecovered);
  const restoreQueued = useSessionStore((s) => s.restoreQueued);
  const updateQueued = useSessionStore((s) => s.updateQueued);
  const { t } = useI18n();
  const [edit, setEdit] = useState<QueueEdit | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const editStillQueued = edit && ((edit.mode === "steer" ? steeringQueue : followUpQueue).some((item) => item.id === edit.id) || recovered.some((item) => item.id === edit.id));

  const queuedCount = steeringQueue.length + followUpQueue.length;
  const queuedEntries = [
    ...steeringQueue.map((item) => ({ item, mode: "steer" as const })),
    ...followUpQueue.map((item) => ({ item, mode: "followUp" as const })),
  ];
  const canCollapse = queuedCount > 1;
  const editingQueued = edit !== null && queuedEntries.some(({ item }) => item.id === edit.id);
  const showAll = !canCollapse || expanded || editingQueued;
  const visibleEntries = showAll ? queuedEntries : queuedEntries.slice(0, 1);

  // 队列清空或只剩一条时恢复默认收起，下一次积压仍会自动折叠。
  useEffect(() => {
    if (queuedCount <= 1) setExpanded(false);
  }, [queuedCount]);

  if (!steeringQueue.length && !followUpQueue.length && !recovered.length && !edit && !error) return null;

  async function submit(action: () => Promise<boolean>, closeEdit = false) {
    if (pending) return;
    setPending(true);
    setError(null);
    try {
      if (await action()) {
        if (closeEdit) setEdit(null);
      } else {
        setError(t("queue.unavailable"));
      }
    } catch {
      setError(t("queue.actionFailed"));
    } finally {
      setPending(false);
    }
  }

  function renderItem(item: QueuedInput, mode: QueueType, isRecovered = false) {
    const isSteering = mode === "steer";
    const Icon = isSteering ? FastForward : CornerDownRight;
    const text = stripAttachedFilesXml(item.text);
    const editing = edit?.id === item.id;
    const editIsEmpty = !edit?.text.trim() && !item.images.length && text === item.text.trim();
    return (
      <div
        key={item.id}
        data-mode={mode}
        className="queue-item"
      >
        <div className="queue-item-row">
          <span className="queue-item-icon" aria-hidden="true">
            <Icon className="size-3.5" strokeWidth={2.2} />
          </span>
          <span className="queue-mode-label">
            {t(isSteering ? "queue.steer" : "queue.followUp")}
          </span>
          <span className="queue-item-text" title={text}>{text}</span>
          {item.images.length > 0 && (
            <span className="inline-flex items-center gap-1 shrink-0">
              {item.images.slice(0, 3).map((im, idx) => (
                <img
                  key={idx}
                  src={toImageDataUrl(im)}
                  alt=""
                  aria-hidden="true"
                  className="h-4 w-4 rounded object-cover border border-bd-subtle"
                />
              ))}
              <span className="queue-image-chip">{t("queue.images", { count: item.images.length })}</span>
            </span>
          )}
          {isRecovered && (
            <button
              type="button"
              disabled={isRunning || !workspaceAvailable || pending || edit !== null}
              onClick={() => void submit(() => sendRecovered(item.id))}
              className="queue-send-recovered"
            >
              {t("queue.sendRecovered")}
            </button>
          )}
          {!isRecovered && (
            <button
              type="button"
              disabled={!isRunning || !workspaceAvailable || pending || edit !== null}
              onClick={() => void submit(() => sendRecovered(item.id, true))}
              data-action="send"
              className="queue-action enabled:cursor-pointer focus-visible:outline-1 focus-visible:outline-accent"
              aria-label={t("queue.interruptAndSend")}
              title={t("queue.interruptAndSend")}
            >
              <ArrowUp className="size-3.5" aria-hidden="true" />
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              setError(null);
              setEdit({ mode, id: item.id, text });
            }}
            disabled={pending || edit !== null}
            className="queue-action"
            aria-label={t("queue.edit")}
            title={t("queue.edit")}
          >
            <Pencil className="size-3.5" />
          </button>
          <button
            type="button"
            onClick={() => void submit(() => isRecovered ? discardRecovered(mode, item.id) : restoreQueued(mode, item.id))}
            disabled={pending || editing}
            data-action={isRecovered ? "danger" : "accent"}
            className="queue-action"
            aria-label={t(isRecovered ? "queue.discardRecovered" : "queue.cancelRestore")}
            title={t(isRecovered ? "queue.discardRecovered" : "queue.cancelRestore")}
          >
            <X className="size-3.5" />
          </button>
        </div>
        {editing && edit && (
          <form
            className="queue-edit-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (!editIsEmpty) void submit(() => updateQueued(mode, item.id, edit.text), true);
            }}
          >
            <textarea
              autoFocus
              rows={2}
              aria-label={t("queue.edit")}
              value={edit.text}
              readOnly={pending}
              onChange={(e) => setEdit({ ...edit, text: e.target.value })}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                  e.preventDefault();
                  if (!editIsEmpty) void submit(() => updateQueued(mode, item.id, edit.text), true);
                  return;
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  setEdit(null);
                  setError(null);
                }
              }}
              className="w-full resize-none rounded-lg border border-bd-subtle bg-canvas px-2.5 py-2 text-xs text-tx-primary focus-visible:border-accent-border focus-visible:outline-none"
            />
            <div className="flex justify-end gap-1.5 text-xs">
              <button
                type="button"
                disabled={pending}
                onClick={() => { setEdit(null); setError(null); }}
                className="rounded-md px-2.5 py-1 text-tx-secondary hover:bg-hover disabled:opacity-50"
              >
                {t("common.cancel")}
              </button>
              <button
                type="submit"
                disabled={pending || editIsEmpty}
                className="rounded-md bg-brand px-2.5 py-1 font-medium text-brand-fg disabled:opacity-50"
              >
                {t("queue.save")}
              </button>
            </div>
          </form>
        )}
      </div>
    );
  }

  return (
    <div className="queue-dock mb-2 max-h-56 overflow-y-auto overscroll-contain" data-testid="queue-dock">
      {queuedCount > 0 && (
        <div className="queue-dock-head">
          <span className="queue-dock-pulse" aria-hidden="true" />
          <span>{t("queue.pending")}</span>
          <span className="queue-dock-count">{queuedCount}</span>
          {canCollapse && (
            <button
              type="button"
              className="queue-dock-toggle"
              data-testid="queue-preview-toggle"
              aria-expanded={showAll}
              aria-label={t(showAll ? "queue.collapsePreview" : "queue.expandPreview")}
              title={t(showAll ? "queue.collapsePreview" : "queue.expandPreview")}
              disabled={editingQueued}
              onClick={() => setExpanded((value) => !value)}
            >
              {showAll ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}
            </button>
          )}
        </div>
      )}
      <div className="queue-dock-body">
        {visibleEntries.map(({ item, mode }) => renderItem(item, mode))}
        {recovered.length > 0 && (
          <section aria-label={t("queue.recovered")} className="queue-recovered">
            <p className="queue-section-title">{t("queue.recovered")}</p>
            <p className="queue-section-help">{t("queue.recoveredHelp")}</p>
            <div className="space-y-1.5">
              {recovered.map((item) => renderItem(item, item.mode, true))}
            </div>
          </section>
        )}
        {(error || (edit && !editStillQueued && !pending)) && (
          <div className="queue-error">
            <p role="alert">{error ?? t("queue.unavailable")}</p>
            <button
              type="button"
              onClick={() => { setError(null); if (!editStillQueued) setEdit(null); }}
            >
              {t("chat.dismiss")}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
