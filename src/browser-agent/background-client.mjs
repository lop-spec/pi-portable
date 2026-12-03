import fs from 'node:fs/promises';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {backgroundConfig} from './vendor/playwright-extension/pi-background-config.mjs';
export async function brokerRequest(route,token,options={},baseUrl=backgroundConfig.baseUrl) {
  const response=await fetch(baseUrl+route,{...options,headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},signal:AbortSignal.timeout(options.timeoutMs??1500)});
  if(!response.ok)throw new Error(`Background broker HTTP ${response.status}`);
  return response.json();
}
export async function ensureBackgroundBroker({dataRoot,authFile,token,requireExtension=true,baseUrl=backgroundConfig.baseUrl,allowStart=true}) {
  const target=new URL(baseUrl);
  if(target.protocol!=='http:'||target.hostname!=='127.0.0.1'||!target.port||target.username||target.password||target.pathname!=='/'||target.search||target.hash)throw new Error('Invalid local broker endpoint');
  const request=route=>brokerRequest(route,token,{},baseUrl);
  let state;
  try {state=await request('/health');}catch(error){
    if(error.message.startsWith('Background broker HTTP'))throw error;
    if(error.cause?.code!=='ECONNREFUSED')throw error; // A slow response does not mean the listener is absent.
    if(!allowStart)throw new Error('The interactive Jisu background broker is unavailable; no Thorium or isolated-browser fallback was attempted');
    const logFile=path.join(dataRoot,'browser-agent','background-broker.log');
    await fs.mkdir(path.dirname(logFile),{recursive:true});
    const log=await fs.open(logFile,'a');
    try {
      const child=spawn(process.execPath,[fileURLToPath(new URL('./background-broker.mjs',import.meta.url)),authFile],{windowsHide:true,detached:true,shell:false,stdio:['ignore',log.fd,log.fd],env:{...process.env,PI_BACKGROUND_BROKER_URL:baseUrl}});
      child.on('error',error=>console.error('[browser] background-broker-start-failed: '+error.message));
      child.unref();
    }finally{await log.close();}
    for(let attempt=0;attempt<20;attempt++){await new Promise(resolve=>setTimeout(resolve,150));try{state=await request('/health');break;}catch{}}
  }
  if(state?.service!=='pi-background-browser'||state.protocol!==backgroundConfig.protocol)throw new Error('Background broker unavailable or incompatible; refusing foreground fallback');
  const stale=state=>state?.pollAgeMs!==undefined?(state.pollAgeMs===null||state.pollAgeMs>6000):Date.now()-state.lastPoll>6000;
  if(requireExtension){
    for(let attempt=0;stale(state)&&attempt<20;attempt++){await new Promise(resolve=>setTimeout(resolve,200));state=await request('/health');}
    if(stale(state))throw new Error('The Pi Background extension is not connected. Install/reload the managed unpacked extension; no foreground or native-CDP fallback will be used.');
  }
  return state;
}
