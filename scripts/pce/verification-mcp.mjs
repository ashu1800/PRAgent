// R5 离线评测的本地 MCP 夹具：仅监听回环地址，协议为 Streamable HTTP JSON-RPC 的最小实现。
// playwright 工具组真实启动本机 Playwright Chromium 访问回环测试页并读写 DOM/截图；
// context7 工具组返回固定的离线文档内容，不访问外网、不安装依赖。
import { once } from 'node:events';
import { mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { chromium } from '@playwright/test';

const PAGE_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>PRAgent 本机验证页</title>
  <style>
    body { font-family: sans-serif; margin: 24px; }
    #status { color: #2563eb; }
  </style>
</head>
<body>
  <h1>PRAgent 浏览器夹具</h1>
  <p id="status">等待交互</p>
  <p>点击次数: <span id="count">0</span></p>
  <button id="inc" type="button">增加</button>
  <p><input id="name" placeholder="输入名称" /></p>
  <p>输入内容: <span id="typed">未输入</span></p>
  <script>
    let count = 0;
    const countEl = document.getElementById('count');
    const statusEl = document.getElementById('status');
    document.getElementById('inc').addEventListener('click', () => {
      count += 1;
      countEl.textContent = String(count);
      statusEl.textContent = '已点击 ' + count + ' 次';
    });
    const nameEl = document.getElementById('name');
    const typedEl = document.getElementById('typed');
    nameEl.addEventListener('input', () => {
      typedEl.textContent = nameEl.value || '未输入';
    });
  </script>
</body>
</html>
`;

const playwrightTools = [
  {
    name: 'browser_navigate',
    description: '打开一个仅限本机回环测试页的地址并返回页面文本快照。',
    inputSchema: {
      type: 'object',
      properties: { url: { type: 'string', description: '回环测试页地址' } },
      required: ['url'],
    },
  },
  {
    name: 'browser_snapshot',
    description: '读取当前页面的标题、地址、可见文本与输入框值。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'browser_click',
    description: '点击当前页面中的元素并返回更新后的文本快照。',
    inputSchema: {
      type: 'object',
      properties: { selector: { type: 'string', description: 'CSS 选择器' } },
      required: ['selector'],
    },
  },
  {
    name: 'browser_type',
    description: '在当前页面的输入框中填写文本并返回更新后的文本快照。',
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'CSS 选择器' },
        text: { type: 'string', description: '要输入的文本' },
      },
      required: ['selector', 'text'],
    },
  },
  {
    name: 'browser_take_screenshot',
    description: '对当前页面截图并保存为本地 PNG 文件。',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string', description: '截图文件名' } },
    },
  },
  {
    name: 'browser_evaluate',
    description: '夹具中的额外 deferred 工具，用于验证别名搜索不会激活白名单之外的名称。',
    inputSchema: { type: 'object', properties: {} },
  },
];

const context7Tools = [
  {
    name: 'resolve-library-id',
    description: '离线解析文档库名称，返回候选库 ID。',
    inputSchema: {
      type: 'object',
      properties: {
        libraryName: { type: 'string' },
        query: { type: 'string' },
      },
      required: ['libraryName'],
    },
  },
  {
    name: 'query-docs',
    description: '按库 ID 与问题查询离线文档。',
    inputSchema: {
      type: 'object',
      properties: {
        libraryId: { type: 'string' },
        query: { type: 'string' },
      },
      required: ['libraryId', 'query'],
    },
  },
  {
    name: 'get-library-docs',
    description: '按库 ID 与主题读取离线文档。',
    inputSchema: {
      type: 'object',
      properties: {
        context7CompatibleLibraryID: { type: 'string' },
        topic: { type: 'string' },
      },
      required: ['context7CompatibleLibraryID'],
    },
  },
];

async function readJson(req) {
  let body = '';
  req.setEncoding('utf8');
  for await (const part of req) body += part;
  return body.trim() ? JSON.parse(body) : {};
}

function requireString(args, key, where) {
  const value = args?.[key];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${where} 缺少非空字符串参数 ${key}`);
  }
  return value;
}

