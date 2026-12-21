import { isMarkdownFileRef, isProbableInlineFileCode, stripFileLocationSuffix } from "./filePresentation.ts";
import type { MdastNode } from "./markdownAlerts.ts";

const DOMAIN_TLDS = new Set([
  "com",
  "org",
  "net",
  "io",
  "dev",
  "ai",
  "co",
  "cn",
  "edu",
  "gov",
  "app",
  "me",
  "tv",
  "xyz",
  "info",
]);

const BARE_MD_PATH_RE =
  /(?:[A-Za-z]:[\\/]|\\\\[^\\/\s]+[\\/]|\/)?(?:\.\.?[\\/])?(?:[A-Za-z0-9_.\-\u4e00-\u9fa5]+[\\/])*[A-Za-z0-9_.\-\u4e00-\u9fa5]+\.mdx?(?:(?:#L?\d+(?:-L?\d+)?)|(?::\d+(?::\d+)?(?:-\d+(?::\d+)?)?))?(?![A-Za-z0-9_/\\]|(?:\.[A-Za-z0-9_]))/g;

const VALID_BEFORE_CHAR_RE = /^[\s(（[【「『《<+/,，:：;；、=|]$/;

const BLOCK_INLINE_CONTAINERS = new Set(["paragraph", "heading", "tableCell"]);
const SKIP_CONTAINERS = new Set(["code", "html", "yaml", "toml", "definition"]);

function countParensDelta(text: string, depth: number): number {
  let next = depth;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "(" || ch === "（") next += 1;
    else if ((ch === ")" || ch === "）") && next > 0) next -= 1;
  }
  return next;
}

function isLikelyDomainPath(token: string): boolean {
  const clean = stripFileLocationSuffix(token).replace(/\\/g, "/");
  const slashIdx = clean.indexOf("/");
  if (slashIdx <= 0) return false;
  const host = clean.slice(0, slashIdx).toLowerCase();
  const dotIdx = host.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx === host.length - 1) return false;
  return DOMAIN_TLDS.has(host.slice(dotIdx + 1));
}

function isCandidateMdToken(text: string, start: number, token: string): boolean {
  if (!isMarkdownFileRef(token) || !isProbableInlineFileCode(token)) return false;
  if (isLikelyDomainPath(token)) return false;
  if (start > 0) {
    const prev = text[start - 1];
    if (!VALID_BEFORE_CHAR_RE.test(prev)) return false;
    if (token.startsWith("/") && prev === "/") return false;
    const beforeSlice = text.slice(
      Math.max(0, start - 96),
      start + (token.startsWith("/") ? 1 : 0)
    );
    if (/[A-Za-z][A-Za-z0-9+.-]*:\/\/\S*$/.test(beforeSlice)) return false;
  }
  return true;
}

function markInParens(node: MdastNode): void {
  node.data = node.data ?? {};
  node.data.hProperties = {
    ...(node.data.hProperties ?? {}),
    "data-in-parens": "true",
  };
}

function splitTextNode(
  text: string,
  initialDepth: number
): { nodes: MdastNode[] | null; endDepth: number } {
  // 大段无路径正文只需维护括号深度，避免在长单词的每个字符处尝试匹配路径。
  if (!text.includes(".md")) return { nodes: null, endDepth: countParensDelta(text, initialDepth) };
  BARE_MD_PATH_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  let cursor = 0;
  let parenCursor = 0;
  let depth = initialDepth;
  let out: MdastNode[] | null = null;

  while ((match = BARE_MD_PATH_RE.exec(text)) !== null) {
    const token = match[0];
    const start = match.index;
    depth = countParensDelta(text.slice(parenCursor, start), depth);
    parenCursor = start + token.length;

    if (!isCandidateMdToken(text, start, token)) {
      depth = countParensDelta(token, depth);
      continue;
    }

    if (!out) out = [];
    if (start > cursor) {
      out.push({ type: "text", value: text.slice(cursor, start) });
    }
    const linkNode: MdastNode & { url?: string } = {
      type: "link",
      url: token,
      children: [{ type: "text", value: token }],
    };
    if (depth > 0) {
      markInParens(linkNode);
    }
    out.push(linkNode);
    cursor = start + token.length;
    depth = countParensDelta(token, depth);
  }

  if (!out) {
    return { nodes: null, endDepth: countParensDelta(text, initialDepth) };
  }

  if (cursor < text.length) {
    depth = countParensDelta(text.slice(parenCursor), depth);
    out.push({ type: "text", value: text.slice(cursor) });
  }
  return { nodes: out, endDepth: depth };
}

function walkInlineChildren(children: MdastNode[], initialDepth: number, insideLink: boolean): number {
  let depth = initialDepth;
  const nextChildren: MdastNode[] = [];
  let changed = false;

  for (const child of children) {
    if (child.type === "text" && typeof child.value === "string") {
      if (insideLink) {
        depth = countParensDelta(child.value, depth);
        nextChildren.push(child);
      } else {
        const { nodes, endDepth } = splitTextNode(child.value, depth);
        depth = endDepth;
        if (nodes) {
          nextChildren.push(...nodes);
          changed = true;
        } else {
          nextChildren.push(child);
        }
      }
      continue;
    }

    if (child.type === "inlineCode" && typeof child.value === "string") {
      if (!insideLink && depth > 0 && isMarkdownFileRef(child.value) && isProbableInlineFileCode(child.value)) {
        markInParens(child);
      }
      depth = countParensDelta(child.value, depth);
      nextChildren.push(child);
      continue;
    }

    if (child.type === "link" || child.type === "linkReference") {
      const url = typeof (child as MdastNode & { url?: string }).url === "string"
        ? (child as MdastNode & { url?: string }).url!
        : "";
      if (depth > 0 && url && isMarkdownFileRef(url)) {
        markInParens(child);
      }
      if (Array.isArray(child.children)) {
        depth = walkInlineChildren(child.children, depth, true);
      }
      nextChildren.push(child);
      continue;
    }

    if (Array.isArray(child.children)) {
      depth = walkInlineChildren(child.children, depth, insideLink);
    }
    nextChildren.push(child);
  }

  if (changed) {
    children.splice(0, children.length, ...nextChildren);
  }
  return depth;
}

export function applyMarkdownFileLinksAst(tree: MdastNode): void {
  const walk = (node: MdastNode) => {
    if (SKIP_CONTAINERS.has(node.type)) return;
    if (BLOCK_INLINE_CONTAINERS.has(node.type) && Array.isArray(node.children)) {
      walkInlineChildren(node.children, 0, false);
      return;
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        walk(child);
      }
    }
  };
  walk(tree);
}

/**
 * Remark plugin that turns bare `.md`/`.mdx` references in prose into clickable local links
 * and annotates `.md`/`.mdx` references inside parentheses with `data-in-parens="true"`.
 */
export function remarkMarkdownFileLinks() {
  return (tree: MdastNode) => {
    applyMarkdownFileLinksAst(tree);
  };
}
