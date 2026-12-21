import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { cases } from './cases.mjs';
import { snapshotCases } from './snapshot-cases.mjs';
import { score } from './score.mjs';

const { values } = parseArgs({ options: {
  'first-pass-only': { type: 'boolean' },
  cli: { type: 'string' }, case: { type: 'string' }, group: { type: 'string' }, json: { type: 'boolean' },
  suite: { type: 'string' }, protocol: { type: 'string' }, api: { type: 'string' },
} });
const protocolConfig = {
  'openai-completions': { basePath: '/v1', route: '/v1/chat/completions' },
  'openai-responses': { basePath: '/v1', route: '/v1/responses' },
  'anthropic-messages': { basePath: '', route: '/v1/messages' },
  'google-generative-ai': { basePath: '/v1', route: '/v1/models/local-replay:streamGenerateContent?alt=sse' },
};
const protocol = values.protocol ?? values.api ?? 'openai-completions';
assert.ok(Object.hasOwn(protocolConfig, protocol), `未知模型协议：${protocol}`);
const suite = values.suite ?? 'all';
assert.ok(['all', 'r0', 'snapshot'].includes(suite), `未知套件：${suite}`);
const snapshotIds = new Set(snapshotCases.map(t => t.id));
const pool = suite === 'r0' ? cases : suite === 'snapshot' ? snapshotCases : [...cases, ...snapshotCases];
const selected = pool.filter(t => (!values.case || t.id === values.case) && (!values.group || t.id.startsWith(`${values.group}-`)));
assert.ok(selected.length > 0, '没有匹配的评测任务');
const cli = resolve(values.cli ?? `src-tauri/target/debug/pragent-cli${process.platform === 'win32' ? '.exe' : ''}`);

const sseHeaders = { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' };
const sse = (res, record) => {
  if (protocol === 'anthropic-messages') res.write(`event: ${record.type}\n`);
  res.write(`data: ${JSON.stringify(record)}\n\n`);
};

// 按真实模型协议构造工具调用或最终文本，只替代模型决策。
function reply(res, call) {
  const id = call ? (call.id ?? `${call.name}-1`) : null;
  const args = call ? JSON.stringify(call.args) : null;
  res.writeHead(200, sseHeaders);
  if (protocol === 'openai-completions') {
    const delta = call ? { tool_calls: [{ index: 0, type: 'function', id,
      function: { name: call.name, arguments: args } }] } : { content: '完成' };
    for (const chunk of [{ delta }, { delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }]) {
      sse(res, { choices: [{ index: 0, ...chunk }] });
    }
    res.end('data: [DONE]\n\n');
    return;
  }
  if (protocol === 'openai-responses') {
    if (call) {
      const itemId = `fc_${id}`;
      sse(res, { type: 'response.output_item.added',
        item: { id: itemId, type: 'function_call', call_id: id, name: call.name, arguments: '' } });
      sse(res, { type: 'response.function_call_arguments.delta', item_id: itemId, delta: args });
      sse(res, { type: 'response.output_item.done',
        item: { id: itemId, type: 'function_call', call_id: id, name: call.name, arguments: args } });
      sse(res, { type: 'response.completed', response: { usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 } } });
    } else {
      sse(res, { type: 'response.output_item.added', item: { id: 'msg_1', type: 'message', role: 'assistant' } });
      sse(res, { type: 'response.output_text.delta', item_id: 'msg_1', delta: '完成' });
      sse(res, { type: 'response.completed', response: { usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } } });
    }
    res.end();
    return;
  }
  if (protocol === 'anthropic-messages') {
    sse(res, { type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 0 } } });
    if (call) {
      sse(res, { type: 'content_block_start', index: 0,
        content_block: { type: 'tool_use', id, name: call.name, input: {} } });
      sse(res, { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: args } });
      sse(res, { type: 'content_block_stop', index: 0 });
      sse(res, { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 10 } });
    } else {
      sse(res, { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
      sse(res, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '完成' } });
      sse(res, { type: 'content_block_stop', index: 0 });
      sse(res, { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } });
    }
    sse(res, { type: 'message_stop' });
    res.end();
    return;
  }
  const parts = call ? [{ functionCall: { name: call.name, args: call.args } }] : [{ text: '完成' }];
  sse(res, { candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 } });
  res.end();
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map(p => typeof p === 'string' ? p : p?.text ?? (typeof p?.content === 'string' ? p.content : '')).join('\n');
  }
  return content?.text ?? content?.result ?? JSON.stringify(content ?? '');
}

