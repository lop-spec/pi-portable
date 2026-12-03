// Offline only: no browser process, extension connection, credentials, or native CDP.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import {test} from 'node:test';
import {createHash} from 'node:crypto';
const hash=url=>createHash('sha256').update(url).digest('hex');
import * as stores from './vendor/playwright-extension/pi-background-tab.mjs';

function event() {
  const listeners = new Set();
  return {clear:()=>listeners.clear(),addListener:f=>listeners.add(f),removeListener:f=>listeners.delete(f),fire:(...args)=>{for(const f of [...listeners])f(...args);}};
}
function fixture(saved, initial = []) {
  const tabs = new Map(initial.map(tab=>[tab.id,{windowId:1,active:false,pinned:true,url:'about:blank',...tab}]));
  const attached = new Set(), calls = [], sockets = [];
  let value = structuredClone(saved), next = 100, failWrite = false, failTargets = false;
  const storage = {get:async()=>structuredClone(value),set:async v=>{if(failWrite)throw new Error('storage unavailable');value=structuredClone(v);}};
  const api = {
    runtime:{getURL:p=>'chrome-extension://fixture/'+p,onMessage:event()},
    tabs:{onUpdated:event(),onRemoved:event(),onCreated:event(),onActivated:event(),
      query:async filter=>[...tabs.values()].filter(t=>!filter?.url||t.url.startsWith(filter.url.replace(/\*$/,''))).map(t=>({...t})),
      get:async id=>{if(!tabs.has(id))throw new Error('No tab with id '+id);return {...tabs.get(id)};},
      create:async opts=>{calls.push(['create',opts]);const tab={id:next++,status:'complete',...opts};tabs.set(tab.id,tab);return {...tab};},
      update:async(id,opts)=>{calls.push(['update',id,opts]);Object.assign(tabs.get(id),opts);api.tabs.onUpdated.fire(id,opts,{...tabs.get(id)});return {...tabs.get(id)};},
      remove:async id=>{calls.push(['remove',id]);tabs.delete(id);api.tabs.onRemoved.fire(id);},
    },
    windows:{getAll:async()=>[{id:1,focused:true}]},
    tabGroups:{query:async()=>[]},
    action:{setBadgeText:async()=>{},setTitle:async()=>{},setBadgeBackgroundColor:async()=>{}},
    debugger:{onEvent:event(),onDetach:event(),
      getTargets:async()=>{if(failTargets)throw new Error('targets unavailable');return [...attached].map(tabId=>({tabId,attached:true}));},
      attach:async target=>{calls.push(['attach',target]);attached.add(target.tabId);},
      detach:async target=>{calls.push(['detach',target]);attached.delete(target.tabId);},
      sendCommand:async(...args)=>{calls.push(['command',...args]);return {};},
    },
  };
  class Socket {
    static OPEN = 1;
    constructor(url) {this.url=url;this.readyState=1;this.sent=[];sockets.push(this);queueMicrotask(()=>url.includes('fail')?this.onerror?.():this.onopen?.());}
    send(value){this.sent.push(JSON.parse(value));}
    close(){this.readyState=3;this.onclose?.();}
  }
  return {api,storage,tabs,attached,calls,sockets,Socket,
    get saved(){return value;},set failWrite(v){failWrite=v;},set failTargets(v){failTargets=v;},
    pool:()=>stores.createFixedTabPool(api,storage),
  };
}
async function extension(f) {
  let source = await fs.readFile(new URL('./vendor/playwright-extension/lib/background.mjs',import.meta.url),'utf8');
  source=source.replace(/^import .*;\r?\n/gm,'').replace('new PlaywrightExtension();','globalThis.fixtureClasses = {PlaywrightExtension,RelayConnection,ConnectedTabGroup};');
  const context=vm.createContext({chrome:f.api,WebSocket:f.Socket,console,setTimeout,clearTimeout,createFixedTabPool:()=>f.pool(),createFixedTabStore:()=>stores.createFixedTabStore(f.api,f.storage),retireConnectionPages:id=>stores.retireConnectionPages(id,f.api),startBackgroundService:()=>{}});
  vm.runInContext(source,context);
  return context.fixtureClasses;
}
const settle = () => new Promise(resolve=>setImmediate(resolve));

