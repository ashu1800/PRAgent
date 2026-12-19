import { spawn } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { LIMITS, PLUGIN_BUNDLE_FILE, RPC_ERROR_CODES } from "./index.js";

const SHUTDOWN_MS = 1_000;

// 对齐桌面端的最小环境，不把终端中的 NODE_OPTIONS 等变量带进插件。
function pluginEnv() {
  const env = { TEMP: tmpdir(), TMP: tmpdir(), HOME: homedir(), USERPROFILE: homedir(), NO_COLOR: "1" };
  const paths = [path.dirname(process.execPath)];
  if (process.platform === "win32") {
    const root = process.env.SystemRoot ?? process.env.WINDIR ?? "C:\\Windows";
    env.SystemRoot = env.WINDIR = root;
    paths.push(path.join(root, "System32"), root);
  } else {
    env.TMPDIR = tmpdir();
    paths.push("/usr/local/bin", "/usr/bin", "/bin");
  }
  env.PATH = paths.join(path.delimiter);
  return env;
}

function encode(message, limit) {
  const line = JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n";
  if (Buffer.byteLength(line) > limit) throw new Error(`请求超过 ${limit} 字节`);
  return line;
}

/** 调试指令按行串行执行；反向请求独立分派，不能占用正在等待的响应编号。 */
export function startWorker(dir, service, callHost, onStderr) {
  const child = spawn(process.execPath, [PLUGIN_BUNDLE_FILE], {
    cwd: dir, env: pluginEnv(), stdio: ["pipe", "pipe", onStderr ? "pipe" : "inherit"], windowsHide: true
  });
  if (onStderr) child.stderr.setEncoding("utf8").on("data", onStderr);
  let nextId = 1;
  let cancelledThrough = 0;
  let pending;
  let failure;
  let stopping = false;

  function fail(error) {
    failure ??= error;
    pending?.reject(failure);
    child.kill("SIGKILL");
  }

  child.on("error", fail);
  child.stdin.on("error", fail);
  const closed = new Promise((resolve) => {
    child.once("close", (code, signal) => {
      if (code !== 0) failure ??= new Error(`插件进程退出：${signal ?? code}`);
      if (!service && !failure && pending?.reply) pending.resolve(pending.reply);
      else if (!stopping) {
        failure ??= new Error("插件进程提前退出，未收到预期响应");
        pending?.reject(failure);
      }
      resolve();
    });
  });

  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on("error", fail);
  lines.on("line", (line) => {
    if (failure || stopping) return;
    try {
      const limit = service ? LIMITS.serviceLineBytes : LIMITS.responseBytes;
      if (Buffer.byteLength(line) + 1 > limit) throw new Error(`响应超过 ${limit} 字节`);
      const message = JSON.parse(line);
      if (message?.jsonrpc !== "2.0") throw new Error("缺少 jsonrpc: 2.0");
      const { id, method, params, result, error } = message;
      if (service && typeof method === "string") {
        const reply = callHost(method, params);
        child.stdin.write(encode({ id, ...reply }, LIMITS.serviceLineBytes));
        return;
      }
      // 调试器串行发请求，旧服务可能在取消后继续回传已作废的响应。
      if (service && Number.isSafeInteger(id) && id > 0 && id <= cancelledThrough) return;
      if (!pending || id !== pending.id || pending.reply || (result === undefined) === (error === undefined)) {
        throw new Error("响应编号或格式无效");
      }
      if (error !== undefined && (!Number.isSafeInteger(error?.code) || typeof error.message !== "string")) {
        throw new Error("插件返回的错误格式无效");
      }
      pending.reply = error === undefined ? { result } : { error };
      // 一次性插件必须只输出一条响应，并以 0 退出。
      if (service) pending.resolve(pending.reply);
    } catch (error) {
      fail(new Error(`插件 stdout 协议错误：${error.message}`));
    }
  });

  async function call(method, params, options = {}) {
    if (failure) throw failure;
    const notification = method === "event/notify";
    const id = notification ? undefined : nextId++;
    const line = encode({ id, method, params }, service ? LIMITS.serviceLineBytes : LIMITS.requestLineBytes);
    const timeout = method.startsWith("hook/") ? LIMITS.hookTimeoutMs : LIMITS.timeoutMs;
    const simulateCancel = options.cancelAfter < timeout;
    const timer = setTimeout(() => {
      const message = `${method} 超时（${timeout} 毫秒）`;
      if (!service || notification) return fail(new Error(message));
      cancelledThrough = id;
      notify("$/cancelRequest", { id, reason: simulateCancel ? "cancelled" : "timeout" });
      pending.resolve({ error: simulateCancel
        ? { code: RPC_ERROR_CODES.CANCELLED, message: "请求已取消" }
        : { code: RPC_ERROR_CODES.INVALID_PARAMS, message } });
    }, simulateCancel ? options.cancelAfter : timeout);
    try {
      return await new Promise((resolve, reject) => {
        pending = { id, resolve, reject };
        if (!service) child.stdin.end(line);
        else if (notification) child.stdin.write(line, (error) => error ? reject(error) : resolve({ notified: true }));
        else child.stdin.write(line);
      });
    } finally {
      clearTimeout(timer);
      pending = undefined;
    }
  }

  function notify(method, params) {
    if (failure || stopping || !service) return;
    child.stdin.write(encode({ method, params }, LIMITS.serviceLineBytes));
  }

  async function stop() {
    stopping = true;
    child.stdin.end();
    const timer = setTimeout(() => fail(new Error(`插件未在 ${SHUTDOWN_MS} 毫秒内退出，已强制终止`)), SHUTDOWN_MS);
    await closed;
    clearTimeout(timer);
    if (failure) throw failure;
  }

  return { call, notify, stop };
}
