import React, { useRef } from "react";
import { Keyboard, X } from "lucide-react";
import { DEFAULT_HOTKEYS, type HotkeyAction, useAppStore } from "@/stores/useAppStore";
import { useI18n } from "@/lib/i18n";
import { useFocusTrap } from "@/lib/useFocusTrap";

const isMac =
  typeof navigator !== "undefined" && /mac|iphone|ipad/i.test(navigator.platform ?? "");

function formatComboDisplay(combo: string): string {
  return combo.replace(/\bMod\b/g, isMac ? "⌘" : "Ctrl");
}

export const ShortcutCheatsheetModal: React.FC = () => {
  const open = useAppStore((s) => s.shortcutsOpen);
  const setShortcutsOpen = useAppStore((s) => s.setShortcutsOpen);
  const openSettings = useAppStore((s) => s.openSettings);
  const hotkeys = useAppStore((s) => s.hotkeys);
  const { t } = useI18n();
  const dialogRef = useFocusTrap<HTMLDivElement>(open);
  const overlayPressRef = useRef(false);

  if (!open) return null;

  const comboFor = (action: HotkeyAction) =>
    formatComboDisplay(hotkeys[action] || DEFAULT_HOTKEYS[action]);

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
        { label: t("cheatsheet.permMenu"), combo: formatComboDisplay("Mod+Shift+M") },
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
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 backdrop-blur-[2px] p-4"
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
        aria-modal="true"
        aria-labelledby="cheatsheet-dialog-title"
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[82vh] w-full max-w-3xl flex-col rounded-[var(--ui-radius-dialog)] border border-bd-strong bg-elevated dsw-shadow-popover overflow-hidden"
      >
        <div className="flex items-center justify-between border-b-[0.5px] border-bd-divider px-5 py-3.5">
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
            className="rounded-[var(--ui-radius-pill)] p-1 text-tx-muted hover:bg-hover hover:text-tx-primary cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="grid grid-cols-1 gap-4 overflow-y-auto p-5 md:grid-cols-2 text-xs">
          {groups.map((group) => (
            <section
              key={group.title}
              className="rounded-[var(--ui-radius-card)] border border-[var(--ui-border-card)] bg-[var(--ui-bg-card)] p-3.5 space-y-2"
            >
              <h3 className="text-[11.5px] font-medium text-tx-secondary">{group.title}</h3>
              <div className="divide-y divide-bd-subtle">
                {group.items.map((item) => (
                  <div key={item.label} className="flex items-center justify-between gap-3 py-1.5">
                    <span className="text-tx-primary truncate">{item.label}</span>
                    <kbd className="shrink-0 rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-canvas px-1.5 py-0.5 font-mono text-[10.5px] text-tx-secondary">
                      {item.combo}
                    </kbd>
                  </div>
                ))}
              </div>
            </section>
          ))}
        </div>

        <div className="flex items-center justify-between gap-3 border-t-[0.5px] border-bd-divider px-5 py-3 text-[11.5px]">
          <span className="text-tx-muted">{t("cheatsheet.hint")}</span>
          <button
            type="button"
            onClick={() => {
              setShortcutsOpen(false);
              openSettings("hotkeys");
            }}
            className="shrink-0 rounded-[var(--ui-radius-pill)] border border-bd-strong bg-canvas px-2.5 py-1 text-tx-primary hover:bg-hover transition-colors cursor-pointer"
          >
            {t("cheatsheet.customize")}
          </button>
        </div>
      </div>
    </div>
  );
};
