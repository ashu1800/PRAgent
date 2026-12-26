import { useMemo, useState } from "react";
import { ChevronRight, Images } from "lucide-react";
import { ChatImage, useOpenImagePreview } from "@/components/chat/ChatImage";
import type { PreviewImageItem } from "@/components/ui/ImagePreviewModal";
import { Collapse } from "@/components/ui/Collapse";
import { extractFileName } from "@/lib/filePresentation";
import { useI18n } from "@/lib/i18n";
import { toImageDataUrl } from "@/lib/imageData";
import { markUserLayoutIntent } from "@/lib/layoutIntent";
import { api } from "@/lib/tauri";
import { useSessionStore } from "@/stores/useSessionStore";
import type { ToolResultContentPart } from "@/types/ipc";
import type { ToolCardProps } from "./ToolCard";

type ImagePart = Extract<ToolResultContentPart, { type: "image" }>;
// The cache lives only as long as the corresponding session content part.
const cachedImages = new WeakMap<ImagePart, Promise<string>>();

export function loadToolImage(
  part: ImagePart,
  entryId: string | undefined,
  index: number,
  sessionId: string | undefined
): Promise<string> {
  if (part.data) return Promise.resolve(toImageDataUrl(part));
  if (!sessionId || !entryId) return Promise.reject(new Error("Missing tool image context"));
  let image = cachedImages.get(part);
  if (!image) {
    image = api.sessionGetToolImage(sessionId, entryId, index)
      .then((data) => toImageDataUrl({ data, mimeType: part.mimeType }))
      .catch((error) => {
        cachedImages.delete(part);
        throw error;
      });
    cachedImages.set(part, image);
  }
  return image;
}

function ToolImage({ part, entryId, index, alt, onOpen }: {
  part: ImagePart;
  entryId?: string;
  index: number;
  alt: string;
  onOpen?: () => void;
}) {
  const sessionId = useSessionStore((s) => s.current?.sessionId);
  const source = useMemo(() => {
    if (part.data) return toImageDataUrl(part);
    if (!sessionId || !entryId) return "";
    return () => loadToolImage(part, entryId, index, sessionId);
  }, [part, sessionId, entryId, index]);
  return <ChatImage source={source} alt={alt} thumbnail onOpen={onOpen} />;
}

export function ToolResultImages({ calls }: { calls: ToolCardProps[] }) {
  const [open, setOpen] = useState(true);
  const { t } = useI18n();
  const sessionId = useSessionStore((s) => s.current?.sessionId);
  const openPreview = useOpenImagePreview();
  const images = useMemo(
    () => calls.flatMap((call) => call.resultContent?.flatMap((part, index) =>
      part.type === "image" ? [{ call, part, index }] : []
    ) ?? []),
    [calls]
  );
  const galleryItems = useMemo<PreviewImageItem[]>(
    () =>
      images.map(({ call, part, index }, position) => {
        const path = call.argumentsObj.path;
        const baseName = typeof path === "string" ? extractFileName(path) : call.toolName;
        const name = images.length > 1 ? `${baseName} · ${position + 1}` : baseName;
        return part.data
          ? { name, src: toImageDataUrl(part) }
          : {
              name,
              cacheKey: `${call.resultEntryId ?? call.toolCallId}:${index}`,
              load: () => loadToolImage(part, call.resultEntryId, index, sessionId),
            };
      }),
    [images, sessionId]
  );
  if (!images.length) return null;
  return (
    <div className="my-1 flex min-w-0 flex-col">
      <button
        type="button"
        aria-expanded={open}
        className="flex cursor-pointer items-center gap-1.5 self-start rounded py-1 text-[13px] text-tx-tertiary hover:text-tx-primary"
        onClick={() => {
          markUserLayoutIntent();
          setOpen(!open);
        }}
      >
        <Images className="size-3.5" aria-hidden />
        {t("image.toolResults", { count: images.length })}
        <ChevronRight className={`pragent-process-chevron size-3.5 ${open ? "rotate-90" : ""}`} aria-hidden="true" />
      </button>
      <Collapse open={open}>
        <div className="flex flex-wrap gap-2 py-1">
          {images.map(({ call, part, index }, position) => (
            <ToolImage
              key={`${call.resultEntryId ?? call.toolCallId}:${index}`}
              part={part}
              entryId={call.resultEntryId}
              index={index}
              alt={galleryItems[position]?.name ?? call.toolName}
              onOpen={() =>
                openPreview?.(galleryItems[position], { items: galleryItems, index: position })
              }
            />
          ))}
        </div>
      </Collapse>
    </div>
  );
}
