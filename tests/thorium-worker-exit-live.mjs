import fs from 'node:fs/promises';import assert from 'node:assert/strict';import http from 'node:http';import {ExtensionBrowserRuntime} from '../src/browser-agent/extension-runtime.mjs';import {brokerRequest} from '../src/browser-agent/background-client.mjs';
const phase=process.argv[2];assert(['before','after'].includes(phase));const r=new ExtensionBrowserRuntime({dataRoot:'C:/Users/lop/AppData/Roaming/PiWebDesktop/runtime-data'});const report={phase,at:new Date().toISOString()};
const s=http.createServer((q,p)=>{p.setHeader('Content-Type','text/html');p.end('<title>Own connection race fixture</title>');});await new Promise(ok=>s.listen(0,'127.0.0.1',ok));const url=`http://127.0.0.1:${s.address().port}/`;
const parse=x=>JSON.parse(x.content.filter(y=>y.type==='text').map(y=>y.text).join('\n').match(/### Result\s*\n([\s\S]*?)(?:\n### |$)/)?.[1]||'null');
try{
 const {token}=JSON.parse(await fs.readFile(r.authFile,'utf8'));const health=await brokerRequest('/health',token,{},r.brokerUrl);assert(health.pollAgeMs!==null&&health.pollAgeMs<6000,'No live extension; do not start browser');
 await r.execute({action:'goto',url});const old=r.child;assert(old?.pid);report.workerPid=old.pid;
 const ensure=r.ensureStarted.bind(r),request=r.request.bind(r);let injected=false,toolCalls=0;
 r.request=(method,...args)=>{if(injected&&method==='tools/call')toolCalls++;return request(method,...args);};
 r.ensureStarted=async()=>{if(!injected){injected=true;const exited=new Promise(ok=>old.once('exit',ok));old.kill();await exited;assert.equal(r.needsNavigation,true);}return ensure();};
 try{report.returnedValue=parse(await r.execute({action:'eval',expression:'42'}));}catch(e){report.error=e.message;}
 report.callsAfterUnexpectedExit=toolCalls;report.needsNavigation=r.needsNavigation;
 r.ensureStarted=ensure;r.request=request;
 if(phase==='after'){assert.equal(toolCalls,0);assert.match(report.error,/cancelled|invalidated|retired/i);}
 else {assert.equal(report.returnedValue,42);assert.equal(toolCalls,1);}
 await r.execute({action:'goto',url});assert.equal(parse(await r.execute({action:'eval',expression:'document.title'})),'Own connection race fixture');report.recoveryPassed=true;report.pass=true;
}catch(e){report.pass=false;report.failure=e.stack;}
finally{await r.execute({action:'close_tab'}).catch(()=>{});report.detach=await r.detach();s.closeAllConnections();await new Promise(ok=>s.close(ok));await fs.writeFile(new URL(`thorium-worker-exit-${phase}.json`,import.meta.url),JSON.stringify(report,null,2));}
console.log(JSON.stringify(report));if(!report.pass)process.exitCode=1;
