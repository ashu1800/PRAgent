import React, { lazy, Suspense, useEffect, useRef, useState } from "react";
import { Upload } from "lucide-react";
import { useAppStore } from "@/stores/useAppStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { useI18n } from "@/lib/i18n";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { api } from "@/lib/tauri";
import { appendFilesToComposer, appendNativePathsToComposer } from "@/lib/imageAttachments";
import { appToast } from "@/lib/toast";
import { HeroView } from "./HeroView";

// 首页不挂载历史记录、工具卡片和滚动监听。切入会话时一起挂载，保证首次定位能量到实际高度。
const ChatView = lazy(() => import("./ChatView").then((m) => ({ default: m.ChatView })));

export function ChatSurface({ isHeroPhase }: { isHeroPhase: boolean }) {
  const { t } = useI18n();
  const worktreeUnavailable = useSessionStore((s) => Boolean(s.current?.worktreeUnavailable));
  const worktreeBranch = useSessionStore((s) => s.current?.worktree?.branch);
  const createNewSession = useSessionStore((s) => s.createNewSession);
  const sessionCwd = useSessionStore((s) => s.current?.cwd);
  const [isDragOver, setIsDragOver] = useState(false);
  const dragDepthRef = useRef(0);
  useEffect(() => {
    if (!isDragOver) return;
    const clearDrag = () => {
      dragDepthRef.current = 0;
      setIsDragOver(false);
    };
    window.addEventListener("dragend", clearDrag);
    window.addEventListener("drop", clearDrag);
    return () => {
      window.removeEventListener("dragend", clearDrag);
      window.removeEventListener("drop", clearDrag);
    };
  }, [isDragOver]);
  useEffect(() => {
    // Tauri intercepts native OS file drops (dragDropEnabled defaults to true on Windows/Linux),
    // so HTML5 drop events never receive Explorer/Finder drags. Listen to the native event.
    if (!("__TAURI_INTERNALS__" in window)) return;
    // ChatSurface stays mounted (and inert) while other main views or modals are open, so
    // native drops must only attach files when the chat is actually the active surface.
    const canAcceptNativeDrop = () =>
      useAppStore.getState().activeMainView === "chat" &&
      !document.querySelector('[aria-modal="true"]');
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void getCurrentWebview()
      .onDragDropEvent((event) => {
        const payload = event.payload;
        if (payload.type === "enter") {
          if (
            canAcceptNativeDrop() &&
            payload.paths.length > 0 &&
            !useSessionStore.getState().current?.worktreeUnavailable
          ) {
            setIsDragOver(true);
          }
          return;
        }
        if (payload.type === "leave") {
          dragDepthRef.current = 0;
          setIsDragOver(false);
          return;
        }
        if (payload.type === "drop") {
          dragDepthRef.current = 0;
          setIsDragOver(false);
          if (!canAcceptNativeDrop()) return;
          if (payload.paths.length === 0) return;
          if (useSessionStore.getState().current?.worktreeUnavailable) return;
          void appendNativePathsToComposer(payload.paths, {
            onError: (msg) => appToast.error(msg),
          });
        }
      })
      .then((stop) => {
        if (disposed) {
          void stop();
          return;
        }
        unlisten = () => {
          void stop();
        };
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  const handleOpenFolder = async (folder?: string) => {
    try {
      const target = folder || (await api.workspacePickDirectory());
      if (!target) return;
      await createNewSession(target);
    } catch (err) {
      appToast.error(err instanceof Error ? err.message : String(err));
    }
  };

  const hasFileDrag = (e: React.DragEvent) =>
    !worktreeUnavailable && Array.from(e.dataTransfer?.types ?? []).includes("Files");

  const dropZoneHandlers = {
    onDragEnter: (e: React.DragEvent) => {
      if (!hasFileDrag(e)) return;
      e.preventDefault();
      dragDepthRef.current += 1;
      setIsDragOver(true);
    },
    onDragOver: (e: React.DragEvent) => {
      if (!hasFileDrag(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
    },
    onDragLeave: (e: React.DragEvent) => {
      if (!hasFileDrag(e)) return;
      e.preventDefault();
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) setIsDragOver(false);
    },
    onDrop: (e: React.DragEvent) => {
      dragDepthRef.current = 0;
      setIsDragOver(false);
      if (!hasFileDrag(e)) return;
      e.preventDefault();
      if (e.dataTransfer.files.length === 0) return;
      appendFilesToComposer(e.dataTransfer.files, {
        t,
        allowFileReferences: true,
        onError: (msg) => appToast.error(msg),
      });
    },
  };

  const dragOverlay = isDragOver ? <ChatDropOverlay /> : null;

  const worktreeNotice = worktreeUnavailable ? (
    <p role="alert" className="mb-3 break-words rounded-xl border border-warning/35 bg-warning-bg px-3 py-2 text-xs text-tx-primary">
      {t("worktree.unavailable", { path: sessionCwd ?? "" })}
    </p>
  ) : null;

  if (isHeroPhase) {
    return (
      <HeroView
        dropZoneHandlers={dropZoneHandlers}
        dragOverlay={dragOverlay}
        worktreeBranch={worktreeBranch}
        worktreeUnavailable={worktreeUnavailable}
        sessionCwd={sessionCwd}
        worktreeNotice={worktreeNotice}
        handleOpenFolder={handleOpenFolder}
      />
    );
  }

  return (
    <Suspense fallback={<div role="status" className="pragent-wb-state pragent-wb-loading h-full">{t("common.loading")}</div>}>
      <ChatView dropZoneHandlers={dropZoneHandlers} dragOverlay={dragOverlay} worktreeNotice={worktreeNotice} />
    </Suspense>
  );
}

const ChatDropOverlay: React.FC = () => {
  const { t } = useI18n();
  return (
    <div className="pragent-animate-popover pointer-events-none absolute inset-3 z-40 flex flex-col items-center justify-center rounded-2xl border-2 border-dashed border-accent/60 bg-canvas/85 backdrop-blur-sm">
      <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-accent-subtle text-accent mb-3">
        <Upload className="h-6 w-6" />
      </div>
      <div className="text-sm font-medium text-tx-primary">{t("dropzone.title")}</div>
      <div className="mt-1 text-xs text-tx-muted">{t("dropzone.subtitle")}</div>
    </div>
  );
};
