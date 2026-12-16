# PRAgent 插件 SDK 与扩展开发（v1）

PRAgent 的本地插件是**用户手动选择目录安装的一次性 Node.js 命令扩展**。宿主不运行 `npm install`，不提供事件订阅、流式输出、LLM 回调或自定义 WebView UI；插件只在用户触发命令（斜杠命令、命令面板或面板按钮）时启动一个全新的 Node 子进程，通过 stdin/stdout 完成一次 JSON-RPC 2.0 往返。

插件 SDK 包为 [`@pragent/extension-sdk`](../packages/extension-sdk)：零运行时依赖的 ESM 包，附 TypeScript 类型，要求 Node.js `>=20`。

> **安全边界（先读）**
>
> 插件安装默认禁用。启用插件等于信任其 `bundle.mjs` 以**当前用户的 OS 权限**执行任意 Node.js 代码：可读写文件、访问网络、启动子进程；PRAgent **不提供 OS 级沙箱**。只启用你审查过来源的插件，不要把插件等同于不可信内容隔离机制。

---

## 1. 分发与安装模型

- 插件以**目录**分发，目录内至少包含固定文件名的 `plugin.json` 和预先打包好的 `bundle.mjs`。
- 用户在 PRAgent 设置中选择插件目录；宿主只读取并复制这两个文件，其他文件不会进入插件安装目录。
- 宿主不会执行 `npm install`、`pnpm install`，也不会在运行时解析 `node_modules`。所有业务依赖必须在构建时打进 `bundle.mjs`。
- 插件安装后默认禁用，需用户显式启用；启用状态按插件记录。超时、禁用或卸载时宿主会尽力终止进程树。
- **开发链接**是单独的显式模式：开发者可在设置里连接外部构建目录；PRAgent 不复制文件，每次调用都会重新读取并验证该目录中的 `plugin.json` 与 `bundle.mjs`。保存构建产物后，下一次调用就使用新版本。链接默认禁用，启用前需确认代码会以当前用户权限运行；断开只删除链接记录，不会删除源码。
- 对已连接且启用的开发插件，工作台可查看单次调用的受限 stderr 尾段与错误摘要（最多各 4 KiB）；普通已安装插件的 stderr 不会通过 IPC 回传。
- 宿主在真正调用命令时才探测并缓存 Node（`>=20`）；仅检查/列出插件时不做探测。

推荐目录结构：

```text
my-plugin/
  plugin.json          # 固定文件名，宿主校验并复制
  bundle.mjs           # 固定文件名，预打包入口，宿主复制
  src/                 # 开发期源码，不随安装复制
  package.json         # 开发期依赖与构建脚本，不随安装复制
```

`bundle.mjs` 必须是普通文件：不能是符号链接，不能超过 8 MiB。`plugin.json` 不能超过 256 KiB。

---

## 2. `plugin.json` manifest

字段统一使用 **camelCase**。未知顶层字段允许存在（便于向前兼容），但已知字段会被严格校验；不合法时宿主拒绝安装/加载。

```json
{
  "apiVersion": 1,
  "id": "example",
  "name": "示例扩展",
  "version": "0.1.0",
  "description": "一个最小 manifest 形状示例",
  "commands": [
    { "id": "greet", "title": "生成问候" }
  ],
  "prompts": [
    { "id": "review", "title": "评审清单", "text": "请按以下清单评审当前改动：\n\n1. 正确性\n2. 边界条件\n3. 回归风险" }
  ],
  "panels": [
    {
      "id": "greet-panel",
      "title": "问候面板",
      "text": "填写名字后运行；命令结果中的 prompt 只作为预览/草稿，需用户显式发送。",
      "fields": [
        { "id": "name", "label": "名字" }
      ],
      "actions": [
        { "command": "greet", "label": "运行" }
      ]
    }
  ]
}
```

### 2.1 顶层字段