// 统一四种协议的工具定义、最后一轮角色与最后一条工具结果。
function inspectRequest(body) {
  if (protocol === 'openai-completions') {
    const tools = (body.tools ?? []).map(t => { const fn = t.function ?? t; return { name: fn.name, parameters: fn.parameters }; });
    const last = body.messages?.at(-1) ?? {};
    return { tools, role: last.role, result: last.role === 'tool' ? textOf(last.content) : null };
  }
  if (protocol === 'openai-responses') {
    const tools = (body.tools ?? []).map(t => { const fn = t.function ?? t; return { name: fn.name, parameters: fn.parameters }; });
    const last = body.input?.at(-1) ?? {};
    return { tools, role: last.type === 'function_call_output' ? 'tool' : last.role,
      result: last.type === 'function_call_output' ? textOf(last.output) : null };
  }
  if (protocol === 'anthropic-messages') {
    const tools = (body.tools ?? []).map(t => ({ name: t.name, parameters: t.input_schema }));
    const last = body.messages?.at(-1) ?? {};
    const block = Array.isArray(last.content) ? [...last.content].reverse().find(b => b?.type === 'tool_result') : null;
    return { tools, role: block ? 'tool' : last.role, result: block ? textOf(block.content) : null };
  }
  const tools = (body.tools ?? []).flatMap(t => t.functionDeclarations ?? [])
    .map(t => ({ name: t.name, parameters: t.parameters }));
  const last = body.contents?.at(-1) ?? {};
  const call = [...(last.parts ?? [])].reverse().find(p => p?.functionResponse)?.functionResponse;
  const response = call?.response;
  const result = typeof response === 'string' ? response : response?.result ?? response?.error ?? null;
  return { tools, role: call ? 'tool' : last.role, result: result === null ? null : String(result) };
}

function assertTools(tools, snapshot) {
  const names = new Set(tools.map(t => t.name));
  for (const name of ['edit', 'grep', 'read']) assert.ok(names.has(name), `缺少 ${name}`);
  assert.ok(!names.has('write') && !names.has('bash'), '回放不应提供 write 或 bash');
  const edit = tools.find(t => t.name === 'edit');
  const properties = edit?.parameters?.properties ?? {};
  const item = properties.edits?.items?.properties ?? {};
  if (snapshot) {
    assert.ok('revision' in properties, '快照 edit 定义缺少 revision');
    for (const key of ['op', 'start', 'end', 'content']) assert.ok(key in item, `快照 edit 定义缺少 ${key}`);
    for (const key of ['oldText', 'newText']) assert.ok(!(key in item) && !(key in properties), `快照 edit 定义混入 ${key}`);
  } else {
    for (const key of ['oldText', 'newText']) assert.ok(key in item, `精确 edit 定义缺少 ${key}`);
    for (const key of ['op', 'start', 'end', 'content']) assert.ok(!(key in item), `精确 edit 定义混入 ${key}`);
    assert.ok(!('revision' in properties), '精确 edit 定义混入 revision');
  }
}

