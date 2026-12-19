import { createPanelBridge } from "@pragent/extension-sdk/ui";

type SessionStats = { total: number; running: number; onlyRunning: boolean };

function requireElement<T extends Element>(selector: string, type: new () => T): T {
  const element = document.querySelector(selector);
  if (!(element instanceof type)) throw new Error(`ui.html 缺少 ${selector}`);
  return element;
}

const bridge = createPanelBridge();
const button = requireElement("button", HTMLButtonElement);
const status = requireElement("output", HTMLOutputElement);

async function refresh(): Promise<void> {
  if (button.disabled) return;
  button.disabled = true;
  button.textContent = "刷新中…";
  try {
    const { total, running, onlyRunning } = await bridge.call<SessionStats>("stats");
    status.textContent = onlyRunning
      ? `正在运行的会话：${running} 个`
      : `已加载 ${total} 个会话，${running} 个运行中`;
  } catch {
    status.textContent = "无法读取会话，请重试。";
  } finally {
    button.disabled = false;
    button.textContent = "刷新";
    bridge.resize(document.body.offsetHeight + 16);
  }
}

bridge.onInit(({ resolvedTheme }) => {
  document.documentElement.style.colorScheme = resolvedTheme;
  void refresh();
});
button.addEventListener("click", () => {
  void refresh();
});
window.addEventListener("pagehide", () => bridge.dispose());
bridge.ready();
