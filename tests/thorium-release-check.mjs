import fs from 'node:fs/promises';
import assert from 'node:assert/strict';
import http from 'node:http';
import {performance} from 'node:perf_hooks';
import {createHash} from 'node:crypto';
import {ExtensionBrowserRuntime} from '../src/browser-agent/extension-runtime.mjs';
const mode=process.argv[2]||'after';const out=new URL(`thorium-release-${mode}.json`,import.meta.url);
const parse=r=>JSON.parse(r.content.filter(c=>c.type==='text').map(c=>c.text).join('\n').match(/### Result\s*\n([\s\S]*?)(?:\n### |$)/)?.[1]||'null');
let Runtime=ExtensionBrowserRuntime, baselineBytes;
if(mode==='before'){
 baselineBytes=await fs.readFile(new URL('../_历史版本/extension-runtime.mjs.bak-20261203-035250',import.meta.url));
 const source=baselineBytes.toString('utf8').replaceAll('import.meta.url',JSON.stringify(new URL('../src/browser-agent/extension-runtime.mjs',import.meta.url).href)).replace(/from '(\.\/[^']+)'/g,(_,p)=>`from '${new URL('../src/browser-agent/'+p.slice(2),import.meta.url).href}'`);
 Runtime=(await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'))).ExtensionBrowserRuntime;
}
const r=new Runtime({dataRoot:'C:/Users/lop/AppData/Roaming/PiWebDesktop/runtime-data'});assert.equal(r.browser.id,'thorium');
const server=http.createServer((req,res)=>{res.setHeader('Content-Type','text/html;charset=utf-8');res.end('<!doctype html><title>Thorium release fixture</title>'+Array.from({length:18},(_,i)=>`<span id="v${i}">value-${i}</span>`).join('')+'<input id="input" aria-label="Test input"><button id="write" onclick="document.body.dataset.writes=Number(document.body.dataset.writes||0)+1">Write</button><button id="go" onclick="setTimeout(()=>location.href=\'/next\',850)">Go</button>');});
await new Promise(ok=>server.listen(0,'127.0.0.1',ok));const url=`http://127.0.0.1:${server.address().port}/`;
const report={mode,started:new Date().toISOString(),single:[],batches:[],batchOperationResults:[],race:[],checks:[],errors:[],sha:{}};
const save=()=>fs.writeFile(out,JSON.stringify(report,null,2));
for(const f of ['extension-runtime.mjs','background-mcp-worker.mjs','background-mcp-patch.mjs']){
 const bytes=f==='extension-runtime.mjs'&&baselineBytes?baselineBytes:await fs.readFile(new URL('../src/browser-agent/'+f,import.meta.url));
 report.sha[f]=createHash('sha256').update(bytes).digest('hex');
}
try{
 let t=performance.now();await r.execute({action:'goto',url});report.coldMs=performance.now()-t;
 report.identity=parse(await r.execute({action:'eval',expression:'navigator.userAgent'}));
 if(mode!=='before'){report.extension=await r.call('browser_run_code',{code:"async page => await page.evaluate('/* pi-extension-build-v1 */ 0')"}).then(parse);}
 for(let i=0;i<60;i++){t=performance.now();const value=parse(await r.execute({action:'eval',expression:"document.getElementById('v0').textContent"}));report.single.push({ms:performance.now()-t,ok:value==='value-0'});await save();}
 const steps=Array.from({length:18},(_,i)=>({action:'eval',expression:`document.getElementById('v${i}').textContent`}));
 for(let i=0;i<30;i++){
  t=performance.now();const result=await r.execute({action:'batch',steps});const ms=performance.now()-t;
  const text=result.content.map(c=>c.text||'').join('\n');
  const parts=[...text.matchAll(/^=== \[(\d+)\/18\] eval\r?\n([\s\S]*?)(?=^=== \[|$(?![\s\S]))/gm)];
  const checks=steps.map((_,n)=>{
   const part=parts[n];if(!part||Number(part[1])!==n+1)return false;
   const value=part[2].match(/^### Result\s*\n([^\r\n]+)/m)?.[1]??part[2].trim();
   try{return JSON.parse(value)===`value-${n}`;}catch{return false;}
  });
  report.batches.push({ms,ok:parts.length===18&&checks.every(Boolean)&&!result.isError&&result.details?.executed===18});
  checks.forEach((ok,n)=>report.batchOperationResults.push({batch:i,step:n,ms,ok}));await save();
 }
 // Reproduce a navigation between the previous post-check and the next action.
 // Same injected transport delay, same URL and write outcome on both implementations.
 const original=r.execute.bind(r);
 r.execute=async(p,...rest)=>{if(p.action==='click'&&p.selector==='#write')await new Promise(ok=>setTimeout(ok,1000));return original(p,...rest);};
 for(let i=0;i<(process.argv.includes('--reads-only')?0:36);i++){
  await r.execute({action:'goto',url});t=performance.now();
  const result=await r.execute({action:'batch',steps:[{action:'eval',expression:"setTimeout(()=>location.href='/next',850), 0"},{action:'click',selector:'#write'}]});
  const state=parse(await r.execute({action:'eval',expression:'({path:location.pathname,writes:Number(document.body.dataset.writes||0)})'}));
  report.race.push({ms:performance.now()-t,failed:state.path==='/next'&&state.writes!==0,state,details:result.details});await save();
 }
 if(mode!=='before'){
  await r.execute({action:'goto',url});await r.execute({action:'type',selector:'#input',value:'verified'});assert.equal(parse(await r.execute({action:'eval',expression:"document.querySelector('#input').value"})),'verified');report.checks.push('fill-readback');
  const screen=await r.execute({action:'screenshot'});assert(screen.content.some(c=>c.type==='image'));report.checks.push('background-screenshot');
  const failed=await r.execute({action:'batch',steps:[{action:'eval',expression:'throw new Error("bad")'},{action:'click',selector:'#write'}]});assert.equal(failed.isError,true);assert.equal(failed.details.executed,0);report.checks.push('batch-first-error');
  await assert.rejects(r.execute({action:'eval',expression:'new Promise(()=>{})',timeoutMs:300}),/timed out/);report.checks.push('timeout-no-replay');
  await r.execute({action:'close_tab'});await r.execute({action:'goto',url});assert.equal(parse(await r.execute({action:'eval',expression:'location.pathname'})),'/');report.checks.push('recover-clear-reopen');
 }
 report.completed=true;
}catch(e){report.errors.push({message:e.message});}
finally{
 try{await r.execute({action:'close_tab'});}catch(e){report.errors.push({message:e.message,phase:'clear'});}
 try{report.detach=await r.detach();}catch(e){report.errors.push({message:e.message,phase:'detach'});}
 server.closeAllConnections();await new Promise(ok=>server.close(ok));report.finished=new Date().toISOString();
 report.pass=report.completed===true&&report.errors.length===0&&report.single.length===60&&report.single.every(x=>x.ok===true)&&report.batches.length===30&&report.batches.every(x=>x.ok===true)&&report.batchOperationResults.length===540&&report.batchOperationResults.every(x=>x.ok===true)&&report.race.length===(process.argv.includes('--reads-only')?0:36)&&report.race.every(x=>x.failed===false&&x.state?.path==='/next'&&x.state?.writes===0)&&report.detach?.detached===true&&report.detach?.forced!==true;
 await save();
}
console.log(JSON.stringify({mode,completed:report.completed,pass:report.pass,errors:report.errors,out:out.href}));
if(!report.pass)process.exitCode=1;
