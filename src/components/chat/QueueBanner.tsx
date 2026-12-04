import { useState } from "react";
import { CornerDownRight, FastForward, Pencil, X } from "lucide-react";
import { useSessionStore } from "@/stores/useSessionStore";
import { stripAttachedFilesXml } from "@/lib/agentHelpers";
import { useI18n } from "@/lib/i18n";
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
  const canSend = useSessionStore((s) => !s.isRunning && !s.current?.worktreeUnavailable);
  const sendRecovered = useSessionStore((s) => s.sendRecovered);
  const discardRecovered = useSessionStore((s) => s.discardRecovered);
  const restoreQueued = useSessionStore((s) => s.restoreQueued);
  const updateQueued = useSessionStore((s) => s.updateQueued);
  const { t } = useI18n();
  const [edit, setEdit] = useState<QueueEdit | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const editStillQueued = edit && ((edit.mode === "steer" ? steeringQueue : followUpQueue).some((item) => item.id === edit.id) || recovered.some((item) => item.id === edit.id));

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
      <div key={item.id} className="space-y-2">
        <div className="flex items-center gap-2 text-xs">
          <span className={`inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium ${isSteering ? "bg-accent-subtle text-accent" : "bg-hover text-tx-secondary"}`}>
            <Icon className="size-3" />
            {t(isSteering ? "queue.steer" : "queue.followUp")}
          </span>
          <span className="min-w-0 flex-1 truncate text-tx-primary" title={text}>{text}</span>
          {item.images.length > 0 && <span className="text-tx-secondary">{t("queue.images", { count: item.images.length })}</span>}
          {isRecovered && (
            <button type="button" disabled={!canSend || pending || edit !== null}
              onClick={() => void submit(() => sendRecovered(item.id))}
              className="shrink-0 rounded px-2 py-1 font-medium text-accent hover:bg-accent-subtle disabled:opacity-50">
              {t("queue.sendRecovered")}
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              setError(null);
              setEdit({ mode, id: item.id, text });
            }}
            disabled={pending || edit !== null}
            className="rounded p-1 text-tx-secondary hover:bg-hover hover:text-tx-primary disabled:opacity-50"
            aria-label={t("queue.edit")}
            title={t("queue.edit")}
          >
            <Pencil className="size-3.5" />
          </button>
          <button
            type="button"
            onClick={() => void submit(() => isRecovered ? discardRecovered(mode, item.id) : restoreQueued(mode, item.id))}
            disabled={pending || editing}
            className="rounded p-1 text-tx-secondary hover:bg-hover hover:text-tx-primary disabled:opacity-50"
            aria-label={t(isRecovered ? "queue.discardRecovered" : "queue.cancelRestore")}
            title={t(isRecovered ? "queue.discardRecovered" : "queue.cancelRestore")}
          >
            <X className="size-3.5" />
          </button>
        </div>
        {editing && edit && (
          <form className="space-y-1.5" onSubmit={(e) => {
            e.preventDefault();
            if (!editIsEmpty) void submit(() => updateQueued(mode, item.id, edit.text), true);
          }}>
            <textarea
              autoFocus
              rows={2}
              aria-label={t("queue.edit")}
              value={edit.text}
              readOnly={pending}
              onChange={(e) => setEdit({ ...edit, text: e.target.value })}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  setEdit(null);
                  setError(null);
                }
              }}
              className="w-full rounded-md border border-bd-subtle bg-canvas px-2 py-1.5 text-xs text-tx-primary focus-visible:border-bd-focus focus-visible:outline-none"
            />
            <div className="flex justify-end gap-2 text-xs">
              <button type="button" disabled={pending} onClick={() => { setEdit(null); setError(null); }} className="rounded px-2 py-1 text-tx-secondary hover:bg-hover disabled:opacity-50">{t("common.cancel")}</button>
              <button type="submit" disabled={pending || editIsEmpty} className="rounded bg-brand px-2 py-1 text-brand-fg disabled:opacity-50">{t("queue.save")}</button>
            </div>
          </form>
        )}
      </div>
    );
  }

  return (
    <div className="mb-2 max-h-56 space-y-1.5 overflow-y-auto overscroll-contain rounded-lg border border-bd-subtle bg-surface px-3 py-2">
      {steeringQueue.map((item) => renderItem(item, "steer"))}
      {followUpQueue.map((item) => renderItem(item, "followUp"))}
      {recovered.length > 0 && (
        <section aria-label={t("queue.recovered")} className="space-y-1.5">
          <p className="text-xs font-medium text-tx-primary">{t("queue.recovered")}</p>
          <p className="text-xs text-tx-secondary">{t("queue.recoveredHelp")}</p>
          {recovered.map((item) => renderItem(item, item.mode, true))}
        </section>
      )}
      {(error || (edit && !editStillQueued && !pending)) && (
        <div className="flex items-center gap-2 text-xs">
          <p role="alert" className="flex-1 text-danger">{error ?? t("queue.unavailable")}</p>
          <button type="button" onClick={() => { setError(null); if (!editStillQueued) setEdit(null); }} className="rounded px-2 py-1 text-tx-secondary hover:bg-hover">{t("chat.dismiss")}</button>
        </div>
      )}
    </div>
  );
}
