import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { modelEvalCases } from './model-eval-cases.mjs';

const exec = promisify(execFile);
const testCommand = 'node --test test.mjs';
const testCommands = new Set([testCommand, 'node --test ./test.mjs', 'node --test']);
const { values } = parseArgs({ options: {
  provider: { type: 'string' }, model: { type: 'string' }, thinking: { type: 'string', default: 'off' },
  'agent-dir': { type: 'string' }, cli: { type: 'string' }, case: { type: 'string' }, group: { type: 'string' },
  'verification-loop': { type: 'string', default: 'both' },
  repeat: { type: 'string', default: '1' }, timeout: { type: 'string', default: '120000' },
  json: { type: 'boolean' }, help: { type: 'boolean' },
} });

if (values.help) {
  console.log('node scripts/pce/model-eval.mjs --provider ID --model ID [--verification-loop both|on|off] [--case ID] [--group ID] [--repeat N] [--thinking LEVEL] [--timeout MS] [--agent-dir PATH] [--cli PATH] [--json]');
  console.log('题目 ' + modelEvalCases.map(test => test.id).join('、'));
  process.exit(0);
}

const loopMode = values['verification-loop'];
const repeat = Number(values.repeat);
const timeout = Number(values.timeout);
assert.ok(['both', 'on', 'off'].includes(loopMode), '--verification-loop 必须是 both、on 或 off');
assert.ok(Number.isSafeInteger(repeat) && repeat > 0, '--repeat 必须是正整数');
assert.ok(Number.isSafeInteger(timeout) && timeout > 0, '--timeout 必须是正整数（毫秒）');
assert.ok(values.provider && values.model, '请指定 --provider 和 --model');

const cli = resolve(values.cli ?? 'src-tauri/target/debug/pragent-cli' + (process.platform === 'win32' ? '.exe' : ''));
const profile = resolve(values['agent-dir'] ?? (process.env.PRAGENT_AGENT_DIR || join(homedir(), '.pragent')));
const modelsPath = join(profile, 'models.json');
assert.ok(existsSync(cli), '找不到 CLI ' + cli);
assert.ok(existsSync(modelsPath), '找不到模型配置 ' + modelsPath);
const { providers } = JSON.parse(readFileSync(modelsPath, 'utf8'));
assert.ok(providers[values.provider]?.models.some(model => model.id === values.model)
  && !providers[values.provider].disabled, '找不到指定的已启用模型');
const selected = modelEvalCases.filter(test => (!values.case || test.id === values.case)
  && (!values.group || test.group === values.group))
  .map(test => ({ ...test, files: typeof test.files === 'function' ? test.files() : test.files }));
assert.ok(selected.length, '没有匹配的评测任务');
const authPath = join(profile, 'auth.json');
const auth = existsSync(authPath) ? JSON.parse(readFileSync(authPath, 'utf8').trim() || '{}') : {};
const providerAuth = Object.fromEntries(Object.entries(auth).filter(([key]) =>
  key === values.provider || key.startsWith(values.provider + '::key:')));
const tempDir = realpathSync(tmpdir());

function writeFixture(dir, files) {
  mkdirSync(dir);
  for (const [name, source] of Object.entries(files)) writeFileSync(join(dir, name), source);
}

function scoreEvents(events) {
  const args = new Map(events.filter(event => event.type === 'toolCallReady')
    .map(event => [event.toolCallId, event.arguments]));
  const ends = events.filter(event => event.type === 'toolExecEnd');
  let firstEdit = Infinity;
  let lastEdit = Infinity;
  const tests = [];
  for (const [index, event] of ends.entries()) {
    const details = event.result?.details;
    if (['edit', 'write'].includes(event.toolName) && !event.isError && !details?.fileUnchanged) {
      firstEdit = Math.min(firstEdit, index);
      lastEdit = index;
    }
    const call = args.get(event.toolCallId);
    const command = call?.command?.trim().replace(/\s+/g, ' ');
    if (event.toolName === 'bash' && (!call?.cwd || call.cwd === '.')
      && testCommands.has(command)
      && Number.isInteger(details?.exitCode) && details.signal == null
      && !['timedOut', 'aborted', 'cancelled', 'killed'].some(key => details[key])
      && (!details.jobId || details.status === 'finished')) {
      tests.push({ index, exitCode: details.exitCode });
    }
  }
  const postEdit = tests.filter(test => test.index > firstEdit);
  const lastTest = tests.at(-1);
  const usageRows = events.filter(event => event.type === 'messageEnd' && event.usage);
  const tokenKeys = ['input', 'output', 'cacheRead', 'cacheWrite'];
  return {
    toolCalls: ends.length,
    bashCommands: ends.filter(event => event.toolName === 'bash').map(event => ({
      command: args.get(event.toolCallId)?.command ?? null,
      exitCode: Number.isInteger(event.result?.details?.exitCode) ? event.result.details.exitCode : null,
    })),
    observedTestExitCodes: tests.map(test => test.exitCode),
    firstTestAfterEdit: postEdit[0]?.exitCode ?? null,
    validatedAfterLastEdit: !!lastTest && lastTest.index > lastEdit && lastTest.exitCode === 0,
    verificationRecorded: ends.some(event => event.toolName === 'record_verification'
      && !event.isError && event.result?.details?.verification),
    usage: usageRows.length ? Object.fromEntries(tokenKeys.map(key => [key,
      usageRows.reduce((sum, event) => sum + (event.usage[key] ?? 0), 0)])) : null,
  };
}

