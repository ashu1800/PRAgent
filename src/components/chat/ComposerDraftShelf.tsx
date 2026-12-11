import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import { CornerDownLeft, FileText, Images, X } from "lucide-react";
import { computeAnchoredMenuStyle, type AnchoredMenuStyle } from "@/lib/floatingMenu";
import { useI18n } from "@/lib/i18n";
import { toImageDataUrl } from "@/lib/imageData";
import { useDraftShelf } from "@/stores/useDraftShelf";

const PANEL_WIDTH = 384;
const PANEL_MAX_HEIGHT = 352;
const PANEL_MIN_HEIGHT = 144;
const PREVIEW_LIMIT = 360;

interface DraftShelfProps {
  scope: string;
  open: boolean;
  hasInput: boolean;
  composer: RefObject<HTMLDivElement | null>;
  setOpen: (open: boolean) => void;
  restore: (id: string) => string | undefined;
}

export function ComposerDraftShelf({ scope, open, hasInput, composer, setOpen, restore }: DraftShelfProps) {
  const drafts = useDraftShelf((s) => s.scope === scope ? s.drafts : undefined);
  const { t } = useI18n();
  const trigger = useRef<HTMLButtonElement>(null);
  const panelId = useId();

  useEffect(() => {
    const refresh = () => useDraftShelf.getState().refresh(scope);
    refresh();
    window.addEventListener("storage", refresh);
    return () => window.removeEventListener("storage", refresh);
  }, [scope]);

  useEffect(() => {
    if (open && !drafts?.length) setOpen(false);
  }, [open, drafts?.length, setOpen]);

  if (!drafts?.length) return null;
  return (
    <>
      <button
        ref={trigger}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => setOpen(!open)}
        className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-[var(--ui-radius-pill)] border-[0.5px] border-bd-subtle bg-surface/80 px-2 text-[12px] font-medium text-tx-secondary transition-colors hover:bg-hover hover:text-tx-primary aria-expanded:border-accent-border aria-expanded:bg-accent-subtle aria-expanded:text-accent-ink focus-visible:outline-2 focus-visible:outline-accent"
      >
        <FileText className="h-3.5 w-3.5 shrink-0" strokeWidth={1.6} aria-hidden="true" />
        {t("composer.savedDrafts")}
      </button>
      {open && (
        <DraftShelfPanel
          id={panelId}
          anchor={trigger}
          composer={composer}
          drafts={drafts}
          hasInput={hasInput}
          setOpen={setOpen}
          restore={restore}
        />
      )}
    </>
  );
}

