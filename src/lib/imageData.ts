/**
 * Pure helpers for turning an `<img src>` into clipboard-ready image data.
 * Kept free of Tauri/store imports so it can be unit tested under Node.
 */

import type { ImageAttachment } from "@/types/ipc";

export type CopyableImage = ImageAttachment;

const DATA_URL_RE = /^data:([^;,]+)?(?:;[^,]*)?;base64,(.*)$/is;

/**
 * Splits a `data:image/png;base64,...` URL into its payload.
 * Returns `null` for anything that is not a base64 data URL.
 */
export function parseImageDataUrl(src: string): CopyableImage | null {
  const match = DATA_URL_RE.exec(src.trim());
  if (!match) return null;
  const data = match[2].replace(/\s+/g, "");
  if (!data) return null;
  return { data, mimeType: match[1] || "image/png" };
}

/** Builds the `data:` URL every image surface renders and copies. */
export function toImageDataUrl(image: Pick<ImageAttachment, "data" | "mimeType">): string {
  return `data:${image.mimeType};base64,${image.data}`;
}

/** Base64-encodes bytes without blowing the call stack on large images. */
export function bytesToBase64(bytes: Uint8Array): string {
  const chunk = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}
/**
 * Clipboard fallback item MIME type. Keeps a valid source `image/*` type and
 * defaults to PNG when the original format is unknown.
 */
export function resolveClipboardMime(mimeType?: string): string {
  return mimeType && mimeType.startsWith("image/") ? mimeType : "image/png";
}
