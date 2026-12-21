import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { refactorCases } from './refactor-cases.mjs';

const { values } = parseArgs({ options: {
  'ast-grep': { type: 'string' }, cli: { type: 'string' }, case: { type: 'string' },
  group: { type: 'string' }, json: { type: 'boolean' }, tsserver: { type: 'string' },
} });
const cli = resolve(values.cli ?? `src-tauri/target/debug/pragent-cli${process.platform === 'win32' ? '.exe' : ''}`);
const selected = refactorCases.filter(t => (!values.case || t.id === values.case)
  && (!values.group || t.id.startsWith(`${values.group}-`)));
assert.ok(selected.length > 0, '没有匹配的重构评测任务');
assert.ok(existsSync(cli), `找不到 CLI：${cli}`);

const needs = new Set(selected.flatMap(test => test.services ?? []));

function findExecutable(input) {
  if (!input) return null;
  if (existsSync(input) && statSync(input).isFile()) return resolve(input);
  if (/[\\/]/.test(input)) return null;
  const suffixes = process.platform === 'win32'
    ? ['', ...(process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)]
    : [''];
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    for (const suffix of suffixes) {
      const candidate = join(dir, input + suffix);
      if (existsSync(candidate) && statSync(candidate).isFile()) return resolve(candidate);
    }
  }
  return null;
}

const astGrepRaw = values['ast-grep'] ?? process.env.PRAGENT_AST_GREP ?? 'ast-grep';
const astGrep = findExecutable(astGrepRaw);
if (needs.has('ast-grep')) {
  assert.ok(astGrep, `找不到工作区外的 ast-grep 可执行文件（--ast-grep 或 PRAGENT_AST_GREP）：${astGrepRaw}`);
}

const tsserverCandidates = [
  process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs/Microsoft VS Code/resources/app/extensions/node_modules/typescript/lib/tsserver.js'),
  'C:/Program Files/Microsoft VS Code/resources/app/extensions/node_modules/typescript/lib/tsserver.js',
  'C:/Program Files (x86)/Microsoft VS Code/resources/app/extensions/node_modules/typescript/lib/tsserver.js',
  '/usr/share/code/resources/app/extensions/node_modules/typescript/lib/tsserver.js',
  '/usr/lib/code/resources/app/extensions/node_modules/typescript/lib/tsserver.js',
  '/Applications/Visual Studio Code.app/Contents/Resources/app/extensions/node_modules/typescript/lib/tsserver.js',
];
const tsserverRaw = values.tsserver || process.env.PRAGENT_TSSERVER || tsserverCandidates.find(p => p && existsSync(p))
  || (needs.has('tsserver') && createRequire(import.meta.url).resolve('typescript/lib/tsserver.js'));
const tsserver = tsserverRaw ? resolve(tsserverRaw) : null;
if (needs.has('tsserver')) {
  assert.ok(isAbsolute(tsserverRaw) && tsserver && existsSync(tsserver),
    `请提供工作区外 tsserver.js 绝对路径（--tsserver 或 PRAGENT_TSSERVER）：${tsserverRaw}`);
}
if (needs.has('rust')) {
  assert.ok(findExecutable('rust-analyzer'), 'PATH 中找不到 rust-analyzer');
}