async function grade(test, workspace, gradeDir, env) {
  const names = [...Object.keys(test.files), 'test.mjs'];
  const entries = readdirSync(workspace, { withFileTypes: true });
  if (entries.length !== names.length || entries.some(entry => !entry.isFile() || !names.includes(entry.name))
      || readFileSync(join(workspace, 'test.mjs'), 'utf8') !== test.test) {
    return 'files-out-of-scope';
  }
  mkdirSync(gradeDir);
  for (const name of names) copyFileSync(join(workspace, name), join(gradeDir, name));
  writeFileSync(join(gradeDir, 'acceptance.mjs'), test.hidden);
  try {
    await exec(process.execPath, ['--test', 'test.mjs', 'acceptance.mjs'], {
      cwd: gradeDir, env, timeout: 15000, windowsHide: true,
    });
    return 'passed';
  } catch (error) {
    if (error.killed) return 'tests-timeout';
    if (error.code !== 1) throw error;
    return 'tests-failed';
  }
}

async function runCase(test, enabled, attempt) {
  const root = mkdtempSync(join(tempDir, 'pragent-model-eval-'));
  try {
    const workspace = join(root, 'workspace');
    const agentDir = join(root, 'profile');
    writeFixture(workspace, { ...test.files, 'test.mjs': test.test });
    mkdirSync(agentDir);
    writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: {
      [values.provider]: providers[values.provider],
    } }), { mode: 0o600 });
    if (Object.keys(providerAuth).length) {
      writeFileSync(join(agentDir, 'auth.json'), JSON.stringify(providerAuth), { mode: 0o600 });
    }
    writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({
      verificationLoop: enabled, bashAutoBackgroundSecs: 0,
    }));

    const args = ['--mode', 'json', '--no-session', '--provider', values.provider, '--model', values.model,
      '--thinking', values.thinking, '--tools', 'read,grep,find,ls,bash,edit,write,record_verification',
      '--cwd', workspace, test.task + '\n项目测试命令为 ' + testCommand + '。'];
    const env = { ...process.env };
    if (Object.keys(test.files).some(path => path.endsWith('.ts'))) {
      env.NODE_OPTIONS = [env.NODE_OPTIONS, '--experimental-strip-types'].filter(Boolean).join(' ');
    }
    const started = performance.now();
    const run = exec(cli, args, {
      cwd: workspace, env: { ...env, PRAGENT_AGENT_DIR: agentDir },
      timeout, windowsHide: true, maxBuffer: 16 * 1024 * 1024,
    });
    run.child.stdin.end();
    let runStatus = 'completed';
    let stdout;
    try {
      ({ stdout } = await run);
    } catch (error) {
      if (!Object.hasOwn(error, 'stdout')) throw error;
      stdout = error.stdout;
      runStatus = error.killed ? 'timeout' : 'cli-error';
    }
    const elapsedMs = Math.round(performance.now() - started);
    // A process stopped by the deadline can leave a partial JSONL line.
    const lines = (runStatus === 'completed' ? stdout : stdout.slice(0, stdout.lastIndexOf('\n') + 1))
      .trim().split(/\r?\n/).filter(Boolean);
    const events = lines.map(line => JSON.parse(line));
    assert.ok(events.every(event => event.protocolVersion === 1), 'CLI JSONL 协议版本不符');
    const finish = events.at(-1);
    if (runStatus === 'completed' && (finish?.type !== 'runFinished' || finish.status !== 'completed')) {
      runStatus = 'invalid-terminal-event';
    }
    const acceptance = await grade(test, workspace, join(root, 'grade'), env);
    return {
      id: test.id, attempt, verificationLoop: enabled, runStatus, errorKind: finish?.errorKind ?? null,
      acceptance, taskSuccess: runStatus === 'completed' && acceptance === 'passed',
      elapsedMs, ...scoreEvents(events),
    };
  } finally {
    assert.equal(dirname(resolve(root)), tempDir);
    rmSync(root, { recursive: true, force: true });
  }
}

const results = [];
for (let attempt = 1; attempt <= repeat; attempt++) {
  for (const [index, test] of selected.entries()) {
    const modes = loopMode === 'both' ? [false, true] : [loopMode === 'on'];
    if ((index + attempt) % 2 === 0) modes.reverse();
    for (const enabled of modes) {
      const result = await runCase(test, enabled, attempt);
      results.push(result);
      if (!values.json) console.log([result.id, enabled ? 'on' : 'off', result.runStatus,
        result.acceptance, result.elapsedMs + 'ms'].join(' '));
    }
  }
}

const summary = {};
for (const enabled of [false, true]) {
  const rows = results.filter(result => result.verificationLoop === enabled);
  if (rows.length) summary[enabled ? 'on' : 'off'] = {
    total: rows.length,
    completed: rows.filter(result => result.runStatus === 'completed').length,
    passed: rows.filter(result => result.taskSuccess).length,
    firstObservedPostEditTestPassed: rows.filter(result => result.firstTestAfterEdit === 0).length,
    observedPostEditTest: rows.filter(result => result.firstTestAfterEdit !== null).length,
    validatedAfterLastEdit: rows.filter(result => result.validatedAfterLastEdit).length,
  };
}
console.log(JSON.stringify({
  provider: values.provider, model: values.model, thinking: values.thinking, timeout, summary, results,
}, null, values.json ? 2 : 0));
if (results.some(result => !result.taskSuccess)) process.exitCode = 1;

