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
  Info,
  Sparkles,
  Keyboard,
  Puzzle,
  Monitor,
  Palette,
  Users,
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
import { useI18n, type I18nKey } from "@/lib/i18n";
import { isDesktopComputerUseSupported, computerUseRecipientKey, resolveComputerUseRecipient } from "@/lib/computerTool";
import { appConfirm } from "@/components/ui/AppDialog";
import { useFocusTrap } from "@/lib/useFocusTrap";
import { ToggleSwitch } from "@/components/ui/FormControls";
import { Select } from "@/components/ui/Select";
import { Collapse } from "@/components/ui/Collapse";
import { BrandLogo } from "@/components/ui/BrandLogo";
import { Kbd } from "@/components/ui/Kbd";
import { api } from "@/lib/tauri";
import { ensureNotificationPermission } from "@/lib/notifications";
import { ModelsSettings } from "./ModelsSettings";
import { ExtensionsSettings } from "./ExtensionsSettings";
import { PluginsSettings } from "./PluginsSettings";
import { UsageSettings } from "./UsageSettings";
import { ArchivedSessionsSettings } from "./ArchivedSessionsSettings";
import { WebSearchSettings } from "./WebSearchSettings";
import { CodingSettings, matchesCodingSettings, codingSearchTarget } from "./CodingSettings";
import { ComputerUseProbe } from "./ComputerUseProbe";
import { SmartContextSettings } from "./SmartContextSettings";
import { TypographyPreview, ChatWidthSetting, ExperienceSettingsSection, PalettePresetGrid, TypographySettings } from "./ExperienceSettingsSection";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsPageHeader } from "./SettingsPageHeader";
import type { PiSettings, ShellOption, ThinkingLevel } from "@/types/ipc";
import * as m from "motion/react-m";
import { AnimatePresence } from "motion/react";
import { useMotionEnabled } from "@/lib/useMotionEnabled";
import { durations, easeIn, easeOut, exitTransition, modalVariants, shadeTransition, springs } from "@/lib/motionTokens";
import "./settings-motion.css";

const PROJECT_HOME_URL = "https://github.com/ashu1800/PRAgent";

interface NavItem {
  id: Exclude<SettingsSection, "archived" | "usage">;
  labelKey:
    | "settings.nav.general"
    | "settings.nav.experience"
    | "settings.nav.agent"
    | "settings.nav.computerUse"
    | "settings.nav.models"
    | "settings.nav.extensions"
    | "settings.nav.hotkeys"
    | "settings.nav.plugins"
    | "settings.nav.about";
  keywords: string;
}

const SETTINGS_NAV_ICONS: Record<Exclude<SettingsSection, "archived" | "usage">, React.FC<{ className?: string; strokeWidth?: number }>> = {
  general: SlidersHorizontal,
  experience: Palette,
  agent: Bot,
  computerUse: Monitor,
  models: Cpu,
  about: Info,
  extensions: Sparkles,
  plugins: Puzzle,
  hotkeys: Keyboard,
};

