import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { auditRules, defaultInputs, main } from './rules-lint.mjs';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rules-中文 空格-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const rulesDir = path.join(dir, 'rules-ondemand'); fs.mkdirSync(rulesDir);
  const globalFile = path.join(dir, 'AGENTS.md'); fs.writeFileSync(globalFile, '中文');
  return { dir, rulesDir, globalFile };
}
function invoke(args) {
  const oldLog = console.log, oldError = console.error; const out = [], errors = [];
  console.log = v => out.push(v); console.error = v => errors.push(v);
  try { return { code: main(args), out, errors }; } finally { console.log = oldLog; console.error = oldError; }
}
test('current directory only; byte counts; missing historical directory is irrelevant', t => {
  const f = fixture(t); fs.writeFileSync(path.join(f.rulesDir, 'a.md'), '规则');
  fs.mkdirSync(path.join(f.rulesDir, '_历史版本')); fs.writeFileSync(path.join(f.rulesDir, '_历史版本', 'old.md'), '`rules-ondemand/missing.md`');
  fs.writeFileSync(path.join(f.rulesDir, 'ignored.txt'), 'ignored');
  const r = auditRules(f); assert.equal(r.files.length, 2); assert.equal(r.files.find(x => x.path === f.globalFile).bytes, 6); assert.equal(r.missing.length, 0);
});
test('all missing references identify exact source line and target', t => {
  const f = fixture(t); fs.writeFileSync(f.globalFile, '# 根\r\n`rules-ondemand/a.md`\r\n`rules-ondemand/缺 文件.md`');
  fs.writeFileSync(path.join(f.rulesDir, 'a.md'), '`./b.md`\n`../AGENTS.md`');
  const r = auditRules(f); assert.equal(r.references.length, 4); assert.deepEqual(r.missing.map(x => [path.basename(x.source), x.line, path.basename(x.target)]), [['AGENTS.md', 3, '缺 文件.md'], ['a.md', 1, 'b.md']]);
});
test('ignore external links and templates, but not concrete unicode filenames', t => {
  const f = fixture(t); fs.writeFileSync(f.globalFile, '`https://example.com/a.md` `rules-ondemand/<name>.md` `rules-ondemand/*.md` `rules-ondemand/{x}.md` `rules-ondemand/新 文件.md`');
  fs.writeFileSync(path.join(f.rulesDir, '新 文件.md'), 'x'); assert.equal(auditRules(f).references.length, 1);
});
test('empty directory still checks root; absence never returns success', t => {
  const f = fixture(t); fs.writeFileSync(f.globalFile, '`rules-ondemand/a.md`'); assert.equal(auditRules(f).missing.length, 1);
  assert.throws(() => auditRules({ ...f, globalFile: f.globalFile + 'no' })); assert.throws(() => auditRules({ ...f, rulesDir: f.rulesDir + 'no' }));
});
test('a directory named as a referenced file is not a valid file', t => {
  const f = fixture(t); fs.writeFileSync(f.globalFile, '`rules-ondemand/a.md`'); fs.mkdirSync(path.join(f.rulesDir, 'a.md')); assert.equal(auditRules(f).missing.length, 1);
});
test('audit is read only and deduplicates extra input files', t => {
  const f = fixture(t); const before = fs.readFileSync(f.globalFile); const result = auditRules({ ...f, extraFiles: [f.globalFile] }); assert.equal(result.files.length, 1); assert.deepEqual(fs.readFileSync(f.globalFile), before);
});
test('CLI flags, JSON and exit status', t => {
  const f = fixture(t); const args = ['--global', f.globalFile, '--rules-dir', f.rulesDir, '--json'];
  let r = invoke(args); assert.equal(r.code, 0); assert.equal(JSON.parse(r.out[0]).files.length, 1);
  fs.writeFileSync(f.globalFile, '`rules-ondemand/missing.md`'); r = invoke(args); assert.equal(r.code, 1); assert.equal(JSON.parse(r.out[0]).missing.length, 1);
  for (const bad of [['--unknown'], ['--global'], ['--rules-dir', '--json']]) assert.equal(invoke(bad).code, 1);
});

