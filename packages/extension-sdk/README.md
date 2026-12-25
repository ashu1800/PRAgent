# @pragent/extension-sdk

PRAgent 本地插件 SDK，支持宿主 `apiVersion: 1`。包使用 ESM，附 TypeScript 声明，要求 Node.js ≥20，**没有运行时依赖**。升级已有插件请先看[迁移指南](./MIGRATING.md)和[变更日志](./CHANGELOG.md)。

本 SDK 采用 [PRAgent 个人非商业使用许可协议](./LICENSE)。仅限个人非商业用途免费使用。开发付费插件、为客户有偿开发或企业内部使用等商业用途，须事先取得 [ashu1800](https://github.com/ashu1800) 本人的明确书面授权。组织的非商业使用也须另行授权。可通过 [GitHub Issues](https://github.com/ashu1800/PRAgent/issues) 申请授权。

| 入口 | 用途 |
| --- | --- |
| `@pragent/extension-sdk` | `runExtension`、`runService`、`PluginError`、`HostCallError`、`RPC_ERROR_CODES`、`LIMITS`、`PLUGIN_API_VERSION` 和三个固定文件名常量 |
| `@pragent/extension-sdk/ui` | `createPanelBridge` 和 `PanelCallError`，供浏览器 iframe 使用，不依赖 Node.js |
| `@pragent/extension-sdk/testing` | `createPluginTest` 在独立 Node.js 进程调用真实构建产物，模拟宿主和面板通信 |
| `@pragent/extension-sdk/manifest` | `validateManifest`、`checkPluginDirectory`、`inspectPluginDirectory`，静态检查，不执行插件 |
| `@pragent/extension-sdk/package.json` | SDK 包元数据；命令行可用 `pragent-plugin --version` 查看当前 SDK 版本 |
| `@pragent/extension-sdk/plugin.schema.json` | `plugin.json` 的离线补全与编辑期诊断（Draft 7） |
| `pragent-plugin` | 初始化模板、环境诊断、构建与监听、静态预检、测试、打包和本地调试 |

## 从零跑通示例

会话概览示例使用 PRAgent 1.0.9 引入的声明式配置（当前仓库桌面端为 `1.1.1`，以下示例中的 `1.0.9` 均指最低兼容版本）。请在**外部空目录**中运行：

```bash
npm init -y
npm install -D @pragent/extension-sdk@0.1.0 esbuild@0.25.12 typescript@5.9.3
npx pragent-plugin init session-status --template panel --ts
cd session-status
npm run doctor
npm run typecheck
npm run build
npx pragent-plugin check dist --host-version 1.0.9
npm test
npx pragent-plugin dev dist --host-version 1.0.9 --run "command stats"
```

如果 npm 源中还没有目标版本，可在 PRAgent 仓库的 `packages/extension-sdk` 目录执行 `npm pack`，把安装命令中的 SDK 包名和版本替换为生成的 `.tgz` 路径。

`init` 只创建新目录，不覆盖现有项目、不下载依赖。上例复用父目录的开发依赖；如要把项目单独移走，请在项目内安装同一版本的 SDK、`esbuild` 和 `typescript`。把 `dist` 目录通过「设置 → 插件」安装或连接为开发目录，审查并启用后，运行 `/plugin:example.session-status:stats`，或在工作台点「刷新」查看会话数量。开发自己的插件时先修改 `plugin.json` 的 `id` 和 `name`。

### 选择模板

`pragent-plugin init <新目录> --template <模板> [--ts]` 默认生成 JavaScript，附加 `--ts` 生成严格模式 TypeScript。单独使用 `--ts` 选择 `panel`。不传任何选项时仍生成原来的平铺示例，保留 `node build.mjs` 用法。

| 模板 | 示例 | 构建后在 `pragent-plugin dev dist` 中输入 |
| --- | --- | --- |
| `command` | 一次性文本统计命令 | `command count hello world` |
| `service` | 常驻服务读取会话概要 | `command info` |
| `tool` | Agent 调用只读文本统计工具 | `tool text_stats {"text":"hello world"}` |
| `panel` | 会话概览、用户配置与富面板通信 | `ui stats` |

标准项目包含 `src/index.mjs`（TypeScript 为 `src/index.ts`）、`test/plugin.test.mjs`、清单、离线 Schema 和 npm 脚本。富面板另有 `src/panel.mjs` 或 `src/panel.ts`，以及带一个 `<!-- pragent:script -->` 插槽的 `src/ui.html`。

- `npm run doctor` 检查 Node.js、开发依赖、入口、清单、面板和已有的 `dist`，不构建、不执行插件。指定目标版本可运行 `npx pragent-plugin doctor --host-version 1.0.9`。
- `npm run build` 使用项目安装的 esbuild，把 Node 入口和浏览器脚本分别打包，面板脚本内联至 HTML，移除清单的 `$schema`。TypeScript 项目另用 `npm run typecheck` 检查类型。
- `npm run watch` 首次构建后持续监听源码和清单。可同时在另一个终端启动 `npx pragent-plugin dev dist` 或在桌面端连接 `dist`；修复编译错误后自动重新构建。

分发目录只需 `plugin.json`（≤256 KiB）、自包含的 `bundle.mjs`（≤8 MiB），以及声明富面板时的 `ui.html`（≤2 MiB）。宿主不会安装依赖。`check` 默认检查当前目录，失败返回非零退出码，可放入 CI。预检不会验证代码逻辑或安全性，安装以宿主为准。

> `build` 加载项目安装的 esbuild，但不会启动插件。`test`、`dev` 和桌面端启用插件都会以当前用户的 OS 权限执行 Node.js 代码。iframe 的沙箱不限制 Node 进程。只构建和运行可信项目；仅做静态检查请用 `doctor` 或 `check`。

## 自动化测试

`panel` 模板自带 [plugin.test.mjs](./examples/session-status/plugin.test.mjs)。修改源码后，先 `npx pragent-plugin build`，再在**项目根目录**运行 `npx pragent-plugin test`，无需启动桌面端。测试针对 `dist` 中的构建产物，不会自动构建。

```js
import test from "node:test";
import assert from "node:assert/strict";
import { createPluginTest } from "@pragent/extension-sdk/testing";

test("没有已加载会话", async (t) => {
  const plugin = await createPluginTest("dist", { hostVersion: "1.0.9" });
  t.after(plugin.close);
  plugin.mock("sessions/loaded", { sessions: [] });
  assert.deepEqual((await plugin.command("stats")).data, { total: 0, running: 0 });
  const panel = plugin.panel("stats");
  panel.ready();
  assert.equal((await panel.call("stats")).total, 0);
});
```

- `pragent-plugin test [项目目录]` 使用 `node --test`，查找项目根目录、`test/`、`tests/` 下的 `*.test.mjs`、`*.test.js`、`*.test.cjs`，不递归。测试失败或找不到文件时退出码非零，适用于 CI。
- `createPluginTest()` 默认预检 `dist`，首次请求才运行 `bundle.mjs`。同一实例按串行方式逐个处理请求（不同于桌面宿主的并发调度 `perPluginConcurrency: 2` / `totalConcurrency: 4`）；一次性命令每次启动新进程，服务复用进程。注册 `t.after(plugin.close)`，确保断言失败时也能关闭服务。
- `plugin.command`、`tool`、`hook`、`event`、`ui` 调用真实插件。`panel(id)` 返回面板通信桥，可测试握手、服务调用和状态推送，不渲染 HTML。`event` 只等待通知写入，异步处理结果需另行断言。
- 用 `plugin.config.update()` 模拟用户修改配置，`plugin.settings` 查看私有设置，`plugin.calls` 查看宿主调用及拒绝记录，`plugin.stderr` 查看日志尾段。`mock` 只替换指定方法的返回值，不能绕过权限。测试工具只在测试文件导入，不要打进 `bundle.mjs`。

## 打包、安装与升级

在上面的示例目录运行：

```bash
npx pragent-plugin pack dist --host-version 1.0.9
npx pragent-plugin check example.session-status-1.0.0.pragent-plugin --host-version 1.0.9
```

`pack [目录]` 先检查构建产物，不运行插件或构建脚本。默认在当前工作目录写入 `<id>-<version>.pragent-plugin`，也可用 `--out ./demo.pragent-plugin`，不会覆盖已有文件。包里只有上述固定文件，不包含源码目录、`node_modules` 或未声明的面板。两条命令打印的内容摘要应相同；它是安装文件的一致性校验，不是发布者签名。

把 `.pragent-plugin` 文件交给用户，在「设置 → 插件 → 选择插件包」预览并确认安装，首次安装默认停用。**不要将 SDK 的 npm `.tgz` 当作插件包**。

发布更新时保持 `id`，把 `version` 提高后再构建、打包。新旧版都需使用 `X.Y.Z` 稳定版本号。用户再次选择插件包即可审查版本和新增权限。更新会中止当前请求，保留声明式配置和 `host.settings` 私有设置。原本停用的插件不会自动启用；新增宿主能力或改为省略 `permissions` 后，需要重新确认启用。替换目录或写入安装记录失败时宿主尝试还原旧版，不会因更新后业务代码报错而自动降级。

## 本地调试和重载

在示例目录运行 `npx pragent-plugin dev dist`，无需打开桌面端。逐行输入：

```text
command stats
mock sessions/loaded {"sessions":[{"sessionId":"a","isRunning":true},{"sessionId":"b","isRunning":false}]}
ui stats
config set {"onlyRunning":true}
command stats
config reset
exit
```

第一条命令使用内置的 1 个模拟会话。设置 `mock` 后，`ui stats` 调用面板后端，统计 2 个会话，其中 1 个正在运行。打开 `onlyRunning` 后，`command stats` 只统计正在运行的会话。`config get` 查看当前配置，`config reset` 恢复默认值。还可用 `tool`、`hook`、`event`，详见 `npx pragent-plugin dev --help`。

- 修改源码后在另一终端运行 `npx pragent-plugin build --watch`。下一次调用前会检查构建产物，检测到变化就关闭旧服务；也可输入 `reload` 手动重载。`dev` 本身不会构建或重放操作。
- 命令插件每次启动新进程。服务插件复用进程；同一插件 id 的模拟设置与 `mock` 在重载后保留，退出即丢弃。调试器不连接真实会话、模型或工作区。权限不足时返回 `-32003`；调用已获允许但未模拟的方法时返回 `-32601`。
- `--run` 只执行一条指令；批量调试可将文本或 JSON 行通过 stdin 传入。结果逐行写入 stdout，日志写入 stderr；脚本中的调用失败会使退出码非零。传表单字段示例：`{"method":"command/run","params":{"command":"greet","inputs":{"name":"小王"}}}`。
- 测试服务请求取消时，给 `dev` 加 `--cancel-after 500`。请求若在 500 毫秒后仍未完成，调试器发送取消通知并返回 `-32800`；服务处理器的 `signal.reason` 为 `cancelled`。正常超时对应 `timeout`。这个选项不适用于一次性插件。

## 清单补全

`init` 会在源码目录复制 `plugin.schema.json`，并写入 `"$schema": "./plugin.schema.json"`。支持 JSON Schema 的编辑器可以离线提示字段、枚举和运行时约束。示例构建会移除 `$schema`。已有项目也可把 `$schema` 指向相对路径 `./node_modules/@pragent/extension-sdk/plugin.schema.json`。重复 id、命令引用、UTF-8 字节限制及文件检查仍以 `check` 和宿主为准。

## 声明权限与版本要求

新插件建议显式声明最小权限。例如会话概览示例读取已加载会话和用户配置：

```json
{
  "runtime": "service",
  "permissions": ["sessions/loaded", "settings/get"],
  "configuration": [
    { "key": "onlyRunning", "type": "boolean", "title": "仅统计运行中的会话", "default": false }
  ],
  "minHostVersion": "1.0.9",
  "minSdkVersion": "0.1.0"
}
```

- 权限使用协议名：读取设置用 `settings/get`，保存另加 `settings/set`；订阅事件用 `event/notify`；面板发送消息用 `session.sendPrompt`。完整列表见包内 `plugin.schema.json`。缺少服务调用权限时，`HostCallError.code` 为 `-32003`，`dev` 的 `mock` 也不能覆盖这个限制。
- 不需要受控调用就写 `"permissions": []`。省略该字段会保留旧版 v1 的调用能力，**但桌面宿主对 `instructions/*` 强制要求显式声明，省略时仍会拒绝**（本地 `dev` / `createPluginTest` 的 `local-host.js` 目前未实现该例外，请始终显式声明权限）。权限只限制宿主提供的接口，不限制 Node.js 直接读写文件、联网或启动进程。旧版桌面端可能忽略新增字段。
- 两个最低版本均可省略，采用 `X.Y.Z` 稳定版本号，按数字比较。`doctor`、`build`、`check`、`pack` 和 `dev` 会比对当前 SDK 版本；传 `--host-version` 后还会比对目标宿主版本。桌面端加载时检查自己的版本，不依赖用户另装 SDK。

## 给插件添加设置

清单中的 `configuration` 会在「设置 → 插件 → 已启用的插件详情」生成表单，不需要编写 `ui.html`。按需声明 1–32 项，每项必须提供 `key`、`title`、`type` 和合法的 `default`。可选 `description`。示例：

```json
{
  "configuration": [
    { "key": "prefix", "title": "标题前缀", "type": "string", "maxLength": 24, "default": "进度" },
    { "key": "count", "title": "显示条数", "type": "number", "min": 1, "max": 50, "default": 5 },
    { "key": "mode", "title": "显示模式", "type": "enum", "options": ["精简", "完整"], "default": "精简" }
  ]
}
```

- 命令处理器直接读取 `ctx.config`，例如 `ctx.config.count`。这是本次调用的只读快照，未声明时为空对象。一次性命令不需要额外权限。
- 常驻服务声明配置时需要 `settings/get`。在工具、钩子或面板后端可用 `await host.config.get()`。如还需主动修改，声明 `settings/set` 后调用 `await host.config.update({ count: 10 })` 或 `await host.config.reset()`。三者都返回完整配置，补丁中任何一项非法都会拒绝整次更新。
- 已运行且有 `event/notify` 权限的服务可在 `onEvent({ event, payload })` 中判断 `event === "config/changed"`，再读取 `payload.config`。只在有效值变化时通知本插件。
- 宿主只保存不同于默认值的设置。改名时可用 `"renamedFrom": "oldCount"` 指定原键。失效的旧值回退到新默认值。配置不与 `host.settings` 的私有 JSON 混用，也不要用于保存密钥。

## 一次性命令

`plugin.json`：

```json
{
  "apiVersion": 1, "id": "example.hello", "name": "问候", "version": "1.0.0",
  "permissions": [],
  "commands": [{ "id": "greet", "title": "问候" }]
}
```

`index.mjs`：

```js
import { runExtension, PluginError } from "@pragent/extension-sdk";

await runExtension({
  commands: {
    greet({ args, inputs, log }) {
      const name = inputs.name || args.trim();
      if (!name) throw new PluginError("请提供名字", -32602);
      log("处理问候命令");
      return { message: `你好，${name}`, prompt: "继续交流", data: { name } };
    }
  }
});
```

也可传单个处理器。对象写法下，命令分派优先匹配 `commands`，然后查找 `command`，未提供 `commands` 时还可用 `run`，最后才用 `fallback`。`args` 是原始参数文本，`inputs` 是冻结的无原型字符串字典。宿主每次启动新进程并发送一行请求。命令响应只支持 `message`、`prompt`（各 ≤64 KiB）和 `data`（JSON），整体 ≤1 MiB。`prompt` 是待用户发送的草稿，不等于清单里的提示模板。

在 `plugin.json` 所在目录打包，并用管道模拟一次调用：

```bash
npx esbuild index.mjs --bundle --platform=node --format=esm --target=node20 --outfile=bundle.mjs
npx pragent-plugin check
node -e 'console.log(JSON.stringify({jsonrpc:"2.0",id:1,method:"command/run",params:{command:"greet",args:"世界",inputs:{}}}))' | node bundle.mjs
```

## 常驻服务

清单使用 `"runtime": "service"`，在 `tools`、`agent` 和 `panels` 中声明需要的贡献点。服务可以保留状态，宿主按需启动，一个插件一个进程。下面展示如何从面板请求当前已加载的会话数：

```js
import { runService, PluginError } from "@pragent/extension-sdk";

await runService({
  ui: {
    async call({ method, host }) {
      if (method !== "count") throw new PluginError("不支持的操作");
      const { sessions } = await host.sessions.loaded();
      return sessions.length;
    }
  }
});
```

- `commands`、`tools` 按短 id / 工具名分派；`hooks` 支持 `beforeTurn`、`requestContext`、`afterStep`；`events.onEvent` 接收无响应的运行通知。
- `context.host` 提供 `session`、`sessions`、`settings`、`config`、`workspace`、`instructions`、`llm`、`ui`。处理器可以并发执行；多会话状态应按会话隔离。
- 可选 `activate(ctx)` 在首次分派前运行一次，支持 `await ctx.host.settings.get()`。服务断开时，SDK 拒绝在途宿主调用，中止服务及各请求的信号，再等待 `deactivate(ctx)` 清理本地资源。激活失败或尚未完成时跳过停用。正常停用、重载和退出时宿主给服务 750 毫秒退出，进程被强杀时不保证执行清理，不要等到停用才保存数据。
- 每个命令、工具、钩子和面板请求都有独立的 `ctx.signal`。宿主取消该请求或等待超时时，SDK 只中止它的信号。把信号传给支持取消的异步操作，例如 `await readFile(path, { signal: ctx.signal })`，并在写入前调用 `ctx.signal.throwIfAborted()`。事件、激活和停用使用服务级信号。
- 服务每行 ≤16 MiB。宿主等待钩子 5 秒，命令、工具、面板调用 30 秒。反向调用默认超时 30 秒，`host.llm.complete` 默认 95 秒；用 `runService(handlers, { hostCallTimeoutMs: 5000 })` 可以统一覆盖反向调用超时，不能延长宿主等待时间。超时不代表宿主已撤销操作。
- 反向调用失败会抛 `HostCallError`，包含 `method` 和 `code`（宿主数值错误码，或 `TIMEOUT`、`CLOSED`、`INVALID_RESPONSE`、`WRITE_FAILED`）。

在桌面「设置 → 插件」展开运行诊断，可查看状态、耗时和最近错误类别，或手动重启服务。进程异常退出后按插件独立退避（1 秒起，最多 30 秒），到期后下次使用才启动。失败操作不会自动重放；手动重启会打断当前请求。

两个 Node 入口都将 **stdout 保留给 JSON-RPC**，用 `ctx.log/warn/error` 写 stderr。普通异常对宿主只显示「插件执行失败」；需要公开的业务提示请显式抛出 `PluginError(message, code?)`，默认错误码 `-32000`。不要在日志和公开提示中包含敏感内容。

## 错误处理

先区分错误来源，再检查 `code`，不要解析 `message`。主入口提供只读 `RPC_ERROR_CODES`。数值码描述的是 RPC 结果，并非进程退出码；一次性命令返回合法的业务错误响应时仍正常退出。

| 数值码 | 常量名 | 排查建议 |
| --- | --- | --- |
| `-32000` | `PLUGIN_ERROR` | `PluginError` 的默认值。只传可公开的提示；自定义码必须为安全整数，避免复用已有含义。 |
| `-32003` | `PERMISSION_DENIED` | 对照 `HostCallError.method` 和清单权限。`mock` 不能绕过权限。 |
| `-32601` | `METHOD_NOT_FOUND` | 本地宿主未实现该方法，先为获准的方法设置 `mock`。 |
| `-32602` | `INVALID_PARAMS` | 检查方法、命令分派和参数；`dev` 指令错误和本地服务请求超时也沿用此码。 |
| `-32603` | `INTERNAL_ERROR` | 检查宿主操作、插件日志、结果形状和字节上限。普通异常只返回通用提示。 |
| `-32800` | `CANCELLED` | `dev` 或测试宿主模拟取消。服务内看请求的 `signal.reason`，不要自动重放写操作。 |

```js
import { HostCallError, PluginError, RPC_ERROR_CODES } from "@pragent/extension-sdk";

async function loadedSessions(host) {
  try {
    return await host.sessions.loaded();
  } catch (error) {
    if (error instanceof HostCallError && error.code === RPC_ERROR_CODES.PERMISSION_DENIED) {
      throw new PluginError("请在清单中声明 sessions/loaded 权限");
    }
    throw error;
  }
}
```

`HostCallError` 的字符串码表示本地通信失败。`/ui` 的 RPC 失败抛出 `PanelCallError`，`method` 是 `plugin.call`、`shell.toast` 等桥接方法。两者都可用 `TIMEOUT` 判断等待超时、`CLOSED` 判断连接或面板已关闭、`WRITE_FAILED` 判断编码或发送失败。超时不代表操作已经撤销。

- 只有宿主反向调用返回 `INVALID_RESPONSE`：检查响应信封或目标宿主是否支持 `config`。
- 面板收到父窗口的错误文本时返回 `RPC_ERROR`，不能据此还原宿主数值码。发送失败时，原始异常保留在 `cause`。
- `/manifest` 返回问题列表，按 `path` 定位字段或文件；`/testing` 用 `PluginError` 保留 RPC 数值码。本地预检、参数和进程错误不伪装成插件业务错误。

## 富面板与校验 API

面板在 `ui.html` 的沙箱 iframe 内运行，脚本和样式必须内联。先订阅再 `ready()`；主题或会话变化时可能再次收到初始化消息。

```js
import { createPanelBridge } from "@pragent/extension-sdk/ui";

const panel = createPanelBridge();
panel.onInit(({ resolvedTheme }) => { document.documentElement.style.colorScheme = resolvedTheme; });
const unsubscribe = panel.onState((state) => { /* 处理 host.ui.publish 推送 */ });
panel.ready();
// 在交互事件处理器里使用 await panel.call("count")。
window.addEventListener("pagehide", () => { unsubscribe(); panel.dispose(); });
```

`getInit`、`resize`、`reportError`、`toast`、`setMainView`、`openSettings`、`sendPrompt` 封装宿主桥。`sendPrompt` **会直接发送**，只应在用户明确操作时调用。只接收父窗口消息，可指定 `{ targetOrigin, timeoutMs }`；默认目标为 `"*"`，RPC 超时 60 秒。

```js
import { validateManifest, checkPluginDirectory } from "@pragent/extension-sdk/manifest";

const issues = validateManifest({ apiVersion: 1, id: "demo", name: "示例", version: "1" });
const packageIssues = await checkPluginDirectory("dist", { hostVersion: "1.0.9" });
// 均返回 { path, message }[]，通过时为空数组。
```

`inspectPluginDirectory("dist", { hostVersion: "1.0.9" })` 还在检查通过时返回原始 `manifest` 和用于检测文件变化的 `revision`，后者不是内容摘要。

完整协议与维护者发布检查见 PRAgent 源码仓库的 `docs/11-PLUGIN-SDK.md`。已安装的 npm 包不含仓库测试、基线或维护脚本。
