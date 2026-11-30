import { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { api } from "@/lib/tauri";
import { useI18n } from "@/lib/i18n";

export default function RemoteTerminal({ connectionId, mode }: { connectionId: string; mode: "wsl" | "ssh" }) {
  const { t } = useI18n();
  const host = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<"connecting" | "online" | "closed">("connecting");
  const [error, setError] = useState("");
  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const tokens = getComputedStyle(document.documentElement);
    const terminal = new Terminal({
      fontSize: 12,
      fontFamily: tokens.getPropertyValue("--ui-font-mono").trim() || "monospace",
      scrollback: 1000,
      theme: {
        background: tokens.getPropertyValue("--ui-term-bg").trim(),
        foreground: tokens.getPropertyValue("--ui-term-fg").trim(),
      },
      disableStdin: true,
    });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(element);
    try { fit.fit(); } catch { }
    let id: string | undefined;
    let disposed = false;
    let exited = false;
    const fail = (cause: unknown) => {
      if (disposed || exited) return;
      exited = true;
      terminal.options.disableStdin = true;
      setStatus("closed");
      setError(String(cause));
    };
    const input = terminal.onData((data) => {
      if (id && !exited) void api.terminalWrite(id, data).catch(fail);
    });
    const resize = new ResizeObserver(() => {
      if (!element.clientWidth || !element.clientHeight) return;
      try { fit.fit(); } catch { return; }
      if (id && !exited) void api.terminalResize(id, terminal.cols, terminal.rows).catch(fail);
    });
    resize.observe(element);
    void api.remoteWorkspaceTerminal(connectionId, terminal.cols, terminal.rows, (event) => {
      if (disposed) return;
      if (event.type === "data") terminal.write(event.chunk);
      else {
        exited = true;
        terminal.options.disableStdin = true;
        setStatus("closed");
      }
    }).then((spawned) => {
      if (disposed) return api.terminalKill(spawned.terminalId);
      id = spawned.terminalId;
      if (!exited) {
        terminal.options.disableStdin = false;
        setStatus("online");
        terminal.focus();
      }
    }).catch(fail);
    return () => {
      disposed = true;
      if (id) void api.terminalKill(id).catch(() => {});
      resize.disconnect();
      input.dispose();
      terminal.dispose();
    };
  }, [connectionId]);

  return (
    <div className="space-y-2 rounded-lg border border-bd-subtle p-2">
      <p role="status" className="text-xs text-tx-secondary">{t(`remote.${mode}.terminal.${status}`)}</p>
      {error && <p role="alert" className="break-words text-xs text-danger">{error}</p>}
      <div ref={host} className="h-56 overflow-hidden rounded" aria-label={t(`remote.${mode}.terminal`)} />
    </div>
  );
}
