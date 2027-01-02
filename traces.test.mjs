import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { operations, failure } from './shared/operations.mjs';
import {
  decodeMqtv, roleName, stableAtifRunId, validateAtifDocument, validateAtifStep, projectAtifSteps,
  chatMessageStep, engineTextStep, atifHasIds,
} from './shared/traces.mjs';

const BULK = '01950000-0000-7000-8000-000000000011';

function mqtv(runId, steps) {
  const codes = { System: 0, Developer: 1, User: 2, Assistant: 3, Thinking: 4, ToolCall: 5, ToolResult: 6, Environment: 7 };
  const tokenCount = steps.reduce((n, s) => n + s.tokens.length, 0);
  const size = 16 + 96 + steps.length * 8;
  const out = Buffer.alloc(size + 32 + tokenCount * 4);
  out.write('MQTV', 0, 'ascii');
  out.writeUInt16LE(1, 4);
  out.writeUInt16LE(1, 6);
  out.writeBigUInt64LE(BigInt(size), 8);
  Buffer.from(runId.replace(/-/g, ''), 'hex').reverse().copy(out, 16);
  out.writeBigUInt64LE(BigInt(tokenCount), 32);
  out.writeUInt32LE(steps.length, 40);
  let at = 16 + 96;
  for (const step of steps) {
    out.writeUInt32LE(step.tokens.length, at);
    out.writeUInt16LE(codes[step.role], at + 4);
    at += 8;
  }
  let payload = size + 32;
  for (const step of steps) for (const token of step.tokens) { out.writeUInt32LE(token, payload); payload += 4; }
  return out;
}

const bytes = text => [...Buffer.from(text, 'utf8')];

async function mock(t, route) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const url = new URL(req.url, 'http://api');
    const entry = { method: req.method, path: url.pathname.replace(/^\/v1\//, ''), query: Object.fromEntries(url.searchParams),
      body: raw.length ? JSON.parse(raw.toString('utf8')) : undefined, headers: req.headers };
    requests.push(entry);
    const reply = await route(entry) ?? { status: 404, body: { code: 'NOT_FOUND', message: 'no such run' } };
    const payload = reply.raw ?? Buffer.from(JSON.stringify(reply.body ?? {}));
    res.writeHead(reply.status ?? 200, reply.headers ?? { 'content-type': reply.raw ? 'application/octet-stream' : 'application/json' });
    res.end(payload);
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { url: 'http://127.0.0.1:' + server.address().port, requests };
}

const config = (url, mode = 'read') => ({ url, key: 'example', mode, namespace: 'sample' });
const invoke = async (cfg, name, args = {}) => {
  const tool = operations(cfg)[name];
  return tool.call(tool.schema.parse(args));
};
const rejected = async (promise, code) => {
  await assert.rejects(promise, error => {
    assert.equal(error.code, code);
    return true;
  });
};

test('MQTV reader and stable ATIF run IDs match the SDK', () => {
  assert.equal(stableAtifRunId('abc'), 'baa8af9f-a5ab-92aa-b05f-e6d910c32d9e');
  assert.equal(stableAtifRunId('s'), '5f7a659f-98d5-fc8b-f884-8e653ca0e616');
  assert.equal(stableAtifRunId('fork-sess-probe-1'), '75942198-147f-274a-1592-72d3cd6d7373');
  const raw = mqtv(BULK, [
    { role: 'System', tokens: bytes('be brief') },
    { role: 'User', tokens: bytes('fix the build') },
    { role: 'Assistant', tokens: bytes('Error: disk is full') },
  ]);
  const decoded = decodeMqtv(new Uint8Array(raw));
  assert.deepEqual([decoded.run_id, decoded.step_count, decoded.token_count], [BULK, 3, 40]);
  assert.deepEqual(decoded.steps.map(s => [s.role, s.token_offset, s.token_len]), [['System', 0, 8], ['User', 8, 13], ['Assistant', 21, 19]]);
  assert.equal(Buffer.from(decoded.stepTokens(1)).toString('utf8'), 'fix the build');
  assert.deepEqual(decoded.stepTokens(1, 2, 4), [120, 32, 116, 104]);
  assert.throws(() => decodeMqtv(new Uint8Array(raw.subarray(0, 20))), /MQTV/);
  assert.equal(roleName('human'), 'User');
  assert.equal(roleName('gpt'), 'Assistant');
  assert.throws(() => roleName('unknown-role'), /Unknown role/);
});

test('token-batch runs replay roles, decoded text, paged tokens and honest errors', async t => {
  const runId = BULK;
  const raw = mqtv(runId, [
    { role: 'System', tokens: bytes('be brief') },
    { role: 'User', tokens: bytes('fix the build') },
    { role: 'Assistant', tokens: bytes('Error: disk is full') },
  ]);
  const bad = mqtv('01950000-0000-7000-8000-000000000012', [
    { role: 'Assistant', tokens: [0xff, 0xfe] },
  ]);
  const { url, requests } = await mock(t, ({ method, path, body, query }) => {
    if (path === 's3/record' || path === 's3/import/history' || path === 's3/runs') return { status: 404, body: { code: 'NOT_FOUND', message: 'missing' } };
    if (path === 's3/trajectories') {
      const id = body.targets[0].run_id;
      return id === runId ? { raw } : id.endsWith('0012') ? { raw: bad } : null;
    }
    if (path === 's3/query') {
      if (body.query.group === 'dataset') return { body: { count: 1, groups: [{ key: 'bulk-ds', mean_reward: 0.5,
        stats: { runs: 1, scored: 1, reward_sum: 0.5, steps: 3, tokens: 40 } }] } };
      return { body: { count: 1, groups: [] } };
    }
    return null;
  });
  const cfg = config(url);
  const outline = await invoke(cfg, 'replay', { run: runId, history: false });
  assert.deepEqual([outline.token_batch, outline.atif, outline.run.status, outline.run.dataset, outline.run.total_reward],
    [true, false, 'Unknown', 'bulk-ds', 0.5]);
  assert.equal(outline.run.step_count, 3);
  assert.equal(outline.run.total_tokens, 40);
  assert.match(outline.note, /token-batch/i);
  assert.match(outline.note, /Status is Unknown/);
  assert.deepEqual(outline.steps.map(s => [s.step_idx, s.role, s.token_len]), [[0, 'System', 8], [1, 'User', 13], [2, 'Assistant', 19]]);
  assert.equal('preview' in outline.steps[0], false);

  const decoded = await invoke(cfg, 'replay', { run: runId, history: false, decode: 'utf8-bytes' });
  assert.deepEqual(decoded.steps.map(s => s.preview), ['be brief', 'fix the build', 'Error: disk is full']);
  assert.match(decoded.note, /decoded from UTF-8/);

  const step = await invoke(cfg, 'replay', { run: runId, history: false, step: 1, decode: 'utf8-bytes', tokens: true, token_start: 2, token_limit: 4 });
  assert.equal(step.step.text, 'fix the build');
  assert.equal(step.step.text_source, 'utf8-bytes');
  assert.deepEqual(step.step.tokens, [120, 32, 116, 104]);
  assert.equal(step.step.tokens_truncated, true);
  assert.equal(step.step.next_token_start, 6);
  assert.equal(step.step.token_offset, 8);
  const rawStep = await invoke(cfg, 'replay', { run: runId, history: false, step: 1, tokens: true });
  assert.equal(rawStep.step.tokens.length, 13);
  assert.equal('text' in rawStep.step, false);

  const failed = await invoke(cfg, 'replay', { run: runId, history: false, failed_only: true, decode: 'utf8-bytes' });
  assert.deepEqual([failed.structured_failures, failed.derived_errors], [0, 1]);
  assert.equal(failed.steps.at(-1).derived_error, true);
  assert.match(failed.hint, /no failure metadata/);
  const noDecode = await invoke(cfg, 'replay', { run: runId, history: false, failed_only: true });
  assert.equal(noDecode.steps.length, 1);
  assert.equal(noDecode.steps[0].step_idx, 2);
  assert.match(noDecode.hint, /no text was decoded/);

  const invalidUtf8 = await invoke(cfg, 'replay', { run: '01950000-0000-7000-8000-000000000012', history: false, step: 0, decode: 'utf8-bytes' });
  assert.match(invalidUtf8.step.text_error, /not valid UTF-8/);

  await rejected(invoke(cfg, 'prompt_before', { run: runId, history: false, step: 1 }), 'token_batch_run');
  await rejected(invoke(cfg, 'model_input', { run: runId, history: false, step: 1 }), 'token_batch_run');
  await rejected(invoke(cfg, 'replay', { run: '01950000-0000-7000-8000-000000000099', history: false }), 'not_found');
  const trajectoryCall = requests.find(r => r.path === 's3/trajectories');
  assert.deepEqual(trajectoryCall.body.targets, [{ run_id: runId }]);
  assert.equal(trajectoryCall.headers.accept, 'application/octet-stream');
});

