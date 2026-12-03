import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {AsyncLocalStorage} from 'node:async_hooks';
import {ExtensionBrowserRuntime} from '../src/browser-agent/extension-runtime.mjs';
import {readDailyBrowserSelection} from '../src/browser-agent/daily-browser.mjs';
import {resolvePlaywrightModule} from '../src/browser-agent/runtime.mjs';
import {isLightRead,NO_SETTLE_PREFIX,completionSkipClass,patchCompletionWait,patchThoriumToolScope,patchBackgroundBootstrap,patchBackgroundFocusEmulation} from '../src/browser-agent/background-mcp-patch.mjs';
const dataRoot=process.env.PI_BROWSER_DATA_ROOT||process.env.PI_PORTABLE_DATA||path.join(os.userInfo().homedir,'AppData','Roaming','PiWebDesktop','runtime-data');
const playwrightModule=await resolvePlaywrightModule(process.env.PI_BROWSER_PLAYWRIGHT||readDailyBrowserSelection({dataRoot}).playwrightModule);
const bundle=await fs.readFile(path.join(path.dirname(playwrightModule),'lib','coreBundle.js'),'utf8');
for(const value of ['document.title','location.href',"document.getElementById('value').textContent",'document.querySelector("#x")?.value','0'])assert.equal(isLightRead(value),true,value);
for(const value of ['fetch("/submit")','location.href="/next"','document.querySelector("#x").click()','(async()=>{await fetch("/")})()',"document.querySelector('x');evil()",'new Promise(()=>{})'])assert.equal(isLightRead(value),false,value);
const scope=new AsyncLocalStorage();globalThis.__piSkipCompletionWait=()=>scope.getStore()===true;
const patched=patchCompletionWait(bundle);const start=patched.indexOf('async function waitForCompletion(tab2, callback) {'),end=patched.indexOf('\nfunction ',start+10);
const wait=new Function(patched.slice(start,end)+'; return waitForCompletion;')();
let settles=0,sideEffects=0;const tab={context:{config:{}},page:{on(){},off(){}},waitForTimeout:async()=>{settles++;}};
await scope.run(true,()=>wait(tab,async()=>42));assert.equal(settles,0);
await scope.run(false,()=>wait(tab,async()=>{sideEffects++;}));assert.equal(settles,1);assert.equal(sideEffects,1);
assert.equal(completionSkipClass({method:'tools/call',params:{name:'browser_run_code_unsafe',arguments:{code:NO_SETTLE_PREFIX+'return 1; }'},_meta:{'pi/no-settle':true}}}),true);
assert.equal(completionSkipClass({method:'tools/call',params:{name:'browser_click',arguments:{code:NO_SETTLE_PREFIX},_meta:{'pi/no-settle':true}}}),false);
const source=patchThoriumToolScope(patchBackgroundFocusEmulation(patchBackgroundBootstrap(patched)));
assert(source.includes('__piBeforeTool'));assert(source.includes('__piBackendClosed'));assert(source.includes('__piSuppressSnapshot'));
assert.throws(()=>patchCompletionWait('unknown layout'),/Unsupported/);
const runtime=Object.assign(Object.create(ExtensionBrowserRuntime.prototype),{browser:{id:'thorium'},log:async()=>{}});
const fixtureUrl='http://127.0.0.1:1/fixture';
const reply=text=>({content:[{type:'text',text}]});
let actionError;
const seen=[];
runtime.execute=async p=>{
  seen.push(p.action);
  if(p.action==='type'||p.action==='press')return reply(`### Result\n${JSON.stringify({url:fixtureUrl,title:'Fixture'})}\n### Ran Playwright code\nnot-in-summary`);
  if(p.action==='click'&&actionError)throw actionError;
  return reply('"ok"');
};
const result=await runtime.executeSteps([{action:'type'},{action:'press'},{action:'eval',expression:'document.title'}]);
const summary=result.content[0].text;
assert.equal(result.details.executed,3);
assert.equal(summary.split('- Page URL: '+fixtureUrl).length-1,2);
assert.equal(summary.split('- Page Title: Fixture').length-1,2);
assert.doesNotMatch(summary,/not-in-summary/);
actionError=Object.assign(new Error('document changed'),{code:'PI_BATCH_CHANGED'});
seen.length=0;
const stopped=await runtime.executeSteps([{action:'click'},{action:'eval',expression:'document.title'}]);
assert.deepEqual(seen,['click']);
assert.deepEqual([stopped.isError,stopped.details.executed,stopped.details.failed,stopped.details.notRun,stopped.details.outcome],[false,0,0,2,'page-changed']);
assert.match(stopped.content[0].text,/跳过：页面已变化/);
assert.doesNotMatch(stopped.content[0].text,/失败：/);
actionError=new Error('fixture failure');
const failed=await runtime.executeSteps([{action:'click'},{action:'eval',expression:'document.title'}]);
assert.deepEqual([failed.isError,failed.details.failed,failed.details.notRun],[true,1,1]);
assert.match(failed.content[0].text,/失败：fixture failure/);

const pair=[{action:'eval',expression:'document.title'},{action:'eval',expression:'location.href'}];
for(const values of [[],[{value:'one'}],[{value:'one'},{value:'two'},{value:'extra'}],[{error:'early'},{value:'late'}]]) {
  let rpcCount=0;
  runtime.call=async()=>{assert.equal(++rpcCount,1,'bad results must not repeat the read group');return reply('### Result\n'+JSON.stringify(values));};
  const badGroup=await runtime.executeSteps(pair);
  assert.equal(rpcCount,1);
  assert.deepEqual([badGroup.isError,badGroup.details.executed,badGroup.details.failed,badGroup.details.notRun],[true,0,1,1]);
}
runtime.call=async()=>reply('### Result\n[{"error":""}]');
assert.match((await runtime.executeSteps(pair)).content[0].text,/Page read failed/);

runtime.needsNavigation=true;
runtime.call=async()=>assert.fail('clearing a retired lease must not reconnect');
const cleared=await ExtensionBrowserRuntime.prototype.execute.call(runtime,{action:'close_tab'});
assert.equal(cleared.details.cleared,false);
assert.equal(runtime.needsNavigation,true);

const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'thorium-log-recovery-'));
const dir=path.join(tmp,'logs');
const logger=Object.assign(Object.create(ExtensionBrowserRuntime.prototype),{logFile:path.join(dir,'browser.log')});
let mkdirErrors=0;
const originalError=console.error;
try {
  console.error=()=>{mkdirErrors++;};
  await fs.writeFile(dir,'temporary non-directory');
  await logger.log('while-unavailable');
  await fs.unlink(dir);
  await logger.log('after-recovery');
  assert.equal(mkdirErrors,1);
  assert.equal(JSON.parse(await fs.readFile(logger.logFile,'utf8')).event,'after-recovery');
} finally {console.error=originalError;await fs.rm(tmp,{recursive:true,force:true});}
console.log('PASS light reads, Playwright compatibility, batch summaries, invalid batch results, stale cleanup and log recovery');
