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

const modelFixture = String.raw`
import http.server, json, sys

class Model(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        tools = {tool['function']['name'] for tool in request['tools']}
        assert tools == {'read', 'ls', 'find', 'grep'}
        messages = request['messages']
        result = next((message for message in reversed(messages) if message['role'] == 'tool'), None)
        if result is None:
            calls = [{'index': 0, 'id': 'wsl-read', 'type': 'function', 'function': {
                'name': 'read', 'arguments': json.dumps({'path': 'wsl runtime.txt'})}}]
            delta, reason = {'tool_calls': calls}, 'tool_calls'
        else:
            assert 'WSL runtime canary' in result['content']
            delta, reason = {'content': 'Read confirmed inside WSL2'}, 'stop'
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.end_headers()
        for payload in [{'delta': delta}, {'delta': {}, 'finish_reason': reason}]:
            self.wfile.write(('data: ' + json.dumps({'choices': [{'index': 0, **payload}]}) + '\n\n').encode())
        self.wfile.write(b'data: [DONE]\n\n')

server = http.server.HTTPServer(('127.0.0.1', 0), Model)
with open(sys.argv[1], 'w') as port:
    print(server.server_port, file=port)
server.serve_forever()
`;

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
    const model = `${fixture}/model.py`;
    const portFile = `${fixture}/port`;
    const pidFile = `${fixture}/pid`;
    const wrappedCli = `${fixture}/pragent-cli`;
    const quote = (value) => `'${value.replaceAll("'", "'\"'\"'")}'`;
    run('tee', [model], { input: modelFixture });
    run('tee', [wrappedCli], { input: `#!/bin/sh\nexec env PRAGENT_AGENT_DIR=${quote(config)} ${quote(cli)} "$@"\n` });
    run('chmod', ['700', wrappedCli]);
    const port = run('/bin/sh', ['-c', 'python3 "$1" "$2" </dev/null >"$3" 2>&1 & echo $! >"$4"; for i in $(seq 1 50); do if test -s "$2"; then cat "$2"; exit 0; fi; sleep .1; done; cat "$3" >&2; exit 1', 'fixture', model, portFile, `${fixture}/model.log`, pidFile]).trim();
    assert.match(port, /^\d{1,5}$/);
    run('tee', [`${config}/settings.json`], { input: JSON.stringify({ defaultProvider: 'fixture', defaultModel: 'm', permissionMode: 'full' }) });
    run('tee', [`${config}/models.json`], { input: JSON.stringify({ providers: { fixture: { baseUrl: `http://127.0.0.1:${port}`, api: 'openai-completions', apiKey: 'test-only-key', models: [{ id: 'm', contextWindow: 65536 }] } } }) });
    const desktop = spawnSync(desktopFixture, [distro, wrappedCli, workspace, filename], {
      encoding: 'utf8', timeout: 65_000, windowsHide: true,
    });
    if (desktop.error) throw desktop.error;
    assert.equal(desktop.status, 0, desktop.stderr || desktop.stdout);
    console.log(desktop.stdout.trim());
  }
} finally {
  assert.match(fixture, /^\/tmp\/pragent-wsl-[\da-f-]{36}$/);
  if (desktopFixture) run('/bin/sh', ['-c', 'if test -s "$1"; then kill "$(cat "$1")" 2>/dev/null || :; fi', 'fixture', `${fixture}/pid`]);
  run('rm', ['-rf', '--', fixture]);
}
