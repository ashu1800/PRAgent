"use strict";

const root = document.getElementById("root");
const MAX_MAX_BYTES = 1048576;
const BYTE_PRESETS = [16384, 32768, 65536, 131072, 0];

const S = {
  init: null,
  loaded: false,
  loading: false,
  loadStarted: false,
  busy: false,
  error: null,
  notice: null,
  settings: null,
  overview: null,
  cwd: "",
  target: "pragent",
  kind: "base",
  draft: "",
  dirty: false,
  pendingSwitch: null,
  pendingDelete: false,
  expanded: null,
  showMerged: false,
  advancedOpen: false
};

function uiLang() {
  const loc = (S.init && S.init.locale) || navigator.language || "en";
  return String(loc).toLowerCase().startsWith("zh") ? "zh" : "en";
}

function t(key, vars) {
  return translate(uiLang(), key, vars);
}

function templates() {
  return TEMPLATES[uiLang()] || TEMPLATES.zh;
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

function byteLength(text) {
  try {
    return new TextEncoder().encode(String(text ?? "")).length;
  } catch {
    return String(text ?? "").length;
  }
}

function formatBytes(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n < 1024) return `${n} B`;
  const kb = n / 1024;
  return `${kb >= 100 ? kb.toFixed(0) : kb.toFixed(1)} KB`;
}

function fileFor(target, kind) {
  return kind === "override" ? "AGENTS.override.md" : "AGENTS.md";
}

