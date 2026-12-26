import { safeCopyText } from "./clipboard";
import { translate, type I18nKey } from "./i18n";
import { api } from "./tauri";
import { appToast, useToastStore } from "./toast";
import { useAppStore } from "@/stores/useAppStore";

function text(key: I18nKey) {
  return translate(useAppStore.getState().locale, key);
}

// 连续按键或重复点击失败时，只保留一条相同提示。
function reportOnce(key: I18nKey, hint: I18nKey) {
  const title = text(key);
  if (useToastStore.getState().items.some((item) => item.tone === "error" && item.title === title)) return;
  appToast.error(title, { message: text(hint) });
}

// 已经有行内成功状态的按钮无需再弹出成功提示。
export async function copyWithFeedback(value: string, success?: I18nKey) {
  const ok = await safeCopyText(value);
  if (!ok) reportOnce("trace.copyFailed", "toast.checkClipboard");
  else if (success) appToast.success(text(success));
  return ok;
}

export async function openFolderWithFeedback(path: string) {
  try {
    await api.workspaceOpenDir(path);
  } catch {
    appToast.error(text("toast.openDirFailed"), {
      message: path,
      action: { label: text("app.retry"), onClick: () => void openFolderWithFeedback(path) },
    });
  }
}

export function reportTerminalInputFailure() {
  reportOnce("term.writeFailed", "term.checkSession");
}

export async function sendCommandWithFeedback(command: string, terminalId?: string) {
  if (!terminalId) {
    if (await safeCopyText(command)) appToast.info(text("term.copiedInstead"));
    else reportOnce("term.notSent", "toast.checkClipboard");
    return;
  }
  try {
    // 不追加换行，也不自动重试：失败前终端可能已收到部分输入。
    await api.terminalWrite(terminalId, command);
    appToast.success(text("term.sent"));
  } catch {
    appToast.error(text("term.writeFailed"), {
      message: text("term.checkSession"),
      action: { label: text("tool.copyCommand"), onClick: () => void copyWithFeedback(command, "code.copied") },
    });
  }
}