test('preserve absolute tool paths, unquoted rules references and agent-prefix paths', t => {
  const f = fixture(t); const tool = path.join(f.dir, '工具 文件.mjs'); fs.writeFileSync(tool, 'export {};');
  const agent = path.join(f.dir, 'agent'); fs.mkdirSync(agent); fs.writeFileSync(path.join(agent, 'entry.json'), '{}');
  const previous = process.env.PI_CODING_AGENT_DIR; process.env.PI_CODING_AGENT_DIR = agent;
  t.after(() => { if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous; });
  fs.writeFileSync(f.globalFile, '`' + tool + '`\nplain rules-ondemand/absent.md\n`PI_CODING_AGENT_DIR/entry.json`\n`./missing.ps1`\n`rules/legacy.md`');
  const r = auditRules(f); assert.ok(r.references.some(x => x.target === tool && x.exists)); assert.ok(r.references.some(x => x.target === path.join(agent, 'entry.json') && x.exists));
  assert.equal(r.missing.length, 3); assert.deepEqual(r.missing.map(x => x.line), [2, 4, 5]);
});

test('foreign operating-system paths are unverified, not falsely missing or successful', t => {
  const f = fixture(t); const other = process.platform === 'win32' ? '/home/remote/app.json' : 'C:/Users/remote/app.json';
  fs.writeFileSync(f.globalFile, '`' + other + '`'); const r = auditRules(f);
  assert.equal(r.missing.length, 0); assert.equal(r.unchecked.length, 1); assert.equal(r.unchecked[0].exists, null);
  assert.equal(invoke(['--global', f.globalFile, '--rules-dir', f.rulesDir]).code, 2);
  fs.writeFileSync(f.globalFile, '`' + other + '`\n`rules-ondemand/missing.md`');
  assert.equal(invoke(['--global', f.globalFile, '--rules-dir', f.rulesDir]).code, 1, 'known missing takes precedence over unverified');
});

test('follow reachable reference markdown, fragments and cycles without scanning unrelated archives', t => {
  const f = fixture(t); const reference = path.join(f.rulesDir, 'reference'); fs.mkdirSync(reference);
  const a = path.join(f.rulesDir, 'a.md'), detail = path.join(reference, 'services.md');
  fs.writeFileSync(a, '[资料](./reference/services.md#browser)\n[外链](https://example.com/no.md)');
  fs.writeFileSync(detail, '[回入口](../a.md)\n`./missing.json`');
  fs.writeFileSync(path.join(reference, 'unused.md'), '`./also-missing.json`');
  const r = auditRules(f);
  assert.deepEqual(r.files.map(x => path.basename(x.path)).sort(), ['AGENTS.md','a.md','services.md'].sort());
  assert.equal(r.missing.length, 1); assert.equal(r.missing[0].source, detail); assert.equal(r.missing[0].line, 2);
  assert.equal(r.references.filter(x => x.target === detail).length, 1);
});

test('default inputs use the active agent append rules, not an unrelated old agent directory', t => {
  const f = fixture(t); const agent = path.join(f.dir, 'active-agent'); fs.mkdirSync(agent); fs.writeFileSync(path.join(agent, 'APPEND_SYSTEM.md'), 'active');
  const previous = Object.fromEntries(['LOP_HOME','LOP_RULES_DIR','PI_CODING_AGENT_DIR'].map(k=>[k,process.env[k]]));
  Object.assign(process.env, {LOP_HOME:f.dir, LOP_RULES_DIR:f.rulesDir, PI_CODING_AGENT_DIR:agent});
  t.after(() => { for(const [k,v] of Object.entries(previous)) { if(v===undefined)delete process.env[k]; else process.env[k]=v; } });
  assert.deepEqual(defaultInputs().extraFiles, [path.join(agent, 'APPEND_SYSTEM.md')]);
});
