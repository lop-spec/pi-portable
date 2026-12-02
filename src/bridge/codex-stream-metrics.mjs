// Observe only: never rewrite or retain the model's complete response.
const TAIL_BUDGET_BYTES = 128 * 1024;

export function createTailRing(budget = TAIL_BUDGET_BYTES) {
  const chunks = [];
  let held = 0, total = 0;
  return {
    push(chunk) {
      total += chunk.length;
      if (chunk.length >= budget) {
        chunks.length = 0;
        // Copy the suffix: subarray alone would keep the large backing buffer alive.
        chunks.push(Buffer.from(chunk.subarray(-budget)));
        held = budget;
        return;
      }
      chunks.push(chunk);
      held += chunk.length;
      while (held > budget) {
        const excess = held - budget;
        if (chunks[0].length <= excess) held -= chunks.shift().length;
        else { chunks[0] = Buffer.from(chunks[0].subarray(excess)); held -= excess; }
      }
    },
    get totalBytes() { return total; },
    text() { return Buffer.concat(chunks, held).toString('utf8'); },
  };
}

const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
// Text, tool arguments and partial JSON are not evidence of token usage or tier.
// If a large terminal event has fallen outside the observation tail, report
// unknown rather than guessing from matching words inside model output.
export function extractUsage(tailText) {
  let response;
  for (const block of String(tailText || '').split(/\r?\n\r?\n/u)) {
    const data = block.split(/\r?\n/u).filter(line => line.startsWith('data:')).map(line => line.slice(5).replace(/^ /u, '')).join('\n');
    if (!data || data === '[DONE]') continue;
    try {
      const event = JSON.parse(data);
      if (event.type === 'response.completed' || event.type === 'response.incomplete') response = event.response;
    } catch { /* truncated or non-JSON events have no trustworthy usage */ }
  }
  const usage = response?.usage;
  return {
    inputTokens: count(usage?.input_tokens),
    cachedInputTokens: count(usage?.input_tokens_details?.cached_tokens),
    outputTokens: count(usage?.output_tokens),
    reasoningTokens: count(usage?.output_tokens_details?.reasoning_tokens),
    serviceTier: typeof response?.service_tier === 'string' ? response.service_tier : null,
  };
}

export function computeThroughput({ firstByteAt, endAt, outputTokens }) {
  const streamMs = Math.max(0, Math.round(endAt - firstByteAt));
  const tokens = Number(outputTokens);
  const tokPerSec = Number.isFinite(tokens) && tokens > 0 && streamMs >= 100
    ? Number((tokens / (streamMs / 1000)).toFixed(1))
    : null;
  return { streamMs, tokPerSec };
}