function DraftShelfPanel({ id, anchor, composer, drafts, hasInput, setOpen, restore }: {
  id: string;
  anchor: RefObject<HTMLButtonElement | null>;
  composer: DraftShelfProps["composer"];
  drafts: ReturnType<typeof useDraftShelf.getState>["drafts"];
  hasInput: boolean;
  setOpen: DraftShelfProps["setOpen"];
  restore: DraftShelfProps["restore"];
}) {
  const { t } = useI18n();
  const panel = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const [position, setPosition] = useState<AnchoredMenuStyle | null>(null);
  const [error, setError] = useState<string>();
  const positioned = position !== null;

  useLayoutEffect(() => {
    const button = anchor.current;
    const editor = composer.current;
    if (!button || !editor) return;
    const syncPosition = () => {
      const triggerRect = button.getBoundingClientRect();
      // Align with the trigger but leave the input area available for editing.
      const top = Math.min(triggerRect.top, editor.getBoundingClientRect().top);
      const anchorRect = new DOMRect(triggerRect.left, top, triggerRect.width, triggerRect.bottom - top);
      const options = {
        menuWidth: Math.min(PANEL_WIDTH, window.innerWidth - 16),
        estimatedHeight: PANEL_MAX_HEIGHT,
        align: "left",
        preferAbove: true,
        gap: 8,
      } as const;
      const preferred = computeAnchoredMenuStyle(anchorRect, options);
      // If the editor nearly fills the window, keep the list usable above the trigger.
      const next = preferred.maxHeight < PANEL_MIN_HEIGHT
        ? computeAnchoredMenuStyle(triggerRect, options)
        : preferred;
      setPosition((prev) =>
        prev?.top === next.top && prev?.bottom === next.bottom &&
        prev?.left === next.left && prev.maxHeight === next.maxHeight ? prev : next
      );
    };
    const onScroll = (event: Event) => {
      if (!panel.current?.contains(event.target as Node)) syncPosition();
    };
    // The anchor can move when the editor grows or a side panel is resized.
    const observer = new ResizeObserver(syncPosition);
    observer.observe(editor);
    observer.observe(button);
    syncPosition();
    window.addEventListener("resize", syncPosition);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", syncPosition);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [anchor, composer]);

  useLayoutEffect(() => {
    if (positioned) list.current?.querySelector("button")?.focus({ preventScroll: true });
  }, [positioned]);

  useEffect(() => {
    const dismissOutside = (event: Event) => {
      const target = event.target as Node;
      if (!anchor.current?.contains(target) && !panel.current?.contains(target)) setOpen(false);
    };
    document.addEventListener("pointerdown", dismissOutside, true);
    document.addEventListener("focusin", dismissOutside);
    return () => {
      document.removeEventListener("pointerdown", dismissOutside, true);
      document.removeEventListener("focusin", dismissOutside);
    };
  }, [anchor, setOpen]);

  const dismiss = () => {
    setOpen(false);
    anchor.current?.focus({ preventScroll: true });
  };

  const navigate = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      dismiss();
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const rows = Array.from(list.current?.querySelectorAll("button") ?? []);
    const current = rows.indexOf(document.activeElement as HTMLButtonElement);
    if (current === -1) return;
    event.preventDefault();
    const next = event.key === "Home" ? 0
      : event.key === "End" ? rows.length - 1
      : Math.max(0, Math.min(rows.length - 1, current + (event.key === "ArrowDown" ? 1 : -1)));
    rows[next]?.focus({ preventScroll: true });
    rows[next]?.scrollIntoView({ block: "nearest" });
  };

  if (!position) return null;
  const titleId = `${id}-title`;
  const hintId = `${id}-hint`;
  return createPortal(
    <div
      ref={panel}
      id={id}
      role="dialog"
      aria-labelledby={titleId}
      aria-describedby={hintId}
      onKeyDown={navigate}
      style={{ ...position, width: PANEL_WIDTH, maxHeight: Math.min(PANEL_MAX_HEIGHT, position.maxHeight) }}
      className="pragent-animate-popover fixed z-50 flex max-w-[calc(100vw-16px)] flex-col overflow-hidden rounded-[var(--ui-radius-popover)] border border-bd-strong bg-elevated text-tx-primary dsw-shadow-popover"
    >
      <header className="flex shrink-0 items-center justify-between gap-2 border-b border-bd-divider px-4 py-2">
        <div className="flex items-baseline gap-2">
          <h2 id={titleId} className="text-sm font-semibold">{t("composer.savedDrafts")}</h2>
          <span className="text-xs text-tx-secondary tabular-nums">{drafts.length}</span>
        </div>
        <button
          type="button"
          aria-label={t("composer.closeDrafts")}
          onClick={dismiss}
          className="grid size-8 shrink-0 cursor-pointer place-items-center rounded-lg text-tx-secondary transition-colors hover:bg-hover hover:text-tx-primary focus-visible:outline-2 focus-visible:outline-accent"
        >
          <X className="size-4" strokeWidth={1.6} aria-hidden="true" />
        </button>
      </header>
      <ul ref={list} role="list" className="min-h-0 divide-y divide-bd-divider overflow-y-auto overscroll-contain px-2 py-1">
        {drafts.map((draft) => {
          const [image] = draft.images;
          const text = draft.text.trim();
          const preview = text.length > PREVIEW_LIMIT ? `${text.slice(0, PREVIEW_LIMIT)}…` : text;
          return (
            <li key={draft.id} className="py-1">
              <button
                type="button"
                onClick={() => setError(restore(draft.id))}
                className="group/draft flex min-h-11 w-full cursor-pointer items-center gap-3 rounded-lg px-2 py-2 text-start transition-colors hover:bg-hover focus-visible:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
              >
                {image && (
                  <span aria-hidden="true" className="relative grid size-10 shrink-0 place-items-center overflow-hidden rounded-md border border-bd-subtle bg-surface text-tx-secondary">
                    <Images className="size-4" strokeWidth={1.6} />
                    <img src={toImageDataUrl(image)} alt="" loading="lazy" decoding="async" className="absolute inset-0 size-full object-cover" onError={(event) => { event.currentTarget.hidden = true; }} />
                  </span>
                )}
                <span className="flex min-w-0 flex-1 flex-col gap-1">
                  {preview && <span className="line-clamp-3 text-sm leading-5 whitespace-pre-wrap [overflow-wrap:anywhere]">{preview}</span>}
                  {!preview && image?.name && <span className="truncate text-sm" title={image.name}>{image.name}</span>}
                  {image && <span className="text-xs text-tx-secondary tabular-nums">{t("composer.draftImages", { count: draft.images.length })}</span>}
                </span>
                <span className="flex shrink-0 items-center gap-1 text-xs font-medium text-tx-secondary group-hover/draft:text-accent-ink group-focus-visible/draft:text-accent-ink">
                  {t("composer.restoreDraft")}
                  <CornerDownLeft className="size-3.5" strokeWidth={1.6} aria-hidden="true" />
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      <footer className="shrink-0 border-t border-bd-divider px-4 py-2 text-xs leading-relaxed text-tx-secondary">
        <p id={hintId}>{t(hasInput ? "composer.draftSwapHint" : "composer.draftRestoreHint")}</p>
        {error && <p role="alert" className="mt-1 text-danger">{error}</p>}
      </footer>
    </div>,
    document.body,
  );
}
