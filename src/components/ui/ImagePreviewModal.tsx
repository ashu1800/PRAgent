import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Copy, RotateCcw, X, ZoomIn, ZoomOut } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { useFocusTrap } from "@/lib/useFocusTrap";
import { Tooltip } from "@/components/ui/Tooltip";
import { toImageDataUrl } from "@/lib/imageData";
import { copyImageFromSrc, copyImageOnContextMenu } from "@/lib/imageClipboard";
import type { ImageAttachment } from "@/types/ipc";

export type PreviewImageData = ImageAttachment;

interface ImagePreviewModalProps {
  image: PreviewImageData | { src: string; name?: string } | null;
  onClose: () => void;
}

/** Lightbox modal for inspecting an attached or sent image with zoom, pan & copy controls. */
export function ImagePreviewModal({ image, onClose }: ImagePreviewModalProps) {
  const { t } = useI18n();
  const backdropRef = useRef<HTMLDivElement>(null);
  const dialogRef = useFocusTrap<HTMLDivElement>(Boolean(image));
  const overlayPressRef = useRef(false);
  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const dragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);

  useEffect(() => {
    setScale(1);
    setOffset({ x: 0, y: 0 });
  }, [image]);

  useEffect(() => {
    if (!image) return;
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
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [image, onClose]);

  useEffect(() => {
    if (scale <= 1) setOffset({ x: 0, y: 0 });
  }, [scale]);

  useEffect(() => {
    const el = backdropRef.current;
    if (!el || !image) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const delta = event.deltaY < 0 ? 0.2 : -0.2;
      setScale((prev) => Math.max(0.5, Math.min(4, Number((prev + delta).toFixed(2)))));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [image]);

  if (!image || typeof document === "undefined") return null;

  const srcUrl = "src" in image ? image.src : toImageDataUrl(image);
  const resetView = () => {
    setScale(1);
    setOffset({ x: 0, y: 0 });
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
        className="pragent-animate-modal relative flex max-h-full max-w-full items-center justify-center"
        onClick={(event) => event.stopPropagation()}
      >
        <div
          className={`pragent-lightbox-frame overflow-hidden rounded-xl ${scale > 1 ? "cursor-grab active:cursor-grabbing" : ""}`}
          onPointerDown={(event) => {
            if (scale <= 1 || event.button !== 0) return;
            event.preventDefault();
            event.currentTarget.setPointerCapture?.(event.pointerId);
            dragRef.current = {
              startX: event.clientX,
              startY: event.clientY,
              origX: offset.x,
              origY: offset.y,
            };
          }}
          onPointerMove={(event) => {
            if (!dragRef.current) return;
            setOffset({
              x: dragRef.current.origX + (event.clientX - dragRef.current.startX),
              y: dragRef.current.origY + (event.clientY - dragRef.current.startY),
            });
          }}
          onPointerUp={() => {
            dragRef.current = null;
          }}
          onPointerCancel={() => {
            dragRef.current = null;
          }}
          onDoubleClick={() => {
            if (scale !== 1) resetView();
            else setScale(2);
          }}
        >
          <img
            src={srcUrl}
            alt={image.name || t("composer.previewImage")}
            title={t("imageCopy.hint")}
            draggable={false}
            onContextMenu={copyImageOnContextMenu}
            style={{
              transform: `translate(${offset.x}px, ${offset.y}px) scale(${scale})`,
            }}
            className="max-h-[82vh] max-w-[88vw] rounded-xl object-contain shadow-2xl transition-transform duration-100"
          />
        </div>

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
        <div className="fixed bottom-5 left-1/2 -translate-x-1/2 flex items-center gap-1 rounded-full border border-white/15 bg-black/60 px-2.5 py-1 text-xs text-white shadow-xl backdrop-blur-md">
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
          <Tooltip content={t("image.copy")}>
            <button
              type="button"
              onClick={() => void copyImageFromSrc(srcUrl)}
              aria-label={t("image.copy")}
              className="inline-flex h-7 items-center gap-1 rounded-full px-2 hover:bg-white/15 transition-colors cursor-pointer"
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
