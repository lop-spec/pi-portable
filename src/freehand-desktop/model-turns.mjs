import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { json, streamPiResponse } from './responses.mjs';

const TURN = /^[a-f0-9]{32}$/u;
export const turnId = value => typeof value === 'string' && TURN.test(value) ? value : null;
const sse = (type, fields) => `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
const error = (code, message) => sse('error', { code, message });
const retired = Symbol('retired');

// One private worker per Freehand kernel. Dropping a subscriber must not cancel its model.
// Keep the terminal response until the kernel has parsed it, then discard the payload.
export function createModelTurns({ heartbeatMs = 5000 } = {}) {
  const turns = new Map();
  const cancelled = error('freehand_turn_closed', 'The original web model turn has been closed.');
  function close(id, consumed = false) {
    const turn = turns.get(id);
    turns.set(id, retired);
    if (!turn || turn === retired) return;
    if (!consumed || !turn.done) turn.controller.abort();
    if (!turn.done) {
      turn.frames.push(cancelled);
      turn.done = true;
      for (const wake of turn.waiters) wake();
    }
  }
  function start(id, signature, body, sessionId, models) {
    const turn = { signature, controller: new AbortController(), frames: [], done: false, waiters: new Set() };
    turns.set(id, turn);
    let status = 200;
    const output = {
      headersSent: false,
      get destroyed() { return turn.controller.signal.aborted; },
      writeHead(code) { status = code; this.headersSent = true; },
      write(frame) { turn.frames.push(frame); for (const wake of turn.waiters) wake(); return true; },
      end(value) {
        if (turn.done) return;
        if (value) {
          let detail;
          try { detail = JSON.parse(value).error; } catch {}
          this.write(error(detail?.code || 'provider_error', detail?.message || `Model request failed (${status}).`));
        }
        turn.done = true;
        for (const wake of turn.waiters) wake();
      },
    };
    void streamPiResponse(output, body, sessionId, models, turn.controller.signal).catch(() => {
      if (!turn.done) {
        output.write(error('provider_error', 'The web model transport stopped before it returned a result.'));
        output.end();
      }
    });
    return turn;
  }
  async function reply(id, res, raw, body, sessionId, models, signal, after) {
    const signature = createHash('sha256').update(sessionId || '').update('\0').update(raw).digest('hex');
    let turn = turns.get(id);
    if (turn === retired) return json(res, 410, { error: { code: 'freehand_turn_closed', message: 'The original web model turn has been closed.' } });
    if (turn && turn.signature !== signature) return json(res, 400, { error: { code: 'freehand_turn_changed', message: 'Cannot resend a changed request under the original turn ID.' } });
    if (!turn && (after || res.req.headers['x-freehand-resume'] === '1')) return json(res, 404, { error: { code: 'freehand_turn_unknown', message: 'The original web turn is no longer available; it was not sent again.' } });
    if (!turn) turn = start(id, signature, body, sessionId, models);
    if (after > turn.frames.length) return json(res, 400, { error: { code: 'freehand_turn_cursor', message: 'Invalid resume position.' } });
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store' });
    res.flushHeaders();
    let i = after;
    const write = async frame => {
      if (!res.write(frame)) await new Promise((resolve, reject) => {
        const stop = () => { res.off('drain', drain); reject(signal.reason); };
        const drain = () => { signal.removeEventListener('abort', stop); resolve(); };
        res.once('drain', drain);
        if (signal.aborted) stop();
        else signal.addEventListener('abort', stop, { once: true });
      });
    };
    // Multiple subscribers have independent cursors, and a single notification wakes them all.
    while (!signal.aborted) {
      while (i < turn.frames.length && !signal.aborted) await write(turn.frames[i++]);
      if (turn.done || signal.aborted) break;
      await write(': keep-alive\n\n');
      if (i < turn.frames.length || turn.done || signal.aborted) continue;
      const wait = new AbortController();
      const wake = () => wait.abort();
      turn.waiters.add(wake);
      signal.addEventListener('abort', wake, { once: true });
      try { await delay(heartbeatMs, undefined, { signal: wait.signal }); }
      catch (e) { if (e.name !== 'AbortError') throw e; }
      finally {
        signal.removeEventListener('abort', wake);
        turn.waiters.delete(wake);
      }
    }
    if (!signal.aborted) res.end();
  }
  return { close, reply };
}
