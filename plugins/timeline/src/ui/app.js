"use strict";

const root = document.getElementById("root");
const query = new URLSearchParams(window.location.search);

const ICONS = {
  "chevron-right": '<path d="m9 18 6-6-6-6"/>',
  "chevron-down": '<path d="m6 9 6 6 6-6"/>',
  "chevron-left": '<path d="m15 18-6-6 6-6"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  x: '<path d="M18 6 6 18M6 6l12 12"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  trash:
    '<path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="m19 6-1 14H6L5 6"/><path d="M10 11v5M14 11v5"/>',
  download: '<path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 21h14"/>',
  upload: '<path d="M12 15V3"/><path d="m7 8 5-5 5 5"/><path d="M5 21h14"/>',
  more:
    '<circle cx="5" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.4" fill="currentColor" stroke="none"/>',
  "arrow-left": '<path d="M19 12H5"/><path d="m11 18-6-6 6-6"/>',
  "arrow-up-right": '<path d="M7 17 17 7"/><path d="M8 7h9v9"/>',
  message: '<path d="M21 15a2 2 0 0 1-2 2H8l-5 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/><path d="M12 8v6M9 11h6"/>',
  pause:
    '<rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/>',
  play: '<path d="m7 4 13 8-13 8z"/>',
  refresh: '<path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/>',
  "git-branch":
    '<line x1="6" y1="3" x2="6" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/>',
  "rotate-ccw": '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/>'
};

function icon(name, size) {
  const px = size || 14;
  return `<svg class="ic" width="${px}" height="${px}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ""}</svg>`;
}

function emptyView() {
  return { trees: [], annotations: [], activeTreeId: null, reports: [], error: null };
}

function emptyDraft() {
  return { open: false, text: "", id: null, busy: false, messageKey: null };
}

function clearDockTimers() {
  if (S.dock.fadeTimer) {
    clearTimeout(S.dock.fadeTimer);
    S.dock.fadeTimer = null;
  }
  if (S.dock.hideTimer) {
    clearTimeout(S.dock.hideTimer);
    S.dock.hideTimer = null;
  }
}

const initialPanel =
  query.get("panel") === "dock" || query.get("panel") === "settings"
    ? query.get("panel")
    : "timeline";

const S = {
  init: null,
  panel: initialPanel,
  initialized: false,
  view: emptyView(),
  settings: normalizeSettings({}),
  settingsRaw: {},
  loading: false,
  loaded: false,
  error: null,
  refreshSeq: 0,
  busy: {
    control: false,
    priority: false,
    annotate: false,
    import: false,
    remove: false,
    settings: false
  },
  ui: {
    tab: "tasks",
    treeId: null,
    detail: null,
    collapsed: {},
    historyOpen: false,
    historyFilter: "all",
    menuOpen: false,
    priorityMenuOpen: false,
    taskHistoryOpen: false,
    reportChildrenOpen: {},
    reportDetailChildrenOpen: false,
    draft: emptyDraft(),
    transfer: null,
    notice: null,
    taskError: null,
    treeError: null,
    now: Date.now()
  },
  dock: {
    sawIncompleteTreeId: null,
    hiddenTreeId: null,
    fading: false,
    removing: false,
    removeFailedTree: null,
    toggling: false,
    fadeTimer: null,
    hideTimer: null
  },
  form: null,
  formDirty: false,
  settingsLoading: false,
  settingsLoaded: false,
  settingsError: null,
  settingsNotice: null
};

document.body.dataset.panel = S.panel;

function toolTabId() {
  return (S.init && S.init.toolTabId) || "plugin:pragent.timeline:timeline";
}

function uiLang() {
  const loc = (S.init && S.init.locale) || navigator.language || "en";
  return String(loc).toLowerCase().startsWith("zh") ? "zh" : "en";
}

function localeTag() {
  return (S.init && S.init.locale) || (uiLang() === "zh" ? "zh-CN" : "en-US");
}

function t(key, vars) {
  return translate(uiLang(), key, vars);
}

function decimals() {
  const n = S.settings.progressDecimals;
  return n === 0 || n === 1 || n === 2 || n === 3 ? n : 2;
}

