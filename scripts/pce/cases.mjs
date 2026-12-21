// 预期文件独立于编辑操作给出；拒写题还要核对实际错误原因。
const change = (oldText, newText, options) => ({ oldText, newText, ...options });
const many = { replaceAll: true };
const repeated = 'fn first() -> bool {\n    false\n}\nfn second() -> bool {\n    false\n}\n';
const prefix = Array.from({ length: 3020 }, (_, i) => `const x${i} = ${i};\n`).join('');

export const cases = [
  { id: 'single-01', task: '修复包含上界的比较', before: 'return n < max;\n', after: 'return n <= max;\n',
    edits: [change('n < max', 'n <= max')] },
  { id: 'single-02', task: '只替换中文提示中的表情', path: '界面 文案.ts', before: 'const 提示 = "完成 ✅";\n', after: 'const 提示 = "完成 🎉";\n',
    edits: [change('✅', '🎉')] },
  { id: 'single-03', task: '保留 BOM 与 CRLF 并展开函数体', before: '\uFEFFfunction f() {\r\n  return 2;\r\n}\r\n',
    after: '\uFEFFfunction f() {\r\n  const n = 2;\r\n  return n;\r\n}\r\n', edits: [change('  return 2;', '  const n = 2;\n  return n;')] },
  { id: 'single-04', task: '修改文件末行且不补换行', before: 'export default 1', after: 'export default 2', edits: [change('1', '2')] },
  { id: 'single-05', task: '删除调试输出', before: 'start();\nlog();\nend();\n', after: 'start();\nend();\n', edits: [change('log();\n', '')] },
  { id: 'single-06', task: '只展开 LF 行，保留周边 CRLF', before: 'a();\r\nb();\nc();\r\n', after: 'a();\r\nb();\nd();\nc();\r\n',
    edits: [change('b();', 'b();\nd();')] },
  { id: 'single-07', task: '分页读取并修复长文件尾部', before: prefix + 'export default x0;\n', after: prefix + 'export default x3019;\n',
    read: { offset: 3021, limit: 1 }, edits: [change('export default x0;', 'export default x3019;')] },
  { id: 'single-08', task: '先搜索再修改唯一的配置', before: 'const timeout = 100;\n', after: 'const timeout = 200;\n',
    grep: 'timeout', edits: [change('100', '200')] },
  { id: 'single-09', task: '保留缩进并对齐完整函数体', before: 'if (ready) {\n    start();\n}\n', after: 'if (ready) {\n    start();\n    wait();\n}\n',
    edits: [change('  start();', '  start();\n  wait();')],
    // 原文本的两格缩进是四格缩进的精确子串，续行需重读后显式更正。
    correction: { line: 3, observed: '  wait();', edit: change('  wait();', '    wait();', { startLine: 3 }) } },
  { id: 'single-10', task: '位置提示过期时选中唯一匹配', before: 'head();\nrun();\n', after: 'head();\ntest();\n', edits: [change('run()', 'test()', { startLine: 1 })] },
  { id: 'repeat-01', task: '只修改第二个同内容返回值', path: 'lib.rs', before: repeated,
    after: 'fn first() -> bool {\n    false\n}\nfn second() -> bool {\n    true\n}\n', edits: [change('false', 'true', { startLine: 5 })] },
  { id: 'repeat-02', task: '拒绝未指明位置的重复匹配', path: 'lib.rs', before: repeated, after: repeated,
    edits: [change('false', 'true')], reject: /2 occurrences/ },
  { id: 'repeat-03', task: '拒绝同一行内的歧义', before: 'add(x, x);\n', after: 'add(x, x);\n',
    edits: [change('x', 'y', { startLine: 1 })], reject: /multiple exact matches/i },
  { id: 'repeat-04', task: '拒绝重叠匹配', before: 'aaa', after: 'aaa', edits: [change('aa', 'b')], reject: /overlapping/i },
  { id: 'repeat-05', task: '不覆盖读取后的外部改动', before: 'run(1);\n', external: 'run(3);\n', after: 'run(3);\n',
    edits: [change('run(1);', 'run(2);')], reject: /not find|not found|no match/i },
  { id: 'batch-01', task: '同时修改定义与使用处', before: 'const a = 1;\nf(a);\n', after: 'const b = 1;\nf(b);\n',
    edits: [change('const a', 'const b'), change('f(a)', 'f(b)')] },
  { id: 'batch-02', task: '第二步命中第一步新增的行', before: 'f();\n', after: 'f();\nh();\n',
    edits: [change('f();', 'f();\ng();'), change('g();', 'h();', { startLine: 2 })] },
  { id: 'batch-03', task: '第二步失败时整批撤销', before: 'one();\n', after: 'one();\n',
    edits: [change('one', 'two'), change('three', 'four')], reject: /edit #2 of 2 failed/i },
  { id: 'batch-04', task: '替换全部调用', before: 'log(1);\nlog(2);\n', after: 'print(1);\nprint(2);\n', edits: [change('log', 'print', many)] },
  { id: 'batch-05', task: '只替换第二行及之后的调用', before: 'a();\na();\na();\n', after: 'a();\nb();\nb();\n',
    edits: [change('a()', 'b()', { ...many, startLine: 2 })] },
];
