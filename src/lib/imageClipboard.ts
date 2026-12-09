import type { MouseEvent } from "react";

import { api } from "@/lib/tauri";
import { appToast } from "@/lib/toast";
import { translate } from "@/lib/i18n";
import { useAppStore } from "@/stores/useAppStore";
import { bytesToBase64, parseImageDataUrl } from "@/lib/imageData";

/** Either decoded base64 bytes or a remote URL the backend should download. */
type ImageClipboardSource = { data: string } | { url: string };

function copyMessageKey(key: "imageCopy.success" | "imageCopy.failed"): string {
  return translate(useAppStore.getState().locale, key);
}

/**
 * Resolves any `<img src>` to clipboard-ready image data. Data URLs are decoded
 * locally; `http(s)` URLs are handed to the backend because a webview `fetch`
 * of a third-party image is usually blocked by CORS.
 */
async function resolveImageSource(src: string): Promise<ImageClipboardSource | null> {
  const trimmed = src.trim();
  const parsed = parseImageDataUrl(trimmed);
  if (parsed) return { data: parsed.data };
  if (/^https?:\/\//i.test(trimmed)) return { url: trimmed };
  // `blob:` URLs and anything else the webview can still read directly.
  try {
    const response = await fetch(trimmed);
    if (!response.ok) return null;
    const blob = await response.blob();
    if (!blob.type.startsWith("image/")) return null;
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (bytes.length === 0) return null;
    return { data: bytesToBase64(bytes) };
  } catch {
    return null;
  }
}

async function writeImageClipboard(source: ImageClipboardSource): Promise<boolean> {
  try {
    await api.copyImageToClipboard(source);
    return true;
  } catch {
    // Fall through: mock/dev builds and web builds lack the native command.
  }
  if (!("data" in source)) return false;
  try {
    if (typeof navigator === "undefined" || !navigator.clipboard?.write || typeof ClipboardItem === "undefined") {
      return false;
    }
    const binary = atob(source.data);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    const blob = new Blob([bytes], { type: "image/png" });
    await navigator.clipboard.write([new ClipboardItem({ [blob.type]: blob })]);
    return true;
  } catch {
    return false;
  }
}

/** Copies whatever is behind an `<img src>` value. */
export async function copyImageFromSrc(src: string): Promise<boolean> {
  const source = await resolveImageSource(src);
  if (!source) {
    appToast.error(copyMessageKey("imageCopy.failed"));
    return false;
  }
  const ok = await writeImageClipboard(source);
  appToast[ok ? "success" : "error"](copyMessageKey(ok ? "imageCopy.success" : "imageCopy.failed"));
  return ok;
}

/**
 * Right-click handler shared by every image surface in the app. App.tsx blocks
 * the native menu globally, so the gesture is claimed here and turned into a copy.
 *
 * Module-level (and `src` comes from the event target) so callers can pass it
 * directly: no per-render data-URL string or closure per image.
 */
export function copyImageOnContextMenu(event: MouseEvent<HTMLElement>): void {
  event.preventDefault();
  event.stopPropagation();
  const target = event.currentTarget;
  const img = target instanceof HTMLImageElement ? target : target.querySelector("img");
  const src = img?.currentSrc || img?.src;
  if (src) void copyImageFromSrc(src);
}