test('decode rejects token IDs above 255 with the step and token named', async t => {
  const runId = '01950000-0000-7000-8000-000000000013';
  const raw = mqtv(runId, [{ role: 'Assistant', tokens: [104, 300] }]);
  const { url } = await mock(t, ({ path }) => path === 's3/trajectories' ? { raw } : null);
  const cfg = config(url);
  await assert.rejects(invoke(cfg, 'replay', { run: runId, history: false, step: 0, decode: 'utf8-bytes' }), error => {
    assert.equal(error.code, 'cannot_decode');
    assert.match(error.message, /step 0 has token 300/);
    return true;
  });
  const rawStep = await invoke(cfg, 'replay', { run: runId, history: false, step: 0, tokens: true });
  assert.deepEqual(rawStep.step.tokens, [104, 300]);
});

test('recorded replay maps ATIF steps, decodes byte tokens, and pages recorded tokens', async t => {
  const doc = {
    schema_version: 'ATIF-v1.4', session_id: 's1', agent: { name: 'a', version: '1' },
    steps: [
      { step_id: 1, source: 'system', message: 'sys rules' },
      { step_id: 2, source: 'user', message: 'question', metrics: { prompt_token_ids: bytes('sys rulesquestion') } },
      { step_id: 3, source: 'agent', message: 'answer' },
    ],
  };
  const recorded = {
    run: { run_id: '11111111-1111-4111-8111-111111111111', model_id: 'm', dataset: 'agent', status: 'Running', revision: 1, tags: { session_id: 's1', logged_ids: true },
      tokenizer: { name: 'subword', vocab_size: 4000, tokenizer_hash: Array(32).fill(1), chat_template_hash: null }, total_reward: null },
    steps: [
      { role: 'User', tokens: bytes('question'), attributes: { atif_step_id: 1 }, tool_calls: [], timestamp_ns: 0, latency_us: 0, reward: null },
      { role: 'Assistant', tokens: bytes('answer'), attributes: { atif_step_id: 2 }, tool_calls: [], timestamp_ns: 0, latency_us: 0, reward: null },
      { role: 'ToolResult', tokens: [1, 2, 3, 4, 5], attributes: { atif_step_id: 3 }, tool_calls: [], timestamp_ns: 0, latency_us: 0, reward: 1 },
    ],
    atif: JSON.stringify(doc),
  };
  const engine = {
    run: { run_id: '22222222-2222-4222-8222-222222222222', model_id: 'm', dataset: 'agent', status: 'Succeeded', revision: 2, tags: {}, tokenizer: { name: 'utf8-bytes', vocab_size: 256, tokenizer_hash: Array(32).fill(2), chat_template_hash: null }, total_reward: 1 },
    steps: [
      { role: 'System', tokens: [104, 105], attributes: {}, tool_calls: [], timestamp_ns: 0, latency_us: 0, reward: null },
      { role: 'Assistant', tokens: [98, 121, 101], attributes: {}, tool_calls: [], timestamp_ns: 0, latency_us: 0, reward: null },
    ],
    atif: null,
  };
  const { url } = await mock(t, ({ path, query }) => {
    if (path === 's3/record') return query.run_id === '11111111-1111-4111-8111-111111111111' && query.history !== 'true' ? { body: recorded } : query.run_id === '22222222-2222-4222-8222-222222222222' ? { body: engine } : null;
    return null;
  });
  const cfg = config(url);
  const outline = await invoke(cfg, 'replay', { run: '11111111-1111-4111-8111-111111111111', history: false });
  assert.deepEqual([outline.atif, outline.atif_step_count, outline.total_steps], [true, 3, 3]);
  assert.deepEqual(outline.steps.map(s => s.atif_step_id), [1, 2, 3]);
  assert.deepEqual(outline.steps.map(s => s.preview), ['sys rules', 'question', 'answer']);
  const decoded = await invoke(cfg, 'replay', { run: '11111111-1111-4111-8111-111111111111', history: false, step: 1, decode: 'utf8-bytes', tokens: true, token_start: 1, token_limit: 3 });
  assert.equal(decoded.step.text, 'answer');
  assert.equal(decoded.step.text_source, 'utf8-bytes');
  assert.deepEqual(decoded.step.tokens, [110, 115, 119]);
  assert.equal(decoded.step.tokens_truncated, true);
  assert.equal(decoded.step.next_token_start, 4);
  assert.equal(decoded.step.atif_step_id, 2);

  const plain = await invoke(cfg, 'replay', { run: '22222222-2222-4222-8222-222222222222', history: false, decode: 'utf8-bytes' });
  assert.equal(plain.atif, false);
  assert.deepEqual(plain.steps.map(s => s.preview), ['hi', 'bye']);

  const pb = await invoke(cfg, 'prompt_before', { run: '11111111-1111-4111-8111-111111111111', history: false, step: 1, tokens: true });
  assert.deepEqual([pb.engine_step, pb.atif_step_id, pb.index_basis], [1, 2, 'zero-based engine step; atif_step_id is one-based']);
  assert.equal(pb.at_step_id, 2);
  assert.match(pb.note, /ATIF step 2/);
  assert.equal(pb.prompt_token_count, 17);
  assert.deepEqual(pb.messages, [{ role: 'system', content: 'sys rules' }]);
  assert.deepEqual(pb.prompt_token_ids, bytes('sys rulesquestion'));

  const plainPb = await invoke(cfg, 'prompt_before', { run: '22222222-2222-4222-8222-222222222222', history: false, step: 2, tokens: true });
  assert.equal(plainPb.prompt_token_count, 5);
  assert.deepEqual(plainPb.prompt_token_ids, [104, 105, 98, 121, 101]);
  assert.deepEqual(plainPb.messages, [{ role: 'system', content: 'hi' }, { role: 'assistant', content: 'bye' }]);
  assert.match(plainPb.note, /concatenated recorded step tokens/);
  await rejected(invoke(cfg, 'prompt_before', { run: '22222222-2222-4222-8222-222222222222', history: false, step: 3 }), 'invalid_step');
  await assert.rejects(invoke(cfg, 'model_input', { run: '22222222-2222-4222-8222-222222222222', history: false, step: 1 }), error => {
    assert.equal(error.code, 'not_atif');
    assert.match(error.next, /prompt_before/);
    return true;
  });
});

