import React from "react";
import ReactDOM from "react-dom/client";
import "./styles/global.css";
import App from "./App";
import { TrayMenuWindow } from "@/components/tray/TrayMenuWindow";
import { DesktopNotificationWindow } from "@/components/notifications/DesktopNotificationWindow";
import { ErrorBoundary } from "@/components/ErrorBoundary";

async function bootstrap() {
  // Browser-only UI work: replace the Tauri bridge before any component calls invoke().
  // The dynamic import keeps the mock out of production bundles.
  if (import.meta.env.VITE_MOCK_IPC === "1") {
    const { installMockIpc } = await import("./mocks/installMockIpc");
    installMockIpc();
  }

  const view = new URLSearchParams(window.location.search).get("view");
  const isTrayMenu = view === "tray-menu";
  const isNotification = view === "notification";
  if (isNotification) {
    document.documentElement.dataset.window = "notification";
  }

  ReactDOM.createRoot(document.getElementById("root")!).render(
    <React.StrictMode>
      <ErrorBoundary>
        {isTrayMenu ? (
          <TrayMenuWindow />
        ) : isNotification ? (
          <DesktopNotificationWindow />
        ) : (
          <App />
        )}
      </ErrorBoundary>
    </React.StrictMode>
  );
}

void bootstrap();
