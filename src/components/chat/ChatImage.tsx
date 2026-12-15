import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { ImageOff } from "lucide-react";
import { ImagePreviewModal } from "@/components/ui/ImagePreviewModal";
import { useI18n } from "@/lib/i18n";
import { copyImageOnContextMenu } from "@/lib/imageClipboard";

type Preview = { src: string; name: string };
const OpenImagePreview = createContext<((image: Preview) => void) | null>(null);

// Streaming rows are replaced when the reply finishes. Keep the open image independent of them.
export function ChatImagePreviewProvider({ children }: { children: ReactNode }) {
  const [preview, setPreview] = useState<Preview | null>(null);
  return (
    <OpenImagePreview.Provider value={setPreview}>
      {children}
      {preview && <ImagePreviewModal image={preview} onClose={() => setPreview(null)} />}
    </OpenImagePreview.Provider>
  );
}

interface ChatImageProps {
  source: string | (() => Promise<string>);
  alt: string;
  title?: string;
  thumbnail?: boolean;
}

export function ChatImage({ source, alt, title, thumbnail }: ChatImageProps) {
  const { t } = useI18n();
  const placeholder = useRef<HTMLSpanElement>(null);
  const [loaded, setLoaded] = useState<string>();
  const [failed, setFailed] = useState(false);
  const openPreview = useContext(OpenImagePreview);
  const src = typeof source === "string" ? source : loaded;

  // Native lazy loading only defers <img> decoding, not the IPC request for its bytes.
  useEffect(() => {
    if (typeof source === "string" || !placeholder.current) return;
    let active = true;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      observer.disconnect();
      source().then(
        (url) => { if (active) setLoaded(url); },
        () => { if (active) setFailed(true); }
      );
    }, { rootMargin: "240px" });
    observer.observe(placeholder.current);
    return () => {
      active = false;
      observer.disconnect();
    };
  }, [source]);

  if (failed || src === "") {
    return (
      <span className="inline-flex max-w-full items-center gap-1.5 text-xs text-tx-tertiary" title={t("image.loadFailed")}>
        <ImageOff className="size-4 shrink-0" aria-hidden />
        <span className="truncate">{alt || t("image.loadFailed")}</span>
      </span>
    );
  }
  const frame = thumbnail ? "h-24 w-36" : "my-2 max-w-full";
  if (!src) {
    return <span ref={placeholder} aria-label={t("common.loading")} role="status" className={`${frame} inline-block min-h-24 min-w-36 rounded-lg bg-hover`} />;
  }
  return (
    <button
      type="button"
      aria-label={alt ? t("files.previewImage", { name: alt }) : t("composer.previewImage")}
      aria-haspopup="dialog"
      title={title || t("imageCopy.hint")}
      className={`${frame} inline-flex max-w-full cursor-zoom-in items-center justify-center overflow-hidden rounded-lg border border-bd-strong/80 bg-surface align-middle hover:border-accent focus-visible:outline-2 focus-visible:outline-accent`}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        openPreview?.({ src, name: alt });
      }}
      onContextMenu={copyImageOnContextMenu}
    >
      <img
        src={src}
        alt={alt}
        loading="lazy"
        referrerPolicy="no-referrer"
        onError={() => setFailed(true)}
        className={thumbnail ? "size-full object-contain" : "max-h-[min(55vh,480px)] max-w-full object-contain"}
      />
    </button>
  );
}
