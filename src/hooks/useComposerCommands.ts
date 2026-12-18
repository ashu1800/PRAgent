import { useEffect, useMemo, useRef, useState } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useSessionStore } from "@/stores/useSessionStore";
import { useConfigStore } from "@/stores/useConfigStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { useAppStore } from "@/stores/useAppStore";
import { usePurgeStore } from "@/stores/usePurgeStore";
import { api } from "@/lib/tauri";
import { BUILTIN_TIMELINE_PLUGIN_ID, isPluginPromptInvocation, pluginApi, TIMELINE_TOOL_TAB_ID } from "@/lib/plugins";
import { usePluginStore } from "@/stores/usePluginStore";
import {
  computeSessionMetrics,
  extractUserPromptText,
  formatCacheHitRate,
} from "@/lib/agentHelpers";
import { safeCopyText } from "@/lib/clipboard";
import { appPrompt } from "@/components/ui/AppDialog";
import { appToast } from "@/lib/toast";
import type { I18nKey } from "@/lib/i18n";
import type { ImageAttachment, PurgeMode, PurgeOverview } from "@/types/ipc";
import { getComposerOffsets, getComposerRange } from "@/lib/composerEditor";
import { captureSendFlightSource } from "@/lib/sendFlight";
import { invalidatePendingImagePastes } from "@/lib/imageAttachments";
import type { AutocompleteItem } from "./useComposerAutocomplete";

interface UseComposerCommandsOptions {
  setText: (value: string) => void;
  images: ImageAttachment[];
  permissionLabel: string;
  onPickWorkspace?: () => void;
  flashNotice: (msg: string, isError?: boolean) => void;
  acTrigger: "slash" | "at" | null;
  /** False while the suggestion list is rendered-but-hidden (e.g. the draft shelf covers it). */
  acVisible: boolean;
  acItems: AutocompleteItem[];
  acIndex: number;
  setAcIndex: React.Dispatch<React.SetStateAction<number>>;
  setAcTrigger: React.Dispatch<React.SetStateAction<"slash" | "at" | null>>;
  suppressSlashAcRef: React.MutableRefObject<boolean>;
  applyAutocomplete: (item: AutocompleteItem) => void;
  t: (key: I18nKey, vars?: Record<string, string | number>) => string;
}

/**
 * Handles Composer submission, slash commands, inline bash, prompt history, and keyboard bindings.
 */
