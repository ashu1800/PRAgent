import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useI18n } from "@/lib/i18n";
import { api } from "@/lib/tauri";
import { isRemoteWorkspaceConnectionLost } from "@/lib/remoteWorkspaceError";

interface Exchange {
  id: number;
  prompt: string;
  answer: string;
  lastTool?: string;
  status: "running" | "stopping" | "completed" | "aborted" | "error";
}

const buttonClass = "rounded-lg border border-bd-subtle px-3 py-2 text-xs text-tx-primary hover:bg-hover disabled:opacity-50";

export default function RemoteAgentSession({ connectionId, onDisconnected, onBusyChange }: {
  connectionId: string;
  onDisconnected: (error: string) => void;
  onBusyChange: (busy: boolean) => void;
}) {
  const { t } = useI18n();
  const promptId = useId();
  const [draft, setDraft] = useState("");
  const [history, setHistory] = useState<Exchange[]>([]);
  const [error, setError] = useState("");
  const request = useRef(false);
  const nextExchangeId = useRef(1);
  const listRef = useRef<HTMLOListElement>(null);
  const mountedRef = useRef(true);
  const connRef = useRef(connectionId);
  connRef.current = connectionId;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [history]);

  const active = history[history.length - 1];
  const busy = active?.status === "running" || active?.status === "stopping";

  function updateActive(update: (exchange: Exchange) => Exchange) {
    setHistory((old) => {
      const last = old[old.length - 1];
      return last ? [...old.slice(0, -1), update(last)] : old;
    });
  }

  async function send(event: FormEvent) {
    event.preventDefault();
    const message = draft.trim();
    if (request.current || !message) return;
    if (new TextEncoder().encode(message).length > 32_768) {
      setError(t("remote.agent.tooLong"));
      return;
    }
    const targetConn = connectionId;
    const exchangeId = nextExchangeId.current++;
    request.current = true;
    onBusyChange(true);
    setError("");
    setDraft("");
    setHistory((old) => [...old.slice(-19), { id: exchangeId, prompt: message, answer: "", status: "running" }]);
    try {
      const status = await api.remoteWorkspacePrompt(targetConn, message, (ev) => {
        if (!mountedRef.current || connRef.current !== targetConn) return;
        updateActive((turn) => ev.type === "text"
          ? { ...turn, answer: turn.answer + ev.delta }
          : { ...turn, lastTool: ev.tool });
      });
      if (!mountedRef.current || connRef.current !== targetConn) return;
      updateActive((turn) => ({ ...turn, status }));
    } catch (cause) {
      if (!mountedRef.current || connRef.current !== targetConn) return;
      if (isRemoteWorkspaceConnectionLost(cause)) {
        onDisconnected(String(cause));
      } else {
        setError(String(cause));
        updateActive((turn) => ({ ...turn, status: "error" }));
      }
    } finally {
      if (mountedRef.current) {
        request.current = false;
        onBusyChange(false);
      }
    }
  }

  async function stop() {
    const targetConn = connectionId;
    updateActive((turn) => ({ ...turn, status: "stopping" }));
    try {
      await api.remoteWorkspaceStopPrompt(targetConn);
    } catch (cause) {
      if (!mountedRef.current || connRef.current !== targetConn) return;
      setError(String(cause));
      updateActive((turn) => (turn.status === "stopping" ? { ...turn, status: "running" } : turn));
    }
  }

  return (
    <section className="space-y-3 rounded-lg border border-bd-subtle p-3" aria-label={t("remote.agent.title")}>
      <p className="text-xs text-tx-secondary">{t("remote.agent.help")}</p>
      {history.length > 0 && <ol ref={listRef} className="max-h-64 space-y-3 overflow-auto text-sm" aria-label={t("remote.agent.history")}>
        {history.map((turn) => (
          <li key={turn.id} className="space-y-1 rounded-lg border border-bd-subtle p-2">
            <p className="whitespace-pre-wrap break-words font-medium">{turn.prompt}</p>
            {turn.answer && <p className="whitespace-pre-wrap break-words">{turn.answer}</p>}
            <p className="text-xs text-tx-secondary" role={turn === active ? "status" : undefined}>
              {t(`remote.agent.status.${turn.status}`)}{turn.lastTool && ` · ${turn.lastTool}`}
            </p>
          </li>
        ))}
      </ol>}
      {error && <p role="alert" className="text-xs text-danger">{error}</p>}
      <form onSubmit={(event) => void send(event)} className="space-y-2">
        <label htmlFor={promptId} className="text-xs text-tx-secondary">{t("remote.agent.prompt")}</label>
        <textarea id={promptId} value={draft}
          onChange={(event) => { setDraft(event.target.value); if (error) setError(""); }}
          rows={2} maxLength={32_768}
          className="w-full rounded-lg border border-bd-strong bg-composer px-3 py-2 text-sm focus-visible:outline focus-visible:outline-bd-focus" />
        <div className="flex gap-2">
          <button type="submit" disabled={busy || !draft.trim()} className={buttonClass}>{t("remote.agent.send")}</button>
          {busy && <button type="button" disabled={active.status === "stopping"} className={buttonClass} onClick={() => void stop()}>{t("remote.agent.stop")}</button>}
        </div>
      </form>
    </section>
  );
}
