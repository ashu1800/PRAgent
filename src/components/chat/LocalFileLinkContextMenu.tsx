import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AppWindow, Copy, FolderOpen, Globe, Link2 } from "lucide-react";
import { api } from "@/lib/tauri";
import { safeCopyText } from "@/lib/clipboard";
import { isBrowserOpenableFile, parseFileHrefPath } from "@/lib/filePresentation";
import { translate, useI18n } from "@/lib/i18n";
import { resolveLocalFileAbsolutePath, resolveDownloadsDir, resolveDownloadsFolderRelativePath } from "@/lib/localFileLinks";
import { appToast } from "@/lib/toast";
import { useAppStore } from "@/stores/useAppStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";

type FileLinkAction = "browser" | "defaultApp" | "reveal" | "copyPath" | "copyLink";

interface FileLinkMenuState {
  x: number;
  y: number;
  href: string;
}

const VIEWPORT_MARGIN = 8;
const MENU_ITEM_SELECTOR = '[role="menuitem"]';

export function LocalFileLinkContextMenu() {
  const { t } = useI18n();
  const menuRef = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<FileLinkMenuState | null>(null);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);

  const showError = useCallback((text: string) => {
    appToast.error(text);
  }, []);

  const resolveTarget = useCallback(
    async (href: string): Promise<string | null> => {
      const cwd = useWorkspaceStore.getState().cwd;
      const downloadsDir = resolveDownloadsFolderRelativePath(href)
        ? await resolveDownloadsDir()
        : null;
      const absolute = resolveLocalFileAbsolutePath(href, cwd, downloadsDir);
      if (absolute) return absolute;
      const locale = useAppStore.getState().locale;
      showError(
        translate(locale, "chat.fileLinkNoWorkspace", {
          path: parseFileHrefPath(href) || href,
        })
      );
      return null;
    },
    [showError]
  );

  const copyValue = useCallback(
    async (value: string, successKey: "fileLink.copiedFilePath" | "fileLink.copiedLinkAddress") => {
      const ok = await safeCopyText(value);
      const locale = useAppStore.getState().locale;
      if (!ok) {
        showError(translate(locale, "trace.copyFailed"));
        return;
      }
      appToast.success(translate(locale, successKey));
    },
    [showError]
  );

  const runAction = useCallback(
    async (action: FileLinkAction, href: string) => {
      setMenu(null);
      const locale = useAppStore.getState().locale;
      if (action === "copyLink") {
        void copyValue(href, "fileLink.copiedLinkAddress");
        return;
      }
      const absolute = await resolveTarget(href);
      if (!absolute) return;
      if (action === "copyPath") {
        void copyValue(absolute, "fileLink.copiedFilePath");
        return;
      }
      const request =
        action === "browser"
          ? api.workspaceOpenFileInBrowser(absolute)
          : action === "defaultApp"
            ? api.workspaceOpenFile(absolute)
            : api.workspaceRevealPath(absolute);
      void request.catch(() => {
        showError(
          translate(locale, "chat.fileOpenFailed", {
            path: parseFileHrefPath(href) || href,
          })
        );
      });
    },
    [copyValue, resolveTarget, showError]
  );

  const items = useMemo(
    () =>
      [
        {
          action: "browser" as const,
          label: t("fileLink.openInBrowser"),
          icon: Globe,
          dividerAfter: false,
        },
        {
          action: "defaultApp" as const,
          label: t("fileLink.openWithDefaultApp"),
          icon: AppWindow,
          dividerAfter: false,
        },
        {
          action: "reveal" as const,
          label: t("fileLink.revealInFolder"),
          icon: FolderOpen,
          dividerAfter: true,
        },
        {
          action: "copyPath" as const,
          label: t("fileLink.copyFilePath"),
          icon: Copy,
          dividerAfter: false,
        },
        {
          action: "copyLink" as const,
          label: t("fileLink.copyLinkAddress"),
          icon: Link2,
          dividerAfter: false,
        },
      ] satisfies Array<{
        action: FileLinkAction;
        label: string;
        icon: React.ComponentType<{ className?: string; strokeWidth?: number }>;
        dividerAfter: boolean;
      }>,
    [t]
  );

  useEffect(() => {
    const onContextMenu = (event: MouseEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target || menuRef.current?.contains(target)) return;
      const link = target.closest<HTMLElement>("[data-local-file-link]");
      const href = link?.getAttribute("data-local-file-link");
      if (!href || !isBrowserOpenableFile(parseFileHrefPath(href))) {
        setMenu((current) => (current ? null : current));
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      setPosition(null);
      setMenu({ x: event.clientX, y: event.clientY, href });
    };
    window.addEventListener("contextmenu", onContextMenu, true);
    return () => window.removeEventListener("contextmenu", onContextMenu, true);
  }, []);

  useEffect(() => {
    if (!menu) return;
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && menuRef.current?.contains(event.target)) return;
      setMenu(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        setMenu(null);
      }
    };
    const dismiss = () => setMenu(null);
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", dismiss, true);
    window.addEventListener("resize", dismiss);
    window.addEventListener("blur", dismiss);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", dismiss, true);
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("blur", dismiss);
    };
  }, [menu]);

  useLayoutEffect(() => {
    if (!menu || !menuRef.current) {
      setPosition(null);
      return;
    }
    const rect = menuRef.current.getBoundingClientRect();
    const maxLeft = Math.max(VIEWPORT_MARGIN, window.innerWidth - rect.width - VIEWPORT_MARGIN);
    const maxTop = Math.max(VIEWPORT_MARGIN, window.innerHeight - rect.height - VIEWPORT_MARGIN);
    const left = Math.min(maxLeft, Math.max(VIEWPORT_MARGIN, menu.x));
    const preferredTop =
      menu.y + rect.height + VIEWPORT_MARGIN > window.innerHeight ? menu.y - rect.height : menu.y;
    const top = Math.min(maxTop, Math.max(VIEWPORT_MARGIN, preferredTop));
    setPosition({ left, top });
  }, [menu]);

  useEffect(() => {
    if (!menu || !position) return;
    menuRef.current?.querySelector<HTMLButtonElement>(MENU_ITEM_SELECTOR)?.focus({
      preventScroll: true,
    });
  }, [menu, position]);

  const handleMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const buttons = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>(MENU_ITEM_SELECTOR) ?? []
    );
    if (buttons.length === 0) return;
    const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const delta = event.key === "ArrowDown" ? 1 : -1;
    const next = (current + delta + buttons.length) % buttons.length;
    buttons[next]?.focus();
  };

  if (!menu || typeof document === "undefined") return null;

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      aria-label={t("fileLink.menuLabel")}
      style={{
        left: position?.left ?? menu.x,
        top: position?.top ?? menu.y,
        visibility: position ? "visible" : "hidden",
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
      onKeyDown={handleMenuKeyDown}
      className="fixed z-[120] min-w-[200px] rounded-xl border border-bd-strong bg-elevated p-1.5 text-[12px] text-tx-primary dsw-shadow-popover"
    >
      {items.map((item) => {
        const Icon = item.icon;
        return (
          <React.Fragment key={item.action}>
            <button
              type="button"
              role="menuitem"
              onClick={() => void runAction(item.action, menu.href)}
              className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-tx-primary transition-colors hover:bg-hover focus-visible:bg-hover focus-visible:outline-none"
            >
              <Icon className="h-3.5 w-3.5 shrink-0 text-tx-secondary" strokeWidth={1.7} />
              <span className="truncate">{item.label}</span>
            </button>
            {item.dividerAfter && <div className="my-1 h-px bg-bd-subtle" aria-hidden="true" />}
          </React.Fragment>
        );
      })}
    </div>,
    document.body
  );
}
