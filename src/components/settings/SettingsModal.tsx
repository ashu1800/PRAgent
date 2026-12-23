import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Github,
  Loader2,
  Minus,
  Moon,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Sun,
  X,
  SlidersHorizontal,
  Bot,
  Cpu,
  BarChart3,
  FileText,
  Sparkles,
  Plug,
  Keyboard,
  Archive,
  Puzzle,
} from "lucide-react";
import {
  DEFAULT_HOTKEYS,
  type HotkeyAction,
  type SettingsSection,
  useAppStore,
} from "@/stores/useAppStore";
import { useConfigStore } from "@/stores/useConfigStore";
import { useUpdateStore } from "@/stores/useUpdateStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { openUrl } from "@tauri-apps/plugin-opener";
import { useI18n } from "@/lib/i18n";
import { isWindowsDesktop, computerUseRecipientKey, resolveComputerUseRecipient } from "@/lib/computerTool";
import { appConfirm } from "@/components/ui/AppDialog";
import { useFocusTrap } from "@/lib/useFocusTrap";
import { ToggleSwitch } from "@/components/ui/FormControls";
import { Select } from "@/components/ui/Select";
import { BrandLogo } from "@/components/ui/BrandLogo";
import { Kbd } from "@/components/ui/Kbd";
import { api } from "@/lib/tauri";
import { ensureNotificationPermission } from "@/lib/notifications";
import { ModelsSettings } from "./ModelsSettings";
import { McpSettings } from "./McpSettings";
import { InstructionsSettings } from "./InstructionsSettings";
import { SkillsSettings } from "./SkillsSettings";
import { PluginsSettings } from "./PluginsSettings";
import { UsageSettings } from "./UsageSettings";
import { ArchivedSessionsSettings } from "./ArchivedSessionsSettings";
import { ProjectMcpSettings } from "./ProjectMcpSettings";
import { WebSearchSettings } from "./WebSearchSettings";
import { CodingSettings, matchesCodingSettings } from "./CodingSettings";
import { ComputerUseProbe } from "./ComputerUseProbe";
import { SmartContextSettings } from "./SmartContextSettings";
import { ExperienceSettingsSection, PalettePresetGrid, TypographySettings } from "./ExperienceSettingsSection";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsPageHeader } from "./SettingsPageHeader";
import type { PiSettings, ShellOption, ThinkingLevel } from "@/types/ipc";
import * as m from "motion/react-m";
import { useMotionEnabled } from "@/lib/useMotionEnabled";
import { exitTransition, modalVariants, shadeTransition, springs } from "@/lib/motionTokens";
import "./settings-motion.css";

const PROJECT_HOME_URL = "https://github.com/ashu1800/PRAgent";

interface NavItem {
  id: SettingsSection;
  labelKey:
    | "settings.nav.general"
    | "settings.nav.agent"
    | "settings.nav.models"
    | "settings.nav.usage"
    | "settings.nav.instructions"
    | "settings.nav.skills"
    | "settings.nav.hotkeys"
    | "settings.nav.mcp"
    | "settings.nav.plugins"
    | "settings.nav.archived";
  keywords: string;
}

const SETTINGS_NAV_ICONS: Record<SettingsSection, React.FC<{ className?: string; strokeWidth?: number }>> = {
  general: SlidersHorizontal,
  agent: Bot,
  models: Cpu,
  usage: BarChart3,
  instructions: FileText,
  skills: Sparkles,
  mcp: Plug,
  plugins: Puzzle,
  hotkeys: Keyboard,
  archived: Archive,
};

const SETTINGS_NAV_GROUPS: ReadonlyArray<{
  groupKey:
    | "settings.group.settings"
    | "settings.group.system"
    | "settings.group.data";
  items: ReadonlyArray<NavItem>;
}> = [
  {
    groupKey: "settings.group.settings",
    items: [
      {
        id: "general",
        labelKey: "settings.nav.general",
        keywords: "general language theme appearance palette font size ligatures layout width motion notifications thinking update github release version context menu right click 通用 语言 主题 外观 字体 字号 排版 连字 布局 正文 宽度 动效 通知 思考 更新 版本 检查更新 自动更新 自动下载 基础设置 外观预设与交互 对话与行为 关于与更新 右键 菜单",
      },
      {
        id: "agent",
        labelKey: "settings.nav.agent",
        keywords:
          "agent compaction tools subagent shell project web search web_search web_fetch auto background computer use computerUse vision screenshot desktop smart context smartContext context_search cache economy full off bash grep read mcp 后台 命令转后台 正文 压缩 工具 子代理 搜索 自动后台 桌面 电脑 视觉 截图 智能上下文 上下文管理 缓存 清理缓存 经济 完整 关闭",
      },
      {
        id: "models",
        labelKey: "settings.nav.models",
        keywords: "models api key provider 模型 密钥 提供商",
      },
      {
        id: "usage",
        labelKey: "settings.nav.usage",
        keywords: "usage statistics tokens models model id breakdown cost cache 用量统计 模型 模型id 分布 花费 缓存 明细 token",
      },
    ],
  },
  {
    groupKey: "settings.group.system",
    items: [
      {
        id: "instructions",
        labelKey: "settings.nav.instructions",
        keywords: "custom instructions agents.md override codex claude.md guidance rules prompt 自定义指令 全局指令 覆盖",
      },
      {
        id: "skills",
        labelKey: "settings.nav.skills",
        keywords: "skills 管理 skill import claude codex cursor antigravity agent prompt 技能 导入 启用 禁用 添加 删除",
      },
      {
        id: "mcp",
        labelKey: "settings.nav.mcp",
        keywords: "mcp servers connectors 工具 MCP 服务器",
      },
      {
        id: "plugins",
        labelKey: "settings.nav.plugins",
        keywords:
          "plugins local install enable disable uninstall commands panels prompts node 插件 本地 安装 启用 停用 卸载 命令 面板 提示模板",
      },
      {
        id: "hotkeys",
        labelKey: "settings.nav.hotkeys",
        keywords: "hotkeys shortcuts keybindings 快捷键",
      },
    ],
  },
  {
    groupKey: "settings.group.data",
    items: [
      {
        id: "archived",
        labelKey: "settings.nav.archived",
        keywords: "archived sessions 归档 会话",
      },
    ],
  },
];

function formatComboFromKeyEvent(e: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">): string | null {
  const key = e.key;
  if (["Control", "Shift", "Alt", "Meta"].includes(key)) return null;
  const parts: string[] = [];
  if (e.ctrlKey || e.metaKey) parts.push("Mod");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");
  const normalized = key.length === 1 ? key.toUpperCase() : key;
  parts.push(normalized);
  return parts.join("+");
}

const SettingRow: React.FC<{
  title: React.ReactNode;
  status?: React.ReactNode;
  children: React.ReactNode;
  asLabel?: boolean;
}> = ({ title, status, children, asLabel = false }) => {
  const Row = asLabel ? "label" : "div";
  return (
    <Row className="pragent-setting-row">
      <div className="min-w-0">
        <div className="text-[13.5px] leading-[20px] text-tx-primary">{title}</div>
        {status && <div className="mt-[4px] text-[12px] leading-[18px] text-tx-secondary">{status}</div>}
      </div>
      <div className="pragent-setting-field">{children}</div>
    </Row>
  );
};

// 动画只控制遮罩强度，打开设置后切换主题时仍由 CSS 实时取色。
const SETTINGS_BACKDROP_VARIANTS = {
  hidden: { "--settings-shade": 0 },
  enter: { "--settings-shade": 1 },
  exit: { "--settings-shade": 0 },
};

