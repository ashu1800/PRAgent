import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const executable = resolve(process.argv[2] ?? `src-tauri/target/debug/pragent-cli${process.platform === 'win32' ? '.exe' : ''}`);
const config = mkdtempSync(join(tmpdir(), 'pragent-rpc-smoke-'));
try {
  writeFileSync(join(config, 'settings.json'), '{"permissionMode":"readOnly"}');
  const workspace = join(config, '工作区 #rpc');
  const source = '验收文件.txt';
  const contents = 'one\r\n工作区唯一内容\r\n';
  mkdirSync(workspace);
  writeFileSync(join(workspace, source), contents);
  writeFileSync(join(workspace, 'too-large.svg'), Buffer.alloc(512 * 1024 + 1));
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: workspace, encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0, result.stderr ?? result.error);
  };
  git('init', '-q', '-b', 'workspace-smoke');
  writeFileSync(join(workspace, '.git', 'info', 'exclude'), 'too-large.svg\n');
  const commands = ['get_protocol', 'get_state', 'get_messages', 'get_session_stats', 'workspace_info', 'workspace_tree', 'workspace_git_status'];
  const requests = [...commands.map((type) => ({ id: type, type })),
    { id: 'outside', type: 'workspace_preview', path: '../settings.json' },
    { id: 'too-large', type: 'workspace_preview', path: 'too-large.svg' },
    { id: 'preview', type: 'workspace_preview', path: source }];
  const input = requests.map((request) => JSON.stringify(request)).join('\n') + '\n';
  const result = spawnSync(executable, ['--mode', 'rpc', '--no-session', '--no-tools', '--cwd', workspace], {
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
  assert.equal(replies.length, requests.length);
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
  assert.equal(realpathSync.native(byId.get('workspace_info').data.cwd), realpathSync.native(workspace));
  assert.equal(byId.get('workspace_info').data.workspaceProtocol, 1);
  assert.equal(byId.get('workspace_tree').data.files.find((file) => file.relPath === source)?.name, source);
  assert.equal(byId.get('workspace_git_status').data.branch, 'workspace-smoke');
  assert.deepEqual(byId.get('workspace_git_status').data.files, [{ path: source, index: '?', worktree: '?' }]);
  assert.equal(byId.get('outside').success, false);
  assert.equal(byId.get('too-large').success, false);
  assert.equal(byId.get('preview').success, true);
  assert.equal(byId.get('preview').data.content, contents);
  assert.equal(existsSync(join(workspace, '.git', 'index')), false);
  assert.equal(existsSync(join(config, 'sessions')), false);
  console.log('PRAgent JSONL RPC v1: read-only smoke test passed');
} finally {
  const allowedParent = resolve(tmpdir());
  const target = resolve(config);
  assert.ok(target.startsWith(join(allowedParent, 'pragent-rpc-smoke-')));
  rmSync(target, { recursive: true, force: true });
}
