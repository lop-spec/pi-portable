import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import http from 'node:http';
import {localFetch,memoryConnection} from '../src/desktop/local-http.mjs';
for(const [method,status] of [['HEAD',200],['GET',204],['GET',205],['GET',304]]){
 test(`${method} ${status} with gzip metadata cannot crash the backend`,()=>{
  const output=execFileSync(process.execPath,[fileURLToPath(new URL('./fixtures/local-http-empty.mjs',import.meta.url)),method,String(status)],{windowsHide:true,encoding:'utf8'});
  assert.match(output,/EMPTY_RESPONSE_OK/);
 });
}
test('HEAD preserves representation metadata without starting a decoder',async()=>{
 const server=http.createServer((_q,res)=>{res.writeHead(200,{'content-encoding':'gzip','content-length':'123'});res.end();});
 const response=await localFetch('http://piweb.invalid/',{method:'HEAD'},{createConnection:memoryConnection(server)});
 assert.equal(response.body,null);assert.equal(response.headers.get('content-encoding'),'gzip');assert.equal(response.headers.get('content-length'),'123');
});
test('corrupt compressed content rejects only its body read',async()=>{
 const server=http.createServer((_q,res)=>{res.writeHead(200,{'content-encoding':'gzip'});res.end('not gzip');});
 const response=await localFetch('http://piweb.invalid/',undefined,{createConnection:memoryConnection(server)});
 await assert.rejects(response.text(),error=>/header|gzip|compression|data/i.test(String(error.message)+' '+String(error.cause?.message)));
});
