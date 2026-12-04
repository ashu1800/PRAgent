import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  Check,
  Compass,
  CornerDownLeft,
  FastForward,
  Plus,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Target,
  Terminal,
  X,
} from "lucide-react";
import { FileTypeIcon } from "@/components/ui/FileTypeIcon";
import { ImagePreviewModal } from "@/components/ui/ImagePreviewModal";
import { toImageDataUrl } from "@/lib/imageData";
import { copyImageOnContextMenu } from "@/lib/imageClipboard";
import { Tooltip } from "@/components/ui/Tooltip";
import { useSessionStore } from "@/stores/useSessionStore";
import { useConfigStore } from "@/stores/useConfigStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { useAppStore } from "@/stores/useAppStore";
import { useRulesStore } from "@/stores/useRulesStore";
import {
  filterScopedModels,
  normalizePermissionPolicy,
  type PermissionPolicy,
} from "@/lib/agentHelpers";
import { useI18n } from "@/lib/i18n";
import { clampThinkingLevel, modelThinkingLevels } from "@/lib/modelPresets";
import { useComposerAutocomplete } from "@/hooks/useComposerAutocomplete";
import { useComposerAttachments } from "@/hooks/useComposerAttachments";
import { useComposerCommands } from "@/hooks/useComposerCommands";
import { ModelEffortSelector, type ThinkingOption } from "./ModelEffortSelector";
import { ContextMeter } from "./ContextMeter";
import { ComposerInput } from "./ComposerInput";
import { MarkdownRenderer } from "./MarkdownRenderer";
import type { ModelPresetChoice, ThinkingLevel } from "@/types/ipc";

const THINKING_OPTIONS: ThinkingOption[] = [
  { value: "off", label: "Off" },
  { value: "minimal", label: "Min" },
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "xhigh", label: "XHigh" },
  { value: "max", label: "Max" },
];

const PERMISSION_OPTIONS: ReadonlyArray<{
  value: PermissionPolicy;
  labelKey: "perm.readOnly" | "perm.confirm" | "perm.full";
  tipKey: "perm.readOnlyTip" | "perm.confirmTip" | "perm.fullTip";
}> = [
  { value: "readOnly", labelKey: "perm.readOnly", tipKey: "perm.readOnlyTip" },
  { value: "confirm", labelKey: "perm.confirm", tipKey: "perm.confirmTip" },
  { value: "full", labelKey: "perm.full", tipKey: "perm.fullTip" },
];

interface ComposerProps {
  onPickWorkspace?: () => void;
  /** `"inline"` matches DSH Claude Style's flat 14px chat box + external 28px bar; `"card"` renders floating 18px hero card. */
  variant?: "inline" | "card";
  /** Optional seamless bottom tray attached under the hero card (`border-radius: 0 0 18px 18px`). */
  bottomTray?: React.ReactNode;
}

