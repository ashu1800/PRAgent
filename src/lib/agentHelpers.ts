import type { ContextStats, DisplayEntry } from "@/types/ipc";

export interface MinimalModelRef {
  provider: string;
  id: string;
}

export function filterScopedModels<T extends MinimalModelRef>(
  models: T[],
  enabledPatterns?: string[] | null
): T[] {
  if (!enabledPatterns || enabledPatterns.length === 0) return models;
  return models.filter((m) => {
    const full = `${m.provider}/${m.id}`.toLowerCase();
    const mid = m.id.toLowerCase();
    return enabledPatterns.some((rawPat) => {
      const p = rawPat.trim().toLowerCase();
      if (!p) return false;
      if (p.endsWith("/*")) return m.provider.toLowerCase() === p.slice(0, -2);
      return p.includes("/") ? full === p : mid === p;
    });
  });
}

export function computeCacheHitRatePct(cacheRead: number, promptTotal: number): number {
  if (promptTotal <= 0) return 0;
  return Number(((cacheRead / promptTotal) * 100).toFixed(2));
}

export function formatCacheHitRate(pct: number): string {
  return pct.toFixed(2);
}

export function formatElapsedDuration(ms: number, locale: "zh-CN" | "en"): string {
  const safe = Math.max(0, ms);
  if (safe >= 60_000) {
    const totalSecs = Math.round(safe / 1000);
    const mins = Math.floor(totalSecs / 60);
    const secs = totalSecs % 60;
    return locale === "zh-CN" ? `${mins}分${secs}秒` : `${mins}m ${secs}s`;
  }
  if (safe === 0) {
    return locale === "zh-CN" ? "0秒" : "0s";
  }
  if (safe < 10_000) {
    const secsStr = (safe / 1000).toFixed(1).replace(/\.0$/, "");
    return locale === "zh-CN" ? `${secsStr}秒` : `${secsStr}s`;
  }
  const secs = Math.round(safe / 1000);
  return locale === "zh-CN" ? `${secs}秒` : `${secs}s`;
}

export function formatTtftDuration(ms: number, locale: "zh-CN" | "en"): string {
  const secs = (Math.max(0, ms) / 1000).toFixed(1);
  return locale === "zh-CN" ? `${secs}秒` : `${secs}s`;
}

/**
 * Formats compact inline tool/command execution durations:
 * `< 1s` -> `200ms`, `1s..59.9s` -> `22.8s` (drops `.0`), `1m..59m59s` -> `1m 22s`, `>= 1h` -> `1h 5m`.
 */
export function formatToolDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0ms";
  const roundedMs = Math.round(ms);
  if (roundedMs < 1000) return `${roundedMs}ms`;
  const tenths = Math.round(ms / 100);
  if (tenths < 600) {
    return `${(tenths / 10).toFixed(1).replace(/\.0$/, "")}s`;
  }
  const totalSecs = Math.round(ms / 1000);
  if (totalSecs < 3600) {
    const mins = Math.floor(totalSecs / 60);
    const secs = totalSecs % 60;
    return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  }
  const hours = Math.floor(totalSecs / 3600);
  const mins = Math.floor((totalSecs % 3600) / 60);
  return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
}

export function computeSessionMetrics(stats: ContextStats): {
  totalTokens: number;
  cacheHitRatePct: number;
} {
  const inTotal = stats.uncachedInputTokens ?? 0;
  const cacheRead = stats.cacheReadTokens ?? 0;
  const denom = inTotal + cacheRead;
  const cacheHitRatePct = computeCacheHitRatePct(cacheRead, denom);
  const accounted =
    inTotal + cacheRead + (stats.cacheWriteTokens ?? 0) + (stats.outputTokens ?? 0);
  const totalTokens = accounted > 0 ? accounted : stats.estimatedTokens;
  return { totalTokens, cacheHitRatePct };
}

