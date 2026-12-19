import path from "node:path";
import { createInterface } from "node:readline";
import { RPC_ERROR_CODES } from "./index.js";
import { inspectPluginDirectory } from "./manifest.js";
import { parseHostVersionArg } from "./version.js";
import { createLocalHost } from "./local-host.js";
const USAGE = '用法：pragent-plugin dev [目录] [--run "指令"] [--host-version <版本>] [--cancel-after <毫秒>]';
const HELP = `用法：pragent-plugin dev [目录] [--run "指令"] [--host-version <版本>] [--cancel-after <毫秒>]
仅调试可信的构建产物。将以当前用户权限运行 bundle.mjs，不是沙箱。
省略 --run 时从终端或管道逐行读取，调用前自动检查构建产物变化。
--host-version 指定比对 minHostVersion 的目标宿主版本；未指定时只校验格式，不作比对并在 stderr 提示。
--cancel-after 在服务请求超过指定毫秒后发送 $/cancelRequest，并以“请求已取消”结束该调用。

  command <命令 id> [参数文本]     例如 command stats
  ui <方法> [JSON]                 例如 ui stats
  tool <工具名> [JSON 对象]        例如 tool echo {"text":"你好"}
  hook <钩子名> [JSON 对象]        例如 hook beforeTurn {"includePlanSnapshot":true}
  event <事件名> [JSON]            例如 event run/started {}
  mock <宿主方法> <JSON>           例如 mock sessions/loaded {"sessions":[]}
  config get / config reset        查看当前配置 / 清除覆盖项恢复默认值
  config set {JSON 补丁}           按当前清单校验并更新配置，例如 config set {"onlyRunning":true}
  reload                           重新校验并关闭旧服务，下次调用时启动
  help / exit                      查看帮助 / 退出

也支持每行一条 JSON：{"method":"command/run","params":{"command":"stats","inputs":{}}}
结果逐行写入 stdout；提示、插件日志和模拟宿主调用写入 stderr。默认会话为 dev。
`;

function parseLine(line) {
  if (line.startsWith("{")) return JSON.parse(line);
  const match = /^(\S+)\s+(\S+)(?:\s(.*))?$/.exec(line);
  if (!match) throw new Error("需要指令和名称，输入 help 查看用法");
  const [, op, name, value] = match;
  switch (op) {
    case "command": return { method: "command/run", params: { command: name, args: value ?? "" } };
    case "tool": return { method: "tool/call", params: { tool: name, arguments: JSON.parse(value ?? "{}") } };
    case "hook": return { method: `hook/${name}`, params: JSON.parse(value ?? "{}") };
    case "ui": return { method: "ui/call", params: { method: name, params: JSON.parse(value ?? "{}") } };
    case "event": return { method: "event/notify", params: { event: name, payload: JSON.parse(value ?? "null") } };
    case "mock": return { mock: name, result: JSON.parse(value) };
    case "config": {
      if (name === "get" && value === undefined) return { config: "get" };
      if (name === "reset" && value === undefined) return { config: "reset" };
      if (name === "set" && value !== undefined) {
        const patch = JSON.parse(value);
        if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
          throw new Error("配置补丁必须是 JSON 对象");
        }
        return { config: "set", patch };
      }
      throw new Error("config 仅支持 get、set {JSON 补丁}、reset");
    }
    default: throw new Error(`未知调试指令：${op}，输入 help 查看用法`);
  }
}