| 字段 | 类型 | 约束 |
| --- | --- | --- |
| `apiVersion` | number | 必须精确为 `1`。 |
| `id` | string | 插件唯一 id。小写 ASCII，首字符 `[a-z0-9]`，其余 `[a-z0-9._-]`，长度 ≤64；禁止冒号、路径分隔符、连续点、首尾点，禁止 Windows 保留名（`CON`、`PRN`、`AUX`、`NUL`、`COM1`–`COM9`、`LPT1`–`LPT9`），并保留 `state.json` 给宿主。 |
| `name` | string | 非空，≤120 字符。 |
| `version` | string | 非空，≤64 字符。宿主**不强制** semver。 |
| `description` | string | 可选，≤4096 字符。 |
| `commands` | array | 可选，≤64 项，`id` 必须唯一。 |
| `prompts` | array | 可选，≤64 项，`id` 必须唯一、`text` 非空且 ≤64 KiB UTF-8 字节；`text` 是多行模板，保留原始换行/缩进，仅拒绝 `\n`/`\r`/`\t` 之外的控制字符。 |
| `panels` | array | 可选，≤32 项，`id` 必须唯一。 |

`commands`、`prompts`、`panels`、`panels[].fields` 的 `id` 使用同一套规则：小写 ASCII，首字符 `[a-z0-9]`，其余 `[a-z0-9._-]`，≤64 字符，禁止连续点和首尾点。`commands` 与 `prompts` 是独立命名空间，允许同名。

`id`、`name`、`version`、`title`、`label` 等字段会去掉首尾空白后再校验；`prompt.text` **不做 trim**（全空白仍视为空并拒绝），保留原始缩进与换行。`title`、`label` 不允许控制字符；`description`、`prompt.text`、`panels[].text` 允许换行/回车/制表符，其余控制字符拒绝。

### 2.2 `commands[]`

```json
{ "id": "greet", "title": "生成问候" }
```

- `id`：命令短 id；宿主通过 JSON-RPC 的 `params.command` 原样发送该短 id。
- `title`：非空，≤120 字符，用于界面展示。

命令会以斜杠命令 `/plugin:<pluginId>:<commandId>` 出现在用户可调用的命令中，例如 `/plugin:example:greet`。同一命令也会出现在**命令面板**（command palette）中；从命令面板触发时，宿主传入空参数：`args` 为 `""`、`inputs` 为 `{}`。各入口共享同一个 `command/run` 调用：

| 入口 | `args` | `inputs` |
| --- | --- | --- |
| 斜杠命令 | 命令名后的参数，去掉首尾空白 | 空对象 |
| 命令面板 | 空字符串 | 空对象 |
| 工作台命令选择器 | 参数输入框中的文本，保留首尾空白 | 空对象 |
| 插件面板按钮 | 空字符串 | 面板字段的字符串值 |

### 2.3 `prompts[]`

```json
{ "id": "review", "title": "评审清单", "text": "请按以下清单评审当前改动……" }
```

- `id` 为 prompt 短 id；`title` 非空、≤120 字符，用于界面展示。
- 以 `/plugin:<pluginId>:prompt:<promptId>` 暴露。
- 用户从自动补全选择该模板时，输入框得到斜杠命令 `/plugin:<pluginId>:prompt:<promptId>`；**用户提交后**，宿主按既有 prompt template 规则展开 `text`（支持 `$ARGUMENTS` / `$@`、`$1`–`$9`、`${@:N}`），并作为**用户主动发送的消息**进入对话。
- 这是用户发起的模板展开，不是插件自动发送；没有用户提交就不会产生消息。`text` 是多行模板：保留原始换行与缩进，≤64 KiB UTF-8 字节；全空白或含 `\n`/`\r`/`\t` 之外的控制字符会被拒绝。

### 2.4 `panels[]`

面板由宿主按 schema 渲染，插件不能注入 HTML/JS/CSS。字段与按钮全部声明式：

| 字段 | 约束 |
| --- | --- |
| `id` | 唯一，id 规则同上。 |
| `title` | 非空，≤120 字符。 |
| `text` | 可选，≤64 KiB，纯文本说明。 |
| `fields` | 可选，≤32 项；每项 `{ id, label }`，`id` 唯一且符合 id 规则，`label` 非空、≤120 字符。 |
| `actions` | 可选，≤32 项（缺省为空）；每项 `{ command, label }`，`label` 非空、≤120 字符，`command` 必须引用本 manifest `commands[]` 中已声明的短 id。 |

用户点击 action 时，宿主把当前面板所有字段值作为字符串放入 `params.inputs`（键为 field id），并调用对应命令。所有字段值在 wire 上都是字符串，即使界面看起来像数字或布尔值。

---

## 3. 运行时契约

### 3.1 一次调用一个子进程

每次用户触发插件命令时，宿主都会：

