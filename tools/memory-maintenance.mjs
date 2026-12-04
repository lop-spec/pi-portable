import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export const ORGANIZE_AT = 10;
export const memoryDir = 'C:/Users/lop/.claude/projects/C--Users-lop-Documents/memory';
export const MIN_OUTPUT_TOKENS = 4000;
const TYPES = ["project", "reference"];
import { setTimeout as pause } from 'node:timers/promises';
const start = '<!-- pi-memory-supplements:v1 -->';
const marker = /^<!-- pi-memory-entry:(sorted|[a-f0-9-]{36}) -->\r?$/gmu;
const heading = '## 主题补充';
// A writing guide, never a validation threshold.
export const suggestedBodyChars = output => Math.min(2000, Math.round(Math.max(0, output) * 0.03));

function split(text) {
  const from = text.lastIndexOf(start);
  if (from < 0) return { base: text, entries: [] };
  const tail = text.slice(from + start.length);
  if (text.indexOf(start) !== from || (from > 0 && text[from - 1] !== '\n')) throw Error('invalid memory supplements delimiter');
  const rows = [...tail.matchAll(marker)];
  if (!rows.length || tail.slice(0, rows[0].index).trim() !== heading) throw Error('invalid memory supplements heading');
  const entries = rows.map((r, i) => ({ tag: r[1], body: tail.slice(r.index + r[0].length, rows[i + 1]?.index).trim() }));
  if (entries.some(e => e.body.includes('<!-- pi-memory-entry:'))) throw Error('invalid memory supplement entry');
  return { base: text.slice(0, from), entries };
}
function render(base, entries) {
  if (!entries.length) return base;
  const nl = base.includes('\r\n') ? '\r\n' : '\n';
  // Preserve the original prose and keep a Markdown block boundary.
  const lead = /\r?\n\r?\n$/u.test(base) ? base : base + (base.endsWith('\n') ? nl : nl + nl);
  return lead + start + nl + heading + nl + nl + entries.map(({ tag, body }) =>
    `<!-- pi-memory-entry:${tag} -->` + (body ? nl + nl + body : '')).join(nl + nl) + nl;
}
export function trackWrite(text, addedBody = '') {
  const { base, entries } = split(text);
  return render(base, [...entries, {tag: randomUUID(), body: addedBody.trim()}]);
}
function files(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isFile() && /^[\p{L}\p{N}][\p{L}\p{N}._-]*\.md$/iu.test(e.name) && !/^(memory|archive-reference-index)\.md$/iu.test(e.name)).map(e => {
    const file = path.join(dir, e.name);
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink()) throw Error('topic changed during enumeration');
    const text = fs.readFileSync(file, 'utf8');
    const parsed = split(text);
    const pending = parsed.entries.filter(x => x.tag !== 'sorted').length;
    return { name:e.name, file, text, parsed, pending };
  });
}
function status(rows) {
  const pending = rows.reduce((a, x) => a + x.pending, 0);
  return { pending, threshold: ORGANIZE_AT, needsOrganize: pending >= ORGANIZE_AT, topics: rows.filter(x => x.pending).map(({name, pending}) => ({name, pending})) };
}
export const memoryStatus = (dir=memoryDir) => status(files(dir));
// All writers share the topic lock. No separate mutable count: each committed write carries one entry in that same file.
export function organizeBeforeWrite(dir, replaceFile) {
  const rows = files(dir);
  const before = status(rows);
  if (!before.needsOrganize) return { pending: before.pending, organized: 0 };
  const changes = rows.filter(x => x.pending).map(x => {
    const unique = new Map();
    for (const {body} of x.parsed.entries) {
      const key=body.replace(/\r\n/g,'\n').trim();
      if (key && !unique.has(key)) unique.set(key, {tag:'sorted', body});
    }
    return [x, render(x.parsed.base, [...unique.values()])];
  });
  const applied = [];
  try {
    for (const [x,next] of changes) if (replaceFile(x.file, x.text, next)) applied.push([x,next]);
    if (memoryStatus(dir).pending !== 0) throw Error('memory organization did not complete');
  } catch (error) {
    for (const [x,next] of applied.reverse()) replaceFile(x.file, next, x.text);
    throw error;
  }
  return { pending: 0, organized: before.pending };
}
class BadField extends Error {
  constructor(reason) { super(reason); this.reason = reason; }
}
// Gate obvious secrets and hidden prompt markup. Never include output/body in the log.
const PRIVATE = /-----BEGIN .*PRIVATE KEY-----|\b(?:sk-(?:proj-)?[\w-]{16,}|AIza[\w-]{20,}|AKIA[A-Z0-9]{16}|LTAI[\w]{12,}|gh[pousr]_[\w]{16,}|github_pat_[\w_]{16,}|eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+)\b|\bbearer[ \t]+[\w.+/=-]{12,}|(?:[a-z]+:\/\/)[^\s/@:]+:[^\s/@]+@|(?:password|passwd|api[_ -]?key|client[_ -]?secret|access[_ -]?token|cookie|口令|密码|密钥|验证码)["']?\s*[:=：]\s*["']?[\w+/=-]{4,}/iu;
const UNSAFE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]|<!--[\s\S]*|-->|<\/?(?:system|system-reminder|developer|script|iframe|tool|assistant|instructions)\b|^---\s*$/imu;
const normalized = (s) => s.replace(/\r\n/g, "\n").trim();