function applyTheme(theme) {
  const dark =
    theme === "dark"
      ? true
      : theme === "light"
        ? false
        : Boolean(window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
}

function errorMessage(err) {
  if (!err) return "";
  if (typeof err === "string") return err;
  if (typeof err.message === "string") return err.message;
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

function callPlugin(method, params, sessionId) {
  const body = { method, params: params || {} };
  const sid = sessionId !== undefined ? sessionId : (S.init && S.init.sessionId) || "";
  if (sid) body.sessionId = sid;
  return rpc("plugin.call", body);
}

function sessionCall(method, params) {
  const sid = (S.init && S.init.sessionId) || "";
  return callPlugin(method, { ...(params || {}), sessionId: sid }, sid);
}

function toast(text, level) {
  if (!text) return;
  rpc("shell.toast", { text: String(text), level: level || "info" }).catch(() => {});
}

function sendReady() {
  window.parent.postMessage({ type: "pragent:ready" }, "*");
}

/* ---------- data normalization ---------- */

function normalizeView(view) {
  const v = view && typeof view === "object" ? view : {};
  return {
    trees: Array.isArray(v.trees) ? v.trees : [],
    annotations: Array.isArray(v.annotations) ? v.annotations : [],
    activeTreeId: typeof v.activeTreeId === "string" ? v.activeTreeId : null,
    reports: Array.isArray(v.reports) ? v.reports : [],
    error: typeof v.error === "string" && v.error ? v.error : null
  };
}

function applyView(view) {
  if (!view || typeof view !== "object") return;
  S.view = normalizeView(view);
  if (S.panel === "dock") syncDockCompletion();
}

function maybeApplyView(obj) {
  if (!obj || typeof obj !== "object") return false;
  if (obj.view && typeof obj.view === "object") {
    applyView(obj.view);
    return true;
  }
  if (Array.isArray(obj.trees)) {
    applyView(obj);
    return true;
  }
  return false;
}

function applySettings(settings) {
  if (!settings || typeof settings !== "object") return;
  S.settingsRaw = { ...S.settingsRaw, ...settings };
  S.settings = normalizeSettings(S.settingsRaw);
}

function getSelectedTreeInfo() {
  const trees = S.view.trees;
  const explicit = S.ui.treeId;
  let tree =
    explicit !== null
      ? trees.find((item) => item.id === explicit)
      : trees.find((item) => item.id === S.view.activeTreeId);
  if (!tree && explicit === null && trees.length > 0) tree = trees[0];
  const missing = explicit !== null && !tree;
  const index = tree ? trees.findIndex((item) => item.id === tree.id) : -1;
  return { tree, index, missing, trees };
}

function getActiveDockTree() {
  const id = S.view.activeTreeId;
  if (!id) return null;
  return S.view.trees.find((item) => item.id === id) || null;
}

function parentIdsOf(tree) {
  const ids = new Set();
  for (const task of tree.tasks || []) {
    if (task.status === "retired") continue;
    if (task.parent !== null) ids.add(task.parent);
  }
  return ids;
}

function formatDateTime(ms) {
  try {
    return new Date(ms).toLocaleString(localeTag());
  } catch {
    return new Date(ms).toISOString();
  }
}

function formatShortTime(ms) {
  try {
    return new Date(ms).toLocaleTimeString(localeTag(), { hour: "2-digit", minute: "2-digit" });
  } catch {
    return new Date(ms).toISOString();
  }
}

function formatRange(start, end) {
  try {
    const a = new Date(start);
    const b = new Date(end);
    const opts = { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" };
    if (a.toDateString() === b.toDateString()) {
      return `${a.toLocaleString(localeTag(), opts)} – ${b.toLocaleTimeString(localeTag(), { hour: "2-digit", minute: "2-digit" })}`;
    }
    return `${a.toLocaleString(localeTag(), opts)} – ${b.toLocaleString(localeTag(), opts)}`;
  } catch {
    return `${new Date(start).toLocaleString()} – ${new Date(end).toLocaleString()}`;
  }
}

function durationText(ms) {
  return ms < 1000 ? t("tl.underSecond") : formatTimelineDuration(ms);
}

/* ---------- rendering helpers ---------- */

function loadingCard() {
  return `<div class="card empty"><span class="loading-row"><span class="spinner"></span><span>${escapeHtml(t("ui.loading"))}</span></span></div>`;
}

function errorCard(message) {
  return `<div class="card empty"><p class="err-text" role="alert">${escapeHtml(message)}</p><button type="button" class="btn" data-action="refresh">${icon("refresh", 13)}<span>${escapeHtml(t("ui.retry"))}</span></button></div>`;
}

function progressHtml(value, status, parts, dec, compact, label) {
  const clamped = Math.max(0, Math.min(1, Number(value) || 0));
  let title = `${formatProgress(clamped, dec)}%`;
  let inner = "";
  if (parts) {
    const lines = PROGRESS_STATES.map((state) => {
      const part = parts[state];
      if (!part) return "";
      const percent =
        state === "done" ? formatProgress(part.fraction, dec) : (part.fraction * 100).toFixed(dec);
      return t(PART_LABEL_KEYS[state], { count: part.leaves, percent });
    }).filter(Boolean);
    if (lines.length) title = `${title} · ${lines.join(" · ")}`;
    for (const state of PROGRESS_STATES) {
      const frac = (parts[state] && parts[state].fraction) || 0;
      if (frac <= 0) continue;
      const pulse = state === "active" && status === "active" ? " pulse" : "";
      inner += `<span class="seg ${state}${pulse}" style="width:${(frac * 100).toFixed(3)}%"></span>`;
    }
  } else if (clamped > 0) {
    inner = `<span class="seg single ${escapeHtml(status)}" style="width:${(clamped * 100).toFixed(3)}%"></span>`;
  }
  return `<div class="progress${compact ? " compact" : ""}" role="progressbar" aria-label="${escapeHtml(label || t("tl.progress"))}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Number(formatProgress(clamped, dec))}" aria-valuetext="${escapeHtml(title)}" title="${escapeHtml(title)}">${inner}</div>`;
}

function leafIndicatorHtml(status) {
  if (status === "done") return `<span class="leaf-check">${icon("check", 13)}</span>`;
  return `<span class="leaf-dot ${escapeHtml(status)}"></span>`;
}

function summarySectionHtml(titleKey, lines, cls, compact, leadFirst) {
  if (!Array.isArray(lines) || lines.length === 0) return "";
  const items = lines
    .map((line, i) => `<li${leadFirst && i === 0 ? ' class="lead"' : ""}>${escapeHtml(line)}</li>`)
    .join("");
  return `<section class="summary-group ${cls || ""}${compact ? " compact" : ""}"><h4 class="summary-title">${escapeHtml(t(titleKey))}</h4><ul class="summary-list">${items}</ul></section>`;
}

function resolveAnnotationBadge(ann) {
  if (ann && ann.control) {
    const key =
      (ann.control.outcome && ann.control.outcome.status) ||
      (ann.control.delivery === "unknown" ? "unknown" : "waiting");
    const map = {
      applied: { labelKey: "tl.controlApplied", cls: "ok" },
      completed: { labelKey: "tl.taskCompleted", cls: "ok" },
      unavailable: { labelKey: "tl.controlUnavailable", cls: "warn" },
      answered: { labelKey: "tl.controlAnswered", cls: "warn" },
      superseded: { labelKey: "tl.controlSuperseded", cls: "muted" },
      waiting: { labelKey: "tl.controlWaiting", cls: "accent" },
      unknown: { labelKey: "tl.controlDeliveryUnknown", cls: "warn" }
    };
    return map[key] || map.waiting;
  }
  return ann && ann.reply
    ? { labelKey: "tl.annotationResolved", cls: "ok" }
    : { labelKey: "tl.annotationOpen", cls: "accent" };
}

function isAnnotationOpen(ann) {
  if (!ann) return false;
  if (ann.control) return ann.control.outcome == null;
  return !ann.reply;
}

function targetLabel(target) {
  if (!target || typeof target !== "object") return t("tl.detailUnavailable");
  if (target.kind === "report") {
    const rep = S.view.reports.find((r) => r.id === target.report);
    if (!rep) return t("tl.detailUnavailable");
    const period = savedPeriod(rep) ?? rep.end - rep.start;
    return `${t("tl.levelSummary", {
      level: rep.level + 1,
      period: formatTimelinePeriod(period)
    })}: ${formatDateTime(rep.start)} – ${formatDateTime(rep.end)}`;
  }
  const tr = S.view.trees.find((item) => item.id === target.tree);
  if (target.kind === "tree") {
    return `${t("tl.tasks")}: ${(tr && tr.title) || t("tl.detailUnavailable")}`;
  }
  const tk = tr && tr.tasks ? tr.tasks.find((item) => item.id === target.task) : null;
  const taskLabel = (tk && tk.title) || t("tl.detailUnavailable");
  return tr && tr.title ? `${tr.title} · ${taskLabel}` : taskLabel;
}

function targetAttrs(target) {
  if (!target || typeof target !== "object") return "";
  if (target.kind === "report") {
    return `data-kind="report" data-report="${escapeHtml(target.report)}"`;
  }
  if (target.kind === "tree") {
    return `data-kind="tree" data-tree="${escapeHtml(target.tree)}"`;
  }
  if (target.kind === "task") {
    return `data-kind="task" data-tree="${escapeHtml(target.tree)}" data-task="${escapeHtml(target.task)}"`;
  }
  return "";
}

function renderAnnotationItem(ann, opts) {
  const options = opts || {};
  const badge = resolveAnnotationBadge(ann);
  const targetText = options.targetText;
  const targetHtml = targetText
    ? options.targetAttrs
      ? `<button type="button" class="ann-target" data-action="open-target" ${options.targetAttrs}>${escapeHtml(targetText)}</button>`
      : `<div class="ann-target">${escapeHtml(targetText)}</div>`
    : "";
  const reply =
    ann.reply && typeof ann.reply === "object"
      ? `<div class="ann-reply"><div class="ann-reply-head"><span class="ann-who">${escapeHtml(t("tl.annotationAgent"))}</span><time class="ann-time">${escapeHtml(formatDateTime(ann.reply.createdAt))}</time></div><div class="ann-reply-text md-wrap">${mdToHtml(ann.reply.text)}</div></div>`
      : "";
  return `<li class="ann-item" data-ann="${escapeHtml(ann.id)}">${targetHtml}<div class="ann-head"><span class="ann-who">${escapeHtml(t(ann.control ? "tl.controlRequest" : "tl.annotationUser"))}</span><time class="ann-time" datetime="${escapeHtml(new Date(ann.createdAt).toISOString())}">${escapeHtml(formatDateTime(ann.createdAt))}</time><span class="ann-badge ${badge.cls}">${escapeHtml(t(badge.labelKey))}</span></div><div class="ann-text md-wrap">${mdToHtml(ann.text)}</div>${reply}</li>`;
}

function renderAnnotationsSection(annotations) {
  const list = Array.isArray(annotations) ? annotations : [];
  let html = `<section class="ann-section"><h4 class="ann-title">${escapeHtml(t("tl.annotations"))}<span class="n">${list.length}</span></h4>`;
  if (list.length === 0) {
    html += `<p class="ann-empty">${escapeHtml(t("tl.emptyAnnotations"))}</p>`;
  } else {
    html += `<ol class="ann-list">${list.map((ann) => renderAnnotationItem(ann)).join("")}</ol>`;
  }
  html += `</section>`;
  return html;
}

function renderAnnotationEditor() {
  let html = "";
  const draft = S.ui.draft;
  if (draft.open) {
    html += `<form class="ann-editor" id="annotation-form"><div class="ann-editor-title">${escapeHtml(t("tl.addAnnotation"))}</div><textarea class="input" id="annotation-text" data-input="annotation-text" rows="3" maxlength="4000" placeholder="${escapeHtml(t("tl.annotationPlaceholder"))}" aria-label="${escapeHtml(t("tl.addAnnotation"))}" ${draft.busy ? "disabled" : ""}>${escapeHtml(draft.text)}</textarea><div class="ann-editor-foot"><span class="mono-muted" id="annotation-count">${draft.text.length} / 4,000</span><div class="row-gap"><button type="button" class="btn ghost small" data-action="cancel-annotation" ${draft.busy ? "disabled" : ""}>${escapeHtml(t("tl.cancelAnnotation"))}</button><button type="submit" class="btn primary small" ${draft.busy || !draft.text.trim() ? "disabled" : ""}>${escapeHtml(t("tl.saveAnnotation"))}</button></div></div></form>`;
  }
  if (draft.messageKey) {
    const isError = draft.messageKey === "tl.annotationSaveFailed";
    const isWarn = draft.messageKey === "tl.annotationNotifyFailed";
    const cls = isError ? "err-text" : isWarn ? "warn-text" : "muted-text";
    html += `<p class="${cls}" role="${isError ? "alert" : "status"}">${escapeHtml(t(draft.messageKey))}</p>`;
  }
  return html;
}

/* ---------- control / priority state ---------- */

function getControlInfo(tree, task) {
  const target = task
    ? { kind: "task", tree: tree.id, task: task.id }
    : { kind: "tree", tree: tree.id };
  const measures = measureAll(tree.tasks || [], false);
  const status = task
    ? measures.get(task.id)?.status ?? task.status
    : measures.get(null)?.status ?? "pending";
  const available =
    status !== "done" &&
    status !== "retired" &&
    (tree.tasks || []).some((item) => item.status !== "retired");
  const now = S.ui.now;
  const receipt =
    pendingControl(S.view.annotations, target, S.view.trees, now) ??
    latestControl(S.view.annotations, target);
  const control = receipt && receipt.control;
  const unconfirmed = !!control && control.outcome == null;
  const waiting =
    !!receipt && unconfirmed && now - receipt.createdAt < CONTROL_WAIT_MS;
  const retry = unconfirmed || (control && control.outcome && control.outcome.status === "answered");
  const action = retry ? control.action : status === "active" ? "pause" : "resume";
  const text =
    status === "done"
      ? t("tl.taskCompleted")
      : waiting
        ? t(action === "pause" ? "tl.pausePending" : "tl.resumePending")
        : retry
          ? t(action === "pause" ? "tl.retryPause" : "tl.retryResume")
          : t(action === "pause" ? "tl.pauseTask" : "tl.resumeTask");
  const title = S.busy.control
    ? t("tl.sendingTaskRequest")
    : waiting
      ? t(control && control.delivery === "unknown" ? "tl.controlDeliveryUnknown" : "tl.controlWaitingHint")
      : retry
        ? t("tl.controlUnconfirmedHint")
        : t("tl.taskControlsHint");
  return { action, text, title, waiting, available, status };
}

function renderControlButton(tree, task) {
  const info = getControlInfo(tree, task);
  if (!info.available) return "";
  const disabled = S.busy.control || info.waiting;
  const iconName = info.status === "done" ? "check" : info.action === "pause" ? "pause" : "play";
  return `<button type="button" class="btn" data-action="control" data-tree="${escapeHtml(tree.id)}"${task ? ` data-task="${escapeHtml(task.id)}"` : ""} title="${escapeHtml(info.title)}" aria-label="${escapeHtml(info.text)}" ${disabled ? "disabled" : ""}>${icon(iconName, 13)}<span>${escapeHtml(info.text)}</span></button>`;
}

function renderPriorityControl(tree, task) {
  const priorities = prioritiesOf(tree.tasks || []);
  const parentPriority = task.parent == null ? null : priorities.get(task.parent) ?? null;
  const priority = task.priority ?? parentPriority;
  const disabled = S.busy.priority || task.status === "retired";
  const menuOpen = S.ui.priorityMenuOpen;
  let html = `<div class="menu-wrap"><button type="button" class="btn" data-action="toggle-priority-menu" title="${escapeHtml(t("tl.priorityHint"))}" aria-haspopup="menu" aria-expanded="${menuOpen ? "true" : "false"}" ${disabled ? "disabled" : ""}><span class="muted-text">${escapeHtml(t("tl.priority"))}:</span><span class="prio ${priority || "none"}">${escapeHtml(priority || t("tl.noPriority"))}</span>${icon("chevron-down", 12)}</button>`;
  if (menuOpen) {
    html += `<div class="menu-backdrop" data-action="close-priority-menu"></div><div class="menu menu-priority" role="menu">`;
    for (const p of PRIORITIES) {
      const selected = task.priority === p;
      html += `<button type="button" role="menuitemradio" aria-checked="${selected ? "true" : "false"}" class="${selected ? "active" : ""}" data-action="set-priority" data-priority="${p}"><span class="prio ${p}">${p}</span><span>${escapeHtml(t(`tl.priority${p}`))}</span></button>`;
    }
    const clearLabel =
      parentPriority === null
        ? t("tl.noPriority")
        : `${t("tl.inheritedPriority")}: ${parentPriority}`;
    const clearSelected = task.priority === null || task.priority === undefined;
    html += `<div class="menu-sep"></div><button type="button" role="menuitemradio" aria-checked="${clearSelected ? "true" : "false"}" class="${clearSelected ? "active" : ""}" data-action="set-priority" data-priority="none"><span class="prio none">${escapeHtml(clearLabel)}</span></button></div>`;
  }
  html += `</div>`;
  return html;
}

/* ---------- dock ---------- */

function syncDockCompletion() {
  if (S.panel !== "dock") return;
  const tree = getActiveDockTree();
  if (!tree) {
    clearDockTimers();
    S.dock.fading = false;
    S.dock.hiddenTreeId = null;
    return;
  }
  const overall = measureAll(tree.tasks || [], S.settings.segmentedProgress !== false).get(null);
  const progress = overall ? overall.progress : 0;
  const hasTasks = (tree.tasks || []).some((task) => task.status !== "retired");
  const completed = hasTasks && ((overall && overall.status === "done") || progress >= 1);
  if (!completed) {
    clearDockTimers();
    S.dock.sawIncompleteTreeId = tree.id;
    S.dock.fading = false;
    if (S.dock.hiddenTreeId === tree.id) S.dock.hiddenTreeId = null;
    return;
  }
  if (S.dock.sawIncompleteTreeId !== tree.id) {
    clearDockTimers();
    S.dock.fading = false;
    S.dock.hiddenTreeId = tree.id;
    return;
  }
  if (S.dock.hiddenTreeId === tree.id) return;
  if (!S.dock.fadeTimer) {
    S.dock.fadeTimer = setTimeout(() => {
      S.dock.fadeTimer = null;
      const current = S.panel === "dock" ? getActiveDockTree() : null;
      if (!current || current.id !== tree.id) return;
      S.dock.fading = true;
      render();
    }, 900);
    S.dock.hideTimer = setTimeout(() => {
      S.dock.hideTimer = null;
      const current = S.panel === "dock" ? getActiveDockTree() : null;
      if (!current || current.id !== tree.id) return;
      S.dock.fading = false;
      S.dock.hiddenTreeId = tree.id;
      render();
    }, 1250);
  }
}

function computeDockHtml() {
  if (!S.init) return `<div class="dock-hidden"></div>`;
  if (!S.init.sessionId) return `<div class="dock-hidden"></div>`;
  if (S.settings.enabled === false) return `<div class="dock-hidden"></div>`;
  const tree = getActiveDockTree();
  if (!tree) return `<div class="dock-hidden"></div>`;
  if (S.dock.hiddenTreeId === tree.id) return `<div class="dock-hidden"></div>`;
  const segmented = S.settings.segmentedProgress !== false;
  const overall = measureAll(tree.tasks || [], segmented).get(null);
  const progress = overall ? overall.progress : 0;
  const status = overall ? overall.status : "pending";
  const dec = decimals();
  const showing = S.init.activeMainView === toolTabId();
  const activeCount = (tree.tasks || []).filter((task) => task.status !== "retired").length;
  const isBlankDraft = !S.init.isRunning && activeCount === 0;
  const removeFailed = S.dock.removeFailedTree === tree.id;
  const removeLabel = t(removeFailed ? "tl.draftRemoveFailed" : "tl.removeDraftTree");
  const mainTitle = t(showing ? "tl.closeTaskTree" : "tl.openTaskTree");
  return `<div class="dock-root"><div class="dock-bar${S.dock.fading ? " fading" : ""}" data-status="${escapeHtml(status)}"><button type="button" class="dock-main${showing ? " showing" : ""}" data-action="dock-toggle" title="${escapeHtml(mainTitle)}" aria-label="${escapeHtml(mainTitle)}"><span class="dock-branch">${icon("git-branch", 14)}</span><span class="dock-title" title="${escapeHtml(tree.title)}">${escapeHtml(tree.title)}</span><span class="dock-progress">${progressHtml(progress, status, segmented ? overall && overall.parts : null, dec, true, t("tl.progress"))}</span><span class="dock-pct">${formatProgress(progress, dec)}%</span><span class="dock-icon">${icon("arrow-up-right", 14)}</span></button>${isBlankDraft ? `<button type="button" class="dock-remove${removeFailed ? " failed" : ""}" data-action="dock-remove" title="${escapeHtml(removeLabel)}" aria-label="${escapeHtml(removeLabel)}" ${S.dock.removing ? "disabled" : ""}>${icon("x", 14)}</button>` : ""}</div></div>`;
}

/* ---------- timeline panel ---------- */

function renderTreeMenu(tree, running) {
  const hasParents = (tree.tasks || []).some((task) => task.status !== "retired" && task.parent !== null);
  return `<div class="menu-backdrop" data-action="close-menu"></div><div class="menu" role="menu">${
    hasParents
      ? `<button type="button" role="menuitem" data-action="expand-all">${icon("chevron-down", 13)}<span>${escapeHtml(t("tl.expandAll"))}</span></button><button type="button" role="menuitem" data-action="collapse-all">${icon("chevron-right", 13)}<span>${escapeHtml(t("tl.collapseAll"))}</span></button><div class="menu-sep"></div>`
      : ""
  }<button type="button" role="menuitem" data-action="open-import" title="${running ? escapeHtml(t("tl.treeIdleRequired")) : ""}" ${running ? "disabled" : ""}>${icon("plus", 13)}<span>${escapeHtml(t("tl.importTree"))}</span></button><button type="button" role="menuitem" data-action="export-tree">${icon("download", 13)}<span>${escapeHtml(t("tl.exportTree"))}</span></button><button type="button" role="menuitem" class="danger" data-action="open-remove" title="${running ? escapeHtml(t("tl.treeIdleRequired")) : ""}" ${running ? "disabled" : ""}>${icon("trash", 13)}<span>${escapeHtml(t("tl.deleteTree"))}</span></button></div>`;
}

function renderTaskRows(tree, parentId, measures, priorities, parentSet, byParent, collapsedSet, segmented, dec) {
  const items = byParent.get(parentId);
  if (!items || items.length === 0) return "";
  let html = "";
  for (const item of items) {
    const m = measures.get(item.id);
    const status = m ? m.status : item.status;
    const progress = m ? m.progress : 0;
    const isGroup = parentSet.has(item.id);
    const expanded = !collapsedSet.has(item.id);
    const prio = priorities.get(item.id) ?? null;
    const toggle = isGroup
      ? `<button type="button" class="task-toggle" data-action="toggle-task-expand" data-tree="${escapeHtml(tree.id)}" data-task="${escapeHtml(item.id)}" aria-label="${escapeHtml(item.title)}" aria-expanded="${expanded ? "true" : "false"}">${icon(expanded ? "chevron-down" : "chevron-right", 14)}</button>`
      : `<span class="task-dot-wrap">${leafIndicatorHtml(status)}</span>`;
    const children =
      isGroup && expanded
        ? `<ul class="nested" role="group">${renderTaskRows(tree, item.id, measures, priorities, parentSet, byParent, collapsedSet, segmented, dec)}</ul>`
        : "";
    const note = item.note
      ? `<span class="task-note" title="${escapeHtml(item.note)}">${escapeHtml(item.note)}</span>`
      : "";
    html += `<li role="treeitem"${isGroup ? ` aria-expanded="${expanded ? "true" : "false"}"` : ""}><div class="task-row">${toggle}<button type="button" class="task-main" data-action="open-task" data-tree="${escapeHtml(tree.id)}" data-task="${escapeHtml(item.id)}" aria-label="${escapeHtml(item.title)}"><span class="task-main-head"><span class="task-title">${escapeHtml(item.title)}</span><span class="task-pct">${formatProgress(progress, dec)}%</span></span><span class="task-bar">${progressHtml(progress, status, segmented ? m && m.parts : null, dec, true, `${item.title} ${t("tl.progress")}`)}</span><span class="task-tags"><span class="badge ${escapeHtml(status)}">${escapeHtml(t(`tl.status.${status}`))}</span>${prio ? `<span class="prio ${prio}">${prio}</span>` : ""}${note}</span></button></div>${children}</li>`;
  }
  return html;
}

function renderTasksColumn() {
  const info = getSelectedTreeInfo();
  const running = !!(S.init && S.init.isRunning);
  let html = `<section class="stack tasks-col" aria-label="${escapeHtml(t("tl.tasks"))}">`;
  const tree = info.tree;
  if (S.view.trees.length > 0 && !info.missing && tree) {
    const prev = info.index > 0 ? S.view.trees[info.index - 1] : null;
    const next =
      info.index >= 0 && info.index < S.view.trees.length - 1 ? S.view.trees[info.index + 1] : null;
    const single = S.view.trees.length === 1;
    html += `<div class="tree-bar"><div class="tree-nav">${
      !single
        ? `<button type="button" class="btn-icon" data-action="tree-prev" aria-label="${escapeHtml(t("tl.previousTree"))}" title="${escapeHtml(t("tl.previousTree"))}" ${!prev ? "disabled" : ""}>${icon("chevron-left", 14)}</button>`
        : ""
    }<select class="input tree-select" id="tree-select" data-change="tree-select" aria-label="${escapeHtml(t("tl.taskTreeChoice"))}">${S.view.trees
      .map(
        (item) =>
          `<option value="${escapeHtml(item.id)}"${item.id === tree.id ? " selected" : ""}>${escapeHtml(item.title)}</option>`
      )
      .join("")}</select>${
      !single
        ? `<span class="tree-index">${info.index + 1}/${S.view.trees.length}</span><button type="button" class="btn-icon" data-action="tree-next" aria-label="${escapeHtml(t("tl.nextTree"))}" title="${escapeHtml(t("tl.nextTree"))}" ${!next ? "disabled" : ""}>${icon("chevron-right", 14)}</button>`
        : ""
    }</div><div class="menu-wrap"><button type="button" class="btn-icon" data-action="toggle-tree-menu" aria-label="${escapeHtml(t("tl.treeActions"))}" title="${escapeHtml(t("tl.treeActions"))}" aria-haspopup="menu" aria-expanded="${S.ui.menuOpen ? "true" : "false"}">${icon("more", 16)}</button>${S.ui.menuOpen ? renderTreeMenu(tree, running) : ""}</div></div>`;
  } else {
    html += `<div class="small-title">${escapeHtml(t("tl.tasks"))}</div>`;
  }
  if (S.ui.treeError) {
    html += `<p class="err-text" role="alert">${escapeHtml(S.ui.treeError)}</p>`;
  }
  if (info.missing && info.tree === undefined) {
    html += `<div class="card empty"><p class="empty-title">${escapeHtml(t("tl.treeUnavailable"))}</p>${
      S.view.activeTreeId
        ? `<button type="button" class="btn" data-action="select-active-tree">${escapeHtml(t("tl.openActiveTree"))}</button>`
        : ""
    }</div>`;
  } else if (!tree) {
    html += `<div class="card empty"><p class="empty-title">${escapeHtml(t("tl.emptyTasks"))}</p><p class="empty-hint">${escapeHtml(t("tl.planHint"))}</p><button type="button" class="btn" data-action="open-import" title="${running ? escapeHtml(t("tl.treeIdleRequired")) : ""}" ${running ? "disabled" : ""}>${icon("plus", 13)}<span>${escapeHtml(t("tl.importTree"))}</span></button></div>`;
  } else {
    const segmented = S.settings.segmentedProgress !== false;
    const dec = decimals();
    const measures = measureAll(tree.tasks || [], segmented);
    const priorities = prioritiesOf(tree.tasks || []);
    const overall = measures.get(null);
    const status = overall ? overall.status : "pending";
    const progress = overall ? overall.progress : 0;
    const parentSet = new Set();
    const byParent = new Map();
    for (const task of tree.tasks || []) {
      if (task.status === "retired") continue;
      if (task.parent !== null) parentSet.add(task.parent);
      const siblings = byParent.get(task.parent);
      if (siblings) siblings.push(task);
      else byParent.set(task.parent, [task]);
    }
    const leaves = (tree.tasks || []).filter(
      (item) => item.status !== "retired" && !parentSet.has(item.id)
    );
    const doneCount = leaves.filter((item) => item.status === "done").length;
    const working = status === "active" && running;
    const updatedTimes = (tree.tasks || []).map((item) => item.updatedAt || 0);
    const observedAt = !working
      ? Math.max(tree.createdAt || 0, ...updatedTimes)
      : S.ui.now;
    const elapsed = Math.max(0, observedAt - (tree.createdAt || 0));
    const remaining = progress > 0 ? (elapsed * (1 - progress)) / progress : null;
    const remainingText =
      remaining === null
        ? t("tl.unknown")
        : `≈${formatMinutesCompact(Math.max(1, Math.round(remaining / MINUTE_MS)))}`;
    const estimateHint = `${t("tl.estimateCalculated")}: ${remainingText}\n\n${t("tl.estimateHint")}`;
    const ctrl = getControlInfo(tree, null);
    html += `<div class="card tree-summary"><div class="tree-summary-head"><span class="tree-summary-title">${escapeHtml(t("tl.progress"))}</span><span class="badge ${escapeHtml(status)}">${escapeHtml(t(`tl.status.${status}`))}</span></div><div class="tree-control-row">${
      ctrl.available ? renderControlButton(tree, null) : ""
    }<div class="grow">${progressHtml(
      progress,
      status,
      segmented ? overall && overall.parts : null,
      dec,
      false,
      t("tl.progress")
    )}</div><span class="pct-strong">${formatProgress(progress, dec)}%</span></div><div class="meta-line"><span>${doneCount}/${leaves.length} ${escapeHtml(
      t("tl.leafTasks")
    )}</span><span class="meta-inline"><span>${escapeHtml(
      t("tl.elapsed")
    )}: ${formatMinutesCompact(
      Math.floor(elapsed / MINUTE_MS)
    )}</span>${
      working
        ? `<span>·</span><span title="${escapeHtml(
            estimateHint
          )}">${escapeHtml(t("tl.remaining"))}: ${escapeHtml(remainingText)}</span>`
        : ""
    }</span></div></div>`;
    if (S.ui.treeError) {
      html += `<p class="err-text" role="alert">${escapeHtml(S.ui.treeError)}</p>`;
    }
    const collapsedIds = S.ui.collapsed[tree.id] || [];
    const collapsedSet = new Set(collapsedIds);
    html += `<ul class="tree-list" role="tree">${renderTaskRows(
      tree,
      null,
      measures,
      priorities,
      parentSet,
      byParent,
      collapsedSet,
      segmented,
      dec
    )}</ul>`;
  }
  html += `</section>`;
  return html;
}

function renderRevision(rev, task, dec) {
  const prevChanged =
    rev.previousProgress !== null &&
    rev.previousProgress !== undefined &&
    formatProgress(rev.previousProgress, dec) !== formatProgress(rev.progress, dec);
  const prevText = prevChanged ? `${formatProgress(rev.previousProgress, dec)}% → ` : "";
  return `<li class="history-item"><div class="history-top"><time class="ann-time" datetime="${escapeHtml(new Date(rev.at).toISOString())}">${escapeHtml(formatDateTime(rev.at))}</time><span class="badge ${escapeHtml(rev.status)}">${escapeHtml(t(`tl.status.${rev.status}`))}</span></div>${
    rev.title && rev.title !== task.title
      ? `<div class="history-title">${escapeHtml(rev.title)}</div>`
      : ""
  }<div class="history-meta"><span>${prevText}${formatProgress(
    rev.progress,
    dec
  )}%</span><span>${escapeHtml(t("tl.durationWeight"))}: ${formatWeight(rev.weight)}</span></div>${
    rev.note ? `<div class="md-wrap">${mdToHtml(rev.note)}</div>` : ""
  }${rev.details ? `<div class="md-wrap">${mdToHtml(rev.details)}</div>` : ""}</li>`;
}

function renderTaskDetail() {
  const d = S.ui.detail;
  const tree = S.view.trees.find((item) => item.id === d.tree);
  const task = tree && tree.tasks ? tree.tasks.find((item) => item.id === d.task) : null;
  const back = `<button type="button" class="btn ghost small back-btn" data-action="back" aria-label="${escapeHtml(t("tl.back"))}">${icon("arrow-left", 13)}<span>${escapeHtml(t("tl.back"))}</span></button>`;
  if (!tree || !task) {
    return `<article class="detail-card"><div class="detail-head">${back}</div><p class="muted-text">${escapeHtml(t("tl.detailUnavailable"))}</p></article>`;
  }
  const dec = decimals();
  const measures = measureAll(tree.tasks || [], false);
  const measure = measures.get(task.id);
  const status = measure ? measure.status : task.status;
  const progress = measure ? measure.progress : 0;
  const isGroup = (tree.tasks || []).some(
    (item) => item.parent === task.id && item.status !== "retired"
  );
  const annotations = S.view.annotations.filter(
    (ann) =>
      ann.target &&
      ann.target.kind === "task" &&
      ann.target.tree === tree.id &&
      ann.target.task === task.id
  );
  const ctrl = getControlInfo(tree, task);
  const history = Array.isArray(task.history) ? [...task.history].reverse() : [];
  const retired = task.status === "retired";
  let html = `<article class="detail-card"><div class="detail-head">${back}<h3 class="detail-title">${escapeHtml(
    task.title
  )}</h3><span class="badge ${escapeHtml(status)}">${escapeHtml(
    t(`tl.status.${status}`)
  )}</span></div><div class="detail-body"><div class="detail-tree">${escapeHtml(
    tree.title
  )}</div>`;
  if (task.description) {
    html += `<div class="md-wrap">${mdToHtml(task.description)}</div>`;
  }
  if (task.note) {
    html += `<div class="note-box md-wrap">${mdToHtml(task.note)}</div>`;
  }
  html += `<dl class="metrics"><div><dt class="metric-label">${escapeHtml(
    t("tl.progress")
  )}</dt><dd class="metric-val">${formatProgress(progress, dec)}%</dd></div><div><dt class="metric-label" title="${escapeHtml(
    t("tl.weightHint")
  )}">${escapeHtml(t("tl.durationWeight"))}</dt><dd class="metric-val">${formatWeight(
    task.timeShare
  )}</dd></div>${
    !isGroup
      ? `<div class="full"><dt class="metric-label">${escapeHtml(
          t("tl.completedUnits")
        )}</dt><dd class="metric-val">${task.done[0]} / ${task.done[1]}</dd></div>`
      : ""
  }</dl>`;
  if (task.details) {
    html += `<div class="details-box md-wrap">${mdToHtml(task.details)}</div>`;
  }
  html += renderAnnotationsSection(annotations);
  html += `<div class="collapse"><button type="button" class="collapse-head" data-action="toggle-task-history" aria-expanded="${S.ui.taskHistoryOpen ? "true" : "false"}"><span class="left">${icon(
    S.ui.taskHistoryOpen ? "chevron-down" : "chevron-right",
    13
  )}<span>${escapeHtml(t("tl.taskHistory"))}</span></span><span class="count-pill">${
    history.length
  }</span></button>${
    S.ui.taskHistoryOpen
      ? `<div class="history-list">${
          history.length
            ? `<ol class="history-ol">${history
                .map((rev) => renderRevision(rev, task, dec))
                .join("")}</ol>`
            : `<p class="ann-empty">${escapeHtml(t("tl.emptyTaskHistory"))}</p>`
        }</div>`
      : ""
  }</div>`;
  html += `</div><footer class="detail-footer">${
    S.ui.taskError ? `<p class="err-text" role="alert">${escapeHtml(S.ui.taskError)}</p>` : ""
  }${renderAnnotationEditor()}<div class="controls-row">${renderPriorityControl(
    tree,
    task
  )}${renderControlButton(tree, task)}<button type="button" class="btn${
    S.ui.draft.open ? " active-toggle" : ""
  }" data-action="toggle-annotation" aria-pressed="${S.ui.draft.open ? "true" : "false"}" ${
    retired ? "disabled" : ""
  }>${icon("message", 13)}<span>${escapeHtml(t("tl.addAnnotation"))}</span></button></div></footer></article>`;
  return html;
}

/* ---------- reports ---------- */

function reportSummaryParts(report) {
  const summary = report && report.summary && typeof report.summary === "object" ? report.summary : {};
  return {
    progress: Array.isArray(summary.progress) ? summary.progress : [],
    uncertainties: Array.isArray(summary.uncertainties) ? summary.uncertainties : [],
    userActions: Array.isArray(summary.userActions) ? summary.userActions : []
  };
}

function renderChildReportList(report) {
  const children = Array.isArray(report.children) ? report.children : [];
  return children
    .map((cid) => {
      const child = S.view.reports.find((item) => item.id === cid);
      if (!child) return "";
      const summary = reportSummaryParts(child);
      const text =
        summary.progress[0] ||
        (child.source === "no-activity" ? t("tl.noActivity") : t("tl.reports"));
      return `<button type="button" class="child-item" data-action="open-report" data-report="${escapeHtml(cid)}"><span class="dot-accent"></span><span class="child-text">${escapeHtml(text)}</span><span class="child-time">${escapeHtml(formatShortTime(child.start))}–${escapeHtml(formatShortTime(child.end))}</span></button>`;
    })
    .join("");
}

function renderReportCard(report) {
  const active =
    S.ui.detail && S.ui.detail.kind === "report" && S.ui.detail.report === report.id;
  const period = savedPeriod(report);
  const periodLabel =
    period !== undefined
      ? formatTimelinePeriod(period)
      : formatTimelinePeriod(Math.max(MINUTE_MS, report.end - report.start));
  const isNoActivity = report.source === "no-activity";
  const summary = reportSummaryParts(report);
  const children = Array.isArray(report.children) ? report.children : [];
  const childrenOpen = !!S.ui.reportChildrenOpen[report.id];
  const lead = summary.progress[0] || (isNoActivity ? t("tl.noActivity") : t("tl.reports"));
  let html = `<article class="report-card${active ? " active" : ""}"><div class="report-main" role="button" tabindex="0" data-action="open-report" data-report="${escapeHtml(
    report.id
  )}" aria-label="${escapeHtml(lead)}"><div class="report-head"><span class="report-title">${escapeHtml(
    t("tl.rollup")
  )} · ${escapeHtml(t("tl.level"))} ${report.level + 1}</span><span class="report-period">${escapeHtml(
    periodLabel
  )}</span><span class="source-chip ${isNoActivity ? "no-activity" : "model"}">${escapeHtml(
    t(isNoActivity ? "tl.noActivity" : "ui.sourceModel")
  )}</span><span class="report-arrow">${icon(
    "arrow-up-right",
    12
  )}</span></div><div class="report-time">${escapeHtml(
    formatRange(report.start, report.end)
  )} · ${escapeHtml(durationText(report.end - report.start))} · ${report.toolCount} ${escapeHtml(
    t("tl.toolCalls")
  )}</div>`;
  const progressSection = summarySectionHtml("tl.reportProgress", summary.progress, "progress", true, true);
  const uncertaintySection = summarySectionHtml("tl.uncertainties", summary.uncertainties, "warn", true, false);
  const actionSection = summarySectionHtml("tl.userActions", summary.userActions, "action", true, false);
  if (!progressSection && !uncertaintySection && !actionSection) {
    html += `<div class="report-lead">${escapeHtml(lead)}</div>`;
  } else {
    html += progressSection + uncertaintySection + actionSection;
  }
  html += `</div>`;
  if (children.length > 0) {
    html += `<div class="report-children"><button type="button" class="collapse-head" data-action="toggle-report-children" data-report="${escapeHtml(
      report.id
    )}" aria-expanded="${childrenOpen ? "true" : "false"}"><span class="left">${icon(
      childrenOpen ? "chevron-down" : "chevron-right",
      13
    )}<span>${escapeHtml(t("tl.children"))} · ${children.length}</span></span></button>${
      childrenOpen ? `<div class="child-list">${renderChildReportList(report)}</div>` : ""
    }</div>`;
  }
  html += `</article>`;
  return html;
}

function renderReportsColumn() {
  let html = `<section class="stack reports-col" aria-label="${escapeHtml(t("tl.reports"))}">`;
  if (S.settings.reportsEnabled === false) {
    html += `<p class="banner" role="status"><span class="banner-text">${escapeHtml(t("tl.reportsDisabled"))}</span></p>`;
  }
  if (S.view.error) {
    html += `<p class="banner error" role="alert"><span class="banner-text">${escapeHtml(t("tl.failed"))} ${escapeHtml(S.view.error)}</span></p>`;
  }
  const reports = [...S.view.reports].sort(
    (a, b) =>
      b.end - a.end ||
      (b.createdAt || 0) - (a.createdAt || 0) ||
      b.start - a.start
  );
  if (reports.length === 0) {
    html += `<div class="card empty"><p class="empty-title">${escapeHtml(t("tl.emptyReports"))}</p></div>`;
  } else {
    html += `<div class="reports-list">${reports.map(renderReportCard).join("")}</div>`;
  }
  html += `</section>`;
  return html;
}

function renderReportDetail() {
  const d = S.ui.detail;
  const report = S.view.reports.find((item) => item.id === d.report);
  const back = `<button type="button" class="btn ghost small back-btn" data-action="back" aria-label="${escapeHtml(t("tl.back"))}">${icon("arrow-left", 13)}<span>${escapeHtml(t("tl.back"))}</span></button>`;
  if (!report) {
    return `<article class="detail-card"><div class="detail-head">${back}</div><p class="muted-text">${escapeHtml(t("tl.selectReport"))}</p></article>`;
  }
  const period = savedPeriod(report);
  const summary = reportSummaryParts(report);
  const children = Array.isArray(report.children) ? report.children : [];
  const childrenOpen = !!S.ui.reportDetailChildrenOpen;
  const annotations = S.view.annotations.filter(
    (ann) => ann.target && ann.target.kind === "report" && ann.target.report === report.id
  );
  let html = `<article class="detail-card"><div class="detail-head">${back}<h3 class="detail-title">${escapeHtml(
    t("tl.rollup")
  )} · ${escapeHtml(t("tl.level"))} ${report.level + 1}</h3><span class="detail-duration">${escapeHtml(
    durationText(report.end - report.start)
  )}</span></div><div class="detail-body"><div class="report-meta-line">${escapeHtml(
    formatRange(report.start, report.end)
  )}</div><div class="report-meta-sub">${report.toolCount} ${escapeHtml(
    t("tl.toolCalls")
  )}${
    period !== undefined
      ? ` · ${escapeHtml(t("tl.savedPeriod"))}: ${escapeHtml(formatTimelinePeriod(period))}`
      : ""
  }${
    report.workMs !== undefined && report.workMs !== period
      ? ` · ${escapeHtml(t("tl.coveredWork"))}: ${escapeHtml(formatTimelineDuration(report.workMs))}`
      : ""
  }</div>${
    report.source === "no-activity"
      ? `<div><span class="source-chip no-activity">${escapeHtml(t("tl.noActivity"))}</span></div>`
      : ""
  }`;
  html += summarySectionHtml("tl.reportProgress", summary.progress, "progress", false, true);
  html += summarySectionHtml("tl.uncertainties", summary.uncertainties, "warn", false, false);
  html += summarySectionHtml("tl.userActions", summary.userActions, "action", false, false);
  if (children.length > 0) {
    html += `<div class="collapse"><button type="button" class="collapse-head" data-action="toggle-detail-report-children" aria-expanded="${
      childrenOpen ? "true" : "false"
    }"><span class="left">${icon(
      childrenOpen ? "chevron-down" : "chevron-right",
      13
    )}<span>${escapeHtml(t("tl.children"))} · ${children.length}</span></span></button>${
      childrenOpen ? `<div class="child-list" style="margin-top:8px">${renderChildReportList(report)}</div>` : ""
    }</div>`;
  }
  html += renderAnnotationsSection(annotations);
  html += `</div><footer class="detail-footer">${renderAnnotationEditor()}<div class="controls-row"><button type="button" class="btn${
    S.ui.draft.open ? " active-toggle" : ""
  }" data-action="toggle-annotation" aria-pressed="${
    S.ui.draft.open ? "true" : "false"
  }">${icon("message", 13)}<span>${escapeHtml(t("tl.addAnnotation"))}</span></button></div></footer></article>`;
  return html;
}

