import { useMemo, useState } from "react";
import { ChevronDown, ChevronRight, Images } from "lucide-react";
import { ChatImage } from "@/components/chat/ChatImage";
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

function ToolImage({ part, entryId, index, alt }: {
  part: ImagePart;
  entryId?: string;
  index: number;
  alt: string;
}) {
  const sessionId = useSessionStore((s) => s.current?.sessionId);
  const source = useMemo(() => {
    if (part.data) return toImageDataUrl(part);
    if (!sessionId || !entryId) return "";
    return () => {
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
    };
  }, [part, sessionId, entryId, index]);
  return <ChatImage source={source} alt={alt} thumbnail />;
}

export function ToolResultImages({ calls }: { calls: ToolCardProps[] }) {
  const [open, setOpen] = useState(true);
  const { t } = useI18n();
  const images = calls.flatMap((call) => call.resultContent?.flatMap((part, index) =>
    part.type === "image" ? [{ call, part, index }] : []
  ) ?? []);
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
        {open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
      </button>
      <Collapse open={open}>
        <div className="flex flex-wrap gap-2 py-1">
          {images.map(({ call, part, index }, position) => {
            const path = call.argumentsObj.path;
            const name = typeof path === "string" ? extractFileName(path) : call.toolName;
            return (
              <ToolImage
                key={`${call.resultEntryId ?? call.toolCallId}:${index}`}
                part={part}
                entryId={call.resultEntryId}
                index={index}
                alt={images.length > 1 ? `${name} · ${position + 1}` : name}
              />
            );
          })}
        </div>
      </Collapse>
    </div>
  );
}
