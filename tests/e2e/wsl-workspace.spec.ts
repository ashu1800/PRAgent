import { expect, test } from "@playwright/test";

test.use({ userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" });

for (const mode of ["wsl", "ssh"] as const) {
test(`${mode.toUpperCase()} preview stays bound to the remote connection and clears stale content`, async ({ page }) => {
  const name = mode === "wsl" ? "WSL 工作区预览" : "SSH 工作区";
  await page.goto("/");
  const addWorkspace = page.getByRole("button", { name: "添加工作区", exact: true });
  await expect(addWorkspace).toBeVisible();
  const calls = await page.evaluateHandle((mode) => {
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
      if (command === `remote_workspace_connect_${mode}`) {
        const count = received.filter((call) => call.command === command).length;
        return { connectionId: `${mode}-${count}`, identity: { workspaceProtocol: 1, cwd: "/home/fixture/project", arch: "x86_64", os: "linux" } };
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
        return { files: ["remote.txt", "missing.txt", "offline.txt"].map((name) => ({ name, relPath: name, isDir: false })) };
      }
      if (query.kind === "gitStatus") return { isGitRepo: true, branch: "remote-branch", files: [] };
      if (query.path === "missing.txt") throw new Error("Remote file not found");
      if (query.path === "offline.txt") throw new Error("Configuration error: Remote workspace disconnected. Reconnect explicitly; no local fallback");
      return { relPath: query.path, kind: "text", content: "Remote only fixture" };
    };
    return received;
  }, mode);
  await addWorkspace.click();
  const menu = page.getByRole("menu", { name: "添加工作区" });
  await menu.getByRole("menuitem", { name: `${mode.toUpperCase()} 工作区`, exact: true }).click();
  const dialog = page.getByRole("dialog", { name });
  if (mode === "wsl") await dialog.getByLabel("发行版名称").fill("Debian-13");
  else {
    await dialog.getByLabel("主机名或 IP").fill("fixture.example");
    await dialog.getByLabel("SSH 用户名").fill("tester");
    await dialog.getByLabel("SSH 端口").fill("2222");
    await dialog.getByLabel("已核对的 SSH 主机公钥").fill("ssh-ed25519 fixture-public-key");
  }
  await dialog.getByLabel("工作区绝对路径").fill("/home/fixture/project");
  await dialog.getByRole("button", { name: "连接", exact: true }).click();
  await expect(dialog.getByText("remote-branch")).toBeVisible();
  await dialog.getByRole("button", { name: `${mode.toUpperCase()} 终端`, exact: true }).click();
  await expect(dialog.getByText(mode === "wsl" ? "终端在线，命令在 WSL 内执行" : "终端在线，命令在 SSH 主机执行")).toBeVisible();
  await dialog.getByRole("button", { name: "remote.txt" }).click();
  await expect(dialog.getByText("Remote only fixture")).toBeVisible();
  await dialog.getByRole("button", { name: "远端只读 Agent", exact: true }).click();
  await dialog.getByLabel("询问远端工作区").fill("Read remote.txt");
  await dialog.getByRole("button", { name: "发送到远端" }).click();
  await expect(dialog.getByText("Remote Agent fixture")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "remote.txt" })).toBeDisabled();
  await dialog.getByRole("button", { name: "停止回答" }).click();
  await expect(dialog.getByText("已停止 · read")).toBeVisible();
  await dialog.getByRole("button", { name: "missing.txt" }).click();
  await expect(dialog.getByRole("alert")).toContainText("Remote file not found");
  await expect(dialog.getByText("Remote only fixture")).toHaveCount(0);
  await expect(dialog.getByText("Remote Agent fixture")).toBeVisible();
  await dialog.getByRole("button", { name: "offline.txt" }).click();
  await expect(dialog.getByRole("alert")).toContainText("Remote workspace disconnected");
  await expect(dialog.getByText("Remote only fixture")).toHaveCount(0);
  await expect(dialog.getByText("Remote Agent fixture")).toHaveCount(0);
  await expect.poll(async () => (await calls.jsonValue()).some((call) => call.command === "terminal_kill")).toBe(true);
  await dialog.getByRole("button", { name: "重新连接" }).click();
  await expect(dialog.getByText("remote-branch")).toBeVisible();
  await dialog.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(async () => (await calls.jsonValue()).at(-1)?.args?.connectionId).toBe(`${mode}-2`);
  const recorded = await calls.jsonValue();
  expect(recorded[0]?.args?.target).toEqual({
    ...(mode === "wsl"
      ? { distribution: "Debian-13" }
      : {
          host: "fixture.example",
          user: "tester",
          port: 2222,
          hostKey: "ssh-ed25519 fixture-public-key",
          authMethod: "key",
          os: "linux",
        }),
    cwd: "/home/fixture/project", executable: "/usr/local/bin/pragent-cli",
  });
  expect(recorded.find((call) => (call.args?.query as { path?: string } | undefined)?.path === "remote.txt")?.args?.connectionId).toBe(`${mode}-1`);
  expect(recorded.find((call) => call.command === "remote_workspace_terminal")?.args?.connectionId).toBe(`${mode}-1`);
  expect(recorded.filter((call) => call.command === "remote_workspace_prompt").map((call) => [call.args?.connectionId, call.args?.message])).toEqual([[`${mode}-1`, "Read remote.txt"]]);
  expect(recorded.find((call) => call.command === "remote_workspace_stop_prompt")?.args?.connectionId).toBe(`${mode}-1`);
  expect(recorded.at(-1)?.command).toBe("remote_workspace_disconnect");
});
}