function renderDiscussionHistory() {
  const all = Array.isArray(S.view.annotations) ? S.view.annotations : [];
  if (all.length === 0) return "";
  const sorted = [...all].sort((a, b) => b.createdAt - a.createdAt);
  const unresolved = sorted.filter(isAnnotationOpen);
  const openCount = unresolved.length;
  const renderItem = (ann) =>
    renderAnnotationItem(ann, {
      targetText: targetLabel(ann.target),
      targetAttrs: targetAttrs(ann.target)
    });
  let html = `<section class="history-card" aria-label="${escapeHtml(
    t("tl.discussionHistory")
  )}"><button type="button" class="history-head" data-action="toggle-history" aria-expanded="${
    S.ui.historyOpen ? "true" : "false"
  }"><span class="left">${icon(
    S.ui.historyOpen ? "chevron-down" : "chevron-right",
    13
  )}<span>${escapeHtml(t("tl.discussionHistory"))}</span></span><span class="history-counts">${
    openCount > 0
      ? `<span class="count-pill accent">${escapeHtml(t("ui.openCount", { count: openCount }))}</span>`
      : ""
  }<span class="count-pill">${all.length}</span></span></button>`;
  if (!S.ui.historyOpen) {
    if (unresolved.length > 0) {
      const shown = unresolved.slice(0, 4);
      html += `<ol class="ann-list history-unresolved">${shown
        .map((ann) => renderAnnotationItem(ann, { targetText: targetLabel(ann.target), targetAttrs: targetAttrs(ann.target) }))
        .join("")}</ol>${
        unresolved.length > shown.length
          ? `<p class="ann-empty" style="margin-top:6px">+${unresolved.length - shown.length}…</p>`
          : ""
      }`;
    }
  } else {
    const filter = S.ui.historyFilter === "open" ? "open" : "all";
    const list = filter === "open" ? unresolved : sorted;
    html += `<div class="history-body"><div class="filter-row"><button type="button" class="chip${
      filter === "all" ? " active" : ""
    }" data-action="history-filter" data-filter="all">${escapeHtml(
      t("ui.filterAll")
    )} ${all.length}</button><button type="button" class="chip${
      filter === "open" ? " active" : ""
    }" data-action="history-filter" data-filter="open">${escapeHtml(
      t("ui.filterOpen")
    )} ${openCount}</button></div>${
      list.length > 0
        ? `<ol class="ann-list">${list.map(renderItem).join("")}</ol>`
        : `<p class="ann-empty">${escapeHtml(t("tl.emptyAnnotations"))}</p>`
    }</div>`;
  }
  html += `</section>`;
  return html;
}

