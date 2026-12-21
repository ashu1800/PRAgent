import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { structureCases } from './structure-cases.mjs';

const { values } = parseArgs({ options: {
  'ast-grep': { type: 'string' }, cli: { type: 'string' }, case: { type: 'string' },
  group: { type: 'string' }, json: { type: 'boolean' },
} });
const cli = resolve(values.cli ?? `src-tauri/target/debug/pragent-cli${process.platform === 'win32' ? '.exe' : ''}`);
const selected = structureCases.filter(t => (!values.case || t.id === values.case)
  && (!values.group || t.id.startsWith(`${values.group}-`)));
assert.ok(selected.length > 0, '没有匹配的结构评测任务');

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
assert.ok(astGrep, `找不到工作区外的 ast-grep 可执行文件（--ast-grep 或 PRAGENT_AST_GREP）：${astGrepRaw}`);
assert.ok(existsSync(cli), `找不到 CLI：${cli}`);

function isInside(child, parent) {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function snapshotTree(root) {
  const snapshot = new Map();
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const key = relative(root, full).split('\\').join('/');
      if (entry.isDirectory()) {
        snapshot.set(key, 'dir');
        walk(full);
      } else {
        snapshot.set(key, readFileSync(full));
      }
    }
  };
  walk(root);
  return snapshot;
}