async function replay(test) {
  const snapshot = snapshotIds.has(test.id);
  const root = mkdtempSync(join(tmpdir(), 'pragent-pce-'));
  const workspace = join(root, '工作区');
  const path = test.path ?? 'main.ts';
  const file = join(workspace, path);
  const correction = !values['first-pass-only'] && test.correction;
  let corrected = false;
  let turn = 0;
  let failure;
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.method, 'POST');
      assert.equal(req.url, protocolConfig[protocol].route, '请求路径不符');
      let body = '';
      req.setEncoding('utf8');
      for await (const part of req) body += part;
      const parsed = JSON.parse(body);
      const { tools, role, result } = inspectRequest(parsed);
      assertTools(tools, snapshot);
      if (turn === 0) {
        assert.equal(role, 'user', '首轮消息角色不是 user');
        reply(res, test.grep ? { name: 'grep', args: { path, pattern: test.grep } } : { name: 'read', args: { path, ...test.read } });
      } else if (turn === 1) {
        assert.equal(role, 'tool', '未收到读取工具结果');
        const sample = test.before.replace(/^\uFEFF/, '').split(/\r?\n/)[(test.read?.offset ?? 1) - 1];
        assert.ok(result?.includes(sample), '模型未收到目标行');
        let revision;
        if (snapshot) {
          const lines = result.split(/\r?\n/);
          const marker = lines.findIndex(l => /^\[revision=r[0-9a-f]{12}\]$/.test(l));
          assert.ok(marker >= 0, '读取结果缺少独立的 revision 行');
          revision = lines[marker].match(/^\[revision=(r[0-9a-f]{12})\]$/)[1];
          assert.ok(lines.slice(marker + 1).some(l => l.trim().length > 0), 'revision 行后缺少工具数据');
          assert.ok(lines.slice(marker + 1).join('\n').includes(sample), 'revision 行未位于目标数据之前');
        }
        if (test.external) writeFileSync(file, test.external);
        reply(res, { name: 'edit', args: snapshot ? { path, revision, edits: test.edits } : { path, edits: test.edits } });
      } else if (turn === 2 && correction) {
        assert.equal(role, 'tool', '未收到编辑工具结果');
        reply(res, { name: 'read', id: 'read-2', args: { path, offset: correction.line, limit: 1 } });
      } else if (turn === 3 && correction && result?.split('\n')[0] === `${correction.line}| ${correction.observed}`) {
        corrected = true;
        reply(res, { name: 'edit', id: 'edit-2', args: { path, edits: [correction.edit] } });
      } else {
        assert.equal(turn, 2 + Number(Boolean(correction)) + Number(corrected));
        assert.equal(role, 'tool', '最终回复前未收到工具结果');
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
    writeFileSync(file, test.before);
    writeFileSync(join(workspace, 'untouched.ts'), test.before);
    if (snapshot) writeFileSync(join(root, 'settings.json'), JSON.stringify({ editMode: 'snapshot' }));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const baseUrl = `http://127.0.0.1:${server.address().port}${protocolConfig[protocol].basePath}`;
    writeFileSync(join(root, 'models.json'), JSON.stringify({ providers: { replay: {
      baseUrl, api: protocol, apiKey: 'offline', models: [{ id: 'local-replay', contextWindow: 128000, maxTokens: 4096 }],
    } } }));
    const run = promisify(execFile)(cli, ['--mode', 'json', '--no-session', '--provider', 'replay', '--model', 'local-replay',
      '--tools', 'read,grep,edit', '--cwd', workspace, test.task], {
      cwd: workspace, windowsHide: true, timeout: 20_000, maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, PRAGENT_AGENT_DIR: root, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost' },
    });
    run.child.stdin.end();
    const { stdout } = await run;
    assert.equal(turn, 3 + Number(Boolean(correction)) + Number(corrected), '模型回放不完整');
    return score(test, workspace, stdout, { reread: Boolean(correction), corrected, snapshot });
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
const firstPass = results.filter(r => r.passed && r.firstPass).length;
if (values.json) console.log(JSON.stringify({ mode: 'offline-replay', protocol, firstPass, passed, total, results }));
else console.log(`PCE 离线回放（${protocol}）：首次 ${firstPass}/${total}，最终 ${passed}/${total}，不衡量真实模型能力或费用。`);
if (passed !== total) process.exitCode = 1;
