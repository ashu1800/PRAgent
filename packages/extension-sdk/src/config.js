/**
 * 声明式插件配置的纯 JS 校验与解析，不依赖 Node 内置模块，
 * 供清单预检和本地调试器共用。
 */

const CONFIG_KEY = /^[a-z][a-zA-Z0-9_-]{0,63}$/;
const RESERVED_KEYS = new Set(["constructor", "prototype"]);
const SINGLE_LINE_CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const MAX_ITEMS = 32;
const MAX_OPTIONS = 32;
const MAX_STRING_LENGTH = 256;
const MAX_TEXT_CHARS = { title: 120, description: 512, option: 120 };
const BASE_FIELDS = ["key", "title", "description", "renamedFrom", "type", "default"];
const TYPE_FIELDS = {
  string: ["minLength", "maxLength"],
  number: ["min", "max"],
  boolean: [],
  enum: ["options"]
};

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isValidConfigKey(value) {
  return typeof value === "string" && CONFIG_KEY.test(value) && !RESERVED_KEYS.has(value);
}

function checkText(raw, field, maxChars, add) {
  if (typeof raw !== "string" || raw.length === 0) {
    add(field, "必须是非空字符串");
    return false;
  }
  if (raw.trim() !== raw) {
    add(field, "首尾不能包含空白");
    return false;
  }
  if (!raw.isWellFormed() || SINGLE_LINE_CONTROL.test(raw)) {
    add(field, "必须是单行文本且不含控制字符");
    return false;
  }
  if ([...raw].length > maxChars) {
    add(field, `超过 ${maxChars} 个字符`);
    return false;
  }
  return true;
}

function checkKey(raw, field, add) {
  if (!isValidConfigKey(raw)) {
    add(field, "必须匹配 ^[a-z][a-zA-Z0-9_-]{0,63}$，且不能为 constructor 或 prototype");
    return false;
  }
  return true;
}

/** 检查运行时配置值是否符合已声明配置项；合法返回 undefined，否则返回中文原因。 */
export function configValueError(item, value) {
  switch (item.type) {
    case "string": {
      if (typeof value !== "string") return "必须是字符串";
      if (!value.isWellFormed() || SINGLE_LINE_CONTROL.test(value)) {
        return "必须是单行文本且不含控制字符";
      }
      const length = [...value].length;
      if (length > MAX_STRING_LENGTH) return "超过 256 个字符";
      if (Number.isInteger(item.minLength) && length < item.minLength) {
        return `不能少于 ${item.minLength} 个字符`;
      }
      if (Number.isInteger(item.maxLength) && length > item.maxLength) {
        return `不能超过 ${item.maxLength} 个字符`;
      }
      return;
    }
    case "number": {
      if (typeof value !== "number" || !Number.isFinite(value)) return "必须是有限数";
      if (typeof item.min === "number" && Number.isFinite(item.min) && value < item.min) {
        return `不能小于 ${item.min}`;
      }
      if (typeof item.max === "number" && Number.isFinite(item.max) && value > item.max) {
        return `不能大于 ${item.max}`;
      }
      return;
    }
    case "boolean":
      return typeof value === "boolean" ? undefined : "必须是布尔值";
    case "enum":
      return Array.isArray(item.options) && typeof value === "string" && item.options.includes(value)
        ? undefined
        : "必须是 options 中的字符串选项";
    default:
      return "配置类型无效";
  }
}

