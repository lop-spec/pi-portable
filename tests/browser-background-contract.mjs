import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {patchBackgroundBootstrap,patchBackgroundFocusEmulation} from '../src/browser-agent/background-mcp-patch.mjs';
import {backgroundConfig} from '../src/browser-agent/vendor/playwright-extension/pi-background-config.mjs';
import {createFixedTabPool,createFixedTabStore,FIXED_TAB_KEY,retireConnectionPages} from '../src/browser-agent/vendor/playwright-extension/pi-background-tab.mjs';
import {parseBackgroundInvitation} from '../src/browser-agent/vendor/playwright-extension/pi-background-service.mjs';
const vendor=new URL('../src/browser-agent/vendor/playwright-extension/',import.meta.url);
const manifest=JSON.parse(await fs.readFile(new URL('manifest.json',vendor),'utf8'));
const extensionId=createHash('sha256').update(Buffer.from(manifest.key,'base64')).digest('hex').slice(0,32).split('').map(c=>String.fromCharCode(97+parseInt(c,16))).join('');
assert.equal(extensionId,backgroundConfig.extensionId);
assert.equal(manifest.background.type,'module');
assert.equal(manifest.background.service_worker,'pi-background-entry.mjs');
assert.equal((await fs.readFile(new URL(manifest.background.service_worker,vendor),'utf8')).replace(/^\/\/.*\r?\n/m,'').trim(),"import './lib/background.mjs';");
assert(!manifest.permissions.includes('offscreen'));
assert(!manifest.permissions.includes('storage'),'No new permission grants needed');
assert.equal(manifest.minimum_chrome_version,'110');
assert.equal(manifest.update_url,undefined);
const source=await fs.readFile(new URL('lib/background.mjs',vendor),'utf8');
const handoffStart=source.indexOf("if (message.method === 'chrome.debugger.sendCommand' && typeof explicitHandoff");
const handoffEnd=source.indexOf('if (message.method === "chrome.debugger.sendCommand" && ["Page.bringToFront"',handoffStart);
assert(handoffStart>0&&handoffEnd>handoffStart);
assert(![source.slice(0,handoffStart),source.slice(handoffEnd)].join('').includes('chrome.windows.update('),'Only explicit handoff may activate a window');
assert(!source.includes("state:'frozen'"),'No arbitrary idle freezing');
assert(!source.includes('chrome.tabs.group('));
assert(!source.includes('chrome.tabGroups.update('));
assert(source.includes('["Page.bringToFront", "Target.activateTarget"].includes(args[1])'));
const fixture=`class Relay {
      async _openConnectPageInBrowser(clientName) {
        const token = process.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN;
        const href = url3.toString();
        (0, import_child_process6.spawn)(executablePath, args, {
          windowsHide: true,
          detached: true,
          shell: false,
          stdio: "ignore"
        });
      }
      stop() {}
}`;
const changed=patchBackgroundBootstrap(fixture);
assert(changed.includes('await globalThis.__piOpenBackgroundExtension(href)'));
assert(!changed.includes('.spawn)'));
const v163=fixture.replace('class Relay {','class Relay { constructor() { this._token = process.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN; }').replace('const token = process.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN;','url3.searchParams.set("token", this._token);');
assert.match(patchBackgroundBootstrap(v163),/__piOpenBackgroundExtension\(href\)/);
assert.throws(()=>patchBackgroundBootstrap(v163.replace('this._token = process.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN;','this._token = undefined;')),/invitation contract/);
assert.throws(()=>patchBackgroundBootstrap(fixture.replace('stdio: "ignore"','stdio: "pipe"')),/refusing foreground fallback/);
assert.throws(()=>patchBackgroundBootstrap('unknown upstream'),/Unsupported/);
const focusFixture='if (this._isMainFrame() && !skipDefaultOverrides)\n  promises2.push(this._client.send("Emulation.setFocusEmulationEnabled", { enabled: true }));';
assert.equal(patchBackgroundFocusEmulation(focusFixture),focusFixture.replace(' && !skipDefaultOverrides',''));
assert.throws(()=>patchBackgroundFocusEmulation('unknown'),/Unsupported/);
assert.throws(()=>patchBackgroundFocusEmulation(focusFixture+'\n'+focusFixture),/Unsupported/);
assert.throws(()=>patchBackgroundFocusEmulation(focusFixture.replace('enabled: true','enabled: false')),/Unsupported/);
const ownUrl=`chrome-extension://${extensionId}/connect.html`;
const invite=ownUrl+'?mcpRelayUrl='+encodeURIComponent('ws://127.0.0.1:50001/extension/test')+'&protocolVersion=2';
assert.equal(parseBackgroundInvitation(invite).clientName,'Pi Thorium');
assert.throws(()=>parseBackgroundInvitation(invite.replace('127.0.0.1','example.com')),/Rejected non-local/);
assert.throws(()=>parseBackgroundInvitation(invite.replace('Version=2','Version=3')),/Unsupported/);
let nextId=10,created=0;let windows=[{id:7,focused:true}];
const tabs=new Map([[1,{id:1,url:ownUrl+'?old',active:false,pinned:true}],[2,{id:2,url:ownUrl+'?active',active:true,pinned:true}],[3,{id:3,url:'https://example.com/user',active:false,pinned:false}]]);
const storage={};const calls=[];const event={addListener(){},removeListener(){}};
const api={
 runtime:{getURL:p=>`chrome-extension://${extensionId}/${p}`,onMessage:event},
 storage:{local:{get:async key=>({[key]:storage[key]}),set:async data=>Object.assign(storage,data)}},
 windows:{getAll:async()=>windows},
 action:{onClicked:event,setBadgeText:async()=>{},setTitle:async()=>{},setBadgeBackgroundColor:async()=>{}},
 tabGroups:{query:async()=>[]},
 debugger:{getTargets:async()=>[],detach:async()=>{},attach:async()=>{},sendCommand:async()=>({}),onEvent:event,onDetach:event},
 tabs:{onUpdated:event,onRemoved:event,onCreated:event,onActivated:event,
  get:async id=>{if(!tabs.has(id))throw new Error('No tab');return {...tabs.get(id)};},
  query:async filter=>[...tabs.values()].filter(t=>!filter.url||t.url.startsWith(ownUrl)).map(t=>({...t})),
  update:async(id,args)=>{assert.equal(args.active,undefined);calls.push(['update',id,args]);Object.assign(tabs.get(id),args);return {...tabs.get(id)};},
  create:async args=>{assert.equal(args.active,false);created++;const tab={id:++nextId,status:'complete',...args};tabs.set(tab.id,tab);return {...tab};},
  remove:async id=>{calls.push(['remove',id]);tabs.delete(id);},
  ungroup:async()=>{},
 },
};
const identity={get:async()=>storage[FIXED_TAB_KEY],set:async id=>{storage[FIXED_TAB_KEY]=id;}};
const store=createFixedTabStore(api,identity);
const fixed=await store.ensure();
assert.equal(fixed.id,2);assert.equal(fixed.url,'about:blank');assert.equal(created,0);
assert.equal(await retireConnectionPages(fixed.id,api),1);assert(tabs.has(3),'Never remove user websites');
for(let i=0;i<5;i++)assert.equal((await createFixedTabStore(api,identity).ensure()).id,2,'Stable across worker/store recreation');
await api.tabs.update(2,{url:'https://example.com/work'});
assert.equal((await store.ensure()).url,'https://example.com/work','Reconnect must retain website and DOM');
assert.equal(storage[FIXED_TAB_KEY],2);
tabs.delete(2);
const recovered=await store.ensure();assert.equal(created,1);assert.notEqual(recovered.id,3);
assert.equal((await store.ensure()).id,recovered.id);
tabs.delete(recovered.id);windows=[];
await assert.rejects(store.ensure(),/No existing normal/);assert.equal(created,1);
windows=[{id:7}];
// A query/get race must not discard a user page that has navigated away.
const query=api.tabs.query;
api.tabs.query=async filter=>filter.url?[{id:3,url:ownUrl}]:query(filter);
assert.equal(await retireConnectionPages(999,api),0);assert(tabs.has(3));api.tabs.query=query;
// Execute the actual vendor classes, not a substitute implementation.
const pool=createFixedTabPool(api,identity);
const classes=new Function('chrome','createFixedTabPool','retireConnectionPages','startBackgroundService','WebSocket',
 source.replace(/^import .*;\r?\n/gm,'').replace('new PlaywrightExtension();','')+';return {RelayConnection,ConnectedTabGroup,PlaywrightExtension};'
)(api,()=>pool,id=>retireConnectionPages(id,api),()=>{}, {OPEN:1});
const sent=[];const ws={readyState:1,send:x=>sent.push(JSON.parse(x)),close(){}};
const relay=new classes.RelayConnection(ws);
relay.setOwnedTab(3);
for(const method of ['chrome.tabs.create','chrome.tabs.remove'])await assert.rejects(relay._handleCommand({method,params:[{}]}),/Single fixed-tab/);
for(const method of ['Target.createTarget','Target.closeTarget','Page.close'])await assert.rejects(relay._handleCommand({method:'chrome.debugger.sendCommand',params:[{tabId:3},method]}),/Single fixed-tab/);
assert.deepEqual(await relay._handleCommand({method:'chrome.debugger.sendCommand',params:[{tabId:3},'Page.bringToFront']}),{});
const group=new classes.ConnectedTabGroup(relay,{id:3},'test',{},()=>false);
relay._notifyTabAttached(3);
await group._addTabToGroup(3);
group._onTabUpdated(3,{url:'https://example.com/next',groupId:4},{id:3,groupId:4});
assert.deepEqual(group.connectedTabIds(),[3],'User group edits must not detach the fixed tab');
await group.close('test');assert(tabs.has(3),'Disconnect must preserve tab');
const [a,b]=await Promise.all([pool.acquire('A'),pool.acquire('B')]);
assert.notEqual(a.id,b.id,'Busy tabs must not be shared across sessions');
assert.notEqual(a.id,3,'Never adopt an ordinary user website');
assert.notEqual(b.id,3,'Never adopt an ordinary user website');
pool.release('A');
assert.equal((await pool.acquire('C')).id,a.id,'An idle released tab is reused');
console.log('PASS legacy migration/recovery, pooled ownership and idle reuse, no grouping or foreground activation, CDP lifecycle guards');
await import('./browser-worker-contract.mjs');
await import('../src/browser-agent/selftest-tab-pool.mjs');
