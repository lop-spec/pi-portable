import { spawn } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {ensureBackgroundBroker,brokerRequest} from './background-client.mjs';
import { importFreshModule } from './fresh-module.mjs';
import {isLightRead,NO_SETTLE_PREFIX} from './background-mcp-patch.mjs';
const { resolvePlaywrightModule } = await importFreshModule(new URL('./runtime.mjs', import.meta.url));
const { readDailyBrowserSelection, resolveDailyBrowserExecutable, resolveDailyPlaywrightModule } = await importFreshModule(new URL('./daily-browser.mjs', import.meta.url));
export const SIDE_SNAPSHOT_CHARS = 8000;
// 批量动作：导航步骤是计划内的换页；其余步骤执行后若页面变了（网址变或整页重载）就停，剩余步骤不执行。
const BATCH_NAVIGATION = new Set(['goto','open','new_tab','close_tab']);
const BATCH_READS = new Set(['snapshot','text','eval','screenshot','tabs','select_tab']);
export const BATCH_MAX_STEPS = 20;
const BATCH_MAX_CHARS = 120000;

// Follow the installed official tool schema instead of guessing by version.
export function adaptToolArguments(schema,args) {
  if(!schema?.properties)throw new Error('Installed Playwright tool schema is unavailable');
  const result={...args},properties=schema.properties;
  if(result.ref!==undefined && !properties.ref) {
    if(!properties.target)throw new Error('Unsupported Playwright element-target contract');
    result.target=result.ref;delete result.ref;
  }
  for(const key of schema.required||[]) {
    if(result[key]===undefined && properties[key]?.default!==undefined)result[key]=properties[key].default;
  }
  return result;
}

