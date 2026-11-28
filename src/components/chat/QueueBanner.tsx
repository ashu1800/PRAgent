import React, { useState } from "react";
import { CornerDownRight, FastForward, X } from "lucide-react";
import { useSessionStore } from "@/stores/useSessionStore";
import { Tooltip } from "@/components/ui/Tooltip";
import { useI18n } from "@/lib/i18n";

export const QueueBanner: React.FC = () => {
  const steeringQueue = useSessionStore((s) => s.steeringQueue);
  const followUpQueue = useSessionStore((s) => s.followUpQueue);
  const removeQueued = useSessionStore((s) => s.removeQueued);
  const setComposerDraft = useSessionStore((s) => s.setComposerDraft);
  const { t } = useI18n();
  const [pending, setPending] = useState(false);

  if (steeringQueue.length === 0 && followUpQueue.length === 0) {
    return null;
  }

  const handleRemove = async (mode: "steer" | "followUp", id: string) => {
    if (pending) return;
    setPending(true);
    try {
      const removed = await removeQueued(mode, id);
      if (removed?.text) {
        // Restore into the composer without clobbering what is being typed.
        const draft = useSessionStore.getState().composerDraft;
        setComposerDraft(draft.trim() ? `${draft}\n${removed.text}` : removed.text);
      }
    } catch (err) {
      console.error("Failed to remove queued message:", err);
    } finally {
      setPending(false);
    }
  };

  return (
    <div className="mb-2 rounded-lg border border-bd-subtle bg-surface px-3 py-2 space-y-1.5">
      {steeringQueue.map((item) => (
        <div key={item.id} className="flex items-center gap-2 text-xs">
          <span className="inline-flex items-center gap-1 rounded bg-accent-subtle px-1.5 py-0.5 text-[10px] font-medium text-accent shrink-0">
            <FastForward className="w-3 h-3" />
            {t("queue.steer")}
          </span>
          <span className="truncate flex-1 text-tx-primary">{item.text}</span>
          <Tooltip content={t("queue.cancelRestore")}>
            <button
              type="button"
              onClick={() => handleRemove("steer", item.id)}
              className="p-0.5 rounded text-tx-muted hover:text-tx-primary hover:bg-hover"
              aria-label={t("queue.cancelRestore")}
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </Tooltip>
        </div>
      ))}
      {followUpQueue.map((item) => (
        <div key={item.id} className="flex items-center gap-2 text-xs">
          <span className="inline-flex items-center gap-1 rounded bg-hover px-1.5 py-0.5 text-[10px] font-medium text-tx-secondary shrink-0">
            <CornerDownRight className="w-3 h-3" />
            {t("queue.followUp")}
          </span>
          <span className="truncate flex-1 text-tx-primary">{item.text}</span>
          <Tooltip content={t("queue.cancelRestore")}>
            <button
              type="button"
              onClick={() => handleRemove("followUp", item.id)}
              className="p-0.5 rounded text-tx-muted hover:text-tx-primary hover:bg-hover"
              aria-label={t("queue.cancelRestore")}
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </Tooltip>
        </div>
      ))}
    </div>
  );
};
