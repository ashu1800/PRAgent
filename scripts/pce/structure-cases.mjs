// R3 结构工具夹具：文件独立给出，每一步核对真实语法结果与磁盘状态。
const text = (...lines) => `${lines.join('\n')}\n`;
const crlf = (...lines) => `${lines.join('\r\n')}\r\n`;
const error = message => ({ error: true, message });

export const structureCases = [
  { id: 'outline-ts-basic', task: '列出 mod.ts 中的接口、类和函数',
    files: {
      'sgconfig.yml': '[invalid',
      'src/mod.ts': text(
        'export interface User {',
        '  id: number;',
        '}',
        '',
        'export class Box {}',
        '',
        'export function total(a: number, b: number): number {',
        '  return a + b;',
        '}',
      ),
    },
    steps: [{
      tool: 'code_structure',
      args: { mode: 'outline', path: 'src/mod.ts' },
      expect: { kind: 'outline', items: [
        { kind: 'interface_declaration', name: 'User', line: 1, column: 18, endLine: 3 },
        { kind: 'class_declaration', name: 'Box', line: 5, column: 14, endLine: 5 },
        { kind: 'function_declaration', name: 'total', line: 7, column: 17, endLine: 9 },
      ], limited: false },
    }] },

  { id: 'outline-rust-multiline', task: '列出 Rust 文件的多行结构体、枚举和函数',
    files: {
      'src/lib.rs': text(
        'pub struct Point {',
        '    pub x: i32,',
        '    pub y: i32,',
        '}',
        '',
        'pub enum Mode {',
        '    Fast,',
        '    Slow,',
        '}',
        '',
        'pub fn origin() -> Point {',
        '    Point { x: 0, y: 0 }',
        '}',
      ),
    },
    steps: [{
      tool: 'code_structure',
      args: { mode: 'outline', path: 'src/lib.rs' },
      expect: { kind: 'outline', items: [
        { kind: 'struct_item', name: 'Point', line: 1, column: 12, endLine: 4 },
        { kind: 'enum_item', name: 'Mode', line: 6, column: 10, endLine: 9 },
        { kind: 'function_item', name: 'origin', line: 11, column: 8, endLine: 13 },
      ], limited: false },
    }] },

  { id: 'outline-tsx-mts-cts', task: '分别列出 TSX、mts 和 cts 文件的声明',
    files: {
      'src/View.tsx': text('export function View() {', '  return <div>你好</div>;', '}'),
      'src/helper.mts': text('export function helper() {', '  return 1;', '}'),
      'src/legacy.cts': text('export function legacy() {', '  return true;', '}'),
    },
    steps: [
      { tool: 'code_structure', args: { mode: 'outline', path: 'src/View.tsx' },
        expect: { kind: 'outline', items: [
          { kind: 'function_declaration', name: 'View', line: 1, column: 17, endLine: 3 },
        ], limited: false } },
      { tool: 'code_structure', args: { mode: 'outline', path: 'src/helper.mts' },
        expect: { kind: 'outline', items: [
          { kind: 'function_declaration', name: 'helper', line: 1, column: 17, endLine: 3 },
        ], limited: false } },
      { tool: 'code_structure', args: { mode: 'outline', path: 'src/legacy.cts' },
        expect: { kind: 'outline', items: [
          { kind: 'function_declaration', name: 'legacy', line: 1, column: 17, endLine: 3 },
        ], limited: false } },
    ] },

  { id: 'outline-utf16-emoji', task: '按 UTF-16 列计算 emoji 后的函数名位置',
    files: {
      'src/emoji.ts': text('"😀"; function greet() {', '  return 1;', '}'),
    },
    steps: [{
      tool: 'code_structure',
      args: { mode: 'outline', path: 'src/emoji.ts' },
      expect: { kind: 'outline', items: [
        { kind: 'function_declaration', name: 'greet', line: 1, column: 16, endLine: 3 },
      ], limited: false },
    }] },

  { id: 'outline-limit', task: '限制 outline 返回数量并检查上限边界',
    files: {
      'src/many.ts': text(
        'export function first() {',
        '  return 1;',
        '}',
        '',
        'export function second() {',
        '  return 2;',
        '}',
        '',
        'export function third() {',
        '  return 3;',
        '}',
      ),
    },
    steps: [
      { tool: 'code_structure', args: { mode: 'outline', path: 'src/many.ts', limit: 2 },
        expect: { kind: 'outline', limited: true, items: [
          { kind: 'function_declaration', name: 'first', line: 1, column: 17, endLine: 3 },
          { kind: 'function_declaration', name: 'second', line: 5, column: 17, endLine: 7 },
        ] } },
      { tool: 'code_structure', args: { mode: 'outline', path: 'src/many.ts', limit: 60 },
        expect: { kind: 'outline', limited: false, items: [
          { kind: 'function_declaration', name: 'first', line: 1, column: 17, endLine: 3 },
          { kind: 'function_declaration', name: 'second', line: 5, column: 17, endLine: 7 },
          { kind: 'function_declaration', name: 'third', line: 9, column: 17, endLine: 11 },
        ] } },
    ] },

  { id: 'outline-empty-crlf', task: 'CRLF 文件没有声明时 outline 返回空列表',
    files: {
      'src/notes.ts': crlf('// 只有注释', '"文本";', 'run();'),
    },
    steps: [{
      tool: 'code_structure',
      args: { mode: 'outline', path: 'src/notes.ts' },
      expect: { kind: 'outline', items: [], limited: false },
    }] },

  { id: 'symbol-ts-multiline', task: '返回多行 TS 函数的完整带行号声明文本',
    files: {
      'src/math.ts': text(
        'export function add(',
        '  a: number,',
        '  b: number,',
        '): number {',
        '  return a + b;',
        '}',
      ),
    },
    steps: [{
      tool: 'code_structure',
      args: { mode: 'symbol', path: 'src/math.ts', symbol: 'add' },
      expect: { kind: 'symbol', name: 'add', line: 1, column: 17, endLine: 6, limited: false },
    }] },

  { id: 'symbol-duplicate-disambiguation', task: '同名符号用声明行区分函数与方法',
    files: {
      'src/parser.ts': text(
        'export function parse(value: string): string {',
        '  return value.trim();',
        '}',
        '',
        'export class Parser {',
        '  parse(value: string): string {',
        '    return value;',
        '  }',
        '}',
      ),
    },
    steps: [
      { tool: 'code_structure', args: { mode: 'symbol', path: 'src/parser.ts', symbol: 'parse' },
        expect: error(/line|multiple|duplicate|ambiguous|disambiguat/i) },
      { tool: 'code_structure', args: { mode: 'symbol', path: 'src/parser.ts', symbol: 'parse', line: 1 },
        expect: { kind: 'symbol', name: 'parse', line: 1, column: 17, endLine: 3, limited: false } },
      { tool: 'code_structure', args: { mode: 'symbol', path: 'src/parser.ts', symbol: 'parse', line: 6 },
        expect: { kind: 'symbol', name: 'parse', line: 6, column: 3, endLine: 8, limited: false } },
    ] },

  { id: 'symbol-rust-struct', task: '返回 Rust 结构体的完整声明范围和位置',
    files: {
      'src/model.rs': text(
        'pub struct Point {',
        '    pub x: i32,',
        '    pub y: i32,',
        '}',
      ),
    },
    steps: [{
      tool: 'code_structure',
      args: { mode: 'symbol', path: 'src/model.rs', symbol: 'Point' },
      expect: { kind: 'symbol', name: 'Point', line: 1, column: 12, endLine: 4, limited: false },
    }] },

  { id: 'symbol-utf16-column', task: '按 UTF-16 列返回 emoji 后函数的位置和文本',
    files: {
      'src/emoji.ts': text('"🚀"; function wave() {', '  return "你好";', '}'),
    },
    steps: [{
      tool: 'code_structure',
      args: { mode: 'symbol', path: 'src/emoji.ts', symbol: 'wave' },
      expect: { kind: 'symbol', name: 'wave', line: 1, column: 16, endLine: 3, limited: false },
    }] },

  { id: 'symbol-not-found', task: '请求不存在的符号名称应返回工具错误',
    files: {
      'src/main.ts': text('export function present() {', '  return 1;', '}'),
    },
    steps: [{
      tool: 'code_structure',
      args: { mode: 'symbol', path: 'src/main.ts', symbol: 'missing' },
      expect: error(/symbol|not found|missing|no declaration/i),
    }] },

  { id: 'symbol-invalid-line', task: '声明行不在目标行或超出范围时返回工具错误',
    files: {
      'src/main.ts': text('export function present() {', '  return 1;', '}'),
    },
    steps: [
      { tool: 'code_structure', args: { mode: 'symbol', path: 'src/main.ts', symbol: 'present', line: 2 },
        expect: error(/line|declaration|symbol/i) },
      { tool: 'code_structure', args: { mode: 'symbol', path: 'src/main.ts', symbol: 'present', line: 99 },
        expect: error(/line|range|out of|invalid|declaration/i) },
    ] },

  { id: 'search-basic-skip-comments-strings', task: '结构搜索跳过注释和字符串并返回跨行匹配',
    files: {
      'src/calls.ts': text(
        '// add(1, 2)',
        'const note = "add(1, 2)";',
        'const tpl = `add(1, 2)`;',
        'const total = add(1, 2);',
        '/* add(3, 4) */',
        'add(',
        '  3,',
        '  4,',
        ');',
      ),
    },
    steps: [{
      tool: 'code_structure',
      args: { mode: 'search', path: 'src/calls.ts', pattern: 'add($$$)' },
      expect: { kind: 'search', limited: false, items: [
        { line: 4, column: 15, endLine: 4, text: 'add(1, 2)' },
        { line: 6, column: 1, endLine: 9, text: 'add(\n  3,\n  4,\n)' },
      ] },
    }] },

  { id: 'search-utf16-column', task: '搜索命中位置按 UTF-16 列返回',
    files: {
      'src/wide.ts': text(
        'const 图标 = "😀";',
        'const 结果 = "😀"; add(1, 2);',
        '"😀"; add(3, 4);',
      ),
    },
    steps: [{
      tool: 'code_structure',
      args: { mode: 'search', path: 'src/wide.ts', pattern: 'add($$$)' },
      expect: { kind: 'search', limited: false, items: [
        { line: 2, column: 18, endLine: 2, text: 'add(1, 2)' },
        { line: 3, column: 7, endLine: 3, text: 'add(3, 4)' },
      ] },
    }] },

  { id: 'search-empty-and-limit', task: '空匹配返回空列表并检查搜索限额',
    files: {
      'src/pings.ts': text('ping(1);', 'ping(2);', 'ping(3);'),
    },
    steps: [
      { tool: 'code_structure', args: { mode: 'search', path: 'src/pings.ts', pattern: 'pong($$$)' },
        expect: { kind: 'search', limited: false, items: [] } },
      { tool: 'code_structure', args: { mode: 'search', path: 'src/pings.ts', pattern: 'ping($$$)', limit: 1 },
        expect: { kind: 'search', limited: true, items: [
          { line: 1, column: 1, endLine: 1, text: 'ping(1)' },
        ] } },
      { tool: 'code_structure', args: { mode: 'search', path: 'src/pings.ts', pattern: 'ping($$$)', limit: 60 },
        expect: { kind: 'search', limited: false, items: [
          { line: 1, column: 1, endLine: 1, text: 'ping(1)' },
          { line: 2, column: 1, endLine: 2, text: 'ping(2)' },
          { line: 3, column: 1, endLine: 3, text: 'ping(3)' },
        ] } },
    ] },

  { id: 'search-rust-multiline', task: '在 Rust 文件中搜索调用并跳过注释和字符串',
    files: {
      'src/lib.rs': text(
        '// compute(9, 9)',
        'fn compute(a: i32, b: i32) -> i32 {',
        '    a + b',
        '}',
        '',
        'fn run() -> i32 {',
        '    let text = "compute(1, 1)";',
        '    let first = compute(1, 2);',
        '    compute(',
        '        3,',
        '        4,',
        '    )',
        '}',
      ),
    },
    steps: [{
      tool: 'code_structure',
      args: { mode: 'search', path: 'src/lib.rs', pattern: 'compute($$$)' },
      expect: { kind: 'search', limited: false, items: [
        { line: 8, column: 17, endLine: 8, text: 'compute(1, 2)' },
        { line: 9, column: 5, endLine: 12, text: 'compute(\n        3,\n        4,\n    )' },
      ] },
    }] },

  { id: 'repomap-ignore-rules', task: '仓库地图遵守忽略规则并排除隐藏目录和嵌套仓库',
    files: {
      '.git/HEAD': 'ref: refs/heads/main\n',
      '.gitignore': 'ignored-by-git.ts\nsrc/ignored.ts\ngenerated/\n',
      '.ignore': 'ignored-by-dotignore.ts\n',
      'ignored-by-git.ts': text('export function ignoredGit() {}'),
      'ignored-by-dotignore.ts': text('export function ignoredDot() {}'),
      'src/ignored.ts': text('export function ignoredSrc() {}'),
      'src/a.ts': text('export function alpha() {', '  return 1;', '}'),
      'src/nested/b.rs': text('pub fn beta() -> i32 {', '    2', '}'),
      'src/.hidden.ts': text('export function hiddenFile() {}'),
      'src/sub/.gitignore': 'local-ignore.ts\n',
      'src/sub/local-ignore.ts': text('export function ignoredLocal() {}'),
      'src/sub/keep.ts': text('export function gamma() { return 3; }'),
      'node_modules/pkg/index.ts': text('export function pkg() {}'),
      'target/debug/gen.rs': text('pub fn gen() {}'),
      '.hidden/secret.ts': text('export function secret() {}'),
      'packages/app/src/keep.tsx': text('export function Widget() {', '  return <div />;', '}'),
      'packages/nested-repo/.git/HEAD': 'ref: refs/heads/main\n',
      'packages/nested-repo/src/x.ts': text('export function nestedRepo() {}'),
      'README.md': '# 说明\n',
      'src/script.js': 'function script() {}\n',
    },
    steps: [{
      tool: 'code_structure',
      args: { mode: 'repoMap', path: '.' },
      expect: { kind: 'repoMap', limited: false, files: [
        { path: 'packages/app/src/keep.tsx', items: [
          { name: 'Widget', kind: 'function_declaration', line: 1, column: 17, endLine: 3 },
        ] },
        { path: 'src/a.ts', items: [
          { name: 'alpha', kind: 'function_declaration', line: 1, column: 17, endLine: 3 },
        ] },
        { path: 'src/nested/b.rs', items: [
          { name: 'beta', kind: 'function_item', line: 1, column: 8, endLine: 3 },
        ] },
        { path: 'src/sub/keep.ts', items: [
          { name: 'gamma', kind: 'function_declaration', line: 1, column: 17, endLine: 1 },
        ] },
      ] },
    }] },

  { id: 'repomap-subdir', task: '仓库地图只扫描指定子目录并处理空子目录',
    files: {
      'packages/app/src/main.ts': text('export function main() {', '  return 1;', '}'),
      'packages/app/src/view.tsx': text('export function View() {', '  return <span />;', '}'),
      'packages/app/empty/notes.md': '# 空目录\n',
      'packages/other/src/other.ts': text('export function other() {', '  return 2;', '}'),
    },
    steps: [
      { tool: 'code_structure', args: { mode: 'repoMap', path: 'packages/app' },
        expect: { kind: 'repoMap', limited: false, files: [
          { path: 'packages/app/src/main.ts', items: [
            { name: 'main', kind: 'function_declaration', line: 1, column: 17, endLine: 3 },
          ] },
          { path: 'packages/app/src/view.tsx', items: [
            { name: 'View', kind: 'function_declaration', line: 1, column: 17, endLine: 3 },
          ] },
        ] } },
      { tool: 'code_structure', args: { mode: 'repoMap', path: 'packages/app/empty' },
        expect: { kind: 'repoMap', limited: false, files: [] } },
    ] },

  { id: 'error-path-boundaries', task: '越界、缺失、非支持文件和目录路径返回工具错误',
    outside: { 'outside.ts': text('export function outside() {}') },
    files: {
      'src/main.ts': text('export function run() {', '  return 1;', '}'),
      'src/note.js': text('export function jsOnly() {}'),
    },
    steps: [
      { tool: 'code_structure', args: { mode: 'outline', path: '../outside.ts' },
        expect: error(/workspace|relative|outside|\.\.|escape/i) },
      { tool: 'code_structure', args: { mode: 'outline', path: 'src/../../outside.ts' },
        expect: error(/workspace|relative|outside|\.\.|escape/i) },
      { tool: 'code_structure', args: { mode: 'outline', path: 'src/missing.ts' },
        expect: error(/not found|missing|does not exist|no such file|workspace-relative/i) },
      { tool: 'code_structure', args: { mode: 'outline', path: 'src/note.js' },
        expect: error(/unsupported|support|extension|Rust|TypeScript|TSX|mts|cts|\.js/i) },
      { tool: 'code_structure', args: { mode: 'outline', path: 'src' },
        expect: error(/directory|not a file|regular file|supported source file/i) },
      { tool: 'code_structure', args: { mode: 'repoMap', path: 'src/main.ts' },
        expect: error(/directory|not a directory|repoMap|folder/i) },
      { tool: 'code_structure', args: { mode: 'repoMap', path: '../outside' },
        expect: error(/workspace|relative|outside|\.\.|directory|path/i) },
    ] },

  { id: 'error-parameters', task: '非法模式、缺失参数、错误限额和无效行号返回工具错误',
    files: {
      'src/main.ts': text('export function run() {', '  return 1;', '}'),
    },
    steps: [
      { tool: 'code_structure', args: { mode: 'outline', path: 'src/main.ts', limit: 0 },
        expect: error(/limit|1\.\.60|1 to 60|1-60|range|between/i) },
      { tool: 'code_structure', args: { mode: 'outline', path: 'src/main.ts', limit: 61 },
        expect: error(/limit|1\.\.60|1 to 60|1-60|range|between/i) },
      { tool: 'code_structure', args: { mode: 'outline', path: 'src/main.ts', limit: 1.5 },
        expect: error(/limit|integer|1\.\.60|range/i) },
      { tool: 'code_structure', args: { mode: 'ast', path: 'src/main.ts' },
        expect: error(/mode|outline|symbol|search|repoMap|invalid/i) },
      { tool: 'code_structure', args: { mode: 'symbol', path: 'src/main.ts' },
        expect: error(/symbol|required|missing/i) },
      { tool: 'code_structure', args: { mode: 'symbol', path: 'src/main.ts', symbol: 'run', line: 0 },
        expect: error(/line|positive|1|invalid/i) },
      { tool: 'code_structure', args: { mode: 'search', path: 'src/main.ts', pattern: '' },
        expect: error(/pattern|required|empty/i) },
      { tool: 'code_structure', args: { mode: 'search', path: 'src/main.ts', pattern: 'foo(); bar()' },
        expect: error(/pattern/i) },
      { tool: 'code_structure', args: { mode: 'outline' },
        expect: error(/path|required|missing/i) },
      { tool: 'code_structure', args: { mode: 'repoMap', path: '' },
        expect: error(/path|workspace|relative|required|empty/i) },
    ] },
];