export const Composer: React.FC<ComposerProps> = ({
  onPickWorkspace,
  variant = "inline",
  bottomTray,
}) => {
  const hasSession = useSessionStore((s) => Boolean(s.current));
  const activeProvider = useSessionStore((s) => s.current?.activeProvider);
  const activeModelId = useSessionStore((s) => s.current?.activeModelId);
  const sessionId = useSessionStore((s) => s.current?.sessionId);
  const currentPlanMode = useSessionStore((s) => s.current?.planMode);
  const thinkingLevel = useSessionStore((s) => s.current?.thinkingLevel);
  const goalState = useSessionStore((s) => s.current?.goalState);
  const rulesOverview = useRulesStore((s) => s.overview);
  const contextStats = useSessionStore((s) => s.current?.contextStats);
  const isRunning = useSessionStore((s) => s.isRunning);
  const isCompacting = useSessionStore((s) => s.isCompacting);
  const text = useSessionStore((s) => s.composerDraft);
  const setText = useSessionStore((s) => s.setComposerDraft);
  const abortRun = useSessionStore((s) => s.abortRun);
  const setModel = useSessionStore((s) => s.setModel);
  const applyModelPreset = useSessionStore((s) => s.applyModelPreset);
  const setThinkingLevel = useSessionStore((s) => s.setThinkingLevel);
  const draftPlanMode = useSessionStore((s) => s.draftPlanMode);
  const togglePlanMode = useSessionStore((s) => s.togglePlanMode);
  const createNewSession = useSessionStore((s) => s.createNewSession);

  const bundle = useConfigStore((s) => s.bundle);
  const resources = useConfigStore((s) => s.resources);
  const saveSettings = useConfigStore((s) => s.saveSettings);
  const lastProvider = useAppStore((s) => s.lastProvider);
  const lastModelId = useAppStore((s) => s.lastModelId);
  const lastThinkingLevel = useAppStore((s) => s.lastThinkingLevel);
  const cwd = useWorkspaceStore((s) => s.cwd);
  const projectCwd = useWorkspaceStore((s) => s.projectCwd);
  const { t } = useI18n();
  // Rules belong to one session: the pill must not reflect another conversation's switch.
  const sessionRules = useSessionStore((s) => s.current?.rules);
  const activeCustomRuleName = useMemo(() => {
    if (!sessionRules?.enabled) return null;
    const activeId = sessionRules.activeRuleId;
    if (!activeId) return t("rules.pillActive");
    const match = rulesOverview?.ruleSets.find((r) => r.id === activeId);
    if (match) return match.name;
    // The rule-set library is global, so a missing id means the set was deleted: the
    // switch is on but nothing is injected, and a "rules active" pill would be a lie.
    // Only fall back to the generic label while the library has not loaded yet.
    return rulesOverview ? null : t("rules.pillActive");
  }, [sessionRules, rulesOverview, t]);

  const [notice, setNotice] = useState<{ text: string; isError: boolean } | null>(null);
  const [permMenuOpen, setPermMenuOpen] = useState(false);
  const [applyingPreset, setApplyingPreset] = useState(false);

  const editorRef = useRef<HTMLDivElement>(null);
  const composerRootRef = useRef<HTMLDivElement>(null);
  const noticeTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (noticeTimerRef.current !== null) {
        window.clearTimeout(noticeTimerRef.current);
      }
    };
  }, []);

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

  const selectPermissionMode = async (nextPerm: PermissionPolicy) => {
    try {
      await saveSettings(
        { ...(bundle?.globalSettings || {}), permissionMode: nextPerm },
        "global",
        useWorkspaceStore.getState().projectCwd || undefined
      );
      setPermMenuOpen(false);
    } catch (err) {
      flashNotice(String(err), true);
    }
  };

  useEffect(() => {
    const onGlobalKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      const targetEl = event.target as HTMLElement | null;
      if (targetEl?.closest(".xterm")) return;
      if (document.querySelector('[aria-modal="true"]')) return;

      const mod = event.ctrlKey || event.metaKey;
      if (mod && event.shiftKey && !event.altKey && event.key.toLowerCase() === "m") {
        event.preventDefault();
        setPermMenuOpen((open) => !open);
        return;
      }

      if (!permMenuOpen) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setPermMenuOpen(false);
        return;
      }
      const inEditable =
        targetEl &&
        (targetEl.tagName === "INPUT" ||
          targetEl.tagName === "TEXTAREA" ||
          targetEl.tagName === "SELECT" ||
          targetEl.isContentEditable);
      if (!inEditable && !event.ctrlKey && !event.metaKey && !event.altKey && /^[1-3]$/.test(event.key)) {
        const chosen = PERMISSION_OPTIONS[Number(event.key) - 1];
        if (chosen) {
          event.preventDefault();
          void selectPermissionMode(chosen.value);
        }
      }
    };
    window.addEventListener("keydown", onGlobalKeyDown, true);
    return () => window.removeEventListener("keydown", onGlobalKeyDown, true);
  }, [permMenuOpen, bundle?.globalSettings, cwd]);

  const {
    acItems,
    acIndex,
    setAcIndex,
    acTrigger,
    setAcTrigger,
    suppressSlashAcRef,
    acItemRefs,
    applyAutocomplete,
  } = useComposerAutocomplete({
    text,
    setText,
    cwd,
    resources,
    editorRef,
    t,
  });

  const {
    images,
    setImages,
    previewImage,
    setPreviewImage,
    fileInputRef,
    handleFilesToImages,
    handlePaste,
    handlePasteShortcut,
  } = useComposerAttachments({
    flashNotice,
    editorRef,
    t,
  });

  useEffect(() => {
    if (!acTrigger) return;
    const onDown = (e: MouseEvent) => {
      if (composerRootRef.current && !composerRootRef.current.contains(e.target as Node)) {
        setAcTrigger(null);
      }
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [acTrigger, setAcTrigger]);

  const {
    queueMode,
    setQueueMode,
    handleSubmit,
    handleKeyDown,
  } = useComposerCommands({
    text,
    setText,
    images,
    setImages,
    permissionLabel,
    onPickWorkspace,
    flashNotice,
    acTrigger,
    acItems,
    acIndex,
    setAcIndex,
    setAcTrigger,
    suppressSlashAcRef,
    applyAutocomplete,
    t,
  });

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
    if (!activeProvider || !activeModelId) return null;
    return (
      allConfiguredModels.find(
        (m) => m.provider === activeProvider && m.id === activeModelId
      ) || null
    );
  }, [allConfiguredModels, activeProvider, activeModelId]);

  const hasMultipleProviders = useMemo(
    () => new Set(allModels.map((model) => model.provider)).size > 1,
    [allModels]
  );

  useEffect(() => {
    if (hasSession && !activeProvider?.trim() && !activeModelId?.trim() && allModels.length > 0) {
      void setModel(allModels[0].provider, allModels[0].id).catch(() => {});
    }
  }, [sessionId, hasSession, activeProvider, activeModelId, allModels, setModel]);

  const hasSelectedProvider = bundle?.resolvedProviders.some((p) => p.id === activeProvider);
  const unavailableModel = Boolean(
    bundle && (activeProvider?.trim() || activeModelId?.trim()) &&
      (!activeModelId?.trim() || !hasSelectedProvider)
  );

  const trimmedLeft = text.trimStart();
  const inlineBashMode: "excluded" | "context" | null = !isRunning
    ? trimmedLeft.startsWith("!!")
      ? "excluded"
      : trimmedLeft.startsWith("!")
        ? "context"
        : null
    : null;

  const planMode = currentPlanMode ?? draftPlanMode;
  const isWorkspaceTrigger = !cwd;
  const hasDraft = Boolean(text.trim()) || images.length > 0;
  const showStopButton = isRunning && !hasDraft;
  const heroFallbackModel = !hasSession
    ? (lastProvider && lastModelId
        ? allModels.find((m) => m.provider === lastProvider && m.id === lastModelId)
        : undefined) ??
      allModels[0] ??
      null
    : null;
  const displayModelObj = activeModelObj || heroFallbackModel;
  const thinkingLevels = useMemo(() => modelThinkingLevels(displayModelObj), [displayModelObj]);
  const currentThinkingLevel: ThinkingLevel =
    thinkingLevel ?? lastThinkingLevel ?? bundle?.effectiveSettings.defaultThinkingLevel ?? "off";
  // Never render an unsupported (or momentarily unresolved) level as "off": clamp for display only.
  const displayedThinkingLevel = clampThinkingLevel(currentThinkingLevel, thinkingLevels);
  const visibleThinkingOptions = useMemo(
    () => THINKING_OPTIONS.filter(({ value }) => thinkingLevels.includes(value)),
    [thinkingLevels],
  );

  const selectPreset = async (choice: ModelPresetChoice) => {
    setApplyingPreset(true);
    try {
      if (hasSession) {
        await applyModelPreset(choice);
      } else if (cwd) {
        await createNewSession(cwd, undefined, undefined, undefined, undefined, choice);
      }
    } finally {
      setApplyingPreset(false);
    }
  };

  const composerMarkdownEnabled = useAppStore((s) => s.experience.composerMarkdownEnabled);
  const effectiveVariant = isWorkspaceTrigger ? "card" : variant;
  const isInline = effectiveVariant === "inline";
  const showMarkdownPreview =
    composerMarkdownEnabled &&
    Boolean(text.trim()) &&
    (/(^|\n)(```|#{1,6}\s|>\s|[-*+]\s|\d+\.\s)/.test(text) || /\*\*[^*]+\*\*/.test(text));

  const markdownPreviewStrip = showMarkdownPreview && (
    <div className="mb-1.5 max-h-36 overflow-y-auto rounded-[12px] border-[0.5px] border-bd-subtle bg-surface/80 px-3 py-2 text-[12.5px]">
      <MarkdownRenderer content={text} />
    </div>
  );

  const hiddenFileInput = (
    <input
      ref={fileInputRef}
      type="file"
      accept="image/png,image/jpeg,image/webp,image/gif"
      multiple
      className="hidden"
      onChange={(e) => {
        if (e.target.files) void handleFilesToImages(e.target.files);
        e.target.value = "";
      }}
    />
  );

  const attachTriggerBtn = (
    <Tooltip content={t("composer.attachImage")} wrapperClassName="inline-flex shrink-0">
      <button
        type="button"
        disabled={isWorkspaceTrigger}
        onClick={(e) => {
          e.stopPropagation();
          fileInputRef.current?.click();
        }}
        className={`grid place-items-center shrink-0 text-tx-secondary hover:bg-hover hover:text-tx-primary transition-colors disabled:opacity-40 cursor-pointer ${
          isInline ? "h-[26px] w-[26px] rounded-[7px]" : "h-7 w-7 rounded-[var(--ui-radius-pill)]"
        }`}
        aria-label={t("composer.attachImage")}
      >
        <Plus className="w-4 h-4" strokeWidth={1.75} />
      </button>
    </Tooltip>
  );

  const imageRail = images.length > 0 && (
    <div
      className={
        isInline
          ? "dsh-attachment-rail flex flex-wrap gap-2.5 rounded-t-[14px] rounded-b-none border border-b-0 border-bd-strong bg-composer px-3 py-2.5 transition-colors group-focus-within/composer:border-accent/65"
          : "flex flex-wrap gap-2 px-1 pt-0.5"
      }
    >
      {images.map((im, idx) => {
        const sig = `${im.mimeType}:${im.name ?? ""}:${im.data.length}:${im.data.slice(0, 24)}`;
        const dupRank = images.slice(0, idx).filter(
          (prev) => `${prev.mimeType}:${prev.name ?? ""}:${prev.data.length}:${prev.data.slice(0, 24)}` === sig
        ).length;
        return (
        <div key={`${sig}#${dupRank}`} className="relative group">
          <Tooltip content={t("composer.previewImage")}>
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                setPreviewImage(im);
              }}
              aria-label={t("composer.previewImage")}
              className="block cursor-zoom-in"
            >
              <img
                src={toImageDataUrl(im)}
                alt={im.name || "image"}
                onContextMenu={copyImageOnContextMenu}
                className={`rounded-xl object-cover border-[0.5px] border-bd-strong ${
                  isInline ? "h-[96px] w-[96px]" : "h-14 w-14"
                }`}
              />
            </button>
          </Tooltip>
          <Tooltip content={t("composer.removeImage")}>
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                setImages(images.filter((_, i) => i !== idx));
              }}
              className="absolute -top-1.5 -right-1.5 rounded-full bg-brand text-brand-fg p-0.5 shadow cursor-pointer"
              aria-label={t("composer.removeImage")}
            >
              <X className="w-3 h-3" />
            </button>
          </Tooltip>
        </div>
        );
      })}
    </div>
  );

  const statusFeedback = (unavailableModel || notice || inlineBashMode) && (
    <div className="flex flex-col gap-1 px-1 pb-1">
      {unavailableModel && (
        <div role="status" className="break-words text-[11px] text-warning">
          {t("composer.unavailableModel", {
            model: [activeProvider, activeModelId].filter(Boolean).join("/"),
          })}
        </div>
      )}
      {(notice || inlineBashMode) && (
        <div className="flex flex-wrap items-center gap-2 text-[11px]">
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
    </div>
  );

  const actionControls = (
    <div className="flex items-center gap-1.5 shrink-0">
      {isRunning && hasDraft && (
        <div role="radiogroup" aria-label={t("composer.sendTip")} className="inline-flex items-center rounded-[var(--ui-radius-pill)] border-[0.5px] border-bd-strong bg-surface p-0.5 text-[11px]">
          <Tooltip content={t("composer.steerTip")}>
            <button
              type="button"
              aria-pressed={queueMode === "steer"}
              onClick={() => setQueueMode("steer")}
              className={`rounded px-1.5 py-0.5 transition-colors cursor-pointer ${
                queueMode === "steer"
                  ? "bg-active text-accent font-medium"
                  : "text-tx-tertiary hover:text-tx-primary"
              }`}
            >
              {t("composer.steerLabel")}
            </button>
          </Tooltip>
          <Tooltip content={t("composer.followUpTip")}>
            <button
              type="button"
              aria-pressed={queueMode === "followUp"}
              onClick={() => setQueueMode("followUp")}
              className={`rounded px-1.5 py-0.5 transition-colors cursor-pointer ${
                queueMode === "followUp"
                  ? "bg-active text-accent font-medium"
                  : "text-tx-tertiary hover:text-tx-primary"
              }`}
            >
              {t("composer.followUpLabel")}
            </button>
          </Tooltip>
        </div>
      )}

      {showStopButton ? (
        <Tooltip content={t("composer.stop")}>
          <button
            type="button"
            onClick={() => {
              void abortRun().catch((err) => flashNotice(String(err), true));
            }}
            className={`grid place-items-center transition-colors cursor-pointer ${
              isInline
                ? "h-[26px] w-[26px] rounded-[7px] border border-bd-strong bg-surface text-tx-primary hover:bg-hover"
                : "h-7 w-7 rounded-[var(--ui-radius-pill)] bg-accent text-white hover:bg-accent-hover"
            }`}
            aria-label={t("composer.stop")}
          >
            <span
              className={`h-2.5 w-2.5 rounded-[2px] block ${
                isInline ? "bg-accent" : "bg-white"
              }`}
            />
          </button>
        </Tooltip>
      ) : (
        <Tooltip
          wrapperClassName="inline-flex"
          content={
            isRunning
              ? queueMode === "followUp"
                ? t("composer.followUpTip")
                : t("composer.steerTip")
              : t("composer.sendTip")
          }
        >
          <button
            type="button"
            disabled={!cwd || !hasDraft || applyingPreset}
            onClick={(e) => {
              e.stopPropagation();
              void handleSubmit();
            }}
            className={`grid place-items-center transition-colors ${
              isInline
                ? hasDraft && cwd && !applyingPreset
                  ? "h-[26px] w-[26px] rounded-[7px] bg-accent text-white hover:bg-accent-hover cursor-pointer"
                  : "h-[26px] w-[26px] rounded-[7px] text-tx-muted/65 cursor-default"
                : hasDraft && cwd && !applyingPreset
                  ? "h-7 w-7 rounded-[var(--ui-radius-pill)] bg-accent text-white hover:bg-accent-hover cursor-pointer"
                  : "h-7 w-7 rounded-[var(--ui-radius-pill)] text-tx-muted cursor-default"
            }`}
            aria-label={t("composer.sendTip")}
          >
            {isRunning ? (
              <FastForward className="w-3.5 h-3.5" />
            ) : hasDraft ? (
              isInline ? (
                <CornerDownLeft className="w-3.5 h-3.5 stroke-[2]" />
              ) : (
                <ArrowUp className="w-4 h-4 stroke-[2]" />
              )
            ) : (
              <CornerDownLeft className="w-3.5 h-3.5" strokeWidth={1.5} />
            )}
          </button>
        </Tooltip>
      )}
    </div>
  );

  const acOpen = Boolean(acTrigger && acItems.length > 0);
  const acListId = isInline ? "composer-ac-listbox-inline" : "composer-ac-listbox-card";
  const acOptionId = (id: string) => `${acListId}-${id}`;

  const composerEditorNode = (
    <ComposerInput
      key={cwd || "__none__"}
      editorRef={editorRef}
      disabled={isWorkspaceTrigger}
      value={text}
      ariaExpanded={acOpen || undefined}
      ariaControls={acOpen ? acListId : undefined}
      ariaActiveDescendant={acOpen && acItems[acIndex] ? acOptionId(acItems[acIndex].id) : undefined}
      onChange={(value) => {
        suppressSlashAcRef.current = false;
        setText(value);
      }}
      onKeyDown={(event) => {
        handlePasteShortcut(event);
        if (applyingPreset && event.key === "Enter" && !event.shiftKey) {
          if (!event.nativeEvent.isComposing) event.preventDefault();
          return;
        }
        handleKeyDown(event);
      }}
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
    />
  );

  return (
    <div ref={composerRootRef} className="relative w-full">
      {/* Slash / File Autocomplete Popover */}
      {acOpen && (
        <div
          id={acListId}
          role="listbox"
          aria-label={t("composer.autocompleteLabel")}
          className="absolute bottom-full left-0 right-0 mb-2 max-h-60 overflow-y-auto rounded-2xl bg-elevated dsw-shadow-popover p-1.5 z-30"
        >
          {acItems.map((it, idx) => (
            <button
              key={it.id}
              id={acOptionId(it.id)}
              role="option"
              aria-selected={idx === acIndex}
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
                <FileTypeIcon filename={it.label} size={14} />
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

      {hiddenFileInput}

      {isInline ? (
        <div className="group/composer flex flex-col">
          {markdownPreviewStrip}
          {statusFeedback}
          <div className="dsw-shadow-composer flex flex-col rounded-[14px]">
            {imageRail}
            <div
              data-composer-box="true"
              className={`relative flex items-end gap-2 bg-composer border border-bd-strong px-3.5 py-1.5 min-h-[42px] transition-colors focus-within:border-accent/65 ${
                images.length > 0
                  ? "rounded-b-[14px] rounded-t-none -mt-[1px]"
                  : "rounded-[14px]"
              } ${planMode ? "ring-1 ring-warning/40" : ""}`}
            >
              <div className="flex-1 min-w-0 py-0.5">
                {composerEditorNode}
              </div>
              {actionControls}
            </div>
          </div>
        </div>
      ) : (
        <div className="flex flex-col">
          <div
            data-composer-box="true"
            role={isWorkspaceTrigger ? "button" : undefined}
            tabIndex={isWorkspaceTrigger ? 0 : undefined}
            aria-label={isWorkspaceTrigger ? t("composer.placeholderPickWs") : undefined}
            onClick={isWorkspaceTrigger ? onPickWorkspace : undefined}
            onKeyDown={
              isWorkspaceTrigger
                ? (event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      onPickWorkspace?.();
                    }
                  }
                : undefined
            }
            className={`relative flex flex-col gap-2 bg-composer px-3 py-2.5 transition-all ${
              bottomTray ? "rounded-t-[18px] rounded-b-none" : "rounded-[18px]"
            } ${
              isWorkspaceTrigger
                ? "cursor-pointer border border-dashed border-bd-divider hover:border-accent"
                : planMode
                  ? "dsw-shadow-composer ring-1 ring-warning/45"
                  : "dsw-shadow-composer border-[0.5px] border-bd-subtle"
            }`}
          >
            {imageRail}
            {statusFeedback}
            <div className="flex items-end gap-2">
              {attachTriggerBtn}
              {composerEditorNode}
              {actionControls}
            </div>
          </div>
          {bottomTray}
        </div>
      )}

      {/* External Status / Controls Bar (28px height matching inline-bar.css) */}
      <div
        className={`flex items-center justify-between gap-2 text-[12px] ${
          isInline ? "mt-1.5 min-h-[28px] px-0.5" : "mt-2 px-1"
        }`}
      >
        <div className="relative flex items-center gap-1.5 min-w-0">
          {isInline && attachTriggerBtn}
          <Tooltip content={`${permissionTip} (Ctrl+Shift+M)`} disabled={permMenuOpen}>
            <button
              type="button"
              onClick={() => setPermMenuOpen((open) => !open)}
              aria-haspopup="menu"
              aria-expanded={permMenuOpen}
              className={`inline-flex items-center gap-1.5 text-[12px] transition-colors hover:bg-hover cursor-pointer ${
                isInline ? "h-[26px] rounded-[7px] px-2" : "rounded-[var(--ui-radius-pill)] px-1.5 py-0.5"
              } ${
                permissionMode === "full"
                  ? "text-danger"
                  : permissionMode === "readOnly"
                    ? "text-accent"
                    : "text-tx-secondary hover:text-tx-primary"
              }`}
            >
              {permissionMode === "readOnly" ? (
                <Shield className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} />
              ) : (
                <ShieldAlert className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} />
              )}
              <span className="truncate">{permissionLabel}</span>
            </button>
          </Tooltip>

          {permMenuOpen && (
            <>
              <div className="fixed inset-0 z-30" onClick={() => setPermMenuOpen(false)} />
              <div
                role="menu"
                className="absolute bottom-full left-0 z-40 mb-2 w-[240px] rounded-2xl border-[0.5px] border-bd-strong bg-elevated p-1.5 text-xs dsw-shadow-popover"
              >
                {PERMISSION_OPTIONS.map((opt, idx) => {
                  const selected = permissionMode === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      role="menuitemradio"
                      aria-checked={selected}
                      onClick={() => void selectPermissionMode(opt.value)}
                      className={`flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left transition-colors ${
                        selected ? "bg-hover text-tx-primary" : "text-tx-secondary hover:bg-hover hover:text-tx-primary"
                      }`}
                    >
                      <span className="flex items-center gap-2 min-w-0">
                        <span className="w-3 shrink-0 font-mono text-[10px] text-tx-muted">{idx + 1}</span>
                        <span className={selected ? "font-medium text-tx-primary" : ""}>{t(opt.labelKey)}</span>
                      </span>
                      {selected && <Check className="h-3.5 w-3.5 shrink-0 text-accent" />}
                    </button>
                  );
                })}
              </div>
            </>
          )}

          {planMode && (
            <Tooltip content={t("plan.toggleTip")}>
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
                className="inline-flex items-center gap-1 rounded-[var(--ui-radius-pill)] bg-warning-bg px-1.5 py-0.5 text-[11px] font-medium text-warning transition-colors hover:opacity-90 disabled:opacity-40 cursor-pointer"
              >
                <Compass className="w-3 h-3" strokeWidth={1.5} />
                <span>{t("plan.badgeOn")}</span>
              </button>
            </Tooltip>
          )}

          {goalState && goalState.phase !== "complete" && (
            <Tooltip content={t("goal.toggleTip")}>
              <button
                type="button"
                disabled={isWorkspaceTrigger}
                onClick={() => {
                  const g = goalState!;
                  flashNotice(
                    `${t("goal.statusPrefix")}: ${g.objective} (${g.roundsUsed}/${g.maxGoalRounds})`
                  );
                }}
                className={`inline-flex items-center gap-1 rounded-[var(--ui-radius-pill)] px-1.5 py-0.5 text-[11px] font-medium transition-colors disabled:opacity-40 cursor-pointer ${
                  goalState.phase === "active"
                    ? "bg-accent-subtle text-accent"
                    : "bg-surface text-tx-secondary hover:bg-hover hover:text-tx-primary"
                }`}
              >
                <Target className="w-3 h-3" strokeWidth={1.5} />
                <span>
                  {`${t("goal.badge")} ${goalState.roundsUsed}/${goalState.maxGoalRounds}`}
                </span>
              </button>
            </Tooltip>
          )}

          {activeCustomRuleName && (
            <Tooltip content={t("rules.pillTip")}>
              <button
                type="button"
                onClick={() => useAppStore.getState().setActiveWorkbenchTab("rules")}
                className="inline-flex items-center gap-1 rounded-[var(--ui-radius-pill)] bg-success-bg px-1.5 py-0.5 text-[11px] font-medium text-success transition-colors hover:opacity-90 cursor-pointer"
              >
                <ShieldCheck className="w-3 h-3 shrink-0" strokeWidth={1.6} />
                <span className="max-w-[110px] truncate">{activeCustomRuleName}</span>
              </button>
            </Tooltip>
          )}
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {(hasSession || cwd) && (
            <ModelEffortSelector
              key={projectCwd || "__none__"}
              models={allModels}
              selected={displayModelObj}
              unlistedModelId={hasSelectedProvider ? activeModelId?.trim() || undefined : undefined}
              hasMultipleProviders={hasMultipleProviders}
              isScoped={isScoped}
              thinkingLevel={displayedThinkingLevel}
              thinkingOptions={visibleThinkingOptions}
              projectCwd={cwd ? projectCwd : ""}
              presetDisabled={isRunning || isCompacting}
              applyingPreset={applyingPreset}
              compactInline={isInline}
              onSelectPreset={selectPreset}
              onSelectModel={async (model) => {
                if (!hasSession && cwd) {
                  await createNewSession(cwd, model.provider, model.id, currentThinkingLevel);
                } else {
                  await setModel(model.provider, model.id);
                }
              }}
              onSelectThinking={async (level) => {
                if (!hasSession && cwd && displayModelObj) {
                  await createNewSession(
                    cwd,
                    displayModelObj.provider,
                    displayModelObj.id,
                    level
                  );
                } else {
                  await setThinkingLevel(level);
                }
              }}
              onError={(message) => flashNotice(message, true)}
            />
          )}
          {contextStats && <ContextMeter stats={contextStats} />}
        </div>
      </div>

      <ImagePreviewModal
        image={previewImage}
        onClose={() => setPreviewImage(null)}
      />
    </div>
  );
};
