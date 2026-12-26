import { openSharedImage } from "@/lib/viewTransition";
import React, { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  Check,
  ChevronDown,
  Compass,
  Eye,
  EyeOff,
  FastForward,
  Maximize2,
  Minimize2,
  Plus,
  ShieldCheck,
  ShieldAlert,
  NotebookPen,
  Paperclip,
  Terminal,
  X,
  type LucideIcon,
} from "lucide-react";
import { FileTypeIcon } from "@/components/ui/FileTypeIcon";
import { ImagePreviewModal } from "@/components/ui/ImagePreviewModal";
import { toImageDataUrl } from "@/lib/imageData";
import { copyImageOnContextMenu } from "@/lib/imageClipboard";
import { Tooltip } from "@/components/ui/Tooltip";
import { useDelayedPresence } from "@/hooks/useDelayedPresence";
import { useShallow } from "zustand/react/shallow";
import { useSessionLive, useSessionStore } from "@/stores/useSessionStore";
import { useConfigStore } from "@/stores/useConfigStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { useAppStore } from "@/stores/useAppStore";
import { filterScopedModels } from "@/lib/agentHelpers";
import { appToast } from "@/lib/toast";
import { HERO_DRAFT_KEY } from "@/lib/draftPersistence";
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
import { computerRunInfo } from "@/lib/computerTool";
import { ComposerDraftShelf } from "./ComposerDraftShelf";
import { ComposerInput } from "./ComposerInput";
import { ComposerMetricsBar } from "./ComposerMetricsBar";
import { ComposerWidthResizeHandles } from "./ComposerWidthResizeHandles";
import { MarkdownRenderer } from "./MarkdownRenderer";
import type { PermissionMode, ThinkingLevel } from "@/types/ipc";

const THINKING_EFFORT_KEYS: Readonly<Record<ThinkingLevel,
  | "composer.effort.off"
  | "composer.effort.minimal"
  | "composer.effort.low"
  | "composer.effort.medium"
  | "composer.effort.high"
  | "composer.effort.xhigh"
  | "composer.effort.max">> = {
  off: "composer.effort.off",
  minimal: "composer.effort.minimal",
  low: "composer.effort.low",
  medium: "composer.effort.medium",
  high: "composer.effort.high",
  xhigh: "composer.effort.xhigh",
  max: "composer.effort.max",
};

