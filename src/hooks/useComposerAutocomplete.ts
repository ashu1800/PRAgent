import { useEffect, useRef, useState } from "react";
import { api } from "@/lib/tauri";
import {
  formatComposerFileReference,
  getComposerOffsets,
  getComposerRange,
  replaceComposerEditor,
} from "@/lib/composerEditor";
import type { ResourcesBundle } from "@/types/ipc";
import { useSessionStore } from "@/stores/useSessionStore";
import { usePluginStore } from "@/stores/usePluginStore";
import type { I18nKey } from "@/lib/i18n";
import { isDesktopComputerUseSupported } from "@/lib/computerTool";

export type CommandGroup = "goals" | "workflow" | "computer" | "sessions" | "tools" | "plugins" | "skills" | "prompts";

export interface AutocompleteItem {
  group?: CommandGroup;
  id: string;
  label: string;
  description?: string;
  insertText: string;
  kind: "command" | "skill" | "prompt" | "file";
}

const FILE_SEARCH_DELAY_MS = 130;

const COMMAND_PREVIEWS: Record<string, string> = {
  "/logout": "[provider]",
  "/code-review": "[low|medium|high|xhigh|max] [--fix] [--comment] [<pr#>|<branch>|<path>] [--max-findings <n>|all]",
  "/skill:code-review": "[low|medium|high|xhigh|max] [--fix] [--comment] [<pr#>|<branch>|<path>] [--max-findings <n>|all]",
};

