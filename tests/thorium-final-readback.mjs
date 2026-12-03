import fs from 'node:fs/promises';import {createHash} from 'node:crypto';
import {ExtensionBrowserRuntime} from '../src/browser-agent/extension-runtime.mjs';
import {createFixedTabPool} from '../src/browser-agent/vendor/playwright-extension/pi-background-tab.mjs';
import {startBackgroundService,workerBridgeSource} from '../src/browser-agent/vendor/playwright-extension/pi-background-service.mjs';
const source=await fs.readFile(new URL('../src/browser-agent/vendor/playwright-extension/lib/background.mjs',import.meta.url),'utf8');
const Relay=new Function(source.replace(/^import .*;\r?\n/gm,'').replace('new PlaywrightExtension();','')+';return RelayConnection;')();
const expectedCodeSha256=createHash('sha256').update(Relay.toString()+createFixedTabPool.toString()+startBackgroundService.toString()+workerBridgeSource()).digest('hex');
const r=new ExtensionBrowserRuntime({dataRoot:'C:/Users/lop/AppData/Roaming/PiWebDesktop/runtime-data'});
const result={at:new Date().toISOString(),expectedCodeSha256};
const parse=res=>{const text=res.content.filter(c=>c.type==='text').map(c=>c.text).join('\n');const v=JSON.parse(text.match(/### Result\s*\n([\s\S]*?)(?:\n### |$)/)?.[1]||'null');return typeof v==='string'?JSON.parse(v):v;};
try{
 result.runtime=await r.call('browser_run_code',{code:"async page => await page.evaluate('/* pi-extension-build-v1 */ 0')"}).then(parse);
 result.matchesLive=result.runtime?.build==='thorium-cdp-20261203-2'&&result.runtime?.version==='0.4.0.8'&&result.runtime?.leaseOpen===true&&result.runtime?.codeSha256===expectedCodeSha256;
}catch(error){result.error=error.message;}
finally{result.detach=await r.detach();await fs.writeFile(new URL('thorium-final-readback.json',import.meta.url),JSON.stringify(result,null,2));}
console.log(JSON.stringify(result));
if(result.error||result.matchesLive!==true||!result.detach?.exited||result.detach?.forced)process.exitCode=1;
