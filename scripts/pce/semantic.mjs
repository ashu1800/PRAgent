import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { semanticCases } from './semantic-cases.mjs';

const { values } = parseArgs({ options: {
  cli: { type: 'string' }, case: { type: 'string' }, group: { type: 'string' },
  json: { type: 'boolean' }, tsserver: { type: 'string' },
} });
const cli = resolve(values.cli ?? `src-tauri/target/debug/pragent-cli${process.platform === 'win32' ? '.exe' : ''}`);
const selected = semanticCases.filter(t => (!values.case || t.id === values.case) && (!values.group || t.id.startsWith(`${values.group}-`)));
assert.ok(selected.length > 0, '没有匹配的语义评测任务');

const candidates = [
  process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs/Microsoft VS Code/resources/app/extensions/node_modules/typescript/lib/tsserver.js'),
  'C:/Program Files/Microsoft VS Code/resources/app/extensions/node_modules/typescript/lib/tsserver.js',
  'C:/Program Files (x86)/Microsoft VS Code/resources/app/extensions/node_modules/typescript/lib/tsserver.js',
  '/usr/share/code/resources/app/extensions/node_modules/typescript/lib/tsserver.js',
  '/usr/lib/code/resources/app/extensions/node_modules/typescript/lib/tsserver.js',
  '/Applications/Visual Studio Code.app/Contents/Resources/app/extensions/node_modules/typescript/lib/tsserver.js',
];
const needsTs = selected.some(t => t.steps.some(step => /\.(?:tsx?|[cm]ts)$/.test(step.args.path) && !step.expect.error));
const tsserverRaw = values.tsserver || process.env.PRAGENT_TSSERVER || candidates.find(p => p && existsSync(p))
  || (needsTs && createRequire(import.meta.url).resolve('typescript/lib/tsserver.js'));
const tsserver = tsserverRaw && resolve(tsserverRaw);
if (needsTs) assert.ok(isAbsolute(tsserverRaw) && existsSync(tsserver), `请提供工作区外 tsserver.js 绝对路径：${tsserverRaw}`);

