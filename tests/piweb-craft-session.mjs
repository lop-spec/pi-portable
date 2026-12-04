import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { STATUSES, statusOf, isFlagged, groupedSessions, sessionRuntimeStatus } from '../assets/piweb-overlay/session-runtime/model.mjs';
import { readStatusStore, updateStatusStore } from '../assets/piweb-overlay/craft-session/store.mjs';

test('Craft status order and default are independent of processing and archive', () => {
  assert.deepEqual(STATUSES.map(x => x.id), ['backlog', 'todo', 'needs-review', 'done', 'cancelled']);
  assert.equal(statusOf({}, 'old'), 'todo');
  const records = { a: { status: 'done', flagged: true }, b: { status: 'needs-review', flagged: false } };
  const sessions = [{ id: 'a', modified: '2026-10-28T16:00:00Z', created: '2026-10-28T16:00:00Z' }, { id: 'b', modified: '2026-10-27T16:00:00Z', created: '2026-10-27T16:00:00Z' }];
  assert.deepEqual(groupedSessions(sessions, records, 'flagged').flatMap(x => x.items.map(y => y.id)), ['a']);
  assert.deepEqual(groupedSessions(sessions, records, 'needs-review').flatMap(x => x.items.map(y => y.id)), ['b']);
  assert.equal(isFlagged(records, 'a'), true); assert.equal(isFlagged(records, 'b'), false);
});
test('runtime circle follows the agent rather than manual workflow status', () => {
  assert.equal(sessionRuntimeStatus('idle', false, false), 'idle');
  assert.equal(sessionRuntimeStatus('awaiting', false, false), 'awaiting');
  assert.equal(sessionRuntimeStatus('asking', false, false), 'awaiting');
  assert.equal(sessionRuntimeStatus('asking', true, false), 'running');
  assert.equal(sessionRuntimeStatus('awaiting', true, false), 'running');
  assert.equal(sessionRuntimeStatus('completed', false, false), 'completed');
  assert.equal(sessionRuntimeStatus('completed', true, false), 'running');
  assert.equal(sessionRuntimeStatus('asking', true, true), 'asking');
  assert.equal(sessionRuntimeStatus('stopped', false, false), 'stopped');
  assert.equal(sessionRuntimeStatus('failed', false, false), 'failed');
  const view = fs.readFileSync(new URL('../assets/piweb-overlay/session-runtime/CraftSessions.tsx', import.meta.url), 'utf8');
  const css = fs.readFileSync(new URL('../assets/piweb-overlay/session-runtime/craft-session.css', import.meta.url), 'utf8');
  assert.match(view, /runtimeState=\{runtimeForSession\(session, props\.running, props\.asking\)\}/);
  assert.match(view, /data-runtime-state=\{runtimeState\}/);
  assert.match(view, /RuntimeGlyph state=\{runtimeState\}/);
  assert.match(view, /pw-craft-preview-line/);
  assert.doesNotMatch(view, /props\.running\.has\(session\.id\) \? '运行中'/);
  assert.match(css, /pw-craft-runtime\.is-completed\{color:var\(--success\)/);
});

test('status survives reload, independent flag changes and project path moves', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-craft-status-'));
  const id = 'session-123';
  updateStatusStore(dir, id, { status: 'needs-review' });
  const statusUpdatedAt = readStatusStore(dir).sessions[id].statusUpdatedAt;
  assert.ok(Number.isFinite(Date.parse(statusUpdatedAt)));
  updateStatusStore(dir, id, { flagged: true });
  assert.deepEqual(readStatusStore(dir).sessions[id], { status: 'needs-review', flagged: true, statusAssigned: true, statusUpdatedAt });
  updateStatusStore(dir, id, { status: 'done' }, '2026-11-14T12:00:00Z');
  assert.deepEqual(readStatusStore(dir).sessions[id], { status: 'done', flagged: true, statusAssigned: true, statusUpdatedAt: '2026-11-14T12:00:00Z' });
  updateStatusStore(dir, id, { flagged: false });
  updateStatusStore(dir, id, { status: 'todo' }, '2026-11-14T13:00:00Z');
  assert.deepEqual(readStatusStore(dir).sessions[id], { status: 'todo', flagged: false, statusAssigned: true, statusUpdatedAt: '2026-11-14T13:00:00Z' });
});
test('bad status, prototype ids and corrupt files fail closed without overwrite', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-craft-status-'));
  for (const id of ['constructor', '__proto__', '../other']) assert.throws(() => updateStatusStore(dir, id, { status: 'done' }));
  assert.throws(() => updateStatusStore(dir, 'good', { status: 'archive' }));
  assert.throws(() => updateStatusStore(dir, 'good', { flagged: 'yes' }));
  const file = path.join(dir, 'web-session-status.json'); fs.writeFileSync(file, '{broken');
  assert.throws(() => updateStatusStore(dir, 'good', { status: 'done' }));
  assert.equal(fs.readFileSync(file, 'utf8'), '{broken');
});
test('status filters float on dwell, close on selection and never force a wide sidebar', () => {
  const tree = fs.readFileSync(new URL('../assets/piweb-overlay/ProjectTree.tsx', import.meta.url), 'utf8');
  const view = fs.readFileSync(new URL('../assets/piweb-overlay/craft-session/CraftSessions.tsx', import.meta.url), 'utf8');
  const css = fs.readFileSync(new URL('../assets/piweb-overlay/craft-session/craft-session.css', import.meta.url), 'utf8');
  assert.match(tree, /onPointerEnter=.*setTimeout\(.*200\)/);
  assert.match(tree, /onPointerLeave=\{scheduleClose\}/);
  assert.match(tree, /ariaLabel="会话状态分类" width=\{156\}/);
  assert.match(tree, /toggle && mode === 'status' && statusMenu\?\.focus === 'checked'/);
  assert.match(tree, /onSelect=\{value => \{[^}]*closeStatusMenu\(\)/);
  assert.match(tree, /props\.onSearchClose\(\);\s*setFilter\(value\)/);
  assert.match(tree, /aria-haspopup="menu"/);
  assert.match(view, /role="menuitemradio"/);
  assert.match(view, /pw-craft-current-filter/);
  assert.doesNotMatch(css, /sidebar-container[^\n]*480px|pw-craft-filters\{flex:0 0 142px/);
});
test('navigation keeps project view and uses existing guarded archive API', () => {
  const tree = fs.readFileSync(new URL('../assets/piweb-overlay/ProjectTree.tsx', import.meta.url), 'utf8');
  const view = fs.readFileSync(new URL('../assets/piweb-overlay/craft-session/CraftSessions.tsx', import.meta.url), 'utf8');
  assert.match(tree, /useState<'status' \| 'project'>\('status'\)/);
  assert.match(tree, /groups\.map\(\(\{ project, families \}\)/);
  assert.match(tree, /\/api\/sessions\/\$\{encodeURIComponent\(id\)\}\/\$\{archived \? 'restore' : 'archive'\}/);
  assert.match(view, /筛选状态/); assert.match(view, /已标记/); assert.match(view, /已归档/);
  assert.doesNotMatch(view, /kill|abort|sendAgentCommand/);
});
