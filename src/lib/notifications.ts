import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  isPermissionGranted,
  onAction,
  requestPermission,
  sendNotification,
} from "@tauri-apps/plugin-notification";
import { translate } from "@/lib/i18n";
import { api } from "@/lib/tauri";
import {
  shouldSendSystemNotification,
  summarizeNotificationText,
} from "@/lib/sessionNotifications";
import { useAppStore } from "@/stores/useAppStore";

export type SessionNotificationKind =
  | "completed"
  | "error"
  | "question"
  | "approval"
  | "plan";

export interface SessionNotificationRequest {
  kind: SessionNotificationKind;
  sessionId: string;
  sessionPath: string;
  sessionLabel: string;
  isBackgroundSession: boolean;
  detailText?: string;
}

let permissionCheckInFlight: Promise<boolean> | null = null;
let cachedPermissionGranted = false;
let permissionDenied = false;

function hasTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function isWindowActiveNow(): { focused: boolean; visible: boolean } {
  if (typeof document === "undefined") {
    return { focused: false, visible: false };
  }
  return {
    focused: document.hasFocus(),
    visible: document.visibilityState === "visible",
  };
}

/**
 * Checks or requests OS notification permission once per runtime session.
 */
export async function ensureNotificationPermission(): Promise<boolean> {
  if (!hasTauriRuntime()) return false;
  if (cachedPermissionGranted) return true;
  if (permissionDenied) return false;
  if (permissionCheckInFlight) return permissionCheckInFlight;

  permissionCheckInFlight = (async () => {
    try {
      const granted = await isPermissionGranted();
      if (granted) {
        cachedPermissionGranted = true;
        return true;
      }
      const permission = await requestPermission();
      if (permission === "granted") {
        cachedPermissionGranted = true;
        return true;
      }
      if (permission === "denied") {
        permissionDenied = true;
      }
      return false;
    } catch {
      return false;
    } finally {
      permissionCheckInFlight = null;
    }
  })();

  return permissionCheckInFlight;
}

/**
 * Emits a system notification when a session completes, fails, or requires user attention
 * while in the background or when the app window is hidden/unfocused.
 */
export async function notifySessionAttention(
  req: SessionNotificationRequest
): Promise<void> {
  if (!hasTauriRuntime()) return;
  const { systemNotifications, locale, resolvedTheme, experience } = useAppStore.getState();
  const { focused, visible } = isWindowActiveNow();
  if (
    !shouldSendSystemNotification({
      enabled: systemNotifications,
      isBackgroundSession: req.isBackgroundSession,
      isWindowFocused: focused,
      isWindowVisible: visible,
    })
  ) {
    return;
  }

  const session = summarizeNotificationText(req.sessionLabel, 48) || "PRAgent";
  const detail = summarizeNotificationText(req.detailText, 140);

  let title: string;
  let body: string;
  switch (req.kind) {
    case "completed":
      title = translate(locale, "notify.completedTitle", { session });
      body = detail || translate(locale, "notify.completedBody");
      break;
    case "error":
      title = translate(locale, "notify.errorTitle", { session });
      body = detail
        ? translate(locale, "notify.errorBody", { error: detail })
        : translate(locale, "notify.errorBodyFallback");
      break;
    case "question":
      title = translate(locale, "notify.questionTitle", { session });
      body = detail || translate(locale, "session.status.awaitingAnswer");
      break;
    case "approval":
      title = translate(locale, "notify.approvalTitle", { session });
      body = detail
        ? translate(locale, "notify.approvalBody", { tool: detail })
        : translate(locale, "session.status.awaitingApproval");
      break;
    case "plan":
      title = translate(locale, "notify.planTitle", { session });
      body = detail || translate(locale, "notify.planBody");
      break;
  }

  try {
    await api.desktopNotificationPush({
      id: 0,
      kind: req.kind,
      title,
      body,
      sessionPath: req.sessionPath,
      theme: resolvedTheme,
      palette: experience.palettePreset,
      locale,
    });
    return;
  } catch {
    // Fall back to a native OS notification when the themed window is unavailable.
  }

  const permitted = await ensureNotificationPermission();
  if (!permitted) return;

  try {
    sendNotification({
      title,
      body,
      autoCancel: true,
      extra: {
        sessionId: req.sessionId,
        sessionPath: req.sessionPath,
      },
    });
  } catch {
    // Best-effort OS notification; never break agent event handling.
  }
}

let actionListenerPromise: Promise<() => void> | null = null;

/**
 * Registers the desktop notification click handler once to restore the main window
 * and focus the originating session.
 */
export function initNotificationActionListener(
  onOpenSession: (sessionPath: string) => void
): Promise<() => void> {
  if (!hasTauriRuntime()) {
    return Promise.resolve(() => {});
  }
  if (actionListenerPromise) return actionListenerPromise;

  const registration = onAction(async (event) => {
    try {
      const win = getCurrentWindow();
      await win.unminimize().catch(() => {});
      await win.show().catch(() => {});
      await win.setFocus().catch(() => {});
    } catch {
      // Ignore window restore errors on unsupported platforms.
    }
    const extra = event.notification?.extra as Record<string, unknown> | undefined;
    const sessionPath = typeof extra?.sessionPath === "string" ? extra.sessionPath : "";
    if (sessionPath) {
      onOpenSession(sessionPath);
    }
  })
    .then((listener) => () => {
      if (actionListenerPromise === registration) {
        actionListenerPromise = null;
      }
      listener.unregister().catch(() => {});
    })
    .catch(() => {
      if (actionListenerPromise === registration) {
        actionListenerPromise = null;
      }
      return () => {};
    });

  actionListenerPromise = registration;
  return registration;
}