test('recorded replay uses is_error and error markers from chat messages', async t => {
  const chat = (message) => ({ 'maxq.chat.message': JSON.stringify(message) });
  const recorded = {
    run: { run_id: '44444444-4444-4444-8444-444444444444', model_id: 'm', dataset: 'crew', status: 'Succeeded', revision: 1, tags: {},
      tokenizer: { name: 'utf8-bytes', vocab_size: 256, tokenizer_hash: Array(32).fill(3), chat_template_hash: null }, total_reward: null },
    steps: [
      { role: 'User', tokens: bytes('task'), attributes: {}, tool_calls: [], timestamp_ns: 0, latency_us: 0, reward: null },
      { role: 'Assistant', tokens: bytes('run search'), attributes: chat({ role: 'assistant', content: 'run search' }), tool_calls: [], timestamp_ns: 0, latency_us: 0, reward: null },
      { role: 'ToolResult', tokens: bytes('{"hits":[]}'), attributes: chat({ role: 'tool', content: '{"hits":[]}' }), tool_calls: [], timestamp_ns: 0, latency_us: 0, reward: null },
      { role: 'ToolResult', tokens: bytes('{"code":"not_atif"}'), attributes: chat({ role: 'tool', content: '{"code":"not_atif"}', is_error: true, error: 'not_atif', exit_code: 1 }), tool_calls: [], timestamp_ns: 0, latency_us: 0, reward: null },
      { role: 'Assistant', tokens: bytes('final answer mentions raised InvalidInputError'), attributes: chat({ role: 'assistant', content: 'final answer mentions raised InvalidInputError' }), tool_calls: [], timestamp_ns: 0, latency_us: 0, reward: null },
    ],
    atif: null,
  };
  const { url } = await mock(t, ({ path, query }) => path === 's3/record' && query.run_id === recorded.run.run_id ? { body: recorded } : null);
  const cfg = config(url);
  const outline = await invoke(cfg, 'replay', { run: recorded.run.run_id, history: false });
  assert.equal(outline.total_failed_steps, 1);
  assert.deepEqual(outline.steps.filter(s => s.failed).map(s => s.step_idx), [3]);
  const failed = await invoke(cfg, 'replay', { run: recorded.run.run_id, history: false, failed_only: true });
  assert.deepEqual(failed.steps.map(s => s.step_idx), [3, 4]);
  assert.equal(failed.steps[0].failed, true);
  assert.equal(failed.steps[0].derived_error, undefined);
  assert.equal(failed.structured_failures, undefined);
  assert.equal(failed.hint, undefined);
});

test('prompt_before keeps recorded tool calls and flags missing text', async t => {
  const runId = '44444444-4444-4444-8444-444444444444';
  const record = {
    run: { run_id: runId, model_id: 'm', dataset: 'agent', status: 'Succeeded', revision: 1, tags: {}, total_reward: null,
      tokenizer: { name: 'real-ids', vocab_size: 2000, tokenizer_hash: Array(32).fill(4), chat_template_hash: null } },
    steps: [
      { role: 'User', tokens: [1000, 1001], attributes: {}, tool_calls: [], timestamp_ns: 0, latency_us: 0, reward: null },
      { role: 'Assistant', tokens: [1002, 1003], attributes: {}, tool_calls: [
        { name: 'bash', token_start: 0, token_len: 2, call_id: 'call-1', exit_code: null },
      ], timestamp_ns: 0, latency_us: 0, reward: null },
    ],
    atif: null,
  };
  const { url } = await mock(t, ({ path, query }) => path === 's3/record' && query.run_id === runId ? { body: record } : null);
  const got = await invoke(config(url), 'prompt_before', { run: runId, history: false, step: 2 });
  assert.deepEqual(got.messages, [
    { role: 'user', content: null, content_recorded: false },
    { role: 'assistant', content: null, content_recorded: false, tool_calls: [{ name: 'bash', call_id: 'call-1' }] },
  ]);
  assert.match(got.note, /content_recorded=false/);
});

test('model_input and prompt_before page messages, truncate text, and page tokens', async t => {
  const doc = {
    schema_version: 'ATIF-v1.4', session_id: 's1', agent: { name: 'a', version: '1' },
    steps: [
      { step_id: 1, source: 'system', message: 'system instructions are long', metrics: { prompt_token_ids: bytes('system instructions are long') } },
      { step_id: 2, source: 'user', message: 'a long user message that will be truncated', metrics: { prompt_token_ids: bytes('system instructions are longa long user message that will be truncated') } },
      { step_id: 3, source: 'agent', message: 'done', metrics: { prompt_token_ids: bytes('prompt tokens are here'), completion_token_ids: bytes('done') } },
    ],
  };
  const recorded = {
    run: { run_id: '11111111-1111-4111-8111-111111111111', model_id: 'm', dataset: 'atif', status: 'Succeeded', revision: 1, tags: { session_id: 's1', logged_ids: true },
      tokenizer: { name: 'utf8-bytes', vocab_size: 256, tokenizer_hash: Array(32).fill(1), chat_template_hash: null }, total_reward: 1 },
    steps: [
      { role: 'User', tokens: bytes('system instructions are long'), attributes: { atif_step_id: 1 }, tool_calls: [], timestamp_ns: 0, latency_us: 0, reward: null },
      { role: 'User', tokens: bytes('all'), attributes: { atif_step_id: 2 }, tool_calls: [], timestamp_ns: 0, latency_us: 0, reward: null },
      { role: 'Assistant', tokens: bytes('done'), attributes: { atif_step_id: 3 }, tool_calls: [], timestamp_ns: 0, latency_us: 0, reward: null },
    ],
    atif: JSON.stringify(doc),
  };
  const chatDoc = {
    schema_version: 'ATIF-v1.4', session_id: 's2', agent: { name: 'a', version: '1' },
    steps: [{ step_id: 1, source: 'user', message: 'hi' }, { step_id: 2, source: 'agent', message: 'hello' }],
  };
  const chat = {
    run: { run_id: '33333333-3333-4333-8333-333333333333', model_id: 'm', dataset: 'chat', status: 'Unknown', revision: 1, tags: { session_id: 's2' },
      tokenizer: { name: 'chat-json-utf8-v1', vocab_size: 256, tokenizer_hash: Array(32).fill(2), chat_template_hash: null }, total_reward: null },
    steps: [
      { role: 'User', tokens: bytes('{"role":"user","content":"hi"}'), attributes: { 'maxq.chat.message': '{"role":"user","content":"hi"}', atif_step_id: 1 }, tool_calls: [], timestamp_ns: 0, latency_us: 0, reward: null },
      { role: 'Assistant', tokens: bytes('{"role":"assistant","content":"hello"}'), attributes: { 'maxq.chat.message': '{"role":"assistant","content":"hello"}', atif_step_id: 2 }, tool_calls: [], timestamp_ns: 0, latency_us: 0, reward: null },
    ],
    atif: JSON.stringify(chatDoc),
  };
  const { url } = await mock(t, ({ path, query }) => {
    if (path === 's3/record') return query.run_id === '11111111-1111-4111-8111-111111111111' ? { body: recorded } : query.run_id === '33333333-3333-4333-8333-333333333333' ? { body: chat } : null;
    return null;
  });
  const cfg = config(url);
  const model = await invoke(cfg, 'model_input', { run: '11111111-1111-4111-8111-111111111111', history: false, step: 3, tokens: true, message_offset: 1, message_limit: 1, token_offset: 2, token_limit: 3 });
  assert.deepEqual(model.messages, [{ role: 'user', content: 'a long user message that will be truncated' }]);
  assert.deepEqual([model.messages_total, model.message_offset, model.next_message_offset], [2, 1, undefined]);
  assert.deepEqual([model.prompt_token_count, model.token_offset, model.next_token_offset], [22, 2, 5]);
  assert.equal(model.prompt_token_ids.length, 3);
  const truncated = await invoke(cfg, 'model_input', { run: '11111111-1111-4111-8111-111111111111', history: false, step: 2, max_chars: 16 });
  assert.equal(truncated.messages[0].content_truncated, true);
  assert.equal(truncated.messages[0].content.length, 16);
  assert.equal(truncated.messages_total, 1);
  const noTokens = await invoke(cfg, 'model_input', { run: '11111111-1111-4111-8111-111111111111', history: false, step: 2, token_limit: 2 });
  assert.match(noTokens.note, /tokens=true/);

  const pbChat = await invoke(cfg, 'prompt_before', { run: '33333333-3333-4333-8333-333333333333', history: false, step: 2, tokens: true, token_offset: 1, token_limit: 5 });
  assert.equal(pbChat.atif_step_id, 3);
  assert.equal(pbChat.token_provenance, 'recorded_step_ids');
  assert.deepEqual(pbChat.messages, [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }]);
  assert.equal(pbChat.prompt_token_count, bytes('{"role":"user","content":"hi"}').length + bytes('{"role":"assistant","content":"hello"}').length);
  assert.equal(pbChat.prompt_token_ids.length, 5);
  assert.equal(pbChat.next_token_offset, 6);
  const pbAtif = await invoke(cfg, 'prompt_before', { run: '11111111-1111-4111-8111-111111111111', history: false, step: 2, message_limit: 1 });
  assert.deepEqual(pbAtif.messages, [{ role: 'system', content: 'system instructions are long' }]);
  assert.equal(pbAtif.messages_total, 2);
  assert.equal(pbAtif.next_message_offset, 1);
});

