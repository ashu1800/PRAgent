import React, { useEffect, useMemo, useRef, useState } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  ArrowUp,
  Plus,
  X,
  ChevronDown,
  FastForward,
  FileCode2,
  Terminal,
  Sparkles,
  Shield,
  ShieldAlert,
  Check,
  Settings,
  Compass,
  Target,
} from "lucide-react";
import { useSessionStore } from "@/stores/useSessionStore";
import { useConfigStore } from "@/stores/useConfigStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { useAppStore } from "@/stores/useAppStore";
import { api } from "@/lib/tauri";
import {
  computeSessionMetrics,
  expandPromptTemplateSinglePass,
  extractUserPromptText,
  filterScopedModels,
  formatCacheHitRate,
  nextPermissionPolicy,
  normalizePermissionPolicy,
} from "@/lib/agentHelpers";
import { safeCopyText } from "@/lib/clipboard";
import { useI18n } from "@/lib/i18n";
import { ThinkingLevelSlider } from "./ThinkingLevelSlider";
import { ContextMeter } from "./ContextMeter";
import type { ImageAttachment, ThinkingLevel } from "@/types/ipc";

const THINKING_OPTIONS: { value: ThinkingLevel; label: string }[] = [
  { value: "off", label: "Off" },
  { value: "minimal", label: "Min" },
  { value: "low", label: "Low" },
  { value: "medium", label: "Med" },
  { value: "high", label: "High" },
  { value: "xhigh", label: "Max" },
];

interface AutocompleteItem {
  id: string;
  label: string;
  description?: string;
  insertText: string;
  kind: "command" | "skill" | "prompt" | "file";
}

interface ComposerProps {
  heroMode?: boolean;
  onPickWorkspace?: () => void;
}

