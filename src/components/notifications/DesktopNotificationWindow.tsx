import { useEffect, useMemo, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  AlertTriangle,
  Bell,
  CheckCircle2,
  ListChecks,
  MessageCircleQuestion,
  ShieldAlert,
  X,
} from "lucide-react";
import { loadExperiencePrefs } from "@/lib/experiencePrefs";
import { translate } from "@/lib/i18n";
import { api } from "@/lib/tauri";
import type { AppLocale, DesktopNotificationPayload } from "@/types/ipc";

type NotificationPlatform = "windows" | "macos";

const KIND_ICONS = {
  completed: CheckCircle2,
  error: AlertTriangle,
  question: MessageCircleQuestion,
  approval: ShieldAlert,
  plan: ListChecks,
} as const;

const AUTO_DISMISS_MS = 7_000;

function storedTheme(): "light" | "dark" {
  const raw = localStorage.getItem("pragent-theme");
  if (raw === "light" || raw === "dark") return raw;
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function detectPlatform(): NotificationPlatform {
  const preview = new URLSearchParams(window.location.search).get("preview");
  if (
    import.meta.env.VITE_MOCK_IPC === "1" &&
    (preview === "windows" || preview === "macos")
  ) {
    return preview;
  }
  return /Macintosh|Mac OS X/i.test(navigator.userAgent) ? "macos" : "windows";
}

/** Browser-only fixtures so the two platform styles can be screenshotted and regression-tested. */
function previewNotifications(): DesktopNotificationPayload[] {
  const params = new URLSearchParams(window.location.search);
  const preview = params.get("preview");
  if (
    import.meta.env.VITE_MOCK_IPC !== "1" ||
    (preview !== "windows" && preview !== "macos")
  ) {
    return [];
  }
  const locale = params.get("locale") === "en" ? "en" : "zh-CN";
  const theme = params.get("theme") === "light" ? "light" : params.get("theme") === "dark" ? "dark" : storedTheme();
  const palette = params.get("palette") || loadExperiencePrefs().palettePreset;
  const common = { sessionPath: "", theme, palette, locale } as const;
  return [
    {
      ...common,
      id: 1,
      kind: "question",
      title: translate(locale, "notify.questionTitle", { session: "修复 formatDuration" }),
      body: "这次变更优先兼容还是精简？",
    },
    {
      ...common,
      id: 2,
      kind: "completed",
      title: translate(locale, "notify.completedTitle", { session: "重构侧边栏分组" }),
      body: "修好了，测试全部通过。",
    },
  ];
}

function localeOf(value: string | undefined): AppLocale {
  return value === "en" ? "en" : "zh-CN";
}

function applyNotificationTheme(item: DesktopNotificationPayload | undefined): void {
  const root = document.documentElement;
  root.dataset.window = "notification";
  root.dataset.theme = item?.theme ?? storedTheme();
  root.dataset.palette = item?.palette ?? loadExperiencePrefs().palettePreset;
  root.lang = localeOf(item?.locale);
}

function NotificationCard({
  item,
  platform,
  preview,
  onDismiss,
}: {
  item: DesktopNotificationPayload;
  platform: NotificationPlatform;
  preview: boolean;
  onDismiss: (id: number) => void;
}) {
  const [paused, setPaused] = useState(false);
  const Icon = KIND_ICONS[item.kind as keyof typeof KIND_ICONS] ?? Bell;

  useEffect(() => {
    if (preview || paused) return;
    const timer = window.setTimeout(() => onDismiss(item.id), AUTO_DISMISS_MS);
    return () => window.clearTimeout(timer);
  }, [item.id, onDismiss, paused, preview]);

  const open = () => {
    if (preview || !item.sessionPath) return;
    void api.desktopNotificationOpen(item.sessionPath).catch(() => {});
  };

  return (
    <article
      className="dsw-desktop-notification"
      data-platform={platform}
      data-kind={item.kind}
      role="status"
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onClick={open}
    >
      <span className="dsw-desktop-notification-rail" aria-hidden="true" />
      <span className="dsw-desktop-notification-icon" aria-hidden="true">
        <Icon />
      </span>
      <div className="dsw-desktop-notification-content">
        <div className="dsw-desktop-notification-meta">
          <span className="dsw-desktop-notification-app">PRAgent</span>
          <span aria-hidden="true">·</span>
          <span>{translate(localeOf(item.locale), "notify.justNow")}</span>
        </div>
        <p className="dsw-desktop-notification-title">{item.title}</p>
        <p className="dsw-desktop-notification-body">{item.body}</p>
        <div className="dsw-desktop-notification-actions">
          <button
            type="button"
            className="dsw-desktop-notification-open"
            onClick={(event) => {
              event.stopPropagation();
              open();
            }}
          >
            {translate(localeOf(item.locale), "notify.openSession")}
          </button>
        </div>
      </div>
      <button
        type="button"
        className="dsw-desktop-notification-close"
        aria-label={translate(localeOf(item.locale), "notify.dismiss")}
        onClick={(event) => {
          event.stopPropagation();
          onDismiss(item.id);
        }}
      >
        <X aria-hidden="true" />
      </button>
    </article>
  );
}

export const DesktopNotificationWindow: React.FC = () => {
  const platform = useMemo(detectPlatform, []);
  const previewItems = useMemo(previewNotifications, []);
  const preview = previewItems.length > 0;
  const [items, setItems] = useState<DesktopNotificationPayload[]>(previewItems);

  useEffect(() => {
    const apply = (next: DesktopNotificationPayload[]) => {
      setItems(next);
      applyNotificationTheme(next[next.length - 1]);
    };
    applyNotificationTheme(previewItems[previewItems.length - 1]);
    document.documentElement.dataset.platform = platform;
    if (preview) return;

    let disposed = false;
    let unlisten: (() => void) | undefined;
    let receivedSync = false;
    void (async () => {
      const stop = await listen<DesktopNotificationPayload[]>(
        "desktop-notification://sync",
        (event) => {
          if (!disposed) {
            receivedSync = true;
            apply(event.payload ?? []);
          }
        }
      );
      if (disposed) {
        stop();
        return;
      }
      unlisten = stop;
      const pending = await api.desktopNotificationReady().catch(() => []);
      // A push that lands between ready() and its response emits a newer sync event;
      // never overwrite that snapshot with the older pending list.
      if (!disposed && !receivedSync) apply(pending);
    })();

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [platform, preview, previewItems]);

  const dismiss = (id: number) => {
    setItems((previous) => previous.filter((item) => item.id !== id));
    if (!preview) void api.desktopNotificationDismiss(id).catch(() => {});
  };

  return (
    <div className="dsw-desktop-notification-root" data-platform={platform}>
      {[...items].reverse().map((item) => (
        <NotificationCard
          key={item.id}
          item={item}
          platform={platform}
          preview={preview}
          onDismiss={dismiss}
        />
      ))}
    </div>
  );
};
