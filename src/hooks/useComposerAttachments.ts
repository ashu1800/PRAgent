import { useEffect, useRef, useState } from "react";
import { api } from "@/lib/tauri";
import { formatComposerFileReference, getComposerOffsets, getComposerRange, insertComposerText } from "@/lib/composerEditor";
import { useSessionStore } from "@/stores/useSessionStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import type { ImageAttachment } from "@/types/ipc";
import type { I18nKey } from "@/lib/i18n";

// Formats every supported provider accepts; base64 stays in memory, so cap size and count.
const ACCEPTED_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_IMAGES = 10;

interface UseComposerAttachmentsOptions {
  flashNotice: (msg: string, isError?: boolean) => void;
  editorRef: React.RefObject<HTMLDivElement | null>;
  t: (key: I18nKey, vars?: Record<string, string | number>) => string;
}

/**
 * Handles image attachment selection, paste decoding, validation, and preview lightbox state.
 */
export function useComposerAttachments({
  flashNotice,
  editorRef,
  t,
}: UseComposerAttachmentsOptions) {
  const images = useSessionStore((s) => s.composerImages);
  const setImages = useSessionStore((s) => s.setComposerImages);
  const [previewImage, setPreviewImage] = useState<ImageAttachment | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const pasteRevision = useRef(0);

  useEffect(() => {
    if (!previewImage) return;
    const onKeyDown = (e: KeyboardEvent) => {
      // IME: Esc cancels the candidate list, not the preview (matches Composer / inspector).
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") setPreviewImage(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [previewImage]);

  const handleFilesToImages = async (files: FileList | File[]) => {
    const arr = Array.from(files);
    // Remember which session the images belong to: reads are async and the
    // user may switch sessions before they finish.
    const sid = useSessionStore.getState().current?.sessionId;
    for (const f of arr) {
      if (!f.type.startsWith("image/")) continue;
      if (!ACCEPTED_IMAGE_TYPES.has(f.type)) {
        flashNotice(t("composer.imageUnsupported", { name: f.name }), true);
        continue;
      }
      if (f.size > MAX_IMAGE_BYTES) {
        flashNotice(
          t("composer.imageTooLarge", { name: f.name, mb: MAX_IMAGE_BYTES / 1024 / 1024 }),
          true
        );
        continue;
      }
      const reader = new FileReader();
      reader.onload = () => {
        if (useSessionStore.getState().current?.sessionId !== sid) return;
        const res = String(reader.result || "");
        const comma = res.indexOf(",");
        if (comma >= 0) {
          const prev = useSessionStore.getState().composerImages;
          if (prev.length >= MAX_IMAGES) return;
          setImages([...prev, { data: res.slice(comma + 1), mimeType: f.type, name: f.name }]);
        }
      };
      reader.onerror = () => flashNotice(String(reader.error ?? f.name), true);
      reader.readAsDataURL(f);
    }
  };

  const pastePaths = (
    input: HTMLDivElement,
    fallback?: (insert: (value: string) => void) => void,
    afterShortcut = false,
  ) => {
    const range = getComposerRange(input);
    if (!range) return;
    const selection = range.cloneRange();
    const revision = ++pasteRevision.current;
    const session = useSessionStore.getState();
    const workspace = useWorkspaceStore.getState().cwd;
    const original = session.composerDraft;
    const stillCurrent = () => {
      const current = useSessionStore.getState();
      if (revision !== pasteRevision.current || editorRef.current !== input ||
          document.activeElement !== input || !input.isContentEditable ||
          current.current?.sessionId !== session.current?.sessionId ||
          useWorkspaceStore.getState().cwd !== workspace || current.composerDraft !== original) return false;
      const next = getComposerRange(input);
      return next !== null && next.startContainer === selection.startContainer &&
        next.endContainer === selection.endContainer && next.startOffset === selection.startOffset &&
        next.endOffset === selection.endOffset;
    };
    const insert = (value: string) => insertComposerText(input, value);
    const readPaths = () => {
      if (!stillCurrent()) return;
      void api.composerClipboardPaths().then((paths) => {
        if (!stillCurrent()) return;
        if (paths.length === 0) {
          fallback?.(insert);
          return;
        }
        const before = original.slice(0, getComposerOffsets(input, selection, original.length).start);
        const separator = before && !/\s$/u.test(before) ? " " : "";
        insert(`${separator}${paths.map(formatComposerFileReference).join(" ")} `);
      }, () => {
        if (stillCurrent()) fallback?.(insert);
      });
    };
    if (afterShortcut) window.setTimeout(readPaths, 75);
    else readPaths();
  };

  const handlePaste = (event: React.ClipboardEvent<HTMLDivElement>) => {
    pasteRevision.current++;
    const { clipboardData, currentTarget } = event;
    const files = Array.from(clipboardData.files);
    const plainText = clipboardData.getData("text/plain");
    const hasFileFormat = files.length > 0 || clipboardData.types.includes("Files") ||
      clipboardData.types.includes("text/uri-list");
    event.preventDefault();
    if (!hasFileFormat && plainText) {
      insertComposerText(currentTarget, plainText);
      return;
    }

    pastePaths(currentTarget, (insert) => {
      if (files.some((file) => file.type.startsWith("image/"))) {
        void handleFilesToImages(files);
      } else if (plainText) {
        insert(plainText);
      } else if (hasFileFormat) {
        flashNotice(t("composer.clipboardPathsUnavailable"), true);
      }
    });
  };

  const handlePasteShortcut = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || event.altKey) return;
    const mod = event.ctrlKey || event.metaKey;
    if ((mod && !event.shiftKey && event.key.toLowerCase() === "v") ||
        (!mod && event.shiftKey && event.key === "Insert")) {
      pastePaths(event.currentTarget, undefined, true);
    }
  };

  return {
    images,
    setImages,
    previewImage,
    setPreviewImage,
    fileInputRef,
    handleFilesToImages,
    handlePaste,
    handlePasteShortcut,
  };
}
