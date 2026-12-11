# @pragent/extension-sdk

PRAgent 本地插件的零运行时依赖 Node.js SDK（ESM + TypeScript 类型，Node.js `>=20`）。

宿主每次用户触发命令（斜杠命令、命令面板或面板 action）都会启动一个全新的 Node 子进程，向 stdin 写入一行 JSON-RPC 2.0 请求；SDK 解析请求、调用你的处理器，并向 stdout 写入恰好一行响应。**stdout 保留给协议，日志必须走 stderr。**

完整契约、manifest 校验规则、安全模型与构建说明见仓库文档 [`docs/11-PLUGIN-SDK.md`](../../docs/11-PLUGIN-SDK.md)。

## 安装

本包尚未发布到 npm registry。先在 PRAgent 检出目录打包，再安装到外部插件项目：

```bash
cd packages/extension-sdk
npm pack
# 生成 pragent-extension-sdk-0.1.0.tgz

cd /path/to/external-plugin
npm install --save-dev /path/to/pragent-extension-sdk-0.1.0.tgz
```

SDK 是开发期依赖，必须由构建步骤打进最终 `bundle.mjs`。宿主不会安装依赖。

## 最小入口

```js
import { runExtension } from "@pragent/extension-sdk";

await runExtension({
  commands: {
    async greet({ args, inputs, log }) {
      log("greet", args); // 只写 stderr
      return {
        message: `你好，${inputs.name ?? "世界"}`,
        prompt: "这是一段由用户决定是否发送的草稿。",
        data: { args }
      };
    }
  }
});
```

处理器可以是一个函数、`{ run }`，或 `{ commands, fallback? }`。`context.args` 是宿主传入的原始参数字符串；`context.inputs` 是字符串键值对象。命令可由斜杠命令、命令面板或面板 action 触发；命令面板触发时 `args` 为空、`inputs` 为空对象。

## 返回值

| 字段 | 行为 |
| --- | --- |
| `message` | 宿主展示，≤64 KiB。 |
| `prompt` | 预览/追加为 composer 草稿，**不会自动发送**；≤64 KiB。 |
| `data` | 工作台提供纯文本预览，必须是可序列化 JSON。 |

manifest 的 `prompts[]` 是另一类贡献：用户从自动补全插入 `/plugin:<id>:prompt:<id>` 并提交时，模板展开后作为用户消息发送；命令返回的 `prompt` 只是预览/草稿。

处理器抛错时宿主只看到通用的 `插件执行失败`；SDK 不转发 stack、异常消息或环境内容。协议/解析失败时 stdout 留空并非 0 退出，宿主据此报错。

## 打包

```bash
npx esbuild src/index.js --bundle --platform=node --format=esm --target=node20 --outfile=dist/bundle.mjs
```

分发目录只包含固定文件名的 `plugin.json` 和 `bundle.mjs`。`bundle.mjs` 必须自包含、为普通文件且 ≤8 MiB；`plugin.json` ≤256 KiB。

## 安全提示

插件安装默认禁用。启用即表示信任 `bundle.mjs` 以当前用户 OS 权限执行任意 Node.js 代码；PRAgent 不提供 OS 沙箱。只启用审查过的插件。

## 本地试跑

在插件分发目录中，用 Node.js 模拟宿主的单行请求并关闭 stdin：

```bash
node -e 'console.log(JSON.stringify({jsonrpc:"2.0",id:1,method:"command/run",params:{command:"greet",args:"世界",inputs:{name:"PRAgent"}}}))' | node bundle.mjs
```

stdout 应包含一行 JSON-RPC 响应。日志出现在 stderr。

## 开发与测试

```bash
npm test
npm run pack:dry
```
