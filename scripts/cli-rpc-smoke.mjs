import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const executable = resolve(process.argv[2] ?? `src-tauri/target/debug/pragent-cli${process.platform === 'win32' ? '.exe' : ''}`);
const config = mkdtempSync(join(tmpdir(), 'pragent-rpc-smoke-'));
try {
  writeFileSync(join(config, 'settings.json'), '{"permissionMode":"readOnly"}');
  const commands = ['get_protocol', 'get_state', 'get_messages', 'get_session_stats'];
  const input = commands.map((type) => JSON.stringify({ id: type, type })).join('\n') + '\n';
  const result = spawnSync(executable, ['--mode', 'rpc', '--no-session', '--no-tools'], {
    cwd: config,
    env: { ...process.env, PRAGENT_AGENT_DIR: config },
    input,
    encoding: 'utf8',
    timeout: 20_000,
    windowsHide: true,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  const replies = result.stdout.trim().split(/\r?\n/).map((line) => JSON.parse(line));
  assert.equal(replies.length, commands.length);
  const byId = new Map(replies.map((reply) => [reply.id, reply]));
  for (const command of commands) {
    const reply = byId.get(command);
    assert.equal(reply?.protocolVersion, 1);
    assert.equal(reply.type, 'response');
    assert.equal(reply.command, command);
    assert.equal(reply.success, true);
  }
  assert.deepEqual(byId.get('get_protocol').data, { protocol: 'pragent-cli', version: 1 });
  assert.equal(byId.get('get_state').data.isStreaming, false);
  assert.equal(byId.get('get_state').data.sessionFile, '');
  assert.deepEqual(byId.get('get_messages').data.messages, []);
  assert.equal(typeof byId.get('get_session_stats').data.contextWindow, 'number');
  assert.equal(existsSync(join(config, 'sessions')), false);
  console.log('PRAgent JSONL RPC v1: read-only smoke test passed');
} finally {
  const allowedParent = resolve(tmpdir());
  const target = resolve(config);
  assert.ok(target.startsWith(join(allowedParent, 'pragent-rpc-smoke-')));
  rmSync(target, { recursive: true, force: true });
}
