import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Archive,
  BarChart3,
  CheckCircle2,
  Code2,
  Download,
  ExternalLink,
  FileText,
  GitBranch,
  Key,
  Keyboard,
  Loader2,
  Megaphone,
  Minus,
  Monitor,
  Moon,
  Plug,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Settings as SettingsIcon,
  Sparkles,
  Sun,
  X,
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
import { openUrl } from "@tauri-apps/plugin-opener";
import { useI18n } from "@/lib/i18n";
import { appConfirm } from "@/components/ui/AppDialog";
import { useFocusTrap } from "@/lib/useFocusTrap";
import { ToggleSwitch } from "@/components/ui/FormControls";
import { ReleaseNotes } from "@/components/ui/ReleaseNotes";
import { BrandLogo } from "@/components/ui/BrandLogo";
import { api } from "@/lib/tauri";
import { ensureNotificationPermission } from "@/lib/notifications";
import { ModelsSettings } from "./ModelsSettings";
import { McpSettings } from "./McpSettings";
import { InstructionsSettings } from "./InstructionsSettings";
import { SkillsSettings } from "./SkillsSettings";
import { UsageSettings } from "./UsageSettings";
import { ArchivedSessionsSettings } from "./ArchivedSessionsSettings";
import { TimelineSettings } from "./TimelineSettings";
import { ProgressRulesSettings } from "./ProgressRulesSettings";
import { ProjectTrustSettings } from "./ProjectTrustSettings";
import { ProjectMcpSettings } from "./ProjectMcpSettings";
import { WebSearchSettings } from "./WebSearchSettings";
import { ScheduleSettings } from "./ScheduleSettings";
import { ExperienceSettingsSection } from "./ExperienceSettingsSection";
import { SettingsGroup } from "./SettingsGroup";
import type { PiSettings, ShellOption, ThinkingLevel } from "@/types/ipc";

interface NavItem {
  id: SettingsSection;
  labelKey:
    | "settings.nav.general"
    | "settings.nav.agent"
    | "settings.nav.timeline"
    | "settings.nav.progressRules"
    | "settings.nav.models"
    | "settings.nav.usage"
    | "settings.nav.instructions"
    | "settings.nav.skills"
    | "settings.nav.hotkeys"
    | "settings.nav.mcp"
    | "settings.nav.archived";
  keywords: string;
  icon: React.ComponentType<{ className?: string; strokeWidth?: number }>;
}

