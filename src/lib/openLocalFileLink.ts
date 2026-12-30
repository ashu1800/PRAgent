import { normalizeWorkspacePathKey } from "@/lib/agentHelpers";
import { api } from "@/lib/tauri";
import { translate } from "@/lib/i18n";
import { appAlert } from "@/components/ui/AppDialog";
import { resolveLocalFileAbsolutePath, resolveDownloadsDir, resolveDownloadsFolderRelativePath } from "@/lib/localFileLinks";
import { useAppStore } from "@/stores/useAppStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { fileLineRange, parseFileHrefPath } from "@/lib/filePresentation";

export async function openLocalFileInBrowserHref(href: string) {
  const parsed = parseFileHrefPath(href);
  const cwd = useWorkspaceStore.getState().cwd;
  const downloadsDir = resolveDownloadsFolderRelativePath(href) ? await resolveDownloadsDir() : null;
  const absolute = resolveLocalFileAbsolutePath(href, cwd, downloadsDir);
  const locale = useAppStore.getState().locale;
  if (!absolute) {
    void appAlert({
      title: translate(locale, "chat.fileLinkNoWorkspace", { path: parsed || href }),
    });
    return;
  }
  api.workspaceOpenFileInBrowser(absolute).catch(() => {
    void appAlert({ title: translate(locale, "chat.fileOpenFailed", { path: parsed || href }) });
  });
}

/** Opens a local file link in the Files preview, falling back to the Downloads alias or its folder. */
export async function openLocalFileHref(href: string) {
  const parsed = parseFileHrefPath(href);
  const { cwd, openFilePreview } = useWorkspaceStore.getState();
  const normParsed = normalizeWorkspacePathKey(parsed);
  const normCwd = cwd ? normalizeWorkspacePathKey(cwd) : "";
  const cleanParsed = parsed.replace(/\\/g, "/").replace(/\/+$/, "");
  const cleanCwd = cwd ? cwd.replace(/\\/g, "/").replace(/\/+$/, "") : "";

  let relPath: string | null = null;
  if (!/^(?:\/|[a-z]:\/)/i.test(cleanParsed)) {
    relPath = cleanParsed.replace(/^\.\//, "");
  } else if (normCwd && (normParsed === normCwd || normParsed.startsWith(`${normCwd}${normParsed.includes("\\") || normCwd.includes("\\") ? "\\" : "/"}`))) {
    relPath = cleanParsed.slice(cleanCwd.length).replace(/^\/+/, "");
  }

  const notify = (key: "chat.fileLinkNoWorkspace" | "chat.fileOpenFailed") => {
    void appAlert({ title: translate(useAppStore.getState().locale, key, { path: parsed }) });
  };

  const openDownloadsPreview = async (): Promise<boolean> => {
    const relativePath = resolveDownloadsFolderRelativePath(parsed);
    if (!relativePath) return false;
    const result = await openFilePreview(relativePath, fileLineRange(href), resolveDownloadsDir());
    if (result === null) return false;
    if (result === "file") useAppStore.getState().setActiveMainView("files");
    return true;
  };

  if (resolveDownloadsFolderRelativePath(parsed)) {
    if (await openDownloadsPreview()) return;
    notify(cwd ? "chat.fileOpenFailed" : "chat.fileLinkNoWorkspace");
    return;
  }

  if (relPath) {
    if (!cwd) {
      if (await openDownloadsPreview()) return;
      notify("chat.fileLinkNoWorkspace");
      return;
    }
    const result = await openFilePreview(relPath, fileLineRange(href));
    if (result !== null) {
      if (result === "file") useAppStore.getState().setActiveMainView("files");
      return;
    }
    if (await openDownloadsPreview()) return;
    notify("chat.fileOpenFailed");
    return;
  }

  const parentDir = parsed.replace(/[\\/][^\\/]*$/, "") || parsed;
  api.workspaceOpenDir(parentDir).catch(() => notify("chat.fileOpenFailed"));
}