export async function startMcpFixture({ screenshotDir }) {
  const calls = [];
  const navigations = [];
  const shots = new Map();
  let browser = null;
  let context = null;
  let page = null;

  const pageServer = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(PAGE_HTML);
  });
  pageServer.listen(0, '127.0.0.1');
  await once(pageServer, 'listening');
  const pageUrl = `http://127.0.0.1:${pageServer.address().port}/`;

  async function ensurePage() {
    if (!page) {
      browser = await chromium.launch({ headless: true });
      context = await browser.newContext({ viewport: { width: 800, height: 600 } });
      page = await context.newPage();
    }
    return page;
  }

  async function snapshotText() {
    const data = await page.evaluate(() => ({
      title: document.title,
      url: location.href,
      text: document.body ? document.body.innerText : '',
      inputs: Array.from(document.querySelectorAll('input')).map(el => ({ id: el.id, value: el.value })),
    }));
    return [
      `标题: ${data.title}`,
      `地址: ${data.url}`,
      '文本:',
      data.text.trim(),
      `输入框: ${JSON.stringify(data.inputs)}`,
    ].join('\n');
  }

  async function callPlaywright(name, args) {
    if (name === 'browser_navigate') {
      const raw = requireString(args, 'url', name);
      const target = new URL(raw);
      if (target.origin !== new URL(pageUrl).origin) {
        throw new Error('夹具只允许访问本机回环测试页');
      }
      const current = await ensurePage();
      await current.goto(target.href, { waitUntil: 'load' });
      navigations.push(target.href);
      return `已打开: ${target.href}\n${await snapshotText()}`;
    }
    if (name === 'browser_snapshot') {
      if (!page) throw new Error('页面尚未打开');
      return snapshotText();
    }
    if (name === 'browser_click') {
      if (!page) throw new Error('页面尚未打开');
      const selector = requireString(args, 'selector', name);
      await page.click(selector);
      return `点击完成: ${selector}\n${await snapshotText()}`;
    }
    if (name === 'browser_type') {
      if (!page) throw new Error('页面尚未打开');
      const selector = requireString(args, 'selector', name);
      const text = typeof args?.text === 'string' ? args.text : '';
      await page.fill(selector, text);
      return `输入完成: ${selector} = ${text}\n${await snapshotText()}`;
    }
    if (name === 'browser_take_screenshot') {
      if (!page) throw new Error('页面尚未打开');
      const shotName = typeof args?.name === 'string' && args.name.trim() ? args.name.trim() : 'screenshot.png';
      if (!/^[A-Za-z0-9._-]+$/.test(shotName) || shotName.includes('..')) {
        throw new Error('截图文件名不合法');
      }
      mkdirSync(screenshotDir, { recursive: true });
      const path = join(screenshotDir, shotName);
      await page.screenshot({ path, fullPage: true });
      const bytes = readFileSync(path);
      const png = bytes.length >= 24
        && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      const width = png ? bytes.readUInt32BE(16) : 0;
      const height = png ? bytes.readUInt32BE(20) : 0;
      shots.set(shotName, { name: shotName, path, width, height, bytes: bytes.length, png });
      return `截图已保存: ${shotName}\n尺寸: ${width}x${height}\n字节: ${bytes.length}`;
    }
    throw new Error(`夹具未实现工具 ${name}`);
  }

  function callContext7(name, args) {
    if (name === 'resolve-library-id') {
      const libraryName = requireString(args, 'libraryName', name);
      const query = typeof args?.query === 'string' && args.query.trim() ? args.query.trim() : '未指定';
      return [
        '离线解析结果',
        `libraryName: ${libraryName}`,
        `query: ${query}`,
        '候选库:',
        '- id: /offline/pragent-docs',
        '  name: PRAgent 离线文档',
        '  description: verificationLoop 与 codingMcpHints 离线协议模拟',
        '- id: /offline/other-docs',
        '  name: 其他离线文档',
      ].join('\n');
    }
    if (name === 'query-docs') {
      const libraryId = requireString(args, 'libraryId', name);
      const query = requireString(args, 'query', name);
      return [
        `离线文档库: ${libraryId}`,
        `查询: ${query}`,
        '内容: verificationLoop 的修复提示每用户轮最多两次；record_verification 的 passed 需要最近一次直接测试退出码 0 且之后未改文件，来源 source=command 并带 commandCallId。',
      ].join('\n');
    }
    if (name === 'get-library-docs') {
      const libraryId = requireString(args, 'context7CompatibleLibraryID', name);
      const topic = typeof args?.topic === 'string' && args.topic.trim() ? args.topic.trim() : '概览';
      return [
        `离线文档库: ${libraryId}`,
        `主题: ${topic}`,
        '内容: record_verification 保持旧参数；passed 必须 reproduce 完全等于最近真实直接测试，成功记录保留原 status 并附加 source=command、exitCode=0、commandCallId。',
      ].join('\n');
    }
    throw new Error(`夹具未实现工具 ${name}`);
  }

  async function handleRpc(serverId, request) {
    if (!request || request.method === undefined) return null;
    if (request.id === undefined || request.id === null) return null;
    const id = request.id;
    const method = request.method;
    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: request.params?.protocolVersion ?? '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: `local-${serverId}-fixture`, version: '0.1.0' },
        },
      };
    }
    if (method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: { tools: serverId === 'playwright' ? playwrightTools : context7Tools },
      };
    }
    if (method === 'tools/call') {
      const name = request.params?.name;
      const args = request.params?.arguments ?? {};
      calls.push({ server: serverId, name, args });
      try {
        if (typeof name !== 'string') throw new Error('缺少工具名称');
        const text = serverId === 'playwright'
          ? await callPlaywright(name, args)
          : callContext7(name, args);
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } };
      } catch (error) {
        return {
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: `夹具执行失败：${error.message}` }], isError: true },
        };
      }
    }
    if (method === 'resources/list') {
      return { jsonrpc: '2.0', id, result: { resources: [] } };
    }
    return { jsonrpc: '2.0', id, result: {} };
  }

  const mcpServer = createServer(async (req, res) => {
    try {
      if (req.method !== 'POST') {
        res.writeHead(405, { 'Content-Type': 'application/json' }).end('{}');
        return;
      }
      const path = new URL(req.url, 'http://127.0.0.1').pathname;
      const serverId = path.startsWith('/playwright/') ? 'playwright'
        : path.startsWith('/context7/') ? 'context7' : null;
      if (!serverId) {
        res.writeHead(404, { 'Content-Type': 'application/json' }).end('{}');
        return;
      }
      const request = await readJson(req);
      const response = await handleRpc(serverId, request);
      if (!response) {
        res.writeHead(202, { 'Content-Length': '0' }).end();
        return;
      }
      const body = JSON.stringify(response);
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Mcp-Session-Id': `local-${serverId}-session`,
        'Content-Length': Buffer.byteLength(body),
      });
      res.end(body);
    } catch (error) {
      const body = JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32603, message: error.message },
      });
      res.writeHead(500, { 'Content-Type': 'application/json' }).end(body);
    }
  });
  mcpServer.listen(0, '127.0.0.1');
  await once(mcpServer, 'listening');
  const origin = `http://127.0.0.1:${mcpServer.address().port}`;

  return {
    pageUrl,
    origin,
    playwrightUrl: `${origin}/playwright/mcp`,
    context7Url: `${origin}/context7/mcp`,
    calls,
    navigations,
    shots,
    async snapshot() {
      if (!page) return null;
      return snapshotText();
    },
    async close() {
      mcpServer.close();
      mcpServer.closeAllConnections();
      pageServer.close();
      pageServer.closeAllConnections();
      if (browser) {
        await browser.close().catch(() => {});
        browser = null;
        context = null;
        page = null;
      }
    },
  };
}