// Official Playwright MCP over stdio. It owns the extension/CDP relay; no native CDP,
// browser launch fallback, Cookie copying, or custom browser protocol is used here.
export class ExtensionBrowserRuntime {
  constructor({ dataRoot }) {
    this.dataRoot = dataRoot;
    // Fingerprint the executing functions, not a later filesystem read. A live
    // session can report which host logic it still has without restarting it.
    this.runtimeCodeSha256=createHash('sha256').update(['log','ensureStarted','start','request','call','locator','pageState','executeSteps','execute','detach'].map(name=>ExtensionBrowserRuntime.prototype[name].toString()).join('\n')).digest('hex');
    this.browser = readDailyBrowserSelection({dataRoot});
    this.brokerUrl = this.browser.brokerUrl;
    this.profileDir = this.browser.profileDir;
    this.authFile = path.join(dataRoot, 'browser-agent', 'extension-auth.json');
    this.outputDir = path.join(dataRoot, 'browser-agent', 'extension-output', randomUUID());
    this.logFile = path.join(dataRoot, 'browser-agent', 'browser.log');
    this.pending = new Map();
    this.sequence = 0;
    this.child = null;
    this.starting = null;
  }
  status() {
    return { running: !!this.child && this.child.exitCode === null, pid: this.child?.pid ?? null,
      mode: `${this.browser.id}-background-extension`, browser: this.browser.name, brokerUrl: this.brokerUrl, profileDir: this.profileDir, resident: true, runtimeCodeSha256:this.runtimeCodeSha256 };
  }
  async log(event, details = {}) {
    try {
      await (this.logReady??=fs.mkdir(path.dirname(this.logFile), {recursive:true}).catch(error=>{this.logReady=null;throw error;}));
      await fs.appendFile(this.logFile, JSON.stringify({at:new Date().toISOString(), event, ...details})+'\n');
    } catch(error) { console.error(`[browser] log-write-failed: ${error.message}`); }
  }
  async ensureStarted() {
    if(this.closing)await this.closing;
    if (this.starting) return this.starting;
    if (this.child && this.child.exitCode === null) return;
    this.starting = this.start().catch(async error=>{await this.log('extension-start-failed',{reason:error.message});await this.detach();throw error;}).finally(() => {this.starting=null;});
    return this.starting;
  }
  async start() {
    const generation=this.generation??0;
    let token;
    try { token = JSON.parse(await fs.readFile(this.authFile,'utf8')).token; }
    catch(error) { await this.log('extension-auth-unavailable',{reason:error.code || error.message}); throw new Error('Playwright extension token is not configured for this machine; no native CDP or isolated browser fallback is allowed.'); }
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error('Invalid Playwright extension token format');
    this.redact = text => String(text).replaceAll(token,'<redacted>');
    const executable = resolveDailyBrowserExecutable(this.browser);
    if (!executable) { await this.log('extension-browser-unavailable',{browser:this.browser.id}); throw new Error(`Daily ${this.browser.name} executable not found; no fallback browser will be started.`); }
    const bundle = path.join(path.dirname(await resolveDailyPlaywrightModule(this.browser,resolvePlaywrightModule)), 'lib', 'coreBundle.js');
    const brokerOptions={dataRoot:this.dataRoot,authFile:this.authFile,token,baseUrl:this.brokerUrl,allowStart:this.browser.id!=='jisu'};
    if(this.browser.id==='jisu') {
      await ensureBackgroundBroker({...brokerOptions,requireExtension:false});
      const state=await brokerRequest('/ensure-browser',token,{method:'POST',body:'{}',timeoutMs:18000},this.brokerUrl);
      if(state.running!==true)throw new Error('The daily Jisu browser was not verified; no fallback was attempted');
    }
    await ensureBackgroundBroker(brokerOptions);
    await fs.mkdir(this.outputDir,{recursive:true});
    if(generation!==(this.generation??0))throw new Error('Extension startup cancelled before worker allocation');
    const child = spawn(process.execPath,[fileURLToPath(new URL('./background-mcp-worker.mjs',import.meta.url)),bundle,this.outputDir],{
      windowsHide:true, shell:false, stdio:['pipe','pipe','pipe'],
      env:{...process.env, DEBUG:'', PLAYWRIGHT_MCP_EXTENSION_TOKEN:token, PLAYWRIGHT_MCP_EXECUTABLE_PATH:executable, PI_BACKGROUND_BROKER_URL:this.brokerUrl,PI_BACKGROUND_BROWSER:this.browser.id},
    });
    this.child=child;
    let buffer='';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data',data=>{
      if(this.child!==child)return;
      buffer+=data.toString('utf8');
      while(buffer.includes('\n')) {
        const end=buffer.indexOf('\n'), line=buffer.slice(0,end); buffer=buffer.slice(end+1);
        if(!line.trim())continue;
        let message;try{message=JSON.parse(line);}catch{void this.log('extension-invalid-rpc-output');continue;}
        if(message.method && message.id !== undefined) {
          child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:message.id,...message.method==='roots/list'?{result:{roots:[]}}:{error:{code:-32601,message:'Unsupported client method'}}})+'\n');
          continue;
        }
        const request=this.pending.get(message.id); if(!request)continue;
        this.pending.delete(message.id);clearTimeout(request.timer);
        void this.log('extension-rpc-end',{id:message.id,pid:request.pid,method:request.method,tool:request.tool,elapsedMs:Date.now()-request.started,outcome:message.error||message.result?.isError?'error':'success'});
        message.error ? request.reject(new Error(JSON.stringify(message.error).replaceAll(token,'<redacted>'))) : request.resolve(message.result);
      }
    });
    child.stderr.on('data',data=>{void this.log('extension-mcp-stderr',{pid:child.pid,bytes:data.length,reason:'Worker diagnostic received; raw text not retained'});});
    const fail=error=>{if(this.child!==child)return;this.generation=(this.generation??0)+1;this.child=null;this.needsNavigation=true;for(const request of this.pending.values()){clearTimeout(request.timer);request.reject(error);}this.pending.clear();};
    child.stdin.on('error',error=>{error.code??='PI_TRANSPORT';fail(error);child.kill();});
    child.on('error',error=>{void this.log('extension-mcp-start-failed',{reason:error.code});fail(error);});
    child.on('exit',(code)=>{void this.log('extension-mcp-exit',{pid:child.pid,code});fail(new Error(`Playwright extension MCP exited (${code})`));});
    const isDailyThorium=this.browser.id==='thorium'&&this.brokerUrl==='http://127.0.0.1:18773';
    const initialized=await this.request('initialize',{protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:isDailyThorium?'Pi Thorium Daily':`Pi ${this.browser.name}`,version:'1'}},15000);
    if(initialized.protocolVersion!=='2024-11-05'||!initialized.capabilities?.tools)throw Error('Incompatible Playwright MCP initialize response');
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})+'\n');
    const listed=await this.request('tools/list',{},15000);
    this.toolNames=new Set(listed.tools.map(tool=>tool.name));
    this.toolSchemas=new Map(listed.tools.map(tool=>[tool.name,tool.inputSchema]));
    const targetTools=listed.tools.filter(tool=>tool.inputSchema?.properties?.target&&!tool.inputSchema.properties.ref).map(tool=>tool.name);
    if(targetTools.length)await this.log('extension-argument-alias',{requested:'ref',actual:'target',tools:targetTools,reason:'Installed official schema uses target for refs and selectors'});
    this.runCodeTool=this.toolNames.has('browser_run_code')?'browser_run_code':'browser_run_code_unsafe';
    for(const name of ['browser_navigate','browser_snapshot','browser_evaluate','browser_tabs',this.runCodeTool])if(!this.toolNames.has(name))throw new Error(`Installed Playwright missing required tool: ${name}`);
    if(this.runCodeTool!=='browser_run_code')await this.log('extension-tool-alias',{requested:'browser_run_code',actual:this.runCodeTool,reason:'Official installed Playwright API uses the renamed tool'});
    await this.log('extension-mcp-ready',{pid:child.pid,browser:this.browser.id,brokerUrl:this.brokerUrl,profileDir:this.profileDir});
  }
  request(method, params, timeoutMs=30000) {
    return new Promise((resolve,reject)=>{
      const id=++this.sequence;
      const started=Date.now(),pid=this.child?.pid;
      const timer=setTimeout(()=>{this.pending.delete(id);void this.log('extension-rpc-timeout',{id,pid,method,tool:params?.name,elapsedMs:Date.now()-started,outcome:'unknown',replayed:false});reject(Object.assign(new Error(`Playwright extension request timed out: ${params?.name || method}. No native CDP fallback was attempted.`),{code:'PI_RPC_TIMEOUT'}));},timeoutMs);
      this.pending.set(id,{resolve,reject,timer,started,pid,method,tool:params?.name});
      void this.log('extension-rpc-start',{id,pid,method,tool:params?.name});
      const failed=error=>{clearTimeout(timer);this.pending.delete(id);reject(error);};
      try{if(!this.child||this.child.stdin.destroyed)throw Object.assign(new Error('Extension transport closed'),{code:'PI_TRANSPORT'});this.child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n',error=>{if(error)failed(error);});}catch(error){failed(error);}
    });
  }
  async call(name,args={},timeoutMs=30000,meta={}) {
    const generation=this.generation??0,deadline=meta['pi/deadline']??Date.now()+timeoutMs;
    await this.ensureStarted();
    if(generation!==(this.generation??0))throw new Error('Extension action cancelled during startup');
    timeoutMs=deadline-Date.now();
    if(timeoutMs<=0)throw new Error('PI_DEADLINE: action did not start');
    if(name==='browser_run_code')name=this.runCodeTool;
    if(!this.toolNames.has(name))throw new Error(`Installed Playwright extension API does not provide ${name}`);
    try {
      const result=await this.request('tools/call',{name,arguments:adaptToolArguments(this.toolSchemas.get(name),args),...(this.browser.id==='thorium'?{_meta:{...meta,'pi/deadline':deadline}}:{})},timeoutMs);
      for(const item of result.content||[])if(item.type==='text')item.text=this.redact(item.text);
      if(result.isError){const reason=(result.content||[]).filter(x=>x.type==='text').map(x=>x.text).join('\n');await this.log('extension-tool-failed',{tool:name,reason:'Tool returned an error; payload not retained'});throw Object.assign(new Error(reason),result._meta?.['pi/outcome']==='page-changed'?{code:'PI_BATCH_CHANGED'}:{});}
      return result;
    } catch(error) {
      // A live stdio process does not mean its CDP target is still usable. An RPC
      // timeout also leaves an uncancelled operation in MCP's queue. Retire only
      // our worker, rather than letting every subsequent call hit that stale queue.
      if(!this.child||this.child.exitCode!==null||['PI_RPC_TIMEOUT','PI_TRANSPORT','EPIPE','ECONNRESET'].includes(error.code)||/Playwright extension request timed out|Frame has been detached|Target page, context or browser has been closed|Session closed|Connection closed|MCP exited|EPIPE/i.test(error.message)) {
        this.needsNavigation = true;
        await this.log('extension-connection-invalidated',{tool:name,reason:this.redact(error.message).slice(0,400),replayed:false});
        await this.detach();
        throw new Error(`${error.message}\nThe stale extension worker was detached; browser/login retained. No action was replayed (its outcome may be unknown). Reopen the intended URL, read back state, and obtain fresh refs before continuing.`);
      }
      throw error;
    }
  }
  locator(p) {
    if(p.ref)return `page.locator(${JSON.stringify('aria-ref='+p.ref)})`;
    if(p.selector)return `page.locator(${JSON.stringify(p.selector)})${p.targetText?`.filter({hasText:${JSON.stringify(p.targetText)}})`:''}`;
    if(p.role)return `page.getByRole(${JSON.stringify(p.role)},${JSON.stringify({name:p.name,exact:p.exact??true})})`;
    if(p.targetText)return `page.getByText(${JSON.stringify(p.targetText)},{exact:${p.exact??true}})`;
    throw new Error('A snapshot ref, selector, role, or targetText is required');
  }
  async pageState(mark) {
    const result=await this.call('browser_evaluate',{function:`() => { ${mark?`window.__piBatchMark=${JSON.stringify(mark)};`:''}return {href:location.href,mark:window.__piBatchMark??null}; }`});
    const text=(result.content||[]).filter(c=>c.type==='text').map(c=>c.text).join('\n');
    const json=text.match(/### Result\s*\n([\s\S]*?)(?:\n### |$)/)?.[1];
    if(!json)throw new Error('Page state read-back returned no result');
    return JSON.parse(json);
  }
  async executeSteps(steps,signal) {
    if(!Array.isArray(steps)||!steps.length)throw new Error('steps is required for action=batch');
    for(const s of steps)if(!s||s.action==='batch'||s.action==='close')throw new Error(`Unsupported batch step: ${s?.action}`);
    const mark=randomUUID(),done=[],thorium=this.browser.id==='thorium';let base=null,stop='';
    for(let i=0;i<steps.length;i++) {
      const s=steps[i],head=`=== [${i+1}/${steps.length}] ${s.action}${s.url?' '+s.url:''}`;
      const navigation=BATCH_NAVIGATION.has(s.action)&&(s.url||s.action==='close_tab');
      try {
        signal?.throwIfAborted();
        if(!thorium&&!navigation&&!base)base=await this.pageState(mark);
        const meta=thorium?{'pi/batch':mark,'pi/batch-final':i===steps.length-1,'pi/navigation':!!navigation,'pi/summary':i<steps.length-1&&!BATCH_READS.has(s.action)}:{};
        // Known independent synchronous reads share one document execution and RPC.
        let end=i;
        if(thorium&&!this.needsNavigation)while(end<steps.length&&steps[end].action==='eval'&&isLightRead(steps[end].expression)&&steps[end].timeoutMs===s.timeoutMs)end++;
        if(end-i>1){
          const expressions=steps.slice(i,end).map(x=>x.expression);
          const code=NO_SETTLE_PREFIX+`return await page.__piBatchDoc.evaluate((_, expressions) => { const values=[]; for (const expression of expressions) { try { values.push({value:(0,eval)('('+expression+')')}); } catch(e) { values.push({error:String(e)}); break; } } return values; }, ${JSON.stringify(expressions)}); }`;
          const result=await this.call('browser_run_code',{code},s.timeoutMs??30000,{...meta,'pi/batch-final':end===steps.length,'pi/no-settle':true});
          const text=result.content.filter(x=>x.type==='text').map(x=>x.text).join('\n');
          const values=JSON.parse(text.match(/### Result\s*\n([\s\S]*?)(?:\n### |$)/)?.[1]||'null');
          if(!Array.isArray(values)||!values.length||values.length>expressions.length||values.some(v=>!v||typeof v!=='object'||Array.isArray(v)))throw Error('Batch read returned invalid results');
          const firstError=values.findIndex(v=>Object.hasOwn(v,'error'));
          if(firstError<0 ? values.length!==expressions.length : firstError!==values.length-1||typeof values[firstError].error!=='string')throw Error('Batch read returned incomplete results');
          for(let n=0;n<values.length;n++){
            const value=values[n];done.push({head:`=== [${i+n+1}/${steps.length}] eval`,action:'eval',...(n===firstError?{error:value.error||'Page read failed'}:{result:{content:[{type:'text',text:JSON.stringify(value.value)??'undefined'}]}})});
            if(n===firstError){stop=`第 ${i+n+1} 步失败，后续 ${steps.length-i-n-1} 步未执行`;break;}
          }
          i+=values.length-1;if(stop)break;
        }else done.push({head,action:s.action,result:await this.execute(s,meta,signal)});
      } catch(error) {
        done.push({head,action:s.action,error:error.message,code:error.code});
        stop=error.code==='PI_BATCH_CHANGED' ? `页面已变化，从第 ${i+1} 步起未执行（共 ${steps.length-i} 步）` : `第 ${i+1} 步失败，后续 ${steps.length-i-1} 步未执行`;
        break;
      }
      if(navigation||thorium){base=null;continue;}
      if(i===steps.length-1)break;
      let now;
      try{now=await this.pageState();}catch(error){now={href:`读不到（${error.message.split('\n')[0]}）`,mark:null};}
      if(now.href!==base.href||now.mark!==mark){stop=`第 ${i+1} 步后页面已变化（${now.href===base.href?`${now.href} 整页重载`:`${base.href} → ${now.href}`}），后续 ${steps.length-i-1} 步未执行`;break;}
    }
    // 中间的导航/点击/输入步骤只留页面网址和标题，页面快照只给最后执行的一步；读取步骤原样保留。
    const content=[],texts=[],lastOk=done.findLastIndex(d=>!d.error);
    done.forEach((d,index)=>{
      if(d.error){texts.push(`${d.head}\n${d.code==='PI_BATCH_CHANGED'?'跳过：页面已变化，本步未执行':`失败：${d.error}`}`);return;}
      const full=index===lastOk||BATCH_READS.has(d.action);
      const parts=[];
      for(const item of d.result.content||[]) {
        if(item.type!=='text'){if(full)content.push(item);continue;}
        if(full){parts.push(item.text);continue;}
        let pageLines=item.text.match(/^- Page (URL|Title):.*$/gm);
        if(!pageLines&&thorium&&['click','type','press'].includes(d.action)) {
          const value=item.text.match(/^### Result\r?\n([^\r\n]+)/m)?.[1];
          if(value)try {
            const {url,title}=JSON.parse(value)??{};
            if(typeof url==='string'&&typeof title==='string')pageLines=[`- Page URL: ${url}`,`- Page Title: ${title.replace(/[\r\n]+/g,' ')}`];
          } catch {}
        }
        parts.push((pageLines||['完成']).join('\n'));
      }
      texts.push(`${d.head}\n${parts.join('\n')}`);
    });
    if(stop)texts.push(`[批量已停止] ${stop}`);
    let text=texts.join('\n\n');
    if(text.length>BATCH_MAX_CHARS){const file=path.join(this.outputDir,`batch-${Date.now()}.txt`);await fs.writeFile(file,text,'utf8');text=text.slice(0,BATCH_MAX_CHARS)+`\n[Truncated; full text: ${file}]`;}
    await this.log('extension-batch',{steps:steps.length,executed:done.length,stopped:stop||null});
    const skipped=done.filter(d=>d.code==='PI_BATCH_CHANGED'),failures=done.filter(d=>d.error&&d.code!=='PI_BATCH_CHANGED'),completed=done.filter(d=>!d.error).length;
    if(stop&&!text.endsWith(stop))text+=`\n[批量已停止] ${stop}`;
    return {isError:failures.length>0,content:[{type:'text',text},...content],details:{action:'batch',steps:steps.length,attempted:done.length-skipped.length,executed:completed,failed:failures.length,notRun:steps.length-done.length+skipped.length,stopped:stop||null,outcome:failures.length?'error-or-unknown':skipped.length?'page-changed':'completed',mode:this.status().mode,runtimeCodeSha256:this.runtimeCodeSha256}};
  }
  async execute(p,stepMeta={},signal) {
    signal?.throwIfAborted();
    if(p.action==='batch')return this.executeSteps(p.steps,signal);
    if(this.browser.id==='thorium'&&p.action==='close_tab'&&(this.needsNavigation||!this.child&&!this.starting)) {
      return {content:[{type:'text',text:'No live Thorium lease to clear. Other tabs were not touched.'}],details:{action:'close_tab',cleared:false,mode:this.status().mode}};
    }
    if(this.needsNavigation&&p.action==='tabs')return {content:[{type:'text',text:JSON.stringify({...this.status(),needsNavigation:true})}],details:{action:'tabs',stale:true}};
    if(this.needsNavigation && !['close','close_tab'].includes(p.action) && !(['open','goto','new_tab'].includes(p.action) && p.url)) {
      await this.log('extension-stale-target-blocked',{action:p.action,reason:'Connection invalidated; explicit URL required before reusing page state or refs'});
      throw new Error('Browser connection was invalidated. Use open/goto with the intended URL, then read back state and obtain fresh refs. The failed operation was not replayed.');
    }
    const timeout=p.timeoutMs??30000,thorium=this.browser.id==='thorium';
    const lightRead=thorium&&(p.action==='text'||p.action==='eval'&&isLightRead(p.expression));
    const meta={...stepMeta,'pi/deadline':Date.now()+timeout};
    let result;
    const call=(name,args={},extra={})=>{signal?.throwIfAborted();return this.call(name,args,timeout,{...meta,...extra});};
    const run=(code,extra={})=>call('browser_run_code',{code:`async (page) => { ${code} }`},extra);
    // The expression is data for page JavaScript, never part of MCP worker code.
    const read=(expression,light)=>{
      const input=JSON.stringify('('+expression+'\n)');
      const code=stepMeta['pi/batch']
        ? `return await page.__piBatchDoc.evaluate((_, value) => (0,eval)(value), ${input});`
        : `return await page.evaluate(value => (0,eval)(value), ${input});`;
      return call('browser_run_code',{code:`${light?NO_SETTLE_PREFIX:'async page => {\n'}${code} }`},light?{'pi/no-settle':true}:{});
    };
    const snap=()=>call('browser_snapshot');
    const targetAction=body=>run(`
      const element=await ${this.locator(p)}.elementHandle();
      if(!element)throw Error('Target not found');
      try {
        if(page.__piBatchDoc && ${!!stepMeta['pi/batch']}) {
          const frame=await element.ownerFrame(),main=frame===page.mainFrame();
          const doc=main?page.__piBatchDoc:page.__piBatchFrames?.get(frame),href=page.__piBatchHref;
          const same=doc&&await doc.evaluate((d,{element,href})=>d===element.ownerDocument&&(href===null||location.href===href),{element,href:main?href:null});
          if(!same||page.url()!==href)throw Object.assign(Error('PI_BATCH_CHANGED: target document or URL changed'),{code:'PI_BATCH_CHANGED'});
        }
        ${body}
        return {url:page.url(),title:await page.title()};
      } finally { await element.dispose(); }
    `,{'pi/action-snapshot':true});
    if(p.url){const url=new URL(p.url);if(!['http:','https:'].includes(url.protocol)&&p.url!=='about:blank')throw new Error('Only http(s) and about:blank navigation is allowed');}
    switch(p.action) {
      case 'open': case 'goto':
        if(p.action==='goto'&&!p.url)throw new Error('url is required');
        result=p.url?await call('browser_navigate',{url:p.url}):await snap();break;
      case 'snapshot': result=await snap();break;
      case 'text': {const expression=`({url:location.href,title:document.title,text:(document.body?.innerText||'').slice(0,${Number(p.maxChars??60000)})})`;result=thorium?await read(expression,lightRead):await call('browser_evaluate',{function:`() => (${expression})`});break;}
      case 'eval': if(!p.expression)throw new Error('expression is required'); result=thorium?await read(p.expression,lightRead):await call('browser_evaluate',{function:`() => (${p.expression})`});break;
      case 'click': if(thorium)result=await targetAction('await element.click();');else if(p.ref)result=await call('browser_click',{ref:p.ref});else {await run(`await ${this.locator(p)}.click();`);result=await snap();}break;
      case 'type': if(p.value===undefined)throw new Error('value is required'); if(thorium)result=await targetAction(`await element.fill(${JSON.stringify(p.value)});${p.submit?"if(!await element.evaluate(e=>e.isConnected))throw Error('Input replaced after fill; not submitted'); await element.press('Enter');":''}`);else if(p.ref)result=await call('browser_type',{ref:p.ref,text:p.value,submit:p.submit??false});else {await run(`await ${this.locator(p)}.fill(${JSON.stringify(p.value)});${p.submit?`await ${this.locator(p)}.press('Enter');`:''}`);result=await snap();}break;
      case 'press': if(!p.key)throw new Error('key is required'); if(p.ref||p.selector||p.role||p.targetText){if(thorium)result=await targetAction(`await element.press(${JSON.stringify(p.key)});`);else{await run(`await ${this.locator(p)}.press(${JSON.stringify(p.key)});`);result=await snap();}}else result=await call('browser_press_key',{key:p.key});break;
      case 'wait': if(p.ref||p.selector||p.role||p.targetText){result=await run(`await ${this.locator(p)}.waitFor({state:'visible'});`,{'pi/action-snapshot':true});if(!thorium)result=await snap();}else result=await call('browser_wait_for',{time:(p.milliseconds??1000)/1000});break;
      case 'screenshot': result=await call('browser_take_screenshot',{type:'png',fullPage:p.fullPage??false});break;
      case 'tabs': result=await call('browser_tabs',{action:'list'});break;
      case 'select_tab':
        if(p.tabIndex!==0)throw new Error('Each session owns one fixed tab: only tabIndex 0 is available');
        result=await snap();break;
      case 'new_tab':
        await this.log('fixed-tab-reused',{reason:'new_tab navigates this session\'s leased tab'});
        result=p.url?await call('browser_navigate',{url:p.url}):await snap();break;
      case 'close_tab':
        await this.log('fixed-tab-retained',{reason:'close_tab clears the page without deleting the fixed tab'});
        result=await call('browser_navigate',{url:'about:blank'});this.needsNavigation=false;break;
      case 'handoff':
        if(this.browser.id==='thorium') {
          const ack=await run(`return await page.evaluate('/* pi-explicit-handoff-v1 */ 0');`);
          const value=ack.content?.find(c=>c.type==='text')?.text.match(/### Result\s*\n([\s\S]*?)(?:\n### |$)/)?.[1];
          if(!value||JSON.parse(value)!=='pi-thorium-handoff-confirmed')throw new Error('Thorium did not confirm handoff; use the managed extension with explicit handoff support.');
        } else await run('await page.bringToFront();');
        result={content:[{type:'text',text:'Asked the daily browser to show this page to the user in a foreground window. Tell the user exactly what to do there (log in, solve the captcha, confirm), then poll with text/eval until it is done. If they cannot see the window, give them the page URL.'}]};break;
      case 'close': await this.detach();return {content:[{type:'text',text:`Extension connection detached; daily ${this.browser.name} and its login state were retained.`}],details:{action:p.action,mode:this.status().mode}};
      default: throw new Error(`Unsupported browser action: ${p.action}`);
    }
    if(['open','goto','new_tab'].includes(p.action) && p.url) this.needsNavigation = false;
    const content=[];
    for(const item of result.content||[]) {
      if(item.type!=='text'){content.push(item);continue;}
      let text=this.redact?.(item.text)??item.text;
      if(lightRead)text=text.replace(/\n### Ran Playwright code[\s\S]*?(?=\n### |$)/,'');
      const links=[...text.matchAll(/\[Snapshot\]\(([^\r\n]+\.yml)\)/g)];
      // 非 snapshot 动作附带的快照只留开头：09-25~10-02 的 55 次大结果（均 4 万字符）里仅 2 次下一步用了其中的 ref。
      const snapCap=p.action==='snapshot'?45000:SIDE_SNAPSHOT_CHARS;
      for(const link of links){const file=path.isAbsolute(link[1])?path.resolve(link[1]):path.resolve(this.outputDir,link[1]);const relative=path.relative(this.outputDir,file);if(relative.startsWith('..')||path.isAbsolute(relative)||!/^page-[^/\\]+\.yml$/.test(path.basename(file)))continue;try{const yml=await fs.readFile(file,'utf8');text+='\n\n'+yml.slice(0,snapCap);if(yml.length>snapCap){text+=`\n[快照已截至 ${snapCap} 字符，全文 ${yml.length} 字符：${file.replaceAll('\\','/')}；找 ref 可 grep 该文件或用 action=snapshot]`;await this.log('extension-side-snapshot-capped',{action:p.action,chars:yml.length,cap:snapCap});}}catch(error){await this.log('extension-snapshot-read-failed',{reason:error.code,file});}}
      text=this.redact?.(text)??text;
      if(text.length>60000){const file=path.join(this.outputDir,`result-${Date.now()}.txt`);await fs.writeFile(file,text,'utf8');await this.log('extension-result-truncated',{file,chars:text.length});text=text.slice(0,60000)+`\n[Truncated; full text: ${file}]`;}
      content.push({type:'text',text:this.redact?.(text)??text});
    }
    // A lightweight read already has an RPC result record; don't wait on a second disk write.
    if(!lightRead)await this.log('extension-action',{action:p.action});
    return {content,details:{action:p.action,mode:this.status().mode,runtimeCodeSha256:this.runtimeCodeSha256}};
  }
  async detach() {
    this.generation=(this.generation??0)+1;
    if(this.closing)return this.closing;
    const child=this.child;if(!child)return {detached:false,alreadyDetached:true};
    this.child=null;
    for(const request of this.pending.values()){clearTimeout(request.timer);request.reject(new Error('Extension connection detached; pending action outcome may be unknown'));}this.pending.clear();
    this.closing=(async()=>{
      let forced=false,timer;
      const exited=new Promise(resolve=>{if(child.exitCode!==null||child.signalCode!==null)return resolve();child.once('exit',resolve);});
      try{
        child.stdin.end();
        // Same existing RPC deadline; EOF lets MCP dispose its own CDP connection.
        timer=setTimeout(()=>{forced=true;child.kill();},30000);
        await exited;
      }finally{clearTimeout(timer);}
      await this.log('extension-detach',{pid:child.pid,exited:true,forced});
      return {detached:true,exited:true,forced};
    })().finally(()=>{this.closing=null;});
    return this.closing;
  }
  async close(){return this.detach();}
}
