import { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { openUrl } from "@tauri-apps/plugin-opener";
import "@xterm/xterm/css/xterm.css";
import { api } from "@/lib/tauri";
import { useI18n } from "@/lib/i18n";
import { useAppStore } from "@/stores/useAppStore";

function readRemoteXtermTheme() {
  const tokens = getComputedStyle(document.documentElement);
  return {
    background: tokens.getPropertyValue("--ui-term-bg").trim(),
    foreground: tokens.getPropertyValue("--ui-term-fg").trim(),
    cursor: tokens.getPropertyValue("--ui-term-cursor").trim(),
    selectionBackground: tokens.getPropertyValue("--ui-term-selection").trim(),
  };
}

export default function RemoteTerminal({ connectionId, mode }: { connectionId: string; mode: "wsl" | "ssh" }) {
  const { t } = useI18n();
  const host = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const ptyIdRef = useRef<string | undefined>(undefined);
  const exitedRef = useRef(false);
  const resolvedTheme = useAppStore((s) => s.resolvedTheme);
  const palettePreset = useAppStore((s) => s.experience.palettePreset);
  const preferLocalAnthropicFonts = useAppStore((s) => s.preferLocalAnthropicFonts);
  const fontFamilyMono = useAppStore((s) => s.fontFamilyMono);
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
      theme: readRemoteXtermTheme(),
      disableStdin: true,
    });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.loadAddon(
      new WebLinksAddon((_event, uri) => {
        if (!/^https?:\/\//i.test(uri)) return;
        openUrl(uri).catch(() => {});
      })
    );
    terminal.open(element);
    termRef.current = terminal;
    fitRef.current = fit;
    try { fit.fit(); } catch { }
    let id: string | undefined;
    let disposed = false;
    let exited = false;
    let resizeRaf = 0;
    const fail = (cause: unknown) => {
      if (disposed || exited) return;
      exited = true;
      exitedRef.current = true;
      terminal.options.disableStdin = true;
      setStatus("closed");
      setError(String(cause));
    };
    const input = terminal.onData((data) => {
      if (id && !exited) void api.terminalWrite(id, data).catch(fail);
    });
    const resize = new ResizeObserver(() => {
      if (resizeRaf) cancelAnimationFrame(resizeRaf);
      resizeRaf = requestAnimationFrame(() => {
        resizeRaf = 0;
        if (!element.clientWidth || !element.clientHeight) return;
        try { fit.fit(); } catch { return; }
        if (id && !exited) void api.terminalResize(id, terminal.cols, terminal.rows).catch(fail);
      });
    });
    resize.observe(element);
    void api.remoteWorkspaceTerminal(connectionId, terminal.cols, terminal.rows, (event) => {
      if (disposed) return;
      if (event.type === "data") terminal.write(event.chunk);
      else {
        exited = true;
        exitedRef.current = true;
        terminal.options.disableStdin = true;
        setStatus("closed");
      }
    }).then((spawned) => {
      if (disposed) return api.terminalKill(spawned.terminalId).catch(() => {});
      id = spawned.terminalId;
      ptyIdRef.current = spawned.terminalId;
      if (!exited) {
        terminal.options.disableStdin = false;
        setStatus("online");
        terminal.focus();
      }
    }).catch(fail);
    return () => {
      disposed = true;
      ptyIdRef.current = undefined;
      exitedRef.current = true;
      if (resizeRaf) cancelAnimationFrame(resizeRaf);
      if (id) void api.terminalKill(id).catch(() => {});
      resize.disconnect();
      input.dispose();
      termRef.current = null;
      fitRef.current = null;
      terminal.dispose();
    };
  }, [connectionId]);

  useEffect(() => {
    if (termRef.current) {
      termRef.current.options.theme = readRemoteXtermTheme();
    }
  }, [resolvedTheme, palettePreset]);

  useEffect(() => {
    const el = host.current;
    if (termRef.current) {
      termRef.current.options.fontFamily =
        getComputedStyle(document.documentElement).getPropertyValue("--ui-font-mono").trim() ||
        "monospace";
      if (el && el.clientWidth > 0 && el.clientHeight > 0) {
        try {
          fitRef.current?.fit();
          if (ptyIdRef.current && !exitedRef.current) {
            void api.terminalResize(ptyIdRef.current, termRef.current.cols, termRef.current.rows).catch(() => {});
          }
        } catch {
          // ignore
        }
      }
    }
  }, [preferLocalAnthropicFonts, fontFamilyMono]);

  return (
    <div className="space-y-2 rounded-lg border border-bd-subtle p-2">
      <p role="status" className="text-xs text-tx-secondary">{t(`remote.${mode}.terminal.${status}`)}</p>
      {error && <p role="alert" className="break-words text-xs text-danger">{error}</p>}
      <div ref={host} className="h-56 overflow-hidden rounded" aria-label={t(`remote.${mode}.terminal`)} />
    </div>
  );
}
