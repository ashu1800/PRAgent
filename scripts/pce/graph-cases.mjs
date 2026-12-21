// R6 代码关系图夹具：真实语义服务与 ast-grep 声明范围离线回放，核对节点、边和错误。
import assert from 'node:assert/strict';

const tsconfig = JSON.stringify({
  compilerOptions: { target: 'ES2020', module: 'commonjs', strict: true, jsx: 'preserve', noEmit: true },
}, null, 2);
const cargo = `[package]
name = "r6_graph_fixture"
version = "0.1.0"
edition = "2021"
`;
const ts = files => ({ 'tsconfig.json': tsconfig, ...files });
const rust = files => ({ 'Cargo.toml': cargo, ...files });
const symbol = (path, line, column) => `symbol:${path}:${line}:${column}`;
const step = (args, check, error = false) => ({ name: 'code_graph', args, error, check });

const assertGraph = (data) => {
  assert.equal(data?.status, 'graph');
  assert.equal(typeof data.query?.symbol, 'string');
  assert.ok(data.query.symbol.length > 0, '缺少查询符号名');
  assert.equal(data.query.id, symbol(data.query.path, data.query.line, data.query.column));
  assert.ok(Array.isArray(data.nodes) && data.nodes.length > 0, 'nodes 应为非空数组');
  assert.ok(Array.isArray(data.edges), 'edges 应为数组');
  assert.equal(data.omitted, false);
  assert.match(data.notice, /不是精确调用图/);
};

const closed = (data) => {
  const ids = new Set(data.nodes.map(node => node.id));
  assert.equal(ids.size, data.nodes.length, '节点 id 应唯一');
  for (const edge of data.edges) {
    assert.ok(ids.has(edge.from), `边起点不存在：${edge.from}`);
    assert.ok(ids.has(edge.to), `边终点不存在：${edge.to}`);
    assert.notEqual(edge.from, edge.to, '不应包含自环');
    assert.ok(['semantic', 'range'].includes(edge.basis), `未知 basis：${edge.basis}`);
  }
};

const symbolNode = (data, path, line, column, name) => {
  const id = symbol(path, line, column);
  const hit = data.nodes.find(node => node.id === id);
  assert.ok(hit, `缺少 symbol 节点 ${id}，实际 ${JSON.stringify(data.nodes).slice(0, 500)}`);
  assert.equal(hit.type, 'symbol');
  assert.equal(hit.path, path);
  assert.equal(hit.line, line);
  assert.equal(hit.column, column);
  assert.equal(hit.name, name);
  return hit;
};

const declarationNode = (data, path, startLine, endLine, kind, name, line, column) => {
  const hit = data.nodes.find(node => node.type === 'declaration'
    && node.path === path && node.startLine === startLine && node.endLine === endLine
    && node.kind === kind && node.name === name);
  assert.ok(hit, `缺少 declaration 节点 ${path}:${startLine}-${endLine} ${kind} ${name}，实际 ${JSON.stringify(data.nodes).slice(0, 600)}`);
  assert.equal(hit.id, `declaration:${path}:${startLine}:${endLine}:${kind}:${name}`);
  assert.equal(hit.line, line);
  assert.equal(hit.column, column);
  return hit;
};

const edge = (data, from, to, kind, basis) => {
  const hit = data.edges.find(item => item.from === from && item.to === to
    && item.kind === kind && item.basis === basis);
  assert.ok(hit, `缺少边 ${kind}/${basis} ${from} -> ${to}，实际 ${JSON.stringify(data.edges).slice(0, 700)}`);
};

const mathTs = 'export function add(a: number, b: number): number {\n  return a + b;\n}\n';
const appTs = 'import * as math from "./math";\n\nexport const first = math.add(1, 2);\nexport const second = math.add(3, 4);\n';

