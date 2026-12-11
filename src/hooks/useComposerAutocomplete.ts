import { useEffect, useRef, useState } from "react";
import { api } from "@/lib/tauri";
import {
  formatComposerFileReference,
  getComposerOffsets,
  getComposerRange,
  replaceComposerEditor,
} from "@/lib/composerEditor";
import type { ResourcesBundle } from "@/types/ipc";
import { usePluginStore } from "@/stores/usePluginStore";
import type { I18nKey } from "@/lib/i18n";

export interface AutocompleteItem {
  id: string;
  label: string;
  description?: string;
  insertText: string;
  kind: "command" | "skill" | "prompt" | "file";
}

interface UseComposerAutocompleteOptions {
  text: string;
  setText: (value: string) => void;
  cwd: string;
  resources: ResourcesBundle;
  editorRef: React.RefObject<HTMLDivElement | null>;
  t: (key: I18nKey, vars?: Record<string, string | number>) => string;
}

/**
 * Manages `/` command/skill/prompt and `@` workspace-file autocomplete for Composer.
 */
export function useComposerAutocomplete({
  text,
  setText,
  cwd,
  resources,
  editorRef,
  t,
}: UseComposerAutocompleteOptions) {
  const [acItems, setAcItems] = useState<AutocompleteItem[]>([]);
  const [acIndex, setAcIndex] = useState(0);
  const [acTrigger, setAcTrigger] = useState<"slash" | "at" | null>(null);
  const [selectionTick, setSelectionTick] = useState(0);
  const suppressSlashAcRef = useRef(false);
  const acItemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const plugins = usePluginStore((s) => s.plugins);

  // Load the inventory once so `/plugin:` suggestions work even before Settings is opened.
  useEffect(() => {
    void usePluginStore.getState().ensureLoaded();
  }, []);

  useEffect(() => {
    const editor = editorRef.current;
    if (!editor || !text.includes("@")) return;
    const doc = editor.ownerDocument;
    const onSelectionChange = () => {
      if (doc.activeElement === editor) {
        setSelectionTick((tick) => tick + 1);
      }
    };
    doc.addEventListener("selectionchange", onSelectionChange);
    return () => doc.removeEventListener("selectionchange", onSelectionChange);
  }, [editorRef, text]);

  useEffect(() => {
    const editor = editorRef.current;
    const range = editor ? getComposerRange(editor) : null;
    const cursorEnd =
      editor && range && range.collapsed
        ? getComposerOffsets(editor, range, text.length).end
        : text.length;
    const prefix = text.slice(0, cursorEnd);
    const atMatch = /(?:^|\s)@([^"\s@]*)$/.exec(prefix);
    if (atMatch && cwd) {
      const query = atMatch[1];
      let cancelled = false;
      api
        .workspaceSearchFiles(cwd, query, 12)
        .then((files) => {
          if (cancelled) return;
          const items: AutocompleteItem[] = files.map((f) => ({
            id: `file-${f}`,
            label: `@${f}`,
            insertText: `${formatComposerFileReference(f)} `,
            kind: "file",
          }));
          setAcItems(items);
          setAcIndex(0);
          setAcTrigger(items.length > 0 ? "at" : null);
        })
        .catch(() => {
          if (!cancelled) {
            setAcItems([]);
            setAcTrigger(null);
          }
        });
      return () => {
        cancelled = true;
      };
    }

    if (text.startsWith("/") && !text.includes("\n")) {
      if (suppressSlashAcRef.current) {
        setAcTrigger(null);
        setAcItems([]);
        return;
      }
      const q = text.slice(1).toLowerCase();
      const builtins: AutocompleteItem[] = [
        { id: "cmd-goal", label: "/goal", description: t("cmd.goalDesc"), insertText: "/goal ", kind: "command" },
        { id: "cmd-goal-pause", label: "/goal pause", description: t("cmd.goalPauseDesc"), insertText: "/goal pause", kind: "command" },
        { id: "cmd-goal-resume", label: "/goal resume", description: t("cmd.goalResumeDesc"), insertText: "/goal resume", kind: "command" },
        { id: "cmd-goal-complete", label: "/goal complete", description: t("cmd.goalCompleteDesc"), insertText: "/goal complete", kind: "command" },
        { id: "cmd-goal-clear", label: "/goal clear", description: t("cmd.goalClearDesc"), insertText: "/goal clear", kind: "command" },
        { id: "cmd-plan", label: "/plan", description: t("cmd.planDesc"), insertText: "/plan", kind: "command" },
        { id: "cmd-plan-off", label: "/plan off", description: t("cmd.planOffDesc"), insertText: "/plan off", kind: "command" },
        { id: "cmd-timeline", label: "/timeline", description: t("cmd.timelineDesc"), insertText: "/timeline ", kind: "command" },
        { id: "cmd-compact", label: "/compact", description: t("cmd.compactDesc"), insertText: "/compact ", kind: "command" },
        { id: "cmd-tree", label: "/tree", description: t("cmd.treeDesc"), insertText: "/tree", kind: "command" },
        { id: "cmd-fork", label: "/fork", description: t("cmd.forkDesc"), insertText: "/fork", kind: "command" },
        { id: "cmd-new", label: "/new", description: t("cmd.newDesc"), insertText: "/new", kind: "command" },
        { id: "cmd-export", label: "/export", description: t("cmd.exportDesc"), insertText: "/export", kind: "command" },
        { id: "cmd-copy", label: "/copy", description: t("cmd.copyDesc"), insertText: "/copy", kind: "command" },
        { id: "cmd-hotkeys", label: "/hotkeys", description: t("cmd.hotkeysDesc"), insertText: "/hotkeys", kind: "command" },
        { id: "cmd-models", label: "/models", description: t("cmd.modelsDesc"), insertText: "/models", kind: "command" },
        { id: "cmd-instructions", label: "/instructions", description: t("cmd.instructionsDesc"), insertText: "/instructions", kind: "command" },
        { id: "cmd-purge", label: "/purge", description: t("cmd.purgeDesc"), insertText: "/purge", kind: "command" },
        { id: "cmd-purge-on", label: "/purge on", description: t("cmd.purgeOnDesc"), insertText: "/purge on", kind: "command" },
        { id: "cmd-purge-off", label: "/purge off", description: t("cmd.purgeOffDesc"), insertText: "/purge off", kind: "command" },
        { id: "cmd-purge-mode", label: "/purge mode", description: t("cmd.purgeModeDesc"), insertText: "/purge mode ", kind: "command" },
        { id: "cmd-purge-status", label: "/purge status", description: t("cmd.purgeStatusDesc"), insertText: "/purge status", kind: "command" },
        { id: "cmd-settings", label: "/settings", description: t("cmd.settingsDesc"), insertText: "/settings", kind: "command" },
        { id: "cmd-resume", label: "/resume", description: t("cmd.resumeDesc"), insertText: "/resume", kind: "command" },
        { id: "cmd-name", label: "/name", description: t("cmd.nameDesc"), insertText: "/name ", kind: "command" },
        { id: "cmd-session", label: "/session", description: t("cmd.sessionDesc"), insertText: "/session", kind: "command" },
        { id: "cmd-login", label: "/login", description: t("cmd.loginDesc"), insertText: "/login", kind: "command" },
        { id: "cmd-logout", label: "/logout", description: t("cmd.logoutDesc"), insertText: "/logout ", kind: "command" },
        { id: "cmd-reload", label: "/reload", description: t("cmd.reloadDesc"), insertText: "/reload", kind: "command" },
        { id: "cmd-doctor", label: "/doctor", description: t("cmd.doctorDesc"), insertText: "/doctor", kind: "command" },
        { id: "cmd-quit", label: "/quit", description: t("cmd.quitDesc"), insertText: "/quit", kind: "command" },
      ];
      const pluginItems: AutocompleteItem[] = plugins.flatMap((plugin) =>
        plugin.enabled
          ? (plugin.commands ?? []).map((command) => ({
              id: `plugin-${plugin.id}-${command.id}`,
              label: `/plugin:${plugin.id}:${command.id}`,
              description: `${plugin.name} · ${command.title}`,
              insertText: `/plugin:${plugin.id}:${command.id} `,
              kind: "command" as const,
            }))
          : []
      );
      const skillItems: AutocompleteItem[] = resources.skills.map((s) => ({
        id: `skill-${s.location}`,
        label: `/skill:${s.name}`,
        description: s.description,
        insertText: `/skill:${s.name} `,
        kind: "skill",
      }));
      const promptItems: AutocompleteItem[] = resources.promptTemplates.map((p) => ({
        id: `prompt-${p.location}`,
        label: `/${p.name}`,
        description: p.description || t("cmd.promptDefault"),
        insertText: `/${p.name} `,
        kind: "prompt",
      }));
      const filtered = [...builtins, ...pluginItems, ...skillItems, ...promptItems]
        .filter((it) => it.label.toLowerCase().includes(q))
        .slice(0, 30);
      const exactLeafMatch =
        filtered.length === 1 &&
        filtered[0].insertText === text &&
        !filtered[0].insertText.endsWith(" ");
      setAcItems(exactLeafMatch ? [] : filtered);
      setAcIndex(0);
      setAcTrigger(!exactLeafMatch && filtered.length > 0 ? "slash" : null);
      return;
    }

    setAcTrigger(null);
    setAcItems([]);
  }, [text, selectionTick, resources, cwd, editorRef, t, plugins]);

  useEffect(() => {
    if (acTrigger && acItemRefs.current[acIndex]) {
      acItemRefs.current[acIndex]?.scrollIntoView({ block: "nearest" });
    }
  }, [acTrigger, acIndex]);

  const applyAutocomplete = (item: AutocompleteItem) => {
    const editor = editorRef.current;
    if (acTrigger === "slash") {
      suppressSlashAcRef.current = !item.insertText.endsWith(" ");
      setText(item.insertText);
      editor?.focus();
    } else if (acTrigger === "at") {
      const range = editor ? getComposerRange(editor) : null;
      const cursorEnd =
        editor && range && range.collapsed
          ? getComposerOffsets(editor, range, text.length).end
          : text.length;
      const prefix = text.slice(0, cursorEnd);
      const suffix = text.slice(cursorEnd);
      const nextPrefix = prefix.replace(/@([^"\s@]*)$/, item.insertText);
      const nextValue = `${nextPrefix}${suffix}`;
      editor?.focus();
      if (editor) {
        replaceComposerEditor(editor, nextValue, nextPrefix.length);
      }
      setText(nextValue);
    } else {
      editor?.focus();
    }
    setAcTrigger(null);
  };

  return {
    acItems,
    acIndex,
    setAcIndex,
    acTrigger,
    setAcTrigger,
    suppressSlashAcRef,
    acItemRefs,
    applyAutocomplete,
  };
}
