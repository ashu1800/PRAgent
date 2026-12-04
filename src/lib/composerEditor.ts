const FILE_ATTRIBUTE = "data-composer-file";

export const formatComposerFileReference = (path: string) => `@"${path}"`;

function draftNodes(doc: Document, value: string) {
  const fragment = doc.createDocumentFragment();
  const appendText = (text: string) => {
    text.split("\n").forEach((line, i) => {
      if (i) fragment.append(doc.createElement("br"));
      if (line) fragment.append(line);
    });
  };

  // 只折叠完整的引号引用，边界与发送时的 @ 引用规则保持一致。
  const references = /(^|[\s([{,'"])@"([^"\r\n]+)"/gu;
  let end = 0;
  for (const match of value.matchAll(references)) {
    const [, prefix, path] = match;
    if (!path.trim()) continue;
    appendText(value.slice(end, match.index! + prefix.length));
    const token = doc.createElement("span");
    token.contentEditable = "false";
    token.setAttribute(FILE_ATTRIBUTE, path);
    token.title = path;
    const trimmed = path.replace(/[\\/]+$/, "");
    token.textContent = trimmed.split(/[\\/]/).pop() || path;
    fragment.append(token);
    end = match.index! + match[0].length;
  }
  appendText(value.slice(end));
  return fragment;
}

function readNodes(root: Node, omitCaretBreak: boolean): string {
  const lines: string[] = [];
  let line: string | null = null;
  for (const child of root.childNodes) {
    const atEnd = omitCaretBreak && child === root.lastChild;
    const el = child.nodeType === Node.ELEMENT_NODE ? child as HTMLElement : null;
    if (el?.tagName === "DIV" || el?.tagName === "P") {
      if (line !== null) lines.push(line);
      lines.push(readNodes(el, true));
      line = null;
      continue;
    }
    const path = el?.getAttribute(FILE_ATTRIBUTE);
    let value = "";
    if (path != null) value = formatComposerFileReference(path);
    else if (child.nodeType === Node.TEXT_NODE) {
      const text = child.nodeValue ?? "";
      value = atEnd && text.endsWith("\n") ? text.slice(0, -1) : text;
    } else if (el?.tagName === "BR") value = atEnd ? "" : "\n";
    else if (el) value = readNodes(el, atEnd);
    line = (line ?? "") + value;
  }
  if (line !== null) lines.push(line);
  return lines.join("\n");
}

export function readComposerEditor(editor: HTMLElement) {
  // 末尾的占位换行是 WebView 为光标保留的空行，不属于草稿。
  return readNodes(editor, true);
}

export function getComposerRange(editor: HTMLElement) {
  const selection = editor.ownerDocument.getSelection();
  if (!selection?.rangeCount) return null;
  const range = selection.getRangeAt(0);
  return editor.contains(range.startContainer) && editor.contains(range.endContainer)
    ? range : null;
}

export function getComposerOffsets(editor: HTMLElement, range: Range, length: number) {
  const prefix = editor.ownerDocument.createRange();
  prefix.selectNodeContents(editor);
  prefix.setEnd(range.endContainer, range.endOffset);
  const end = Math.min(readNodes(prefix.cloneContents(), false).length, length);
  if (range.collapsed) return { start: end, end };
  prefix.setEnd(range.startContainer, range.startOffset);
  return { start: Math.min(readNodes(prefix.cloneContents(), false).length, end), end };
}

function resolveCaretPoint(root: Node, targetOffset: number): { node: Node; offset: number } | null {
  let remaining = Math.max(0, targetOffset);
  const children = Array.from(root.childNodes);
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i];
    if (child.nodeType === Node.TEXT_NODE) {
      const len = (child.nodeValue ?? "").length;
      if (remaining <= len) return { node: child, offset: remaining };
      remaining -= len;
      continue;
    }
    const el = child.nodeType === Node.ELEMENT_NODE ? (child as HTMLElement) : null;
    if (!el) continue;
    const path = el.getAttribute(FILE_ATTRIBUTE);
    if (path != null) {
      const len = formatComposerFileReference(path).length;
      if (remaining === 0) return { node: root, offset: i };
      if (remaining <= len) return { node: root, offset: i + 1 };
      remaining -= len;
      continue;
    }
    if (el.tagName === "BR") {
      if (remaining === 0) return { node: root, offset: i };
      if (remaining === 1) return { node: root, offset: i + 1 };
      remaining -= 1;
    }
  }
  return null;
}

export function replaceComposerEditor(editor: HTMLElement, value: string, caretOffset?: number) {
  const doc = editor.ownerDocument;
  const fragment = draftNodes(doc, value);
  if (value.endsWith("\n")) fragment.append(doc.createElement("br"));
  editor.replaceChildren(fragment);
  if (doc.activeElement === editor) {
    const sel = doc.getSelection();
    if (!sel) return;
    if (caretOffset !== undefined) {
      const point = resolveCaretPoint(editor, caretOffset);
      if (point) {
        sel.collapse(point.node, point.offset);
        return;
      }
    }
    sel.collapse(editor, editor.childNodes.length - Number(value.endsWith("\n")));
  }
}

export function insertComposerText(editor: HTMLElement, value: string) {
  if (!value) return;
  const doc = editor.ownerDocument;
  const range = getComposerRange(editor);
  if (!range) return;
  const normalized = value.replace(/\r\n?/g, "\n");
  // HTML 只从文本节点和自建的文件引用生成，且通过编辑命令保留原生撤销历史。
  const buffer = doc.createElement("div");
  buffer.append(draftNodes(doc, normalized));
  if (normalized.endsWith("\n")) {
    const current = readComposerEditor(editor);
    if (getComposerOffsets(editor, range, current.length).end === current.length) {
      buffer.append(doc.createElement("br"));
    }
  }
  doc.execCommand("insertHTML", false, buffer.innerHTML);
}
