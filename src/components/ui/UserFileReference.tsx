import React, { useMemo } from "react";
import { FileTypeIcon } from "@/components/ui/FileTypeIcon";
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
}> = ({ text, onOpenFile }) => {
  const segments = useMemo(() => parseUserFileReferenceSegments(text), [text]);
  if (!segments.some((segment) => segment.type === "file")) return <>{text}</>;
  return (
    <>
      {segments.map((segment, index) =>
        segment.type === "file" ? (
          <span
            key={index}
            data-user-file-ref={segment.path}
            title={segment.path}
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
        ) : (
          <React.Fragment key={index}>{segment.text}</React.Fragment>
        )
      )}
    </>
  );
};
