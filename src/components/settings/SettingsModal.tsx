import React, { useEffect, useState } from "react";
import { X, Sliders, Cpu, Key, Keyboard, RotateCcw, Plug, Archive } from "lucide-react";
import { DEFAULT_HOTKEYS, type HotkeyAction, type SettingsSection, useAppStore } from "@/stores/useAppStore";
import { useConfigStore } from "@/stores/useConfigStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { useI18n } from "@/lib/i18n";
import { useFocusTrap } from "@/lib/useFocusTrap";
import { Checkbox, ToggleSwitch } from "@/components/ui/FormControls";
import { ModelsSettings } from "./ModelsSettings";
import { McpSettings } from "./McpSettings";
import { ArchivedSessionsSettings } from "./ArchivedSessionsSettings";
import type { PiSettings } from "@/types/ipc";

const BUILTIN_TOOL_NAMES = ["read", "edit", "write", "bash", "grep", "find", "ls"] as const;

// Swatches are fixed previews of each palette (light canvas, dark canvas, accent), not live tokens.
const PALETTE_OPTIONS = [
  { id: "claude", labelKey: "settings.palette.claude", swatch: ["#faf9f5", "#262624", "#c96442"] },
  { id: "dsh", labelKey: "settings.palette.dsh", swatch: ["#ffffff", "#19191b", "rgb(65, 118, 230)"] },
] as const;

const SETTINGS_NAV_ITEMS: ReadonlyArray<{
  id: SettingsSection;
  labelKey:
    | "settings.nav.general"
    | "settings.nav.agent"
    | "settings.nav.models"
    | "settings.nav.hotkeys"
    | "settings.nav.mcp"
    | "settings.nav.archived";
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: "general", labelKey: "settings.nav.general", icon: Sliders },
  { id: "agent", labelKey: "settings.nav.agent", icon: Cpu },
  { id: "models", labelKey: "settings.nav.models", icon: Key },
  { id: "hotkeys", labelKey: "settings.nav.hotkeys", icon: Keyboard },
  { id: "mcp", labelKey: "settings.nav.mcp", icon: Plug },
  { id: "archived", labelKey: "settings.nav.archived", icon: Archive },
];

