import fs from 'node:fs/promises';import http from 'node:http';import assert from 'node:assert/strict';
import {ExtensionBrowserRuntime} from '../src/browser-agent/extension-runtime.mjs';
import {NO_SETTLE_PREFIX} from '../src/browser-agent/background-mcp-patch.mjs';
const phase=process.argv[2];const r=new ExtensionBrowserRuntime({dataRoot:'C:/Users/lop/AppData/Roaming/PiWebDesktop/runtime-data'});
const report={phase,at:new Date().toISOString()};
const parse=x=>JSON.parse(x.content.filter(c=>c.type==='text').map(c=>c.text).join('\n').match(/### Result\s*\n([\s\S]*?)(?:\n### |$)/)?.[1]||'null');
const server=http.createServer((req,res)=>{res.setHeader('Content-Type','text/html');res.end('<!doctype html><title>owned fixture</title>'+(req.url==='/frame'?'child':'<iframe src="/frame"></iframe>'));});await new Promise(ok=>server.listen(0,'127.0.0.1',ok));const url=`http://127.0.0.1:${server.address().port}`;
const inspect=()=>r.call('browser_run_code',{code:NO_SETTLE_PREFIX+`return {doc:!!page.__piBatchDoc,frames:page.__piBatchFrames?.size??0,id:page.__piBatchId??null}; }`},10000,{'pi/no-settle':true}).then(parse);
try{
 await r.execute({action:'goto',url});const b=await r.execute({action:'batch',steps:[{action:'eval',expression:'document.title'},{action:'eval',expression:'location.href'}]});assert.equal(b.details.executed,2);
 report.afterBatch=await inspect();await r.execute({action:'goto',url:url+'/next'});report.afterNavigation=await inspect();
 if(phase==='after'){assert.deepEqual(report.afterBatch,{doc:false,frames:0,id:null});assert.deepEqual(report.afterNavigation,{doc:false,frames:0,id:null});}
 report.pass=true;
}catch(e){report.error=e.message;report.pass=false;}
finally{await r.execute({action:'close_tab'}).catch(()=>{});await r.detach();server.closeAllConnections();await new Promise(ok=>server.close(ok));await fs.writeFile(new URL(`thorium-resource-${phase}.json`,import.meta.url),JSON.stringify(report,null,2));}
console.log(JSON.stringify(report));if(!report.pass)process.exitCode=1;