/* ---------- modal ---------- */

function isModalVisible() {
  const tr = S.ui.transfer;
  if (!tr) return false;
  if (tr.mode === "remove") {
    return S.view.trees.some((item) => item.id === tr.treeId);
  }
  return tr.mode === "import";
}

function renderTransferModal() {
  if (!isModalVisible()) return "";
  const tr = S.ui.transfer;
  if (tr.mode === "import") {
    const busy = !!S.busy.import;
    const running = !!(S.init && S.init.isRunning);
    const dec = decimals();
    const closeDisabled = busy || tr.reading;
    return `<div class="modal-backdrop" data-action="modal-backdrop"><div class="modal-card" role="dialog" aria-modal="true" aria-label="${escapeHtml(
      t("tl.importTree")
    )}"><div class="modal-head"><div><h3 class="modal-title">${escapeHtml(
      t("tl.importTree")
    )}</h3><p class="modal-hint">${escapeHtml(
      t("tl.checkpointHint")
    )}</p></div><button type="button" class="btn-icon" data-action="modal-cancel" aria-label="${escapeHtml(
      t("ui.close")
    )}" ${closeDisabled ? "disabled" : ""}>${icon("x", 14)}</button></div><div class="stack"><input type="file" id="import-file" accept=".json,application/json" hidden data-change="import-file"><div><button type="button" class="btn" data-action="choose-file" ${
      busy || tr.reading ? "disabled" : ""
    }>${icon("upload", 13)}<span>${escapeHtml(
      t("tl.chooseCheckpoint")
    )}</span></button></div>${
      tr.reading ? `<p class="muted-text" role="status">${escapeHtml(t("ui.loading"))}</p>` : ""
    }${
      tr.file
        ? `<div class="file-info"><div class="file-title">${escapeHtml(
            tr.file.title
          )}</div><div class="file-name">${escapeHtml(
            tr.file.name
          )}</div><div class="file-meta">${escapeHtml(
            t("tl.taskCount", { count: tr.file.taskCount })
          )} · ${formatProgress(tr.file.progress, dec)}%</div></div>`
        : ""
    }<label class="check-row"><input type="checkbox" id="import-continue" ${
      tr.shouldContinue ? "checked" : ""
    } ${busy ? "disabled" : ""}><span>${escapeHtml(
      t("tl.continueCheckpoint")
    )}</span></label><label class="check-row"><input type="checkbox" id="import-copy" ${
      tr.copy ? "checked" : ""
    } ${busy ? "disabled" : ""}><span>${escapeHtml(
      t("tl.copyCheckpoint")
    )}</span></label></div>${
      running
        ? `<p class="banner warn" role="status"><span class="banner-text">${escapeHtml(
            t("tl.treeIdleRequired")
          )}</span></p>`
        : ""
    }${
      tr.error
        ? `<p class="banner error" role="alert"><span class="banner-text">${escapeHtml(
            tr.error
          )}</span></p>`
        : ""
    }<div class="modal-actions"><button type="button" class="btn ghost" data-action="modal-cancel" ${
      busy ? "disabled" : ""
    }>${escapeHtml(t("tl.cancel"))}</button><button type="button" class="btn primary" data-action="confirm-import" ${
      busy || running || !tr.file ? "disabled" : ""
    }>${escapeHtml(t(busy ? "tl.saving" : "tl.importTree"))}</button></div></div></div>`;
  }
  if (tr.mode === "remove") {
    const tree = S.view.trees.find((item) => item.id === tr.treeId);
    if (!tree) return "";
    const busy = !!S.busy.remove;
    const running = !!(S.init && S.init.isRunning);
    return `<div class="modal-backdrop" data-action="modal-backdrop"><div class="modal-card" role="dialog" aria-modal="true" aria-label="${escapeHtml(
      t("tl.deleteTree")
    )}"><div class="modal-head"><div><h3 class="modal-title">${escapeHtml(
      t("tl.deleteTree")
    )}</h3><p class="modal-hint">${escapeHtml(
      t("tl.deleteTreeHint", { title: tree.title })
    )}</p></div><button type="button" class="btn-icon" data-action="modal-cancel" aria-label="${escapeHtml(
      t("ui.close")
    )}" ${busy ? "disabled" : ""}>${icon("x", 14)}</button></div>${
      running
        ? `<p class="banner warn" role="status"><span class="banner-text">${escapeHtml(
            t("tl.treeIdleRequired")
          )}</span></p>`
        : ""
    }${
      tr.error
        ? `<p class="banner error" role="alert"><span class="banner-text">${escapeHtml(
            tr.error
          )}</span></p>`
        : ""
    }<div class="modal-actions"><button type="button" class="btn" data-action="modal-export" ${
      busy ? "disabled" : ""
    }>${icon("download", 13)}<span>${escapeHtml(
      t("tl.exportTree")
    )}</span></button><span class="spacer"></span><button type="button" class="btn ghost" data-action="modal-cancel" ${
      busy ? "disabled" : ""
    }>${escapeHtml(t("tl.cancel"))}</button><button type="button" class="btn danger" data-action="confirm-remove" ${
      busy || running ? "disabled" : ""
    }>${icon("trash", 13)}<span>${escapeHtml(
      t(busy ? "tl.saving" : "tl.deleteTree")
    )}</span></button></div></div></div>`;
  }
  return "";
}

