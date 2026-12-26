import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent, type RefObject, type KeyboardEventHandler, type ClipboardEventHandler } from "react";
import {
  getComposerOffsets,
  getComposerRange,
  readComposerEditor,
  replaceComposerEditor,
} from "@/lib/composerEditor";
import { useSessionStore } from "@/stores/useSessionStore";
import { useAppStore } from "@/stores/useAppStore";
import { useSmoothCaret } from "@/lib/useSmoothCaret";

type ScrollFadeEdge = "none" | "top" | "bottom" | "both";

function measureScrollFade(el: HTMLElement): ScrollFadeEdge {
  if (el.scrollHeight <= el.clientHeight + 4) return "none";
  const top = el.scrollTop > 4;
  const bottom = el.scrollTop + el.clientHeight < el.scrollHeight - 4;
  if (top && bottom) return "both";
  if (top) return "top";
  if (bottom) return "bottom";
  return "none";
}

interface ComposerInputProps {
  editorRef: RefObject<HTMLDivElement | null>;
  disabled: boolean;
  expanded?: boolean;
  placeholder: string;
  commandPreview?: string;
  ariaExpanded?: boolean;
  ariaControls?: string;
  ariaActiveDescendant?: string;
  onChange: (value: string) => void;
  onKeyDown: KeyboardEventHandler<HTMLDivElement>;
  onPaste: ClipboardEventHandler<HTMLDivElement>;
}

export function ComposerInput({
  editorRef,
  disabled,
  expanded = false,
  placeholder,
  commandPreview = "",
  ariaExpanded,
  ariaControls,
  ariaActiveDescendant,
  onChange,
  onKeyDown,
  onPaste,
}: ComposerInputProps) {
  const value = useSessionStore((s) => s.composerDraft);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const previewInnerRef = useRef<HTMLDivElement>(null);
  const [scrollFade, setScrollFade] = useState<ScrollFadeEdge>("none");
  const smoothCaretEnabled = useAppStore((s) => s.experience.smoothCaretEnabled);
  const { caret, measureCaret } = useSmoothCaret(editorRef, wrapperRef, smoothCaretEnabled && !disabled);

  const syncPreviewScroll = useCallback(() => {
    const editor = editorRef.current;
    const inner = previewInnerRef.current;
    if (!editor || !inner) return;
    inner.style.transform = `translate3d(${-editor.scrollLeft}px, ${-editor.scrollTop}px, 0)`;
  }, [editorRef]);

  const syncScrollFade = useCallback(() => {
    const el = editorRef.current;
    if (!el) return;
    const next = measureScrollFade(el);
    setScrollFade((prev) => (prev === next ? prev : next));
  }, [editorRef]);

  useLayoutEffect(() => {
    const editor = editorRef.current;
    // 输入由 WebView 管理；只在恢复或从外部更新草稿时重建节点，避免打断输入法和撤销。
    if (editor && readComposerEditor(editor) !== value) {
      replaceComposerEditor(editor, value);
      // 程序更新不一定触发 selectionchange，重建后立即同步光标。
      measureCaret(false);
    }
    syncScrollFade();
    syncPreviewScroll();
  }, [editorRef, value, expanded, commandPreview, measureCaret, syncScrollFade, syncPreviewScroll]);

  useEffect(() => {
    const editor = editorRef.current;
    if (!editor || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(syncScrollFade);
    observer.observe(editor);
    return () => observer.disconnect();
  }, [editorRef, syncScrollFade]);

  const copy = (event: ClipboardEvent<HTMLDivElement>) => {
    const editor = event.currentTarget;
    const range = getComposerRange(editor);
    if (!range || range.collapsed) return false;
    const draft = readComposerEditor(editor);
    const { start, end } = getComposerOffsets(editor, range, draft.length);
    event.preventDefault();
    event.clipboardData.setData("text/plain", draft.slice(start, end));
    return true;
  };

  return (
    <div ref={wrapperRef} className="relative w-full min-w-0 overflow-hidden">
      {commandPreview && (
        <div
          data-testid="command-argument-preview"
          aria-hidden="true"
          className={`pointer-events-none absolute inset-0 z-10 min-h-[44px] overflow-hidden whitespace-pre-wrap wrap-anywhere py-px text-[14px] leading-[24px] transition-[max-height] duration-[var(--ui-dur-snap)] ${
            expanded ? "max-h-[min(460px,calc(var(--draft-space)+64px))]" : "max-h-[min(280px,var(--draft-space))]"
          }`}
        >
          <div ref={previewInnerRef}>
            <span className="select-none text-transparent">{value}</span>
            <span className="select-none text-tx-secondary">{commandPreview}</span>
          </div>
        </div>
      )}
      <div
        ref={editorRef}
        data-composer-input
        data-smooth-caret={smoothCaretEnabled && caret.visible ? "true" : undefined}
        data-placeholder={placeholder}
        data-empty={value === "" ? "" : undefined}
        data-scroll-fade={scrollFade !== "none" ? scrollFade : undefined}
        role="textbox"
        aria-label={placeholder}
        aria-multiline="true"
        aria-expanded={ariaExpanded}
        aria-autocomplete={ariaControls ? "list" : undefined}
        aria-controls={ariaControls}
        aria-activedescendant={ariaActiveDescendant}
        aria-disabled={disabled || undefined}
        contentEditable={!disabled}
        onInput={(event) => onChange(readComposerEditor(event.currentTarget))}
        onScroll={() => {
          syncScrollFade();
          syncPreviewScroll();
        }}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
        onCopy={copy}
        onCut={(event) => {
          if (copy(event)) event.currentTarget.ownerDocument.execCommand("delete");
        }}
        onDrop={(event) => {
          // 不让 WebView 把拖入的富文本或文件变成输入框中的任意 DOM 节点。
          if (event.dataTransfer.types.some((type) => type !== "text/plain")) event.preventDefault();
        }}
        className={`pragent-composer-input relative min-h-[44px] w-full min-w-0 overflow-y-auto whitespace-pre-wrap wrap-anywhere bg-transparent py-px text-[14px] leading-[24px] text-tx-primary transition-[max-height] duration-[var(--ui-dur-snap)] focus:outline-none caret-accent ${
          expanded ? "max-h-[min(460px,calc(var(--draft-space)+64px))]" : "max-h-[min(280px,var(--draft-space))]"
        } ${disabled ? "pointer-events-none cursor-pointer" : ""}`}
      />
      {smoothCaretEnabled && (
        <span
          aria-hidden="true"
          className="dsh-smooth-caret top-0 left-0"
          style={{
            height: `${caret.height}px`,
            opacity: caret.visible ? 1 : 0,
            transform: `translate3d(${caret.x}px, ${caret.y}px, 0)`,
            // 打字时与字尾同帧落位，方向键和鼠标定位仍使用平滑过渡。
            transition: caret.typing ? "opacity var(--ui-dur-fast) var(--ui-ease-out)" : undefined,
          }}
        >
          <span
            key={caret.typing ? "typing" : caret.blinkKey}
            data-blink-key={caret.blinkKey}
            data-typing={caret.typing ? "true" : "false"}
            className="dsh-smooth-caret-blink"
          />
        </span>
      )}
    </div>
  );
}
