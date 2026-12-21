import { openSharedImage } from "@/lib/viewTransition";
import React, { useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  Check,
  Compass,
  Eye,
  EyeOff,
  FastForward,
  Maximize2,
  Minimize2,
  Plus,
  NotebookPen,
  Paperclip,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  X,
} from "lucide-react";
import { FileTypeIcon } from "@/components/ui/FileTypeIcon";
import { ImagePreviewModal } from "@/components/ui/ImagePreviewModal";
import { toImageDataUrl } from "@/lib/imageData";
import { copyImageOnContextMenu } from "@/lib/imageClipboard";
import { Tooltip } from "@/components/ui/Tooltip";
import { useShallow } from "zustand/react/shallow";
import { useSessionLive, useSessionStore } from "@/stores/useSessionStore";
import { useConfigStore } from "@/stores/useConfigStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { useAppStore } from "@/stores/useAppStore";
import {
  filterScopedModels,
  normalizePermissionPolicy,
  type PermissionPolicy,
} from "@/lib/agentHelpers";
import { useI18n } from "@/lib/i18n";
import { getProviderDisplayName } from "@/components/settings/providerConfig";
import { clampThinkingLevel, modelThinkingLevels } from "@/lib/modelPresets";
import { replaceComposerEditor } from "@/lib/composerEditor";
import { isMotionReduced } from "@/lib/motion";
import { useComposerAutocomplete } from "@/hooks/useComposerAutocomplete";
import { useComposerAttachments } from "@/hooks/useComposerAttachments";
import { useSessionModelContext } from "@/hooks/useSessionModelContext";
import { useComposerCommands } from "@/hooks/useComposerCommands";
import { ModelEffortSelector, type ThinkingOption } from "./ModelEffortSelector";
import { useDraftShelf, DraftShelfError, HERO_DRAFT_SCOPE } from "@/stores/useDraftShelf";
import { ComposerCommandMenu } from "./ComposerCommandMenu";
import { ComputerUseStatus } from "./ComputerUseStatus";
import { computerRunInfo } from "@/lib/computerTool";
import { ComposerDraftShelf } from "./ComposerDraftShelf";
import { ComposerInput } from "./ComposerInput";
import { ComposerMetricsBar } from "./ComposerMetricsBar";
import { ComposerWidthResizeHandles } from "./ComposerWidthResizeHandles";
import { MarkdownRenderer } from "./MarkdownRenderer";
import type { ThinkingLevel } from "@/types/ipc";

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
  /** Optional header rendered inside the composer shell, attached above the input. */
  topSlot?: React.ReactNode;
}

