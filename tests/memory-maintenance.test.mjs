import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { commitTurn, memoryStatus } from '../tools/memory-maintenance.mjs';

async function isolated(run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-cli-'));
  const dir = path.join(root, 'memory'), agentDir = path.join(root, 'agent');
  fs.mkdirSync(dir); fs.mkdirSync(agentDir);
  const base = { id: 'ordinary-session', firstMessage: '核对项目', lastMessage: '核对项目', agentDir };
  const decision = body => '<!-- pi-memory-v1 ' + JSON.stringify({ slug: 'fixture-project', type: 'project', title: '测试项目', hook: '隔离工程的配置', body }) + ' -->';
  const submit = (final, output = 4000, changes = {}) => commitTurn({ ...base, final, output, ...changes }, { dir });
  try { await run({ root, dir, agentDir, decision, submit }); }
  finally { fs.rmSync(root, { recursive: true, force: true }); }
}

test('ordinary token boundary and short explicit request use the same writer', () => isolated(async ({ dir, decision, submit }) => {
  assert.equal((await submit(decision('数据库为 archive.sqlite。'), 3999)).result, 'below-threshold');
  assert.equal(memoryStatus(dir).pending, 0);
  const saved = await submit(decision('数据库为 archive.sqlite。'));
  assert.equal(saved.write, 'topic'); assert.equal(saved.complete, true);
  assert.equal(memoryStatus(dir).pending, 1);
  const again = await submit(decision('数据库为 archive.sqlite。'));
  assert.equal(again.result, 'unchanged'); assert.equal(again.write, 'maintenance');
  assert.equal(memoryStatus(dir).pending, 1);
  const quoted = '<!-- pi-memory-v1 ' + JSON.stringify({ slug: 'fixture-project', type: 'project', body: '保留 14 天。', quote: '请记住' }) + ' -->';
  const early = await submit(quoted, 100, { lastMessage: '请记住这个项目' });
  assert.equal(early.write, 'topic'); assert.equal(early.complete, true);
  assert.equal(memoryStatus(dir).pending, 2);
}));

test('reviewed only updates maintenance; missing decisions stay incomplete', () => isolated(async ({ dir, agentDir, submit }) => {
  const reviewed = await submit('<!-- pi-memory-v1 {"reviewed":true} -->');
  assert.equal(reviewed.write, 'maintenance'); assert.equal(reviewed.complete, true);
  assert.equal(memoryStatus(dir).pending, 0);
  const missing = await submit('普通终答，没有提交记忆决定。');
  assert.equal(missing.result, 'missing-decision'); assert.equal(missing.complete, false);
  assert.match(fs.readFileSync(path.join(agentDir, 'data/.lop-memory-maintenance.md'), 'utf8'), /missing-decision/);
}));

test('ten pending entries organize only before the next real topic write', () => isolated(async ({ dir, decision, submit }) => {
  for (let i = 0; i < 10; i++) assert.equal((await submit(decision(`已核实配置第 ${i + 1} 条。`))).write, 'topic');
  assert.equal(memoryStatus(dir).pending, 10);
  await submit('<!-- pi-memory-v1 {"reviewed":true} -->');
  assert.equal(memoryStatus(dir).pending, 10);
  const next = await submit(decision('已核实配置第 11 条。'));
  assert.equal(next.organized, 10); assert.equal(next.pending, 1);
  assert.equal(memoryStatus(dir).pending, 1);
  const topic = fs.readFileSync(path.join(dir, 'fixture-project.md'), 'utf8');
  for (let i = 1; i <= 11; i++) assert.ok(topic.includes(`第 ${i} 条`));
}));

test('test and scheduled turns never write, and invalid quotes do not bypass the boundary', () => isolated(async ({ dir, decision, submit }) => {
  assert.equal((await submit(decision('隔离配置。'), 5000, { firstMessage: '【测试任务】核对项目' })).result, 'excluded');
  assert.equal((await submit(decision('隔离配置。'), 5000, { lastMessage: '<scheduled-task>巡检' })).result, 'excluded');
  const quote = '<!-- pi-memory-v1 ' + JSON.stringify({ slug: 'fixture-project', type: 'project', body: '隔离配置。', quote: '请记住' }) + ' -->';
  assert.equal((await submit(quote, 100)).result, 'below-threshold');
  assert.deepEqual(fs.readdirSync(dir), []);
}));