export const graphCases = [
  {
    id: 'graph-01',
    task: '查询 math.ts 中 add 的定义、跨文件引用和声明归属',
    settings: { codeGraph: true },
    tools: 'code_graph',
    files: ts({ 'src/math.ts': mathTs, 'src/app.ts': appTs }),
    steps: [
      step({ path: 'src/math.ts', line: 1, column: 17 }, ({ data }) => {
        assertGraph(data);
        closed(data);
        assert.equal(data.limited, false);
        assert.equal(data.query.symbol, 'add');
        const query = symbol('src/math.ts', 1, 17);
        const firstRef = symbol('src/app.ts', 3, 27);
        const secondRef = symbol('src/app.ts', 4, 28);
        symbolNode(data, 'src/math.ts', 1, 17, 'add');
        symbolNode(data, 'src/app.ts', 3, 27, 'add');
        symbolNode(data, 'src/app.ts', 4, 28, 'add');
        edge(data, query, firstRef, 'references', 'semantic');
        edge(data, query, secondRef, 'references', 'semantic');
        const addDecl = declarationNode(data, 'src/math.ts', 1, 3, 'function_declaration', 'add', 1, 17);
        edge(data, addDecl.id, query, 'contains', 'range');
        const firstDecl = declarationNode(data, 'src/app.ts', 3, 3, 'variable_declarator', 'first', 3, 14);
        edge(data, firstDecl.id, firstRef, 'contains', 'range');
        const secondDecl = declarationNode(data, 'src/app.ts', 4, 4, 'variable_declarator', 'second', 4, 14);
        edge(data, secondDecl.id, secondRef, 'contains', 'range');
      }),
    ],
  },
  {
    id: 'graph-02',
    task: '从 app.ts 的 add 调用处跳转到定义并列出其他引用',
    settings: { codeGraph: true },
    tools: 'code_graph',
    files: ts({ 'src/math.ts': mathTs, 'src/app.ts': appTs }),
    steps: [
      step({ path: 'src/app.ts', line: 3, column: 27 }, ({ data }) => {
        assertGraph(data);
        closed(data);
        assert.equal(data.limited, false);
        const query = symbol('src/app.ts', 3, 27);
        const definition = symbol('src/math.ts', 1, 17);
        const otherRef = symbol('src/app.ts', 4, 28);
        assert.equal(data.query.id, query);
        symbolNode(data, 'src/app.ts', 3, 27, 'add');
        symbolNode(data, 'src/math.ts', 1, 17, 'add');
        symbolNode(data, 'src/app.ts', 4, 28, 'add');
        edge(data, query, definition, 'definition', 'semantic');
        edge(data, query, otherRef, 'references', 'semantic');
        assert.ok(!data.edges.some(item => item.kind === 'references' && item.to === query),
          '查询位置自身不应产生自引用边');
        const firstDecl = declarationNode(data, 'src/app.ts', 3, 3, 'variable_declarator', 'first', 3, 14);
        edge(data, firstDecl.id, query, 'contains', 'range');
        const addDecl = declarationNode(data, 'src/math.ts', 1, 3, 'function_declaration', 'add', 1, 17);
        edge(data, addDecl.id, definition, 'contains', 'range');
        const secondDecl = declarationNode(data, 'src/app.ts', 4, 4, 'variable_declarator', 'second', 4, 14);
        edge(data, secondDecl.id, otherRef, 'contains', 'range');
      }),
    ],
  },
  {
    id: 'graph-03',
    task: '同名函数 save 的关系图只包含 a.ts 的引用，不串到 b.ts',
    settings: { codeGraph: true },
    tools: 'code_graph',
    files: ts({
      'src/a.ts': 'export function save(): void {}\n',
      'src/b.ts': 'function save(): void {}\nexport function runB(): void {\n  save();\n}\n',
      'src/use-a.ts': 'import * as a from "./a";\n\nexport function runA(): void {\n  a.save();\n  a.save();\n}\n',
    }),
    steps: [
      step({ path: 'src/a.ts', line: 1, column: 17 }, ({ data }) => {
        assertGraph(data);
        closed(data);
        assert.equal(data.limited, false);
        const query = symbol('src/a.ts', 1, 17);
        const firstRef = symbol('src/use-a.ts', 4, 5);
        const secondRef = symbol('src/use-a.ts', 5, 5);
        assert.equal(data.query.id, query);
        symbolNode(data, 'src/a.ts', 1, 17, 'save');
        symbolNode(data, 'src/use-a.ts', 4, 5, 'save');
        symbolNode(data, 'src/use-a.ts', 5, 5, 'save');
        edge(data, query, firstRef, 'references', 'semantic');
        edge(data, query, secondRef, 'references', 'semantic');
        assert.ok(data.nodes.every(node => !node.path.endsWith('/b.ts') && node.path !== 'src/b.ts'),
          '关系图不应混入 b.ts');
        assert.ok(data.edges.every(item => !item.to.includes('src/b.ts') && !item.from.includes('src/b.ts')),
          '关系图不应包含指向 b.ts 的边');
        const saveDecl = declarationNode(data, 'src/a.ts', 1, 1, 'function_declaration', 'save', 1, 17);
        edge(data, saveDecl.id, query, 'contains', 'range');
        const runDecl = declarationNode(data, 'src/use-a.ts', 3, 6, 'function_declaration', 'runA', 3, 17);
        edge(data, runDecl.id, firstRef, 'contains', 'range');
        edge(data, runDecl.id, secondRef, 'contains', 'range');
      }),
    ],
  },
  {
    id: 'graph-04',
    task: 'Rust 跨文件查询 math::add 的定义和引用',
    settings: { codeGraph: true },
    tools: 'code_graph',
    files: rust({
      'src/math.rs': 'pub fn add(a: i32, b: i32) -> i32 {\n    a + b\n}\n',
      'src/lib.rs': 'mod math;\n\npub fn total() -> i32 {\n    math::add(1, 2)\n}\n',
    }),
    steps: [
      step({ path: 'src/lib.rs', line: 4, column: 11 }, ({ data }) => {
        assertGraph(data);
        closed(data);
        assert.equal(data.limited, false);
        const query = symbol('src/lib.rs', 4, 11);
        const definition = symbol('src/math.rs', 1, 8);
        assert.equal(data.query.symbol, 'add');
        assert.equal(data.query.id, query);
        symbolNode(data, 'src/lib.rs', 4, 11, 'add');
        symbolNode(data, 'src/math.rs', 1, 8, 'add');
        edge(data, query, definition, 'definition', 'semantic');
        const addDecl = declarationNode(data, 'src/math.rs', 1, 3, 'function_item', 'add', 1, 8);
        edge(data, addDecl.id, definition, 'contains', 'range');
        const totalDecl = declarationNode(data, 'src/lib.rs', 3, 5, 'function_item', 'total', 3, 8);
        edge(data, totalDecl.id, query, 'contains', 'range');
      }),
      step({ path: 'src/math.rs', line: 1, column: 8 }, ({ data }) => {
        assertGraph(data);
        closed(data);
        assert.equal(data.limited, false);
        const query = symbol('src/math.rs', 1, 8);
        const reference = symbol('src/lib.rs', 4, 11);
        assert.equal(data.query.symbol, 'add');
        assert.equal(data.query.id, query);
        symbolNode(data, 'src/math.rs', 1, 8, 'add');
        symbolNode(data, 'src/lib.rs', 4, 11, 'add');
        edge(data, query, reference, 'references', 'semantic');
        const addDecl = declarationNode(data, 'src/math.rs', 1, 3, 'function_item', 'add', 1, 8);
        edge(data, addDecl.id, query, 'contains', 'range');
        const totalDecl = declarationNode(data, 'src/lib.rs', 3, 5, 'function_item', 'total', 3, 8);
        edge(data, totalDecl.id, reference, 'contains', 'range');
      }),
    ],
  },
  {
    id: 'graph-05',
    task: '在 TSX 中从 App 的 Counter 用法跳转到组件定义和归属',
    settings: { codeGraph: true },
    tools: 'code_graph',
    files: ts({
      'src/Counter.tsx': 'type Props = { label: string };\n\nexport function Counter({ label }: Props) {\n  return <span>{label}</span>;\n}\n',
      'src/App.tsx': 'import { Counter } from "./Counter";\n\nexport function App() {\n  return <Counter label="你好" />;\n}\n',
    }),
    steps: [
      step({ path: 'src/App.tsx', line: 4, column: 11 }, ({ data }) => {
        assertGraph(data);
        closed(data);
        assert.equal(data.limited, false);
        const query = symbol('src/App.tsx', 4, 11);
        const definition = symbol('src/Counter.tsx', 3, 17);
        assert.equal(data.query.symbol, 'Counter');
        assert.equal(data.query.id, query);
        symbolNode(data, 'src/App.tsx', 4, 11, 'Counter');
        symbolNode(data, 'src/Counter.tsx', 3, 17, 'Counter');
        edge(data, query, definition, 'definition', 'semantic');
        const appDecl = declarationNode(data, 'src/App.tsx', 3, 5, 'function_declaration', 'App', 3, 17);
        edge(data, appDecl.id, query, 'contains', 'range');
        const counterDecl = declarationNode(data, 'src/Counter.tsx', 3, 5, 'function_declaration', 'Counter', 3, 17);
        edge(data, counterDecl.id, definition, 'contains', 'range');
      }),
    ],
  },
  {
    id: 'graph-06',
    task: '验证 limit 截断、同一行多声明归属、受限语言和越界位置的明确错误',
    settings: { codeGraph: true },
    tools: 'code_graph',
    files: ts({
      'src/math.ts': mathTs,
      'src/app.ts': appTs,
      'src/pair.ts': 'export const one = 1, two = 2;\n',
      'src/use.ts': 'import { one } from "./pair";\n\nexport const value = one;\n',
      'src/note.py': 'def helper():\n    return 1\n',
    }),
    steps: [
      step({ path: 'src/math.ts', line: 1, column: 17, limit: 1 }, ({ data }) => {
        assertGraph(data);
        closed(data);
        assert.equal(data.limited, true);
        const query = symbol('src/math.ts', 1, 17);
        const keptRef = symbol('src/app.ts', 3, 27);
        assert.equal(data.query.id, query);
        symbolNode(data, 'src/math.ts', 1, 17, 'add');
        symbolNode(data, 'src/app.ts', 3, 27, 'add');
        edge(data, query, keptRef, 'references', 'semantic');
        assert.ok(!data.nodes.some(node => node.line === 4 && node.path === 'src/app.ts'),
          'limit=1 时不应包含第二个引用位置');
        assert.ok(!data.edges.some(item => item.to === symbol('src/app.ts', 4, 28)),
          'limit=1 时不应包含第二个引用边');
      }),
      step({ path: 'src/use.ts', line: 3, column: 22 }, ({ data }) => {
        assertGraph(data);
        closed(data);
        assert.equal(data.limited, false);
        const query = symbol('src/use.ts', 3, 22);
        const definition = symbol('src/pair.ts', 1, 14);
        assert.equal(data.query.symbol, 'one');
        assert.equal(data.query.id, query);
        symbolNode(data, 'src/use.ts', 3, 22, 'one');
        symbolNode(data, 'src/pair.ts', 1, 14, 'one');
        edge(data, query, definition, 'definition', 'semantic');
        const oneDecl = declarationNode(data, 'src/pair.ts', 1, 1, 'variable_declarator', 'one', 1, 14);
        edge(data, oneDecl.id, definition, 'contains', 'range');
        const valueDecl = declarationNode(data, 'src/use.ts', 3, 3, 'variable_declarator', 'value', 3, 14);
        edge(data, valueDecl.id, query, 'contains', 'range');
        assert.ok(!data.nodes.some(node => node.type === 'declaration' && node.name === 'two'),
          '同一行的另一个声明 two 不应被误归属');
      }),
      step({ path: 'src/note.py', line: 1, column: 5 }, ({ data, text }) => {
        assert.equal(data, undefined);
        assert.match(text, /仅支持 Rust、TypeScript 和 TSX/);
      }, true),
      step({ path: 'src/math.ts', line: 1, column: 7 }, ({ data, text }) => {
        assert.equal(data, undefined);
        assert.match(text, /line 和 column 必须从 1 开始并落在/);
      }, true),
      step({ path: '../outside.ts', line: 1, column: 1 }, ({ data, text }) => {
        assert.equal(data, undefined);
        assert.match(text, /不允许越界/);
      }, true),
    ],
  },
];
