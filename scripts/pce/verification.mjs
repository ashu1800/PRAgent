// R5 离线评测执行器：独立临时工作区，真实 CLI + 本地回环模拟模型。
// 仅监听 127.0.0.1，不联网、不安装依赖、不修改用户目录；支持 --case/--group/--cli/--json。
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { verificationCases } from './verification-cases.mjs';
import { startMcpFixture } from './verification-mcp.mjs';

const { values } = parseArgs({ options: {
  cli: { type: 'string' }, case: { type: 'string' }, group: { type: 'string' }, json: { type: 'boolean' },
} });
const cli = resolve(values.cli ?? `src-tauri/target/debug/pragent-cli${process.platform === 'win32' ? '.exe' : ''}`);
const selected = verificationCases.filter(test => (!values.case || test.id === values.case)
  && (!values.group || test.id.startsWith(`${values.group}-`)));
assert.ok(selected.length > 0, '没有匹配的验证评测任务');
assert.ok(existsSync(cli), `找不到 CLI：${cli}`);

// Windows 下显式指定本机 Git Bash 绝对路径，避免默认 shell 吞掉命令退出码。
function findWindowsGitBash() {
  const candidates = [];
  if (process.env.ProgramFiles) candidates.push(join(process.env.ProgramFiles, 'Git/bin/bash.exe'));
  if (process.env['ProgramFiles(x86)']) candidates.push(join(process.env['ProgramFiles(x86)'], 'Git/bin/bash.exe'));
  if (process.env.LOCALAPPDATA) candidates.push(join(process.env.LOCALAPPDATA, 'Programs/Git/bin/bash.exe'));
  candidates.push('C:/Program Files/Git/bin/bash.exe');
  const found = candidates.find(path => existsSync(path) && statSync(path).isFile());
  assert.ok(found, '找不到本机 Git Bash（Program Files/Git/bin/bash.exe）');
  return resolve(found);
}
const shellPath = process.platform === 'win32' ? findWindowsGitBash() : null;

function messageText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map(part => (typeof part === 'string' ? part : part?.text ?? '')).join('\n');
  }
  if (content && typeof content === 'object' && typeof content.text === 'string') return content.text;
  return '';
}

function resultText(end) {
  const content = end?.result?.content;
  if (!Array.isArray(content)) return '';
  return content.map(part => part?.text ?? '').join('\n');
}