function computeTimelineHtml() {
  if (!S.init) return loadingCard();
  if (!S.init.sessionId) {
    return `<div class="tl"><div class="banner info"><span class="banner-text">${escapeHtml(
      t("ui.noSession")
    )}</span></div></div>`;
  }
  if (!S.loaded) {
    return `<div class="tl">${S.error ? errorCard(S.error) : loadingCard()}</div>`;
  }
  const reportCount = S.view.reports.filter((r) => r.source !== "no-activity").length;
  const tab = S.ui.tab === "reports" ? "reports" : "tasks";
  const detail = S.ui.detail;
  const notice = S.ui.notice
    ? `<div class="banner ${S.ui.notice.kind || "info"}" role="status"><span class="banner-text">${escapeHtml(
        S.ui.notice.text
      )}</span><button type="button" class="btn-icon" data-action="dismiss-notice" aria-label="${escapeHtml(
        t("ui.close")
      )}">${icon("x", 12)}</button></div>`
    : "";
  const errorBanner = S.error
    ? `<div class="banner error" role="alert"><span class="banner-text">${escapeHtml(
        t("ui.stateError")
      )}: ${escapeHtml(S.error)}</span><button type="button" class="btn small" data-action="refresh">${escapeHtml(
        t("ui.retry")
      )}</button></div>`
    : "";
  let html = `<div class="tl"><div class="tl-topbar"><div class="seg-tabs" role="tablist" aria-label="${escapeHtml(
    t("tl.title")
  )}"><button type="button" role="tab" class="seg-tab${
    tab === "tasks" ? " active" : ""
  }" aria-selected="${tab === "tasks" ? "true" : "false"}" data-action="tab" data-tab="tasks">${escapeHtml(
    t("tl.tasks")
  )}</button><button type="button" role="tab" class="seg-tab${
    tab === "reports" ? " active" : ""
  }" aria-selected="${tab === "reports" ? "true" : "false"}" data-action="tab" data-tab="reports">${escapeHtml(
    t("tl.reports")
  )}${
    reportCount > 0 ? `<span class="tab-count">${reportCount}</span>` : ""
  }</button></div><button type="button" class="btn-icon" data-action="refresh" title="${escapeHtml(
    t("ui.refresh")
  )}" aria-label="${escapeHtml(t("ui.refresh"))}" ${S.loading ? "disabled" : ""}><span class="${
    S.loading ? "spin" : ""
  }" style="display:inline-flex">${icon("refresh", 14)}</span></button></div>${errorBanner}${notice}<div class="cols${
    detail ? " has-detail" : ""
  }${tab === "reports" ? " reports-tab" : ""}"><div class="col-list">${
    tab === "tasks" ? renderTasksColumn() : renderReportsColumn()
  }</div>${
    detail
      ? `<div class="col-detail">${
          detail.kind === "task" ? renderTaskDetail() : renderReportDetail()
        }</div>`
      : ""
  }</div>${!detail ? renderDiscussionHistory() : ""}${renderTransferModal()}</div>`;
  return html;
}

/* ---------- settings panel ---------- */

function buildSettingsForm(raw) {
  const s = normalizeSettings(raw);
  return {
    progressDecimals: s.progressDecimals,
    segmentedProgress: s.segmentedProgress,
    reportsEnabled: s.reportsEnabled,
    intervalMs: s.intervalMs,
    rollupFactors: s.rollupFactors.slice(),
    reminderIterations: String(s.reminderIterations),
    taskPrompt: s.taskPrompt,
    summaryPrompt: s.summaryPrompt,
    levelPrompts: s.levelPrompts.slice(),
    language: s.language,
    cadenceText: {},
    cadenceUnit: {}
  };
}

function displayCadence(periodMs, idx) {
  const frozen = S.form && S.form.cadenceUnit ? S.form.cadenceUnit[idx] : undefined;
  const inHours = frozen
    ? frozen === 3_600_000
    : periodMs >= 3_600_000 && periodMs % 3_600_000 === 0;
  const unitSize = inHours ? 3_600_000 : 60_000;
  const value = Math.max(1, Math.round(periodMs / unitSize));
  return { inHours, unitSize, value: String(value) };
}

function settingsPeriods() {
  if (!S.form) return [];
  return reportPeriods({ intervalMs: S.form.intervalMs, rollupFactors: S.form.rollupFactors });
}

function syncCadenceDom() {
  if (!S.form) return;
  const periods = settingsPeriods();
  for (let idx = 0; idx < periods.length; idx++) {
    const p = periods[idx];
    const input = document.getElementById(`cadence-${idx}`);
    if (!input) continue;
    const raw = S.form.cadenceText ? S.form.cadenceText[idx] : undefined;
    const d = displayCadence(p, idx);
    if (raw === undefined) input.value = d.value;
    const unitEl = document.getElementById(`cadence-unit-${idx}`);
    if (unitEl) unitEl.textContent = t(d.inHours ? "tl.hours" : "tl.minutes");
    const labelEl = document.getElementById(`cadence-label-${idx}`);
    if (labelEl) {
      labelEl.textContent = `${t("tl.level")} ${idx + 1} · ${formatTimelinePeriod(p)}`;
    }
  }
  const valid = validReportPeriods(periods);
  const errEl = document.getElementById("settings-error");
  if (errEl) {
    errEl.textContent = valid ? "" : t("tl.invalidSettings");
    errEl.style.display = valid ? "none" : "";
  }
  const saveBtn = document.getElementById("settings-save");
  if (saveBtn) saveBtn.disabled = !valid || !!S.busy.settings;
  const addBtn = document.getElementById("settings-add-level");
  if (addBtn) addBtn.disabled = periods.length >= 5 || !!S.busy.settings;
}

function computeSettingsHtml() {
  if (!S.init) return `<div class="settings">${loadingCard()}</div>`;
  if (!S.settingsLoaded && S.settingsError) {
    return `<div class="settings">${errorCard(S.settingsError)}</div>`;
  }
  if (!S.form) {
    return `<div class="settings">${loadingCard()}</div>`;
  }
  const form = S.form;
  const busy = !!S.busy.settings;
  const periods = settingsPeriods();
  const valid = validReportPeriods(periods);
  const levelCount = periods.length;
  let html = `<div class="settings"><div class="settings-head"><h2 class="settings-title">${escapeHtml(
    t("tl.settings")
  )}</h2></div>`;
  if (S.settingsError) {
    html += `<p class="banner error" role="alert"><span class="banner-text">${escapeHtml(
      S.settingsError
    )}</span></p>`;
  }
  html += `<section class="settings-section"><div class="setting-row"><div class="setting-text"><div class="setting-label">${escapeHtml(
    t("tl.segmentedProgress")
  )}</div><div class="setting-hint">${escapeHtml(
    t("tl.segmentedProgressHint")
  )}</div></div><button type="button" class="switch" role="switch" aria-checked="${
    form.segmentedProgress ? "true" : "false"
  }" aria-label="${escapeHtml(
    t("tl.segmentedProgress")
  )}" data-action="toggle-setting" data-key="segmentedProgress" ${
    busy ? "disabled" : ""
  }></button></div><div class="setting-row"><div class="setting-text"><div class="setting-label">${escapeHtml(
    t("tl.progressDecimals")
  )}</div><div class="setting-hint">${escapeHtml(
    t("tl.progressDecimalsHint")
  )}</div></div><div class="seg-control">${[0, 1, 2, 3]
    .map(
      (dec) =>
        `<button type="button" class="seg-btn${
          form.progressDecimals === dec ? " active" : ""
        }" data-action="set-decimals" data-decimals="${dec}" aria-pressed="${
          form.progressDecimals === dec ? "true" : "false"
        }" ${busy ? "disabled" : ""}>${dec}</button>`
    )
    .join("")}</div></div><div class="setting-row"><div class="setting-text"><div class="setting-label">${escapeHtml(
    t("tl.language")
  )}</div><div class="setting-hint">${escapeHtml(
    t("tl.languageHint")
  )}</div></div><select class="input" id="setting-language" data-change="language" aria-label="${escapeHtml(
    t("tl.language")
  )}" ${busy ? "disabled" : ""}>${LANGUAGE_OPTIONS.map(
    (opt) =>
      `<option value="${escapeHtml(opt.value)}"${
        form.language === opt.value ? " selected" : ""
      }>${escapeHtml(opt.labelKey ? t(opt.labelKey) : opt.fixedLabel)}</option>`
  ).join("")}</select></div></section>`;

  // Task tracking
  html += `<section class="settings-section"><h3>${escapeHtml(
    t("tl.taskTracking")
  )}</h3><div class="setting-row"><div class="setting-text"><div class="setting-label">${escapeHtml(
    t("tl.reminderIterations")
  )}</div><div class="setting-hint">${escapeHtml(
    t("tl.reminderHint")
  )}</div></div><div class="row-gap"><input class="input num-input" id="setting-reminder" data-input="reminder-iterations" type="number" min="1" value="${escapeHtml(
    form.reminderIterations
  )}" aria-label="${escapeHtml(t("tl.reminderIterations"))}" ${
    busy ? "disabled" : ""
  }><span class="unit-text">${escapeHtml(
    t("tl.iterations")
  )}</span></div></div><div class="setting-field"><div class="prompt-head"><div><div class="setting-label">${escapeHtml(
    t("tl.taskPrompt")
  )}</div><div class="setting-hint">${escapeHtml(
    t("tl.taskPromptHint")
  )}</div></div><button type="button" class="btn ghost small" data-action="reset-prompt" data-which="task" ${
    busy ? "disabled" : ""
  }>${icon("rotate-ccw", 12)}<span>${escapeHtml(
    t("tl.resetPrompt")
  )}</span></button></div><textarea class="input prompt-textarea" id="setting-task-prompt" data-input="task-prompt" rows="3" aria-label="${escapeHtml(
    t("tl.taskPrompt")
  )}" ${busy ? "disabled" : ""}>${escapeHtml(form.taskPrompt)}</textarea></div></section>`;

  // Timed reports
  html += `<section class="settings-section"><div class="setting-row"><div class="setting-text"><h3 style="margin:0;font-size:12.5px">${escapeHtml(
    t("tl.progressReports")
  )}</h3><div class="setting-hint">${escapeHtml(
    t("tl.reportsEnabledHint")
  )}</div></div><button type="button" class="switch" role="switch" aria-checked="${
    form.reportsEnabled ? "true" : "false"
  }" aria-label="${escapeHtml(
    t("tl.progressReports")
  )}" data-action="toggle-setting" data-key="reportsEnabled" ${
    busy ? "disabled" : ""
  }></button></div><div class="levels-box"><div class="levels-head"><div><div class="setting-label">${escapeHtml(
    t("tl.hierarchy")
  )}</div><div class="setting-hint">${escapeHtml(
    t("tl.hierarchyHint")
  )}</div></div>${
    periods.length < 5
      ? `<button type="button" class="btn small" id="settings-add-level" data-action="add-level" ${
          busy ? "disabled" : ""
        }>${icon("plus", 12)}<span>${escapeHtml(t("tl.addLevel"))}</span></button>`
      : ""
  }</div>`;
  for (let idx = 0; idx < levelCount; idx++) {
    const periodMs = periods[idx];
    const raw = form.cadenceText ? form.cadenceText[idx] : undefined;
    const d = displayCadence(periodMs, idx);
    const promptValue = form.levelPrompts[idx] ?? "";
    html += `<div class="level-row"><div class="level-head"><span class="level-title" id="cadence-label-${idx}">${escapeHtml(
      t("tl.level")
    )} ${idx + 1} · ${escapeHtml(
      formatTimelinePeriod(periodMs)
    )}</span><div class="level-edit"><input class="input level-num" id="cadence-${idx}" data-input="cadence" data-index="${idx}" type="text" inputmode="numeric" value="${escapeHtml(
      raw !== undefined ? raw : d.value
    )}" aria-label="${escapeHtml(
      `${t("tl.level")} ${idx + 1}`
    )}" ${busy ? "disabled" : ""}><span class="level-unit unit-text" id="cadence-unit-${idx}">${escapeHtml(
      t(d.inHours ? "tl.hours" : "tl.minutes")
    )}</span>${
      idx > 0
        ? `<button type="button" class="btn-icon danger-icon" data-action="remove-level" data-index="${idx}" title="${escapeHtml(
            t("tl.removeLevel")
          )}" aria-label="${escapeHtml(
            t("tl.removeLevel")
          )}" ${busy ? "disabled" : ""}>${icon("trash", 13)}</button>`
        : ""
    }</div></div><textarea class="input level-prompt" id="level-prompt-${idx}" data-input="level-prompt" data-index="${idx}" rows="2" placeholder="${escapeHtml(
      t("tl.levelPromptPlaceholder")
    )}" aria-label="${escapeHtml(
      `${t("tl.level")} ${idx + 1}: ${t("tl.levelPromptPlaceholder")}`
    )}" ${busy ? "disabled" : ""}>${escapeHtml(promptValue)}</textarea></div>`;
  }
  html += `<p class="err-text" id="settings-error" role="alert" style="${
    valid ? "display:none" : ""
  }">${valid ? "" : escapeHtml(
    t("tl.invalidSettings")
  )}</p></div><div class="setting-field"><div class="prompt-head"><div><div class="setting-label">${escapeHtml(
    t("tl.globalPrompt")
  )}</div><div class="setting-hint">${escapeHtml(
    t("tl.globalPromptHint")
  )}</div></div><button type="button" class="btn ghost small" data-action="reset-prompt" data-which="summary" ${
    busy ? "disabled" : ""
  }>${icon("rotate-ccw", 12)}<span>${escapeHtml(
    t("tl.resetPrompt")
  )}</span></button></div><textarea class="input prompt-textarea" id="setting-summary-prompt" data-input="summary-prompt" rows="3" aria-label="${escapeHtml(
    t("tl.globalPrompt")
  )}" ${busy ? "disabled" : ""}>${escapeHtml(
    form.summaryPrompt
  )}</textarea></div></section>`;

  html += `<div class="settings-actions">${
    S.settingsNotice
      ? `<span class="ok-text" role="status">${escapeHtml(S.settingsNotice)}</span>`
      : ""
  }<button type="button" class="btn ghost" data-action="refresh" ${
    busy ? "disabled" : ""
  }>${icon("refresh", 13)}<span>${escapeHtml(
    t("ui.refresh")
  )}</span></button><button type="button" class="btn primary" id="settings-save" data-action="save-settings" ${
    busy || !valid ? "disabled" : ""
  }>${escapeHtml(t(busy ? "tl.saving" : "ui.save"))}</button></div></div>`;
  return html;
}

