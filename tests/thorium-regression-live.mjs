import assert from 'node:assert/strict';import fs from 'node:fs/promises';import http from 'node:http';
import {ExtensionBrowserRuntime} from '../src/browser-agent/extension-runtime.mjs';
const r=new ExtensionBrowserRuntime({dataRoot:'C:/Users/lop/AppData/Roaming/PiWebDesktop/runtime-data'});
const reportPath=new URL(process.argv.includes('--continuation')?'thorium-continuation-live.json':'thorium-regression-live.json',import.meta.url);
const parse=result=>{const text=result.content.filter(c=>c.type==='text').map(c=>c.text).join('\n');return JSON.parse(text.match(/### Result\s*\n([\s\S]*?)(?:\n### |$)/)?.[1]||'null');};
const checks=[],report={at:new Date().toISOString(),checks};
const html='<title>Thorium regression</title><input aria-label="Input" id="input"><button id="write" onclick="document.body.dataset.writes=Number(document.body.dataset.writes||0)+1">Write</button><button id="replace" onclick="this.outerHTML=\'<button id=replace>new</button>\'">Replace</button><iframe src="/frame"></iframe><div id="cell">read-value</div>';
const server=http.createServer((req,res)=>{res.setHeader('Content-Type','text/html');res.end(req.url==='/frame'?'<button id="inside" onclick="document.body.dataset.writes=1">Inside</button>':html);});await new Promise(ok=>server.listen(0,'127.0.0.1',ok));const url=`http://127.0.0.1:${server.address().port}/`;
try{
 assert.equal(r.browser.id,'thorium');await r.execute({action:'goto',url});
 const before=await r.call('browser_run_code',{code:"async page => await page.evaluate('/* pi-extension-build-v1 */ 0')"});report.build=parse(before);
 await r.execute({action:'type',selector:'#input',value:'roundtrip'});assert.equal(parse(await r.execute({action:'eval',expression:"document.querySelector('#input').value"})),'roundtrip');checks.push('selector-fill');
 await r.execute({action:'press',selector:'#input',key:'End'});await r.execute({action:'click',selector:'#write'});assert.equal(parse(await r.execute({action:'eval',expression:'Number(document.body.dataset.writes)'})),1);checks.push('press-click-once');
 const snapshot=await r.execute({action:'snapshot'});const text=snapshot.content.filter(c=>c.type==='text').map(c=>c.text).join('\n');const ref=text.match(/button "Inside" \[ref=([^\]]+)/)?.[1];assert(ref,'iframe ref');
 const batch=await r.execute({action:'batch',steps:[{action:'click',ref},{action:'eval',expression:'document.title'}]});assert.equal(batch.isError,false);const value=parse(await r.call('browser_run_code',{code:'async page=>page.frames()[1].evaluate(()=>document.body.dataset.writes)'}));assert.equal(value,'1');checks.push('iframe-ref-batch');
 const bad=await r.execute({action:'batch',steps:[{action:'eval',expression:'(()=>{throw Error("fixture")})()'},{action:'click',selector:'#write'}]});assert.equal(bad.isError,true);assert.equal(bad.details.executed,0);assert.equal(bad.details.notRun,1);checks.push('first-error-stops-batch');
 const routed=await r.execute({action:'batch',steps:[
  {action:'eval',expression:`(()=>{setTimeout(()=>{location.hash='next';const b=document.createElement('button');b.id='late';b.textContent='Late';b.onclick=()=>{document.body.dataset.late='clicked';};document.body.append(b);},850);return location.href;})()`},
  {action:'click',selector:'#late',timeoutMs:4000},
  {action:'eval',expression:'document.title'},
 ]});
 assert.equal(routed.isError,false);assert.equal(routed.details.outcome,'page-changed');assert.equal(routed.details.executed,1);assert.equal(routed.details.notRun,2);
 assert.equal(parse(await r.execute({action:'eval',expression:'location.hash'})),'#next');
 assert.equal(parse(await r.execute({action:'eval',expression:"document.body.dataset.late ?? 'untouched'"})),'untouched');checks.push('same-document-route-during-element-wait');
 const shot=await r.execute({action:'screenshot'});assert(shot.content.some(c=>c.type==='image'));checks.push('inactive-screenshot');
 const oldPid=r.child?.pid;await assert.rejects(r.execute({action:'eval',expression:'new Promise(()=>{})',timeoutMs:300}),/timed out/);assert.equal(r.status().running,false);checks.push('timeout-worker-retired');
 const blocked=await r.execute({action:'batch',steps:[{action:'eval',expression:'document.title'},{action:'eval',expression:'location.href'}]});assert.equal(blocked.isError,true);assert.equal(blocked.details.executed,0);assert.equal(r.status().running,false);checks.push('stale-batch-no-reconnect');
 const clear=await r.execute({action:'close_tab'});assert.equal(clear.details.cleared,false);assert.equal(r.status().running,false);checks.push('stale-clear-does-not-allocate');
 await r.execute({action:'goto',url});assert.notEqual(r.child?.pid,oldPid);checks.push('recover-after-timeout');
 await assert.rejects(r.execute({action:'eval',expression:'document.title +'}),/SyntaxError|Unexpected token/);assert.equal(parse(await r.execute({action:'eval',expression:'document.title'})),'Thorium regression');checks.push('eval-syntax-error-page-only');
 const other=new ExtensionBrowserRuntime({dataRoot:r.dataRoot});try{await other.execute({action:'goto',url});const a=parse(await r.execute({action:'eval',expression:'document.title'}));assert.equal(a,'Thorium regression');checks.push('parallel-leases');}finally{await other.detach();}
 report.pass=true;
}catch(error){report.error=error.stack;report.pass=false;}
finally{await r.execute({action:'close_tab'}).catch(()=>{});report.detach=await r.detach();server.closeAllConnections();await new Promise(ok=>server.close(ok));await fs.writeFile(reportPath,JSON.stringify(report,null,2));}
console.log(JSON.stringify(report));if(!report.pass)process.exitCode=1;
