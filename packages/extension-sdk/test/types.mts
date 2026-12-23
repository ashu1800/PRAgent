// 此文件仅由 tsc 检查，使用与外部插件相同的包入口和 ESM 解析规则。
import {
  HostCallError, PluginError, RPC_ERROR_CODES, runExtension, runService,
  type PluginConfig, type PluginConfigValue, type PluginManifest,
  type PluginManifestConfiguration, type PluginPermission, type ServiceHandlers
} from "@pragent/extension-sdk";
import { checkPluginDirectory, inspectPluginDirectory, validateManifest, type ManifestIssue } from "@pragent/extension-sdk/manifest";
import { createPanelBridge, PanelCallError, type PanelCallErrorCode } from "@pragent/extension-sdk/ui";
import { createPluginTest, type PluginTest } from "@pragent/extension-sdk/testing";

const permissions: PluginPermission[] = ["sessions/loaded", "shell.toast"];
const configuration: PluginManifestConfiguration[] = [
  { key: "onlyRunning", title: "仅统计运行中的会话", type: "boolean", default: false },
  { key: "label", title: "标签", type: "string", default: "默认", minLength: 1, maxLength: 20 },
  { key: "mode", title: "模式", type: "enum", default: "a", options: ["a", "b"], renamedFrom: "oldMode" },
  { key: "limit", title: "上限", type: "number", default: 1.5, min: 0, max: 10 }
];
const manifest = {
  $schema: "./plugin.schema.json",
  apiVersion: 1, id: "demo", name: "示例", version: "1", runtime: "service",
  minHostVersion: "1.0.8", minSdkVersion: "0.1.0", permissions,
  configuration,
  panels: [{ id: "stats", title: "统计", placement: "workbench", ui: "ui.html" }]
} satisfies PluginManifest;
// @ts-expect-error 错误类型的约束字段不被允许
const invalidConfiguration: PluginManifestConfiguration = { key: "x", title: "X", type: "boolean", default: false, minLength: 0 };
void invalidConfiguration;
const issues: ManifestIssue[] = [
  ...validateManifest(manifest),
  ...validateManifest(manifest, { hostVersion: "1.0.8" }),
  ...await checkPluginDirectory("dist"),
  ...await checkPluginDirectory("dist", { hostVersion: "1.0.8" })
];
if (issues.length) throw new PluginError(issues[0].message);
const snapshot = await inspectPluginDirectory("dist", { hostVersion: "1.0.8" });
const inspected: PluginManifest | undefined = snapshot.manifest;
// @ts-expect-error 未知权限名
const invalidPermission: PluginPermission = "session/delete";
void invalidPermission;

const denied: -32003 = RPC_ERROR_CODES.PERMISSION_DENIED;
// @ts-expect-error 错误码表只读
RPC_ERROR_CODES.PLUGIN_ERROR = -32000;
await runExtension({ command: ({ commandId }) => ({ message: commandId }) });
await runService({ run: ({ sessionId }) => ({ data: sessionId ?? null }) });
await runExtension(({ inputs, args, config }) => {
  // @ts-expect-error 宿主输入不可写
  inputs.name = args;
  // @ts-expect-error 配置值表不可写
  config.name = args;
  const value: PluginConfigValue | undefined = config.name;
  return { message: args, data: { name: inputs.name, value: value ?? null } };
});
const handlers: ServiceHandlers = {
  async activate({ host, signal }) {
    const cancellation: AbortSignal = signal;
    if (!cancellation.aborted) {
      await host.settings.get();
      const config: PluginConfig = await host.config.get();
      const updated: PluginConfig = await host.config.update({ onlyRunning: true, limit: 2 });
      const reset: PluginConfig = await host.config.reset();
      const overview = await host.instructions.overview({ cwd: "/repo", maxBytes: 32768, fallbackFilenames: ["CLAUDE.md"], codexGlobalEnabled: true });
      const savedFile = await host.instructions.saveGlobalFile("pragent", "base", overview.globalSlots[0]?.content ?? "");
      const deleted = await host.instructions.deleteGlobalFile("codex", "override");
      void config; void updated; void reset; void savedFile.path; void deleted.ok;
    }
  },
  deactivate({ log }) { log("服务已停止"); },
  commands: { ping: ({ commandId, signal, config }) => signal.aborted ? {} : { message: `${commandId}:${String(config.onlyRunning)}` } },
  hooks: { afterStep: ({ hasToolCalls }) => ({ blockTools: hasToolCalls }) },
  tools: { echo: ({ arguments: args }) => ({ text: "ok", details: args }) },
  ui: { async call({ host }) {
    try {
      const config = await host.config.get();
      void config;
      // @ts-expect-error 配置值不支持对象
      await host.config.update({ nested: { a: 1 } });
      const { sessions } = await host.sessions.loaded();
      return { count: sessions.length };
    } catch (error) {
      if (error instanceof HostCallError && error.code === "TIMEOUT") throw new PluginError("获取会话超时");
      throw error;
    }
  } }
};
await runService(handlers, { hostCallTimeoutMs: 2_000 });
createPanelBridge({}, window).dispose();
const panel = createPanelBridge();
try {
  await panel.getInit();
} catch (error) {
  if (error instanceof PanelCallError) {
    const code: PanelCallErrorCode = error.code;
    // @ts-expect-error 面板通道没有 JSON-RPC 的数值权限码
    if (code === denied) panel.reportError(error.method);
  }
}
panel.onInit(({ toolTabId }) => {
  if (toolTabId) void panel.setMainView(toolTabId);
});
panel.onState<{ count: number }>((state) => void panel.toast(String(state.count)));
const stats = await panel.call<{ count: number }>("stats");
// @ts-expect-error 未声明的返回字段
panel.toast(stats.title);
panel.dispose();

const fixture: PluginTest = await createPluginTest("dist", { config: { onlyRunning: true }, hostVersion: "1.0.8" });
fixture.mock("sessions/loaded", { sessions: [] });
const command = await fixture.command("stats", { inputs: { name: "测试" } });
const reminder = (await fixture.hook("beforeTurn", { includePlanSnapshot: true })).reminder;
const decision = (await fixture.hook("afterStep", { toolCalls: [{ id: "1", name: "echo" }] })).blockTools;
const result = await fixture.panel("stats").call<{ total: number }>("stats");
void command.data; void reminder; void decision; void result.total;
// @ts-expect-error 命令字段值必须是字符串
await fixture.command("stats", { inputs: { name: false } });
// @ts-expect-error 不允许使用未知钩子
await fixture.hook("afterTurn");
// @ts-expect-error 不允许模拟未知受控方法
fixture.mock("session/unknown", {});
await fixture.close();
