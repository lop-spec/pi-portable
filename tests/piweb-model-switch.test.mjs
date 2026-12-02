import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import path from 'node:path';import vm from 'node:vm';import {fileURLToPath} from 'node:url';import {stripTypeScriptTypes} from 'node:module';import {integrate} from '../tools/patch-piweb-source.mjs';
const source=process.env.PIWEB_SOURCE||fileURLToPath(new URL('../upstream',import.meta.url));
const stateFile=path.join(source,'.pi-portable-overlay.json');
const manifest=fs.existsSync(stateFile)?JSON.parse(fs.readFileSync(stateFile,'utf8')):{files:{}};
const read=name=>{const r=manifest.files[name];if(r&&!r.backup)throw Object.assign(Error(name),{code:'ENOENT'});return fs.readFileSync(r?.backup||path.join(source,name),'utf8');};
const files=integrate(read),hook=files.get('hooks/useAgentSession.ts');
function callback(name,next){const start=hook.indexOf(`  const ${name} = useCallback`),end=hook.indexOf(`  const ${next}`,start);assert.ok(start>=0&&end>start);return stripTypeScriptTypes(hook.slice(start,end).replace(/const (\w+) =/,'globalThis.$1 ='),{mode:'transform'});}
test('successful switch applies the canonical model, thinking and leaf without loading full history',async()=>{
 const events=[];const context={useCallback:fn=>fn,syncLiveModel:()=>{},stopBarriersRef:{current:new Map()},agentRunningRef:{current:false},bashRunningRef:{current:false},modelSwitchPendingRef:{current:false},isNew:false,sessionIdRef:{current:'session'},currentModelOverride:null,
  addNotice:n=>events.push(['notice',n]),ensureNewSession:()=>{throw Error('must not create session')},setNewSessionModel:()=>{},setCurrentModelOverride:x=>events.push(['override',x]),setModelSwitching:x=>events.push(['busy',x]),setLiveModel:x=>events.push(['model',x]),setLiveThinkingLevel:x=>events.push(['thinking',x]),setActiveLeafId:x=>events.push(['leaf',x]),
  asConcreteThinkingLevel:x=>x,sendAgentCommand:async(s,c)=>{events.push(['command',s,c]);return {provider:c.provider,id:c.modelId,thinkingLevel:'high',activeLeafId:'changed-leaf'};},loadSession:()=>{throw Error('full-history reload makes model switching slow')},console};
 vm.createContext(context);vm.runInContext(callback('handleModelChange','handleCompact'),context);
 await context.handleModelChange('openai-codex','gpt-6.1-sol');
 assert.equal(events.filter(e=>e[0]==='command').length,1);assert.ok(events.some(e=>e[0]==='thinking'&&e[1]==='high'));assert.ok(events.some(e=>e[0]==='leaf'&&e[1]==='changed-leaf'));assert.equal(context.modelSwitchPendingRef.current,false);assert.deepEqual(events.at(-1),['busy',false]);
});
test('failed catalog refresh does not replace the previous selectable models with an empty list',async()=>{
 const writes=[];const context={useCallback:fn=>fn,useEffect:()=>{},newSessionCwd:'C:/workspace',session:null,isNew:true,setModelsLoading:x=>writes.push(['loading',x]),fetch:async()=>({ok:true,json:async()=>({models:{},modelList:[],modelError:'catalog unavailable'})}),setModelError:x=>writes.push(['error',x]),setModelNames:()=>{throw Error('must retain old models')},setModelList:()=>{throw Error('must retain old models')},DOMException,Error};
 vm.createContext(context);vm.runInContext(callback('loadModels','handleBuiltinSlashCommand').split('  useEffect')[0],context);
 await assert.rejects(context.loadModels(new AbortController().signal),/catalog unavailable/);assert.equal(writes.at(-1)[1],false);assert.ok(writes.some(x=>x[0]==='error'));
});
test('loading and error are not falsely rendered as no available models',()=>{
 const selector=files.get('components/ModelSelector.tsx');assert.match(selector,/loading \? "加载模型中…" : error \? "模型加载失败，重新打开重试"/);
 assert.match(files.get('components/ChatInput.tsx'),/loading=\{modelsLoading\}/);assert.match(files.get('lib/rpc-manager.ts'),/activeLeafId: this.inner.sessionManager.getLeafId\(\)/);
});
