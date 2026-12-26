import type { DisplayEntry } from "../types/ipc.ts";
import type { TurnGroup } from "./chatTurns.ts";

/** 对话全文查找的公开结果；`matches` 按当前轮次顺序排列。 */
export interface TurnSearchResult {
  matches: string[];
  pending: boolean;
}

/** 单条发送给 worker / 本地引擎的原始文字分块上限，避免长文本一次序列化。 */
export const TURN_SEARCH_CHUNK = 16_384;
const LOWER_FLUSH_THRESHOLD = 32_768;

const EMPTY_MATCHES: string[] = [];
const EMPTY_RESULT: TurnSearchResult = { matches: EMPTY_MATCHES, pending: false };

/**
 * 与 ChatView 原 `extractTurnSearchText` 一致：只取 message 条目的 text、thinking、
 * 工具名和字符串参数，空 text/thinking 跳过，工具参数字符串（含空串）原样保留。
 */
export function extractTurnSearchEntryParts(entry: DisplayEntry): string[] {
  if (entry.kind !== "message") return [];
  const parts: string[] = [];
  for (const part of entry.message.content) {
    if (part.type === "text" && part.text) {
      parts.push(part.text);
    } else if (part.type === "thinking" && part.thinking) {
      parts.push(part.thinking);
    } else if (part.type === "toolCall") {
      parts.push(part.name);
      if (part.arguments) {
        for (const value of Object.values(part.arguments)) {
          if (typeof value === "string") parts.push(value);
        }
      }
    }
  }
  return parts;
}

/** 原查找文本语义：各片段用换行连接后整体转小写。 */
export function extractTurnSearchText(entries: readonly DisplayEntry[]): string {
  const parts: string[] = [];
  for (const entry of entries) {
    for (const part of extractTurnSearchEntryParts(entry)) parts.push(part);
  }
  return parts.join("\n").toLowerCase();
}

/**
 * 增量小写构造器。大段文字被切片喂入时，优先在空白后切开再转小写，
 * 保持与整段 `toLowerCase()` 一致（例如希腊大写 Sigma 的词尾形式）。
 * 无空白的超长串到达阈值后也会强制切出，避免尾串无限增长。
 */
interface TurnTextBuilder {
  lowered: string;
  pendingRaw: string;
  finished: boolean;
}

function createTurnTextBuilder(): TurnTextBuilder {
  return { lowered: "", pendingRaw: "", finished: false };
}

function isWhitespaceCode(code: number): boolean {
  return code === 32 || code === 10 || code === 9 || code === 13 || code === 12 || code === 11;
}

function lastWhitespaceCut(text: string): number {
  for (let i = text.length - 1; i >= 0; i -= 1) {
    if (isWhitespaceCode(text.charCodeAt(i))) return i + 1;
  }
  return 0;
}

function pushBuilderRaw(builder: TurnTextBuilder, raw: string): void {
  if (!raw) return;
  builder.finished = false;
  builder.pendingRaw += raw;
  if (builder.pendingRaw.length < LOWER_FLUSH_THRESHOLD) {
    const cut = lastWhitespaceCut(builder.pendingRaw);
    if (cut > 0) {
      builder.lowered += builder.pendingRaw.slice(0, cut).toLowerCase();
      builder.pendingRaw = builder.pendingRaw.slice(cut);
    }
    return;
  }
  const cut = lastWhitespaceCut(builder.pendingRaw);
  const take = cut > 0 ? cut : builder.pendingRaw.length;
  builder.lowered += builder.pendingRaw.slice(0, take).toLowerCase();
  builder.pendingRaw = builder.pendingRaw.slice(take);
}

function finichBuilder(builder: TurnTextBuilder): void {
  if (builder.pendingRaw) {
    builder.lowered += builder.pendingRaw.toLowerCase();
    builder.pendingRaw = "";
  }
  builder.finished = true;
}