interface UseComposerAutocompleteOptions {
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
  setText,
  cwd,
  resources,
  editorRef,
  t,
}: UseComposerAutocompleteOptions) {
  // 普通文字和已插入的 @"文件" 都不需要复制 DOM 选区或刷新候选列表。
  const text = useSessionStore(({ composerDraft }) =>
    composerDraft.startsWith("/") || /(?:^|\s)@(?!")/.test(composerDraft) ? composerDraft : ""
  );
  const hasSlashTrigger = text.startsWith("/");
  const hasFileTrigger = text.includes("@");
  const [acItems, setAcItems] = useState<AutocompleteItem[]>([]);
  const [acIndex, setAcIndex] = useState(0);
  const [acTrigger, setAcTrigger] = useState<"slash" | "at" | null>(null);
  const [fileQuery, setFileQuery] = useState<string | null>(null);
  const sessionId = useSessionStore((s) => s.current?.sessionId);
  const [selectionTick, setSelectionTick] = useState(0);
  const [editorFocused, setEditorFocused] = useState(false);
  const suppressSlashAcRef = useRef(false);
  const acItemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const plugins = usePluginStore((s) => s.plugins);

  // Load the inventory once so `/plugin:` suggestions work even before Settings is opened.
  useEffect(() => {
    void usePluginStore.getState().ensureLoaded();
  }, []);

  useEffect(() => {
    const editor = editorRef.current;
    if (!editor || (!hasFileTrigger && !hasSlashTrigger)) return;
    const doc = editor.ownerDocument;
    setEditorFocused(doc.activeElement === editor);
    const onSelectionChange = () => {
      if (doc.activeElement === editor) {
        setSelectionTick((tick) => tick + 1);
      }
    };
    const onFocus = () => setEditorFocused(true);
    const onBlur = () => setEditorFocused(false);
    doc.addEventListener("selectionchange", onSelectionChange);
    editor.addEventListener("focus", onFocus);
    editor.addEventListener("blur", onBlur);
    return () => {
      doc.removeEventListener("selectionchange", onSelectionChange);
      editor.removeEventListener("focus", onFocus);
      editor.removeEventListener("blur", onBlur);
    };
  }, [editorRef, hasFileTrigger, hasSlashTrigger, cwd]);

  const editor = editorRef.current;
  const range = editor && hasSlashTrigger ? getComposerRange(editor) : null;
  const cursorEnd = editor && range && range.collapsed
    ? getComposerOffsets(editor, range, text.length).end
    : text.length;
  const commandMatch = cursorEnd === text.length && !text.includes("\n")
    ? /^(\/[^\s]+)( ?)$/.exec(text)
    : null;
  const command = commandMatch?.[1];
  const preview = command === "/goal" ? `[pause|resume|complete|clear|edit] | <${t("cmd.goalArgument")}>`
    : command === "/computer" ? `<${t("cmd.computerArgument")}>`
    : command === "/plan" ? `<${t("cmd.planArgument")}>|off`
    : command === "/name" ? `<${t("cmd.nameArgument")}>`
    : command ? COMMAND_PREVIEWS[command] : undefined;
  const commandPreview = editorFocused && range?.collapsed && preview
    ? `${commandMatch?.[2] ? "" : " "}${preview}`
    : "";

  useEffect(() => {
    const editor = editorRef.current;
    const range = editor && (hasFileTrigger || hasSlashTrigger) ? getComposerRange(editor) : null;
    const cursorEnd =
      editor && range && range.collapsed
        ? getComposerOffsets(editor, range, text.length).end
        : text.length;
    const prefix = text.slice(0, cursorEnd);
    const atMatch = /(?:^|\s)@([^"\s@]*)$/.exec(prefix);
    if (atMatch && cwd) {
      // 外点关闭后编辑器可能仍有焦点；迟到的 selectionchange 不应重开同一查询。
      if (fileQuery !== atMatch[1]) {
        setFileQuery(atMatch[1]);
        setAcTrigger("at");
      }
      return;
    }
    setFileQuery(null);

    if (text.startsWith("/") && !text.includes("\n")) {
      if (suppressSlashAcRef.current) {
        setAcTrigger(null);
        setAcItems([]);
        return;
      }
      const q = text.slice(1).toLowerCase();
      const builtins: AutocompleteItem[] = [
        { id: "cmd-goal", label: "/goal", description: t("cmd.goalDesc"), insertText: "/goal ", kind: "command", group: "goals" },
        ...(isDesktopComputerUseSupported() ? [{ id: "cmd-computer", label: "/computer", description: t("cmd.computerDesc"), insertText: "/computer ", kind: "command" as const, group: "computer" as const }] : []),
        { id: "cmd-plan", label: "/plan", description: t("cmd.planDesc"), insertText: "/plan", kind: "command", group: "workflow" },
        { id: "cmd-compact", label: "/compact", description: t("cmd.compactDesc"), insertText: "/compact ", kind: "command", group: "sessions" },
        { id: "cmd-tree", label: "/tree", description: t("cmd.treeDesc"), insertText: "/tree", kind: "command", group: "sessions" },
        { id: "cmd-fork", label: "/fork", description: t("cmd.forkDesc"), insertText: "/fork", kind: "command", group: "sessions" },
        { id: "cmd-new", label: "/new", description: t("cmd.newDesc"), insertText: "/new", kind: "command", group: "sessions" },
        { id: "cmd-clear", label: "/clear", description: t("cmd.clearDesc"), insertText: "/clear", kind: "command", group: "sessions" },
        { id: "cmd-export", label: "/export", description: t("cmd.exportDesc"), insertText: "/export", kind: "command", group: "sessions" },
        { id: "cmd-copy", label: "/copy", description: t("cmd.copyDesc"), insertText: "/copy", kind: "command", group: "sessions" },
        { id: "cmd-resume", label: "/resume", description: t("cmd.resumeDesc"), insertText: "/resume", kind: "command", group: "sessions" },
        { id: "cmd-name", label: "/name", description: t("cmd.nameDesc"), insertText: "/name ", kind: "command", group: "sessions" },
        { id: "cmd-session", label: "/session", description: t("cmd.sessionDesc"), insertText: "/session", kind: "command", group: "sessions" },
        { id: "cmd-hotkeys", label: "/hotkeys", description: t("cmd.hotkeysDesc"), insertText: "/hotkeys", kind: "command", group: "tools" },
        { id: "cmd-models", label: "/models", description: t("cmd.modelsDesc"), insertText: "/models", kind: "command", group: "tools" },
        { id: "cmd-settings", label: "/settings", description: t("cmd.settingsDesc"), insertText: "/settings", kind: "command", group: "tools" },
        { id: "cmd-login", label: "/login", description: t("cmd.loginDesc"), insertText: "/login", kind: "command", group: "tools" },
        { id: "cmd-logout", label: "/logout", description: t("cmd.logoutDesc"), insertText: "/logout ", kind: "command", group: "tools" },
        { id: "cmd-reload", label: "/reload", description: t("cmd.reloadDesc"), insertText: "/reload", kind: "command", group: "tools" },
        { id: "cmd-doctor", label: "/doctor", description: t("cmd.doctorDesc"), insertText: "/doctor", kind: "command", group: "tools" },
        { id: "cmd-quit", label: "/quit", description: t("cmd.quitDesc"), insertText: "/quit", kind: "command", group: "tools" },
      ];
      const pluginItems: AutocompleteItem[] = plugins.flatMap<AutocompleteItem>((plugin) =>
        plugin.enabled
          ? (plugin.commands ?? []).map((command) => ({
              id: `plugin-${plugin.id}-${command.id}`,
              label: `/plugin:${plugin.id}:${command.id}`,
              description: `${plugin.name} · ${command.title}`,
              insertText: `/plugin:${plugin.id}:${command.id} `,
              kind: "command",
              group: "plugins",
            }))
          : []
      );
      const skillItems: AutocompleteItem[] = resources.skills.map((s) => ({
        id: `skill-${s.location}`,
        label: `/skill:${s.name}`,
        description: s.description,
        insertText: `/skill:${s.name} `,
        kind: "skill",
        group: "skills",
      }));
      const promptItems: AutocompleteItem[] = resources.promptTemplates.map((p) => ({
        id: `prompt-${p.location}`,
        label: `/${p.name}`,
        description: p.description || t("cmd.promptDefault"),
        insertText: `/${p.name} `,
        kind: "prompt",
        group: "prompts",
      }));
      const filtered = [...builtins, ...pluginItems, ...skillItems, ...promptItems]
        .filter((it) => it.label.toLowerCase().includes(q));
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
    setAcItems((items) => items.length === 0 ? items : []);
  }, [text, hasFileTrigger, hasSlashTrigger, selectionTick, fileQuery, resources, cwd, editorRef, t, plugins]);

  // 只按实际查询词防抖，避免 input 和 selectionchange 重复发起相同的 IPC。
  useEffect(() => {
    if (acTrigger !== "at" || fileQuery === null || !cwd) return;
    const q = fileQuery.toLowerCase();
    const computerMentionItems: AutocompleteItem[] =
      isDesktopComputerUseSupported() && (!q || "computer".includes(q))
        ? [
            {
              id: "mention-computer",
              label: "@Computer",
              description: t("cmd.computerMentionDesc"),
              insertText: "@Computer ",
              kind: "command",
              group: "computer",
            },
          ]
        : [];
    setAcItems(computerMentionItems);
    setAcIndex(0);
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      const files = await api.workspaceSearchFiles(cwd, fileQuery, 12).catch(() => []);
      if (cancelled) return;
      const merged: AutocompleteItem[] = [
        ...computerMentionItems,
        ...files.map((file) => ({
          id: `file-${file}`,
          label: `@${file}`,
          insertText: `${formatComposerFileReference(file)} `,
          kind: "file" as const,
        })),
      ];
      if (!merged.length) {
        setAcTrigger(null);
        return;
      }
      setAcItems(merged);
    }, FILE_SEARCH_DELAY_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [acTrigger, fileQuery, cwd, sessionId, t]);

  useEffect(() => {
    if (acTrigger !== "at") return;
    const item = acItemRefs.current[acIndex];
    const list = item?.parentElement;
    if (!item || !list) return;
    // 仅调整 @ 文件列表自身滚动位置，避免 scrollIntoView 连带滚动外层聊天区。
    const top = item.offsetTop;
    const bottom = top + item.offsetHeight;
    if (top < list.scrollTop + 6) list.scrollTop = Math.max(0, top - 6);
    else if (bottom > list.scrollTop + list.clientHeight - 6) {
      list.scrollTop = bottom - list.clientHeight + 6;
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
    commandPreview,
    acIndex,
    setAcIndex,
    acTrigger,
    setAcTrigger,
    suppressSlashAcRef,
    acItemRefs,
    applyAutocomplete,
  };
}
