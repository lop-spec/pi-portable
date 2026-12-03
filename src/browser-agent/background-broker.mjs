import http from 'node:http';
import fs from 'node:fs/promises';
import {randomUUID,timingSafeEqual} from 'node:crypto';
import {backgroundConfig} from './vendor/playwright-extension/pi-background-config.mjs';
const {token}=JSON.parse(await fs.readFile(process.argv[2],'utf8'));
if(!/^[A-Za-z0-9_-]{43}$/.test(token))throw new Error('Invalid local extension token');
const origin=`chrome-extension://${backgroundConfig.extensionId}`;
const base=new URL(backgroundConfig.baseUrl);
const tickets=new Map(), events=[];
let sequence=0,lastPoll=0,lastPollMono=null;
const log=(event,details={})=>console.log(JSON.stringify({at:new Date().toISOString(),event,...details}));
const authorized=req=>{const provided=Buffer.from(req.headers.authorization||''),expected=Buffer.from('Bearer '+token);return provided.length===expected.length&&timingSafeEqual(provided,expected);};
const server=http.createServer(async(req,res)=>{
  const reply=(status,value)=>{res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store','Access-Control-Allow-Origin':origin,'Access-Control-Allow-Headers':'Authorization, Content-Type','Access-Control-Allow-Methods':'GET, POST, OPTIONS'});res.end(JSON.stringify(value));};
  try {
    if(req.headers.host!==base.host||req.headers.origin&&req.headers.origin!==origin){log('rejected-origin');return reply(403,{error:'Origin rejected'});}
    if(req.method==='OPTIONS')return reply(200,{});
    if(!authorized(req)){log('rejected-auth');return reply(401,{error:'Extension authentication required'});}
    const url=new URL(req.url,base);
    for(const [id,t] of tickets)if(performance.now()-t.created>45000){tickets.delete(id);log('invitation-expired',{id});}
    let body={};
    if(req.method==='POST'){const chunks=[];let bytes=0;for await(const chunk of req){bytes+=chunk.length;if(bytes>12000)return reply(413,{error:'Request too large'});chunks.push(chunk);}try{body=JSON.parse(Buffer.concat(chunks).toString('utf8')||'{}');}catch{return reply(400,{error:'Invalid JSON'});}if(!body||typeof body!=='object'||Array.isArray(body))return reply(400,{error:'JSON object required'});}
    if(url.pathname==='/health')return reply(200,{service:'pi-background-browser',protocol:backgroundConfig.protocol,pid:process.pid,lastPoll,pollAgeMs:lastPollMono===null?null:performance.now()-lastPollMono,build:'thorium-cdp-20261203-1'});
    if(url.pathname==='/connect'&&req.method==='POST'){
      const connect=new URL(body.url),relay=new URL(connect.searchParams.get('mcpRelayUrl'));
      if(connect.protocol!=='chrome-extension:'||connect.hostname!==backgroundConfig.extensionId||connect.pathname!=='/connect.html'||connect.searchParams.get('token')!==token||relay.protocol!=='ws:'||!['127.0.0.1','[::1]'].includes(relay.hostname))return reply(400,{error:'Invalid extension invitation'});
      const id=randomUUID();tickets.set(id,{id,url:connect.href,status:'waiting',created:performance.now()});log('invitation-queued',{id});return reply(200,{id});
    }
    if(url.pathname==='/poll'){
      lastPoll=Date.now();lastPollMono=performance.now();
      return reply(200,{tickets:[...tickets.values()].filter(t=>t.status==='waiting'||t.status==='cancelled').map(({id,url,status})=>({id,url,...status==='cancelled'?{cancel:true}:{}}))});
    }
    if(url.pathname==='/ack'&&req.method==='POST'){
      const t=tickets.get(body.id);if(!t)return reply(404,{error:'Invitation expired'});
      if(typeof body.success!=='boolean'||body.success&&!Number.isInteger(body.tabId))return reply(400,{error:'Explicit success and owned tab required'});
      if(t.status==='cancelled'&&body.success===false){t.status='failed';t.error='Invitation cancelled';return reply(200,{ok:true});}
      const next=body.success?'opened':'failed';
      if(t.status!=='waiting')return reply(t.status===next&&t.tabId===body.tabId?200:409,{ok:t.status===next,error:'Invitation already terminal'});
      t.status=next;t.error=typeof body.error==='string'?body.error.slice(0,300):undefined;t.tabId=body.tabId;
      log('invitation-'+t.status,{id:t.id,tabId:t.tabId,reason:t.error});return reply(200,{ok:true});
    }
    if(url.pathname.startsWith('/ticket/')&&url.pathname.endsWith('/cancel')&&req.method==='POST'){
      const t=tickets.get(url.pathname.slice(8,-7));if(!t)return reply(404,{error:'Invitation not found'});
      if(t.status==='waiting'||t.status==='opened'){t.status='cancelled';log('invitation-cancelled',{id:t.id});}return reply(200,{ok:true,status:t.status});
    }
    if(url.pathname.startsWith('/ticket/')){const t=tickets.get(url.pathname.slice(8));return t?reply(200,{status:t.status,error:t.error,tabId:t.tabId}):reply(404,{error:'Invitation not found'});}
    if(url.pathname==='/event'&&req.method==='POST'){
      if(!['tab-activated','window-focused','single-tab-state'].includes(body.kind))return reply(400,{error:'Invalid event'});
      events.push({seq:++sequence,at:body.at,kind:body.kind,tabId:body.tabId,windowId:body.windowId,
        ...(body.kind==='single-tab-state'?{tabCount:body.tabCount,connectionTabCount:body.connectionTabCount,playwrightGroupCount:body.playwrightGroupCount,activeTabs:body.activeTabs}:{})});if(events.length>300)events.shift();return reply(200,{ok:true});
    }
    if(url.pathname==='/diagnostics')return reply(200,{sequence,lastPoll,events});
    log('unknown-route',{path:url.pathname});reply(404,{error:'Unknown route'});
  }catch(error){log('request-failed',{code:error.code??error.name});reply(500,{error:'Background broker request failed'});}
});
server.on('error',error=>{log('listen-failed',{reason:error.code});process.exitCode=1;});
server.listen(Number(base.port),base.hostname,()=>log('listening',{pid:process.pid,address:backgroundConfig.baseUrl}));
