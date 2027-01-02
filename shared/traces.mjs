// Shared readers for token-batch runs, ATIF documents and chat steps.
export const ROLE_NAMES = ['System', 'Developer', 'User', 'Assistant', 'Thinking', 'ToolCall', 'ToolResult', 'Environment'];
const ROLE_ALIASES = new Map();
for (const [i, name] of ROLE_NAMES.entries()) {
  ROLE_ALIASES.set(name.toLowerCase(), name);
  ROLE_ALIASES.set(String(i), name);
}
for (const [word, name] of Object.entries({
  human: 'User', agent: 'Assistant', ai: 'Assistant', chatbot: 'Assistant', gpt: 'Assistant', model: 'Assistant',
  reasoning: 'Thinking', toolcall: 'ToolCall', tool_call: 'ToolCall', tool: 'ToolResult', tool_result: 'ToolResult',
  toolresult: 'ToolResult', function: 'ToolResult', ipython: 'ToolResult', observation: 'ToolResult',
  env: 'Environment',
})) ROLE_ALIASES.set(word, name);

export function roleName(value) {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 255) return value;
  if (typeof value === 'string') {
    const known = ROLE_ALIASES.get(value.trim().toLowerCase());
    if (known) return known;
  }
  throw Object.assign(new Error(`Unknown role ${JSON.stringify(value)}. Use one of ${ROLE_NAMES.join(', ')} (in any case).`), {
    code: 'invalid_input',
  });
}

