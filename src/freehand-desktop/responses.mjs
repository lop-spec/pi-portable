import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { encode } from 'gpt-tokenizer/encoding/o200k_base';

const prefix = 'piweb-v1:';
const hash = text => createHash('sha256').update(text).digest('base64url');
const opaque = value => prefix + Buffer.from(JSON.stringify(value)).toString('base64url');
const decode = value => {
  if (typeof value !== 'string' || !value.startsWith(prefix)) return null;
  try { return JSON.parse(Buffer.from(value.slice(prefix.length), 'base64url').toString('utf8')); }
  catch { return null; }
};
const text = value => ({ type: 'text', text: String(value ?? '') });
const timestamp = 0;
const zeroUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const parts = value => (Array.isArray(value) ? value.map(block => {
  if (['input_text', 'output_text', 'text'].includes(block.type)) return text(block.text);
  if (block.type === 'refusal') return text(block.refusal);
  if (block.type === 'input_image') {
    const src = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\r\n]+)$/iu.exec(block.image_url || '');
    if (!src) throw new Error('An image must contain local base64 image data.');
    return { type: 'image', mimeType: src[1], data: src[2] };
  }
  throw new Error('Unsupported Freehand message content.');
}) : [text(value)]);
const identity = model => ({ provider: model.provider, api: model.api, model: model.model ?? model.id });

// Responses is the Freehand transcript format; Pi decides only how to send it
// to the chosen provider. Opaque provider signatures travel with the items in
// the transcript, not a side database, so an edit or deletion remains effective.
export function piContext(body, model) {
  const messages = [];
  const calls = new Map();
  let blocks = [], carried;
  function flush() {
    if (blocks.length) messages.push({ role: 'assistant', content: blocks, ...identity(carried?.model ?? model),
      usage: zeroUsage, stopReason: blocks.some(block => block.type === 'toolCall') ? 'toolUse' : 'stop', timestamp });
    blocks = [];
    carried = null;
  }
  for (const item of typeof body.input === 'string' ? [{ role: 'user', content: body.input }] : body.input || []) {
    if (item.type === 'reasoning') {
      const carry = decode(item.encrypted_content);
      if (!carry) continue;
      if (carry.start) { flush(); carried = carry; }
      if (carry.thinking?.type === 'thinking') blocks.push(carry.thinking);
      continue;
    }
    if (item.type === 'function_call') {
      const id = String(item.call_id);
      const signature = carried?.calls?.find(call => call.id === id && call.name === item.name && call.hash === hash(item.arguments || '{}'));
      const args = JSON.parse(item.arguments || '{}');
      if (!args || Array.isArray(args) || typeof args !== 'object') throw new Error('A tool call must have a JSON object as its arguments.');
      const block = { type: 'toolCall', id, name: item.name, arguments: args,
        ...(signature?.thoughtSignature && { thoughtSignature: signature.thoughtSignature }),
        ...(signature?.namespace && { namespace: signature.namespace }) };
      blocks.push(block);
      calls.set(id, item.name);
      continue;
    }
    if (item.role === 'assistant') {
      for (const part of parts(item.content)) {
        if (part.type !== 'text') throw new Error('Expected assistant text.');
        const signed = carried?.texts?.find(entry => entry.hash === hash(part.text));
        blocks.push(signed?.signature ? { ...part, textSignature: signed.signature } : part);
      }
      continue;
    }
    flush();
    if (item.type === 'function_call_output') {
      const id = String(item.call_id);
      if (!calls.has(id)) continue; // An edited transcript removed its matching call.
      messages.push({ role: 'toolResult', toolCallId: id, toolName: calls.get(id), isError: false, content: parts(item.output), timestamp });
    } else if (item.role === 'user') {
      messages.push({ role: 'user', content: parts(item.content), timestamp });
    } else if (item.role === 'developer' || item.role === 'system') {
      const content = parts(item.content);
      if (content.some(part => part.type !== 'text')) throw new Error('Expected text instructions.');
      messages.push({ role: 'system', content, timestamp });
    } else throw new Error('Unsupported Freehand transcript item.');
  }
  flush();
  const tools = (body.tools || []).map(tool => {
    if (tool.type !== 'function' || typeof tool.name !== 'string') throw new Error('Expected a function tool.');
    return { name: tool.name, description: tool.description || '', parameters: tool.parameters || { type: 'object' },
      ...(tool.strict === true && { constrainedSampling: { type: 'json_schema', strict: 'prefer' } }) };
  });
  return { systemPrompt: body.instructions || '', messages, tools };
}

function outputItems(message, id) {
  const material = message.content || [];
  const meta = { start: true, model: identity(message),
    texts: material.filter(block => block.type === 'text' && block.textSignature).map(block => ({ hash: hash(block.text), signature: block.textSignature })),
    calls: material.filter(block => block.type === 'toolCall' && (block.thoughtSignature || block.namespace)).map(block => ({
      id: block.id, name: block.name, hash: hash(JSON.stringify(block.arguments)), thoughtSignature: block.thoughtSignature, namespace: block.namespace,
    })) };
  const output = [];
  const reason = (value, summary = []) => ({ type: 'reasoning', id: `rs_${id}_${output.length}`, summary, encrypted_content: opaque(value) });
  for (const [i, part] of material.entries()) {
    // If there's a real reasoning item at the start, carry the metadata on it
    // instead of adding a second empty item.
    if (i === 0 && part.type !== 'thinking') output.push(reason(meta));
    if (part.type === 'thinking') {
      output.push(reason({ ...(i === 0 && meta), thinking: part }));
    } else if (part.type === 'text') {
      output.push({ type: 'message', id: `msg_${id}_${i}`, role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: part.text, annotations: [] }] });
    } else if (part.type === 'toolCall') {
      output.push({ type: 'function_call', id: `fc_${id}_${i}`, call_id: part.id,
        name: part.name, arguments: JSON.stringify(part.arguments), status: 'completed' });
    }
  }
  return output;
}

