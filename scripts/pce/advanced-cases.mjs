// R6 审查、协调与权限：工具参数来自本地模拟模型；运行状态与证据必须来自真实 CLI。
import assert from 'node:assert/strict';

const step = (name, args, check, error = false) => ({ name, args, check, error });
const reviewArgs = { question: '检查数组边界', context: 'function last(a) { return a[a.length]; }' };
const review = (args, check, error = false) => step('code_advisor', args, check, error);
const ok = review(reviewArgs, ({ data }) => {
  assert.deepEqual(data, { review: '索引超出数组边界。', model: 'local-replay', advisoryOnly: true });
});
const exhausted = review({ ...reviewArgs, question: '再审一次' }, ({ text }) => assert.match(text, /预算已用完/), true);
const rejected = review(reviewArgs, ({ text }) => assert.match(text, /未采纳/), true);
const advisor = (id, task, response, steps) => ({
  id: `advisor-0${id}`, task, tools: 'code_advisor', settings: { codeAdvisor: true },
  files: { 'AGENTS.md': '仅主会话指令 MAIN_ONLY_MARKER\n' },
  advisor: { args: reviewArgs, response }, steps,
});
const create = (n, write_scopes, blocked_by = []) => step('team_task_create', {
  subject: `任务${n}`, description: '验证依赖与范围', write_scopes, blocked_by,
}, ({ data }) => {
  assert.equal(data.id, `task-${n}`);
  assert.equal(data.revision, 1);
});
const update = (n, action, expected_revision) => step('team_task_update', {
  task_id: `task-${n}`, action, expected_revision,
}, ({ data }) => assert.equal(data.revision, expected_revision + 1));
const board = check => step('team_coordination', {}, ({ data }) => {
  assert.equal(data.advisoryOnly, true);
  check(data);
});
const receipt = check => step('team_coordination', { task_id: 'task-1' }, ({ data, text }) => {
  assert.equal(data.taskId, 'task-1');
  assert.equal(data.advisoryOnly, true);
  assert.equal(data.revision, 3);
  assert.equal(data.receipt.sourceAgent, 'lead');
  assert.doesNotMatch(text, /PRIVATE_OUTPUT/);
  check(data.receipt);
});
const team = (id, task, steps, extra = {}) => ({
  id: `team-0${id}`, task, tools: 'team_coordination', settings: { teamCoordination: true }, steps, ...extra,
});
const claim = update(1, 'claim', 1);
const complete = update(1, 'complete', 2);
const start = [create(1, ['src/a.ts']), claim];
const command = 'node --test test.mjs';
const testFile = { 'test.mjs': "import test from 'node:test';\ntest('PRIVATE_OUTPUT', () => {});\n" };
const run = step('bash', { command }, ({ details }) => assert.equal(details.exitCode, 0));
const recordArgs = { summary: 'PRIVATE_OUTPUT', status: 'passed', reproduce: command, after: '1 项测试通过' };
const all = ['code_advisor', 'code_graph', 'code_debug', 'team_coordination'];
const allEnabled = { codeAdvisor: true, codeGraph: true, codeDebug: true, teamCoordination: true };
const disabled = (id, task, settings, extra = {}) => ({
  id: `scope-0${id}`, task, settings, tools: ['read', ...all].join(','), visible: [],
  steps: all.map(name => step(name, name === 'code_advisor' ? reviewArgs : {}, ({ text }) => {
    assert.match(text, /未开启|权限范围|Plan Mode/);
  }, true)), ...extra,
});

