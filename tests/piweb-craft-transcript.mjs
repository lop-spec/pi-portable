import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { callExcerpt, projectCraftTurn, toolState } from '../assets/piweb-overlay/craft-transcript/model.mjs';
const call={type:'toolCall',toolCallId:'t1',toolName:'bash',input:{command:'echo ok',_displayName:'检查工具',_intent:'验证结果'}};
const entries=[{kind:'assistant',key:'a',entryId:'a',message:{timestamp:1,content:[{type:'thinking',thinking:'private reasoning'},{type:'text',text:'准备检查'},call,{type:'text',text:'完成回复'}]}}];
test('Craft model hides reasoning without modifying stored messages',()=>{const before=JSON.stringify(entries);const model=projectCraftTurn(entries,new Map(),true);assert.equal(model.activities.length,2);assert.equal(model.responses[0].name,'完成回复');assert.ok(!JSON.stringify(model).includes('private reasoning'));assert.equal(JSON.stringify(entries),before);});
test('tool outcomes preserve failed, missing and stopped distinctions',()=>{assert.equal(toolState({isError:true},false),'error');assert.equal(toolState({details:{exitCode:2}},false),'error');assert.equal(toolState({details:{exitCode:0}},false),'completed');assert.equal(toolState(undefined,true),'running');assert.equal(toolState(undefined,false),'unknown');assert.equal(toolState(undefined,false,{status:'stopped'}),'stopped');});
test('one list keeps all tools in order; failed count matches real outcomes',()=>{const input=[{kind:'assistant',key:'b',message:{content:[call,{...call,toolCallId:'t2'},{...call,toolCallId:'t3'}]}}];const model=projectCraftTurn(input,new Map([['t1',{content:[],details:{exitCode:1}}],['t2',{content:[]}]]),true);assert.deepEqual(model.activities.map(a=>a.status),['error','completed','running']);assert.equal(model.failedCount,1);assert.equal(model.activities.length,3);});
test('rows excerpt public Chinese call text without generating a fallback label',()=>{
  const summarize=callExcerpt;
  const commands=['echo "核对 API 返回结果"', 'git status # 查看工作区改动', 'echo "核对 API 返回结果"'];
  assert.equal(summarize({commands}), '核对 API 返回结果 · 查看工作区改动');
  assert.equal(summarize({command:'git status', description:'正在核对修改后的效果'}), '正在核对修改后的效果');
  assert.equal(summarize({commands:['git status','echo "检查这个密码字段"'],thinking:'不该显示的私有内容',path:'C:/工作区下面的目录'}),'');
});
test('phase rows are expanded by default; clicking a tool row opens its Chinese result only',()=>{const source=fs.readFileSync(new URL('../assets/piweb-overlay/craft-transcript/PortableProcessTimeline.tsx',import.meta.url),'utf8');assert.match(source,/phases.map\(phase=>/);assert.match(source,/closedPhases.has\(phase.id\)&&/);assert.match(source,/setClosedPhases/);assert.match(source,/const expanded=choice\?\?true/);assert.match(source,/data-call-result-excerpt/);assert.doesNotMatch(source,/JSON.stringify\(input,null,2\)|activity.intent&&<p>/);assert.doesNotMatch(source,/projection.failedCount|current\?\.intent|craft-object|<code/);});
test('only result excerpts supply a short Han label; parallel results with identical excerpts stay distinct',()=>{
  const names=['read_files','read_files','run_commands','search_codebase','browser'];
  const content=names.map((toolName,i)=>({type:'toolCall',toolCallId:String(i),toolName,input:{}}));
  const output=['核对文件修改记录。\n\n下一段不应显示。','核对文件修改记录。','OK C:\\项目目录\\备份文件 SHA=7d12e\n所在位置 行:1 字符:537','{"sessionListVersion":8}'];
  const results=new Map(output.map((text,i)=>[String(i),{role:'toolResult',content:[{type:'text',text}]}]));
  const labels=projectCraftTurn([{kind:'assistant',key:'x',message:{content}}],results,true).activities.map(a=>a.name);
  assert.deepEqual(labels,['核对文件修改记录','核对文件修改记录','','','']);
  assert.ok(labels.filter(Boolean).every(x=>/^\p{Script=Han}{2,32}$/u.test(x)));
});
test('stage title is not echoed by tool rows, even in saved previews or returned Chinese text',()=>{
  const stage='核对工作区修改记录';
  const mk=(id,input,chatView)=>({...call,toolName:'read_files',toolCallId:id,input,chatView});
  const content=[mk('first',{_phase:stage}),mk('second',{}, {callExcerpt:stage+'。'}),mk('third',{_intent:stage+'。'})];
  assert.equal(callExcerpt(content[0].input),'');
  const toolResults=new Map([['first',{role:'toolResult',content:[{type:'text',text:stage+'。\n文件校验已经完成。'}]}]]);
  for(const live of [true,false]){
    const {phases,activities}=projectCraftTurn([{kind:'assistant',key:'phase-test',message:{content}}],toolResults,live);
    assert.equal(phases[0].name,stage);
    assert.deepEqual(phases[0].items.map(a=>a.name),['文件校验已经完成','','']);
    assert.equal(activities[0].excerpt,stage+'。\n文件校验已经完成。');
    assert.ok(phases[0].items.every(item=>!/[\t \u3000]/u.test(item.name)));
  }
});
test('cached tool labels track changed results and phase context without shortening details',()=>{
  const block={...call,input:{}};
  const input=[{kind:'assistant',key:'x',message:{content:[block]}}];
  const results=new Map([['t1',{role:'toolResult',content:[{type:'text',text:'核对文件修改记录。'}]}]]);
  assert.equal(projectCraftTurn(input,results,true).activities[0].name,'核对文件修改记录');
  const long='校验输出没有遗漏'.repeat(4096);
  results.set('t1',{role:'toolResult',content:[{type:'text',text:long}]});
  for(const live of [true,false]){
    const item=projectCraftTurn(input,results,live).activities[0];
    assert.equal(item.name,long.slice(0,32));
    assert.equal(item.excerpt,long);
  }
  const second={...call,toolCallId:'second',input:{_phase:'核对文件修改记录'}};
  const moved=[{kind:'assistant',key:'x',message:{content:[second,block]}}];
  results.set('t1',{role:'toolResult',content:[{type:'text',text:'核对文件修改记录。\n确认原始结果仍在。'}]});
  assert.equal(projectCraftTurn(input,results,true).activities[0].name,'核对文件修改记录');
  assert.equal(projectCraftTurn(moved,results,true).activities[1].name,'确认原始结果仍在');
});

const phaseInput=(markers,names=[])=>[{kind:'assistant',key:'phase-fixture',message:{content:markers.map((marker,i)=>({type:'toolCall',toolCallId:'p'+i,toolName:names[i]??'read',input:marker?{_phase:marker}:{path:'file-'+i}}))}}];
const results=(...states)=>new Map(states.flatMap((state,i)=>state===null?[]:[['p'+i,{content:[],isError:state==='error'}]]));
test('multiple commands and commentary share a phase; only a new explicit marker starts another',()=>{const input=phaseInput(['查看目前设置',null,'查看目前设置','修改显示方式',null]);const original=JSON.stringify(input);const model=projectCraftTurn(input,results('ok','ok','ok','ok','ok'),true);assert.equal(model.phases.length,2);assert.deepEqual(model.phases.map(p=>[p.name,p.toolCount,p.status]),[['查看目前设置',3,'completed'],['修改显示方式',2,'running']]);assert.equal(JSON.stringify(input),original);});
test('legacy calls never masquerade as important stages and retain all details',()=>{const model=projectCraftTurn([{...entries[0],message:{content:Array.from({length:80},(_,i)=>({...call,toolCallId:'old'+i}))}}],new Map(),false);assert.equal(model.phases.length,1);assert.equal(model.phases[0].name,'处理这项任务');assert.equal(model.phases[0].items.length,80);assert.equal(model.phases[0].status,'unknown');});
test('retry errors do not become blockers and a later success is not proof of repair',()=>{const input=phaseInput(['检查效果',null]);const live=projectCraftTurn(input,results('error','ok'),true);assert.equal(live.failedCount,1);assert.equal(live.phases[0].status,'running');const done=projectCraftTurn(input,results('error','ok'),false,{status:'done'});assert.equal(done.phases[0].status,'finished');assert.equal(done.phases[0].errors,1);assert.equal(projectCraftTurn(input,results('error','ok'),false,{status:'error'}).phases[0].status,'blocked');assert.equal(projectCraftTurn(input,results('ok','ok'),false,{status:'stopped'}).phases[0].status,'stopped');});
test('pending parallel work and user questions never appear as completed phases',()=>{const input=phaseInput(['检查设置','请你选择'],['read','AskUserQuestion']);const model=projectCraftTurn(input,results('ok',null),true);assert.equal(model.phases[1].status,'waiting');const parallel=projectCraftTurn(phaseInput(['检查设置','修改设置']),results(null,'ok'),true);assert.equal(parallel.phases[0].status,'running');const saved=projectCraftTurn(input,results('ok',null),false,{status:'done'});assert.equal(saved.phases[1].status,'unknown');});
test('a saved tool step without a terminal result is not a completed or stopped phase',()=>{
  const input=phaseInput(['核对配置','读取结果']);
  const returned=new Map(['p0','p1'].map(id=>[id,{role:'toolResult',content:[{type:'text',text:'核对记录已经保存。'}],isError:false}]));
  for (const [live,end,expected] of [[false,{status:'unknown'},'unknown'],[true,undefined,'running'],[false,{status:'stopped'},'stopped']]) {
    const {visiblePhases}=projectCraftTurn(input,returned,live,end);
    assert.deepEqual(visiblePhases.map(p=>p.status), ['completed',expected]);
    assert.ok(visiblePhases.every(p=>p.items[0].status==='completed'), 'successful tools keep their marks');
  }
});
test('commentary before the first marker is folded into that stage',()=>{const input=phaseInput(['查清设置']);input[0].message.content.unshift({type:'text',text:'现在开始检查'});const model=projectCraftTurn(input,results('ok'),false,{status:'done'});assert.equal(model.phases.length,1);assert.equal(model.phases[0].name,'查清设置');assert.equal(model.phases[0].items.length,2);});
test('compact Craft work log replaces Desktop imports, with accessible dialog and output images',()=>{const source=fs.readFileSync(new URL('../assets/piweb-overlay/craft-transcript/PortableProcessTimeline.tsx',import.meta.url),'utf8');assert.doesNotMatch(source,/desktop-transcript|ThinkingRow/);for(const pattern of [/aria-expanded=\{expanded\}/,/showModal\(\)/,/onCancel=\{onClose\}/,/previous\?\.focus/,/onOpenFile/,/onOpenSession/,/<Images /,/prefers/].slice(0,-1))assert.match(source,pattern);const css=fs.readFileSync(new URL('../assets/piweb-overlay/craft-transcript/craft-transcript.css',import.meta.url),'utf8');assert.match(css,/min-height:28px/);assert.match(css,/max-height:420px/);assert.match(css,/prefers-reduced-motion/);});
