import { openSharedImage } from "@/lib/viewTransition";
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { ImageOff } from "lucide-react";
import { ImagePreviewModal, type PreviewImageItem } from "@/components/ui/ImagePreviewModal";
import { useI18n } from "@/lib/i18n";
import { copyImageOnContextMenu } from "@/lib/imageClipboard";
import { useImagePreviewStore } from "@/stores/useImagePreviewStore";

export interface ChatImagePreviewGallery {
  items: PreviewImageItem[];
  index: number;
}
type OpenImagePreview = ((image: PreviewImageItem, gallery?: ChatImagePreviewGallery) => void) | null;
const OpenImagePreview = createContext<OpenImagePreview>(null);

export function useOpenImagePreview(): OpenImagePreview {
  return useContext(OpenImagePreview);
}

// Streaming rows are replaced when the reply finishes. Keep the open image independent of them.
export function ChatImagePreviewProvider({ children }: { children: ReactNode }) {
  const gallery = useImagePreviewStore((s) => s.gallery);
  const setIndex = useImagePreviewStore((s) => s.setIndex);
  const close = useImagePreviewStore((s) => s.close);
  const openPreview = useCallback((image: PreviewImageItem, group?: ChatImagePreviewGallery) => {
    useImagePreviewStore
      .getState()
      .openGallery(group ? group.items : [image], group ? group.index : 0);
  }, []);
  return (
    <OpenImagePreview.Provider value={openPreview}>
      {children}
      {gallery && (
        <ImagePreviewModal
          gallery={{ items: gallery.items, index: gallery.index, onIndexChange: setIndex }}
          onClose={close}
        />
      )}
    </OpenImagePreview.Provider>
  );
}

interface ChatImageProps {
  source: string | (() => Promise<string>);
  alt: string;
  title?: string;
  thumbnail?: boolean;
  onOpen?: () => void;
}

export function ChatImage({ source, alt, title, thumbnail, onOpen }: ChatImageProps) {
  const { t } = useI18n();
  const [placeholder, setPlaceholder] = useState<HTMLSpanElement | null>(null);
  const [loaded, setLoaded] = useState<string>();
  const [failed, setFailed] = useState(false);
  const [imgLoaded, setImgLoaded] = useState(false);
  const openPreview = useContext(OpenImagePreview);
  const src = typeof source === "string" ? source : loaded;

  useEffect(() => {
    setImgLoaded(false);
  }, [src]);

  useEffect(() => {
    setLoaded(undefined);
    setFailed(false);
  }, [source]);

  // Native lazy loading only defers <img> decoding, not the IPC request for its bytes.
  useEffect(() => {
    if (typeof source === "string" || !placeholder || src) return;
    const target = placeholder;
    let active = true;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      observer.disconnect();
      source().then(
        (url) => { if (active) { setLoaded(url); setFailed(false); } },
        () => { if (active) setFailed(true); }
      );
    }, { rootMargin: "240px" });
    observer.observe(target);
    return () => {
      active = false;
      observer.disconnect();
    };
  }, [source, placeholder, src]);

  if (failed || src === "") {
    return (
      <span ref={setPlaceholder} className="inline-flex max-w-full items-center gap-1.5 text-xs text-tx-tertiary" title={t("image.loadFailed")}>
        <ImageOff className="size-4 shrink-0" aria-hidden />
        <span className="truncate">{alt || t("image.loadFailed")}</span>
      </span>
    );
  }
  const frame = thumbnail ? "h-24 w-36" : "my-2 max-w-full";
  if (!src) {
    return <span ref={setPlaceholder} aria-label={t("common.loading")} role="status" className={`${frame} pragent-skeleton inline-block min-h-24 min-w-36 rounded-lg`} />;
  }
  return (
    <button
      type="button"
      aria-label={alt ? t("files.previewImage", { name: alt }) : t("composer.previewImage")}
      aria-haspopup="dialog"
      title={title || t("imageCopy.hint")}
      className={`${frame} inline-flex max-w-full cursor-zoom-in items-center justify-center overflow-hidden rounded-lg border border-bd-strong/80 bg-surface align-middle transition-colors hover:border-accent focus-visible:outline-2 focus-visible:outline-accent`}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        openSharedImage(event.currentTarget, () => {
          if (onOpen) onOpen();
          else openPreview?.({ src, name: alt });
        });
      }}
      onContextMenu={copyImageOnContextMenu}
    >
      <img
        ref={(el) => {
          if (el?.complete && el.naturalWidth > 0 && !imgLoaded) setImgLoaded(true);
        }}
        src={src}
        alt={alt}
        loading="lazy"
        referrerPolicy="no-referrer"
        onLoad={() => setImgLoaded(true)}
        onError={() => setFailed(true)}
        className={`${thumbnail ? "size-full object-contain" : "max-h-[min(55vh,480px)] max-w-full object-contain"} transition-opacity duration-[var(--ui-dur-snap)] ease-[var(--ui-ease-out)] ${imgLoaded ? "opacity-100" : "opacity-0"}`}
      />
    </button>
  );
}