const PERMISSION_OPTIONS: ReadonlyArray<{
  mode: PermissionMode;
  labelKey: "composer.permissionFull" | "composer.permissionConfirm" | "composer.permissionReadOnly";
  icon: LucideIcon;
}> = [
  { mode: "full", labelKey: "composer.permissionFull", icon: ShieldCheck },
  { mode: "confirm", labelKey: "composer.permissionConfirm", icon: ShieldAlert },
  { mode: "readOnly", labelKey: "composer.permissionReadOnly", icon: EyeOff },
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
  const permissionMode = useSessionStore((s) => s.current?.permissionMode ?? "full");
  const setPermissionMode = useSessionStore((s) => s.setPermissionMode);
  const PermissionIcon = PERMISSION_OPTIONS.find(({ mode }) => mode === permissionMode)?.icon ?? ShieldCheck;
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
  const lastProvider = useAppStore((s) => s.lastProvider);
  const lastModelId = useAppStore((s) => s.lastModelId);
  const lastThinkingLevel = useAppStore((s) => s.lastThinkingLevel);
  const cwd = useWorkspaceStore((s) => s.cwd);
  const projectCwd = useWorkspaceStore((s) => s.projectCwd);
  const { t } = useI18n();

  const [notice, setNotice] = useState<{ text: string; isError: boolean } | null>(null);
  const [plusMenuOpen, setPlusMenuOpen] = useState(false);
  const plusMenuPresence = useDelayedPresence(plusMenuOpen);
  const [draftShelfOpen, setDraftShelfOpen] = useState(false);
  const draftScope = cwd || sessionId || HERO_DRAFT_SCOPE;
  useEffect(() => {
    setDraftShelfOpen(false);
  }, [draftScope, sessionId]);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [permissionMenuOpen, setPermissionMenuOpen] = useState(false);
  const permissionMenuPresence = useDelayedPresence(permissionMenuOpen);
  const [permissionSavingSessionId, setPermissionSavingSessionId] = useState<string | null>(null);
  const [editorExpanded, setEditorExpanded] = useState(false);
  const metricsOpenRef = useRef(false);
  const [hoverDismissTick, setHoverDismissTick] = useState(0);

  const editorRef = useRef<HTMLDivElement>(null);
  const composingRef = useRef(false);
  const composerRootRef = useRef<HTMLDivElement>(null);
  const composerShellRef = useRef<HTMLDivElement>(null);
  const commandMenuRef = useRef<HTMLDivElement>(null);
  const plusMenuRef = useRef<HTMLDivElement>(null);
  const permissionMenuRef = useRef<HTMLDivElement>(null);
  const permissionTriggerRef = useRef<HTMLButtonElement>(null);
  const permissionItemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const bottomBarRef = useRef<HTMLDivElement>(null);
  const leftControlsRef = useRef<HTMLDivElement>(null);
  const rightControlsRef = useRef<HTMLDivElement>(null);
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

  function clearDraftText() {
    const { composerDraft, current } = useSessionStore.getState();
    if (!composerDraft || current?.sessionId !== sessionId) return;
    const key = sessionId ?? HERO_DRAFT_KEY;
    setText("");
    setEditorExpanded(false);
    editorRef.current?.focus();
    appToast.info(t("composer.clearedText"), {
      durationMs: 6500,
      action: {
        label: t("common.undo"),
        onClick: () => {
          const state = useSessionStore.getState();
          const draft = state.draftsBySession[key];
          // 已删除或已转移到新会话的草稿不可重建。
          if (!draft) {
            appToast.warning(t("composer.undoUnavailable"));
            return;
          }
          const text = draft.text ? `${draft.text}\n${composerDraft}` : composerDraft;
          if (state.current?.sessionId === sessionId) {
            state.setComposerDraft(text);
            editorRef.current?.focus();
          } else {
            useSessionStore.setState({ draftsBySession: { ...state.draftsBySession, [key]: { ...draft, text } } });
            appToast.info(t("composer.restoredElsewhere"));
          }
        },
      },
    });
  }

  const closePermissionMenu = useCallback((restoreFocus = false) => {
    setPermissionMenuOpen(false);
    if (restoreFocus) {
      requestAnimationFrame(() => permissionTriggerRef.current?.focus());
    }
  }, []);

  useEffect(() => {
    closePermissionMenu();
    permissionItemRefs.current = [];
  }, [sessionId, closePermissionMenu]);

  useEffect(() => {
    if (!plusMenuOpen) return;
    const onGlobalKeyDown = (event: KeyboardEvent) => {
      if (useAppStore.getState().activeMainView !== "chat") return;
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key !== "Escape") return;
      const targetEl = event.target as HTMLElement | null;
      if (targetEl?.closest(".xterm")) return;
      if (document.querySelector('[aria-modal="true"]')) return;
      event.preventDefault();
      event.stopPropagation();
      setPlusMenuOpen(false);
    };
    window.addEventListener("keydown", onGlobalKeyDown, true);
    return () => window.removeEventListener("keydown", onGlobalKeyDown, true);
  }, [plusMenuOpen]);

  useEffect(() => {
    if (!permissionMenuOpen) return;
    const onGlobalKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229 || event.key !== "Escape") return;
      if (document.querySelector('[aria-modal="true"]')) return;
      event.preventDefault();
      closePermissionMenu(true);
    };
    const onPointerDown = (event: PointerEvent) => {
      if (!permissionMenuRef.current?.contains(event.target as Node | null)) {
        setPermissionMenuOpen(false);
      }
    };
    window.addEventListener("keydown", onGlobalKeyDown, true);
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onGlobalKeyDown, true);
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [permissionMenuOpen, closePermissionMenu]);

  useEffect(() => {
    if (!permissionMenuOpen) return;
    const index = PERMISSION_OPTIONS.findIndex(({ mode }) => mode === permissionMode);
    requestAnimationFrame(() => permissionItemRefs.current[index >= 0 ? index : 0]?.focus());
  }, [permissionMenuOpen, permissionMode]);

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
    if (!plusMenuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (plusMenuRef.current && !plusMenuRef.current.contains(target)) {
        setPlusMenuOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [plusMenuOpen]);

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
    submissionBlocked: permissionSavingSessionId === sessionId,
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
  const visibleThinkingOptions = useMemo<ThinkingOption[]>(
    () =>
      thinkingLevels.map((value) => ({
        value,
        label: t(THINKING_EFFORT_KEYS[value]),
      })),
    [t, thinkingLevels],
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
            if (!plusMenuOpen) {
              closePermissionMenu();
              setModelMenuOpen(false);
            }
            setPlusMenuOpen(!plusMenuOpen);
          }}
          className="pragent-composer-pill grid h-7 w-7 shrink-0 cursor-pointer place-items-center p-0 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent disabled:opacity-40"
          aria-label={t("composer.actionsMenu")}
        >
          <Plus
            className={`w-4 h-4 transition-transform duration-[var(--ui-dur-snap)] ease-[var(--ui-ease-out)] ${plusMenuOpen ? "rotate-45" : ""}`}
            strokeWidth={1.75}
          />
        </button>
      </Tooltip>

      {plusMenuPresence.mounted && (
          <div
            role="menu"
            data-state={plusMenuPresence.state}
            inert={!plusMenuOpen || undefined}
            onClick={(e) => e.stopPropagation()}
            className="dsw-composer-menu pragent-animate-popover absolute bottom-full left-0 z-40 mb-2 text-xs"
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
    <div
      className={`dsh-attachment-rail flex gap-2 overflow-x-auto overscroll-x-contain border-b border-bd-divider px-4 ${
        isInline ? "py-2" : "py-1.5"
      }`}
    >
      {images.map((im, idx) => {
        const sig = `${im.mimeType}:${im.name ?? ""}:${im.data.length}:${im.data.slice(0, 24)}`;
        const dupRank = images.slice(0, idx).filter(
          (prev) => `${prev.mimeType}:${prev.name ?? ""}:${prev.data.length}:${prev.data.slice(0, 24)}` === sig
        ).length;
        return (
        <div
          key={`${sig}#${dupRank}`}
          className="pragent-attachment-chip flex shrink-0 items-center"
        >
          <Tooltip content={t("composer.previewImage")}>
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                openSharedImage(event.currentTarget, () => setPreviewGallery({ images, index: idx }));
              }}
              aria-label={t("composer.previewImage")}
              className="pragent-attachment-preview flex min-w-0 cursor-zoom-in items-center"
            >
              <img
                src={toImageDataUrl(im)}
                alt={im.name || "image"}
                onContextMenu={copyImageOnContextMenu}
                className={`shrink-0 border-r border-bd-divider object-contain ${
                  isInline ? "h-[32px] w-[42px]" : "h-[32px] w-[40px]"
                }`}
              />
              <span
                aria-hidden="true"
                className={`truncate px-2 text-left text-[12px] font-medium leading-tight ${
                  isInline ? "max-w-[136px]" : "max-w-[120px]"
                }`}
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
              className="pragent-attachment-remove mr-1 grid size-[24px] shrink-0 cursor-pointer place-items-center rounded-full"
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
                  ? "bg-surface text-tx-secondary border border-bd-subtle"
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
  const anyMenuOpen = draftShelfOpen || acOpen || plusMenuOpen || modelMenuOpen || permissionMenuOpen;

  useEffect(() => {
    if (acOpen) {
      setPlusMenuOpen(false);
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
          className="pragent-file-options pragent-animate-popover absolute left-0 right-0 z-30 mb-2 overflow-y-auto overscroll-contain p-1.5 dsw-shadow-popover"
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
              onMouseDown={(event) => event.preventDefault()}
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
            const target = event.currentTarget;
            const clientX = event.clientX;
            const clientY = event.clientY;
            if ((target as HTMLElement & { __glowRaf?: number }).__glowRaf) return;
            (target as HTMLElement & { __glowRaf?: number }).__glowRaf = window.requestAnimationFrame(() => {
              delete (target as HTMLElement & { __glowRaf?: number }).__glowRaf;
              const bounds = target.getBoundingClientRect();
              if (bounds.width <= 0 || bounds.height <= 0) return;
              const x = Math.max(0, Math.min(100, ((clientX - bounds.left) / bounds.width) * 100));
              const y = Math.max(0, Math.min(100, ((clientY - bounds.top) / bounds.height) * 100));
              target.style.setProperty("--composer-glow-x", `${x.toFixed(1)}%`);
              target.style.setProperty("--composer-glow-y", `${y.toFixed(1)}%`);
              target.dataset.glowActive = "true";
            });
          }}
          onPointerLeave={(event) => {
            const target = event.currentTarget as HTMLElement & { __glowRaf?: number };
            if (target.__glowRaf) {
              window.cancelAnimationFrame(target.__glowRaf);
              delete target.__glowRaf;
            }
            delete target.dataset.glowActive;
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
                        clearDraftText();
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
              {(hasSession || cwd) && (
                <>
                  <span aria-hidden="true" className="mx-0.5 h-3.5 w-px bg-bd-divider shrink-0" />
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
                    suppressed={draftShelfOpen || acOpen || plusMenuOpen}
                     onOpenChange={(open) => {
                       setModelMenuOpen(open);
                       if (open) {
                         setPlusMenuOpen(false);
                         closePermissionMenu();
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
                </>
              )}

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
            </div>

            {hasSession && (
              <ComposerMetricsBar
                className="ml-auto min-w-[60px] flex-1 basis-[60px] pr-1.5"
                contextStats={contextStats}
                model={displayModelObj}
                unlistedModelId={hasSelectedProvider ? activeModelId?.trim() || undefined : undefined}
                thinkingLevel={displayedThinkingLevel}
                thinkingOptions={visibleThinkingOptions}
                suppressed={anyMenuOpen}
                dismissSignal={hoverDismissTick}
                onPopoverOpenChange={(open) => {
                  metricsOpenRef.current = open;
                  if (open) setPlusMenuOpen(false);
                }}
              />
            )}

            <div ref={rightControlsRef} className="pragent-composer-actions relative ml-auto flex max-w-full items-center gap-1.5 shrink-0">
              {hasSession && (
                <div ref={permissionMenuRef} className="relative">
                  <button
                    ref={permissionTriggerRef}
                    type="button"
                    onClick={() => {
                      if (permissionMenuOpen) {
                        closePermissionMenu(true);
                        return;
                      }
                      setPlusMenuOpen(false);
                      setModelMenuOpen(false);
                      setPermissionMenuOpen(true);
                    }}
                    className="pragent-composer-pill inline-flex h-7 items-center gap-1.5 px-2 text-[11.5px] font-medium leading-4 cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent"
                    aria-label={`${t("composer.permission")}: ${permissionMode === "confirm"
                      ? t("composer.permissionConfirm")
                      : permissionMode === "readOnly"
                        ? t("composer.permissionReadOnly")
                        : t("composer.permissionFull")}`}
                    aria-haspopup="menu"
                    aria-expanded={permissionMenuOpen}
                    aria-controls="composer-permission-menu"
                    title={t("composer.permissionNextRun")}
                  >
                    <PermissionIcon className="h-3.5 w-3.5" strokeWidth={1.7} />
                    <span>
                      {permissionMode === "confirm"
                        ? t("composer.permissionConfirm")
                        : permissionMode === "readOnly"
                          ? t("composer.permissionReadOnly")
                          : t("composer.permissionFull")}
                    </span>
                    <ChevronDown
                      className={`h-3 w-3 opacity-70 transition-transform duration-[var(--ui-dur-snap)] ease-[var(--ui-ease-out)] ${
                        permissionMenuOpen ? "rotate-180" : ""
                      }`}
                    />
                  </button>
                  {permissionMenuPresence.mounted && (
                    <div
                      id="composer-permission-menu"
                      role="menu"
                      data-state={permissionMenuPresence.state}
                      inert={!permissionMenuOpen || undefined}
                      aria-label={t("composer.permission")}
                      onKeyDown={(event) => {
                        const currentIndex = permissionItemRefs.current.findIndex((item) => item === document.activeElement);
                        if (event.key === "Escape") {
                          event.preventDefault();
                          closePermissionMenu(true);
                          return;
                        }
                        if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Home" && event.key !== "End") return;
                        event.preventDefault();
                        const nextIndex = event.key === "Home"
                          ? 0
                          : event.key === "End"
                            ? PERMISSION_OPTIONS.length - 1
                            : (currentIndex + (event.key === "ArrowDown" ? 1 : -1) + PERMISSION_OPTIONS.length) % PERMISSION_OPTIONS.length;
                        permissionItemRefs.current[nextIndex]?.focus();
                      }}
                      className="dsw-composer-menu pragent-animate-popover absolute bottom-full right-0 z-50 mb-2 text-xs"
                    >
                      {PERMISSION_OPTIONS.map(({ mode, labelKey, icon: ModeIcon }, index) => (
                        <button
                          key={mode}
                          ref={(element) => {
                            permissionItemRefs.current[index] = element;
                          }}
                          type="button"
                          role="menuitemradio"
                          aria-checked={permissionMode === mode}
                          disabled={permissionSavingSessionId === sessionId}
                          onClick={async () => {
                            if (!sessionId || permissionSavingSessionId === sessionId) return;
                            const saveSessionId = sessionId;
                            setPermissionSavingSessionId(saveSessionId);
                            closePermissionMenu(true);
                            try {
                              await setPermissionMode(mode);
                              if (useSessionStore.getState().current?.sessionId === saveSessionId) {
                                flashNotice(t("composer.permissionNextRun"));
                              }
                            } catch (err) {
                              if (useSessionStore.getState().current?.sessionId === saveSessionId) {
                                flashNotice(String(err), true);
                              }
                            } finally {
                              setPermissionSavingSessionId((current) => current === saveSessionId ? null : current);
                            }
                          }}
                          className="dsw-composer-menu-item cursor-pointer disabled:opacity-40"
                        >
                          <span className="dsw-composer-menu-main">
                            <span className="dsw-composer-menu-icon">
                              <ModeIcon className="h-3.5 w-3.5" strokeWidth={1.6} />
                            </span>
                            <span className="min-w-0">
                              <span className="block truncate font-medium">{t(labelKey)}</span>
                            </span>
                          </span>
                          <span className="mt-0.5 grid size-4 shrink-0 place-items-center rounded-full border border-bd-divider text-[10px] text-accent">
                            <Check
                              className={`h-3 w-3 transition-[opacity,transform] duration-[var(--ui-dur-snap)] ease-[var(--ui-ease-out)] ${
                                permissionMode === mode ? "scale-100 opacity-100" : "scale-75 opacity-0"
                              }`}
                              strokeWidth={2.2}
                            />
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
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
