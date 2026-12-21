import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

// 运行完成、工具结果及磁盘内容分别判定；不能把 CLI 退出码当成任务成功。
export function score(test, workspace, stdout, { reread = false, corrected = false, snapshot = false } = {}) {
  const events = stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
  assert.ok(events.every(e => e.protocolVersion === 1), 'CLI 协议版本不匹配');
  assert.equal(events[0].type, 'session');
  assert.equal(events.at(-1).type, 'runFinished');
  assert.equal(events.at(-1).status, 'completed');
  const starts = events.filter(e => e.type === 'toolExecStart');
  const ends = events.filter(e => e.type === 'toolExecEnd');
  assert.deepEqual(starts.map(e => e.toolCallId), ends.map(e => e.toolCallId));
  const calls = [test.grep ? 'grep' : 'read', 'edit'];
  if (reread) calls.push('read');
  if (corrected) calls.push('edit');
  assert.deepEqual(starts.map(e => e.toolName), calls);
  assert.deepEqual(ends.map(e => e.toolName), calls);
  assert.equal(new Set(ends.map(e => e.toolCallId)).size, calls.length);
  for (const e of ends) {
    const message = e.result.content.map(c => c.text).join('\n');
    const reject = e.toolName === 'edit' && test.reject;
    assert.equal(e.isError, Boolean(reject), `${e.toolName} 状态不符：${message.slice(0, 240)}`);
    if (reject) assert.match(message, reject);
  }
  const path = test.path ?? 'main.ts';
  if (snapshot) {
    const readText = ends[0].result.content.map(c => c.text).join('\n');
    const lines = readText.split(/\r?\n/);
    const marker = lines.findIndex(l => /^\[revision=r[0-9a-f]{12}\]$/.test(l));
    assert.ok(marker >= 0, '读取结果缺少独立的 revision 行');
    assert.ok(lines.slice(marker + 1).some(l => l.trim().length > 0), 'revision 行后缺少读取数据');
    const revision = lines[marker].match(/^\[revision=(r[0-9a-f]{12})\]$/)[1];
    const ready = events.find(e => e.type === 'toolCallReady' && e.toolName === 'edit' && e.toolCallId === ends[1].toolCallId);
    assert.ok(ready, '缺少 edit 工具调用参数');
    assert.equal(ready.arguments.path, path, 'edit path 不符');
    assert.equal(ready.arguments.revision, revision, 'edit revision 与读取结果不一致');
    assert.deepEqual(ready.arguments.edits, test.edits, 'edit 范围参数不符');
  }
  assert.deepEqual(readdirSync(workspace).sort(), [path, 'untouched.ts'].sort(), '出现文件增删');
  for (const [name, expected] of [[path, test.after], ['untouched.ts', test.before]]) {
    const actual = readFileSync(join(workspace, name));
    if (!actual.equals(Buffer.from(expected))) {
      const lines = actual.toString('utf8').split('\n');
      const wanted = expected.split('\n');
      let i = 0;
      while (i < lines.length && lines[i] === wanted[i]) i++;
      assert.fail(`${name} 第 ${i + 1} 行字节不符：预期 ${JSON.stringify(wanted[i]?.slice(0, 120))}，实际 ${JSON.stringify(lines[i]?.slice(0, 120))}`);
    }
  }
  const messages = events.filter(e => e.type === 'messageEnd' && e.usage);
  const usage = {};
  for (const key of ['input', 'output', 'cacheRead', 'cacheWrite']) {
    usage[key] = messages.reduce((sum, e) => sum + e.usage[key], 0);
  }
  return {
    toolCalls: ends.length, reads: ends.filter(e => e.toolName === 'read').length,
    firstPass: !corrected,
    toolMs: ends.reduce((sum, e) => sum + e.durationMs, 0), expectedRejections: ends.filter(e => e.isError).length,
    retries: events.filter(e => e.type === 'retrying').length,
    usage: messages.length ? usage : null,
  };
}
