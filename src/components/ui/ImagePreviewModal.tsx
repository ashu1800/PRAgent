import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { useFocusTrap } from "@/lib/useFocusTrap";
import { Tooltip } from "@/components/ui/Tooltip";
import { toImageDataUrl } from "@/lib/imageData";
import { copyImageOnContextMenu } from "@/lib/imageClipboard";
import type { ImageAttachment } from "@/types/ipc";

export type PreviewImageData = ImageAttachment;

interface ImagePreviewModalProps {
  image: PreviewImageData | null;
  onClose: () => void;
}

/** Lightbox modal for inspecting an attached or sent image at full viewport scale. */
export function ImagePreviewModal({ image, onClose }: ImagePreviewModalProps) {
  const { t } = useI18n();
  const dialogRef = useFocusTrap<HTMLDivElement>(Boolean(image));
  const overlayPressRef = useRef(false);

  useEffect(() => {
    if (!image) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [image, onClose]);

  if (!image || typeof document === "undefined") return null;

  return createPortal(
    <div
      className="pragent-animate-backdrop fixed inset-0 z-[105] flex items-center justify-center bg-black/75 p-6 backdrop-blur-sm"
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
        className="pragent-animate-modal relative max-h-full max-w-full"
        onClick={(event) => event.stopPropagation()}
      >
        <img
          src={toImageDataUrl(image)}
          alt={image.name || t("composer.previewImage")}
          title={t("imageCopy.hint")}
          onContextMenu={copyImageOnContextMenu}
          className="max-h-[85vh] max-w-[90vw] cursor-default rounded-xl object-contain shadow-2xl"
        />
        <Tooltip content={t("composer.closePreview")}>
          <button
            type="button"
            onClick={onClose}
            className="absolute -right-2 -top-2 grid h-7 w-7 place-items-center rounded-full bg-elevated text-tx-primary shadow-lg hover:bg-hover-solid cursor-pointer"
            aria-label={t("composer.closePreview")}
          >
            <X className="h-4 w-4" />
          </button>
        </Tooltip>
      </div>
    </div>,
    document.body
  );
}
