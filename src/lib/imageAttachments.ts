import { useSessionStore } from "@/stores/useSessionStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { formatComposerFileReference } from "@/lib/composerEditor";
import { compressImageForDraft, shouldCompressForDraft } from "@/lib/imageCompression";
import type { I18nKey } from "@/lib/i18n";
import type { ImageAttachment } from "@/types/ipc";

// Formats every supported provider accepts; base64 stays in memory, so cap size and count.
export const ACCEPTED_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_IMAGES = 10;

// `FileReader` finishes asynchronously, while the draft it was pasted into may already have
// been sent or cleared. Each paste captures the generation it started in; invalidating bumps
// it so a late `onload` cannot re-attach an attachment that no longer belongs to the draft.
let pasteGeneration = 0;

/** Drops pending image reads, e.g. right after the draft they belong to was sent or cleared. */
export function invalidatePendingImagePastes(): void {
  pasteGeneration += 1;
}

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
  const initialState = useSessionStore.getState();
  const sid = initialState.current?.sessionId;
  const initialCwd = useWorkspaceStore.getState().cwd;
  const refs: string[] = [];
  let imageCount = 0;
  let remainingImageSlots = Math.max(0, MAX_IMAGES - initialState.composerImages.length);
  let notifiedLimit = false;
  // Pastes started together must all land in the same draft generation, so a second paste
  // still appends while both readers are in flight.
  const generation = pasteGeneration;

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
      if (remainingImageSlots <= 0) {
        if (!notifiedLimit) {
          notifiedLimit = true;
          onError(t("composer.imageLimit", { max: MAX_IMAGES }));
        }
        continue;
      }
      remainingImageSlots -= 1;
      imageCount += 1;
      const reader = new FileReader();
      reader.onload = () => {
        void (async () => {
          if (generation !== pasteGeneration) return;
          let state = useSessionStore.getState();
          if (
            state.current?.sessionId !== sid ||
            (!sid && useWorkspaceStore.getState().cwd !== initialCwd)
          ) {
            return;
          }
          const res = String(reader.result || "");
          const comma = res.indexOf(",");
          if (comma < 0) return;
          if (state.composerImages.length >= MAX_IMAGES) {
            onError(t("composer.imageLimit", { max: MAX_IMAGES }));
            return;
          }
          let attachment: ImageAttachment = {
            data: res.slice(comma + 1),
            mimeType: f.type,
            name: f.name,
          };
          if (shouldCompressForDraft(state.composerImages, attachment)) {
            attachment = await compressImageForDraft(attachment);
            if (generation !== pasteGeneration) return;
            state = useSessionStore.getState();
            if (
              state.current?.sessionId !== sid ||
              (!sid && useWorkspaceStore.getState().cwd !== initialCwd)
            ) {
              return;
            }
            if (state.composerImages.length >= MAX_IMAGES) {
              onError(t("composer.imageLimit", { max: MAX_IMAGES }));
              return;
            }
          }
          state.setComposerImages([...state.composerImages, attachment]);
        })();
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