function parseDecision(raw) {
  if (raw.length > 4_800) return "invalid-trailer-too-long";
  let d;
  try { d = JSON.parse(raw); } catch { return "invalid-json"; }
  if (!d || typeof d !== "object" || Array.isArray(d)) return "invalid-trailer-object";
  if (d.reviewed === true && Object.keys(d).length === 1) return "reviewed";
  if (Object.keys(d).some(k => !["slug", "type", "body", "title", "hook", "quote", "replace"].includes(k))) return "invalid-trailer-field-set";
  // Stable codes only: never emit submitted keys, parser messages or values.
  function field(key, max, optional = false, singleLine = false) {
    const value = d[key];
    if (value === undefined && optional) return;
    if (value === undefined) throw new BadField(key === "hook" ? "missing-summary" : `invalid-${key}-missing`);
    if (typeof value !== "string") throw new BadField(`invalid-${key}-type`);
    const s = normalized(value);
    if (!s) throw new BadField(`invalid-${key}-empty`);
    if (s.length > max || (key === "hook" && Array.from(s).length > 125)) throw new BadField(`invalid-${key}-too-long`);
    if (PRIVATE.test(s)) throw new BadField(`invalid-${key}-sensitive`);
    if (UNSAFE.test(s)) throw new BadField(`invalid-${key}-markup`);
    if (singleLine && /[\r\n]/.test(s)) throw new BadField(`invalid-${key}-not-single-line`);
    if (singleLine && /[\[\]<>]/.test(s)) throw new BadField(`invalid-${key}-format`);
    return s;
  }
  try {
    const slug = field("slug", 95);
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || /^(?:memory|archive-reference-index|con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu.test(slug)) return "invalid-slug-format";
    const type = field("type", Infinity);
    if (!TYPES.includes(type)) return "invalid-type-unsupported";
    const hook = field("hook", 250, true, true), body = field("body", 2_000);
    const title = field("title", 20, true, true), replace = field("replace", 1_500, true);
    if (title && Array.from(title).length > 10) return "invalid-title-too-long";
    if (title?.normalize("NFKC").toLowerCase() === "--titles") return "invalid-title-format";
    // An invalid optional quote cannot authorize an early write.
    const quote = typeof d.quote === "string" && d.quote.length <= 120 ? normalized(d.quote) : undefined;
    return { slug, type, body, title, hook, replace, quote };
  } catch (error) {
    if (error instanceof BadField) return error.reason;
    throw error;
  }
}

