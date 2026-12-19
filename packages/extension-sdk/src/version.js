import { createRequire } from "node:module";

/** CLI、清单预检和脚手架均以当前安装的包为准。 */
export const SDK_VERSION = createRequire(import.meta.url)("../package.json").version;

/** 稳定版本号 X.Y.Z 的解析与比较（每段 1–9 位 ASCII 数字，不允许前导零）。 */
const VERSION_PATTERN = /^(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})(?![\s\S])/;

export const VERSION_MESSAGE = "必须为 X.Y.Z，每段为 1–9 位数字且不含前导零";

/** 格式不合法时返回 null。 */
export function parseVersion(value) {
  if (typeof value !== "string" || !VERSION_PATTERN.test(value)) return null;
  return value.split(".").map(Number);
}

export function compareVersions(left, right) {
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] - right[index];
  }
  return 0;
}

/** CLI 与 dev 共用的 --host-version 参数解析；返回 undefined 表示当前参数不是该选项。 */
export function parseHostVersionArg(args, index, current) {
  const arg = args[index];
  if (arg !== "--host-version" && !arg.startsWith("--host-version=")) return undefined;
  const value = arg === "--host-version" ? args[index + 1] : arg.slice("--host-version=".length);
  if (current !== undefined || !parseVersion(value)) {
    throw new Error("--host-version 需要标准稳定版本 X.Y.Z");
  }
  return { value, consumed: arg === "--host-version" ? 2 : 1 };
}
