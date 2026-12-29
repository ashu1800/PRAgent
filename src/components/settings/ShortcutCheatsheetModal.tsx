import React, { useRef } from "react";
import { Keyboard, X } from "lucide-react";
import { DEFAULT_HOTKEYS, type HotkeyAction, useAppStore } from "@/stores/useAppStore";
import { useI18n } from "@/lib/i18n";
import { useFocusTrap } from "@/lib/useFocusTrap";
import { Kbd } from "@/components/ui/Kbd";
import { ModalBackdrop } from "@/components/ui/ModalShell";
import { useDelayedPresence } from "@/hooks/useDelayedPresence";

const isMac =
  typeof navigator !== "undefined" && /mac|iphone|ipad/i.test(navigator.platform ?? "");

function formatComboDisplay(combo: string): string {
  return combo
    .replace(/\bMod\b/g, isMac ? "⌘" : "Ctrl")
    .replace(/\bEscape\b/g, "Esc");
}

export const ShortcutCheatsheetModal: React.FC<{ onClosed?: () => void }> = ({ onClosed }) => {
  const open = useAppStore((s) => s.shortcutsOpen);
  const setShortcutsOpen = useAppStore((s) => s.setShortcutsOpen);
  const openSettings = useAppStore((s) => s.openSettings);
  const hotkeys = useAppStore((s) => s.hotkeys);
  const { t } = useI18n();
  const { mounted, state } = useDelayedPresence(open);
  const dialogRef = useFocusTrap<HTMLDivElement>(open);
  const overlayPressRef = useRef(false);

  React.useEffect(() => {
    if (!open && !mounted) onClosed?.();
  }, [mounted, onClosed, open]);

  if (!mounted) return null;

  const comboFor = (action: HotkeyAction) => {
    const combo = hotkeys[action] ?? DEFAULT_HOTKEYS[action];
    return formatComboDisplay(combo) || t("hotkeys.notSet");
  };

  const groups = [
    {
      title: t("cheatsheet.group.shell"),
      items: [
        { label: t("hotkeys.action.toggleSidebar"), combo: comboFor("toggleSidebar") },
        { label: t("win.back"), combo: "Alt+←" },
        { label: t("win.forward"), combo: "Alt+→" },
        { label: t("hotkeys.action.newSession"), combo: comboFor("newSession") },
        { label: t("hotkeys.action.openTree"), combo: comboFor("openTree") },
        { label: t("hotkeys.action.openSettings"), combo: comboFor("openSettings") },
        { label: t("win.fullscreen"), combo: "F11" },
        { label: t("cheatsheet.title"), combo: formatComboDisplay("Mod+/") },
      ],
    },
    {
      title: t("cheatsheet.group.panes"),
      items: [
        { label: t("hotkeys.action.toggleDiffPane"), combo: comboFor("toggleDiffPane") },
        { label: t("hotkeys.action.toggleTerminalPane"), combo: comboFor("toggleTerminalPane") },
        { label: t("hotkeys.action.toggleWorkbench"), combo: comboFor("toggleWorkbench") },
        { label: t("hotkeys.action.toggleTranscriptView"), combo: comboFor("toggleTranscriptView") },
      ],
    },
    {
      title: t("cheatsheet.group.composer"),
      items: [
        { label: t("cheatsheet.modelMenu"), combo: formatComboDisplay("Mod+Shift+I") },
        { label: t("cheatsheet.effortMenu"), combo: formatComboDisplay("Mod+Shift+E") },
        { label: t("hotkeys.action.togglePlanMode"), combo: comboFor("togglePlanMode") },
        { label: t("hotkeys.action.cycleModelForward"), combo: comboFor("cycleModelForward") },
        { label: t("hotkeys.action.cycleModelBackward"), combo: comboFor("cycleModelBackward") },
        { label: t("hotkeys.action.focusComposer"), combo: comboFor("focusComposer") },
        { label: t("hotkeys.action.compactSession"), combo: comboFor("compactSession") },
        { label: t("hotkeys.action.abortRun"), combo: comboFor("abortRun") },
      ],
    },
  ];

  return (
    <ModalBackdrop
      state={state}
      inert={!open || undefined}
      aria-hidden={!open || undefined}
      className="z-50 p-4"
      onMouseDown={(e) => {
        overlayPressRef.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        const startedOnBackdrop = overlayPressRef.current;
        overlayPressRef.current = false;
        if (e.target === e.currentTarget && startedOnBackdrop) {
          setShortcutsOpen(false);
        }
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal={open ? "true" : undefined}
        aria-labelledby="cheatsheet-dialog-title"
        data-state={state}
        onClick={(e) => e.stopPropagation()}
        className="pragent-animate-modal relative z-10 flex max-h-[82vh] w-full max-w-3xl flex-col rounded-[var(--ui-radius-dialog)] border border-bd-strong bg-elevated dsw-shadow-popover overflow-hidden"
      >
        <div className="flex items-center justify-between border-b border-bd-divider px-5 py-3.5">
          <div className="flex items-center gap-2">
            <Keyboard className="h-4 w-4 text-tx-secondary" strokeWidth={1.5} />
            <h2 id="cheatsheet-dialog-title" className="text-[14px] font-semibold text-tx-primary">
              {t("cheatsheet.title")}
            </h2>
          </div>
          <button
            type="button"
            aria-label={t("chat.dismiss")}
            onClick={() => setShortcutsOpen(false)}
            className="rounded-[var(--ui-radius-pill)] p-1 text-tx-muted transition-colors hover:bg-hover hover:text-tx-primary focus:outline-none focus-visible:ring-1 focus-visible:ring-bd-strong cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="grid grid-cols-1 gap-4 overflow-y-auto p-5 md:grid-cols-2 text-xs">
          {[groups.slice(0, 2), groups.slice(2)].map((colGroups, colIdx) => (
            <div key={colIdx} className="flex flex-col gap-4">
              {colGroups.map((group) => (
                <section
                  key={group.title}
                  className="rounded-[var(--ui-radius-card)] border border-bd-divider bg-surface/55 p-3.5 space-y-2"
                >
                  <h3 className="text-[11.5px] font-medium text-tx-secondary">{group.title}</h3>
                  <div className="divide-y divide-bd-divider">
                    {group.items.map((item) => {
                      const cleanLabel = item.label.replace(/\s*\(Alt\+[←→]\)$/, "");
                      return (
                        <div key={item.label} className="flex items-center justify-between gap-3 py-1.5">
                          <span className="text-tx-primary truncate">{cleanLabel}</span>
                          <Kbd className="shrink-0">{item.combo}</Kbd>
                        </div>
                      );
                    })}
                  </div>
                </section>
              ))}
            </div>
          ))}
        </div>

        <div className="flex items-center justify-between gap-3 border-t border-bd-divider px-5 py-3 text-[11.5px]">
          <span className="text-tx-muted">
            {t("cheatsheet.hint").split(/(Ctrl\\|Ctrl\+\\|⌘\\)/g).map((part, idx) =>
              /^(Ctrl\+\\|⌘\\)$/.test(part) ? (
                <Kbd key={idx} className="mx-1 align-baseline">
                  {part}
                </Kbd>
              ) : (
                <React.Fragment key={idx}>{part}</React.Fragment>
              )
            )}
          </span>
          <button
            type="button"
            onClick={() => {
              setShortcutsOpen(false);
              void openSettings("hotkeys");
            }}
            className="shrink-0 rounded-[var(--ui-radius-pill)] border border-bd-strong bg-canvas px-2.5 py-1 text-tx-primary hover:bg-hover transition-colors cursor-pointer"
          >
            {t("cheatsheet.customize")}
          </button>
        </div>
      </div>
    </ModalBackdrop>
  );
};
