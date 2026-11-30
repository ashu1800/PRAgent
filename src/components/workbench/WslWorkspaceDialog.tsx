import { lazy, Suspense, useEffect, useId, useRef, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import { File, Folder, GitBranch, X } from "lucide-react";
import { api } from "@/lib/tauri";
import { useFocusTrap } from "@/lib/useFocusTrap";
import { useI18n } from "@/lib/i18n";
import type { FilePreviewPayload, FileTreeNode, RemoteGitStatus, RemoteWorkspaceConnection, WslWorkspaceTarget } from "@/types/ipc";
import RemoteAgentSession from "./RemoteAgentSession";

const inputClass = "w-full rounded-lg border border-bd-strong bg-composer px-3 py-2 text-sm text-tx-primary focus-visible:outline focus-visible:outline-bd-focus";
const buttonClass = "rounded-lg border border-bd-subtle px-3 py-2 text-xs text-tx-primary hover:bg-hover disabled:opacity-50";
const initialTarget: WslWorkspaceTarget = { distribution: "", cwd: "", executable: "/usr/local/bin/pragent-cli" };
const RemoteTerminal = lazy(() => import("./RemoteTerminal"));

export default function WslWorkspaceDialog({ onClose }: { onClose: () => void }) {
  const { t } = useI18n();
  const title = useId();
  const dialog = useFocusTrap<HTMLDivElement>(true);
  const [target, setTarget] = useState(initialTarget);
  const [connection, setConnection] = useState<RemoteWorkspaceConnection>();
  const [files, setFiles] = useState<FileTreeNode[]>([]);
  const [directory, setDirectory] = useState<string>();
  const [git, setGit] = useState<RemoteGitStatus>();
  const [preview, setPreview] = useState<FilePreviewPayload>();
  const [terminalOpen, setTerminalOpen] = useState(false);
  const [agentOpen, setAgentOpen] = useState(false);
  const [agentBusy, setAgentBusy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const closed = useRef(false);
  const activeId = useRef<string | undefined>(undefined);

  useEffect(() => {
    closed.current = false;
    return () => {
      closed.current = true;
      const id = activeId.current;
      if (id) void api.remoteWorkspaceDisconnect(id).catch(() => {});
    };
  }, []);

  async function perform(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (cause) {
      if (!closed.current) {
        setError(String(cause));
        setPreview(undefined);
        setGit(undefined);
        setFiles([]);
        setTerminalOpen(false);
        setAgentOpen(false);
        setAgentBusy(false);
      }
    } finally {
      if (!closed.current) setBusy(false);
    }
  }

  async function connect(event: FormEvent) {
    event.preventDefault();
    await perform(async () => {
      const next = await api.remoteWorkspaceConnectWsl(target);
      if (closed.current) {
        await api.remoteWorkspaceDisconnect(next.connectionId);
        return;
      }
      activeId.current = next.connectionId;
      setConnection(next);
      setTerminalOpen(false);
      setAgentOpen(false);
      setAgentBusy(false);
      setDirectory(undefined);
      setPreview(undefined);
      setFiles([]);
      setGit(undefined);
      const tree = await api.remoteWorkspaceTree(next.connectionId);
      if (closed.current) return;
      setFiles(tree);
      try {
        const status = await api.remoteWorkspaceGitStatus(next.connectionId);
        if (!closed.current) setGit(status);
      } catch (cause) {
        if (!closed.current) setError(String(cause));
      }
    });
  }

  async function open(path?: string, isDirectory = true) {
    if (!connection) return;
    await perform(async () => {
      if (isDirectory) {
        const tree = await api.remoteWorkspaceTree(connection.connectionId, path);
        if (closed.current) return;
        setDirectory(path);
        setFiles(tree);
        setPreview(undefined);
      } else if (path) {
        const result = await api.remoteWorkspacePreview(connection.connectionId, path);
        if (!closed.current) setPreview(result);
      }
    });
  }

  async function disconnect() {
    await perform(async () => {
      if (activeId.current) await api.remoteWorkspaceDisconnect(activeId.current);
      if (closed.current) return;
      activeId.current = undefined;
      setConnection(undefined);
      setTerminalOpen(false);
      setAgentOpen(false);
      setAgentBusy(false);
      setFiles([]);
      setGit(undefined);
      setPreview(undefined);
    });
  }

  function agentDisconnected(id: string, cause: string) {
    if (closed.current || activeId.current !== id) return;
    setError(cause);
    setAgentOpen(false);
    setAgentBusy(false);
    setTerminalOpen(false);
    setPreview(undefined);
    setGit(undefined);
    setFiles([]);
  }

  return createPortal(
    <div className="fixed inset-0 z-[105] grid place-items-center bg-black/35 p-4" onClick={onClose}>
      <div ref={dialog} role="dialog" aria-modal="true" aria-labelledby={title} aria-busy={busy}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); onClose(); } }}
        className="w-full max-w-3xl max-h-[85vh] overflow-auto rounded-[var(--ui-radius-dialog)] border border-bd-strong bg-elevated text-tx-primary dsw-shadow-popover">
        <header className="flex items-start justify-between gap-4 border-b border-bd-subtle p-4">
          <div>
            <h2 id={title} className="text-sm font-semibold">{t("remote.wsl.title")}</h2>
            <p className="mt-1 text-xs text-tx-secondary">{t("remote.wsl.help")}</p>
          </div>
          <button className={buttonClass} type="button" aria-label={t("chat.dismiss")} onClick={onClose}><X className="size-4" /></button>
        </header>
        <div className="space-y-4 p-4">
          <form onSubmit={(event) => void connect(event)} className="space-y-3">
            <fieldset disabled={busy || Boolean(connection)} className="grid gap-3 sm:grid-cols-2">
              {(["distribution", "cwd", "executable"] as const).map((field) => (
                <label key={field} className="space-y-1 text-xs text-tx-secondary">
                  <span>{t(`remote.wsl.${field}`)}</span>
                  <input className={inputClass} value={target[field]} required autoComplete="off" spellCheck={false}
                    maxLength={field === "distribution" ? 128 : 4096}
                    onChange={(event) => setTarget((old) => ({ ...old, [field]: event.target.value }))} />
                </label>
              ))}
            </fieldset>
            <div className="flex items-center gap-2">
              <button className={buttonClass} type="submit" disabled={busy}>{t(connection ? "remote.wsl.reconnect" : "remote.wsl.connect")}</button>
              {connection && <button className={buttonClass} type="button" disabled={busy} onClick={() => void disconnect()}>{t("remote.wsl.disconnect")}</button>}
              {busy && <span role="status" className="text-xs text-tx-secondary">{t("remote.wsl.loading")}</span>}
            </div>
          </form>
          {error && <p role="alert" className="break-words rounded-lg bg-danger-bg p-3 text-xs text-danger">{error}</p>}
          {connection && (
            <section className="space-y-3">
              <p className="break-all text-xs text-tx-secondary">WSL · {target.distribution} · {connection.identity.cwd} · {connection.identity.arch}</p>
              <div className="flex flex-wrap gap-2">
                <button className={buttonClass} type="button" aria-expanded={terminalOpen} disabled={busy || agentBusy}
                  onClick={() => setTerminalOpen((open) => !open)}>{t("remote.wsl.terminal")}</button>
                <button className={buttonClass} type="button" aria-expanded={agentOpen} disabled={busy || agentOpen}
                  onClick={() => setAgentOpen(true)}>{t("remote.agent.title")}</button>
              </div>
              {terminalOpen && <Suspense fallback={<p role="status">{t("remote.wsl.terminal.connecting")}</p>}><RemoteTerminal key={connection.connectionId} connectionId={connection.connectionId} /></Suspense>}
              {agentOpen && <RemoteAgentSession key={connection.connectionId} connectionId={connection.connectionId}
                onDisconnected={(cause) => agentDisconnected(connection.connectionId, cause)}
                onBusyChange={(next) => { if (!closed.current && activeId.current === connection.connectionId) setAgentBusy(next); }} />}
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="rounded-lg border border-bd-subtle p-2">
                  <button className={buttonClass} type="button" disabled={busy || agentBusy} onClick={() => void open()}>{t("remote.wsl.root")}</button>
                  {directory && <p className="mt-1 break-all text-xs text-tx-secondary">{directory}</p>}
                  <ul className="mt-1 max-h-48 overflow-auto">
                    {files.map((file) => (
                      <li key={file.relPath}>
                        <button type="button" disabled={busy || agentBusy} className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs hover:bg-hover disabled:opacity-50"
                          onClick={() => void open(file.relPath, file.isDir)}>
                          {file.isDir ? <Folder className="size-4 shrink-0" /> : <File className="size-4 shrink-0" />}
                          <span className="break-all">{file.name}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
                <div className="rounded-lg border border-bd-subtle p-2 text-xs">
                  <p className="flex items-center gap-2"><GitBranch className="size-4 shrink-0" />{!git ? t("remote.wsl.gitUnavailable") : !git.isGitRepo ? t("remote.wsl.noGit") : (git.branch || t("remote.wsl.detached"))}</p>
                  <ul className="mt-2 max-h-44 overflow-auto">
                    {git?.files.map((file) => <li className="break-all font-mono" key={file.path}>{file.index}{file.worktree} {file.path}</li>)}
                  </ul>
                  {git?.omitted && <p>{t("remote.wsl.limited")}</p>}
                </div>
              </div>
              {preview && <div className="space-y-2 rounded-lg border border-bd-subtle p-2"><p className="break-all text-xs">{preview.relPath}</p>
                {preview.kind === "text" ? <pre className="max-h-52 overflow-auto whitespace-pre-wrap break-all font-mono text-xs">{preview.content}</pre> : <p className="text-xs text-tx-secondary">{t("remote.wsl.binary")}</p>}
                {preview.truncated && <p className="text-xs text-tx-secondary">{t("remote.wsl.limited")}</p>}
              </div>}
            </section>
          )}
        </div>
      </div>
    </div>, document.body,
  );
}
