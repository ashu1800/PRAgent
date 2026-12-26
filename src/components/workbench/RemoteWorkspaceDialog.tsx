import { lazy, Suspense, useEffect, useId, useRef, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import { File, Folder, GitBranch, X } from "lucide-react";
import { api } from "@/lib/tauri";
import { useFocusTrap } from "@/lib/useFocusTrap";
import { useI18n } from "@/lib/i18n";
import { ModalBackdrop } from "@/components/ui/ModalShell";
import { Select } from "@/components/ui/Select";
import type { FilePreviewPayload, FileTreeNode, RemoteGitStatus, RemoteWorkspaceConnection, SshWorkspaceTarget, WslWorkspaceTarget } from "@/types/ipc";
import RemoteAgentSession from "./RemoteAgentSession";

const inputClass = "w-full rounded-lg border border-bd-strong bg-composer px-3 py-2 text-sm text-tx-primary transition-[border-color,box-shadow] focus-visible:outline focus-visible:outline-bd-focus";
const buttonClass = "rounded-lg border border-bd-subtle px-3 py-2 text-xs text-tx-primary transition-[background-color,color,transform] hover:bg-hover active:scale-[0.98] disabled:opacity-50 cursor-pointer";
const initialTarget = { distribution: "", host: "", user: "", port: "22", hostKey: "", os: "linux" as "linux" | "windows", authMethod: "key" as "key" | "password", password: "", cwd: "", executable: "/usr/local/bin/pragent-cli" };
const wslFields = ["distribution", "cwd", "executable"] as const;
const sshFields = ["host", "user", "port", "hostKey", "cwd", "executable"] as const;
const fieldLabel = {
  distribution: "remote.wsl.distribution", cwd: "remote.wsl.cwd", executable: "remote.wsl.executable",
  host: "remote.ssh.host", user: "remote.ssh.user", port: "remote.ssh.port", hostKey: "remote.ssh.hostKey",
} as const;
const RemoteTerminal = lazy(() => import("./RemoteTerminal"));

// AppError crosses the IPC boundary as a string. Only this canonical error drops the connection.
function isConnectionLost(cause: unknown): boolean {
  const message = cause instanceof Error ? cause.message : String(cause);
  return message === "Configuration error: Remote workspace disconnected. Reconnect explicitly; no local fallback";
}

export default function RemoteWorkspaceDialog({ mode, onClose }: { mode: "wsl" | "ssh"; onClose: () => void }) {
  const { t } = useI18n();
  const title = useId();
  const dialog = useFocusTrap<HTMLDivElement>(true);
  const [target, setTarget] = useState(initialTarget);
  const [connection, setConnection] = useState<RemoteWorkspaceConnection>();
  const [hasConnected, setHasConnected] = useState(false);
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
  const overlayPressRef = useRef(false);

  useEffect(() => {
    closed.current = false;
    return () => {
      closed.current = true;
      const id = activeId.current;
      if (id) void api.remoteWorkspaceDisconnect(id).catch(() => {});
    };
  }, []);

  async function perform(action: () => Promise<void>, onFailure?: (cause: unknown) => void) {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (cause) {
      if (!closed.current) {
        setError(String(cause));
        onFailure?.(cause);
      }
    } finally {
      if (!closed.current) setBusy(false);
    }
  }

  function resetConnectedUi() {
    setTerminalOpen(false);
    setAgentOpen(false);
    setAgentBusy(false);
    setDirectory(undefined);
    setPreview(undefined);
    setFiles([]);
    setGit(undefined);
  }

  async function connect(event: FormEvent) {
    event.preventDefault();
    await perform(async () => {
      const prevId = activeId.current;
      if (prevId) {
        activeId.current = undefined;
        setConnection(undefined);
        resetConnectedUi();
        await api.remoteWorkspaceDisconnect(prevId).catch(() => {});
      }
      const { distribution, host, user, port, hostKey, cwd, executable } = target;
      const parsedPort = Number(port.trim());
      if (mode === "ssh" && (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535)) {
        throw new Error(t("remote.ssh.port"));
      }
      let next: RemoteWorkspaceConnection;
      if (mode === "wsl") {
        next = await api.remoteWorkspaceConnectWsl({ distribution: distribution.trim(), cwd: cwd.trim(), executable: executable.trim() } satisfies WslWorkspaceTarget);
      } else {
        const sshTarget: SshWorkspaceTarget = {
          host: host.trim(), user: user.trim(), port: parsedPort, hostKey: hostKey.trim(),
          os: target.os, authMethod: target.authMethod,
          ...(target.authMethod === "password" ? { password: target.password } : {}),
          cwd: cwd.trim(), executable: executable.trim(),
        };
        try {
          next = await api.remoteWorkspaceConnectSsh(sshTarget);
        } finally {
          setTarget((old) => ({ ...old, password: "" }));
        }
      }
      if (closed.current) {
        await api.remoteWorkspaceDisconnect(next.connectionId);
        return;
      }
      activeId.current = next.connectionId;
      setConnection(next);
      setHasConnected(true);
      resetConnectedUi();
      // Independent round trips: fetch both together, but a git failure must not
      // block the file tree unless the connection was lost.
      const [treeResult, gitResult] = await Promise.allSettled([
        api.remoteWorkspaceTree(next.connectionId),
        api.remoteWorkspaceGitStatus(next.connectionId),
      ]);
      if (closed.current) return;
      if (treeResult.status === "rejected") throw treeResult.reason;
      setFiles(treeResult.value);
      if (gitResult.status === "fulfilled") setGit(gitResult.value);
      else if (isConnectionLost(gitResult.reason)) throw gitResult.reason;
      else setError(String(gitResult.reason));
    }, (cause) => {
      const id = activeId.current;
      if (id) invalidateConnection(id, String(cause));
    });
  }

  async function open(path?: string, isDirectory = true) {
    if (!connection) return;
    const id = connection.connectionId;
    await perform(async () => {
      if (isDirectory) {
        const tree = await api.remoteWorkspaceTree(id, path);
        if (closed.current || activeId.current !== id) return;
        setDirectory(path);
        setFiles(tree);
        setPreview(undefined);
      } else if (path) {
        // 切换文件时先清空旧预览，读取失败时不能把上一个文件的内容留在面板里。
        setPreview(undefined);
        const result = await api.remoteWorkspacePreview(id, path);
        if (!closed.current && activeId.current === id) setPreview(result);
      }
    }, (cause) => {
      if (isConnectionLost(cause)) invalidateConnection(id, String(cause));
    });
  }

  async function disconnect() {
    await perform(async () => {
      if (activeId.current) await api.remoteWorkspaceDisconnect(activeId.current);
      if (closed.current) return;
      activeId.current = undefined;
      setConnection(undefined);
      resetConnectedUi();
    });
  }

  function invalidateConnection(id: string, cause: string) {
    if (closed.current || activeId.current !== id) return;
    activeId.current = undefined;
    setConnection(undefined);
    setError(cause);
    resetConnectedUi();
    void api.remoteWorkspaceDisconnect(id).catch(() => {});
  }

  return createPortal(
    <ModalBackdrop
      state="open"
      className="z-[105] p-4"
      onMouseDown={(event) => {
        overlayPressRef.current = event.target === event.currentTarget;
      }}
      onClick={(event) => {
        const startedOnBackdrop = overlayPressRef.current;
        overlayPressRef.current = false;
        if (event.target === event.currentTarget && startedOnBackdrop) {
          onClose();
        }
      }}
    >
      <div ref={dialog} role="dialog" aria-modal="true" aria-labelledby={title} aria-busy={busy}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === "Escape") {
            if (event.target instanceof HTMLElement && event.target.closest(".xterm")) return;
            event.stopPropagation();
            onClose();
          }
        }}
        className="pragent-animate-modal relative z-10 w-full max-w-3xl max-h-[85vh] overflow-auto rounded-[var(--ui-radius-dialog)] border border-bd-strong bg-elevated text-tx-primary dsw-shadow-popover">
        <header className="flex items-start justify-between gap-4 border-b border-bd-subtle p-4">
          <div>
            <h2 id={title} className="text-sm font-semibold">{t(`remote.${mode}.title`)}</h2>
            <p className="mt-1 text-xs text-tx-secondary">{t(`remote.${mode}.help`)}</p>
          </div>
          <button className={buttonClass} type="button" aria-label={t("chat.dismiss")} onClick={onClose}><X className="size-4" /></button>
        </header>
        <div className="space-y-4 p-4">
          <form onSubmit={(event) => void connect(event)} className="space-y-3">
            {mode === "ssh" && (
              <fieldset disabled={busy || Boolean(connection)} className="grid gap-3 sm:grid-cols-2">
                <label className="space-y-1 text-xs text-tx-secondary">
                  <span>{t("remote.ssh.remoteOs")}</span>
                  <Select
                    className={inputClass}
                    value={target.os}
                    ariaLabel={t("remote.ssh.remoteOs")}
                    onChange={(value) => setTarget((old) => ({ ...old, os: value as "linux" | "windows", cwd: "", executable: value === "windows" ? "C:\\Program Files\\PRAgent\\pragent-cli.exe" : "/usr/local/bin/pragent-cli" }))}
                  >
                    <option value="linux">Linux</option><option value="windows">Windows</option>
                  </Select>
                </label>
                <label className="space-y-1 text-xs text-tx-secondary">
                  <span>{t("remote.ssh.authentication")}</span>
                  <Select
                    className={inputClass}
                    value={target.authMethod}
                    ariaLabel={t("remote.ssh.authentication")}
                    onChange={(value) => setTarget((old) => ({ ...old, authMethod: value as "key" | "password", password: "" }))}
                  >
                    <option value="key">{t("remote.ssh.keyAuth")}</option><option value="password">{t("remote.ssh.passwordAuth")}</option>
                  </Select>
                </label>
              </fieldset>
            )}
            <fieldset disabled={busy || Boolean(connection)} className="grid gap-3 sm:grid-cols-2">
              {(mode === "wsl" ? wslFields : sshFields).map((field) => (
                <label key={field} className="space-y-1 text-xs text-tx-secondary">
                  <span>{t(fieldLabel[field])}</span>
                  <input className={inputClass} value={target[field]} required autoComplete="off" spellCheck={false}
                    type={field === "port" ? "number" : "text"}
                    step={field === "port" ? 1 : undefined}
                    min={field === "port" ? 1 : undefined} max={field === "port" ? 65_535 : undefined}
                    maxLength={field === "distribution" ? 128 : 4096}
                    onChange={(event) => setTarget((old) => ({ ...old, [field]: event.target.value }))} />
                </label>
              ))}
              {mode === "ssh" && target.authMethod === "password" && (
                <label className="space-y-1 text-xs text-tx-secondary">
                  <span>{t("remote.ssh.password")}</span>
                  <input className={inputClass} value={target.password} required type="password" autoComplete="new-password" maxLength={1023}
                    onChange={(event) => setTarget((old) => ({ ...old, password: event.target.value }))} />
                </label>
              )}
            </fieldset>
            {mode === "ssh" && <p className="text-xs text-tx-tertiary">{t(target.os === "windows" ? "remote.ssh.windowsPathHelp" : "remote.ssh.linuxPathHelp")}</p>}
            <div className="flex items-center gap-2">
              <button className={buttonClass} type="submit" disabled={busy}>{t(hasConnected ? "remote.wsl.reconnect" : "remote.wsl.connect")}</button>
              {connection && <button className={buttonClass} type="button" disabled={busy} onClick={() => void disconnect()}>{t("remote.wsl.disconnect")}</button>}
              {busy && <span role="status" className="text-xs text-tx-secondary">{t("remote.wsl.loading")}</span>}
            </div>
          </form>
          {error && <p role="alert" className="break-words rounded-lg bg-danger-bg p-3 text-xs text-danger">{error}</p>}
          {connection && (
            <section className="space-y-3">
              <p className="break-all text-xs text-tx-secondary">{mode === "wsl" ? `WSL · ${target.distribution}` : `SSH · ${target.user}@${target.host}:${target.port}`} · {connection.identity.cwd} · {connection.identity.arch}</p>
              <div className="flex flex-wrap gap-2">
                <button className={buttonClass} type="button" aria-expanded={terminalOpen} disabled={busy || agentBusy}
                  onClick={() => setTerminalOpen((open) => !open)}>{t(`remote.${mode}.terminal`)}</button>
                <button className={buttonClass} type="button" aria-expanded={agentOpen} disabled={busy || agentOpen}
                  onClick={() => setAgentOpen(true)}>{t("remote.agent.title")}</button>
              </div>
              {terminalOpen && <Suspense fallback={<p role="status">{t(`remote.${mode}.terminal.connecting`)}</p>}><RemoteTerminal key={connection.connectionId} connectionId={connection.connectionId} mode={mode} /></Suspense>}
              {agentOpen && <RemoteAgentSession key={connection.connectionId} connectionId={connection.connectionId}
                onDisconnected={(cause) => invalidateConnection(connection.connectionId, cause)}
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
    </ModalBackdrop>, document.body,
  );
}