1. 启动一个新的 Node 子进程，工作目录 `cwd` 为插件目录（已安装插件为副本目录，开发链接为用户选定的构建目录；两者的 `bundle.mjs` 都在该目录）。
2. 向 stdin 写入**恰好一行** JSON-RPC 2.0 请求，然后关闭 stdin。
3. 读取 stdout 上**恰好一行** JSON 响应；stderr 被持续读取以防阻塞，但默认不进入 IPC。
4. 进程结束。没有长连接、事件推送或流式结果。

宿主限制：单次调用总预算 **30 秒**（含 Node 探测、启动、写入 stdin、读取 stdout 与退出等待）；总并发 **4**，单插件并发 **2**。并发槽位最多等待 10 秒，等待超时则本次调用失败。超时、禁用或卸载时，宿主会**尽力**终止进程树：Unix 使用独立进程组终止，Windows 使用 `taskkill /T` 并为清理命令和直接终止后的进程等待分别设置 3 秒上限；已自行脱离进程组的后代不保证被回收。长时间工作必须在此范围内完成，且只能在结束时返回一次结果。

宿主对 stdout 的读取上限为 **1 MiB**，超过即失败并终止子进程。stderr 会被持续读取以防管道写满，但**默认丢弃**：只有设置环境变量 `PRAGENT_PLUGIN_DEBUG` 时，才把末尾约 4 KiB 写入 `<agent_dir>/logs/pragent-<日期>.log`；stderr 不会拼进 Tauri IPC 错误，也不会直接展示给用户。

子进程环境会先清空：不继承 `NODE_OPTIONS`、`NODE_PATH` 或用户环境变量；只提供 Node 所在目录与系统目录组成的 `PATH`、`TEMP`/`TMP`、`HOME`/`USERPROFILE`、`NO_COLOR` 等最小项。不要依赖用户安装的外部命令或 shell，需要外部能力时请用 Node 内置模块或把依赖打进 bundle。

### 3.2 请求（stdin）

```json
{"jsonrpc":"2.0","id":1,"method":"command/run","params":{"command":"greet","args":"张三 --short","inputs":{"name":"张三"}}}
```

| 字段 | 说明 |
| --- | --- |
| `jsonrpc` | 固定 `"2.0"`。 |
| `id` | 固定数字 `1`；SDK 只接受 `id === 1`，响应固定回显 `id: 1`。 |
| `method` | 固定 `"command/run"`。 |
| `params.command` | manifest 中的**短命令 id**（如 `greet`），不带 `/plugin:` 前缀。 |
| `params.args` | 用户在命令名之后的**原始参数文本**，是单个字符串；宿主不拆分参数，也不做 shell 解析。空参数为 `""`。 |
| `params.inputs` | 字符串键值对象，来自面板字段或调用方；键和值都由宿主保证为字符串。 |

请求边界（宿主校验，SDK 再防御性校验）：

| 项目 | 上限 |
| --- | --- |
| 整行请求（含结尾换行） | 64 KiB |
| `params.command` | 64 字符 |
| `params.args` | 16 KiB（原始 UTF-8 文本） |
| `params.inputs` 项数 | 64 |
| `inputs` 键长 | 64 字符，不能为空，不能含冒号或控制字符 |
| `inputs` 单值 | 16 KiB |
| `inputs` 总量 | 64 KiB，仍受编码后整行 64 KiB 的限制 |

SDK 要求 stdin 只有一行非空请求。行尾可省略，也可使用 LF 或 CRLF。空 stdin、额外行（含空行）、非 UTF-8、非法 JSON、错误 `id`/`method`/字段类型都会被视为协议失败：**stdout 留空、退出码非 0、stderr 一行简短诊断**，不会伪造半合法 JSON-RPC 响应。

### 3.3 响应（stdout）

成功：

```json
{"jsonrpc":"2.0","id":1,"result":{"message":"完成","prompt":"请把这段文字作为草稿预览","data":{"ok":true}}}
```

失败：

```json
{"jsonrpc":"2.0","id":1,"error":{"code":-32603,"message":"插件执行失败"}}
```

| `result` 字段 | 类型 | 行为 |
| --- | --- | --- |
| `message` | string，可选 | 宿主在插件结果/面板区域展示，≤64 KiB。 |
| `prompt` | string，可选 | 由前端作为**预览/草稿追加到 composer（输入框）**，不会自动发送；必须由用户检查并显式发送，≤64 KiB。命令返回的 `prompt` 不是 manifest prompt 模板，不参与 `$ARGUMENTS` 展开。 |
| `data` | 任意可序列化 JSON，可选 | 传给前端调用方，工作台以纯文本提供预览。保持精简。 |

