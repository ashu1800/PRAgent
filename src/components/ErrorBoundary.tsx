import React from "react";
import { AlertTriangle, Copy, RotateCcw } from "lucide-react";
import { useAppStore } from "@/stores/useAppStore";
import { translate } from "@/lib/i18n";

interface ErrorBoundaryState {
  error: Error | null;
  componentStack: string | null;
  copied: boolean;
}

interface ErrorBoundaryProps {
  children: React.ReactNode;
  /**
   * Render a small inline placeholder instead of the full-screen error page. Use this for local
   * boundaries (e.g. around a single message) so one bad subtree doesn't replace the whole app.
   * Error state is sticky: the boundary only recovers when it remounts.
   */
  compact?: boolean;
  /** Custom content for the compact placeholder; defaults to a short fixed message. */
  fallback?: React.ReactNode;
}

export class ErrorBoundary extends React.Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = {
    error: null,
    componentStack: null,
    copied: false,
  };

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error("Unhandled UI error:", error, info);
    this.setState({ componentStack: info.componentStack || null });
  }

  private copyTimer: ReturnType<typeof setTimeout> | null = null;

  componentWillUnmount(): void {
    if (this.copyTimer) {
      clearTimeout(this.copyTimer);
      this.copyTimer = null;
    }
  }

  private handleCopy = async () => {
    const details = [
      this.state.error?.message || "Unknown error",
      this.state.error?.stack || "",
      this.state.componentStack || "",
    ]
      .filter(Boolean)
      .join("\n\n");
    try {
      await navigator.clipboard.writeText(details);
      this.setState({ copied: true });
      if (this.copyTimer) clearTimeout(this.copyTimer);
      this.copyTimer = setTimeout(() => {
        this.copyTimer = null;
        this.setState({ copied: false });
      }, 2000);
    } catch {
      // ignore clipboard errors
    }
  };

  render(): React.ReactNode {
    if (!this.state.error) {
      return this.props.children;
    }

    if (this.props.compact) {
      // Class component: read the locale sync from the store instead of a hook.
      return this.props.fallback ?? (
        <div className="rounded-lg border border-bd-subtle bg-surface p-2 text-xs text-tx-muted">
          {translate(useAppStore.getState().locale, "chat.renderFailed")}
        </div>
      );
    }

    const locale = useAppStore.getState().locale;
    return (
      <div className="flex h-screen w-screen items-center justify-center bg-canvas p-6 text-tx-primary">
        <div className="w-full max-w-lg rounded-2xl border border-bd-subtle bg-elevated p-6 shadow-xl space-y-4">
          <div className="flex items-start gap-3">
            <div className="rounded-xl bg-danger-bg p-2 text-danger shrink-0">
              <AlertTriangle className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h1 className="text-base font-semibold text-tx-primary">
                {translate(locale, "errorBoundary.title")}
              </h1>
              <p className="mt-1 text-xs text-tx-muted break-words">
                {this.state.error.message || translate(locale, "errorBoundary.fallbackMessage")}
              </p>
            </div>
          </div>

          {this.state.error.stack && (
            <pre className="max-h-40 overflow-auto rounded-xl border border-bd-subtle bg-code p-3 font-mono text-[11px] text-tx-secondary whitespace-pre-wrap break-all">
              {this.state.error.stack}
            </pre>
          )}

          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={this.handleCopy}
              className="inline-flex items-center gap-1.5 rounded-lg border border-bd-subtle bg-surface px-3 py-1.5 text-xs text-tx-secondary hover:bg-hover hover:text-tx-primary cursor-pointer"
            >
              <Copy className="w-3.5 h-3.5" />
              <span>
                {translate(locale, this.state.copied ? "errorBoundary.copied" : "errorBoundary.copyDetails")}
              </span>
            </button>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-brand px-3 py-1.5 text-xs font-medium text-brand-fg hover:opacity-90 cursor-pointer"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>{translate(locale, "errorBoundary.reload")}</span>
            </button>
          </div>
        </div>
      </div>
    );
  }
}
