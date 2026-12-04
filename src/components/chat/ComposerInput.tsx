import { useLayoutEffect, useRef, type ClipboardEvent, type RefObject, type KeyboardEventHandler, type ClipboardEventHandler } from "react";
import {
  getComposerOffsets,
  getComposerRange,
  readComposerEditor,
  replaceComposerEditor,
} from "@/lib/composerEditor";
import { useAppStore } from "@/stores/useAppStore";
import { useSmoothCaret } from "@/lib/useSmoothCaret";

interface ComposerInputProps {
  editorRef: RefObject<HTMLDivElement | null>;
  value: string;
  disabled: boolean;
  placeholder: string;
  ariaExpanded?: boolean;
  ariaControls?: string;
  ariaActiveDescendant?: string;
  onChange: (value: string) => void;
  onKeyDown: KeyboardEventHandler<HTMLDivElement>;
  onPaste: ClipboardEventHandler<HTMLDivElement>;
}

export function ComposerInput({
  editorRef,
  value,
  disabled,
  placeholder,
  ariaExpanded,
  ariaControls,
  ariaActiveDescendant,
  onChange,
  onKeyDown,
  onPaste,
}: ComposerInputProps) {
  const wrapperRef = useRef<HTMLDivElement>(null);
  const smoothCaretEnabled = useAppStore((s) => s.experience.smoothCaretEnabled);
  const caret = useSmoothCaret(editorRef, wrapperRef, smoothCaretEnabled && !disabled);

  useLayoutEffect(() => {
    const editor = editorRef.current;
    // 输入由 WebView 管理；只在恢复或从外部更新草稿时重建节点，避免打断输入法和撤销。
    if (editor && readComposerEditor(editor) !== value) replaceComposerEditor(editor, value);
  }, [editorRef, value]);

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
      <div
        ref={editorRef}
        data-composer-input
        data-smooth-caret={smoothCaretEnabled && caret.visible ? "true" : undefined}
        data-placeholder={placeholder}
        data-empty={value === "" ? "" : undefined}
        role="textbox"
        aria-label={placeholder}
        aria-multiline="true"
        aria-expanded={ariaExpanded}
        aria-controls={ariaControls}
        aria-activedescendant={ariaActiveDescendant}
        aria-disabled={disabled || undefined}
        contentEditable={!disabled}
        onInput={(event) => onChange(readComposerEditor(event.currentTarget))}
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
        className={`pragent-composer-input relative min-h-[26px] max-h-[280px] w-full min-w-0 overflow-y-auto whitespace-pre-wrap wrap-anywhere bg-transparent py-px text-[14px] leading-[24px] text-tx-primary focus:outline-none caret-accent ${
          disabled ? "pointer-events-none cursor-pointer" : ""
        }`}
      />
      {smoothCaretEnabled && caret.visible && (
        <span
          aria-hidden="true"
          data-typing={caret.typing ? "true" : "false"}
          className="dsh-smooth-caret top-0 left-0"
          style={{
            height: `${caret.height}px`,
            transform: `translate3d(${caret.x}px, ${caret.y}px, 0)`,
          }}
        />
      )}
    </div>
  );
}