export function normalizeWorkspacePathKey(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return "";
  return trimmed.includes("\\") || /^[A-Za-z]:/.test(trimmed)
    ? trimmed.replace(/\//g, "\\").toLowerCase()
    : trimmed.replace(/\\/g, "/");
}

export function isGoalContinuePrompt(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.startsWith("<goal_continue ") && trimmed.endsWith("</goal_continue>");
}

export function isBackgroundJobNotice(text: string): boolean {
  const trimmed = text.trim();
  return (
    trimmed.startsWith("<background_job_completed ") &&
    trimmed.endsWith("</background_job_completed>")
  );
}

/** Returns true for internal background-job completion user entries (kept in history for the model, hidden from chat body). */
export function isBackgroundJobNoticeEntry(entry: DisplayEntry): boolean {
  if (entry.kind !== "message" || entry.message.role !== "user" || entry.source) {
    return false;
  }
  const text = entry.message.content
    .filter((p): p is { type: "text"; text: string } => p.type === "text" && typeof p.text === "string")
    .map((p) => p.text)
    .join("\n");
  return isBackgroundJobNotice(text);
}

export function isInternalContinuationPrompt(text: string): boolean {
  return isGoalContinuePrompt(text) || isBackgroundJobNotice(text);
}

export function stripAttachedFilesXml(text: string): string {
  return text.replace(/\n\n<attached_files>[\s\S]*<\/attached_files>$/, "").trim();
}

export function extractUserPromptText(
  content: Array<{ type: string; text?: string }>
): string {
  const raw = content
    .filter((p): p is { type: "text"; text: string } => p.type === "text" && typeof p.text === "string")
    .map((p) => p.text)
    .join("\n")
    .trim();
  if (!raw || isInternalContinuationPrompt(raw)) return "";
  return stripAttachedFilesXml(raw);
}

/** Auto-title budget in half-width units: 10 Chinese characters or 20 English characters. */
const SESSION_TITLE_MAX_UNITS = 20;

function titleCharUnits(codePoint: number): number {
  const wide =
    (codePoint >= 0x1100 && codePoint <= 0x115f) ||
    (codePoint >= 0x1f000 && codePoint <= 0x1faff) ||
    (codePoint >= 0x2e80 && codePoint <= 0x303e) ||
    (codePoint >= 0x3041 && codePoint <= 0x33ff) ||
    (codePoint >= 0x3400 && codePoint <= 0x4dbf) ||
    (codePoint >= 0x4e00 && codePoint <= 0x9fff) ||
    (codePoint >= 0xa000 && codePoint <= 0xa4cf) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe30 && codePoint <= 0xfe4f) ||
    (codePoint >= 0xff00 && codePoint <= 0xff60) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
    (codePoint >= 0x20000 && codePoint <= 0x2fa1f) ||
    (codePoint >= 0x30000 && codePoint <= 0x323af);
  return wide ? 2 : 1;
}

/**
 * Limits a session title to 20 half-width units (10 Chinese characters or 20 English
 * characters) without splitting English words, identifiers, or surrogate pairs.
 */
export function truncateSessionTitle(text: string, maxUnits = SESSION_TITLE_MAX_UNITS): string {
  const chars = Array.from(text);
  let used = 0;
  let out = "";
  let overflow = -1;
  for (let i = 0; i < chars.length; i += 1) {
    const units = titleCharUnits(chars[i].codePointAt(0) ?? 0);
    if (used + units > maxUnits) {
      overflow = i;
      break;
    }
    used += units;
    out += chars[i];
  }
  if (overflow < 0) return out;
  const splitsWord =
    overflow > 0 &&
    /[A-Za-z0-9]/.test(chars[overflow]) &&
    /[A-Za-z0-9]/.test(chars[overflow - 1]);
  if (splitsWord) {
    const boundary = out.replace(/[A-Za-z0-9_-]+$/, "");
    if (boundary.length > 0) out = boundary;
  }
  return out.replace(/[\s,;:\-–—/·，、；：]+$/, "");
}

