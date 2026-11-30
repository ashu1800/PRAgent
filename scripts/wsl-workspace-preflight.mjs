import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const [distro, cli, desktopFixture] = process.argv.slice(2);
assert.equal(process.platform, 'win32', 'This check must launch WSL from Windows');
assert.match(distro ?? '', /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
assert.ok(cli?.startsWith('/') && !cli.startsWith('/mnt/'), 'Use a Linux CLI path in the distribution');

const fixture = `/tmp/pragent-wsl-${randomUUID()}`;
const workspace = `${fixture}/workspace`;
const config = `${fixture}/profile`;
const filename = 'wsl runtime.txt';
const content = 'WSL runtime canary\r\n工作区\r\n';
function run(program, args, { cwd = '/', input } = {}) {
  const result = spawnSync('wsl.exe', ['--distribution', distro, '--cd', cwd, '--exec', program, ...args], {
    input, encoding: 'utf8', timeout: 30_000, windowsHide: true,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout;
}

const kernel = run('cat', ['/proc/sys/kernel/osrelease']).trim();
assert.match(kernel, /microsoft-standard.*wsl2/i);
run('mkdir', ['--', fixture]);
try {
  run('mkdir', ['--', workspace, config]);
  run('tee', [filename], { cwd: workspace, input: content });
  run('tee', [`${config}/settings.json`], { input: '{"shellPath":"/bin/bash"}' });
  run('git', ['init', '-q', '-b', 'wsl-fixture'], { cwd: workspace });
  const commands = {
    protocol: { type: 'get_protocol' },
    workspace: { type: 'workspace_info' },
    tree: { type: 'workspace_tree' },
    preview: { type: 'workspace_preview', path: filename },
    git: { type: 'workspace_git_status' },
    bash: { type: 'bash', command: 'pwd -P; cat /proc/sys/kernel/osrelease; git branch --show-current', excludeFromContext: true },
  };
  const input = Object.entries(commands).map(([id, command]) => JSON.stringify({ id, ...command })).join('\n') + '\n';
  const result = run('env', [`PRAGENT_AGENT_DIR=${config}`, cli, '--mode', 'rpc', '--no-session', '--no-tools', '--cwd', workspace], { cwd: fixture, input });
  const replies = new Map();
  for (const line of result.trim().split(/\r?\n/)) {
    const record = JSON.parse(line);
    assert.equal(record.protocolVersion, 1);
    if (record.type !== 'response') continue;
    assert.ok(!replies.has(record.id) && Object.hasOwn(commands, record.id));
    assert.equal(record.command, commands[record.id].type);
    assert.equal(record.success, true, record.error);
    replies.set(record.id, record.data);
  }
  assert.equal(replies.size, Object.keys(commands).length);
  assert.deepEqual(replies.get('protocol'), { protocol: 'pragent-cli', version: 1 });
  assert.equal(replies.get('workspace').workspaceProtocol, 1);
  assert.equal(replies.get('workspace').os, 'linux');
  assert.equal(replies.get('workspace').cwd, workspace);
  assert.ok(replies.get('tree').files.some((file) => file.relPath === filename));
  assert.equal(replies.get('preview').content, content);
  assert.equal(replies.get('git').branch, 'wsl-fixture');
  assert.deepEqual(replies.get('git').files, [{ path: filename, index: '?', worktree: '?' }]);
  assert.equal(replies.get('bash').exitCode, 0);
  assert.deepEqual(replies.get('bash').output.trim().split('\n'), [workspace, kernel, 'wsl-fixture']);
  console.log('WSL2 workspace preflight: CLI, files, Git and Shell agree');
  if (desktopFixture) {
    const desktop = spawnSync(desktopFixture, [distro, cli, workspace, filename], {
      encoding: 'utf8', timeout: 65_000, windowsHide: true,
    });
    if (desktop.error) throw desktop.error;
    assert.equal(desktop.status, 0, desktop.stderr || desktop.stdout);
    console.log(desktop.stdout.trim());
  }
} finally {
  assert.match(fixture, /^\/tmp\/pragent-wsl-[\da-f-]{36}$/);
  run('rm', ['-rf', '--', fixture]);
}
