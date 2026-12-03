import assert from 'node:assert/strict';
import {createWorkerBridge} from '../src/browser-agent/vendor/playwright-extension/pi-background-worker.mjs';
import {backgroundConfig} from '../src/browser-agent/vendor/playwright-extension/pi-background-config.mjs';
const token='x'.repeat(43), timers=[], acks=[], events=[];
let heartbeat=0, opened=0;
let tickets=[{id:'test',url:`chrome-extension://${backgroundConfig.extensionId}/connect.html?token=${token}`}];
const bridge=createWorkerBridge({
  api:{runtime:{getURL:path=>'chrome-extension://test/'+path,getPlatformInfo:async()=>{heartbeat++;}}},
  later:(fn,delay)=>timers.push({fn,delay}),
  openConnection:async()=>{opened++;return {success:true,tabId:55};},
  request:async(url,options)=>{
    if(url==='chrome-extension://test/pi-background-pairing.json')return {ok:true,json:async()=>({token})};
    assert.equal(options.headers.Authorization,'Bearer '+token);
    if(url.endsWith('/ack'))acks.push(JSON.parse(options.body));
    if(url.endsWith('/event'))events.push(JSON.parse(options.body));
    return {ok:true,json:async()=>url.endsWith('/poll')?{tickets}:{ok:true}};
  },
});
await bridge.start();
assert.equal(heartbeat,1);assert.equal(opened,1);
assert.deepEqual(acks,[{id:'test',success:true,tabId:55}]);
await bridge.start();assert.equal(heartbeat,1,'Start must be idempotent');
assert.equal(timers[0].delay,1000);
await timers.shift().fn();
assert.equal(heartbeat,2);assert.equal(opened,1,'Repeated invitations must not duplicate tabs');
await bridge.event({kind:'window-focused',windowId:7});
assert.deepEqual(events,[{kind:'window-focused',windowId:7}]);
tickets=[{id:'wrong-token',url:'chrome-extension://test/connect.html?token=wrong'}];
await timers.shift().fn();
assert.equal(opened,1,'Reject unpaired invitations before opening tabs');
assert.equal(timers.at(-1).delay,1000,'Malformed ticket does not block subsequent valid invitations');
console.log('PASS direct worker heartbeat, local pairing, authenticated poll/ack/events, idempotence, token rejection; no offscreen API');

// A pending handshake in one poll must not hold the next poll's independent ticket.
{
 const timers=[],acks=[];let releaseA,tickets=[{id:'A',url:'https://fixture.test/?token='+token}];
 const b=createWorkerBridge({api:{runtime:{getURL:p=>'fixture://'+p,getPlatformInfo:async()=>{}}},later:(fn,ms)=>timers.push(fn),
  openConnection:async url=>{if(url.includes('slot=A'))return new Promise(ok=>{releaseA=()=>ok({success:true,tabId:1});});return {success:true,tabId:2};},
  request:async(url,options)=>{if(url.startsWith('fixture:'))return {ok:true,json:async()=>({token})};if(url.endsWith('/ack'))acks.push(JSON.parse(options.body));return {ok:true,json:async()=>url.endsWith('/poll')?{tickets}:{ok:true}};}
 });
 tickets[0].url+='&slot=A';const started=b.start();await new Promise(ok=>setImmediate(ok));
 assert(releaseA);assert(timers.length,'Next poll scheduled before A handshakes');
 tickets=[{id:'B',url:'https://fixture.test/?token='+token+'&slot=B'}];await timers.shift()();await new Promise(ok=>setImmediate(ok));
 assert(acks.some(x=>x.id==='B'&&x.success),'B acknowledgement must not wait for A');
 releaseA();await started;assert(acks.some(x=>x.id==='A'&&x.success));
 console.log('PASS independent next-poll invitation is not blocked by a slow prior handshake');
}
