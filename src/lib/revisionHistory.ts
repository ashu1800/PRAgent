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

function loadState(): RevisionState {
  if (typeof localStorage === "undefined") {
    return { records: [], supersededPaths: [] };
  }
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { records: [], supersededPaths: [] };
    const parsed = JSON.parse(raw) as Partial<RevisionState>;
    return {
      records: Array.isArray(parsed.records) ? parsed.records.slice(-300) : [],
      supersededPaths: Array.isArray(parsed.supersededPaths)
        ? parsed.supersededPaths.slice(-300)
        : [],
    };
  } catch {
    return { records: [], supersededPaths: [] };
  }
}

function saveState(state: RevisionState): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota errors
  }
}

export function recordRevision(record: RevisionRecord): void {
  const state = loadState();
  const nextRecords = state.records.filter((r) => r.sessionPath !== record.sessionPath);
  nextRecords.push(record);
  const supersededSet = new Set(state.supersededPaths);
  if (record.parentSessionPath && record.parentSessionPath !== record.sessionPath) {
    supersededSet.add(record.parentSessionPath);
  }
  saveState({
    records: nextRecords.slice(-300),
    supersededPaths: [...supersededSet].slice(-300),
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
