import React, { useId } from "react";
import { getIcon } from "material-file-icons";
import { extractFileName } from "@/lib/filePresentation";
import { scopeSvgIds } from "@/lib/svgUtils";

interface ParsedMaterialIcon {
  viewBox: string;
  body: string;
}

const iconCache = new Map<string, ParsedMaterialIcon>();

function getParsedMaterialIcon(filename: string): ParsedMaterialIcon {
  const cleanName = extractFileName(filename) || "file";
  const icon = getIcon(cleanName);
  const cached = iconCache.get(icon.name);
  if (cached) return cached;

  const raw = icon.svg;
  const openMatch = /<svg\b([^>]*)>/i.exec(raw);
  const attrs = openMatch?.[1] ?? "";
  const viewBox = /viewBox="([^"]+)"/i.exec(attrs)?.[1] ?? "0 0 24 24";
  const innerStart = openMatch ? openMatch.index + openMatch[0].length : 0;
  const innerEnd = raw.lastIndexOf("</svg>");
  const body = innerEnd > innerStart ? raw.slice(innerStart, innerEnd) : raw;

  const parsed = { viewBox, body };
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
  const parsed = getParsedMaterialIcon(filename);
  const scopedBody = scopeSvgIds(parsed.body, `ficon-${uid}-`);

  return (
    <svg
      width={size}
      height={size}
      viewBox={parsed.viewBox}
      className={`inline-block align-middle shrink-0 ${className}`}
      aria-hidden="true"
      dangerouslySetInnerHTML={{ __html: scopedBody }}
    />
  );
};
