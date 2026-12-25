import React, { Suspense, lazy, memo } from "react";
import { useSmoothStreamText } from "@/lib/useSmoothStreamText";
import { useAppStore } from "@/stores/useAppStore";
import type { MarkdownRendererProps } from "./MarkdownRendererImpl";

const LazyMarkdownRenderer = lazy(() =>
  import("./MarkdownRendererImpl").then((module) => ({ default: module.MarkdownRenderer }))
);

function renderMarkdown(props: MarkdownRendererProps, visible = props.content, aurora = false) {
  return (
    <Suspense
      fallback={
        <div
          className="prose-dsh text-tx-primary text-[length:var(--dsw-font-size-base)] break-words whitespace-pre-wrap"
          style={{ lineHeight: "calc(var(--dsw-font-size-base) + 10px)" }}
          data-markdown-pending
        >
          {visible}
        </div>
      }
    >
      <LazyMarkdownRenderer {...props} content={visible} aurora={aurora} />
    </Suspense>
  );
}

type RenderProps = MarkdownRendererProps & { revealPending?: boolean };

function StreamingMarkdown({ revealPending = true, ...props }: RenderProps) {
  const aurora = useAppStore((s) => s.experience.palettePreset === "aurora");
  const revealEnabled = useAppStore((s) => s.experience.chatRevealEnabled);
  // 关闭“流式输出逐字渐显”时直接跟随模型输出，不再逐帧平滑。
  // 首次加载 Markdown 时，临时文本与正式内容共用游标，避免先显示整包再退回开头。
  const visible = useSmoothStreamText(props.content, revealEnabled && revealPending, aurora, undefined, true);
  return renderMarkdown(props, visible, aurora);
}

export const MarkdownRenderer: React.FC<RenderProps> = memo((props) =>
  props.streaming ? <StreamingMarkdown {...props} /> : renderMarkdown(props)
);

MarkdownRenderer.displayName = "MarkdownRenderer";
