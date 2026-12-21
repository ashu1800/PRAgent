// R6.3 code_debug 离线回放题：5 道独立临时工作区夹具，每步核对真实 DAP 断点结果。
// 执行器需将工作区外本机 debugpy 包目录通过 PRAGENT_DEBUGPY 显式传入，Python 取自 PATH。
import assert from 'node:assert/strict';

const script = (...lines) => `${lines.join('\n')}\n`;
const step = (args, error, check) => ({ name: 'code_debug', args, error, check });

function checkStop(data, { path = 'app.py', line, fn, callerLine, locals }) {
  assert.ok(data && typeof data === 'object' && !Array.isArray(data), '成功结果应为 JSON 对象');
  assert.equal(data.status, 'stopped');
  assert.equal(data.reason, 'breakpoint');
  assert.equal(data.path, path);
  assert.equal(data.line, line);
  assert.ok(Number.isInteger(data.column) && data.column >= 1, `column 应为正整数：${data.column}`);
  assert.ok(Array.isArray(data.frames) && data.frames.length >= 1, 'frames 应为非空数组');
  assert.equal(data.framesTruncated, false, '短栈不应标记截断');
  const [top] = data.frames;
  assert.equal(top.function, fn);
  assert.equal(top.path, path);
  assert.equal(top.line, line);
  assert.ok(Number.isInteger(top.column) && top.column >= 1, '栈顶帧 column 应为正整数');
  if (callerLine !== undefined) {
    const caller = data.frames.find((frame, index) => index > 0 && frame.path === path && frame.line === callerLine);
    assert.ok(caller, `缺少调用行 ${callerLine} 的栈帧：${JSON.stringify(data.frames)}`);
  }
  for (const frame of data.frames) {
    assert.equal(typeof frame.function, 'string');
    assert.ok(frame.function.length > 0, '函数名不应为空');
    assert.ok(frame.path === null || (typeof frame.path === 'string' && !frame.path.includes('\\')
      && !frame.path.startsWith('/') && !frame.path.includes('..')), `非法栈帧路径：${frame.path}`);
    assert.ok(Number.isInteger(frame.line) && frame.line >= 1, '栈帧行号');
    assert.ok(Number.isInteger(frame.column) && frame.column >= 1, '栈帧列号');
  }
  assert.ok(Array.isArray(data.locals), 'locals 应为数组');
  assert.equal(data.localsTruncated, false, '少量局部变量不应标记截断');
  const byName = new Map(data.locals.map(item => [item.name, item]));
  assert.equal(byName.size, locals.length, `局部变量数量不符：${JSON.stringify(data.locals)}`);
  for (const [name, type, value] of locals) {
    const item = byName.get(name);
    assert.ok(item, `缺少局部变量 ${name}：${JSON.stringify(data.locals)}`);
    assert.equal(item.type, type, `${name} 的类型`);
    assert.equal(item.value, value, `${name} 的值`);
  }
  return byName;
}

function checkError({ data, text }) {
  assert.equal(data, undefined, '错误结果不应能解析为 JSON');
  assert.equal(typeof text, 'string');
  assert.ok(text.startsWith('调试失败：'), `错误文本应以“调试失败：”开头：${text}`);
}

