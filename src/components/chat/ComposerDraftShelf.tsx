import { useEffect, useId, useRef } from "react";
import { FileText } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { useDraftShelf } from "@/stores/useDraftShelf";

export function ComposerDraftShelf({ scope, open, setOpen, restore }: {
  scope: string; open: boolean; setOpen: (open: boolean) => void; restore: (id: string) => void;
}) {
  const drafts = useDraftShelf((s) => s.drafts);
  const { t } = useI18n();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useId();
  useEffect(() => {
    const refresh = () => useDraftShelf.getState().refresh(scope);
    refresh();
    window.addEventListener("storage", refresh);
    return () => window.removeEventListener("storage", refresh);
  }, [scope]);
  useEffect(() => {
    if (!open) return;
    if (!drafts.length) { setOpen(false); return; }
    root.current?.querySelector<HTMLButtonElement>("[role=dialog] button")?.focus();
    const outside = (e: PointerEvent) => { if (!root.current?.contains(e.target as Node)) { setOpen(false); trigger.current?.focus(); } };
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.isComposing) { setOpen(false); trigger.current?.focus(); }
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("pointerdown", outside); document.removeEventListener("keydown", escape); };
  }, [open, drafts.length, setOpen]);
  if (!drafts.length) return null;
  return <div ref={root} className="relative inline-flex shrink-0">
    <button type="button" ref={trigger} aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? list : undefined}
      onClick={() => setOpen(!open)} className="inline-flex h-7 items-center gap-1 rounded-[var(--ui-radius-pill)] border-[0.5px] border-accent/30 bg-accent-subtle/75 px-2 text-[11.5px] font-medium text-accent transition-colors hover:bg-accent-subtle hover:text-accent focus-visible:outline-2 focus-visible:outline-accent">
      <FileText className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      {t("composer.savedDrafts")}
    </button>
    {open && <div id={list} role="dialog" aria-label={t("composer.savedDrafts")} className="dsw-composer-menu pragent-animate-popover absolute bottom-full -left-16 z-40 mb-2 max-h-60 w-64 max-w-[75vw] overflow-y-auto text-xs">
      {drafts.map((draft) => <button key={draft.id} type="button" className="dsw-composer-menu-item flex-col !items-start gap-1 text-left" onClick={() => restore(draft.id)}>
        {draft.text.trim() && <span className="line-clamp-2 w-full whitespace-pre-wrap break-words">{draft.text}</span>}
        {draft.images.length > 0 && <span className="text-tx-muted">{t("composer.draftImages", { count: draft.images.length })}</span>}
      </button>)}
    </div>}
  </div>;
}
