import { transitionView } from "@/lib/viewTransition";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronLeft, ChevronRight, Copy, RotateCcw, X, ZoomIn, ZoomOut } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { useFocusTrap } from "@/lib/useFocusTrap";
import { Tooltip } from "@/components/ui/Tooltip";
import { toImageDataUrl } from "@/lib/imageData";
import { copyImageFromSrc, copyImageOnContextMenu } from "@/lib/imageClipboard";
import type { ImageAttachment } from "@/types/ipc";

export type PreviewImageData = ImageAttachment;

export type PreviewImageItem =
  | PreviewImageData
  | { src: string; name?: string }
  | { load: () => Promise<string>; name?: string; cacheKey?: string };

export interface PreviewImageGallery {
  items: PreviewImageItem[];
  index: number;
  onIndexChange: (index: number) => void;
}

interface ImagePreviewModalProps {
  image?: PreviewImageItem | null;
  gallery?: PreviewImageGallery | null;
  onClose: () => void;
  overlay?: React.ReactNode;
}

function previewItemKey(item: PreviewImageItem | null): string {
  if (!item) return "";
  if ("src" in item) return `src:${item.src}`;
  if ("data" in item) return `data:${item.mimeType}:${item.data.length}:${item.data.slice(0, 32)}`;
  return `load:${item.cacheKey ?? item.name ?? ""}`;
}