test('pool contract exists',()=>assert.equal(typeof stores.createFixedTabPool,'function'));
test('fresh Chromium tab commits its initial blank page before the lease baseline',async()=>{
  const f=fixture(null),p=f.pool(),create=f.api.tabs.create;
  f.api.tabs.create=async options=>{
    const tab=await create({...options,url:''});
    const live=f.tabs.get(tab.id);
    Object.assign(live,{pendingUrl:'about:blank',status:'loading'});
    setTimeout(()=>{
      Object.assign(live,{url:'about:blank',pendingUrl:undefined,status:'complete'});
      f.api.tabs.onUpdated.fire(tab.id,{url:'about:blank'},live);
    },5);
    return {...live};
  };
  assert.equal((await p.acquire('A')).url,'about:blank');
});
test('a newly created tab that starts a different navigation is not leased or cleared',async()=>{
  const f=fixture(null),p=f.pool(),create=f.api.tabs.create;
  f.api.tabs.create=async options=>({...await create({...options,url:''}),pendingUrl:'https://example.test/',status:'loading'});
  await assert.rejects(p.acquire('A'),/changed before its blank page committed/);
  assert.deepEqual(f.calls.map(c=>c[0]),['create']);
});
test('migrates and reuses the idle owned tab, never an ordinary user tab',async()=>{
  const f=fixture(7,[{id:7},{id:8}]),p=f.pool();
  assert.equal((await p.acquire('A')).id,7);
  assert.deepEqual(f.saved,{version:2,tabIds:[7],origins:{7:'about:blank'},urlHashes:{7:hash('about:blank')}});
  assert.equal(f.calls.length,0);
});
test('a pooled tab that someone else navigated while idle is abandoned untouched',async()=>{
  const f=fixture({version:2,tabIds:[7,8],origins:{7:'https://chatgpt.com',8:'https://chatgpt.com'},urlHashes:{7:hash('https://chatgpt.com/c/1'),8:hash('https://chatgpt.com/?temporary-chat=true')}},[{id:7,url:'https://zq7zwf7c9ls.feishu.cn/ai/projects'},{id:8,url:'https://chatgpt.com/?temporary-chat=true'}]);
  const a=await f.pool().acquire('A');
  assert.equal(a.id,8,'the tab still on its released origin is reused');
  assert.deepEqual(f.saved.tabIds,[8],'the navigated tab is no longer a pool identity');
  assert.equal(f.calls.filter(c=>c[1]===7).length,0,'the navigated tab is never updated, cleared or closed');
  assert.equal(f.tabs.get(7).url,'https://zq7zwf7c9ls.feishu.cn/ai/projects');
});
test('an owned tab with no origin record on an ordinary page is abandoned, blank ones stay usable',async()=>{
  const f=fixture({version:2,tabIds:[7,8]},[{id:7,url:'https://example.test/'},{id:8}]);
  assert.equal((await f.pool().acquire('A')).id,8);
  assert.deepEqual(f.saved.tabIds,[8]);
  assert.equal(f.calls.filter(c=>c[1]===7).length,0);
});
test('release records the origin and a reloaded pool reuses the same-origin tab',async()=>{
  const f=fixture({version:2,tabIds:[7]},[{id:7}]),p=f.pool();
  assert.equal((await p.acquire('A')).id,7);
  navigate(f,7,'https://chatgpt.com/c/abc');
  assert.equal(await p.release('A'),true);
  assert.equal((await p.acquire('B')).id,7,'same pool instance sees the record');
  assert.equal(f.saved.origins[7],'https://chatgpt.com');
  await p.release('B');await settle();
  assert.equal((await f.pool().acquire('C')).id,7,'a fresh pool instance (worker reload) trusts the persisted record');
  f.tabs.get(7).url='https://auth.openai.com/login';
  assert.notEqual((await f.pool().acquire('D')).id,7,'an origin change after the record is foreign');
});
test('a discarded pooled tab is skipped but not abandoned',async()=>{
  const f=fixture({version:2,tabIds:[7]},[{id:7,discarded:true}]);
  assert.notEqual((await f.pool().acquire('A')).id,7);
  assert.ok(f.saved.tabIds.includes(7));
});
test('parallel clients get different background tabs, release permits reuse',async()=>{
  const f=fixture(7,[{id:7}]),p=f.pool();
  const [a,b,c]=await Promise.all(['A','B','C'].map(id=>p.acquire(id)));
  assert.equal(new Set([a.id,b.id,c.id]).size,3);
  assert.equal(f.calls.filter(c=>c[0]==='create').length,2);
  for(const call of f.calls.filter(c=>c[0]==='create'))assert.equal(call[1].active,false);
  assert.equal(await p.release('unknown'),false);
  assert.equal(await p.release('A'),true);
  assert.equal((await p.acquire('D')).id,a.id);
  assert.equal((await p.acquire('B')).id,b.id);
});
test('does not reuse a managed tab the user is viewing',async()=>{
  const f=fixture(7,[{id:7,active:true}]),p=f.pool();
  assert.notEqual((await p.acquire('A')).id,7);
  assert.equal(f.tabs.get(7).active,true);
  assert.equal(f.calls.filter(c=>c[0]==='update'&&c[1]===7).length,0);
});
test('does not reuse a tab still attached to another debugger after worker reload',async()=>{
  const f=fixture(7,[{id:7}]);f.attached.add(7);
  assert.notEqual((await f.pool().acquire('A')).id,7);
});
test('reloaded pool reuses persistent idle entries before creating anything',async()=>{
  const f=fixture({version:2,tabIds:[7,8]},[{id:7,active:true},{id:8},{id:9}]);
  assert.equal((await f.pool().acquire('A')).id,8);
  assert.equal(f.calls.length,0);
});
test('a closed managed tab is pruned without adopting an unrelated user tab',async()=>{
  const f=fixture({version:2,tabIds:[7,8]},[{id:8},{id:9}]);
  assert.equal((await f.pool().acquire('A')).id,8);
  assert.deepEqual(f.saved.tabIds,[8]);
});
test('uncertain debugger state fails closed and does not create a tab',async()=>{
  const f=fixture(7,[{id:7}]);f.failTargets=true;
  await assert.rejects(f.pool().acquire('A'),/targets unavailable/);
  assert.equal(f.calls.length,0);
});
test('storage write failure does not leak a lease or repeatedly create new tabs',async()=>{
  const f=fixture(),p=f.pool();f.failWrite=true;
  await assert.rejects(p.acquire('A'),/storage unavailable/);
  const created=f.calls.filter(c=>c[0]==='create').length;
  f.failWrite=false;
  const a=await p.acquire('A');
  assert.ok(f.saved.tabIds.includes(a.id));
  assert.ok(f.calls.filter(c=>c[0]==='create').length<=Math.max(1,created));
});
test('no normal window means no browser/window is launched',async()=>{
  const f=fixture();f.api.windows.getAll=async()=>[];
  await assert.rejects(f.pool().acquire('A'),/No existing normal/);
  assert.equal(f.calls.length,0);
});
test('corrupt identity data is not overwritten or silently treated as an empty pool',async()=>{
  const f=fixture({version:99,tabIds:[7]});
  await assert.rejects(f.pool().acquire('A'),/identity/i);
  assert.deepEqual(f.saved,{version:99,tabIds:[7]});
  assert.equal(f.calls.length,0);
});
test('legacy single-tab implementation cannot overwrite the new pool identity',async()=>{
  const f=fixture({version:2,tabIds:[7]},[{id:7}]);
  await assert.rejects(stores.createFixedTabStore(f.api,f.storage).ensure(),/reload/i);
  assert.deepEqual(f.saved,{version:2,tabIds:[7]});
});
test('extension permits simultaneous clients without sharing their tab',async()=>{
  const f=fixture(7,[{id:7}]),{PlaywrightExtension}=await extension(f),e=new PlaywrightExtension();
  const [a,b]=await Promise.all(['A','B'].map(id=>e._connectBackground({relayUrl:'ws://127.0.0.1/'+id,clientName:id})));
  assert.notEqual(a.tabId,b.tabId);
  assert.equal(e._connections.size,2);
  for(const g of [...e._connections.values()])await g.close('test complete');
  assert.equal(e._connections.size,0);
});
test('duplicate invitation for an active relay is idempotent',async()=>{
  const f=fixture(7,[{id:7}]),{PlaywrightExtension}=await extension(f),e=new PlaywrightExtension();
  const invitation={relayUrl:'ws://127.0.0.1/A',clientName:'A'};
  const [a,b]=await Promise.all([e._connectBackground(invitation),e._connectBackground(invitation)]);
  assert.equal(a.tabId,b.tabId);
  assert.equal(f.sockets.length,1);
  for(const g of [...e._connections.values()])await g.close('test complete');
});
test('failed relay connection releases its claim for the next client',async()=>{
  const f=fixture(7,[{id:7}]),{PlaywrightExtension}=await extension(f),e=new PlaywrightExtension();
  await assert.rejects(e._connectBackground({relayUrl:'ws://127.0.0.1/fail'}),/relay|WebSocket/i);
  const a=await e._connectBackground({relayUrl:'ws://127.0.0.1/A'});
  assert.equal(a.tabId,7);
  assert.equal(f.sockets[0].readyState,3);
  for(const g of [...e._connections.values()])await g.close('test complete');
});
test('debugger commands cannot attach, detach, or navigate another client tab',async()=>{
  const f=fixture(7,[{id:7}]),{PlaywrightExtension}=await extension(f),e=new PlaywrightExtension();
  const a=await e._connectBackground({relayUrl:'ws://127.0.0.1/A'});
  const g=[...e._connections.values()][0],c=g._connection;
  for(const method of ['chrome.debugger.attach','chrome.debugger.detach','chrome.debugger.sendCommand'])
    await assert.rejects(c._handleCommand({method,params:[{tabId:a.tabId+1},'Page.navigate',{}]}),/owned|leased/i);
  await c._handleCommand({method:'chrome.debugger.attach',params:[{tabId:a.tabId},'1.3']});
  assert.ok(f.attached.has(a.tabId));
  await g.close('test complete');
});
test('disconnect keeps a tab reserved until debugger detach has finished',async()=>{
  const f=fixture(7,[{id:7}]),{PlaywrightExtension}=await extension(f),e=new PlaywrightExtension();
  const a=await e._connectBackground({relayUrl:'ws://127.0.0.1/A'});
  const g=[...e._connections.values()][0];
  await g._connection._handleCommand({method:'chrome.debugger.attach',params:[{tabId:a.tabId},'1.3']});
  let finish;
  f.api.debugger.detach=()=>new Promise(resolve=>{finish=()=>{f.attached.delete(a.tabId);resolve();};});
  const closing=g.close('test complete');await settle();
  assert.equal(e._connections.size,1);
  const b=await e._connectBackground({relayUrl:'ws://127.0.0.1/B'});
  assert.notEqual(a.tabId,b.tabId);
  finish();await closing;
  const c=await e._connectBackground({relayUrl:'ws://127.0.0.1/C'});
  assert.equal(c.tabId,a.tabId);
  for(const group of [...e._connections.values()])await group.close('test complete');
});
test('closed connections cannot issue commands after their lease is released',async()=>{
  const f=fixture(7,[{id:7}]),{PlaywrightExtension}=await extension(f),e=new PlaywrightExtension();
  await e._connectBackground({relayUrl:'ws://127.0.0.1/A'});
  const g=[...e._connections.values()][0];await g.close('test complete');
  await assert.rejects(g._connection._handleCommand({method:'chrome.debugger.attach',params:[{tabId:7},'1.3']}),/closed/i);
});
test('an attach still in flight at disconnect is drained before lease release',async()=>{
  const f=fixture(7,[{id:7}]),{PlaywrightExtension}=await extension(f),e=new PlaywrightExtension();
  await e._connectBackground({relayUrl:'ws://127.0.0.1/A'});
  const g=[...e._connections.values()][0];
  let finish;
  f.api.debugger.attach=()=>new Promise(resolve=>{finish=()=>{f.attached.add(7);resolve();};});
  const attaching=g._connection._handleCommand({method:'chrome.debugger.attach',params:[{tabId:7},'1.3']});
  const rejected=assert.rejects(attaching,/closed/i);await settle();
  const closing=g.close('test complete');await settle();
  assert.equal(e._connections.size,1);
  const b=await e._connectBackground({relayUrl:'ws://127.0.0.1/B'});
  assert.notEqual(b.tabId,7);
  finish();await rejected;await closing;
  assert.equal(f.attached.has(7),false);
  for(const group of [...e._connections.values()])await group.close('test complete');
});
test('a failed detach does not make an attached tab reusable',async()=>{
  const f=fixture(7,[{id:7}]),{PlaywrightExtension}=await extension(f),e=new PlaywrightExtension();
  await e._connectBackground({relayUrl:'ws://127.0.0.1/A'});
  const g=[...e._connections.values()][0];
  await g._connection._handleCommand({method:'chrome.debugger.attach',params:[{tabId:7},'1.3']});
  f.api.debugger.detach=async()=>{throw new Error('detach failed');};
  await g.close('test complete');
  const b=await e._connectBackground({relayUrl:'ws://127.0.0.1/B'});
  assert.notEqual(b.tabId,7);
  for(const group of [...e._connections.values()])await group.close('test complete');
});
test('events from one client are never delivered to another client',async()=>{
  const f=fixture(7,[{id:7}]),{PlaywrightExtension}=await extension(f),e=new PlaywrightExtension();
  const a=await e._connectBackground({relayUrl:'ws://127.0.0.1/A'});
  const b=await e._connectBackground({relayUrl:'ws://127.0.0.1/B'});
  const groups=[...e._connections.values()];
  for(const [i,id] of [a.tabId,b.tabId].entries())await groups[i]._connection._handleCommand({method:'chrome.debugger.attach',params:[{tabId:id},'1.3']});
  for(const socket of f.sockets)socket.sent.length=0;
  f.api.debugger.onEvent.fire({tabId:a.tabId},'Runtime.consoleAPICalled',{type:'log'});
  assert.equal(f.sockets[0].sent.length,1);
  assert.equal(f.sockets[1].sent.length,0);
  for(const group of groups)await group.close('test complete');
});
test('a user activation during allocation refuses takeover and is recoverable',async()=>{
  const f=fixture(7,[{id:7}]),p=f.pool(),get=f.api.tabs.get;
  f.api.tabs.get=async id=>{f.tabs.get(id).active=true;return get(id);};
  await assert.rejects(p.acquire('A'),/user-active/);
  f.api.tabs.get=get;
  assert.notEqual((await p.acquire('B')).id,7);
});
test('client tab lifecycle and foreground commands stay restricted',async()=>{
  const f=fixture(7,[{id:7}]),{PlaywrightExtension}=await extension(f),e=new PlaywrightExtension();
  await e._connectBackground({relayUrl:'ws://127.0.0.1/A'});
  const g=[...e._connections.values()][0],c=g._connection;
  for(const method of ['chrome.tabs.create','chrome.tabs.remove'])await assert.rejects(c._handleCommand({method,params:[]}),/fixed.tab/i);
  for(const command of ['Target.createTarget','Target.closeTarget','Page.close'])await assert.rejects(c._handleCommand({method:'chrome.debugger.sendCommand',params:[{tabId:7},command,{}]}),/fixed.tab/i);
  await c._handleCommand({method:'chrome.debugger.sendCommand',params:[{tabId:7},'Page.bringToFront',{}]});
  assert.equal(f.calls.filter(c=>c[0]==='command').length,0);
  await g.close('test complete');
});

