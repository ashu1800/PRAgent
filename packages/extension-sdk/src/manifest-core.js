/** 对照 Rust 宿主的 manifest.rs / store.rs 做开发期预检，不运行插件代码。 */
import { lstat, open } from "node:fs/promises";
import path from "node:path";
import { validateConfiguration } from "./config.js";
import { LIMITS, PLUGIN_API_VERSION, PLUGIN_BUNDLE_FILE, PLUGIN_MANIFEST_FILE, PLUGIN_UI_FILE } from "./index.js";
import { SDK_VERSION, VERSION_MESSAGE, compareVersions, parseVersion } from "./version.js";

const SDK_VERSION_PARTS = parseVersion(SDK_VERSION);

const PERMISSION_SCOPES = {
  "session/info": "service",
  "session/messages": "service",
  "session/entries": "service",
  "session/plugin-log": "service",
  "session/plugin-append": "service",
  "session/enqueue": "service",
  "sessions/loaded": "service",
  "llm/complete": "service",
  "ui/publish": "service",
  "settings/get": "service",
  "settings/set": "service",
  "workspace/read-text": "service",
  "instructions/get-overview": "service",
  "instructions/save-global-file": "service",
  "instructions/delete-global-file": "service",
  "event/notify": "service",
  "session.sendPrompt": "panel",
  "shell.setMainView": "panel",
  "shell.openSettings": "panel",
  "shell.toast": "panel"
};

