import { useEffect, useRef, useState } from "react";
import { api } from "@/lib/tauri";
import { formatComposerFileReference, getComposerOffsets, getComposerRange, insertComposerText } from "@/lib/composerEditor";
import { appendFilesToComposer, appendStagedFilesAsReferences } from "@/lib/imageAttachments";
import { useSessionStore } from "@/stores/useSessionStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import type { ImageAttachment } from "@/types/ipc";
import type { I18nKey } from "@/lib/i18n";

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
  const [previewGallery, setPreviewGallery] = useState<{
    images: ImageAttachment[];
    index: number;
  } | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const pasteRevision = useRef(0);
  const shortcutTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      pasteRevision.current += 1;
      if (shortcutTimerRef.current !== null) {
        window.clearTimeout(shortcutTimerRef.current);
        shortcutTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!previewGallery) return;
    const onKeyDown = (e: KeyboardEvent) => {
      // IME: Esc cancels the candidate list, not the preview (matches Composer / inspector).
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") setPreviewGallery(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [previewGallery]);

  const handleFilesToImages = async (files: FileList | File[]) => {
    appendFilesToComposer(files, {
      t,
      onError: (msg) => flashNotice(msg, true),
    });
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
        const targetCwd = useSessionStore.getState().current?.cwd || useWorkspaceStore.getState().cwd;
        void api.composerStagePaths(targetCwd, paths).then((staged) => {
          if (!stillCurrent()) return;
          insert(`${separator}${staged.map(formatComposerFileReference).join(" ")} `);
        }, (err) => {
          if (stillCurrent()) flashNotice(err instanceof Error ? err.message : String(err), true);
        });
      }, () => {
        if (stillCurrent()) fallback?.(insert);
      });
    };
    if (afterShortcut) {
      if (shortcutTimerRef.current !== null) {
        window.clearTimeout(shortcutTimerRef.current);
      }
      shortcutTimerRef.current = window.setTimeout(() => {
        shortcutTimerRef.current = null;
        readPaths();
      }, 75);
    } else {
      readPaths();
    }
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

    const hasImageFiles = files.some((file) => file.type.startsWith("image/"));
    const nonImageFiles = files.filter((file) => !file.type.startsWith("image/"));
    const insertReferencesAtCaret = (paths: string[]) => {
      if (paths.length === 0) return;
      const range = currentTarget.isConnected && document.activeElement === currentTarget && currentTarget.isContentEditable
        ? getComposerRange(currentTarget)
        : null;
      const storeNow = useSessionStore.getState();
      const original = storeNow.composerDraft;
      const cursorPos = range
        ? getComposerOffsets(currentTarget, range, original.length).start
        : original.length;
      const before = original.slice(0, cursorPos);
      const separator = before && !/\s$/u.test(before) ? " " : "";
      const formatted = `${separator}${paths.map(formatComposerFileReference).join(" ")} `;
      if (range) {
        insertComposerText(currentTarget, formatted);
      } else {
        storeNow.setComposerDraft(`${original}${formatted}`);
      }
    };
    const importFilesWithoutPaths = () => {
      void handleFilesToImages(files);
      if (nonImageFiles.length > 0) {
        void appendStagedFilesAsReferences(nonImageFiles, {
          t,
          onError: (msg) => flashNotice(msg, true),
          onStaged: insertReferencesAtCaret,
        });
      }
    };
    if (hasImageFiles && !clipboardData.types.includes("text/uri-list")) {
      const revision = pasteRevision.current;
      const originSessionId = useSessionStore.getState().current?.sessionId;
      const originCwd = useWorkspaceStore.getState().cwd;
      const stillValidContext = () =>
        pasteRevision.current === revision &&
        useSessionStore.getState().current?.sessionId === originSessionId &&
        useWorkspaceStore.getState().cwd === originCwd;
      void api
        .composerClipboardPaths()
        .then(
          (paths) => {
            if (!stillValidContext()) return;
            if (paths.length > 0) {
              const targetCwd = useSessionStore.getState().current?.cwd || useWorkspaceStore.getState().cwd;
              void api.composerStagePaths(targetCwd, paths).then(
                (staged) => {
                  if (stillValidContext()) insertReferencesAtCaret(staged);
                },
                (err) => {
                  if (stillValidContext()) {
                    flashNotice(err instanceof Error ? err.message : String(err), true);
                  }
                }
              );
              return;
            }
            importFilesWithoutPaths();
          },
          () => {
            if (stillValidContext()) importFilesWithoutPaths();
          }
        );
      return;
    }

    pastePaths(currentTarget, (insert) => {
      if (hasImageFiles) {
        importFilesWithoutPaths();
      } else if (nonImageFiles.length > 0) {
        void appendStagedFilesAsReferences(nonImageFiles, {
          t,
          onError: (msg) => flashNotice(msg, true),
          onStaged: insertReferencesAtCaret,
        });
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
    previewGallery,
    setPreviewGallery,
    fileInputRef,
    handleFilesToImages,
    handlePaste,
    handlePasteShortcut,
  };
}