export const Composer: React.FC<ComposerProps> = ({
  onPickWorkspace,
  variant = "inline",
  bottomTray,
  topSlot,
}) => {
  const hasSession = useSessionStore((s) => Boolean(s.current));
  const activeProvider = useSessionStore((s) => s.current?.activeProvider);
  const activeModelId = useSessionStore((s) => s.current?.activeModelId);
  const sessionId = useSessionStore((s) => s.current?.sessionId);
  const currentPlanMode = useSessionStore((s) => s.current?.planMode);
  const thinkingLevel = useSessionStore((s) => s.current?.thinkingLevel);
  const { model: activeModelObj, contextStats } = useSessionModelContext();
  const isRunning = useSessionStore((s) => s.isRunning);
  const computerRun = useSessionStore(
    useShallow((s) => {
      const current = s.current;
      const running = Boolean(current && s.isRunning && s.runningSessionId === current.sessionId);
      const record = running && current ? s.runStates[current.sessionId] : undefined;
      return computerRunInfo(
        current,
        record?.isRunning ? { ...record, ...record.live.getState() } : undefined,
        running
      );
    })
  );
  const computerTaskRunning = computerRun.active;
  const liveInlineBash = useSessionLive((s) => Boolean(s.liveInlineBash), isRunning);
  const composerMarkdownEnabled = useAppStore((s) => s.experience.composerMarkdownEnabled);
  // 正文由编辑器订阅；普通续写不需要重新渲染工具栏、模型选择器和会话指标。
  const { empty, hasText, bashMode, longOrMultiline, hasMarkdownSyntax, previewText: rawPreviewText } = useSessionStore(
    useShallow(({ composerDraft: text }) => {
      const trimmed = text.trimStart();
      const hasMarkdownSyntax = /(^|\n)(```|#{1,6}\s|>\s|[-*+]\s|\d+\.\s)/.test(text) || /\*\*[^*]+\*\*/.test(text);
      return {
        empty: !text,
        hasText: Boolean(trimmed),
        bashMode: trimmed.startsWith("!!") ? "excluded" : trimmed.startsWith("!") ? "context" : null,
        longOrMultiline: text.length > 140 || text.includes("\n"),
        hasMarkdownSyntax,
        previewText: composerMarkdownEnabled && hasMarkdownSyntax ? text : "",
      };
    })
  );
  const previewText = useDeferredValue(rawPreviewText);
  const draftAutoSaveFailed = useSessionStore((s) => s.draftAutoSaveFailed);
  const setText = useSessionStore((s) => s.setComposerDraft);
  const abortRun = useSessionStore((s) => s.abortRun);
  const setModel = useSessionStore((s) => s.setModel);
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
  // The purge switch belongs to one session: the pill must not reflect another one.
  const sessionPurge = useSessionStore((s) => s.current?.purge);
  const purgeActiveLabel = useMemo(
    () => (sessionPurge?.enabled ? t("purge.pillActive") : null),
    [sessionPurge, t]
  );

  const [notice, setNotice] = useState<{ text: string; isError: boolean } | null>(null);
  const [permMenuOpen, setPermMenuOpen] = useState(false);
  const [plusMenuOpen, setPlusMenuOpen] = useState(false);
  const [draftShelfOpen, setDraftShelfOpen] = useState(false);
  const draftScope = cwd || sessionId || HERO_DRAFT_SCOPE;
  useEffect(() => {
    setDraftShelfOpen(false);
  }, [draftScope, sessionId]);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [editorExpanded, setEditorExpanded] = useState(false);
  const metricsOpenRef = useRef(false);
  const [hoverDismissTick, setHoverDismissTick] = useState(0);

  const editorRef = useRef<HTMLDivElement>(null);
  const composingRef = useRef(false);
  const composerRootRef = useRef<HTMLDivElement>(null);
  const composerShellRef = useRef<HTMLDivElement>(null);
  const commandMenuRef = useRef<HTMLDivElement>(null);
  const plusMenuRef = useRef<HTMLDivElement>(null);
  const permMenuRef = useRef<HTMLDivElement>(null);
  const bottomBarRef = useRef<HTMLDivElement>(null);
  const leftControlsRef = useRef<HTMLDivElement>(null);
  const rightControlsRef = useRef<HTMLDivElement>(null);
  const [metricsAvailableWidth, setMetricsAvailableWidth] = useState<number | null>(null);
  // 居中空间放不下最短的上下文读数时，改用底栏正常排版，避免覆盖模型按钮。
  const centerMetrics = metricsAvailableWidth !== null && metricsAvailableWidth >= 64;
  const noticeTimerRef = useRef<number | null>(null);

  useLayoutEffect(() => {
    const bar = bottomBarRef.current;
    const left = leftControlsRef.current;
    const right = rightControlsRef.current;
    if (!hasSession || !bar || !left || !right) {
      setMetricsAvailableWidth(null);
      return;
    }
    const measure = () => {
      const barRect = bar.getBoundingClientRect();
      const leftRect = left.getBoundingClientRect();
      const rightRect = right.getBoundingClientRect();
      const center = barRect.left + barRect.width / 2;
      const clearance = 8;
      const half = Math.max(
        0,
        Math.min(center - leftRect.right - clearance, rightRect.left - clearance - center)
      );
      const width = Math.max(0, Math.floor(half * 2));
      setMetricsAvailableWidth((prev) => (prev === width ? prev : width));
    };
    measure();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", measure);
      return () => window.removeEventListener("resize", measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(bar);
    observer.observe(left);
    observer.observe(right);
    return () => observer.disconnect();
  }, [hasSession]);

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
        { permissionMode: nextPerm },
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
      if (useAppStore.getState().activeMainView !== "chat") return;
      if (event.isComposing || event.keyCode === 229) return;
      const togglePermission = (event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey && event.key.toLowerCase() === "m";
      if (!togglePermission && !permMenuOpen && !plusMenuOpen) return;
      const targetEl = event.target as HTMLElement | null;
      if (targetEl?.closest(".xterm")) return;
      if (document.querySelector('[aria-modal="true"]')) return;

      if (togglePermission) {
        event.preventDefault();
        setPlusMenuOpen(false);
        setDraftShelfOpen(false);
        setPermMenuOpen((open) => !open);
        return;
      }

      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setPermMenuOpen(false);
        setPlusMenuOpen(false);
        return;
      }
      if (!permMenuOpen) return;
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
  }, [permMenuOpen, plusMenuOpen, bundle?.globalSettings, cwd]);

  const {
    acItems,
    commandPreview,
    acIndex,
    setAcIndex,
    acTrigger,
    setAcTrigger,
    suppressSlashAcRef,
    acItemRefs,
    applyAutocomplete,
  } = useComposerAutocomplete({
    setText,
    cwd,
    resources,
    editorRef,
    t,
  });

  const {
    images,
    setImages,
    previewGallery,
    setPreviewGallery,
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
    if (!plusMenuOpen && !permMenuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (plusMenuOpen && plusMenuRef.current && !plusMenuRef.current.contains(target)) {
        setPlusMenuOpen(false);
      }
      if (permMenuOpen && permMenuRef.current && !permMenuRef.current.contains(target)) {
        setPermMenuOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [plusMenuOpen, permMenuOpen]);

  useEffect(() => {
    if (!acTrigger) return;
    const onDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!composerRootRef.current?.contains(target) && !commandMenuRef.current?.contains(target)) {
        setAcTrigger(null);
      }
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [acTrigger, setAcTrigger]);

  const {
    queueMode,
    setQueueMode,
    handleSubmit,
    handleKeyDown,
  } = useComposerCommands({
    setText,
    images,
    permissionLabel,
    onPickWorkspace,
    flashNotice,
    acTrigger,
    acVisible: !draftShelfOpen,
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

  const hasMultipleProviders = useMemo(
    () => new Set(allModels.map((model) => model.provider)).size > 1,
    [allModels]
  );
  const providerNames = useMemo(
    () => new Map((bundle?.resolvedProviders ?? []).map((provider) => [
      provider.id,
      getProviderDisplayName(provider, bundle?.modelsConfig.providers[provider.id]?.name),
    ])),
    [bundle?.resolvedProviders, bundle?.modelsConfig.providers]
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

  const inlineBashRunning = isRunning && liveInlineBash;
  const inlineBashMode = isRunning ? null : bashMode;

  const planMode = currentPlanMode ?? draftPlanMode;
  const isWorkspaceTrigger = !cwd;
  const hasDraft = hasText || images.length > 0;
  const moveDraft = (id?: string) => {
    try {
      const shelf = useDraftShelf.getState();
      const current = { text: useSessionStore.getState().composerDraft, images };
      const restored = id ? shelf.take(draftScope, id, current) : undefined;
      if (id && !restored) return;
      if (!id) shelf.save(draftScope, current);
      setText(restored?.text ?? "");
      setImages(restored?.images ?? []);
      setAcTrigger(null);
      setPlusMenuOpen(false);
      setDraftShelfOpen(false);
      editorRef.current?.focus();
      if (restored && hasDraft) flashNotice(t("composer.draftSwapped"));
    } catch (cause) {
      const message = cause instanceof DraftShelfError && cause.reason === "too-large"
        ? t("composer.draftTooLarge")
        : t("composer.draftStorageError");
      if (id) return message;
      flashNotice(message, true);
    }
  };
  const showStopButton = isRunning && (!hasDraft || inlineBashRunning || computerTaskRunning);
  const showSendButton = !showStopButton || (computerTaskRunning && hasDraft);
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

  const setExperiencePrefs = useAppStore((s) => s.setExperiencePrefs);
  const effectiveVariant = isWorkspaceTrigger ? "card" : variant;
  const isInline = effectiveVariant === "inline";
  const composerGlowEnabled = !isWorkspaceTrigger && !planMode;

  useEffect(() => {
    if (!composerGlowEnabled || isRunning) {
      delete composerShellRef.current?.dataset.glowActive;
    }
  }, [composerGlowEnabled, isRunning]);

  const markdownPreviewStrip = previewText && (
    <div className="pragent-draft-preview mb-1.5 overflow-y-auto overscroll-contain rounded-[var(--ui-radius-card)] border border-bd-subtle bg-surface px-3 py-2 text-[12.5px]">
      <MarkdownRenderer content={previewText} />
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
    <div ref={plusMenuRef} className="relative inline-flex shrink-0">
      <Tooltip content={t("composer.actionsMenu")} disabled={plusMenuOpen} wrapperClassName="inline-flex shrink-0">
        <button
          type="button"
          disabled={isWorkspaceTrigger}
          aria-haspopup="menu"
          aria-expanded={plusMenuOpen}
          onClick={(e) => {
            e.stopPropagation();
            setPermMenuOpen(false);
            setPlusMenuOpen((open) => !open);
          }}
          className="pragent-composer-pill grid h-7 w-7 shrink-0 cursor-pointer place-items-center p-0 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent disabled:opacity-40"
          aria-label={t("composer.actionsMenu")}
        >
          <Plus
            className={`w-4 h-4 transition-transform duration-150 ${plusMenuOpen ? "rotate-45" : ""}`}
            strokeWidth={1.75}
          />
        </button>
      </Tooltip>

      {plusMenuOpen && (
          <div
            role="menu"
            onClick={(e) => e.stopPropagation()}
            className="dsw-composer-menu pragent-animate-popover absolute bottom-full left-0 z-40 mb-2 w-[244px] max-w-[100cqw] text-xs"
          >
            <button
              type="button"
              role="menuitem"
              disabled={!cwd}
              onClick={() => {
                setPlusMenuOpen(false);
                const text = useSessionStore.getState().composerDraft;
                const next = !text
                  ? "@"
                  : /\s$/.test(text)
                    ? `${text}@`
                    : `${text} @`;
                setText(next);
                requestAnimationFrame(() => {
                  const ed = editorRef.current;
                  if (ed) {
                    ed.focus();
                    replaceComposerEditor(ed, next, next.length);
                  }
                });
              }}
              className="dsw-composer-menu-item cursor-pointer disabled:opacity-40"
            >
              <span className="dsw-composer-menu-main">
                <span className="dsw-composer-menu-icon">
                  <Paperclip className="h-3.5 w-3.5" strokeWidth={1.6} />
                </span>
                <span className="truncate">{t("composer.attach")}</span>
              </span>
              <kbd className="dsw-composer-menu-kbd">@</kbd>
            </button>

            <button type="button" role="menuitem" disabled={!hasDraft} onClick={() => moveDraft()}
              className="dsw-composer-menu-item cursor-pointer disabled:opacity-40">
              <span className="dsw-composer-menu-main"><span className="dsw-composer-menu-icon"><NotebookPen className="h-3.5 w-3.5" /></span>{t("composer.saveDraft")}</span>
            </button>
            <div className="dsw-composer-menu-sep" role="separator" />

            <button
              type="button"
              role="menuitemcheckbox"
              aria-checked={planMode}
              onClick={async () => {
                setPlusMenuOpen(false);
                try {
                  const next = await togglePlanMode();
                  flashNotice(next ? t("plan.enabledNotice") : t("plan.disabledNotice"));
                } catch (err) {
                  flashNotice(String(err), true);
                }
              }}
              className="dsw-composer-menu-item cursor-pointer"
              data-tone={planMode ? "warning" : undefined}
            >
              <span className="dsw-composer-menu-main">
                <span className="dsw-composer-menu-icon">
                  <Compass className="h-3.5 w-3.5" strokeWidth={1.6} />
                </span>
                <span className="truncate font-medium">{t("composer.planModeMenu")}</span>
              </span>
              <span className="flex shrink-0 items-center gap-1.5">
                <kbd className="dsw-composer-menu-kbd">Shift+Tab</kbd>
                {planMode && <Check className="h-3.5 w-3.5 text-warning" />}
              </span>
            </button>

          </div>
      )}
    </div>
  );

  const imageRail = images.length > 0 && (
    <div className="dsh-attachment-rail flex gap-3 overflow-x-auto overscroll-x-contain border-b border-bd-divider px-4 py-3">
      {images.map((im, idx) => {
        const sig = `${im.mimeType}:${im.name ?? ""}:${im.data.length}:${im.data.slice(0, 24)}`;
        const dupRank = images.slice(0, idx).filter(
          (prev) => `${prev.mimeType}:${prev.name ?? ""}:${prev.data.length}:${prev.data.slice(0, 24)}` === sig
        ).length;
        return (
        <div key={`${sig}#${dupRank}`} className="relative shrink-0">
          <Tooltip content={t("composer.previewImage")}>
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                openSharedImage(event.currentTarget, () => setPreviewGallery({ images, index: idx }));
              }}
              aria-label={t("composer.previewImage")}
              className={`pragent-attachment-preview flex cursor-zoom-in flex-col overflow-hidden ${isInline ? "w-[88px]" : "w-[76px]"}`}
            >
              <img
                src={toImageDataUrl(im)}
                alt={im.name || "image"}
                onContextMenu={copyImageOnContextMenu}
                className={`w-full object-contain ${isInline ? "h-[56px]" : "h-[46px]"}`}
              />
              <span
                aria-hidden="true"
                className="w-full truncate border-t border-bd-divider px-1 text-center text-[11px] font-medium leading-[19px]"
              >
                {im.name || (im.mimeType.split("/")[1] || "img").toUpperCase()}
              </span>
            </button>
          </Tooltip>
          <Tooltip content={t("composer.removeImage")}>
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                setImages(images.filter((_, i) => i !== idx));
              }}
              className="pragent-attachment-remove absolute grid size-[24px] cursor-pointer place-items-center rounded-full border"
              aria-label={t("composer.removeImage")}
            >
              <X className="size-[13px]" />
            </button>
          </Tooltip>
        </div>
        );
      })}
    </div>
  );

  const statusFeedback = (unavailableModel || notice || inlineBashMode || draftAutoSaveFailed) && (
    <div className="flex flex-col gap-1 px-1 pb-1">
      {draftAutoSaveFailed && (
        <p role="status" className="break-words text-[11px] text-warning">
          {t("composer.draftAutoSaveFailed")}
        </p>
      )}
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
      {isRunning && hasDraft && !inlineBashRunning && (
        <div role="radiogroup" aria-label={t("composer.sendTip")} className="pragent-send-mode inline-flex h-7 items-stretch rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-surface p-px text-[11px]">
          <Tooltip content={t("composer.steerTip")}>
            <button
              type="button"
              aria-pressed={queueMode === "steer"}
              onClick={() => setQueueMode("steer")}
              className="cursor-pointer"
            >
              {t("composer.steerLabel")}
            </button>
          </Tooltip>
          <Tooltip content={t("composer.followUpTip")}>
            <button
              type="button"
              aria-pressed={queueMode === "followUp"}
              onClick={() => setQueueMode("followUp")}
              className="cursor-pointer"
            >
              {t("composer.followUpLabel")}
            </button>
          </Tooltip>
        </div>
      )}

      {showSendButton && (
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
            disabled={!cwd || !hasDraft}
            onMouseDown={(e) => {
              // 发送按钮会被停止按钮替换。保留编辑焦点，输入法仍在组词时让浏览器先完成上屏。
              if (e.button === 0 && !composingRef.current && document.activeElement === editorRef.current) {
                e.preventDefault();
              }
            }}
            onClick={(e) => {
              e.stopPropagation();
              void handleSubmit();
            }}
            className={`grid h-7 w-7 shrink-0 place-items-center rounded-full ${
              hasDraft && cwd
                ? "pragent-send-btn cursor-pointer"
                : "pragent-send-btn-idle cursor-default"
            }`}
            aria-label={t("composer.sendTip")}
          >
            {isRunning ? (
              <FastForward className="w-3.5 h-3.5" strokeWidth={2.1} />
            ) : (
              <ArrowUp className="w-[15px] h-[15px]" strokeWidth={2.2} />
            )}
          </button>
        </Tooltip>
      )}
      {showStopButton && (
        <Tooltip content={t("composer.stop")}>
          <button
            type="button"
            onClick={() => {
              void abortRun().catch((err) => flashNotice(String(err), true));
            }}
            className="pragent-stop-btn grid h-7 w-7 shrink-0 cursor-pointer place-items-center rounded-full"
            aria-label={t("composer.stop")}
          >
            <span aria-hidden="true" className="pragent-stop-ring" />
            <span aria-hidden="true" className="pragent-stop-core" />
            <span aria-hidden="true" className="pragent-stop-glyph" />
          </button>
        </Tooltip>
      )}
    </div>
  );

  const acOpen = !draftShelfOpen && Boolean(acTrigger && acItems.length > 0);
  const acListId = isInline ? "composer-ac-listbox-inline" : "composer-ac-listbox-card";
  const acOptionId = (id: string) => `${acListId}-${id}`;
  const showEditorTools =
    !isWorkspaceTrigger && (editorExpanded || longOrMultiline || hasMarkdownSyntax);
  const anyMenuOpen = draftShelfOpen || acOpen || plusMenuOpen || permMenuOpen || modelMenuOpen;

  useEffect(() => {
    if (acOpen) {
      setPlusMenuOpen(false);
      setPermMenuOpen(false);
    }
  }, [acOpen]);

  useEffect(() => {
    if (empty) setEditorExpanded(false);
  }, [empty]);

  const composerEditorNode = (
    <ComposerInput
      key={cwd || "__none__"}
      editorRef={editorRef}
      disabled={isWorkspaceTrigger}
      expanded={editorExpanded}
      commandPreview={commandPreview}
      ariaExpanded={acOpen || undefined}
      ariaControls={acOpen ? acListId : undefined}
      ariaActiveDescendant={acOpen && acItems[acIndex] ? acOptionId(acItems[acIndex].id) : undefined}
      onChange={(value) => {
        suppressSlashAcRef.current = false;
        if (metricsOpenRef.current) setHoverDismissTick((n) => n + 1);
        setText(value);
      }}
      onKeyDown={(event) => {
        handlePasteShortcut(event);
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
    <div ref={composerRootRef} className="pragent-composer-root relative w-full">
      {/* Slash / File Autocomplete Popover */}
      {acOpen && acTrigger === "slash" && (
        <ComposerCommandMenu
          anchor={composerRootRef}
          panelRef={commandMenuRef}
          listId={acListId}
          items={acItems}
          activeIndex={acIndex}
          onSelect={applyAutocomplete}
        />
      )}
      {acOpen && acTrigger === "at" && (
        <div
          id={acListId}
          role="listbox"
          aria-label={t("composer.autocompleteLabel")}
          className="pragent-file-options absolute left-0 right-0 z-30 mb-2 overflow-y-auto overscroll-contain p-1.5 dsw-shadow-popover"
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
              className="pragent-command-option relative flex min-h-[32px] w-full cursor-pointer items-center gap-2 px-3 py-1.5 text-left"
            >
              <FileTypeIcon filename={it.label} size={14} />
              <span className="min-w-0 wrap-anywhere font-mono text-[12px] font-medium leading-[18px]">{it.label}</span>
              {it.description && (
                <span className="truncate text-tx-tertiary text-[11px]">{it.description}</span>
              )}
            </button>
          ))}
        </div>
      )}

      {hiddenFileInput}

      {isInline && markdownPreviewStrip}
      {statusFeedback}
      <div className={`flex flex-col ${!isInline && bottomTray ? "pragent-hero-composer" : ""}`}>
        <div
          ref={composerShellRef}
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
          data-plan-mode={planMode && !isWorkspaceTrigger ? "true" : undefined}
          data-composer-glow={composerGlowEnabled ? "true" : undefined}
          data-running={isRunning && !isWorkspaceTrigger ? "true" : undefined}
          data-has-tray={!isInline && bottomTray ? "true" : undefined}
          onPointerMove={(event) => {
            if (event.pointerType !== "mouse" || !composerGlowEnabled || isMotionReduced()) return;
            const bounds = event.currentTarget.getBoundingClientRect();
            if (bounds.width <= 0 || bounds.height <= 0) return;
            const x = Math.max(0, Math.min(100, ((event.clientX - bounds.left) / bounds.width) * 100));
            const y = Math.max(0, Math.min(100, ((event.clientY - bounds.top) / bounds.height) * 100));
            event.currentTarget.style.setProperty("--composer-glow-x", `${x.toFixed(1)}%`);
            event.currentTarget.style.setProperty("--composer-glow-y", `${y.toFixed(1)}%`);
            event.currentTarget.dataset.glowActive = "true";
          }}
          onPointerLeave={(event) => {
            delete event.currentTarget.dataset.glowActive;
          }}
          className={`pragent-composer-shell group/composer dsw-shadow-composer relative has-[[role=tooltip]]:z-20 has-[[role=menu]]:z-40 has-[[role=listbox]]:z-40 flex flex-col bg-composer ${
            isInline
              ? "rounded-[var(--ui-radius-composer)]"
              : bottomTray
                ? "rounded-t-[var(--ui-radius-hero-composer)] rounded-b-none"
                : "rounded-[var(--ui-radius-hero-composer)]"
          } ${
            isWorkspaceTrigger
              ? "cursor-pointer border border-dashed border-bd-strong hover:border-accent"
              : planMode
                ? "border border-warning/60 shadow-[inset_0_1px_0_color-mix(in_srgb,var(--ui-warning)_24%,transparent),0_2px_14px_color-mix(in_srgb,var(--ui-warning)_12%,transparent)]"
                : "border border-bd-strong/90 focus-within:border-accent/65"
          }`}
        >
          {composerGlowEnabled && isRunning && (
            <span aria-hidden="true" className="pragent-composer-beam" />
          )}
          {planMode && !isWorkspaceTrigger && (
            <span aria-hidden="true" className="pragent-plan-brackets pointer-events-none" />
          )}
          {topSlot}
          <ComputerUseStatus permissionMode={permissionMode} planMode={planMode} run={computerRun} />
          {imageRail}
          <div
            data-composer-box="true"
            onCompositionStart={() => { composingRef.current = true; }}
            onCompositionEnd={() => { composingRef.current = false; }}
            className={`relative flex items-start gap-2 pl-4 ${
              isInline ? "pt-3 pb-2" : "pt-4 pb-3"
            } ${showEditorTools ? "pr-2.5" : "pr-4"}`}
          >
            {composerEditorNode}
            {showEditorTools && (
              <div className="pragent-draft-tools flex shrink-0 items-center gap-0.5">
                {isInline && hasMarkdownSyntax && (
                  <Tooltip content={t("composer.previewMarkdown")}>
                    <button
                      type="button"
                      aria-pressed={composerMarkdownEnabled}
                      onClick={(e) => {
                        e.stopPropagation();
                        setExperiencePrefs({ composerMarkdownEnabled: !composerMarkdownEnabled });
                        editorRef.current?.focus();
                      }}
                      aria-label={t("composer.previewMarkdown")}
                      className="grid size-[24px] cursor-pointer place-items-center rounded-[var(--ui-radius-pill)] transition-colors"
                    >
                      {composerMarkdownEnabled ? (
                        <Eye className="h-3 w-3" strokeWidth={1.75} />
                      ) : (
                        <EyeOff className="h-3 w-3" strokeWidth={1.75} />
                      )}
                    </button>
                  </Tooltip>
                )}
                <Tooltip content={t(editorExpanded ? "composer.collapseEditor" : "composer.expandEditor")}>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setEditorExpanded((prev) => !prev);
                      editorRef.current?.focus();
                    }}
                    aria-label={t(editorExpanded ? "composer.collapseEditor" : "composer.expandEditor")}
                    className="grid size-[24px] cursor-pointer place-items-center rounded-[var(--ui-radius-pill)] transition-colors"
                  >
                    {editorExpanded ? (
                      <Minimize2 className="h-3 w-3" strokeWidth={1.75} />
                    ) : (
                      <Maximize2 className="h-3 w-3" strokeWidth={1.75} />
                    )}
                  </button>
                </Tooltip>
                {!empty && (
                  <Tooltip content={t("composer.clearDraft")}>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setText("");
                        setEditorExpanded(false);
                        editorRef.current?.focus();
                      }}
                      aria-label={t("composer.clearDraft")}
                      className="grid size-[24px] cursor-pointer place-items-center rounded-[var(--ui-radius-pill)] transition-colors"
                    >
                      <X className="h-3 w-3" strokeWidth={1.75} />
                    </button>
                  </Tooltip>
                )}
              </div>
            )}
          </div>

          {/* Integrated Bottom Controls Bar */}
          <div
            ref={bottomBarRef}
            className={`@container relative flex flex-wrap items-center justify-between gap-2 text-[12px] ${
              isInline ? "px-3 pb-2.5 pt-0.5" : "px-3 pb-3 pt-1"
            }`}
          >
            <div ref={leftControlsRef} className="relative flex max-w-full flex-wrap items-center gap-1.5 shrink-0 min-w-0">
              {attachTriggerBtn}
              <span aria-hidden="true" className="mx-0.5 h-3.5 w-px bg-bd-divider shrink-0" />
              <div ref={permMenuRef} className="relative inline-flex shrink-0 @max-[304px]:static">
              <Tooltip content={`${permissionTip} (Ctrl+Shift+M)`} disabled={permMenuOpen}>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setPlusMenuOpen(false);
                    setPermMenuOpen((open) => !open);
                  }}
                  aria-haspopup="menu"
                  aria-expanded={permMenuOpen}
                  data-tone={
                    permissionMode === "full"
                      ? "danger"
                      : permissionMode === "readOnly"
                        ? "accent"
                        : undefined
                  }
                  className="pragent-composer-pill inline-flex h-7 items-center gap-1.5 px-2.5 text-[11.5px] font-medium leading-4 cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent"
                >
                  {permissionMode === "readOnly" ? (
                    <Shield className="w-3.5 h-3.5 shrink-0" strokeWidth={1.6} />
                  ) : (
                    <ShieldAlert className="w-3.5 h-3.5 shrink-0" strokeWidth={1.6} />
                  )}
                  <span className="truncate">{permissionLabel}</span>
                </button>
              </Tooltip>

              {permMenuOpen && (
                  <div
                    role="menu"
                    onClick={(e) => e.stopPropagation()}
                    className="dsw-composer-menu pragent-animate-popover absolute bottom-full left-0 z-40 mb-2 w-[248px] max-w-[100cqw] text-xs"
                  >
                    <div className="dsw-composer-menu-head">
                      <span>{t("composer.permissionMenuTitle")}</span>
                      <span className="dsw-composer-menu-kbd">1–3</span>
                    </div>
                    {PERMISSION_OPTIONS.map((opt, idx) => {
                      const selected = permissionMode === opt.value;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          role="menuitemradio"
                          aria-checked={selected}
                          onClick={() => void selectPermissionMode(opt.value)}
                          data-selected={selected || undefined}
                          className="dsw-composer-menu-item cursor-pointer"
                        >
                          <span className="dsw-composer-menu-main">
                            <kbd className="dsw-composer-menu-kbd dsw-composer-menu-key">
                              {idx + 1}
                            </kbd>
                            <span className={selected ? "font-medium text-tx-primary" : ""}>
                              {t(opt.labelKey)}
                            </span>
                          </span>
                          {selected && <Check className="h-3.5 w-3.5 shrink-0 text-accent" />}
                        </button>
                      );
                    })}
                  </div>
              )}
              </div>

              {!isWorkspaceTrigger && (
                <ComposerDraftShelf
                  scope={draftScope}
                  open={draftShelfOpen}
                  composer={composerRootRef}
                  setOpen={setDraftShelfOpen}
                  restore={moveDraft}
                />
              )}

              {planMode && (
                <Tooltip content={t("plan.toggleTip")}>
                  <button
                    type="button"
                    disabled={isWorkspaceTrigger}
                    onClick={async (e) => {
                      e.stopPropagation();
                      try {
                        const next = await togglePlanMode();
                        flashNotice(next ? t("plan.enabledNotice") : t("plan.disabledNotice"));
                      } catch (err) {
                        flashNotice(String(err), true);
                      }
                    }}
                    className="pragent-composer-pill pragent-plan-mode-pill inline-flex h-7 items-center gap-1.5 px-2.5 text-[11.5px] font-medium leading-4 disabled:opacity-40 cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent"
                  >
                    <Compass className="w-3.5 h-3.5" strokeWidth={1.6} />
                    <span>{t("plan.badgeOn")}</span>
                  </button>
                </Tooltip>
              )}

              {purgeActiveLabel && (
                <Tooltip content={t("purge.pillTip")}>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      useAppStore.getState().setSessionSettingsOpen(true);
                    }}
                    className="inline-flex h-7 min-h-[var(--ui-control-h-sm)] items-center gap-1 rounded-[var(--ui-radius-pill)] border-[0.5px] border-success/30 bg-success-bg/75 px-2 text-[11.5px] font-medium text-success transition-colors hover:bg-success-bg cursor-pointer"
                  >
                    <ShieldCheck className="w-3.5 h-3.5 shrink-0" strokeWidth={1.6} />
                    <span className="max-w-[110px] truncate">{purgeActiveLabel}</span>
                  </button>
                </Tooltip>
              )}
            </div>

            {hasSession && (
              <ComposerMetricsBar
                className={centerMetrics ? "absolute left-1/2 z-10 -translate-x-1/2" : "ml-auto shrink-0"}
                style={{ width: centerMetrics ? metricsAvailableWidth : 64 }}
                contextStats={contextStats}
                model={displayModelObj}
                unlistedModelId={hasSelectedProvider ? activeModelId?.trim() || undefined : undefined}
                thinkingLevel={displayedThinkingLevel}
                thinkingOptions={visibleThinkingOptions}
                suppressed={anyMenuOpen}
                dismissSignal={hoverDismissTick}
                onPopoverOpenChange={(open) => {
                  metricsOpenRef.current = open;
                  if (open) {
                    setPlusMenuOpen(false);
                    setPermMenuOpen(false);
                  }
                }}
              />
            )}

            <div ref={rightControlsRef} className="pragent-composer-actions relative ml-auto flex max-w-full items-center gap-1.5 shrink-0">
              {(hasSession || cwd) && (
                <ModelEffortSelector
                  key={`${projectCwd ?? ""}:${sessionId ?? ""}`}
                  models={allModels}
                  selected={displayModelObj}
                  unlistedModelId={hasSelectedProvider ? activeModelId?.trim() || undefined : undefined}
                  hasMultipleProviders={hasMultipleProviders}
                  providerNames={providerNames}
                  isScoped={isScoped}
                  thinkingLevel={displayedThinkingLevel}
                  thinkingOptions={visibleThinkingOptions}
                  suppressed={draftShelfOpen || acOpen || plusMenuOpen || permMenuOpen}
                  onOpenChange={(open) => {
                    setModelMenuOpen(open);
                    if (open) {
                      setPlusMenuOpen(false);
                      setPermMenuOpen(false);
                    }
                  }}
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
              {actionControls}
            </div>
          </div>
          <ComposerWidthResizeHandles rootRef={composerRootRef} shellRef={composerShellRef} />
        </div>
        {!isInline && bottomTray}
      </div>

      <ImagePreviewModal
        gallery={
          previewGallery
            ? {
                items: previewGallery.images,
                index: previewGallery.index,
                onIndexChange: (index) =>
                  setPreviewGallery((prev) => (prev ? { ...prev, index } : prev)),
              }
            : null
        }
        onClose={() => setPreviewGallery(null)}
      />
    </div>
  );
};
