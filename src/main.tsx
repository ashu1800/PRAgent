import React from "react";
import ReactDOM from "react-dom/client";
import "katex/dist/katex.min.css";
import "./styles/global.css";
import App from "./App";
import { ErrorBoundary } from "@/components/ErrorBoundary";

async function bootstrap() {
  // Browser-only UI work: replace the Tauri bridge before any component calls invoke().
  // The dynamic import keeps the mock out of production bundles.
  if (import.meta.env.VITE_MOCK_IPC === "1") {
    const { installMockIpc } = await import("./mocks/installMockIpc");
    installMockIpc();
  }

  ReactDOM.createRoot(document.getElementById("root")!).render(
    <React.StrictMode>
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
    </React.StrictMode>
  );
}

void bootstrap();
