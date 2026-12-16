import { parseFileHrefPath } from "./filePresentation.ts";

function normalizeAbsolutePath(input: string, preferWindows: boolean): string {
  const slashPath = input.replace(/\\/g, "/");
  if (!slashPath) return "";

  let prefix = "";
  let rest = slashPath;
  let windows = preferWindows;

  if (/^[a-z]:\//i.test(slashPath)) {
    prefix = slashPath.slice(0, 2);
    rest = slashPath.slice(3);
    windows = true;
  } else if (slashPath.startsWith("//")) {
    prefix = "//";
    rest = slashPath.slice(2);
    windows = true;
  } else if (slashPath.startsWith("/")) {
    prefix = "/";
    rest = slashPath.slice(1);
  }

  const parts: string[] = [];
  for (const part of rest.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (parts.length > 0) parts.pop();
      continue;
    }
    parts.push(part);
  }

  if (prefix === "//") {
    return `\\\\${parts.join("\\")}`;
  }
  if (prefix === "/") {
    return `/${parts.join("/")}`;
  }
  if (prefix) {
    return parts.length > 0 ? `${prefix}\\${parts.join("\\")}` : `${prefix}\\`;
  }
  return windows ? parts.join("\\") : parts.join("/");
}

/** Resolves a local markdown file href to an absolute filesystem path, without `#L` suffixes. */
export function resolveLocalFileAbsolutePath(
  rawHref: string,
  cwd: string | null | undefined
): string | null {
  const parsed = parseFileHrefPath(rawHref).trim();
  if (!parsed) return null;

  const clean = parsed.replace(/\\/g, "/");
  if (/^(?:[a-z]:\/|\/)/i.test(clean)) {
    const windows = /^[a-z]:/i.test(clean) || clean.startsWith("//") || clean.includes("\\");
    return normalizeAbsolutePath(parsed, windows);
  }

  const base = cwd?.trim();
  if (!base) return null;
  const windows = /^[a-z]:/i.test(base) || base.includes("\\") || base.startsWith("\\\\");
  return normalizeAbsolutePath(`${base.replace(/[\\/]+$/, "")}/${clean}`, windows);
}