test('explicit handoff brings only the live owned tab forward; ordinary foreground calls remain blocked',async()=>{
  const f=fixture(7,[{id:7},{id:8,active:true}]);
  const window={id:1,state:'maximized',focused:false};
  f.api.windows.get=async()=>({...window});
  f.api.windows.update=async(id,opts)=>{f.calls.push(['window',id,opts]);Object.assign(window,opts);};
  const {PlaywrightExtension}=await extension(f),e=new PlaywrightExtension();
  await e._connectBackground({relayUrl:'ws://127.0.0.1/A'});
  const g=[...e._connections.values()][0],c=g._connection;
  const tabId=c._ownedTabId;
  await c._handleCommand({method:'chrome.debugger.attach',params:[{tabId},'1.3']});
  const request=id=>({method:'chrome.debugger.sendCommand',params:[{tabId:id},'Runtime.callFunctionOn',{returnByValue:true,arguments:[{}, {}, {}, {value:'/* pi-explicit-handoff-v1 */ 0'}]}]});
  await assert.rejects(c._handleCommand(request(8)),/owned tab/);
  await c._handleCommand({method:'chrome.debugger.sendCommand',params:[{tabId},'Target.activateTarget',{}]});
  assert.equal(f.calls.some(c=>c[0]==='update'||c[0]==='window'),false);
  const ack=await c._handleCommand(request(tabId));
  assert.equal(ack.result.value,'pi-thorium-handoff-confirmed');
  assert.deepEqual(f.calls.filter(c=>c[0]==='update'||c[0]==='window').map(c=>JSON.stringify(c)),[JSON.stringify(['update',7,{active:true}]),JSON.stringify(['window',1,{focused:true}])]);
  await g.close('test complete');
});