function parseDevArgs(args) {
  let dir;
  let single;
  let hostVersion;
  let cancelAfter;
  for (let index = 0; index < args.length; index += 1) {
    const hostOption = parseHostVersionArg(args, index, hostVersion);
    if (hostOption) {
      hostVersion = hostOption.value;
      index += hostOption.consumed - 1;
      continue;
    }
    const arg = args[index];
    if (arg === "--run") {
      const value = args[++index];
      if (single !== undefined || !value?.trim()) throw new Error(USAGE);
      single = value;
    } else if (arg === "--cancel-after") {
      const value = args[++index];
      const ms = Number(value);
      if (!/^[1-9]\d*$/.test(value ?? "") || !Number.isSafeInteger(ms) || ms > 2_147_483_647) throw new Error(USAGE);
      cancelAfter = ms;
    } else if (arg.startsWith("-")) {
      throw new Error(`未知选项：${arg}\n${USAGE}`);
    } else if (dir !== undefined) {
      throw new Error(USAGE);
    } else {
      dir = arg;
    }
  }
  return { dir: path.resolve(dir ?? "."), single, hostVersion, cancelAfter };
}

export async function runDev(args) {
  if (args.includes("--help") || args.includes("-h")) return process.stdout.write(HELP);
  const { dir, single, hostVersion, cancelAfter } = parseDevArgs(args);
  const manifestOptions = hostVersion === undefined ? undefined : { hostVersion };
  const interactive = !single && process.stdin.isTTY;
  let host;
  let current;

  function logCall(method, params, reply) {
    if (reply.error?.code === RPC_ERROR_CODES.PERMISSION_DENIED) return console.error(`[模拟宿主] 拒绝 ${method}（未声明权限）`);
    console.error(`[模拟宿主] ${method}`);
    if (method === "ui/publish") console.error(JSON.stringify(params));
  }

  async function refresh(force = false) {
    const next = await inspectPluginDirectory(dir, manifestOptions);
    if (!force && current && current.revision === next.revision) return;
    await host?.stop();
    if (next.issues.length) throw new Error(next.issues.map(({ path, message }) => `${path}：${message}`).join("\n"));
    const { manifest } = next;
    if (current?.manifest.id !== manifest.id) {
      host = createLocalHost(dir, () => current.manifest, { onCall: logCall });
    }
    console.error(`[${current ? "重载" : "调试"}] ${manifest.id} · ${manifest.runtime?.trim() || "command"} · 命令：${manifest.commands?.map(c => c.id).join("、") || "无"}`);
    if (hostVersion === undefined && manifest.minHostVersion !== undefined) {
      console.error(`提示：未指定 --host-version，未比对 minHostVersion（要求 ${manifest.minHostVersion}）`);
    }
    current = next;
  }

  await refresh();
  const lines = single ? [single] : createInterface({ input: process.stdin, output: process.stderr, terminal: !!interactive });
  if (interactive) console.error("输入 help 查看调试指令，exit 退出。仅运行可信插件，当前环境不是沙箱。");
  try {
    for await (const input of lines) {
      const line = input.trimStart();
      if (!line) continue;
      if (line.trimEnd() === "exit") break;
      if (line.trimEnd() === "help") { console.error(HELP); continue; }
      try {
        if (line.trimEnd() === "reload") { await refresh(true); continue; }
        const request = parseLine(line);
        await refresh();
        if (request.mock) {
          host.mocks.set(request.mock, request.result);
          console.error(`[模拟宿主] 已设置 ${request.mock}`);
          continue;
        }
        if (request.config) {
          const result = request.config === "get"
            ? host.configGet()
            : request.config === "reset" ? host.configReset() : host.configSet(request.patch);
          process.stdout.write(JSON.stringify({ result }) + "\n");
          continue;
        }
        const reply = await host.request(request.method, request.params, cancelAfter);
        process.stdout.write(JSON.stringify(reply) + "\n");
        if (reply.error && !interactive) process.exitCode = 1;
      } catch (error) {
        const message = error instanceof SyntaxError ? `JSON 格式错误：${error.message}` : error.message;
        process.stdout.write(JSON.stringify({ error: { code: RPC_ERROR_CODES.INVALID_PARAMS, message } }) + "\n");
        if (!interactive) process.exitCode = 1;
      }
    }
  } finally {
    if (!single) lines.close();
    await host.stop();
  }
}
