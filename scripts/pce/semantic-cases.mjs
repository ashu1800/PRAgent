// R2 真实语言服务器夹具：文件独立给出，每一步都核对真实语义结果。
const tsconfig = JSON.stringify({
  compilerOptions: { target: 'ES2020', module: 'commonjs', strict: true, jsx: 'preserve', noEmit: true },
}, null, 2);
const cargo = `[package]
name = "r2_fixture"
version = "0.1.0"
edition = "2021"
`;
const ts = files => ({ 'tsconfig.json': tsconfig, ...files });
const rust = files => ({ 'Cargo.toml': cargo, ...files });
const loc = (path, line, column) => ({ path, line, column });
const nav = (mode, path, line, column) => ({ tool: 'code_navigate', args: { path, mode, line, column } });
const found = (mode, locations) => ({ kind: 'found', mode, locations, limited: false, omitted: false });

const math = 'export function add(a: number, b: number): number {\n  return a + b;\n}\n';

export const semanticCases = [
  { id: 'ts-definition-cross-file', task: '跳转到 math.ts 中 add 的定义',
    files: ts({
      'src/math.ts': math,
      'src/app.ts': 'import * as math from "./math";\n\nexport const first = math.add(1, 2);\nexport const second = math.add(3, 4);\n',
    }),
    steps: [{ ...nav('definition', 'src/app.ts', 3, 27),
      expect: found('definition', [loc('src/math.ts', 1, 17)]) }] },

  { id: 'ts-references-cross-file', task: '查找 math.ts 中 add 的全部引用',
    files: ts({
      'src/math.ts': math,
      'src/app.ts': 'import * as math from "./math";\n\nexport const first = math.add(1, 2);\nexport const second = math.add(3, 4);\n',
    }),
    steps: [nav('references', 'src/math.ts', 1, 17), nav('references', 'src/app.ts', 3, 28)].map(query => ({
      ...query, expect: found('references', [loc('src/app.ts', 3, 27), loc('src/app.ts', 4, 28)]),
    })) },

  { id: 'ts-same-name-definition', task: '同名 format 中只跳转到被导入的 a.ts',
    files: ts({
      'src/a.ts': 'export function format(value: string): string {\n  return value.trim();\n}\n',
      'src/b.ts': 'export function format(value: string): string {\n  return value.toUpperCase();\n}\n',
      'src/use.ts': 'import { format } from "./a";\n\nexport const label = format("  x  ");\n',
    }),
    steps: [{ ...nav('definition', 'src/use.ts', 3, 22),
      expect: found('definition', [loc('src/a.ts', 1, 17)]) }] },

  { id: 'ts-references-scoped', task: '同名 save 的引用只返回 a.ts 的调用处',
    files: ts({
      'src/a.ts': 'export function save(): void {}\n',
      'src/b.ts': 'function save(): void {}\nexport function runB(): void {\n  save();\n}\n',
      'src/use-a.ts': 'import * as a from "./a";\n\nexport function runA(): void {\n  a.save();\n  a.save();\n}\n',
    }),
    steps: [{ ...nav('references', 'src/a.ts', 1, 17),
      expect: found('references', [loc('src/use-a.ts', 4, 5), loc('src/use-a.ts', 5, 5)]) }] },

  { id: 'ts-hover-param', task: '悬浮查看参数 name 的类型',
    files: ts({
      'src/main.ts': 'export function greet(name: string): string {\n  return `你好 ${name}`;\n}\n',
    }),
    steps: [{ ...nav('hover', 'src/main.ts', 2, 16),
      expect: { kind: 'hover', includes: ['name: string'], limited: false } }] },

  { id: 'tsx-component-definition', task: '在 TSX 中跳转到 Counter 组件定义',
    files: ts({
      'src/Counter.tsx': 'type Props = { label: string };\n\nexport function Counter({ label }: Props) {\n  return <span>{label}</span>;\n}\n',
      'src/App.tsx': 'import { Counter } from "./Counter";\n\nexport function App() {\n  return <Counter label="你好" />;\n}\n',
    }),
    steps: [{ ...nav('definition', 'src/App.tsx', 4, 11),
      expect: found('definition', [loc('src/Counter.tsx', 3, 17)]) }] },

  { id: 'ts-symbols', task: '列出 model.ts 的顶层符号',
    files: ts({
      'src/model.ts': 'export interface User {\n  id: number;\n  name: string;\n}\n\nexport function createUser(id: number, name: string): User {\n  return { id, name };\n}\n\nexport const defaultUser: User = { id: 0, name: "匿名" };\n',
      'src/view.ts': 'import { defaultUser } from "./model";\nexport const person = defaultUser;\n',
    }),
    steps: [{ ...nav('symbols', 'src/model.ts', 1, 1),
      expect: { kind: 'symbols', items: [
        { name: 'User', line: 1, column: 18 }, { name: 'createUser', line: 6, column: 17 }, { name: 'defaultUser', line: 10, column: 14 },
      ], limited: false } },
      { ...nav('typeDefinition', 'src/view.ts', 2, 14), expect: found('typeDefinition', [loc('src/model.ts', 1, 18)]) }] },

  { id: 'ts-diagnostics-type', task: '诊断 main.ts 中返回字符串的类型错误',
    files: ts({
      'src/main.ts': 'export function answer(): number {\n  return "text";\n}\n',
    }),
    steps: [{ ...nav('diagnostics', 'src/main.ts', 1, 1),
      expect: { kind: 'diagnostics', items: [
        { line: 2, column: 3, severity: 'error', message: /Type 'string' is not assignable to type 'number'/ },
      ], limited: false } }] },

  { id: 'ts-diagnostics-clean', task: '确认无类型错误的 TS 文件没有诊断',
    files: ts({
      'src/clean.ts': 'export function double(n: number): number {\n  return n * 2;\n}\n',
    }),
    steps: [{ ...nav('diagnostics', 'src/clean.ts', 1, 1),
      expect: { kind: 'diagnostics', items: [], limited: false } }] },

  { id: 'ts-unicode-utf16-hover', task: '按 UTF-16 列悬浮 emoji 之后的函数',
    files: ts({
      'src/unicode.ts': 'const 说明 = "😀"; export function greet(): number { return 1; }\n',
    }),
    steps: [{ ...nav('hover', 'src/unicode.ts', 1, 34),
      expect: { kind: 'hover', includes: ['greet', 'number'], limited: false } }] },

  { id: 'rust-definition-cross-file', task: '跳转到 math.rs 中 add 的定义',
    files: rust({
      'src/math.rs': 'pub fn add(a: i32, b: i32) -> i32 {\n    a + b\n}\npub struct Point(pub i32);\n',
      'src/lib.rs': 'mod math;\n\npub fn total() -> i32 {\n    math::add(1, 2)\n}\npub fn value(point: math::Point) -> i32 { point.0 }\n',
    }),
    steps: [{ ...nav('definition', 'src/lib.rs', 4, 11),
      expect: found('definition', [loc('src/math.rs', 1, 8)]) },
      { ...nav('typeDefinition', 'src/lib.rs', 6, 14), expect: found('typeDefinition', [loc('src/math.rs', 4, 12)]) }] },

  { id: 'rust-references-same-name', task: '同名 value 的引用只返回 helper 的调用处',
    files: rust({
      'src/helper.rs': 'pub fn value() -> u32 {\n    7\n}\n',
      'src/other.rs': 'pub fn value() -> u32 {\n    9\n}\n',
      'src/lib.rs': 'mod helper;\nmod other;\n\npub fn run() -> u32 {\n    let first = helper::value();\n    first + helper::value() + other::value()\n}\n',
    }),
    steps: [{ ...nav('references', 'src/helper.rs', 1, 8),
      expect: found('references', [loc('src/lib.rs', 5, 25), loc('src/lib.rs', 6, 21)]) }] },

  { id: 'rust-hover-type', task: '悬浮查看 Rust 局部变量的类型',
    files: rust({
      'src/lib.rs': 'pub fn answer() -> u32 {\n    let count = 41u32;\n    count + 1\n}\n',
    }),
    steps: [{ ...nav('hover', 'src/lib.rs', 3, 5),
      expect: { kind: 'hover', includes: ['count', 'u32'], limited: false } }] },

  { id: 'rust-symbols', task: '列出 lib.rs 的顶层符号',
    files: rust({
      'src/lib.rs': 'pub const SCALE: i32 = 1;\n\npub struct Point {\n    pub x: i32,\n    pub y: i32,\n}\n\npub enum Mode {\n    Fast,\n    Slow,\n}\n\npub fn origin() -> Point {\n    Point { x: 0, y: 0 }\n}\n',
    }),
    steps: [{ ...nav('symbols', 'src/lib.rs', 1, 1),
      expect: { kind: 'symbols', items: [
        { name: 'SCALE', line: 1 }, { name: 'Point', line: 3 }, { name: 'Mode', line: 8 }, { name: 'origin', line: 13 },
      ], limited: false } }] },

  { id: 'rust-diagnostics', task: '诊断 Rust 返回类型不匹配',
    files: rust({
      'src/lib.rs': 'pub fn answer() -> u32 { "text" }\n',
    }),
    steps: [{ ...nav('diagnostics', 'src/lib.rs', 1, 1),
      expect: { kind: 'diagnostics', items: [
        { line: 1, column: 26, severity: 'error', message: /expected u32, found &'static str/ },
      ], limited: false } }] },

  { id: 'edit-ts-diagnostics-after-edit', task: '修改 TS 返回值并在编辑结果中查看新诊断',
    diagnosticsAfterEdit: true,
    files: ts({
      'src/app.ts': 'export function answer(): number {\n  return 1;\n}\n',
    }),
    steps: [
      { ...nav('diagnostics', 'src/app.ts', 1, 1),
        expect: { kind: 'diagnostics', items: [], limited: false } },
      { tool: 'edit', args: { path: 'src/app.ts', edits: [{ oldText: '  return 1;', newText: '  return "oops";' }] },
        expect: {
          after: { 'src/app.ts': 'export function answer(): number {\n  return "oops";\n}\n' },
          diagnostics: { items: [
            { line: 2, column: 3, severity: 'error', message: /Type 'string' is not assignable to type 'number'/ },
          ], limited: false },
        } },
    ] },

  { id: 'error-missing-path', task: '请求不存在的文件路径应返回工具错误',
    files: ts({
      'src/main.ts': 'export const value = 1;\n',
    }),
    steps: [{ ...nav('definition', 'src/missing.ts', 1, 1), expect: { error: true, message: /workspace-relative source path/ } }] },

  { id: 'error-outside-workspace', task: '请求工作区之外的路径应返回工具错误',
    outside: { 'outside.ts': 'export const secret = 1;\n' },
    files: ts({
      'src/main.ts': 'export const value = 1;\n',
    }),
    steps: [{ ...nav('definition', '../outside.ts', 1, 1), expect: { error: true, message: /workspace-relative source path/ } }] },

  { id: 'error-invalid-line', task: '行号超出文件范围应返回工具错误',
    files: ts({
      'src/main.ts': 'export const value = 1;\n',
    }),
    steps: [{ ...nav('definition', 'src/main.ts', 99, 1), expect: { error: true, message: /UTF-16 column inside an identifier/ } }] },

  { id: 'error-position-not-identifier', task: '非标识符位置应返回工具错误',
    files: ts({
      'src/main.ts': 'export function run(): number {\n  return 1;\n}\n',
    }),
    steps: [{ ...nav('definition', 'src/main.ts', 2, 1), expect: { error: true, message: /UTF-16 column inside an identifier/ } }] },
];