test('empty and partial answers explain statuses, missing text, and error thresholds', async t => {
  let mode = 'search';
  const { url, requests } = await mock(t, ({ path, body }) => {
    if (path === 's3/record/search') return { body: { hits: [] } };
    if (path === 's3/query') {
      if (body.query.group === 'status' && !body.query.filter) return { body: { count: 3, groups: [{ key: 'Succeeded', stats: { runs: 2 } }] } };
      if (mode === 'decode') {
        assert.equal(body.vocabulary.length, 256);
        assert.equal(body.vocabulary[0], '00');
        assert.equal(body.vocabulary[255], 'ff');
        return { body: { count: 1, run_ids: [BULK], context: [{ id: BULK, excerpts: [{ step: 2, text: 'Error: disk is full' }] }], missing_text_steps: 0, groups: [], top_errors: [] } };
      }
      if (mode === 'top_errors') {
        return { body: { count: 2, run_ids: [], groups: [], context: [], missing_text_steps: 0, top_errors: [], min_runs: 5 } };
      }
      if (mode === 'no_text') {
        return { body: { count: 2, run_ids: [], groups: [], context: [], missing_text_steps: 2 } };
      }
      if (body.query.filter?.field?.[2] === 'Failed') {
        return { body: { count: 0, run_ids: [], groups: [], context: [], missing_text_steps: 2 } };
      }
      if (body.query.group === 'status') return { body: { count: 3, groups: [{ key: 'Succeeded', stats: { runs: 2 } }] } };
    }
    return null;
  });
  const cfg = config(url);
  const emptySearch = await invoke(cfg, 'search', { history: false });
  assert.deepEqual(emptySearch.hits, []);
  assert.match(emptySearch.note, /Succeeded: 2/);
  assert.match(emptySearch.note, /no recorded status.*token-batch/);
  assert.deepEqual(emptySearch.status_counts, { Succeeded: 2, no_status: 1 });

  const emptyQuery = await invoke(cfg, 'query', { history: false, filter: { field: ['status', 'eq', 'Failed'] } });
  assert.equal(emptyQuery.count, 0);
  assert.match(emptyQuery.note, /^No run matches status Failed\. Other runs in this collection: Succeeded: 2\./);
  assert.match(emptyQuery.note, /matching step\(s\) have no indexed text/);
  assert.deepEqual(emptyQuery.status_counts, { Succeeded: 2, no_status: 1 });

  const groups = await invoke(cfg, 'query', { history: false, group: 'status' });
  assert.equal(groups.no_status, 1);
  assert.match(groups.note, /1 run\(s\) have no recorded status/);

  mode = 'top_errors';
  const threshold = await invoke(cfg, 'query', { history: false, top_errors: true, error_min_runs: 5 });
  assert.match(threshold.note, /at least 5 matching run\(s\) \(only 2 match\)/);
  assert.match(threshold.note, /error_min_runs=1/);

  mode = 'no_text';
  const noText = await invoke(cfg, 'query', { history: false, context: 100 });
  assert.match(noText.note, /2 matching step\(s\) have no indexed text/);
  assert.match(noText.note, /decode="utf8-bytes"/);

  mode = 'decode';
  const decoded = await invoke(cfg, 'query', { history: false, text: 'disk', decode: 'utf8-bytes', context: 100 });
  assert.equal(decoded.count, 1);
  assert.equal(decoded.note, undefined);
  assert.equal(requests.filter(r => r.path === 's3/query' && r.body.vocabulary).length, 1);
});