export const Composer: React.FC<ComposerProps> = ({
  heroMode = false,
  onPickWorkspace,
}) => {
  const current = useSessionStore((s) => s.current);
  const sessions = useSessionStore((s) => s.sessions);
  const isRunning = useSessionStore((s) => s.isRunning);
  const text = useSessionStore((s) => s.composerDraft);
  const setText = useSessionStore((s) => s.setComposerDraft);
  const sendPrompt = useSessionStore((s) => s.sendPrompt);
  const runInlineBash = useSessionStore((s) => s.runInlineBash);
  const abortRun = useSessionStore((s) => s.abortRun);
  const setModel = useSessionStore((s) => s.setModel);
  const setThinkingLevel = useSessionStore((s) => s.setThinkingLevel);
  const draftPlanMode = useSessionStore((s) => s.draftPlanMode);
  const setPlanMode = useSessionStore((s) => s.setPlanMode);
  const togglePlanMode = useSessionStore((s) => s.togglePlanMode);
  const runGoalAction = useSessionStore((s) => s.runGoalAction);
  const compactNow = useSessionStore((s) => s.compactNow);
  const createNewSession = useSessionStore((s) => s.createNewSession);
  const openSession = useSessionStore((s) => s.openSession);
  const loadSessionList = useSessionStore((s) => s.loadSessionList);
  const renameSession = useSessionStore((s) => s.renameSession);
  const forkFrom = useSessionStore((s) => s.forkFrom);

  const bundle = useConfigStore((s) => s.bundle);
  const resources = useConfigStore((s) => s.resources);
  const refreshConfig = useConfigStore((s) => s.refreshConfig);
  const refreshResources = useConfigStore((s) => s.refreshResources);
  const saveSettings = useConfigStore((s) => s.saveSettings);
  const openSettings = useAppStore((s) => s.openSettings);
  const setTreeModalOpen = useAppStore((s) => s.setTreeModalOpen);
  const triggerSessionSearch = useAppStore((s) => s.triggerSessionSearch);

  const cwd = useWorkspaceStore((s) => s.cwd);
  const refreshTree = useWorkspaceStore((s) => s.refreshTree);
  const refreshGitDiff = useWorkspaceStore((s) => s.refreshGitDiff);
  const { t } = useI18n();

  const [queueMode, setQueueMode] = useState<"steer" | "followUp">("steer");
  const [modelPopoverOpen, setModelPopoverOpen] = useState(false);
  const [acItems, setAcItems] = useState<AutocompleteItem[]>([]);
  const [acIndex, setAcIndex] = useState(0);
  const [acTrigger, setAcTrigger] = useState<"slash" | "at" | null>(null);
  const [notice, setNotice] = useState<{ text: string; isError: boolean } | null>(null);
  const [previewImage, setPreviewImage] = useState<ImageAttachment | null>(null);

  const images = useSessionStore((s) => s.composerImages);
  const setImages = useSessionStore((s) => s.setComposerImages);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const suppressSlashAcRef = useRef(false);
  const acItemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const sentHistoryRef = useRef<string[]>([]);
  const historyIdxRef = useRef<number>(-1);
  const draftBeforeHistoryRef = useRef<string>("");
  const noticeTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (noticeTimerRef.current !== null) {
        window.clearTimeout(noticeTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!previewImage) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPreviewImage(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [previewImage]);

  useEffect(() => {
    if (!modelPopoverOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setModelPopoverOpen(false);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [modelPopoverOpen]);

  const promptHistory = useMemo(() => {
    const hist: string[] = [];
    for (const entry of current?.linearEntries || []) {
      if (entry.kind === "message" && entry.message.role === "user") {
        const msgText = extractUserPromptText(entry.message.content);
        if (msgText && hist[hist.length - 1] !== msgText) {
          hist.push(msgText);
        }
      }
    }
    for (const h of sentHistoryRef.current) {
      if (h && hist[hist.length - 1] !== h) {
        hist.push(h);
      }
    }
    return hist.slice(-100);
  }, [current?.sessionId, current?.linearEntries?.length]);

  const flashNotice = (msg: string, isError = false) => {
    setNotice({ text: msg, isError });
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current);
    }
    noticeTimerRef.current = window.setTimeout(() => {
      setNotice((prev) => (prev?.text === msg ? null : prev));
      noticeTimerRef.current = null;
    }, 3200);
  };

  const allConfiguredModels = useMemo(() => {
    if (!bundle) return [];
    return bundle.resolvedProviders.flatMap((p) => p.models);
  }, [bundle]);

  const enabledPatterns = bundle?.effectiveSettings.enabledModels;
  const isScoped = Boolean(enabledPatterns && enabledPatterns.length > 0);

  const allModels = useMemo(
    () => filterScopedModels(allConfiguredModels, enabledPatterns),
    [allConfiguredModels, enabledPatterns]
  );

  const activeModelObj = useMemo(() => {
    if (!current || !current.activeProvider || !current.activeModelId) return null;
    return (
      allConfiguredModels.find(
        (m) => m.provider === current.activeProvider && m.id === current.activeModelId
      ) || null
    );
  }, [allConfiguredModels, current]);
  const hasMultipleProviders = useMemo(
    () => new Set(allModels.map((model) => model.provider)).size > 1,
    [allModels]
  );

  // If the session has no valid configured model yet, bind automatically once models exist.
  useEffect(() => {
    if (current && !activeModelObj && allModels.length > 0) {
      setModel(allModels[0].provider, allModels[0].id);
    }
  }, [current?.sessionId, activeModelObj, allModels, setModel]);

  // Auto-resize textarea
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    const minH = heroMode ? 52 : 36;
    el.style.height = `${Math.min(280, Math.max(minH, el.scrollHeight))}px`;
  }, [text, heroMode]);

  // Autocomplete detection for `/` and `@`
  useEffect(() => {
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
        { id: "cmd-compact", label: "/compact", description: t("cmd.compactDesc"), insertText: "/compact ", kind: "command" },
        { id: "cmd-tree", label: "/tree", description: t("cmd.treeDesc"), insertText: "/tree", kind: "command" },
        { id: "cmd-fork", label: "/fork", description: t("cmd.forkDesc"), insertText: "/fork", kind: "command" },
        { id: "cmd-new", label: "/new", description: t("cmd.newDesc"), insertText: "/new", kind: "command" },
        { id: "cmd-export", label: "/export", description: t("cmd.exportDesc"), insertText: "/export", kind: "command" },
        { id: "cmd-copy", label: "/copy", description: t("cmd.copyDesc"), insertText: "/copy", kind: "command" },
        { id: "cmd-scoped", label: "/scoped-models", description: t("cmd.scopedModelsDesc"), insertText: "/scoped-models", kind: "command" },
        { id: "cmd-hotkeys", label: "/hotkeys", description: t("cmd.hotkeysDesc"), insertText: "/hotkeys", kind: "command" },
        { id: "cmd-models", label: "/models", description: t("cmd.modelsDesc"), insertText: "/models", kind: "command" },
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
      const filtered = [...builtins, ...skillItems, ...promptItems]
        .filter((it) => it.label.toLowerCase().includes(q))
        .slice(0, 30);
      setAcItems(filtered);
      setAcIndex(0);
      setAcTrigger(filtered.length > 0 ? "slash" : null);
      return;
    }

    const atMatch = /(?:^|\s)@([^\s@]*)$/.exec(text);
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
            insertText: `@${f} `,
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

    setAcTrigger(null);
    setAcItems([]);
  }, [text, resources, cwd, t]);

  useEffect(() => {
    if (acTrigger && acItemRefs.current[acIndex]) {
      acItemRefs.current[acIndex]?.scrollIntoView({ block: "nearest" });
    }
  }, [acTrigger, acIndex]);

  const applyAutocomplete = (item: AutocompleteItem) => {
    if (acTrigger === "slash") {
      suppressSlashAcRef.current = !item.insertText.includes(" ");
      setText(item.insertText);
    } else if (acTrigger === "at") {
      setText(text.replace(/@([^\s@]*)$/, item.insertText));
    }
    setAcTrigger(null);
    textareaRef.current?.focus();
  };

  const handleFilesToImages = async (files: FileList | File[]) => {
    const arr = Array.from(files);
    for (const f of arr) {
      if (!f.type.startsWith("image/")) continue;
      const reader = new FileReader();
      reader.onload = () => {
        const res = String(reader.result || "");
        const comma = res.indexOf(",");
        if (comma >= 0) {
          const prev = useSessionStore.getState().composerImages;
          setImages([...prev, { data: res.slice(comma + 1), mimeType: f.type, name: f.name }]);
        }
      };
      reader.readAsDataURL(f);
    }
  };

  const handlePaste = (e: React.ClipboardEvent) => {
    const items = e.clipboardData?.files;
    if (items && items.length > 0) {
      const hasImg = Array.from(items).some((f) => f.type.startsWith("image/"));
      if (hasImg) {
        e.preventDefault();
        handleFilesToImages(items);
      }
    }
  };

  const handleSubmit = async (modeOverride?: "steer" | "followUp") => {
    if (!cwd) {
      onPickWorkspace?.();
      return;
    }
    const raw = text.trim();
    if (!raw && images.length === 0) return;

    const savedDraft = text;
    const savedImages = [...images];
    let clearedDraft = false;
    const clearDraftNow = () => {
      clearedDraft = true;
      setText("");
      setImages([]);
      setAcTrigger(null);
    };

    try {
      if (raw === "/models") {
        setText("");
        openSettings("models");
        return;
      }
      if (raw === "/settings") {
        setText("");
        openSettings("general");
        return;
      }
      if (raw === "/reload") {
        clearDraftNow();
        await refreshConfig(cwd || undefined);
        if (cwd) await refreshResources(cwd);
        await loadSessionList();
        flashNotice(t("composer.reloadedNotice"));
        return;
      }
      if (raw === "/doctor") {
        clearDraftNow();
        const report = await api.systemDoctor(cwd || undefined);
        const issueSummary =
          report.issues.length > 0 ? ` (${report.issues.slice(0, 2).join("; ")})` : "";
        flashNotice(
          t("composer.doctorReport", {
            providers: report.providerCount,
            models: report.modelCount,
            shell: report.shellName,
            issues: report.issues.length,
          }) + issueSummary
        );
        return;
      }
      if (raw === "/login") {
        setText("");
        openSettings("models");
        flashNotice(t("composer.loginNotice"));
        return;
      }
      if (raw === "/logout" || raw.startsWith("/logout ")) {
        const targetProv = raw.slice("/logout".length).trim();
        clearDraftNow();
        if (targetProv) {
          await api.authLogout(targetProv);
          await refreshConfig(cwd || undefined);
          flashNotice(t("composer.logoutNotice", { provider: targetProv }));
        } else {
          openSettings("models");
        }
        return;
      }
      if (raw === "/session") {
        setText("");
        if (!current) {
          flashNotice(t("composer.sessionNoneNotice"));
          return;
        }
        const { totalTokens, cacheHitRatePct } = computeSessionMetrics(current.contextStats);
        flashNotice(
          t("composer.sessionStatsNotice", {
            name: current.name || current.sessionId.slice(0, 8),
            model: current.activeModelId || t("composer.noModel"),
            msgs: current.linearEntries.filter((e) => e.kind === "message").length,
            tokens: totalTokens.toLocaleString(),
            cache: formatCacheHitRate(cacheHitRatePct),
            perm: permissionLabel,
          })
        );
        return;
      }
      if (raw === "/quit" || raw === "/exit") {
        setText("");
        await getCurrentWindow().close();
        return;
      }
      if (raw === "/resume" || raw.startsWith("/resume ")) {
        const q = raw.slice("/resume".length).trim().toLowerCase();
        setText("");
        if (q) {
          const match = sessions.find(
            (s) =>
              s.sessionId.toLowerCase().startsWith(q) ||
              (s.name || "").toLowerCase().includes(q) ||
              s.previewText.toLowerCase().includes(q)
          );
          if (match) {
            await openSession(match.sessionPath);
            return;
          }
        }
        triggerSessionSearch();
        return;
      }
      if (raw === "/name" || raw.startsWith("/name ")) {
        const targetName = raw.slice("/name".length).trim();
        clearDraftNow();
        if (current && targetName) {
          await renameSession(targetName);
          flashNotice(t("composer.renamedNotice", { name: targetName }));
        } else if (current) {
          const next = window.prompt(t("header.renamePrompt"), current.name || "");
          if (next && next.trim()) {
            await renameSession(next.trim());
            flashNotice(t("composer.renamedNotice", { name: next.trim() }));
          }
        }
        return;
      }
      if (raw === "/scoped-models") {
        setText("");
        openSettings("agent");
        return;
      }
      if (raw === "/hotkeys") {
        setText("");
        openSettings("hotkeys");
        return;
      }
      if (raw === "/new") {
        clearDraftNow();
        await createNewSession(cwd);
        return;
      }
      if (raw === "/plan") {
        clearDraftNow();
        const next = await togglePlanMode();
        flashNotice(next ? t("plan.enabledNotice") : t("plan.disabledNotice"));
        return;
      }
      if (raw === "/plan on") {
        clearDraftNow();
        await setPlanMode(true);
        flashNotice(t("plan.enabledNotice"));
        return;
      }
      if (raw === "/plan off" || raw === "/plan exit" || raw === "/plan cancel") {
        clearDraftNow();
        await setPlanMode(false);
        flashNotice(t("plan.disabledNotice"));
        return;
      }
      if (raw === "/goal") {
        setText("");
        const g = current?.goalState;
        flashNotice(
          g
            ? `${t("goal.statusPrefix")}: ${g.objective} (${g.roundsUsed}/${g.maxGoalRounds})`
            : t("goal.usageHint")
        );
        return;
      }
      if (raw === "/goal pause") {
        clearDraftNow();
        await runGoalAction("pause");
        flashNotice(t("goal.pausedNotice"));
        return;
      }
      if (raw === "/goal complete") {
        clearDraftNow();
        await runGoalAction("complete");
        flashNotice(t("goal.completedNotice"));
        return;
      }
      if (raw === "/goal clear") {
        clearDraftNow();
        await runGoalAction("clear");
        flashNotice(t("goal.clearedNotice"));
        return;
      }
      if (raw === "/goal resume") {
        clearDraftNow();
        if (current?.goalState) {
          const updated = await runGoalAction("resume");
          if (updated && !isRunning) {
            await sendPrompt(
              t("goal.continuePrompt", {
                used: updated.roundsUsed,
                max: updated.maxGoalRounds,
                objective: updated.objective,
              }),
              [],
              "normal",
              () => {
                refreshTree();
                refreshGitDiff();
              }
            );
          }
        } else {
          flashNotice(t("goal.noneNotice"));
        }
        return;
      }
      if (raw.startsWith("/goal edit ")) {
        const nextObj = raw.slice("/goal edit ".length).trim();
        if (nextObj) {
          clearDraftNow();
          await runGoalAction("edit", nextObj);
          flashNotice(t("goal.updatedNotice"));
        }
        return;
      }
      if (raw === "/copy") {
        setText("");
        const entries = current?.linearEntries || [];
        let lastReply = "";
        for (let i = entries.length - 1; i >= 0; i -= 1) {
          const e = entries[i];
          if (e.kind === "message" && e.message.role === "assistant") {
            lastReply = e.message.content
              .filter((p): p is { type: "text"; text: string } => p.type === "text")
              .map((p) => p.text)
              .join("\n\n")
              .trim();
            if (lastReply) break;
          }
        }
        if (lastReply) {
          const ok = await safeCopyText(lastReply);
          flashNotice(ok ? t("composer.copiedLastReply") : "Copy failed", !ok);
        } else {
          flashNotice(t("composer.noAssistantReply"));
        }
        return;
      }

      const activeSession = current || (await createNewSession(cwd));
      if (!activeSession) return;

      if (raw.startsWith("/goal ")) {
        const obj = raw.slice("/goal ".length).trim();
        if (obj) {
          clearDraftNow();
          await runGoalAction("set", obj);
          const mode = isRunning ? modeOverride || "steer" : "normal";
          await sendPrompt(
            `Goal objective set: ${obj}\nWork persistently step-by-step until verified complete, then call update_goal(action="complete"). If blocked on user/external action, call update_goal(action="blocked").`,
            savedImages,
            mode,
            () => {
              refreshTree();
              refreshGitDiff();
            }
          );
          return;
        }
      }

      if (raw === "/export") {
        clearDraftNow();
        const baseName = (activeSession.name || `pragent-${activeSession.sessionId.slice(0, 8)}`)
          .replace(/[\\/:*?"<>|]/g, "-");
        const dest = await save({
          defaultPath: `${baseName}.html`,
          filters: [{ name: "HTML", extensions: ["html"] }],
        });
        if (dest) {
          await api.sessionExportHtml(activeSession.sessionId, dest);
          flashNotice(t("composer.exportedHtml", { path: dest }));
        }
        return;
      }
      if (raw.startsWith("!") && !isRunning) {
        const excludeFromContext = raw.startsWith("!!");
        const cmd = (excludeFromContext ? raw.slice(2) : raw.slice(1)).trim();
        if (cmd) {
          clearDraftNow();
          await runInlineBash(cmd, excludeFromContext);
          return;
        }
      }

      if (raw === "/tree") {
        setText("");
        setTreeModalOpen(true);
        return;
      }
      if (raw === "/fork") {
        clearDraftNow();
        if (activeSession.activeLeafId) await forkFrom(activeSession.activeLeafId);
        return;
      }
      if (raw === "/compact" || raw.startsWith("/compact ")) {
        clearDraftNow();
        const instr = raw.slice("/compact".length).trim() || undefined;
        await compactNow(instr);
        return;
      }

      let outgoing = raw;
      if (raw.startsWith("/plan ")) {
        const task = raw.slice(6).trim();
        if (task) {
          await setPlanMode(true);
          outgoing = task;
        }
      } else if (raw.startsWith("/skill:")) {
        const spaceIdx = raw.indexOf(" ");
        const skillName = spaceIdx > 0 ? raw.slice(7, spaceIdx) : raw.slice(7);
        const rest = spaceIdx > 0 ? raw.slice(spaceIdx + 1).trim() : "";
        const found = resources.skills.find((s) => s.name === skillName);
        if (found) {
          outgoing = `Use the skill "${found.name}" located at "${found.location}". Read it first with the read tool, then complete: ${rest || "follow the skill instructions."}`;
        }
      } else if (raw.startsWith("/")) {
        const spaceIdx = raw.indexOf(" ");
        const cmdName = spaceIdx > 0 ? raw.slice(1, spaceIdx) : raw.slice(1);
        const argsStr = spaceIdx > 0 ? raw.slice(spaceIdx + 1).trim() : "";
        const tpl = resources.promptTemplates.find((p) => p.name === cmdName);
        if (tpl) {
          outgoing = expandPromptTemplateSinglePass(tpl.content, argsStr);
        }
      }

      if (raw && sentHistoryRef.current[sentHistoryRef.current.length - 1] !== raw) {
        sentHistoryRef.current.push(raw);
        if (sentHistoryRef.current.length > 100) sentHistoryRef.current.shift();
      }
      historyIdxRef.current = -1;
      draftBeforeHistoryRef.current = "";
      clearDraftNow();

      const mode = isRunning ? modeOverride || queueMode : "normal";
      await sendPrompt(outgoing, savedImages, mode, () => {
        refreshTree();
        refreshGitDiff();
      });
    } catch (err) {
      if (clearedDraft) {
        if (!useSessionStore.getState().composerDraft && savedDraft) {
          setText(savedDraft);
        }
        if (useSessionStore.getState().composerImages.length === 0 && savedImages.length > 0) {
          setImages(savedImages);
        }
      }
      flashNotice(String(err), true);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (acTrigger && acItems.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setAcIndex((i) => (i + 1) % acItems.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setAcIndex((i) => (i - 1 + acItems.length) % acItems.length);
        return;
      }
      if ((e.key === "Tab" && !e.shiftKey) || (e.key === "Enter" && !e.shiftKey)) {
        e.preventDefault();
        applyAutocomplete(acItems[acIndex]);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setAcTrigger(null);
        return;
      }
    }

    if (
      e.key === "ArrowUp" &&
      !e.shiftKey &&
      !e.altKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      promptHistory.length > 0
    ) {
      const el = e.currentTarget;
      const atTop =
        (el.selectionStart === 0 && el.selectionEnd === 0) || !text.includes("\n");
      if (atTop) {
        e.preventDefault();
        if (historyIdxRef.current === -1) {
          draftBeforeHistoryRef.current = text;
          historyIdxRef.current = promptHistory.length - 1;
        } else if (historyIdxRef.current > 0) {
          historyIdxRef.current -= 1;
        }
        suppressSlashAcRef.current = true;
        setText(promptHistory[historyIdxRef.current] ?? "");
        return;
      }
    }

    if (
      e.key === "ArrowDown" &&
      !e.shiftKey &&
      !e.altKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      historyIdxRef.current >= 0
    ) {
      const el = e.currentTarget;
      const atBottom =
        (el.selectionStart === el.value.length && el.selectionEnd === el.value.length) ||
        !text.includes("\n");
      if (atBottom) {
        e.preventDefault();
        if (historyIdxRef.current < promptHistory.length - 1) {
          historyIdxRef.current += 1;
          suppressSlashAcRef.current = true;
          setText(promptHistory[historyIdxRef.current] ?? "");
        } else {
          historyIdxRef.current = -1;
          suppressSlashAcRef.current = false;
          setText(draftBeforeHistoryRef.current);
        }
        return;
      }
    }

    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (isRunning && e.altKey) {
        handleSubmit("followUp");
      } else {
        handleSubmit();
      }
    }
  };

  const trimmedLeft = text.trimStart();
  const inlineBashMode: "excluded" | "context" | null = !isRunning
    ? trimmedLeft.startsWith("!!")
      ? "excluded"
      : trimmedLeft.startsWith("!")
        ? "context"
        : null
    : null;

  const planMode = current ? current.planMode : draftPlanMode;
  const permissionMode = normalizePermissionPolicy(bundle?.effectiveSettings.permissionMode);
  const permissionLabel =
    permissionMode === "readOnly"
      ? t("perm.readOnly")
      : permissionMode === "confirm"
      ? t("perm.confirm")
      : t("perm.full");
  const permissionTip =
    permissionMode === "readOnly"
      ? t("perm.readOnlyTip")
      : permissionMode === "confirm"
      ? t("perm.confirmTip")
      : t("perm.fullTip");

  const cyclePermissionMode = async () => {
    const nextPerm = nextPermissionPolicy(permissionMode);
    const nextLabel =
      nextPerm === "readOnly"
        ? t("perm.readOnly")
        : nextPerm === "confirm"
        ? t("perm.confirm")
        : t("perm.full");
    try {
      await saveSettings(
        { ...(bundle?.globalSettings || {}), permissionMode: nextPerm },
        "global",
        cwd || undefined
      );
      flashNotice(t("perm.switchedNotice", { mode: nextLabel }));
    } catch (err) {
      flashNotice(String(err), true);
    }
  };

  const isWorkspaceTrigger = !cwd;
  const hasDraft = Boolean(text.trim()) || images.length > 0;
  const showStopButton = isRunning && !hasDraft;
  const displayModelObj = activeModelObj || (!current && allModels.length > 0 ? allModels[0] : null);
  const effectiveThinkingLevel: ThinkingLevel = current?.thinkingLevel ?? "off";
  const visibleThinkingOptions = useMemo(() => {
    const configured = displayModelObj?.reasoningLevels;
    if (!configured || configured.length === 0) return THINKING_OPTIONS;
    const allowed = new Set(configured.map((lv) => lv.level.toLowerCase()));
    return THINKING_OPTIONS.filter(
      (opt) =>
        opt.value === "off" ||
        allowed.has(opt.value) ||
        (opt.value === "xhigh" && allowed.has("max"))
    );
  }, [displayModelObj?.reasoningLevels]);
  return (
    <div className="relative w-full">
      {/* Slash / File Autocomplete Popover */}
      {acTrigger && acItems.length > 0 && (
        <div className="absolute bottom-full left-0 right-0 mb-2 max-h-60 overflow-y-auto rounded-2xl bg-elevated dsw-shadow-popover p-1.5 z-30">
          {acItems.map((it, idx) => (
            <button
              key={it.id}
              ref={(el) => {
                acItemRefs.current[idx] = el;
              }}
              type="button"
              onClick={() => applyAutocomplete(it)}
              className={`flex w-full items-center gap-2 rounded-xl px-3 py-1.5 text-left text-xs ${
                idx === acIndex
                  ? "bg-accent-subtle text-accent-ink"
                  : "text-tx-primary hover:bg-hover"
              }`}
            >
              {it.kind === "file" ? (
                <FileCode2 className="w-3.5 h-3.5 shrink-0 text-tx-tertiary" />
              ) : it.kind === "skill" ? (
                <Sparkles className="w-3.5 h-3.5 shrink-0 text-accent" />
              ) : (
                <Terminal className="w-3.5 h-3.5 shrink-0 text-tx-tertiary" />
              )}
              <span className="font-mono font-medium shrink-0">{it.label}</span>
              {it.description && (
                <span className="truncate text-tx-tertiary text-[11px]">{it.description}</span>
              )}
            </button>
          ))}
        </div>
      )}

      {/* DSH InputBar Card: rounded-[24px], balanced inner padding & neutral dark surface */}
      <div
        onClick={isWorkspaceTrigger ? onPickWorkspace : undefined}
        className={`relative flex flex-col gap-3 rounded-[24px] bg-composer pt-3 pb-2.5 px-3 transition-all ${
          isWorkspaceTrigger
            ? "cursor-pointer border border-dashed border-bd-divider hover:border-accent"
            : planMode
              ? "dsw-shadow-composer ring-1 ring-amber-500/45"
              : "dsw-shadow-composer"
        }`}
      >
        {/* Image Previews */}
        {images.length > 0 && (
          <div className="flex flex-wrap gap-2 px-1">
            {images.map((im, idx) => (
              <div key={idx} className="relative group">
                <button
                  type="button"
                  onClick={(event) => {
                    event.stopPropagation();
                    setPreviewImage(im);
                  }}
                  title={t("composer.previewImage")}
                  className="block cursor-zoom-in"
                >
                  <img
                    src={`data:${im.mimeType};base64,${im.data}`}
                    alt={im.name || "image"}
                    className="h-14 w-14 rounded-xl object-cover border-[0.5px] border-bd-strong"
                  />
                </button>
                <button
                  type="button"
                  onClick={(event) => {
                    event.stopPropagation();
                    setImages(images.filter((_, i) => i !== idx));
                  }}
                  className="absolute -top-1.5 -right-1.5 rounded-full bg-brand text-brand-fg p-0.5 shadow"
                  title={t("composer.removeImage")}
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            ))}
          </div>
        )}

        {/* Inline Feedback / Shell Indicator */}
        {(notice || inlineBashMode) && (
          <div className="flex flex-wrap items-center gap-2 px-1.5 text-[11px]">
            {inlineBashMode && (
              <span
                className={`inline-flex items-center gap-1.5 rounded-lg px-2 py-0.5 font-mono ${
                  inlineBashMode === "excluded"
                    ? "bg-surface text-tx-secondary border-[0.5px] border-bd-strong"
                    : "bg-accent-subtle text-accent"
                }`}
              >
                <Terminal className="w-3 h-3" />
                <span>
                  {inlineBashMode === "excluded"
                    ? t("composer.bashExcludeHint")
                    : t("composer.bashIncludeHint")}
                </span>
              </span>
            )}
            {notice && (
              <span className={notice.isError ? "text-danger font-medium" : "text-success font-medium"}>
                {notice.text}
              </span>
            )}
          </div>
        )}

        {/* Draft Input Surface */}
        <textarea
          ref={textareaRef}
          rows={1}
          disabled={isWorkspaceTrigger}
          value={text}
          onChange={(e) => {
            suppressSlashAcRef.current = false;
            setText(e.target.value);
          }}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          placeholder={
            isWorkspaceTrigger
              ? t("composer.placeholderPickWs")
              : isRunning
                ? t("composer.placeholderRunning")
                : planMode
                  ? t("composer.placeholderPlan")
                  : t("composer.placeholderIdle")
          }
          className={`w-full resize-none bg-transparent px-1.5 text-[14px] leading-[24px] text-tx-primary placeholder:text-tx-tertiary focus:outline-none caret-accent ${
            isWorkspaceTrigger ? "pointer-events-none cursor-pointer" : ""
          } ${heroMode ? "min-h-[52px]" : "min-h-[38px]"}`}
        />

        {/* DSH Bottom Toolbar Row */}
        <div className="flex items-center justify-between gap-3">
          {/* Leading: 32x32 circular `+` + clean permission indicator */}
          <div className="flex items-center gap-3">
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              multiple
              className="hidden"
              onChange={(e) => {
                if (e.target.files) handleFilesToImages(e.target.files);
                e.target.value = "";
              }}
            />
            <button
              type="button"
              disabled={isWorkspaceTrigger}
              onClick={() => fileInputRef.current?.click()}
              className="grid place-items-center h-8 w-8 rounded-full bg-selector text-tx-primary hover:bg-hover-solid transition-colors disabled:opacity-40 cursor-pointer"
              title={t("composer.attachImage")}
            >
              <Plus className="w-4 h-4" />
            </button>

            <button
              type="button"
              onClick={cyclePermissionMode}
              title={permissionTip}
              className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[12px] font-medium transition-colors cursor-pointer ${
                permissionMode === "full"
                  ? "bg-selector text-tx-muted border-[0.5px] border-bd-subtle"
                  : permissionMode === "readOnly"
                    ? "bg-accent-subtle text-accent border-[0.5px] border-accent/35"
                    : "bg-amber-500/15 text-amber-600 dark:text-amber-400 border-[0.5px] border-amber-500/35"
              }`}
            >
              {permissionMode === "readOnly" ? (
                <Shield className="w-3.5 h-3.5" />
              ) : (
                <ShieldAlert className="w-3.5 h-3.5" />
              )}
              <span>{permissionLabel}</span>
            </button>

            {planMode && (
              <button
                type="button"
                disabled={isWorkspaceTrigger}
                onClick={async () => {
                  try {
                    const next = await togglePlanMode();
                    flashNotice(next ? t("plan.enabledNotice") : t("plan.disabledNotice"));
                  } catch (err) {
                    flashNotice(String(err), true);
                  }
                }}
                title={t("plan.toggleTip")}
                className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[12px] font-medium transition-colors disabled:opacity-40 cursor-pointer bg-amber-500/15 text-amber-600 dark:text-amber-400 border-[0.5px] border-amber-500/35"
              >
                <Compass className="w-3.5 h-3.5" />
                <span>{t("plan.badgeOn")}</span>
              </button>
            )}

            {current?.goalState && current.goalState.phase !== "complete" && (
              <button
                type="button"
                disabled={isWorkspaceTrigger}
                onClick={() => {
                  const g = current.goalState!;
                  flashNotice(
                    `${t("goal.statusPrefix")}: ${g.objective} (${g.roundsUsed}/${g.maxGoalRounds})`
                  );
                }}
                title={t("goal.toggleTip")}
                className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[12px] font-medium transition-colors disabled:opacity-40 cursor-pointer ${
                  current.goalState.phase === "active"
                    ? "bg-accent-subtle text-accent border-[0.5px] border-accent/35"
                    : "border-[0.5px] border-bd-strong bg-surface text-tx-secondary hover:bg-hover hover:text-tx-primary"
                }`}
              >
                <Target className="w-3.5 h-3.5" />
                <span>
                  {`${t("goal.badge")} ${current.goalState.roundsUsed}/${current.goalState.maxGoalRounds}`}
                </span>
              </button>
            )}
          </div>

          {/* Trailing: Context meter + Model + Thinking selector + 32x32 circular Send/Stop */}
          <div className="flex items-center gap-1.5">
            {current && <ContextMeter stats={current.contextStats} />}
            {(current || cwd) && (
              <div className="relative">
                <button
                  type="button"
                  onClick={() => setModelPopoverOpen((v) => !v)}
                  className="inline-flex items-center gap-1 rounded-lg px-1.5 py-1 text-[13px] leading-5 hover:bg-hover transition-colors cursor-pointer"
                >
                  <span
                    className={`font-medium truncate max-w-[190px] ${
                      displayModelObj ? "text-tx-primary" : "text-tx-tertiary"
                    }`}
                  >
                    {displayModelObj ? displayModelObj.name : t("composer.noModel")}
                  </span>
                  <ChevronDown className="w-3.5 h-3.5 text-tx-tertiary ml-0.5 shrink-0" />
                </button>

                {modelPopoverOpen && (
                  <>
                    <div
                      className="fixed inset-0 z-30"
                      onClick={() => setModelPopoverOpen(false)}
                    />
                    <div className="absolute bottom-full right-0 mb-2 w-[21rem] overflow-hidden rounded-2xl border-[0.5px] border-bd-strong bg-elevated dsw-shadow-popover z-40 text-xs">
                      <div className="flex items-center justify-between px-3.5 pt-3 pb-2">
                        <span className="text-[12px] font-semibold text-tx-primary">
                          {t("composer.chooseModel")}
                        </span>
                        <span className="rounded-full bg-surface px-1.5 py-0.5 text-[10px] text-tx-muted">
                          {allModels.length}
                        </span>
                      </div>
                      {isScoped && (
                        <div className="px-3.5 pb-2 -mt-1 text-[10px] text-accent">
                          {t("composer.scopedBadge")}
                        </div>
                      )}
                      <div className="max-h-[280px] space-y-1 overflow-y-auto px-2 pb-1.5">
                        {allModels.length === 0 ? (
                          <div className="px-2.5 py-8 text-center text-[11px] text-tx-muted">
                            {t("composer.noModelsHint")}
                          </div>
                        ) : (
                          allModels.map((m) => {
                            const selected =
                              displayModelObj?.provider === m.provider &&
                              displayModelObj?.id === m.id;
                            return (
                              <button
                                key={`${m.provider}/${m.id}`}
                                type="button"
                                onClick={async () => {
                                  try {
                                    if (!current && cwd) {
                                      await createNewSession(cwd, m.provider, m.id);
                                    } else {
                                      await setModel(m.provider, m.id);
                                    }
                                    setModelPopoverOpen(false);
                                  } catch (err) {
                                    flashNotice(String(err), true);
                                  }
                                }}
                                className={`group flex w-full items-center gap-2 rounded-xl border-[0.5px] px-2.5 py-2 text-left transition-colors cursor-pointer ${
                                  selected
                                    ? "border-accent/35 bg-accent-subtle"
                                    : "border-transparent hover:border-bd-subtle hover:bg-hover"
                                }`}
                              >
                                <div className="min-w-0 flex-1">
                                  <div className="flex items-center gap-1.5">
                                    <span
                                      className={`truncate text-[12.5px] ${
                                        selected
                                          ? "font-semibold text-accent-ink"
                                          : "font-medium text-tx-primary"
                                      }`}
                                    >
                                      {m.name}
                                    </span>
                                    {m.reasoning && (
                                      <span className="shrink-0 rounded-full border-[0.5px] border-bd-subtle bg-surface px-1.5 py-px text-[9px] text-tx-muted">
                                        {t("composer.reasoningModel")}
                                      </span>
                                    )}
                                  </div>
                                  <div className="mt-0.5 flex items-center gap-1.5 text-[10px] text-tx-muted">
                                    {hasMultipleProviders && (
                                      <>
                                        <span className="truncate">{m.provider}</span>
                                        <span>·</span>
                                      </>
                                    )}
                                    <span>
                                      {t("composer.contextLength", {
                                        size: `${Math.round(m.contextWindow / 1000)}k`,
                                      })}
                                    </span>
                                  </div>
                                </div>
                                <span
                                  className={`grid h-5 w-5 shrink-0 place-items-center rounded-full ${
                                    selected
                                      ? "bg-accent text-brand-fg"
                                      : "text-transparent group-hover:border-[0.5px] group-hover:border-bd-strong group-hover:text-tx-tertiary"
                                  }`}
                                >
                                  <Check className="w-3 h-3" />
                                </span>
                              </button>
                            );
                          })
                        )}
                      </div>

                      <button
                        type="button"
                        onClick={() => {
                          setModelPopoverOpen(false);
                          openSettings("models");
                        }}
                        className="mt-1 flex w-full items-center justify-center gap-1.5 border-t-[0.5px] border-bd-subtle px-3.5 py-2.5 text-[11px] text-accent hover:bg-accent-subtle/40 transition-colors cursor-pointer"
                      >
                        <Settings className="w-3 h-3" />
                        <span>{t("composer.configureModels")}</span>
                      </button>
                    </div>
                  </>
                )}
              </div>
            )}

            {displayModelObj?.reasoning && (
              <ThinkingLevelSlider
                value={effectiveThinkingLevel}
                options={visibleThinkingOptions}
                onChange={async (level) => {
                  try {
                    if (!current && cwd) {
                      await createNewSession(cwd, displayModelObj.provider, displayModelObj.id);
                    }
                    await setThinkingLevel(level);
                  } catch (err) {
                    flashNotice(String(err), true);
                  }
                }}
              />
            )}

            {/* Steer vs Follow-up selector when streaming + Single DSH 32x32 Circular Primary Action */}
            {isRunning && hasDraft && (
              <div className="inline-flex items-center rounded-lg border-[0.5px] border-bd-strong bg-surface p-0.5 text-[11px]">
                <button
                  type="button"
                  onClick={() => setQueueMode("steer")}
                  className={`rounded-md px-2 py-0.5 transition-colors cursor-pointer ${
                    queueMode === "steer"
                      ? "bg-active text-accent font-medium"
                      : "text-tx-tertiary hover:text-tx-primary"
                  }`}
                  title={t("composer.steerTip")}
                >
                  {t("composer.steerLabel")}
                </button>
                <button
                  type="button"
                  onClick={() => setQueueMode("followUp")}
                  className={`rounded-md px-2 py-0.5 transition-colors cursor-pointer ${
                    queueMode === "followUp"
                      ? "bg-active text-accent font-medium"
                      : "text-tx-tertiary hover:text-tx-primary"
                  }`}
                  title={t("composer.followUpTip")}
                >
                  {t("composer.followUpLabel")}
                </button>
              </div>
            )}
            {showStopButton ? (
              <button
                type="button"
                onClick={abortRun}
                className="grid place-items-center h-8 w-8 rounded-full bg-accent text-white hover:bg-accent-hover transition-colors cursor-pointer"
                title={t("composer.stop")}
              >
                <span className="h-2.5 w-2.5 rounded-[2px] bg-white block" />
              </button>
            ) : (
              <button
                type="button"
                disabled={!cwd || !hasDraft}
                onClick={() => handleSubmit()}
                className="grid place-items-center h-8 w-8 rounded-full bg-accent text-white hover:bg-accent-hover transition-colors disabled:opacity-40 cursor-pointer disabled:cursor-default"
                title={
                  isRunning
                    ? queueMode === "followUp"
                      ? t("composer.followUpTip")
                      : t("composer.steerTip")
                    : t("composer.sendTip")
                }
              >
                {isRunning ? (
                  <FastForward className="w-3.5 h-3.5" />
                ) : (
                  <ArrowUp className="w-4 h-4 stroke-[2.2]" />
                )}
              </button>
            )}
          </div>
        </div>
      </div>

      {previewImage && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/75 p-6 backdrop-blur-sm"
          onClick={() => setPreviewImage(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={t("composer.previewImage")}
            className="relative max-h-full max-w-full"
            onClick={(event) => event.stopPropagation()}
          >
            <img
              src={`data:${previewImage.mimeType};base64,${previewImage.data}`}
              alt={previewImage.name || "image"}
              className="max-h-[85vh] max-w-[90vw] rounded-xl object-contain shadow-2xl"
            />
            <button
              type="button"
              onClick={() => setPreviewImage(null)}
              className="absolute -right-2 -top-2 grid h-7 w-7 place-items-center rounded-full bg-elevated text-tx-primary shadow-lg hover:bg-hover-solid"
              title={t("composer.closePreview")}
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
