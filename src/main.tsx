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
  // Browser-only UI work: replace the Tauri bridge before any component calls invoke().
  // The dynamic import keeps the mock out of production bundles.
  if (import.meta.env.VITE_MOCK_IPC === "1") {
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
