import test from 'node:test';import assert from 'node:assert/strict';
import {createTailRing,extractUsage,computeThroughput} from '../src/bridge/codex-stream-metrics.mjs';
const empty={inputTokens:null,cachedInputTokens:null,outputTokens:null,reasoningTokens:null,serviceTier:null};
const event=response=>'event: response.completed\ndata: '+JSON.stringify({type:'response.completed',response})+'\n\n';
test('text, tool results and unfinished events are not usage evidence',()=>{
 assert.deepEqual(extractUsage('data: '+JSON.stringify({type:'response.output_text.delta',delta:'"output_tokens":900, "service_tier":"priority"'})+'\n\n'),empty);
 assert.deepEqual(extractUsage('"input_tokens":123,"output_tokens":900'),empty);
 assert.deepEqual(extractUsage('data: {"type":"response.completed","response":{"usage":{"input_tokens":9'),empty);
});
test('take usage and tier from the actual final response object, never matching nested output',()=>{
 const usage={input_tokens:100,output_tokens:21,input_tokens_details:{cached_tokens:70},output_tokens_details:{reasoning_tokens:12}};
 assert.deepEqual(extractUsage(event({usage,service_tier:'default',output:[{input_tokens:999,output_tokens:888,service_tier:'priority'}]})),{inputTokens:100,cachedInputTokens:70,outputTokens:21,reasoningTokens:12,serviceTier:'default'});
});
test('SSE multiline data and CRLF are decoded; unavailable counts stay null',()=>{
 const s='event: response.completed\r\ndata: {"type":"response.completed",\r\ndata: "response":{"usage":{"output_tokens":7}}}\r\n\r\n';
 assert.deepEqual(extractUsage(s),{...empty,outputTokens:7});
 assert.deepEqual(extractUsage(event({usage:{output_tokens:-1,input_tokens:'99',output_tokens_details:{reasoning_tokens:Infinity}}})),empty);
});
test('tail budget bounds bytes even if one network chunk is larger than the budget',()=>{
 const ring=createTailRing(16);ring.push(Buffer.alloc(10000,65));assert.equal(Buffer.byteLength(ring.text()),16);ring.push(Buffer.from('end'));assert.equal(ring.text(),'A'.repeat(13)+'end');assert.equal(ring.totalBytes,10003);
});
test('the tail is the exact suffix across different chunk sizes',()=>{
 const data=Buffer.from('一二三四 five six '.repeat(100));
 for(const size of [1,7,17,10000]){const ring=createTailRing(100);for(let i=0;i<data.length;i+=size)ring.push(data.subarray(i,i+size));assert.equal(ring.text(),data.subarray(-100).toString('utf8'));assert.equal(ring.totalBytes,data.length);}
});
test('throughput uses final output tokens and elapsed stream time',()=>{assert.deepEqual(computeThroughput({firstByteAt:100,endAt:1100,outputTokens:20}),{streamMs:1000,tokPerSec:20});assert.equal(computeThroughput({firstByteAt:100,endAt:200,outputTokens:null}).tokPerSec,null);});
