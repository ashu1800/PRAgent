import React, { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight, Atom } from "lucide-react";
import { useI18n } from "@/lib/i18n";

interface ThinkingBlockProps {
  thinking: string;
  isStreaming?: boolean;
}

export const ThinkingBlock: React.FC<ThinkingBlockProps> = ({
  thinking,
  isStreaming = false,
}) => {
  const [expanded, setExpanded] = useState(isStreaming);
  const wasStreaming = useRef(isStreaming);
  const contentRef = useRef<HTMLDivElement>(null);
  const { t } = useI18n();

  useEffect(() => {
    if (isStreaming && !wasStreaming.current) {
      setExpanded(true);
    } else if (!isStreaming && wasStreaming.current) {
      setExpanded(false);
    }
    wasStreaming.current = isStreaming;
  }, [isStreaming]);

  useEffect(() => {
    if (isStreaming && expanded && contentRef.current) {
      contentRef.current.scrollTop = contentRef.current.scrollHeight;
    }
  }, [thinking, isStreaming, expanded]);

  if (!thinking.trim() && !isStreaming) return null;

  return (
    <div className="my-0.5 flex flex-col">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex items-center gap-1.5 py-0.5 px-1 -mx-1 rounded-lg text-[13px] leading-[24px] hover:bg-hover transition-colors self-start cursor-pointer"
        aria-expanded={expanded}
      >
        <Atom
          className={`w-3.5 h-3.5 shrink-0 ${
            isStreaming ? "text-accent animate-spin" : "text-accent/80"
          }`}
        />
        <span className={isStreaming ? "text-accent font-medium" : "text-accent/90"}>
          {isStreaming
            ? t("thinking.streaming", { count: thinking.length })
            : t("thinking.done", { count: thinking.length })}
        </span>
        <span className="text-tx-muted">
          {expanded ? (
            <ChevronDown className="w-3.5 h-3.5" />
          ) : (
            <ChevronRight className="w-3.5 h-3.5" />
          )}
        </span>
      </button>

      {expanded && (
        <div
          ref={contentRef}
          className="mt-1 mb-1.5 ml-[10px] pl-3 border-l-[0.5px] border-bd-strong text-[12.5px] text-tx-secondary whitespace-pre-wrap leading-relaxed max-h-72 overflow-y-auto"
        >
          {thinking || "..."}
        </div>
      )}
    </div>
  );
};