/** Lightbox modal for inspecting an attached or sent image with zoom, pan & copy controls. */
export function ImagePreviewModal({ image = null, gallery = null, onClose: dismiss, overlay }: ImagePreviewModalProps) {
  const { t } = useI18n();
  const backdropRef = useRef<HTMLDivElement>(null);
  const galleryCount = gallery?.items.length ?? 0;
  const galleryIndex =
    gallery && galleryCount > 0
      ? ((gallery.index % galleryCount) + galleryCount) % galleryCount
      : 0;
  const current: PreviewImageItem | null = gallery
    ? galleryCount > 0
      ? gallery.items[galleryIndex]
      : null
    : image;
  const hasImage = Boolean(current);
  const currentKey = `${galleryIndex}:${previewItemKey(current)}`;
  const onGalleryIndexChange = gallery?.onIndexChange;
  const dialogRef = useFocusTrap<HTMLDivElement>(hasImage);
  const overlayPressRef = useRef(false);
  const thumbnail = useRef<HTMLImageElement | null>(null);
  useLayoutEffect(() => {
    if (hasImage) thumbnail.current = document.querySelector<HTMLImageElement>("img[data-shared-image]");
    return () => { thumbnail.current = null; };
  }, [hasImage]);
  const onClose = useCallback(() => {
    const source = thumbnail.current;
    const image = backdropRef.current?.querySelector<HTMLImageElement>(".pragent-lightbox-frame img");
    // 翻页或流式行被替换后，不要把另一张图缩回原缩略图。
    if (source?.isConnected && image?.src === source.src && source.getClientRects().length) {
      transitionView("image", dismiss, source);
    } else {
      dismiss();
    }
  }, [dismiss]);
  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [loaded, setLoaded] = useState<{ key: string; src: string } | null>(null);
  const [failedKey, setFailedKey] = useState<string | null>(null);
  const dragRef = useRef<{ pointerId: number; startX: number; startY: number; origX: number; origY: number } | null>(null);

  useLayoutEffect(() => {
    dragRef.current = null;
    setScale(1);
    setOffset({ x: 0, y: 0 });
  }, [currentKey]);

  useEffect(() => {
    if (!current || !("load" in current)) return;
    let active = true;
    current.load().then(
      (src) => {
        if (active) setLoaded({ key: currentKey, src });
      },
      () => {
        if (active) setFailedKey(currentKey);
      }
    );
    return () => {
      active = false;
    };
    // Keyed by the stable item identity so parent re-renders do not refetch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentKey]);

  useEffect(() => {
    if (!hasImage) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        onClose();
      } else if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        setScale((s) => Math.min(4, Number((s + 0.25).toFixed(2))));
      } else if (event.key === "-") {
        event.preventDefault();
        setScale((s) => Math.max(0.5, Number((s - 0.25).toFixed(2))));
      } else if (event.key === "0") {
        event.preventDefault();
        setScale(1);
        setOffset({ x: 0, y: 0 });
      } else if (event.key === "ArrowLeft" && galleryCount > 1 && onGalleryIndexChange) {
        event.preventDefault();
        onGalleryIndexChange((galleryIndex - 1 + galleryCount) % galleryCount);
      } else if (event.key === "ArrowRight" && galleryCount > 1 && onGalleryIndexChange) {
        event.preventDefault();
        onGalleryIndexChange((galleryIndex + 1) % galleryCount);
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [currentKey, hasImage, galleryCount, galleryIndex, onGalleryIndexChange, onClose]);

  useEffect(() => {
    if (scale <= 1) setOffset({ x: 0, y: 0 });
  }, [scale]);

  useEffect(() => {
    const el = backdropRef.current;
    if (!el || !hasImage) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const delta = event.deltaY < 0 ? 0.2 : -0.2;
      setScale((prev) => Math.max(0.5, Math.min(4, Number((prev + delta).toFixed(2)))));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [hasImage, currentKey]);

  if (!current || typeof document === "undefined") return null;

  const srcUrl =
    "src" in current
      ? current.src
      : "data" in current
        ? toImageDataUrl(current)
        : loaded?.key === currentKey
          ? loaded.src
          : null;
  const loadFailed = failedKey === currentKey;
  const overlayMode = Boolean(overlay);
  const resetView = () => {
    setScale(1);
    setOffset({ x: 0, y: 0 });
  };
  const stepGallery = (delta: number) => {
    if (galleryCount <= 1 || !onGalleryIndexChange) return;
    onGalleryIndexChange((galleryIndex + delta + galleryCount) % galleryCount);
  };

  return createPortal(
    <div
      ref={backdropRef}
      className="pragent-lightbox-backdrop pragent-animate-backdrop fixed inset-0 z-[105] flex items-center justify-center bg-black/75 p-6 backdrop-blur-sm select-none"
      onMouseDown={(event) => {
        overlayPressRef.current = event.target === event.currentTarget;
      }}
      onClick={(event) => {
        const startedOnBackdrop = overlayPressRef.current;
        overlayPressRef.current = false;
        if (event.target === event.currentTarget && startedOnBackdrop) {
          onClose();
        }
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={t("composer.previewImage")}
        className={`relative flex max-h-full max-w-full items-center justify-center ${overlayMode ? "flex-col" : ""}`}
        onClick={(event) => event.stopPropagation()}
      >
        <div
          className={`pragent-lightbox-frame overflow-hidden rounded-xl ${scale > 1 ? "cursor-grab active:cursor-grabbing" : ""}`}
          onPointerDown={(event) => {
            if (scale <= 1 || event.button !== 0 || !event.isPrimary) return;
            event.preventDefault();
            event.currentTarget.setPointerCapture?.(event.pointerId);
            dragRef.current = {
              pointerId: event.pointerId,
              startX: event.clientX,
              startY: event.clientY,
              origX: offset.x,
              origY: offset.y,
            };
          }}
          onPointerMove={(event) => {
            if (dragRef.current?.pointerId !== event.pointerId) return;
            setOffset({
              x: dragRef.current.origX + (event.clientX - dragRef.current.startX),
              y: dragRef.current.origY + (event.clientY - dragRef.current.startY),
            });
          }}
          onLostPointerCapture={(event) => {
            if (dragRef.current?.pointerId === event.pointerId) dragRef.current = null;
          }}
          onDoubleClick={() => {
            if (scale !== 1) resetView();
            else setScale(2);
          }}
        >
          {srcUrl ? (
            <div
              className="pragent-lightbox-image relative w-fit"
              style={{ transform: `translate(${offset.x}px, ${offset.y}px) scale(${scale})` }}
            >
              <img
                src={srcUrl}
                alt={current.name || t("composer.previewImage")}
                title={t("imageCopy.hint")}
                draggable={false}
                onContextMenu={copyImageOnContextMenu}
                className={overlayMode
                  ? "block max-h-[76vh] max-w-[88vw] rounded-xl object-contain shadow-2xl"
                  : "block max-h-[82vh] max-w-[88vw] rounded-xl object-contain shadow-2xl"}
              />
              {overlay}
            </div>
          ) : (
            <div
              role="status"
              className="grid h-56 w-80 max-w-[80vw] place-items-center rounded-xl bg-black/40 text-xs text-white/80"
            >
              {loadFailed ? t("image.loadFailed") : t("common.loading")}
            </div>
          )}
        </div>

        {galleryCount > 1 && (
          <>
            <Tooltip content={t("image.previous")}>
              <button
                type="button"
                onClick={() => stepGallery(-1)}
                aria-label={t("image.previous")}
                className="fixed left-4 top-1/2 z-10 grid h-10 w-10 -translate-y-1/2 place-items-center rounded-full border border-white/15 bg-black/55 text-white shadow-lg backdrop-blur-md transition-colors hover:bg-black/75 cursor-pointer"
              >
                <ChevronLeft className="h-5 w-5" />
              </button>
            </Tooltip>
            <Tooltip content={t("image.next")}>
              <button
                type="button"
                onClick={() => stepGallery(1)}
                aria-label={t("image.next")}
                className="fixed right-4 top-1/2 z-10 grid h-10 w-10 -translate-y-1/2 place-items-center rounded-full border border-white/15 bg-black/55 text-white shadow-lg backdrop-blur-md transition-colors hover:bg-black/75 cursor-pointer"
              >
                <ChevronRight className="h-5 w-5" />
              </button>
            </Tooltip>
          </>
        )}

        <Tooltip content={t("composer.closePreview")}>
          <button
            type="button"
            onClick={onClose}
            className="fixed right-5 top-5 grid h-8 w-8 place-items-center rounded-full border border-white/15 bg-black/55 text-white shadow-lg backdrop-blur-md hover:bg-black/75 cursor-pointer"
            aria-label={t("composer.closePreview")}
          >
            <X className="h-4 w-4" />
          </button>
        </Tooltip>

        {/* Floating Frosted Bottom Controls */}
        <div
          data-image-preview-controls
          className={overlayMode
            ? "relative z-10 mt-3 flex shrink-0 items-center gap-1 rounded-full border border-white/15 bg-black/60 px-2.5 py-1 text-xs text-white shadow-xl backdrop-blur-md"
            : "fixed bottom-5 left-1/2 -translate-x-1/2 flex items-center gap-1 rounded-full border border-white/15 bg-black/60 px-2.5 py-1 text-xs text-white shadow-xl backdrop-blur-md"}
        >
          <Tooltip content={t("image.zoomOut")}>
            <button
              type="button"
              onClick={() =>
                setScale((s) => Math.max(0.5, Number((s - 0.25).toFixed(2))))
              }
              aria-label={t("image.zoomOut")}
              className="grid h-7 w-7 place-items-center rounded-full hover:bg-white/15 transition-colors cursor-pointer"
            >
              <ZoomOut className="h-3.5 w-3.5" />
            </button>
          </Tooltip>
          <span className="min-w-[44px] text-center font-mono text-[11px] tabular-nums">
            {Math.round(scale * 100)}%
          </span>
          <Tooltip content={t("image.zoomIn")}>
            <button
              type="button"
              onClick={() => setScale((s) => Math.min(4, Number((s + 0.25).toFixed(2))))}
              aria-label={t("image.zoomIn")}
              className="grid h-7 w-7 place-items-center rounded-full hover:bg-white/15 transition-colors cursor-pointer"
            >
              <ZoomIn className="h-3.5 w-3.5" />
            </button>
          </Tooltip>
          <Tooltip content={t("image.resetZoom")}>
            <button
              type="button"
              onClick={resetView}
              aria-label={t("image.resetZoom")}
              className="grid h-7 w-7 place-items-center rounded-full hover:bg-white/15 transition-colors cursor-pointer"
            >
              <RotateCcw className="h-3.5 w-3.5" />
            </button>
          </Tooltip>
          <span aria-hidden="true" className="mx-0.5 h-3.5 w-px bg-white/20" />
          {galleryCount > 1 && (
            <>
              <span
                aria-live="polite"
                className="min-w-[46px] text-center font-mono text-[11px] tabular-nums text-white/85"
              >
                {galleryIndex + 1} / {galleryCount}
              </span>
              <span aria-hidden="true" className="mx-0.5 h-3.5 w-px bg-white/20" />
            </>
          )}
          <Tooltip content={t("image.copy")}>
            <button
              type="button"
              disabled={!srcUrl}
              onClick={() => {
                if (srcUrl) void copyImageFromSrc(srcUrl);
              }}
              aria-label={t("image.copy")}
              className="inline-flex h-7 items-center gap-1 rounded-full px-2 hover:bg-white/15 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-default"
            >
              <Copy className="h-3.5 w-3.5" />
              <span className="text-[11px]">{t("image.copy")}</span>
            </button>
          </Tooltip>
        </div>
      </div>
    </div>,
    document.body
  );
}