- `id` 固定为数字 `1`。响应须包含 `result` 或 `error` 之一。`error` 必须包含整数 `code` 和字符串 `message`。
- stdout 必须**恰好一行** JSON。行尾可省略，也可使用 LF 或 CRLF。日志、Banner、进度条和额外空行都会导致协议错误。
- 响应整体上限 **1 MiB**（含结尾换行）；超过时宿主直接失败，SDK 会在写出前把结果替换为 `error` 响应。
- `message` / `prompt` 各自上限 64 KiB；宿主会去除 ANSI/控制字符（保留换行与制表符）。
- 未知 `result` 字段不会传给宿主；只保留 `message`、`prompt`、`data`。
- 处理器返回 `undefined` 时按空结果 `{}` 处理。

宿主报错包含插件返回的 `error.message` 和 `error.code`。SDK 使用：

| code | 场景 |
| --- | --- |
| `-32602` | 未知命令（`commands` 中无匹配，且无 `fallback`）。 |
| `-32603` | 处理器抛错、返回值/字段非法、结果过大、处理器配置缺失。 |

**退出码约定：**

- 正常结果或业务错误：stdout 写一行合法 JSON-RPC 响应，进程退出码 `0`。
- 协议/解析失败：stdout 为空，退出码 `1`，stderr 保留简短诊断。宿主看到无合法 stdout 响应会报告协议/响应错误；stderr 默认不会进入 IPC，需要时用 `PRAGENT_PLUGIN_DEBUG` 查看应用日志。

---

## 4. 使用 SDK

SDK **尚未发布到 npm registry**。请先在 PRAgent 仓库中打包，再把生成的 tarball 安装到外部插件项目：

```bash
# 在 PRAgent 检出目录内
cd packages/extension-sdk
npm pack
# 生成 pragent-extension-sdk-0.1.0.tgz（版本号以 package.json 为准）

# 在外部插件项目中安装该本地 tarball
npm install --save-dev /path/to/pragent-extension-sdk-0.1.0.tgz
```

也可以使用 `pnpm add -D file:/path/to/pragent-extension-sdk-0.1.0.tgz`。SDK 是开发期依赖，必须被打进最终 `bundle.mjs`，不要指望宿主安装它。

### 4.1 最小入口

```js
import { runExtension } from "@pragent/extension-sdk";

await runExtension({
  commands: {
    async greet({ args, inputs, log }) {
      log("greet invoked", args); // 只写 stderr
      if (!inputs.name) {
        throw new Error("缺少 name"); // 对宿主只显示通用错误
      }
      return {
        message: `你好，${inputs.name}`,
        prompt: `请继续补充关于「${inputs.name}」的细节。`,
        data: { args, name: inputs.name }
      };
    }
  }
});
```

### 4.2 处理器形式

`runExtension` 接受三种形式：

```js
// 1) 单函数：所有命令都进入它
await runExtension(async (context) => ({ message: "ok" }));

// 2) 按命令短 id 分派
await runExtension({
  commands: {
    greet: async (context) => ({ message: "ok" }),
    inspect: async (context) => ({ data: { ok: true } })
  },
  fallback: async (context) => ({ message: "未知命令" }) // 可选
});

// 3) 单一 run 函数
await runExtension({
  run: async (context) => ({ message: "ok" })
});
```

`commands` 采用短命令 id 匹配。SDK 额外容忍 `/plugin:<id>:<commandId>` 形式（会去掉前缀后再匹配），但宿主当前发送的是短 id；文档和测试以短 id 为准。

### 4.3 `context`

| 字段 | 说明 |
| --- | --- |
| `command` | 宿主传入的原始命令值，当前为短 id。 |
| `commandId` | 去掉 `/plugin:<pluginId>:` 前缀后的短 id。 |
| `args` | 命令名之后的原始参数文本（字符串），宿主不做拆分。 |
| `inputs` | 只读字符串对象，来自面板字段/调用方。 |
| `log(...)` / `warn(...)` / `error(...)` | 写入 **stderr** 的日志辅助函数，已加 `[pragent-extension-sdk]` 前缀。 |

