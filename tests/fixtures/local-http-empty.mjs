import http from 'node:http';
import {localFetch,memoryConnection} from '../../src/desktop/local-http.mjs';
const method=process.argv[2]||'HEAD',status=Number(process.argv[3]||200);
const server=http.createServer((_q,res)=>{res.writeHead(status,{'content-encoding':'gzip','content-length':method==='HEAD'?'123':'0'});res.end();});
const reply=await localFetch('http://piweb.invalid/',{method},{createConnection:memoryConnection(server)});
if(reply.body!==null)throw Error('Empty response has a body');
await new Promise(resolve=>setImmediate(resolve));
console.log('EMPTY_RESPONSE_OK');