function isInside(child, parent) {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function reply(res, call) {
  const delta = call ? { tool_calls: [{ index: 0, type: 'function', id: call.id ?? `${call.name}-1`,
    function: { name: call.name, arguments: JSON.stringify(call.args) } }] } : { content: '完成' };
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const chunk of [{ delta }, { delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }]) {
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, ...chunk }] })}\n\n`);
  }
  res.end('data: [DONE]\n\n');
}

function messageText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map(part => typeof part === 'string' ? part : part?.text ?? '').join('\n');
  }
  if (content && typeof content === 'object' && typeof content.text === 'string') return content.text;
  return '';
}

function resultText(end) {
  assert.ok(Array.isArray(end?.result?.content), '工具结果缺少 content 数组');
  return end.result.content.map(part => part?.text ?? '').join('\n');
}

function checkError(end, expect, message, where) {
  assert.equal(end.isError, true, `${where}: 应返回工具错误，实际：${message.slice(0, 240)}`);
  assert.ok(message.trim().length > 0, `${where}: 错误结果缺少说明`);
  assert.match(message, /[\u4e00-\u9fff]/, `${where}: 错误说明应包含中文：${message.slice(0, 240)}`);
  if (expect.message) assert.match(message, expect.message, `${where}: 错误说明不符：${message.slice(0, 300)}`);
}

function normalizedLines(text) {
  const body = (text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text).replace(/\r\n/g, '\n');
  const lines = body.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function lineStats(oldText, newText) {
  const a = normalizedLines(oldText);
  const b = normalizedLines(newText);
  const dp = new Array(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    let diagonal = 0;
    for (let j = 1; j <= b.length; j++) {
      const above = dp[j];
      if (a[i - 1] === b[j - 1]) dp[j] = diagonal + 1;
      else dp[j] = Math.max(dp[j], dp[j - 1]);
      diagonal = above;
    }
  }
  const lcs = dp[b.length];
  return { added: b.length - lcs, removed: a.length - lcs };
}

function verifyUnifiedDiff(diff, oldLines, newLines, where) {
  assert.equal(typeof diff, 'string', `${where}: diff 应为字符串`);
  const rawLines = diff.split('\n');
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop();
  const hunks = [];
  let current = null;
  for (const raw of rawLines) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line.startsWith('@@')) {
      const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      assert.ok(match, `${where}: 非法 hunk 头 ${line.slice(0, 80)}`);
      current = {
        oldStart: Number(match[1]),
        oldCount: match[2] === undefined ? 1 : Number(match[2]),
        newStart: Number(match[3]),
        newCount: match[4] === undefined ? 1 : Number(match[4]),
        lines: [],
      };
      hunks.push(current);
      continue;
    }
    if (!current) {
      if (line === '') continue;
      assert.ok(line.startsWith('--- ') || line.startsWith('+++ ') || line.startsWith('diff ') || line.startsWith('index '),
        `${where}: diff 头部不识别：${line.slice(0, 80)}`);
      continue;
    }
    if (line === '' || line.startsWith('\\')) continue;
    assert.ok([' ', '+', '-'].includes(line[0]), `${where}: 非法 diff 行：${line.slice(0, 80)}`);
    current.lines.push({
      kind: line[0] === ' ' ? 'context' : line[0] === '+' ? 'add' : 'del',
      content: line.slice(1),
    });
  }
  assert.ok(hunks.length > 0, `${where}: diff 缺少 hunk`);
  const out = [];
  let oldCursor = 0;
  let added = 0;
  let removed = 0;
  for (const [index, hunk] of hunks.entries()) {
    const oldCount = hunk.lines.filter(line => line.kind !== 'add').length;
    const newCount = hunk.lines.filter(line => line.kind !== 'del').length;
    assert.equal(oldCount, hunk.oldCount, `${where}: hunk ${index} 旧行计数不符`);
    assert.equal(newCount, hunk.newCount, `${where}: hunk ${index} 新行计数不符`);
    const position = hunk.oldStart === 0 ? 0 : hunk.oldStart - 1;
    assert.ok(position >= oldCursor && position <= oldLines.length, `${where}: hunk ${index} oldStart 越界或重叠`);
    while (oldCursor < position) out.push(oldLines[oldCursor++]);
    const newBase = out.length;
    if (newCount > 0) assert.equal(hunk.newStart, newBase + 1, `${where}: hunk ${index} newStart 应为 ${newBase + 1}`);
    else assert.ok([newBase, newBase + 1].includes(hunk.newStart), `${where}: hunk ${index} newStart 不符`);
    for (const [lineIndex, line] of hunk.lines.entries()) {
      if (line.kind === 'context') {
        assert.ok(oldCursor < oldLines.length, `${where}: hunk ${index} 行 ${lineIndex} 上下文越界`);
        assert.equal(line.content, oldLines[oldCursor], `${where}: hunk ${index} 行 ${lineIndex} 上下文与旧内容不符`);
        out.push(line.content);
        oldCursor++;
      } else if (line.kind === 'del') {
        assert.ok(oldCursor < oldLines.length, `${where}: hunk ${index} 行 ${lineIndex} 删除越界`);
        assert.equal(line.content, oldLines[oldCursor], `${where}: hunk ${index} 行 ${lineIndex} 删除内容与旧内容不符`);
        oldCursor++;
        removed++;
      } else {
        out.push(line.content);
        added++;
      }
    }
  }
  while (oldCursor < oldLines.length) out.push(oldLines[oldCursor++]);
  assert.deepEqual(out, newLines, `${where}: diff 还原结果与新内容不符`);
  return { added, removed };
}

function verifyHunks(hunks, oldLines, newLines, where) {
  assert.ok(Array.isArray(hunks) && hunks.length > 0, `${where}: hunks 应为非空数组`);
  const out = [];
  let oldCursor = 0;
  let added = 0;
  let removed = 0;
  for (const [index, hunk] of hunks.entries()) {
    for (const key of ['oldStart', 'oldLines', 'newStart', 'newLines']) {
      assert.ok(Number.isInteger(hunk?.[key]) && hunk[key] >= 0, `${where}: hunk ${index} 缺少合法 ${key}`);
    }
    assert.ok(Array.isArray(hunk.lines) && hunk.lines.length > 0, `${where}: hunk ${index} 缺少 lines`);
    const oldCount = hunk.lines.filter(line => line.kind === 'context' || line.kind === 'del').length;
    const newCount = hunk.lines.filter(line => line.kind === 'context' || line.kind === 'add').length;
    assert.equal(oldCount, hunk.oldLines, `${where}: hunk ${index} oldLines 不符`);
    assert.equal(newCount, hunk.newLines, `${where}: hunk ${index} newLines 不符`);
    const position = hunk.oldStart === 0 ? 0 : hunk.oldStart - 1;
    assert.ok(position >= oldCursor && position <= oldLines.length, `${where}: hunk ${index} oldStart 越界或重叠`);
    while (oldCursor < position) out.push(oldLines[oldCursor++]);
    const newBase = out.length;
    if (newCount > 0) assert.equal(hunk.newStart, newBase + 1, `${where}: hunk ${index} newStart 应为 ${newBase + 1}`);
    else assert.ok([newBase, newBase + 1].includes(hunk.newStart), `${where}: hunk ${index} newStart 不符`);
    for (const [lineIndex, line] of hunk.lines.entries()) {
      assert.ok(line && typeof line === 'object', `${where}: hunk ${index} 行 ${lineIndex} 应为对象`);
      assert.ok(['context', 'add', 'del'].includes(line.kind), `${where}: hunk ${index} 行 ${lineIndex} kind 非法：${line.kind}`);
      assert.equal(typeof line.content, 'string', `${where}: hunk ${index} 行 ${lineIndex} content`);
      const oldLineNo = oldCursor + 1;
      const newLineNo = out.length + 1;
      if (line.kind === 'context') {
        assert.ok(oldCursor < oldLines.length && out.length < newLines.length, `${where}: hunk ${index} 行 ${lineIndex} 越界`);
        assert.equal(line.content, oldLines[oldCursor], `${where}: hunk ${index} 行 ${lineIndex} 上下文与旧内容不符`);
        assert.equal(line.content, newLines[out.length], `${where}: hunk ${index} 行 ${lineIndex} 上下文与新内容不符`);
        assert.equal(line.oldLine, oldLineNo, `${where}: hunk ${index} 行 ${lineIndex} oldLine 不符`);
        assert.equal(line.newLine, newLineNo, `${where}: hunk ${index} 行 ${lineIndex} newLine 不符`);
        out.push(line.content);
        oldCursor++;
      } else if (line.kind === 'del') {
        assert.ok(oldCursor < oldLines.length, `${where}: hunk ${index} 行 ${lineIndex} 删除越界`);
        assert.equal(line.content, oldLines[oldCursor], `${where}: hunk ${index} 行 ${lineIndex} 删除内容不符`);
        assert.equal(line.oldLine, oldLineNo, `${where}: hunk ${index} 行 ${lineIndex} oldLine 不符`);
        assert.ok(line.newLine === undefined || line.newLine === null, `${where}: hunk ${index} 行 ${lineIndex} 删除不应有 newLine`);
        oldCursor++;
        removed++;
      } else {
        assert.ok(out.length < newLines.length, `${where}: hunk ${index} 行 ${lineIndex} 新增越界`);
        assert.equal(line.content, newLines[out.length], `${where}: hunk ${index} 行 ${lineIndex} 新增内容不符`);
        assert.ok(line.oldLine === undefined || line.oldLine === null, `${where}: hunk ${index} 行 ${lineIndex} 新增不应有 oldLine`);
        assert.equal(line.newLine, newLineNo, `${where}: hunk ${index} 行 ${lineIndex} newLine 不符`);
        out.push(line.content);
        added++;
      }
    }
  }
  while (oldCursor < oldLines.length) out.push(oldLines[oldCursor++]);
  assert.deepEqual(out, newLines, `${where}: hunks 还原结果与新内容不符`);
  return { added, removed };
}

function checkRelativeSourcePath(path, where) {
  assert.equal(typeof path, 'string', `${where}: path 应为字符串`);
  assert.ok(path.length > 0, `${where}: path 不能为空`);
  assert.ok(!isAbsolute(path) && !path.startsWith('/') && !/^[A-Za-z]:/.test(path), `${where}: 应使用工作区相对路径：${path}`);
  assert.ok(!path.includes('\\') && !path.split('/').includes('..'), `${where}: 路径应为相对 POSIX 形式：${path}`);
}

function checkFileFields(file, oldText, newText, expectedReplacements, where) {
  assert.ok(file && typeof file === 'object' && !Array.isArray(file), `${where}: 文件项应为对象`);
  checkRelativeSourcePath(file.path, where);
  const stats = lineStats(oldText, newText);
  assert.ok(stats.added + stats.removed > 0, `${where}: 预期文件应发生实际变更`);
  assert.equal(file.addedLines, stats.added, `${where}: addedLines 不符`);
  assert.equal(file.removedLines, stats.removed, `${where}: removedLines 不符`);
  assert.ok(Number.isInteger(file.replacements) && file.replacements > 0, `${where}: replacements 应为正整数`);
  assert.equal(file.replacements, expectedReplacements, `${where}: replacements 不符`);
  return stats;
}

function checkPreviewFile(file, oldText, newText, expectedReplacements, where) {
  checkFileFields(file, oldText, newText, expectedReplacements, where);
  assert.equal(typeof file.diff, 'string', `${where}: preview 文件缺少 diff`);
  const stats = lineStats(oldText, newText);
  const diffStats = verifyUnifiedDiff(file.diff, normalizedLines(oldText), normalizedLines(newText), `${where}.diff`);
  assert.equal(diffStats.added, stats.added, `${where}: diff 新增行数与预期不符`);
  assert.equal(diffStats.removed, stats.removed, `${where}: diff 删除行数与预期不符`);
}

function checkAppliedFile(file, oldText, newText, expectedReplacements, where) {
  checkFileFields(file, oldText, newText, expectedReplacements, where);
  if (file.diff !== undefined && file.diff !== null) {
    const stats = lineStats(oldText, newText);
    const diffStats = verifyUnifiedDiff(file.diff, normalizedLines(oldText), normalizedLines(newText), `${where}.diff`);
    assert.equal(diffStats.added, stats.added, `${where}: diff 新增行数与预期不符`);
    assert.equal(diffStats.removed, stats.removed, `${where}: diff 删除行数与预期不符`);
  }
}

function checkDetailsFile(file, oldText, newText, expectedReplacements, where) {
  assert.ok(file && typeof file === 'object' && !Array.isArray(file), `${where}: details 文件项应为对象`);
  checkRelativeSourcePath(file.path, where);
  const stats = lineStats(oldText, newText);
  assert.equal(file.addedLines, stats.added, `${where}: addedLines 不符`);
  assert.equal(file.removedLines, stats.removed, `${where}: removedLines 不符`);
  assert.equal(typeof file.diff, 'string', `${where}: details 文件缺少 diff`);
  const diffStats = verifyUnifiedDiff(file.diff, normalizedLines(oldText), normalizedLines(newText), `${where}.diff`);
  assert.equal(diffStats.added, stats.added, `${where}: diff 新增行数与预期不符`);
  assert.equal(diffStats.removed, stats.removed, `${where}: diff 删除行数与预期不符`);
  const hunkStats = verifyHunks(file.hunks, normalizedLines(oldText), normalizedLines(newText), `${where}.hunks`);
  assert.equal(hunkStats.added, stats.added, `${where}: hunks 新增行数与预期不符`);
  assert.equal(hunkStats.removed, stats.removed, `${where}: hunks 删除行数与预期不符`);
  if (Object.hasOwn(file, 'replacements')) {
    assert.equal(file.replacements, expectedReplacements, `${where}: replacements 不符`);
  }
}

function indexOutputFiles(files, expectedPaths, where) {
  assert.ok(Array.isArray(files), `${where}: files 应为数组`);
  const byPath = new Map();
  for (const file of files) {
    assert.ok(file && typeof file === 'object', `${where}: 文件项应为对象`);
    assert.equal(typeof file.path, 'string', `${where}: 文件项缺少 path`);
    assert.ok(!byPath.has(file.path), `${where}: 返回重复文件 ${file.path}`);
    byPath.set(file.path, file);
  }
  assert.deepEqual([...byPath.keys()].sort(), [...expectedPaths].sort(), `${where}: 变更文件列表不符`);
  return byPath;
}

function checkPreviewOutput(obj, details, oldFiles, expect, where) {
  assert.equal(obj.status, 'preview', `${where}: status 应为 preview`);
  assert.equal(typeof obj.previewId, 'string', `${where}: previewId 应为字符串`);
  assert.ok(obj.previewId.trim().length > 0, `${where}: previewId 不能为空`);
  const expectedPaths = Object.keys(expect.files);
  assert.ok(expectedPaths.length > 0, `${where}: 预期变更文件不能为空`);
  const byPath = indexOutputFiles(obj.files, expectedPaths, `${where}.files`);
  for (const path of expectedPaths) {
    const oldText = oldFiles[path];
    assert.equal(typeof oldText, 'string', `${where}: 夹具缺少原文件 ${path}`);
    const expectedReplacements = expect.replacements?.[path];
    assert.ok(Number.isInteger(expectedReplacements) && expectedReplacements > 0, `${where}: 夹具缺少 ${path} 的预期 replacements`);
    checkPreviewFile(byPath.get(path), oldText, expect.files[path], expectedReplacements, `${where}.files[${path}]`);
  }
  assert.ok(details && typeof details === 'object' && !Array.isArray(details), `${where}: 缺少 details 对象`);
  assert.equal(details.fileUnchanged, true, `${where}: preview 的 details.fileUnchanged 应为 true`);
  const detailByPath = indexOutputFiles(details.files, expectedPaths, `${where}.details.files`);
  for (const path of expectedPaths) {
    const oldText = oldFiles[path];
    const expectedReplacements = expect.replacements[path];
    checkDetailsFile(detailByPath.get(path), oldText, expect.files[path], expectedReplacements, `${where}.details.files[${path}]`);
  }
}

function checkAppliedOutput(obj, details, oldFiles, pending, where) {
  assert.equal(obj.status, 'applied', `${where}: status 应为 applied`);
  const expectedPaths = Object.keys(pending.files);
  const byPath = indexOutputFiles(obj.files, expectedPaths, `${where}.files`);
  for (const path of expectedPaths) {
    const oldText = oldFiles[path];
    assert.equal(typeof oldText, 'string', `${where}: 缺少应用前文件 ${path}`);
    const expectedReplacements = pending.replacements[path];
    assert.ok(Number.isInteger(expectedReplacements) && expectedReplacements > 0, `${where}: 缺少 ${path} 的预期 replacements`);
    checkAppliedFile(byPath.get(path), oldText, pending.files[path], expectedReplacements, `${where}.files[${path}]`);
  }
  assert.ok(details && typeof details === 'object' && !Array.isArray(details), `${where}: 缺少 details 对象`);
  assert.equal(details.fileUnchanged, false, `${where}: applied 的 details.fileUnchanged 应为 false`);
  const detailByPath = indexOutputFiles(details.files, expectedPaths, `${where}.details.files`);
  for (const path of expectedPaths) {
    checkDetailsFile(detailByPath.get(path), oldFiles[path], pending.files[path], pending.replacements[path],
      `${where}.details.files[${path}]`);
  }
}

function checkLocation(location, where) {
  checkRelativeSourcePath(location?.path, where);
  assert.ok(Number.isInteger(location.line) && location.line >= 1, `${where}: line 应为 1 起整数`);
  assert.ok(Number.isInteger(location.column) && location.column >= 1, `${where}: column 应为 1 起 UTF-16 整数`);
}

function checkImpactOutput(obj, details, expect, where) {
  assert.equal(obj.status, 'impact', `${where}: status 应为 impact`);
  assert.ok(details && typeof details === 'object' && !Array.isArray(details), `${where}: 缺少 details 对象`);
  assert.equal(details.fileUnchanged, true, `${where}: impact 的 details.fileUnchanged 应为 true`);
  assert.ok(Array.isArray(obj.locations), `${where}: locations 应为数组`);
  assert.equal(typeof obj.limited, 'boolean', `${where}: limited 应为布尔`);
  assert.equal(typeof obj.omitted, 'boolean', `${where}: omitted 应为布尔`);
  assert.equal(obj.limited, expect.limited ?? false, `${where}: limited 不符`);
  assert.equal(obj.omitted, expect.omitted ?? false, `${where}: omitted 不符`);
  obj.locations.forEach((location, index) => checkLocation(location, `${where}.locations[${index}]`));
  const key = location => `${location.path}:${location.line}:${location.column}`;
  const actual = obj.locations.map(key);
  assert.equal(new Set(actual).size, actual.length, `${where}: locations 存在重复位置`);
  assert.deepEqual(actual.slice().sort(), (expect.locations ?? []).map(key).sort(), `${where}: locations 不符`);
}

function snapshotWorkspace(workspace) {
  const snapshot = new Map();
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const rel = relative(workspace, full).split('\\').join('/');
      if (entry.isDirectory()) {
        walk(full);
      } else {
        snapshot.set(rel, readFileSync(full));
      }
    }
  };
  walk(workspace);
  return snapshot;
}

function checkDisk(expectedFiles, snapshot, where) {
  const expectedPaths = Object.keys(expectedFiles).sort();
  const actualPaths = [...snapshot.keys()].sort();
  assert.deepEqual(actualPaths, expectedPaths,
    `${where}: 工作区文件列表不符（存在意外新建或删除的文件）：预期 ${JSON.stringify(expectedPaths)}，实际 ${JSON.stringify(actualPaths)}`);
  for (const path of expectedPaths) {
    const expected = Buffer.from(expectedFiles[path], 'utf8');
    const actual = snapshot.get(path);
    assert.ok(actual?.equals(expected), `${where}: ${path} 磁盘字节与预期不符：预期 ${JSON.stringify(expected.toString('utf8').slice(0, 120))}，实际 ${JSON.stringify(actual?.toString('utf8').slice(0, 120))}`);
  }
}

async function replay(test) {
  const root = mkdtempSync(join(tmpdir(), 'pragent-r4-'));
  const workspace = join(root, 'workspace');
  let turn = 0;
  let failure;
  const previewIds = {};
  const diskAfter = [];

  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/v1/chat/completions');
      let body = '';
      req.setEncoding('utf8');
      for await (const part of req) body += part;
      const { messages, tools } = JSON.parse(body);
      assert.ok(Array.isArray(tools), '请求缺少 tools');
      const names = tools.map(t => t.function?.name ?? t.name);
      const refactorTools = tools.filter(t => (t.function?.name ?? t.name) === 'code_refactor');
      assert.equal(refactorTools.length, 1, '回放应提供且仅提供一次 code_refactor');
      for (const forbidden of ['read', 'write', 'edit', 'bash', 'grep', 'ls', 'find', 'code_navigate',
        'code_structure', 'web_search', 'web_fetch', 'record_verification', 'context_search']) {
        assert.ok(!names.includes(forbidden), `回放不应提供操作工具 ${forbidden}`);
      }
      const sessionTools = new Set(['get_goal', 'create_goal', 'update_goal', 'exit_plan_mode', 'todo_write',
        'user_question', 'subagent', 'subagent_fork', 'list_subagent_models', 'list_agents', 'send_message',
        'wait_agent', 'interrupt_agent', 'team_task_create', 'team_task_list', 'team_task_get', 'team_task_update',
        'timeline_pull', 'timeline_read', 'timeline_reply', 'timeline_task_create', 'timeline_task_update',
        'timeline_tree']);
      for (const name of names) {
        assert.ok(name === 'code_refactor' || sessionTools.has(name), `回放出现未列入白名单的工具 ${name}`);
      }
      const schema = refactorTools[0].function?.parameters ?? refactorTools[0].parameters;
      const properties = schema?.properties ?? {};
      for (const key of ['mode', 'path', 'line', 'column', 'newName', 'paths', 'pattern', 'replacement', 'previewId']) {
        assert.ok(key in properties, `code_refactor 定义缺少 ${key}`);
      }
      assert.deepEqual([...(properties.mode?.enum ?? [])].sort(), ['apply', 'impact', 'rename', 'rewrite'],
        'code_refactor mode 枚举不符');
      const last = messages.at(-1);
      if (turn > 0) {
        const previous = test.steps[turn - 1];
        assert.equal(last.role, 'tool', '工具结果未回传');
        assert.equal(last.tool_call_id, `code_refactor-${turn}`);
        const text = messageText(last.content);
        assert.ok(text.trim().length > 0, '工具结果内容为空');
        if (!previous.expect.error) {
          let parsed;
          try {
            parsed = JSON.parse(text);
          } catch {
            assert.fail(`模型收到的工具结果不是 JSON：${text.slice(0, 240)}`);
          }
          if (previous.expect.kind === 'preview') {
            assert.equal(parsed.status, 'preview', '模型收到的预览状态不符');
            assert.equal(typeof parsed.previewId, 'string');
            assert.ok(parsed.previewId.length > 0);
            previewIds[turn - 1] = parsed.previewId;
          } else if (previous.expect.kind === 'applied') {
            assert.equal(parsed.status, 'applied', '模型收到的应用状态不符');
          } else {
            assert.equal(parsed.status, 'impact', '模型收到的影响结果状态不符');
          }
        }
        diskAfter[turn - 1] = snapshotWorkspace(workspace);
      } else {
        assert.equal(last.role, 'user');
      }
      if (turn < test.steps.length) {
        const step = test.steps[turn];
        if (step.mutate) {
          for (const [path, content] of Object.entries(step.mutate)) {
            const target = join(workspace, path);
            mkdirSync(dirname(target), { recursive: true });
            writeFileSync(target, content);
          }
        }
        const args = { ...step.args };
        if (step.previewFrom !== undefined) {
          assert.ok(previewIds[step.previewFrom], `步骤 ${turn + 1} 引用了尚未产生的 previewId`);
          args.previewId = previewIds[step.previewFrom];
        }
        reply(res, { name: step.tool, id: `${step.tool}-${turn + 1}`, args });
      } else {
        assert.equal(turn, test.steps.length);
        reply(res, null);
      }
      turn++;
    } catch (err) {
      failure = err;
      res.writeHead(400).end('invalid replay');
    }
  });

  try {
    mkdirSync(workspace);
    for (const [path, content] of Object.entries(test.files)) {
      const target = join(workspace, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
    for (const [path, content] of Object.entries(test.outside ?? {})) {
      const target = join(root, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
    if (astGrep) assert.ok(!isInside(astGrep, workspace) && !isInside(astGrep, root),
      'PRAGENT_AST_GREP 不能位于工作区或临时 Agent 目录内');
    if (tsserver && existsSync(tsserver)) {
      assert.ok(!isInside(tsserver, workspace) && !isInside(tsserver, root),
        'PRAGENT_TSSERVER 不能位于工作区或临时 Agent 目录内');
    }
    writeFileSync(join(root, 'settings.json'), JSON.stringify({ codeRefactor: true }));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
    writeFileSync(join(root, 'models.json'), JSON.stringify({ providers: { replay: {
      baseUrl, api: 'openai-completions', apiKey: 'offline',
      models: [{ id: 'local-replay', contextWindow: 128000, maxTokens: 4096 }],
    } } }));
    const run = promisify(execFile)(cli, ['--mode', 'json', '--no-session', '--provider', 'replay',
      '--model', 'local-replay', '--tools', 'code_refactor', '--cwd', workspace, test.task], {
      cwd: workspace, windowsHide: true, timeout: 180_000, maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, PRAGENT_AGENT_DIR: root,
        ...(astGrep ? { PRAGENT_AST_GREP: astGrep } : {}),
        ...(tsserver && existsSync(tsserver) ? { PRAGENT_TSSERVER: tsserver } : {}),
        CARGO_NET_OFFLINE: 'true', NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' },
    });
    run.child.stdin.end();
    const { stdout } = await run;
    assert.equal(turn, test.steps.length + 1, '模型回放不完整');
    const events = stdout.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
    assert.ok(events.every(event => event.protocolVersion === 1), 'CLI 协议版本不匹配');
    assert.equal(events[0].type, 'session');
    assert.equal(events.at(-1).type, 'runFinished');
    assert.equal(events.at(-1).status, 'completed');
    const starts = events.filter(event => event.type === 'toolExecStart');
    const ends = events.filter(event => event.type === 'toolExecEnd');
    assert.deepEqual(starts.map(event => event.toolCallId), ends.map(event => event.toolCallId));
    const expectedNames = test.steps.map(() => 'code_refactor');
    assert.deepEqual(starts.map(event => event.toolName), expectedNames);
    assert.deepEqual(ends.map(event => event.toolName), expectedNames);
    assert.equal(new Set(ends.map(event => event.toolCallId)).size, expectedNames.length);

    let currentFiles = { ...test.files };
    let pending = null;
    for (const [index, step] of test.steps.entries()) {
      const end = ends[index];
      const where = `${test.id} 步骤 ${index + 1} (${step.args.mode})`;
      if (step.mutate) {
        for (const [path, content] of Object.entries(step.mutate)) {
          assert.ok(Object.hasOwn(currentFiles, path), `${where}: 外部修改目标 ${path} 不在夹具中`);
          currentFiles[path] = content;
        }
      }
      const message = resultText(end);
      let expectedFiles = { ...currentFiles };
      if (step.expect.error) {
        checkError(end, step.expect, message, where);
      } else {
        assert.equal(end.isError, false, `${where}: 重构失败：${message.slice(0, 300)}`);
        let obj;
        try {
          obj = JSON.parse(message);
        } catch {
          assert.fail(`${where}: 工具输出不是 JSON：${message.slice(0, 300)}`);
        }
        assert.ok(obj && typeof obj === 'object' && !Array.isArray(obj), `${where}: 工具输出应为 JSON 对象`);
        const details = end.result.details;
        if (step.expect.kind === 'preview') {
          checkPreviewOutput(obj, details, currentFiles, step.expect, where);
          if (previewIds[index] !== undefined) {
            assert.equal(previewIds[index], obj.previewId, `${where}: 模型收到的 previewId 与事件不一致`);
          }
          pending = {
            oldFiles: { ...currentFiles },
            files: { ...step.expect.files },
            replacements: { ...step.expect.replacements },
          };
        } else if (step.expect.kind === 'applied') {
          assert.ok(pending, `${where}: 没有可应用的预览`);
          checkAppliedOutput(obj, details, pending.oldFiles, pending, where);
          expectedFiles = { ...currentFiles, ...pending.files };
          pending = null;
        } else if (step.expect.kind === 'impact') {
          checkImpactOutput(obj, details, step.expect, where);
        } else {
          assert.fail(`${where}: 未知预期类型 ${step.expect.kind}`);
        }
      }
      checkDisk(expectedFiles, diskAfter[index], where);
      currentFiles = expectedFiles;
    }
    for (const [path, content] of Object.entries(test.outside ?? {})) {
      assert.deepEqual(readFileSync(join(root, path)), Buffer.from(content, 'utf8'),
        `${test.id}: 工作区外文件被修改 ${path}`);
    }
    return { toolCalls: ends.length, toolMs: ends.reduce((sum, event) => sum + event.durationMs, 0) };
  } catch (err) {
    throw failure ?? err;
  } finally {
    server.close();
    server.closeAllConnections();
    rmSync(root, { recursive: true, force: true });
  }
}

const results = [];
for (const test of selected) {
  const start = performance.now();
  const result = { id: test.id, passed: false };
  try {
    Object.assign(result, await replay(test));
    result.passed = true;
  } catch (err) {
    result.error = err.message.slice(0, 480);
  }
  result.elapsedMs = Math.round(performance.now() - start);
  results.push(result);
  if (!values.json) console.log(`${result.id} ${result.passed ? '通过' : result.error} (${result.elapsedMs}ms)`);
}
const passed = results.filter(result => result.passed).length;
const total = results.length;
if (values.json) console.log(JSON.stringify({ mode: 'offline-refactor', passed, total, results }));
else console.log(`R4 重构离线回放：${passed}/${total}，不衡量真实模型能力或费用。`);
if (passed !== total) process.exitCode = 1;