/** Temporary title derived from the first user prompt before LLM summarization finishes. */
export function deriveFallbackSessionTitle(
  entries: Array<{
    kind: string;
    source?: unknown;
    message?: { role: string; content: Array<{ type: string; text?: string }> };
  }>
): string {
  for (const entry of entries) {
    if (entry.kind !== "message" || entry.source || !entry.message) continue;
    if (entry.message.role !== "user") continue;
    const prompt = extractUserPromptText(entry.message.content).replace(/\s+/g, " ").trim();
    if (!prompt) continue;
    return truncateSessionTitle(prompt);
  }
  return "";
}


const STREAMABLE_TOOL_ARG_KEYS = [
  "path",
  "file_path",
  "command",
  "pattern",
  "title",
  "objective",
  "action",
  "name",
  "description",
  "agent",
  "provider",
  "model",
] as const;

// Pre-compiled once: extractPartialToolArgs runs on every streamed tool-args delta.
const STREAMABLE_ARG_RES = STREAMABLE_TOOL_ARG_KEYS.map(
  (key) => [key, new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`)] as const
);

/**
 * Long file bodies (`write.content`, `edit.old_string/new_string`) are frequently the *last* and
 * largest JSON fields, so waiting for the closing quote would hide live progress until the
 * tool call is fully generated. These keys are decoded from an unterminated string instead.
 */
const PARTIAL_TOOL_ARG_KEYS = ["content", "old_string", "new_string"] as const;

/** Guard against pathological multi-megabyte argument buffers being rescanned every frame. */
const MAX_PARTIAL_ARG_CHARS = 4 * 1024 * 1024;

function isUnescapedBackslash(text: string, index: number): boolean {
  let count = 0;
  for (let k = index - 1; k >= 0 && text[k] === "\\"; k--) count++;
  return count % 2 === 0;
}

/**
 * Drops a trailing incomplete escape (`\` or `\u12`) so a half-received sequence never
 * renders as literal text for one frame; the next delta re-decodes it completely.
 */
function stripTrailingPartialEscape(text: string): string {
  let hex = 0;
  let i = text.length;
  while (i > 0 && hex < 5 && /[0-9a-fA-F]/.test(text[i - 1])) {
    i--;
    hex++;
  }
  if (
    hex < 4 &&
    i >= 2 &&
    text[i - 1] === "u" &&
    text[i - 2] === "\\" &&
    isUnescapedBackslash(text, i - 2)
  ) {
    return text.slice(0, i - 2);
  }
  if (text.endsWith("\\") && isUnescapedBackslash(text, text.length - 1)) {
    return text.slice(0, -1);
  }
  return text;
}

const JSON_ESCAPE_RE = /\\(u[0-9a-fA-F]{4}|.)/g;

function decodeJsonEscapes(text: string): string {
  if (text.indexOf("\\") < 0) return text;
  return text.replace(JSON_ESCAPE_RE, (_match, esc: string) => {
    switch (esc[0]) {
      case "n":
        return "\n";
      case "r":
        return "\r";
      case "t":
        return "\t";
      case "b":
        return "\b";
      case "f":
        return "\f";
      case "u":
        return esc.length === 5 ? String.fromCharCode(parseInt(esc.slice(1), 16)) : esc;
      default:
        return esc;
    }
  });
}

/**
 * Decodes a JSON string field that may still be unterminated (mid-stream). Returns
 * `undefined` when the key has not appeared yet. A trailing partial escape sequence is
 * decoded on the next delta once the remaining bytes arrive.
 */
export function extractPartialStringField(
  rawJson: string,
  key: string
): string | undefined {
  if (!rawJson || rawJson.length > MAX_PARTIAL_ARG_CHARS) return undefined;
  const marker = `"${key}"`;
  let searchFrom = 0;
  while (searchFrom < rawJson.length) {
    const keyIdx = rawJson.indexOf(marker, searchFrom);
    if (keyIdx < 0) return undefined;
    searchFrom = keyIdx + marker.length;
    let i = searchFrom;
    while (i < rawJson.length && /\s/.test(rawJson[i])) i++;
    if (rawJson[i] !== ":") continue;
    i++;
    while (i < rawJson.length && /\s/.test(rawJson[i])) i++;
    if (rawJson[i] !== '"') continue;
    i++;

    // Native scan: the value ends at the first quote not escaped by an odd backslash run.
    let quote = rawJson.indexOf('"', i);
    while (quote >= 0) {
      let backslashes = 0;
      for (let k = quote - 1; k >= i && rawJson[k] === "\\"; k--) backslashes++;
      if (backslashes % 2 === 0) break;
      quote = rawJson.indexOf('"', quote + 1);
    }
    const raw = quote < 0 ? rawJson.slice(i) : rawJson.slice(i, quote);
    const trimmed = stripTrailingPartialEscape(raw);
    try {
      // Native JSON decoding is several times faster than a JS escape-by-escape pass.
      return JSON.parse(`"${trimmed}"`);
    } catch {
      return decodeJsonEscapes(trimmed);
    }
  }
  return undefined;
}

interface PartialDecodeCacheEntry {
  at: number;
  length: number;
  /** Last chars of the previously decoded buffer, used to verify append-only growth. */
  tail: string;
  value: string | undefined;
}

/** One entry per file-body key; only the active call is ever being appended to. */
const partialDecodeCache = new Map<string, PartialDecodeCacheEntry>();
const PARTIAL_DECODE_INTERVAL_MS = 120;
const PARTIAL_DECODE_GROWTH_CHARS = 4096;
const PARTIAL_DECODE_TAIL_CHARS = 64;

/**
 * Streams can emit tool-args deltas every frame; re-decoding a multi-hundred-KB file body
 * that often is wasted work because the UI cannot show more than a few updates per second.
 * Returns the previous decode until either ~120ms passed or the buffer grew noticeably.
 * The entry is reused only when the new buffer still contains the previous one as a prefix,
 * so a different tool call reusing the same key can never surface stale content.
 */
function extractPartialStringFieldThrottled(
  rawJson: string,
  key: string
): string | undefined {
  const now = Date.now();
  const cached = partialDecodeCache.get(key);
  if (
    cached &&
    rawJson.length >= cached.length &&
    rawJson.length - cached.length < PARTIAL_DECODE_GROWTH_CHARS &&
    now - cached.at < PARTIAL_DECODE_INTERVAL_MS &&
    rawJson.startsWith(cached.tail, Math.max(0, cached.length - cached.tail.length))
  ) {
    return cached.value;
  }
  const value = extractPartialStringField(rawJson, key);
  partialDecodeCache.set(key, {
    at: now,
    length: rawJson.length,
    tail: rawJson.slice(-PARTIAL_DECODE_TAIL_CHARS),
    value,
  });
  return value;
}

/**
 * Extracts completed string fields from a partial JSON tool-call buffer while arguments
 * are still streaming so the UI can show target file paths or commands immediately.
 * File-body fields additionally stream as unterminated strings so live line counts can
 * advance before the tool call finishes generating.
 */
export function extractPartialToolArgs(rawJson: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!rawJson) return out;
  for (const [key, re] of STREAMABLE_ARG_RES) {
    const match = re.exec(rawJson);
    if (!match) continue;
    try {
      const parsed = JSON.parse(`"${match[1]}"`);
      if (typeof parsed === "string") {
        out[key] = parsed;
      }
    } catch {
      // Ignore malformed/incomplete escape sequences until more bytes arrive.
    }
  }
  for (const key of PARTIAL_TOOL_ARG_KEYS) {
    if (out[key] !== undefined) continue;
    const partial = extractPartialStringFieldThrottled(rawJson, key);
    if (partial !== undefined && partial.length > 0) {
      out[key] = partial;
    }
  }
  return out;
}

/** Extracts a concise, single-line display title for a `bash` tool call when provided. */
export function bashCommandTitle(args?: Record<string, unknown> | null): string | undefined {
  if (!args) return undefined;
  const raw =
    typeof args.description === "string"
      ? args.description
      : typeof args.title === "string"
        ? args.title
        : undefined;
  if (!raw) return undefined;
  const normalized = raw.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
  return normalized.length > 0 ? normalized : undefined;
}

/** Strips workspace `cwd` prefix and normalizes slashes for compact UI display. */
export function toRelativeDisplayPath(rawPath: string, cwd?: string | null): string {
  const clean = rawPath.trim().replace(/\\/g, "/");
  if (!clean) return "";
  if (cwd && cwd.trim()) {
    const cleanCwd = cwd.trim().replace(/\\/g, "/").replace(/\/+$/, "");
    const lowerClean = clean.toLowerCase();
    const lowerCwd = cleanCwd.toLowerCase();
    if (lowerClean === lowerCwd) return ".";
    if (lowerClean.startsWith(`${lowerCwd}/`)) {
      return clean.slice(cleanCwd.length + 1);
    }
  }
  return clean.replace(/^\.\//, "");
}

/**
 * Formats paths as short labels (basename by default, adding parent segments only
 * when two visible paths share the same filename) so trailing diff counts remain visible.
 */
export function compactDiffFileLabels(relPaths: string[]): string[] {
  const splitParts = relPaths.map((p) => p.replace(/\\/g, "/").split("/").filter(Boolean));
  const counts = new Map<string, number>();
  for (const parts of splitParts) {
    const base = parts[parts.length - 1] ?? "";
    counts.set(base, (counts.get(base) ?? 0) + 1);
  }
  return splitParts.map((parts, idx) => {
    if (parts.length === 0) return relPaths[idx] ?? "";
    const base = parts[parts.length - 1];
    if ((counts.get(base) ?? 0) <= 1 || parts.length === 1) {
      return base;
    }
    return `${parts[parts.length - 2]}/${base}`;
  });
}

/**
 * Extracts the latest non-empty single-line preview snippet from thinking text.
 */
export function extractThinkingPreview(thinking: string): string {
  const lines = thinking.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = lines[i].trim().replace(/\s+/g, " ");
    if (trimmed) return trimmed;
  }
  return "";
}

/**
 * Formats thinking elapsed duration in seconds or minutes + seconds matching the deep-thinking bar.
 */
export function formatThinkingDuration(ms: number, locale: string): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (locale === "zh-CN") {
    if (mins === 0) return `${secs} 秒`;
    return secs > 0 ? `${mins} 分 ${secs} 秒` : `${mins} 分`;
  }
  if (mins === 0) return `${secs}s`;
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

/**
 * Normalizes and deduplicates a list of workspace keys while preserving their first-seen order.
 */
export function normalizeWorkspaceOrderList(order: readonly string[]): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of order) {
    const key = normalizeWorkspacePathKey(raw);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    normalized.push(key);
  }
  return normalized;
}

/**
 * Sorts sidebar workspace groups strictly by user-defined `workspaceOrder` (and
 * deterministic alphabetical fallback for unranked items), never by active workspace or activity.
 */
export function sortWorkspaceGroups<T extends { wsKey: string; label: string }>(
  entries: readonly T[],
  workspaceOrder: readonly string[]
): T[] {
  const rank = new Map<string, number>();
  normalizeWorkspaceOrderList(workspaceOrder).forEach((key, idx) => {
    rank.set(key, idx);
  });

  return [...entries].sort((a, b) => {
    const aRank = rank.get(a.wsKey);
    const bRank = rank.get(b.wsKey);
    if (aRank !== undefined && bRank !== undefined) return aRank - bRank;
    if (aRank !== undefined) return -1;
    if (bRank !== undefined) return 1;
    const labelCmp = a.label.localeCompare(b.label, undefined, { sensitivity: "base" });
    return labelCmp !== 0 ? labelCmp : a.wsKey.localeCompare(b.wsKey);
  });
}

/**
 * Reorders `sourceKey` before or after `targetKey` while preserving any saved ordering for
 * currently hidden/filtered workspaces not present in `visibleKeys`.
 */
export function reorderWorkspaceOrder(
  visibleKeys: readonly string[],
  savedOrder: readonly string[],
  sourceKey: string,
  targetKey: string,
  edge: "before" | "after"
): string[] {
  const src = normalizeWorkspacePathKey(sourceKey);
  const dst = normalizeWorkspacePathKey(targetKey);
  if (!src || !dst || src === dst) {
    return normalizeWorkspaceOrderList([...savedOrder, ...visibleKeys]);
  }

  const merged = normalizeWorkspaceOrderList([...savedOrder, ...visibleKeys]);
  if (!merged.includes(src) || !merged.includes(dst)) {
    return merged;
  }

  const withoutSrc = merged.filter((k) => k !== src);
  const targetIdx = withoutSrc.indexOf(dst);
  const insertIdx = edge === "after" ? targetIdx + 1 : targetIdx;
  withoutSrc.splice(insertIdx, 0, src);
  return withoutSrc;
}

export interface WorkspaceDropRect {
  wsKey: string;
  top: number;
  bottom: number;
}

export interface WorkspaceDropTarget {
  wsKey: string;
  edge: "before" | "after";
}

/**
 * Resolves the workspace drop target and edge from a pointer Y coordinate,
 * returning `null` when dropping at the pointer position would leave the order unchanged.
 */
export function resolveWorkspaceDropTarget(
  clientY: number,
  rects: readonly WorkspaceDropRect[],
  sourceWsKey: string
): WorkspaceDropTarget | null {
  if (rects.length < 2) return null;
  const sourceIdx = rects.findIndex((r) => r.wsKey === sourceWsKey);
  if (sourceIdx < 0) return null;

  let targetIdx = rects.length - 1;
  let edge: "before" | "after" = "after";

  if (clientY <= rects[0].top) {
    targetIdx = 0;
    edge = "before";
  } else if (clientY >= rects[rects.length - 1].bottom) {
    targetIdx = rects.length - 1;
    edge = "after";
  } else {
    for (let i = 0; i < rects.length; i += 1) {
      const r = rects[i];
      if (clientY <= r.bottom || i === rects.length - 1) {
        targetIdx = i;
        edge = clientY < (r.top + r.bottom) / 2 ? "before" : "after";
        break;
      }
      const next = rects[i + 1];
      if (clientY < next.top) {
        const gapMid = (r.bottom + next.top) / 2;
        if (clientY < gapMid) {
          targetIdx = i;
          edge = "after";
        } else {
          targetIdx = i + 1;
          edge = "before";
        }
        break;
      }
    }
  }

  const insertAt = edge === "before" ? targetIdx : targetIdx + 1;
  if (insertAt === sourceIdx || insertAt === sourceIdx + 1) {
    return null;
  }
  return { wsKey: rects[targetIdx].wsKey, edge };
}

export interface ParsedMcpToolName {
  server: string;
  method: string;
}

/** Splits `mcp__<server>__<method>` into server and method parts when applicable. */
export function parseMcpToolName(toolName: string): ParsedMcpToolName | null {
  const match = /^mcp__([^_]+(?:_[^_]+)*)__(.+)$/.exec(toolName);
  if (!match) return null;
  return { server: match[1], method: match[2] };
}

/** Formats `mcp__server__method` cleanly as `server · method` for display labels. */
export function formatCompactToolName(toolName: string): string {
  const parsed = parseMcpToolName(toolName);
  return parsed ? `${parsed.server} · ${parsed.method}` : toolName;
}

const COMPACT_ARG_KEYS = [
  "description",
  "title",
  "command",
  "cmd",
  "script",
  "query",
  "url",
  "path",
  "file",
  "target",
  "host",
  "server",
  "name",
  "action",
] as const;

/** Extracts the most informative single-line argument preview from custom/MCP tool inputs. */
export function pickCompactToolArg(args?: Record<string, unknown> | null): string {
  if (!args) return "";
  for (const key of COMPACT_ARG_KEYS) {
    const val = args[key];
    if (typeof val === "string") {
      const firstLine = val.replace(/\s+/g, " ").trim();
      if (firstLine) return firstLine;
    }
  }
  for (const val of Object.values(args)) {
    if (typeof val === "string") {
      const firstLine = val.replace(/\s+/g, " ").trim();
      if (firstLine) return firstLine;
    }
  }
  return "";
}
