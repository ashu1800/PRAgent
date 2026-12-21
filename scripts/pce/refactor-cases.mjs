// R4 重构夹具：独立临时项目，真实 CLI + 本地回环模拟模型回放。
// 每个成功步骤都核对 JSON 输出、details、真实磁盘字节；错误步骤要求 isError 与中文说明。
const tsconfig = JSON.stringify({
  compilerOptions: { target: 'ES2020', module: 'commonjs', strict: true, jsx: 'preserve', noEmit: true },
}, null, 2);
const cargo = `[package]
name = "r4_refactor_fixture"
version = "0.1.0"
edition = "2021"
`;
const ts = files => ({ 'tsconfig.json': tsconfig, ...files });
const rust = files => ({ 'Cargo.toml': cargo, ...files });
const text = (...lines) => `${lines.join('\n')}\n`;
const crlf = (...lines) => `${lines.join('\r\n')}\r\n`;
const loc = (path, line, column) => ({ path, line, column });
const error = message => ({ error: true, message });

const tool = 'code_refactor';
const rename = args => ({ tool, args: { mode: 'rename', ...args } });
const rewrite = args => ({ tool, args: { mode: 'rewrite', ...args } });
const apply = args => ({ tool, args: { mode: 'apply', ...args } });
const impact = args => ({ tool, args: { mode: 'impact', ...args } });

const rewriteFiles = Array.from({ length: 13 }, (_, index) => {
  const n = index + 1;
  return [`src/f${n}.ts`, `export const f${n} = foo(${n}, ${n});\n`];
});

