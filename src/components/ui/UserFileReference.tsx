import React, { useMemo } from "react";
import { FileTypeIcon } from "@/components/ui/FileTypeIcon";
import { Tooltip } from "@/components/ui/Tooltip";
import { getFileTypeTone } from "@/lib/filePresentation";
import { openLocalFileHref } from "@/lib/openLocalFileLink";
import { parseUserFileReferenceSegments, referencedFileName } from "@/lib/userMessageLayout";

function chipClassName(path: string, extra = ""): string {
  return `pragent-file-chip pragent-file-tone-${getFileTypeTone(path)}${extra ? ` ${extra}` : ""}`;
}

/** Clickable blue file reference used in user message text. */
export const UserFileReferenceButton: React.FC<{ path: string; label?: string }> = ({ path, label }) => (
  <button
    type="button"
    title={path}
    data-user-file-ref={path}
    onClick={(event) => {
      event.preventDefault();
      event.stopPropagation();
      void openLocalFileHref(path);
    }}
    className={chipClassName(path, "pragent-file-chip-clickable")}
  >
    <FileTypeIcon filename={path} size={13} />
    <span>{label ?? referencedFileName(path)}</span>
  </button>
);

/**
 * Inline file references for compact title surfaces (session tabs, sidebar rows, menus).
 * Clicking a chip opens its file without triggering the surrounding row/tab action.
 */
export const UserFileReferenceText: React.FC<{
  text: string;
  /** `null` keeps the blue reference styling but lets clicks fall through to a surrounding row/tab. */
  onOpenFile?: ((path: string) => void) | null;
  /** 外层标题提示已包含路径时，不再单独显示文件提示。 */
  showPathTooltip?: boolean;
}> = ({ text, onOpenFile, showPathTooltip = true }) => {
  const segments = useMemo(() => parseUserFileReferenceSegments(text), [text]);
  if (!segments.some((segment) => segment.type === "file")) return <>{text}</>;
  return (
    <>
      {segments.map((segment, index) => {
        if (segment.type === "text") return <React.Fragment key={index}>{segment.text}</React.Fragment>;
        const chip = (
          <span
            data-user-file-ref={segment.path}
            role={onOpenFile === null ? undefined : "button"}
            tabIndex={onOpenFile === null ? undefined : 0}
            aria-label={onOpenFile === null ? undefined : segment.label}
            onKeyDown={
              onOpenFile === null
                ? undefined
                : (event) => {
                    if (event.key !== "Enter" && event.key !== " ") return;
                    event.preventDefault();
                    event.stopPropagation();
                    if (onOpenFile) onOpenFile(segment.path);
                    else void openLocalFileHref(segment.path);
                  }
            }
            onClick={
              onOpenFile === null
                ? undefined
                : (event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    if (onOpenFile) onOpenFile(segment.path);
                    else void openLocalFileHref(segment.path);
                  }
            }
            className={chipClassName(segment.path, onOpenFile === null ? "" : "cursor-pointer")}
          >
            <FileTypeIcon filename={segment.path} size={13} />
            <span>{segment.label}</span>
          </span>
        );
        return showPathTooltip ? (
          <Tooltip key={index} content={segment.path}>{chip}</Tooltip>
        ) : (
          <React.Fragment key={index}>{chip}</React.Fragment>
        );
      })}
    </>
  );
};