/* ---------- main render ---------- */

let lastHtml = null;
let resizeTimer = null;
let lastHeight = -1;

function computeHtml() {
  if (S.panel === "dock") return computeDockHtml();
  if (S.panel === "settings") return `<div class="root">${computeSettingsHtml()}</div>`;
  const modalOpen = isModalVisible();
  return `<div class="root${modalOpen ? " modal-open" : ""}">${computeTimelineHtml()}</div>`;
}

function render() {
  const html = computeHtml();
  if (html === lastHtml) {
    scheduleResize();
    return;
  }
  const active = document.activeElement;
  const focusId = active && active.id && root.contains(active) ? active.id : null;
  let selStart = null;
  let selEnd = null;
  if (focusId && typeof active.selectionStart === "number") {
    try {
      selStart = active.selectionStart;
      selEnd = active.selectionEnd;
    } catch {
      selStart = null;
      selEnd = null;
    }
  }
  lastHtml = html;
  root.innerHTML = html;
  if (focusId) {
    const el = document.getElementById(focusId);
    if (el && typeof el.focus === "function") {
      try {
        el.focus({ preventScroll: true });
        if (selStart !== null && typeof el.setSelectionRange === "function") {
          el.setSelectionRange(selStart, selEnd);
        }
      } catch {
        // Focus restoration is best-effort; a re-render may replace the node.
      }
    }
  }
  scheduleResize();
}

function desiredHeight() {
  if (S.panel === "dock") {
    if (!S.init || !S.init.sessionId || S.settings.enabled === false) return 1;
    const tree = getActiveDockTree();
    if (!tree || S.dock.hiddenTreeId === tree.id) return 1;
    return 40;
  }
  const rect = root.getBoundingClientRect();
  return Math.max(1, Math.ceil(rect.height));
}

function reportResize() {
  const height = desiredHeight();
  if (height === lastHeight) return;
  lastHeight = height;
  try {
    window.parent.postMessage({ type: "pragent:resize", height }, "*");
  } catch {
    // Host channel unavailable (standalone preview).
  }
}

function scheduleResize() {
  if (resizeTimer) return;
  resizeTimer = setTimeout(() => {
    resizeTimer = null;
    reportResize();
  }, 60);
}

/* ---------- session / data lifecycle ---------- */

function resetSessionState() {
  clearDockTimers();
  S.refreshSeq++;
  S.view = emptyView();
  S.loading = false;
  S.loaded = false;
  S.error = null;
  S.ui = {
    tab: "tasks",
    treeId: null,
    detail: null,
    collapsed: {},
    historyOpen: false,
    historyFilter: "all",
    menuOpen: false,
    priorityMenuOpen: false,
    taskHistoryOpen: false,
    reportChildrenOpen: {},
    reportDetailChildrenOpen: false,
    draft: emptyDraft(),
    transfer: null,
    notice: null,
    taskError: null,
    treeError: null,
    now: Date.now()
  };
  S.dock.sawIncompleteTreeId = null;
  S.dock.hiddenTreeId = null;
  S.dock.fading = false;
  S.dock.removing = false;
  S.dock.removeFailedTree = null;
  S.dock.toggling = false;
}

function resetDetailUi() {
  S.ui.draft = emptyDraft();
  S.ui.priorityMenuOpen = false;
  S.ui.taskHistoryOpen = false;
  S.ui.reportDetailChildrenOpen = false;
  S.ui.taskError = null;
  S.ui.treeError = null;
  S.ui.menuOpen = false;
}

function applyFocus(focus) {
  if (S.panel !== "timeline") return;
  if (!focus || typeof focus !== "object") return;
  S.ui.tab = "tasks";
  if (focus.treeId) S.ui.treeId = focus.treeId;
  S.ui.detail = null;
  resetDetailUi();
}

async function refreshState() {
  const sid = S.init && S.init.sessionId;
  if (!sid) {
    S.loading = false;
    S.loaded = true;
    S.error = null;
    render();
    return;
  }
  const seq = ++S.refreshSeq;
  S.loading = true;
  S.error = null;
  render();
  try {
    const res = await sessionCall("getState", {});
    if (seq !== S.refreshSeq) return;
    if (res && res.view) applyView(res.view);
    else if (res && Array.isArray(res.trees)) applyView(res);
    if (res && res.settings) applySettings(res.settings);
    S.loading = false;
    S.loaded = true;
    S.error = null;
    S.ui.now = Date.now();
  } catch (err) {
    if (seq !== S.refreshSeq) return;
    S.loading = false;
    if (!S.loaded) S.loaded = false;
    S.error = errorMessage(err) || t("ui.stateError");
  }
  render();
}

async function loadSettings() {
  if (S.settingsLoading) return;
  S.settingsLoading = true;
  S.settingsError = null;
  render();
  try {
    const res = await callPlugin("getSettings", {});
    const settings = res && res.settings ? res.settings : res || {};
    S.settingsRaw = { ...settings };
    S.settings = normalizeSettings(settings);
    S.form = buildSettingsForm(settings);
    S.formDirty = false;
    S.settingsLoading = false;
    S.settingsLoaded = true;
    S.settingsError = null;
    S.settingsNotice = null;
  } catch (err) {
    S.settingsLoading = false;
    S.settingsLoaded = false;
    S.settingsError = errorMessage(err) || t("ui.loadFailed");
  }
  render();
}

async function syncHostInit() {
  if (!S.init) return;
  let fresh = null;
  try {
    fresh = await rpc("host.getInit", {});
  } catch {
    return;
  }
  if (!fresh || typeof fresh !== "object") return;
  const keys = ["isRunning", "activeMainView", "toolTabId", "resolvedTheme", "theme", "locale", "hasSession"];
  const before = keys.map((key) => S.init[key]).join("|");
  const sid = S.init.sessionId || fresh.sessionId || "";
  S.init = { ...S.init, ...fresh, sessionId: sid };
  applyTheme(S.init.resolvedTheme || S.init.theme);
  document.documentElement.lang = uiLang() === "zh" ? "zh-CN" : "en";
  if (S.panel === "dock") syncDockCompletion();
  const after = keys.map((key) => S.init[key]).join("|");
  if (before !== after) render();
}

async function refreshAll() {
  await syncHostInit();
  if (S.panel === "settings") await loadSettings();
  else await refreshState();
}

function handleInit(init) {
  const prev = S.init;
  S.init = { ...(prev || {}), ...(init || {}) };
  applyTheme(S.init.resolvedTheme || S.init.theme);
  document.documentElement.lang = uiLang() === "zh" ? "zh-CN" : "en";
  let panel = "timeline";
  if (S.init.panelId === "timeline" || S.init.panelId === "dock" || S.init.panelId === "settings") {
    panel = S.init.panelId;
  } else if (S.init.placement === "chat-dock") {
    panel = "dock";
  } else if (S.init.placement === "settings") {
    panel = "settings";
  } else if (query.get("panel") === "dock" || query.get("panel") === "settings") {
    panel = query.get("panel");
  }
  const panelChanged = panel !== S.panel || !S.initialized;
  const sessionChanged = !prev || prev.sessionId !== S.init.sessionId;
  S.panel = panel;
  document.body.dataset.panel = panel;
  S.initialized = true;

  if (panel === "settings") {
    if (panelChanged) {
      S.settingsLoaded = false;
      S.settingsLoading = false;
      S.form = null;
      S.settingsError = null;
      S.settingsNotice = null;
      S.formDirty = false;
    }
    if (!S.settingsLoaded && !S.settingsLoading) {
      void loadSettings();
    } else {
      render();
    }
    return;
  }

  if (sessionChanged || panelChanged || !S.loaded) {
    resetSessionState();
    if (S.init.sessionId) {
      void refreshState();
    } else {
      S.loading = false;
      S.loaded = true;
      S.error = null;
      S.view = emptyView();
      render();
    }
  } else {
    if (panel === "dock") syncDockCompletion();
    S.ui.now = Date.now();
    render();
  }
}

function handleState(payload) {
  if (!payload || typeof payload !== "object") return;
  if (S.panel === "settings") {
    if (payload.settings && typeof payload.settings === "object") {
      S.settingsRaw = { ...S.settingsRaw, ...payload.settings };
      S.settings = normalizeSettings(S.settingsRaw);
      if (!S.formDirty) S.form = buildSettingsForm(S.settingsRaw);
      S.settingsLoaded = true;
      S.settingsLoading = false;
      S.settingsError = null;
      render();
    }
    return;
  }
  if (!S.init || !S.init.sessionId) return;
  if (payload.sessionId && S.init.sessionId && payload.sessionId !== S.init.sessionId) return;
  let changed = false;
  if (payload.settings && typeof payload.settings === "object") {
    applySettings(payload.settings);
    changed = true;
  }
  if (payload.view && typeof payload.view === "object") {
    applyView(payload.view);
    S.loading = false;
    S.loaded = true;
    S.error = null;
    changed = true;
  }
  if (payload.focus && typeof payload.focus === "object") {
    applyFocus(payload.focus);
    changed = true;
  }
  if (changed) {
    S.ui.now = Date.now();
    render();
  }
}

/* ---------- actions ---------- */

async function finalizeResult(res) {
  if (!res || typeof res !== "object") return { notified: false, promptFailed: false };
  maybeApplyView(res);
  let notified = res.notified === true;
  let promptFailed = false;
  const prompt = typeof res.promptToSend === "string" ? res.promptToSend : "";
  if (prompt.trim() && !notified) {
    try {
      await rpc("session.sendPrompt", { text: prompt });
      notified = true;
      if (res.annotationId) {
        try {
          const marked = await sessionCall("markDelivery", {
            id: res.annotationId,
            delivery: "accepted"
          });
          maybeApplyView(marked);
        } catch {
          // Delivery status refresh is best-effort.
        }
      }
    } catch (err) {
      promptFailed = true;
      if (res.annotationId) {
        try {
          const marked = await sessionCall("markDelivery", {
            id: res.annotationId,
            delivery: "unknown"
          });
          maybeApplyView(marked);
        } catch {
          // Delivery status refresh is best-effort.
        }
      }
    }
  }
  return { notified, promptFailed };
}

