import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import vm from 'node:vm';import {PassThrough,Readable} from 'node:stream';
import {createTailRing,extractUsage,computeThroughput} from '../src/bridge/codex-stream-metrics.mjs';
const source=fs.readFileSync(new URL('../src/bridge/codex-responses-proxy.mjs',import.meta.url),'utf8').replaceAll('\r\n','\n');
const start=source.indexOf('  const tail = createTailRing();');const end=source.indexOf('\n}\n\nconst lifecycle',start);
assert.ok(start>0&&end>start);
const wire=vm.runInNewContext(`(function(upRes,res,selected,recordMetric){const finalMeta={startedAt:0,ttfbMs:0};const req={headers:{}};const accountUsageMonitor=null;const summaryOverride=null;const log=()=>{};${source.slice(start,end)} })`,{Buffer,performance,createTailRing,extractUsage,computeThroughput});
test('actual bridge forwarding pauses a slow client and keeps every byte unchanged',async()=>{
 let produced=0;const total=1000;const part=Buffer.alloc(1024,65);
 const input=new Readable({highWaterMark:1024,read(){if(produced++<total)this.push(part);else this.push(null);}});input.statusCode=200;
 const output=new PassThrough({highWaterMark:8});const metrics=[];
 wire(input,output,{prefixChunks:[Buffer.from('prefix')]},m=>metrics.push(m));
 await new Promise(setImmediate);
 assert.ok(produced<total,`read ${produced} chunks without a client; backpressure was ignored`);
 let bytes=0;for await(const chunk of output){bytes+=chunk.length;}
 assert.equal(bytes,total*part.length+6);assert.equal(metrics.length,1);assert.equal(metrics[0].bytes,bytes);
 assert.doesNotMatch(source.slice(start,end),/chunks\.push|Buffer\.from\(chunk\)/,'no unused second copy of the complete response');
});
test('an upstream already consumed by overload inspection still returns its captured prefix',async()=>{
 const output=new PassThrough();const metrics=[];
 wire({readableEnded:true,statusCode:200},output,{prefixChunks:[Buffer.from('complete body')]},m=>metrics.push(m));
 let body='';for await(const chunk of output)body+=chunk;assert.equal(body,'complete body');assert.equal(metrics.length,1);
});
