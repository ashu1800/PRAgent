import { expect, test } from "@playwright/test";

test.use({ userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" });

test("WSL preview stays bound to the remote connection and clears stale content", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "应用", exact: true }).waitFor();
  const calls = await page.evaluateHandle(() => {
    const ipc = (window as unknown as {
      __TAURI_INTERNALS__: {
        invoke(command: string, args?: Record<string, unknown>): Promise<unknown>;
        runCallback(id: number, data: unknown): void;
      };
    }).__TAURI_INTERNALS__;
    const original = ipc.invoke.bind(ipc);
    const received: { command: string; args?: Record<string, unknown> }[] = [];
    let finishPrompt: ((status: string) => void) | undefined;
    ipc.invoke = async (command, args) => {
      if (["terminal_resize", "terminal_kill", "terminal_write"].includes(command) && args?.terminalId === "remote-pty") {
        received.push({ command, args });
        return;
      }
      if (!command.startsWith("remote_workspace_")) return original(command, args);
      received.push({ command, args });
      if (command === "remote_workspace_connect_wsl") {
        const count = received.filter((call) => call.command === command).length;
        return { connectionId: `wsl-${count}`, identity: { workspaceProtocol: 1, cwd: "/home/fixture/project", arch: "x86_64", os: "linux" } };
      }
      if (command === "remote_workspace_disconnect") { finishPrompt?.("aborted"); return; }
      if (command === "remote_workspace_terminal") return { terminalId: "remote-pty", shellName: "WSL Bash" };
      if (command === "remote_workspace_prompt") {
        const channel = args?.onEvent as { id: number };
        ipc.runCallback(channel.id, { index: 0, message: { type: "inspect", tool: "read" } });
        ipc.runCallback(channel.id, { index: 1, message: { type: "text", delta: "Remote Agent fixture" } });
        return new Promise<string>((resolve) => {
          finishPrompt = (status) => {
            ipc.runCallback(channel.id, { index: 2, end: true });
            finishPrompt = undefined;
            resolve(status);
          };
        });
      }
      if (command === "remote_workspace_stop_prompt") { finishPrompt?.("aborted"); return; }
      const query = args?.query as { kind: string; path?: string };
      if (query.kind === "tree") {
        return { files: ["remote.txt", "offline.txt"].map((name) => ({ name, relPath: name, isDir: false })) };
      }
      if (query.kind === "gitStatus") return { isGitRepo: true, branch: "remote-branch", files: [] };
      if (query.path === "offline.txt") throw new Error("Disconnected WSL fixture");
      return { relPath: query.path, kind: "text", content: "Remote only fixture" };
    };
    return received;
  });
  await page.getByRole("button", { name: "应用", exact: true }).click();
  await page.getByRole("button", { name: "WSL 工作区预览" }).click();
  const dialog = page.getByRole("dialog", { name: "WSL 工作区预览" });
  await dialog.getByLabel("发行版名称").fill("Debian-13");
  await dialog.getByLabel("工作区绝对路径").fill("/home/fixture/project");
  await dialog.getByRole("button", { name: "连接", exact: true }).click();
  await expect(dialog.getByText("remote-branch")).toBeVisible();
  await dialog.getByRole("button", { name: "WSL 终端", exact: true }).click();
  await expect(dialog.getByText("终端在线，命令在 WSL 内执行")).toBeVisible();
  await dialog.getByRole("button", { name: "remote.txt" }).click();
  await expect(dialog.getByText("Remote only fixture")).toBeVisible();
  await dialog.getByRole("button", { name: "远端只读 Agent", exact: true }).click();
  await dialog.getByLabel("询问远端工作区").fill("Read remote.txt");
  await dialog.getByRole("button", { name: "发送到远端" }).click();
  await expect(dialog.getByText("Remote Agent fixture")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "remote.txt" })).toBeDisabled();
  await dialog.getByRole("button", { name: "停止回答" }).click();
  await expect(dialog.getByText("已停止 · read")).toBeVisible();
  await dialog.getByRole("button", { name: "offline.txt" }).click();
  await expect(dialog.getByRole("alert")).toContainText("Disconnected WSL fixture");
  await expect(dialog.getByText("Remote only fixture")).toHaveCount(0);
  await expect(dialog.getByText("Remote Agent fixture")).toHaveCount(0);
  await expect.poll(async () => (await calls.jsonValue()).some((call) => call.command === "terminal_kill")).toBe(true);
  await dialog.getByRole("button", { name: "重新连接" }).click();
  await expect(dialog.getByText("remote-branch")).toBeVisible();
  await dialog.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(async () => (await calls.jsonValue()).at(-1)?.args?.connectionId).toBe("wsl-2");
  const recorded = await calls.jsonValue();
  expect(recorded[0]?.args?.target).toEqual({ distribution: "Debian-13", cwd: "/home/fixture/project", executable: "/usr/local/bin/pragent-cli" });
  expect(recorded.find((call) => (call.args?.query as { path?: string } | undefined)?.path === "remote.txt")?.args?.connectionId).toBe("wsl-1");
  expect(recorded.find((call) => call.command === "remote_workspace_terminal")?.args?.connectionId).toBe("wsl-1");
  expect(recorded.filter((call) => call.command === "remote_workspace_prompt").map((call) => [call.args?.connectionId, call.args?.message])).toEqual([["wsl-1", "Read remote.txt"]]);
  expect(recorded.find((call) => call.command === "remote_workspace_stop_prompt")?.args?.connectionId).toBe("wsl-1");
  expect(recorded.at(-1)?.command).toBe("remote_workspace_disconnect");
});
