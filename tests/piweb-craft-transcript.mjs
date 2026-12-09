import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { projectCraftTurn, toolState } from '../assets/piweb-overlay/craft-transcript/model.mjs';
import { PROGRESS_PROMPT } from '../assets/piweb-overlay/cetus-craft/progress-updates.mjs';
const call = { type: 'toolCall', toolCallId: 't1', toolName: 'bash', input: { command: 'echo ok' } };
const entries = [{ kind: 'assistant', key: 'a', entryId: 'a', message: { timestamp: 1, content: [
  { type: 'thinking', thinking: 'private reasoning' }, { type: 'text', text: '正在核对 API 返回结果。' }, call, { type: 'text', text: '完成回复' }
] } }];
test('visible progress comes from assistant text and retains complete language', () => {
  const before = JSON.stringify(entries);
  const model = projectCraftTurn(entries, new Map(), true);
  assert.deepEqual(model.visibleActivities.map(a => a.name), ['正在核对 API 返回结果。']);
  assert.equal(model.responses[0].name, '完成回复');
  assert.ok(!JSON.stringify(model).includes('private reasoning'));
  assert.equal(JSON.stringify(entries), before);
});
test('tool outputs, arguments and saved previews do not become progress', () => {
  const block = { ...call, chatView: { callExcerpt: '旧预览内容' }, input: { description: '命令中的中文内容', _intent: '旧说明' } };
  const result = { role: 'toolResult', content: [{ type: 'text', text: '文件中的中文原文内容。' }], chatView: { chineseExcerpts: ['历史结果的中文摘录。'] } };
  for (const live of [true, false]) {
    const model = projectCraftTurn([{ kind: 'assistant', key: 'b', message: { content: [block] } }], new Map([['t1', result]]), live);
    assert.deepEqual(model.visibleActivities, []);
    assert.deepEqual(model.visiblePhases[0].items, []);
    assert.equal(model.activities[0].result, result);
  }
});
test('real tool states remain distinct while tool rows stay outside progress', () => {
  assert.equal(toolState({ isError: true }, false), 'error');
  assert.equal(toolState({ details: { exitCode: 2 } }, false), 'error');
  assert.equal(toolState({ details: { exitCode: 0 } }, false), 'completed');
  assert.equal(toolState(undefined, true), 'running');
  assert.equal(toolState(undefined, false), 'unknown');
  assert.equal(toolState(undefined, false, { status: 'stopped' }), 'stopped');
  const input = [{ kind: 'assistant', key: 'b', message: { content: [call, { ...call, toolCallId: 't2' }, { ...call, toolCallId: 't3' }] } }];
  const model = projectCraftTurn(input, new Map([['t1', { content: [], isError: true }], ['t2', { content: [] }]]), true);
  assert.deepEqual(model.activities.map(a => a.status), ['error', 'completed', 'running']);
  assert.equal(model.failedCount, 1);
  assert.deepEqual(model.visibleActivities, []);
});
const phaseInput = (markers, names = []) => [{ kind: 'assistant', key: 'phase', message: { content: markers.map((marker, i) => ({
  type: 'toolCall', toolCallId: 'p' + i, toolName: names[i] ?? 'read', input: marker ? { _phase: marker } : { path: 'file-' + i }
})) } }];
const results = (...states) => new Map(states.flatMap((state, i) => state === null ? [] : [['p' + i, { content: [], isError: state === 'error' }]]));
test('phase markers and commentary retain their grouping', () => {
  const input = phaseInput(['查看目前设置', null, '查看目前设置', '修改显示方式', null]);
  input[0].message.content.unshift({ type: 'text', text: '正在核对当前设置。' });
  const before = JSON.stringify(input);
  const model = projectCraftTurn(input, results('ok', 'ok', 'ok', 'ok', 'ok'), true);
  assert.deepEqual(model.phases.map(p => [p.name, p.toolCount, p.status]), [['查看目前设置', 3, 'completed'], ['修改显示方式', 2, 'running']]);
  assert.deepEqual(model.visibleActivities.map(a => a.name), ['正在核对当前设置。']);
  assert.equal(JSON.stringify(input), before);
});
test('legacy execution records remain intact without generating progress', () => {
  const model = projectCraftTurn([{ kind: 'assistant', key: 'old', message: { content: Array.from({ length: 80 }, (_, i) => ({ ...call, toolCallId: 'old' + i })) } }], new Map(), false);
  assert.equal(model.phases[0].items.length, 80);
  assert.equal(model.phases[0].status, 'unknown');
  assert.equal(model.visibleActivities.length, 0);
});
test('retry errors, blockers, missing results and user questions preserve status', () => {
  const input = phaseInput(['检查效果', null]);
  assert.equal(projectCraftTurn(input, results('error', 'ok'), true).phases[0].status, 'running');
  assert.equal(projectCraftTurn(input, results('error', 'ok'), false, { status: 'done' }).phases[0].status, 'finished');
  assert.equal(projectCraftTurn(input, results('error', 'ok'), false, { status: 'error' }).phases[0].status, 'blocked');
  assert.equal(projectCraftTurn(input, results('ok', 'ok'), false, { status: 'stopped' }).phases[0].status, 'stopped');
  const question = phaseInput(['检查设置', '请你选择'], ['read', 'AskUserQuestion']);
  assert.equal(projectCraftTurn(question, results('ok', null), true).phases[1].status, 'waiting');
  assert.equal(projectCraftTurn(question, results('ok', null), false, { status: 'done' }).phases[1].status, 'unknown');
  assert.equal(projectCraftTurn(phaseInput(['检查设置', '修改设置']), results(null, 'ok'), true).phases[0].status, 'running');
});
test('successful tools do not declare an unfinished final phase complete', () => {
  for (const [live, end, expected] of [[false, { status: 'unknown' }, 'unknown'], [true, undefined, 'running'], [false, { status: 'stopped' }, 'stopped']]) {
    const model = projectCraftTurn(phaseInput(['核对配置', '读取结果']), results('ok', 'ok'), live, end);
    assert.deepEqual(model.visiblePhases.map(p => p.status), ['completed', expected]);
    assert.ok(model.activities.every(item => item.status === 'completed'));
  }
});
test('progress details use assistant Markdown and preserve accessibility and images', () => {
  const source = fs.readFileSync(new URL('../assets/piweb-overlay/craft-transcript/PortableProcessTimeline.tsx', import.meta.url), 'utf8');
  for (const pattern of [/data-progress-update/, /showModal\(\)/, /onCancel=\{onClose\}/, /previous\?\.focus/, /<Images /, /const expanded=choice\?\?true/]) assert.match(source, pattern);
  assert.doesNotMatch(source, /activity\.excerpt|data-call-result-excerpt|data-call-excerpt/);
});
test('Freehand progress instructions attach only to normal Pi sessions', () => {
  assert.match(PROGRESS_PROMPT, /Share useful findings, decisions and next steps, not your internal deliberation/);
  assert.match(PROGRESS_PROMPT, /Do not invent progress or repeat an update when nothing has changed/);
  const integration = fs.readFileSync(new URL('../tools/patch-piweb-cetus-craft.mjs', import.meta.url), 'utf8');
  assert.match(integration, /appendSystemPromptOverride: \(base\) => \[\.\.\.base, PROGRESS_PROMPT\]/);
  const source = fs.readFileSync(new URL('../tools/patch-piweb-craft-transcript.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /toolChineseExcerpts|callExcerpt|chineseExcerpts/);
});