export const debugCases = [
  {
    id: 'debug-01',
    task: '调试 app.py，在 add 函数的 return total 这一行断点，查看调用栈和局部变量',
    settings: { codeDebug: true },
    tools: 'code_debug',
    files: {
      'app.py': script(
        'def add(a, b):',
        '    total = a + b',
        '    return total',
        '',
        'def scale(value, factor):',
        '    scaled = value * factor',
        '    return scaled',
        '',
        'if __name__ == "__main__":',
        '    print(add(2, 3))',
        '    print(scale(4, 5))',
      ),
    },
    steps: [
      step({ path: 'app.py', line: 3 }, false, ({ data, text }) => {
        assert.equal(typeof text, 'string');
        checkStop(data, {
          line: 3,
          fn: 'add',
          callerLine: 10,
          locals: [['a', 'int', '2'], ['b', 'int', '3'], ['total', 'int', '5']],
        });
        assert.equal(data.frames.length, 2, `应只有 add 和模块调用两帧：${JSON.stringify(data.frames)}`);
        assert.deepEqual(
          { function: data.frames[1].function, line: data.frames[1].line, path: data.frames[1].path },
          { function: '<module>', line: 10, path: 'app.py' },
        );
      }),
      // 第二次独立调试应重新启动并在 scale 的返回行命中，不复用上一次会话。
      step({ path: 'app.py', line: 7 }, false, ({ data }) => {
        checkStop(data, {
          line: 7,
          fn: 'scale',
          callerLine: 11,
          locals: [['value', 'int', '4'], ['factor', 'int', '5'], ['scaled', 'int', '20']],
        });
      }),
    ],
  },
  {
    id: 'debug-02',
    task: '调试 sample.py，在 summarize 的 return 断点，确认容器变量只返回有限字符串不展开',
    settings: { codeDebug: true },
    tools: 'code_debug',
    files: {
      'sample.py': script(
        'def summarize(items, label):',
        '    count = len(items)',
        '    info = {"count": count, "ok": True, "label": label}',
        '    text = "你好 " + label',
        '    return info, text',
        '',
        'if __name__ == "__main__":',
        '    summarize([1, 2, 3], "demo")',
      ),
    },
    steps: [
      step({ path: 'sample.py', line: 5 }, false, ({ data }) => {
        const vars = checkStop(data, {
          path: 'sample.py',
          line: 5,
          fn: 'summarize',
          callerLine: 8,
          locals: [
            ['count', 'int', '3'],
            ['info', 'dict', "{'count': 3, 'ok': True, 'label': 'demo'}"],
            ['items', 'list', '[1, 2, 3]'],
            ['label', 'str', "'demo'"],
            ['text', 'str', "'你好 demo'"],
          ],
        });
        for (const item of vars.values()) {
          assert.equal(typeof item.type, 'string');
          assert.equal(typeof item.value, 'string');
          assert.ok(!('variablesReference' in item), '不应返回可继续展开的 DAP 引用');
          assert.ok(!('evaluateName' in item), '不应返回求值表达式');
          assert.ok(!item.value.includes('\n'), '变量值应为单行摘要');
        }
      }),
    ],
  },
  {
    id: 'debug-03',
    task: '调试 module_scope.py，在模块级赋值后断点，核对模块级局部变量且不包含 debugpy 伪变量',
    settings: { codeDebug: true },
    tools: 'code_debug',
    files: {
      'module_scope.py': script(
        'value = 10',
        'label = "mod"',
        'if __name__ == "__main__":',
        '    result = value + 1',
        '    print(result)',
      ),
    },
    steps: [
      step({ path: 'module_scope.py', line: 4 }, false, ({ data }) => {
        checkStop(data, {
          path: 'module_scope.py',
          line: 4,
          fn: '<module>',
          locals: [['label', 'str', "'mod'"], ['value', 'int', '10']],
        });
        assert.equal(data.frames.length, 1, `模块级断点应只有一帧：${JSON.stringify(data.frames)}`);
      }),
    ],
  },
  {
    id: 'debug-04',
    task: '核对 code_debug 拒绝非工作区路径、非 Python 文件和任何额外 DAP 参数',
    settings: { codeDebug: true },
    tools: 'code_debug',
    files: {
      'app.py': script('value = 1', 'print(value)'),
      'notes.txt': script('not python'),
    },
    steps: [
      step({ path: '../outside.py', line: 1 }, true, checkError),
      step({ path: 'notes.txt', line: 1 }, true, checkError),
      step({ path: 'app.py', line: 1, attach: true }, true, checkError),
      step({ path: 'app.py', line: 1, args: ['--flag'] }, true, checkError),
      step({ path: 'app.py', line: 1, evaluate: '1 + 1' }, true, checkError),
      step({ path: 'app.py', line: 0 }, true, checkError),
    ],
  },
  {
    id: 'debug-05',
    task: '调试 app.py，在从未被调用的函数内下断点，应报告未命中且不能卡住',
    settings: { codeDebug: true },
    tools: 'code_debug',
    files: {
      'app.py': script(
        'def used(number):',
        '    doubled = number * 2',
        '    return doubled',
        '',
        'def never_called():',
        '    hidden = 1',
        '    return hidden',
        '',
        'if __name__ == "__main__":',
        '    print(used(21))',
      ),
    },
    steps: [
      step({ path: 'app.py', line: 6 }, true, ({ data, text }) => {
        checkError({ data, text });
        assert.match(text, /未命中/);
        assert.match(text, /第 6 行断点/);
      }),
      // 上一次未命中后进程必须已清理；同一工作区再次调试仍能正常命中。
      step({ path: 'app.py', line: 3 }, false, ({ data }) => {
        checkStop(data, {
          line: 3,
          fn: 'used',
          callerLine: 10,
          locals: [['number', 'int', '21'], ['doubled', 'int', '42']],
        });
      }),
    ],
  },
];
