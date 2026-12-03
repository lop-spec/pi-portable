import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import {performance} from 'node:perf_hooks';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {ExtensionBrowserRuntime} from '../src/browser-agent/extension-runtime.mjs';
import {NO_SETTLE_PREFIX} from '../src/browser-agent/background-mcp-patch.mjs';
const phase=process.argv[2];assert(['before','after'].includes(phase));
const file=new URL(`thorium-lifecycle-${phase}.json`,import.meta.url),run=promisify(execFile);
const r=new ExtensionBrowserRuntime({dataRoot:'C:/Users/lop/AppData/Roaming/PiWebDesktop/runtime-data'});assert.equal(r.browser.id,'thorium');
const report={phase,at:new Date().toISOString(),cold:[],samples:[],errors:[],files:{}};
for(const f of ['extension-runtime.mjs','background-mcp-worker.mjs','background-mcp-patch.mjs'])report.files[f]=createHash('sha256').update(await fs.readFile(new URL('../src/browser-agent/'+f,import.meta.url))).digest('hex');
const parse=res=>{assert(!res.isError);return JSON.parse(res.content.filter(x=>x.type==='text').map(x=>x.text).join('\n').match(/### Result\s*\n([\s\S]*?)(?:\n### |$)/)?.[1]||'null');};
let responses=0;
const fixture=http.createServer((req,res)=>{if(req.url.startsWith('/tick')){responses++;res.writeHead(200,{'Content-Type':'text/plain'});res.end('OK');return;}res.writeHead(200,{'Content-Type':'text/html'});res.end('<!doctype html><title>Thorium lifecycle fixture</title><output id="value">42</output><script>window.emitted=0;window.tick=setInterval(()=>{console.log("fixture-event-"+ ++window.emitted);if(window.emitted%10===0)fetch("/tick?n="+window.emitted);},20);</script>');});
await new Promise(ok=>fixture.listen(0,'127.0.0.1',ok));const url=`http://127.0.0.1:${fixture.address().port}/`;
const snap=async()=>{
 const counts=parse(await r.call('browser_run_code',{code:NO_SETTLE_PREFIX+`const tab=page[Object.getOwnPropertySymbols(page).find(k=>String(k)==='Symbol(tabSymbol)')];return {events:tab._recentEventEntries.length,requests:tab._requests.length,frames:page.__piBatchFrames?.size??0,hasDoc:!!page.__piBatchDoc,emitted:await page.evaluate(()=>window.emitted)}; }`},10000,{'pi/no-settle':true}));
 const {stdout}=await run('C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe',['-NoProfile','-NonInteractive','-Command',`$p=Get-Process -Id ${r.child.pid}; @{cpuMs=$p.TotalProcessorTime.TotalMilliseconds;privateBytes=$p.PrivateMemorySize64;workingBytes=$p.WorkingSet64}|ConvertTo-Json -Compress`],{windowsHide:true});
 return {elapsedMs:performance.now()-start,...counts,...JSON.parse(stdout),responses};
};
const start=performance.now();
try{
 const original=r.request.bind(r);let requests=[];
 r.request=async(...args)=>{const at=performance.now();try{return await original(...args);}finally{requests.push({method:args[0],tool:args[1]?.name,ms:performance.now()-at});}};
 for(let i=0;i<20;i++){
  requests=[];const at=performance.now();await r.execute({action:'goto',url});const ms=performance.now()-at;
  assert.equal(parse(await r.execute({action:'eval',expression:"document.getElementById('value').textContent"})),'42');
  const closeAt=performance.now();const closed=await r.detach();assert(closed.exited&&!closed.forced);
  report.cold.push({ms,closeMs:performance.now()-closeAt,requests:[...requests],ok:true});await fs.writeFile(file,JSON.stringify(report,null,2));
 }
 await r.execute({action:'goto',url});
 report.extension=parse(await r.call('browser_run_code',{code:"async page=>page.evaluate('/* pi-extension-build-v1 */ 0')"}));
 report.samples.push(await snap());
 for(let i=0;i<4;i++){
  const until=performance.now()+15000;let reads=0;
  while(performance.now()<until){assert.equal(parse(await r.execute({action:'eval',expression:"document.getElementById('value').textContent"})),'42');reads++;await new Promise(ok=>setTimeout(ok,200));}
  report.samples.push({...await snap(),reads});await fs.writeFile(file,JSON.stringify(report,null,2));
 }
 assert(report.samples.at(-1).emitted>report.samples[0].emitted);assert(report.samples.at(-1).requests>report.samples[0].requests);
 if(phase==='after')assert(report.samples.every(x=>x.events===0),'Unused event queue must stay empty; request history remains available');
 report.pass=true;
}catch(error){report.errors.push(error.message);report.pass=false;}
finally{
 await r.execute({action:'close_tab'}).catch(()=>{});report.detach=await r.detach();fixture.closeAllConnections();await new Promise(ok=>fixture.close(ok));report.finished=new Date().toISOString();await fs.writeFile(file,JSON.stringify(report,null,2));
}
console.log(JSON.stringify({phase,pass:report.pass,cold:report.cold.length,samples:report.samples,errors:report.errors}));if(!report.pass)process.exitCode=1;
