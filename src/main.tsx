import React from "react";
import ReactDOM from "react-dom/client";
import "./styles/global.css";
import App from "./App";
import { MotionProvider } from "@/components/ui/MotionProvider";
import { ComputerUseOverlayWindow } from "@/components/chat/ComputerUseOverlayWindow";
import { TrayMenuWindow } from "@/components/tray/TrayMenuWindow";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { installSegmentedThumb } from "@/lib/segmentedThumb";

function renderBootstrapError(error: unknown) {
  console.error("Bootstrap failed:", error);
  const root = document.getElementById("root") ?? document.body;
  if (!root) return;
  root.replaceChildren();
  const box = document.createElement("div");
  box.setAttribute("role", "alert");
  box.style.cssText =
    "margin:48px auto;max-width:520px;padding:16px 20px;border:1px solid rgba(220,38,38,.35);border-radius:12px;font:14px/1.6 system-ui,sans-serif;";
  const title = document.createElement("div");
  title.textContent = "PRAgent 启动失败";
  title.style.cssText = "font-weight:600;margin-bottom:8px;";
  const detail = document.createElement("div");
  detail.textContent = error instanceof Error ? error.message : String(error);
  detail.style.cssText = "opacity:.8;word-break:break-word;";
  const retry = document.createElement("button");
  retry.type = "button";
  retry.textContent = "重试";
  retry.style.cssText =
    "margin-top:12px;padding:4px 12px;border:1px solid currentColor;border-radius:6px;background:transparent;color:inherit;cursor:pointer;";
  retry.addEventListener("click", () => window.location.reload());
  box.append(title, detail, retry);
  root.append(box);
}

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

  const rootElement = document.getElementById("root");
  if (!rootElement) throw new Error("Missing #root element");
  ReactDOM.createRoot(rootElement).render(
    <React.StrictMode>
      <ErrorBoundary>
        {isTrayMenu ? <TrayMenuWindow /> : isComputerUseStatus ? <ComputerUseOverlayWindow /> : <MotionProvider><App /></MotionProvider>}
      </ErrorBoundary>
    </React.StrictMode>
  );
}

void bootstrap().catch(renderBootstrapError);