function reply(res, call) {
  const delta = call
    ? { tool_calls: [{ index: 0, type: 'function', id: call.id,
      function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
    : { content: '完成' };
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  for (const chunk of [{ delta }, { delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }]) {
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, ...chunk }] })}\n\n`);
  }
  res.end('data: [DONE]\n\n');
}

function inspectRequest(body) {
  const tools = (body.tools ?? []).map(tool => {
    const fn = tool.function ?? tool;
    return { name: fn.name, description: fn.description ?? '', parameters: fn.parameters };
  });
  const last = body.messages?.at(-1) ?? {};
  return {
    tools,
    role: last.role,
    toolCallId: last.tool_call_id,
    text: last.role === 'tool' ? messageText(last.content) : null,
  };
}

function checkSubset(actual, expected, where) {
  assert.ok(actual && typeof actual === 'object' && !Array.isArray(actual),
    `${where}: 期望对象，实际 ${JSON.stringify(actual)}`);
  for (const [key, value] of Object.entries(expected)) {
    assert.ok(Object.hasOwn(actual, key), `${where}: 缺少字段 ${key}`);
    if (value && typeof value === 'object' && !Array.isArray(value) && !(value instanceof RegExp)) {
      checkSubset(actual[key], value, `${where}.${key}`);
    } else {
      assert.deepEqual(actual[key], value, `${where}.${key} 不符`);
    }
  }
}

function checkText(expect, text, where) {
  const actual = text ?? '';
  for (const needle of expect.textIncludes ?? []) {
    assert.ok(actual.includes(needle), `${where}: 文本缺少 ${JSON.stringify(needle)}：${actual.slice(0, 400)}`);
  }
  for (const needle of expect.textExcludes ?? []) {
    assert.ok(!actual.includes(needle), `${where}: 文本不应包含 ${JSON.stringify(needle)}`);
  }
  for (const pattern of expect.textRegex ?? []) {
    const regex = pattern instanceof RegExp ? pattern : new RegExp(pattern);
    assert.match(actual, regex, `${where}: 文本不匹配 ${regex}`);
  }
  if (expect.cjk) assert.match(actual, /[\u4e00-\u9fff]/, `${where}: 文本应包含中文说明`);
}

function checkRequest(test, turn, tools, where) {
  const step = test.steps[turn];
  const request = (turn === test.steps.length ? test.finalRequest : step?.request) ?? {};
  const names = tools.map(tool => tool.name);
  const configured = test.tools.split(',').map(name => name.trim()).filter(Boolean);
  for (const name of configured) {
    assert.ok(names.includes(name), `${where}: 请求缺少已配置工具 ${name}`);
  }
  for (const name of request.toolsInclude ?? []) {
    assert.ok(names.includes(name), `${where}: 请求缺少工具 ${name}`);
  }
  for (const name of request.toolsExclude ?? []) {
    assert.ok(!names.includes(name), `${where}: 请求不应提供工具 ${name}`);
  }
  if (request.mcpToolsExact) {
    const actual = names.filter(name => name.startsWith('mcp__')).sort();
    const expected = [...request.mcpToolsExact].sort();
    assert.deepEqual(actual, expected, `${where}: MCP 工具集合不符`);
  }
  if (request.mcpSearch) {
    const search = tools.find(tool => tool.name === 'mcp_search');
    if (request.mcpSearch.present) assert.ok(search, `${where}: 请求缺少 mcp_search`);
    if (search) {
      for (const alias of request.mcpSearch.descriptionIncludes ?? []) {
        assert.ok(search.description.includes(alias),
          `${where}: mcp_search 描述缺少 ${alias}：${search.description}`);
      }
      for (const alias of request.mcpSearch.descriptionExcludes ?? []) {
        assert.ok(!search.description.includes(alias),
          `${where}: mcp_search 描述不应包含 ${alias}：${search.description}`);
      }
    }
  }
}

function checkEnd(test, index, end, expect, lastBashCallId) {
  const where = `${test.id} 步骤 ${index + 1} (${test.steps[index].call.name})`;
  const text = resultText(end);
  if (expect.isError !== undefined) {
    assert.equal(end.isError, expect.isError, `${where}: isError 不符：${text.slice(0, 300)}`);
  }
  const details = end.result?.details;
  if (expect.verificationRunAbsent) {
    assert.equal(details?.verificationRun, undefined, `${where}: 不应出现 verificationRun`);
  }
  if (expect.verificationRun) {
    assert.ok(details?.verificationRun && typeof details.verificationRun === 'object',
      `${where}: 缺少 details.verificationRun：${JSON.stringify(details)}`);
    for (const key of ['status', 'attempt', 'action']) {
      assert.ok(Object.hasOwn(details.verificationRun, key), `${where}: verificationRun 缺少 ${key}`);
    }
    for (const [key, value] of Object.entries(expect.verificationRun)) {
      assert.deepEqual(details.verificationRun[key], value, `${where}: verificationRun.${key} 不符`);
    }
  }
  if (expect.exitCode !== undefined) {
    assert.equal(details?.exitCode, expect.exitCode, `${where}: details.exitCode 不符`);
  }
  if (expect.timedOut !== undefined) {
    assert.equal(details?.timedOut, expect.timedOut, `${where}: details.timedOut 不符`);
  }
  if (expect.verificationAbsent) {
    assert.equal(details?.verification, undefined, `${where}: 报错时不应提供 details.verification`);
  }
  if (expect.verification) {
    assert.ok(details?.verification && typeof details.verification === 'object',
      `${where}: 缺少 details.verification：${JSON.stringify(details)}`);
    const expected = { ...expect.verification };
    if (expected.commandCallId === '$LAST_BASH_CALL_ID') {
      assert.ok(lastBashCallId, `${where}: 预期命令来源但之前没有 bash 调用`);
      expected.commandCallId = lastBashCallId;
    }
    checkSubset(details.verification, expected, `${where}.details.verification`);
  }
  if (expect.verificationSourceAbsent) {
    assert.ok(details?.verification && details.verification.source === undefined,
      `${where}: 无命令时不应挂 details.verification.source`);
  }
  for (const key of expect.verificationAbsentFields ?? []) {
    assert.equal(details?.verification?.[key], undefined,
      `${where}: 关闭开关时不应出现 details.verification.${key}`);
  }
  checkText(expect, text, `${where} 工具结果`);
}

function substitute(value, fixture) {
  if (Array.isArray(value)) return value.map(item => substitute(item, fixture));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = substitute(item, fixture);
    return out;
  }
  if (value === '$PAGE_URL') {
    assert.ok(fixture, '缺少本地 MCP 夹具，无法替换页面地址');
    return fixture.pageUrl;
  }
  return value;
}

function snapshotWorkspace(workspace) {
  const snapshot = new Map();
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const rel = relative(workspace, full).split('\\').join('/');
      if (entry.isDirectory()) walk(full);
      else snapshot.set(rel, readFileSync(full));
    }
  };
  walk(workspace);
  return snapshot;
}

function checkDisk(expected, snapshot, where) {
  const expectedPaths = Object.keys(expected).sort();
  const actualPaths = [...snapshot.keys()].sort();
  assert.deepEqual(actualPaths, expectedPaths,
    `${where}: 工作区文件列表不符（存在意外新建或删除的文件）：预期 ${JSON.stringify(expectedPaths)}，实际 ${JSON.stringify(actualPaths)}`);
  for (const path of expectedPaths) {
    const target = Buffer.from(expected[path], 'utf8');
    const actual = snapshot.get(path);
    assert.ok(actual?.equals(target),
      `${where}: ${path} 磁盘字节与预期不符：预期 ${JSON.stringify(expected[path].slice(0, 160))}，实际 ${JSON.stringify(actual?.toString('utf8').slice(0, 160))}`);
  }
}

async function replay(test) {
  const root = mkdtempSync(join(tmpdir(), 'pragent-r5-'));
  const workspace = join(root, 'workspace');
  const screenshotDir = join(root, 'shots');
  let turn = 0;
  let failure;
  let fixture = null;
  const requests = [];
  const homeDir = test.isolatedHome ? join(root, 'home') : null;

  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/v1/chat/completions', '请求路径不符');
      let body = '';
      req.setEncoding('utf8');
      for await (const part of req) body += part;
      const parsed = JSON.parse(body);
      const { tools, role, toolCallId, text } = inspectRequest(parsed);
      const where = `${test.id} 第 ${turn + 1} 次模型请求`;
      checkRequest(test, turn, tools, where);
      requests.push({
        turn,
        toolNames: tools.map(tool => tool.name),
        mcpSearchDescription: tools.find(tool => tool.name === 'mcp_search')?.description ?? null,
      });
      if (turn === 0) {
        assert.equal(role, 'user', '首轮消息角色不是 user');
      } else {
        assert.equal(role, 'tool', '未收到上一步工具结果');
        const previous = test.steps[turn - 1];
        assert.equal(toolCallId, `${previous.call.name}-${turn}`, '工具结果 tool_call_id 不符');
        checkText(previous.expect ?? {}, text, `${test.id} 模型收到的步骤 ${turn} 结果`);
      }
      if (turn < test.steps.length) {
        const step = test.steps[turn];
        reply(res, {
          name: step.call.name,
          id: `${step.call.name}-${turn + 1}`,
          args: substitute(step.call.args, fixture),
        });
      } else {
        assert.equal(turn, test.steps.length, '模型请求次数与步骤不符');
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
    if (homeDir) mkdirSync(homeDir);
    for (const [path, content] of Object.entries(test.files ?? {})) {
      const target = join(workspace, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
    for (const [path, content] of Object.entries(test.outside ?? {})) {
      const target = join(root, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
    if (test.mcp) {
      fixture = await startMcpFixture({ screenshotDir });
    }
    const settings = {
      ...(shellPath ? { shellPath } : {}),
      ...(test.settings ?? {}),
    };
    writeFileSync(join(root, 'settings.json'), JSON.stringify(settings));
    if (test.mcp) {
      const servers = {};
      if (test.mcp.playwright) {
        servers.playwright = {
          url: fixture.playwrightUrl,
          defaultToolExposure: 'deferred',
          ...test.mcp.playwright,
        };
      }
      if (test.mcp.context7) {
        servers.context7 = {
          url: fixture.context7Url,
          defaultToolExposure: 'deferred',
          ...test.mcp.context7,
        };
      }
      writeFileSync(join(root, 'mcp.json'), JSON.stringify({ mcpServers: servers }));
    }
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
    writeFileSync(join(root, 'models.json'), JSON.stringify({ providers: { replay: {
      baseUrl,
      api: 'openai-completions',
      apiKey: 'offline',
      models: [{ id: 'local-replay', contextWindow: 128000, maxTokens: 4096 }],
    } } }));
    const env = {
      ...process.env,
      PRAGENT_AGENT_DIR: root,
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost',
      ...(homeDir ? { HOME: homeDir, USERPROFILE: homeDir, CODEX_HOME: join(homeDir, '.codex') } : {}),
    };
    const run = promisify(execFile)(cli, ['--mode', 'json', '--no-session', '--provider', 'replay',
      '--model', 'local-replay', '--tools', test.tools, '--cwd', workspace, test.task], {
      cwd: workspace, windowsHide: true, timeout: 90_000, maxBuffer: 8 * 1024 * 1024, env,
    });
    run.child.stdin.end();
    const { stdout } = await run;
    assert.equal(turn, test.steps.length + 1, '模型回放不完整');
    const events = stdout.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
    assert.ok(events.every(event => event.protocolVersion === 1), 'CLI 协议版本不匹配');
    assert.equal(events[0].type, 'session', '首事件不是 session');
    assert.equal(events.at(-1).type, 'runFinished', '末事件不是 runFinished');
    assert.equal(events.at(-1).status, 'completed', '运行未正常完成');
    const starts = events.filter(event => event.type === 'toolExecStart');
    const ends = events.filter(event => event.type === 'toolExecEnd');
    assert.deepEqual(starts.map(event => event.toolCallId), ends.map(event => event.toolCallId),
      '工具调用与终态不匹配');
    const expectedNames = test.steps.map(step => step.call.name);
    assert.deepEqual(starts.map(event => event.toolName), expectedNames, '工具调用名称与步骤不符');
    assert.deepEqual(ends.map(event => event.toolName), expectedNames, '工具终态名称与步骤不符');
    assert.equal(new Set(ends.map(event => event.toolCallId)).size, expectedNames.length, '工具调用 ID 重复');

    let lastBashCallId = null;
    for (const [index, step] of test.steps.entries()) {
      const end = ends[index];
      checkEnd(test, index, end, step.expect ?? {}, lastBashCallId);
      if (step.call.name === 'bash') lastBashCallId = end.toolCallId;
    }

    checkDisk(test.filesAfter ?? test.files ?? {}, snapshotWorkspace(workspace), test.id);
    for (const [path, content] of Object.entries(test.outside ?? {})) {
      assert.equal(readFileSync(join(root, path), 'utf8'), content,
        `${test.id}: 工作区外文件被修改 ${path}`);
    }
    if (homeDir) {
      assert.deepEqual(readdirSync(homeDir), [], `${test.id}: 模拟用户目录被写入文件`);
    }
    if (test.verify) {
      await test.verify({ fixture, root, workspace, homeDir, events, starts, ends, requests });
    }
    return { toolCalls: ends.length };
  } catch (err) {
    throw failure ?? err;
  } finally {
    server.close();
    server.closeAllConnections();
    if (fixture) await fixture.close().catch(() => {});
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
if (values.json) console.log(JSON.stringify({ mode: 'offline-verification', passed, total, results }));
else console.log(`R5 本机验证与 MCP 离线回放：${passed}/${total}，不联网、不安装依赖，不衡量真实模型能力或费用。`);
if (passed !== total) process.exitCode = 1;