/** 查找命中要覆盖已切界前缀与尚未切界的尾串，包括跨界的词。 */
function builderIncludes(builder: TurnTextBuilder, term: string): boolean {
  if (!term) return false;
  if (builder.lowered.includes(term)) return true;
  if (!builder.pendingRaw) return false;
  const tail = builder.pendingRaw.toLowerCase();
  if (tail.includes(term)) return true;
  const max = Math.min(term.length - 1, builder.lowered.length);
  for (let k = 1; k <= max; k += 1) {
    if (builder.lowered.endsWith(term.slice(0, k)) && tail.startsWith(term.slice(k))) return true;
  }
  return false;
}

/** 可在 worker 与主线程回退路径共用的纯索引引擎。 */
export interface TurnSearchEngine {
  reset(): void;
  drop(ids: readonly string[]): void;
  push(id: string, rawText: string, first: boolean, last: boolean): void;
  allIds(): string[];
  includes(id: string, term: string): boolean;
  search(term: string): string[];
  size(): number;
}

export function createTurnSearchEngine(): TurnSearchEngine {
  const turns = new Map<string, TurnTextBuilder>();
  return {
    reset(): void {
      turns.clear();
    },
    drop(ids: readonly string[]): void {
      for (const id of ids) turns.delete(id);
    },
    push(id: string, rawText: string, first: boolean, last: boolean): void {
      if (first || !turns.has(id)) turns.set(id, createTurnTextBuilder());
      const builder = turns.get(id)!;
      if (rawText) pushBuilderRaw(builder, rawText);
      if (last) finichBuilder(builder);
    },
    allIds(): string[] {
      return Array.from(turns.keys());
    },
    includes(id: string, term: string): boolean {
      const builder = turns.get(id);
      return builder ? builderIncludes(builder, term) : false;
    },
    search(term: string): string[] {
      const ids: string[] = [];
      for (const [id, builder] of turns.entries()) {
        if (builderIncludes(builder, term)) ids.push(id);
      }
      return ids;
    },
    size(): number {
      return turns.size;
    },
  };
}

export type TurnSearchWorkerRequest =
  | { kind: "reset" }
  | { kind: "drop"; ids: string[] }
  | { kind: "turn"; id: string; text: string; first: boolean; last: boolean }
  | { kind: "search"; term: string; token: number };

export type TurnSearchWorkerResponse = {
  kind: "result";
  term: string;
  token: number;
  ids: string[];
};

export interface TurnSearchWorkerLike {
  onmessage?: ((event: { data: TurnSearchWorkerResponse }) => void) | null;
  onmessageerror?: (() => void) | null;
  onerror?: ((event?: { preventDefault?: () => void }) => void) | null;
  postMessage(message: TurnSearchWorkerRequest): void;
  terminate(): void;
}

/**
 * Worker 不可用（WebView2 等）或异常后的健康位。钩子在模块级共享，
 * 使同一窗口后续会话不再反复创建失败的 Worker。
 */
export interface TurnSearchWorkerHealth {
  failed: boolean;
}

export interface TurnSearchOptions {
  onChange: (result: TurnSearchResult) => void;
  startWorker?: () => TurnSearchWorkerLike;
  workerHealth?: TurnSearchWorkerHealth;
  schedule?: (run: () => void, delayMs: number) => unknown;
  cancelTimer?: (handle: unknown) => void;
  now?: () => number;
  chunckSize?: number;
  sliceBudgetMs?: number;
  debounceMs?: number;
  workerTimeoutMs?: number;
}

interface ExtractionTask {
  id: string;
  turn: TurnGroup;
  entries: readonly DisplayEntry[];
  entryIndex: number;
  currentParts: readonly string[] | null;
  partIndex: number;
  partOffset: number;
  needSeparator: boolean;
  buffer: string;
  first: boolean;
  hasAnyPart: boolean;
  emited: boolean;
  done: boolean;
}

interface TurnRecord {
  id: string;
  version: TurnGroup | null;
  submittedEntries: readonly DisplayEntry[] | null;
  submittedHasParts: boolean;
  clean: boolean;
  partSent: boolean;
  task: ExtractionTask | null;
}

interface LocalScan {
  token: number;
  term: string;
  ids: string[];
  cursor: number;
  matched: string[];
  timer: unknown | null;
}

