import { json, streamPiResponse } from './responses.mjs';
import { createModelTurns, turnId } from './model-turns.mjs';

const turns = createModelTurns();

export const modelRoute = (method, url) => (method === 'GET' && url === '/v1/models') || ((method === 'POST' || method === 'DELETE') && url === '/v1/responses');
const sessionId = value => typeof value === 'string' && /^[\w-]{1,128}$/u.test(value) ? value : undefined;
function jsonError(res, status, message) {
  return json(res, status, { error: { message } });
}

export async function forwardFreehandModel(req, res, models) {
  if (req.headers.origin || !modelRoute(req.method, req.url)) return jsonError(res, 403, 'Freehand model route not available');
  const abort = new AbortController();
  res.once('close', () => abort.abort());
  try {
    if (req.method === 'GET') {
      const catalog = await models.catalog(abort.signal);
      if (!abort.signal.aborted) json(res, 200, catalog);
      return;
    }
    const id = turnId(req.headers['x-freehand-turn']);
    if (req.method === 'DELETE') {
      if (!id) return jsonError(res, 400, 'Expected a Freehand turn ID');
      turns.close(id, req.headers['x-freehand-consumed'] === '1');
      return res.writeHead(204).end();
    }
    if (!/^application\/json\b/iu.test(req.headers['content-type'] || '') || !/^\d+$/u.test(req.headers['content-length'] || '')) {
      return jsonError(res, 400, 'Expected a Responses API JSON body');
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let body;
    const raw = Buffer.concat(chunks);
    try { body = JSON.parse(raw); }
    catch { return jsonError(res, 400, 'Expected valid JSON.'); }
    if (!body || Array.isArray(body) || typeof body !== 'object') return jsonError(res, 400, 'Expected a Responses request object.');
    const session = sessionId(req.headers.session_id);
    if (id && body.stream !== false && body.model?.startsWith?.('pi-chatgpt-web/')) {
      const after = Number(req.headers['x-freehand-after'] || 0);
      if (!Number.isSafeInteger(after) || after < 0) return jsonError(res, 400, 'Invalid resume position');
      await turns.reply(id, res, raw, body, session, models, abort.signal, after);
    } else {
      await streamPiResponse(res, body, session, models, abort.signal);
    }
  } catch {
    if (abort.signal.aborted || res.destroyed) return;
    if (res.headersSent) res.destroy();
    else jsonError(res, 502, 'Pi Web could not load this model connection.');
  }
}
