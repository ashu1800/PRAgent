/**
 * Logical message revision lineage tracking (`Option A` from development plan).
 * Keeps track of fork/edit/retract/rerun relationships across `sessionPath`s in
 * localStorage so superseded old branches can be collapsed from the sidebar while
 * staying browsable and restorable from each message's Revision History modal.
 */

export interface RevisionRecord {
  sessionId: string;
  sessionPath: string;
  title: string;
  parentSessionPath: string;
  parentEntryId: string;
  kind: "edit" | "retract" | "rerun" | "delete";
  createdAt: number;
}

interface RevisionState {
  records: RevisionRecord[];
  supersededPaths: string[];
}

const STORAGE_KEY = "pragent-revision-lineage-v1";
const MAX_REVISION_RECORDS = 300;
let cachedState: RevisionState | null = null;

function rebuildSupersededPaths(records: RevisionRecord[], existing: string[]): string[] {
  const fromRecords = new Set<string>();
  for (const r of records) {
    if (r.parentSessionPath && r.parentSessionPath !== r.sessionPath) {
      fromRecords.add(r.parentSessionPath);
    }
  }
  // Keep record-backed parents first so retained records never lose their superseded marker.
  const extras = existing.filter((p) => !fromRecords.has(p));
  const remaining = Math.max(0, MAX_REVISION_RECORDS - fromRecords.size);
  return [...fromRecords, ...extras.slice(-remaining)];
}

function loadState(): RevisionState {
  if (cachedState) return cachedState;
  if (typeof localStorage === "undefined") {
    return { records: [], supersededPaths: [] };
  }
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      cachedState = { records: [], supersededPaths: [] };
      return cachedState;
    }
    const parsed = JSON.parse(raw) as Partial<RevisionState>;
    const records = Array.isArray(parsed.records) ? parsed.records.slice(-MAX_REVISION_RECORDS) : [];
    const rawSuperseded = Array.isArray(parsed.supersededPaths) ? parsed.supersededPaths : [];
    cachedState = {
      records,
      supersededPaths: rebuildSupersededPaths(records, rawSuperseded),
    };
    return cachedState;
  } catch {
    cachedState = { records: [], supersededPaths: [] };
    return cachedState;
  }
}

function saveState(state: RevisionState): void {
  cachedState = state;
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota errors
  }
}

export function recordRevision(record: RevisionRecord): void {
  const state = loadState();
  const nextRecords = state.records
    .filter((r) => r.sessionPath !== record.sessionPath)
    .concat(record)
    .slice(-MAX_REVISION_RECORDS);
  const nextSuperseded = rebuildSupersededPaths(
    nextRecords,
    record.parentSessionPath && record.parentSessionPath !== record.sessionPath
      ? [...state.supersededPaths, record.parentSessionPath]
      : state.supersededPaths
  );
  saveState({
    records: nextRecords,
    supersededPaths: nextSuperseded,
  });
}

export function isSupersededSessionPath(sessionPath: string): boolean {
  return loadState().supersededPaths.includes(sessionPath);
}

export function getRevisionChain(sessionPath: string): RevisionRecord[] {
  const { records } = loadState();
  const byPath = new Map<string, RevisionRecord>();
  const childrenByParent = new Map<string, RevisionRecord[]>();
  for (const r of records) {
    byPath.set(r.sessionPath, r);
    const list = childrenByParent.get(r.parentSessionPath) ?? [];
    list.push(r);
    childrenByParent.set(r.parentSessionPath, list);
  }

  // Walk upward to root ancestor path
  let rootPath = sessionPath;
  const visited = new Set<string>([rootPath]);
  while (byPath.has(rootPath)) {
    const parent = byPath.get(rootPath)!.parentSessionPath;
    if (!parent || visited.has(parent)) break;
    visited.add(parent);
    rootPath = parent;
  }

  // BFS downward to collect the full revision family
  const chain: RevisionRecord[] = [];
  const queue = [rootPath];
  const seen = new Set<string>([rootPath]);
  while (queue.length > 0) {
    const cur = queue.shift()!;
    const rec = byPath.get(cur);
    if (rec) chain.push(rec);
    for (const child of childrenByParent.get(cur) ?? []) {
      if (!seen.has(child.sessionPath)) {
        seen.add(child.sessionPath);
        queue.push(child.sessionPath);
      }
    }
  }

  // Include root placeholder if it has child revisions
  if (chain.length > 0 && !byPath.has(rootPath)) {
    chain.unshift({
      sessionId: "",
      sessionPath: rootPath,
      title: "Original Revision",
      parentSessionPath: "",
      parentEntryId: "",
      kind: "edit",
      createdAt: Math.max(0, chain[0].createdAt - 1),
    });
  }

  return chain.sort((a, b) => a.createdAt - b.createdAt);
}