function checkTree(before, root) {
  const after = snapshotTree(root);
  assert.deepEqual([...after.keys()].sort(), [...before.keys()].sort(),
    '运行期间创建或删除了文件或目录（包括临时会话的结构索引）');
  for (const [path, content] of before) {
    assert.equal(typeof after.get(path), typeof content === 'string' ? 'string' : 'object', `${path} 类型改变`);
    if (typeof content !== 'string') assert.ok(after.get(path).equals(content), `${path} 磁盘内容被修改`);
  }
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

function resultText(end) {
  assert.ok(Array.isArray(end?.result?.content), '工具结果缺少 content 数组');
  return end.result.content.map(part => part.text ?? '').join('\n');
}

function checkPosition(item, where) {
  assert.ok(Number.isInteger(item?.line) && item.line >= 1, `${where}: line 应为 1 起整数`);
  assert.ok(Number.isInteger(item.column) && item.column >= 1, `${where}: column 应为 1 起 UTF-16 列`);
  assert.ok(Number.isInteger(item.endLine) && item.endLine >= item.line, `${where}: endLine 应符合节点范围`);
}

function outlineItem(item, where) {
  assert.equal(typeof item?.kind, 'string', `${where}: kind 应为字符串`);
  assert.ok(item.kind.length > 0, `${where}: kind 不能为空`);
  assert.equal(typeof item?.name, 'string', `${where}: name 应为字符串`);
  assert.ok(item.name.length > 0, `${where}: name 不能为空`);
  checkPosition(item, where);
  return { kind: item.kind, name: item.name, line: item.line, column: item.column, endLine: item.endLine };
}

function checkError(end, expect, message) {
  assert.equal(end.isError, true, `应返回工具错误，实际：${message.slice(0, 240)}`);
  assert.ok(message.trim().length > 0, '错误结果缺少说明');
  if (expect.message) assert.match(message, expect.message);
}

function checkOutline(obj, step, message) {
  const expect = step.expect;
  assert.equal(obj.mode, 'outline');
  assert.ok(Array.isArray(obj.items), 'outline items 应为数组');
  assert.equal(obj.limited, expect.limited ?? false, 'outline limited 不符');
  const actual = obj.items.map((item, index) => outlineItem(item, `outline.items[${index}]`));
  assert.deepEqual(actual, expect.items, 'outline items 不符');
}

function symbolText(source, line, endLine) {
  const lines = source.replace(/\r\n/g, '\n').split('\n');
  const out = [];
  for (let n = line; n <= endLine; n++) out.push(`${n}| ${lines[n - 1] ?? ''}`);
  return out.join('\n');
}

function checkSymbol(obj, step, source) {
  const expect = step.expect;
  assert.equal(obj.mode, 'symbol');
  assert.equal(obj.limited, expect.limited ?? false, 'symbol limited 不符');
  assert.ok(!Object.hasOwn(obj, 'revision'), 'symbol 结果不应包含 revision 字段');
  assert.equal(obj.name, expect.name, 'symbol name 不符');
  checkPosition(obj, 'symbol');
  assert.equal(obj.line, expect.line, 'symbol line 不符');
  assert.equal(obj.column, expect.column, 'symbol column 不符');
  assert.equal(obj.endLine, expect.endLine, 'symbol endLine 不符');
  assert.equal(typeof obj.text, 'string', 'symbol text 应为字符串');
  assert.ok(!obj.text.includes('[revision='), 'symbol text 不应包含 revision 标记');
  const expectedText = symbolText(source, expect.line, expect.endLine);
  const actualText = obj.text.replace(/\r\n/g, '\n').replace(/\n$/, '');
  assert.equal(actualText, expectedText, 'symbol text 应为带行号的完整声明行范围');
}

function checkSearch(obj, step) {
  const expect = step.expect;
  assert.equal(obj.mode, 'search');
  assert.ok(Array.isArray(obj.items), 'search items 应为数组');
  assert.equal(obj.limited, expect.limited ?? false, 'search limited 不符');
  const actual = obj.items.map((item, index) => {
    const where = `search.items[${index}]`;
    checkPosition(item, where);
    assert.equal(typeof item.text, 'string', `${where}: text 应为字符串`);
    assert.ok(item.text.length > 0, `${where}: text 不能为空`);
    return { line: item.line, column: item.column, endLine: item.endLine, text: item.text };
  });
  assert.deepEqual(actual, expect.items, 'search items 不符');
}

function checkRepoMap(obj, step) {
  const expect = step.expect;
  assert.equal(obj.mode, 'repoMap');
  assert.ok(Array.isArray(obj.files), 'repoMap files 应为数组');
  assert.equal(obj.limited, expect.limited ?? false, 'repoMap limited 不符');
  const seen = new Set();
  const actual = obj.files.map((file, fileIndex) => {
    assert.equal(typeof file?.path, 'string', `repoMap.files[${fileIndex}].path 应为字符串`);
    assert.ok(file.path.length > 0, 'repoMap 文件路径不能为空');
    assert.ok(!isAbsolute(file.path) && !file.path.startsWith('/') && !/^[A-Za-z]:/.test(file.path),
      `repoMap 路径应为工作区相对路径：${file.path}`);
    assert.ok(!file.path.includes('\\') && !file.path.split('/').includes('..'),
      `repoMap 路径应使用相对 POSIX 形式：${file.path}`);
    assert.ok(!seen.has(file.path), `repoMap 返回重复文件：${file.path}`);
    seen.add(file.path);
    assert.ok(Array.isArray(file.items), `${file.path} items 应为数组`);
    return {
      path: file.path,
      items: file.items.map((item, index) => outlineItem(item, `${file.path}.items[${index}]`)),
    };
  });
  const byPath = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  assert.deepEqual(actual.sort(byPath), expect.files.map(file => ({ path: file.path, items: file.items })).sort(byPath),
    'repoMap files 不符');
}

function checkStep(step, end, test) {
  assert.equal(step.tool, 'code_structure', `未知工具 ${step.tool}`);
  const message = resultText(end);
  if (step.expect.error) {
    checkError(end, step.expect, message);
    return;
  }
  assert.equal(end.isError, false, `结构查询失败：${message.slice(0, 300)}`);
  let obj;
  try {
    obj = JSON.parse(message);
  } catch {
    assert.fail(`结构工具输出不是 JSON：${message.slice(0, 300)}`);
  }
  assert.ok(obj && typeof obj === 'object' && !Array.isArray(obj), '结构工具输出应为 JSON 对象');
  assert.equal(obj.mode, step.args.mode, '输出 mode 与请求不符');
  assert.equal(typeof obj.limited, 'boolean', '所有输出都应包含布尔 limited');
  const source = test.files[step.args.path];
  if (step.expect.kind === 'outline') checkOutline(obj, step, message);
  else if (step.expect.kind === 'symbol') {
    assert.ok(source !== undefined, `夹具缺少 ${step.args.path}`);
    checkSymbol(obj, step, source);
  } else if (step.expect.kind === 'search') checkSearch(obj, step);
  else if (step.expect.kind === 'repoMap') checkRepoMap(obj, step);
  else assert.fail(`未知预期类型 ${step.expect.kind}`);
}

async function replay(test) {
  const root = mkdtempSync(join(tmpdir(), 'pragent-r3-'));
  const workspace = join(root, 'workspace');
  let turn = 0;
  let failure;
  let beforeTools;
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/v1/chat/completions');
      let body = '';
      req.setEncoding('utf8');
      for await (const part of req) body += part;
      const { messages, tools } = JSON.parse(body);
      const names = tools.map(t => t.function?.name ?? t.name);
      assert.ok(names.includes('code_structure'), '缺少 code_structure');
      for (const forbidden of ['read', 'write', 'edit', 'bash', 'grep', 'ls', 'find', 'code_navigate']) {
        assert.ok(!names.includes(forbidden), `回放不应提供 ${forbidden}`);
      }
      const definition = tools.find(t => (t.function?.name ?? t.name) === 'code_structure');
      const schema = definition.function?.parameters ?? definition.parameters;
      const properties = schema?.properties ?? {};
      for (const key of ['mode', 'path', 'symbol', 'line', 'pattern', 'limit']) {
        assert.ok(key in properties, `code_structure 定义缺少 ${key}`);
      }
      assert.deepEqual([...(properties.mode?.enum ?? [])].sort(), ['outline', 'repoMap', 'search', 'symbol']);
      for (const key of ['mode', 'path']) assert.ok((schema?.required ?? []).includes(key), `code_structure 定义缺少必填 ${key}`);
      const last = messages.at(-1);
      if (turn > 0) {
        const previous = test.steps[turn - 1];
        assert.equal(last.role, 'tool', '工具结果未回传');
        assert.equal(last.tool_call_id, `${previous.tool}-${turn}`);
        assert.ok(last.content !== undefined && last.content !== null, '工具结果内容缺失');
      } else {
        assert.equal(last.role, 'user');
        // 首个请求已完成 CLI 的日志和插件初始化，但尚未下发任何工具调用。
        assert.ok(!existsSync(join(root, 'code-structure')), '临时会话启动时不应创建结构索引');
        beforeTools = snapshotTree(root);
      }
      if (turn < test.steps.length) {
        const step = test.steps[turn];
        reply(res, { name: step.tool, id: `${step.tool}-${turn + 1}`, args: step.args });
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
    assert.ok(!isInside(astGrep, workspace) && !isInside(astGrep, root), 'PRAGENT_AST_GREP 不能位于工作区或临时 Agent 目录内');
    writeFileSync(join(root, 'settings.json'), JSON.stringify({ codeStructure: true, codeStructureIndex: true }));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
    writeFileSync(join(root, 'models.json'), JSON.stringify({ providers: { replay: {
      baseUrl, api: 'openai-completions', apiKey: 'offline', models: [{ id: 'local-replay', contextWindow: 128000, maxTokens: 4096 }],
    } } }));
    const before = snapshotTree(workspace);
    const run = promisify(execFile)(cli, ['--mode', 'json', '--no-session', '--provider', 'replay', '--model', 'local-replay',
      '--tools', 'code_structure', '--cwd', workspace, test.task], {
      cwd: workspace, windowsHide: true, timeout: 120_000, maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, PRAGENT_AGENT_DIR: root, PRAGENT_AST_GREP: astGrep, CARGO_NET_OFFLINE: 'true',
        NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' },
    });
    run.child.stdin.end();
    const { stdout } = await run;
    assert.equal(turn, test.steps.length + 1, '模型回放不完整');
    const events = stdout.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
    assert.ok(events.every(e => e.protocolVersion === 1), 'CLI 协议版本不匹配');
    assert.equal(events[0].type, 'session');
    assert.equal(events.at(-1).type, 'runFinished');
    assert.equal(events.at(-1).status, 'completed');
    const starts = events.filter(e => e.type === 'toolExecStart');
    const ends = events.filter(e => e.type === 'toolExecEnd');
    assert.deepEqual(starts.map(e => e.toolCallId), ends.map(e => e.toolCallId));
    const names = test.steps.map(step => step.tool);
    assert.deepEqual(starts.map(e => e.toolName), names);
    assert.deepEqual(ends.map(e => e.toolName), names);
    assert.equal(new Set(ends.map(e => e.toolCallId)).size, names.length);
    for (const [index, step] of test.steps.entries()) checkStep(step, ends[index], test);
    checkTree(before, workspace);
    for (const [path, content] of Object.entries(test.outside ?? {})) {
      assert.deepEqual(readFileSync(join(root, path)), Buffer.from(content), `${path} 工作区外文件被修改`);
    }
    assert.ok(!existsSync(join(root, 'code-structure')), '临时会话不应创建结构索引');
    checkTree(beforeTools, root);
    return { toolCalls: ends.length, toolMs: ends.reduce((sum, e) => sum + e.durationMs, 0) };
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
const passed = results.filter(r => r.passed).length;
const total = results.length;
if (values.json) console.log(JSON.stringify({ mode: 'offline-structure', passed, total, results }));
else console.log(`R3 结构离线回放：${passed}/${total}，不衡量真实模型能力或费用。`);
if (passed !== total) process.exitCode = 1;
