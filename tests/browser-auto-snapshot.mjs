import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { patchBackgroundAutomaticSnapshots } from '../src/browser-agent/background-mcp-patch.mjs';

const candidates = [
  'C:/Users/pi-web/开发工具/pi-chatgpt-web/.local/playwright-core/lib/coreBundle.js',
  'D:/Documents/pi-chatgpt-web/.local/playwright-core/lib/coreBundle.js',
];
const bundle = (await Promise.all(candidates.map(async file => await fs.access(file).then(()=>file,()=>null)))).find(Boolean);
assert.ok(bundle, 'installed Playwright coreBundle.js not found');
const source = await fs.readFile(bundle, 'utf8');
const patched = patchBackgroundAutomaticSnapshots(source);
new Function('require', 'module', 'exports', '__filename', '__dirname', patched);
assert.equal(patchBackgroundAutomaticSnapshots('missing snapshot layout'), 'missing snapshot layout');
const start = patched.indexOf('        let piSnapshotNodes = 0;');
const end = patched.indexOf('        const snapshotToFile =', start);
assert.ok(start > 0 && end > start);
const guard = patched.slice(start, end);
const AsyncFunction = Object.getPrototypeOf(async function(){}).constructor;
const run = new AsyncFunction('addSection', guard + '\nreturn this._includeSnapshot;');

async function check({mode='full', nodes=0, error=false, fail=false, hanging=false, current=true}={}) {
  const messages=[];
  let calls=0;
  const page={evaluate: () => {
    calls++;
    if (fail) throw new Error('page unavailable');
    if (hanging) return new Promise(() => {});
    return Promise.resolve(nodes);
  }};
  const context={currentTab:()=>current, currentTabOrDie:()=>({page})};
  const response={_includeSnapshot:mode, _errors:error?['failed']:[], _context:context};
  const finalMode=await run.call(response, (title, lines)=>messages.push({title,lines}));
  return {finalMode,messages,calls};
}
assert.deepEqual(await check({nodes:3000}), {finalMode:'full',messages:[],calls:1});
const large=await check({nodes:3001});
assert.equal(large.finalMode, 'none');
assert.match(large.messages[0].lines[0], /3001 nodes.*action=snapshot/);
for (const mode of ['explicit','none']) assert.deepEqual(await check({mode,nodes:5000}), {finalMode:mode,messages:[],calls:0});
assert.equal((await check({nodes:5000,error:true})).finalMode,'full');
assert.equal((await check({fail:true})).finalMode,'full');
assert.equal((await check({hanging:true})).finalMode,'full');
assert.equal((await check({current:false})).calls,0);
globalThis.__piThoriumReadSafety=true;
assert.equal((await check({fail:true})).finalMode,'none');
assert.equal((await check({hanging:true})).finalMode,'none');
assert.equal((await check({mode:'explicit',hanging:true})).finalMode,'explicit');
delete globalThis.__piThoriumReadSafety;
console.log('PASS: large implicit snapshots skipped; Thorium failed/timed-out probe omits automatic snapshot; explicit snapshots and other browser semantics retained');