async function handleControl(treeId, taskId) {
  if (S.busy.control) return;
  const tree = S.view.trees.find((item) => item.id === treeId);
  if (!tree) return;
  const task = taskId ? (tree.tasks || []).find((item) => item.id === taskId) : undefined;
  if (taskId && !task) return;
  const info = getControlInfo(tree, task);
  if (!info.available || info.waiting) return;
  S.busy.control = true;
  S.ui.taskError = null;
  S.ui.treeError = null;
  render();
  try {
    const params = { treeId, action: info.action };
    if (taskId) params.taskId = taskId;
    const res = await sessionCall("controlTask", params);
    maybeApplyView(res);
    const outcome = await finalizeResult(res);
    S.ui.now = Date.now();
    if (outcome.promptFailed) {
      const msg = t("tl.taskRequestFailed");
      if (taskId) S.ui.taskError = msg;
      else S.ui.treeError = msg;
    }
  } catch (err) {
    const msg = errorMessage(err) || t("tl.taskRequestFailed");
    if (taskId) S.ui.taskError = msg;
    else S.ui.treeError = msg;
  } finally {
    S.busy.control = false;
    render();
  }
}

async function handleSetPriority(treeId, taskId, priority) {
  if (S.busy.priority) return;
  const tree = S.view.trees.find((item) => item.id === treeId);
  const task = tree && tree.tasks ? tree.tasks.find((item) => item.id === taskId) : null;
  if (!tree || !task) return;
  if (priority === task.priority) {
    S.ui.priorityMenuOpen = false;
    render();
    return;
  }
  S.ui.priorityMenuOpen = false;
  S.busy.priority = true;
  S.ui.taskError = null;
  render();
  try {
    const res = await sessionCall("setPriority", { treeId, taskId, priority });
    if (!maybeApplyView(res)) await refreshState();
    S.ui.now = Date.now();
  } catch (err) {
    S.ui.taskError = t("tl.prioritySaveFailed");
    toast(errorMessage(err) || t("tl.prioritySaveFailed"), "error");
  } finally {
    S.busy.priority = false;
    render();
  }
}

async function handleAnnotate() {
  const detail = S.ui.detail;
  const draft = S.ui.draft;
  const text = draft.text.trim();
  if (!detail || !text || draft.busy || S.busy.annotate) return;
  const target =
    detail.kind === "task"
      ? { kind: "task", tree: detail.tree, task: detail.task }
      : { kind: "report", report: detail.report };
  const id = draft.id || newTimelineId("note");
  draft.id = id;
  draft.busy = true;
  draft.messageKey = null;
  S.busy.annotate = true;
  render();
  try {
    const res = await sessionCall("annotate", { id, target, text });
    maybeApplyView(res);
    const outcome = await finalizeResult(res);
    S.ui.draft = {
      ...emptyDraft(),
      messageKey: outcome.notified ? "tl.annotationSaved" : "tl.annotationNotifyFailed"
    };
    S.ui.now = Date.now();
  } catch (err) {
    S.ui.draft.busy = false;
    S.ui.draft.messageKey = "tl.annotationSaveFailed";
    toast(errorMessage(err) || t("tl.annotationSaveFailed"), "error");
  } finally {
    S.busy.annotate = false;
    render();
  }
}

