import type { ContentRequest, ContentResponse } from "./protocol.ts";
import type { createMarkdownEngine } from "./markdown.ts";

let markdown: ReturnType<typeof createMarkdownEngine> | undefined;
let operation = Promise.resolve();

// 同一窗口只运行一个内容任务。语法包和 WASM 直到第一次高亮才加载。
async function handleMessage(data: ContentRequest): Promise<void> {
  if (data.kind === "release") {
    markdown?.release(data.documentId);
    return;
  }
  const { id, kind, input } = data;
  try {
    let reply: ContentResponse;
    if (kind === "highlight") {
      const { computeHighlight } = await import("./highlight.ts");
      reply = { id, kind: "highlight", result: await computeHighlight(input) };
    } else {
      markdown ??= (await import("./markdown.ts")).createMarkdownEngine();
      reply = { id, kind, result: markdown.parse(input, id) };
    }
    self.postMessage(reply);
  } catch {
    self.postMessage({ id, kind: "failure" } satisfies ContentResponse);
  }
}

// release 也按消息顺序串行化，避免在延迟导入解析器期间重新保留已关闭文档。
self.onmessage = ({ data }: MessageEvent<ContentRequest>) => {
  operation = operation.then(() => handleMessage(data), () => handleMessage(data));
};
