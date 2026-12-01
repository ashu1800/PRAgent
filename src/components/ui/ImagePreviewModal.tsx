import { useEffect } from "react";
import { X } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { Tooltip } from "@/components/ui/Tooltip";

export interface PreviewImageData {
  data: string;
  mimeType: string;
  name?: string;
}

interface ImagePreviewModalProps {
  image: PreviewImageData | null;
  onClose: () => void;
}

/** Lightbox modal for inspecting an attached or sent image at full viewport scale. */
export function ImagePreviewModal({ image, onClose }: ImagePreviewModalProps) {
  const { t } = useI18n();

  useEffect(() => {
    if (!image) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [image, onClose]);

  if (!image) return null;

  return (
    <div
      className="pragent-animate-backdrop fixed inset-0 z-[60] flex items-center justify-center bg-black/75 p-6 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t("composer.previewImage")}
        className="pragent-animate-modal relative max-h-full max-w-full"
        onClick={(event) => event.stopPropagation()}
      >
        <img
          src={`data:${image.mimeType};base64,${image.data}`}
          alt={image.name || "image"}
          className="max-h-[85vh] max-w-[90vw] rounded-xl object-contain shadow-2xl"
        />
        <Tooltip content={t("composer.closePreview")}>
          <button
            type="button"
            onClick={onClose}
            className="absolute -right-2 -top-2 grid h-7 w-7 place-items-center rounded-full bg-elevated text-tx-primary shadow-lg hover:bg-hover-solid"
            aria-label={t("composer.closePreview")}
          >
            <X className="h-4 w-4" />
          </button>
        </Tooltip>
      </div>
    </div>
  );
}