const SETTINGS_NAV_GROUPS: ReadonlyArray<{
  groupKey:
    | "settings.group.settings"
    | "settings.group.system";
  items: ReadonlyArray<NavItem>;
}> = [
  {
    groupKey: "settings.group.settings",
    items: [
      {
        id: "general",
        labelKey: "settings.nav.general",
        keywords: "general language notifications 通用 语言 通知",
      },
      {
        id: "experience",
        labelKey: "settings.nav.experience",
        keywords: "appearance chat theme palette font size ligatures layout width motion thinking tool calls 外观 对话 主题 配色 字体 字号 连字 布局 宽度 动效 思考 工具调用",
      },
      {
        id: "agent",
        labelKey: "settings.nav.agent",
        keywords:
          "agent compaction tools subagent shell project web search web_search web_fetch auto background smart context smartContext context_search cache economy full off bash grep read mcp 后台 命令转后台 正文 压缩 高级运行时 工具 子代理 并发 子智能体 搜索 自动后台 智能上下文 上下文管理 清理缓存 经济 完整 关闭",
      },
      {
        id: "computerUse",
        labelKey: "settings.nav.computerUse",
        keywords: "desktop computer use computerUse vision screenshot 观察 数据接收方 操作授权 急停",
      },
      {
        id: "models",
        labelKey: "settings.nav.models",
        keywords: "models api key provider 模型 密钥 提供商",
      },
    ],
  },
  {
    groupKey: "settings.group.system",
    items: [
      {
        id: "extensions",
        labelKey: "settings.nav.extensions",
        keywords:
          "extensions skills 管理 skill import claude codex cursor antigravity agent prompt 技能 导入 启用 禁用 添加 删除 mcp servers connectors 工具 MCP 服务器 扩展能力",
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

];

const typographyRows: I18nKey[] = [
  "settings.experience.title", "settings.customSansFont", "settings.customMonoFont",
  "settings.experience.proseFont", "exp.toggle.codeLigatures", "settings.experience.homeLayout",
  "settings.experience.processLayout", "settings.experience.collapseTiming", "settings.experience.turnNavPosition",
  "exp.toggle.messageFoldEnabled", "exp.toggle.chatRevealEnabled",
];
const connectionRows: I18nKey[] = [
  "settings.webSearchConnection", "settings.webSearchTimeout", "settings.webSearchProxyPlaceholder",
  "settings.webSearchTest", "settings.webSearchHealth", "settings.webSearchKeys",
];
const searchRows: Partial<Record<NavItem["id"], I18nKey[]>> = {
  general: ["settings.language", "settings.systemNotifications"],
  experience: [
    "settings.theme", "settings.experience.palette", "settings.fontSize", "settings.motion",
    "settings.experience.chatWidth", "settings.hideThinking", "settings.groupToolCalls", ...typographyRows,
  ],
  agent: [
    "settings.bashAutoBackground", "settings.shellPath", "settings.webSearch", "settings.webSearchEngine", ...connectionRows,
    "settings.smartContext", "settings.smartContextMode", "settings.smartContextClear", "settings.smartContextCache",
    "settings.subagentEnabled", "settings.subagentTeamEnabled", "settings.subagentDefaultModel",
    "settings.subagentDefaultThinking", "settings.subagentMaxActive", "settings.subagentAdvanced",
    "settings.group.agentAdvancedRuntime", "settings.compactionThreshold", "settings.compactionModel",
  ],
  computerUse: ["settings.computerUseModel", "settings.computerUseEnabled", "settings.computerUseMode", "settings.computerUseRecipient", "settings.computerUseScreenshots", "settings.computerUseObservation", "settings.computerUseInputMode", "settings.computerUseApprovalPolicy", "settings.computerUseAllowApps", "settings.computerUseEmergencyHotkey"],
  about: ["settings.updates.autoCheck", "settings.updates.checkNow"],
};
const aliases: Partial<Record<I18nKey, string>> = {
  "settings.updates.autoCheck": "自动更新 自动下载 auto update",
  "settings.compactionThreshold": "threshold 压缩阈值", "settings.compactionModel": "compaction model",
  "settings.subagentMaxActive": "concurrency concurrent 并发上限", "settings.webSearchTimeout": "timeout 超时",
  "settings.webSearchKeys": "搜索密钥 搜索引擎密钥 引擎密钥 search api key websearch key engine keys tavily bocha brave serper searxng",
  "settings.webSearchProxyPlaceholder": "proxy 代理", "settings.smartContextClear": "cache 缓存",
  "settings.computerUseModel": "computer use computeruse", "settings.computerUseEmergencyHotkey": "emergency 急停",
  "settings.experience.chatWidth": "width 宽度", "exp.toggle.codeLigatures": "ligatures 连字",
  "settings.customMonoFont": "mono font", "settings.customSansFont": "sans font", "settings.shellPath": "shell",
};
const aboutItem: NavItem = { id: "about", labelKey: "settings.nav.about", keywords: "about update version github 更新 版本 关于" };

const sessionKeys: HotkeyAction[] = ["newSession", "openTree", "focusComposer", "abortRun", "compactSession"];
const modelKeys: HotkeyAction[] = ["togglePlanMode", "cycleModelForward", "cycleModelBackward"];
const allKeys = Object.keys(DEFAULT_HOTKEYS) as HotkeyAction[];
const hotkeyGroups = [
  { title: "hotkeys.session", actions: sessionKeys },
  { title: "hotkeys.model", actions: modelKeys },
  { title: "hotkeys.workspace", actions: allKeys.filter(key => !sessionKeys.includes(key) && !modelKeys.includes(key)) },
] as const;

function displayHotkey(combo: string) {
  const mac = typeof navigator !== "undefined" && /mac|iphone|ipad/i.test(navigator.platform);
  return combo.replace(/\bMod\b/g, mac ? "⌘" : "Ctrl").replace(/\bEscape\b/g, "Esc");
}

function hotkeyValue(hotkeys: Record<string, string>, action: HotkeyAction): string {
  return hotkeys[action] ?? DEFAULT_HOTKEYS[action];
}

const managementTargets = [
  ["models", "model.credentials", "api key apikey api密钥 密钥 提供商 供应商 provider"],
  ["models", "model.fingerprint", "模型指纹参考库 模型指纹 指纹库 fingerprint reference"],
  ["extensions", "extension.skills", "技能 skills skill 导入技能"],
  ["extensions", "extension.mcp", "mcp mcp服务器 mcp servers connectors 连接器"],
  ["plugins", "plugin.install", "安装本地插件 安装插件 install plugin"],
  ["plugins", "plugin.localize", "连接开发目录 开发目录 development directory"],
] as const;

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
  setting?: I18nKey;
  title: React.ReactNode;
  status?: React.ReactNode;
  children: React.ReactNode;
  asLabel?: boolean;
}> = ({ title, status, children, setting, asLabel = false }) => {
  const Row = asLabel ? "label" : "div";
  return (
    <Row data-setting={setting} className="pragent-setting-row">
      <div className="min-w-0">
        <div className="text-[13.5px] leading-[20px] text-tx-primary">{title}</div>
        {status && <div className="mt-[4px] text-[12px] leading-[18px] text-tx-secondary">{status}</div>}
      </div>
      <div className="pragent-setting-field">{children}</div>
    </Row>
  );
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
  const motionMode = useAppStore((s) => s.motionMode);
  const setMotionMode = useAppStore((s) => s.setMotionMode);
  const groupToolCalls = useAppStore((s) => s.groupToolCalls);
  const setGroupToolCalls = useAppStore((s) => s.setGroupToolCalls);
  const hotkeys = useAppStore((s) => s.hotkeys);
  const setHotkey = useAppStore((s) => s.setHotkey);
  const resetHotkeys = useAppStore((s) => s.resetHotkeys);
  const autoCheckUpdates = useAppStore((s) => s.autoCheckUpdates);
  const setAutoCheckUpdates = useAppStore((s) => s.setAutoCheckUpdates);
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

  const handleUpdate = () => {
    if (updateStatus === "available" || updateStatus === "downloading" || updateStatus === "ready") {
      openUpdateModal();
      return;
    }
    void checkForUpdates(false).then((result) => {
      if (result?.available) openUpdateModal();
    });
  };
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
  const computerUseEnabled = globalSettings.computerUse?.enabled ?? true;
  const computerUseMode = globalSettings.computerUse?.mode ?? "auto";
  const computerUseScreenshots = globalSettings.computerUse?.screenshots ?? "onDemand";
  const computerUseObservation = globalSettings.computerUse?.continuousObservation ?? "ask";
  const computerUseInputMode = globalSettings.computerUse?.inputMode ?? "auto";
  const computerUseApprovalPolicy = globalSettings.computerUse?.approvalPolicy ?? "askOnce";
  const computerUseAllowAppsRaw = (globalSettings.computerUse?.allowApps ?? []).join(", ");
  const [computerUseAllowAppsDraft, setComputerUseAllowAppsDraft] = useState(
    computerUseAllowAppsRaw
  );
  useEffect(() => {
    setComputerUseAllowAppsDraft(computerUseAllowAppsRaw);
  }, [computerUseAllowAppsRaw]);
  const saveComputerUseAllowApps = () => {
    const parsed = computerUseAllowAppsDraft
      .split(/[,，\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const prev = globalSettings.computerUse?.allowApps ?? [];
    if (
      parsed.length === prev.length &&
      parsed.every((item, idx) => item === prev[idx])
    ) {
      return;
    }
    void updateGlobal({
      computerUse: {
        allowApps: parsed.length > 0 ? parsed : undefined,
      },
    });
  };
  const computerUseEmergencyHotkeyRaw = globalSettings.computerUse?.emergencyHotkey ?? "";
  const [computerUseEmergencyHotkeyDraft, setComputerUseEmergencyHotkeyDraft] = useState(
    computerUseEmergencyHotkeyRaw
  );
  useEffect(() => {
    setComputerUseEmergencyHotkeyDraft(computerUseEmergencyHotkeyRaw);
  }, [computerUseEmergencyHotkeyRaw]);
  const saveComputerUseEmergencyHotkey = () => {
    const next = computerUseEmergencyHotkeyDraft.trim();
    if (next === computerUseEmergencyHotkeyRaw.trim()) {
      return;
    }
    void updateGlobal({
      computerUse: {
        emergencyHotkey: next || undefined,
      },
    });
  };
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
        globalSettings.computerUse?.continuousObservation ||
        globalSettings.computerUse?.inputMode ||
        globalSettings.computerUse?.approvalPolicy ||
        globalSettings.computerUse?.allowApps?.length ||
        globalSettings.computerUse?.emergencyHotkey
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
      subagentMaxActiveDraft.trim() !== String(globalSettings.subagent?.maxActiveSubagents ?? 8) ||
      shellPathDraft.trim() !== (globalSettings.shellPath || "").trim();
    setSettingsDirty(agentDraftsDirty || webSearchDirty);
    return () => setSettingsDirty(false);
  }, [
    open,
    section,
    compactionThresholdDraft,
    subagentMaxActiveDraft,
    shellPathDraft,
    globalSettings.compaction?.thresholdPercent,
    globalSettings.subagent?.maxActiveSubagents,
    globalSettings.shellPath,
    webSearchDirty,
    setSettingsDirty,
  ]);

  const targets = useMemo(() => {
    const q = navSearch.trim().toLowerCase();
    const result = new Map<NavItem["id"], string>();
    if (!q) return result;
    for (const item of [...SETTINGS_NAV_GROUPS.flatMap(group => group.items), aboutItem]) {
      const rows = searchRows[item.id] ?? [];
      const match = rows.find(key => t(key).toLowerCase() === q) ?? rows.find(key =>
        t(key).toLowerCase().includes(q) || aliases[key]?.includes(q));
      if (match) result.set(item.id, match);
    }
    for (const [page, id, terms] of managementTargets) {
      if (q.length >= 2 && terms.includes(q) && !result.has(page)) result.set(page, id);
    }
    const action = allKeys.find(key =>
      t(`hotkeys.action.${key}`).toLowerCase().includes(q) ||
      displayHotkey(hotkeyValue(hotkeys, key)).toLowerCase() === q ||
      (!hotkeyValue(hotkeys, key) && t("hotkeys.notSet").toLowerCase() === q));
    if (action) result.set("hotkeys", `hotkeys.action.${action}`);
    const tool = codingSearchTarget(q, t);
    if (tool) result.set("agent", tool);
    return result;
  }, [navSearch, t, hotkeys]);
  const target = section === "usage" || section === "archived" ? undefined : targets.get(section);
  const scrollRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const pane = scrollRef.current;
    if (!open || !target || !pane) return;
    const row = pane.querySelector<HTMLElement>(`[data-setting="${target}"]`);
    if (!row) return;
    row.dataset.searchMatch = "true";
    pane.scrollTop += row.getBoundingClientRect().top - pane.getBoundingClientRect().top - 16;
    return () => { delete row.dataset.searchMatch; };
  }, [open, section, target, navSearch, locale]);
  const filteredNavGroups = useMemo(() => {
    const q = navSearch.trim().toLowerCase();
    if (!q) return SETTINGS_NAV_GROUPS;
    return SETTINGS_NAV_GROUPS.map((group) => ({
      ...group,
      items: (group.groupKey === "settings.group.system" ? [...group.items, aboutItem] : group.items).filter(
        (item) =>
          targets.has(item.id) || t(item.labelKey).toLowerCase().includes(q) ||
          item.keywords.toLowerCase().includes(q) ||
          (item.id === "agent" && matchesCodingSettings(q, t))
      ),
    })).filter((group) => group.items.length > 0);
  }, [navSearch, t, targets]);

  // 清除筛选、切页或横竖布局切换时，只露出当前分类，不转移搜索焦点。
  useLayoutEffect(() => {
    if (!open) return;
    const reveal = () => activeNavRef.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
    reveal();
    window.addEventListener("resize", reveal);
    return () => window.removeEventListener("resize", reveal);
  }, [open, section, navSearch, locale]);

  const activeNavItem = useMemo(
    () => section === "about" ? { labelKey: "settings.nav.about" as const } : SETTINGS_NAV_GROUPS.flatMap((group) => group.items).find((item) => item.id === section),
    [section]
  );
  const shellPageHeader = section === "about" || section === "general" || section === "experience" || section === "agent" || section === "computerUse";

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
      inert={!open || undefined}
      aria-hidden={!open || undefined}
      className="fixed inset-0 z-50 flex items-center justify-center p-[8px] min-[720px]:p-[16px]"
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
        aria-hidden="true"
        initial={motionEnabled ? { opacity: 0 } : false}
        animate={{ opacity: open ? 1 : 0 }}
        transition={open ? shadeTransition : exitTransition}
        className="pragent-settings-backdrop pointer-events-none absolute inset-0"
      />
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
                  const items = filteredNavGroups.flatMap(group => group.items);
                  const exactPage = items.find(item => t(item.labelKey).toLowerCase() === navSearch.trim().toLowerCase());
                  const management = items.find(item => managementTargets.some(([id, key]) => item.id === id && targets.get(id) === key));
                  openSettings((exactPage ?? management ?? items.find(item => targets.has(item.id)) ?? items[0]).id);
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

          <div className="pragent-settings-version relative grid shrink-0 grid-cols-[28px_minmax(0,1fr)_auto] items-center gap-x-[8px] gap-y-[1px] rounded-[12px] border border-bd-subtle bg-canvas/65 p-[8px]">
            <button
              type="button"
              data-testid="settings-about-update-card"
              aria-label={`PRAgent v${currentVersion} · ${updateStatusLabel}${
                updateStatus === "downloading"
                  ? ` · ${downloadingVersion ? `v${downloadingVersion} · ` : ""}${updateProgressPct}%`
                  : ""
              }${updateStatus === "ready" && downloadedVersion ? ` · v${downloadedVersion}` : ""}`}
              onClick={() => openSettings("about")}
              className="absolute inset-0 cursor-pointer rounded-[11px] transition-colors hover:bg-hover/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
            />
            <BrandLogo variant="badge" size={28} className="pointer-events-none relative row-span-2 shrink-0 rounded-[7px]" />
            <span className="pointer-events-none relative min-w-0 truncate text-[12.5px] font-medium leading-[18px] text-tx-primary">
              PRAgent
            </span>
            <div className="relative z-10 flex shrink-0 items-center gap-[2px]">
              <button
                type="button"
                aria-label="GitHub"
                title="GitHub"
                onClick={() => openUrl(PROJECT_HOME_URL).catch(() => {})}
                className="inline-flex size-6 cursor-pointer items-center justify-center rounded-md text-tx-muted transition-colors hover:bg-hover hover:text-tx-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent/50"
              >
                <Github className="size-3.5" strokeWidth={1.75} />
              </button>
              <button
                type="button"
                disabled={updateStatus === "checking" || updateStatus === "installing"}
                aria-label={updateStatus === "checking" ? t("settings.updates.checking") : t("settings.updates.checkNow")}
                title={updateStatus === "checking" ? t("settings.updates.checking") : t("settings.updates.checkNow")}
                onClick={handleUpdate}
                className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-tx-secondary transition-colors hover:bg-hover hover:text-tx-primary disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent/50"
              >
                {updateStatus === "checking" || updateStatus === "downloading" ? (
                  <Loader2 className="size-3.5 animate-spin" />
                ) : updateStatus === "ready" || updateStatus === "installing" ? (
                  <RefreshCw className={`size-3.5 ${updateStatus === "installing" ? "animate-spin" : ""}`} />
                ) : updateStatus === "error" ? (
                  <AlertCircle className="size-3.5" />
                ) : (
                  <RefreshCw className="size-3.5" />
                )}
              </button>
            </div>
            <span className="pointer-events-none relative col-span-2 flex min-w-0 items-center gap-1 text-[11px] leading-[15px]">
              <span className="shrink-0 font-mono text-tx-secondary">v{currentVersion}</span>
              <span aria-hidden="true" className="shrink-0 text-tx-muted">·</span>
              <span className={`truncate ${updateStatusClass}`}>
                {updateStatusLabel}
                {updateStatus === "downloading" ? ` ${updateProgressPct}%` : ""}
                {updateStatus === "ready" && downloadedVersion ? ` v${downloadedVersion}` : ""}
              </span>
            </span>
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

          <AnimatePresence mode="wait" initial={false}>
            <m.div
              key={section}
              ref={scrollRef}
              initial={motionEnabled ? { opacity: 0, y: 4 } : false}
              animate={{ opacity: 1, y: 0 }}
              exit={motionEnabled ? { opacity: 0, y: -2, transition: { duration: durations.fast / 1000, ease: easeIn } } : undefined}
              transition={motionEnabled ? { duration: durations.standard / 1000, ease: easeOut } : { duration: 0 }}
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

            {section === "about" && (
              <div className="pragent-settings-stack max-w-[720px]">
                <SettingRow setting="settings.updates.checkNow" title={`PRAgent v${currentVersion}`} status={<span role="status" className={updateStatusClass}>{updateStatusLabel}</span>}>
                  <button type="button" className="rounded-lg border border-bd-subtle px-3 py-2 hover:bg-hover disabled:opacity-50" onClick={handleUpdate}
                    disabled={updateStatus === "checking" || updateStatus === "installing"}>
                    {updateStatus === "ready" ? t("settings.updates.relaunch") : t("settings.updates.checkNow")}
                  </button>
                </SettingRow>
                <SettingRow asLabel setting="settings.updates.autoCheck" title={t("settings.updates.autoCheck")} status={t("settings.updates.autoCheckDesc")}>
                  <ToggleSwitch checked={autoCheckUpdates} onChange={setAutoCheckUpdates} />
                </SettingRow>
              </div>
            )}
            {(section === "general" || section === "experience") && (
              <div className="pragent-settings-stack pragent-general max-w-[720px] space-y-[22px]">
                {section === "general" && <div>
                  <SettingRow setting="settings.language" title={t("settings.language")}>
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
                  <SettingRow asLabel setting="settings.systemNotifications" title={t("settings.systemNotifications")}>
                    <ToggleSwitch
                      checked={systemNotifications}
                      onChange={(checked) => {
                        setSystemNotifications(checked);
                        if (checked) void ensureNotificationPermission();
                      }}
                    />
                  </SettingRow>
                </div>}

                {section === "experience" && <SettingsGroup title={t("settings.experience.palette")} frameless>
                  <SettingRow setting="settings.theme" title={t("settings.theme")}>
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

                  <PalettePresetGrid />
                  <TypographyPreview />
                  <SettingRow setting="settings.fontSize" title={t("settings.fontSize")}>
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

                  <SettingRow setting="settings.motion" title={t("settings.motion")}>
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
                </SettingsGroup>}

                {section === "experience" && <SettingsGroup
                  title={t("settings.experience.title")} setting="settings.experience.title"
                  icon={<SlidersHorizontal className="size-4" />}
                  collapsible
                  frameless
                  defaultOpen={false}
                  forceOpen={typographyRows.some(key => key === target)}
                >
                  <div className="pragent-settings-panel">
                    <TypographySettings />
                    <SettingRow setting="settings.customSansFont" title={t("settings.customSansFont")}>
                      <input
                        type="text"
                        aria-label={t("settings.customSansFont")}
                        value={fontFamilySans}
                        onChange={(e) => setFontFamilySans(e.target.value)}
                        placeholder={t("settings.customSansFontPlaceholder")}
                        className="pragent-input w-[260px] px-2.5 text-tx-primary placeholder:text-tx-secondary"
                      />
                    </SettingRow>
                    <SettingRow setting="settings.customMonoFont" title={t("settings.customMonoFont")}>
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
                </SettingsGroup>}

                {section === "experience" && <SettingsGroup
                  title={t("settings.section.behavior")}
                >
                  <ChatWidthSetting />
                  <SettingRow
                    asLabel
                    setting="settings.hideThinking" title={t("settings.hideThinking")}
                  >
                    <ToggleSwitch
                      disabled={saving}
                      checked={Boolean(globalSettings.hideThinkingBlock)}
                      onChange={(checked) => updateGlobal({ hideThinkingBlock: checked })}
                    />
                  </SettingRow>

                  <SettingRow
                    asLabel
                    setting="settings.groupToolCalls" title={t("settings.groupToolCalls")}
                  >
                    <ToggleSwitch
                      checked={groupToolCalls}
                      onChange={(checked) => setGroupToolCalls(checked)}
                    />
                  </SettingRow>
                </SettingsGroup>}

              </div>
            )}

            {(section === "agent" || section === "computerUse") && (
              <div className="pragent-settings-stack max-w-[720px] space-y-[22px]">
                {section === "agent" && <>
                <SettingsGroup
                  title={t("settings.group.agentRuntime")}
                >
                  <div>
                    <SettingRow setting="settings.bashAutoBackground" title={t("settings.bashAutoBackground")}>
                      <Select
                        ariaLabel={t("settings.bashAutoBackground")}
                        disabled={saving}
                        value={String(globalSettings.bashAutoBackgroundSecs ?? 120)}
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
                      <div className="pragent-setting-row" data-setting="settings.shellPath">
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

                      <Collapse open={customShellMode}>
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
                      </Collapse>
                    </div>

                    {isDesktopComputerUseSupported() && (
                      <SettingRow
                        asLabel
                        setting="settings.computerUseEnabled"
                        title={t("settings.computerUseEnabled")}
                        status={t("settings.computerUseQuickHint")}
                      >
                        <ToggleSwitch
                          checked={computerUseEnabled}
                          disabled={saving}
                          onChange={(checked) => void updateGlobal({ computerUse: { enabled: checked } })}
                        />
                      </SettingRow>
                    )}
                  </div>
                </SettingsGroup>

                <WebSearchSettings forceOpen={connectionRows.some(key => key === target)} saving={saving} updateGlobal={updateGlobal} onDirtyChange={setWebSearchDirty} />
                <SmartContextSettings forceOpen={target === "settings.smartContextClear" || target === "settings.smartContextCache"} saving={saving} updateGlobal={updateGlobal} />
                </>}

                {section === "computerUse" && !isDesktopComputerUseSupported() && <p>{t("settings.computerUseUnsupported")}</p>}
                {section === "computerUse" && isDesktopComputerUseSupported() && (
                  <>
                  <SettingsGroup title={t("settings.computerUseTasks")}>
                    <SettingRow asLabel setting="settings.computerUseEnabled" title={t("settings.computerUseEnabled")} status={t("settings.computerUseEnabledHint")}>
                      <ToggleSwitch
                        checked={computerUseEnabled}
                        disabled={saving}
                        onChange={(checked) => void updateGlobal({ computerUse: { enabled: checked } })}
                      />
                    </SettingRow>
                    <SettingRow
                      setting="settings.computerUseMode" title={t("settings.computerUseMode")}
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

                    <SettingRow
                      setting="settings.computerUseModel" title={t("settings.computerUseModel")}
                      status={t(selectedComputerUseOption && !selectedComputerUseOption.supportsImage
                        ? "settings.computerUseModelTextOnlyHint" : "settings.computerUseModelDesc")}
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
                  </SettingsGroup>
                  <SettingsGroup title={t("settings.computerUsePrivacy")}>
                    <SettingRow
                      setting="settings.computerUseRecipient" title={t("settings.computerUseRecipient")}
                      status={
                        <>
                          <div>{t(computerUseScreenshots === "never" ? "settings.computerUseRecipientNoImages" : "settings.computerUseRecipientDesc")}</div>
                          {computerUseScreenshots !== "never" && <div>{t("settings.computerUseRecipientCost")}</div>}
                          {!computerUseRecipient?.available && (
                            <div className="text-warning">{t("settings.computerUseRecipientUnavailable")}</div>
                          )}
                          {computerUseRecipient && (
                            <div className="mt-1 break-words">
                              {computerUseRecipient.available && <div className="text-tx-primary">
                                {computerUseRecipient.providerName || computerUseRecipient.provider} · {computerUseRecipient.modelName || computerUseRecipient.modelId}
                              </div>}
                              <details className="mt-1 space-y-1">
                                <summary className="cursor-pointer text-accent-ink">{t("settings.computerUseDetails")}</summary>
                                {computerUseMode === "auto" && <div>{t("settings.computerUseAutoDetails")}</div>}
                                <div>{t("settings.computerUseModelDetails")}</div>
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
                                <div>{t("settings.computerUseRecipientStop")}</div>
                              </details>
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

                    <SettingRow
                      setting="settings.computerUseScreenshots" title={t("settings.computerUseScreenshots")}
                      status={t(computerUseScreenshots === "never" ? "settings.computerUseScreenshotsOff" : "settings.computerUseScreenshotsHint")}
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

                    <SettingRow
                      setting="settings.computerUseObservation" title={t("settings.computerUseObservation")}
                      status={t(computerUseMode === "standard" || computerUseScreenshots === "never" || computerUseObservation === "never"
                        ? "settings.computerUseObservationOff" : "settings.computerUseObservationHint")}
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
                  </SettingsGroup>
                  <SettingsGroup title={t("settings.computerUseControls")}>
                    <SettingRow
                      setting="settings.computerUseInputMode" title={t("settings.computerUseInputMode")}
                      status={t(computerUseInputMode === "auto" ? "settings.computerUseInputModeHint"
                        : computerUseInputMode === "foreground" ? "settings.computerUseForegroundHint" : "settings.computerUseBackgroundHint")}
                    >
                      <Select
                        ariaLabel={t("settings.computerUseInputMode")}
                        value={computerUseInputMode}
                        onChange={(value) =>
                          void updateGlobal({
                            computerUse: {
                              inputMode:
                                value === "foreground" || value === "background" ? value : "auto",
                            },
                          })
                        }
                        optionClassName="pragent-settings-option"
                        className="pragent-input w-[256px] px-3 text-[13px] text-tx-primary disabled:opacity-60"
                      >
                        <option value="auto">{t("settings.computerUseInputModeAuto")}</option>
                        <option value="foreground">{t("settings.computerUseInputModeForeground")}</option>
                        <option value="background">{t("settings.computerUseInputModeBackground")}</option>
                      </Select>
                    </SettingRow>

                    <SettingRow
                      setting="settings.computerUseApprovalPolicy" title={t("settings.computerUseApprovalPolicy")}
                      status={t("settings.computerUseApprovalPolicyHint")}
                    >
                      <Select
                        ariaLabel={t("settings.computerUseApprovalPolicy")}
                        value={computerUseApprovalPolicy}
                        onChange={(value) =>
                          void updateGlobal({
                            computerUse: {
                              approvalPolicy:
                                value === "alwaysAsk" || value === "allowAll" ? value : "askOnce",
                            },
                          })
                        }
                        optionClassName="pragent-settings-option"
                        className="pragent-input w-[256px] px-3 text-[13px] text-tx-primary disabled:opacity-60"
                      >
                        <option value="askOnce">{t("settings.computerUseApprovalAskOnce")}</option>
                        <option value="alwaysAsk">{t("settings.computerUseApprovalAlwaysAsk")}</option>
                        <option value="allowAll">{t("settings.computerUseApprovalAllowAll")}</option>
                      </Select>
                    </SettingRow>

                    <SettingRow
                      setting="settings.computerUseAllowApps" title={t("settings.computerUseAllowApps")}
                      status={t("settings.computerUseAllowAppsHint")}
                    >
                      <input
                        type="text"
                        aria-label={t("settings.computerUseAllowApps")}
                        disabled={saving}
                        value={computerUseAllowAppsDraft}
                        onChange={(e) => setComputerUseAllowAppsDraft(e.target.value)}
                        onBlur={saveComputerUseAllowApps}
                        onKeyDown={(e) => {
                          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                          if (e.key === "Enter") {
                            e.currentTarget.blur();
                          }
                        }}
                        placeholder={t("settings.computerUseAllowAppsPlaceholder")}
                        className="pragent-input w-[256px] px-3 text-[13px] text-tx-primary placeholder:text-tx-secondary disabled:opacity-60"
                      />
                    </SettingRow>

                    <SettingRow
                      setting="settings.computerUseEmergencyHotkey" title={t("settings.computerUseEmergencyHotkey")}
                      status={t("settings.computerUseEmergencyHotkeyHint")}
                    >
                      <input
                        type="text"
                        aria-label={t("settings.computerUseEmergencyHotkey")}
                        disabled={saving}
                        value={computerUseEmergencyHotkeyDraft}
                        onChange={(e) => setComputerUseEmergencyHotkeyDraft(e.target.value)}
                        onBlur={saveComputerUseEmergencyHotkey}
                        onKeyDown={(e) => {
                          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                          if (e.key === "Enter") {
                            e.currentTarget.blur();
                          }
                        }}
                        placeholder="ctrl+alt+esc"
                        className="pragent-input w-[256px] px-3 font-mono text-[13px] text-tx-primary placeholder:text-tx-secondary disabled:opacity-60"
                      />
                    </SettingRow>
                  </SettingsGroup>
                  </>
                )}

                {section === "agent" && <>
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
                  icon={<Users className="size-4" />}
                  frameless
                >


                  <SettingRow asLabel setting="settings.subagentEnabled" title={t("settings.subagentEnabled")}>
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
                    setting="settings.subagentTeamEnabled" title={t("settings.subagentTeamEnabled")}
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

                  <SettingsGroup title={t("settings.subagentAdvanced")} setting="settings.subagentAdvanced" collapsible defaultOpen={false}
                    forceOpen={Boolean(target?.startsWith("settings.subagent") && !target.endsWith("Enabled"))}>
                  <SettingRow
                    setting="settings.subagentDefaultModel" title={t("settings.subagentDefaultModel")}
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
                    setting="settings.subagentDefaultThinking" title={t("settings.subagentDefaultThinking")}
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

                  <SettingRow setting="settings.subagentMaxActive" title={t("settings.subagentMaxActive")}>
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
                </SettingsGroup>

                <SettingsGroup
                  title={t("settings.group.agentAdvancedRuntime")} setting="settings.group.agentAdvancedRuntime"
                  icon={<Cpu className="size-4" />}
                  collapsible
                  defaultOpen={false}
                  forceOpen={target === "settings.group.agentAdvancedRuntime" || Boolean(target?.startsWith("settings.compaction"))}
                >
                  <SettingRow setting="settings.compactionThreshold" title={t("settings.compactionThreshold")}>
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
                    setting="settings.compactionModel" title={t("settings.compactionModel")}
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
                </SettingsGroup>
                </>}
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

                {hotkeyGroups.map(group => (
                  <SettingsGroup key={group.title} title={t(group.title)} frameless>
                    <div className="pragent-settings-keys divide-y divide-bd-divider">
                      {group.actions.map((action) => {
                        const displayCombo = displayHotkey(hotkeyValue(hotkeys, action));
                        const comboLabel = displayCombo || t("hotkeys.notSet");
                        const listening = capturingAction === action;
                        return (
                          <div
                            key={action}
                            data-setting={`hotkeys.action.${action}`}
                            className="flex min-h-[46px] flex-wrap items-center justify-between gap-x-[12px] gap-y-[4px] py-[7px]"
                          >
                            <span className="text-[13px] font-medium text-tx-primary">
                              {t(`hotkeys.action.${action}` as const)}
                            </span>
                            <button
                              type="button"
                              aria-pressed={listening}
                              aria-label={`${t(`hotkeys.action.${action}` as const)}: ${listening ? t("hotkeys.pressKeys") : comboLabel}`}
                              onClick={() => setCapturingAction(listening ? null : action)}
                              onBlur={() => setCapturingAction(null)}
                            className="inline-flex min-h-[30px] cursor-pointer items-center rounded-md transition-transform active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ml-auto"
                            >
                              <span className="relative inline-grid place-items-center">
                                <span
                                  className={`col-start-1 row-start-1 inline-flex min-h-[24px] items-center rounded-md bg-accent-subtle px-2 text-[12px] font-medium text-accent-ink ring-1 ring-accent/50 transition-[opacity,transform] duration-[var(--ui-dur-snap)] ease-[var(--ui-ease-out)] ${
                                    listening ? "scale-100 opacity-100 motion-safe:animate-pulse" : "pointer-events-none scale-95 opacity-0"
                                  }`}
                                >
                                  {t("hotkeys.pressKeys")}
                                </span>
                                <Kbd
                                  className={`col-start-1 row-start-1 px-2 py-[2px] text-[11px] text-tx-secondary transition-[opacity,transform,border-color,color] duration-[var(--ui-dur-snap)] ease-[var(--ui-ease-out)] hover:border-bd-strong hover:text-tx-primary ${
                                    listening ? "pointer-events-none scale-95 opacity-0" : "scale-100 opacity-100"
                                  }`}
                                >
                                  {comboLabel}
                                </Kbd>
                              </span>
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </SettingsGroup>
                ))}
              </div>
            )}

            {section === "models" && (
              <div className="w-full max-w-[720px]">
                <ModelsSettings searchTarget={target} />
              </div>
            )}
            {section === "extensions" && (
              <div className="max-w-[720px]">
                <ExtensionsSettings initialTab={target === "extension.mcp" ? "mcp" : target === "extension.skills" ? "skills" : undefined} />
              </div>
            )}
            {section === "plugins" && (
              <div className="max-w-[720px]">
                <PluginsSettings searchTarget={target} />
              </div>
            )}
            {section === "archived" && (
              <div className="max-w-[720px]">
                <ArchivedSessionsSettings />
              </div>
            )}
            </m.div>
          </AnimatePresence>
        </div>
      </m.div>
    </m.div>
  );
};
