import type { Element, Root } from "hast";
import type { MarkdownPatch } from "./protocol.ts";

/** 只复制表格到根的路径，不遍历已经确认的旧行。 */
export function applyMarkdownPatch(
  previous: Root | undefined,
  patch: Exclude<MarkdownPatch, { kind: "reset" }>
): Root {
  if (patch.kind === "tree") return patch.tree;
  if (!previous) throw new Error("表格补丁缺少上一版语法树");
  const table = previous.children[previous.children.length - 1];
  if (table?.type !== "element" || table.tagName !== "table") throw new Error("末尾不是表格");
  const [head, body] = table.children;
  const oldRows = body?.type === "element" ? body.children : [];
  const { keep, rows } = patch;
  if (!Number.isInteger(keep) || keep < 0 || keep > oldRows.length) throw new RangeError("表格行号越界");
  if (rows.some((row) => row.tagName !== "tr")) throw new Error("补丁包含非表格行");
  if (keep === oldRows.length && !rows.length) return previous;

  const children = oldRows.slice(0, keep).concat(rows);
  const tbody: Element = { type: "element", tagName: "tbody", properties: {}, children };
  const nextTable: Element = { ...table, children: children.length ? [head, tbody] : [head] };
  return { ...previous, children: [...previous.children.slice(0, -1), nextTable] };
}