export function useComposerCommands({
  setText,
  images,
  permissionLabel,
  onPickWorkspace,
  flashNotice,
  acTrigger,
  acVisible,
  acItems,
  acIndex,
  setAcIndex,
  setAcTrigger,
  suppressSlashAcRef,
  applyAutocomplete,
  t,
}: UseComposerCommandsOptions) {
  const current = useSessionStore((s) => s.current);
  const locale = useAppStore((s) => s.locale);
  const sessions = useSessionStore((s) => s.sessions);
  const isRunning = useSessionStore((s) => s.isRunning);
  const liveInlineBash = useSessionStore((s) => Boolean(s.liveInlineBash));
  const sendPrompt = useSessionStore((s) => s.sendPrompt);
  const runInlineBash = useSessionStore((s) => s.runInlineBash);
  const setPlanMode = useSessionStore((s) => s.setPlanMode);
  const togglePlanMode = useSessionStore((s) => s.togglePlanMode);
  const runGoalAction = useSessionStore((s) => s.runGoalAction);
  const compactNow = useSessionStore((s) => s.compactNow);
  const createNewSession = useSessionStore((s) => s.createNewSession);
  const openSession = useSessionStore((s) => s.openSession);
  const loadSessionList = useSessionStore((s) => s.loadSessionList);
  const renameSession = useSessionStore((s) => s.renameSession);
  const forkFrom = useSessionStore((s) => s.forkFrom);

  const refreshConfig = useConfigStore((s) => s.refreshConfig);
  const refreshResources = useConfigStore((s) => s.refreshResources);
  const openSettings = useAppStore((s) => s.openSettings);
  const setTreeModalOpen = useAppStore((s) => s.setTreeModalOpen);
  const setSessionSettingsOpen = useAppStore((s) => s.setSessionSettingsOpen);
  const setActiveMainView = useAppStore((s) => s.setActiveMainView);
  const triggerSessionSearch = useAppStore((s) => s.triggerSessionSearch);

  const cwd = useWorkspaceStore((s) => s.cwd);
  const refreshTree = useWorkspaceStore((s) => s.refreshTree);
  const refreshGitDiff = useWorkspaceStore((s) => s.refreshGitDiff);

  const [queueMode, setQueueMode] = useState<"steer" | "followUp">("steer");
  const sentHistoryRef = useRef<string[]>([]);
  // Guard against repeated Enter while a command or session creation is pending.
  const submittingRef = useRef(false);
  const historyIdxRef = useRef<number>(-1);
  const draftBeforeHistoryRef = useRef<string>("");

  useEffect(() => {
    sentHistoryRef.current = [];
    historyIdxRef.current = -1;
    draftBeforeHistoryRef.current = "";
  }, [current?.sessionId]);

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

  const handleSubmit = async (modeOverride?: "steer" | "followUp") => {
    if (!cwd) {
      onPickWorkspace?.();
      return;
    }
    // 在提交时取一次快照，异步命令返回后仍只消费这一份草稿。
    const text = useSessionStore.getState().composerDraft;
    const raw = text.trim();
    if (!raw && images.length === 0) return;
    if (submittingRef.current) return;
    // Inline shell runs own the session slot with `accepts_queued_inputs = false`; offering
    // steer/follow-up here would clear the draft and then fail on the backend. Keep the
    // stop control as the only action until the command finishes.
    if (liveInlineBash) {
      flashNotice(t("bash.running"), true);
      return;
    }
    submittingRef.current = true;

    const originSessionId = current?.sessionId;
    let expectedSessionId = originSessionId;
    let restoreDraft: (() => void) | undefined;
    const clearDraftNow = () => {
      restoreDraft = useSessionStore.getState().consumeComposerDraft(expectedSessionId, { text, images });
      if (!restoreDraft) return;
      invalidatePendingImagePastes();
      setAcTrigger(null);
    };

    try {
      // Reserved plugin namespace: executable commands are handled locally and never fall
      // through to the model. Prompt templates (`/plugin:<id>:prompt:<id>`) are deliberately
      // not intercepted so the normal prompt-expansion path resolves them.
      if (raw.startsWith("/plugin:") && !isPluginPromptInvocation(raw)) {
        const match = /^\/plugin:([^:\s]+):([^:\s]+)(?:\s+([\s\S]*))?$/u.exec(raw);
        if (!match) {
          flashNotice(t("plugins.cmdMalformed"), true);
          return;
        }
        const pluginId = match[1];
        const commandId = match[2];
        const args = (match[3] ?? "").trim();
        await usePluginStore.getState().ensureLoaded();
        const plugin = usePluginStore.getState().plugins.find((p) => p.id === pluginId);
        if (!plugin) {
          flashNotice(t("plugins.cmdUnknownPlugin", { id: pluginId }), true);
          return;
        }
        if (!plugin.enabled) {
          flashNotice(t("plugins.cmdDisabledPlugin", { name: plugin.name }), true);
          return;
        }
        const command = plugin.commands?.find((entry) => entry.id === commandId);
        if (!command) {
          flashNotice(t("plugins.cmdUnknownCommand", { command: commandId }), true);
          return;
        }
        if (useSessionStore.getState().current?.sessionId !== originSessionId) return;
        const invocation = await usePluginStore
          .getState()
          .invoke(pluginId, commandId, args, {}, originSessionId);
        const session = useSessionStore.getState();
        if (session.current?.sessionId !== originSessionId) return;
        if (!invocation) {
          flashNotice(t("plugins.cmdStateChanged", { name: plugin.name }), true);
          return;
        }
        const failed = invocation.result.debugError !== undefined;
        const notice = failed ? t("plugins.wb.invokeFailed") : t("plugins.cmdDone", { name: plugin.name, command: command.title });
        const showResult = useAppStore.getState().activeMainView === "chat" &&
          session.composerDraft === text && session.composerImages === images &&
          !document.querySelector('[aria-modal="true"]');
        if (!failed) clearDraftNow();
        if (showResult) setActiveMainView("plugins");
        if (failed) appToast.error(notice);
        else appToast.success(notice);
        return;
      }

      if (raw === "/models") {
        setText("");
        openSettings("models");
        return;
      }
      if (raw === "/instructions") {
        setText("");
        openSettings("instructions");
        return;
      }
      if (raw === "/purge" || raw.startsWith("/purge ")) {
        const arg = raw.slice(6).trim();
        const sessionId = useSessionStore.getState().current?.sessionId;
        const syncSessionPurge = (ov: PurgeOverview | null) => {
          if (ov?.purge && sessionId && (!ov.sessionId || ov.sessionId === sessionId)) {
            useSessionStore.getState().setSessionPurge(sessionId, ov.purge);
          }
        };
        clearDraftNow();
        if (!arg) {
          setSessionSettingsOpen(true);
          return;
        }
        // The switch is per session: never touch another conversation's prompt.
        if (!sessionId) {
          flashNotice(t("purge.noSessionHint"), true);
          return;
        }
        if (arg === "on" || arg === "off") {
          const res = await usePurgeStore
            .getState()
            .updateSettings({ enabled: arg === "on" }, sessionId);
          if (!res) {
            flashNotice(usePurgeStore.getState().error || t("purge.cmdFailed"), true);
            return;
          }
          syncSessionPurge(res);
          flashNotice(arg === "on" ? t("purge.cmdEnabled") : t("purge.cmdDisabled"));
          return;
        }
        if (arg === "status") {
          const ov = await usePurgeStore.getState().refresh(sessionId);
          if (!ov) {
            flashNotice(usePurgeStore.getState().error || t("purge.statusFailed"), true);
            return;
          }
          const purge = ov.purge;
          flashNotice(
            t("purge.cmdStatus", {
              status: purge?.enabled ? t("purge.statusActive") : t("purge.statusOff"),
              mode: purge?.mode ?? "strict",
              chars: String(ov.personaChars),
            })
          );
          return;
        }
        if (arg.startsWith("mode ")) {
          const wanted = arg.slice(5).trim().toLowerCase();
          if (wanted !== "strict" && wanted !== "replace" && wanted !== "append") {
            flashNotice(t("purge.cmdModeUsage"), true);
            return;
          }
          const res = await usePurgeStore
            .getState()
            .updateSettings({ mode: wanted as PurgeMode }, sessionId);
          if (!res) {
            flashNotice(usePurgeStore.getState().error || t("purge.cmdFailed"), true);
            return;
          }
          syncSessionPurge(res);
          flashNotice(t("purge.cmdModeChanged", { mode: wanted }));
          return;
        }
        setSessionSettingsOpen(true);
        return;
      }
      if (raw === "/settings") {
        setText("");
        openSettings("general");
        return;
      }
      if (raw === "/reload") {
        clearDraftNow();
        await refreshConfig(useWorkspaceStore.getState().cwd || undefined);
        const activeCwd = useWorkspaceStore.getState().cwd;
        if (activeCwd) await refreshResources(activeCwd);
        await loadSessionList();
        flashNotice(t("composer.reloadedNotice"));
        appToast.success(t("composer.reloadedNotice"));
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
          await refreshConfig(useWorkspaceStore.getState().cwd || undefined);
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
            tokens: totalTokens.toLocaleString(locale),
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
          const next = await appPrompt({
            title: t("header.renamePrompt"),
            defaultValue: current.name || "",
          });
          if (useSessionStore.getState().current?.sessionId !== originSessionId) return;
          if (next && next.trim()) {
            await renameSession(next.trim());
            if (useSessionStore.getState().current?.sessionId === originSessionId) {
              flashNotice(t("composer.renamedNotice", { name: next.trim() }));
            }
          }
        }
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
          const fresh = useSessionStore.getState();
          if (updated?.phase === "active" && !fresh.runStates[current.sessionId]?.isRunning) {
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
              },
              undefined,
              current
            );
          }
        } else {
          flashNotice(t("goal.noneNotice"));
        }
        return;
      }
      if (raw === "/goal edit" || raw.startsWith("/goal edit ")) {
        const nextObj = raw.slice("/goal edit".length).trim();
        if (nextObj) {
          clearDraftNow();
          await runGoalAction("edit", nextObj);
          flashNotice(t("goal.updatedNotice"));
        } else if (current?.goalState) {
          const edited = await appPrompt({
            title: t("goal.editBtn"),
            defaultValue: current.goalState.objective,
          });
          if (useSessionStore.getState().current?.sessionId !== originSessionId) return;
          if (edited && edited.trim()) {
            clearDraftNow();
            await runGoalAction("edit", edited.trim());
            if (useSessionStore.getState().current?.sessionId === originSessionId) {
              flashNotice(t("goal.updatedNotice"));
            }
          } else {
            setText("");
          }
        } else {
          setText("");
          flashNotice(t("goal.noneNotice"));
        }
        return;
      }
      if (raw === "/timeline" || raw.startsWith("/timeline ")) {
        const timelinePlugin = usePluginStore
          .getState()
          .plugins.find((plugin) => plugin.id === BUILTIN_TIMELINE_PLUGIN_ID);
        if (!timelinePlugin?.enabled) {
          flashNotice(t("plugins.timelineDisabled"), true);
          return;
        }
        const rest = raw.slice("/timeline".length).trim();
        if (!rest) {
          setText("");
          setActiveMainView(TIMELINE_TOOL_TAB_ID);
          flashNotice(t("tl.usage"));
          return;
        }
        const refMatch = /^@(?:"([^"\r\n]+)"|([^\s"]+))(?=\s|$)/u.exec(rest);
        if (!refMatch) {
          flashNotice(t("tl.usage"), true);
          return;
        }
        const relPath = refMatch[1] ?? refMatch[2] ?? "";
        const flags = rest.slice(refMatch[0].length).trim().split(/\s+/u).filter(Boolean);
        if (
          flags.some((f) => f !== "--continue" && f !== "--copy") ||
          new Set(flags).size !== flags.length
        ) {
          flashNotice(t("tl.usage"), true);
          return;
        }
        if (isRunning) {
          flashNotice(t("tl.importIdleRequired"), true);
          return;
        }
        if (!current) {
          const created = await createNewSession(cwd);
          if (!created || useSessionStore.getState().current?.sessionId !== created.sessionId) return;
          expectedSessionId = created.sessionId;
        } else if (useSessionStore.getState().current?.sessionId !== originSessionId) {
          return;
        }
        const targetSessionId = useSessionStore.getState().current?.sessionId ?? expectedSessionId;
        if (!targetSessionId) return;
        clearDraftNow();
        try {
          const res = (await pluginApi.uiCall(
            BUILTIN_TIMELINE_PLUGIN_ID,
            targetSessionId,
            "importFromPath",
            {
              sessionId: targetSessionId,
              path: relPath,
              copy: flags.includes("--copy"),
              shouldContinue: flags.includes("--continue"),
            }
          )) as {
            treeId?: string | null;
            reused?: boolean;
            notified?: boolean;
            promptToSend?: string | null;
          };
          if (res.treeId) {
            await pluginApi
              .uiCall(BUILTIN_TIMELINE_PLUGIN_ID, targetSessionId, "focusTree", {
                sessionId: targetSessionId,
                treeId: res.treeId,
              })
              .catch(() => {});
          }
          if (res.promptToSend && !res.notified) {
            await sendPrompt(res.promptToSend, [], "normal");
          }
          setActiveMainView(TIMELINE_TOOL_TAB_ID);
          const msg = res.reused
            ? t("tl.importReused", { tree: res.treeId ?? "" })
            : t("tl.importSuccess", { tree: res.treeId ?? "" });
          flashNotice(
            flags.includes("--continue") ? `${msg} ${t("tl.importContinue")}` : msg
          );
        } catch (err) {
          flashNotice(err instanceof Error ? err.message : String(err), true);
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
          flashNotice(ok ? t("composer.copiedLastReply") : t("trace.copyFailed"), !ok);
        } else {
          flashNotice(t("composer.noAssistantReply"));
        }
        return;
      }

      const activeSession = current || (await createNewSession(cwd));
      if (!activeSession || useSessionStore.getState().current?.sessionId !== activeSession.sessionId) return;
      expectedSessionId = activeSession.sessionId;

      if (raw.startsWith("/goal ") && raw !== "/goal edit") {
        const obj = raw.slice("/goal ".length).trim();
        if (obj) {
          clearDraftNow();
          await runGoalAction("set", obj);
          const mode = isRunning ? modeOverride || "steer" : "normal";
          await sendPrompt(
            `Goal objective set: ${obj}\nWork persistently step-by-step until verified complete, then call update_goal(action="complete"). If blocked on user/external action, call update_goal(action="blocked").`,
            images,
            mode,
            () => {
              refreshTree();
              refreshGitDiff();
            },
            undefined,
            activeSession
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
          const msg = t("composer.exportedHtml", { path: dest });
          flashNotice(msg);
          const parentDir = dest.replace(/[\\/][^\\/]+$/, "") || dest;
          appToast.success(msg, {
            action: {
              label: t("toast.openDir"),
              onClick: () => {
                void api.workspaceOpenDir(parentDir).catch(() => {});
              },
            },
          });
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
        appToast.success(t("toast.compacted"));
        return;
      }

      const planTask = raw.startsWith("/plan ") ? raw.slice(6).trim() : "";
      const outgoing = planTask || raw;

      if (raw && sentHistoryRef.current[sentHistoryRef.current.length - 1] !== raw) {
        sentHistoryRef.current.push(raw);
        if (sentHistoryRef.current.length > 100) sentHistoryRef.current.shift();
      }
      historyIdxRef.current = -1;
      draftBeforeHistoryRef.current = "";
      if (useAppStore.getState().experience.sendFlightEnabled) {
        captureSendFlightSource(outgoing);
      }
      // Consume the submitted draft before the first IPC await. The composer may belong
      // to a different session or contain new edits when the command completes.
      clearDraftNow();
      if (planTask) await setPlanMode(true);

      const mode = isRunning ? modeOverride || queueMode : "normal";
      await sendPrompt(
        outgoing,
        images,
        mode,
        () => {
          refreshTree();
          refreshGitDiff();
        },
        raw.startsWith("/") && outgoing === raw,
        activeSession
      );
    } catch (err) {
      restoreDraft?.();
      flashNotice(String(err), true);
    } finally {
      submittingRef.current = false;
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (acVisible && acTrigger && acItems.length > 0) {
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
      if (
        (e.key === "Tab" && !e.shiftKey) ||
        (e.key === "Enter" && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey)
      ) {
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
      const text = useSessionStore.getState().composerDraft;
      const el = e.currentTarget;
      const range = getComposerRange(el);
      const atTop = !text.includes("\n") ||
        (range?.collapsed && getComposerOffsets(el, range, text.length).start === 0);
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
      const text = useSessionStore.getState().composerDraft;
      const el = e.currentTarget;
      const range = getComposerRange(el);
      const atBottom = !text.includes("\n") ||
        (range?.collapsed && getComposerOffsets(el, range, text.length).end === text.length);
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
        void handleSubmit("followUp");
      } else {
        void handleSubmit();
      }
    }
  };

  return {
    queueMode,
    setQueueMode,
    handleSubmit,
    handleKeyDown,
  };
}
