export interface ParsedAttachedFile {
  path: string;
  note?: string;
  body: string;
}

export type UserFileReferenceSegment =
  | { type: "text"; text: string }
  | { type: "file"; path: string; label: string };

export type UserTextSegment =
  | { type: "text"; text: string }
  | { type: "link"; label: string; href: string }
  | { type: "file"; path: string; label: string };

export interface UserImageItem {
  data: string;
  mimeType: string;
  sourceIndex: number;
}

export interface UserTextBlockItem {
  prompt: string;
  files: ParsedAttachedFile[];
  sourceIndex: number;
}

export type UserBubbleGroup =
  | { kind: "images"; images: UserImageItem[] }
  | { kind: "text"; block: UserTextBlockItem };

export type RawUserContentPart =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

function unescapeAttr(s: string): string {
  return s.replace(/&quot;/g, '"').replace(/&amp;/g, "&");
}

/**
 * Splits `<attached_files>` metadata appended by file-reference expansion from the visible user prompt.
 */
export function splitAttachedFiles(raw: string): { prompt: string; files: ParsedAttachedFile[] } {
  const marker = "\n\n<attached_files>\n";
  const endMarker = "\n</attached_files>";
  const trimmedEnd = raw.trimEnd();
  const start = trimmedEnd.lastIndexOf(marker);
  if (start < 0 || !trimmedEnd.endsWith(endMarker)) {
    return { prompt: raw, files: [] };
  }
  const end = trimmedEnd.length - endMarker.length;
  if (end <= start + marker.length) {
    return { prompt: raw, files: [] };
  }

  const prompt = trimmedEnd.slice(0, start);
  const inner = trimmedEnd.slice(start + marker.length, end);
  const files: ParsedAttachedFile[] = [];

  // Parse sequentially with end-boundary lookahead so literal "\n</file>" inside code won't split prematurely.
  const entryRe =
    /(?:^|\n)<file\s+([^>\n]+?)(?:\s*\/>|>\n([\s\S]*?)\n<\/file>(?=\n<file\s|$))/g;

  let m: RegExpExecArray | null;
  while ((m = entryRe.exec(inner)) !== null) {
    const attrs = m[1];
    const pathMatch = /\bpath="([^"]+)"/.exec(attrs);
    if (!pathMatch) continue;
    const noteMatch = /\b(?:kind|note)="([^"]+)"/.exec(attrs);
    files.push({
      path: unescapeAttr(pathMatch[1]),
      note: noteMatch?.[1] ? unescapeAttr(noteMatch[1]) : undefined,
      body: m[2] ?? "",
    });
  }

  if (files.length === 0) {
    return { prompt: raw, files: [] };
  }
  return { prompt, files };
}

export function isSafeUserLinkUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return (
      parsed.protocol === "https:" ||
      parsed.protocol === "http:" ||
      parsed.protocol === "mailto:"
    );
  } catch {
    return false;
  }
}