function exportTreeFile(tree) {
  try {
    const text = buildCheckpointExport(tree, S.view.annotations, (S.init && S.init.sessionId) || "");
    const blob = new Blob([text], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${String(tree.title)
      .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "-")
      .slice(0, 80)}.timeline.json`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return null;
  } catch (err) {
    return errorMessage(err) || t("tl.treeTransferFailed");
  }
}

function openImportModal() {
  S.ui.menuOpen = false;
  S.ui.notice = null;
  S.ui.transfer = {
    mode: "import",
    file: null,
    copy: false,
    shouldContinue: false,
    callId: newTimelineId("tree"),
    error: null,
    reading: false
  };
}

function openRemoveModal(treeId) {
  const tree = S.view.trees.find((item) => item.id === treeId);
  if (!tree) return;
  S.ui.menuOpen = false;
  S.ui.notice = null;
  S.ui.transfer = { mode: "remove", treeId, error: null };
}

async function handleImportFile(file) {
  const tr = S.ui.transfer;
  if (!tr || tr.mode !== "import") return;
  tr.error = null;
  tr.file = null;
  if (file.size > CHECKPOINT_BYTES) {
    tr.error = t("tl.checkpointTooLarge");
    render();
    return;
  }
  tr.reading = true;
  render();
  try {
    const content = await file.text();
    if (S.ui.transfer !== tr) return;
    const preview = parseCheckpointPreview(content);
    tr.file = {
      name: file.name,
      content,
      title: preview.title,
      taskCount: preview.taskCount,
      progress: preview.progress
    };
    tr.callId = newTimelineId("tree");
    tr.error = null;
  } catch (err) {
    if (S.ui.transfer === tr) {
      const raw = errorMessage(err);
      if (raw === "Timeline checkpoint exceeds 2 MiB") tr.error = t("tl.checkpointTooLarge");
      else if (raw === "Invalid Timeline checkpoint format") tr.error = t("tl.checkpointInvalid");
      else tr.error = raw || t("tl.treeTransferFailed");
    }
  } finally {
    if (S.ui.transfer === tr) {
      tr.reading = false;
      render();
    }
  }
}

async function handleConfirmImport() {
  const tr = S.ui.transfer;
  if (!tr || tr.mode !== "import" || !tr.file || S.busy.import) return;
  if (S.init && S.init.isRunning) {
    tr.error = t("tl.treeIdleRequired");
    render();
    return;
  }
  S.busy.import = true;
  tr.error = null;
  render();
  try {
    const res = await sessionCall("importTree", {
      callId: tr.callId,
      content: tr.file.content,
      copy: !!tr.copy,
      shouldContinue: !!tr.shouldContinue
    });
    maybeApplyView(res);
    const outcome = await finalizeResult(res);
    const treeId = res && typeof res.treeId === "string" ? res.treeId : null;
    const warn = !!tr.shouldContinue && !outcome.notified;
    S.ui.transfer = null;
    S.ui.tab = "tasks";
    S.ui.detail = null;
    resetDetailUi();
    if (treeId) S.ui.treeId = treeId;
    S.ui.notice = warn ? { kind: "warn", text: t("tl.treeNotifyUnknown") } : null;
    S.ui.now = Date.now();
    if (treeId && !warn) {
      const tree = S.view.trees.find((item) => item.id === treeId);
      const title = (tree && tree.title) || treeId;
      toast(t(res && res.reused ? "tl.importReused" : "tl.importSuccess", { tree: title }), "success");
    }
  } catch (err) {
    if (S.ui.transfer === tr) tr.error = errorMessage(err) || t("tl.treeTransferFailed");
  } finally {
    S.busy.import = false;
    render();
  }
}

async function handleConfirmRemove() {
  const tr = S.ui.transfer;
  if (!tr || tr.mode !== "remove" || S.busy.remove) return;
  if (S.init && S.init.isRunning) {
    tr.error = t("tl.treeIdleRequired");
    render();
    return;
  }
  const treeId = tr.treeId;
  S.busy.remove = true;
  tr.error = null;
  render();
  try {
    const res = await sessionCall("removeTree", { treeId });
    maybeApplyView(res);
    const outcome = await finalizeResult(res);
    const warn = !outcome.notified;
    S.ui.transfer = null;
    if (S.ui.treeId === treeId) S.ui.treeId = null;
    if (S.ui.detail && S.ui.detail.tree === treeId) {
      S.ui.detail = null;
      resetDetailUi();
    }
    S.ui.notice = warn ? { kind: "warn", text: t("tl.treeNotifyUnknown") } : null;
    S.ui.now = Date.now();
  } catch (err) {
    if (S.ui.transfer === tr) tr.error = errorMessage(err) || t("tl.treeTransferFailed");
  } finally {
    S.busy.remove = false;
    render();
  }
}

async function handleSaveSettings() {
  if (!S.form || S.busy.settings) return;
  const form = S.form;
  const periods = reportPeriods({
    intervalMs: form.intervalMs,
    rollupFactors: form.rollupFactors
  });
  if (!validReportPeriods(periods)) {
    S.settingsError = t("tl.invalidSettings");
    render();
    return;
  }
  let reminder = Number.parseInt(String(form.reminderIterations).trim(), 10);
  if (!Number.isFinite(reminder) || reminder < 1) reminder = 24;
  const levelPrompts = [];
  for (let i = 0; i < periods.length; i++) {
    const val = String(form.levelPrompts[i] ?? "").trim();
    levelPrompts.push(val);
  }
  while (levelPrompts.length > 0 && levelPrompts[levelPrompts.length - 1] === "") {
    levelPrompts.pop();
  }
  const settings = {
    ...S.settingsRaw,
    progressDecimals: form.progressDecimals,
    segmentedProgress: !!form.segmentedProgress,
    reportsEnabled: !!form.reportsEnabled,
    intervalMs: Math.round(form.intervalMs),
    rollupFactors: form.rollupFactors.map((n) => Number(n)),
    reminderIterations: reminder,
    language: form.language,
    taskPrompt: form.taskPrompt.trim() || DEFAULT_TASK_PROMPT,
    summaryPrompt: form.summaryPrompt.trim() || DEFAULT_SUMMARY_PROMPT,
    levelPrompts
  };
  S.busy.settings = true;
  S.settingsError = null;
  S.settingsNotice = null;
  render();
  try {
    const res = await callPlugin("saveSettings", { settings });
    const saved = res && res.settings ? res.settings : settings;
    S.settingsRaw = { ...S.settingsRaw, ...saved };
    S.settings = normalizeSettings(S.settingsRaw);
    S.form = buildSettingsForm(S.settingsRaw);
    S.formDirty = false;
    S.settingsLoaded = true;
    S.settingsError = null;
    S.settingsNotice = t("ui.settingsSaved");
    toast(t("ui.settingsSaved"), "success");
  } catch (err) {
    S.settingsError = `${t("ui.saveFailed")}: ${errorMessage(err)}`;
    toast(S.settingsError, "error");
  } finally {
    S.busy.settings = false;
    render();
  }
}

async function handleDockToggle() {
  if (S.dock.toggling) return;
  const tree = getActiveDockTree();
  if (!tree) return;
  S.dock.toggling = true;
  try {
    let showing = false;
    let fresh = null;
    let tabId = toolTabId();
    try {
      fresh = await rpc("host.getInit", {});
    } catch {
      fresh = null;
    }
    if (fresh && typeof fresh === "object") {
      const sid = (S.init && S.init.sessionId) || "";
      S.init = { ...S.init, ...fresh, sessionId: sid };
      tabId = fresh.toolTabId || tabId;
      showing = fresh.activeMainView === tabId;
    } else {
      showing = !!(S.init && S.init.activeMainView === tabId);
    }
    if (showing) {
      await rpc("shell.setMainView", { view: "chat" });
      if (S.init) S.init.activeMainView = "chat";
    } else {
      await sessionCall("focusTree", { treeId: tree.id });
      await rpc("shell.setMainView", { view: tabId });
      if (S.init) S.init.activeMainView = tabId;
    }
  } catch (err) {
    toast(errorMessage(err) || t("tl.taskRequestFailed"), "error");
  } finally {
    S.dock.toggling = false;
    render();
  }
}

async function handleDockRemove() {
  const tree = getActiveDockTree();
  if (!tree || S.dock.removing) return;
  S.dock.removing = true;
  S.dock.removeFailedTree = null;
  render();
  try {
    const res = await sessionCall("removeTree", { treeId: tree.id });
    maybeApplyView(res);
    const outcome = await finalizeResult(res);
    if (outcome.promptFailed) toast(t("tl.treeNotifyUnknown"), "error");
  } catch (err) {
    S.dock.removeFailedTree = tree.id;
    toast(t("tl.draftRemoveFailed"), "error");
  } finally {
    S.dock.removing = false;
    render();
  }
}

function openTargetFromDataset(data) {
  const kind = data.kind;
  if (kind === "report") {
    const reportId = data.report;
    if (!S.view.reports.some((item) => item.id === reportId)) return;
    S.ui.tab = "reports";
    S.ui.detail = { kind: "report", report: reportId };
    resetDetailUi();
  } else if (kind === "tree") {
    S.ui.tab = "tasks";
    S.ui.treeId = data.tree;
    S.ui.detail = null;
    resetDetailUi();
  } else if (kind === "task") {
    const tree = S.view.trees.find((item) => item.id === data.tree);
    if (!tree || !(tree.tasks || []).some((item) => item.id === data.task)) {
      S.ui.tab = "tasks";
      S.ui.treeId = data.tree;
      S.ui.detail = null;
      resetDetailUi();
    } else {
      S.ui.tab = "tasks";
      S.ui.treeId = data.tree;
      S.ui.detail = { kind: "task", tree: data.tree, task: data.task };
      resetDetailUi();
    }
  }
  render();
}

/* ---------- event handlers ---------- */

function onClick(event) {
  const el = event.target && event.target.closest ? event.target.closest("[data-action]") : null;
  if (!el || !root.contains(el)) return;
  if (el.disabled) return;
  const action = el.dataset.action;
  switch (action) {
    case "modal-backdrop": {
      if (event.target.closest && event.target.closest(".modal-card")) return;
      if (S.busy.import || S.busy.remove) return;
      S.ui.transfer = null;
      render();
      return;
    }
    case "modal-cancel": {
      if (S.busy.import || S.busy.remove) return;
      S.ui.transfer = null;
      render();
      return;
    }
    case "choose-file": {
      const input = document.getElementById("import-file");
      if (input) input.click();
      return;
    }
    case "modal-export": {
      const tr = S.ui.transfer;
      if (!tr) return;
      const tree = S.view.trees.find((item) => item.id === tr.treeId);
      if (!tree) return;
      const err = exportTreeFile(tree);
      if (err) {
        tr.error = err;
        render();
      }
      return;
    }
    case "confirm-import":
      void handleConfirmImport();
      return;
    case "confirm-remove":
      void handleConfirmRemove();
      return;
    case "dismiss-notice":
      S.ui.notice = null;
      render();
      return;
    case "refresh":
      void refreshAll();
      return;
    case "tab": {
      const tab = el.dataset.tab === "reports" ? "reports" : "tasks";
      S.ui.tab = tab;
      S.ui.detail = null;
      resetDetailUi();
      render();
      return;
    }
    case "tree-prev":
    case "tree-next": {
      const info = getSelectedTreeInfo();
      const index = action === "tree-prev" ? info.index - 1 : info.index + 1;
      const next = info.trees[index];
      if (next) {
        S.ui.treeId = next.id;
        S.ui.detail = null;
        resetDetailUi();
        render();
      }
      return;
    }
    case "select-active-tree": {
      S.ui.treeId = null;
      S.ui.detail = null;
      resetDetailUi();
      render();
      return;
    }
    case "toggle-tree-menu":
      S.ui.menuOpen = !S.ui.menuOpen;
      S.ui.priorityMenuOpen = false;
      render();
      return;
    case "close-menu":
      S.ui.menuOpen = false;
      render();
      return;
    case "expand-all": {
      const info = getSelectedTreeInfo();
      if (info.tree) S.ui.collapsed[info.tree.id] = [];
      S.ui.menuOpen = false;
      render();
      return;
    }
    case "collapse-all": {
      const info = getSelectedTreeInfo();
      if (info.tree) {
        S.ui.collapsed[info.tree.id] = Array.from(parentIdsOf(info.tree));
      }
      S.ui.menuOpen = false;
      render();
      return;
    }
    case "open-import":
      if (S.init && S.init.isRunning) return;
      openImportModal();
      render();
      void syncHostInit();
      return;
    case "export-tree": {
      S.ui.menuOpen = false;
      const info = getSelectedTreeInfo();
      if (info.tree) {
        const err = exportTreeFile(info.tree);
        if (err) S.ui.notice = { kind: "error", text: err };
      }
      render();
      return;
    }
    case "open-remove": {
      if (S.init && S.init.isRunning) return;
      const info = getSelectedTreeInfo();
      if (info.tree) openRemoveModal(info.tree.id);
      render();
      void syncHostInit();
      return;
    }
    case "toggle-task-expand": {
      const treeId = el.dataset.tree;
      const taskId = el.dataset.task;
      const current = S.ui.collapsed[treeId] || [];
      S.ui.collapsed[treeId] = current.includes(taskId)
        ? current.filter((id) => id !== taskId)
        : [...current, taskId];
      render();
      return;
    }
    case "open-task": {
      const treeId = el.dataset.tree;
      const taskId = el.dataset.task;
      S.ui.tab = "tasks";
      S.ui.treeId = treeId;
      S.ui.detail = { kind: "task", tree: treeId, task: taskId };
      resetDetailUi();
      render();
      return;
    }
    case "open-report": {
      const reportId = el.dataset.report;
      if (!S.view.reports.some((item) => item.id === reportId)) return;
      S.ui.tab = "reports";
      S.ui.detail = { kind: "report", report: reportId };
      resetDetailUi();
      render();
      return;
    }
    case "toggle-report-children": {
      const reportId = el.dataset.report;
      S.ui.reportChildrenOpen[reportId] = !S.ui.reportChildrenOpen[reportId];
      render();
      return;
    }
    case "toggle-detail-report-children":
      S.ui.reportDetailChildrenOpen = !S.ui.reportDetailChildrenOpen;
      render();
      return;
    case "back":
      S.ui.detail = null;
      resetDetailUi();
      render();
      return;
    case "toggle-task-history":
      S.ui.taskHistoryOpen = !S.ui.taskHistoryOpen;
      render();
      return;
    case "toggle-history":
      S.ui.historyOpen = !S.ui.historyOpen;
      render();
      return;
    case "history-filter":
      S.ui.historyFilter = el.dataset.filter === "open" ? "open" : "all";
      render();
      return;
    case "open-target":
      openTargetFromDataset(el.dataset);
      return;
    case "toggle-annotation": {
      if (S.ui.draft.busy) return;
      S.ui.draft.open = !S.ui.draft.open;
      if (S.ui.draft.open) S.ui.draft.messageKey = null;
      render();
      if (S.ui.draft.open) {
        const textarea = document.getElementById("annotation-text");
        if (textarea) textarea.focus();
      }
      return;
    }
    case "cancel-annotation":
      if (S.ui.draft.busy) return;
      S.ui.draft = emptyDraft();
      render();
      return;
    case "control": {
      const treeId = el.dataset.tree;
      const taskId = el.dataset.task || null;
      void handleControl(treeId, taskId);
      return;
    }
    case "toggle-priority-menu":
      S.ui.priorityMenuOpen = !S.ui.priorityMenuOpen;
      S.ui.menuOpen = false;
      render();
      return;
    case "close-priority-menu":
      S.ui.priorityMenuOpen = false;
      render();
      return;
    case "set-priority": {
      const detail = S.ui.detail;
      const treeId = detail && detail.tree;
      const taskId = detail && detail.task;
      if (!treeId || !taskId) return;
      const value = el.dataset.priority;
      void handleSetPriority(treeId, taskId, value === "none" ? null : value);
      return;
    }
    case "toggle-setting": {
      if (!S.form) return;
      const key = el.dataset.key;
      if (key === "segmentedProgress" || key === "reportsEnabled") {
        S.form[key] = !S.form[key];
        S.formDirty = true;
        S.settingsNotice = null;
        render();
      }
      return;
    }
    case "set-decimals": {
      if (!S.form) return;
      const n = Number(el.dataset.decimals);
      if (n === 0 || n === 1 || n === 2 || n === 3) {
        S.form.progressDecimals = n;
        S.formDirty = true;
        S.settingsNotice = null;
        render();
      }
      return;
    }
    case "reset-prompt": {
      if (!S.form) return;
      if (el.dataset.which === "task") S.form.taskPrompt = DEFAULT_TASK_PROMPT;
      else S.form.summaryPrompt = DEFAULT_SUMMARY_PROMPT;
      S.formDirty = true;
      S.settingsNotice = null;
      S.settingsError = null;
      render();
      return;
    }
    case "add-level": {
      if (!S.form) return;
      const periods = settingsPeriods();
      if (periods.length >= 5) return;
      S.form.rollupFactors = [...S.form.rollupFactors, 4];
      S.formDirty = true;
      S.settingsNotice = null;
      render();
      return;
    }
    case "remove-level": {
      if (!S.form) return;
      const idx = Number(el.dataset.index);
      if (!Number.isFinite(idx) || idx <= 0) return;
      S.form.rollupFactors = S.form.rollupFactors.filter((_, i) => i !== idx - 1);
      S.form.levelPrompts = S.form.levelPrompts.filter((_, i) => i !== idx);
      S.form.cadenceText = {};
      S.form.cadenceUnit = {};
      S.formDirty = true;
      S.settingsNotice = null;
      S.settingsError = null;
      render();
      return;
    }
    case "save-settings":
      void handleSaveSettings();
      return;
    case "dock-toggle":
      void handleDockToggle();
      return;
    case "dock-remove":
      void handleDockRemove();
      return;
    default:
      return;
  }
}

function onInput(event) {
  const el = event.target;
  if (!el || !el.dataset) return;
  const field = el.dataset.input;
  if (!field) return;
  if (field === "annotation-text") {
    S.ui.draft.text = el.value;
    S.ui.draft.id = null;
    S.ui.draft.messageKey = null;
    const counter = document.getElementById("annotation-count");
    if (counter) counter.textContent = `${el.value.length} / 4,000`;
    const submit = el.form ? el.form.querySelector('button[type="submit"]') : null;
    if (submit) submit.disabled = S.ui.draft.busy || !S.ui.draft.text.trim();
    return;
  }
  if (!S.form) return;
  if (field === "task-prompt") {
    S.form.taskPrompt = el.value;
    S.formDirty = true;
    S.settingsNotice = null;
    return;
  }
  if (field === "summary-prompt") {
    S.form.summaryPrompt = el.value;
    S.formDirty = true;
    S.settingsNotice = null;
    return;
  }
  if (field === "level-prompt") {
    const idx = Number(el.dataset.index);
    if (!Number.isFinite(idx) || idx < 0) return;
    while (S.form.levelPrompts.length <= idx) S.form.levelPrompts.push("");
    S.form.levelPrompts[idx] = el.value;
    S.formDirty = true;
    S.settingsNotice = null;
    return;
  }
  if (field === "reminder-iterations") {
    S.form.reminderIterations = el.value;
    S.formDirty = true;
    S.settingsNotice = null;
    return;
  }
  if (field === "cadence") {
    const idx = Number(el.dataset.index);
    const raw = el.value;
    if (!Number.isFinite(idx) || idx < 0) return;
    S.form.cadenceText = S.form.cadenceText || {};
    S.form.cadenceText[idx] = raw;
    S.formDirty = true;
    S.settingsNotice = null;
    S.settingsError = null;
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isFinite(parsed) || parsed < 1) {
      syncCadenceDom();
      return;
    }
    const periods = settingsPeriods();
    const periodMs = periods[idx] ?? S.form.intervalMs;
    const d = displayCadence(periodMs, idx);
    const unitSize = S.form.cadenceUnit && S.form.cadenceUnit[idx] ? S.form.cadenceUnit[idx] : d.unitSize;
    const targetMs = parsed * unitSize;
    if (idx === 0) {
      S.form.intervalMs = targetMs;
    } else {
      const prevMs = periods[idx - 1] ?? MINUTE_MS;
      const nextFactors = S.form.rollupFactors.slice();
      nextFactors[idx - 1] = Math.max(1.01, targetMs / prevMs);
      S.form.rollupFactors = nextFactors;
    }
    syncCadenceDom();
  }
}

function onChange(event) {
  const el = event.target;
  if (!el) return;
  const change = el.dataset ? el.dataset.change : null;
  if (change === "tree-select") {
    S.ui.treeId = el.value || null;
    S.ui.detail = null;
    resetDetailUi();
    render();
    return;
  }
  if (change === "language" && S.form) {
    S.form.language = el.value;
    S.formDirty = true;
    S.settingsNotice = null;
    return;
  }
  if (change === "import-file") {
    const file = el.files && el.files[0];
    el.value = "";
    if (file) void handleImportFile(file);
    return;
  }
  if (el.id === "import-copy" && S.ui.transfer) {
    S.ui.transfer.copy = !!el.checked;
    S.ui.transfer.callId = newTimelineId("tree");
    return;
  }
  if (el.id === "import-continue" && S.ui.transfer) {
    S.ui.transfer.shouldContinue = !!el.checked;
    S.ui.transfer.callId = newTimelineId("tree");
  }
}

function onSubmit(event) {
  const form = event.target;
  if (form && form.id === "annotation-form") {
    event.preventDefault();
    void handleAnnotate();
  }
}

function onFocusIn(event) {
  const el = event.target;
  if (!el || !el.dataset || el.dataset.input !== "cadence" || !S.form) return;
  const idx = Number(el.dataset.index);
  if (!Number.isFinite(idx)) return;
  S.form.cadenceUnit = S.form.cadenceUnit || {};
  if (S.form.cadenceUnit[idx] !== undefined) return;
  const periods = settingsPeriods();
  const periodMs = periods[idx] ?? S.form.intervalMs;
  S.form.cadenceUnit[idx] = periodMs >= 3_600_000 && periodMs % 3_600_000 === 0 ? 3_600_000 : 60_000;
}

function onFocusOut(event) {
  const el = event.target;
  if (!el || !el.dataset || el.dataset.input !== "cadence" || !S.form) return;
  const idx = Number(el.dataset.index);
  if (!Number.isFinite(idx)) return;
  if (S.form.cadenceText && idx in S.form.cadenceText) {
    delete S.form.cadenceText[idx];
  }
  if (S.form.cadenceUnit && idx in S.form.cadenceUnit) {
    delete S.form.cadenceUnit[idx];
  }
  syncCadenceDom();
}

function onKeyDown(event) {
  if (event.key === "Escape") {
    if (S.ui.transfer) {
      if (!S.busy.import && !S.busy.remove) {
        S.ui.transfer = null;
        render();
      }
      return;
    }
    if (S.ui.priorityMenuOpen) {
      S.ui.priorityMenuOpen = false;
      render();
      return;
    }
    if (S.ui.menuOpen) {
      S.ui.menuOpen = false;
      render();
      return;
    }
  }
  if (event.key === "Enter" || event.key === " ") {
    const el = event.target && event.target.closest ? event.target.closest('[role="button"][data-action]') : null;
    if (el && !el.hasAttribute("disabled")) {
      event.preventDefault();
      el.click();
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
    return;
  }
  if (data.type === "pragent:state") {
    handleState(data.payload);
  }
}

/* ---------- boot ---------- */

applyTheme(
  window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches
    ? "dark"
    : "light"
);
root.addEventListener("click", onClick);
root.addEventListener("input", onInput);
root.addEventListener("change", onChange);
root.addEventListener("submit", onSubmit);
window.addEventListener("keydown", onKeyDown);
root.addEventListener("focusin", onFocusIn);
root.addEventListener("focusout", onFocusOut);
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
setInterval(() => {
  if (S.panel === "timeline" && S.loaded) {
    S.ui.now = Date.now();
    render();
  }
}, 30000);

render();
scheduleResize();
sendReady();
