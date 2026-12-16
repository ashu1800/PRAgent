"use strict";

const root = document.getElementById("root");
const DEFAULT_EVERY_STEPS = 15;

const S = {
  init: null,
  settings: null,
  loading: false,
  loaded: false,
  loadStarted: false,
  error: null
};

function uiLang() {
  const loc = (S.init && S.init.locale) || navigator.language || "en";
  return String(loc).toLowerCase().startsWith("zh") ? "zh" : "en";
}

function t(key, vars) {
  return translate(uiLang(), key, vars);
}

function applyTheme(theme) {
  const dark =
    theme === "dark"
      ? true
      : theme === "light"
        ? false
        : Boolean(window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  document.documentElement.style.colorScheme = dark ? "dark" : "light";
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function errorMessage(err) {
  if (err instanceof Error) return err.message;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

/* ---------- host bridge ---------- */

let rpcSeq = 1;
const pendingRpc = new Map();

function rpc(method, params) {
  return new Promise((resolve, reject) => {
    const id = rpcSeq++;
    const timer = setTimeout(() => {
      if (pendingRpc.has(id)) {
        pendingRpc.delete(id);
        reject(new Error(`RPC timeout: ${method}`));
      }
    }, 60000);
    pendingRpc.set(id, {
      resolve: (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      reject: (error) => {
        clearTimeout(timer);
        reject(error);
      }
    });
    try {
      window.parent.postMessage(
        { type: "pragent:rpc", id, method, params: params || {} },
        "*"
      );
    } catch (err) {
      clearTimeout(timer);
      pendingRpc.delete(id);
      reject(err);
    }
  });
}

function callPlugin(method, params) {
  return rpc("plugin.call", { method, params: params || {} });
}

function sendReady() {
  window.parent.postMessage({ type: "pragent:ready" }, "*");
}

let resizeTimer = null;
let lastHeight = -1;

function scheduleResize() {
  if (resizeTimer) return;
  resizeTimer = setTimeout(() => {
    resizeTimer = null;
    const height = Math.max(1, Math.ceil(root.getBoundingClientRect().height));
    if (height === lastHeight) return;
    lastHeight = height;
    try {
      window.parent.postMessage({ type: "pragent:resize", height }, "*");
    } catch {
      // Host channel unavailable (standalone preview).
    }
  }, 60);
}

/* ---------- render ---------- */

function icon(name, size) {
  const px = size || 12;
  const paths = {
    "rotate-ccw": '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/>'
  };
  return `<svg class="ic" width="${px}" height="${px}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name] || ""}</svg>`;
}

function switchRow(key, labelKey, hintKey, checked, disabled) {
  return `<div class="setting-row"><div class="setting-text"><div class="setting-label">${escapeHtml(
    t(labelKey)
  )}</div><div class="setting-hint">${escapeHtml(
    t(hintKey)
  )}</div></div><button type="button" class="switch" role="switch" aria-checked="${
    checked ? "true" : "false"
  }" aria-label="${escapeHtml(t(labelKey))}" data-action="toggle" data-key="${key}"${
    disabled ? " disabled" : ""
  }></button></div>`;
}

function resetButton(field, labelKey) {
  return `<button type="button" class="btn ghost small" data-action="reset" data-key="${field}" aria-label="${escapeHtml(
    `${t("pr.reset")} ${t(labelKey)}`
  )}">${icon("rotate-ccw", 12)}<span>${escapeHtml(t("pr.reset"))}</span></button>`;
}

function textareaField(field, labelKey, hintKey, rows, value, disabled) {
  return `<div class="setting-field"><div class="prompt-head"><div><div class="setting-label">${escapeHtml(
    t(labelKey)
  )}</div><div class="setting-hint">${escapeHtml(
    t(hintKey)
  )}</div></div>${resetButton(field, labelKey)}</div><textarea class="input prompt-textarea" rows="${rows}" aria-label="${escapeHtml(
    t(labelKey)
  )}" data-field="${field}"${disabled ? " disabled" : ""}>${escapeHtml(
    value
  )}</textarea></div>`;
}

function render() {
  if (!S.settings) {
    root.innerHTML = `<div class="settings">${
      S.error
        ? `<p class="banner" role="alert">${escapeHtml(S.error)}</p>`
        : `<p class="muted-text">${escapeHtml(t(S.loading ? "pr.loading" : "pr.loadFailed"))}</p>`
    }</div>`;
    scheduleResize();
    return;
  }
  const settings = S.settings;
  root.innerHTML = `<div class="settings">${
    S.error
      ? `<p class="banner" role="alert">${escapeHtml(S.error)}</p>`
      : ""
  }<section class="settings-section"><div class="setting-row"><div class="setting-text"><div class="setting-label">${escapeHtml(
    t("pr.everySteps")
  )}</div><div class="setting-hint">${escapeHtml(
    t("pr.everyStepsHint")
  )}</div></div><div class="row-gap"><input class="input num-input" type="number" min="1" max="50" aria-label="${escapeHtml(
    t("pr.everySteps")
  )}" data-field="everySteps" value="${escapeHtml(
    settings.everySteps
  )}"/><span class="unit-text">${escapeHtml(t("pr.stepsUnit"))}</span></div></div>${switchRow(
    "nudge",
    "pr.nudge",
    "pr.nudgeHint",
    settings.nudge !== false,
    false
  )}${switchRow(
    "failOnSilent",
    "pr.gate",
    "pr.gateHint",
    settings.failOnSilent === true,
    false
  )}</section><p class="prompt-note">${escapeHtml(
    t("pr.promptNote")
  )}</p><section class="settings-section fields">${textareaField(
    "text",
    "pr.text",
    "pr.textHint",
    7,
    settings.text,
    false
  )}${textareaField(
    "reminder",
    "pr.reminder",
    "pr.reminderHint",
    4,
    settings.reminder,
    settings.nudge === false
  )}${textareaField(
    "gateMessage",
    "pr.gateMessage",
    "pr.gateMessageHint",
    4,
    settings.gateMessage,
    settings.failOnSilent !== true
  )}</section></div>`;
  scheduleResize();
}

/* ---------- data ---------- */

let writeQueue = Promise.resolve();

function patchSettings(patch, options) {
  const rerender = !options || options.rerender !== false;
  const run = writeQueue.then(async () => {
    try {
      const res = await callPlugin("saveSettings", { settings: patch });
      if (res && res.settings && typeof res.settings === "object") {
        S.settings = res.settings;
      }
      S.error = null;
      if (rerender) render();
      return true;
    } catch (error) {
      S.error = `${t("pr.saveFailed")}: ${errorMessage(error)}`;
      render();
      return false;
    }
  });
  writeQueue = run.catch(() => {});
  return run;
}

async function loadSettings() {
  S.loading = true;
  S.error = null;
  render();
  try {
    const res = await callPlugin("getSettings", {});
    if (!res || !res.settings || typeof res.settings !== "object") {
      throw new Error("missing settings response");
    }
    S.settings = res.settings;
    S.loaded = true;
  } catch (error) {
    S.error = `${t("pr.loadFailed")}: ${errorMessage(error)}`;
  } finally {
    S.loading = false;
    render();
  }
}

function handleInit(init) {
  S.init = { ...(S.init || {}), ...(init || {}) };
  document.documentElement.lang = uiLang() === "zh" ? "zh-CN" : "en";
  applyTheme(S.init.resolvedTheme || S.init.theme);
  if (!S.loadStarted) {
    S.loadStarted = true;
    void loadSettings();
  } else {
    render();
  }
}

/* ---------- events ---------- */

function onClick(event) {
  const target = event.target && event.target.closest ? event.target.closest("[data-action]") : null;
  if (!target || target.hasAttribute("disabled") || !S.settings) return;
  const action = target.getAttribute("data-action");
  const key = target.getAttribute("data-key");
  if (action === "toggle" && (key === "nudge" || key === "failOnSilent")) {
    const next = target.getAttribute("aria-checked") !== "true";
    void patchSettings({ [key]: next }, { rerender: true });
    return;
  }
  if (
    action === "reset" &&
    (key === "text" || key === "reminder" || key === "gateMessage")
  ) {
    void patchSettings({ [key]: null }, { rerender: true });
  }
}

function onChange(event) {
  const target = event.target;
  if (!target || !S.settings) return;
  const field = target.getAttribute("data-field");
  if (field === "everySteps") {
    const parsed = Number.parseInt(String(target.value).trim(), 10);
    const value = Number.isFinite(parsed)
      ? Math.min(50, Math.max(1, parsed))
      : DEFAULT_EVERY_STEPS;
    target.value = String(value);
    if (value !== S.settings.everySteps) {
      void patchSettings({ everySteps: value }, { rerender: false });
    }
    return;
  }
  if (field === "text" || field === "reminder" || field === "gateMessage") {
    const trimmed = String(target.value).trim();
    target.value = trimmed;
    if (typeof S.settings[field] !== "string" || trimmed !== S.settings[field].trim()) {
      void patchSettings({ [field]: trimmed }, { rerender: false });
    }
  }
}

function onMessage(event) {
  if (event.source !== window.parent) return;
  const data = event.data;
  if (!data || typeof data !== "object") return;
  if (data.type === "pragent:rpc-result") {
    const pending = pendingRpc.get(data.id);
    if (pending) {
      pendingRpc.delete(data.id);
      pending.resolve(data.result);
    }
    return;
  }
  if (data.type === "pragent:rpc-error") {
    const pending = pendingRpc.get(data.id);
    if (pending) {
      pendingRpc.delete(data.id);
      pending.reject(new Error(String(data.error || "RPC failed")));
    }
    return;
  }
  if (data.type === "pragent:init") {
    handleInit(data);
  }
}

applyTheme(
  window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches
    ? "dark"
    : "light"
);
root.addEventListener("click", onClick);
root.addEventListener("change", onChange);
window.addEventListener("message", onMessage);
window.addEventListener("resize", scheduleResize);
if (typeof ResizeObserver !== "undefined") {
  const observer = new ResizeObserver(() => scheduleResize());
  observer.observe(root);
  observer.observe(document.body);
}
window.addEventListener("error", (event) => {
  try {
    window.parent.postMessage(
      { type: "pragent:error", message: String(event.message || "UI error") },
      "*"
    );
  } catch {
    // Ignore host channel failures.
  }
});

render();
scheduleResize();
sendReady();