test("SSH preview stays open after the mobile workspace drawer closes", async ({ page }) => {
  await page.setViewportSize({ width: 420, height: 820 });
  await page.goto("/");
  const drawerToggle = page.getByRole("button", { name: /展开侧边栏/ });
  await drawerToggle.click();
  const addWorkspace = page.getByRole("button", { name: "添加工作区", exact: true });
  await addWorkspace.click();
  await page.getByRole("menuitem", { name: "SSH 工作区", exact: true }).click();

  const dialog = page.getByRole("dialog", { name: "SSH 工作区" });
  await expect(dialog).toBeVisible();
  await expect(drawerToggle).toHaveAttribute("aria-expanded", "false");
  await expect(addWorkspace).toHaveCount(0);
  await dialog.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(dialog).toHaveCount(0);
});

test.describe("non-Windows workspace entry", () => {
  test.use({ userAgent: "Mozilla/5.0 (X11; Linux x86_64)" });

  test("opens a local workspace with the existing picker and hides WSL", async ({ page }) => {
    await page.goto("/");
    const addWorkspace = page.getByRole("button", { name: "添加工作区", exact: true });
    await expect(addWorkspace).toBeVisible();
    await expect(page.getByRole("button", { name: "应用", exact: true })).toHaveCount(0);
    const calls = await page.evaluateHandle(() => {
      const ipc = (window as unknown as {
        __TAURI_INTERNALS__: { invoke(command: string, args?: Record<string, unknown>): Promise<unknown> };
      }).__TAURI_INTERNALS__;
      const invoke = ipc.invoke.bind(ipc);
      const calls: Array<[string, unknown?]> = [];
      ipc.invoke = (command, args) => {
        if (command === "workspace_pick_directory") {
          calls.push([command]);
          return Promise.resolve("/home/fixture/local-project");
        }
        if (command === "session_create") calls.push([command, args?.cwd]);
        return invoke(command, args);
      };
      return calls;
    });

    await addWorkspace.focus();
    await addWorkspace.press("ArrowDown");
    const menu = page.getByRole("menu", { name: "添加工作区" });
    const local = menu.getByRole("menuitem", { name: "本地工作区…" });
    const ssh = menu.getByRole("menuitem", { name: "SSH 工作区" });
    await expect(local).toBeFocused();
    await expect(menu.getByRole("menuitem", { name: "WSL 工作区" })).toHaveCount(0);
    await page.keyboard.press("ArrowDown");
    await expect(ssh).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await expect(addWorkspace).toBeFocused();
    await expect.poll(() => calls.jsonValue()).toEqual([]);

    await addWorkspace.press("Enter");
    await expect(local).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(menu).toHaveCount(0);
    await expect.poll(() => calls.jsonValue()).toEqual([
      ["workspace_pick_directory"],
      ["session_create", "/home/fixture/local-project"],
    ]);
  });
});

