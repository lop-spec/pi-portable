import fs from 'node:fs/promises';
import assert from 'node:assert/strict';
import http from 'node:http';
import {createHash} from 'node:crypto';
import {ExtensionBrowserRuntime} from '../src/browser-agent/extension-runtime.mjs';
import {brokerRequest} from '../src/browser-agent/background-client.mjs';
const phase=process.argv[2];assert(['before','after'].includes(phase));
const r=new ExtensionBrowserRuntime({dataRoot:'C:/Users/lop/AppData/Roaming/PiWebDesktop/runtime-data'});assert.equal(r.browser.id,'thorium');
const s=http.createServer((req,res)=>{res.setHeader('Content-Type','text/html');res.end('<!doctype html><title>Owned wait fixture</title><button id="ready">Ready</button>');});
await new Promise(resolve=>s.listen(0,'127.0.0.1',resolve));
const url=`http://127.0.0.1:${s.address().port}/`;
const report={phase,at:new Date().toISOString(),checks:[],patchFileSha256:createHash('sha256').update(await fs.readFile(new URL('../src/browser-agent/background-mcp-patch.mjs',import.meta.url))).digest('hex')};
const text=res=>res.content.filter(x=>x.type==='text').map(x=>x.text).join('\n');
const assertSnapshot=res=>assert.match(text(res),/### Snapshot\b/);
try {
  const {token}=JSON.parse(await fs.readFile(r.authFile,'utf8'));
  const health=await brokerRequest('/health',token,{},r.brokerUrl);
  assert(health.pollAgeMs!==null&&health.pollAgeMs<6000,'No live extension; do not start browser');
  await r.execute({action:'goto',url});
  const handshake=text(await r.call('browser_run_code',{code:"async page=>page.evaluate('/* pi-extension-build-v1 */ 0')"})).match(/### Result\s*\n([^\n]+)/)?.[1];
  report.extension=JSON.parse(JSON.parse(handshake));
  assert.equal(report.extension.leaseOpen,true);
  const positive=await r.execute({action:'wait',milliseconds:150});assert.match(text(positive),/Waited for 0\.15/);report.checks.push('positive-delay');
  const zero={action:'wait',milliseconds:0};
  if(phase==='before') {
    await assert.rejects(r.execute(zero),/Either time, text or textGone/);report.checks.push('valid-zero-rejected');
    const result=await r.execute({action:'batch',steps:[zero,{action:'eval',expression:'document.title'}]});assert.equal(result.isError,true);assert.equal(result.details.notRun,1);report.checks.push('valid-zero-stops-batch');
  } else {
    const standalone=await r.execute(zero);assert.match(text(standalone),/Waited for 0/);assertSnapshot(standalone);report.loadedHostCodeSha256=standalone.details.runtimeCodeSha256;report.checks.push('zero-delay-and-snapshot');
    const result=await r.execute({action:'batch',steps:[zero,{action:'eval',expression:'document.title'}]});assert.equal(result.isError,false);assert.equal(result.details.executed,2);assert.match(text(result),/Owned wait fixture/);report.checks.push('zero-delay-does-not-stop-batch');
  }
  const element=await r.execute({action:'wait',selector:'#ready'});assertSnapshot(element);report.checks.push('element-wait');
  report.pass=true;
} catch(e) {report.pass=false;report.error=e.message;}
finally {
  try{await r.execute({action:'close_tab'});}finally{report.detach=await r.detach();s.closeAllConnections();await new Promise(resolve=>s.close(resolve));await fs.writeFile(new URL(`thorium-zero-wait-${phase}-check.json`,import.meta.url),JSON.stringify(report,null,2));}
}
console.log(JSON.stringify(report));if(!report.pass)process.exitCode=1;