function formatComboFromKeyEvent(e: React.KeyboardEvent): string | null {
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

export const SettingsModal: React.FC = () => {
  const open = useAppStore((s) => s.settingsOpen);
  const section = useAppStore((s) => s.settingsSection);
  const openSettings = useAppStore((s) => s.openSettings);
  const closeSettings = useAppStore((s) => s.closeSettings);
  const theme = useAppStore((s) => s.theme);
  const setTheme = useAppStore((s) => s.setTheme);
  const palette = useAppStore((s) => s.palette);
  const setPalette = useAppStore((s) => s.setPalette);
  const fontSize = useAppStore((s) => s.fontSize);
  const setFontSize = useAppStore((s) => s.setFontSize);
  const groupToolCalls = useAppStore((s) => s.groupToolCalls);
  const setGroupToolCalls = useAppStore((s) => s.setGroupToolCalls);
  const hotkeys = useAppStore((s) => s.hotkeys);
  const setHotkey = useAppStore((s) => s.setHotkey);
  const resetHotkeys = useAppStore((s) => s.resetHotkeys);

  const bundle = useConfigStore((s) => s.bundle);
  const saveSettings = useConfigStore((s) => s.saveSettings);
  const cwd = useWorkspaceStore((s) => s.cwd);
  const { locale, setLocale, t } = useI18n();

  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [capturingAction, setCapturingAction] = useState<HotkeyAction | null>(null);
  const dialogRef = useFocusTrap<HTMLDivElement>(open);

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

  useEffect(() => {
    setReserveTokensDraft(String(globalSettings.compaction?.reserveTokens ?? 16384));
    setKeepRecentDraft(String(globalSettings.compaction?.keepRecentTokens ?? 20000));
    setMaxGoalRoundsDraft(String(globalSettings.defaultMaxGoalRounds ?? 256));
    setSubagentMaxDepthDraft(String(globalSettings.subagent?.maxDepth ?? 1));
    setSubagentMaxActiveDraft(String(globalSettings.subagent?.maxActiveSubagents ?? 8));
    setShellPathDraft(globalSettings.shellPath || "");
  }, [
    open,
    globalSettings.compaction?.reserveTokens,
    globalSettings.compaction?.keepRecentTokens,
    globalSettings.defaultMaxGoalRounds,
    globalSettings.subagent?.maxDepth,
    globalSettings.subagent?.maxActiveSubagents,
    globalSettings.shellPath,
  ]);

  useEffect(() => {
    if (!open) {
      setCapturingAction(null);
      setSaveError(null);
    }
  }, [open]);

  if (!open) return null;

  const updateGlobal = async (
    patch: Partial<PiSettings> | ((latest: typeof globalSettings) => Partial<PiSettings>)
  ) => {
    setSaving(true);
    setSaveError(null);
    try {
      // Merge into the latest saved settings, not this render's snapshot:
      // back-to-back blur saves would otherwise revert each other.
      const latest = useConfigStore.getState().bundle?.globalSettings || {};
      const resolved = typeof patch === "function" ? patch(latest) : patch;
      await saveSettings({ ...latest, ...resolved }, "global", cwd || undefined);
    } catch (err) {
      setSaveError(String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 backdrop-blur-[2px] p-4">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-dialog-title"
        className="flex h-[82vh] w-full max-w-5xl flex-col rounded-[20px] bg-elevated dsw-shadow-popover overflow-hidden"
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b-[0.5px] border-bd-divider px-6 py-4">
          <div>
            <h2 id="settings-dialog-title" className="text-[15px] font-semibold text-tx-primary">{t("settings.title")}</h2>
            {bundle && (
              <p className="text-[11px] text-tx-muted font-mono">
                {t("settings.agentDir", { dir: bundle.agentDir })}
              </p>
            )}
          </div>
          <button
            type="button"
            aria-label={t("chat.dismiss")}
            onClick={closeSettings}
            className="p-1.5 rounded-lg text-tx-muted hover:bg-hover hover:text-tx-primary"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex flex-1 min-h-0">
          {/* Left Navigation */}
          <nav className="w-52 shrink-0 border-r border-bd-subtle bg-sidebar p-2.5 space-y-0.5 text-sm">
            {SETTINGS_NAV_ITEMS.map(({ id, labelKey, icon: Icon }) => (
              <button
                key={id}
                type="button"
                onClick={() => openSettings(id)}
                className={`flex w-full items-center gap-2.5 rounded-lg px-3 py-2.5 text-left transition-colors cursor-pointer ${
                  section === id
                    ? "bg-active text-accent font-medium"
                    : "text-tx-secondary hover:bg-hover hover:text-tx-primary"
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" />
                <span>{t(labelKey)}</span>
              </button>
            ))}
          </nav>

          {/* Right Content */}
          <div className="flex-1 min-h-0 p-6 overflow-y-auto text-[13px]">
            {saveError && (
              <div className="mb-4 flex items-center justify-between gap-2 rounded-xl bg-danger-bg px-3 py-2 text-xs text-danger">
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
              <div className="space-y-5 max-w-2xl">
                <h3 className="text-[15px] font-semibold text-tx-primary">
                  {t("settings.nav.general")}
                </h3>
                <div>
                  <label className="block font-medium text-tx-primary mb-2">
                    {t("settings.language")}
                  </label>
                  <div className="grid grid-cols-2 gap-2">
                    {(
                      [
                        { id: "zh-CN", label: "简体中文" },
                        { id: "en", label: "English" },
                      ] as const
                    ).map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => setLocale(item.id)}
                        className={`rounded-lg border py-2 font-medium transition-colors cursor-pointer ${
                          locale === item.id
                            ? "border-accent bg-active text-accent"
                            : "border-bd-subtle bg-surface text-tx-secondary hover:bg-hover"
                        }`}
                      >
                        {item.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <label className="block font-medium text-tx-primary mb-2">
                    {t("settings.theme")}
                  </label>
                  <div className="grid grid-cols-3 gap-2">
                    {(["system", "light", "dark"] as const).map((th) => (
                      <button
                        key={th}
                        type="button"
                        onClick={() => setTheme(th)}
                        className={`rounded-lg border py-2 font-medium cursor-pointer ${
                          theme === th
                            ? "border-accent bg-active text-accent"
                            : "border-bd-subtle bg-surface text-tx-secondary hover:bg-hover"
                        }`}
                      >
                        {th === "system"
                          ? t("settings.theme.system")
                          : th === "light"
                            ? t("settings.theme.light")
                            : t("settings.theme.dark")}
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <div className="block font-medium text-tx-primary mb-2">
                    {t("settings.palette")}
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    {PALETTE_OPTIONS.map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        aria-pressed={palette === opt.id}
                        onClick={() => setPalette(opt.id)}
                        className={`flex items-center justify-center gap-2.5 rounded-lg border py-2 font-medium cursor-pointer ${
                          palette === opt.id
                            ? "border-accent bg-active text-accent"
                            : "border-bd-subtle bg-surface text-tx-secondary hover:bg-hover"
                        }`}
                      >
                        <span
                          aria-hidden="true"
                          className="flex shrink-0 overflow-hidden rounded-md border border-bd-strong"
                        >
                          {opt.swatch.map((c) => (
                            <span key={c} className="h-4 w-3" style={{ backgroundColor: c }} />
                          ))}
                        </span>
                        {t(opt.labelKey)}
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <div className="flex items-center justify-between mb-2">
                    <label className="font-medium text-tx-primary">{t("settings.fontSize")}</label>
                    <span className="font-mono text-tx-muted">{fontSize}px</span>
                  </div>
                  <input
                    type="range"
                    min={12}
                    max={17}
                    value={fontSize}
                    onChange={(e) => setFontSize(Number(e.target.value))}
                    className="w-full accent-[var(--dsw-accent)]"
                  />
                </div>

                <label className="group flex items-center justify-between gap-4 rounded-xl border border-bd-subtle bg-surface p-4 cursor-pointer transition-colors hover:border-bd-strong">
                  <div>
                    <div className="font-medium text-tx-primary">{t("settings.hideThinking")}</div>
                    <div className="mt-0.5 text-[11px] text-tx-muted">
                      {t("settings.hideThinkingDesc")}
                    </div>
                  </div>
                  <ToggleSwitch
                    disabled={saving}
                    checked={Boolean(globalSettings.hideThinkingBlock)}
                    onChange={(checked) => updateGlobal({ hideThinkingBlock: checked })}
                  />
                </label>

                <label className="group flex items-center justify-between gap-4 rounded-xl border border-bd-subtle bg-surface p-4 cursor-pointer transition-colors hover:border-bd-strong">
                  <div>
                    <div className="font-medium text-tx-primary">{t("settings.groupToolCalls")}</div>
                    <div className="mt-0.5 text-[11px] text-tx-muted">
                      {t("settings.groupToolCallsDesc")}
                    </div>
                  </div>
                  <ToggleSwitch
                    checked={groupToolCalls}
                    onChange={(checked) => setGroupToolCalls(checked)}
                  />
                </label>
              </div>
            )}

            {section === "agent" && (
              <div className="space-y-5 max-w-2xl">
                <h3 className="text-[15px] font-semibold text-tx-primary">
                  {t("settings.nav.agent")}
                </h3>
                <label className="group flex items-center justify-between gap-4 rounded-xl border border-bd-subtle bg-surface p-4 cursor-pointer transition-colors hover:border-bd-strong">
                  <div>
                    <div className="font-medium text-tx-primary">{t("settings.autoCompact")}</div>
                    <div className="mt-0.5 text-[11px] text-tx-muted">
                      {t("settings.autoCompactDesc")}
                    </div>
                  </div>
                  <ToggleSwitch
                    disabled={saving}
                    checked={globalSettings.compaction?.enabled ?? true}
                    onChange={(checked) =>
                      updateGlobal({
                        compaction: {
                          ...globalSettings.compaction,
                          enabled: checked,
                        },
                      })
                    }
                  />
                </label>

                <div className="rounded-xl border border-bd-subtle bg-surface p-4 space-y-4">
                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <label className="block text-[11px] text-tx-muted mb-1.5">
                      {t("settings.reserveTokens")}
                    </label>
                    <input
                      type="number"
                      min={0}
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
                      className="w-full rounded-lg border border-bd-subtle bg-canvas px-3 py-2 font-mono text-tx-primary outline-none focus:border-accent"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-tx-muted mb-1.5">
                      {t("settings.keepRecent")}
                    </label>
                    <input
                      type="number"
                      min={0}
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
                      className="w-full rounded-lg border border-bd-subtle bg-canvas px-3 py-2 font-mono text-tx-primary outline-none focus:border-accent"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-[11px] text-tx-muted mb-1.5">
                    {t("settings.maxGoalRounds")}
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={2000}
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
                    className="w-full rounded-lg border border-bd-subtle bg-canvas px-3 py-2 font-mono text-tx-primary outline-none focus:border-accent"
                  />
                </div>

                <div>
                  <label className="block text-[11px] text-tx-muted mb-1.5">
                    {t("settings.shellPath")}
                  </label>
                  <input
                    type="text"
                    value={shellPathDraft}
                    onChange={(e) => setShellPathDraft(e.target.value)}
                    placeholder={t("settings.shellPlaceholder")}
                    onBlur={() => {
                      const next = shellPathDraft.trim() || undefined;
                      if (next === (globalSettings.shellPath || undefined)) return;
                      void updateGlobal({ shellPath: next });
                    }}
                    className="w-full rounded-lg border border-bd-subtle bg-canvas px-3 py-2 font-mono text-tx-primary outline-none focus:border-accent"
                  />
                </div>
                </div>

                {/* Scoped Models (enabledModels) */}
                <div className="rounded-xl border border-bd-subtle bg-surface p-4 space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <div className="font-medium text-tx-primary">{t("settings.scopedModels")}</div>
                      <div className="text-[11px] text-tx-muted">
                        {t("settings.scopedModelsDesc")}
                      </div>
                    </div>
                    {(globalSettings.enabledModels?.length ?? 0) > 0 && (
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => updateGlobal({ enabledModels: undefined })}
                        className="rounded-lg border border-bd-subtle px-2 py-1 text-[11px] text-tx-secondary hover:bg-hover hover:text-tx-primary shrink-0 cursor-pointer"
                      >
                        {t("settings.scopedClear")}
                      </button>
                    )}
                  </div>

                  {(() => {
                    const allModels = (bundle?.resolvedProviders || []).flatMap((p) => p.models);
                    const enabledSet = new Set(globalSettings.enabledModels || []);
                    if (allModels.length === 0) {
                      return (
                        <div className="text-[11px] text-tx-muted py-1">
                          {t("composer.noModelsHint")}
                        </div>
                      );
                    }
                    return (
                      <div className="max-h-52 overflow-y-auto space-y-1.5 pr-1">
                        {allModels.map((m) => {
                          const key = `${m.provider}/${m.id}`;
                          const checked = enabledSet.has(key);
                          return (
                            <label
                              key={key}
                              className={`group flex items-center justify-between gap-3 rounded-lg border px-3 py-2 text-xs transition-colors cursor-pointer ${
                                checked
                                  ? "border-accent/40 bg-accent-subtle/40"
                                  : "border-bd-subtle/50 bg-canvas/35 hover:bg-hover"
                              }`}
                            >
                              <div className="min-w-0 pr-2">
                                <span className="font-medium text-tx-primary">{m.name}</span>
                                <span className="ml-2 font-mono text-[10.5px] text-tx-muted">
                                  {key}
                                </span>
                              </div>
                              <Checkbox
                                disabled={saving}
                                checked={checked}
                                onChange={(isChecked) => {
                                  const next = isChecked
                                    ? Array.from(new Set([...enabledSet, key]))
                                    : Array.from(enabledSet).filter((x) => x !== key);
                                  updateGlobal({
                                    enabledModels: next.length > 0 ? next : undefined,
                                  });
                                }}
                              />
                            </label>
                          );
                        })}
                      </div>
                    );
                  })()}
                </div>

                {/* Built-in Tools (defaultTools) */}
                <div className="rounded-xl border border-bd-subtle bg-surface p-4 space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <div className="font-medium text-tx-primary">{t("settings.defaultTools")}</div>
                      <div className="text-[11px] text-tx-muted">
                        {t("settings.defaultToolsDesc")}
                      </div>
                    </div>
                    {globalSettings.defaultTools !== undefined && (
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => updateGlobal({ defaultTools: undefined })}
                        className="rounded-lg border border-bd-subtle px-2 py-1 text-[11px] text-tx-secondary hover:bg-hover hover:text-tx-primary shrink-0 cursor-pointer"
                      >
                        {t("settings.toolsReset")}
                      </button>
                    )}
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    {BUILTIN_TOOL_NAMES.map((toolName) => {
                      const activeList = globalSettings.defaultTools ?? [...BUILTIN_TOOL_NAMES];
                      const checked = activeList.includes(toolName);
                      return (
                        <label
                          key={toolName}
                          className={`group flex items-center justify-between rounded-lg px-3 py-2 text-xs border transition-colors cursor-pointer ${
                            checked
                              ? "border-accent/40 bg-accent-subtle/35"
                              : "border-bd-subtle/70 bg-canvas/35 hover:bg-hover"
                          }`}
                        >
                          <span className="font-mono text-tx-primary">{toolName}</span>
                          <Checkbox
                            disabled={saving}
                            checked={checked}
                            onChange={(isChecked) => {
                              const base = globalSettings.defaultTools ?? [...BUILTIN_TOOL_NAMES];
                              const next = isChecked
                                ? Array.from(new Set([...base, toolName]))
                                : base.filter((x) => x !== toolName);
                              updateGlobal({
                                defaultTools:
                                  next.length === BUILTIN_TOOL_NAMES.length ? undefined : next,
                              });
                            }}
                          />
                        </label>
                      );
                    })}
                  </div>
                </div>

                {/* Execution Permission Policy */}
                <div className="rounded-xl border border-bd-subtle bg-surface p-4 space-y-3">
                  <div>
                    <div className="font-medium text-tx-primary">
                      {t("settings.permissionPolicy")}
                    </div>
                    <div className="text-[11px] text-tx-muted">
                      {t("settings.permissionPolicyDesc")}
                    </div>
                  </div>
                  <div className="grid grid-cols-3 gap-1.5">
                    {(["full", "confirm", "readOnly"] as const).map((modeVal) => {
                      const currentPerm = globalSettings.permissionMode ?? "full";
                      const active = currentPerm === modeVal;
                      const label =
                        modeVal === "readOnly"
                          ? t("perm.readOnly")
                          : modeVal === "confirm"
                          ? t("perm.confirm")
                          : t("perm.full");
                      return (
                        <button
                          key={modeVal}
                          type="button"
                          disabled={saving}
                          onClick={() => updateGlobal({ permissionMode: modeVal })}
                          className={`rounded-lg px-2.5 py-2 text-xs font-medium border transition-colors cursor-pointer ${
                            active
                              ? "border-accent bg-accent-subtle text-accent"
                              : "border-bd-subtle text-tx-secondary hover:bg-hover hover:text-tx-primary"
                          }`}
                        >
                          {label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="rounded-xl border border-bd-subtle bg-elevated p-4 space-y-3">
                  <div>
                    <div className="text-tx-primary font-medium">
                      {t("settings.subagent")}
                    </div>
                    <div className="text-[11px] text-tx-muted mt-0.5">
                      {t("settings.subagentDesc")}
                    </div>
                  </div>

                  <label className="flex items-center justify-between gap-3 cursor-pointer">
                    <span className="text-tx-primary">
                      {t("settings.subagentEnabled")}
                    </span>
                    <ToggleSwitch
                      checked={globalSettings.subagent?.enabled ?? true}
                      disabled={saving}
                      onChange={(checked) =>
                        void updateGlobal({
                          subagent: {
                            ...(globalSettings.subagent ?? {}),
                            enabled: checked,
                          },
                        })
                      }
                    />
                  </label>

                  <label className="flex items-center justify-between gap-3 cursor-pointer">
                    <span className="text-tx-primary">
                      {t("settings.subagentModelSelection")}
                    </span>
                    <ToggleSwitch
                      checked={globalSettings.subagent?.modelSelection ?? true}
                      disabled={saving}
                      onChange={(checked) =>
                        void updateGlobal({
                          subagent: {
                            ...(globalSettings.subagent ?? {}),
                            modelSelection: checked,
                          },
                        })
                      }
                    />
                  </label>

                  <div className="grid grid-cols-2 gap-3 pt-1">
                    <label className="block">
                      <span className="block text-[11px] text-tx-muted mb-1">
                        {t("settings.subagentMaxDepth")}
                      </span>
                      <input
                        type="number"
                        min={0}
                        max={4}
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
                              ...(globalSettings.subagent ?? {}),
                              maxDepth: val,
                            },
                          });
                        }}
                        className="w-full rounded-lg border border-bd-subtle bg-canvas px-3 py-1.5 font-mono text-tx-primary outline-none focus:border-accent"
                      />
                    </label>
                    <label className="block">
                      <span className="block text-[11px] text-tx-muted mb-1">
                        {t("settings.subagentMaxActive")}
                      </span>
                      <input
                        type="number"
                        min={1}
                        max={32}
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
                              ...(globalSettings.subagent ?? {}),
                              maxActiveSubagents: val,
                            },
                          });
                        }}
                        className="w-full rounded-lg border border-bd-subtle bg-canvas px-3 py-1.5 font-mono text-tx-primary outline-none focus:border-accent"
                      />
                    </label>
                  </div>
                </div>
              </div>
            )}

            {section === "hotkeys" && (
              <div className="space-y-4 max-w-2xl text-xs">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <h3 className="text-[15px] font-semibold text-tx-primary">{t("hotkeys.title")}</h3>
                    <div className="mt-0.5 text-[11px] text-tx-muted">{t("hotkeys.desc")}</div>
                  </div>
                  <button
                    type="button"
                    onClick={resetHotkeys}
                    className="inline-flex items-center gap-1 rounded-lg border border-bd-subtle px-2.5 py-1.5 text-[11px] text-tx-secondary hover:bg-hover hover:text-tx-primary cursor-pointer"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>{t("hotkeys.resetAll")}</span>
                  </button>
                </div>

                <div className="rounded-xl border border-bd-subtle bg-surface divide-y divide-bd-subtle">
                  {(Object.keys(DEFAULT_HOTKEYS) as HotkeyAction[]).map((action) => {
                    const currentCombo = hotkeys[action] || DEFAULT_HOTKEYS[action];
                    const listening = capturingAction === action;
                    return (
                      <div
                        key={action}
                        className="flex items-center justify-between gap-3 px-3.5 py-2.5"
                      >
                        <span className="text-tx-primary font-medium">
                          {t(`hotkeys.action.${action}` as const)}
                        </span>
                        <button
                          type="button"
                          onClick={() => setCapturingAction(listening ? null : action)}
                          onKeyDown={(e) => {
                            if (!listening) return;
                            e.preventDefault();
                            e.stopPropagation();
                            if (e.key === "Escape") {
                              setCapturingAction(null);
                              return;
                            }
                            const combo = formatComboFromKeyEvent(e);
                            if (combo) {
                              setHotkey(action, combo);
                              setCapturingAction(null);
                            }
                          }}
                          className={`rounded-lg border px-2.5 py-1 font-mono text-[11px] transition-colors cursor-pointer ${
                            listening
                              ? "border-accent bg-accent-subtle text-accent"
                              : "border-bd-subtle bg-canvas text-tx-primary hover:bg-hover"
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

            {section === "models" && <ModelsSettings />}
            {section === "mcp" && <McpSettings />}
            {section === "archived" && <ArchivedSessionsSettings />}
          </div>
        </div>
      </div>
    </div>
  );
};
