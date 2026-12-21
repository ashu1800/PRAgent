import type { Element, Root } from "hast";

export type TaskPriority = "visible" | "normal" | "background";
export interface TaskOptions {
  signal?: AbortSignal;
  priority?: TaskPriority | (() => TaskPriority);
}

export interface HighlightInput {
  code: string;
  lang: string;
  themeName: string;
  surface: "chat" | "preview";
}

export interface MarkdownInput {
  documentId: number;
  // 只在双方均确认上一版时发送增量。零代表全量或内容替换。
  base: number;
  delta: string;
  streaming: boolean;
}

export type MarkdownPatch =
  | { kind: "tree"; tree: Root }
  | { kind: "rows"; keep: number; rows: Element[] }
  | { kind: "reset" };

export type ContentTask =
  | { kind: "markdown"; input: MarkdownInput }
  | { kind: "highlight"; input: HighlightInput };
export type ContentRequest = (ContentTask & { id: number }) | { kind: "release"; documentId: number };
export type ContentResponse = { id: number } & (
  | { kind: "markdown"; result: MarkdownPatch }
  | { kind: "highlight"; result: string | null }
  | { kind: "failure" }
);