function reply(res, call) {
  const delta = call ? { tool_calls: [{ index: 0, type: 'function', id: call.id ?? `${call.name}-1`,
    function: { name: call.name, arguments: JSON.stringify(call.args) } }] } : { content: '完成' };
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const chunk of [{ delta }, { delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }]) {
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, ...chunk }] })}\n\n`);
  }
  res.end('data: [DONE]\n\n');
}

const key = loc => `${loc.path}:${loc.line}:${loc.column}`;
function checkLocation(loc, where) {
  assert.equal(typeof loc?.path, 'string', `${where}: path`);
  assert.ok(loc.path.length > 0 && !loc.path.startsWith('/') && !loc.path.includes('..'), `${where}: 非法相对路径 ${loc.path}`);
  assert.ok(Number.isInteger(loc.line) && loc.line >= 1, `${where}: line`);
  assert.ok(Number.isInteger(loc.column) && loc.column >= 1, `${where}: column`);
}

function checkDiagnostics(obj, expect, label) {
  assert.equal(obj?.status, 'diagnostics', `${label}: status 应为 diagnostics`);
  assert.ok(Array.isArray(obj.items), `${label}: items 应为数组`);
  assert.equal(obj.limited, expect.limited ?? false, `${label}: limited`);
  for (const item of obj.items) {
    assert.ok(Number.isInteger(item.line) && item.line >= 1, `${label}: 诊断行号`);
    assert.ok(Number.isInteger(item.column) && item.column >= 1, `${label}: 诊断列号`);
    assert.ok(['error', 'warning', 'info'].includes(item.severity), `${label}: 诊断级别 ${item.severity}`);
    assert.equal(typeof item.message, 'string', `${label}: 诊断消息`);
  }
  for (const wanted of expect.items) {
    const hit = obj.items.find(item => item.line === wanted.line
      && (wanted.column === undefined || item.column === wanted.column)
      && (wanted.severity === undefined || item.severity === wanted.severity)
      && (wanted.message === undefined || (wanted.message instanceof RegExp ? wanted.message.test(item.message) : item.message.includes(wanted.message))));
    assert.ok(hit, `${label}: 缺少诊断 ${JSON.stringify({ ...wanted, message: String(wanted.message) })}，实际 ${JSON.stringify(obj.items).slice(0, 300)}`);
  }
  if (expect.items.length === 0) assert.equal(obj.items.length, 0, `${label}: 预期无诊断`);
  if (expect.exact) assert.equal(obj.items.length, expect.items.length, `${label}: 诊断数量`);
}

function checkNavigate(step, end) {
  const message = end.result.content.map(c => c.text).join('\n');
  const expect = step.expect;
  if (expect.error) {
    assert.equal(end.isError, true, `应返回工具错误，实际：${message.slice(0, 240)}`);
    assert.ok(message.trim().length > 0, '错误结果缺少说明');
    if (expect.message) assert.match(message, expect.message);
    return;
  }
  assert.equal(end.isError, false, `语义查询失败：${message.slice(0, 300)}`);
  const obj = JSON.parse(message);
  if (expect.kind === 'found') {
    assert.equal(obj.status, 'found');
    assert.equal(obj.mode, expect.mode ?? step.args.mode);
    assert.ok(Array.isArray(obj.locations), 'locations 应为数组');
    assert.equal(obj.limited, expect.limited ?? false, 'limited');
    assert.equal(obj.omitted, expect.omitted ?? false, 'omitted');
    obj.locations.forEach(loc => checkLocation(loc, step.args.mode));
    assert.deepEqual(obj.locations.map(key).sort(), expect.locations.map(key).sort(), '定义/引用位置不符');
  } else if (expect.kind === 'hover') {
    assert.equal(obj.status, 'hover');
    assert.equal(typeof obj.text, 'string', 'hover text');
    assert.ok(obj.text.trim().length > 0, 'hover 文本为空');
    assert.equal(obj.limited, expect.limited ?? false, 'hover limited');
    for (const piece of expect.includes ?? []) assert.ok(obj.text.includes(piece), `悬浮文本缺少 ${piece}：${obj.text.slice(0, 240)}`);
    if (expect.match) assert.match(obj.text, expect.match);
  } else if (expect.kind === 'symbols') {
    assert.equal(obj.status, 'symbols');
    assert.ok(Array.isArray(obj.items), 'symbols items');
    assert.equal(obj.limited, expect.limited ?? false, 'symbols limited');
    for (const item of obj.items) {
      assert.equal(typeof item.name, 'string', '符号名称');
      assert.ok(item.name.length > 0, '符号名称为空');
      assert.ok(Number.isInteger(item.line) && item.line >= 1, '符号行号');
      assert.ok(Number.isInteger(item.column) && item.column >= 1, '符号列号');
    }
    for (const wanted of expect.items) {
      const hit = obj.items.find(item => item.name === wanted.name && item.line === wanted.line
        && (wanted.column === undefined || item.column === wanted.column));
      assert.ok(hit, `缺少符号 ${wanted.name}@${wanted.line}，实际 ${JSON.stringify(obj.items).slice(0, 300)}`);
    }
    if (expect.items.length === 0) assert.equal(obj.items.length, 0, '预期无符号');
  } else if (expect.kind === 'diagnostics') {
    checkDiagnostics(obj, expect, 'code_navigate');
  } else {
    assert.fail(`未知预期类型 ${expect.kind}`);
  }
}

function checkEdit(step, end) {
  assert.equal(end.isError, false, `编辑失败：${end.result.content.map(c => c.text).join('\n').slice(0, 300)}`);
  const diagnostics = end.result.details?.diagnostics;
  assert.ok(diagnostics && typeof diagnostics === 'object', 'edit 结果缺少 details.diagnostics');
  checkDiagnostics(diagnostics, step.expect.diagnostics, 'edit.details.diagnostics');
}

function checkWorkspace(test, workspace) {
  const after = {};
  for (const step of test.steps) if (step.expect.after) Object.assign(after, step.expect.after);
  for (const [path, text] of Object.entries(test.files)) {
    const actual = readFileSync(join(workspace, path));
    const expected = Buffer.from(after[path] ?? text);
    assert.ok(actual.equals(expected), `${path} 磁盘内容不符：预期 ${JSON.stringify(expected.toString().slice(0, 120))}，实际 ${JSON.stringify(actual.toString().slice(0, 120))}`);
  }
}

async function replay(test) {
  const usesEdit = test.steps.some(step => step.tool === 'edit');
  const root = mkdtempSync(join(tmpdir(), 'pragent-r2-'));
  const workspace = join(root, 'workspace');
  let turn = 0;
  let failure;
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/v1/chat/completions');
      let body = '';
      req.setEncoding('utf8');
      for await (const part of req) body += part;
      const { messages, tools } = JSON.parse(body);
      const names = new Set(tools.map(t => t.function?.name ?? t.name));
      assert.ok(names.has('code_navigate'), '缺少 code_navigate');
      assert.equal(names.has('edit'), usesEdit, usesEdit ? '缺少 edit' : '不应提供 edit');
      assert.ok(!names.has('write') && !names.has('bash'), '回放不应提供 write 或 bash');
      const nav = tools.find(t => (t.function?.name ?? t.name) === 'code_navigate');
      const properties = (nav.function?.parameters ?? nav.parameters)?.properties ?? {};
      for (const key of ['path', 'mode', 'line', 'column']) assert.ok(key in properties, `code_navigate 定义缺少 ${key}`);
      assert.deepEqual(properties.mode.enum.slice().sort(), ['definition', 'diagnostics', 'hover', 'references', 'symbols', 'typeDefinition']);
      const last = messages.at(-1);
      if (turn > 0) {
        const previous = test.steps[turn - 1];
        assert.equal(last.role, 'tool', '工具结果未回传');
        assert.equal(last.tool_call_id, `${previous.tool}-${turn}`);
        if (previous.tool === 'edit') {
          assert.match(last.content, /Current file diagnostics \(not a build\):/);
          for (const item of previous.expect.diagnostics.items) {
            assert.ok(last.content.includes(`${item.line}:${item.column} ${item.severity}: `), '模型未收到诊断位置和级别');
            assert.match(last.content, item.message, '模型未收到写后诊断摘要');
          }
        }
      } else {
        assert.equal(last.role, 'user');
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
    for (const [path, text] of Object.entries(test.files)) {
      const target = join(workspace, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, text);
    }
    for (const [path, text] of Object.entries(test.outside ?? {})) {
      const target = join(root, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, text);
    }
    if (tsserver) assert.ok(!tsserver.startsWith(workspace), 'PRAGENT_TSSERVER 不能位于工作区内');
    if (test.diagnosticsAfterEdit) writeFileSync(join(root, 'settings.json'), JSON.stringify({ diagnosticsAfterEdit: true }));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
    writeFileSync(join(root, 'models.json'), JSON.stringify({ providers: { replay: {
      baseUrl, api: 'openai-completions', apiKey: 'offline', models: [{ id: 'local-replay', contextWindow: 128000, maxTokens: 4096 }],
    } } }));
    const toolNames = usesEdit ? 'code_navigate,edit' : 'code_navigate';
    const run = promisify(execFile)(cli, ['--mode', 'json', '--no-session', '--provider', 'replay', '--model', 'local-replay',
      '--tools', toolNames, '--cwd', workspace, test.task], {
      cwd: workspace, windowsHide: true, timeout: 120_000, maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, PRAGENT_AGENT_DIR: root, ...(tsserver && { PRAGENT_TSSERVER: tsserver }), CARGO_NET_OFFLINE: 'true',
        NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' },
    });
    run.child.stdin.end();
    const { stdout } = await run;
    assert.equal(turn, test.steps.length + 1, '模型回放不完整');
    const events = stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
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
    for (const [index, step] of test.steps.entries()) {
      if (step.tool === 'code_navigate') checkNavigate(step, ends[index]);
      else if (step.tool === 'edit') checkEdit(step, ends[index]);
      else assert.fail(`未知工具 ${step.tool}`);
    }
    checkWorkspace(test, workspace);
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
if (values.json) console.log(JSON.stringify({ mode: 'offline-semantic', passed, total, results }));
else console.log(`R2 语义离线回放：${passed}/${total}，不衡量真实模型能力或费用。`);
if (passed !== total) process.exitCode = 1;
