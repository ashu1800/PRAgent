import type { ContextStats } from "@/types/ipc";

export type PermissionPolicy = "full" | "confirm" | "readOnly";

export const PERMISSION_ORDER: readonly PermissionPolicy[] = [
  "full",
  "confirm",
  "readOnly",
];

export function normalizePermissionPolicy(raw?: string | null): PermissionPolicy {
  if (raw === "confirm" || raw === "readOnly") return raw;
  return "full";
}

export function nextPermissionPolicy(current: PermissionPolicy): PermissionPolicy {
  const idx = PERMISSION_ORDER.indexOf(current);
  return PERMISSION_ORDER[(idx + 1) % PERMISSION_ORDER.length];
}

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
  if (!raw || isGoalContinuePrompt(raw)) return "";
  return stripAttachedFilesXml(raw);
}

export function splitShellArgsClient(argsStr: string): string[] {
  const args: string[] = [];
  let cur = "";
  let quote: string | null = null;
  for (const ch of argsStr) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        args.push(cur);
        cur = "";
      }
    } else {
      cur += ch;
    }
  }
  if (cur) args.push(cur);
  return args;
}

export function expandPromptTemplateSinglePass(template: string, argsStr: string): string {
  const args = splitShellArgsClient(argsStr);
  const rawTrimmed = argsStr.trim();
  let out = "";
  let i = 0;

  while (i < template.length) {
    if (template[i] === "$") {
      const rest = template.slice(i);
      if (rest.startsWith("$ARGUMENTS")) {
        out += rawTrimmed;
        i += "$ARGUMENTS".length;
        continue;
      }
      if (rest.startsWith("$@")) {
        out += rawTrimmed;
        i += "$@".length;
        continue;
      }
      const sliceMatch = /^\$\{@:(\d+)\}/.exec(rest);
      if (sliceMatch) {
        const n = Number(sliceMatch[1]);
        if (n >= 1) {
          out += args.slice(n - 1).join(" ");
          i += sliceMatch[0].length;
          continue;
        }
      }
      const posMatch = /^\$(\d+)/.exec(rest);
      if (posMatch) {
        const idx = Number(posMatch[1]);
        if (idx >= 1) {
          out += args[idx - 1] ?? "";
          i += posMatch[0].length;
          continue;
        }
      }
    }
    out += template[i];
    i += 1;
  }

  return out;
}
