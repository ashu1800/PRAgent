import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { FileText, Link2, Plus, X } from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { useI18n } from "@/lib/i18n";
import { Select } from "@/components/ui/Select";
import { api } from "@/lib/tauri";
import { normalizeWorkspacePathKey } from "@/lib/agentHelpers";
import { isValidTaskArtifactUrl } from "@/lib/taskArtifacts";
import { useAppStore } from "@/stores/useAppStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import type { TaskArtifacts as Snapshot, TaskArtifactEdit, TaskEvidenceTarget } from "@/types/ipc";

const control = "min-h-8 rounded border border-bd-subtle px-2 text-tx-primary focus-visible:ring-1 focus-visible:ring-accent disabled:opacity-60";
const input = `${control} w-full min-w-0 bg-canvas`;

export function TaskArtifacts({ sessionId, target }: { sessionId: string; target: TaskEvidenceTarget }) {
  const { t } = useI18n();
  const id = useId();
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [error, setError] = useState<string | null>();
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [kind, setKind] = useState<"file" | "link">("file");
  const [label, setLabel] = useState("");
  const [address, setAddress] = useState("");
  const active = useRef(false);
  const running = useSessionStore((state) => Boolean(state.runStates[sessionId]?.isRunning));
  const targetKind = target.kind;
  const taskId = target.taskId;
  const treeId = target.kind === "timeline" ? target.treeId : undefined;

  useEffect(() => {
    active.current = true;
    let cancelled = false;
    setSnapshot(undefined);
    setError(undefined);
    void api.taskListArtifacts(sessionId, targetKind === "timeline" && treeId !== undefined
      ? { kind: targetKind, treeId, taskId } : { kind: "team", taskId }).then(
      (next) => { if (!cancelled) setSnapshot(next); },
      () => { if (!cancelled) setError(null); },
    );
    return () => { cancelled = true; active.current = false; };
  }, [sessionId, targetKind, taskId, treeId, attempt]);

  const change = async (edit: TaskArtifactEdit) => {
    if (!snapshot || busy || running) return;
    setBusy(true);
    setError(undefined);
    try {
      setSnapshot(await api.taskEditArtifact(sessionId, target, snapshot.revision, edit));
      if (edit.action === "add") {
        setEditing(false);
        setLabel("");
        setAddress("");
      }
    } catch (failure) {
      setError(String(failure));
    } finally {
      setBusy(false);
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const trimmedLabel = label.trim();
    const trimmedAddress = address.trim();
    if (!trimmedLabel || !trimmedAddress || busy || running) return;
    if (kind === "link" && !isValidTaskArtifactUrl(trimmedAddress)) {
      setError(t("taskArtifacts.invalidLink"));
      return;
    }
    void change({
      action: "add",
      label: trimmedLabel,
      link: kind === "file" ? { kind, path: trimmedAddress } : { kind, url: trimmedAddress },
    });
  };

  const open = async (artifactId: string) => {
    if (!snapshot || busy) return;
    const leaf = useSessionStore.getState().current?.activeLeafId;
    const isCurrent = () => {
      const current = useSessionStore.getState().current;
      return active.current && current?.sessionId === sessionId && current.activeLeafId === leaf;
    };
    const isWorkspace = () => normalizeWorkspacePathKey(useWorkspaceStore.getState().cwd) === normalizeWorkspacePathKey(snapshot.cwd);
    setBusy(true);
    setError(undefined);
    try {
      const link = await api.taskArtifactDestination(sessionId, target, snapshot.revision, artifactId);
      if (!isCurrent()) return;
      if (link.kind === "link") {
        if (!/^https:\/\//i.test(link.url)) {
          setError(t("taskArtifacts.openError"));
          return;
        }
        await openUrl(link.url);
      } else if (isWorkspace()) {
        const result = await useWorkspaceStore.getState().openFilePreview(link.path);
        if (result === "file") {
          if (isCurrent() && isWorkspace()) useAppStore.getState().setActiveMainView("files");
        } else if (result === null && isCurrent()) {
          setError(t("taskArtifacts.openError"));
        }
      } else if (isCurrent()) {
        setError(t("taskArtifacts.openError"));
      }
    } catch (failure) {
      if (isCurrent()) setError(String(failure));
    } finally {
      if (active.current) setBusy(false);
    }
  };

  const resetForm = () => {
    setEditing(false);
    setLabel("");
    setAddress("");
    setError(undefined);
  };

  return (
    <div className="space-y-2 border-b border-bd-subtle pb-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="font-medium text-tx-primary">{t("taskArtifacts.title")}</h4>
        {snapshot && !editing && (
          <button type="button" onClick={() => { setEditing(true); setError(undefined); }} disabled={busy || running || snapshot.items.length >= 12}
            className={`${control} inline-flex items-center gap-1 hover:bg-hover`}>
            <Plus aria-hidden="true" className="size-3.5" />{t("taskArtifacts.add")}
          </button>
        )}
      </div>
      {!snapshot && error === undefined && <p aria-live="polite" className="text-tx-muted">{t("taskArtifacts.loading")}</p>}
      {snapshot?.items.length === 0 && !editing && <p className="text-tx-muted">{t("taskArtifacts.empty")}</p>}
      {running && <p className="text-tx-muted">{t("taskArtifacts.wait")}</p>}
      {snapshot && snapshot.items.length > 0 && (
        <ul className="space-y-1">
          {snapshot.items.map((item) => {
            const Icon = item.kind === "file" ? FileText : Link2;
            return (
              <li key={item.id} className="flex items-center gap-1 rounded border border-bd-subtle">
                <button type="button" disabled={busy} onClick={() => void open(item.id)}
                  className="flex min-h-8 min-w-0 flex-1 items-center gap-1.5 rounded px-2 py-1 text-left hover:bg-hover focus-visible:ring-1 focus-visible:ring-accent">
                  <Icon aria-hidden="true" className="size-3.5 shrink-0 text-tx-muted" />
                  <span className="min-w-0 break-all text-tx-primary">
                    <span className="block font-medium">{item.label}</span>
                    <span className="block font-mono text-tx-muted">{item.kind === "file" ? item.path : item.url}</span>
                  </span>
                </button>
                <button type="button" disabled={busy || running} onClick={() => void change({ action: "remove", id: item.id })}
                  className={`${control} mx-1 hover:bg-hover`} aria-label={t("taskArtifacts.remove", { label: item.label })}>
                  <X aria-hidden="true" className="size-3.5" />
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {editing && (
        <form onSubmit={submit} className="space-y-2 rounded border border-bd-subtle p-2">
          <fieldset disabled={busy || running} className="space-y-2">
            <label htmlFor={`${id}-kind`} className="block space-y-1">
              <span className="text-tx-secondary">{t("taskArtifacts.kind")}</span>
              <Select id={`${id}-kind`} value={kind} ariaLabel={t("taskArtifacts.kind")} className={input} onChange={(value) => {
                setKind(value === "link" ? "link" : "file");
                setAddress("");
              }}>
                <option value="file">{t("taskArtifacts.file")}</option>
                <option value="link">{t("taskArtifacts.link")}</option>
              </Select>
            </label>
            <label htmlFor={`${id}-label`} className="block space-y-1">
              <span className="text-tx-secondary">{t("taskArtifacts.label")}</span>
              <input id={`${id}-label`} className={input} required maxLength={120} value={label} onChange={(event) => setLabel(event.target.value)} />
            </label>
            <label htmlFor={`${id}-address`} className="block space-y-1">
              <span className="text-tx-secondary">{t(kind === "file" ? "taskArtifacts.path" : "taskArtifacts.url")}</span>
              <input id={`${id}-address`} className={`${input} font-mono`} type={kind === "link" ? "url" : "text"}
                required maxLength={kind === "file" ? 1024 : 2048} autoComplete="off"
                value={address} onChange={(event) => setAddress(event.target.value)} />
            </label>
            <p className="text-tx-muted">{t(kind === "file" ? "taskArtifacts.fileHint" : "taskArtifacts.linkHint")}</p>
            <div className="flex flex-wrap justify-end gap-2">
              <button type="button" onClick={resetForm} className={`${control} hover:bg-hover`}>{t("common.cancel")}</button>
              <button type="submit" disabled={!label.trim() || !address.trim()} className={`${control} bg-active hover:bg-hover`}>{t("taskArtifacts.save")}</button>
            </div>
          </fieldset>
        </form>
      )}
      {error !== undefined && (
        <div className="flex flex-wrap items-center gap-1">
          <p role="alert" className="min-w-0 break-words text-danger">{error ?? t("taskArtifacts.loadError")}</p>
          <button type="button" disabled={busy} onClick={() => {
            // 编辑失败后刷新只重取列表并保留草稿；初次加载失败才清空表单。
            if (!snapshot) resetForm();
            else setError(undefined);
            setSnapshot(undefined);
            setAttempt((count) => count + 1);
          }} className={`${control} hover:bg-hover`}>{t("taskArtifacts.refresh")}</button>
        </div>
      )}
    </div>
  );
}