export function byteTokenizer(tokenizer) {
  return Boolean(tokenizer && tokenizer.vocab_size >= 256 &&
    ['utf8-bytes', 'chat-json-utf8-v1', 'bytes'].includes(tokenizer.name));
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function decodeMqtv(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const text = (at, len) => String.fromCharCode(...bytes.subarray(at, at + len));
  if (bytes.byteLength < 16) throw new Error('Short MQTV header');
  if (text(0, 4) !== 'MQTV' || view.getUint16(4, true) !== 1) throw new Error('Unknown MQTV format');
  const count = view.getUint16(6, true);
  const size = Number(view.getBigUint64(8, true));
  if (count < 1 || count > 64) throw new Error('Invalid MQTV target count');
  if (size > (8 << 20)) throw new Error('MQTV directory too large');
  if (size < 16 + count * 96 || size + 32 > bytes.byteLength) throw new Error('Invalid MQTV directory size');
  if (bytes.byteLength - size - 32 > (128 << 20)) throw new Error('MQTV reply too large');
  const rows = [];
  let pos = 16;
  for (let i = 0; i < count; i++) {
    const uid = bytes.subarray(pos, pos + 16);
    const hex = Buffer.from(uid).reverse().toString('hex');
    const runId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    if (!UUID_RE.test(runId)) throw new Error('Invalid MQTV run id');
    const tokenCount = Number(view.getBigUint64(pos + 16, true));
    const stepCount = view.getUint32(pos + 24, true);
    if (view.getUint32(pos + 28, true) !== 0) throw new Error('Invalid MQTV run record');
    pos += 96;
    const steps = [];
    let total = 0;
    for (let s = 0; s < stepCount; s++) {
      const length = view.getUint32(pos, true);
      const code = view.getUint16(pos + 4, true);
      const reserved = view.getUint16(pos + 6, true);
      pos += 8;
      if (reserved !== 0) throw new Error('Invalid MQTV step record');
      let role;
      if (code < ROLE_NAMES.length) role = ROLE_NAMES[code];
      else if (code >= 256 && code < 512) role = code - 256;
      else throw new Error('Unknown MQTV role code');
      steps.push({ role, token_offset: total, token_len: length });
      total += length;
    }
    if (total !== tokenCount) throw new Error('MQTV step lengths do not cover the run');
    rows.push({ run_id: runId, token_count: tokenCount, step_count: stepCount, steps });
  }
  if (pos !== size) throw new Error('Invalid MQTV directory layout');
  let payload = size + 32;
  for (const row of rows) {
    row.payload_offset = payload;
    payload += row.token_count * 4;
  }
  if (payload !== bytes.byteLength) throw new Error('Trailing MQTV bytes');
  const first = rows[0];
  const tokenAt = tokenOffset => view.getUint32(first.payload_offset + tokenOffset * 4, true);
  const stepTokens = (stepIdx, offset = 0, limit = Infinity) => {
    const step = first.steps[stepIdx];
    const from = Math.max(0, offset);
    const stop = limit === Infinity ? step.token_len : Math.min(step.token_len, from + Math.max(0, limit));
    const out = [];
    for (let i = from; i < stop; i++) out.push(tokenAt(step.token_offset + i));
    return out;
  };
  const stepBytes = stepIdx => {
    const step = first.steps[stepIdx];
    const start = first.payload_offset + step.token_offset * 4;
    return bytes.subarray(start, start + step.token_len * 4);
  };
  return { ...first, tokenAt, stepTokens, stepBytes };
}

const B2_IV = [
  0x6a09e667f3bcc908n, 0xbb67ae8584caa73bn, 0x3c6ef372fe94f82bn, 0xa54ff53a5f1d36f1n,
  0x510e527fade682d1n, 0x9b05688c2b3e6c1fn, 0x1f83d9abfb41bd6bn, 0x5be0cd19137e2179n,
];
const B2_SIGMA = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
  [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
  [11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4],
  [7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8],
  [9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13],
  [2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9],
  [12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11],
  [13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10],
  [6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5],
  [10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0],
];
const MASK64 = (1n << 64n) - 1n;
const rotr = (x, n) => ((x >> n) | (x << (64n - n))) & MASK64;

function b2g(v, a, b, c, d, x, y) {
  v[a] = (v[a] + v[b] + x) & MASK64;
  v[d] = rotr(v[d] ^ v[a], 32n);
  v[c] = (v[c] + v[d]) & MASK64;
  v[b] = rotr(v[b] ^ v[c], 24n);
  v[a] = (v[a] + v[b] + y) & MASK64;
  v[d] = rotr(v[d] ^ v[a], 16n);
  v[c] = (v[c] + v[d]) & MASK64;
  v[b] = rotr(v[b] ^ v[c], 63n);
}

export function blake2b128(input) {
  const data = typeof input === 'string' ? Buffer.from(input, 'utf8') : Buffer.from(input);
  const h = B2_IV.slice();
  h[0] ^= 0x01010000n ^ 16n;
  const blocks = Math.max(1, Math.ceil(data.length / 128));
  for (let b = 0; b < blocks; b++) {
    const chunk = data.subarray(b * 128, Math.min(data.length, (b + 1) * 128));
    const m = [];
    for (let i = 0; i < 16; i++) {
      let word = 0n;
      for (let k = 7; k >= 0; k--) {
        const at = i * 8 + k;
        word = (word << 8n) | BigInt(at < chunk.length ? chunk[at] : 0);
      }
      m.push(word);
    }
    const v = [...h, ...B2_IV];
    const total = BigInt(Math.min(data.length, (b + 1) * 128));
    v[12] ^= total & MASK64;
    v[13] ^= total >> 64n;
    if (b === blocks - 1) v[14] ^= MASK64;
    for (let r = 0; r < 12; r++) {
      const s = B2_SIGMA[r % 10];
      b2g(v, 0, 4, 8, 12, m[s[0]], m[s[1]]);
      b2g(v, 1, 5, 9, 13, m[s[2]], m[s[3]]);
      b2g(v, 2, 6, 10, 14, m[s[4]], m[s[5]]);
      b2g(v, 3, 7, 11, 15, m[s[6]], m[s[7]]);
      b2g(v, 0, 5, 10, 15, m[s[8]], m[s[9]]);
      b2g(v, 1, 6, 11, 12, m[s[10]], m[s[11]]);
      b2g(v, 2, 7, 8, 13, m[s[12]], m[s[13]]);
      b2g(v, 3, 4, 9, 14, m[s[14]], m[s[15]]);
    }
    for (let i = 0; i < 8; i++) h[i] ^= v[i] ^ v[i + 8];
  }
  const out = Buffer.alloc(16);
  for (let i = 0; i < 2; i++) out.writeBigUInt64LE(h[i], i * 8);
  return out;
}

export function stableAtifRunId(sessionId) {
  const hex = blake2b128('atif:' + sessionId).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function atifPlainText(message) {
  if (typeof message === 'string') return message;
  if (Array.isArray(message)) {
    return message.map(part => {
      if (part && typeof part.text === 'string') return part.text;
      const source = part?.source;
      if (source && typeof source === 'object' && typeof source.media_type === 'string') {
        if ('path' in source) return `[${part.type ?? 'image'}:${source.media_type}:${source.path}]`;
        if ('uri' in source) return `[${part.type ?? 'image'}:${source.media_type}:${source.uri}]`;
      }
      return JSON.stringify(part);
    }).join('\n');
  }
  return String(message ?? '');
}

export function atifCopied(step) {
  return Boolean(step?.is_copied_context ?? step?.copied_context ?? false);
}

export function atifHasIds(steps) {
  return (steps ?? []).some(step => {
    const m = step?.metrics ?? {};
    return m.prompt_token_ids != null || m.completion_token_ids != null;
  });
}

function plainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function validateAtifDocument(doc) {
  const bad = message => Object.assign(new Error('Invalid ATIF document: ' + message), { code: 'invalid_input' });
  if (!plainObject(doc)) throw bad('expected a JSON object');
  if (typeof doc.session_id !== 'string' || !doc.session_id) throw bad('session_id is required');
  if (!plainObject(doc.agent) || typeof doc.agent.name !== 'string' || !doc.agent.name ||
      typeof doc.agent.version !== 'string' || !doc.agent.version)
    throw bad('agent.name and agent.version are required');
  const version = typeof doc.schema_version === 'string' ? /^ATIF-v1\.([0-9]+)$/.exec(doc.schema_version) : null;
  if (!version || Number(version[1]) < 1) throw bad('schema_version must be ATIF-v1.<minor>');
  if (!Array.isArray(doc.steps)) throw bad('steps must be an array');
  doc.steps.forEach((step, i) => validateAtifStep(step, i + 1));
  if (doc.extra && !plainObject(doc.extra)) throw bad('extra must be an object');
  if (plainObject(doc.extra) && doc.extra.reward != null &&
      (typeof doc.extra.reward !== 'number' || !Number.isFinite(doc.extra.reward)))
    throw bad('extra.reward must be a finite number');
  return doc;
}

export function validateAtifStep(step, expectedId) {
  const bad = message => Object.assign(new Error('Invalid ATIF step: ' + message), { code: 'invalid_input' });
  if (!plainObject(step)) throw bad('expected an object');
  if (!Number.isInteger(step.step_id) || step.step_id < 1 || step.step_id > 0xffffffff)
    throw bad('step_id must be a positive integer');
  if (expectedId !== undefined && step.step_id !== expectedId)
    throw bad(`steps must be contiguous 1-based; expected step_id ${expectedId}`);
  if (!['system', 'user', 'agent'].includes(step.source)) throw bad('source must be system, user or agent');
  if (step.message != null && typeof step.message !== 'string' && !Array.isArray(step.message))
    throw bad('message must be a string or an array of parts');
  for (const [i, call] of (step.tool_calls ?? []).entries()) {
    if (!plainObject(call) || !(call.tool_call_id || call.call_id) || !(call.function_name || call.name))
      throw bad(`tool_calls[${i}] needs tool_call_id and function_name`);
  }
  const m = step.metrics;
  if (m != null) {
    if (!plainObject(m)) throw bad('metrics must be an object');
    for (const field of ['prompt_token_ids', 'completion_token_ids']) {
      const ids = m[field];
      if (ids != null && (!Array.isArray(ids) || !ids.every(t => Number.isInteger(t) && t >= 0 && t < 0x100000000)))
        throw bad(`metrics.${field} must be an array of unsigned 32-bit token IDs`);
    }
    if (m.logprobs != null && m.completion_token_ids != null && m.logprobs.length !== m.completion_token_ids.length)
      throw bad('metrics.logprobs must match completion_token_ids');
  }
  return step;
}

export function serializeAtif(doc) {
  return JSON.stringify(doc, (key, value) => {
    if (typeof value === 'number' && !Number.isFinite(value))
      throw Object.assign(new Error(`Invalid ATIF document: non-finite number at ${key}`), { code: 'invalid_input' });
    return value;
  });
}

// Keep integer source text beyond the JS safe range (nanosecond times and similar fields) exact.
export function parseAtifDocument(text) {
  return JSON.parse(text, (key, value, context) =>
    typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value) && context?.source
      ? JSON.rawJSON(context.source) : value);
}

export function cloneAtifDocument(doc) {
  return parseAtifDocument(serializeAtif(doc));
}

export function projectAtifSteps(steps, explicit) {
  const out = [];
  for (const step of steps) {
    const metadata = { atif_step_id: step.step_id };
    const role = step.source === 'agent' ? 'Assistant' : step.source[0].toUpperCase() + step.source.slice(1);
    const metrics = step.metrics ?? {};
    const prompt = metrics.prompt_token_ids ?? [];
    if (prompt.length) out.push(recordStep('User', prompt, { ...metadata }));
    let tokens = metrics.completion_token_ids;
    if (!explicit) tokens = [...Buffer.from(atifPlainText(step.message ?? ''), 'utf8')];
    if (!tokens || !tokens.length) continue;
    const calls = (step.tool_calls ?? []).map(call => ({
      name: call.function_name ?? call.name,
      token_start: 0,
      token_len: tokens.length,
      call_id: call.tool_call_id ?? call.call_id ?? null,
      exit_code: call.exit_code ?? null,
    }));
    const trainable = explicit && role === 'Assistant' && !atifCopied(step);
    out.push({
      ...recordStep(role, tokens, { ...metadata }, calls),
      loss_mask: new Array(tokens.length).fill(trainable ? 1 : 0),
      logprobs: explicit && metrics.logprobs != null ? [...metrics.logprobs] : null,
    });
  }
  return out;
}

export function recordStep(role, tokens, attributes = {}, tool_calls = []) {
  return {
    role, tokens: [...tokens], timestamp_ns: 0, latency_us: 0, attributes, tool_calls,
    reward: null, kv_cache_hash: null, loss_mask: null, logprobs: null, encoding: {},
  };
}

export function chatMessageStep(message) {
  const bad = text => Object.assign(new Error(text), { code: 'invalid_input' });
  if (!plainObject(message) || typeof message.role !== 'string') throw bad('Each chat step needs a message object with a role.');
  if ('token_ids' in message || 'logprobs' in message)
    throw bad('A chat message step cannot carry token_ids or logprobs; append raw steps with tokens for logged IDs.');
  const role = roleName(message.role);
  const raw = JSON.stringify(message);
  const tokens = [...Buffer.from(raw, 'utf8')];
  if (!tokens.length) throw bad('The chat message is empty.');
  const calls = message.tool_calls ?? [];
  if (!Array.isArray(calls)) throw bad('tool_calls must be an array.');
  const spans = calls.map((call, i) => {
    const fn = call?.function ?? call;
    if (!plainObject(fn) || typeof fn.name !== 'string' || !fn.name) throw bad(`tool_calls[${i}].function.name is required.`);
    return { name: fn.name, token_start: 0, token_len: tokens.length, call_id: call.id ?? null, exit_code: null };
  });
  return recordStep(role, tokens, { 'maxq.chat.message': raw }, spans);
}

export function engineTextStep(step, tokenizer) {
  const bad = text => Object.assign(new Error(text), { code: 'invalid_input' });
  const role = roleName(step.role ?? 'Assistant');
  let tokens;
  const attributes = plainObject(step.attributes ?? {}) ? { ...(step.attributes ?? {}) } : null;
  if (!attributes) throw bad('attributes must be a JSON object.');
  if (step.tokens !== undefined) {
    if (!Array.isArray(step.tokens)) throw bad('tokens must be an array of unsigned 32-bit integers.');
    tokens = step.tokens;
  } else if (typeof step.text === 'string') {
    if (!byteTokenizer(tokenizer)) {
      throw bad(`This run's tokenizer (${tokenizer?.name ?? 'unknown'}, vocabulary ${tokenizer?.vocab_size ?? '?'}) is not a byte tokenizer, so text cannot be encoded for it. Pass tokens as token IDs.`);
    }
    tokens = [...Buffer.from(step.text, 'utf8')];
    if (!('content' in attributes)) attributes.content = step.text;
  } else {
    throw bad('Each step needs text (with a byte tokenizer) or tokens.');
  }
  if (!tokens.length || !tokens.every(t => Number.isInteger(t) && t >= 0 && t < 0x100000000))
    throw bad('tokens must be a nonempty array of unsigned 32-bit integers.');
  const spans = (step.tool_calls ?? []).map((call, i) => {
    if (!plainObject(call) || typeof call.name !== 'string' || !call.name)
      throw bad(`tool_calls[${i}].name is required.`);
    return {
      name: call.name, token_start: call.token_start ?? 0, token_len: call.token_len ?? tokens.length,
      call_id: call.call_id ?? null, exit_code: call.exit_code ?? null,
    };
  });
  const stepBody = recordStep(role, tokens, attributes, spans);
  for (const field of ['timestamp_ns', 'latency_us']) {
    if (step[field] !== undefined) {
      if (!Number.isInteger(step[field]) || step[field] < 0) throw bad(`${field} must be a non-negative integer.`);
      stepBody[field] = step[field];
    }
  }
  return stepBody;
}

export function atifMapFromSteps(steps, doc) {
  const fromAttr = steps.map(s => Number(s.attributes?.atif_step_id));
  if (fromAttr.length && fromAttr.every(n => Number.isInteger(n) && n >= 1)) return fromAttr;
  if (!doc) return null;
  const explicit = doc.steps.some(s => {
    const m = s.metrics ?? {};
    return m.prompt_token_ids != null || m.completion_token_ids != null;
  });
  const projected = projectAtifSteps(doc.steps, explicit);
  if (projected.length === steps.length) return projected.map(s => s.attributes.atif_step_id);
  const chat = steps.every(s => typeof s.attributes?.['maxq.chat.message'] === 'string' || s.attributes?.['maxq.chat.partial'] === true);
  if (chat) {
    let atifStep = 0;
    return steps.map(s => {
      const role = roleName(s.role);
      if (role !== 'ToolResult' || atifStep === 0) atifStep++;
      return atifStep;
    });
  }
  if (doc.steps.length === 0 || steps.length === 0 || doc.steps.length === steps.length) return steps.map((_, i) => i + 1);
  return null;
}
