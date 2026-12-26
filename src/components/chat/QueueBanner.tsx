import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { ArrowUp, ChevronDown, ChevronUp, CornerDownRight, FastForward, Loader2, Pencil, X } from "lucide-react";
import { Collapse } from "@/components/ui/Collapse";
import { createPortal } from "react-dom";
import { useSessionStore } from "@/stores/useSessionStore";
import { appendComposerReference } from "@/lib/composerDraft";
import { stripAttachedFilesXml } from "@/lib/agentHelpers";
import { useI18n } from "@/lib/i18n";
import { toImageDataUrl } from "@/lib/imageData";
import { isMotionReduced } from "@/lib/motion";
import { useReducedEffects } from "@/lib/useMotionEnabled";
import type { QueuedInput } from "@/types/ipc";

type QueueEdit = { id: string; original: string; text: string; saving?: boolean };
type QueueBannerProps = { host?: HTMLElement | null };
type QueuePage = {
  id: string;
  from?: string;
  direction?: "next" | "previous";
  entering?: CSSProperties;
  leaving?: CSSProperties;
};
const EMPTY_QUEUE: QueuedInput[] = [];

function pageStart(element: HTMLElement, phase: "enter" | "leave"): CSSProperties {
  const { transform, opacity } = getComputedStyle(element);
  return {
    [`--queue-${phase}-transform`]: transform,
    [`--queue-${phase}-opacity`]: opacity,
  } as CSSProperties;
}

export function QueueBanner({ host }: QueueBannerProps) {
  const sessionId = useSessionStore((s) => s.current?.sessionId);
  return sessionId ? <SessionQueue key={sessionId} sessionId={sessionId} host={host} /> : null;
}

