import { api } from "@/lib/tauri";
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
// Samples/extensions beyond the cap surface as a toast instead of pinning memory in IPC.
export const MAX_STAGED_FILE_MB = 200;
export const MAX_STAGED_FILE_BYTES = MAX_STAGED_FILE_MB * 1024 * 1024;
export const MAX_STAGED_BATCH_MB = 300;
export const MAX_STAGED_BATCH_BYTES = MAX_STAGED_BATCH_MB * 1024 * 1024;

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

interface ComposerImportContext {
  sessionId: string | undefined;
  cwd: string;
  generation: number;
}

function currentComposerCwd() {
  return useSessionStore.getState().current?.cwd || useWorkspaceStore.getState().cwd;
}

function captureImportContext(): ComposerImportContext {
  return {
    sessionId: useSessionStore.getState().current?.sessionId,
    cwd: currentComposerCwd(),
    generation: pasteGeneration,
  };
}

function importContextValid(ctx: ComposerImportContext): boolean {
  if (ctx.generation !== pasteGeneration) return false;
  const state = useSessionStore.getState();
  return state.current?.sessionId === ctx.sessionId && currentComposerCwd() === ctx.cwd;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Appends `@path` reference chips to the active draft without touching existing text. */
export function appendComposerFileReferences(paths: string[]): void {
  if (paths.length === 0) return;
  const refs = paths.map(formatComposerFileReference);
  const state = useSessionStore.getState();
  const prevDraft = state.composerDraft;
  const sep = prevDraft && !/\s$/u.test(prevDraft) ? " " : "";
  state.setComposerDraft(`${prevDraft}${sep}${refs.join(" ")} `);
}

function readFileBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const value = String(reader.result || "");
      const comma = value.indexOf(",");
      if (comma < 0) reject(new Error(file.name || "file"));
      else resolve(value.slice(comma + 1));
    };
    reader.onerror = () => reject(reader.error ?? new Error(file.name || "file"));
    reader.readAsDataURL(file);
  });
}

async function stagePathsAndAppend(
  paths: string[],
  ctx: ComposerImportContext,
  onError: (msg: string) => void
): Promise<void> {
  try {
    const staged = await api.composerStagePaths(ctx.cwd, paths);
    if (!importContextValid(ctx)) return;
    appendComposerFileReferences(staged);
  } catch (err) {
    if (importContextValid(ctx)) onError(errorMessage(err));
  }
}

/** Stages dropped/pasted paths (workspace files stay in place) and appends references. */
export async function appendNativePathsToComposer(
  paths: string[],
  { onError }: { onError: (msg: string) => void }
): Promise<void> {
  if (paths.length === 0) return;
  const ctx = captureImportContext();
  await stagePathsAndAppend(paths, ctx, onError);
}

/** Stages in-memory files (no native path) such as pasted or dropped videos as references. */
export async function appendStagedFilesAsReferences(
  files: File[],
  { t, onError, onStaged }: Pick<AppendFilesOptions, "t" | "onError"> & {
    onStaged?: (paths: string[]) => void;
  }
): Promise<void> {
  if (files.length === 0) return;
  const ctx = captureImportContext();
  const accepted: File[] = [];
  let totalBytes = 0;
  for (const file of files) {
    if (file.size > MAX_STAGED_FILE_BYTES) {
      onError(t("composer.fileTooLarge", { name: file.name || "file", mb: MAX_STAGED_FILE_MB }));
      continue;
    }
    if (totalBytes + file.size > MAX_STAGED_BATCH_BYTES) {
      onError(t("composer.filesTooLarge", { mb: MAX_STAGED_BATCH_MB }));
      break;
    }
    totalBytes += file.size;
    accepted.push(file);
  }
  const payloads: Array<{ name: string; data: string }> = [];
  for (const file of accepted) {
    try {
      payloads.push({ name: file.name || "file", data: await readFileBase64(file) });
    } catch (err) {
      onError(errorMessage(err));
    }
  }
  if (payloads.length === 0 || !importContextValid(ctx)) return;
  try {
    const staged = await api.composerStageFiles(payloads);
    if (!importContextValid(ctx)) return;
    if (onStaged) onStaged(staged);
    else appendComposerFileReferences(staged);
  } catch (err) {
    if (importContextValid(ctx)) onError(errorMessage(err));
  }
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
  const nativePaths: string[] = [];
  const stagedFiles: File[] = [];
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
      const nativePath = (f as File & { path?: string }).path;
      if (nativePath) nativePaths.push(nativePath);
      else stagedFiles.push(f);
    }
  }

  if (nativePaths.length > 0) {
    void stagePathsAndAppend(nativePaths, captureImportContext(), onError);
  }
  if (stagedFiles.length > 0) {
    void appendStagedFilesAsReferences(stagedFiles, { t, onError });
  }

  return { imageCount, refCount: nativePaths.length + stagedFiles.length };
}