function scopeLabel(scope) {
  if (scope === "codexGlobal") return t("ci.scopeCodex");
  if (scope === "global") return t("ci.scopeGlobal");
  return t("ci.scopeProject");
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

/* ---------- data helpers ---------- */

function currentSlot() {
  const slots = Array.isArray(S.overview?.globalSlots) ? S.overview.globalSlots : [];
  return slots.find((slot) => slot.target === S.target && slot.kind === S.kind) || null;
}

function syncDraft(force) {
  const slot = currentSlot();
  if (force || !S.dirty) {
    S.draft = typeof slot?.content === "string" ? slot.content : "";
    S.dirty = false;
  }
}

function discoveryFiles() {
  return Array.isArray(S.overview?.discovery?.files) ? S.overview.discovery.files : [];
}

function mergedPrompt() {
  const files = discoveryFiles();
  if (!files.length) return "";
  const discovery = S.overview.discovery;
  let text = "# Project Context\n";
  for (const file of files) {
    text += `\n## ${file.path}\n${file.content}\n`;
  }
  if (discovery.truncated) {
    text += `\n[Note: Custom instruction discovery reached the ${discovery.maxBytes} byte limit (${discovery.totalBytes} bytes loaded); remaining instructions were truncated or omitted.]\n`;
  }
  return text;
}

function setNotice(text) {
  S.notice = text;
  S.error = null;
}

async function loadState() {
  if (S.loading) return;
  S.loading = true;
  S.error = null;
  render();
  try {
    const res = await callPlugin("getState", { cwd: S.cwd });
    if (res && typeof res === "object") {
      if (res.settings) S.settings = res.settings;
      if (res.overview) S.overview = res.overview;
    }
    if (!S.settings || !S.overview) throw new Error("missing state response");
    syncDraft(false);
    S.loaded = true;
  } catch (error) {
    S.error = `${t("ci.loadFailed")}: ${errorMessage(error)}`;
  } finally {
    S.loading = false;
    render();
  }
}

async function refreshOverview() {
  if (!S.settings) return;
  try {
    const res = await callPlugin("getOverview", { cwd: S.cwd });
    if (res && res.overview) {
      S.overview = res.overview;
      syncDraft(false);
    }
    S.error = null;
  } catch (error) {
    S.error = `${t("ci.loadFailed")}: ${errorMessage(error)}`;
  }
  render();
}

let writeQueue = Promise.resolve();

function updateSettings(patch) {
  const run = writeQueue.then(async () => {
    S.busy = true;
    S.error = null;
    S.notice = null;
    render();
    try {
      const res = await callPlugin("saveSettings", { settings: patch });
      if (res && res.settings) S.settings = res.settings;
      const ov = await callPlugin("getOverview", { cwd: S.cwd });
      if (ov && ov.overview) {
        S.overview = ov.overview;
        syncDraft(false);
      }
      S.notice = t("ci.adjusted");
    } catch (error) {
      S.error = `${t("ci.settingsSaveFailed")}: ${errorMessage(error)}`;
      S.notice = null;
    }
    S.busy = false;
    render();
  });
  writeQueue = run.catch(() => {});
  return run;
}

async function saveFile() {
  if (S.busy || !S.settings || !S.overview) return;
  S.busy = true;
  S.error = null;
  S.notice = null;
  S.pendingDelete = false;
  render();
  try {
    await callPlugin("saveGlobalFile", {
      target: S.target,
      kind: S.kind,
      content: S.draft
    });
    const ov = await callPlugin("getOverview", { cwd: S.cwd });
    if (ov && ov.overview) S.overview = ov.overview;
    S.dirty = false;
    const slot = currentSlot();
    if (slot && typeof slot.content === "string") S.draft = slot.content;
    S.notice = t("ci.savedNotice", { file: fileFor(S.target, S.kind) });
  } catch (error) {
    S.error = `${t("ci.saveFailed")}: ${errorMessage(error)}`;
  }
  S.busy = false;
  render();
}

async function deleteFile() {
  if (S.busy || !S.settings || !S.overview) return;
  S.busy = true;
  S.error = null;
  S.notice = null;
  S.pendingDelete = false;
  render();
  try {
    await callPlugin("deleteGlobalFile", { target: S.target, kind: S.kind });
    const ov = await callPlugin("getOverview", { cwd: S.cwd });
    if (ov && ov.overview) S.overview = ov.overview;
    S.draft = "";
    S.dirty = false;
    S.notice = t("ci.deletedNotice", { file: fileFor(S.target, S.kind) });
  } catch (error) {
    S.error = `${t("ci.deleteFailed")}: ${errorMessage(error)}`;
  }
  S.busy = false;
  render();
}

function applySwitch(next) {
  if (!next) return;
  S.target = next.target;
  S.kind = next.kind;
  S.pendingSwitch = null;
  S.pendingDelete = false;
  syncDraft(true);
  render();
}

function requestSwitch(target, kind) {
  if (target === S.target && kind === S.kind) return;
  if (S.dirty) {
    S.pendingSwitch = { target, kind };
    S.pendingDelete = false;
    render();
    return;
  }
  applySwitch({ target, kind });
}

function insertTemplate(id) {
  const tpl = templates().find((item) => item.id === id);
  if (!tpl) return;
  S.draft = S.draft.trim() ? `${S.draft.trimEnd()}\n\n${tpl.body}` : tpl.body;
  S.dirty = S.draft !== (currentSlot()?.content ?? "");
  setNotice(t("ci.templateInserted"));
  render();
}

function updateDirtyDom() {
  const slot = currentSlot();
  const status = root.querySelector('[data-role="status"]');
  if (status) {
    status.textContent = S.dirty
      ? t("ci.unsaved")
      : slot?.exists
        ? t("ci.saved")
        : t("ci.notCreated");
    status.classList.toggle("dirty", S.dirty);
  }
  const bytes = root.querySelector('[data-role="draft-bytes"]');
  if (bytes) bytes.textContent = formatBytes(byteLength(S.draft));
}

/* ---------- render ---------- */

function icon(name, size) {
  const px = size || 12;
  const paths = {
    refresh:
      '<path d="M21 12a9 9 0 0 0-2.6-6.4L21 8"/><path d="M21 3v5h-5"/><path d="M3 12a9 9 0 0 0 2.6 6.4L3 16"/><path d="M3 21v-5h5"/>',
    save: '<path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2Z"/><path d="M17 21v-8H7v8"/><path d="M7 3v5h8"/>',
    trash:
      '<path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/>',
    sparkles:
      '<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3Z"/><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8L19 15Z"/>',
    chevron: '<path d="m6 9 6 6 6-6"/>',
    file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><path d="M14 2v6h6"/>'
  };
  return `<svg class="ic" width="${px}" height="${px}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name] || ""}</svg>`;
}

function renderBanners() {
  const parts = [];
  if (S.error) {
    parts.push(`<p class="banner" role="alert">${escapeHtml(S.error)}</p>`);
  }
  if (S.notice && !S.error) {
    parts.push(`<p class="notice" role="status">${escapeHtml(S.notice)}</p>`);
  }
  return parts.join("");
}

function renderGuide() {
  return `<section class="ci-card guide">
  <div class="row-between">
    <div>
      <h2>${escapeHtml(t("ci.guideTitle"))}</h2>
      <p class="hint">${escapeHtml(t("ci.guidePrecedence"))}</p>
    </div>
    <button type="button" class="btn ghost small" data-action="refresh" aria-label="${escapeHtml(
      t("ci.refresh")
    )}"${S.loading ? " disabled" : ""}>${icon("refresh", 13)}<span>${escapeHtml(
      t("ci.refresh")
    )}</span></button>
  </div>
  <ol class="steps">
    <li>${escapeHtml(t("ci.guideStep1"))}</li>
    <li>${escapeHtml(t("ci.guideStep2"))}</li>
    <li>${escapeHtml(t("ci.guideStep3"))}</li>
  </ol>
</section>`;
}

function renderTemplates(disabled) {
  const buttons = templates()
    .map(
      (tpl) => `<button type="button" class="template-card" data-action="template" data-template="${escapeHtml(
        tpl.id
      )}"${disabled ? " disabled" : ""}>
        <span class="template-title">${escapeHtml(t(tpl.titleKey))}</span>
        <span class="template-desc">${escapeHtml(t(tpl.descKey))}</span>
      </button>`
    )
    .join("");
  return `<div class="templates"><span class="templates-label">${escapeHtml(
    t("ci.templatesLabel")
  )}</span><div class="template-grid">${buttons}</div></div>`;
}

function renderEditor() {
  const slot = currentSlot();
  const disabled = S.busy || S.loading;
  const targets = [
    { value: "pragent", label: t("ci.targetPragent") },
    { value: "codex", label: t("ci.targetCodex") }
  ];
  const kinds = [
    { value: "base", label: t("ci.kindBase") },
    { value: "override", label: t("ci.kindOverride") }
  ];
  const targetButtons = targets
    .map((item) => {
      const active = S.target === item.value;
      return `<button type="button" class="segment" aria-pressed="${active ? "true" : "false"}" data-action="switch-target" data-value="${item.value}"${
        active ? ' data-active="true"' : ""
      }${disabled ? " disabled" : ""}>${escapeHtml(item.label)}</button>`;
    })
    .join("");
  const kindButtons = kinds
    .map((item) => {
      const active = S.kind === item.value;
      const itemSlot = (S.overview?.globalSlots || []).find(
        (entry) => entry.target === S.target && entry.kind === item.value
      );
      const dot = itemSlot?.isActive
        ? `<span class="dot active" title="${escapeHtml(t("ci.active"))}"></span>`
        : itemSlot?.exists
          ? `<span class="dot exists"></span>`
          : "";
      return `<button type="button" class="segment" aria-pressed="${active ? "true" : "false"}" data-action="switch-kind" data-value="${item.value}"${
        active ? ' data-active="true"' : ""
      }${disabled ? " disabled" : ""}>${escapeHtml(item.label)}${dot}</button>`;
    })
    .join("");
  const statusText = S.dirty
    ? t("ci.unsaved")
    : slot?.exists
      ? t("ci.saved")
      : t("ci.notCreated");
  const switchConfirm = S.pendingSwitch
    ? `<div class="confirm-bar" role="alert">
        <span>${escapeHtml(t("ci.switchPrompt"))}</span>
        <div class="row-gap">
          <button type="button" class="btn ghost small" data-action="cancel-switch">${escapeHtml(
            t("ci.keepEditing")
          )}</button>
          <button type="button" class="btn danger small" data-action="confirm-switch">${escapeHtml(
            t("ci.discardSwitch")
          )}</button>
        </div>
      </div>`
    : "";
  const deleteControls = slot?.exists
    ? S.pendingDelete
      ? `<button type="button" class="btn danger small" data-action="delete"${
          disabled ? " disabled" : ""
        }>${escapeHtml(t("ci.confirmDelete"))}</button>
        <button type="button" class="btn ghost small" data-action="cancel-delete"${
          disabled ? " disabled" : ""
        }>${escapeHtml(t("ci.cancel"))}</button>`
      : `<button type="button" class="btn ghost danger-text small" data-action="delete"${
          disabled ? " disabled" : ""
        }>${icon("trash", 12)}<span>${escapeHtml(t("ci.delete"))}</span></button>`
    : "";
  return `<section class="ci-card">
    <div class="heading-block">
      <h2>${escapeHtml(t("ci.editorTitle"))}</h2>
      <p class="hint">${escapeHtml(t("ci.editorDesc"))}</p>
    </div>
    <div class="segmented" role="group" aria-label="${escapeHtml(t("ci.editorTitle"))}">${targetButtons}</div>
    <div class="segmented" role="group" aria-label="${escapeHtml(t("ci.editorDesc"))}">${kindButtons}</div>
    ${
      slot
        ? `<div class="path-line" title="${escapeHtml(slot.path)}">${escapeHtml(slot.path)} · ${formatBytes(
            slot.bytes
          )}</div>`
        : ""
    }
    ${
      S.target === "codex" && S.overview && !S.overview.codexGlobalEnabled
        ? `<div class="warn-bar">${escapeHtml(t("ci.codexDisabledHint"))}</div>`
        : ""
    }
    ${renderTemplates(disabled)}
    <textarea class="input draft" rows="10" spellcheck="false" data-field="draft" aria-label="${escapeHtml(
      t("ci.editorTitle")
    )}" placeholder="${escapeHtml(t("ci.placeholder"))}"${disabled ? " disabled" : ""}>${escapeHtml(
      S.draft
    )}</textarea>
    <div class="editor-footer">
      <div class="editor-meta">
        <span class="editor-status${S.dirty ? " dirty" : ""}" data-role="status">${escapeHtml(
          statusText
        )}</span>
        <span class="muted-text" data-role="draft-bytes">${escapeHtml(formatBytes(byteLength(S.draft)))}</span>
      </div>
      <div class="row-gap">
        ${deleteControls}
        <button type="button" class="btn primary small" data-action="save"${disabled ? " disabled" : ""}>${icon(
          "save",
          12
        )}<span>${escapeHtml(S.busy ? t("ci.saving") : t("ci.save"))}</span></button>
      </div>
    </div>
    ${switchConfirm}
  </section>`;
}

function renderChain() {
  const discovery = S.overview?.discovery;
  const files = discoveryFiles();
  const maxBytes = discovery?.maxBytes ?? S.settings?.maxBytes ?? 0;
  const totalBytes = discovery?.totalBytes ?? 0;
  const usagePct = maxBytes > 0 ? Math.min(100, Math.round((totalBytes / maxBytes) * 100)) : 0;
  const workspaceText = S.cwd
    ? `${t("ci.workspaceTitle")} · ${S.cwd}`
    : t("ci.workspaceNone");
  const summary = maxBytes === 0
    ? t("ci.disabledLimit")
    : t("ci.workspaceSummary", {
        count: files.length,
        bytes: formatBytes(totalBytes)
      });
  const truncatedWarning = discovery?.truncated
    ? `<div class="warn-bar">${escapeHtml(
        t("ci.chainTruncated", {
          maxBytes: formatBytes(maxBytes),
          skipped: Array.isArray(discovery.skippedFiles) ? discovery.skippedFiles.length : 0
        })
      )}</div>`
    : "";
  const rows = files
    .map((file, index) => {
      const expanded = S.expanded === file.path;
      const badges = [
        `<span class="badge">${escapeHtml(scopeLabel(file.scope))}</span>`,
        file.isOverride ? `<span class="badge accent">${escapeHtml(t("ci.badgeOverride"))}</span>` : "",
        file.isFallback ? `<span class="badge warn">${escapeHtml(t("ci.badgeFallback"))}</span>` : "",
        file.truncated ? `<span class="badge warn">${escapeHtml(t("ci.badgeTruncated"))}</span>` : ""
      ]
        .filter(Boolean)
        .join("");
      return `<div class="chain-item">
        <button type="button" class="chain-row" aria-expanded="${
          expanded ? "true" : "false"
        }" data-action="toggle-chain" data-path="${escapeHtml(file.path)}">
          <span class="chain-index">#${index + 1}</span>
          <span class="chain-main">
            <span class="chain-badges">${badges}</span>
            <span class="chain-path" title="${escapeHtml(file.path)}">${escapeHtml(file.path)}</span>
          </span>
          <span class="chain-meta">${formatBytes(file.bytes)} ${icon(
            "chevron",
            12
          )}</span>
        </button>
        ${
          expanded
            ? `<pre class="chain-preview">${escapeHtml(file.content)}</pre>`
            : ""
        }
      </div>`;
    })
    .join("");
  const empty = files.length === 0
    ? `<div class="empty">
        <p class="empty-title">${escapeHtml(t(maxBytes === 0 ? "ci.disabledLimit" : "ci.chainEmpty"))}</p>
        ${maxBytes === 0 ? "" : `<p class="muted-text">${escapeHtml(t("ci.emptyStartHint"))}</p>`}
      </div>`
    : `<div class="chain-list">${rows}</div>`;
  const merged = S.showMerged && files.length > 0
    ? `<pre class="merged-preview">${escapeHtml(mergedPrompt())}</pre>`
    : "";
  return `<section class="ci-card">
    <div class="row-between">
      <div class="heading-block">
        <h2>${escapeHtml(t("ci.chainTitle"))}</h2>
        <p class="hint">${escapeHtml(workspaceText)}</p>
      </div>
      <div class="budget">
        <span class="${discovery?.truncated ? "danger-text" : ""}">${escapeHtml(formatBytes(totalBytes))}</span>
        <span class="muted-text"> / ${escapeHtml(formatBytes(maxBytes))}</span>
      </div>
    </div>
    <div class="progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${usagePct}">
      <div class="progress-fill${discovery?.truncated ? " warn" : usagePct >= 80 ? " caution" : ""}" style="width:${usagePct}%"></div>
    </div>
    ${truncatedWarning}
    ${empty}
    ${
      files.length > 0
        ? `<div class="row-between merged-toggle-row">
            <span class="muted-text">${escapeHtml(summary)}</span>
            <button type="button" class="btn ghost small" data-action="toggle-merged">${escapeHtml(
              t(S.showMerged ? "ci.mergedHide" : "ci.mergedShow")
            )}</button>
          </div>${merged}`
        : ""
    }
  </section>`;
}

function renderAdvanced() {
  const settings = S.settings;
  const disabled = S.busy || S.loading;
  const summary = `${formatBytes(settings.maxBytes)} · ${
    settings.fallbackFilenames.length ? settings.fallbackFilenames.join(", ") : "—"
  } · ${settings.codexGlobalEnabled ? "Codex ON" : "Codex OFF"}`;
  const presets = BYTE_PRESETS.map((bytes) => {
    const active = settings.maxBytes === bytes;
    const label = bytes === 0 ? t("ci.maxBytesPause") : `${bytes / 1024} KB`;
    return `<button type="button" class="chip${active ? " active" : ""}" aria-pressed="${
      active ? "true" : "false"
    }" data-action="preset" data-bytes="${bytes}"${disabled ? " disabled" : ""}>${escapeHtml(label)}</button>`;
  }).join("");
  const body = !S.advancedOpen
    ? ""
    : `<div class="advanced-body">
        <div class="setting-row">
          <div class="setting-text">
            <div class="setting-label">${escapeHtml(t("ci.codexToggle"))}</div>
            <div class="setting-hint">${escapeHtml(t("ci.codexHint"))}</div>
          </div>
          <button type="button" class="switch" role="switch" aria-checked="${
            settings.codexGlobalEnabled ? "true" : "false"
          }" aria-label="${escapeHtml(t("ci.codexToggle"))}" data-action="toggle-codex"${
            disabled ? " disabled" : ""
          }></button>
        </div>
        <div class="setting-row column">
          <div class="setting-text">
            <div class="setting-label">${escapeHtml(t("ci.maxBytesTitle"))}</div>
            <div class="setting-hint">${escapeHtml(t("ci.maxBytesHint"))}</div>
          </div>
          <div class="row-gap wrap">
            ${presets}
            <input class="input num-input" type="number" min="0" max="${MAX_MAX_BYTES}" step="1024" aria-label="${escapeHtml(
              t("ci.maxBytesTitle")
            )}" data-field="maxBytes" value="${escapeHtml(settings.maxBytes)}"${
            disabled ? " disabled" : ""
          }/>
          <span class="unit-text">B</span>
          </div>
        </div>
        <div class="setting-row column">
          <div class="setting-text">
            <div class="setting-label">${escapeHtml(t("ci.fallbackTitle"))}</div>
            <div class="setting-hint">${escapeHtml(t("ci.fallbackHint"))}</div>
          </div>
          <input class="input full" type="text" aria-label="${escapeHtml(
            t("ci.fallbackTitle")
          )}" data-field="fallback" value="${escapeHtml(
            settings.fallbackFilenames.join(", ")
          )}" placeholder="CLAUDE.md"${disabled ? " disabled" : ""}/>
        </div>
        <div class="advanced-footer">
          <button type="button" class="btn ghost small" data-action="reset-defaults"${
            disabled ? " disabled" : ""
          }>${escapeHtml(t("ci.resetDefaults"))}</button>
        </div>
      </div>`;
  return `<section class="ci-card advanced">
    <button type="button" class="advanced-head" aria-expanded="${
      S.advancedOpen ? "true" : "false"
    }" data-action="toggle-advanced">
      <span class="advanced-title">${escapeHtml(t("ci.advancedTitle"))}
        <span class="muted-text">· ${escapeHtml(summary)}</span>
      </span>
      <span class="advanced-side">${escapeHtml(t("ci.advancedHint"))} <span class="chevron${
        S.advancedOpen ? " open" : ""
      }">${icon("chevron", 14)}</span></span>
    </button>
    ${body}
  </section>`;
}

function render() {
  if (!S.settings || !S.overview) {
    root.innerHTML = `<div class="ci">
      ${renderBanners()}
      <section class="ci-card loading-card">
        <p class="muted-text">${escapeHtml(
          S.error ? t("ci.loadFailed") : t("ci.loading")
        )}</p>
        ${
          S.error
            ? `<button type="button" class="btn ghost small" data-action="refresh">${icon(
                "refresh",
                13
              )}<span>${escapeHtml(t("ci.refresh"))}</span></button>`
            : ""
        }
      </section>
    </div>`;
    scheduleResize();
    return;
  }
  root.innerHTML = `<div class="ci">
    ${renderBanners()}
    ${renderGuide()}
    ${renderEditor()}
    ${renderChain()}
    ${renderAdvanced()}
    <p class="footer-tip">${escapeHtml(t("ci.footerTip"))}</p>
  </div>`;
  scheduleResize();
}

/* ---------- events ---------- */

function onClick(event) {
  const target = event.target && event.target.closest ? event.target.closest("[data-action]") : null;
  if (!target || target.hasAttribute("disabled")) return;
  const action = target.getAttribute("data-action");
  if (action === "refresh") {
    if (S.settings && S.overview) void refreshOverview();
    else void loadState();
    return;
  }
  if (action === "switch-target") {
    requestSwitch(target.getAttribute("data-value"), S.kind);
    return;
  }
  if (action === "switch-kind") {
    requestSwitch(S.target, target.getAttribute("data-value"));
    return;
  }
  if (action === "confirm-switch") {
    const next = S.pendingSwitch;
    applySwitch(next);
    return;
  }
  if (action === "cancel-switch") {
    S.pendingSwitch = null;
    render();
    return;
  }
  if (action === "save") {
    void saveFile();
    return;
  }
  if (action === "delete") {
    if (!S.pendingDelete) {
      S.pendingDelete = true;
      render();
    } else {
      void deleteFile();
    }
    return;
  }
  if (action === "cancel-delete") {
    S.pendingDelete = false;
    render();
    return;
  }
  if (action === "template") {
    insertTemplate(target.getAttribute("data-template"));
    return;
  }
  if (action === "toggle-merged") {
    S.showMerged = !S.showMerged;
    render();
    return;
  }
  if (action === "toggle-advanced") {
    S.advancedOpen = !S.advancedOpen;
    render();
    return;
  }
  if (action === "toggle-codex" && S.settings) {
    void updateSettings({ codexGlobalEnabled: !S.settings.codexGlobalEnabled });
    return;
  }
  if (action === "preset" && S.settings) {
    const bytes = Number(target.getAttribute("data-bytes"));
    if (Number.isFinite(bytes) && bytes !== S.settings.maxBytes) {
      void updateSettings({ maxBytes: bytes });
    }
    return;
  }
  if (action === "reset-defaults" && S.settings) {
    void updateSettings({
      maxBytes: null,
      fallbackFilenames: null,
      codexGlobalEnabled: null
    });
    return;
  }
  if (action === "toggle-chain") {
    const path = target.getAttribute("data-path");
    S.expanded = S.expanded === path ? null : path;
    render();
  }
}

function onInput(event) {
  const target = event.target;
  if (!target || target.getAttribute("data-field") !== "draft") return;
  S.draft = target.value;
  S.dirty = S.draft !== (currentSlot()?.content ?? "");
  updateDirtyDom();
}

function onChange(event) {
  const target = event.target;
  if (!target || !S.settings || S.busy) return;
  const field = target.getAttribute("data-field");
  if (field === "maxBytes") {
    const parsed = Number.parseInt(String(target.value).trim(), 10);
    if (!Number.isFinite(parsed)) {
      render();
      return;
    }
    const value = Math.min(MAX_MAX_BYTES, Math.max(0, parsed));
    if (value === S.settings.maxBytes) {
      render();
      return;
    }
    void updateSettings({ maxBytes: value });
    return;
  }
  if (field === "fallback") {
    const list = String(target.value)
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    const previous = S.settings.fallbackFilenames.join(",");
    if (list.join(",") === previous) {
      render();
      return;
    }
    void updateSettings({ fallbackFilenames: list });
  }
}

function applyInit(init) {
  const previousLocale = uiLang();
  S.init = { ...(S.init || {}), ...(init || {}) };
  const lang = uiLang();
  document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";
  applyTheme(S.init.resolvedTheme || S.init.theme);
  const nextCwd = typeof S.init.cwd === "string" ? S.init.cwd : "";
  if (!S.loadStarted) {
    S.loadStarted = true;
    S.cwd = nextCwd;
    void loadState();
    return;
  }
  if (nextCwd !== S.cwd) {
    S.cwd = nextCwd;
    void refreshOverview();
    return;
  }
  if (lang !== previousLocale) render();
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
    applyInit(data);
  }
}

applyTheme(
  window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches
    ? "dark"
    : "light"
);
root.addEventListener("click", onClick);
root.addEventListener("input", onInput);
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
