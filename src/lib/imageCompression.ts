import { MAX_IMAGE_BASE64_CHARS } from "@/lib/draftPersistence";
import { toImageDataUrl } from "@/lib/imageData";
import type { ImageAttachment } from "@/types/ipc";

const MAX_OPTIMIZE_PIXELS = 60_000_000;
const LARGE_IMAGE_BASE64_CHARS = Math.floor(MAX_IMAGE_BASE64_CHARS / 2);
const LOSSY_QUALITY = 0.92;

interface EncodeSpec {
  type: string;
  quality?: number;
}

/** Compress when a single attachment is large or the draft's images would exceed the shared budget. */
export function shouldCompressForDraft(
  existing: readonly ImageAttachment[],
  next: ImageAttachment
): boolean {
  const total = existing.reduce((sum, image) => sum + image.data.length, 0) + next.data.length;
  return next.data.length > LARGE_IMAGE_BASE64_CHARS || total > MAX_IMAGE_BASE64_CHARS;
}

function isAnimatedWebp(data: string): boolean {
  try {
    const head = atob(data.slice(0, 64));
    if (!head.startsWith("RIFF") || head.slice(8, 12) !== "WEBP") return false;
    if (head.slice(12, 16) !== "VP8X") return false;
    return (head.charCodeAt(20) & 0x02) !== 0;
  } catch {
    // Unreadable header: leave the original untouched rather than risk losing animation.
    return true;
  }
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.decoding = "async";
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("image decode failed"));
    image.src = src;
  });
}

function encodeCanvas(canvas: HTMLCanvasElement, spec: EncodeSpec): Promise<Blob | null> {
  return new Promise((resolve) => {
    try {
      canvas.toBlob(
        (blob) => resolve(blob && blob.type === spec.type ? blob : null),
        spec.type,
        spec.quality
      );
    } catch {
      resolve(null);
    }
  });
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const value = String(reader.result || "");
      const comma = value.indexOf(",");
      if (comma < 0) reject(new Error("image encode failed"));
      else resolve(value.slice(comma + 1));
    };
    reader.onerror = () => reject(reader.error ?? new Error("image encode failed"));
    reader.readAsDataURL(blob);
  });
}

function encodeSpecsFor(mimeType: string): EncodeSpec[] {
  switch (mimeType) {
    case "image/png":
      // Lossless WebP preserves every pixel and alpha channel while usually shrinking screenshots.
      return [{ type: "image/webp", quality: 1 }, { type: "image/png" }];
    case "image/jpeg":
      return [
        { type: "image/webp", quality: LOSSY_QUALITY },
        { type: "image/jpeg", quality: LOSSY_QUALITY },
      ];
    case "image/webp":
      return [{ type: "image/webp", quality: 0.95 }];
    default:
      return [];
  }
}

/**
 * Re-encodes an oversized attachment at its original pixel dimensions and keeps whichever
 * candidate is smaller than the original. Animated images and decode failures fall back
 * to the original bytes.
 */
export async function compressImageForDraft(image: ImageAttachment): Promise<ImageAttachment> {
  if (
    typeof document === "undefined" ||
    typeof Image === "undefined" ||
    typeof FileReader === "undefined"
  ) {
    return image;
  }
  if (image.mimeType === "image/gif") return image;
  if (image.mimeType === "image/webp" && isAnimatedWebp(image.data)) return image;
  const specs = encodeSpecsFor(image.mimeType);
  if (specs.length === 0) return image;

  try {
    const decoded = await loadImage(toImageDataUrl(image));
    const width = decoded.naturalWidth || decoded.width;
    const height = decoded.naturalHeight || decoded.height;
    if (width <= 0 || height <= 0 || width * height > MAX_OPTIMIZE_PIXELS) return image;

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) return image;
    context.drawImage(decoded, 0, 0, width, height);

    let best: ImageAttachment | null = null;
    for (const spec of specs) {
      const blob = await encodeCanvas(canvas, spec);
      if (!blob) continue;
      const data = await blobToBase64(blob);
      if (data.length === 0) continue;
      if (data.length >= (best?.data.length ?? image.data.length)) continue;
      best = { data, mimeType: blob.type, ...(image.name !== undefined ? { name: image.name } : {}) };
    }
    return best ?? image;
  } catch {
    return image;
  }
}