test('fork, append, and finish run the ATIF and engine branch loop', async t => {
  const baseDoc = '{"schema_version":"ATIF-v1.4","session_id":"s1","agent":{"name":"a","version":"1","model_name":"m"},' +
    '"steps":[{"step_id":1,"source":"system","message":"sys","metrics":{"prompt_token_ids":[1],"completion_token_ids":[2]}},' +
    '{"step_id":2,"source":"agent","message":"ok","metrics":{"prompt_token_ids":[3],"completion_token_ids":[4],"logprobs":[-0.1]}}],' +
    '"extra":{"keep":1,"reward":0.25,"ts_ns":1767316000123456789,"big":2305843009213693953},"final_metrics":{"total":1}}';
  const atifRun = { run_id: '11111111-1111-4111-8111-111111111111', model_id: 'm', dataset: 'atif', status: 'Running', revision: 1,
    tags: { session_id: 's1', logged_ids: true }, tokenizer: { name: 'utf8-bytes', vocab_size: 256, tokenizer_hash: Array(32).fill(1), chat_template_hash: null },
    total_reward: 0.25, step_count: 4, total_tokens: 10 };
  const engineRun = { run_id: '22222222-2222-4222-8222-222222222222', model_id: 'm', dataset: 'agent', status: 'Running', revision: 1, tags: {},
    tokenizer: { name: 'utf8-bytes', vocab_size: 256, tokenizer_hash: Array(32).fill(2), chat_template_hash: null }, total_reward: null, step_count: 1, total_tokens: 2 };
  const unknownRun = { run_id: '33333333-3333-4333-8333-333333333333', model_id: 'm', dataset: 'chat', status: 'Succeeded', revision: 1, tags: { 'maxq.outcome': 'unknown' },
    tokenizer: { name: 'utf8-bytes', vocab_size: 256, tokenizer_hash: Array(32).fill(2), chat_template_hash: null }, total_reward: null, step_count: 1, total_tokens: 2 };
  const finishedRun = { run_id: '44444444-4444-4444-8444-444444444444', model_id: 'm', dataset: 'agent', status: 'Failed', revision: 3, tags: {},
    tokenizer: { name: 'utf8-bytes', vocab_size: 256, tokenizer_hash: Array(32).fill(2), chat_template_hash: null }, total_reward: 0, step_count: 2, total_tokens: 4 };
  const finishedAtifDoc = '{"schema_version":"ATIF-v1.4","session_id":"s2","agent":{"name":"a","version":"1"},' +
    '"steps":[{"step_id":1,"source":"user","message":"hi"}],' +
    '"extra":{"ts_ns":1767316000123456789,"big":2305843009213693953},"final_metrics":{"cost":1}}';
  const finishedAtifRun = { run_id: '66666666-6666-4666-8666-666666666666', model_id: 'm', dataset: 'atif', status: 'Succeeded', revision: 2,
    tags: { session_id: 's2', logged_ids: false },
    tokenizer: { name: 'utf8-bytes', vocab_size: 256, tokenizer_hash: Array(32).fill(1), chat_template_hash: null }, total_reward: null, step_count: 1, total_tokens: 1 };
  const importedRun = { ...engineRun, run_id: '55555555-5555-4555-8555-555555555555' };
  let lastBody;
  const { url, requests } = await mock(t, ({ method, path, query, body }) => {
    if (path === 's3/record' && method === 'GET') {
      if (query.run_id === '11111111-1111-4111-8111-111111111111') return { body: { run: atifRun, steps: [], atif: baseDoc } };
      if (query.run_id === '22222222-2222-4222-8222-222222222222') return { body: { run: engineRun, steps: [{ role: 'User', tokens: [1, 2], attributes: {}, tool_calls: [] }], atif: null } };
      if (query.run_id === '33333333-3333-4333-8333-333333333333') return { body: { run: unknownRun, steps: [], atif: null } };
      if (query.run_id === '44444444-4444-4444-8444-444444444444') return { body: { run: finishedRun, steps: [], atif: null } };
      if (query.run_id === '66666666-6666-4666-8666-666666666666') return { body: { run: finishedAtifRun, steps: [], atif: finishedAtifDoc } };
      if (query.run_id === '55555555-5555-4555-8555-555555555555' && query.history === 'true') return { body: { run: importedRun, steps: [], atif: null } };
      if (query.run_id === BULK) return { status: 404, body: { code: 'NOT_FOUND', message: 'missing' } };
      if (query.run_id === BULK && query.history === 'true') return { status: 404, body: { code: 'NOT_FOUND', message: 'missing' } };
      return { status: 404, body: { code: 'NOT_FOUND', message: 'missing' } };
    }
    if (path === 's3/trajectories') return { raw: mqtv(body.targets[0].run_id, [{ role: 'User', tokens: [1] }]) };
    if (path === 's3/record' && method === 'POST') {
      lastBody = body;
      if (body.create) {
        return { body: { ...body.create, run_id: body.run_id, revision: 1, status: 'Running', tokenizer: body.tokenizer,
          step_count: body.steps.length, total_tokens: 10, total_reward: body.total_reward ?? null, created_at_ns: '1', updated_at_ns: '1' } };
      }
      const current = body.run_id === '11111111-1111-4111-8111-111111111111' ? atifRun : engineRun;
      return { body: { ...current, revision: body.revision + 1, status: body.status ?? current.status,
        total_reward: body.total_reward ?? current.total_reward, step_count: current.step_count + body.steps.length } };
    }
    return null;
  });
  const cfg = config(url, 'write');
  const fork = await invoke(cfg, 'fork', { run: '11111111-1111-4111-8111-111111111111', atif_step: 1, confirm: true, child_session_id: 'child-1' });
  assert.match(fork.session_id, /^child-1$/);
  assert.equal(fork.atif_step_count, 1);
  assert.equal(fork.run.status, 'Running');
  assert.equal(lastBody.create.tags.session_id, 'child-1');
  assert.equal(lastBody.create.parent_run_id, '11111111-1111-4111-8111-111111111111');
  assert.equal(lastBody.create.fork_step_idx, 1);
  assert.equal(lastBody.steps.length, 2);
  const childDoc = JSON.parse(lastBody.atif);
  assert.deepEqual([childDoc.session_id, childDoc.steps.length, childDoc.final_metrics], ['child-1', 1, undefined]);
  assert.equal(childDoc.extra.reward, undefined);
  assert.equal(childDoc.extra.keep, 1);
  assert.match(lastBody.atif, /"ts_ns":1767316000123456789/);
  assert.match(lastBody.atif, /"big":2305843009213693953/);
  await rejected(invoke(cfg, 'fork', { run: '11111111-1111-4111-8111-111111111111', step: 1, confirm: true }), 'atif_run');
  await rejected(invoke(cfg, 'fork', { run: '11111111-1111-4111-8111-111111111111', atif_step: 1, child_session_id: 's1', confirm: true }), 'invalid_input');
  await rejected(invoke(cfg, 'fork', { run: '11111111-1111-4111-8111-111111111111', atif_step: 5, confirm: true }), 'invalid_step');

  const forked = await invoke(cfg, 'fork', { run: '11111111-1111-4111-8111-111111111111', atif_step: 0, confirm: true });
  assert.match(forked.session_id, /^[0-9a-f-]{36}$/);
  assert.equal(lastBody.create.fork_step_idx, null);
  assert.equal(lastBody.create.fork_token_offset, 0);
  assert.deepEqual(lastBody.steps, []);

  const appendedAtif = await invoke(cfg, 'append', { run: '11111111-1111-4111-8111-111111111111', atif_steps: [{ source: 'agent', message: 'more', metrics: { prompt_token_ids: [5], completion_token_ids: [6] } }] });
  assert.deepEqual([appendedAtif.appended_steps, appendedAtif.atif_step_count], [2, 3]);
  assert.match(lastBody.request_id, /^[0-9a-f-]{36}$/);
  const atifRequestId = lastBody.request_id;
  assert.equal(lastBody.steps.length, 2);
  assert.equal(lastBody.steps[0].role, 'User');
  assert.deepEqual(JSON.parse(lastBody.atif).steps.at(-1).step_id, 3);
  assert.match(lastBody.atif, /"ts_ns":1767316000123456789/);
  assert.match(lastBody.atif, /"big":2305843009213693953/);
  assert.equal(lastBody.revision, 1);

  await rejected(invoke(cfg, 'append', { run: '22222222-2222-4222-8222-222222222222', atif_steps: [{ source: 'user', message: 'x' }] }), 'not_atif');
  await rejected(invoke(cfg, 'append', { run: '11111111-1111-4111-8111-111111111111', steps: [{ role: 'User', text: 'x' }] }), 'atif_run');
  const appendedEngine = await invoke(cfg, 'append', { run: '22222222-2222-4222-8222-222222222222', steps: [{ role: 'Assistant', text: 'done' }], status: 'Succeeded' });
  assert.equal(appendedEngine.appended_steps, 1);
  assert.match(lastBody.request_id, /^[0-9a-f-]{36}$/);
  assert.notEqual(lastBody.request_id, atifRequestId);
  assert.equal(lastBody.steps[0].role, 'Assistant');
  assert.deepEqual(lastBody.steps[0].tokens, bytes('done'));
  assert.equal(lastBody.steps[0].attributes.content, 'done');
  assert.equal(lastBody.status, 'Succeeded');
  assert.equal('total_reward' in lastBody, false);
  await rejected(invoke(cfg, 'append', { run: '44444444-4444-4444-8444-444444444444', steps: [{ role: 'User', text: 'x' }] }), 'run_closed');
  await rejected(invoke(cfg, 'append', { run: '33333333-3333-4333-8333-333333333333', atif_steps: [{ source: 'user', message: 'x' }] }), 'unknown_outcome_run');
  await rejected(invoke(cfg, 'append', { run: '55555555-5555-4555-8555-555555555555', atif_steps: [{ source: 'user', message: 'x' }] }), 'imported_run');
  await rejected(invoke(cfg, 'append', { run: BULK, atif_steps: [{ source: 'user', message: 'x' }] }), 'token_batch_run');

  const finished = await invoke(cfg, 'finish', { run: '11111111-1111-4111-8111-111111111111', status: 'Succeeded', final_metrics: { cost: 1 } });
  assert.equal(finished.run.status, 'Succeeded');
  assert.equal(finished.run.total_reward, 0.25);
  const finishedDoc = JSON.parse(lastBody.atif);
  assert.deepEqual([finishedDoc.extra.reward, finishedDoc.extra.keep, finishedDoc.final_metrics], [0.25, 1, { cost: 1 }]);
  assert.match(lastBody.atif, /"ts_ns":1767316000123456789/);
  assert.match(lastBody.atif, /"big":2305843009213693953/);
  assert.equal(lastBody.status, 'Succeeded');
  assert.equal('total_reward' in lastBody, false);
  assert.equal(lastBody.steps.length, 0);
  assert.match(lastBody.request_id, /^[0-9a-f-]{36}$/);

  const postsBefore = requests.filter(r => r.method === 'POST' && r.path === 's3/record').length;
  const same = await invoke(cfg, 'finish', { run: '44444444-4444-4444-8444-444444444444', status: 'Failed' });
  assert.equal(same.run.status, 'Failed');
  assert.equal(requests.filter(r => r.method === 'POST' && r.path === 's3/record').length, postsBefore);
  const sameMetrics = await invoke(cfg, 'finish', { run: '66666666-6666-4666-8666-666666666666', status: 'Succeeded', final_metrics: { cost: 1 } });
  assert.equal(sameMetrics.run.status, 'Succeeded');
  assert.equal(requests.filter(r => r.method === 'POST' && r.path === 's3/record').length, postsBefore);
  await rejected(invoke(cfg, 'finish', { run: '66666666-6666-4666-8666-666666666666', status: 'Succeeded', final_metrics: { cost: 2 } }), 'already_finished');
  await rejected(invoke(cfg, 'finish', { run: '44444444-4444-4444-8444-444444444444', status: 'Succeeded' }), 'already_finished');
  const postsBeforeRetry = requests.filter(r => r.method === 'POST' && r.path === 's3/record').length;
  const retried = await invoke(cfg, 'finish', { run: '44444444-4444-4444-8444-444444444444', status: 'Failed', request_id: 'finish-retry-1' });
  assert.equal(retried.run.status, 'Failed');
  assert.equal(lastBody.request_id, 'finish-retry-1');
  assert.equal(requests.filter(r => r.method === 'POST' && r.path === 's3/record').length, postsBeforeRetry + 1);
  const finishedUnknown = await invoke(cfg, 'finish', { run: '33333333-3333-4333-8333-333333333333', status: 'Succeeded', request_id: 'unknown-finish' });
  assert.equal(finishedUnknown.run.status, 'Succeeded');
  assert.equal(lastBody.request_id, 'unknown-finish');
  assert.equal(lastBody.status, 'Succeeded');
  assert.deepEqual(lastBody.steps, []);
  assert.equal('atif' in lastBody, false);
  await rejected(invoke(cfg, 'finish', { run: '33333333-3333-4333-8333-333333333333', status: 'Succeeded', final_metrics: {} }), 'invalid_input');
  await rejected(invoke(cfg, 'finish', { run: '22222222-2222-4222-8222-222222222222', status: 'Succeeded', final_metrics: {} }), 'not_atif');
});

