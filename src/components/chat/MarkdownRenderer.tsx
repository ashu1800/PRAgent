import React, { Suspense, lazy, memo } from "react";
import type { MarkdownRendererProps } from "./MarkdownRendererImpl";

const LazyMarkdownRenderer = lazy(() =>
  import("./MarkdownRendererImpl").then((module) => ({ default: module.MarkdownRenderer }))
);

export const MarkdownRenderer: React.FC<MarkdownRendererProps> = memo(
  ({ content, streaming = false }) => (
    <Suspense
      fallback={
        <div
          className="prose-dsh text-tx-primary text-[length:var(--dsw-font-size-base)] leading-[calc(var(--dsw-font-size-base)+9px)] break-words whitespace-pre-wrap"
          data-markdown-pending
        >
          {content}
        </div>
      }
    >
      <LazyMarkdownRenderer content={content} streaming={streaming} />
    </Suspense>
  )
);

MarkdownRenderer.displayName = "MarkdownRenderer";
