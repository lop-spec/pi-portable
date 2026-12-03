import { json, streamPiResponse } from './responses.mjs';

export const modelRoute = (method, url) => (method === 'GET' && url === '/v1/models') || (method === 'POST' && url === '/v1/responses');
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
    if (!/^application\/json\b/iu.test(req.headers['content-type'] || '') || !/^\d+$/u.test(req.headers['content-length'] || '')) {
      return jsonError(res, 400, 'Expected a Responses API JSON body');
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let body;
    try { body = JSON.parse(Buffer.concat(chunks)); }
    catch { return jsonError(res, 400, 'Expected valid JSON.'); }
    if (!body || Array.isArray(body) || typeof body !== 'object') return jsonError(res, 400, 'Expected a Responses request object.');
    await streamPiResponse(res, body, sessionId(req.headers.session_id), models, abort.signal);
  } catch {
    if (abort.signal.aborted || res.destroyed) return;
    if (res.headersSent) res.destroy();
    else jsonError(res, 502, 'Pi Web could not load this model connection.');
  }
}