const BUILTIN_IDS = new Set(["pragent.progress-rules", "pragent.instructions", "pragent.timeline"]);
const RESERVED_TOOLS = new Set([
  "read", "write", "edit", "bash", "grep", "code_navigate", "code_structure", "code_refactor", "code_advisor", "code_graph", "code_debug", "team_coordination", "find", "ls", "web_search", "web_fetch",
  "record_verification", "context_search", "ask_user", "exit_plan_mode", "get_goal", "create_goal", "update_goal",
  "subagent", "subagent_fork", "list_subagent_models", "list_agents", "send_message", "wait_agent",
  "interrupt_agent", "team_task_create", "team_task_list", "team_task_get", "team_task_update"
]);
const MAX_BODY_BYTES = 64 * 1024;
const MAX_TITLE_CHARS = 120;
const SINGLE_LINE_CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const MULTI_LINE_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 返回供目录检查使用的规范化 id 和 UI 声明，不修改调用方的对象。 */
export function inspectManifest(manifest, options) {
  const issues = [];
  const add = (path, message) => issues.push({ path, message });
  if (!isRecord(manifest)) {
    add("", "插件清单必须是 JSON 对象");
    return { issues };
  }
  const hostVersion = options?.hostVersion;
  let hostVersionParts;
  if (hostVersion !== undefined) {
    hostVersionParts = parseVersion(hostVersion);
    if (!hostVersionParts) add("hostVersion", VERSION_MESSAGE);
  }

  function text(raw, field, maxChars = MAX_TITLE_CHARS, multiline = false) {
    if (typeof raw !== "string" || !raw.trim()) {
      add(field, "必须是非空字符串");
      return;
    }
    const value = raw.trim();
    if (!value.isWellFormed() || (multiline ? MULTI_LINE_CONTROL : SINGLE_LINE_CONTROL).test(value)) {
      add(field, "包含无效字符");
    } else if ([...value].length > maxChars) {
      add(field, `超过 ${maxChars} 个字符`);
    }
    return value;
  }

  // 提示词保留缩进和换行，面板正文由调用方先去掉首尾空白。
  function body(value, field, required = false) {
    if (!required && (value == null || (typeof value === "string" && !value.trim()))) return false;
    if (typeof value !== "string" || !value.trim()) {
      add(field, "必须是非空字符串");
      return false;
    }
    if (Buffer.byteLength(value) > MAX_BODY_BYTES) add(field, "正文超过 64 KiB");
    if (!value.isWellFormed() || MULTI_LINE_CONTROL.test(value)) add(field, "包含无效字符");
    return true;
  }

  function choice(value, field, choices) {
    if (value == null || (typeof value === "string" && !value.trim())) return undefined;
    if (typeof value === "string" && choices.includes(value.trim())) return value.trim();
    add(field, `只允许 ${choices.join("、")}`);
  }

  function flag(value, field) {
    if (value !== undefined && typeof value !== "boolean") add(field, "必须是布尔值");
    return value === true;
  }

  function identifier(raw, field) {
    const id = text(raw, field, 64);
    if (id && (!/^[a-z0-9][a-z0-9._-]*$/.test(id) || id.endsWith(".") || id.includes(".."))) {
      add(field, "id 必须以小写字母或数字开头，仅允许 a-z、0-9、.、_、-，不能以点结尾或包含连续点");
    }
    return id;
  }

  // 每个贡献列表有独立的命名空间；面板 action 则引用命令，不要求唯一。
  function entries(list, field, limit, visit) {
    if (list == null) return;
    if (!Array.isArray(list) || list.length > limit) {
      add(field, `必须是数组，最多 ${limit} 项`);
      return;
    }
    list.forEach((item, index) => {
      const at = `${field}[${index}]`;
      if (isRecord(item)) visit(item, at);
      else add(at, "必须是对象");
    });
  }

  function contributions(list, field, limit, visit) {
    const ids = new Set();
    entries(list, field, limit, (item, at) => {
      const id = identifier(item.id, `${at}.id`);
      if (id && ids.has(id)) add(`${at}.id`, `重复的 id：${id}`);
      if (id) ids.add(id);
      const label = field.endsWith(".fields") ? "label" : "title";
      text(item[label], `${at}.${label}`);
      visit?.(item, at);
    });
    return ids;
  }

  if (manifest.apiVersion !== PLUGIN_API_VERSION) add("apiVersion", `必须为数字 ${PLUGIN_API_VERSION}`);
  const id = identifier(manifest.id, "id");
  if (id === "state.json") add("id", "state.json 为宿主保留");
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/.test(id)) add("id", "不能使用 Windows 保留设备名");
  text(manifest.name, "name");
  text(manifest.version, "version", 64);
  if (manifest.minHostVersion !== undefined) {
    const required = parseVersion(manifest.minHostVersion);
    if (!required) add("minHostVersion", VERSION_MESSAGE);
    else if (hostVersionParts && compareVersions(required, hostVersionParts) > 0) {
      add("minHostVersion", `需要宿主版本 ${manifest.minHostVersion} 或更高，当前目标为 ${hostVersion}`);
    }
  }
  if (manifest.minSdkVersion !== undefined) {
    const required = parseVersion(manifest.minSdkVersion);
    if (!required) add("minSdkVersion", VERSION_MESSAGE);
    else if (compareVersions(required, SDK_VERSION_PARTS) > 0) {
      add("minSdkVersion", `需要 SDK ${manifest.minSdkVersion} 或更高，当前 SDK 为 ${SDK_VERSION}`);
    }
  }
  const { description, agent, tools } = manifest;
  if (description != null && (typeof description !== "string" || description.trim())) {
    text(description, "description", 4096, true);
  }
  const runtime = choice(manifest.runtime, "runtime", ["command", "service"]) ?? "command";
  const commands = contributions(manifest.commands, "commands", 64);
  contributions(manifest.prompts, "prompts", 64, (prompt, at) => body(prompt.text, `${at}.text`, true));

  let requiresUi = false;
  contributions(manifest.panels, "panels", 32, (panel, at) => {
    body(typeof panel.text === "string" ? panel.text.trim() : panel.text, `${at}.text`);
    contributions(panel.fields, `${at}.fields`, 32);
    entries(panel.actions, `${at}.actions`, 32, (action, base) => {
      const command = identifier(action.command, `${base}.command`);
      if (command && !commands.has(command)) add(`${base}.command`, `引用了未声明的命令：${command}`);
      text(action.label, `${base}.label`);
    });
    const ui = choice(panel.ui, `${at}.ui`, [PLUGIN_UI_FILE]);
    const placement = choice(panel.placement, `${at}.placement`, ["workbench", "tool-tab", "chat-dock", "settings"]);
    if (ui) requiresUi = true;
    if (placement === "tool-tab" && !ui) add(`${at}.placement`, `tool-tab 要求声明 ui: "${PLUGIN_UI_FILE}"`);
  });

  const names = new Set();
  entries(tools, "tools", 64, (tool, at) => {
    const name = text(tool.name, `${at}.name`, 64);
    if (name) {
      if (!/^[a-z0-9][a-z0-9_-]*$/.test(name)) add(`${at}.name`, "工具名必须以小写字母或数字开头，仅允许 a-z、0-9、_、-");
      if (RESERVED_TOOLS.has(name)) add(`${at}.name`, `工具名 ${name} 为宿主保留`);
      if (names.has(name)) add(`${at}.name`, `重复的工具名：${name}`);
      names.add(name);
    }
    if (tool.title != null) text(tool.title, `${at}.title`);
    text(tool.description, `${at}.description`, 4096);
    if (!isRecord(tool.parameters)) {
      add(`${at}.parameters`, "必须是 JSON 对象");
    } else {
      try {
        if (Buffer.byteLength(JSON.stringify(tool.parameters)) > MAX_BODY_BYTES) add(`${at}.parameters`, "超过 64 KiB");
      } catch {
        add(`${at}.parameters`, "无法序列化为 JSON");
      }
    }
    flag(tool.mutating, `${at}.mutating`);
    choice(tool.scope, `${at}.scope`, ["root", "subagent", "all"]);
  });

  let needsService = Array.isArray(tools) && tools.length > 0;
  if (isRecord(agent)) {
    for (const key of ["systemPrompt", "workerSystemPrompt"]) {
      if (body(agent[key], `agent.${key}`)) needsService = true;
    }
    for (const key of ["beforeTurn", "requestContext", "afterStep"]) {
      if (flag(agent[key], `agent.${key}`)) needsService = true;
    }
  } else if (agent != null) {
    add("agent", "必须是对象");
  }
  if (runtime !== "service" && needsService) add("runtime", '工具和 Agent 扩展需要 runtime: "service"');

  const hasConfiguration = validateConfiguration(manifest.configuration, add);

  const { permissions } = manifest;
  if (permissions !== undefined) {
    if (!Array.isArray(permissions)) {
      add("permissions", "必须是字符串数组");
    } else {
      const seen = new Set();
      permissions.forEach((permission, index) => {
        const at = `permissions[${index}]`;
        if (typeof permission !== "string") {
          add(at, "必须是字符串");
          return;
        }
        if (/\s/.test(permission)) {
          add(at, `权限名不能包含空白：${JSON.stringify(permission)}`);
          return;
        }
        if (seen.has(permission)) add(at, `重复的权限：${permission}`);
        else seen.add(permission);
        const kind = Object.hasOwn(PERMISSION_SCOPES, permission) ? PERMISSION_SCOPES[permission] : undefined;
        if (!kind) add(at, `未知权限：${permission}`);
        else if (kind === "service" && runtime !== "service") add(at, `权限 ${permission} 要求 runtime 为 service`);
        else if (kind === "panel" && !requiresUi) add(at, `权限 ${permission} 要求声明 ui.html 面板`);
      });
      if (hasConfiguration && runtime === "service" && !permissions.includes("settings/get")) {
        add("permissions", "声明 configuration 的服务必须在 permissions 中包含 settings/get");
      }
    }
  }
  return { issues, id, requiresUi };
}

