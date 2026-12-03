import fs from 'node:fs/promises';
import path from 'node:path';
import {createRequire} from 'node:module';
import {createInterface} from 'node:readline';
import {AsyncLocalStorage} from 'node:async_hooks';
import {patchBackgroundBootstrap,patchBackgroundFocusEmulation,patchBackgroundAutomaticSnapshots,patchCompletionWait,patchThoriumToolScope,completionSkipClass} from './background-mcp-patch.mjs';
const scope=new AsyncLocalStorage();
const thorium=process.env.PI_BACKGROUND_BROWSER==='thorium';
globalThis.__piThoriumReadSafety=thorium;
globalThis.__piSkipCompletionWait=()=>thorium&&scope.getStore()?.light===true;
globalThis.__piSuppressSnapshot=()=>thorium&&scope.getStore()?.meta?.['pi/summary']===true;
globalThis.__piActionSnapshot=()=>thorium&&scope.getStore()?.meta?.['pi/action-snapshot']===true;
async function releaseBatchDocuments(page) {
  const handles=[page.__piBatchDoc,...page.__piBatchFrames?.values()||[]].filter(Boolean);
  page.__piBatchDoc=null;page.__piBatchFrames=null;page.__piBatchId=null;page.__piBatchHref=null;
  await Promise.allSettled(handles.map(handle=>handle.dispose()));
}
globalThis.__piFinishTool=async(context,response)=>{
  if(!thorium)return;
  const meta=scope.getStore()?.meta||{},tab=context.currentTab();
  if(tab&&(meta['pi/batch-final']||response?.isError||!meta['pi/batch']))await releaseBatchDocuments(tab.page);
};
globalThis.__piBeforeTool=async context=>{
  if(!thorium)return;
  const meta=scope.getStore()?.meta||{},deadline=meta['pi/deadline'];
  if(deadline&&Date.now()>=deadline)throw Error('PI_DEADLINE: action did not start');
  const batch=meta['pi/batch'];
  if(!batch&&!deadline)return;
  const tab=await context.ensureTab(),page=tab.page;
  if(deadline){const left=deadline-Date.now();if(left<=0)throw Error('PI_DEADLINE: target preparation exhausted deadline');page.setDefaultTimeout(left);page.setDefaultNavigationTimeout(left);for(const options of [tab.actionTimeoutOptions,tab.navigationTimeoutOptions,tab.expectTimeoutOptions])if(options)options.timeout=left;}
  if(!batch)return;
  if(page.__piBatchId!==batch) {
    await releaseBatchDocuments(page);
    page.__piBatchId=batch;
  }
  if(!page.__piBatchDoc){page.__piBatchDoc=await page.evaluateHandle(()=>document);page.__piBatchHref=page.url();}
  if(!page.__piBatchFrames){page.__piBatchFrames=new Map();for(const frame of page.frames())if(frame!==page.mainFrame())page.__piBatchFrames.set(frame,await frame.evaluateHandle(()=>document));}
  let same=false;
  try{same=page.url()===page.__piBatchHref&&await page.__piBatchDoc.evaluate(d=>d===document);}catch{}
  if(!same)throw Object.assign(Error('PI_BATCH_CHANGED: document changed; next action not executed'),{code:'PI_BATCH_CHANGED'});
};
globalThis.__piAfterTool=async(context,response)=>{
  if(!thorium)return;
  const meta=scope.getStore()?.meta||{};
  if(meta['pi/action-snapshot'])response.setIncludeSnapshot();
  if(meta['pi/batch']&&meta['pi/navigation']) {
    const page=context.currentTabOrDie().page;
    await page.__piBatchDoc?.dispose().catch(()=>{});
    page.__piBatchDoc=await page.evaluateHandle(()=>document);page.__piBatchHref=page.url();
    for(const doc of page.__piBatchFrames?.values()||[])await doc.dispose().catch(()=>{});
    page.__piBatchFrames=null;
  }
};
import {backgroundConfig} from './vendor/playwright-extension/pi-background-config.mjs';
const [bundle,outputDir]=process.argv.slice(2);
const token=process.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN;
globalThis.__piRedactOutput=text=>String(text).replaceAll(token||'__missing_token__','<redacted>');
const log=message=>console.error('[pi-background] '+String(message).replaceAll(token||'__missing_token__','<redacted>'));
let closing=false;
const invitations=new Set();
async function cancelInvitations(){closing=true;const headers={Authorization:'Bearer '+token,'Content-Type':'application/json'};await Promise.allSettled([...invitations].map(id=>fetch(backgroundConfig.baseUrl+'/ticket/'+id+'/cancel',{method:'POST',headers,body:'{}',signal:AbortSignal.timeout(3000)})));}
globalThis.__piOpenBackgroundExtension=async url=>{
  if(closing)throw Error('Worker closed before invitation');
  const headers={Authorization:'Bearer '+token,'Content-Type':'application/json'};
  const response=await fetch(backgroundConfig.baseUrl+'/connect',{method:'POST',headers,body:JSON.stringify({url}),signal:AbortSignal.timeout(3000)});
  if(!response.ok)throw new Error(`Background bootstrap rejected invitation (${response.status})`);
  const {id}=await response.json();
  invitations.add(id);if(closing){await cancelInvitations();throw Error('Worker closed during invitation');}
  log('background invitation queued '+id);
  for(let attempt=0;attempt<50;attempt++){
    await new Promise(resolve=>setTimeout(resolve,300));
    if(closing)throw Error('Worker closed while waiting for invitation');
    const state=await fetch(backgroundConfig.baseUrl+'/ticket/'+id,{headers,signal:AbortSignal.timeout(2000)});
    if(!state.ok)throw new Error('Background invitation disappeared');
    const result=await state.json();
    if(result.status==='opened'){invitations.delete(id);log('background tab ready '+result.tabId);return;}
    if(result.status==='failed'||result.status==='cancelled')throw new Error(result.error||'Extension rejected background connection');
  }
  throw new Error('Background extension did not accept the invitation; no foreground fallback was attempted');
};
try {
  const base=patchBackgroundFocusEmulation(patchBackgroundBootstrap(await fs.readFile(bundle,'utf8')));
  const source=thorium?patchBackgroundAutomaticSnapshots(patchThoriumToolScope(patchCompletionWait(base))):patchBackgroundAutomaticSnapshots(base);
  log(source===base?'snapshot optimization unavailable for this Playwright layout; using official behavior':'large automatic snapshots are skipped; explicit snapshots remain available');
  log('standard page focus emulation restored for the fixed target; no foreground activation');
  const module={exports:{}};
  // Evaluate the trusted, installed Apache-licensed bundle with its original module paths.
  // No dependency files are overwritten, and no browser process is launched by this entrypoint.
  new Function('require','module','exports','__filename','__dirname',source)(createRequire(bundle),module,module.exports,bundle,path.dirname(bundle));
  const server=await module.exports.tools.createConnection({extension:true,sharedBrowserContext:true,outputDir});
  const transport={
    async start(){this.reader=createInterface({input:process.stdin,crlfDelay:Infinity});this.reader.on('line',line=>{if(!line.trim())return;try{const message=JSON.parse(line);scope.run({light:completionSkipClass(message),meta:message.params?._meta},()=>this.onmessage?.(message));}catch(error){this.onerror?.(error);}});this.reader.on('close',async()=>{if(thorium)await cancelInvitations();this.onclose?.();if(thorium){await globalThis.__piBackendClosed;process.exit(0);}});},
    send(message){return new Promise((resolve,reject)=>process.stdout.write(JSON.stringify(message)+'\n',error=>error?reject(error):resolve()));},
    async close(){this.reader?.close();},
  };
  await server.connect(transport);
  log('official MCP loaded with background-only bootstrap');
}catch(error){log('startup-failed: '+error.stack);process.exitCode=1;}