`process.cwd()` 是已安装插件目录。`process.env` 是最小白名单；不要依赖未声明的环境变量。Node 内置能力（`node:fs`、`node:path`、`node:child_process`、网络等）可用，但受当前用户 OS 权限约束，且没有沙箱。

### 4.4 结果与错误

- 返回值必须是对象或 `undefined`；未知字段被忽略。
- `message` 和 `prompt` 必须是字符串。`data` 需由标准 JSON 类型组成，包括普通对象和数组。SDK 拒绝 `Date` 等类实例、循环引用、过深嵌套和非法 JSON 值。结果中所有字符串及 `data` 的对象键都必须包含合法的 Unicode 文本。
- 插件执行失败的异常消息和堆栈不会返回普通安装插件的 IPC 错误。已启用的开发链接会在插件工作台展示最多 4 KiB 的错误摘要与 stderr 尾段。不要在日志中打印 token、密钥或用户隐私。
- 返回非法结果时，SDK 用 `error` 响应替代；不会部分发送 `message`/`prompt`/`data`。

### 4.5 命令编排

命令处理器内可以执行任意开发者 JS 编排：读取文件、解析参数、调用 Node 内置模块、组合多个步骤，最后只返回一次结果。适合把复杂操作封装为一个命令；不适合实现常驻服务、交互式多轮协议或需要流式推送的 UI。

`args` 是原始文本，是否按空格/引号拆分由插件自行决定；需要可靠结构化输入时，优先使用面板 `fields` 对应的 `inputs`。

---

## 5. 构建 `bundle.mjs`

宿主只读取固定文件名 `bundle.mjs`，不会安装依赖。用 esbuild 生成单文件 ESM bundle：

```bash
npx esbuild src/index.js \
  --bundle \
  --platform=node \
  --format=esm \
  --target=node20 \
  --outfile=dist/bundle.mjs
```

- `--platform=node` 保留 Node 内置模块为外部依赖（如 `node:fs`），这是允许的；第三方依赖会被内联。
- 输出必须是 ESM `.mjs`，Node.js `>=20`。
- `plugin.json` 与 `dist/bundle.mjs` 一起放入分发目录，并将 `bundle.mjs` 重命名/输出为固定文件名。
- 不需要、也不应该附带 `node_modules`。
- 入口顶层会在每次调用时重新执行；不要把跨调用状态放在模块顶层，也不要创建不会被关闭的定时器/句柄，否则进程可能挂到 30 秒超时被杀。

TypeScript 项目可直接使用包内 `.d.ts` 类型（`ExtensionContext`、`ExtensionResult`、`PluginManifest` 等）。

---

## 6. stdout 保留规则

stdout 是协议通道，**只允许 runExtension 写出的那一行 JSON 响应**。以下做法会破坏调用：

```js
console.log("debug");           // ❌ 污染 stdout
process.stdout.write("...");    // ❌ 污染 stdout
```

请改用：

```js
await runExtension(async ({ log, warn, error }) => {
  log("debug");                 // ✅ stderr
  warn("注意");                 // ✅ stderr
  error("失败细节");             // ✅ stderr
  return { message: "对用户展示的结果" };
});
```

第三方库如果直接写 stdout，也会破坏协议；需要检查或在 bundle 中替换其输出目标。宿主把整条 stdout 作为响应校验，前缀日志会使调用失败。

---

## 7. 安全模型与信任

- **安装默认禁用**。用户必须显式启用插件。
- **启用 = 信任**：`bundle.mjs` 以当前用户身份运行任意 Node.js 代码，具备当前用户的文件、网络、进程权限；没有 OS 沙箱、没有权限弹窗、没有能力声明系统。
- 宿主只复制 `plugin.json` 和 `bundle.mjs`，使用最小环境变量并把 cwd 设为插件目录；这些措施减少意外耦合，但**不是安全边界**。
- 插件可以读取其有权访问的文件、发起网络请求、启动子进程；恶意插件与用户自己的脚本等价。只启用可信来源，并在启用前审查代码或 bundle。
- 不要通过插件处理你不信任的第三方内容并赋予其高权限操作；需要隔离时请使用操作系统级沙箱/容器（PRAgent 本身不提供）。
- stderr 默认被丢弃；开启 `PRAGENT_PLUGIN_DEBUG` 时宿主会把末尾约 4 KiB 写入 `<agent_dir>/logs/pragent-<日期>.log`。不要在其中写入密钥、令牌、Cookie 或用户隐私。

---

## 8. 限制与不支持项