const SETTINGS_NAV_GROUPS: ReadonlyArray<{
  groupKey: "settings.group.settings" | "settings.group.system" | "settings.group.data";
  items: ReadonlyArray<NavItem>;
}> = [
  {
    groupKey: "settings.group.settings",
    items: [
      {
        id: "general",
        labelKey: "settings.nav.general",
        keywords: "general language theme appearance font motion thinking update github release version context menu right click 通用 语言 主题 外观 字体 动效 思考 更新 版本 检查更新 自动更新 自动下载 基础设置 外观预设与交互 对话与行为 关于与更新 右键 菜单",
        icon: SettingsIcon,
      },
      {
        id: "agent",
        labelKey: "settings.nav.agent",
        keywords: "agent compaction tools permission subagent shell project trust sandbox web search web_search web_fetch schedule observe enforce mandate auto background 压缩 工具 权限 子代理 项目信任 沙箱 联网 搜索 定时 观察 授权 自动后台",
        icon: Code2,
      },
      {
        id: "timeline",
        labelKey: "settings.nav.timeline",
        keywords: "timeline tasks tree progress report schedule 时间线 任务树 进度条 报告",
        icon: GitBranch,
      },
      {
        id: "progressRules",
        labelKey: "settings.nav.progressRules",
        keywords: "progress rules narration nudge gate silent steps discipline 过程纪律 提醒 硬闸 沉默 通报",
        icon: Megaphone,
      },
      {
        id: "models",
        labelKey: "settings.nav.models",
        keywords: "models api key provider oauth 模型 密钥 提供商",
        icon: Key,
      },
      {
        id: "usage",
        labelKey: "settings.nav.usage",
        keywords: "usage statistics tokens heatmap models breakdown 用量 统计 热力图 模型 分布 token",
        icon: BarChart3,
      },
    ],
  },
  {
    groupKey: "settings.group.system",
    items: [
      {
        id: "instructions",
        labelKey: "settings.nav.instructions",
        keywords: "instructions custom agents.md override codex claude.md guidance rules prompt 自定义指令 全局指令 覆盖",
        icon: FileText,
      },
      {
        id: "skills",
        labelKey: "settings.nav.skills",
        keywords: "skills skill import claude codex cursor antigravity agent prompt 技能 导入 启用 禁用 添加 删除",
        icon: Sparkles,
      },
      {
        id: "mcp",
        labelKey: "settings.nav.mcp",
        keywords: "mcp servers connectors 工具 服务",
        icon: Plug,
      },
      {
        id: "hotkeys",
        labelKey: "settings.nav.hotkeys",
        keywords: "hotkeys shortcuts keybindings 快捷键",
        icon: Keyboard,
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
        icon: Archive,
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
  description?: React.ReactNode;
  children: React.ReactNode;
  asLabel?: boolean;
}> = ({ title, description, children, asLabel = false }) => {
  const inner = (
    <>
      <div className="min-w-0 flex-1 pr-4">
        <div className="text-[13px] font-medium text-tx-primary">{title}</div>
        {description && (
          <div className="mt-0.5 text-[12px] leading-snug text-tx-muted">{description}</div>
        )}
      </div>
      <div className="shrink-0">{children}</div>
    </>
  );
  if (asLabel) {
    return (
      <label className="flex items-center justify-between gap-4 border-b border-bd-subtle py-3.5 last:border-b-0 cursor-pointer">
        {inner}
      </label>
    );
  }
  return (
    <div className="flex items-center justify-between gap-4 border-b border-bd-subtle py-3.5 last:border-b-0">
      {inner}
    </div>
  );
};

export const SettingsModal: React.FC = () => {
  const open = useAppStore((s) => s.settingsOpen);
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

  const updateStatus = useUpdateStore((s) => s.status);
  const currentVersion = useUpdateStore((s) => s.currentVersion);
  const releaseUrl = useUpdateStore((s) => s.releaseUrl);
  const availableUpdate = useUpdateStore((s) => s.availableUpdate);
  const updateProgressPct = useUpdateStore((s) => s.progressPct);
  const updateError = useUpdateStore((s) => s.error);
  const downloadedVersion = useUpdateStore((s) => s.downloadedVersion);
  const downloadingVersion = useUpdateStore((s) => s.downloadingVersion);
  const checkForUpdates = useUpdateStore((s) => s.checkForUpdates);
  const downloadUpdate = useUpdateStore((s) => s.downloadUpdate);
  const confirmUpdate = useUpdateStore((s) => s.confirmUpdate);

  const bundle = useConfigStore((s) => s.bundle);
  const saveSettings = useConfigStore((s) => s.saveSettings);
  const cwd = useWorkspaceStore((s) => s.cwd);
  const { locale, setLocale, t } = useI18n();

  const [navSearch, setNavSearch] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [capturingAction, setCapturingAction] = useState<HotkeyAction | null>(null);
  const setSettingsCloseGuard = useAppStore((s) => s.setSettingsCloseGuard);
  const dialogRef = useFocusTrap<HTMLDivElement>(open);
  const writeQueueRef = useRef<Promise<void>>(Promise.resolve());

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
    if (!capturingAction) return;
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
  }, [capturingAction, setHotkey]);

  const globalSettings = bundle?.globalSettings || {};
  const [reserveTokensDraft, setReserveTokensDraft] = useState(
    String(globalSettings.compaction?.reserveTokens ?? 16384)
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
  const [scheduleDirty, setScheduleDirty] = useState(false);

  const shellPresetIds = useMemo(
    () => new Set(availableShells.map((s) => s.id.toLowerCase())),
    [availableShells]
  );

  useEffect(() => {
    setReserveTokensDraft(String(globalSettings.compaction?.reserveTokens ?? 16384));
  }, [open, globalSettings.compaction?.reserveTokens]);

  useEffect(() => {
    setKeepRecentDraft(String(globalSettings.compaction?.keepRecentTokens ?? 20000));
  }, [open, globalSettings.compaction?.keepRecentTokens]);

  useEffect(() => {
    setMaxGoalRoundsDraft(String(globalSettings.defaultMaxGoalRounds ?? 256));
  }, [open, globalSettings.defaultMaxGoalRounds]);

  useEffect(() => {
    setSubagentMaxDepthDraft(String(globalSettings.subagent?.maxDepth ?? 1));
  }, [open, globalSettings.subagent?.maxDepth]);

  useEffect(() => {
    setSubagentMaxActiveDraft(String(globalSettings.subagent?.maxActiveSubagents ?? 8));
  }, [open, globalSettings.subagent?.maxActiveSubagents]);

  useEffect(() => {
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
    if (!open) {
      setCapturingAction(null);
      setSaveError(null);
      setNavSearch("");
      customShellSelectedRef.current = false;
      setCustomShellMode(false);
      setWebSearchDirty(false);
      setScheduleDirty(false);
    }
  }, [open]);

  useEffect(() => {
    if (!open || section !== "agent") return;
    const agentDraftsDirty =
      reserveTokensDraft.trim() !== String(globalSettings.compaction?.reserveTokens ?? 16384) ||
      keepRecentDraft.trim() !== String(globalSettings.compaction?.keepRecentTokens ?? 20000) ||
      maxGoalRoundsDraft.trim() !== String(globalSettings.defaultMaxGoalRounds ?? 256) ||
      subagentMaxDepthDraft.trim() !== String(globalSettings.subagent?.maxDepth ?? 1) ||
      subagentMaxActiveDraft.trim() !== String(globalSettings.subagent?.maxActiveSubagents ?? 8) ||
      shellPathDraft.trim() !== (globalSettings.shellPath || "").trim();
    setSettingsDirty(agentDraftsDirty || webSearchDirty || scheduleDirty);
    return () => setSettingsDirty(false);
  }, [
    open,
    section,
    reserveTokensDraft,
    keepRecentDraft,
    maxGoalRoundsDraft,
    subagentMaxDepthDraft,
    subagentMaxActiveDraft,
    shellPathDraft,
    globalSettings.compaction?.reserveTokens,
    globalSettings.compaction?.keepRecentTokens,
    globalSettings.defaultMaxGoalRounds,
    globalSettings.subagent?.maxDepth,
    globalSettings.subagent?.maxActiveSubagents,
    globalSettings.shellPath,
    webSearchDirty,
    scheduleDirty,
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
          item.keywords.toLowerCase().includes(q)
      ),
    })).filter((group) => group.items.length > 0);
  }, [navSearch, t]);

  if (!open) return null;

  const updateGlobal = (
    patch: Partial<PiSettings> | ((latest: typeof globalSettings) => Partial<PiSettings>)
  ) => {
    const run = writeQueueRef.current.then(async () => {
      setSaving(true);
      setSaveError(null);
      try {
        const latest = useConfigStore.getState().bundle?.globalSettings || {};
        const resolved = typeof patch === "function" ? patch(latest) : patch;
        await saveSettings({ ...latest, ...resolved }, "global", cwd || undefined);
      } catch (err) {
        setSaveError(String(err));
      } finally {
        setSaving(false);
      }
    });
    writeQueueRef.current = run.catch(() => {});
    return run;
  };

  const segmentedWrap =
    "inline-flex items-center rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-surface p-0.5";

  return (
    <div
      className="pragent-animate-backdrop fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-[2px] p-4"
      onMouseDown={(e) => {
        overlayPressRef.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        const startedOnBackdrop = overlayPressRef.current;
        overlayPressRef.current = false;
        if (e.target === e.currentTarget && startedOnBackdrop) {
          closeSettings();
        }
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={t("settings.title")}
        onClick={(e) => e.stopPropagation()}
        className="pragent-animate-modal flex h-[86vh] w-full max-w-[1040px] flex-col sm:flex-row overflow-hidden rounded-[var(--ui-radius-dialog)] border border-bd-strong bg-canvas dsw-shadow-popover"
      >
        {/* Left Navigation Sidebar */}
        <aside className="flex max-h-44 sm:max-h-none w-full sm:w-[236px] shrink-0 flex-col border-b sm:border-b-0 sm:border-r border-bd-subtle bg-sidebar p-3.5 select-none">
          <div className="mb-4 flex h-9 items-center gap-2 rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-composer px-2.5">
            <Search className="h-3.5 w-3.5 shrink-0 text-tx-muted" strokeWidth={1.5} />
            <input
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
              className="w-full bg-transparent text-[12.5px] text-tx-primary placeholder:text-tx-muted focus:outline-none"
            />
            {navSearch && (
              <button
                type="button"
                onClick={() => setNavSearch("")}
                aria-label={t("settings.clearSearch")}
                className="text-tx-muted hover:text-tx-primary"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>

          <nav className="flex-1 space-y-5 overflow-y-auto">
            {filteredNavGroups.map((group) => (
              <div key={group.groupKey}>
                <div className="mb-1 px-2.5 text-[11.5px] font-medium text-tx-muted">
                  {t(group.groupKey)}
                </div>
                <div className="space-y-0.5">
                  {group.items.map(({ id, labelKey, icon: Icon }) => {
                    const active = section === id;
                    return (
                      <button
                        key={id}
                        type="button"
                        onClick={() => openSettings(id)}
                        className={`flex h-[32px] w-full items-center gap-2.5 rounded-[var(--ui-radius-pill)] px-2.5 text-left text-[13px] transition-colors cursor-pointer ${
                          active
                            ? "bg-active text-tx-primary font-medium"
                            : "text-tx-secondary hover:bg-hover hover:text-tx-primary"
                        }`}
                      >
                        <Icon className="h-4 w-4 shrink-0 text-tx-tertiary" strokeWidth={1.5} />
                        <span className="truncate">{t(labelKey)}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </nav>

          {bundle && (
            <div
              className="mt-2 truncate border-t border-bd-subtle px-2 pt-2.5 font-mono text-[10.5px] text-tx-muted"
              title={bundle.agentDir}
            >
              {bundle.agentDir}
            </div>
          )}
        </aside>

        {/* Right Content Area */}
        <div className="relative flex flex-1 min-w-0 flex-col bg-canvas">
          <button
            type="button"
            aria-label={t("chat.dismiss")}
            onClick={closeSettings}
            className="absolute right-4 top-3.5 z-10 flex h-7 w-7 items-center justify-center rounded-[var(--ui-radius-pill)] text-tx-muted hover:bg-hover hover:text-tx-primary transition-colors cursor-pointer"
          >
            <X className="h-4 w-4" strokeWidth={1.5} />
          </button>

          <div className="flex-1 min-h-0 overflow-y-auto px-9 py-7 text-[13px]">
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

            {section === "general" && (
              <div className="max-w-[720px] space-y-4">
                <SettingsGroup
                  title={t("settings.group.basics")}
                  description={t("settings.group.basicsDesc")}
                  forceOpen={Boolean(navSearch.trim())}
                >
                  <SettingRow title={t("settings.language")}>
                    <div className={segmentedWrap}>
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
                          className={`rounded-[5px] px-2.5 py-1 text-[12px] transition-colors cursor-pointer ${
                            locale === item.id
                              ? "bg-active text-tx-primary font-medium"
                              : "text-tx-secondary hover:text-tx-primary"
                          }`}
                        >
                          {item.label}
                        </button>
                      ))}
                    </div>
                  </SettingRow>

                  <SettingRow title={t("settings.theme")}>
                    <div className={segmentedWrap}>
                      {(
                        [
                          { id: "system", label: t("settings.theme.system"), Icon: Monitor },
                          { id: "light", label: t("settings.theme.light"), Icon: Sun },
                          { id: "dark", label: t("settings.theme.dark"), Icon: Moon },
                        ] as const
                      ).map(({ id, label, Icon }) => (
                        <button
                          key={id}
                          type="button"
                          onClick={() => setTheme(id)}
                          title={label}
                          aria-label={label}
                          aria-pressed={theme === id}
                          className={`flex h-6 w-7 items-center justify-center rounded-[5px] transition-colors cursor-pointer ${
                            theme === id
                              ? "bg-active text-tx-primary"
                              : "text-tx-tertiary hover:text-tx-primary"
                          }`}
                        >
                          <Icon className="h-3.5 w-3.5" strokeWidth={1.5} />
                        </button>
                      ))}
                    </div>
                  </SettingRow>

                  <SettingRow
                    title={
                      <span className="inline-flex items-center gap-2">
                        <span>{t("settings.fontSize")}</span>
                        <span className="font-mono text-[11px] font-normal text-tx-muted tabular-nums">
                          {fontSize}px
                        </span>
                      </span>
                    }
                  >
                    <div className="inline-flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setFontSize(fontSize - 1)}
                        disabled={fontSize <= 12}
                        title={t("settings.fontSizeDecrease")}
                        aria-label={t("settings.fontSizeDecrease")}
                        className="flex h-6 w-6 items-center justify-center rounded-[5px] border border-bd-subtle bg-composer text-tx-secondary transition-colors cursor-pointer hover:bg-active hover:text-tx-primary disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-composer disabled:hover:text-tx-secondary"
                      >
                        <Minus className="h-3.5 w-3.5" strokeWidth={1.75} />
                      </button>
                      <input
                        type="range"
                        min={12}
                        max={17}
                        step={1}
                        value={fontSize}
                        aria-label={t("settings.fontSize")}
                        onChange={(e) => setFontSize(Number(e.target.value))}
                        className="w-36 accent-[var(--ui-accent)] cursor-pointer"
                      />
                      <button
                        type="button"
                        onClick={() => setFontSize(fontSize + 1)}
                        disabled={fontSize >= 17}
                        title={t("settings.fontSizeIncrease")}
                        aria-label={t("settings.fontSizeIncrease")}
                        className="flex h-6 w-6 items-center justify-center rounded-[5px] border border-bd-subtle bg-composer text-tx-secondary transition-colors cursor-pointer hover:bg-active hover:text-tx-primary disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-composer disabled:hover:text-tx-secondary"
                      >
                        <Plus className="h-3.5 w-3.5" strokeWidth={1.75} />
                      </button>
                    </div>
                  </SettingRow>

                  <SettingRow
                    title={t("settings.motion")}
                    description={t("settings.motionDesc")}
                  >
                    <div className={segmentedWrap}>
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
                          className={`rounded-[5px] px-2.5 py-1 text-[12px] transition-colors cursor-pointer ${
                            motionMode === opt.id
                              ? "bg-active text-tx-primary font-medium"
                              : "text-tx-secondary hover:text-tx-primary"
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </SettingRow>
                </SettingsGroup>

                <SettingsGroup
                  title={t("settings.experience.title")}
                  description={t("settings.group.experienceDesc")}
                  collapsible
                  defaultOpen={false}
                  forceOpen={Boolean(navSearch.trim())}
                >
                  <ExperienceSettingsSection />

                  <SettingRow
                    asLabel
                    title={t("settings.preferLocalAnthropicFonts")}
                    description={t("settings.preferLocalAnthropicFontsDesc")}
                  >
                    <ToggleSwitch
                      checked={preferLocalAnthropicFonts}
                      onChange={setPreferLocalAnthropicFonts}
                    />
                  </SettingRow>

                  <SettingRow
                    title={t("settings.customSansFont")}
                    description={t("settings.customSansFontPlaceholder")}
                  >
                    <input
                      type="text"
                      aria-label={t("settings.customSansFont")}
                      value={fontFamilySans}
                      onChange={(e) => setFontFamilySans(e.target.value)}
                      placeholder={t("settings.customSansFontPlaceholder")}
                      className="w-56 rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-composer px-2.5 py-1.5 text-[12px] text-tx-primary placeholder:text-tx-muted outline-none focus:border-accent"
                    />
                  </SettingRow>

                  <SettingRow
                    title={t("settings.customMonoFont")}
                    description={t("settings.customMonoFontPlaceholder")}
                  >
                    <input
                      type="text"
                      aria-label={t("settings.customMonoFont")}
                      value={fontFamilyMono}
                      onChange={(e) => setFontFamilyMono(e.target.value)}
                      placeholder={t("settings.customMonoFontPlaceholder")}
                      className="w-56 rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-composer px-2.5 py-1.5 font-mono text-[12px] text-tx-primary placeholder:text-tx-muted outline-none focus:border-accent"
                    />
                  </SettingRow>
                </SettingsGroup>

                <SettingsGroup
                  title={t("settings.section.behavior")}
                  description={t("settings.group.behaviorDesc")}
                  forceOpen={Boolean(navSearch.trim())}
                >
                  <SettingRow
                    asLabel
                    title={t("settings.hideThinking")}
                    description={t("settings.hideThinkingDesc")}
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
                    description={t("settings.groupToolCallsDesc")}
                  >
                    <ToggleSwitch
                      checked={groupToolCalls}
                      onChange={(checked) => setGroupToolCalls(checked)}
                    />
                  </SettingRow>

                  <SettingRow
                    asLabel
                    title={t("settings.enableContextMenu")}
                    description={t("settings.enableContextMenuDesc")}
                  >
                    <ToggleSwitch
                      checked={enableContextMenu}
                      onChange={(checked) => setEnableContextMenu(checked)}
                    />
                  </SettingRow>

                  <SettingRow
                    asLabel
                    title={t("settings.systemNotifications")}
                    description={t("settings.systemNotificationsDesc")}
                  >
                    <ToggleSwitch
                      checked={systemNotifications}
                      onChange={(checked) => {
                        setSystemNotifications(checked);
                        if (checked) void ensureNotificationPermission();
                      }}
                    />
                  </SettingRow>
                </SettingsGroup>

                <SettingsGroup
                  title={
                    <span className="inline-flex items-center gap-2">
                      <BrandLogo variant="badge" size={20} className="rounded-[5px]" />
                      <span>{t("settings.section.updates")}</span>
                    </span>
                  }
                  description={`${t("settings.group.updatesDesc")} · v${currentVersion}`}
                  forceOpen={Boolean(navSearch.trim())}
                  action={
                    <button
                      type="button"
                      onClick={() => openUrl(releaseUrl).catch(() => {})}
                      className="inline-flex items-center gap-1 text-[11.5px] text-tx-muted hover:text-tx-primary transition-colors cursor-pointer"
                    >
                      <span>{t("settings.updates.githubReleases")}</span>
                      <ExternalLink className="h-3 w-3" />
                    </button>
                  }
                  collapsible
                  defaultOpen={false}
                >
                  <SettingRow
                    asLabel
                    title={t("settings.updates.autoCheck")}
                    description={t("settings.updates.autoCheckDesc")}
                  >
                    <ToggleSwitch
                      checked={autoCheckUpdates}
                      onChange={(checked) => setAutoCheckUpdates(checked)}
                    />
                  </SettingRow>

                  <SettingRow
                    title={t("settings.updates.currentVersion")}
                    description={
                      updateStatus === "up_to_date" ? (
                        <span className="inline-flex items-center gap-1 text-success">
                          <CheckCircle2 className="h-3.5 w-3.5" />
                          <span>{t("settings.updates.upToDate")}</span>
                        </span>
                      ) : updateStatus === "available" && availableUpdate ? (
                        <span className="text-accent font-medium">
                          {t("settings.updates.available", { version: availableUpdate.version })}
                        </span>
                      ) : updateStatus === "downloading" ? (
                        <span className="text-accent">
                          {t("settings.updates.downloading", { pct: updateProgressPct })}
                          {downloadingVersion ? ` · v${downloadingVersion}` : ""}
                        </span>
                      ) : updateStatus === "ready" ? (
                        updateError ? (
                          <span className="text-danger">{updateError}</span>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-success">
                            <CheckCircle2 className="h-3.5 w-3.5" />
                            <span>
                              {t("settings.updates.installed")}
                              {downloadedVersion ? ` · v${downloadedVersion}` : ""}
                            </span>
                          </span>
                        )
                      ) : updateStatus === "installing" ? (
                        <span className="text-accent">
                          {t("settings.updates.installing")}
                        </span>
                      ) : updateStatus === "error" && updateError ? (
                        <span className="text-danger">{updateError}</span>
                      ) : undefined
                    }
                  >
                    <div className="flex items-center gap-2">
                      {updateStatus === "ready" ? (
                        <button
                          type="button"
                          onClick={() => void confirmUpdate()}
                          className="inline-flex items-center gap-1.5 rounded-[var(--ui-radius-pill)] bg-accent px-3 py-1.5 text-[12px] font-medium text-accent-fg hover:opacity-90 transition-opacity cursor-pointer"
                        >
                          <RefreshCw className="h-3.5 w-3.5" />
                          <span>{t("settings.updates.relaunch")}</span>
                        </button>
                      ) : updateStatus === "available" && availableUpdate ? (
                        <button
                          type="button"
                          onClick={() => void downloadUpdate()}
                          className="inline-flex items-center gap-1.5 rounded-[var(--ui-radius-pill)] bg-accent px-3 py-1.5 text-[12px] font-medium text-accent-fg hover:opacity-90 transition-opacity cursor-pointer"
                        >
                          <Download className="h-3.5 w-3.5" />
                          <span>{t("settings.updates.install")}</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          disabled={
                            updateStatus === "checking" ||
                            updateStatus === "downloading" ||
                            updateStatus === "installing"
                          }
                          onClick={() => void checkForUpdates(false)}
                          className="inline-flex items-center gap-1.5 rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-composer px-3 py-1.5 text-[12px] text-tx-primary hover:bg-hover disabled:opacity-50 transition-colors cursor-pointer"
                        >
                          {updateStatus === "checking" ||
                          updateStatus === "downloading" ||
                          updateStatus === "installing" ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <RefreshCw className="h-3.5 w-3.5" />
                          )}
                          <span>
                            {updateStatus === "checking"
                              ? t("settings.updates.checking")
                              : updateStatus === "downloading"
                                ? t("settings.updates.downloading", { pct: updateProgressPct })
                                : updateStatus === "installing"
                                  ? t("settings.updates.installing")
                                  : t("settings.updates.checkNow")}
                          </span>
                        </button>
                      )}
                    </div>
                  </SettingRow>

                  {updateStatus === "downloading" && (
                    <div className="py-2">
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--ui-track)]">
                        <div
                          className="h-full rounded-full bg-accent transition-all duration-150"
                          style={{ width: `${updateProgressPct}%` }}
                        />
                      </div>
                    </div>
                  )}

                  {availableUpdate?.notes &&
                    (updateStatus === "available" ||
                      updateStatus === "downloading" ||
                      updateStatus === "ready" ||
                      updateStatus === "installing") && (
                      <div className="my-2 rounded-[var(--ui-radius-card)] border border-bd-subtle bg-composer/70 px-3 py-2.5 text-[11.5px] text-tx-secondary">
                        <div className="mb-1 font-medium text-tx-secondary">
                          {t("settings.updates.notesLabel")}
                        </div>
                        <ReleaseNotes
                          notes={availableUpdate.notes}
                          className="max-h-56 overflow-y-auto"
                        />
                      </div>
                    )}
                </SettingsGroup>
              </div>
            )}

            {section === "agent" && (
              <div className="max-w-[720px] space-y-7">
                <section>
                  <h3 className="mb-1 text-[14px] font-semibold text-tx-primary">
                    {t("settings.nav.agent")}
                  </h3>
                  <div>
                    <SettingRow
                      asLabel
                      title={t("settings.autoCompact")}
                      description={t("settings.autoCompactDesc")}
                    >
                      <ToggleSwitch
                        disabled={saving}
                        checked={globalSettings.compaction?.enabled ?? true}
                        onChange={(checked) =>
                          updateGlobal((latest) => ({
                            compaction: {
                              ...latest.compaction,
                              enabled: checked,
                            },
                          }))
                        }
                      />
                    </SettingRow>

                    <SettingRow title={t("settings.reserveTokens")}>
                      <input
                        type="number"
                        min={0}
                        aria-label={t("settings.reserveTokens")}
                        value={reserveTokensDraft}
                        onChange={(e) => setReserveTokensDraft(e.target.value)}
                        onBlur={() => {
                          const parsed = Number.parseInt(reserveTokensDraft.trim(), 10);
                          const val = Number.isFinite(parsed) && parsed >= 0 ? parsed : 16384;
                          setReserveTokensDraft(String(val));
                          if (val === (globalSettings.compaction?.reserveTokens ?? 16384)) return;
                          void updateGlobal((latest) => ({
                            compaction: {
                              ...latest.compaction,
                              reserveTokens: val,
                            },
                          }));
                        }}
                        className="w-32 rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-composer px-2.5 py-1.5 text-right font-mono text-[12px] text-tx-primary outline-none focus:border-accent"
                      />
                    </SettingRow>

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
                          void updateGlobal((latest) => ({
                            compaction: {
                              ...latest.compaction,
                              keepRecentTokens: val,
                            },
                          }));
                        }}
                        className="w-32 rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-composer px-2.5 py-1.5 text-right font-mono text-[12px] text-tx-primary outline-none focus:border-accent"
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
                        className="w-32 rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-composer px-2.5 py-1.5 text-right font-mono text-[12px] text-tx-primary outline-none focus:border-accent"
                      />
                    </SettingRow>

                    <div className="space-y-2 py-2.5">
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div className="text-[13px] font-medium text-tx-primary">
                          {t("settings.shellPath")}
                        </div>
                        <select
                          aria-label={t("settings.shellPath")}
                          value={
                            customShellMode
                              ? "__custom__"
                              : (globalSettings.shellPath || "").trim().toLowerCase() === "auto" ||
                                  !(globalSettings.shellPath || "").trim()
                                ? ""
                                : (globalSettings.shellPath || "").trim().toLowerCase()
                          }
                          onChange={(e) => {
                            const val = e.target.value;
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
                          className="w-64 rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-composer px-2.5 py-1.5 text-[12px] text-tx-primary outline-none focus:border-accent"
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
                        </select>
                      </div>

                      {customShellMode && (
                        <div className="flex items-center gap-2">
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
                </section>

                <ProjectTrustSettings key={cwd} cwd={cwd} />
                <WebSearchSettings saving={saving} updateGlobal={updateGlobal} onDirtyChange={setWebSearchDirty} />
                <ScheduleSettings key={`sched-${cwd ?? "none"}`} cwd={cwd} onDirtyChange={setScheduleDirty} />
                {/* Execution Permission Policy */}
                <section className="rounded-[var(--ui-radius-card)] border border-[var(--ui-border-card)] bg-[var(--ui-bg-card)] p-4 space-y-3">
                  <div>
                    <div className="font-medium text-tx-primary">
                      {t("settings.permissionPolicy")}
                    </div>
                    <div className="text-[11.5px] text-tx-muted">
                      {t("settings.permissionPolicyDesc")}
                    </div>
                  </div>
                  <div className="grid grid-cols-3 gap-1.5">
                    {(["full", "confirm", "readOnly"] as const).map((policy) => {
                      const active = (globalSettings.permissionMode ?? "full") === policy;
                      const label =
                        policy === "readOnly"
                          ? t("perm.readOnly")
                          : policy === "confirm"
                            ? t("perm.confirm")
                            : t("perm.full");
                      return (
                        <button
                          key={policy}
                          type="button"
                          aria-pressed={active}
                          disabled={saving}
                          onClick={() => updateGlobal({ permissionMode: policy })}
                          className={`rounded-[var(--ui-radius-pill)] border px-2.5 py-2 text-xs font-medium transition-colors cursor-pointer ${
                            active
                              ? "border-accent bg-active text-tx-primary"
                              : "border-bd-subtle bg-canvas text-tx-secondary hover:bg-hover"
                          }`}
                        >
                          {label}
                        </button>
                      );
                    })}
                  </div>
                  <SettingRow asLabel title={t("settings.bashAutoBackground")} description={t("settings.bashAutoBackgroundDesc")}>
                    <select
                      aria-label={t("settings.bashAutoBackground")}
                      disabled={saving}
                      value={String(globalSettings.bashAutoBackgroundSecs ?? 60)}
                      onChange={(event) => {
                        const next = Number(event.target.value);
                        if (Number.isFinite(next)) void updateGlobal({ bashAutoBackgroundSecs: next });
                      }}
                      className="min-w-0 max-w-full rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-composer px-2.5 py-1.5 text-xs text-tx-primary outline-none focus-visible:border-accent"
                    >
                      <option value="5">{t("settings.bashAutoBackground5")}</option>
                      <option value="10">{t("settings.bashAutoBackground10")}</option>
                      <option value="15">{t("settings.bashAutoBackground15")}</option>
                      <option value="30">{t("settings.bashAutoBackground30")}</option>
                      <option value="60">{t("settings.bashAutoBackground60")}</option>
                      <option value="120">{t("settings.bashAutoBackground120")}</option>
                      <option value="0">{t("settings.bashAutoBackgroundOff")}</option>
                    </select>
                  </SettingRow>
                  <SettingRow asLabel title={t("settings.shellIsolation")} description={t("settings.shellIsolationDesc")}>
                    <select
                      aria-label={t("settings.shellIsolation")}
                      disabled={saving}
                      value={globalSettings.shellIsolation ?? "off"}
                      onChange={(event) => {
                        const next = event.target.value;
                        if (next === "off" || next === "required") void updateGlobal({ shellIsolation: next });
                      }}
                      className="min-w-0 max-w-full rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-composer px-2.5 py-1.5 text-xs text-tx-primary outline-none focus-visible:border-accent"
                    >
                      {globalSettings.shellIsolation === "invalid" && (
                        <option value="invalid" disabled>{t("settings.shellIsolationInvalid")}</option>
                      )}
                      <option value="off">{t("settings.shellIsolationOff")}</option>
                      <option value="required">{t("settings.shellIsolationRequired")}</option>
                    </select>
                  </SettingRow>
                  <p className="text-[11.5px] text-tx-muted">{t("settings.shellIsolationPlatform")}</p>
                </section>

                {/* Subagents */}
                <SettingsGroup
                  title={t("settings.subagent")}
                  description={t("settings.subagentDesc")}
                  collapsible
                  defaultOpen={false}
                  forceOpen={Boolean(navSearch.trim())}
                >

                  <SettingRow asLabel title={t("settings.subagentEnabled")}>
                    <ToggleSwitch
                      checked={globalSettings.subagent?.enabled ?? true}
                      disabled={saving}
                      onChange={(checked) =>
                        void updateGlobal((latest) => ({
                          subagent: {
                            ...(latest.subagent ?? {}),
                            enabled: checked,
                          },
                        }))
                      }
                    />
                  </SettingRow>

                  <SettingRow
                    asLabel
                    title={t("settings.subagentTeamEnabled")}
                    description={t("settings.subagentTeamEnabledDesc")}
                  >
                    <ToggleSwitch
                      checked={globalSettings.subagent?.teamEnabled ?? true}
                      disabled={saving || !(globalSettings.subagent?.enabled ?? true)}
                      onChange={(checked) =>
                        void updateGlobal((latest) => ({
                          subagent: {
                            ...(latest.subagent ?? {}),
                            teamEnabled: checked,
                          },
                        }))
                      }
                    />
                  </SettingRow>

                  <SettingRow
                    title={t("settings.subagentDefaultModel")}
                    description={t("settings.subagentDefaultModelDesc")}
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
                        <select
                          aria-label={t("settings.subagentDefaultModel")}
                          disabled={saving}
                          value={curVal}
                          onChange={(e) => {
                            const raw = e.target.value;
                            if (!raw) {
                              void updateGlobal((latest) => ({
                                subagent: {
                                  ...(latest.subagent ?? {}),
                                  defaultProvider: undefined,
                                  defaultModel: undefined,
                                },
                              }));
                              return;
                            }
                            const sep = raw.indexOf("\t");
                            if (sep <= 0) return;
                            const nextProvider = raw.slice(0, sep);
                            const nextModel = raw.slice(sep + 1);
                            void updateGlobal((latest) => ({
                              subagent: {
                                ...(latest.subagent ?? {}),
                                defaultProvider: nextProvider,
                                defaultModel: nextModel,
                              },
                            }));
                          }}
                          className="w-60 rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-composer px-2.5 py-1.5 text-[12px] text-tx-primary outline-none focus:border-accent"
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
                        </select>
                      );
                    })()}
                  </SettingRow>

                  <SettingRow
                    title={t("settings.subagentDefaultThinking")}
                    description={t("settings.subagentDefaultThinkingDesc")}
                  >
                    <select
                      aria-label={t("settings.subagentDefaultThinking")}
                      disabled={saving}
                      value={globalSettings.subagent?.defaultThinkingLevel ?? ""}
                      onChange={(e) => {
                        const raw = e.target.value;
                        void updateGlobal((latest) => ({
                          subagent: {
                            ...(latest.subagent ?? {}),
                            defaultThinkingLevel: raw ? (raw as ThinkingLevel) : undefined,
                          },
                        }));
                      }}
                      className="w-60 rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-composer px-2.5 py-1.5 text-[12px] text-tx-primary outline-none focus:border-accent"
                    >
                      <option value="">{t("settings.subagentInheritThinking")}</option>
                      <option value="off">{t("settings.thinkingLevel.off")}</option>
                      <option value="minimal">{t("settings.thinkingLevel.minimal")}</option>
                      <option value="low">{t("settings.thinkingLevel.low")}</option>
                      <option value="medium">{t("settings.thinkingLevel.medium")}</option>
                      <option value="high">{t("settings.thinkingLevel.high")}</option>
                      <option value="xhigh">{t("settings.thinkingLevel.xhigh")}</option>
                      <option value="max">{t("settings.thinkingLevel.max")}</option>
                    </select>
                  </SettingRow>

                  <SettingRow asLabel title={t("settings.subagentModelSelection")}>
                    <ToggleSwitch
                      checked={globalSettings.subagent?.modelSelection ?? true}
                      disabled={saving}
                      onChange={(checked) =>
                        void updateGlobal((latest) => ({
                          subagent: {
                            ...(latest.subagent ?? {}),
                            modelSelection: checked,
                          },
                        }))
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
                        void updateGlobal((latest) => ({
                          subagent: {
                            ...(latest.subagent ?? {}),
                            maxDepth: val,
                          },
                        }));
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
                        void updateGlobal((latest) => ({
                          subagent: {
                            ...(latest.subagent ?? {}),
                            maxActiveSubagents: val,
                          },
                        }));
                      }}
                      className="w-24 rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-composer px-2.5 py-1 text-right font-mono text-[12px] text-tx-primary outline-none focus:border-accent"
                    />
                  </SettingRow>
                </SettingsGroup>
              </div>
            )}

            {section === "usage" && <UsageSettings />}
            {section === "timeline" && <TimelineSettings />}
            {section === "progressRules" && <ProgressRulesSettings />}

            {section === "hotkeys" && (
              <div className="max-w-[720px] space-y-4 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <h3 className="text-[14px] font-semibold text-tx-primary">{t("hotkeys.title")}</h3>
                    <div className="mt-0.5 text-[12px] text-tx-muted">{t("hotkeys.desc")}</div>
                  </div>
                  <button
                    type="button"
                    onClick={resetHotkeys}
                    className="inline-flex items-center gap-1 rounded-[var(--ui-radius-pill)] border border-bd-subtle px-2.5 py-1.5 text-[11.5px] text-tx-secondary hover:bg-hover hover:text-tx-primary cursor-pointer"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>{t("hotkeys.resetAll")}</span>
                  </button>
                </div>

                <div className="divide-y divide-bd-subtle border-t border-bd-subtle">
                  {(Object.keys(DEFAULT_HOTKEYS) as HotkeyAction[]).map((action) => {
                    const currentCombo = hotkeys[action] || DEFAULT_HOTKEYS[action];
                    const listening = capturingAction === action;
                    return (
                      <div
                        key={action}
                        className="flex items-center justify-between gap-3 py-2.5"
                      >
                        <span className="text-[13px] font-medium text-tx-primary">
                          {t(`hotkeys.action.${action}` as const)}
                        </span>
                        <button
                          type="button"
                          aria-pressed={listening}
                          aria-label={`${t(`hotkeys.action.${action}` as const)}: ${listening ? t("hotkeys.pressKeys") : currentCombo}`}
                          onClick={() => setCapturingAction(listening ? null : action)}
                          className={`rounded-[var(--ui-radius-pill)] border px-2.5 py-1 font-mono text-[11px] transition-colors cursor-pointer ${
                            listening
                              ? "border-accent bg-accent-subtle text-accent"
                              : "border-bd-subtle bg-composer text-tx-primary hover:bg-hover"
                          }`}
                        >
                          {listening ? t("hotkeys.pressKeys") : currentCombo}
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {section === "models" && (
              <div className="max-w-[720px]">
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
            {section === "archived" && (
              <div className="max-w-[720px]">
                <ArchivedSessionsSettings />
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
