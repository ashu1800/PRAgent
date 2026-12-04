import React, { useId, useSyncExternalStore } from "react";
import type { Icon } from "material-file-icons";
import { extractFileName } from "@/lib/filePresentation";
import { scopeSvgIds } from "@/lib/svgUtils";

interface ParsedMaterialIcon {
  viewBox: string;
  fill?: string;
  fillRule?: "nonzero" | "evenodd" | "inherit";
  clipRule?: string;
  body: string;
}

// `material-file-icons` is a single 500 KB CJS file (377 inline SVGs, no tree-shaking).
// Load it off the critical path: render a generic file glyph until the table arrives.
// ponytail: one generic fallback glyph; upgrade = a 20-entry built-in map for common types.
let getIconFn: ((filename: string) => Icon) | null = null;
const listeners = new Set<() => void>();
let loadPromise: Promise<void> | null = null;

function loadIconTable(): Promise<void> {
  if (!loadPromise) {
    loadPromise = import("material-file-icons")
      .then((mod) => {
        getIconFn = mod.getIcon;
        listeners.forEach((l) => l());
      })
      .catch(() => {
        // Offline/bundled asset failure: clear cache so subsequent mounts can retry.
        loadPromise = null;
      });
  }
  return loadPromise;
}

function subscribe(cb: () => void) {
  listeners.add(cb);
  void loadIconTable();
  return () => {
    listeners.delete(cb);
  };
}

function getSnapshot() {
  return getIconFn;
}

const GENERIC_ICON: ParsedMaterialIcon = {
  viewBox: "0 0 24 24",
  body:
    '<path d="M13 9V3.5L18.5 9H13Z" fill="currentColor" opacity="0.35"/>' +
    '<path d="M6 2h7l5 5v13a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Zm6 1.5V9h5.5L12 3.5Z" fill="currentColor"/>',
};

const iconCache = new Map<string, ParsedMaterialIcon>();

function parseSvg(raw: string): ParsedMaterialIcon {
  const openMatch = /<svg\b([^>]*)>/i.exec(raw);
  const attrs = openMatch?.[1] ?? "";
  const viewBox = /viewBox="([^"]+)"/i.exec(attrs)?.[1] ?? "0 0 24 24";
  const fill = /\bfill="([^"]+)"/i.exec(attrs)?.[1];
  const rawFillRule = /\bfill-rule="([^"]+)"/i.exec(attrs)?.[1];
  const fillRule =
    rawFillRule === "evenodd" || rawFillRule === "nonzero" || rawFillRule === "inherit"
      ? rawFillRule
      : undefined;
  const clipRule = /\bclip-rule="([^"]+)"/i.exec(attrs)?.[1];
  const innerStart = openMatch ? openMatch.index + openMatch[0].length : 0;
  const innerEnd = raw.lastIndexOf("</svg>");
  const body = innerEnd > innerStart ? raw.slice(innerStart, innerEnd) : raw;
  return { viewBox, fill, fillRule, clipRule, body };
}

function getParsedMaterialIcon(filename: string): ParsedMaterialIcon {
  if (!getIconFn) return GENERIC_ICON;
  const cleanName = extractFileName(filename) || "file";
  const icon = getIconFn(cleanName);
  const cached = iconCache.get(icon.name);
  if (cached) return cached;
  const parsed = parseSvg(icon.svg);
  iconCache.set(icon.name, parsed);
  return parsed;
}

interface FileTypeIconProps {
  filename: string;
  size?: number;
  className?: string;
}

export const FileTypeIcon: React.FC<FileTypeIconProps> = ({
  filename,
  size = 14,
  className = "",
}) => {
  const uid = useId().replace(/:/g, "");
  // Re-render once when the icon table lands; snapshot is the function ref (stable after load).
  useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const parsed = getParsedMaterialIcon(filename);
  const scopedBody = scopeSvgIds(parsed.body, `ficon-${uid}-`);

  return (
    <svg
      width={size}
      height={size}
      viewBox={parsed.viewBox}
      fill={parsed.fill}
      fillRule={parsed.fillRule}
      clipRule={parsed.clipRule}
      className={`inline-block align-middle shrink-0 ${className}`}
      aria-hidden="true"
      dangerouslySetInnerHTML={{ __html: scopedBody }}
    />
  );
};
