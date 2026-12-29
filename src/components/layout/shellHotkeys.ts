/**
 * Pure hotkey matcher for the application shell.
 *
 * Combos are written like "Mod+B", "Ctrl+K", "Alt+Left", "Escape" or
 * "Shift+Tab". `mod` maps to exactly one of Ctrl/Meta (Cmd on macOS); when a
 * combo has no `mod`, Ctrl and Meta must match exactly. Shift and Alt are
 * always matched exactly.
 */
export interface HotkeyEvent {
  key: string;
  code?: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

export function matchesHotkey(e: HotkeyEvent, combo: string): boolean {
  if (!combo) return false;
  const parts = combo
    .split("+")
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  if (parts.length === 0) return false;

  const keyTarget = parts[parts.length - 1];
  const modifiers = new Set(parts.slice(0, -1));
  const wantMod = modifiers.has("mod");
  const wantCtrl = modifiers.has("ctrl");
  const wantMeta = modifiers.has("meta");
  const wantShift = modifiers.has("shift");
  const wantAlt = modifiers.has("alt");

  if (wantMod) {
    if (wantCtrl || wantMeta) {
      if (wantCtrl && !e.ctrlKey) return false;
      if (wantMeta && !e.metaKey) return false;
    } else if (e.ctrlKey === e.metaKey) {
      // "mod" means exactly one of Ctrl or Meta.
      return false;
    }
  } else if (e.ctrlKey !== wantCtrl || e.metaKey !== wantMeta) {
    return false;
  }
  if (wantShift !== e.shiftKey) return false;
  if (wantAlt !== e.altKey) return false;

  const actual = e.key.toLowerCase();
  if (keyTarget === "escape") return actual === "escape";
  if (keyTarget === "tab") return actual === "tab" || e.code === "Tab";
  if (keyTarget === "`" && e.code === "Backquote") return true;
  return actual === keyTarget;
}
