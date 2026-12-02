import assert from 'node:assert/strict';
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import test from 'node:test';
import { readDeepAIUsage } from '../src/deepai-usage.mjs';
import { deepAIModelQuota, deepAIProviderQuota, quotaNumber } from '../assets/piweb-overlay/deepai-quota.mjs';

function fixture(t, status, fail = false) {
  const agent = fs.mkdtempSync(path.join(os.tmpdir(), 'deepai-quota-'));
  const dir = path.join(agent, 'extensions/deepai-code');fs.mkdirSync(dir, {recursive:true});fs.writeFileSync(path.join(dir,'local.mjs'),'');
  t.after(()=>fs.rmSync(agent,{recursive:true,force:true}));
  const calls=[];
  const load=async url=>url.endsWith('/local.mjs')?{readConfig:()=>({home:'local-only'}),modelCatalog:()=>[
    {id:'free',theosPerRequest:'0'},{id:'paid',theosPerRequest:'15'},{id:'time',theosPerRequest:'2',theosPerSecond:'0.1'},{id:'missing'},
  ]}:{rpcRequest:async (...args)=>{calls.push(args);if(fail)throw Error('secret-token=do-not-expose');return {status:{username:'private@example.test',signedIn:true,...status}};}};
  return {agent,load,calls};
}
test('balance is refreshed by the official account API without exposing identity or credentials',async t=>{
 const f=fixture(t,{allowance:{enabled:true,balance:'125.25',granted:'200'},allowanceStale:false});
 const usage=await readDeepAIUsage(f.agent,{load:f.load,now:()=> 'now'});
 assert.equal(usage.balance,'125.25');assert.equal(usage.stale,false);assert.equal(usage.checkedAt,'now');
 assert.deepEqual(f.calls,[['deepai.account',{action:'status',refresh:true},'providers:manage']]);
 assert.doesNotMatch(JSON.stringify(usage),/username|private@example|secret|token/);
 assert.deepEqual(usage.models,{free:{perRequest:'0',perSecond:null},paid:{perRequest:'15',perSecond:null},time:{perRequest:'2',perSecond:'0.1'},missing:{perRequest:null,perSecond:null}});
});
test('unknown, failure, logged out and zero balances are not confused',async t=>{
 for(const [status,expected] of [[{allowance:null,allowanceStale:true},null],[{allowance:{balance:'0',enabled:true}},'0'],[{signedIn:false,allowance:{balance:'100'}},null]]){
  const f=fixture(t,status);const usage=await readDeepAIUsage(f.agent,{load:f.load});assert.equal(usage.balance,expected);
  if(expected===null)assert.notEqual(deepAIProviderQuota(usage).text,'余额 0 Theos','unknown must not show zero');
 }
 const f=fixture(t,{},true);const failure=await readDeepAIUsage(f.agent,{load:f.load});
 assert.equal(failure.models.paid.perRequest,'15');assert.equal(failure.balance,null);assert.equal(failure.error,'余额查询失败');assert.doesNotMatch(JSON.stringify(failure),/secret-token/);
});
test('labels distinguish real zero, stale values, missing prices and per-second charges',()=>{
 assert.equal(deepAIProviderQuota({balance:'0'}).text,'余额 0 Theos');
 assert.equal(deepAIProviderQuota({balance:'12.5',stale:true}).text,'余额 12.5 Theos（待更新）');
 assert.match(deepAIProviderQuota(null).text,/查询中/);
 assert.equal(deepAIModelQuota({models:{x:{perRequest:'0'}}},'x').text,'0 /次');
 assert.equal(deepAIModelQuota({models:{x:{perRequest:'15'}}},'x').text,'15 /次');
 assert.equal(deepAIModelQuota({models:{x:{perRequest:'2',perSecond:'0.1'}}},'x').text,'2 /次 + 0.1 /秒');
 assert.equal(deepAIModelQuota({},'x').text,'单价—');
 for(const value of [null,undefined,'',NaN,Infinity,-1,'bad'])assert.equal(quotaNumber(value),null);
});
test('quota stays beside the provider and each row in both menu variants, without replacing model ids',()=>{
 for(const file of ['assets/piweb-overlay/PortableModelList.tsx','assets/piweb-overlay/redesign/files/components/PortableModelList.tsx']){
  const source=fs.readFileSync(new URL('../'+file,import.meta.url),'utf8');
  assert.match(source,/DeepAIProviderQuota usage=\{deepAIUsage\}/);assert.match(source,/DeepAIModelQuota usage=\{deepAIUsage\} id=\{option.modelId\}/);
 }
 const source=fs.readFileSync(new URL('../tools/patch-piweb-model-menu.mjs',import.meta.url),'utf8');
 assert.match(source,/components\/DeepAIQuota.tsx/);assert.match(source,/lib\/deepai-quota.mjs/);
});