/** 校验清单中的 configuration 数组，问题通过 add(路径, 中文诊断) 上报。返回是否声明了配置。 */
export function validateConfiguration(value, add) {
  if (value === undefined) return false;
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_ITEMS) {
    add("configuration", `必须是非空数组，最多 ${MAX_ITEMS} 项`);
    return false;
  }

  const names = new Set();
  value.forEach((item, index) => {
    const at = `configuration[${index}]`;
    if (!isRecord(item)) {
      add(at, "必须是对象");
      return;
    }

    if (!Object.hasOwn(item, "key")) add(`${at}.key`, "缺少必填字段 key");
    else if (checkKey(item.key, `${at}.key`, add)) {
      if (names.has(item.key)) add(`${at}.key`, `重复的配置键：${item.key}`);
      else names.add(item.key);
    }
    if (Object.hasOwn(item, "renamedFrom") && checkKey(item.renamedFrom, `${at}.renamedFrom`, add)) {
      if (names.has(item.renamedFrom)) add(`${at}.renamedFrom`, `重复的配置键：${item.renamedFrom}`);
      else names.add(item.renamedFrom);
    }

    if (!Object.hasOwn(item, "title")) add(`${at}.title`, "缺少必填字段 title");
    else checkText(item.title, `${at}.title`, MAX_TEXT_CHARS.title, add);
    if (Object.hasOwn(item, "description")) {
      checkText(item.description, `${at}.description`, MAX_TEXT_CHARS.description, add);
    }

    let type;
    if (!Object.hasOwn(item, "type")) add(`${at}.type`, "缺少必填字段 type");
    else if (typeof item.type !== "string" || !Object.hasOwn(TYPE_FIELDS, item.type)) {
      add(`${at}.type`, "必须为 string、number、boolean 或 enum");
    } else type = item.type;

    const allowed = new Set([...BASE_FIELDS, ...(type ? TYPE_FIELDS[type] : [])]);
    for (const field of Object.keys(item)) {
      if (!allowed.has(field)) add(`${at}.${field}`, "未知字段或当前类型不允许的约束");
    }

    if (type === "string") {
      let min;
      let max;
      for (const field of ["minLength", "maxLength"]) {
        if (!Object.hasOwn(item, field)) continue;
        const length = item[field];
        if (!Number.isInteger(length) || length < 0 || length > MAX_STRING_LENGTH) {
          add(`${at}.${field}`, `必须是 0–${MAX_STRING_LENGTH} 的整数`);
        } else if (field === "minLength") min = length;
        else max = length;
      }
      if (min !== undefined && max !== undefined && min > max) {
        add(`${at}.maxLength`, "不能小于 minLength");
      }
    } else if (type === "number") {
      let min;
      let max;
      for (const field of ["min", "max"]) {
        if (!Object.hasOwn(item, field)) continue;
        const number = item[field];
        if (typeof number !== "number" || !Number.isFinite(number)) {
          add(`${at}.${field}`, "必须是有限数");
        } else if (field === "min") min = number;
        else max = number;
      }
      if (min !== undefined && max !== undefined && min > max) {
        add(`${at}.max`, "不能小于 min");
      }
    } else if (type === "enum") {
      if (!Object.hasOwn(item, "options")) add(`${at}.options`, "缺少必填字段 options");
      else if (!Array.isArray(item.options) || item.options.length === 0 || item.options.length > MAX_OPTIONS) {
        add(`${at}.options`, `必须是 1–${MAX_OPTIONS} 项的非空字符串数组`);
      } else {
        const options = new Set();
        item.options.forEach((option, optionIndex) => {
          const field = `${at}.options[${optionIndex}]`;
          if (!checkText(option, field, MAX_TEXT_CHARS.option, add)) return;
          if (options.has(option)) add(field, `重复的选项：${option}`);
          else options.add(option);
        });
      }
    }

    if (!Object.hasOwn(item, "default")) add(`${at}.default`, "缺少必填字段 default");
    else if (type) {
      const reason = configValueError(item, item.default);
      if (reason) add(`${at}.default`, reason);
    }
  });
  return true;
}

/** 按当前清单把覆盖项（含 renamedFrom 旧键）解析成完整值表；缺失或非法值回退默认值。 */
export function resolveConfig(configuration, overrides) {
  const items = Array.isArray(configuration) ? configuration : [];
  const source = isRecord(overrides) ? overrides : {};
  const result = {};
  for (const item of items) {
    if (!isRecord(item) || typeof item.key !== "string") continue;
    let value = item.default;
    if (Object.hasOwn(source, item.key)) {
      if (!configValueError(item, source[item.key])) value = source[item.key];
    } else if (
      typeof item.renamedFrom === "string" &&
      Object.hasOwn(source, item.renamedFrom) &&
      !configValueError(item, source[item.renamedFrom])
    ) {
      value = source[item.renamedFrom];
    }
    result[item.key] = value;
  }
  return result;
}

/** 保存前整理覆盖项：映射旧键，丢弃非法或未知项，并只保留不同于默认值的值。 */
export function normalizeConfigOverrides(configuration, overrides) {
  const items = Array.isArray(configuration) ? configuration : [];
  const values = resolveConfig(items, overrides);
  const result = {};
  for (const item of items) {
    if (!isRecord(item) || typeof item.key !== "string") continue;
    if (values[item.key] !== item.default) result[item.key] = values[item.key];
  }
  return result;
}

/** 按当前清单校验并应用配置补丁，返回整理后的覆盖项；未知键或非法值抛错。 */
export function applyConfigPatch(configuration, overrides, patch) {
  if (!isRecord(patch)) throw new Error("配置补丁必须是 JSON 对象");
  const items = Array.isArray(configuration) ? configuration : [];
  const byKey = new Map(items.filter((item) => isRecord(item)).map((item) => [item.key, item]));
  const next = normalizeConfigOverrides(items, overrides);
  for (const key of Object.keys(patch)) {
    if (!byKey.has(key)) throw new Error(`未声明配置项 \`${key}\``);
    const item = byKey.get(key);
    const reason = configValueError(item, patch[key]);
    if (reason) throw new Error(`配置项 \`${key}\` 的值不符合类型或范围约束：${reason}`);
    if (patch[key] === item.default) delete next[key];
    else next[key] = patch[key];
  }
  return next;
}

export function configsEqual(left, right) {
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => Object.hasOwn(right, key) && left[key] === right[key])
  );
}