test('a quiet daily lease is never frozen and a hung evaluation cannot block release',async()=>{
  const f=fixture(7,[{id:7,url:'https://example.test/',status:'complete'}]);
  const {RelayConnection}=await extension(f),c=new RelayConnection(new f.Socket('ws://127.0.0.1/lifecycle'));
  c.setOwnedTab(7);const target={tabId:7};
  await c._handleCommand({method:'chrome.debugger.attach',params:[target,'1.3']});
  let finish;f.api.debugger.sendCommand=()=>new Promise(r=>{finish=r;});
  const pending=c._handleCommand({method:'chrome.debugger.sendCommand',params:[target,'Runtime.evaluate',{expression:'new Promise(()=>{})'}]});
  await settle();let closed=false;const closing=c.close('test complete').then(()=>{closed=true;});await settle();
  assert.equal(closed,true,'Detach must cancel page work, not wait for it');assert.equal(f.attached.has(7),false);
  assert.equal(f.calls.some(x=>x[2]==='Page.setWebLifecycleState'),false);
  finish({});await pending;await closing;
});

test('an active user tab, and a connection without a daily idle policy, are never frozen',async()=>{
  const f=fixture(null,[{id:7,url:'https://example.test/',status:'complete',active:true},{id:8,url:'https://chatgpt.com',status:'complete'}]);
  const {RelayConnection}=await extension(f);
  const a=new RelayConnection(new f.Socket('ws://127.0.0.1/user')),b=new RelayConnection(new f.Socket('ws://127.0.0.1/model'));
  a.setOwnedTab(7);b.setOwnedTab(8);
  await assert.rejects(a._handleCommand({method:'chrome.debugger.attach',params:[{tabId:7},'1.3']}),/active/);
  await b._handleCommand({method:'chrome.debugger.attach',params:[{tabId:8},'1.3']});
  await new Promise(r=>setTimeout(r,30));
  assert.equal(f.calls.some(c=>c[2]==='Page.setWebLifecycleState'),false);
  await Promise.all([a.close('test complete'),b.close('test complete')]);
});

