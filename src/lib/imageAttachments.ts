import { useSessionStore } from "@/stores/useSessionStore";
import { formatComposerFileReference } from "@/lib/composerEditor";
import type { I18nKey } from "@/lib/i18n";

// Formats every supported provider accepts; base64 stays in memory, so cap size and count.
export const ACCEPTED_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_IMAGES = 10;

interface AppendFilesOptions {
  t: (key: I18nKey, vars?: Record<string, string | number>) => string;
  onError: (msg: string) => void;
  allowFileReferences?: boolean;
}

/**
 * Validates and appends dropped or selected files into the active session composer.
 * Image files become `ImageAttachment`s; optional non-image files append `@path` references.
 */
export function appendFilesToComposer(
  files: FileList | File[],
  { t, onError, allowFileReferences = false }: AppendFilesOptions
): { imageCount: number; refCount: number } {
  const arr = Array.from(files);
  const sid = useSessionStore.getState().current?.sessionId;
  const refs: string[] = [];
  let imageCount = 0;

  for (const f of arr) {
    if (f.type.startsWith("image/")) {
      if (!ACCEPTED_IMAGE_TYPES.has(f.type)) {
        onError(t("composer.imageUnsupported", { name: f.name }));
        continue;
      }
      if (f.size > MAX_IMAGE_BYTES) {
        onError(
          t("composer.imageTooLarge", { name: f.name, mb: MAX_IMAGE_BYTES / 1024 / 1024 })
        );
        continue;
      }
      imageCount += 1;
      const reader = new FileReader();
      reader.onload = () => {
        const state = useSessionStore.getState();
        if (state.current?.sessionId !== sid) return;
        const res = String(reader.result || "");
        const comma = res.indexOf(",");
        if (comma >= 0) {
          const prev = state.composerImages;
          if (prev.length >= MAX_IMAGES) return;
          state.setComposerImages([
            ...prev,
            { data: res.slice(comma + 1), mimeType: f.type, name: f.name },
          ]);
        }
      };
      reader.onerror = () => onError(String(reader.error ?? f.name));
      reader.readAsDataURL(f);
      continue;
    }

    if (allowFileReferences) {
      const nativePath = (f as File & { path?: string }).path || f.name;
      if (nativePath) {
        refs.push(formatComposerFileReference(nativePath));
      }
    }
  }

  if (refs.length > 0) {
    const state = useSessionStore.getState();
    const prevDraft = state.composerDraft;
    const sep = prevDraft && !/\s$/u.test(prevDraft) ? " " : "";
    state.setComposerDraft(`${prevDraft}${sep}${refs.join(" ")} `);
  }

  return { imageCount, refCount: refs.length };
}
