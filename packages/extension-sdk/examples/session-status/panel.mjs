import { createPanelBridge } from "@pragent/extension-sdk/ui";

const bridge = createPanelBridge();
const button = document.querySelector("button");
const status = document.querySelector("output");

async function refresh() {
  if (button.disabled) return;
  button.disabled = true;
  button.textContent = "刷新中…";
  try {
    const { total, running, onlyRunning } = await bridge.call("stats");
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
button.addEventListener("click", refresh);
window.addEventListener("pagehide", () => bridge.dispose());
bridge.ready();