// Pin-policy tests use only this fake Chrome API: no real tab mutation is possible.
const modelOrigins = ['https://chatgpt.com','https://aistudio.google.com','https://aistudio.xiaomimimo.com','https://chat.qwen.ai','https://www.kimi.com','https://studio.stepfun.com','https://chat.deepseek.com','https://chat.z.ai','https://aily.feishu.cn'];
for (const origin of modelOrigins) test('exact model origin allowed: '+origin,()=>{
  assert.equal(stores.isModelTabUrl(origin+'/conversation?q=1#fragment'),true);
});
for (const url of ['http://chatgpt.com','https://chatgpt.com.evil.test','https://evilchatgpt.com','https://auth.openai.com/login','https://accounts.google.com','https://tenant.feishu.cn/ai/projects','https://feishu.cn','https://chatgpt.com:8443','https://aily.feishu.cn:444','about:blank','blob:https://chatgpt.com/uuid','https://chatgpt.com@evil.test/','https://chatgpt.com./','not a URL']) test('non-model origin denied: '+url,()=>{
  assert.equal(stores.isModelTabUrl(url),false);
});
function navigate(f,id,url,extra={}) {
  Object.assign(f.tabs.get(id),{url,...extra});
  if (!Object.hasOwn(extra,'pendingUrl')) delete f.tabs.get(id).pendingUrl;
  f.api.tabs.onUpdated.fire(id,{url}, {...f.tabs.get(id)});
}
function onlyPins(f) {
  for (const call of f.calls) {
    assert.equal(call[0],'update');
    assert.deepEqual(Object.keys(call[2]),['pinned']);
    assert.equal(typeof call[2].pinned,'boolean');
  }
}
async function managed(initial={},savedExtra={}) {
  const f=fixture({version:2,tabIds:[7],origins:{7:stores.originOf(initial.pendingUrl || initial.url || 'about:blank')},...savedExtra},[{id:7,pinned:false,...initial}]);
  f.p=f.pool(); await f.p.acquire('A');f.calls.length=0; return f;
}
test('new pool and legacy blank tabs are unpinned; neither ensure nor acquire pins them',async()=>{
  for(const kind of ['pool','legacy']) {
    const f=fixture();
    const t=kind==='pool'?await f.pool().acquire('A'):await stores.createFixedTabStore(f.api,f.storage).ensure();
    assert.equal(t.pinned,false);
    assert.equal(f.calls[0][1].url,'about:blank');assert.equal(f.calls[0][1].active,false);
    assert.equal(f.calls.filter(c=>c[0]==='update').length,0);
  }
});
test('all nine managed model origins pin on navigation and leave only pinned metadata writes',async()=>{
  const f=await managed();
  for(const origin of modelOrigins) {
    navigate(f,7,origin+'/chat');await settle();
    assert.equal(f.tabs.get(7).pinned,true);
    assert.equal(f.saved.modelPinOwners[7],'owned');
    navigate(f,7,'https://example.test/');await settle();
    assert.equal(f.tabs.get(7).pinned,false);
    assert.equal(f.saved.modelPinOwners[7],undefined);
  }
  assert.equal(f.calls.length,18);onlyPins(f);
});
test('managed ordinary pages and about:blank do not pin',async()=>{
  const f=await managed();
  for(const url of ['about:blank','https://example.test','https://auth.openai.com','https://tenant.feishu.cn','https://chatgpt.com:444','http://chatgpt.com','https://chatgpt.com.evil.test']) { navigate(f,7,url);await settle(); }
  assert.equal(f.calls.length,0);assert.equal(f.tabs.get(7).pinned,false);
});
test('policy ownership survives worker replacement and unpins on a later non-model navigation only',async()=>{
  const f=await managed({}, {customField:{keep:42}});
  navigate(f,7,'https://chatgpt.com/c/1');await settle();await f.p.release('A');await settle();
  assert.equal(f.saved.modelPinOwners[7],'owned');
  f.api.tabs.onUpdated.clear();f.p=f.pool();await f.p.acquire('B');
  assert.equal(f.tabs.get(7).pinned,true,'acquire must not change a persisted policy pin');
  navigate(f,7,'https://auth.openai.com/login');await settle();
  assert.equal(f.tabs.get(7).pinned,false);assert.deepEqual(f.saved.customField,{keep:42});onlyPins(f);
});
test('existing manual pins and same-domain non-managed pages are never touched or adopted',async()=>{
  const f=await managed({pinned:true});
  f.tabs.set(8,{id:8,url:'https://chatgpt.com/',pinned:false,active:false});
  f.tabs.set(9,{id:9,url:'https://chatgpt.com/',pinned:true,active:false});
  navigate(f,7,'https://chatgpt.com/c/1');await settle();
  navigate(f,7,'https://example.test/');
  navigate(f,8,'https://chatgpt.com/c/2');navigate(f,9,'https://example.test/');await settle();
  assert.equal(f.calls.length,0);assert.equal(f.tabs.get(7).pinned,true);
  assert.equal(f.tabs.get(8).pinned,false);assert.equal(f.tabs.get(9).pinned,true);
  assert.equal(f.saved.modelPinOwners?.[7],undefined);
});
test('manual unpin and repin relinquishes policy ownership; later navigation does not unpin it',async()=>{
  const f=await managed();navigate(f,7,'https://chatgpt.com/');await settle();
  await f.api.tabs.update(7,{pinned:false});await settle();
  assert.equal(f.saved.modelPinOwners[7],undefined);
  await f.api.tabs.update(7,{pinned:true});await settle();f.calls.length=0;
  navigate(f,7,'https://example.test/');await settle();
  assert.equal(f.tabs.get(7).pinned,true);assert.equal(f.calls.length,0);
});
test('existing pins are untouched on startup, acquire and legacy ensure, even off allowlist',async()=>{
  const f=fixture({version:2,tabIds:[7],origins:{7:'https://example.test'},urlHashes:{7:hash('https://example.test')},modelPinOwners:{7:'owned'}},[{id:7,url:'https://example.test'}]);
  const p=f.pool();await settle();assert.equal(f.calls.length,0);
  await p.acquire('A');assert.equal(f.calls.length,0);assert.equal(f.tabs.get(7).pinned,true);
  const g=fixture(7,[{id:7,url:'https://example.test'}]);
  await stores.createFixedTabStore(g.api,g.storage).ensure();assert.equal(g.calls.length,0);assert.equal(g.tabs.get(7).pinned,true);
});
test('a pending pin journal after a worker crash never authorizes unpinning an existing pin',async()=>{
  const f=await managed({pinned:true,url:'https://chatgpt.com'}, {modelPinOwners:{7:'pending'}});
  navigate(f,7,'https://example.test');await settle();assert.equal(f.calls.length,0);
  assert.equal(f.tabs.get(7).pinned,true);
});
test('own pin events and status completions do not loop or produce redundant pin writes',async()=>{
  const f=await managed();navigate(f,7,'https://chatgpt.com/');await settle();
  for(let i=0;i<5;i++)f.api.tabs.onUpdated.fire(7,{status:'complete'},{...f.tabs.get(7)});
  await settle();assert.equal(f.calls.length,1);assert.equal(f.saved.modelPinOwners[7],'owned');onlyPins(f);
});
test('policy storage failure blocks pin and logs unconditionally',async()=>{
  const f=await managed();f.failWrite=true;
  const errors=[],old=console.error;console.error=(...v)=>errors.push(v);
  try {navigate(f,7,'https://chatgpt.com');await settle();} finally {console.error=old;}
  assert.equal(f.calls.length,0);assert.equal(f.tabs.get(7).pinned,false);
  assert.ok(errors.some(v=>v.join(' ').includes('model-pin-navigation-failed')&&v.join(' ').includes('storage unavailable')));
  f.failWrite=false;navigate(f,7,'https://chatgpt.com/c/next');await settle();assert.equal(f.tabs.get(7).pinned,true);
});
test('failed post-pin ownership commit leaves only a pending durable marker, not a claimed manual pin',async()=>{
  const f=await managed(),set=f.storage.set;let writes=0;
  f.storage.set=async v=>{if(++writes===2)throw new Error('commit unavailable');await set(v);};
  navigate(f,7,'https://chatgpt.com');await settle();assert.equal(f.saved.modelPinOwners[7],'pending');
  f.api.tabs.onUpdated.clear();f.p=f.pool();navigate(f,7,'https://example.test');await settle();
  assert.equal(f.tabs.get(7).pinned,true);assert.equal(f.calls.length,1);
});
test('URL change during policy get is superseded before any pin update',async()=>{
  const f=await managed(),get=f.api.tabs.get;let once=true;
  f.api.tabs.get=async id=>{const snapshot=await get(id);if(once){once=false;navigate(f,id,'https://example.test');}return snapshot;};
  navigate(f,7,'https://chatgpt.com');await settle();assert.equal(f.calls.length,0);
});
test('navigation during policy persistence is rechecked before any metadata mutation',async()=>{
  const f=await managed(),set=f.storage.set;let once=true;
  f.storage.set=async value=>{await set(value);if(once){once=false;navigate(f,7,'https://example.test');}};
  navigate(f,7,'https://chatgpt.com');await settle();assert.equal(f.calls.length,0);
});
test('pending non-model URL takes priority over an old model URL',async()=>{
  const f=await managed();navigate(f,7,'https://chatgpt.com');await settle();
  navigate(f,7,'https://chatgpt.com',{pendingUrl:'https://auth.openai.com/login'});await settle();
  assert.equal(f.tabs.get(7).pinned,false);onlyPins(f);
});
test('query/get navigation race refuses the allocation instead of accepting foreign history',async()=>{
  const f=fixture(7,[{id:7,pinned:false}]),p=f.pool(),query=f.api.tabs.query;
  f.api.tabs.query=async filter=>{const snapshot=await query(filter);navigate(f,7,'https://example.test');return snapshot;};
  await assert.rejects(p.acquire('A'),/navigated during allocation/);await settle();assert.equal(f.calls.length,0);
});
test('debugger attach during allocation is rechecked and refuses takeover',async()=>{
  const f=fixture(7,[{id:7,pinned:false}]),get=f.api.tabs.query;
  f.api.tabs.query=async filter=>{const tabs=await get(filter);f.attached.add(7);return tabs;};
  await assert.rejects(f.pool().acquire('A'),/busy during allocation|No existing/);
  assert.equal(f.calls.filter(c=>c[0]==='update').length,0);
});
test('pin policy is metadata-only for active and other leased tabs, with no navigation or close',async()=>{
  const f=await managed();const b=await f.p.acquire('B');f.calls.length=0;f.tabs.get(7).active=true;
  navigate(f,7,'https://chatgpt.com');navigate(f,b.id,'https://www.kimi.com');await settle();
  assert.equal(f.tabs.get(7).active,true);assert.equal(f.tabs.get(b.id).active,false);
  assert.equal((await f.p.acquire('B')).id,b.id);
  assert.equal(f.calls.length,2);onlyPins(f);
});
test('corrupt ownership fails closed without metadata writes or storage overwrite',async()=>{
  const saved={version:2,tabIds:[7],origins:{7:'about:blank'},modelPinOwners:{7:true}};
  const f=fixture(saved,[{id:7,pinned:false}]);await assert.rejects(f.pool().acquire('A'),/Invalid model pin ownership/);
  assert.deepEqual(f.saved,saved);assert.equal(f.calls.length,0);
});
test('legacy ordinary unpinned pages keep their pin state',async()=>{
  const f=fixture(7,[{id:7,pinned:false,url:'https://example.test'}]);
  assert.equal((await stores.createFixedTabStore(f.api,f.storage).ensure()).pinned,false);assert.equal(f.calls.length,0);
});
test('temporary storage failure on leaving a model retains ownership for a later successful unpin',async()=>{
  const f=await managed();navigate(f,7,'https://chatgpt.com');await settle();f.calls.length=0;f.failWrite=true;
  navigate(f,7,'https://example.test/a');await settle();assert.equal(f.calls.length,0);assert.equal(f.tabs.get(7).pinned,true);
  f.failWrite=false;navigate(f,7,'https://example.test/b');await settle();assert.equal(f.tabs.get(7).pinned,false);onlyPins(f);
});
test('temporary tabs.update failure can retry unpin on the next navigation',async()=>{
  const f=await managed();navigate(f,7,'https://chatgpt.com');await settle();const update=f.api.tabs.update;let once=true;
  f.api.tabs.update=async(id,opts)=>{if(once){once=false;throw new Error('update unavailable');}return update(id,opts);};
  navigate(f,7,'https://example.test/a');await settle();assert.equal(f.saved.modelPinOwners[7],'owned');
  navigate(f,7,'https://example.test/b');await settle();assert.equal(f.tabs.get(7).pinned,false);onlyPins(f);
});
test('an unpin preflight superseded by a new model navigation retains its policy ownership',async()=>{
  const f=await managed();navigate(f,7,'https://chatgpt.com');await settle();const set=f.storage.set;let once=true;f.calls.length=0;
  f.storage.set=async value=>{await set(value);if(once){once=false;navigate(f,7,'https://www.kimi.com');}};
  navigate(f,7,'https://example.test/a');await settle();assert.equal(f.calls.length,0);assert.equal(f.saved.modelPinOwners[7],'owned');
  navigate(f,7,'https://example.test/b');await settle();assert.equal(f.tabs.get(7).pinned,false);onlyPins(f);
});
test('manual pin during policy preflight is never adopted',async()=>{
  const f=await managed(),set=f.storage.set;let once=true;
  f.storage.set=async value=>{await set(value);if(once){once=false;await f.api.tabs.update(7,{pinned:true});}};
  navigate(f,7,'https://chatgpt.com');await settle();f.calls.length=0;
  navigate(f,7,'https://example.test');await settle();assert.equal(f.calls.length,0);assert.equal(f.tabs.get(7).pinned,true);
  assert.equal(f.saved.modelPinOwners?.[7],undefined);
});
test('combined manual unpin and URL event is not automatically repinned',async()=>{
  const f=await managed({pinned:true});f.tabs.get(7).pinned=false;f.tabs.get(7).url='https://chatgpt.com';
  f.api.tabs.onUpdated.fire(7,{pinned:false,url:'https://chatgpt.com'}, {...f.tabs.get(7)});await settle();
  assert.equal(f.calls.length,0);assert.equal(f.tabs.get(7).pinned,false);
});
test('a delayed own pin event is consumed once without losing persisted ownership',async()=>{
  const f=await managed();let deliver;
  f.api.tabs.update=async(id,opts)=>{f.calls.push(['update',id,opts]);Object.assign(f.tabs.get(id),opts);deliver=()=>f.api.tabs.onUpdated.fire(id,opts,{...f.tabs.get(id)});return {...f.tabs.get(id)};};
  navigate(f,7,'https://chatgpt.com');await settle();deliver();await settle();
  assert.equal(f.saved.modelPinOwners[7],'owned');assert.equal(f.calls.length,1);onlyPins(f);
});
test('navigation in flight during pin write converges to unpinned without any navigation command',async()=>{
  const f=await managed(),update=f.api.tabs.update;let once=true;
  f.api.tabs.update=async(id,opts)=>{const result=await update(id,opts);if(once){once=false;navigate(f,id,'https://example.test');}return result;};
  navigate(f,7,'https://chatgpt.com');await settle();assert.equal(f.tabs.get(7).pinned,false);assert.equal(f.calls.length,2);onlyPins(f);
});
test('same-origin navigation between query and get is still a refused allocation',async()=>{
  const f=fixture({version:2,tabIds:[7],origins:{7:'https://chatgpt.com'},urlHashes:{7:hash('https://chatgpt.com/c/a')}},[{id:7,url:'https://chatgpt.com/c/a',pinned:true}]),query=f.api.tabs.query,p=f.pool();
  f.api.tabs.query=async filter=>{const snapshot=await query(filter);navigate(f,7,'https://chatgpt.com/c/b');return snapshot;};
  await assert.rejects(p.acquire('A'),/navigated during allocation/);await settle();assert.equal(f.calls.length,0);
});
test('activation during identity persistence refuses a lease without navigating the tab',async()=>{
  const f=fixture(7,[{id:7,pinned:false}]),set=f.storage.set;
  f.storage.set=async value=>{await set(value);f.tabs.get(7).active=true;};
  await assert.rejects(f.pool().acquire('A'),/user-active/);assert.equal(f.calls.length,0);
});
test('legacy connection navigation is refused after allocation races; idle retirement preserves pin state',async()=>{
  const url='chrome-extension://fixture/connect.html';
  const f=fixture(7,[{id:7,pinned:true,url}]),query=f.api.tabs.query,p=f.pool();
  f.api.tabs.query=async filter=>{const snapshot=await query(filter);navigate(f,7,'https://example.test');return snapshot;};
  await assert.rejects(p.acquire('A'),/navigated during allocation/);await settle();assert.equal(f.calls.length,0);
  const g=fixture(7,[{id:7,pinned:false,url}]);const tab=await g.pool().acquire('A');await settle();
  assert.equal(tab.url,'about:blank');assert.equal(tab.pinned,false);assert.deepEqual(g.calls,[['update',7,{url:'about:blank'}]]);
});
test('status-only startup noise does not unpin an existing off-model policy pin',async()=>{
  const f=fixture({version:2,tabIds:[7],origins:{7:'https://example.test'},modelPinOwners:{7:'owned'}},[{id:7,url:'https://example.test',pinned:true}]);f.pool();
  f.api.tabs.onUpdated.fire(7,{status:'loading'},{...f.tabs.get(7)});f.api.tabs.onUpdated.fire(7,{status:'complete'},{...f.tabs.get(7)});await settle();
  assert.equal(f.calls.length,0);assert.equal(f.tabs.get(7).pinned,true);
});
test('acquire retiring a legacy connection does not indirectly revoke its existing policy pin',async()=>{
  const f=fixture({version:2,tabIds:[7],origins:{7:'connect'},modelPinOwners:{7:'owned'}},[{id:7,url:'chrome-extension://fixture/connect.html',pinned:true}]);
  await f.pool().acquire('A');await settle();
  f.api.tabs.onUpdated.fire(7,{status:'complete'},{...f.tabs.get(7)});await settle();
  assert.equal(f.tabs.get(7).pinned,true);assert.deepEqual(f.calls,[['update',7,{url:'about:blank'}]]);
  f.calls.length=0;navigate(f,7,'https://chatgpt.com');await settle();navigate(f,7,'https://example.test');await settle();
  assert.equal(f.tabs.get(7).pinned,false);onlyPins(f);
});
test('idle managed identities do not pin a manual model navigation without a live lease',async()=>{
  const f=await managed();assert.equal(await f.p.release('A'),true);await settle();f.calls.length=0;
  navigate(f,7,'https://chatgpt.com/c/manual');await settle();
  assert.equal(f.tabs.get(7).pinned,false);assert.equal(f.calls.length,0);
  assert.equal(f.saved.modelPinOwners?.[7],undefined);
});
test('lease released during policy persistence blocks the pending automatic pin',async()=>{
  const f=await managed(),set=f.storage.set;let once=true,released;
  f.storage.set=async value=>{await set(value);if(once){once=false;released=f.p.release('A');}};
  navigate(f,7,'https://chatgpt.com/c/released');await settle();assert.equal(await released,true);
  assert.equal(f.tabs.get(7).pinned,false);assert.equal(f.calls.length,0);
  assert.equal(f.saved.modelPinOwners?.[7],undefined);
});