const count = value => Math.max(0, Number(value) || 0);
const responseUsage = message => {
  const u = message.usage || {};
  // Web replies do not expose billing usage. Count returned content separately;
  // do not fabricate provider token totals or change the 4,000-token boundary.
  const returned = !count(u.output) && message.provider === 'pi-chatgpt-web'
    ? (message.content || []).map(part => part.type === 'text' ? part.text :
      part.type === 'thinking' ? part.thinking : part.type === 'toolCall' ? part.name + String.fromCharCode(10) + JSON.stringify(part.arguments) : '').join(String.fromCharCode(10))
    : undefined;
  return { input_tokens: count(u.input) + count(u.cacheRead) + count(u.cacheWrite), output_tokens: count(u.output),
    input_tokens_details: { cached_tokens: count(u.cacheRead), cache_write_tokens: count(u.cacheWrite) },
    output_tokens_details: { reasoning_tokens: count(u.reasoning) },
    ...(returned !== undefined && { memory_output_tokens: encode(returned, { disallowedSpecial: new Set() }).length, memory_output_token_source: 'o200k_base' }),
    ...(Number.isFinite(u.cost?.total) && { cost_usd: u.cost.total }) };
};

function failure(message, status) {
  const value = String(message || '');
  if (/context_length_exceeded|context window|maximum context|prompt (?:is )?too long|context overflow|too many tokens/i.test(value)) {
    return { status: 400, code: 'context_length_exceeded', message: 'The context no longer fits the selected model.' };
  }
  if (status === 401 || status === 403 || /not configured|auth(?:entication)? failed|invalid.api.key|expired credential|login.required|sign.in required|请.*登录/i.test(value)) {
    return { status: status || 401, code: 'auth_error', message: 'The selected model needs its existing Pi Web connection to be signed in.' };
  }
  if (status === 429 || /rate.limit|quota|HTTP 429/i.test(value)) {
    return { status: 429, code: 'rate_limit_exceeded', message: 'The selected model is rate limited.' };
  }
  return { status: status >= 400 ? status : 502, code: 'provider_error', message: 'The selected Pi Web model did not complete this request.' };
}

export const json = (res, status, value, extra = {}) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...extra });
  res.end(JSON.stringify(value));
};

export async function streamPiResponse(res, body, sessionId, models, signal) {
  if (typeof body.model !== 'string' || !body.model) return json(res, 400, { error: { message: 'Choose a Pi Web model.' } });
  const route = await models.request(body, sessionId, signal);
  if (signal.aborted) return;
  if (!route) return json(res, 404, { error: { code: 'model_not_found', message: 'The selected model is no longer available in Pi Web.' } });
  let context;
  try { context = piContext(body, route.model); }
  catch (error) { return json(res, 400, { error: { code: 'invalid_input', message: error.message } }); }
  const id = randomUUID().replaceAll('-', '');
  const stream = body.stream !== false;
  let sent = false, upstream;
  const emit = async (type, value) => {
    if (!stream || signal.aborted || res.destroyed) return;
    if (!sent) {
      sent = true;
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store' });
    }
    if (!res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`) && !signal.aborted) await once(res, 'drain', { signal });
  };
  const fail = async message => {
    const { status, code, message: safe } = failure(message, upstream?.status);
    if (!sent) {
      const retry = upstream?.headers?.['retry-after'];
      return json(res, status, { error: { code, message: safe } }, retry ? { 'retry-after': retry } : {});
    }
    await emit('error', { code, message: safe });
    res.end();
  };
  try {
    for await (const event of route.open(context, result => { upstream = result; })) {
      if (signal.aborted || res.destroyed) return;
      if (event.type === 'text_delta') await emit('response.output_text.delta', { delta: event.delta, output_index: event.contentIndex });
      else if (event.type === 'thinking_delta') await emit('response.reasoning_summary_text.delta', { delta: event.delta });
      else if (event.type === 'thinking_end') await emit('response.reasoning_summary_part.done', {});
      else if (event.type === 'error') return await fail(event.error?.errorMessage);
      else if (event.type === 'done') {
        if (event.reason === 'deferred') return await fail('Deferred model output was not requested');
        const final = event.message;
        const incomplete = event.reason === 'length';
        const output = outputItems(final, id);
        const response = { id: `resp_${id}`, object: 'response', model: final.responseModel || body.model,
          status: incomplete ? 'incomplete' : 'completed', output, usage: responseUsage(final),
          ...(incomplete && { incomplete_details: { reason: 'max_output_tokens' } }) };
        if (!stream) return json(res, 200, response);
        for (const [output_index, item] of output.entries()) await emit('response.output_item.done', { output_index, item });
        await emit(incomplete ? 'response.incomplete' : 'response.completed', { response });
        res.end();
        return;
      }
    }
    if (!signal.aborted) await fail('Upstream stream ended');
  } catch (error) {
    if (!signal.aborted && !res.destroyed) await fail(error?.message);
  }
}
