import assert from 'node:assert/strict';import fs from 'node:fs/promises';import http from 'node:http';
import {ExtensionBrowserRuntime} from '../src/browser-agent/extension-runtime.mjs';
import {NO_SETTLE_PREFIX} from '../src/browser-agent/background-mcp-patch.mjs';
import {brokerRequest} from '../src/browser-agent/background-client.mjs';
const phase=process.argv[2];assert(['before','after'].includes(phase));
const sample=process.argv[3]||phase;assert(/^[a-z-]+$/.test(sample));
const r=new ExtensionBrowserRuntime({dataRoot:'C:/Users/lop/AppData/Roaming/PiWebDesktop/runtime-data'});
const report={phase,at:new Date().toISOString(),failures:0,counts:[]};
const parse=res=>{assert(!res.isError);return JSON.parse(res.content.filter(x=>x.type==='text').map(x=>x.text).join('\n').match(/### Result\s*\n([\s\S]*?)(?:\n### |$)/)?.[1]||'null');};
const s=http.createServer((req,res)=>{res.setHeader('Content-Type','text/html');res.end('<!doctype html><title>Owned recovery fixture</title><output id="state">untouched</output>');});await new Promise(ok=>s.listen(0,'127.0.0.1',ok));
const count=()=>r.call('browser_run_code',{code:NO_SETTLE_PREFIX+`const tab=page[Object.getOwnPropertySymbols(page).find(k=>String(k)==='Symbol(tabSymbol)')];return tab.listenerCount('modalState'); }`},10000,{'pi/no-settle':true}).then(parse);
try{
 const {token}=JSON.parse(await fs.readFile(r.authFile,'utf8'));
 const health=await brokerRequest('/health',token,{},r.brokerUrl);
 assert(health.pollAgeMs!==null&&health.pollAgeMs<6000,'Current extension is offline; fixture will not start or restart the browser');
 await r.execute({action:'goto',url:`http://127.0.0.1:${s.address().port}/`});report.counts.push(await count());
 for(let i=0;i<24;i++){
  await assert.rejects(r.execute({action:'eval',expression:'(()=>{throw Error("owned-fixture-failure")})()'}),/owned-fixture-failure/);report.failures++;
  assert.equal(parse(await r.execute({action:'eval',expression:'document.title'})),'Owned recovery fixture');
  if((i+1)%6===0)report.counts.push(await count());
 }
 if(phase==='after')assert(report.counts.every(n=>n===report.counts[0]));
 report.pass=true;
}catch(e){report.pass=false;report.error=e.message;}
finally{await r.execute({action:'close_tab'}).catch(()=>{});report.detach=await r.detach();s.closeAllConnections();await new Promise(ok=>s.close(ok));await fs.writeFile(new URL(`thorium-modal-listener-${sample}.json`,import.meta.url),JSON.stringify(report,null,2));}
console.log(JSON.stringify(report));if(!report.pass)process.exitCode=1;
