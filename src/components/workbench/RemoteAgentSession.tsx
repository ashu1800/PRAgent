import { useId, useRef, useState, type FormEvent } from "react";
import { useI18n } from "@/lib/i18n";
import { api } from "@/lib/tauri";

interface Exchange {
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
    request.current = true;
    onBusyChange(true);
    setError("");
    setDraft("");
    setHistory((old) => [...old.slice(-19), { prompt: message, answer: "", status: "running" }]);
    try {
      const status = await api.remoteWorkspacePrompt(connectionId, message, (event) => {
        updateActive((turn) => event.type === "text"
          ? { ...turn, answer: turn.answer + event.delta }
          : { ...turn, lastTool: event.tool });
      });
      updateActive((turn) => ({ ...turn, status }));
    } catch (cause) {
      onDisconnected(String(cause));
    } finally {
      request.current = false;
      onBusyChange(false);
    }
  }

  async function stop() {
    updateActive((turn) => ({ ...turn, status: "stopping" }));
    try {
      await api.remoteWorkspaceStopPrompt(connectionId);
    } catch (cause) {
      onDisconnected(String(cause));
    }
  }

  return (
    <section className="space-y-3 rounded-lg border border-bd-subtle p-3" aria-label={t("remote.agent.title")}>
      <p className="text-xs text-tx-secondary">{t("remote.agent.help")}</p>
      {history.length > 0 && <ol className="max-h-64 space-y-3 overflow-auto text-sm" aria-label={t("remote.agent.history")}>
        {history.map((turn, index) => (
          <li key={index} className="space-y-1 rounded-lg border border-bd-subtle p-2">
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
        <textarea id={promptId} value={draft} onChange={(event) => setDraft(event.target.value)} rows={2} maxLength={32_768}
          className="w-full rounded-lg border border-bd-strong bg-composer px-3 py-2 text-sm focus-visible:outline focus-visible:outline-bd-focus" />
        <div className="flex gap-2">
          <button type="submit" disabled={busy || !draft.trim()} className={buttonClass}>{t("remote.agent.send")}</button>
          {busy && <button type="button" disabled={active.status === "stopping"} className={buttonClass} onClick={() => void stop()}>{t("remote.agent.stop")}</button>}
        </div>
      </form>
    </section>
  );
}
