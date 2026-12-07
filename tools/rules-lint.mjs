#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

export function auditRules({ globalFile, rulesDir, extraFiles = [] }) {
  const root = path.resolve(globalFile);
  const directory = path.resolve(rulesDir);
  if (!fs.statSync(root).isFile()) throw new Error(`Not a file: ${root}`);
  const names = fs.readdirSync(directory, { withFileTypes: true });
  const targets = [...new Set([root, ...names.filter(d => d.isFile() && d.name.endsWith('.md')).map(d => path.join(directory, d.name)), ...extraFiles.map(f => path.resolve(f))])].sort();
  const queued = new Set(targets.map(p => path.resolve(p)));
  const files = [], references = [];
  for (const source of targets) {
    const bytes = fs.readFileSync(source);
    files.push({ path: source, bytes: bytes.length });
    bytes.toString('utf8').split(/\r?\n/).forEach((text, index) => {
      const candidates = new Set();
      const unquoted = /(?:^|[`\s（(])((?:[A-Za-z]:[\\/]|(?:rules|rules-ondemand|PI_CODING_AGENT_DIR)\/)[^\s`）)，。；、"']+)/g;
      for (const match of text.matchAll(/`([^`\r\n]+)`/g)) candidates.add(match[1]);
      for (const match of text.matchAll(/\[[^\]\r\n]*\]\(([^)\r\n]+)\)/g)) candidates.add(match[1]);
      for (const match of text.matchAll(unquoted)) candidates.add(match[1]);
      const seen = new Set();
      for (const raw of candidates) {
        const value = raw.replaceAll('\\', '/').replace(/[.,:;]+$/, '').split('#')[0];
        if (/[*<>{}]|\.\.\./.test(value) || !/\.(md|mjs|json|ps1|js|vbs|txt)$/.test(value)) continue;
        let target;
        if (value.startsWith('rules-ondemand/')) target = path.resolve(directory, value.slice('rules-ondemand/'.length));
        else if (value.startsWith('rules/')) target = path.resolve(directory, '..', value);
        else if (value.startsWith('PI_CODING_AGENT_DIR/')) target = path.resolve(process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi/agent'), value.slice('PI_CODING_AGENT_DIR/'.length));
        else if (/^\.\.?\//.test(value)) target = path.resolve(path.dirname(source), value);
        else if (path.isAbsolute(value) || /^[A-Za-z]:\//.test(value)) target = path.normalize(value);
        else continue;
        if (seen.has(target)) continue;
        seen.add(target);
        const foreignPlatform = (process.platform === 'win32' && value.startsWith('/')) || (process.platform !== 'win32' && /^[A-Za-z]:\//.test(value));
        const rootAvailable = !foreignPlatform && fs.existsSync(path.parse(target).root);
        if (!rootAvailable) {
          references.push({ source, line: index + 1, target, exists: null, reason: foreignPlatform ? 'foreign-platform-path' : 'path-root-not-mounted' });
          continue;
        }
        let exists = false;
        try { exists = fs.statSync(target).isFile(); } catch (error) {
          if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
        }
        references.push({ source, line: index + 1, target, exists });
        const relative = path.relative(directory, target);
        if (exists && target.endsWith('.md') && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative) && !queued.has(target)) {
          queued.add(target);
          targets.push(target);
        }
      }
    });
  }
  return { files, references, missing: references.filter(r => r.exists === false), unchecked: references.filter(r => r.exists === null) };
}

export function defaultInputs() {
  const home = process.env.LOP_HOME || (process.platform === 'win32' ? 'C:/Users/lop' : os.homedir());
  const tools = path.dirname(fileURLToPath(import.meta.url));
  const portable = path.dirname(tools);
  const alternatives = [path.resolve(portable, '../vscodium/shared/rules-ondemand'), path.resolve(portable, '../../Documents/vscodium/shared/rules-ondemand')];
  const rulesDir = process.env.LOP_RULES_DIR || alternatives.find(p => fs.existsSync(p));
  if (!rulesDir) throw new Error('Cannot locate rules-ondemand; pass --rules-dir or LOP_RULES_DIR');
  const agentDir = process.env.PI_CODING_AGENT_DIR || path.join(home, '.pi/agent');
  const extraFiles = [path.join(agentDir, 'APPEND_SYSTEM.md'), path.join(home, '.claude/agents/sub-low.md')].filter(p => fs.existsSync(p));
  const skills = path.join(home, '.claude/skills');
  if (fs.existsSync(skills)) for (const name of fs.readdirSync(skills)) {
    const file = path.join(skills, name, 'SKILL.md');
    if (fs.existsSync(file)) extraFiles.push(file);
  }
  return { globalFile: path.join(home, '.claude/CLAUDE.md'), rulesDir, extraFiles };
}

export function main(argv = process.argv.slice(2)) {
  try {
    let globalFile, rulesDir, json = false;
    for (let i = 0; i < argv.length; i++) {
      const arg = argv[i];
      if (arg === '--json') json = true;
      else if (arg === '--global' || arg === '--rules-dir') {
        const value = argv[++i];
        if (!value || value.startsWith('--')) throw new Error(`Missing value: ${arg}`);
        if (arg === '--global') globalFile = value; else rulesDir = value;
      } else throw new Error(`Unknown option: ${arg}`);
    }
    const defaults = globalFile && rulesDir ? {} : defaultInputs();
    const result = auditRules({ ...defaults, globalFile: globalFile || defaults.globalFile, rulesDir: rulesDir || defaults.rulesDir });
    console.log(json ? JSON.stringify(result, null, 2) : `扫描 ${result.files.length} 个规则/资料文件；悬空引用 ${result.missing.length} 处；本机无法核实 ${result.unchecked.length} 处\n${result.missing.map(r => `缺失 ${r.source}:${r.line} -> ${r.target}`).concat(result.unchecked.map(r => `未核实 ${r.source}:${r.line} -> ${r.target} (${r.reason})`)).join('\n')}`);
    return result.missing.length ? 1 : result.unchecked.length ? 2 : 0;
  } catch (error) { console.error(error.message); return 1; }
}
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) process.exitCode = main();