test("a non-fatal remote prompt error keeps the connection while a canonical disconnect still drops it", async ({ page }) => {
  await page.goto("/");
  const addWorkspace = page.getByRole("button", { name: "添加工作区", exact: true });
  await expect(addWorkspace).toBeVisible();
  await page.evaluate(() => {
    const ipc = (window as unknown as {
      __TAURI_INTERNALS__: {
        invoke(command: string, args?: Record<string, unknown>): Promise<unknown>;
        runCallback(id: number, data: unknown): void;
      };
    }).__TAURI_INTERNALS__;
    const original = ipc.invoke.bind(ipc);
    (window as unknown as { __disconnectCalls: number }).__disconnectCalls = 0;
    ipc.invoke = async (command, args) => {
      if (!command.startsWith("remote_workspace_")) return original(command, args);
      if (command === "remote_workspace_disconnect") {
        (window as unknown as { __disconnectCalls: number }).__disconnectCalls += 1;
        return;
      }
      if (command === "remote_workspace_connect_wsl") {
        return { connectionId: "wsl-f43", identity: { workspaceProtocol: 1, cwd: "/home/u/p", arch: "x86_64", os: "linux" } };
      }
      if (command === "remote_workspace_prompt") {
        const ch = args?.onEvent as { id: number };
        const msg = String(args?.message ?? "");
        if (msg.includes("fatal")) {
          throw new Error("Configuration error: Remote workspace disconnected. Reconnect explicitly; no local fallback");
        }
        if (msg.includes("fail")) {
          throw new Error("Tool error: remote model is temporarily unavailable");
        }
        ipc.runCallback(ch.id, { index: 0, message: { type: "text", delta: "Recovered answer" } });
        ipc.runCallback(ch.id, { index: 1, end: true });
        return "completed";
      }
      const query = args?.query as { kind: string; path?: string };
      if (query.kind === "tree") return { files: [{ name: "a.txt", relPath: "a.txt", isDir: false }] };
      if (query.kind === "gitStatus") return { isGitRepo: true, branch: "main", files: [] };
      return { relPath: query.path, kind: "text", content: "hello remote" };
    };
  });

  await addWorkspace.click();
  await page.getByRole("menuitem", { name: "WSL 工作区", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "WSL 工作区预览" });
  await dialog.getByLabel("发行版名称").fill("Debian");
  await dialog.getByLabel("工作区绝对路径").fill("/home/u/p");
  await dialog.getByRole("button", { name: "连接", exact: true }).click();
  await expect(dialog.getByText("main")).toBeVisible();
  await dialog.getByRole("button", { name: "a.txt" }).click();
  await expect(dialog.getByText("hello remote")).toBeVisible();

  await dialog.getByRole("button", { name: "远端只读 Agent", exact: true }).click();
  await dialog.getByLabel("询问远端工作区").fill("trigger fail");
  await dialog.getByRole("button", { name: "发送到远端" }).click();

  // Non-fatal failure: turn marked failed, connection and previews stay intact.
  await expect(dialog.getByText("远端运行失败，请检查远端 CLI 的模型配置或稍后重试。", { exact: true })).toBeVisible();
  await expect(dialog.getByText("main")).toBeVisible();
  await expect(dialog.getByText("hello remote")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "停止回答" })).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __disconnectCalls: number }).__disconnectCalls)).toBe(0);

  // Next prompt succeeds on the same connection.
  await dialog.getByLabel("询问远端工作区").fill("try again");
  await dialog.getByRole("button", { name: "发送到远端" }).click();
  await expect(dialog.getByText("Recovered answer")).toBeVisible();

  // Canonical connection_lost error must still drop the connection and release remote resources.
  await dialog.getByLabel("询问远端工作区").fill("trigger fatal");
  await dialog.getByRole("button", { name: "发送到远端" }).click();
  await expect(dialog.getByText("main")).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => (window as unknown as { __disconnectCalls: number }).__disconnectCalls)).toBe(1);
});