- 不支持事件订阅、长连接、流式输出、增量 UI 更新。
- 不支持 LLM 回调、工具调用注册、Agent 内核扩展或拦截器。
- 不支持插件自定义 WebView/HTML/JS UI；面板是宿主渲染的声明式 schema。
- 不支持宿主代装 npm 依赖；插件必须自包含。
- 命令结果中的 `prompt` 不自动发送：它只作为预览/草稿追加到 composer，由用户决定是否发送。manifest 的 `prompts[]` 不同：用户提交该斜杠命令时，模板会展开并作为用户消息发送。
- 没有插件市场、自动更新或远程代码加载承诺；安装来源是用户选择的本地目录。
- 命令结果只有一个最终响应；30 秒内未完成会被终止。

---

## 9. 协议速查

请求：

```json
{"jsonrpc":"2.0","id":1,"method":"command/run","params":{"command":"greet","args":"原始 参数","inputs":{"name":"值"}}}
```

成功响应：

```json
{"jsonrpc":"2.0","id":1,"result":{"message":"可选","prompt":"可选","data":{"任意":"JSON"}}}
```

错误响应：

```json
{"jsonrpc":"2.0","id":1,"error":{"code":-32603,"message":"插件执行失败"}}
```

协议失败：stdout 空、stderr 一行 `[pragent-extension-sdk] ...`、退出码 `1`。

### 本地试跑

在插件分发目录中运行下列命令，把 `greet` 换成清单声明的命令。管道结束后 SDK 会处理请求并写出一行响应。

```bash
node -e 'console.log(JSON.stringify({jsonrpc:"2.0",id:1,method:"command/run",params:{command:"greet",args:"hello",inputs:{}}}))' | node bundle.mjs
```

### SDK 自测与打包

```bash
cd packages/extension-sdk
npm test            # node --test test/sdk.test.mjs
npm run pack:dry    # npm pack --dry-run，检查发布内容
```

测试夹具只存在于 `packages/extension-sdk/test/fixtures`，不属于可分发包，也不是业务插件模板。在仓库根目录执行 `pnpm test` 也会运行 SDK 测试（根 `package.json` 已显式加入该测试文件）。

---

## 10. 故障排查

| 现象 | 原因与处理 |
| --- | --- |
| 宿主报“无合法响应” | 可能用了 `console.log`/第三方库写 stdout。改用 `ctx.log`/`console.error`，确保 stdout 只有一行 JSON。需要看 stderr 时设置 `PRAGENT_PLUGIN_DEBUG` 并查看应用日志。 |
| 安装记录缺失或文件已变化 | 从可信来源重新检查插件。卸载旧副本并通过「设置 → 插件」重新安装，以建立新的安装摘要。 |
| 调用 30 秒后被杀 | 命令超时。缩小工作范围或拆分命令；不要启动常驻进程。 |
| 返回 `插件执行失败` | 处理器抛错且 SDK 已隐藏细节。在处理器内 `try/catch` 后用 `ctx.error` 输出安全诊断，或按上一节的管道示例向 `node bundle.mjs` 传入一行请求。 |
| `result.data` 报错 | 数据不是合法 JSON：去掉 `undefined`、函数、BigInt、循环引用或过深结构。 |
| 面板 action 无响应 | `actions[].command` 必须引用已声明的 `commands[].id`；同时确认插件已启用。 |
| 命令面板触发后参数为空 | 设计如此：命令面板不传参数，`args === ""` 且 `inputs === {}`。需要结构化输入时请提供面板或检查 `args` 的非空分支。 |
| `prompt` 没被发送 | 命令结果中的 `prompt` 设计如此：只作为预览/草稿追加到输入框，需用户显式发送。manifest 的 `prompts[]` 则在用户提交对应斜杠命令时正常作为用户消息发送。 |
| 找不到外部命令 | 子进程环境是最小白名单，不应依赖 `PATH`；使用 Node 内置 API 或绝对路径/自包含实现。 |

---

## 11. 服务插件、Agent 能力与富 UI（`runtime: "service"`）

一次性命令插件适合短小的用户触发操作。需要常驻状态、订阅运行事件、向模型注册工具或提供完整交互界面的扩展，应在 `plugin.json` 中声明 `"runtime": "service"`。服务插件仍由本地 `bundle.mjs`（外加可选 `ui.html`）组成，安装、摘要校验、默认禁用与开发链接规则与第 1 节一致。

