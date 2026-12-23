// Host calls, instruction chain rendering and plugin UI methods.

import { PluginError } from "../../../packages/extension-sdk/src/index.js";
import { discoveryOptions, mergeSettingsPatch, normalizeStoredSettings } from "./settings.mjs";

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rawSettings(response) {
  if (isPlainObject(response) && Object.hasOwn(response, "settings")) {
    return isPlainObject(response.settings) ? response.settings : {};
  }
  return isPlainObject(response) ? response : {};
}

/** Formats the discovered files into the same project-context section the host used before. */
export function formatInstructionsPrompt(overview) {
  const files = Array.isArray(overview?.discovery?.files) ? overview.discovery.files : [];
  if (files.length === 0) return "";
  let prompt = "# Project Context\n";
  for (const file of files) {
    if (!file || typeof file.path !== "string" || typeof file.content !== "string") continue;
    prompt += `\n## ${file.path}\n${file.content}\n`;
  }
  const discovery = overview.discovery;
  if (discovery.truncated) {
    prompt += `\n[Note: Custom instruction discovery reached the ${discovery.maxBytes} byte limit (${discovery.totalBytes} bytes loaded); remaining instructions were truncated or omitted.]\n`;
  }
  return prompt;
}

function requireTarget(value) {
  if (value !== "pragent" && value !== "codex") {
    throw new PluginError("Invalid global instruction target", -32602);
  }
  return value;
}

function requireKind(value) {
  if (value !== "base" && value !== "override") {
    throw new PluginError("Invalid global instruction kind", -32602);
  }
  return value;
}

export function createRuntime(host, loggers = {}) {
  const warn = loggers.warn ?? (() => {});
  let settingsCache = null;
  let settingsPromise = null;

  async function getSettings() {
    if (settingsCache) return settingsCache;
    if (!settingsPromise) {
      settingsPromise = (async () => {
        try {
          settingsCache = normalizeStoredSettings(rawSettings(await host.settings.get()));
          return settingsCache;
        } catch (error) {
          warn("read settings failed:", error instanceof Error ? error.message : error);
          return normalizeStoredSettings({});
        } finally {
          settingsPromise = null;
        }
      })();
    }
    return settingsPromise;
  }

  async function saveSettings(patch) {
    const current = await getSettings();
    const next = mergeSettingsPatch(current, patch);
    const res = await host.settings.set(next);
    settingsCache = normalizeStoredSettings(rawSettings(res));
    return settingsCache;
  }

  async function overviewForCwd(cwd, settings) {
    const resolvedSettings = settings ?? (await getSettings());
    return host.instructions.overview({
      ...(typeof cwd === "string" && cwd.trim() ? { cwd: cwd.trim() } : {}),
      ...discoveryOptions(resolvedSettings)
    });
  }

  async function requestContext(ctx) {
    const sessionId = typeof ctx?.sessionId === "string" ? ctx.sessionId : "";
    if (!sessionId) return {};
    try {
      const info = await host.session.info(sessionId);
      const cwd = typeof info?.cwd === "string" ? info.cwd : "";
      if (!cwd) return {};
      const overview = await overviewForCwd(cwd);
      const systemPrompt = formatInstructionsPrompt(overview);
      return systemPrompt ? { systemPrompt } : {};
    } catch (error) {
      warn("requestContext failed:", error instanceof Error ? error.message : error);
      return {};
    }
  }

  async function handleUiCall(ctx) {
    const method = typeof ctx?.method === "string" ? ctx.method : "";
    const params = isPlainObject(ctx?.params) ? ctx.params : {};
    if (method === "getState") {
      const settings = await getSettings();
      const overview = await overviewForCwd(typeof params.cwd === "string" ? params.cwd : "", settings);
      return { settings, overview };
    }
    if (method === "getOverview") {
      const overview = await overviewForCwd(typeof params.cwd === "string" ? params.cwd : "");
      return { overview };
    }
    if (method === "saveSettings") {
      return { settings: await saveSettings(params.settings ?? {}) };
    }
    if (method === "saveGlobalFile") {
      const target = requireTarget(params.target);
      const kind = requireKind(params.kind);
      if (typeof params.content !== "string") {
        throw new PluginError("Instruction content must be a string", -32602);
      }
      const saved = await host.instructions.saveGlobalFile(target, kind, params.content);
      return { path: typeof saved?.path === "string" ? saved.path : "" };
    }
    if (method === "deleteGlobalFile") {
      const target = requireTarget(params.target);
      const kind = requireKind(params.kind);
      await host.instructions.deleteGlobalFile(target, kind);
      return { ok: true };
    }
    throw new PluginError(`Unknown UI method: ${method}`, -32601);
  }

  return {
    getSettings,
    saveSettings,
    overviewForCwd,
    requestContext,
    handleUiCall
  };
}