function sameStringList(first: readonly string[], second: readonly string[]): boolean {
  if (first.length !== second.length) return false;
  for (let i = 0; i < first.length; i += 1) {
    if (first[i] !== second[i]) return false;
  }
  return true;
}

function sameResult(first: TurnSearchResult, second: TurnSearchResult): boolean {
  return first.pending === second.pending && sameStringList(first.matches, second.matches);
}

function isEntryPrefix(previous: readonly DisplayEntry[], next: readonly DisplayEntry[]): boolean {
  if (previous.length > next.length) return false;
  for (let i = 0; i < previous.length; i += 1) {
    if (previous[i] !== next[i]) return false;
  }
  return true;
}

/**
 * 查找控制器：主线程只保存每条轮次的已提交条目快照与待发送分块，不持有完整小写文本。
 * 所有耗时工作（文字抽取、分块发送、查找）按时间片或后台上线程执行，可被快速输入取消。
 */
export function createTurnSearchController(options: TurnSearchOptions) {
  const chunckSize = Math.max(1, Math.floor(options.chunckSize ?? TURN_SEARCH_CHUNK));
  const sliceBudgetMs = Math.max(0, options.sliceBudgetMs ?? 6);
  const debounceMs = Math.max(0, options.debounceMs ?? 35);
  const workerTimeoutMs = Math.max(1, options.workerTimeoutMs ?? 4_000);
  const now = options.now ?? ((): number => performance.now());
  const scheduleTimer = options.schedule
    ?? ((run: () => void, delayMs: number): unknown => setTimeout(run, delayMs));
  const cancelTimer = options.cancelTimer
    ?? ((handle: unknown): void => clearTimeout(handle as ReturnType<typeof setTimeout>));

  const records = new Map<string, TurnRecord>();
  let order: string[] = [];
  let tasks: ExtractionTask[] = [];
  let queuedDrops: string[] = [];
  let matchedIds = new Set<string>();
  let currentTurns: readonly TurnGroup[] = [];
  let currentTerm = "";
  let currentSessionId: string | undefined = undefined;
  let hasSession = false;
  let enabled = false;
  let disposed = false;
  let revision = 0;
  let activeToken = 0;
  let sentToken = 0;
  let tokenSeq = 0;
  let searchPending = false;
  let searchTimer: unknown | null = null;
  let extractionTimer: unknown | null = null;
  let watchdog: { token: number; timer: unknown } | null = null;
  let mode: "none" | "worker" | "local" =
    !options.startWorker || options.workerHealth?.failed ? "local" : "none";
  let worker: TurnSearchWorkerLike | null = null;
  let engine: TurnSearchEngine | null = mode === "local" ? createTurnSearchEngine() : null;
  let localScan: LocalScan | null = null;
  let lastDelivered: TurnSearchResult = EMPTY_RESULT;
  let lastArguments: { turns: TurnGroup[]; term: string; enabled: boolean; sessionId?: string } | null = null;

  function hasPendingTasks(): boolean {
    return tasks.length > 0;
  }

  function clearSearchTimer(): void {
    if (searchTimer === null) return;
    cancelTimer(searchTimer);
    searchTimer = null;
  }

  function clearWatchdog(): void {
    if (!watchdog) return;
    cancelTimer(watchdog.timer);
    watchdog = null;
  }

  function cancelLocalScan(): void {
    if (!localScan) return;
    if (localScan.timer !== null) cancelTimer(localScan.timer);
    localScan = null;
  }

  function invalidateSearch(): void {
    activeToken = ++tokenSeq;
    sentToken = 0;
    searchPending = true;
    clearSearchTimer();
    cancelLocalScan();
    clearWatchdog();
  }

  function invalidateClear(): void {
    activeToken = ++tokenSeq;
    sentToken = 0;
    searchPending = false;
    clearSearchTimer();
    cancelLocalScan();
    clearWatchdog();
  }

  function snapshot(): TurnSearchResult {
    const active = enabled && currentTerm.length > 0 && order.length > 0;
    if (!active) return EMPTY_RESULT;
    const matches: string[] = [];
    for (const id of order) {
      if (matchedIds.has(id)) matches.push(id);
    }
    const pending = hasPendingTasks() || searchPending;
    if (!pending && matches.length === 0) return EMPTY_RESULT;
    return { matches, pending };
  }

  function notificy(): void {
    if (disposed) return;
    const next = snapshot();
    if (sameResult(next, lastDelivered)) return;
    lastDelivered = next;
    options.onChange(next);
  }

  function createTask(turn: TurnGroup, rec: TurnRecord, canAppend: boolean): ExtractionTask {
    const base = rec.submittedEntries;
    const startEntry = canAppend && base ? base.length : 0;
    const priorHasPart = canAppend && rec.submittedHasParts;
    return {
      id: turn.id,
      turn,
      entries: turn.entries,
      entryIndex: startEntry,
      currentParts: null,
      partIndex: 0,
      partOffset: 0,
      needSeparator: priorHasPart,
      buffer: "",
      first: !canAppend,
      hasAnyPart: priorHasPart,
      emited: false,
      done: false,
    };
  }

  function cancelRecordTask(rec: TurnRecord): void {
    const task = rec.task;
    if (!task) return;
    rec.task = null;
    const index = tasks.indexOf(task);
    if (index >= 0) tasks.splice(index, 1);
    rec.clean = false;
    if (task.emited) rec.partSent = true;
  }

  function abortExtraction(): void {
    if (extractionTimer !== null) {
      cancelTimer(extractionTimer);
      extractionTimer = null;
    }
    const running = tasks;
    tasks = [];
    for (const task of running) {
      const rec = records.get(task.id);
      if (!rec || rec.task !== task) continue;
      rec.task = null;
      rec.clean = false;
      if (task.emited) rec.partSent = true;
    }
  }

  function reconcileTurns(turns: readonly TurnGroup[]): { textChanged: boolean; orderChanged: boolean } {
    let textChanged = false;
    const nextIds: string[] = [];
    const seen = new Set<string>();
    for (const turn of turns) {
      nextIds.push(turn.id);
      seen.add(turn.id);
      let rec = records.get(turn.id);
      if (!rec) {
        rec = {
          id: turn.id,
          version: null,
          submittedEntries: null,
          submittedHasParts: false,
          clean: false,
          partSent: false,
          task: null,
        };
        records.set(turn.id, rec);
      } else if (rec.task !== null) {
        if (rec.version === turn) continue;
        cancelRecordTask(rec);
        textChanged = true;
      } else if (rec.clean && rec.version === turn) {
        continue;
      }
      if (rec.task !== null) continue;

      const base = rec.submittedEntries;
      const canAppend = base !== null && !rec.partSent && isEntryPrefix(base, turn.entries);
      if (canAppend && base !== null && base.length === turn.entries.length) {
        // 条目引用完全相同，只是 TurnGroup 外壳变了：文本没变，不必重送。
        rec.version = turn;
        rec.submittedEntries = turn.entries;
        rec.clean = true;
        continue;
      }
      const task = createTask(turn, rec, canAppend);
      rec.version = turn;
      rec.clean = false;
      rec.task = task;
      tasks.push(task);
      textChanged = true;
    }

    const drops: string[] = [];
    for (const [id, rec] of Array.from(records.entries())) {
      if (seen.has(id)) continue;
      cancelRecordTask(rec);
      records.delete(id);
      matchedIds.delete(id);
      drops.push(id);
    }
    if (drops.length > 0) {
      for (const id of drops) queuedDrops.push(id);
    }
    const orderChanged = !sameStringList(order, nextIds);
    if (orderChanged) order = nextIds;
    return { textChanged, orderChanged };
  }

  function completeTask(task: ExtractionTask): void {
    const rec = records.get(task.id);
    if (!rec || rec.task !== task) return;
    rec.task = null;
    rec.version = task.turn;
    rec.submittedEntries = task.entries;
    rec.submittedHasParts = task.hasAnyPart;
    rec.clean = true;
    rec.partSent = false;
  }

  function applyEngineOperation(op: TurnSearchWorkerRequest): void {
    if (!engine) return;
    if (op.kind === "reset") {
      engine.reset();
    } else if (op.kind === "drop") {
      engine.drop(op.ids);
    } else if (op.kind === "turn") {
      engine.push(op.id, op.text, op.first, op.last);
    }
  }

  function stopWorker(): void {
    const current = worker;
    worker = null;
    if (mode === "worker") mode = "none";
    if (!current) return;
    current.onmessage = null;
    current.onmessageerror = null;
    current.onerror = null;
    try {
      current.terminate();
    } catch {
      // 已停止的 Worker 无需处理。
    }
  }

  function onWorkerMessage(event: { data: TurnSearchWorkerResponse }): void {
    if (disposed || mode !== "worker") return;
    const reply = event?.data;
    if (!reply || reply.kind !== "result") return;
    if (reply.token !== activeToken || reply.token !== sentToken) return;
    if (!searchPending || hasPendingTasks()) return;
    if (currentTerm && reply.term !== currentTerm) return;
    clearWatchdog();
    matchedIds = new Set(reply.ids);
    searchPending = false;
    notificy();
  }

  function workerFailed(): void {
    if (disposed) return;
    if (options.workerHealth) options.workerHealth.failed = true;
    if (mode === "local" && engine) return;
    activateLocal();
  }

  function ensureTransport(): "worker" | "local" {
    if (mode === "local" && engine) return "local";
    if (mode === "worker" && worker) return "worker";
    const health = options.workerHealth;
    if (!options.startWorker || (health && health.failed)) {
      if (health) health.failed = true;
      if (mode !== "local" || !engine) activateLocal();
      return "local";
    }
    try {
      const created = options.startWorker();
      worker = created;
      created.onmessage = onWorkerMessage;
      created.onmessageerror = () => workerFailed();
      created.onerror = (event) => {
        if (event && typeof event.preventDefault === "function") event.preventDefault();
        workerFailed();
      };
      mode = "worker";
      return "worker";
    } catch {
      if (health) health.failed = true;
      worker = null;
      activateLocal();
      return "local";
    }
  }

  function dispatch(op: TurnSearchWorkerRequest): boolean {
    const before = mode;
    const transport = ensureTransport();
    if (transport === "local") {
      if (before !== "local") return false; // 刚回退重建：旧任务的分块已作废
      applyEngineOperation(op);
      return true;
    }
    try {
      worker!.postMessage(op);
      return true;
    } catch {
      if (options.workerHealth) options.workerHealth.failed = true;
      workerFailed();
      return false;
    }
  }

  function flushQueuedDrops(): boolean {
    if (queuedDrops.length === 0) return true;
    const ids = queuedDrops;
    queuedDrops = [];
    return dispatch({ kind: "drop", ids });
  }

  function activateLocal(): void {
    if (disposed) return;
    stopWorker();
    mode = "local";
    engine = createTurnSearchEngine();
    abortExtraction();
    records.clear();
    order = [];
    queuedDrops = [];
    const changes = reconcileTurns(currentTurns);
    if (changes.textChanged) {
      // 任务队列已重建；由后续分片送出。
    }
    if (!enabled || !currentTerm || order.length === 0) {
      invalidateClear();
    } else {
      invalidateSearch();
      if (tasks.length > 0) ensureExtractionTimer();
      else scheduleSearch(0);
    }
    notificy();
  }

  function emittBuffer(task: ExtractionTask, last: boolean): boolean {
    const first = task.first && !task.emited;
    task.emited = true;
    const text = task.buffer;
    task.buffer = "";
    return dispatch({ kind: "turn", id: task.id, text, first, last });
  }

  function processTaskSlice(task: ExtractionTask, start: number): void {
    while (task.entryIndex < task.entries.length) {
      if (!task.currentParts) {
        task.currentParts = extractTurnSearchEntryParts(task.entries[task.entryIndex]);
        task.partIndex = 0;
        task.partOffset = 0;
      }
      const parts = task.currentParts;
      while (task.partIndex < parts.length) {
        const part = parts[task.partIndex];
        if (task.partOffset === 0) {
          // 开始新片段：先补片段间的换行分隔；空片段也占一个分隔位。
          if (task.needSeparator) {
            task.buffer += "\n";
            task.needSeparator = false;
          }
          task.hasAnyPart = true;
        }
        if (!part) {
          task.partIndex += 1;
          task.partOffset = 0;
          task.needSeparator = true;
          if (task.buffer.length >= chunckSize) {
            if (!emittBuffer(task, false)) return;
          }
          if (now() - start >= sliceBudgetMs) return;
          continue;
        }
        while (task.partOffset < part.length) {
          const room = chunckSize - task.buffer.length;
          const take = Math.min(room, part.length - task.partOffset);
          if (take > 0) {
            task.buffer += part.slice(task.partOffset, task.partOffset + take);
            task.partOffset += take;
          }
          if (task.buffer.length >= chunckSize) {
            if (!emittBuffer(task, false)) return;
            if (now() - start >= sliceBudgetMs) return;
          }
        }
        task.partIndex += 1;
        task.partOffset = 0;
        task.needSeparator = true;
        if (now() - start >= sliceBudgetMs) return;
      }
      task.currentParts = null;
      task.entryIndex += 1;
      if (now() - start >= sliceBudgetMs) return;
    }
    // 每个任务都必须发送带 last 的收尾消息；全量替换的空文本也借此清空旧索引。
    if (!emittBuffer(task, true)) return;
    task.done = true;
  }

  function ensureExtractionTimer(): void {
    if (extractionTimer !== null || disposed) return;
    extractionTimer = scheduleTimer(() => {
      extractionTimer = null;
      runExtractionSlice();
    }, 0);
  }

  function runExtractionSlice(): void {
    if (disposed || !enabled || !currentTerm) return;
    if (tasks.length > 0 && !flushQueuedDrops()) return;
    const start = now();
    while (tasks.length > 0) {
      const task = tasks[0];
      const rec = records.get(task.id);
      if (!rec || rec.task !== task) {
        tasks.shift();
        continue;
      }
      processTaskSlice(task, start);
      const after = records.get(task.id);
      if (!after || after.task !== task) {
        // 发送中回退到本地路径会重建任务队列；旧任务到此为止。
        return;
      }
      if (!task.done) {
        if (now() - start >= sliceBudgetMs) break;
        continue;
      }
      tasks.shift();
      completeTask(task);
      if (now() - start >= sliceBudgetMs) break;
    }
    if (tasks.length > 0) {
      ensureExtractionTimer();
      return;
    }
    if (enabled && currentTerm && order.length > 0 && searchPending && !searchInFlight()) {
      scheduleSearch(0);
    }
  }

  function searchInFlight(): boolean {
    if (sentToken !== 0 && sentToken === activeToken) return true;
    return localScan !== null && localScan.token === activeToken;
  }

  function runLocalScanSlice(scan: LocalScan): void {
    scan.timer = null;
    if (disposed || localScan !== scan || !enabled || !engine) return;
    if (scan.token !== activeToken || !searchPending) {
      if (localScan === scan) localScan = null;
      return;
    }
    const start = now();
    while (scan.cursor < scan.ids.length) {
      const id = scan.ids[scan.cursor];
      scan.cursor += 1;
      if (engine.includes(id, scan.term)) scan.matched.push(id);
      if (now() - start >= sliceBudgetMs) break;
    }
    if (scan.cursor < scan.ids.length) {
      scan.timer = scheduleTimer(() => runLocalScanSlice(scan), 0);
      return;
    }
    if (localScan === scan) localScan = null;
    if (scan.token !== activeToken || !searchPending) return;
    matchedIds = new Set(scan.matched);
    searchPending = false;
    sentToken = activeToken;
    notificy();
  }

  function startLocalScan(token: number, term: string): void {
    cancelLocalScan();
    if (!engine || token !== activeToken || !searchPending) return;
    const scan: LocalScan = {
      token,
      term,
      ids: engine.allIds(),
      cursor: 0,
      matched: [],
      timer: null,
    };
    localScan = scan;
    runLocalScanSlice(scan);
  }

  function armWatchdog(token: number): void {
    clearWatchdog();
    const timer = scheduleTimer(() => {
      watchdog = null;
      if (disposed || token !== activeToken || token !== sentToken || !searchPending || mode !== "worker") return;
      workerFailed();
    }, workerTimeoutMs);
    watchdog = { token, timer };
  }

  function scheduleSearch(delayMs: number): void {
    clearSearchTimer();
    searchTimer = scheduleTimer(() => {
      searchTimer = null;
      runSearch();
    }, Math.max(0, delayMs));
  }

  function runSearch(): void {
    if (disposed || !enabled || !currentTerm || !searchPending) return;
    if (tasks.length > 0) {
      ensureExtractionTimer();
      return;
    }
    if (order.length === 0) {
      invalidateClear();
      notificy();
      return;
    }
    if (!flushQueuedDrops()) return;
    const transport = ensureTransport();
    if (tasks.length > 0) {
      // Worker 创建失败回退后需重新送索引。
      ensureExtractionTimer();
      return;
    }
    if (transport === "local") {
      if (engine) startLocalScan(activeToken, currentTerm);
      return;
    }
    if (!worker) return;
    if (sentToken === activeToken) return;
    const tokenForSearch = activeToken;
    const termForSearch = currentTerm;
    sentToken = tokenForSearch;
    try {
      worker.postMessage({ kind: "search", term: termForSearch, token: tokenForSearch });
    } catch {
      workerFailed();
      return;
    }
    armWatchdog(tokenForSearch);
  }

  function hardReset(): void {
    abortExtraction();
    invalidateClear();
    stopWorker();
    mode = !options.startWorker || options.workerHealth?.failed ? "local" : "none";
    engine = mode === "local" ? createTurnSearchEngine() : null;
    records.clear();
    order = [];
    queuedDrops = [];
    matchedIds = new Set();
    currentTurns = [];
    enabled = false;
  }

  function update(
    turns: TurnGroup[],
    termText: string,
    nextEnabled: boolean,
    sessionId?: string
  ): TurnSearchResult {
    revision += 1;
    disposed = false;
    lastArguments = { turns, term: termText, enabled: nextEnabled, sessionId };
    const normalized = termText.trim().toLowerCase();
    const sessionChanged = hasSession && sessionId !== currentSessionId;
    hasSession = true;
    currentSessionId = sessionId;
    currentTurns = turns;

    if (!nextEnabled) {
      hardReset();
      currentTerm = normalized;
      lastDelivered = snapshot();
      return lastDelivered;
    }

    if (sessionChanged) hardReset();
    const termChanged = normalized !== currentTerm;
    enabled = true;
    currentTerm = normalized;

    if (!currentTerm) {
      // 无关键词：不查找也不等待 Worker；保留已完成的索引，便于退格后快速重查。
      abortExtraction();
      invalidateClear();
      matchedIds = new Set();
      lastDelivered = snapshot();
      return lastDelivered;
    }

    // 渲染阶段调用：这里只更新状态并排队定时器，不触发 onChange。
    const changes = reconcileTurns(turns);
    if (termChanged) matchedIds.clear();
    if (termChanged || changes.textChanged) invalidateSearch();

    if (order.length === 0) {
      abortExtraction();
      invalidateClear();
      matchedIds.clear();
      lastDelivered = snapshot();
      return lastDelivered;
    }

    if (tasks.length > 0) {
      ensureExtractionTimer();
    } else if (searchPending && !searchInFlight() && searchTimer === null) {
      scheduleSearch(termChanged ? debounceMs : 0);
    }

    lastDelivered = snapshot();
    return lastDelivered;
  }

  function dispose(): void {
    if (disposed) return;
    hardReset();
    disposed = true;
  }

  function resumse(): TurnSearchResult {
    if (!disposed) return snapshot();
    disposed = false;
    if (!lastArguments) return snapshot();
    const args = lastArguments;
    return update(args.turns, args.term, args.enabled, args.sessionId);
  }

  return {
    update,
    dispose,
    resumse,
    isDisposed: (): boolean => disposed,
    revision: (): number => revision,
  };
}

export type TurnSearchController = ReturnType<typeof createTurnSearchController>;