const TRAILING_PUNCT_RE = /[.,;:!?'"”’>)}\]，。；！？：、》】」』]$/;

function countChar(str: string, ch: string): number {
  let n = 0;
  for (let i = 0; i < str.length; i += 1) {
    if (str[i] === ch) n += 1;
  }
  return n;
}

function trimTrailingUrlPunctuation(raw: string): { url: string; trailing: string } {
  let url = raw;
  let trailing = "";
  while (url.length > 0 && TRAILING_PUNCT_RE.test(url)) {
    const last = url[url.length - 1];
    if (last === ")" && countChar(url, "(") >= countChar(url, ")")) break;
    if (last === "]" && countChar(url, "[") >= countChar(url, "]")) break;
    if (last === "}" && countChar(url, "{") >= countChar(url, "}")) break;
    trailing = last + trailing;
    url = url.slice(0, -1);
  }
  return { url, trailing };
}

const USER_LINK_TOKEN_RE =
  /\[([^\]\r\n]+)\]\((https?:\/\/[^\s<>()]+(?:\([^\s<>()]*\)[^\s<>()]*)*)\)|<(https?:\/\/[^\s<>]+)>|https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+|(^|[\s([{<"'“‘（【《「『\u4e00-\u9fff])(www\.[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+(?::\d+)?(?:\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]*)?)/g;

const USER_FILE_REFERENCE_RE = /(^|[\s([{,'"])@"([^"\r\n]+)"/gu;

export function referencedFileName(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  return trimmed.split(/[\\/]/).pop() || path;
}

/**
 * Splits user prompt text into plain text and `@"path"` file references.
 * Boundary and quoting match the composer's folded file references.
 */
export function parseUserFileReferenceSegments(input: string): UserFileReferenceSegment[] {
  if (!input) return [];
  const segments: UserFileReferenceSegment[] = [];
  let cursor = 0;

  const pushText = (text: string) => {
    if (!text) return;
    const prev = segments[segments.length - 1];
    if (prev && prev.type === "text") {
      prev.text += text;
    } else {
      segments.push({ type: "text", text });
    }
  };

  for (const match of input.matchAll(USER_FILE_REFERENCE_RE)) {
    const start = match.index ?? 0;
    const prefix = match[1];
    const path = match[2];
    if (!path.trim()) continue;
    const fileStart = start + prefix.length;
    if (fileStart > cursor) {
      pushText(input.slice(cursor, fileStart));
    }
    segments.push({ type: "file", path, label: referencedFileName(path) });
    cursor = start + match[0].length;
  }

  if (cursor < input.length) {
    pushText(input.slice(cursor));
  }
  return segments;
}

/** Replaces `@"path"` references with their displayed filename (for plain-text attributes/inputs). */
export function stripUserFileReferences(input: string): string {
  if (!input || !input.includes('@"')) return input;
  return parseUserFileReferenceSegments(input)
    .map((segment) => (segment.type === "file" ? segment.label : segment.text))
    .join("");
}

function parseUserLinkSegments(input: string): UserTextSegment[] {
  const segments: UserTextSegment[] = [];
  let cursor = 0;

  const pushText = (text: string) => {
    if (!text) return;
    const prev = segments[segments.length - 1];
    if (prev && prev.type === "text") {
      prev.text += text;
    } else {
      segments.push({ type: "text", text });
    }
  };

  for (const match of input.matchAll(USER_LINK_TOKEN_RE)) {
    const start = match.index ?? 0;
    if (start > cursor) {
      pushText(input.slice(cursor, start));
    }

    const mdLabel = match[1];
    const mdHref = match[2];
    const angleHref = match[3];
    const wwwPrefix = match[4] ?? "";
    const wwwBody = match[5];

    if (mdLabel && mdHref) {
      if (isSafeUserLinkUrl(mdHref)) {
        segments.push({ type: "link", label: mdLabel, href: mdHref });
      } else {
        pushText(match[0]);
      }
      cursor = start + match[0].length;
      continue;
    }

    if (angleHref) {
      if (isSafeUserLinkUrl(angleHref)) {
        segments.push({ type: "link", label: angleHref, href: angleHref });
      } else {
        pushText(match[0]);
      }
      cursor = start + match[0].length;
      continue;
    }

    if (wwwBody) {
      pushText(wwwPrefix);
      const { url, trailing } = trimTrailingUrlPunctuation(wwwBody);
      const href = `https://${url}`;
      if (url && isSafeUserLinkUrl(href)) {
        segments.push({ type: "link", label: url, href });
        pushText(trailing);
      } else {
        pushText(wwwBody);
      }
      cursor = start + match[0].length;
      continue;
    }

    const { url, trailing } = trimTrailingUrlPunctuation(match[0]);
    if (url && isSafeUserLinkUrl(url)) {
      segments.push({ type: "link", label: url, href: url });
      pushText(trailing);
    } else {
      pushText(match[0]);
    }
    cursor = start + match[0].length;
  }

  if (cursor < input.length) {
    pushText(input.slice(cursor));
  }
  return segments;
}

/**
 * Tokenizes plain user prompt text into text runs, `@"path"` file references, and validated clickable links
 * (supports Markdown links, angle-bracket links, bare http(s) URLs, and standalone `www.` URLs).
 */
export function parseUserTextSegments(input: string): UserTextSegment[] {
  if (!input) return [];
  const segments: UserTextSegment[] = [];

  const pushText = (text: string) => {
    if (!text) return;
    const prev = segments[segments.length - 1];
    if (prev && prev.type === "text") {
      prev.text += text;
    } else {
      segments.push({ type: "text", text });
    }
  };

  for (const segment of parseUserFileReferenceSegments(input)) {
    if (segment.type === "file") {
      segments.push(segment);
      continue;
    }
    for (const linkSegment of parseUserLinkSegments(segment.text)) {
      if (linkSegment.type === "text") pushText(linkSegment.text);
      else segments.push(linkSegment);
    }
  }
  return segments;
}

/**
 * Organizes user message content parts into a cohesive mixed-media layout:
 * - Drops empty placeholder text parts (e.g. image-only sends)
 * - Groups consecutive images into a single thumbnail grid/strip
 * - For the standard single-text-block + images case, places the image gallery cleanly above the caption
 */
export function groupUserMessageContent(parts: readonly RawUserContentPart[]): UserBubbleGroup[] {
  const rawGroups: UserBubbleGroup[] = [];
  let textCount = 0;
  let imageCount = 0;

  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (part.type === "image") {
      imageCount += 1;
      const item: UserImageItem = {
        data: part.data,
        mimeType: part.mimeType,
        sourceIndex: i,
      };
      const prev = rawGroups[rawGroups.length - 1];
      if (prev && prev.kind === "images") {
        prev.images.push(item);
      } else {
        rawGroups.push({ kind: "images", images: [item] });
      }
      continue;
    }

    const parsed = splitAttachedFiles(part.text);
    const hasPrompt = parsed.prompt.trim().length > 0;
    const hasFiles = parsed.files.length > 0;
    if (!hasPrompt && !hasFiles) continue;

    textCount += 1;
    rawGroups.push({
      kind: "text",
      block: {
        prompt: hasPrompt ? parsed.prompt : "",
        files: parsed.files,
        sourceIndex: i,
      },
    });
  }

  if (imageCount > 0 && textCount <= 1) {
    const images: UserImageItem[] = [];
    const texts: UserBubbleGroup[] = [];
    for (const g of rawGroups) {
      if (g.kind === "images") {
        images.push(...g.images);
      } else {
        texts.push(g);
      }
    }
    return images.length > 0 ? [{ kind: "images", images }, ...texts] : texts;
  }

  return rawGroups;
}