export const SettingsModal: React.FC<{ onClosed?: () => void }> = ({ onClosed }) => {
  const open = useAppStore((s) => s.settingsOpen);
  const motionEnabled = useMotionEnabled();
  const exitPending = !open && motionEnabled && Boolean(onClosed);
  const section = useAppStore((s) => s.settingsSection);
  const openSettings = useAppStore((s) => s.openSettings);
  const closeSettings = useAppStore((s) => s.closeSettings);
  const theme = useAppStore((s) => s.theme);
  const setTheme = useAppStore((s) => s.setTheme);
  const fontSize = useAppStore((s) => s.fontSize);
  const setFontSize = useAppStore((s) => s.setFontSize);
  const fontFamilySans = useAppStore((s) => s.fontFamilySans);
  const setFontFamilySans = useAppStore((s) => s.setFontFamilySans);
  const fontFamilyMono = useAppStore((s) => s.fontFamilyMono);
  const setFontFamilyMono = useAppStore((s) => s.setFontFamilyMono);
  const preferLocalAnthropicFonts = useAppStore((s) => s.preferLocalAnthropicFonts);
  const setPreferLocalAnthropicFonts = useAppStore((s) => s.setPreferLocalAnthropicFonts);
  const motionMode = useAppStore((s) => s.motionMode);
  const setMotionMode = useAppStore((s) => s.setMotionMode);
  const groupToolCalls = useAppStore((s) => s.groupToolCalls);
  const setGroupToolCalls = useAppStore((s) => s.setGroupToolCalls);
  const hotkeys = useAppStore((s) => s.hotkeys);
  const setHotkey = useAppStore((s) => s.setHotkey);
  const resetHotkeys = useAppStore((s) => s.resetHotkeys);
  const autoCheckUpdates = useAppStore((s) => s.autoCheckUpdates);
  const setAutoCheckUpdates = useAppStore((s) => s.setAutoCheckUpdates);
  const enableContextMenu = useAppStore((s) => s.enableContextMenu);
  const setEnableContextMenu = useAppStore((s) => s.setEnableContextMenu);
  const systemNotifications = useAppStore((s) => s.systemNotifications);
  const setSystemNotifications = useAppStore((s) => s.setSystemNotifications);

  const currentVersion = useUpdateStore((s) => s.currentVersion);
  const availableUpdate = useUpdateStore((s) => s.availableUpdate);
  const updateProgressPct = useUpdateStore((s) => s.progressPct);
  const updateError = useUpdateStore((s) => s.error);
  const downloadedVersion = useUpdateStore((s) => s.downloadedVersion);
  const downloadingVersion = useUpdateStore((s) => s.downloadingVersion);
  const checkForUpdates = useUpdateStore((s) => s.checkForUpdates);
  const openUpdateModal = useUpdateStore((s) => s.openUpdateModal);


  const updateStatus = useUpdateStore((s) => s.status);


  const bundle = useConfigStore((s) => s.bundle);
  const saveSettings = useConfigStore((s) => s.saveSettings);
  const cwd = useWorkspaceStore((s) => s.cwd);
  const activeSessionProvider = useSessionStore((s) => s.current?.activeProvider);
  const activeSessionModelId = useSessionStore((s) => s.current?.activeModelId);
  const { locale, setLocale, t } = useI18n();

  const updateStatusLabel =
    updateStatus === "checking"
      ? t("settings.updates.checking")
      : updateStatus === "up_to_date"
        ? t("settings.updates.upToDate")
        : updateStatus === "available" && availableUpdate
          ? t("settings.updates.available", { version: availableUpdate.version })
          : updateStatus === "downloading"
            ? t("settings.updates.downloading", { pct: updateProgressPct })
            : updateStatus === "ready"
              ? updateError || t("settings.updates.installed")
              : updateStatus === "installing"
                ? t("settings.updates.installing")
                : updateStatus === "error"
                  ? updateError || t("titlebar.updateFailed")
                  : t("settings.updates.currentVersion");
  const updateStatusClass =
    updateStatus === "up_to_date" || updateStatus === "ready"
      ? "text-success"
      : updateStatus === "available" || updateStatus === "downloading" || updateStatus === "installing"
        ? "text-accent"
        : updateStatus === "error"
          ? "text-danger"
          : "text-tx-muted";

  const [navSearch, setNavSearch] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const activeNavRef = useRef<HTMLButtonElement>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [capturingAction, setCapturingAction] = useState<HotkeyAction | null>(null);
  const setSettingsCloseGuard = useAppStore((s) => s.setSettingsCloseGuard);
  const dialogRef = useFocusTrap<HTMLDivElement>(open);
  const writeQueueRef = useRef<Promise<void>>(Promise.resolve());
  const onClosedRef = useRef(onClosed);
  onClosedRef.current = onClosed;
  const closedNotifiedRef = useRef(false);

  // Let the store's closeSettings/openSettings ask before discarding unsaved panel edits.
  useEffect(() => {
    setSettingsCloseGuard(() =>
      appConfirm({
        title: t("settings.discardTitle"),
        message: t("settings.discardMessage"),
        confirmLabel: t("settings.discardConfirm"),
        cancelLabel: t("settings.discardCancel"),
        destructive: true,
      })
    );
    return () => setSettingsCloseGuard(null);
  }, [setSettingsCloseGuard, t]);

  // Capture at the window level while recording: AppShell's global hotkey listener also lives on
  // `window`, and a React synthetic stopPropagation cannot reach it, so Esc would otherwise both
  // cancel the recording and close the whole settings dialog.
  useEffect(() => {
    if (!open || !capturingAction) return;
    const onKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.key === "Escape") {
        setCapturingAction(null);
        return;
      }
      const combo = formatComboFromKeyEvent(e);
      if (combo) {
        setHotkey(capturingAction, combo);
        setCapturingAction(null);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, capturingAction, setHotkey]);

  const globalSettings = bundle?.globalSettings || {};
  const modelOptions = (bundle?.resolvedProviders ?? []).flatMap((provider) =>
    provider.models.map((model) => ({
      value: JSON.stringify([provider.id, model.id]),
      provider: provider.id,
      modelId: model.id,
      label: `${provider.name} / ${model.name}`,
      supportsImage: model.supportsImage,
      desktopProfile: model.desktopProfile,
    }))
  );
  const configuredCompactionProvider = globalSettings.compaction?.modelProvider ?? "";
  const configuredCompactionModelId = globalSettings.compaction?.modelId ?? "";
  const hasConfiguredCompactionModel = Boolean(
    configuredCompactionProvider || configuredCompactionModelId
  );
  const compactionModelValue = hasConfiguredCompactionModel
    ? JSON.stringify([configuredCompactionProvider, configuredCompactionModelId])
    : "";
  const compactionModelIsAvailable = modelOptions.some(
    (option) => option.value === compactionModelValue
  );
  const compactionProviderIsAvailable = (bundle?.resolvedProviders ?? []).some(
    (provider) => provider.id === configuredCompactionProvider
  );
  const computerUseMode = globalSettings.computerUse?.mode ?? "auto";
  const computerUseScreenshots = globalSettings.computerUse?.screenshots ?? "onDemand";
  const computerUseObservation = globalSettings.computerUse?.continuousObservation ?? "ask";
  const configuredComputerUseProvider = globalSettings.computerUse?.modelProvider ?? "";
  const configuredComputerUseModelId = globalSettings.computerUse?.modelId ?? "";
  const hasConfiguredComputerUseModel = Boolean(
    configuredComputerUseProvider || configuredComputerUseModelId
  );
  const computerUseModelValue = hasConfiguredComputerUseModel
    ? JSON.stringify([configuredComputerUseProvider, configuredComputerUseModelId])
    : "";
  const selectedComputerUseOption = modelOptions.find(
    (option) => option.value === computerUseModelValue
  );
  const computerUseFallbackModel = {
    provider: activeSessionProvider || globalSettings.defaultProvider,
    modelId: activeSessionModelId || globalSettings.defaultModel,
  };
  const computerUseRecipient = resolveComputerUseRecipient({
    computerUse: globalSettings.computerUse,
    providers: bundle?.resolvedProviders ?? [],
    fallback: computerUseFallbackModel,
  });
  const computerUseRecipientPatch = async (value: string) => {
    const selected = modelOptions.find((option) => option.value === value);
    const nextRecipient = resolveComputerUseRecipient({
      computerUse: selected
        ? { ...globalSettings.computerUse, modelProvider: selected.provider, modelId: selected.modelId }
        : { ...globalSettings.computerUse, modelProvider: undefined, modelId: undefined },
      providers: bundle?.resolvedProviders ?? [],
      fallback: computerUseFallbackModel,
    });
    if (
      nextRecipient?.available &&
      computerUseRecipientKey(nextRecipient) !== computerUseRecipientKey(computerUseRecipient)
    ) {
      const confirmed = await appConfirm({
        title: t("settings.computerUseRecipientConfirmTitle"),
        message: t("settings.computerUseRecipientConfirmMessage", {
          provider: `${nextRecipient.providerName} (${nextRecipient.provider})`,
          model: `${nextRecipient.modelName} (${nextRecipient.modelId})`,
          endpoint:
            nextRecipient.endpoint || t("settings.computerUseRecipientEndpointMissing"),
        }),
        confirmLabel: t("settings.computerUseRecipientConfirmAction"),
      });
      if (!confirmed) return;
    }
    const hasOtherPreferences = Boolean(
      globalSettings.computerUse?.mode ||
        globalSettings.computerUse?.screenshots ||
        globalSettings.computerUse?.continuousObservation
    );
    await updateGlobal({
      computerUse: selected
        ? { modelProvider: selected.provider, modelId: selected.modelId }
        : hasOtherPreferences
          ? { modelProvider: undefined, modelId: undefined }
          : undefined,
    });
  };
  const [compactionThresholdDraft, setCompactionThresholdDraft] = useState(
    String(globalSettings.compaction?.thresholdPercent ?? 90)
  );
  const [keepRecentDraft, setKeepRecentDraft] = useState(
    String(globalSettings.compaction?.keepRecentTokens ?? 20000)
  );
  const [maxGoalRoundsDraft, setMaxGoalRoundsDraft] = useState(
    String(globalSettings.defaultMaxGoalRounds ?? 256)
  );
  const [subagentMaxDepthDraft, setSubagentMaxDepthDraft] = useState(
    String(globalSettings.subagent?.maxDepth ?? 1)
  );
  const [subagentMaxActiveDraft, setSubagentMaxActiveDraft] = useState(
    String(globalSettings.subagent?.maxActiveSubagents ?? 8)
  );
  const [shellPathDraft, setShellPathDraft] = useState(globalSettings.shellPath || "");
  const [availableShells, setAvailableShells] = useState<ShellOption[]>([]);
  const [customShellMode, setCustomShellMode] = useState(false);
  const customShellSelectedRef = useRef(false);
  const overlayPressRef = useRef(false);
  const setSettingsDirty = useAppStore((s) => s.setSettingsDirty);
  const [webSearchDirty, setWebSearchDirty] = useState(false);
  const [smartContextDirty, setSmartContextDirty] = useState(false);

  const shellPresetIds = useMemo(
    () => new Set(availableShells.map((s) => s.id.toLowerCase())),
    [availableShells]
  );

  useEffect(() => {
    if (!open) return;
    setCompactionThresholdDraft(String(globalSettings.compaction?.thresholdPercent ?? 90));
  }, [open, globalSettings.compaction?.thresholdPercent]);

  useEffect(() => {
    if (!open) return;
    setKeepRecentDraft(String(globalSettings.compaction?.keepRecentTokens ?? 20000));
  }, [open, globalSettings.compaction?.keepRecentTokens]);

  useEffect(() => {
    if (!open) return;
    setMaxGoalRoundsDraft(String(globalSettings.defaultMaxGoalRounds ?? 256));
  }, [open, globalSettings.defaultMaxGoalRounds]);

  useEffect(() => {
    if (!open) return;
    setSubagentMaxDepthDraft(String(globalSettings.subagent?.maxDepth ?? 1));
  }, [open, globalSettings.subagent?.maxDepth]);

  useEffect(() => {
    if (!open) return;
    setSubagentMaxActiveDraft(String(globalSettings.subagent?.maxActiveSubagents ?? 8));
  }, [open, globalSettings.subagent?.maxActiveSubagents]);

  useEffect(() => {
    if (!open) return;
    setShellPathDraft(globalSettings.shellPath || "");
  }, [open, globalSettings.shellPath]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    api
      .systemListShells()
      .then((list) => {
        if (!cancelled && Array.isArray(list)) setAvailableShells(list);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [open]);

  useEffect(() => {
    const val = (globalSettings.shellPath || "").trim();
    if (!val || val.toLowerCase() === "auto") {
      if (!customShellSelectedRef.current) {
        setCustomShellMode(false);
      }
    } else if (shellPresetIds.has(val.toLowerCase())) {
      customShellSelectedRef.current = false;
      setCustomShellMode(false);
    } else if (availableShells.length > 0) {
      customShellSelectedRef.current = false;
      setCustomShellMode(true);
    }
  }, [globalSettings.shellPath, availableShells, shellPresetIds]);

  useEffect(() => {
    if (open || exitPending) return;
    setCapturingAction(null);
    setSaveError(null);
    setNavSearch("");
    customShellSelectedRef.current = false;
    setCustomShellMode(false);
    setWebSearchDirty(false);
  }, [open, exitPending]);

  // 父级在退场结束后卸载本组件；未启用动效或未提供回调时立即完成。
  useEffect(() => {
    if (open) {
      closedNotifiedRef.current = false;
      return;
    }
    if (exitPending || closedNotifiedRef.current) return;
    closedNotifiedRef.current = true;
    onClosedRef.current?.();
  }, [open, exitPending]);

  const finishClose = useCallback(() => {
    if (useAppStore.getState().settingsOpen || closedNotifiedRef.current) return;
    const notify = onClosedRef.current;
    if (!notify) return;
    closedNotifiedRef.current = true;
    notify();
  }, []);

  useEffect(() => {
    if (!open || section !== "agent") return;
    const agentDraftsDirty =
      compactionThresholdDraft.trim() !==
        String(globalSettings.compaction?.thresholdPercent ?? 90) ||
      keepRecentDraft.trim() !== String(globalSettings.compaction?.keepRecentTokens ?? 20000) ||
      maxGoalRoundsDraft.trim() !== String(globalSettings.defaultMaxGoalRounds ?? 256) ||
      subagentMaxDepthDraft.trim() !== String(globalSettings.subagent?.maxDepth ?? 1) ||
      subagentMaxActiveDraft.trim() !== String(globalSettings.subagent?.maxActiveSubagents ?? 8) ||
      shellPathDraft.trim() !== (globalSettings.shellPath || "").trim();
    setSettingsDirty(agentDraftsDirty || webSearchDirty || smartContextDirty);
    return () => setSettingsDirty(false);
  }, [
    open,
    section,
    compactionThresholdDraft,
    keepRecentDraft,
    maxGoalRoundsDraft,
    subagentMaxDepthDraft,
    subagentMaxActiveDraft,
    shellPathDraft,
    globalSettings.compaction?.thresholdPercent,
    globalSettings.compaction?.keepRecentTokens,
    globalSettings.defaultMaxGoalRounds,
    globalSettings.subagent?.maxDepth,
    globalSettings.subagent?.maxActiveSubagents,
    globalSettings.shellPath,
    webSearchDirty,
    smartContextDirty,
    setSettingsDirty,
  ]);

  const filteredNavGroups = useMemo(() => {
    const q = navSearch.trim().toLowerCase();
    if (!q) return SETTINGS_NAV_GROUPS;
    return SETTINGS_NAV_GROUPS.map((group) => ({
      ...group,
      items: group.items.filter(
        (item) =>
          t(item.labelKey).toLowerCase().includes(q) ||
          item.keywords.toLowerCase().includes(q) ||
          (item.id === "agent" && matchesCodingSettings(q, t))
      ),
    })).filter((group) => group.items.length > 0);
  }, [navSearch, t]);

  // 清除筛选、切页或横竖布局切换时，只露出当前分类，不转移搜索焦点。
  useLayoutEffect(() => {
    if (!open) return;
    const reveal = () => activeNavRef.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
    reveal();
    window.addEventListener("resize", reveal);
    return () => window.removeEventListener("resize", reveal);
  }, [open, section, navSearch, locale]);

  const activeNavItem = useMemo(
    () => SETTINGS_NAV_GROUPS.flatMap((group) => group.items).find((item) => item.id === section),
    [section]
  );
  const shellPageHeader = section === "general" || section === "agent";

  if (!open && !exitPending) return null;

  const updateGlobal = (patch: Partial<PiSettings>) => {
    const run = writeQueueRef.current.then(async () => {
      setSaving(true);
      setSaveError(null);
      try {
        await saveSettings(patch, "global", cwd || undefined);
      } catch (err) {
        setSaveError(String(err));
      } finally {
        setSaving(false);
      }
    });
    writeQueueRef.current = run.catch(() => {});
    return run;
  };

  const segmentedWrap = "dsw-settings-segmented";

  return (
    <m.div
      initial={motionEnabled ? "hidden" : false}
      animate={motionEnabled ? (open ? "enter" : "exit") : "enter"}
      variants={SETTINGS_BACKDROP_VARIANTS}
      transition={open ? shadeTransition : exitTransition}
      inert={!open || undefined}
      aria-hidden={!open || undefined}
      className="pragent-settings-backdrop fixed inset-0 z-50 flex items-center justify-center backdrop-blur-[3px] p-[8px] min-[720px]:p-[16px]"
      onMouseDown={(e) => {
        if (!open) return;
        overlayPressRef.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        const startedOnBackdrop = overlayPressRef.current;
        overlayPressRef.current = false;
        if (open && e.target === e.currentTarget && startedOnBackdrop) {
          closeSettings();
        }
      }}
    >
      <m.div
        ref={dialogRef}
        role="dialog"
        aria-modal={open || undefined}
        aria-label={t("settings.title")}
        initial={motionEnabled ? "hidden" : false}
        animate={motionEnabled ? (open ? "enter" : "exit") : "enter"}
        variants={modalVariants}
        transition={open ? springs.natural : exitTransition}
        onAnimationComplete={(definition) => {
          if (definition === "exit") finishClose();
        }}
        onClick={(e) => e.stopPropagation()}
        className="pragent-settings-dialog relative flex h-full max-h-[920px] w-full max-w-[1080px] flex-col overflow-hidden rounded-[var(--ui-radius-dialog)] border border-bd-strong bg-canvas dsw-shadow-popover min-[720px]:flex-row"
      >
        {/* Left Navigation Sidebar */}
        <aside className="pragent-settings-side flex min-h-0 shrink-0 select-none flex-col bg-sidebar">
          <div className="pragent-settings-search pragent-search-field shrink-0">
            <Search aria-hidden="true" />
            <input
              ref={searchRef}
              type="text"
              aria-label={t("settings.searchPlaceholder")}
              value={navSearch}
              onChange={(e) => setNavSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === "Enter" && filteredNavGroups[0]?.items[0]) {
                  openSettings(filteredNavGroups[0].items[0].id);
                }
              }}
              placeholder={t("settings.searchPlaceholder")}
            />
            {navSearch && (
              <button
                type="button"
                onClick={() => {
                  setNavSearch("");
                  searchRef.current?.focus();
                }}
                aria-label={t("settings.clearSearch")}
                className="pragent-dismiss"
              >
                <X className="size-[14px]" />
              </button>
            )}
          </div>

          <m.nav
            layoutScroll={motionEnabled}
            className="pragent-settings-index flex min-h-0 flex-1 flex-col gap-[20px] overflow-y-auto overscroll-contain"
          >
            {filteredNavGroups.map((group) => (
              <div className="shrink-0" key={group.groupKey}>
                <div className="mb-[4px] px-[10px] text-[12px] font-medium leading-[18px] text-tx-secondary">
                  {t(group.groupKey)}
                </div>
                <div className="flex flex-col gap-[2px]">
                  {group.items.map(({ id, labelKey }) => {
                    const active = section === id;
                    const NavIcon = SETTINGS_NAV_ICONS[id];
                    return (
                      <button
                        key={id}
                        type="button"
                        ref={active ? activeNavRef : undefined}
                        onClick={() => openSettings(id)}
                        aria-current={active ? "page" : undefined}
                        data-active={active || undefined}
                        data-nav-indicator={active || undefined}
                        className="dsw-settings-nav-item pragent-settings-nav-item gap-[10px] cursor-pointer"
                      >
                        {active && (
                          <m.span
                            key={motionEnabled ? "animated" : "static"}
                            aria-hidden="true"
                            layoutId={motionEnabled ? "pragent-settings-nav-indicator" : undefined}
                            transition={springs.precise}
                            className="pragent-settings-nav-indicator"
                          />
                        )}
                        <NavIcon
                          aria-hidden="true"
                          className={`size-[16px] shrink-0 ${active ? "text-accent-ink" : "text-tx-secondary"}`}
                          strokeWidth={1.65}
                        />
                        <span className="truncate">{t(labelKey)}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </m.nav>

          <div className="pragent-settings-version shrink-0 rounded-[12px] border border-bd-subtle bg-canvas/65 p-[6px]">
            <button
              type="button"
              data-testid="settings-about-update-card"
              onClick={openUpdateModal}
              className="flex w-full min-w-0 items-center cursor-pointer gap-[9px] rounded-lg p-[6px] text-left transition-colors hover:bg-hover/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
            >
              <BrandLogo variant="badge" size={28} className="rounded-[7px]" />
              <span className="min-w-0 flex-1">
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate text-[12.5px] font-medium leading-4 text-tx-primary">PRAgent</span>
                  <span className="shrink-0 font-mono text-[11px] leading-4 text-tx-secondary">v{currentVersion}</span>
                </span>
                <span className={`mt-[2px] block truncate text-[11.5px] leading-[16px] ${updateStatusClass}`}>
                  {updateStatusLabel}
                  {updateStatus === "downloading" ? ` · ${downloadingVersion ? `v${downloadingVersion} · ` : ""}${updateProgressPct}%` : ""}
                  {updateStatus === "ready" && downloadedVersion ? ` · v${downloadedVersion}` : ""}
                </span>
              </span>
            </button>
            <div className="flex shrink-0 items-center justify-between gap-[6px] border-t border-bd-subtle px-[2px] pt-[4px]">
              <button
                type="button"
                aria-label="GitHub"
                title="GitHub"
                onClick={() => openUrl(PROJECT_HOME_URL).catch(() => {})}
                className="inline-flex h-7 w-7 items-center justify-center rounded-md text-tx-muted transition-colors hover:bg-hover hover:text-tx-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent/50"
              >
                <Github className="h-3.5 w-3.5" strokeWidth={1.75} />
              </button>
              <button
                type="button"
                disabled={updateStatus === "checking" || updateStatus === "installing"}
                aria-label={updateStatus === "checking" ? t("settings.updates.checking") : t("settings.updates.checkNow")}
                title={updateStatus === "checking" ? t("settings.updates.checking") : t("settings.updates.checkNow")}
                onClick={() => {
                  if (updateStatus === "available" || updateStatus === "downloading" || updateStatus === "ready") {
                    openUpdateModal();
                    return;
                  }
                  void checkForUpdates(false).then((result) => {
                    if (result?.available) openUpdateModal();
                  });
                }}
                className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-tx-secondary transition-colors hover:bg-hover hover:text-tx-primary disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent/50"
              >
                {updateStatus === "checking" || updateStatus === "downloading" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : updateStatus === "ready" || updateStatus === "installing" ? (
                  <RefreshCw className={`h-3.5 w-3.5 ${updateStatus === "installing" ? "animate-spin" : ""}`} />
                ) : updateStatus === "error" ? (
                  <AlertCircle className="h-3.5 w-3.5" />
                ) : (
                  <RefreshCw className="h-3.5 w-3.5" />
                )}
              </button>
            </div>
          </div>
        </aside>

        {/* Right Content Area */}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-canvas">
          <button
            type="button"
            aria-label={t("chat.dismiss")}
            onClick={closeSettings}
            className="absolute right-[12px] top-[12px] z-10 grid size-[32px] cursor-pointer place-items-center rounded-[9px] text-tx-secondary transition-colors hover:bg-hover hover:text-tx-primary"
          >
            <X className="size-[17px]" strokeWidth={1.5} />
          </button>

          <m.div
            key={section}
            initial={motionEnabled ? { y: 8 } : false}
            animate={{ y: 0 }}
            transition={motionEnabled ? springs.natural : undefined}
            className="pragent-settings-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain text-[13px]"
          >
            {saveError && (
              <div className="mb-5 flex items-center justify-between gap-2 rounded-[var(--ui-radius-card)] bg-danger-bg px-3 py-2 text-xs text-danger">
                <span className="break-words">{saveError}</span>
                <button
                  type="button"
                  onClick={() => setSaveError(null)}
                  className="shrink-0 underline text-[11px] cursor-pointer"
                >
                  {t("chat.dismiss")}
                </button>
              </div>
            )}

            {shellPageHeader && activeNavItem && (
              <div className="mb-[22px] max-w-[720px]">
                <SettingsPageHeader
                  title={t(activeNavItem.labelKey)}
                />
              </div>
            )}

            {section === "general" && (
              <div className="pragent-settings-stack pragent-general max-w-[720px] space-y-[22px]">
                <SettingsGroup title={t("settings.group.basics")}>
                  <SettingRow title={t("settings.language")}>
                    <div className={segmentedWrap} role="group" aria-label={t("settings.language")}>
                      {(
                        [
                          { id: "zh-CN", label: "简体中文" },
                          { id: "en", label: "English" },
                        ] as const
                      ).map((item) => (
                        <button
                          key={item.id}
                          type="button"
                          aria-pressed={locale === item.id}
                          onClick={() => setLocale(item.id)}
                          data-active={locale === item.id || undefined}
                          className="dsw-settings-segment cursor-pointer"
                        >
                          {item.label}
                        </button>
                      ))}
                    </div>
                  </SettingRow>

                  <SettingRow title={t("settings.theme")}>
                    <div className={segmentedWrap} role="group" aria-label={t("settings.theme")}>
                      {(
                        [
                          { id: "light", label: t("settings.theme.light"), Icon: Sun },
                          { id: "dark", label: t("settings.theme.dark"), Icon: Moon },
                        ] as const
                      ).map(({ id, label, Icon }) => (
                        <button
                          key={id}
                          type="button"
                          onClick={() => setTheme(id)}
                          aria-pressed={theme === id}
                          data-active={theme === id || undefined}
                          className="dsw-settings-segment cursor-pointer gap-[6px]"
                        >
                          <Icon size={15} strokeWidth={1.6} aria-hidden="true" />
                          {label}
                        </button>
                      ))}
                    </div>
                  </SettingRow>

                  <SettingRow title={t("settings.fontSize")}>
                    <div className="pragent-stepper">
                      <span className="pragent-setting-value" aria-hidden="true">{fontSize} px</span>
                      <button
                        type="button"
                        onClick={() => setFontSize(fontSize - 1)}
                        disabled={fontSize <= 12}
                        title={t("settings.fontSizeDecrease")}
                        aria-label={t("settings.fontSizeDecrease")}
                      >
                        <Minus size={15} strokeWidth={1.75} aria-hidden="true" />
                      </button>
                      <input
                        type="range"
                        min={12}
                        max={17}
                        step={1}
                        value={fontSize}
                        aria-label={t("settings.fontSize")}
                        aria-valuetext={`${fontSize} px`}
                        onChange={(e) => setFontSize(Number(e.target.value))}
                        style={{ "--range-progress": `${((fontSize - 12) / 5) * 100}%` } as React.CSSProperties}
                      />
                      <button
                        type="button"
                        onClick={() => setFontSize(fontSize + 1)}
                        disabled={fontSize >= 17}
                        title={t("settings.fontSizeIncrease")}
                        aria-label={t("settings.fontSizeIncrease")}
                      >
                        <Plus size={15} strokeWidth={1.75} aria-hidden="true" />
                      </button>
                    </div>
                  </SettingRow>

                  <SettingRow title={t("settings.motion")}>
                    <div className={segmentedWrap} role="group" aria-label={t("settings.motion")}>
                      {(
                        [
                          { id: "system", label: t("settings.motion.system") },
                          { id: "reduced", label: t("settings.motion.reduced") },
                        ] as const
                      ).map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          aria-pressed={motionMode === opt.id}
                          onClick={() => setMotionMode(opt.id)}
                          data-active={motionMode === opt.id || undefined}
                          className="dsw-settings-segment cursor-pointer"
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </SettingRow>
                </SettingsGroup>

                <SettingsGroup title={t("settings.experience.palette")} frameless>
                  <PalettePresetGrid />
                </SettingsGroup>

                <SettingsGroup
                  title={t("settings.experience.title")}
                  collapsible
                  frameless
                  defaultOpen={false}
                  forceOpen={Boolean(navSearch.trim())}
                >
                  <div className="pragent-settings-panel">
                    <TypographySettings />
                    <SettingRow asLabel title={t("settings.preferLocalAnthropicFonts")}>
                      <ToggleSwitch
                        checked={preferLocalAnthropicFonts}
                        onChange={setPreferLocalAnthropicFonts}
                      />
                    </SettingRow>
                    <SettingRow title={t("settings.customSansFont")}>
                      <input
                        type="text"
                        aria-label={t("settings.customSansFont")}
                        value={fontFamilySans}
                        onChange={(e) => setFontFamilySans(e.target.value)}
                        placeholder={t("settings.customSansFontPlaceholder")}
                        className="pragent-input w-[260px] px-2.5 text-tx-primary placeholder:text-tx-secondary"
                      />
                    </SettingRow>
                    <SettingRow title={t("settings.customMonoFont")}>
                      <input
                        type="text"
                        aria-label={t("settings.customMonoFont")}
                        value={fontFamilyMono}
                        onChange={(e) => setFontFamilyMono(e.target.value)}
                        placeholder={t("settings.customMonoFontPlaceholder")}
                        className="pragent-input w-[260px] px-2.5 font-mono text-tx-primary placeholder:text-tx-secondary"
                      />
                    </SettingRow>
                  </div>
                  <ExperienceSettingsSection />
                </SettingsGroup>

                <SettingsGroup
                  title={t("settings.section.behavior")}
                  forceOpen={Boolean(navSearch.trim())}
                >
                  <SettingRow
                    asLabel
                    title={t("settings.hideThinking")}
                  >
                    <ToggleSwitch
                      disabled={saving}
                      checked={Boolean(globalSettings.hideThinkingBlock)}
                      onChange={(checked) => updateGlobal({ hideThinkingBlock: checked })}
                    />
                  </SettingRow>

                  <SettingRow
                    asLabel
                    title={t("settings.groupToolCalls")}
                  >
                    <ToggleSwitch
                      checked={groupToolCalls}
                      onChange={(checked) => setGroupToolCalls(checked)}
                    />
                  </SettingRow>

                  <SettingRow
                    asLabel
                    title={t("settings.enableContextMenu")}
                  >
                    <ToggleSwitch
                      checked={enableContextMenu}
                      onChange={(checked) => setEnableContextMenu(checked)}
                    />
                  </SettingRow>

                  <SettingRow
                    asLabel
                    title={t("settings.systemNotifications")}
                  >
                    <ToggleSwitch
                      checked={systemNotifications}
                      onChange={(checked) => {
                        setSystemNotifications(checked);
                        if (checked) void ensureNotificationPermission();
                      }}
                    />
                  </SettingRow>

                  <SettingRow
                    asLabel
                    title={t("settings.updates.autoCheck")}
                    status={t("settings.updates.autoCheckDesc")}
                  >
                    <ToggleSwitch
                      checked={autoCheckUpdates}
                      onChange={(checked) => setAutoCheckUpdates(checked)}
                    />
                  </SettingRow>
                </SettingsGroup>
              </div>
            )}

            {section === "agent" && (
              <div className="pragent-settings-stack max-w-[720px] space-y-[22px]">
                <SettingsGroup
                  title={t("settings.group.agentRuntime")}
                  forceOpen={Boolean(navSearch.trim())}
                >
                  <div>
                    <SettingRow
                      title={t("settings.compactionThreshold")}
                    >
                      <div className="flex items-center gap-1.5">
                        <input
                          type="number"
                          min={10}
                          max={99}
                          aria-label={t("settings.compactionThreshold")}
                          value={compactionThresholdDraft}
                          onChange={(e) => setCompactionThresholdDraft(e.target.value)}
                          onBlur={() => {
                            const parsed = Number.parseInt(compactionThresholdDraft.trim(), 10);
                            const val = Number.isFinite(parsed)
                              ? Math.max(10, Math.min(99, parsed))
                              : 90;
                            setCompactionThresholdDraft(String(val));
                            if (val === (globalSettings.compaction?.thresholdPercent ?? 90)) return;
                            void updateGlobal({
                              compaction: {
                                thresholdPercent: val,
                              },
                            });
                          }}
                          className="pragent-input w-20 px-2.5 py-1.5 text-right font-mono text-[12px] text-tx-primary"
                        />
                        <span className="text-[12px] text-tx-muted">%</span>
                      </div>
                    </SettingRow>

                    <SettingRow
                      title={t("settings.compactionModel")}
                      status={t("settings.compactionModelDesc")}
                    >
                      <Select
                        ariaLabel={t("settings.compactionModel")}
                        value={compactionModelValue}
                        onChange={(value) => {
                          const selected = modelOptions.find(
                            (option) => option.value === value
                          );
                          void updateGlobal({
                            compaction: {
                              modelProvider: selected?.provider,
                              modelId: selected?.modelId,
                            },
                          });
                        }}
                        optionClassName="pragent-settings-option"
                        className="pragent-input w-[256px] px-3 text-[13px] text-tx-primary disabled:opacity-60"
                      >
                        <option value="">{t("settings.compactionModelInherit")}</option>
                        {hasConfiguredCompactionModel && !compactionModelIsAvailable && (
                          <option value={compactionModelValue}>
                            {t(
                              compactionProviderIsAvailable && configuredCompactionModelId
                                ? "settings.compactionModelNotListed"
                                : "settings.compactionModelUnavailable",
                              {
                                model: [configuredCompactionProvider, configuredCompactionModelId]
                                  .filter(Boolean)
                                  .join("/"),
                              }
                            )}
                          </option>
                        )}
                        {modelOptions.map((option) => (
                          <option key={option.value} value={option.value}>
                            {option.label}
                          </option>
                        ))}
                      </Select>
                    </SettingRow>

                    {isWindowsDesktop() && (
                      <SettingRow
                        title={t("settings.computerUseMode")}
                        status={computerUseMode === "standard" ? t("settings.computerUseStandardHint") : (
                          <>
                            {t("settings.computerUseAutoHint")}
                            <ComputerUseProbe key={computerUseModelValue} disabled={saving} />
                          </>
                        )}
                      >
                        <Select
                          ariaLabel={t("settings.computerUseMode")}
                          value={computerUseMode}
                          onChange={(value) => void updateGlobal({ computerUse: { mode: value === "standard" ? "standard" : "auto" } })}
                          optionClassName="pragent-settings-option"
                          className="pragent-input w-[256px] px-3 text-[13px] text-tx-primary disabled:opacity-60"
                        >
                          <option value="auto">{t("settings.computerUseAuto")}</option>
                          <option value="standard">{t("settings.computerUseStandard")}</option>
                        </Select>
                      </SettingRow>
                    )}

                    {isWindowsDesktop() && (
                      <SettingRow
                        title={t("settings.computerUseModel")}
                        status={
                          <>
                            <div>{t("settings.computerUseModelDesc")}</div>
                            {selectedComputerUseOption && (
                              <div className="mt-[2px] text-tx-secondary">
                                {selectedComputerUseOption.supportsImage
                                  ? t(selectedComputerUseOption.desktopProfile === "pixels" ? "models.desktopPixels"
                                    : selectedComputerUseOption.desktopProfile === "relative1000" ? "models.desktopRelative"
                                    : "models.desktopReadOnly")
                                  : t("settings.computerUseModelTextOnlyHint")}
                              </div>
                            )}
                          </>
                        }
                      >
                        <Select
                          ariaLabel={t("settings.computerUseModel")}
                          value={computerUseModelValue}
                          onChange={(value) => void computerUseRecipientPatch(value)}
                          optionClassName="pragent-settings-option"
                          className="pragent-input w-[256px] px-3 text-[13px] text-tx-primary disabled:opacity-60"
                        >
                          <option value="">{t("settings.compactionModelInherit")}</option>
                          {hasConfiguredComputerUseModel && !selectedComputerUseOption && (
                            <option value={computerUseModelValue}>
                              {t("settings.computerUseModelUnavailable", {
                                model: [configuredComputerUseProvider, configuredComputerUseModelId]
                                  .filter(Boolean)
                                  .join("/"),
                              })}
                            </option>
                          )}
                          {modelOptions.map((option) => (
                            <option key={option.value} value={option.value}>
                              {`${option.label} · ${
                                option.supportsImage
                                  ? t("settings.computerUseModelVision")
                                  : t("settings.computerUseModelTextOnly")
                              }`}
                            </option>
                          ))}
                        </Select>
                      </SettingRow>
                    )}

                    {isWindowsDesktop() && (
                      <SettingRow
                        title={t("settings.computerUseRecipient")}
                        status={
                          <>
                            <div>{t("settings.computerUseRecipientDesc")}</div>
                            {computerUseRecipient ? (
                              <div className="mt-[4px] space-y-[2px]">
                                {!computerUseRecipient.available && (
                                  <div className="text-warning">
                                    {t("settings.computerUseRecipientUnavailable")}
                                  </div>
                                )}
                                <div>
                                  {t("settings.computerUseRecipientProvider", {
                                    provider:
                                      computerUseRecipient.providerName ||
                                      computerUseRecipient.provider ||
                                      "—",
                                    id: computerUseRecipient.provider || "—",
                                  })}
                                </div>
                                <div>
                                  {t("settings.computerUseRecipientModel", {
                                    model:
                                      computerUseRecipient.modelName ||
                                      computerUseRecipient.modelId ||
                                      "—",
                                    id: computerUseRecipient.modelId || "—",
                                  })}
                                </div>
                                <div className="break-all">
                                  {t("settings.computerUseRecipientEndpoint", {
                                    endpoint:
                                      computerUseRecipient.endpoint ||
                                      t("settings.computerUseRecipientEndpointMissing"),
                                  })}
                                </div>
                                <div>
                                  {computerUseRecipient.supportsImage
                                    ? t("settings.computerUseRecipientCapabilityImage", {
                                        profile: t(
                                          computerUseRecipient.desktopProfile === "pixels"
                                            ? "models.desktopPixels"
                                            : computerUseRecipient.desktopProfile === "relative1000"
                                              ? "models.desktopRelative"
                                              : "models.desktopReadOnly"
                                        ),
                                      })
                                    : t("settings.computerUseRecipientCapabilityReadOnly")}
                                </div>
                                <div>{t("settings.computerUseRecipientCost")}</div>
                                <div>{t("settings.computerUseRecipientStop")}</div>
                              </div>
                            ) : (
                              <div className="mt-[4px]">
                                {t("settings.computerUseRecipientUnavailable")}
                              </div>
                            )}
                          </>
                        }
                      >
                        <span className="inline-flex max-w-[256px] items-center rounded-lg border border-bd-subtle bg-canvas px-2.5 py-1 text-[12px] text-tx-secondary">
                          {computerUseRecipient?.available
                            ? computerUseRecipient.supportsImage
                              ? `${t("settings.computerUseModelVision")} · ${t(
                                  computerUseRecipient.desktopProfile === "pixels"
                                    ? "models.desktopPixels"
                                    : computerUseRecipient.desktopProfile === "relative1000"
                                      ? "models.desktopRelative"
                                      : "models.desktopReadOnly"
                                )}`
                              : t("settings.computerUseModelTextOnly")
                            : "—"}
                        </span>
                      </SettingRow>
                    )}

                    {isWindowsDesktop() && (
                      <SettingRow
                        title={t("settings.computerUseScreenshots")}
                        status={t("settings.computerUseScreenshotsHint")}
                      >
                        <Select
                          ariaLabel={t("settings.computerUseScreenshots")}
                          value={computerUseScreenshots}
                          onChange={(value) =>
                            void updateGlobal({
                              computerUse: { screenshots: value === "never" ? "never" : "onDemand" },
                            })
                          }
                          optionClassName="pragent-settings-option"
                          className="pragent-input w-[256px] px-3 text-[13px] text-tx-primary disabled:opacity-60"
                        >
                          <option value="onDemand">{t("settings.computerUseScreenshotsOnDemand")}</option>
                          <option value="never">{t("settings.computerUseScreenshotsNever")}</option>
                        </Select>
                      </SettingRow>
                    )}

                    {isWindowsDesktop() && (
                      <SettingRow
                        title={t("settings.computerUseObservation")}
                        status={t("settings.computerUseObservationHint")}
                      >
                        <Select
                          ariaLabel={t("settings.computerUseObservation")}
                          value={computerUseObservation}
                          onChange={(value) =>
                            void updateGlobal({
                              computerUse: {
                                continuousObservation: value === "never" ? "never" : "ask",
                              },
                            })
                          }
                          optionClassName="pragent-settings-option"
                          className="pragent-input w-[256px] px-3 text-[13px] text-tx-primary disabled:opacity-60"
                        >
                          <option value="ask">{t("settings.computerUseObservationAsk")}</option>
                          <option value="never">{t("settings.computerUseObservationNever")}</option>
                        </Select>
                      </SettingRow>
                    )}

                    <SettingRow title={t("settings.keepRecent")}>
                      <input
                        type="number"
                        min={0}
                        aria-label={t("settings.keepRecent")}
                        value={keepRecentDraft}
                        onChange={(e) => setKeepRecentDraft(e.target.value)}
                        onBlur={() => {
                          const parsed = Number.parseInt(keepRecentDraft.trim(), 10);
                          const val = Number.isFinite(parsed) && parsed >= 0 ? parsed : 20000;
                          setKeepRecentDraft(String(val));
                          if (val === (globalSettings.compaction?.keepRecentTokens ?? 20000)) return;
                          void updateGlobal({
                            compaction: {
                              keepRecentTokens: val,
                            },
                          });
                        }}
                        className="pragent-input w-32 px-2.5 py-1.5 text-right font-mono text-[12px] text-tx-primary"
                      />
                    </SettingRow>

                    <SettingRow title={t("settings.maxGoalRounds")}>
                      <input
                        type="number"
                        min={1}
                        max={2000}
                        aria-label={t("settings.maxGoalRounds")}
                        value={maxGoalRoundsDraft}
                        onChange={(e) => setMaxGoalRoundsDraft(e.target.value)}
                        onBlur={() => {
                          const parsed = Number.parseInt(maxGoalRoundsDraft.trim(), 10);
                          const val = Number.isFinite(parsed)
                            ? Math.max(1, Math.min(2000, parsed))
                            : 256;
                          setMaxGoalRoundsDraft(String(val));
                          if (val === (globalSettings.defaultMaxGoalRounds ?? 256)) return;
                          void updateGlobal({ defaultMaxGoalRounds: val });
                        }}
                        className="pragent-input w-32 px-2.5 py-1.5 text-right font-mono text-[12px] text-tx-primary"
                      />
                    </SettingRow>

                    <SettingRow title={t("settings.bashAutoBackground")}>
                      <Select
                        ariaLabel={t("settings.bashAutoBackground")}
                        disabled={saving}
                        value={String(globalSettings.bashAutoBackgroundSecs ?? 60)}
                        onChange={(value) => {
                          const next = Number(value);
                          if (Number.isFinite(next)) void updateGlobal({ bashAutoBackgroundSecs: next });
                        }}
                        optionClassName="pragent-settings-option"
                        className="pragent-input w-[256px] px-3 text-[13px] text-tx-primary disabled:opacity-60"
                      >
                        <option value="5">{t("settings.bashAutoBackground5")}</option>
                        <option value="10">{t("settings.bashAutoBackground10")}</option>
                        <option value="15">{t("settings.bashAutoBackground15")}</option>
                        <option value="30">{t("settings.bashAutoBackground30")}</option>
                        <option value="60">{t("settings.bashAutoBackground60")}</option>
                        <option value="120">{t("settings.bashAutoBackground120")}</option>
                        <option value="0">{t("settings.bashAutoBackgroundOff")}</option>
                      </Select>
                    </SettingRow>

                    <div className="space-y-2">
                      <div className="pragent-setting-row">
                        <div className="text-[13.5px] font-medium text-tx-primary">
                          {t("settings.shellPath")}
                        </div>
                        <Select
                          ariaLabel={t("settings.shellPath")}
                          value={
                            customShellMode
                              ? "__custom__"
                              : (globalSettings.shellPath || "").trim().toLowerCase() === "auto" ||
                                  !(globalSettings.shellPath || "").trim()
                                ? ""
                                : (globalSettings.shellPath || "").trim().toLowerCase()
                          }
                          onChange={(val) => {
                            if (val === "__custom__") {
                              customShellSelectedRef.current = true;
                              setCustomShellMode(true);
                              if (
                                !shellPathDraft.trim() ||
                                shellPresetIds.has(shellPathDraft.trim().toLowerCase())
                              ) {
                                setShellPathDraft("");
                              }
                              return;
                            }
                            customShellSelectedRef.current = false;
                            setCustomShellMode(false);
                            const next = val || undefined;
                            setShellPathDraft(next ?? "");
                            void updateGlobal({ shellPath: next });
                          }}
                          optionClassName="pragent-settings-option"
                          className="pragent-input pragent-setting-field w-[256px] px-3 text-[13px] text-tx-primary disabled:opacity-60"
                        >
                          {(() => {
                            const autoShell = availableShells.find((s) => s.isDefault);
                            return (
                              <option value="">
                                {autoShell
                                  ? t("settings.shellAutoOption", { defaultLabel: autoShell.label })
                                  : t("settings.shellAutoFallback")}
                              </option>
                            );
                          })()}
                          {availableShells.map((sh) => (
                            <option key={sh.id} value={sh.id} disabled={!sh.installed}>
                              {sh.installed
                                ? sh.label
                                : `${sh.label} (${t("settings.shellNotInstalled")})`}
                            </option>
                          ))}
                          <option value="__custom__">{t("settings.shellCustomOption")}</option>
                        </Select>
                      </div>

                      {customShellMode && (
                        <div className="flex items-center gap-2 pb-[10px]">
                          <input
                            type="text"
                            aria-label={t("settings.shellCustomOption")}
                            value={shellPathDraft}
                            onChange={(e) => setShellPathDraft(e.target.value)}
                            placeholder={t("settings.shellPlaceholder")}
                            onBlur={() => {
                              const next = shellPathDraft.trim() || undefined;
                              if (next === (globalSettings.shellPath || undefined)) return;
                              void updateGlobal({ shellPath: next });
                            }}
                            onKeyDown={(e) => {
                              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                              if (e.key === "Enter") {
                                const next = shellPathDraft.trim() || undefined;
                                void updateGlobal({ shellPath: next });
                              }
                            }}
                            className="min-w-0 flex-1 rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-composer px-2.5 py-1.5 font-mono text-[12px] text-tx-primary outline-none focus:border-accent"
                          />
                          <button
                            type="button"
                            onClick={async () => {
                              try {
                                const picked = await api.systemPickShell();
                                if (picked) {
                                  setShellPathDraft(picked);
                                  await updateGlobal({ shellPath: picked });
                                }
                              } catch {
                                // ignore cancel/errors
                              }
                            }}
                            className="shrink-0 rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-surface px-3 py-1.5 text-[12px] text-tx-secondary hover:bg-hover hover:text-tx-primary cursor-pointer"
                          >
                            {t("settings.shellBrowse")}
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                </SettingsGroup>

                <WebSearchSettings saving={saving} updateGlobal={updateGlobal} onDirtyChange={setWebSearchDirty} />
                <SmartContextSettings saving={saving} updateGlobal={updateGlobal} onDirtyChange={setSmartContextDirty} />
                <CodingSettings
                  settings={globalSettings}
                  saving={saving}
                  updateGlobal={updateGlobal}
                  search={navSearch}
                  cwd={cwd}
                />

                {/* Subagents */}
                <SettingsGroup
                  title={t("settings.subagent")}
                  collapsible
                  defaultOpen={false}
                  forceOpen={Boolean(navSearch.trim())}
                >

                  <SettingRow asLabel title={t("settings.subagentEnabled")}>
                    <ToggleSwitch
                      checked={globalSettings.subagent?.enabled ?? true}
                      disabled={saving}
                      onChange={(checked) =>
                        void updateGlobal({
                          subagent: {
                            enabled: checked,
                          },
                        })
                      }
                    />
                  </SettingRow>

                  <SettingRow
                    asLabel
                    title={t("settings.subagentTeamEnabled")}
                  >
                    <ToggleSwitch
                      checked={globalSettings.subagent?.teamEnabled ?? true}
                      disabled={saving || !(globalSettings.subagent?.enabled ?? true)}
                      onChange={(checked) =>
                        void updateGlobal({
                          subagent: {
                            teamEnabled: checked,
                          },
                        })
                      }
                    />
                  </SettingRow>

                  <SettingRow
                    title={t("settings.subagentDefaultModel")}
                  >
                    {(() => {
                      const providers = bundle?.resolvedProviders ?? [];
                      const curP = globalSettings.subagent?.defaultProvider?.trim() || "";
                      const curM = globalSettings.subagent?.defaultModel?.trim() || "";
                      const curVal = curP && curM ? `${curP}\t${curM}` : "";
                      const hasMatch =
                        !curVal ||
                        providers.some((p) =>
                          p.models.some((m) => m.provider === curP && m.id === curM)
                        );
                      return (
                        <Select
                          ariaLabel={t("settings.subagentDefaultModel")}
                          disabled={saving}
                          value={curVal}
                          onChange={(raw) => {
                            if (!raw) {
                              void updateGlobal({
                                subagent: {
                                  defaultProvider: undefined,
                                  defaultModel: undefined,
                                },
                              });
                              return;
                            }
                            const sep = raw.indexOf("\t");
                            if (sep <= 0) return;
                            const nextProvider = raw.slice(0, sep);
                            const nextModel = raw.slice(sep + 1);
                            void updateGlobal({
                              subagent: {
                                defaultProvider: nextProvider,
                                defaultModel: nextModel,
                              },
                            });
                          }}
                          optionClassName="pragent-settings-option"
                          className="pragent-input w-[256px] px-3 text-[13px] text-tx-primary disabled:opacity-60"
                        >
                          <option value="">{t("settings.subagentInheritModel")}</option>
                          {!hasMatch && curVal && (
                            <option value={curVal}>
                              {curP}/{curM}
                            </option>
                          )}
                          {providers.map((provider) => (
                            <optgroup key={provider.id} label={provider.name}>
                              {provider.models.map((m) => (
                                <option
                                  key={`${m.provider}/${m.id}`}
                                  value={`${m.provider}\t${m.id}`}
                                >
                                  {m.name || m.id}
                                </option>
                              ))}
                            </optgroup>
                          ))}
                        </Select>
                      );
                    })()}
                  </SettingRow>

                  <SettingRow
                    title={t("settings.subagentDefaultThinking")}
                  >
                    <Select
                      ariaLabel={t("settings.subagentDefaultThinking")}
                      disabled={saving}
                      value={globalSettings.subagent?.defaultThinkingLevel ?? ""}
                      onChange={(raw) => {
                        void updateGlobal({
                          subagent: {
                            defaultThinkingLevel: raw ? (raw as ThinkingLevel) : undefined,
                          },
                        });
                      }}
                      optionClassName="pragent-settings-option"
                      className="pragent-input w-[256px] px-3 text-[13px] text-tx-primary disabled:opacity-60"
                    >
                      <option value="">{t("settings.subagentInheritThinking")}</option>
                      <option value="off">{t("settings.thinkingLevel.off")}</option>
                      <option value="minimal">{t("settings.thinkingLevel.minimal")}</option>
                      <option value="low">{t("settings.thinkingLevel.low")}</option>
                      <option value="medium">{t("settings.thinkingLevel.medium")}</option>
                      <option value="high">{t("settings.thinkingLevel.high")}</option>
                      <option value="xhigh">{t("settings.thinkingLevel.xhigh")}</option>
                      <option value="max">{t("settings.thinkingLevel.max")}</option>
                    </Select>
                  </SettingRow>

                  <SettingRow asLabel title={t("settings.subagentModelSelection")}>
                    <ToggleSwitch
                      checked={globalSettings.subagent?.modelSelection ?? true}
                      disabled={saving}
                      onChange={(checked) =>
                        void updateGlobal({
                          subagent: {
                            modelSelection: checked,
                          },
                        })
                      }
                    />
                  </SettingRow>

                  <SettingRow title={t("settings.subagentMaxDepth")}>
                    <input
                      type="number"
                      min={0}
                      max={4}
                      aria-label={t("settings.subagentMaxDepth")}
                      value={subagentMaxDepthDraft}
                      disabled={saving}
                      onChange={(e) => setSubagentMaxDepthDraft(e.target.value)}
                      onBlur={() => {
                        const parsed = Number.parseInt(subagentMaxDepthDraft.trim(), 10);
                        const val = Number.isFinite(parsed)
                          ? Math.max(0, Math.min(4, parsed))
                          : 1;
                        setSubagentMaxDepthDraft(String(val));
                        if (val === (globalSettings.subagent?.maxDepth ?? 1)) return;
                        void updateGlobal({
                          subagent: {
                            maxDepth: val,
                          },
                        });
                      }}
                      className="w-24 rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-composer px-2.5 py-1 text-right font-mono text-[12px] text-tx-primary outline-none focus:border-accent"
                    />
                  </SettingRow>

                  <SettingRow title={t("settings.subagentMaxActive")}>
                    <input
                      type="number"
                      min={1}
                      max={32}
                      aria-label={t("settings.subagentMaxActive")}
                      value={subagentMaxActiveDraft}
                      disabled={saving}
                      onChange={(e) => setSubagentMaxActiveDraft(e.target.value)}
                      onBlur={() => {
                        const parsed = Number.parseInt(subagentMaxActiveDraft.trim(), 10);
                        const val = Number.isFinite(parsed)
                          ? Math.max(1, Math.min(32, parsed))
                          : 8;
                        setSubagentMaxActiveDraft(String(val));
                        if (val === (globalSettings.subagent?.maxActiveSubagents ?? 8)) return;
                        void updateGlobal({
                          subagent: {
                            maxActiveSubagents: val,
                          },
                        });
                      }}
                      className="w-24 rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-composer px-2.5 py-1 text-right font-mono text-[12px] text-tx-primary outline-none focus:border-accent"
                    />
                  </SettingRow>
                </SettingsGroup>
              </div>
            )}

            {section === "usage" && <UsageSettings />}

            {section === "hotkeys" && (
              <div className="max-w-[720px] space-y-6 text-xs">
                <SettingsPageHeader
                  title={t("hotkeys.title")}
                  actions={
                    <button
                      type="button"
                      onClick={resetHotkeys}
                      className="inline-flex items-center gap-1 rounded-lg bg-hover px-2.5 py-1.5 text-[11.5px] text-tx-secondary hover:bg-hover-solid hover:text-tx-primary cursor-pointer"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      <span>{t("hotkeys.resetAll")}</span>
                    </button>
                  }
                />

                <div className="pragent-settings-panel pragent-settings-keys divide-y divide-bd-divider">
                  {(Object.keys(DEFAULT_HOTKEYS) as HotkeyAction[]).map((action) => {
                    const currentCombo = hotkeys[action] || DEFAULT_HOTKEYS[action];
                    const isMac =
                      typeof navigator !== "undefined" && /mac|iphone|ipad/i.test(navigator.platform ?? "");
                    const displayCombo = currentCombo
                      .replace(/\bMod\b/g, isMac ? "⌘" : "Ctrl")
                      .replace(/\bEscape\b/g, "Esc");
                    const listening = capturingAction === action;
                    return (
                      <div
                        key={action}
                        className="flex min-h-[46px] flex-wrap items-center justify-between gap-x-[12px] gap-y-[4px] py-[7px]"
                      >
                        <span className="text-[13px] font-medium text-tx-primary">
                          {t(`hotkeys.action.${action}` as const)}
                        </span>
                        <button
                          type="button"
                          aria-pressed={listening}
                          aria-label={`${t(`hotkeys.action.${action}` as const)}: ${listening ? t("hotkeys.pressKeys") : displayCombo}`}
                          onClick={() => setCapturingAction(listening ? null : action)}
                          onBlur={() => setCapturingAction(null)}
                          className="ml-auto inline-flex min-h-[30px] cursor-pointer items-center rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                        >
                          {listening ? (
                            <span className="inline-flex min-h-[24px] items-center rounded-md bg-accent-subtle px-2 text-[12px] font-medium text-accent-ink ring-1 ring-accent/50">
                              {t("hotkeys.pressKeys")}
                            </span>
                          ) : (
                            <Kbd className="px-2 py-[2px] text-[11px] text-tx-secondary hover:border-bd-strong hover:text-tx-primary">
                              {displayCombo}
                            </Kbd>
                          )}
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {section === "models" && (
              <div className="w-full">
                <ModelsSettings />
              </div>
            )}
            {section === "instructions" && (
              <div className="max-w-[760px]">
                <InstructionsSettings />
              </div>
            )}
            {section === "skills" && (
              <div className="max-w-[720px]">
                <SkillsSettings />
              </div>
            )}
            {section === "mcp" && (
              <div className="max-w-[720px] space-y-4">
                <McpSettings />
                {cwd && <ProjectMcpSettings key={cwd} cwd={cwd} />}
              </div>
            )}
            {section === "plugins" && (
              <div className="max-w-[720px]">
                <PluginsSettings />
              </div>
            )}
            {section === "archived" && (
              <div className="max-w-[720px]">
                <ArchivedSessionsSettings />
              </div>
            )}
          </m.div>
        </div>
      </m.div>
    </m.div>
  );
};
