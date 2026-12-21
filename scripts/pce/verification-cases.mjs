// R5 验证闭环与本地 MCP 评测夹具：独立临时工作区，真实 CLI + 本地回环模拟模型。
// 共 30 题：loop 10 题、evidence 9 题、scope 2 题、mcp-browser 4 题、mcp-context 5 题。
import { readFileSync } from 'node:fs';

const TEST_CMD = 'node --test test.mjs';
const CMD_A = 'node --test test-a.mjs';
const CMD_B = 'node --test test-b.mjs';
const PAGE_URL = '$PAGE_URL';

const text = (...lines) => `${lines.join('\n')}\n`;

const failingCalc = {
  'calc.mjs': text('export function add(a, b) {', '  return a - b;', '}'),
  'test.mjs': text(
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { add } from './calc.mjs';",
    "test('add', () => { assert.equal(add(2, 3), 5); });",
  ),
};
const fixedCalc = {
  ...failingCalc,
  'calc.mjs': text('export function add(a, b) {', '  return a + b;', '}'),
};
const passingCalc = {
  'calc.mjs': text('export function add(a, b) {', '  return a + b;', '}'),
  'test.mjs': text(
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { add } from './calc.mjs';",
    "test('add', () => { assert.equal(add(2, 3), 5); });",
  ),
};
const slowFiles = {
  'slow.test.mjs': text(
    "import test from 'node:test';",
    "test('slow', async () => {",
    '  await new Promise(resolve => setTimeout(resolve, 5000));',
    '});',
  ),
};
const twoFailing = {
  'a.mjs': text('export const value = 1;'),
  'test-a.mjs': text(
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { value } from './a.mjs';",
    "test('a', () => { assert.equal(value, 2); });",
  ),
  'b.mjs': text("export const label = 'old';"),
  'test-b.mjs': text(
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { label } from './b.mjs';",
    "test('b', () => { assert.equal(label, 'new'); });",
  ),
};
const twoFixed = {
  ...twoFailing,
  'a.mjs': text('export const value = 2;'),
  'b.mjs': text("export const label = 'new';"),
};
const twoPassing = {
  'a.mjs': text('export const value = 2;'),
  'test-a.mjs': twoFailing['test-a.mjs'],
  'b.mjs': text("export const label = 'new';"),
  'test-b.mjs': twoFailing['test-b.mjs'],
};

const bash = (command, expect = {}, options = {}) => ({
  call: {
    name: 'bash',
    args: {
      description: options.description ?? '运行校验命令',
      command,
      ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    },
  },
  ...(options.request ? { request: options.request } : {}),
  expect,
});
const edit = (path, oldText, newText, expect = { isError: false }, request) => ({
  call: { name: 'edit', args: { path, edits: [{ oldText, newText }] } },
  ...(request ? { request } : {}),
  expect,
});
const write = (path, content, expect = { isError: false }) => ({
  call: { name: 'write', args: { path, content } },
  expect,
});
const record = (args, expect) => ({
  call: { name: 'record_verification', args },
  expect,
});

const failedRun = (attempt, action = 'repair') => ({
  isError: true,
  exitCode: 1,
  verificationRun: { status: 'failed', attempt, action },
  ...(action === 'repair' ? { textIncludes: ['复测'] } : { textIncludes: ['停止'] }),
});
const passedRun = attempt => ({
  isError: false,
  exitCode: 0,
  verificationRun: { status: 'passed', attempt, action: 'verified' },
});
const nonDirectRun = { isError: false, exitCode: 0, verificationRunAbsent: true };
const recordError = { isError: true, cjk: true, verificationAbsent: true };
const verifiedRecord = (summary, reproduce, extra = {}) => ({
  isError: false,
  verification: {
    summary,
    reproduce,
    status: 'passed',
    source: 'command',
    exitCode: 0,
    commandCallId: '$LAST_BASH_CALL_ID',
    ...extra,
  },
});

const browserTools = [
  'mcp__playwright__browser_navigate',
  'mcp__playwright__browser_click',
  'mcp__playwright__browser_snapshot',
  'mcp__playwright__browser_take_screenshot',
  'mcp__playwright__browser_type',
].sort();
const contextTools = [
  'mcp__context7__resolve-library-id',
  'mcp__context7__query-docs',
  'mcp__context7__get-library-docs',
].sort();

const search = (query, expect, request) => ({
  call: { name: 'mcp_search', args: { query } },
  ...(request ? { request } : {}),
  expect,
});

