import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { parseExact, request } from './shared/operations.mjs';

const reviver = (name, value, context) => typeof value === 'number' && (name.endsWith('run_id') || name.endsWith('_ns') ||
  (Number.isInteger(value) && !Number.isSafeInteger(value))) ? context.source : value;
const same = text => assert.deepEqual(parseExact(text), JSON.parse(text, reviver));
const exact = text => assert.deepEqual(parseExact(text), JSON.parse(text, reviver));

test('exact numbers keep their source text and everything else parses as JSON', () => {
  for (const text of [
    '{"run_id":123456789012345678901234567890}',
    '{"parent_run_id":9007199254740993,"other":9007199254740991}',
    '{"timestamp_ns":18446744073709551615,"created_at_ns":-9007199254740992}',
    '{"parent_run_id":1e20,"created_at_ns":1.5,"x":1e20,"y":1.0,"z":-0,"w":1e400}',
    '{"run_id":"9007199254740993","nested":{"run_id":9007199254740993,"arr":[1,"[2]",{"_ns":3}]}}',
    '{"text":"contains \\"run_id\\":9007199254740993 and \\\\ and 9007199254740993"}',
    '{"run\\u005fid":9007199254740993,"deep":[{"a":[[]]},true,false,null,-2.5e-3]}',
    '[]', '{}', '123456789012345678901234', '"9007199254740993"',
  ]) same(text);
  assert.equal(parseExact('{"run_id":123456789012345678901234}').run_id, '123456789012345678901234');
  assert.equal(parseExact('{"parent_run_id":1e20}').parent_run_id, '1e20');
  assert.equal(parseExact('{"x":1e20}').x, '1e20');
  assert.equal(parseExact('{"x":1.0}').x, 1);
  assert.equal(parseExact('{"x":-0}').x, -0);
  assert.equal(parseExact('{"text":"9007199254740993 run_id 1e20"}').text, '9007199254740993 run_id 1e20');
  for (const bad of ['{', '{"a":1,}', '{"run_id":1-2}', '{"run_id":01}', '{"run_id":12345678901234567890.}',
    '{"run_id":1e}', '{"run_id":1e+}', '{"run_id":-}', '{"a":.5}', '{"run_id":truex}'])
    assert.throws(() => parseExact(bad), SyntaxError, bad);
});

test('fuzzed JSON matches the reviver on every case', () => {
  let seed = 20270102;
  const rand = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const keys = ['a', 'run_id', 'parent_run_id', 'created_at_ns', 'x', 'weird"key', 'back\\slash', 'nested'];
  const nums = ['0', '-0', '1', '-1', '9007199254740991', '9007199254740992', '-9007199254740992',
    '18446744073709551615', '1e20', '1.5', '1.0', '-2.5e-3', '1e400', '0.1', '123456789012345678901234567890'];
  const build = depth => {
    const r = rand();
    if (depth > 3 || r < 0.35) {
      const x = rand();
      if (x < 0.3) return JSON.stringify('quoted " \\ 9007199254740993 ' + '\u00e9'.repeat(Math.floor(rand() * 3)));
      if (x < 0.5) return ['true', 'false', 'null'][Math.floor(rand() * 3)];
      if (x < 0.7) return String(Math.floor(rand() * 1e6) - 5e5);
      return nums[Math.floor(rand() * nums.length)];
    }
    if (r < 0.7) return '[' + Array.from({ length: Math.floor(rand() * 5) }, () => build(depth + 1)).join(',') + ']';
    return '{' + Array.from({ length: Math.floor(rand() * 6) }, () =>
      JSON.stringify(keys[Math.floor(rand() * keys.length)] + (rand() < 0.25 ? '_ns' : '') + (rand() < 0.2 ? 'run_id' : '')) +
      ':' + build(depth + 1)).join(',') + '}';
  };
  for (let i = 0; i < 1000; i++) exact(build(0));
});

test('request returns exact IDs from a server reply', async () => {
  const body = '{"run_id":123456789012345678901234567890,"stats":{"timestamp_ns":18446744073709551615,"score":9007199254740993}}';
  const server = createServer((req, res) => {
    assert.equal(req.headers.authorization, 'Bearer test-key');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(body);
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const got = await request({ url: 'http://127.0.0.1:' + server.address().port, key: 'test-key' }, 's3/namespaces/sample/stats');
    assert.equal(got.run_id, '123456789012345678901234567890');
    assert.equal(got.stats.timestamp_ns, '18446744073709551615');
    assert.equal(got.stats.score, '9007199254740993');
  } finally {
    server.close();
  }
});
