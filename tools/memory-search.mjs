import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const memoryDir = 'C:/Users/lop/.claude/projects/C--Users-lop-Documents/memory';
const reserved = new Set(['memory.md', 'archive-reference-index.md']);
const maxTitles = 3, maxFilesOut = 6, radius = 500;
// The title in each topic is the only lookup key. List it from the same files on demand.
const key = s => s.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
const usable = s => typeof s === 'string' && !!s.trim() && !/[\x00-\x1f<>]/u.test(s) && !privateLine.test(s);
const scalar = s => { try { const value = JSON.parse(s); return typeof value === 'string' ? value : s; } catch { return s; } };
const validTitle = s => usable(s) && Array.from(s.trim()).length <= 10 && !/[\[\]]/u.test(s) && key(s) !== '--titles';
const usages = '用法：memory-search.mjs --titles | memory-search.mjs "<短标题1>" ["<短标题2>" "<短标题3>"]';
const heading = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/u;
const summary = /^(?:摘要|内容摘要|要点|结论(?:与建议)?|核心结论|最终结论|现行结论|总结|summary|conclusions?|tl;dr)(?:[\s:：/／（(]|$)/iu;
const privateLine = /-----BEGIN .*PRIVATE KEY-----|\b(?:sk-(?:proj-)?[\w-]{16,}|AIza[\w-]{20,}|AKIA[A-Z0-9]{16}|LTAI[\w]{12,}|gh[pousr]_[\w]{16,}|github_pat_[\w]{16,}|eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+)\b|\bbearer[ \t]+[\w.+/=-]{12,}|(?:[a-z]+:\/\/)[^\s/@:]+:[^\s/@]+@|(?:password|passwd|api[_ -]?key|client[_ -]?secret|access[_ -]?token|cookie|口令|密码|密钥|验证码)["']?\s*[:=：]\s*["']?[\w+/=-]{4,}/iu;
const masked = s => privateLine.test(s) ? '[敏感行已省略]' : s;
const croppable = (s, center) => {
  const left = Array.from(s.slice(0, center)), right = Array.from(s.slice(center));
  return (left.length > radius ? '…' : '') + left.slice(-radius).join('') + right.slice(0, radius + 1).join('') + (right.length > radius + 1 ? '…' : '');
};
function regions(raw) {
  const lines = raw.replace(/^\uFEFF/u, '').split(/\r?\n/u);
  const end = lines[0] === '---' ? lines.findIndex((l, i) => i > 0 && l === '---') : -1;
  const out = []; let title = '', name = '';
  for (let i = 1; i < end; i++) {
    const d = /^description:\s*(.*)$/u.exec(lines[i]);
    if (d) {
      let j = i + 1;
      while (j < end && /^\s+\S/u.test(lines[j])) j++;
      out.push({ start: i + 1, part: lines.slice(i, j).map(masked), field: 'description' });
    }
    const meta = /^(title|name):\s*(.+)$/u.exec(lines[i]);
    if (meta) {
      const v = scalar(meta[2]).trim();
      if (usable(v)) {
        if (meta[1] === 'title') title = v;
        else name = v;
      }
    }
  }
  let fence = '', cur;
  for (let i = end + 1; i < lines.length; i++) {
    const l = lines[i], f = /^\s{0,3}(`{3,}|~{3,})/u.exec(l);
    if (f && (!fence || f[1][0] === fence[0] && f[1].length >= fence.length)) { fence = fence ? '' : f[1]; continue; }
    if (fence) continue;
    const h = heading.exec(l);
    if (h) {
      if (cur && h[1].length <= cur.level) cur = undefined;
      if (summary.test(h[2])) {
        cur = { start: i + 1, field: 'summary', level: h[1].length, part: [] };
        out.push(cur);
      }
    }
    if (cur) cur.part.push(masked(l));
  }
  return { out, title, name };
}
export function collectTopics(dir) {
  const topics = []; let skipped = 0;
  for (const dirent of fs.readdirSync(dir, { withFileTypes: true })) {
    const base = dirent.name;
    if (!/^[\p{L}\p{N}][\p{L}\p{N}._-]*\.md$/iu.test(base) || reserved.has(base.toLowerCase())) continue;
    const file = path.join(dir,base);
    if (!dirent.isFile()) { skipped++; continue; }
    try {
      const st = fs.lstatSync(file);
      if (!st.isFile() || st.size > 512_000) { skipped++; continue; }
      const {out,title} = regions(fs.readFileSync(file,'utf8'));
      if (!validTitle(title)) { skipped++; continue; }
      topics.push({file, title, out});
    } catch { skipped++; }
  }
  topics.sort((a,b)=>a.file<b.file?-1:a.file>b.file?1:0);
  return {topics, skipped};
}
export function listShortTitles(dir = memoryDir) {
  const {topics,skipped} = collectTopics(dir);
  return { titles: topics.map(t => t.title), topics: topics.length, skipped, choose: '只选确实相关的标题，最多 3 个，不凑数；一次对比摘要。已知 file 直接复用。' };
}
export function searchMemory(dir, input) {
  if (!input.length || input.length > maxTitles || input.some(q => !usable(q))) throw Error(usages);
  const queries = [...new Set(input.map(key))], {topics,skipped} = collectTopics(dir);
  const results = [];
  for (const t of topics) {
    const picked = t.title;
    if (!queries.includes(key(picked))) continue;
    let best;
    for (const r of t.out) {
      const value = r.part.join('\n');
      if (!value.trim()) continue;
      const pos = value.toLowerCase().indexOf(picked.toLowerCase());
      const score = Number(pos>=0)*2 + Number(r.field==='description');
      if (!best || score>best.score) best = {score, field:r.field, line:r.start+value.slice(0,Math.max(0,pos)).split('\n').length-1, preview:croppable(value,Math.max(0,pos))};
    }
    const {score,...excerpt} = best??{field:'title',preview:t.title};
    results.push({file:t.file, title:t.title, ...excerpt, matched:[picked]});
  }
  results.sort((a, b) => queries.indexOf(key(a.title)) - queries.indexOf(key(b.title)));
  const limit = input.length === 1 ? maxFilesOut : maxTitles;
  return {directory:dir, searched:topics.length, skipped, total:results.length, truncated:results.length>limit, hits:results.slice(0,limit), ...(results.length ? {reuse:'先对比摘要；只按 file 打开最符合本轮对象和环境的一篇。摘要够用或都不符就不打开。同一对象续办直接复用 file，不重搜。'} : {})};
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  try { console.log(JSON.stringify(args.length===1&&args[0]==='--titles' ? listShortTitles() : searchMemory(memoryDir,args))); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
