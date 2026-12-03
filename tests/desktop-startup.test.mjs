import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import vm from 'node:vm';
import {gzipSync,brotliCompressSync,deflateSync} from 'node:zlib';
import {desktopAssets} from '../src/desktop/static-assets.mjs';
import {localFetch,memoryConnection,waitForBackend} from '../src/desktop/local-http.mjs';

const dir=fs.mkdtempSync(path.join(os.tmpdir(),'piweb-static-'));
test.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
for(const sub of ['.next/server/app','.next/static/chunks','public/icons'])fs.mkdirSync(path.join(dir,sub),{recursive:true});
fs.writeFileSync(path.join(dir,'.next/server/app/index.html'),'<html><head></head><body><textarea aria-label="消息"></textarea></body></html>');
fs.writeFileSync(path.join(dir,'.next/static/chunks/a.js'),'window.asset=1');
fs.writeFileSync(path.join(dir,'public/icons/a.svg'),'<svg/>');
const archive=path.join(dir,'archive.js');fs.writeFileSync(archive,'window.archive=1');
const serve=desktopAssets(dir,archive);
const req=(url,init)=>new Request('https://piweb.invalid'+url,init);

test('actual built document loads without a ready backend or a second splash',async()=>{
 const r=await serve(req('/?session=abc'));
 const html=await r.text();
 assert.match(html,/<textarea/);assert.match(html,/__pi_archive_ui\.[a-f0-9]+\.js/);
 assert.equal(r.headers.get('cache-control'),'no-store');
 const src=html.match(/src="([^"]+)/)[1];
 assert.equal(await (await serve(req(src))).text(),'window.archive=1');
});
for(const [url,type,text] of [['/_next/static/chunks/a.js','text/javascript; charset=utf-8','window.asset=1'],['/icons/a.svg','image/svg+xml','<svg/>']]){
 test('packaged asset '+url,async()=>{
  const r=await serve(req(url));assert.equal(r.status,200);assert.equal(r.headers.get('content-type'),type);assert.equal(await r.text(),text);
  const h=await serve(req(url,{method:'HEAD'}));assert.equal(h.body,null);assert.equal(h.headers.get('content-length'),String(Buffer.byteLength(text)));
 });
}
for(const url of ['/_next/static/%2e%2e%2fserver/app/index.html','/icons/%2e%2e%5carchive.js','/icons/a.svg%3Astream','/%00','/%ZZ']){
 test('rejects encoded path escape '+url,async()=>{const r=await serve(req(url));assert.equal(r?.status,400);});
}
test('does not intercept APIs, mutations, missing assets or React navigation payloads',async()=>{
 for(const [url,init] of [['/api/sessions'],['/__pi_account_usage'],['/missing.js'],['/',{method:'POST'}],['/?_rsc=1'],['/',{headers:{rsc:'1'}}]])assert.equal(await serve(req(url,init)),null);
});
test('cancel an API before backend ready without resubmitting it',async()=>{
 const c=new AbortController();const reason=new Error('cancel');const p=waitForBackend(new Promise(()=>{}),c.signal);c.abort(reason);await assert.rejects(p,e=>e===reason);
 await assert.rejects(waitForBackend(Promise.resolve(),c.signal),e=>e===reason);
 assert.equal(await waitForBackend(Promise.resolve(42),new AbortController().signal),42);
 await assert.rejects(waitForBackend(Promise.reject(new Error('failed')),new AbortController().signal),/failed/);
});
test('non-Fetch status rejects instead of throwing from an HTTP callback',async()=>{
 const server=http.createServer((_q,s)=>{s.writeHead(700);s.end('bad');});
 await assert.rejects(localFetch('http://piweb.invalid/',undefined,{createConnection:memoryConnection(server)}),/status/i);
});
test('Connection-nominated headers are removed on both sides',async()=>{
 const server=http.createServer((q,s)=>{assert.equal(q.headers['x-hop'],undefined);s.writeHead(200,{Connection:'x-hop','x-hop':'private','x-normal':'keep'});s.end('ok');});
 const r=await localFetch('http://piweb.invalid/',{headers:{Connection:'x-hop','x-hop':'private'}},{createConnection:memoryConnection(server)});
 assert.equal(await r.text(),'ok');assert.equal(r.headers.get('x-hop'),null);assert.equal(r.headers.get('x-normal'),'keep');
});
for(const [encoding,zip] of [['gzip',gzipSync],['br',brotliCompressSync],['deflate',deflateSync]]){
 test('compressed streaming response '+encoding,async()=>{
  const body=zip('中文执行结果');const server=http.createServer((_q,s)=>{s.writeHead(200,{'content-encoding':encoding,'content-length':String(body.length)});s.end(body);});
  const r=await localFetch('http://piweb.invalid/',undefined,{createConnection:memoryConnection(server)});
  assert.equal(await r.text(),'中文执行结果');assert.equal(r.headers.get('content-length'),null);assert.equal(r.headers.get('content-encoding'),null);
 });
}
test('startup retains one window, preserves drafts and loads the SDK lazily',()=>{
 const main=fs.readFileSync(new URL('../src/desktop/main.mjs',import.meta.url),'utf8');
 const backend=fs.readFileSync(new URL('../src/desktop/backend.mjs',import.meta.url),'utf8');
 const shell=fs.readFileSync(new URL('../src/desktop/desktop-window.mjs',import.meta.url),'utf8');
 const transport=fs.readFileSync(new URL('../src/desktop/pi-transport.mjs',import.meta.url),'utf8');
 assert.match(main,/window = createDesktopWindow/);
 assert.ok(main.indexOf('window = createDesktopWindow')<main.indexOf('const pid = await ready'));
 let second,close,shown=0,hidden=0,saved=0,prevented=0,closing=false;
 const context=vm.createContext({app:{on:(_name,fn)=>{second=fn;}},win:{on:(_name,fn)=>{close=fn;},hide:()=>hidden++},showWindow:()=>shown++,remember:()=>saved++,isClosing:()=>closing});
 vm.runInContext(main.split('\n').find(line=>line.includes("app.on('second-instance'")),context);
 second(null,['desktop']);assert.equal(shown,1);second(null,['--desktop-background']);assert.equal(shown,1);
 vm.runInContext(shell.split('\n').find(line=>line.includes("win.on('close'")),context);
 close({preventDefault:()=>prevented++});assert.equal(hidden,1);assert.equal(prevented,1);assert.equal(saved,1);
 closing=true;close({preventDefault:()=>prevented++});assert.equal(hidden,1);assert.equal(prevented,1);assert.equal(saved,2);
 assert.match(shell,/label: '退出'/);
 assert.doesNotMatch(backend+transport,/await import\(pathToFileURL\(path.join\(path.dirname\(agentPackage\)/);
 assert.match(transport,/settings-manager/);assert.doesNotMatch(main,/25000/);
});
