import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  AtSign,
  Check,
  ChevronRight,
  Compass,
  Eye,
  EyeOff,
  FastForward,
  Image as ImageIcon,
  Maximize2,
  Minimize2,
  Plus,
  NotebookPen,
  Paperclip,
  Shield,
  ShieldAlert,
  ShieldCheck,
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
  const { model: activeModelObj, contextStats } = useSessionModelContext();
  const isRunning = useSessionStore((s) => s.isRunning);
  const liveInlineBash = useSessionStore((s) => Boolean(s.liveInlineBash));
  const text = useSessionStore((s) => s.composerDraft);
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
  const [attachMenuOpen, setAttachMenuOpen] = useState(false);
  const draftScope = cwd || sessionId || HERO_DRAFT_SCOPE;
  useEffect(() => {
    setDraftShelfOpen(false);
  }, [draftScope, sessionId]);
  useEffect(() => {
    // The submenu belongs to one menu session: collapse it whenever the menu closes.
    if (!plusMenuOpen) setAttachMenuOpen(false);
  }, [plusMenuOpen]);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [editorExpanded, setEditorExpanded] = useState(false);
  const [hoverDismissTick, setHoverDismissTick] = useState(0);

  const editorRef = useRef<HTMLDivElement>(null);
  const composerRootRef = useRef<HTMLDivElement>(null);
  const composerShellRef = useRef<HTMLDivElement>(null);
  const commandMenuRef = useRef<HTMLDivElement>(null);
  const plusMenuRef = useRef<HTMLDivElement>(null);
  const permMenuRef = useRef<HTMLDivElement>(null);
  const bottomBarRef = useRef<HTMLDivElement>(null);
  const leftControlsRef = useRef<HTMLDivElement>(null);
  const rightControlsRef = useRef<HTMLDivElement>(null);
  const [metricsAvailableWidth, setMetricsAvailableWidth] = useState<number | null>(null);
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
      const targetEl = event.target as HTMLElement | null;
      if (targetEl?.closest(".xterm")) return;
      if (document.querySelector('[aria-modal="true"]')) return;

      const mod = event.ctrlKey || event.metaKey;
      if (mod && event.shiftKey && !event.altKey && event.key.toLowerCase() === "m") {
        event.preventDefault();
        setPlusMenuOpen(false);
        setDraftShelfOpen(false);
        setPermMenuOpen((open) => !open);
        return;
      }

      if (!permMenuOpen && !plusMenuOpen) return;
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
    text,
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

  const trimmedLeft = text.trimStart();
  const inlineBashRunning = isRunning && liveInlineBash;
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
  const moveDraft = (id?: string) => {
    try {
      const shelf = useDraftShelf.getState();
      const current = { text, images };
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
  const showStopButton = isRunning && (!hasDraft || inlineBashRunning);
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

  const composerMarkdownEnabled = useAppStore((s) => s.experience.composerMarkdownEnabled);
  const setExperiencePrefs = useAppStore((s) => s.setExperiencePrefs);
  const effectiveVariant = isWorkspaceTrigger ? "card" : variant;
  const isInline = effectiveVariant === "inline";
  const composerGlowEnabled = !isWorkspaceTrigger && !planMode;

  useEffect(() => {
    if (!composerGlowEnabled || isRunning) {
      delete composerShellRef.current?.dataset.glowActive;
    }
  }, [composerGlowEnabled, isRunning]);
  const hasMarkdownSyntax =
    Boolean(text.trim()) &&
    (/(^|\n)(```|#{1,6}\s|>\s|[-*+]\s|\d+\.\s)/.test(text) || /\*\*[^*]+\*\*/.test(text));
  const showMarkdownPreview = composerMarkdownEnabled && hasMarkdownSyntax;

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
            className="dsw-composer-menu pragent-animate-popover absolute bottom-full left-0 z-40 mb-2 w-[244px] max-w-[calc(100vw-2rem)] text-xs"
          >
            {/* The submenu sits next to its menuitem, so the pair needs a presentational wrapper:
                a `menu` may only own menuitem / group / separator elements. */}
            <div role="none">
              <button
                type="button"
                role="menuitem"
                aria-haspopup="menu"
                aria-expanded={attachMenuOpen}
                data-selected={attachMenuOpen ? "true" : undefined}
                onClick={() => setAttachMenuOpen((open) => !open)}
                className="dsw-composer-menu-item cursor-pointer"
              >
                <span className="dsw-composer-menu-main">
                  <span className="dsw-composer-menu-icon">
                    <Paperclip className="h-3.5 w-3.5" strokeWidth={1.6} />
                  </span>
                  <span className="truncate">{t("composer.attach")}</span>
                </span>
                <ChevronRight
                  className={`h-3.5 w-3.5 shrink-0 text-tx-muted transition-transform duration-150 ${
                    attachMenuOpen ? "rotate-90" : ""
                  }`}
                  aria-hidden="true"
                />
              </button>

              {attachMenuOpen && (
                <div role="menu" className="ml-3 border-l-[0.5px] border-bd-subtle pl-1">
                  <button
                    type="button"
                    role="menuitem"
                    disabled={!cwd}
                    onClick={() => {
                      setPlusMenuOpen(false);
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
                    className="dsw-composer-menu-item cursor-pointer"
                  >
                    <span className="dsw-composer-menu-main">
                      <span className="dsw-composer-menu-icon">
                        <AtSign className="h-3.5 w-3.5" strokeWidth={1.6} />
                      </span>
                      <span className="truncate">{t("composer.insertMention")}</span>
                    </span>
                    <kbd className="dsw-composer-menu-kbd">@</kbd>
                  </button>

                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setPlusMenuOpen(false);
                      fileInputRef.current?.click();
                    }}
                    className="dsw-composer-menu-item cursor-pointer"
                  >
                    <span className="dsw-composer-menu-main">
                      <span className="dsw-composer-menu-icon">
                        <ImageIcon className="h-3.5 w-3.5" strokeWidth={1.6} />
                      </span>
                      <span className="truncate">{t("composer.attachImage")}</span>
                    </span>
                  </button>
                </div>
              )}
            </div>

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
    <div className="dsh-attachment-rail flex flex-wrap gap-2.5 border-b border-bd-divider px-3.5 py-2.5">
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
                setPreviewGallery({ images, index: idx });
              }}
              aria-label={t("composer.previewImage")}
              className="block cursor-zoom-in"
            >
              <img
                src={toImageDataUrl(im)}
                alt={im.name || "image"}
                onContextMenu={copyImageOnContextMenu}
                className={`rounded-xl object-cover border-[0.5px] border-bd-strong ${
                  isInline ? "h-[84px] w-[84px]" : "h-14 w-14"
                }`}
              />
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-x-1 bottom-1 truncate rounded-md bg-black/55 px-1 py-px text-center font-mono text-[9px] leading-3 text-white/95 backdrop-blur-[2px]"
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
        <div role="radiogroup" aria-label={t("composer.sendTip")} className="inline-flex h-7 items-center rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-surface p-0.5 text-[11px]">
          <Tooltip content={t("composer.steerTip")}>
            <button
              type="button"
              aria-pressed={queueMode === "steer"}
              onClick={() => setQueueMode("steer")}
              className={`rounded-[max(4px,calc(var(--ui-radius-pill)-2px))] px-1.5 py-0.5 transition-colors cursor-pointer ${
                queueMode === "steer"
                  ? "bg-accent-subtle text-accent font-medium"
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
              className={`rounded-[max(4px,calc(var(--ui-radius-pill)-2px))] px-1.5 py-0.5 transition-colors cursor-pointer ${
                queueMode === "followUp"
                  ? "bg-accent-subtle text-accent font-medium"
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
            className="grid h-7 w-7 place-items-center rounded-[var(--ui-radius-pill)] bg-tx-primary text-canvas shadow-[0_1px_2px_rgba(0,0,0,0.12)] transition-[opacity,transform] hover:opacity-90 active:scale-[0.96] cursor-pointer"
            aria-label={t("composer.stop")}
          >
            <span className="block h-2.5 w-2.5 rounded-[2px] bg-current" />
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
            disabled={!cwd || !hasDraft}
            onClick={(e) => {
              e.stopPropagation();
              void handleSubmit();
            }}
            className={`grid h-7 w-7 place-items-center rounded-[var(--ui-radius-pill)] transition-[background-color,color,transform,box-shadow] ${
              hasDraft && cwd
                ? "pragent-send-btn bg-accent text-white shadow-[0_1px_2px_rgba(0,0,0,0.14)] hover:bg-accent-hover active:scale-[0.96] cursor-pointer"
                : "bg-hover-solid/90 text-tx-muted/75 cursor-default"
            }`}
            aria-label={t("composer.sendTip")}
          >
            {isRunning ? (
              <FastForward className="w-3.5 h-3.5" />
            ) : (
              <ArrowUp className="w-4 h-4" strokeWidth={2} />
            )}
          </button>
        </Tooltip>
      )}
    </div>
  );

  const acOpen = !draftShelfOpen && Boolean(acTrigger && acItems.length > 0);
  const acListId = isInline ? "composer-ac-listbox-inline" : "composer-ac-listbox-card";
  const acOptionId = (id: string) => `${acListId}-${id}`;
  const showEditorTools =
    !isWorkspaceTrigger &&
    (editorExpanded || text.length > 140 || text.includes("\n") || hasMarkdownSyntax);
  const anyMenuOpen = draftShelfOpen || acOpen || plusMenuOpen || permMenuOpen || modelMenuOpen;

  useEffect(() => {
    if (acOpen) {
      setPlusMenuOpen(false);
      setPermMenuOpen(false);
    }
  }, [acOpen]);

  useEffect(() => {
    if (!text) setEditorExpanded(false);
  }, [text]);

  const composerEditorNode = (
    <ComposerInput
      key={cwd || "__none__"}
      editorRef={editorRef}
      disabled={isWorkspaceTrigger}
      expanded={editorExpanded}
      value={text}
      ariaExpanded={acOpen || undefined}
      ariaControls={acOpen ? acListId : undefined}
      ariaActiveDescendant={acOpen && acItems[acIndex] ? acOptionId(acItems[acIndex].id) : undefined}
      onChange={(value) => {
        suppressSlashAcRef.current = false;
        setHoverDismissTick((n) => n + 1);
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
    <div ref={composerRootRef} className="relative w-full">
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
          className="absolute bottom-full left-0 right-0 mb-2 max-h-60 overflow-y-auto rounded-[var(--ui-radius-popover)] border-[0.5px] border-bd-strong bg-elevated dsw-shadow-popover p-1.5 z-30"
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
              <FileTypeIcon filename={it.label} size={14} />
              <span className="font-mono font-medium shrink-0">{it.label}</span>
              {it.description && (
                <span className="truncate text-tx-tertiary text-[11px]">{it.description}</span>
              )}
            </button>
          ))}
        </div>
      )}

      {hiddenFileInput}

      <div className="flex flex-col">
        {isInline && markdownPreviewStrip}
        {statusFeedback}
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
          className={`pragent-composer-shell group/composer dsw-shadow-composer relative has-[[role=tooltip]]:z-20 has-[[role=menu]]:z-40 has-[[role=listbox]]:z-40 flex flex-col bg-composer transition-[border-color,box-shadow] ${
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
          {planMode && !isWorkspaceTrigger && (
            <span aria-hidden="true" className="pragent-plan-brackets pointer-events-none" />
          )}
          {imageRail}
          <div
            data-composer-box="true"
            className={`relative ${
              isInline ? "px-3.5 pt-3 pb-2" : "px-4 pt-3.5 pb-2.5"
            } ${showEditorTools ? "pr-14" : ""}`}
          >
            {composerEditorNode}
            {showEditorTools && (
              <div className="absolute top-2 right-2.5 z-10 flex items-center gap-0.5">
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
                      className={`grid h-6 w-6 place-items-center rounded-[var(--ui-radius-pill)] transition-colors cursor-pointer ${
                        composerMarkdownEnabled
                          ? "bg-accent-subtle text-accent"
                          : "text-tx-muted hover:bg-hover hover:text-tx-primary"
                      }`}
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
                    className="grid h-6 w-6 place-items-center rounded-[var(--ui-radius-pill)] text-tx-muted transition-colors hover:bg-hover hover:text-tx-primary cursor-pointer"
                  >
                    {editorExpanded ? (
                      <Minimize2 className="h-3 w-3" strokeWidth={1.75} />
                    ) : (
                      <Maximize2 className="h-3 w-3" strokeWidth={1.75} />
                    )}
                  </button>
                </Tooltip>
                {text && (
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
                      className="grid h-6 w-6 place-items-center rounded-[var(--ui-radius-pill)] text-tx-muted transition-colors hover:bg-hover hover:text-tx-primary cursor-pointer"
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
            className={`relative flex items-center justify-between gap-2 text-[12px] ${
              isInline ? "px-2.5 pb-2 pt-0.5" : "px-3 pb-2.5 pt-1"
            }`}
          >
            <div ref={leftControlsRef} className="relative flex items-center gap-1.5 shrink-0 min-w-0">
              {attachTriggerBtn}
              <span aria-hidden="true" className="mx-0.5 h-3.5 w-px bg-bd-divider shrink-0" />
              <div ref={permMenuRef} className="relative inline-flex shrink-0">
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
                    className="dsw-composer-menu pragent-animate-popover absolute bottom-full left-0 z-40 mb-2 w-[248px] max-w-[calc(100vw-2rem)] text-xs"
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
                  hasInput={hasDraft}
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
                    className="inline-flex h-7 items-center gap-1 rounded-[var(--ui-radius-pill)] border-[0.5px] border-warning/30 bg-warning-bg/75 px-2 text-[11.5px] font-medium text-warning transition-colors hover:bg-warning-bg disabled:opacity-40 cursor-pointer"
                  >
                    <Compass className="w-3.5 h-3.5" strokeWidth={1.6} />
                    <span>{t("plan.badgeOn")}</span>
                  </button>
                </Tooltip>
              )}

              {goalState && goalState.phase !== "complete" && (
                <Tooltip content={t("goal.toggleTip")}>
                  <button
                    type="button"
                    disabled={isWorkspaceTrigger}
                    onClick={(e) => {
                      e.stopPropagation();
                      const g = goalState!;
                      flashNotice(
                        `${t("goal.statusPrefix")}: ${g.objective} (${g.roundsUsed}/${g.maxGoalRounds})`
                      );
                    }}
                    className={`inline-flex h-7 items-center gap-1 rounded-[var(--ui-radius-pill)] border-[0.5px] px-2 text-[11.5px] font-medium transition-colors disabled:opacity-40 cursor-pointer ${
                      goalState.phase === "active"
                        ? "border-accent/30 bg-accent-subtle/75 text-accent"
                        : "border-bd-subtle/80 bg-surface/80 text-tx-secondary hover:bg-hover hover:text-tx-primary"
                    }`}
                  >
                    <Target className="w-3.5 h-3.5" strokeWidth={1.6} />
                    <span>
                      {`${t("goal.badge")} ${goalState.roundsUsed}/${goalState.maxGoalRounds}`}
                    </span>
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
                    className="inline-flex h-7 items-center gap-1 rounded-[var(--ui-radius-pill)] border-[0.5px] border-success/30 bg-success-bg/75 px-2 text-[11.5px] font-medium text-success transition-colors hover:bg-success-bg cursor-pointer"
                  >
                    <ShieldCheck className="w-3.5 h-3.5 shrink-0" strokeWidth={1.6} />
                    <span className="max-w-[110px] truncate">{purgeActiveLabel}</span>
                  </button>
                </Tooltip>
              )}
            </div>

            {hasSession && (
              <ComposerMetricsBar
                className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2"
                style={metricsAvailableWidth === null ? undefined : { width: metricsAvailableWidth }}
                contextStats={contextStats}
                model={displayModelObj}
                unlistedModelId={hasSelectedProvider ? activeModelId?.trim() || undefined : undefined}
                thinkingLevel={displayedThinkingLevel}
                thinkingOptions={visibleThinkingOptions}
                suppressed={anyMenuOpen}
                dismissSignal={hoverDismissTick}
                onPopoverOpenChange={(open) => {
                  if (open) {
                    setPlusMenuOpen(false);
                    setPermMenuOpen(false);
                  }
                }}
              />
            )}

            <div ref={rightControlsRef} className="flex items-center gap-1.5 shrink-0">
              {(hasSession || cwd) && (
                <ModelEffortSelector
                  key={projectCwd || "__none__"}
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
