import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { configurePiTransport } from '../desktop/pi-transport.mjs';
import { createFreehandModelRuntime } from './pi-models.mjs';
import { forwardFreehandModel, modelRoute } from './model-http.mjs';

// This worker outlives the window, not the native Freehand daemon. The login
// source is the existing Pi SDK; Freehand never receives an upstream secret.
process.stdin.once('end', () => process.exit(0));
const input = createInterface({ input: process.stdin, terminal: false });
const [token] = await once(input, 'line');
input.close();
process.stdin.resume();
if (!/^[A-Za-z0-9_-]{64}$/u.test(token)) throw new Error('Missing local Freehand model key');
const expected = Buffer.from('Bearer ' + token);
const [piProfile, appHome] = process.argv.slice(2);
const { data, packageRoot, accountHomes, egress } = JSON.parse(fs.readFileSync(path.join(piProfile, 'desktop.json'), 'utf8').replace(/^\uFEFF/u, ''));
if (![data, packageRoot, appHome].every(dir => path.isAbsolute(dir) && fs.statSync(dir).isDirectory())) throw new Error('Invalid local Pi model paths');
const { agentDir, fetchRoute } = await configurePiTransport({ data, appHome, accountHomes, egress });
globalThis.fetch = fetchRoute;
const models = createFreehandModelRuntime({ packageRoot, agentDir });
const server = http.createServer({ requestTimeout: 0 }, (req, res) => {
  const supplied = Buffer.from(req.headers.authorization || '');
  if (req.headers.origin || req.headers.host !== `127.0.0.1:${server.address().port}` ||
      supplied.length !== expected.length || !timingSafeEqual(supplied, expected) || !modelRoute(req.method, req.url)) {
    res.writeHead(403).end();
    return;
  }
  void forwardFreehandModel(req, res, models);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
process.stdout.write('FREEHAND_MODEL_READY ' + JSON.stringify({ port: server.address().port }) + '\n');