/** 目录预检只取入口和面板的元数据；打包时按实际文件大小有界读取。 */
export async function readRegularFileCapped(file, limit, readBytes = true) {
  const stat = await lstat(file);
  if (stat.isSymbolicLink()) throw new Error("不能是符号链接");
  if (!stat.isFile()) throw new Error("不是普通文件");
  if (stat.size > limit) throw new Error(`超过 ${limit} 字节上限`);
  const revision = [stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs];
  if (!readBytes) return { revision };
  const handle = await open(file, "r");
  try {
    const opened = await handle.stat();
    if (opened.ino !== stat.ino || opened.dev !== stat.dev) throw new Error("检查期间文件被替换");
    // 留一个字节检查读取期间的追加，避免打包截断的文件。
    const buffer = Buffer.allocUnsafe(stat.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== stat.size) throw new Error("读取期间文件大小发生变化");
    return { revision, bytes: buffer.subarray(0, offset) };
  } finally {
    await handle.close();
  }
}

/** 对已读取的 plugin.json 原始字节执行同一静态校验，供目录预检与插件包校验共用。 */
export function inspectManifestBytes(bytes, options, forPackage) {
  const issues = [];
  const add = (path, message) => issues.push({ path, message });
  let manifest;
  try {
    // TextDecoder 默认去掉开头的 UTF-8 BOM。
    manifest = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch (error) {
    add(PLUGIN_MANIFEST_FILE, error instanceof SyntaxError ? `清单不是合法 JSON：${error.message}` : "清单不是有效的 UTF-8");
    return { issues };
  }
  const info = inspectManifest(manifest, options);
  for (const issue of info.issues) {
    add(issue.path ? `${PLUGIN_MANIFEST_FILE}#${issue.path}` : PLUGIN_MANIFEST_FILE, issue.message);
  }
  if (BUILTIN_IDS.has(info.id)) add(`${PLUGIN_MANIFEST_FILE}#id`, `外部插件不能使用内置插件 id：${info.id}`);
  if (forPackage && typeof manifest?.version === "string" && !parseVersion(manifest.version.trim())) {
    add(`${PLUGIN_MANIFEST_FILE}#version`, VERSION_MESSAGE);
  }
  return { issues, manifest, requiresUi: info.requiresUi };
}

export async function loadPluginDirectory(dir, options, forPackage = false) {
  const issues = [];
  const revision = [];
  const add = (path, message) => issues.push({ path, message });
  if (typeof dir !== "string" || !dir.trim()) return { issues: [{ path: "", message: "插件目录不能为空" }] };
  const root = path.resolve(dir);
  try {
    const stat = await lstat(root);
    if (stat.isSymbolicLink()) add("", "插件目录不能是符号链接");
    else if (!stat.isDirectory()) add("", "插件路径不是目录");
  } catch (error) {
    add("", `无法访问插件目录：${error.message}`);
  }
  if (issues.length) return { issues };

  async function checkFile(name, limit, collect) {
    const file = path.join(root, name);
    try {
      const read = await readRegularFileCapped(file, limit, collect);
      revision.push(...read.revision);
      return read.bytes;
    } catch (error) {
      add(name, error.code === "ENOENT" ? "缺少固定文件" : `无法读取文件：${error.message}`);
    }
  }

  const manifest = await checkFile(PLUGIN_MANIFEST_FILE, LIMITS.manifestBytes, true);
  const bundle = await checkFile(PLUGIN_BUNDLE_FILE, LIMITS.bundleBytes, forPackage);
  if (!manifest) return { issues };
  const checked = inspectManifestBytes(manifest, options, forPackage);
  issues.push(...checked.issues);
  const ui = checked.requiresUi ? await checkFile(PLUGIN_UI_FILE, LIMITS.uiBytes, forPackage) : undefined;
  if (issues.length) return { issues };
  if (forPackage) return { issues, manifest: checked.manifest, bytes: { manifest, bundle, ui } };
  return { issues, manifest: checked.manifest, revision: revision.join(":") };
}
