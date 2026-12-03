import assert from 'node:assert/strict';import fs from 'node:fs/promises';import http from 'node:http';import path from 'node:path';import {pathToFileURL,fileURLToPath} from 'node:url';import {createHash} from 'node:crypto';
const root=fileURLToPath(new URL('../',import.meta.url));
process.env.PI_BROWSER_DATA_ROOT='C:/Users/lop/AppData/Roaming/PiWebDesktop/runtime-data';
const app=await fs.realpath('C:/Users/lop/AppData/Local/pi-web/portable/app/node_modules/@agegr/pi-web');
const sdk=path.join(app,'..','..','@earendil-works/pi-coding-agent/dist/core/extensions/loader.js');
const {loadExtensions}=await import(pathToFileURL(sdk).href);
const loaded=await loadExtensions([path.join(root,'src/browser-agent/index.ts')],root);assert.deepEqual(loaded.errors,[]);
const tool=loaded.extensions[0].tools.get('browser')?.definition;assert(tool);assert.match(tool.description,/daily Thorium/);
const parse=x=>{assert(!x.isError);return JSON.parse(x.content.filter(c=>c.type==='text').map(c=>c.text).join('\n').match(/### Result\s*\n([\s\S]*?)(?:\n### |$)/)?.[1]||'null');};
let writes=0;const server=http.createServer((req,res)=>{if(req.url==='/write'){writes++;res.end('ok');return;}res.setHeader('Content-Type','text/html');res.end('<!doctype html><title>Pi lifecycle fixture</title><output id="state">untouched</output><button id="write" onclick="fetch(\'/write\')">Write</button>');});await new Promise(ok=>server.listen(0,'127.0.0.1',ok));const url=`http://127.0.0.1:${server.address().port}/`;
const report={at:new Date().toISOString(),sdk,checks:[],source:{}};for(const f of ['index.ts','extension-runtime.mjs','background-mcp-worker.mjs','background-mcp-patch.mjs'])report.source[f]=createHash('sha256').update(await fs.readFile(path.join(root,'src/browser-agent',f))).digest('hex');
const execute=(p,signal)=>tool.execute('lifecycle-live',p,signal);
try{
 await execute({action:'goto',url});const identity=await execute({action:'eval',expression:'document.title'});assert.equal(parse(identity),'Pi lifecycle fixture');assert.match(identity.details.runtimeCodeSha256,/^[a-f0-9]{64}$/);report.loadedHostCodeSha256=identity.details.runtimeCodeSha256;report.checks.push('official-loaded-thorium-tool');
 const abort=new AbortController();const timer=setTimeout(()=>abort.abort(),100);
 let result;try{result=await execute({action:'batch',steps:[{action:'wait',milliseconds:3000},{action:'click',selector:'#write'}]},abort.signal);}catch(e){result={isError:true,error:e.message};}finally{clearTimeout(timer);}
 assert(result.isError||result.details?.notRun>=1);assert.equal(writes,0);report.checks.push('cancelled-batch-did-not-write');
 const clear=await execute({action:'close_tab'});assert.equal(clear.details.cleared,false);report.checks.push('cancelled-lease-not-cleared-by-reconnection');
 await execute({action:'goto',url});
 const route=await execute({action:'batch',steps:[{action:'eval',expression:`(()=>{setTimeout(()=>{location.hash='next';const b=document.createElement('button');b.id='late';b.onclick=()=>fetch('/write');document.body.append(b);},850);return 1})()`},{action:'click',selector:'#late',timeoutMs:3000},{action:'eval',expression:'document.title'}]});
 assert.equal(route.details.outcome,'page-changed');assert.equal(route.details.executed,1);assert.equal(route.details.notRun,2);assert.equal(writes,0);report.checks.push('late-target-on-new-route-skipped');
 const read=await execute({action:'batch',steps:[{action:'eval',expression:'document.title'},{action:'eval',expression:"document.getElementById('state').textContent"}]});assert.equal(read.details.executed,2);assert(!read.isError);assert.match(read.content[0].text,/untouched/);report.checks.push('new-tool-batch-light-read');
 await execute({action:'click',selector:'#write'});assert.equal(writes,1);report.checks.push('normal-write-executed-once');
 report.pass=true;
}catch(e){report.error=e.stack;report.pass=false;}
finally{await execute({action:'close_tab'}).catch(()=>{});await execute({action:'close'});server.closeAllConnections();await new Promise(ok=>server.close(ok));await fs.writeFile(new URL('thorium-lifecycle-pi-live.json',import.meta.url),JSON.stringify(report,null,2));}
console.log(JSON.stringify(report));if(!report.pass)process.exitCode=1;
