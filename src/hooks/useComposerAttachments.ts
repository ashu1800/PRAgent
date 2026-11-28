import { useEffect, useRef, useState } from "react";
import { useSessionStore } from "@/stores/useSessionStore";
import type { ImageAttachment } from "@/types/ipc";
import type { I18nKey } from "@/lib/i18n";

// Formats every supported provider accepts; base64 stays in memory, so cap size and count.
const ACCEPTED_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_IMAGES = 10;

interface UseComposerAttachmentsOptions {
  flashNotice: (msg: string, isError?: boolean) => void;
  t: (key: I18nKey, vars?: Record<string, string | number>) => string;
}

/**
 * Handles image attachment selection, paste decoding, validation, and preview lightbox state.
 */
export function useComposerAttachments({
  flashNotice,
  t,
}: UseComposerAttachmentsOptions) {
  const images = useSessionStore((s) => s.composerImages);
  const setImages = useSessionStore((s) => s.setComposerImages);
  const [previewImage, setPreviewImage] = useState<ImageAttachment | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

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

  const handlePaste = (e: React.ClipboardEvent) => {
    const items = e.clipboardData?.files;
    if (items && items.length > 0) {
      const hasImg = Array.from(items).some((f) => f.type.startsWith("image/"));
      if (hasImg) {
        e.preventDefault();
        void handleFilesToImages(items);
      }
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
  };
}