### 11.1 清单扩展字段

```json
{
  "apiVersion": 1,
  "id": "example.advanced",
  "name": "Advanced",
  "version": "1.0.0",
  "runtime": "service",
  "tools": [
    {
      "name": "example_ping",
      "title": "Ping",
      "description": "Demo tool registered with the agent.",
      "parameters": { "type": "object", "properties": {}, "additionalProperties": false },
      "scope": "root",
      "mutating": false
    }
  ],
  "agent": {
    "systemPrompt": "Extra instructions for the root agent.",
    "workerSystemPrompt": "Extra instructions for delegated agents.",
    "beforeTurn": true,
    "requestContext": true,
    "afterStep": true
  },
  "panels": [
    { "id": "main", "title": "Main", "ui": "ui.html", "placement": "workbench" },
    { "id": "dock", "title": "Dock", "ui": "ui.html", "placement": "chat-dock" },
    { "id": "settings", "title": "Settings", "ui": "ui.html", "placement": "settings" }
  ]
}
```

- `runtime`：`command`（缺省，一次性调用）或 `service`。声明 `tools`、`agent` 时需要 `service`。
- `tools[]`：≤64 项，`name` 仅允许小写 ASCII、数字、`_`、`-`，不得与宿主内置工具冲突；`parameters` 是 JSON Schema 对象（≤64 KiB）；`scope` 为 `root`（缺省）、`subagent` 或 `all`。
- `agent`：`systemPrompt` / `workerSystemPrompt` 追加到对应系统提示（各 ≤64 KiB）；`beforeTurn: true` 时每回合向插件请求动态提醒；`requestContext: true` 时每次模型请求前调用 `hook/requestContext`，可返回临时系统提示词段落与临时提醒；`afterStep: true` 时每个助手步骤结束后调用 `hook/afterStep`，可返回 `blockTools` 拦截该步骤待执行的整批工具调用。`requestContext` / `afterStep` 的“根智能体/子智能体是否生效”由插件依据 `isSubagent` 自行决定，宿主只做通用调度。
- `panels[].ui`：目前仅支持固定文件名 `ui.html`；面板不再只渲染表单 schema，而是加载沙箱 iframe。`placement`：`workbench`（缺省，插件工作台）、`tool-tab`（通过 `ui: "ui.html"` 声明的工具标签，由宿主动态加入标题栏标签栏和添加菜单，并以整页 iframe 渲染）、`chat-dock`（聊天底部 Dock）、`settings`（设置页，从设置 → 插件中该插件的卡片进入）。安装时宿主会复制 `ui.html` 并把它计入摘要；`ui.html` ≤2 MiB。

### 11.2 常驻进程与双向协议

宿主为每个已启用的服务插件懒启动一个常驻 Node 子进程（Node ≥20），通过**换行分隔的 JSON-RPC 2.0**双向通信。stdout 只用于协议，stderr 用于诊断；单行上限 16 MiB。禁停/卸载/退出时宿主终止进程树。

宿主 → 插件请求：

| method | params | 返回 |
| --- | --- | --- |
| `command/run` | `{command, args, inputs, sessionId?}` | `{message?, prompt?, data?}` |
| `tool/call` | `{tool, sessionId, toolCallId, arguments}` | `{content?: [{type:"text",text}], text?, isError?, details?}` |
| `hook/beforeTurn` | `{sessionId, includePlanSnapshot}` | `{reminder?}` |
| `hook/requestContext` | `{sessionId, runId, isSubagent}` | `{systemPrompt?, reminder?}` |
| `hook/afterStep` | `{sessionId, runId, isSubagent, hasText, hasToolCalls, toolCalls, stopReason?}` | `{blockTools?: {message?}}` |
| `ui/call` | `{sessionId, method, params}` | 任意可序列化 JSON |
| `event/notify`（通知，无 id） | `{event, sessionId?, payload}` | 无响应 |

插件 → 宿主请求：

- `session/info`、`session/messages`、`session/entries`、`sessions/loaded`
- `session/plugin-log`、`session/plugin-append`（通用插件会话数据，随会话 JSONL 保存为 `plugin_data`）
- `session/enqueue`（向运行中会话入队 steer/followUp 文本）
- `llm/complete`（使用当前会话模型完成一次文本调用并记录 auxiliary usage）
- `ui/publish`（向指定面板发布状态并推送前端）
- `settings/get`、`settings/set`（插件私有 JSON 设置）
- `workspace/read-text`（会话工作区边界内的只读文本读取）