function SessionQueue({ host, sessionId }: QueueBannerProps & { sessionId: string }) {
  const followUpQueue = useSessionStore((s) => s.followUpQueue);
  const recovered = useSessionStore((s) => s.current?.recoveredInputs ?? EMPTY_QUEUE);
  const isRunning = useSessionStore((s) => s.isRunning);
  const workspaceAvailable = useSessionStore((s) => !s.current?.worktreeUnavailable);
  const sendRecovered = useSessionStore((s) => s.sendRecovered);
  const restoreQueued = useSessionStore((s) => s.restoreQueued);
  const updateQueued = useSessionStore((s) => s.updateQueued);
  const { t } = useI18n();
  const edit = useSessionStore((s) => s.queueEdits[sessionId] ?? null);
  function setEdit(next: QueueEdit | null, expected?: QueueEdit) {
    useSessionStore.setState((s) => {
      if (expected && s.queueEdits[sessionId] !== expected) return s;
      const queueEdits = { ...s.queueEdits };
      if (next) queueEdits[sessionId] = next;
      else delete queueEdits[sessionId];
      return { queueEdits };
    });
  }
  const [busy, setPending] = useState(false);
  const pending = busy || !!edit?.saving;
  const [error, setError] = useState<string | null>(null);
  const [page, setPage] = useState<QueuePage | null>(() => edit ? { id: edit.id } : null);
  const rowRef = useRef<HTMLDivElement>(null);
  const editTrigger = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    if (edit || pending || !editTrigger.current) return;
    // 编辑区消失后归还焦点。等待保存时用户已切换目标则不再抢回。
    if (document.activeElement === document.body) editTrigger.current.focus({ preventScroll: true });
    editTrigger.current = null;
  }, [edit, pending]);
  const reduced = useReducedEffects();
  const count = followUpQueue.length;
  const index = Math.max(0, followUpQueue.findIndex((item) => item.id === page?.id));
  const current = followUpQueue[index];
  const previous = page?.from && current?.id === page.id
    ? followUpQueue.find((item) => item.id === page.from)
    : undefined;
  const editStillQueued = edit && (current?.id === edit.id || recovered.some((item) => item.id === edit.id));
  const lostEdit = edit && !editStillQueued && !pending ? edit : null;
  const locked = pending || edit !== null;

  // 只改变正在预览的 ID。队首被消费时，仍显示用户选中的那一条。
  const turnPage = useCallback((step: number) => {
    const target = followUpQueue[index + step];
    if (locked || !target || !current) return;
    const direction = step > 0 ? "next" : "previous";
    if (isMotionReduced()) {
      setPage({ id: target.id });
      return;
    }
    const next: QueuePage = { id: target.id, from: current.id, direction };
    // 首次切页直接用 CSS 起点。只有当前动画还未结束才读取两个页面的实时位置。
    if (rowRef.current?.querySelector(".queue-leaving")) {
      rowRef.current.querySelectorAll<HTMLElement>("[data-queue-page]").forEach((element) => {
        if (element.dataset.queuePage === current.id) next.leaving = pageStart(element, "leave");
        if (element.dataset.queuePage === target.id) next.entering = pageStart(element, "enter");
      });
    }
    setPage(next);
  }, [current, followUpQueue, index, locked]);

  // 动画中途切到减弱动效时，取消事件不会完成，主动清掉离场页。
  useEffect(() => {
    if (reduced && page?.from) setPage({ id: page.id });
  }, [reduced, page]);

  useEffect(() => {
    const row = rowRef.current;
    if (!row || count < 2 || locked) return;
    let total = 0;
    let last = 0;
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.shiftKey || !event.deltaY || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
      // 原生非被动监听阻止外层对话跟着滚动，也避免向上翻页解除贴底。
      event.preventDefault();
      event.stopPropagation();
      if (event.timeStamp - last > 150 || total * event.deltaY < 0) total = 0;
      last = event.timeStamp;
      total += event.deltaY;
      if (event.deltaMode === WheelEvent.DOM_DELTA_PIXEL && Math.abs(total) < 32) return;
      turnPage(Math.sign(total));
      total = 0;
    };
    row.addEventListener("wheel", wheel, { passive: false });
    return () => row.removeEventListener("wheel", wheel);
  }, [count, host, locked, turnPage]);

  if (!current && !recovered.length && !edit && !error) return null;

  async function submit(action: () => Promise<boolean>, closeEdit = false) {
    if (pending) return;
    const saving = closeEdit && edit ? { ...edit, saving: true } : null;
    if (saving) setEdit(saving);
    setPending(true);
    setError(null);
    try {
      if (await action()) {
        if (saving) setEdit(null, saving);
      } else {
        setError(t("queue.unavailable"));
      }
    } catch {
      setError(t("queue.actionFailed"));
    } finally {
      if (saving) setEdit(edit, saving);
      setPending(false);
    }
  }

  function renderPage(item: QueuedInput, text: string, leaving = false, style?: CSSProperties) {
    return (
      <div
        key={item.id}
        data-queue-page={item.id}
        className={leaving ? "queue-page queue-leaving" : "queue-page"}
        aria-hidden={leaving || undefined}
        style={style}
      >
        <span className="queue-item-text" title={text}>{text}</span>
        {item.images.length > 0 && (
          <span className="queue-item-images inline-flex items-center gap-1 shrink-0">
            {item.images.slice(0, 3).map((image, index) => (
              <img
                key={index}
                src={toImageDataUrl(image)}
                alt=""
                className="h-4 w-4 rounded object-cover border border-bd-subtle"
              />
            ))}
            <span className="queue-image-chip">{t("queue.images", { count: item.images.length })}</span>
          </span>
        )}
      </div>
    );
  }

  function renderItem(item: QueuedInput, isRecovered = false) {
    const { mode } = item;
    const isSteering = mode === "steer";
    const Icon = isSteering ? FastForward : CornerDownRight;
    const text = stripAttachedFilesXml(item.text);
    const editing = edit?.id === item.id;
    const editIsEmpty = !edit?.text.trim() && !item.images.length && text === item.text.trim();
    const pageable = !isRecovered && count > 1;
    const outgoing = !isRecovered && previous;
    return (
      <div key={isRecovered ? item.id : "live"} data-mode={mode} className="queue-item">
        <div
          className="queue-item-row"
          ref={isRecovered ? undefined : rowRef}
          role="group"
          aria-label={t(isRecovered ? "queue.recovered" : "queue.pending")}
          onKeyDown={(event) => {
            if (!pageable || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
            event.preventDefault();
            event.stopPropagation();
            turnPage(event.key === "ArrowUp" ? -1 : 1);
          }}
        >
          <Icon aria-hidden="true" className="size-3.5 shrink-0 text-accent-ink" strokeWidth={1.8} />
          <span className="queue-mode-label">{t(isSteering ? "queue.steer" : "queue.followUp")}</span>
          {pageable && (
            <div className="queue-pager" title={t("queue.wheel")}>
              <button
                type="button"
                className="queue-action"
                aria-label={t("queue.previous")}
                disabled={locked}
                aria-disabled={index === 0 || undefined}
                onClick={() => turnPage(-1)}
              >
                <ChevronUp className="size-3.5" />
              </button>
              <span className="queue-dock-count">{index + 1} / {count}</span>
              <button
                type="button"
                className="queue-action"
                aria-label={t("queue.next")}
                disabled={locked}
                aria-disabled={index === count - 1 || undefined}
                onClick={() => turnPage(1)}
              >
                <ChevronDown className="size-3.5" />
              </button>
            </div>
          )}
          <div
            className="queue-calendar"
            data-flip={outgoing ? page?.direction : undefined}
            aria-live={pageable ? "polite" : undefined}
            onAnimationEnd={(event) => {
              if (
                outgoing &&
                event.animationName === "queue-page-in" &&
                !(event.target as Element).classList.contains("queue-leaving")
              ) {
                setPage({ id: item.id });
              }
            }}
          >
            {outgoing && renderPage(
              outgoing,
              stripAttachedFilesXml(outgoing.text),
              true,
              page?.leaving,
            )}
            {renderPage(
              item,
              text,
              false,
              outgoing ? page?.entering : undefined,
            )}
          </div>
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
              className="queue-action"
              aria-label={t("queue.interruptAndSend")}
              title={t("queue.interruptAndSend")}
            >
              <ArrowUp className="size-3.5" aria-hidden="true" />
            </button>
          )}
          <button
            type="button"
            onClick={(event) => {
              editTrigger.current = event.currentTarget;
              setError(null);
              setEdit({ id: item.id, original: text, text });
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
            onClick={() => void submit(() => restoreQueued(mode, item.id))}
            disabled={pending || editing}
            data-action="accent"
            className="queue-action"
            aria-label={t("queue.cancelRestore")}
            title={t("queue.cancelRestore")}
          >
            <X className="size-3.5" />
          </button>
        </div>
        <Collapse open={editing && Boolean(edit)}>
          <form
            className="queue-edit-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (!editIsEmpty && edit) void submit(() => updateQueued(mode, item.id, edit.text), true);
            }}
          >
            <textarea
              autoFocus={editing}
              rows={2}
              aria-label={t("queue.edit")}
              value={edit?.text ?? ""}
              readOnly={pending}
              onChange={(e) => edit && setEdit({ ...edit, text: e.target.value })}
              onKeyDown={(e) => {
                if (pending || e.nativeEvent.isComposing || e.keyCode === 229) return;
                if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                  e.preventDefault();
                  if (!editIsEmpty && edit) void submit(() => updateQueued(mode, item.id, edit.text), true);
                  return;
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  setEdit(null);
                  setError(null);
                }
              }}
              className="w-full resize-none rounded-lg border border-bd-subtle bg-canvas px-2.5 py-1.5 text-xs text-tx-primary"
            />
            <div className="flex flex-wrap items-center justify-end gap-1.5 text-xs">
              <span className="mr-auto text-tx-secondary">{t("queue.editHint")}</span>
              <button
                type="button"
                disabled={pending}
                onClick={() => { setEdit(null); setError(null); }}
                className="rounded-md px-2.5 py-1 text-tx-secondary transition-colors hover:bg-hover disabled:opacity-50"
              >
                {t("common.cancel")}
              </button>
              <button
                type="submit"
                aria-busy={pending || undefined}
                disabled={pending || editIsEmpty}
                className="inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium text-elevated transition-opacity disabled:opacity-50"
              >
                {pending && <Loader2 className="size-3 animate-spin" aria-hidden="true" />}
                {t("queue.save")}
              </button>
            </div>
          </form>
        </Collapse>
      </div>
    );
  }

  const dock = (
    <div className="queue-dock overscroll-contain" data-testid="queue-dock">
      {current && renderItem(current)}
      {recovered.length > 0 && (
        <section aria-label={t("queue.recovered")} className="queue-recovered">
          <p className="queue-section-title">{t("queue.recovered")}</p>
          <p className="queue-section-help">{t("queue.recoveredHelp")}</p>
          <div className="space-y-1.5">
            {recovered.map((item) => renderItem(item, true))}
          </div>
        </section>
      )}
      <Collapse open={Boolean(error || lostEdit)}>
        <div className="queue-error">
          <p role="alert">{error ?? t("queue.unavailable")}</p>
          {lostEdit && lostEdit.text.trim() && lostEdit.text !== lostEdit.original && (
            <button
              type="button"
              onClick={() => {
                appendComposerReference(lostEdit.text);
                setEdit(null);
                setError(null);
              }}
            >
              {t("queue.keepEdit")}
            </button>
          )}
          <button
            type="button"
            onClick={() => { setError(null); if (!editStillQueued) setEdit(null); }}
          >
            {t("chat.dismiss")}
          </button>
        </div>
      </Collapse>
    </div>
  );
  // 提问卡暂时盖住输入框时只挪动显示位置，保留页码、编辑内容和提交状态。
  return host ? createPortal(dock, host) : dock;
}
