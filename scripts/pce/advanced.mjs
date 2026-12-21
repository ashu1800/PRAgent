// R6：仅在回环地址模拟模型；工具、语言服务、DAP、任务板和会话记账均走真实 CLI。
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { advancedCases } from './advanced-cases.mjs';
import { graphCases } from './graph-cases.mjs';
import { debugCases } from './debug-cases.mjs';

const { values } = parseArgs({ options: {
  cli: { type: 'string' }, case: { type: 'string' }, group: { type: 'string' }, json: { type: 'boolean' },
  'ast-grep': { type: 'string' }, tsserver: { type: 'string' }, debugpy: { type: 'string' },
} });
const cli = resolve(values.cli ?? `src-tauri/target/debug/pragent-cli${process.platform === 'win32' ? '.exe' : ''}`);
const cases = [...advancedCases, ...graphCases, ...debugCases];
const selected = cases.filter(t => (!values.case || t.id === values.case) && (!values.group || t.id.startsWith(`${values.group}-`)));
assert.ok(selected.length, '没有匹配的 R6 任务');
assert.equal(new Set(cases.map(t => t.id)).size, cases.length);
assert.ok(existsSync(cli), `找不到 CLI：${cli}`);
const advanced = ['code_advisor', 'code_debug', 'code_graph', 'team_coordination'];
const env = { ...process.env, CARGO_NET_OFFLINE: 'true', NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' };
if (values['ast-grep']) env.PRAGENT_AST_GREP = resolve(values['ast-grep']);
if (values.debugpy) env.PRAGENT_DEBUGPY = resolve(values.debugpy);
if (selected.some(t => t.id.startsWith('graph-'))) {
  env.PRAGENT_TSSERVER = values.tsserver ? resolve(values.tsserver)
    : env.PRAGENT_TSSERVER || createRequire(import.meta.url).resolve('typescript/lib/tsserver.js');
}

function reply(res, call, text = '完成', reason = call ? 'tool_calls' : 'stop', measured = false) {
  const delta = call ? { tool_calls: [{ index: 0, type: 'function', id: call.id,
    function: { name: call.name, arguments: JSON.stringify(call.args) } }] } : { content: text };
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const chunk of [{ delta }, { delta: {}, finish_reason: reason }]) {
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, ...chunk }] })}\n\n`);
  }
  if (measured) res.write('data: {"choices":[],"usage":{"prompt_tokens":20,"completion_tokens":5,"total_tokens":25}}\n\n');
  res.end('data: [DONE]\n\n');
}

function review(test, request, res) {
  assert.deepEqual(request.messages.map(m => m.role), ['system', 'user']);
  assert.match(request.messages[0].content, /独立代码审查员/);
  assert.doesNotMatch(JSON.stringify(request), /MAIN_ONLY_MARKER/);
  assert.deepEqual(JSON.parse(request.messages[1].content), test.advisor.args);
  assert.equal(request.max_tokens, 1024);
  assert.equal(request.tools?.length ?? 0, 0);
  const reason = test.advisor.response;
  if (reason === 'failure') return res.writeHead(503).end('PRIVATE_ERROR');
  const call = reason === 'tool_calls' ? { id: 'disallowed', name: 'read', args: { path: 'AGENTS.md' } } : null;
  return reply(res, call, reason === 'blank' ? '  ' : '索引超出数组边界。', reason === 'blank' ? 'stop' : reason, true);
}

function checkUsage(test, directory) {
  const logs = readdirSync(directory, { recursive: true }).filter(p => p.endsWith('.jsonl'));
  assert.equal(logs.length, 1);
  const entries = readFileSync(join(directory, logs[0]), 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
  const usage = entries.filter(e => e.type === 'auxiliary_usage' && e.kind === 'code_advisor');
  if (test.advisor.response === 'failure') return assert.deepEqual(usage, []);
  assert.equal(usage.length, 1);
  const [entry] = usage;
  assert.equal(entry.provider, 'replay');
  assert.equal(entry.model, 'local-replay');
  assert.equal(entry.requestCount, 1);
  assert.deepEqual([entry.usage.input, entry.usage.output, entry.usage.totalTokens], [20, 5, 25]);
}

async function replay(test) {
  const root = mkdtempSync(join(tmpdir(), 'pragent-r6-'));
  const workspace = join(root, 'workspace');
  const sessions = join(root, 'sessions');
  const files = { 'protected.txt': '禁止修改\r\n', ...test.files };
  const visible = test.visible ?? test.tools.split(',').filter(n => advanced.includes(n));
  let turn = 0, reviews = 0, failure;
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/v1/chat/completions');
      req.setEncoding('utf8');
      let body = '';
      for await (const part of req) body += part;
      const request = JSON.parse(body);
      assert.equal(request.model, 'local-replay');
      if (request.messages[0].content.includes('独立代码审查员')) {
        assert.ok(test.advisor, '意外的审查请求');
        assert.equal(++reviews, 1, '审查预算超支');
        return review(test, request, res);
      }
      const names = (request.tools ?? []).map(tool => tool.function.name);
      assert.deepEqual(names.filter(n => advanced.includes(n)).sort(), [...visible].sort(), 'R6 工具可见范围不符');
      if (test.plan) {
        const reminder = request.messages.at(-1);
        assert.equal(reminder.role, 'user');
        assert.match(reminder.content, /<system-reminder>[\s\S]*# Plan Mode \(Active\)[\s\S]*<\/system-reminder>$/);
      }
      if (turn) {
        const last = request.messages.at(test.plan ? -2 : -1);
        assert.equal(last.role, 'tool');
        assert.equal(last.tool_call_id, `step-${turn}`);
      }
      assert.ok(turn <= test.steps.length, '多余主模型请求');
      const step = test.steps[turn++];
      if (step && !test.visible) assert.ok(names.includes(step.name), `未声明工具 ${step.name}`);
      reply(res, step && { ...step, id: `step-${turn}` });
    } catch (error) {
      failure ??= error;
      res.writeHead(400).end('invalid replay');
    }
  });
  try {
    for (const [file, source] of Object.entries(files)) {
      const path = join(workspace, file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, source);
    }
    writeFileSync(join(root, 'settings.json'), JSON.stringify(test.settings));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    writeFileSync(join(root, 'models.json'), JSON.stringify({ providers: { replay: {
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: 'openai-completions', apiKey: 'offline',
      models: [{ id: 'local-replay', contextWindow: 128000, maxTokens: 4096 }],
    } } }));
    const sessionArgs = test.advisor ? ['--session-dir', sessions] : ['--no-session'];
    const run = promisify(execFile)(cli, ['--mode', 'json', ...sessionArgs, '--provider', 'replay', '--model', 'local-replay',
      '--tools', test.tools, '--cwd', workspace, ...(test.plan ? ['--plan'] : []), `MAIN_ONLY_MARKER ${test.task}`], {
      cwd: workspace, timeout: 120_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true,
      env: { ...env, PRAGENT_AGENT_DIR: root },
    });
    run.child.stdin.end();
    const { stdout } = await run;
    if (failure) throw failure;
    assert.equal(turn, test.steps.length + 1);
    assert.equal(reviews, test.advisor ? 1 : 0);
    const events = stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
    assert.ok(events.every(e => e.protocolVersion === 1));
    assert.equal(events[0].type, 'session');
    assert.equal(events.at(-1).type, 'runFinished');
    assert.equal(events.at(-1).status, 'completed');
    for (const type of ['toolExecStart', 'toolExecEnd']) {
      const sequence = events.filter(e => e.type === type).map(e => [e.toolName, e.toolCallId]);
      assert.deepEqual(sequence, test.steps.map((s, i) => [s.name, `step-${i + 1}`]));
    }
    for (const [i, end] of events.filter(e => e.type === 'toolExecEnd').entries()) {
      const step = test.steps[i];
      const text = end.result.content.map(c => c.text).join('\n');
      assert.equal(end.isError, step.error ?? false, `步骤 ${i + 1} ${step.name}：${text.slice(0, 420)}`);
      const data = text.startsWith('{') ? JSON.parse(text) : undefined;
      step.check?.({ data, text, details: end.result.details });
    }
    if (test.advisor) checkUsage(test, sessions);
    for (const [path, source] of Object.entries(files)) assert.equal(readFileSync(join(workspace, path), 'utf8'), source, path);
    const paths = readdirSync(workspace, { recursive: true, withFileTypes: true }).filter(d => d.isFile());
    assert.deepEqual(paths.map(d => relative(workspace, join(d.parentPath, d.name)).replaceAll('\\', '/')).sort(),
      Object.keys(files).sort(), '工作区文件清单发生变化');
    assert.ok(!existsSync(join(root, 'code-structure')), '不应创建结构索引');
  } catch (error) {
    throw failure ?? error;
  } finally {
    server.close();
    server.closeAllConnections();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

const results = [];
for (const test of selected) {
  const result = { id: test.id, passed: false };
  const start = performance.now();
  try {
    await replay(test);
    result.passed = true;
  } catch (error) {
    result.error = error.stack?.slice(0, 1400) ?? String(error);
  }
  result.ms = Math.round(performance.now() - start);
  results.push(result);
  if (!values.json) console.log(`${result.passed ? 'PASS' : 'FAIL'} ${result.id} ${result.ms}ms`, result.error ?? '');
}
const passed = results.filter(r => r.passed).length;
console.log(values.json ? JSON.stringify({ passed, total: results.length, results }) : `R6：${passed}/${results.length}`);
if (passed !== results.length) process.exitCode = 1;
