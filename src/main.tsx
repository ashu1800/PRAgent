import React from "react";
import ReactDOM from "react-dom/client";
import "./styles/global.css";
import App from "./App";
import { MotionProvider } from "@/components/ui/MotionProvider";
import { ComputerUseOverlayWindow } from "@/components/chat/ComputerUseOverlayWindow";
import { TrayMenuWindow } from "@/components/tray/TrayMenuWindow";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { installSegmentedThumb } from "@/lib/segmentedThumb";

async function bootstrap() {
  // 普通浏览器打开开发地址时没有桌面桥接，挂载前补齐窗口信息和 IPC。
  // 生产构建不启用自动模拟，桌面端始终保留原生桥接。
  if (import.meta.env.VITE_MOCK_IPC === "1" || (import.meta.env.DEV && !window.__TAURI_INTERNALS__)) {
    const { installMockIpc } = await import("./mocks/installMockIpc");
    installMockIpc();
  }

  const view = new URLSearchParams(window.location.search).get("view");
  const isTrayMenu = view === "tray-menu";
  const isComputerUseStatus = view === "computer-use-status";
  if (!isTrayMenu && !isComputerUseStatus) installSegmentedThumb();

  ReactDOM.createRoot(document.getElementById("root")!).render(
    <React.StrictMode>
      <ErrorBoundary>
        {isTrayMenu ? <TrayMenuWindow /> : isComputerUseStatus ? <ComputerUseOverlayWindow /> : <MotionProvider><App /></MotionProvider>}
      </ErrorBoundary>
    </React.StrictMode>
  );
}

void bootstrap();