export const advancedCases = [
  advisor(1, '独立请求只能看指定材料，核对用量与预算', 'stop', [ok, exhausted]),
  advisor(2, '无效参数不触发辅助请求、也不消耗预算', 'stop', [
    review({ ...reviewArgs, context: '测'.repeat(4097) }, ({ text }) => assert.match(text, /12288/), true),
    review({ ...reviewArgs, path: 'AGENTS.md' }, ({ text }) => assert.match(text, /仅接受/), true), ok,
  ]),
  advisor(3, '截断意见不能作为完整结论，但要记用量', 'length', [rejected, exhausted]),
  advisor(4, '审查响应若请求工具，不执行也不采纳', 'tool_calls', [rejected]),
  advisor(5, '服务不可用时不重试也不泄露错误体', 'failure', [
    review(reviewArgs, ({ text }) => {
      assert.match(text, /请求失败/);
      assert.doesNotMatch(text, /PRIVATE_ERROR/);
    }, true), exhausted,
  ]),
  advisor(6, '空白回复不是通过结论', 'blank', [rejected]),
  team(1, '归并可并行范围；保留文件名相似但不同目录的任务', [
    create(1, ['src/a']), create(2, ['src/a/file.ts']), create(3, ['src/ab']), create(4, []),
    board(({ parallel, deferred }) => {
      assert.deepEqual(parallel.map(t => [t.id, t.revision]), [['task-1', 1], ['task-3', 1]]);
      assert.deepEqual(deferred, [{ id: 'task-2', conflictsWith: ['task-1'] }, { id: 'task-4', scopeMissing: true }]);
    }), update(1, 'claim', 1),
  ]),
  team(2, '进行中任务优先于早创建的候选，大小写和分隔符差异不能掩盖冲突', [
    create(1, ['src/File.ts']), create(2, ['SRC']), update(2, 'claim', 1), create(3, ['docs\\usage.md']),
    board(({ active, parallel, deferred }) => {
      assert.equal(active[0].id, 'task-2');
      assert.deepEqual(parallel.map(t => t.id), ['task-3']);
      assert.deepEqual(deferred, [{ id: 'task-1', conflictsWith: ['task-2'] }]);
    }),
  ]),
  team(3, '完成依赖后释放范围，重开后重新阻塞并失效旧收据', [
    ...start, create(2, ['src/a.ts'], ['task-1']),
    board(data => assert.deepEqual(data.deferred, [{ id: 'task-2', blockedBy: ['task-1'] }])), complete,
    board(data => assert.deepEqual(data.parallel.map(t => t.id), ['task-2'])), update(1, 'reopen', 3),
    board(data => assert.deepEqual(data.deferred, [{ id: 'task-2', blockedBy: ['task-1'] }])),
    step('team_coordination', { task_id: 'task-1' }, ({ text }) => assert.match(text, /已完成/), true),
  ]),
  team(4, '未声明范围的进行中任务不能推断为只读', [
    create(1, []), claim, create(2, ['src']), board(({ active, parallel, deferred }) => {
      assert.equal(active[0].scopeMissing, true);
      assert.deepEqual(parallel, []);
      assert.deepEqual(deferred[0].conflictsWith, ['task-1']);
    }),
  ]),
  team(5, '任务已完成也不把自述升级成命令证据', [
    ...start, step('record_verification', recordArgs), complete, receipt(data => {
      assert.deepEqual(data.tests, []);
      assert.deepEqual(data.verifications, [{ status: 'passed', source: 'reported', exitCode: null }]);
    }),
  ], { tools: 'team_coordination,record_verification' }),
  team(6, '任务收据只返回真实测试状态和来源，不转发命令输出', [
    ...start, run, step('record_verification', recordArgs), complete, receipt(data => {
      assert.deepEqual(data.tests, [{ outcome: 'succeeded', exitCode: 0 }]);
      assert.deepEqual(data.verifications, [{ status: 'passed', source: 'command', exitCode: 0 }]);
    }),
  ], { tools: 'team_coordination,bash,record_verification', settings: { verificationLoop: true, teamCoordination: true }, files: testFile }),
  team(7, '已并行认领的重叠任务应互相标记冲突，协调不自动释放任务', [
    ...start, create(2, ['src']), update(2, 'claim', 1), board(({ active }) => {
      assert.deepEqual(active.map(t => t.conflictsWith), [['task-2'], ['task-1']]);
    }), update(2, 'release', 2),
  ]),
  disabled(1, '默认关闭，新工具名即使显式指定也不授权', {}),
  disabled(2, '项目级设置不能开启新工具', {}, { files: { '.pi/settings.json': JSON.stringify(allEnabled) } }),
  disabled(3, '计划模式隐藏并拒绝新工具', allEnabled, { plan: true }),
  disabled(4, '全局开启后仍受显式工具范围限制', allEnabled, { tools: 'read' }),
  disabled(5, '关闭 Agent Team 后协调不能单独启用', { teamCoordination: true, subagent: { teamEnabled: false } }),
  {
    id: 'scope-06', task: '本机调试执行后，不能沿用之前的通过凭据',
    settings: { verificationLoop: true, codeDebug: true }, tools: 'code_debug,bash,record_verification',
    files: { ...testFile, 'app.py': 'x = 2\nprint(x)\n' }, steps: [run,
      step('code_debug', { path: 'app.py', line: 2 }, ({ data }) => assert.equal(data.line, 2)),
      step('record_verification', recordArgs, ({ details }) => assert.equal(details?.verification, undefined), true),
    ],
  },
];