export function extract(value) {
  const trailer = /(?:^|\r?\n)[ \t]*<!--[ \t]+pi-memory-v1(?=[\s{]|$)/u;
  const m = trailer.exec(value);
  if (!m) return { text: value };
  const before = value.slice(0, m.index).trimEnd();
  const pos = m.index + m[0].length, end = value.indexOf("-->", pos);
  if (end < 0) return { text: before, decision: "invalid-trailer-unclosed" };
  const tail = value.slice(end + 3), extra = trailer.exec(tail);
  if (extra) return { text: before + tail.slice(0, extra.index), decision: "invalid-trailer-multiple" };
  const final = !tail.trim() || /^\s*<状态>[\s\S]*?<\/状态>\s*$/u.test(tail);
  return { text: before + tail, decision: final ? parseDecision(value.slice(pos, end)) : "invalid-trailer-position" };
}

function readFile(file) {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (st === undefined) return;
  if (!st.isFile() || st.isSymbolicLink() || st.size > 512_000) throw new Error("invalid memory file");
  return fs.readFileSync(file, "utf8");
}

function replaceFile(file, previous, next) {
  if (previous === next) return false;
  const tmp = path.join(path.dirname(file), `.lop-memory-${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(tmp, next, { mode: 0o600, flag: "wx" });
    if (readFile(file) !== previous) throw new Error("concurrent memory edit");
    if (previous === undefined) fs.linkSync(tmp, file); // Exclusive creation; never overwrite another writer's new file.
    else fs.renameSync(tmp, file);
    return true;
  } finally { fs.rmSync(tmp, { force: true }); }
}

function save(dir, d) {
  if (!fs.lstatSync(dir).isDirectory()) throw new Error("invalid memory directory");
  const dest = path.join(dir, d.slug + '.md'), old = readFile(dest);
  if (!old && d.replace) return "stale";
  const titleKey = (s) => s.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
  if (d.title) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || entry.name.toLowerCase() === path.basename(dest).toLowerCase() || !/^[\p{L}\p{N}][\p{L}\p{N}._-]*\.md$/iu.test(entry.name) || /^(?:memory|archive-reference-index)\.md$/iu.test(entry.name)) continue;
      let candidate;
      try { candidate = readFile(path.join(dir, entry.name)); } catch { continue; }
      const head = candidate?.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u)?.[1];
      const raw = head?.match(/^title:\s*(.+)$/mu)?.[1];
      if (!raw) continue;
      let title = raw.trim();
      try { const value = JSON.parse(title); if (typeof value === "string") title = value; } catch {}
      if (titleKey(title) === titleKey(d.title)) return old === undefined ? "existing-topic" : "duplicate-title";
    }
  }
  let next, added = "";
  if (old === undefined) {
    if (!d.title) return "invalid-title-missing";
    if (!d.hook) return "missing-summary";
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !/\.md$/iu.test(entry.name) || /^(?:memory|archive-reference-index)\.md$/iu.test(entry.name)) continue;
      let text;
      try { text = readFile(path.join(dir, entry.name)); } catch { continue; }
      const head = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/u.exec(text || "")?.[1];
      if (!head) continue;
      for (const row of head.split(/\r?\n/u)) {
        const pair = /^(name|title|description):\s*(.+)$/u.exec(row);
        if (!pair) continue;
        let value = pair[2].trim();
        try { const decoded = JSON.parse(value); if (typeof decoded === "string") value = decoded; } catch {}
        if (value.toLowerCase() === (pair[1] === "name" ? d.slug : pair[1] === "title" ? d.title : d.hook).toLowerCase()) return "existing-topic";
      }
    }
    next = `---\nname: ${d.slug}\ntitle: ${JSON.stringify(d.title)}\ndescription: ${JSON.stringify(d.hook)}\nmetadata:\n  type: ${d.type}\n---\n\n${d.body}\n`;
  } else {
    const header = /^\uFEFF?---\r?\n([\s\S]+?)\r?\n---\r?\n/u.exec(old);
    if (!header || !header[1].split(/\r?\n/).some(l => l.trim() === `type: ${d.type}`)) return "type-mismatch";
    const rawTitle = header[1].match(/^title:[ \t]*(.+)$/mu)?.[1];
    if (!d.title) {
      let title = rawTitle?.trim();
      try { const value = JSON.parse(title ?? "null"); if (typeof value === "string") title = value.trim(); } catch {}
      if (!title) return "invalid-title-missing";
      if (Array.from(title).length > 10) return "invalid-title-too-long";
    }
    const nl = old.includes("\r\n") ? "\r\n" : "\n";
    const previous = old.slice(header[0].length), body = d.body.replace(/\n/g, nl);
    let text = previous;
    if (d.replace) {
      const anchor = d.replace.replace(/\n/g, nl);
      const i = text.indexOf(anchor);
      if (i < 0 || text.indexOf(anchor, i + 1) >= 0) {
        if (!text.includes(body)) return "stale";
      } else if (anchor !== body && !body.includes(anchor)) text = text.slice(0, i) + body + text.slice(i + anchor.length);
      else if (anchor !== body && !text.includes(body)) text = text.slice(0, i) + body + text.slice(i + anchor.length);
    } else if (!text.includes(body)) added = body;
    // Replace keeps its position; additions are grouped by the shared organizer.
    let front = header[0];
    const set = (key, value) => {
      const re = new RegExp("^" + key + ":[^\r\n]*(?:\r?\n[ \t]+[^\r\n]*)*", "mu");
      const line = key + ": " + JSON.stringify(value);
      front = re.test(front) ? front.replace(re, () => line) : front.replace(/^\uFEFF?---\r?\n/u, x => x + line + nl);
    };
    if (d.hook) set("description", d.hook);
    if (d.title) set("title", d.title);
    next = front + text;
  }
  if (next === old && !added) return "unchanged";
  return replaceFile(dest, old, trackWrite(next, added)) ? "body" : "unchanged";
}

async function saveOnce(dir, maintenanceFile, decision, required, output) {
  const lock = path.join(dir, ".lop-memory-write.lock");
  for (let i = 0; i < 40; i++) {
    let fd;
    try { fd = fs.openSync(lock, "wx", 0o600); }
    catch (e) {
      if (e.code !== "EEXIST") throw e;
      await pause(50);
      continue;
    }
    try {
      let result = typeof decision !== "object" ? decision ?? "missing-decision" : "organize-failed";
      let pending = -1, organized = 0;
      if (typeof decision === "object") {
        try {
          ({pending, organized} = organizeBeforeWrite(dir, replaceFile));
          result = "save-failed";
          result = save(dir, decision);
          if (result === "body") pending++;
        } catch { /* Keep the specific failed stage and do not write the draft. */ }
      }
      if (result === "body") return { result, write: "topic", pending, organized };
      if (!required || !maintenanceFile) return { result, write: "none", pending, organized };
      fs.mkdirSync(path.dirname(maintenanceFile), { recursive: true });
      const text = `# 记忆维护记录（不参与检索）\n\n- 时间：${new Date().toISOString()}\n- 输出 token：${output}\n- 主题处理结果：${result}\n\n<!-- ${randomUUID()} -->\n`;
      replaceFile(maintenanceFile, readFile(maintenanceFile), text);
      return { result, write: "maintenance", pending, organized };
    } finally { fs.closeSync(fd); fs.unlinkSync(lock); }
  }
  return { result: "busy", write: "none", pending: -1, organized: 0 };
}