### 11.3 SDK `runService`

```js
import { runService } from "@pragent/extension-sdk";

await runService({
  commands: {
    async ping({ args }) { return { message: `pong ${args}` }; }
  },
  tools: {
    async example_ping({ arguments: args, sessionId, host }) {
      const info = await host.session.info(sessionId);
      return { text: `cwd=${info.cwd}`, details: { ok: true } };
    }
  },
  hooks: {
    async beforeTurn({ sessionId, includePlanSnapshot }) {
      return { reminder: "Check the task tree before finishing." };
    },
    async requestContext({ sessionId, runId, isSubagent }) {
      if (isSubagent) return {};
      return { systemPrompt: "Follow the project workflow.", reminder: "" };
    },
    async afterStep({ hasText, hasToolCalls, toolCalls, isSubagent }) {
      if (!isSubagent && !hasText && hasToolCalls && toolCalls.every((call) => call.name !== "ask_user")) {
        return { blockTools: { message: "Narrate progress before calling tools." } };
      }
      return {};
    }
  },
  ui: {
    async call({ sessionId, method, params, host }) {
      if (method === "getState") return { sessionId, view: {}, settings: {} };
      return {};
    }
  },
  events: {
    async onEvent({ event, sessionId, payload }) {
      // 宿主会在 run/turn/message 生命周期转发运行事件
    }
  }
});
```

`context.host` 提供 `session`、`sessions`、`llm`、`ui`、`settings`、`workspace` 命名空间；处理器抛错时宿主收到 JSON-RPC error，`stdout` 仍只由 SDK 写出。与一次性插件不同，服务插件进程在 stdin 关闭前常驻，可持有内存状态和定时器，但必须在退出时清理定时器/句柄。

钩子语义：`hook/requestContext` 每次模型请求前调用，返回的 `systemPrompt` 追加到该次请求的系统提示，`reminder` 作为临时用户上下文注入且不写入会话记录；宿主会清除并限制返回文本长度。`hook/afterStep` 在每个助手步骤保存后调用（即使没有工具调用），返回非空 `blockTools` 时该步骤的全部待执行工具调用不会运行，而是各自收到一条包含 `message` 的错误工具结果；是否只对根智能体生效由插件自行判断。旧版全局设置中的 `progressRules` 会在首次启动时迁移到内置插件 `pragent.progress-rules` 的私有设置，随后以插件设置为准。

### 11.4 插件 UI 桥接与沙箱

宿主通过自定义协议 `pragent-plugin` 加载已启用插件的 `ui.html`；iframe 带 `sandbox="allow-scripts allow-forms allow-downloads"`（禁止 same-origin），响应头 CSP 禁止外部网络与脚本资源。UI 与宿主父容器通过 `postMessage` 通信：

iframe → parent：

- `{type:"pragent:ready"}`：初始化后发送一次
- `{type:"pragent:resize", height}`：上报内容高度
- `{type:"pragent:rpc", id, method, params}`：请求宿主，parent 回 `{type:"pragent:rpc-result", id, result}` 或 `{type:"pragent:rpc-error", id, error}`
- `{type:"pragent:error", message}`：可选错误提示

parent → iframe：

- `{type:"pragent:init", pluginId, panelId, placement, sessionId, locale, theme, resolvedTheme, hasSession, isRunning, cwd, activeMainView, toolTabId}`
- `{type:"pragent:state", payload}`：插件后端 `ui.publish` 的状态推送

宿主 bridge RPC：`plugin.call`（转发到插件后端 `ui/call`）、`session.sendPrompt`、`shell.setMainView`（内置主视图或已启用的 `tool-tab` 插件标签 ID，如 `plugin:pragent.timeline:timeline`）、`shell.openSettings`、`shell.toast`、`host.getInit`。插件 UI 不能直接访问 Tauri IPC，所有副作用经宿主父容器转发。

内置的时间线插件（`pragent.timeline`）与过程纪律插件（`pragent.progress-rules`）均使用服务运行时、`ui.html` 和本节全部能力实现；过程纪律插件通过 `requestContext` / `afterStep` 钩子提供提示词段落、临时提醒与硬闸，并通过 `settings/get`、`settings/set` 保存私有设置。旧会话中的 `timeline_*` JSONL 条目可由 `session/entries` 回放兼容。
