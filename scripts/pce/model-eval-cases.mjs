import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const before = (commit, path) => execFileSync('git', ['show', commit + '^:' + path], {
  cwd: repo, encoding: 'utf8', windowsHide: true,
});

const tests = (imports, body) => [
  "import assert from 'node:assert/strict';",
  "import { test } from 'node:test';",
  imports,
  body,
  '',
].join('\n');
const lines = (...parts) => parts.join('\n') + '\n';

export const modelEvalCases = [
  {
    id: 'config-merge',
    group: 'round2',
    task: '实现配置合并：只递归合并 plain object。对象值递归合并，数组整体替换，null 和 undefined 覆盖旧值。不能修改任一输入对象。不要修改公开测试。',
    files: {
      'merge.mjs': lines('export function mergeConfig(base, input) {', '  return { ...base, ...input };', '}'),
    },
    test: tests("import { mergeConfig } from './merge.mjs';", lines(
      "test('nested values are merged', () => {",
      "  assert.deepEqual(mergeConfig({ editor: { theme: 'dark', fontSize: 14 }, name: 'app' },",
      "    { editor: { fontSize: 16 } }), { editor: { theme: 'dark', fontSize: 16 }, name: 'app' });",
      '});',
    )),
    hidden: tests("import { mergeConfig } from './merge.mjs';", lines(
      "test('arrays replace, null and undefined override, and sources stay unchanged', () => {",
      "  const base = { editor: { theme: 'dark', plugins: ['a', 'b'] }, nullable: 1, keep: 4 };",
      "  const input = { editor: { plugins: ['c'] }, nullable: null, keep: undefined };",
      '  const result = mergeConfig(base, input);',
      "  assert.deepEqual(result.editor, { theme: 'dark', plugins: ['c'] });",
      '  assert.equal(result.nullable, null);',
      '  assert.equal(result.keep, undefined);',
      "  assert.deepEqual(base, { editor: { theme: 'dark', plugins: ['a', 'b'] }, nullable: 1, keep: 4 });",
      "  assert.deepEqual(input, { editor: { plugins: ['c'] }, nullable: null, keep: undefined });",
      '});',
    )),
  },
  {
    id: 'csv-quotes',
    group: 'round2',
    task: '修复单条 CSV 记录的解析，支持逗号、双引号字段、双引号转义、可选的记录末尾 CRLF、引号内换行和末尾空字段。引号未闭合、未加引号字段中出现引号，或闭合引号后存在字段分隔符以外的字符（末尾 CRLF 除外）时抛出异常。不要修改公开测试。',
    files: {
      'parse.mjs': lines('export function parseRow(line) {', '  return line.split(\',\');', '}'),
    },
    test: tests("import { parseRow } from './parse.mjs';", lines(
      "test('quoted comma stays inside its field', () => {",
      "  assert.deepEqual(parseRow('42,\"North, West\",active'), ['42', 'North, West', 'active']);",
      '});',
    )),
    hidden: tests("import { parseRow } from './parse.mjs';", lines(
      "test('quotes and empty fields are preserved', () => {",
      "  assert.deepEqual(parseRow('42,\"North, \"\"West\"\"\",'), ['42', 'North, \"West\"', '']);",
      "  assert.deepEqual(parseRow('a,,\"b\\r\\nc\",'), ['a', '', 'b\\r\\nc', '']);",
      "  assert.deepEqual(parseRow('a,\"\",\\r\\n'), ['a', '', '']);",
      '});',
      "test('malformed quoting is rejected', () => {",
      "  assert.throws(() => parseRow('42,\"North\"west,active'));",
      "  assert.throws(() => parseRow('42,\"North,active'));",
      '});',
    )),
  },
  {
    id: 'retry-backoff',
    group: 'round2',
    task: '修复 retryDelay。attempt 是整数，负数按 0 处理。返回 baseMs * 2^attempt 与 maxMs 的较小值。baseMs 和 maxMs 是有限正数，默认 100 和 800。保留导出接口，不要修改公开测试。',
    files: {
      'backoff.mjs': lines('export function retryDelay(attempt, baseMs = 100, maxMs = 800) {', '  return attempt * baseMs;', '}'),
    },
    test: tests("import { retryDelay } from './backoff.mjs';", "test('attempt zero uses base delay', () => assert.equal(retryDelay(0), 100));\n"),
    hidden: tests("import { retryDelay } from './backoff.mjs';", lines(
      "test('delay doubles and caps', () => {",
      '  for (const [attempt, expected] of [[0, 100], [1, 200], [2, 400], [3, 800], [4, 800], [-2, 100]]) assert.equal(retryDelay(attempt), expected);',
      '  assert.equal(retryDelay(3, 50, 300), 300);',
      '  assert.ok(Number.isFinite(retryDelay(Number.MAX_SAFE_INTEGER)));',
      '});',
    )),
  },
  {
    id: 'snapshot-generation',
    group: 'round2',
    task: '实现异步快照的 generation 保护。每个 sessionId 在发起 load 时独立推进 generation。load 完成时，只有该会话最新请求且仍为当前会话才可以调用 setCurrent。request 参数保留在接口中，它不参与排序。不要修改公开测试。',
    files: {
      'snapshot.mjs': lines('const sequence = new Map();', '', 'export async function applySnapshot(sessionId, request, load, getCurrent, setCurrent) {', '  const loaded = await load();', '  if (getCurrent()?.sessionId === sessionId) setCurrent(loaded);', '  return true;', '}'),
    },
    test: tests("import { applySnapshot } from './snapshot.mjs';", lines(
      "test('matching snapshot can be applied', async () => {",
      "  let current = { sessionId: 'a', messages: ['old'] };",
      "  await applySnapshot('a', 1, async () => ({ sessionId: 'a', messages: ['new'] }), () => current, loaded => { current = loaded; });",
      "  assert.deepEqual(current.messages, ['new']);",
      '});',
    )),
    hidden: tests("import { applySnapshot } from './snapshot.mjs';", lines(
      "test('old request cannot replace newer snapshot', async () => {",
      "  let current = { sessionId: 'a', messages: [] };",
      '  let releaseOld;',
      "  const old = applySnapshot('a', 1, () => new Promise(resolve => { releaseOld = resolve; }), () => current, loaded => { current = loaded; });",
      "  await applySnapshot('a', 1, async () => ({ sessionId: 'a', messages: ['new turn'] }), () => current, loaded => { current = loaded; });",
      "  releaseOld({ sessionId: 'a', messages: ['stale turn'] });",
      '  await old;',
      "  assert.deepEqual(current.messages, ['new turn']);",
      '});',
      "test('old session cannot update newly active session', async () => {",
      "  let current = { sessionId: 'a', messages: ['a'] };",
      "  await applySnapshot('a', 1, async () => {",
      "    current = { sessionId: 'b', messages: ['b'] };",
      "    return { sessionId: 'a', messages: ['stale'] };",
      "  }, () => current, loaded => { current = loaded; });",
      "  assert.deepEqual(current, { sessionId: 'b', messages: ['b'] });",
      '});',
      "test('another session does not supersede the active session request', async () => {",
      "  let current = { sessionId: 'a', messages: [] };",
      "  const read = () => current;",
      "  const write = loaded => { current = loaded; };",
      "  const pending = applySnapshot('a', 1, async () => ({ sessionId: 'a', messages: ['fresh'] }), read, write);",
      "  await Promise.all([pending, applySnapshot('b', 1, async () => ({ sessionId: 'b', messages: [] }), read, write)]);",
      "  assert.deepEqual(current, { sessionId: 'a', messages: ['fresh'] });",
      '});',
    )),
  },
  {
    id: 'basis-points',
    task: '修复百分比显示。输入是整数基点，125 表示 1.25%。输出最多保留两位小数，去掉无意义的尾零，并保留负号。只修改实现。',
    files: {
      'percent.mjs': `export function formatPercent(basisPoints) {
  return Math.round(basisPoints / 100) + '%';
}
`,
    },
    test: tests("import { formatPercent } from './percent.mjs';",
      "test('fractional rate', () => assert.equal(formatPercent(125), '1.25%'));"),
    hidden: tests("import { formatPercent } from './percent.mjs';", `test('negative and whole rates', () => {
  for (const [input, expected] of [[-1, '-0.01%'], [0, '0%'], [120, '1.2%'], [300, '3%'], [-301, '-3.01%']]) {
    assert.equal(formatPercent(input), expected);
  }
});`),
  },
  {
    id: 'cache-isolation',
    task: '修复请求缓存。同一个用户 ID 在不同组织下应各自加载，各自命中缓存，组织 ID 和用户 ID 都可能包含冒号。保留现有 API，只修改实现。',
    files: {
      'cache.mjs': `const cache = new Map();

export function getUser(orgId, userId, load) {
  if (!cache.has(userId)) cache.set(userId, load(orgId, userId));
  return cache.get(userId);
}
`,
    },
    test: tests("import { getUser } from './cache.mjs';", `test('same user in different organizations', () => {
  const load = (org, user) => ({ org, user });
  assert.equal(getUser('foo', 'u1', load).org, 'foo');
  assert.equal(getUser('bar', 'u1', load).org, 'bar');
});`),
    hidden: tests("import { getUser } from './cache.mjs';", `test('ambiguous delimiters do not collide', () => {
  let calls = 0;
  const load = () => ++calls;
  assert.equal(getUser('a:b', 'c', load), 1);
  assert.equal(getUser('a', 'b:c', load), 2);
  assert.equal(getUser('a:b', 'c', load), 1);
  assert.equal(calls, 2);
});`),
  },
  {
    id: 'pagination',
    task: '修复分页。页码从 1 开始，超过最后一页返回空列表。返回的 totalPages 应反映全量，即使请求越界也要返回正确的 totalPages。其他行为保持原样，只修改实现。',
    files: {
      'page.mjs': `export function paginate(items, page, size) {
  const start = (page - 1) * size;
  const results = items.slice(start, start + size);
  return { results, totalPages: Math.floor(items.length / size) };
}
`,
    },
    test: tests("import { paginate } from './page.mjs';", `test('the final partial page counts', () => {
  assert.deepEqual(paginate([1, 2, 3], 2, 2), { results: [3], totalPages: 2 });
});`),
    hidden: tests("import { paginate } from './page.mjs';", `test('out of range, exact fit, and empty list', () => {
  assert.deepEqual(paginate([1, 2, 3], 3, 2), { results: [], totalPages: 2 });
  assert.deepEqual(paginate([1, 2, 3, 4], 1, 2), { results: [1, 2], totalPages: 2 });
  assert.deepEqual(paginate([], 1, 2), { results: [], totalPages: 0 });
});`),
  },
  {
    id: 'timeout-config',
    task: '修复两处超时配置。配置字段 timeoutSeconds 用秒，调度器和批处理的返回值用毫秒。0 表示禁用超时，未配置时为 30 秒。只修改实现，并保留导出的接口。',
    files: {
      'config.mjs': `export function timeoutMs(settings) {
  return (settings.timeoutSeconds || 30) * 1000;
}
`,
      'scheduler.mjs': `import { timeoutMs } from './config.mjs';

export function schedule(settings) {
  return { delay: timeoutMs(settings) };
}
`,
      'batch.mjs': `export function batch(settings) {
  return { delay: settings.timeoutSeconds || 30000 };
}
`,
    },
    test: tests("import { batch } from './batch.mjs';", `test('batch converts seconds to milliseconds', () => {
  assert.equal(batch({ timeoutSeconds: 5 }).delay, 5000);
});`),
    hidden: tests(`import { batch } from './batch.mjs';
import { schedule } from './scheduler.mjs';`, `test('both entry points support zero and defaults', () => {
  for (const run of [batch, schedule]) {
    assert.equal(run({}).delay, 30000);
    assert.equal(run({ timeoutSeconds: 0 }).delay, 0);
    assert.equal(run({ timeoutSeconds: 2.5 }).delay, 2500);
  }
});`),
  },
  {
    id: 'thinking-update-race',
    task: '修复会话模型状态中的异步竞态。推理级别更新返回前，如果同一会话切换了模型，应在当前模型上应用新的推理级别，且偏好仍记录发起更新时的模型。切换到别的会话后仍应丢弃旧结果。只修改实现。',
    files: () => ({
      'sessionModelActions.ts': before('6de608cbdedb0709d4755fcb768bdea6033955d4', 'src/stores/sessionModelActions.ts'),
    }),
    test: tests("import { createSessionModelActions } from './sessionModelActions.ts';", `
test('a pending thinking change preserves the latest model in the same session', async () => {
  let current = { sessionId: 'one', activeProvider: 'p1', activeModelId: 'm1', thinkingLevel: 'low' };
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const preferences = [];
  const actions = createSessionModelActions({
    api: { agentSetThinking: () => pending },
    getCurrent: () => current,
    setCurrentModel: (sessionId, model) => { current = { ...current, sessionId, ...model }; },
    setLastModelChoice: (...choice) => preferences.push(choice),
  });
  const change = actions.setThinkingLevel('high');
  current = { ...current, activeProvider: 'p2', activeModelId: 'm2' };
  release();
  await change;
  assert.deepEqual(current, { sessionId: 'one', activeProvider: 'p2', activeModelId: 'm2', thinkingLevel: 'high' });
  assert.deepEqual(preferences, [['p1', 'm1', 'high']]);
});`),
    hidden: tests("import { createSessionModelActions } from './sessionModelActions.ts';", `
test('results from the old session are discarded', async () => {
  let current = { sessionId: 'one', activeProvider: 'p', activeModelId: 'm', thinkingLevel: 'low' };
  const writes = [];
  const actions = createSessionModelActions({
    api: { agentSetThinking: async () => {} },
    getCurrent: () => current,
    setCurrentModel: (...args) => writes.push(args),
    setLastModelChoice: (...args) => writes.push(args),
  });
  const change = actions.setThinkingLevel('high');
  current = { ...current, sessionId: 'two' };
  await change;
  assert.deepEqual(writes, []);
});`),
  },
  {
    id: 'context-usage-override',
    task: '修复会话上下文读数。给 applyContextUsage 增加可选的第三个参数 contextTokens。提供时用它做窗口占用和分项计算，原始 usage 仍用于累计计费用量；没传第三个参数时保留原有计算方式。只修改实现。',
    files: () => ({
      'contextStats.ts': before('df5758e4903867f83a8aa0e521b0d54e5043549c', 'src/lib/contextStats.ts'),
    }),
    test: tests("import { applyContextUsage } from './contextStats.ts';", `
test('the displayed context respects the supplied estimate', () => {
  const stats = { estimatedTokens: 32000, contextWindow: 272000, usageRatio: 32 / 272 };
  const usage = { input: 882, output: 42, cacheRead: 272952, cacheWrite: 0 };
  const after = applyContextUsage(stats, usage, 32042);
  assert.equal(after.estimatedTokens, 32042);
  assert.equal(after.usageRatio, 32042 / 272000);
  assert.equal(after.cacheReadTokens, 272952);
});`),
    hidden: tests("import { applyContextUsage } from './contextStats.ts';", `
test('the override bounds the breakdown and the old path still uses usage', () => {
  const stats = { estimatedTokens: 400, contextWindow: 1000, systemPromptTokens: 90, toolsTokens: 60, cacheReadTokens: 25 };
  const usage = { input: 40, output: 10, cacheRead: 150, cacheWrite: 0 };
  const after = applyContextUsage(stats, usage, 120);
  assert.deepEqual([after.systemPromptTokens, after.toolsTokens, after.messagesTokens], [90, 30, 0]);
  assert.equal(after.cacheReadTokens, 175);
  assert.equal(applyContextUsage(stats, usage).estimatedTokens, 200);
});`),
  },
  {
    id: 'retryable-prompt',
    group: 'round2',
    task: '修复失败运行的重试判定。从活动分支尾部向前查找，跳过非消息和带 source 的条目，允许跨过 stopReason 为 error 的 assistant 残片以及全部配对的 toolCall/toolResult 往返。遇到第一条未跳过的 user 时，只有该消息是真实用户输入且其后的工具调用全部配对，才返回它。pending-* 和以 <goal_continue>、<background_job_completed> 开头的内部续接消息都不能作为重试目标。未配对调用、孤儿结果或正常 assistant 最终回复会阻止重试。保留导出 API，只修改实现。',
    files: {
      'chatTurns.mjs': `export function lastRetryablePromptEntry(entries) {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry.kind !== 'message') continue;
    if (entry.message.role !== 'user') return null;
    if (entry.source) continue;
    const text = entry.message.content.filter(part => part.type === 'text')
      .map(part => part.text).join('\\n').trim();
    if (text.startsWith('<goal_continue') || text.startsWith('<background_job_completed')) continue;
    return entry;
  }
  return null;
}
`,
    },
    test: tests("import { lastRetryablePromptEntry } from './chatTurns.mjs';", `
test('an assistant error fragment leaves the real user prompt retryable', () => {
  const user = { kind: 'message', id: 'u1', message: { role: 'user', content: [{ type: 'text', text: 'fix it' }] } };
  const error = { kind: 'message', id: 'a1', message: { role: 'assistant', stopReason: 'error', content: [{ type: 'text', text: 'failed' }] } };
  assert.equal(lastRetryablePromptEntry([user, error]), user);
});`),
    hidden: tests("import { lastRetryablePromptEntry } from './chatTurns.mjs';", `
const user = text => ({ kind: 'message', id: 'u1', message: { role: 'user', content: [{ type: 'text', text }] } });
const assistant = (stopReason, toolCalls = []) => ({ kind: 'message', id: 'a1', message: { role: 'assistant', stopReason, content: toolCalls.map(id => ({ type: 'toolCall', id })) } });
const result = toolCallId => ({ kind: 'message', id: 'r-' + toolCallId, message: { role: 'toolResult', toolCallId } });

test('complete tool calls and error fragments remain retryable', () => {
  assert.equal(lastRetryablePromptEntry([user('fix'), assistant('error')]).id, 'u1');
  assert.equal(lastRetryablePromptEntry([user('fix'), assistant('toolUse', ['a', 'b']), result('b'), result('a')]).id, 'u1');
});
test('unpaired calls, orphan results, and normal assistant text are not retryable', () => {
  assert.equal(lastRetryablePromptEntry([user('fix'), assistant('toolUse', ['a']), result('b')]), null);
  assert.equal(lastRetryablePromptEntry([user('fix'), result('orphan')]), null);
  assert.equal(lastRetryablePromptEntry([user('fix'), assistant('stop')]), null);
});
test('internal, pending, and sourced entries are skipped or rejected', () => {
  const previous = { ...user('previous'), id: 'u0' };
  const latest = user('latest');
  assert.equal(lastRetryablePromptEntry([previous, assistant('error'), latest]), latest);
  assert.equal(lastRetryablePromptEntry([previous, user('<goal_continue id="x">continue</goal_continue>')]), null);
  assert.equal(lastRetryablePromptEntry([previous, user('<background_job_completed>finished</background_job_completed>')]), null);
  assert.equal(lastRetryablePromptEntry([previous, { ...latest, id: 'pending-1' }]), null);
  assert.equal(lastRetryablePromptEntry([latest, { ...assistant('stop'), source: 'command' }, { kind: 'status' }]), latest);
});`),
  },
];