test('same-origin idle record change is not mistaken for the released document',async()=>{
 const f=fixture({version:2,tabIds:[7],origins:{7:'https://example.test'},urlHashes:{7:hash('https://example.test/record/a')}},[{id:7,url:'https://example.test/record/b'}]);
 assert.notEqual((await f.pool().acquire('A')).id,7);assert.equal(f.tabs.get(7).url,'https://example.test/record/b');
});
test('release never adopts a manual URL observed after ownership ended',async()=>{
 const f=await managed();navigate(f,7,'https://example.test/a');await settle();
 const released=f.p.release('A');navigate(f,7,'https://example.test/b');await released;
 assert.equal(f.saved.urlHashes[7],hash('https://example.test/a'));
 assert.notEqual((await f.p.acquire('B')).id,7);
});
test('browser startup forgets tab numbers without changing tabs; worker reload retains fingerprints',async()=>{
 const f=await managed();navigate(f,7,'https://example.test/a');await f.p.release('A');
 const p=f.pool();assert.equal((await p.acquire('B')).id,7);await p.release('B');
 f.calls.length=0;await p.resetForBrowserStart();assert.deepEqual(f.saved.tabIds,[]);assert.equal(f.calls.length,0);
 assert.notEqual((await p.acquire('C')).id,7);assert.equal(f.tabs.get(7).url,'https://example.test/a');
});
test('user activation ends a normal lease but explicit handoff remains supported',async()=>{
 const f=fixture(7,[{id:7}]),{RelayConnection}=await extension(f),r=new RelayConnection(new f.Socket('ws://127.0.0.1/a'));
 r.setOwnedTab(7);await r._handleCommand({method:'chrome.debugger.attach',params:[{tabId:7},'1.3']});
 f.api.tabs.onActivated.fire({tabId:7});await settle();assert.equal(f.attached.has(7),false);
 await assert.rejects(r._handleCommand({method:'chrome.debugger.sendCommand',params:[{tabId:7},'Runtime.evaluate',{expression:'1'}]}),/closed/);
});
test('temporary screenshot frames are acknowledged privately while explicit recording frames are forwarded',async()=>{
 const f=fixture(7,[{id:7}]),{RelayConnection}=await extension(f),socket=new f.Socket('ws://127.0.0.1/c'),r=new RelayConnection(socket);
 r.setOwnedTab(7);r._notifyTabAttached(7);r._captureTargets.add('');
 r._onChromeEvent('chrome.debugger.onEvent',[{tabId:7},'Page.screencastFrame',{sessionId:1,data:'private-wakeup'}]);
 assert.equal(socket.sent.some(x=>x.params?.[1]==='Page.screencastFrame'),false);
 assert.equal(f.calls.at(-1)[2],'Page.screencastFrameAck');
 r._explicitRecording.add('');r._onChromeEvent('chrome.debugger.onEvent',[{tabId:7},'Page.screencastFrame',{sessionId:2,data:'explicit'}]);
 assert.equal(socket.sent.at(-1).params[1],'Page.screencastFrame');await r.close('test complete');
});