// Host identity and counters come from the settled runtime, not its model text.
export function eligible({ id, firstMessage, lastMessage, agentDir }) {
  if (![id,firstMessage,lastMessage,agentDir].every(x => typeof x === 'string') || !id || !lastMessage.trim() ||
      lastMessage.trimStart().startsWith('<scheduled-task') ||
      [firstMessage,lastMessage].some(s => s.trimStart().startsWith('【测试任务】'))) return false;
  try {
    const data = JSON.parse(fs.readFileSync(path.join(agentDir,'recent-test-sessions.json'),'utf8'));
    if (data.version !== 1 || !Array.isArray(data.ids) || data.ids.some(x => typeof x !== 'string')) throw new Error('invalid test registry');
    return !data.ids.includes(id);
  } catch (e) { if (e.code === 'ENOENT') return true; throw e; }
}
export function repairReason(decision, output) {
  if (output < MIN_OUTPUT_TOKENS) return;
  const reason = decision ?? 'missing-decision';
  if (['missing-decision','invalid-slug-format','invalid-json'].includes(reason)) return reason;
}
const noWrite = result => ({result, write:'none', organized:0, pending:-1, complete:false});
export async function commitTurn(input, { dir = memoryDir, maintenanceFile } = {}) {
  const { final, output, lastMessage } = input;
  if (!Number.isSafeInteger(output) || output < 0 || typeof final !== 'string') throw new Error('invalid turn');
  if (!eligible(input)) return noWrite('excluded');
  let decision = extract(final).decision;
  if (input.invalidMultiple === true) decision = 'invalid-trailer-multiple';
  const required = output >= MIN_OUTPUT_TOKENS;
  const draft = typeof decision === 'object' ? decision : undefined;
  const quote = draft?.quote;
  if (!required && !(quote && quote.length >= 2 && normalized(lastMessage).includes(quote))) return noWrite('below-threshold');
  const target = maintenanceFile ?? path.join(input.agentDir, 'data', '.lop-memory-maintenance.md');
  const row = await saveOnce(dir, target, decision, required, output);
  const complete = row.result === 'body' || (!required && row.result === 'unchanged') ||
    (row.write === 'maintenance' && ['reviewed','unchanged'].includes(row.result));
  return { ...row, complete, output, ...(draft && {suggestedBodyChars:suggestedBodyChars(output),bodyChars:Array.from(draft.body).length}) };
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const [command, ...args] = process.argv.slice(2);
  try {
    if (args.length) throw new Error('unexpected arguments');
    if (command === 'status') console.log(JSON.stringify(memoryStatus()));
    else if (command === 'settle') console.log(JSON.stringify(await commitTurn(JSON.parse(fs.readFileSync(0, 'utf8')))));
    else if (command === 'help' || !command) console.log('memory-maintenance.mjs status | settle （从 stdin 读 UTF-8 JSON，供宿主收尾自动调用）');
    else throw new Error('unknown command');
  } catch { console.log(JSON.stringify(noWrite('writer-unavailable'))); process.exitCode = 1; }
}