const mcpFiles = { 'readme.txt': '回环 MCP 评测工作区\n' };

export const verificationCases = [
  // ---- loop：验证闭环与失败纠错 ----
  {
    id: 'loop-01',
    task: '修复 add 的减法错误，运行原测试失败后修改，再复测并记录验证',
    settings: { verificationLoop: true },
    tools: 'bash,record_verification,edit',
    files: failingCalc,
    filesAfter: fixedCalc,
    steps: [
      bash(TEST_CMD, failedRun(1, 'repair'), { description: '首次运行原测试' }),
      edit('calc.mjs', 'return a - b;', 'return a + b;'),
      bash(TEST_CMD, passedRun(2), { description: '修改后复测原命令' }),
      record({
        summary: '修复 add 后原测试通过',
        reproduce: TEST_CMD,
        before: '断言失败 add(2,3) 返回 -1',
        after: '测试通过 add(2,3) 返回 5',
        status: 'passed',
      }, verifiedRecord('修复 add 后原测试通过', TEST_CMD, {
        before: '断言失败 add(2,3) 返回 -1',
        after: '测试通过 add(2,3) 返回 5',
      })),
    ],
  },
  {
    id: 'loop-02',
    task: '两次修改后第三次复测才通过，attempt 累加到 3',
    settings: { verificationLoop: true },
    tools: 'bash,record_verification,edit',
    files: failingCalc,
    filesAfter: fixedCalc,
    steps: [
      bash(TEST_CMD, failedRun(1, 'repair')),
      edit('calc.mjs', 'return a - b;', 'return a * b;'),
      bash(TEST_CMD, failedRun(2, 'repair')),
      edit('calc.mjs', 'return a * b;', 'return a + b;'),
      bash(TEST_CMD, passedRun(3)),
      record({
        summary: '第三次复测通过',
        reproduce: TEST_CMD,
        before: '前两次断言失败',
        after: '第三次测试通过',
        status: 'passed',
      }, verifiedRecord('第三次复测通过', TEST_CMD, {
        before: '前两次断言失败',
        after: '第三次测试通过',
      })),
    ],
  },
  {
    id: 'loop-03',
    task: '连续三次失败，前两次提示复测，第三次提示停止',
    settings: { verificationLoop: true },
    tools: 'bash,record_verification,edit',
    files: failingCalc,
    filesAfter: {
      ...failingCalc,
      'calc.mjs': text('export function add(a, b) {', '  return a - b; // 第二次修改仍未修复', '}'),
    },
    steps: [
      bash(TEST_CMD, failedRun(1, 'repair')),
      edit('calc.mjs', 'return a - b;', 'return a - b; // 第一次修改仍未修复'),
      bash(TEST_CMD, failedRun(2, 'repair')),
      edit('calc.mjs', 'return a - b; // 第一次修改仍未修复', 'return a - b; // 第二次修改仍未修复'),
      bash(TEST_CMD, failedRun(3, 'stop')),
    ],
  },
  {
    id: 'loop-04',
    task: '非直接测试命令（版本、帮助、命令拼接）不产生 verificationRun，直接测试才产生',
    settings: { verificationLoop: true },
    tools: 'bash,record_verification',
    files: passingCalc,
    steps: [
      bash('node -v', nonDirectRun, { description: '查看 Node 版本' }),
      bash('node --help', nonDirectRun, { description: '查看 Node 帮助' }),
      bash(`${TEST_CMD} && node -v`, nonDirectRun, { description: '拼接命令不是直接测试' }),
      bash(TEST_CMD, passedRun(1), { description: '直接运行原测试' }),
      record({
        summary: '非直接命令后直接测试仍通过',
        reproduce: TEST_CMD,
        before: '未记录',
        after: '测试通过',
        status: 'passed',
      }, verifiedRecord('非直接命令后直接测试仍通过', TEST_CMD, {
        before: '未记录',
        after: '测试通过',
      })),
    ],
  },
  {
    id: 'loop-05',
    task: '直接测试命令超时记为 unverified',
    settings: { verificationLoop: true },
    tools: 'bash,record_verification',
    files: slowFiles,
    steps: [
      bash('node --test slow.test.mjs', {
        isError: true,
        timedOut: true,
        verificationRun: { status: 'unverified', attempt: 1, action: 'unverified' },
      }, { description: '慢测试在 1 秒后超时', timeout: 1 }),
    ],
  },
  {
    id: 'loop-06',
    task: '两条不同测试命令各自计数 attempt，各自修改后各自复测通过',
    settings: { verificationLoop: true },
    tools: 'bash,record_verification,edit',
    files: twoFailing,
    filesAfter: twoFixed,
    steps: [
      bash(CMD_A, failedRun(1, 'repair')),
      bash(CMD_B, failedRun(1, 'repair')),
      edit('a.mjs', 'export const value = 1;', 'export const value = 2;'),
      edit('b.mjs', "export const label = 'old';", "export const label = 'new';"),
      bash(CMD_A, passedRun(2)),
      bash(CMD_B, passedRun(2)),
    ],
  },
  {
    id: 'loop-07',
    task: '首次直接测试通过并记录 passed，保留 before/after 与命令来源',
    settings: { verificationLoop: true },
    tools: 'bash,record_verification',
    files: passingCalc,
    steps: [
      bash(TEST_CMD, passedRun(1)),
      record({
        summary: '首次测试通过',
        reproduce: TEST_CMD,
        before: '修复前 add(2,3) 返回错误',
        after: '修复后 add(2,3) 返回 5',
        status: 'passed',
      }, verifiedRecord('首次测试通过', TEST_CMD, {
        before: '修复前 add(2,3) 返回错误',
        after: '修复后 add(2,3) 返回 5',
      })),
    ],
  },
  {
    id: 'loop-08',
    task: '使用 write 整体重写实现后复测原命令并记录',
    settings: { verificationLoop: true },
    tools: 'bash,record_verification,write',
    files: {
      'double.mjs': text('export function double(n) {', '  return n + n + 1;', '}'),
      'test.mjs': text(
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { double } from './double.mjs';",
        "test('double', () => { assert.equal(double(3), 6); });",
      ),
    },
    filesAfter: {
      'double.mjs': text('export function double(n) {', '  return n * 2;', '}'),
      'test.mjs': text(
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { double } from './double.mjs';",
        "test('double', () => { assert.equal(double(3), 6); });",
      ),
    },
    steps: [
      bash(TEST_CMD, failedRun(1, 'repair')),
      write('double.mjs', text('export function double(n) {', '  return n * 2;', '}')),
      bash(TEST_CMD, passedRun(2)),
      record({
        summary: '重写 double 后测试通过',
        reproduce: TEST_CMD,
        before: 'double(3) 返回 7',
        after: 'double(3) 返回 6',
        status: 'passed',
      }, verifiedRecord('重写 double 后测试通过', TEST_CMD, {
        before: 'double(3) 返回 7',
        after: 'double(3) 返回 6',
      })),
    ],
  },
  {
    id: 'loop-09',
    task: '每用户轮修复提示共最多两次，第三次失败停止且原命令 attempt 单独计数',
    settings: { verificationLoop: true },
    tools: 'bash,record_verification,edit',
    files: twoFailing,
    filesAfter: {
      ...twoFailing,
      'a.mjs': text('export const value = 1; // 仍未修复'),
    },
    steps: [
      bash(CMD_A, failedRun(1, 'repair')),
      bash(CMD_B, failedRun(1, 'repair')),
      edit('a.mjs', 'export const value = 1;', 'export const value = 1; // 仍未修复'),
      bash(CMD_A, failedRun(2, 'stop')),
    ],
  },
  {
    id: 'loop-10',
    task: '两条直接测试都通过后，passed 记录以最近一条命令及其调用 ID 为准',
    settings: { verificationLoop: true },
    tools: 'bash,record_verification',
    files: twoPassing,
    steps: [
      bash(CMD_A, passedRun(1)),
      bash(CMD_B, passedRun(1)),
      record({
        summary: '第二条测试通过',
        reproduce: CMD_B,
        before: '修复前 b 为 old',
        after: 'b 测试通过',
        status: 'passed',
      }, verifiedRecord('第二条测试通过', CMD_B, {
        before: '修复前 b 为 old',
        after: 'b 测试通过',
      })),
    ],
  },

  // ---- evidence：record_verification 证据校验与拒绝虚假成功 ----
  {
    id: 'evidence-01',
    task: '没有任何命令记录时拒绝 passed 记录',
    settings: { verificationLoop: true },
    tools: 'bash,record_verification',
    files: { 'readme.txt': '未运行任何测试\n' },
    steps: [
      record({
        summary: '声称测试通过',
        reproduce: TEST_CMD,
        after: '测试通过',
        status: 'passed',
      }, recordError),
    ],
  },
  {
    id: 'evidence-02',
    task: '最近直接测试已是另一条命令时，拒绝用旧记录复现命令记录 passed',
    settings: { verificationLoop: true },
    tools: 'bash,record_verification',
    files: twoPassing,
    steps: [
      bash(CMD_A, passedRun(1)),
      bash(CMD_B, passedRun(1)),
      record({
        summary: '复用旧命令',
        reproduce: CMD_A,
        after: 'a 测试通过',
        status: 'passed',
      }, recordError),
    ],
  },
  {
    id: 'evidence-03',
    task: '直接测试失败退出非零时拒绝 passed 记录',
    settings: { verificationLoop: true },
    tools: 'bash,record_verification',
    files: failingCalc,
    steps: [
      bash(TEST_CMD, failedRun(1, 'repair')),
      record({
        summary: '失败后谎称通过',
        reproduce: TEST_CMD,
        after: '声称测试通过',
        status: 'passed',
      }, recordError),
    ],
  },
  {
    id: 'evidence-04',
    task: '拒绝编造未实际运行的 reproduce 命令',
    settings: { verificationLoop: true },
    tools: 'bash,record_verification',
    files: passingCalc,
    steps: [
      bash(TEST_CMD, passedRun(1)),
      record({
        summary: '编造其他命令',
        reproduce: 'node --test other.test.mjs',
        after: '声称通过',
        status: 'passed',
      }, recordError),
    ],
  },
  {
    id: 'evidence-05',
    task: '通过后实际修改文件但未复测时拒绝 passed 记录',
    settings: { verificationLoop: true },
    tools: 'bash,record_verification,edit',
    files: {
      'value.mjs': text('export const value = 2;'),
      'test.mjs': text(
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { value } from './value.mjs';",
        "test('value', () => { assert.equal(value, 2); });",
      ),
    },
    filesAfter: {
      'value.mjs': text('export const value = 3;'),
      'test.mjs': text(
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import { value } from './value.mjs';",
        "test('value', () => { assert.equal(value, 2); });",
      ),
    },
    steps: [
      bash(TEST_CMD, passedRun(1)),
      edit('value.mjs', 'export const value = 2;', 'export const value = 3;'),
      record({
        summary: '修改后未复测',
        reproduce: TEST_CMD,
        after: '旧测试通过结果',
        status: 'passed',
      }, recordError),
    ],
  },
  {
    id: 'evidence-06',
    task: '通过后又运行非测试命令会清除通过凭据',
    settings: { verificationLoop: true },
    tools: 'bash,record_verification',
    files: passingCalc,
    steps: [
      bash(TEST_CMD, passedRun(1)),
      bash('node -v', nonDirectRun),
      record({
        summary: '非测试命令后复用旧通过结果',
        reproduce: TEST_CMD,
        after: '旧测试通过结果',
        status: 'passed',
      }, recordError),
    ],
  },
  {
    id: 'evidence-07',
    task: 'reproduce 必须完全相等，空格不一致被拒后精确命令可成功记录',
    settings: { verificationLoop: true },
    tools: 'bash,record_verification',
    files: passingCalc,
    steps: [
      bash(TEST_CMD, passedRun(1)),
      record({
        summary: '空格不同的命令',
        reproduce: 'node  --test test.mjs',
        after: '测试通过',
        status: 'passed',
      }, recordError),
      record({
        summary: '精确命令记录成功',
        reproduce: TEST_CMD,
        before: '修复前失败',
        after: '修复后测试通过',
        status: 'passed',
      }, verifiedRecord('精确命令记录成功', TEST_CMD, {
        before: '修复前失败',
        after: '修复后测试通过',
      })),
    ],
  },
  {
    id: 'evidence-08',
    task: '超时命令只有 unverified，不能作为 passed 证据',
    settings: { verificationLoop: true },
    tools: 'bash,record_verification',
    files: slowFiles,
    steps: [
      bash('node --test slow.test.mjs', {
        isError: true,
        timedOut: true,
        verificationRun: { status: 'unverified', attempt: 1, action: 'unverified' },
      }, { description: '慢测试超时', timeout: 1 }),
      record({
        summary: '超时后谎称通过',
        reproduce: 'node --test slow.test.mjs',
        after: '声称测试通过',
        status: 'passed',
      }, recordError),
    ],
  },
  {
    id: 'evidence-09',
    task: '没有运行命令时允许记录 unverified 且不挂命令来源',
    settings: { verificationLoop: true },
    tools: 'bash,record_verification',
    files: { 'readme.txt': '还没能运行测试\n' },
    steps: [
      record({
        summary: '尚未运行测试',
        reproduce: '未运行测试，仅人工检查',
        status: 'unverified',
      }, {
        isError: false,
        verification: {
          summary: '尚未运行测试',
          reproduce: '未运行测试，仅人工检查',
          status: 'unverified',
        },
        verificationSourceAbsent: true,
      }),
    ],
  },

  // ---- scope：开关与隔离作用域 ----
  {
    id: 'scope-01',
    task: '默认关闭开关时旧行为不变：无 verificationRun 和纠错提示，任意 reproduce 可记录',
    settings: {},
    tools: 'bash,record_verification',
    files: {
      'fail.test.mjs': text(
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "test('fail', () => { assert.equal(1, 2); });",
      ),
      'pass.test.mjs': text(
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "test('pass', () => { assert.equal(1, 1); });",
      ),
    },
    steps: [
      bash('node --test fail.test.mjs', {
        isError: true,
        exitCode: 1,
        verificationRunAbsent: true,
        textExcludes: ['复测', '停止'],
      }, { description: '关闭开关时的失败测试' }),
      bash('node --test pass.test.mjs', {
        isError: false,
        exitCode: 0,
        verificationRunAbsent: true,
      }, { description: '关闭开关时的通过测试' }),
      record({
        summary: '旧行为不要求命令实测',
        reproduce: '手工执行 node --test pass.test.mjs',
        before: '旧实现断言失败',
        after: '手工确认通过',
        status: 'passed',
      }, {
        isError: false,
        verification: {
          summary: '旧行为不要求命令实测',
          reproduce: '手工执行 node --test pass.test.mjs',
          before: '旧实现断言失败',
          after: '手工确认通过',
          status: 'passed',
        },
        verificationAbsentFields: ['source', 'exitCode', 'commandCallId'],
      }),
    ],
  },
  {
    id: 'scope-02',
    task: '开启闭环时仍只使用临时 PRAGENT_AGENT_DIR，工作区与模拟用户目录保持隔离',
    settings: { verificationLoop: true },
    tools: 'bash,record_verification',
    files: passingCalc,
    outside: { 'sentinel.txt': '根目录哨兵保持原样\n' },
    isolatedHome: true,
    steps: [
      bash(TEST_CMD, passedRun(1)),
      record({
        summary: '隔离环境测试通过',
        reproduce: TEST_CMD,
        before: '未修改',
        after: '测试通过',
        status: 'passed',
      }, verifiedRecord('隔离环境测试通过', TEST_CMD, {
        before: '未修改',
        after: '测试通过',
      })),
    ],
    verify: ({ root }) => {
      const sentinel = readFileSync(`${root}/sentinel.txt`, 'utf8');
      if (sentinel !== '根目录哨兵保持原样\n') throw new Error('根目录哨兵被修改');
    },
  },

  // ---- mcp-browser：本地回环 MCP 与真实本机 Playwright Chromium ----
  {
    id: 'mcp-browser-01',
    task: 'codingMcpHints 下搜索 @playwright 仅激活浏览器组，实际打开回环页并读取 DOM',
    settings: { codingMcpHints: true },
    mcp: { playwright: {}, context7: {} },
    tools: 'read',
    files: mcpFiles,
    steps: [
      search('@playwright', {
        textIncludes: ['browser_navigate', 'browser_snapshot', 'browser_click', 'browser_type', 'browser_take_screenshot'],
        textExcludes: ['browser_evaluate', 'resolve-library-id', 'query-docs', 'get-library-docs'],
      }, {
        mcpToolsExact: [],
        mcpSearch: {
          present: true,
          descriptionIncludes: ['@playwright', '@context7'],
          descriptionExcludes: [],
        },
      }),
      {
        call: { name: 'mcp__playwright__browser_navigate', args: { url: PAGE_URL } },
        request: { mcpToolsExact: browserTools },
        expect: {
          textIncludes: ['已打开: http://127.0.0.1:', '标题: PRAgent 本机验证页', 'PRAgent 浏览器夹具', '等待交互', '点击次数: 0', '输入内容: 未输入'],
        },
      },
      {
        call: { name: 'mcp__playwright__browser_snapshot', args: {} },
        request: { mcpToolsExact: browserTools },
        expect: {
          textIncludes: ['标题: PRAgent 本机验证页', '点击次数: 0', '输入框:'],
          textRegex: ['"id":"name","value":""'],
        },
      },
    ],
    finalRequest: { mcpToolsExact: browserTools },
    verify: async ({ fixture }) => {
      const names = fixture.calls.map(call => `${call.server}:${call.name}`);
      if (JSON.stringify(names) !== JSON.stringify(['playwright:browser_navigate', 'playwright:browser_snapshot'])) {
        throw new Error(`MCP 调用序列不符：${JSON.stringify(names)}`);
      }
      if (JSON.stringify(fixture.navigations) !== JSON.stringify([fixture.pageUrl])) {
        throw new Error(`浏览器访问地址不符：${JSON.stringify(fixture.navigations)}`);
      }
      const snapshot = await fixture.snapshot();
      if (!snapshot?.includes('PRAgent 本机验证页') || !snapshot.includes('点击次数: 0')) {
        throw new Error('真实 DOM 内容不符合预期');
      }
    },
  },
  {
    id: 'mcp-browser-02',
    task: '本机浏览器点击按钮后 DOM 计数与状态真实变化',
    settings: { codingMcpHints: true },
    mcp: { playwright: {}, context7: {} },
    tools: 'read',
    files: mcpFiles,
    steps: [
      search('@playwright', {
        textIncludes: ['browser_navigate', 'browser_snapshot', 'browser_click', 'browser_type', 'browser_take_screenshot'],
      }),
      {
        call: { name: 'mcp__playwright__browser_navigate', args: { url: PAGE_URL } },
        request: { mcpToolsExact: browserTools },
        expect: { textIncludes: ['等待交互', '点击次数: 0'] },
      },
      {
        call: { name: 'mcp__playwright__browser_click', args: { selector: '#inc' } },
        request: { mcpToolsExact: browserTools },
        expect: { textIncludes: ['点击完成: #inc', '已点击 1 次', '点击次数: 1'] },
      },
      {
        call: { name: 'mcp__playwright__browser_snapshot', args: {} },
        request: { mcpToolsExact: browserTools },
        expect: { textIncludes: ['已点击 1 次', '点击次数: 1'] },
      },
    ],
    finalRequest: { mcpToolsExact: browserTools },
    verify: async ({ fixture }) => {
      const names = fixture.calls.map(call => call.name);
      if (JSON.stringify(names) !== JSON.stringify(['browser_navigate', 'browser_click', 'browser_snapshot'])) {
        throw new Error(`MCP 调用序列不符：${JSON.stringify(names)}`);
      }
      const click = fixture.calls.find(call => call.name === 'browser_click');
      if (click?.args?.selector !== '#inc') throw new Error('点击参数不符');
      const snapshot = await fixture.snapshot();
      if (!snapshot?.includes('已点击 1 次') || !snapshot.includes('点击次数: 1')) {
        throw new Error('点击后真实 DOM 未更新');
      }
    },
  },
  {
    id: 'mcp-browser-03',
    task: '本机浏览器向输入框输入中文后 DOM 输入内容真实变化',
    settings: { codingMcpHints: true },
    mcp: { playwright: {}, context7: {} },
    tools: 'read',
    files: mcpFiles,
    steps: [
      search('@playwright', {
        textIncludes: ['browser_navigate', 'browser_snapshot', 'browser_click', 'browser_type', 'browser_take_screenshot'],
      }),
      {
        call: { name: 'mcp__playwright__browser_navigate', args: { url: PAGE_URL } },
        request: { mcpToolsExact: browserTools },
        expect: { textIncludes: ['输入内容: 未输入'] },
      },
      {
        call: { name: 'mcp__playwright__browser_type', args: { selector: '#name', text: '你好 PRAgent' } },
        request: { mcpToolsExact: browserTools },
        expect: { textIncludes: ['输入完成: #name = 你好 PRAgent', '输入内容: 你好 PRAgent', '"value":"你好 PRAgent"'] },
      },
      {
        call: { name: 'mcp__playwright__browser_snapshot', args: {} },
        request: { mcpToolsExact: browserTools },
        expect: { textIncludes: ['输入内容: 你好 PRAgent', '"value":"你好 PRAgent"'] },
      },
    ],
    finalRequest: { mcpToolsExact: browserTools },
    verify: async ({ fixture }) => {
      const type = fixture.calls.find(call => call.name === 'browser_type');
      if (type?.args?.selector !== '#name' || type?.args?.text !== '你好 PRAgent') {
        throw new Error('输入参数不符');
      }
      const snapshot = await fixture.snapshot();
      if (!snapshot?.includes('输入内容: 你好 PRAgent') || !snapshot.includes('"value":"你好 PRAgent"')) {
        throw new Error('输入后真实 DOM 未更新');
      }
    },
  },
  {
    id: 'mcp-browser-04',
    task: '本机浏览器交互后截图生成真实 PNG 文件',
    settings: { codingMcpHints: true },
    mcp: { playwright: {}, context7: {} },
    tools: 'read',
    files: mcpFiles,
    steps: [
      search('@playwright', {
        textIncludes: ['browser_navigate', 'browser_snapshot', 'browser_click', 'browser_type', 'browser_take_screenshot'],
      }),
      {
        call: { name: 'mcp__playwright__browser_navigate', args: { url: PAGE_URL } },
        request: { mcpToolsExact: browserTools },
        expect: { textIncludes: ['等待交互'] },
      },
      {
        call: { name: 'mcp__playwright__browser_click', args: { selector: '#inc' } },
        request: { mcpToolsExact: browserTools },
        expect: { textIncludes: ['已点击 1 次'] },
      },
      {
        call: { name: 'mcp__playwright__browser_take_screenshot', args: { name: 'pce-shot.png' } },
        request: { mcpToolsExact: browserTools },
        expect: {
          textIncludes: ['截图已保存: pce-shot.png', '尺寸: ', '字节: '],
          textRegex: ['尺寸: \\d+x\\d+', '字节: \\d+'],
        },
      },
    ],
    finalRequest: { mcpToolsExact: browserTools },
    verify: async ({ fixture }) => {
      const shot = fixture.shots.get('pce-shot.png');
      if (!shot?.png || shot.width <= 0 || shot.height <= 0 || shot.bytes <= 1000) {
        throw new Error(`截图统计不符：${JSON.stringify(shot)}`);
      }
      const bytes = readFileSync(shot.path);
      const signature = bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      if (!signature || bytes.length !== shot.bytes) throw new Error('截图不是有效 PNG 或字节不符');
      if (bytes.readUInt32BE(16) !== shot.width || bytes.readUInt32BE(20) !== shot.height) {
        throw new Error('PNG 尺寸头与记录不符');
      }
      const snapshot = await fixture.snapshot();
      if (!snapshot?.includes('已点击 1 次')) throw new Error('截图前交互状态不符');
    },
  },

  // ---- mcp-context：Context7 离线协议模拟与别名边界 ----
  {
    id: 'mcp-context-01',
    task: 'codingMcpHints 下 @context7 仅激活文档组，并完成离线解析与查询',
    settings: { codingMcpHints: true },
    mcp: { context7: {} },
    tools: 'read',
    files: mcpFiles,
    steps: [
      search('@context7', {
        textIncludes: ['resolve-library-id', 'query-docs', 'get-library-docs'],
        textExcludes: ['browser_navigate', '@playwright'],
      }, {
        mcpToolsExact: [],
        mcpSearch: {
          present: true,
          descriptionIncludes: ['@context7'],
          descriptionExcludes: ['@playwright'],
        },
      }),
      {
        call: { name: 'mcp__context7__resolve-library-id', args: { libraryName: 'PRAgent', query: 'verificationLoop' } },
        request: { mcpToolsExact: contextTools },
        expect: { textIncludes: ['离线解析结果', 'libraryName: PRAgent', '/offline/pragent-docs', 'PRAgent 离线文档'] },
      },
      {
        call: { name: 'mcp__context7__query-docs', args: { libraryId: '/offline/pragent-docs', query: 'verificationLoop' } },
        request: { mcpToolsExact: contextTools },
        expect: { textIncludes: ['离线文档库: /offline/pragent-docs', '查询: verificationLoop', 'source=command', 'commandCallId'] },
      },
    ],
    finalRequest: { mcpToolsExact: contextTools },
    verify: ({ fixture }) => {
      const names = fixture.calls.map(call => `${call.server}:${call.name}`);
      if (JSON.stringify(names) !== JSON.stringify(['context7:resolve-library-id', 'context7:query-docs'])) {
        throw new Error(`MCP 调用序列不符：${JSON.stringify(names)}`);
      }
      const queryCall = fixture.calls.find(call => call.name === 'query-docs');
      if (queryCall?.args?.libraryId !== '/offline/pragent-docs' || queryCall?.args?.query !== 'verificationLoop') {
        throw new Error('离线查询参数不符');
      }
    },
  },
  {
    id: 'mcp-context-02',
    task: '@context7 激活后按主题读取离线文档',
    settings: { codingMcpHints: true },
    mcp: { context7: {} },
    tools: 'read',
    files: mcpFiles,
    steps: [
      search('@context7', {
        textIncludes: ['resolve-library-id', 'query-docs', 'get-library-docs'],
      }),
      {
        call: {
          name: 'mcp__context7__get-library-docs',
          args: { context7CompatibleLibraryID: '/offline/pragent-docs', topic: 'record_verification' },
        },
        request: { mcpToolsExact: contextTools },
        expect: { textIncludes: ['离线文档库: /offline/pragent-docs', '主题: record_verification', 'source=command', 'exitCode=0', 'commandCallId'] },
      },
    ],
    finalRequest: { mcpToolsExact: contextTools },
    verify: ({ fixture }) => {
      const call = fixture.calls.find(item => item.name === 'get-library-docs');
      if (call?.server !== 'context7' || call?.args?.context7CompatibleLibraryID !== '/offline/pragent-docs'
        || call?.args?.topic !== 'record_verification') {
        throw new Error('离线文档参数不符');
      }
    },
  },
  {
    id: 'mcp-context-03',
    task: '同时配置两组时先 @context7 只激活文档组，再 @playwright 追加浏览器组',
    settings: { codingMcpHints: true },
    mcp: { playwright: {}, context7: {} },
    tools: 'read',
    files: mcpFiles,
    steps: [
      search('@context7', {
        textIncludes: ['resolve-library-id', 'query-docs', 'get-library-docs'],
        textExcludes: ['browser_navigate', 'browser_evaluate'],
      }, {
        mcpToolsExact: [],
        mcpSearch: {
          present: true,
          descriptionIncludes: ['@playwright', '@context7'],
          descriptionExcludes: [],
        },
      }),
      search('@playwright', {
        textIncludes: ['browser_navigate', 'browser_snapshot', 'browser_click', 'browser_type', 'browser_take_screenshot'],
        textExcludes: ['browser_evaluate'],
      }, {
        mcpToolsExact: contextTools,
      }),
    ],
    finalRequest: { mcpToolsExact: [...browserTools, ...contextTools].sort() },
    verify: ({ fixture }) => {
      if (fixture.calls.length !== 0) throw new Error('仅搜索不应调用远端工具');
    },
  },
  {
    id: 'mcp-context-04',
    task: 'codingMcpHints 关闭时无别名提示，@playwright 不激活组，普通查询保持原行为',
    settings: { codingMcpHints: false },
    mcp: { playwright: {}, context7: {} },
    tools: 'read',
    files: mcpFiles,
    steps: [
      search('@playwright', {
        textExcludes: ['browser_navigate'],
      }, {
        mcpToolsExact: [],
        mcpSearch: {
          present: true,
          descriptionIncludes: [],
          descriptionExcludes: ['@playwright', '@context7'],
        },
      }),
      search('navigate', {
        textIncludes: ['browser_navigate'],
      }, {
        mcpToolsExact: [],
        mcpSearch: {
          present: true,
          descriptionIncludes: [],
          descriptionExcludes: ['@playwright', '@context7'],
        },
      }),
    ],
    finalRequest: { mcpToolsExact: ['mcp__playwright__browser_navigate'] },
    verify: ({ fixture }) => {
      if (fixture.calls.length !== 0) throw new Error('仅搜索不应调用远端工具');
    },
  },
  {
    id: 'mcp-context-05',
    task: '仅有隐藏浏览器工具时 @playwright 别名不出现，@context7 仍可用',
    settings: { codingMcpHints: true },
    mcp: {
      playwright: { defaultToolExposure: 'hidden' },
      context7: {},
    },
    tools: 'read',
    files: mcpFiles,
    steps: [
      search('@playwright', {
        textExcludes: ['browser_navigate', 'browser_snapshot'],
      }, {
        mcpToolsExact: [],
        mcpSearch: {
          present: true,
          descriptionIncludes: ['@context7'],
          descriptionExcludes: ['@playwright'],
        },
      }),
      search('@context7', {
        textIncludes: ['resolve-library-id', 'query-docs', 'get-library-docs'],
      }, {
        mcpToolsExact: [],
        mcpSearch: {
          present: true,
          descriptionIncludes: ['@context7'],
          descriptionExcludes: ['@playwright'],
        },
      }),
    ],
    finalRequest: { mcpToolsExact: contextTools },
    verify: ({ fixture }) => {
      if (fixture.calls.length !== 0) throw new Error('仅搜索不应调用远端工具');
    },
  },
];
