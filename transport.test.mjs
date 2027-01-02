import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import * as zlib from 'node:zlib';

const { gzipSync } = zlib;
import { setTimeout as sleep } from 'node:timers/promises';
import { fetchInTurn } from './shared/burst.mjs';

async function serve(t, handler) {
  const server = createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return 'http://127.0.0.1:' + server.address().port;
}

test('asks for zstd/gzip, identifies maxq-agent and unpacks text, stream and arrayBuffer', async t => {
  const payload = JSON.stringify({ message: 'héllo '.repeat(40000), ids: Array.from({ length: 20000 }, (_, i) => i) });
  const compressed = gzipSync(payload);
  const seen = [];
  const url = await serve(t, (req, res) => {
    seen.push({ encoding: req.headers['accept-encoding'], agent: req.headers['user-agent'] });
    res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip', 'content-length': compressed.length });
    res.end(compressed);
  });
  const headers = { authorization: 'Bearer test' };
  const first = await fetchInTurn(url + '/one', { headers });
  assert.equal(await first.text(), payload);
  assert.equal(seen[0].encoding, typeof zlib.createZstdDecompress === 'function' ? 'zstd, gzip' : 'gzip');
  assert.equal(seen[0].agent, 'maxq-agent');
  const second = await fetchInTurn(url + '/two', { headers });
  const chunks = [];
  for await (const chunk of second.body) chunks.push(chunk);
  assert.equal(Buffer.concat(chunks).toString('utf8'), payload);
  const third = await fetchInTurn(url + '/three', { headers });
  assert.equal(Buffer.from(await third.arrayBuffer()).toString('utf8'), payload);
});

test('a compressed 404 body can be cancelled', async t => {
  const body = gzipSync('{"code":"NOT_FOUND"}');
  const url = await serve(t, (req, res) => {
    res.writeHead(404, { 'content-type': 'application/json', 'content-encoding': 'gzip', 'content-length': body.length });
    res.end(body);
  });
  const response = await fetchInTurn(url + '/404', { headers: { authorization: 'Bearer test' } });
  assert.equal(response.status, 404);
  await response.body.cancel();
});

test('a body cut off before reading rejects instead of hanging', async t => {
  const url = await serve(t, (req, res) => {
    if (req.url === '/gzip') {
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip', 'content-length': 100 });
      res.write(gzipSync('{"cut":"' + 'x'.repeat(200) + '"}').subarray(0, 12));
    } else {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': 100 });
      res.write('{');
    }
    setTimeout(() => res.destroy(), 30);
  });
  for (const path of ['/plain', '/gzip']) {
    for (const read of ['text', 'arrayBuffer']) {
      const response = await fetchInTurn(url + path, { headers: { authorization: 'Bearer test' } });
      await sleep(80);
      const hang = sleep(1500).then(() => { throw new Error('read hung'); });
      await assert.rejects(Promise.race([response[read](), hang]), /aborted|unexpected end|ECONNRESET|socket hang up/i);
    }
  }
});

test('a time limit during a compressed body rejects with TimeoutError', async t => {
  const compressed = gzipSync(JSON.stringify({ lines: 'x'.repeat(200000) }));
  const url = await serve(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
    res.write(compressed.subarray(0, 40));
    setTimeout(() => res.end(compressed.subarray(40)), 500);
  });
  const response = await fetchInTurn(url + '/slow', { headers: { authorization: 'Bearer test' }, seconds: 0.1 });
  const hang = sleep(1500).then(() => { throw new Error('timeout did not settle'); });
  await assert.rejects(Promise.race([response.text(), hang]), error => error.name === 'TimeoutError');
});


test('unpacks zstd answers text, stream and arrayBuffer', { skip: typeof zlib.zstdCompressSync !== 'function' }, async t => {
  const payload = JSON.stringify({ message: 'zstd '.repeat(30000), ids: Array.from({ length: 10000 }, (_, i) => i) });
  const compressed = zlib.zstdCompressSync(Buffer.from(payload));
  const url = await serve(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'zstd', 'content-length': compressed.length });
    res.end(compressed);
  });
  const headers = { authorization: 'Bearer test' };
  const first = await fetchInTurn(url + '/one', { headers });
  assert.equal(await first.text(), payload);
  const second = await fetchInTurn(url + '/two', { headers });
  const chunks = [];
  for await (const chunk of second.body) chunks.push(chunk);
  assert.equal(Buffer.concat(chunks).toString('utf8'), payload);
  const third = await fetchInTurn(url + '/three', { headers });
  assert.equal(Buffer.from(await third.arrayBuffer()).toString('utf8'), payload);
});

test('a corrupt zstd answer rejects instead of hanging', { skip: typeof zlib.zstdCompressSync !== 'function' }, async t => {
  const bad = Buffer.from('this is not a zstd frame');
  const url = await serve(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'zstd', 'content-length': bad.length });
    res.end(bad);
  });
  const response = await fetchInTurn(url + '/bad', { headers: { authorization: 'Bearer test' } });
  await assert.rejects(response.text());
});
