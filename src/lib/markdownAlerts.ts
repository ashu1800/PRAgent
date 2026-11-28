export type GithubAlertKind = "NOTE" | "TIP" | "IMPORTANT" | "WARNING" | "CAUTION";

export interface MdastNode {
  type: string;
  value?: string;
  children?: MdastNode[];
  data?: {
    hProperties?: Record<string, unknown>;
    [key: string]: unknown;
  };
}

const ALERT_MARKER_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]*\r?\n|[ \t]+|$)/i;

export function parseAlertMarker(
  text: string
): { kind: GithubAlertKind; rest: string } | null {
  const match = ALERT_MARKER_RE.exec(text);
  if (!match) return null;
  const kind = match[1].toUpperCase() as GithubAlertKind;
  const rest = text.slice(match[0].length);
  return { kind, rest };
}

function transformAlertBlockquote(node: MdastNode): void {
  if (!node.children || node.children.length === 0) return;
  const firstChild = node.children[0];
  if (!firstChild || firstChild.type !== "paragraph" || !firstChild.children?.length) return;

  const firstInline = firstChild.children[0];
  if (!firstInline || firstInline.type !== "text" || typeof firstInline.value !== "string") {
    return;
  }

  const parsed = parseAlertMarker(firstInline.value);
  if (!parsed) return;

  if (parsed.rest.length > 0) {
    firstInline.value = parsed.rest;
  } else {
    firstChild.children.shift();
    while (
      firstChild.children.length > 0 &&
      (firstChild.children[0].type === "break" ||
        (firstChild.children[0].type === "text" &&
          typeof firstChild.children[0].value === "string" &&
          firstChild.children[0].value.trim() === ""))
    ) {
      firstChild.children.shift();
    }
    if (firstChild.children.length === 0) {
      node.children.shift();
    }
  }

  node.data = node.data ?? {};
  node.data.hProperties = {
    ...(node.data.hProperties ?? {}),
    "data-github-alert": parsed.kind,
  };
}

export function applyGithubAlertsAst(tree: MdastNode): void {
  const walk = (node: MdastNode) => {
    if (node.type === "blockquote") {
      transformAlertBlockquote(node);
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
 * Remark plugin that transforms GitHub-style `[!NOTE]`, `[!TIP]`, `[!IMPORTANT]`,
 * `[!WARNING]`, and `[!CAUTION]` blockquotes and preserves all nested inline Markdown.
 */
export function remarkGithubAlerts() {
  return (tree: MdastNode) => {
    applyGithubAlertsAst(tree);
  };
}