test('append and finish uncertain outcomes name the request_id to repeat with', async t => {
  const runId = '77777777-7777-4777-8777-777777777777';
  const record = {
    run: { run_id: runId, model_id: 'm', dataset: 'agent', status: 'Running', revision: 1, tags: {}, total_reward: null,
      step_count: 0, total_tokens: 0,
      tokenizer: { name: 'utf8-bytes', vocab_size: 256, tokenizer_hash: Array(32).fill(7), chat_template_hash: null } },
    steps: [], atif: null,
  };
  let posts = 0;
  const server = createServer(async (req, res) => {
    for await (const _chunk of req);
    const path = new URL(req.url, 'http://api').pathname.replace(/^\/v1\//, '');
    if (path === 's3/record' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(record));
      return;
    }
    if (path === 's3/record' && req.method === 'POST') {
      posts++;
      req.socket.destroy();
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{}');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const cfg = config('http://127.0.0.1:' + server.address().port, 'write');
  await assert.rejects(invoke(cfg, 'append', { run: runId, steps: [{ role: 'Assistant', text: 'done' }] }), error => {
    assert.match(error.message, /Append outcome unknown/);
    assert.match(error.message, /request_id "[0-9a-f-]{36}"/);
    assert.match(error.message, /Send the same call again/);
    assert.match(error.message, /same content/);
    assert.doesNotMatch(error.message, /step count with replay/i);
    return true;
  });
  await assert.rejects(invoke(cfg, 'finish', { run: runId, status: 'Succeeded' }), error => {
    assert.match(error.message, /Finish outcome unknown/);
    assert.match(error.message, /request_id "[0-9a-f-]{36}"/);
    assert.match(error.message, /Send the same call again/);
    assert.match(error.message, /same content/);
    assert.doesNotMatch(error.message, /status with replay/i);
    return true;
  });
  assert.equal(posts, 2);
});

test('a supplied request_id lets a closed run reach the server and keeps explicit ATIF steps unique', async t => {
  const runId = '88888888-8888-4888-8888-888888888888';
  const doc = { schema_version: 'ATIF-v1.4', session_id: 'retry-atif', agent: { name: 'a', version: '1' },
    steps: [{ step_id: 1, source: 'user', message: 'hi' }, { step_id: 2, source: 'agent', message: 'ok' }] };
  const state = {
    run: { run_id: runId, model_id: 'm', dataset: 'atif', status: 'Running', revision: 1,
      tags: { session_id: 'retry-atif' }, total_reward: null, step_count: 2, total_tokens: 2,
      tokenizer: { name: 'utf8-bytes', vocab_size: 256, tokenizer_hash: Array(32).fill(1), chat_template_hash: null } },
    steps: [], atif: JSON.stringify(doc),
  };
  const { url, requests } = await mock(t, ({ method, path, query, body }) => {
    if (path === 's3/record' && method === 'GET' && query.run_id === runId)
      return { body: { run: state.run, steps: state.steps, atif: state.atif } };
    if (path === 's3/record' && method === 'POST') {
      const same = body.request_id === 'close-1' && state.closedBy === 'close-1';
      if (!same) {
        if (body.atif !== undefined) state.atif = body.atif;
        state.run = { ...state.run, revision: body.revision + 1, status: body.status ?? state.run.status,
          step_count: state.run.step_count + body.steps.length };
        state.steps = body.steps.map((step, i) => i === 0 && body.request_id
          ? { ...step, attributes: { ...step.attributes, 'maxq.request': { id: body.request_id, run: runId, change: 'x' } } }
          : step);
        if (body.request_id === 'close-1') state.closedBy = 'close-1';
      }
      return { body: state.run };
    }
    return null;
  });
  const cfg = config(url, 'write');
  const first = await invoke(cfg, 'append', {
    run: runId, atif_steps: [{ step_id: 3, source: 'agent', message: 'done' }], status: 'Succeeded', request_id: 'close-1',
  });
  assert.equal(first.run.status, 'Succeeded');
  assert.equal(first.atif_step_count, 3);
  const repeat = await invoke(cfg, 'append', {
    run: runId, atif_steps: [{ step_id: 3, source: 'agent', message: 'done' }], status: 'Succeeded', request_id: 'close-1',
  });
  assert.equal(repeat.run.step_count, first.run.step_count);
  assert.equal(repeat.atif_step_count, 3);
  assert.equal(JSON.parse(state.atif).steps.length, 3);
  const posts = requests.filter(r => r.method === 'POST' && r.path === 's3/record');
  assert.equal(posts.length, 2);
  assert.equal(posts[1].body.request_id, 'close-1');
});

test('an existing explicit ATIF step is refused unless a supplied request_id repeats its stored request', async t => {
  const runId = '99999999-9999-4999-8999-999999999999';
  const doc = { schema_version: 'ATIF-v1.4', session_id: 'existing-step', agent: { name: 'a', version: '1' },
    steps: [{ step_id: 1, source: 'user', message: 'hi' }, { step_id: 2, source: 'agent', message: 'ok' },
      { step_id: 3, source: 'agent', message: 'x' }] };
  const state = {
    run: { run_id: runId, model_id: 'm', dataset: 'atif', status: 'Running', revision: 1,
      tags: { session_id: 'existing-step' }, total_reward: null, step_count: 3, total_tokens: 3,
      tokenizer: { name: 'utf8-bytes', vocab_size: 256, tokenizer_hash: Array(32).fill(1), chat_template_hash: null } },
    steps: [], atif: JSON.stringify(doc),
  };
  const { url, requests } = await mock(t, ({ method, path, query }) => {
    if (path === 's3/record' && method === 'GET' && query.run_id === runId)
      return { body: { run: state.run, steps: state.steps, atif: state.atif } };
    if (path === 's3/record' && method === 'POST') return { body: state.run };
    return null;
  });
  const cfg = config(url, 'write');
  const step3 = { step_id: 3, source: 'agent', message: 'x' };
  for (const args of [
    { run: runId, atif_steps: [step3] },
    { run: runId, atif_steps: [step3], request_id: 'new-id' },
    { run: runId, atif_steps: [step3, { step_id: 4, source: 'agent', message: 'y' }] },
  ]) {
    await rejected(invoke(cfg, 'append', args), 'invalid_input');
  }
  assert.equal(requests.filter(r => r.method === 'POST' && r.path === 's3/record').length, 0);
  assert.equal((state.run.step_count, JSON.parse(state.atif).steps.length), (3, 3));
});

test('ATIF documents and step helpers validate and project logged IDs', () => {
  const bad = (doc, pattern) => assert.throws(() => validateAtifDocument(doc), pattern);
  bad({ schema_version: 'ATIF-v1', session_id: 's', agent: { name: 'a', version: '1' }, steps: [] }, /schema_version/);
  bad({ schema_version: 'ATIF-v1.4', session_id: '', agent: { name: 'a', version: '1' }, steps: [] }, /session_id/);
  bad({ schema_version: 'ATIF-v1.4', session_id: 's', agent: { name: '', version: '1' }, steps: [] }, /agent\.name/);
  bad({ schema_version: 'ATIF-v1.4', session_id: 's', agent: { name: 'a', version: '1' }, steps: [], extra: { reward: Infinity } }, /extra\.reward/);
  assert.throws(() => validateAtifStep({ step_id: 2, source: 'user' }, 1), /contiguous/);
  assert.throws(() => validateAtifStep({ step_id: 1, source: 'nobody' }, 1), /source/);
  assert.throws(() => validateAtifStep({ step_id: 1, source: 'user', metrics: { prompt_token_ids: [-1] } }, 1), /unsigned/);
  assert.equal(validateAtifStep({ step_id: 1, source: 'user', message: 'hi' }, 1).step_id, 1);

  assert.equal(atifHasIds([{ metrics: { prompt_token_ids: [1] } }]), true);
  assert.equal(atifHasIds([{ message: 'x' }]), false);
  const projected = projectAtifSteps([
    { step_id: 1, source: 'user', message: 'hi' },
    { step_id: 2, source: 'agent', message: 'yo', metrics: { prompt_token_ids: [1, 2], completion_token_ids: [3], logprobs: [-0.5] } },
  ], true);
  assert.deepEqual(projected.map(s => [s.role, s.tokens, s.attributes.atif_step_id]), [['User', [1, 2], 2], ['Assistant', [3], 2]]);
  assert.equal(projected[1].loss_mask[0], 1);
  const bytesOnly = projectAtifSteps([{ step_id: 1, source: 'agent', message: 'hi' }], false);
  assert.deepEqual(bytesOnly[0].tokens, [104, 105]);
  assert.deepEqual(JSON.parse(chatMessageStep({ role: 'assistant', content: 'ok' }).attributes['maxq.chat.message']), { role: 'assistant', content: 'ok' });
  assert.throws(() => chatMessageStep({ role: 'assistant', content: 'x', token_ids: [1] }), /token_ids/);
  assert.throws(() => engineTextStep({ role: 'Assistant', text: 'hi' }, { name: 'subword', vocab_size: 4000 }), /not a byte tokenizer/);
  assert.deepEqual(engineTextStep({ role: 'Assistant', tokens: [1, 2] }, { name: 'subword', vocab_size: 4000 }).tokens, [1, 2]);
  const err = failure(Object.assign(new Error('x'), { code: 'invalid_input' }));
  assert.equal(err.error, 'invalid_input');
});

const requestIdStubRun = status => ({
  run_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', model_id: 'm', dataset: 'agent', status, revision: 1,
  tags: status === 'Unknown' ? { 'maxq.outcome': 'unknown' } : {},
  tokenizer: { name: 'utf8-bytes', vocab_size: 256, tokenizer_hash: Array(32).fill(3), chat_template_hash: null },
  total_reward: null, step_count: 0, total_tokens: 0,
});
const requestIdStubDoc = JSON.stringify({
  schema_version: 'ATIF-v1.4', session_id: 'request-id-stub', agent: { name: 'a', version: '1' },
  steps: [{ step_id: 1, source: 'user', message: 'hi' }],
});
const requestIdStubRecord = (run, atif = null) => ({ run, steps: [], atif });
const rejectsRequestId = body => {
  if (!('request_id' in body)) return null;
  return { status: 400, body: { code: 'INVALID_INPUT',
    message: 'invalid input: invalid JSON fields: unknown field `request_id`, expected one of `run_id`, `revision`, `tokenizer`, `steps` Nothing was done.' } };
};
const requestIdStub = async (t, refuse) => {
  const run = requestIdStubRun('Running');
  const atif = requestIdStubDoc;
  const state = { run, atif, refuse };
  const { url, requests } = await mock(t, ({ method, path, query, body }) => {
    if (path !== 's3/record') return null;
    if (method === 'GET' && query.run_id === run.run_id)
      return { body: requestIdStubRecord(state.run, state.atif) };
    if (method === 'POST') {
      const rejected = state.refuse && rejectsRequestId(body);
      if (rejected) return rejected;
      if (body.status) state.run = { ...state.run, status: body.status };
      if (body.atif !== undefined) state.atif = body.atif;
      state.run = { ...state.run, revision: state.run.revision + 1, step_count: state.run.step_count + body.steps.length };
      return { body: state.run };
    }
    return null;
  });
  return { url, requests, run, state };
};

test('request_id falls back on a stub server that rejects the unknown field', async t => {
  const stub = await requestIdStub(t, true);
  const cfg = config(stub.url, 'write');
  const appended = await invoke(cfg, 'append', {
    run: stub.run.run_id, atif_steps: [{ step_id: 2, source: 'agent', message: 'ok' }],
  });
  assert.equal(appended.atif_step_count, 2);
  const finished = await invoke(cfg, 'finish', { run: stub.run.run_id, status: 'Succeeded' });
  assert.equal(finished.run.status, 'Succeeded');
  const posts = stub.requests.filter(r => r.method === 'POST' && r.path === 's3/record');
  assert.equal(posts.length, 3);
  assert.equal(posts.filter(r => 'request_id' in r.body).length, 1);
  assert.equal(posts.filter(r => !('request_id' in r.body)).length, 2);
});

test('request_id is sent to a stub server that accepts the field', async t => {
  const stub = await requestIdStub(t, false);
  const cfg = config(stub.url, 'write');
  await invoke(cfg, 'append', {
    run: stub.run.run_id, atif_steps: [{ step_id: 2, source: 'agent', message: 'one' }],
  });
  await invoke(cfg, 'append', {
    run: stub.run.run_id, atif_steps: [{ step_id: 3, source: 'agent', message: 'two' }],
  });
  await invoke(cfg, 'finish', { run: stub.run.run_id, status: 'Succeeded' });
  const posts = stub.requests.filter(r => r.method === 'POST' && r.path === 's3/record');
  assert.equal(posts.length, 3);
  const ids = posts.map(r => r.body.request_id);
  assert.ok(ids.every(id => typeof id === 'string' && id.length >= 1));
  assert.equal(new Set(ids).size, 3);
});

test('the request_id support decision is cached for a URL', async t => {
  const stub = await requestIdStub(t, true);
  const cfg = config(stub.url, 'write');
  await invoke(cfg, 'append', {
    run: stub.run.run_id, atif_steps: [{ step_id: 2, source: 'agent', message: 'one' }],
  });
  await invoke(cfg, 'append', {
    run: stub.run.run_id, atif_steps: [{ step_id: 3, source: 'agent', message: 'two' }],
  });
  const posts = stub.requests.filter(r => r.method === 'POST' && r.path === 's3/record');
  assert.equal(posts.length, 3);
  assert.equal(posts.filter(r => 'request_id' in r.body).length, 1);
  assert.equal(posts.filter(r => !('request_id' in r.body)).length, 2);
});

test('an old server refuses a supplied request_id without writing', async t => {
  const stub = await requestIdStub(t, true);
  const cfg = config(stub.url, 'write');
  const calls = [
    () => invoke(cfg, 'append', {
      run: stub.run.run_id, atif_steps: [{ step_id: 2, source: 'agent', message: 'ok' }], request_id: 'mine',
    }),
    () => invoke(cfg, 'append', {
      run: stub.run.run_id, atif_steps: [{ step_id: 2, source: 'agent', message: 'ok' }], request_id: 'mine',
    }),
    () => invoke(cfg, 'finish', { run: stub.run.run_id, status: 'Succeeded', request_id: 'mine' }),
  ];
  for (const call of calls) {
    await assert.rejects(call(), error => {
      assert.match(error.message, /does not know request_id/i);
      assert.match(error.message, /nothing was written/i);
      assert.equal(error.code, 'unsupported_request_id');
      return true;
    });
  }
  const posts = stub.requests.filter(r => r.method === 'POST' && r.path === 's3/record');
  assert.equal(posts.length, 3);
  assert.ok(posts.every(r => r.body.request_id === 'mine'));
  assert.deepEqual([stub.state.run.step_count, stub.state.run.status], [0, 'Running']);
  assert.equal(JSON.parse(stub.state.atif).steps.length, 1);
});

test('a supplied request_id is sent after a cached negative decision', async t => {
  const stub = await requestIdStub(t, true);
  const cfg = config(stub.url, 'write');
  await invoke(cfg, 'append', {
    run: stub.run.run_id, atif_steps: [{ step_id: 2, source: 'agent', message: 'ok' }],
  });
  stub.state.refuse = false;
  const appended = await invoke(cfg, 'append', {
    run: stub.run.run_id, atif_steps: [{ step_id: 3, source: 'agent', message: 'more' }], request_id: 'mine',
  });
  assert.equal(appended.atif_step_count, 3);
  const posts = stub.requests.filter(r => r.method === 'POST' && r.path === 's3/record');
  assert.equal(posts.at(-1).body.request_id, 'mine');
});

test('an old server keeps refusing finish of a run closed without an outcome', async t => {
  const run = requestIdStubRun('Unknown');
  const { url, requests } = await mock(t, ({ method, path, query, body }) => {
    if (path === 's3/record' && method === 'GET' && query.run_id === run.run_id)
      return { body: requestIdStubRecord(run) };
    if (path === 's3/record' && method === 'POST') return rejectsRequestId(body) ?? { body: run };
    return null;
  });
  const cfg = config(url, 'write');
  await rejected(invoke(cfg, 'finish', { run: run.run_id, status: 'Succeeded' }), 'unknown_outcome_run');
  const posts = requests.filter(r => r.method === 'POST' && r.path === 's3/record');
  assert.equal(posts.length, 1);
  assert.ok('request_id' in posts[0].body);
});

test('a forked child does not inherit its parent request mark', async t => {
  const parentId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const childId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const run = { ...requestIdStubRun('Running'), run_id: childId, dataset: 'atif', tags: { session_id: 'fork-request-mark' }, step_count: 2, total_tokens: 2 };
  const steps = [
    { role: 'User', tokens: [104, 105], attributes: { atif_step_id: 1 }, tool_calls: [] },
    { role: 'Assistant', tokens: [111, 107], attributes: { atif_step_id: 2, 'maxq.request': { id: 'append-2', run: parentId, change: 'x' } }, tool_calls: [] },
  ];
  const atif = JSON.stringify({
    schema_version: 'ATIF-v1.4', session_id: 'fork-request-mark', agent: { name: 'a', version: '1' },
    steps: [{ step_id: 1, source: 'user', message: 'hi' }, { step_id: 2, source: 'agent', message: 'ok' }],
  });
  const { url, requests } = await mock(t, ({ method, path, query }) => {
    if (path === 's3/record' && method === 'GET' && query.run_id === childId)
      return { body: { run, steps, atif } };
    return null;
  });
  const cfg = config(url, 'write');
  await rejected(invoke(cfg, 'append', {
    run: childId, atif_steps: [{ step_id: 2, source: 'agent', message: 'ok' }], request_id: 'append-2',
  }), 'invalid_input');
  assert.equal(requests.filter(r => r.method === 'POST' && r.path === 's3/record').length, 0);
});