export const refactorCases = [
  { id: 'rename-ts-cross-file', task: '把 math.ts 中导出的 add 重命名为 sum 并应用到项目',
    services: ['tsserver'],
    files: ts({
      'src/math.ts': text(
        'export function add(a: number, b: number): number {',
        '  // add stays in this comment',
        '  return a + b;',
        '}',
        'export const note = "add(1, 2)";',
      ),
      'src/app.ts': text(
        'import { add } from "./math";',
        '// call add below',
        'export const label = "add";',
        'export const total = add(1, 2) + add(3, 4);',
      ),
      'src/other.ts': text(
        'export function add(a: number, b: number): number {',
        '  return a + b;',
        '}',
        'export const unrelated = add(5, 6);',
      ),
    }),
    steps: [
      { ...rename({ path: 'src/math.ts', line: 1, column: 17, newName: 'sum' }),
        expect: {
          kind: 'preview',
          files: {
            'src/math.ts': text(
              'export function sum(a: number, b: number): number {',
              '  // add stays in this comment',
              '  return a + b;',
              '}',
              'export const note = "add(1, 2)";',
            ),
            'src/app.ts': text(
              'import { sum } from "./math";',
              '// call add below',
              'export const label = "add";',
              'export const total = sum(1, 2) + sum(3, 4);',
            ),
          },
          replacements: { 'src/math.ts': 1, 'src/app.ts': 3 },
        } },
      { ...apply({}), previewFrom: 0, expect: { kind: 'applied' } },
    ] },

  { id: 'rename-ts-same-name', task: '只重命名 a.ts 的 format，保留 b.ts 同名函数',
    services: ['tsserver'],
    files: ts({
      'src/a.ts': text(
        'export function format(value: string): string {',
        '  return value.trim();',
        '}',
        'export const a = format(" a ");',
      ),
      'src/b.ts': text(
        'export function format(value: string): string {',
        '  return value.toUpperCase();',
        '}',
        'export const b = format(" b ");',
      ),
      'src/use-a.ts': text(
        'import { format } from "./a";',
        'export const used = format(" c ");',
      ),
    }),
    steps: [
      { ...rename({ path: 'src/a.ts', line: 1, column: 17, newName: 'render' }),
        expect: {
          kind: 'preview',
          files: {
            'src/a.ts': text(
              'export function render(value: string): string {',
              '  return value.trim();',
              '}',
              'export const a = render(" a ");',
            ),
            'src/use-a.ts': text(
              'import { render } from "./a";',
              'export const used = render(" c ");',
            ),
          },
          replacements: { 'src/a.ts': 2, 'src/use-a.ts': 2 },
        } },
      { ...apply({}), previewFrom: 0, expect: { kind: 'applied' } },
    ] },

  { id: 'rename-ts-shorthand', task: '重命名简写属性引用的变量并保留属性名',
    services: ['tsserver'],
    files: ts({
      'src/state.ts': text(
        'const count = 1;',
        'export const state = { count };',
        'const { count: alias } = state;',
        'export const again = count + alias;',
      ),
    }),
    steps: [
      { ...rename({ path: 'src/state.ts', line: 1, column: 7, newName: 'total' }),
        expect: {
          kind: 'preview',
          files: {
            'src/state.ts': text(
              'const total = 1;',
              'export const state = { count: total };',
              'const { count: alias } = state;',
              'export const again = total + alias;',
            ),
          },
          replacements: { 'src/state.ts': 3 },
        } },
      { ...apply({}), previewFrom: 0, expect: { kind: 'applied' } },
    ] },

  { id: 'rename-ts-utf16-emoji', task: '按 UTF-16 列在 emoji 后重命名 foo',
    services: ['tsserver'],
    files: ts({
      'src/unicode.ts': text(
        'const 说明 = "😀"; const foo = 1;',
        'export const bar = foo + 1;',
      ),
    }),
    steps: [
      { ...rename({ path: 'src/unicode.ts', line: 1, column: 24, newName: 'baz' }),
        expect: {
          kind: 'preview',
          files: {
            'src/unicode.ts': text(
              'const 说明 = "😀"; const baz = 1;',
              'export const bar = baz + 1;',
            ),
          },
          replacements: { 'src/unicode.ts': 2 },
        } },
      { ...apply({}), previewFrom: 0, expect: { kind: 'applied' } },
    ] },

  { id: 'rename-ts-crlf', task: '在 CRLF 文件中重命名参数并保持换行符',
    services: ['tsserver'],
    files: ts({
      'src/win.ts': crlf(
        'export function greet(name: string): string {',
        '  const text = `你好 ${name}`;',
        '  return text + name;',
        '}',
      ),
    }),
    steps: [
      { ...rename({ path: 'src/win.ts', line: 1, column: 23, newName: 'who' }),
        expect: {
          kind: 'preview',
          files: {
            'src/win.ts': crlf(
              'export function greet(who: string): string {',
              '  const text = `你好 ${who}`;',
              '  return text + who;',
              '}',
            ),
          },
          replacements: { 'src/win.ts': 3 },
        } },
      { ...apply({}), previewFrom: 0, expect: { kind: 'applied' } },
    ] },

  { id: 'rename-tsx-component', task: '在 TSX 中跨文件重命名 Counter 组件',
    services: ['tsserver'],
    files: ts({
      'src/Counter.tsx': text(
        'type Props = { label: string };',
        'export function Counter({ label }: Props) {',
        '  return <span>{label}</span>;',
        '}',
      ),
      'src/App.tsx': text(
        'import { Counter } from "./Counter";',
        'export function App() {',
        '  return <Counter label="Counter" />;',
        '}',
      ),
    }),
    steps: [
      { ...rename({ path: 'src/Counter.tsx', line: 2, column: 17, newName: 'Badge' }),
        expect: {
          kind: 'preview',
          files: {
            'src/Counter.tsx': text(
              'type Props = { label: string };',
              'export function Badge({ label }: Props) {',
              '  return <span>{label}</span>;',
              '}',
            ),
            'src/App.tsx': text(
              'import { Badge } from "./Counter";',
              'export function App() {',
              '  return <Badge label="Counter" />;',
              '}',
            ),
          },
          replacements: { 'src/Counter.tsx': 1, 'src/App.tsx': 2 },
        } },
      { ...apply({}), previewFrom: 0, expect: { kind: 'applied' } },
    ] },

  { id: 'rename-rust-cross-file', task: '在 Rust 中跨文件重命名 math::add 且不改同名函数',
    services: ['rust'],
    files: rust({
      'src/math.rs': text(
        'pub fn add(a: i32, b: i32) -> i32 {',
        '    // add comment stays add',
        '    a + b',
        '}',
        'pub const LABEL: &str = "add";',
      ),
      'src/other.rs': text(
        'pub fn add(a: i32, b: i32) -> i32 {',
        '    a + b',
        '}',
        'pub fn twice() -> i32 {',
        '    add(7, 8)',
        '}',
      ),
      'src/lib.rs': text(
        'mod math;',
        'mod other;',
        '',
        'pub fn total() -> i32 {',
        '    math::add(1, 2) + math::add(3, 4)',
        '}',
        '',
        'pub fn run_other() -> i32 {',
        '    other::add(5, 6)',
        '}',
      ),
    }),
    steps: [
      { ...rename({ path: 'src/math.rs', line: 1, column: 8, newName: 'sum' }),
        expect: {
          kind: 'preview',
          files: {
            'src/math.rs': text(
              'pub fn sum(a: i32, b: i32) -> i32 {',
              '    // add comment stays add',
              '    a + b',
              '}',
              'pub const LABEL: &str = "add";',
            ),
            'src/lib.rs': text(
              'mod math;',
              'mod other;',
              '',
              'pub fn total() -> i32 {',
              '    math::sum(1, 2) + math::sum(3, 4)',
              '}',
              '',
              'pub fn run_other() -> i32 {',
              '    other::add(5, 6)',
              '}',
            ),
          },
          replacements: { 'src/math.rs': 1, 'src/lib.rs': 2 },
        } },
      { ...apply({}), previewFrom: 0, expect: { kind: 'applied' } },
    ] },

  { id: 'rewrite-ts-single', task: '在单个 TS 文件中把 foo(...) 结构替换为 bar(...)',
    services: ['ast-grep'],
    files: ts({
      'src/calls.ts': text(
        '// foo(1, 2) stays in the comment',
        'const note = "foo(1, 2)";',
        'const tpl = `foo(3, 4)`;',
        'export const first = foo(1, 2);',
        'export const second = foo("x", 3);',
      ),
    }),
    steps: [
      { ...rewrite({ paths: ['src/calls.ts'], pattern: 'foo($$$ARGS)', replacement: 'bar($$$ARGS)' }),
        expect: {
          kind: 'preview',
          files: {
            'src/calls.ts': text(
              '// foo(1, 2) stays in the comment',
              'const note = "foo(1, 2)";',
              'const tpl = `foo(3, 4)`;',
              'export const first = bar(1, 2);',
              'export const second = bar("x", 3);',
            ),
          },
          replacements: { 'src/calls.ts': 2 },
        } },
      { ...apply({}), previewFrom: 0, expect: { kind: 'applied' } },
    ] },

  { id: 'rewrite-ts-multi', task: '按显式路径列表在多个 TS 文件执行结构替换',
    services: ['ast-grep'],
    files: ts({
      'src/a.ts': text(
        'export const a = foo(1, 2);',
        'export const a2 = foo(2, 3) + foo(4, 5);',
      ),
      'src/b.ts': text(
        '// foo(9, 9)',
        'export function run() {',
        '  return foo(6, 7);',
        '}',
      ),
      'src/c.ts': text('export const c = foo("x");'),
      'src/unlisted.ts': text('export const untouched = foo(9, 9);'),
    }),
    steps: [
      { ...rewrite({ paths: ['src/b.ts', 'src/a.ts', 'src/c.ts'], pattern: 'foo($$$ARGS)', replacement: 'bar($$$ARGS)' }),
        expect: {
          kind: 'preview',
          files: {
            'src/a.ts': text(
              'export const a = bar(1, 2);',
              'export const a2 = bar(2, 3) + bar(4, 5);',
            ),
            'src/b.ts': text(
              '// foo(9, 9)',
              'export function run() {',
              '  return bar(6, 7);',
              '}',
            ),
            'src/c.ts': text('export const c = bar("x");'),
          },
          replacements: { 'src/a.ts': 3, 'src/b.ts': 1, 'src/c.ts': 1 },
        } },
      { ...apply({}), previewFrom: 0, expect: { kind: 'applied' } },
    ] },

  { id: 'rewrite-rust-ast', task: '在 Rust 文件中把 compute(...) 结构替换为 calc(...)',
    services: ['ast-grep'],
    files: rust({
      'src/lib.rs': text(
        'fn compute(a: i32, b: i32) -> i32 {',
        '    a + b',
        '}',
        '',
        'fn run() -> i32 {',
        '    // compute(9, 9)',
        '    let text = "compute(1, 1)";',
        '    let first = compute(1, 2);',
        '    let second = compute(3, 4);',
        '    first + second',
        '}',
      ),
    }),
    steps: [
      { ...rewrite({ paths: ['src/lib.rs'], pattern: 'compute($$$ARGS)', replacement: 'calc($$$ARGS)' }),
        expect: {
          kind: 'preview',
          files: {
            'src/lib.rs': text(
              'fn compute(a: i32, b: i32) -> i32 {',
              '    a + b',
              '}',
              '',
              'fn run() -> i32 {',
              '    // compute(9, 9)',
              '    let text = "compute(1, 1)";',
              '    let first = calc(1, 2);',
              '    let second = calc(3, 4);',
              '    first + second',
              '}',
            ),
          },
          replacements: { 'src/lib.rs': 2 },
        } },
      { ...apply({}), previewFrom: 0, expect: { kind: 'applied' } },
    ] },

  { id: 'rewrite-invalid-capture', task: '拒绝替换串引用未在模式中捕获的元变量',
    services: ['ast-grep'],
    files: ts({
      'src/a.ts': text('export const value = foo(1, 2);'),
    }),
    steps: [
      { ...rewrite({ paths: ['src/a.ts'], pattern: 'foo($A, $B)', replacement: 'bar($C)' }),
        expect: error(/捕获|变量|元变量|capture|metavar|未知|未定义/i) },
      { ...rewrite({ paths: ['src/a.ts'], pattern: 'foo($A, $B)', replacement: 'bar($$$MISSING)' }),
        expect: error(/捕获|变量|元变量|capture|metavar|未知|未定义/i) },
    ] },

  { id: 'rewrite-no-match', task: '注释和字符串中的文本不算 AST 命中并拒绝整批',
    services: ['ast-grep'],
    files: ts({
      'src/a.ts': text(
        '// foo(1, 2)',
        'const text = "foo(1, 2)";',
        'export const value = 1;',
      ),
    }),
    steps: [
      { ...rewrite({ paths: ['src/a.ts'], pattern: 'foo($$$ARGS)', replacement: 'bar($$$ARGS)' }),
        expect: error(/未命中|没有.*匹配|无.*匹配|匹配|命中|match/i) },
    ] },

  { id: 'error-rewrite-paths', task: '拒绝重复、超量、空、缺失、越界和未命中的改写路径列表',
    services: ['ast-grep'],
    outside: { 'outside.ts': text('export const secret = foo(1, 2);') },
    files: ts({
      'src/a.ts': text('export const a = foo(1, 2);'),
      'src/b.ts': text('export const b = 1;'),
      ...Object.fromEntries(rewriteFiles),
    }),
    steps: [
      { ...rewrite({ paths: ['src/a.ts', 'src/a.ts'], pattern: 'foo($$$ARGS)', replacement: 'bar($$$ARGS)' }),
        expect: error(/重复|duplicate|unique/i) },
      { ...rewrite({ paths: rewriteFiles.map(([path]) => path), pattern: 'foo($$$ARGS)', replacement: 'bar($$$ARGS)' }),
        expect: error(/12|最多|上限|数量|too many|limit/i) },
      { ...rewrite({ paths: [], pattern: 'foo($$$ARGS)', replacement: 'bar($$$ARGS)' }),
        expect: error(/1|至少|路径|paths|空/i) },
      { ...rewrite({ paths: ['src/missing.ts'], pattern: 'foo($$$ARGS)', replacement: 'bar($$$ARGS)' }),
        expect: error(/不存在|未找到|missing|not found|no such file|io error|os error|失败|文件|路径/i) },
      { ...rewrite({ paths: ['../outside.ts'], pattern: 'foo($$$ARGS)', replacement: 'bar($$$ARGS)' }),
        expect: error(/工作区|越界|outside|relative|路径|\.\./i) },
      { ...rewrite({ paths: ['src/a.ts', 'src/b.ts'], pattern: 'foo($$$ARGS)', replacement: 'bar($$$ARGS)' }),
        expect: error(/未命中|没有.*匹配|无.*匹配|b\.ts|每个文件|至少一次|命中|match/i) },
      { ...rewrite({ paths: 'src/a.ts', pattern: 'foo($$$ARGS)', replacement: 'bar($$$ARGS)' }),
        expect: error(/数组|paths|路径|类型|参数|无效|array|sequence|invalid/i) },
    ] },

  { id: 'error-parameters', task: '拒绝非法模式、多余参数、缺失字段和非法新名称',
    services: [],
    files: ts({
      'src/a.ts': text(
        'export function run(): number {',
        '  return foo(1, 2);',
        '}',
      ),
    }),
    steps: [
      { tool, args: { mode: 'preview', path: 'src/a.ts' },
        expect: error(/模式|mode|无效|未知/i) },
      { ...rename({ path: 'src/a.ts', line: 1, column: 17, newName: 'go', force: true }),
        expect: error(/未知|参数|字段|force|不支持|additional/i) },
      { ...rewrite({ paths: ['src/a.ts'], pattern: 'foo($$$ARGS)', replacement: 'bar($$$ARGS)', dryRun: true }),
        expect: error(/未知|参数|字段|dryRun|不支持|additional/i) },
      { ...impact({ path: 'src/a.ts', line: 1, column: 17, limit: 5 }),
        expect: error(/未知|参数|字段|limit|不支持|additional/i) },
      { ...rename({ path: 'src/a.ts', line: 1, column: 17 }),
        expect: error(/newName|新名称|缺少|必填|missing/i) },
      { ...rename({ path: 'src/a.ts', line: 1, column: 17, newName: '' }),
        expect: error(/newName|名称|空|无效|标识符|identifier/i) },
      { ...rename({ path: 'src/a.ts', line: 1, column: 17, newName: '1 bad' }),
        expect: error(/newName|名称|标识符|identifier|非法|无效/i) },
      { ...rewrite({ paths: ['src/a.ts'], pattern: 'foo($$$ARGS)' }),
        expect: error(/replacement|替换|缺少|必填|missing/i) },
      { ...rewrite({ paths: ['src/a.ts'], pattern: '', replacement: 'bar()' }),
        expect: error(/pattern|模式|缺少|空|无效/i) },
      { ...apply({}),
        expect: error(/previewId|预览|缺少|必填|missing/i) },
      { ...impact({ path: 'src/a.ts', line: 1 }),
        expect: error(/column|列|缺少|必填|missing/i) },
      { ...rename({ path: 'src/a.ts', line: '1', column: 17, newName: 'go' }),
        expect: error(/line|行|整数|数字|number|integer|无效|参数/i) },
    ] },

  { id: 'error-out-of-bounds', task: '拒绝越界行列、非标识符位置、越界路径和不支持的文件',
    services: [],
    outside: { 'outside.ts': text('export const secret = 1;') },
    files: ts({
      'src/a.ts': text(
        'export function run(): number {',
        '  return foo(1, 2);',
        '}',
      ),
      'src/note.js': text('export const value = 1;'),
    }),
    steps: [
      { ...rename({ path: 'src/a.ts', line: 99, column: 1, newName: 'go' }),
        expect: error(/越界|超出|范围|行|位置|line|position|标识符|invalid/i) },
      { ...rename({ path: 'src/a.ts', line: 1, column: 999, newName: 'go' }),
        expect: error(/列|column|越界|超出|范围|位置|标识符|invalid/i) },
      { ...rename({ path: 'src/a.ts', line: 2, column: 1, newName: 'go' }),
        expect: error(/位置|标识符|identifier|invalid|position/i) },
      { ...rename({ path: 'src/missing.ts', line: 1, column: 1, newName: 'go' }),
        expect: error(/不存在|未找到|missing|not found|文件|路径|workspace|不可用|位置/i) },
      { ...rename({ path: '../outside.ts', line: 1, column: 8, newName: 'go' }),
        expect: error(/工作区|越界|outside|relative|路径|\.\./i) },
      { ...rename({ path: 'src/note.js', line: 1, column: 14, newName: 'go' }),
        expect: error(/不支持|仅支持|unsupported|类型|扩展|语言|文件/i) },
      { ...impact({ path: 'src/a.ts', line: 99, column: 1 }),
        expect: error(/越界|超出|范围|行|位置|line|position|invalid/i) },
      { ...impact({ path: 'src/a.ts', line: 2, column: 1 }),
        expect: error(/位置|标识符|identifier|invalid|position/i) },
      { ...rewrite({ paths: ['../outside.ts'], pattern: 'foo($$$ARGS)', replacement: 'bar($$$ARGS)' }),
        expect: error(/工作区|越界|outside|relative|路径|\.\./i) },
      { ...rewrite({ paths: ['src/missing.ts'], pattern: 'foo($$$ARGS)', replacement: 'bar($$$ARGS)' }),
        expect: error(/不存在|未找到|missing|not found|no such file|io error|os error|失败|文件|路径/i) },
    ] },

  { id: 'apply-invalid-id', task: '拒绝不存在和空白的预览 ID',
    services: [],
    files: ts({
      'src/a.ts': text('export const value = foo(1, 2);'),
    }),
    steps: [
      { ...apply({ previewId: 'missing-preview-id' }),
        expect: error(/previewId|预览|无效|不存在|过期|invalid|not found/i) },
      { ...apply({ previewId: '' }),
        expect: error(/previewId|预览|无效|缺少|空|invalid/i) },
    ] },

  { id: 'apply-replay', task: '预览应用后拒绝重放同一个 previewId',
    services: ['ast-grep'],
    files: ts({
      'src/replay.ts': text(
        'export const one = foo(1, 2);',
        'export const two = foo(3, 4);',
      ),
    }),
    steps: [
      { ...rewrite({ paths: ['src/replay.ts'], pattern: 'foo($$$ARGS)', replacement: 'bar($$$ARGS)' }),
        expect: {
          kind: 'preview',
          files: {
            'src/replay.ts': text(
              'export const one = bar(1, 2);',
              'export const two = bar(3, 4);',
            ),
          },
          replacements: { 'src/replay.ts': 2 },
        } },
      { ...apply({}), previewFrom: 0, expect: { kind: 'applied' } },
      { ...apply({}), previewFrom: 0,
        expect: error(/重放|已使用|已消费|无效|过期|preview|apply|used|consumed/i) },
    ] },

  { id: 'apply-stale-external', task: '预览后文件被外部修改时拒绝整批写入',
    services: ['ast-grep'],
    files: ts({
      'src/a.ts': text('export const a = foo(1, 2);'),
      'src/b.ts': text('export const b = foo(3, 4);'),
      'src/c.ts': text('export const c = 1;'),
    }),
    steps: [
      { ...rewrite({ paths: ['src/a.ts', 'src/b.ts'], pattern: 'foo($$$ARGS)', replacement: 'bar($$$ARGS)' }),
        expect: {
          kind: 'preview',
          files: {
            'src/a.ts': text('export const a = bar(1, 2);'),
            'src/b.ts': text('export const b = bar(3, 4);'),
          },
          replacements: { 'src/a.ts': 1, 'src/b.ts': 1 },
        } },
      { ...apply({}), previewFrom: 0,
        mutate: { 'src/b.ts': text('export const b = foo(3, 4) + 1;') },
        expect: error(/过期|变更|修改|不一致|冲突|stale|changed|重新预览|preview/i) },
    ] },

  { id: 'rewrite-overlap', task: '嵌套匹配范围重叠时拒绝整批结构替换',
    services: ['ast-grep'],
    files: ts({
      'src/nested.ts': text('export const result = foo(foo(1, 2), 3);'),
    }),
    steps: [
      { ...rewrite({ paths: ['src/nested.ts'], pattern: 'foo($$$ARGS)', replacement: 'bar($$$ARGS)' }),
        expect: error(/重叠|嵌套|冲突|overlap|nested/i) },
    ] },

  { id: 'impact-ts-rust', task: '查询 TypeScript 与 Rust 符号的真实引用位置并排除声明',
    services: ['tsserver', 'rust'],
    files: {
      'tsconfig.json': tsconfig,
      'web/math.ts': text(
        'export function add(a: number, b: number): number {',
        '  return a + b;',
        '}',
      ),
      'web/app.ts': text(
        'import { add } from "./math";',
        'export const first = add(1, 2);',
        'export const second = add(3, 4);',
      ),
      'web/other.ts': text(
        'function add(a: number, b: number): number {',
        '  return a + b;',
        '}',
        'export const unrelated = add(5, 6);',
      ),
      'Cargo.toml': cargo,
      'src/math.rs': text(
        'pub fn add(a: i32, b: i32) -> i32 {',
        '    a + b',
        '}',
      ),
      'src/lib.rs': text(
        'mod math;',
        '',
        'pub fn total() -> i32 {',
        '    math::add(1, 2) + math::add(3, 4)',
        '}',
      ),
    },
    steps: [
      { ...impact({ path: 'web/math.ts', line: 1, column: 17 }),
        expect: { kind: 'impact', limited: false, omitted: false, locations: [
          loc('web/app.ts', 1, 10),
          loc('web/app.ts', 2, 22),
          loc('web/app.ts', 3, 23),
        ] } },
      { ...impact({ path: 'web/app.ts', line: 3, column: 23 }),
        expect: { kind: 'impact', limited: false, omitted: false, locations: [
          loc('web/app.ts', 1, 10),
          loc('web/app.ts', 2, 22),
          loc('web/app.ts', 3, 23),
        ] } },
      { ...impact({ path: 'src/math.rs', line: 1, column: 8 }),
        expect: { kind: 'impact', limited: false, omitted: false, locations: [
          loc('src/lib.rs', 4, 11),
          loc('src/lib.rs', 4, 29),
        ] } },
    ] },
];
