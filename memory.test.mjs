import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { startServer } from './integration/fixture.mjs';

const root = import.meta.dirname;
const bin = process.env.MAXQ_SERVER_BIN;
const skip = bin ? false : 'set MAXQ_SERVER_BIN to a maxq-server binary to run the memory contract';
if (!bin && process.env.MAXQ_REQUIRE_SERVER === '1')
  test('memory contract requires MAXQ_SERVER_BIN', () => assert.fail('MAXQ_SERVER_BIN is not set'));

const tokensLine = /^tokens remaining: (\d+)\+?$/;

function cli(env, ...args) {
  const out = spawnSync(process.execPath, [join(root, 'cli/cli.mjs'), ...args], {
    env: { PATH: process.env.PATH, ...env }, encoding: 'utf8',
  });
  const [, problem, line] = /^([^]*?)(?:(tokens remaining: .*)\n)?$/.exec(out.stderr);
  return { status: out.status, stdout: out.stdout, line, get json() { return JSON.parse(out.stdout || problem); } };
}

async function mcp(env) {
  const client = new Client({ name: 'memory-test', version: '1' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [join(root, 'mcp/mcp.mjs'), 'env', '--memory'], env: { PATH: process.env.PATH, ...env },
  }));
  const call = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const [{ text }, last] = result.content;
    assert.match(last.text, tokensLine);
    if (result.isError) return { error: true, data: JSON.parse(text), line: last.text };
    const { tokens_remaining, tokens_remaining_line, ...rest } = result.structuredContent;
    assert.deepEqual(rest, JSON.parse(text));
    assert.equal(tokens_remaining_line, last.text);
    return { error: false, data: rest, line: last.text };
  };
  return { client, call };
}

test('MCP and CLI share persistent memory across sessions', { skip }, async t => {
  const server = await startServer(t);
  const env = { MAXQ_URL: server.url, MAXQ_API_KEY: server.key, MAXQ_NAMESPACE: 'memory/agent', MAXQ_MODE: 'write' };
  const first = await mcp(env);
  t.after(() => first.client.close());
  const names = (await first.client.listTools()).tools.map(tool => tool.name);
  for (const name of ['remember', 'recall', 'forget', 'list']) assert.ok(names.includes(name), name);
  const tz = await first.call('remember', {
    content: 'The user timezone is Asia/Tokyo.',
    kind: 'fact',
    subject: 'user.timezone',
    tags: ['profile', 'timezone'],
    importance: 0.8,
    source_run: 'run-1',
    source_step: 2,
  });
  assert.equal(tz.error, false, JSON.stringify(tz.data));
  assert.equal(tz.data.subject, 'user.timezone');
  assert.deepEqual(tz.data.tags, ['profile', 'timezone']);
  assert.equal(tz.data.source_step, 2);
  assert.equal(tz.data.deduped, false);
  const duplicate = await first.call('remember', {
    content: 'The user timezone is Asia/Tokyo.',
    kind: 'fact',
    subject: 'user.timezone',
    tags: ['profile', 'timezone'],
    importance: 0.8,
  });
  assert.equal(duplicate.data.id, tz.data.id);
  assert.equal(duplicate.data.deduped, true);
  const style = await first.call('remember', {
    content: 'The user prefers concise answers.',
    kind: 'preference',
    tags: ['style'],
    importance: 0.7,
  });
  assert.equal(style.error, false);
  await first.client.close();

  const second = await mcp(env);
  t.after(() => second.client.close());
  const recalled = await second.call('recall', { query: 'what timezone is the user in', subject: 'user.timezone' });
  assert.equal(recalled.error, false, JSON.stringify(recalled.data));
  assert.deepEqual(recalled.data.memories.map(m => m.id), [tz.data.id]);
  assert.ok(recalled.data.memories[0].score > 0);
  const updated = await second.call('remember', {
    content: 'The user timezone is UTC.',
    kind: 'fact',
    subject: 'user.timezone',
    tags: ['profile', 'timezone'],
    importance: 0.9,
  });
  assert.equal(updated.data.supersedes, tz.data.id);
  const cold = await second.call('recall', { query: 'timezone', kind: 'fact', cold: true });
  assert.deepEqual(cold.data.memories.map(m => m.content), ['The user timezone is UTC.']);
  const forgotten = await second.call('forget', { memory_id: style.data.id });
  assert.deepEqual(forgotten.data, { deleted_ids: [style.data.id], count: 1 });
  const listed = await second.call('list', {});
  assert.deepEqual(listed.data.memories.map(m => m.subject), ['user.timezone']);
  const missing = await second.call('recall', { query: 'concise answers', tags: ['style'] });
  assert.equal(missing.data.count, 0);
  // A fact forgotten by subject cannot come back from older superseded versions.
  const bySubject = await second.call('forget', { subject: 'user.timezone', kind: 'fact' });
  assert.equal(bySubject.data.count, 2);
  assert.equal((await second.call('list', { include_superseded: true })).data.count, 0);

  const viaCli = cli(env, 'env', 'remember', JSON.stringify({
    content: 'Deploy with make release.', kind: 'procedure', subject: 'project.deploy', tags: ['ops'],
  }));
  assert.equal(viaCli.status, 0, viaCli.stdout || viaCli.line);
  assert.match(viaCli.line, tokensLine);
  assert.equal(viaCli.json.kind, 'procedure');
  const cliRecall = cli(env, 'env', 'recall', JSON.stringify({ query: 'deploy release', tags: ['ops'] }));
  assert.equal(cliRecall.status, 0);
  assert.deepEqual(cliRecall.json.memories.map(m => m.subject), ['project.deploy']);
  assert.match(cliRecall.line, tokensLine);
  assert.equal(cli(env, 'env', 'schema').json.list !== undefined, true);
});

test('recall matches mixed case and Unicode and ranks beyond 200 memories', { skip }, async t => {
  const server = await startServer(t);
  const env = { MAXQ_URL: server.url, MAXQ_API_KEY: server.key, MAXQ_NAMESPACE: 'memory/recall', MAXQ_MODE: 'write' };
  const { client, call } = await mcp(env);
  t.after(() => client.close());
  const gh = await call('remember', {
    content: 'GitHub Actions billing blocked CI; タイムゾーン is Asia/Tokyo.',
    kind: 'observation', subject: 'test.i18n', tags: ['i18n'],
  });
  assert.equal(gh.error, false, JSON.stringify(gh.data));
  const ts = await call('remember', {
    content: 'TypeScript types for the fleet.', kind: 'observation', subject: 'test.ts', tags: ['i18n'],
  });
  assert.equal(ts.error, false, JSON.stringify(ts.data));

  const lower = await call('recall', { query: 'github' });
  assert.deepEqual(lower.data.memories.map(m => m.id), [gh.data.id]);
  const upper = await call('recall', { query: 'TYPESCRIPT' });
  assert.deepEqual(upper.data.memories.map(m => m.id), [ts.data.id]);
  const jp = await call('recall', { query: 'タイムゾーン' });
  assert.deepEqual(jp.data.memories.map(m => m.id), [gh.data.id]);
  const cold = await call('recall', { query: 'タイムゾーン', cold: true });
  assert.deepEqual(cold.data.memories.map(m => m.id), [gh.data.id]);
  const stop = await call('recall', { query: 'what is it' });
  assert.equal(stop.data.count, 0);

  for (let i = 0; i < 201; i++) {
    const saved = await call('remember', {
      content: `Pool entry ${i} for scheduling work.`, kind: 'observation', subject: `pool.${i}`, tags: ['pool'],
    });
    assert.equal(saved.error, false, JSON.stringify(saved.data));
  }
  const deep = await call('recall', { query: 'pool entry 200' });
  assert.equal(deep.data.count > 0, true);
  assert.equal(deep.data.memories[0].subject, 'pool.200');
});

test('memory refuses secrets, labels runs Unknown, dedupes TTL and deletes oldest first', { skip }, async t => {
  const server = await startServer(t);
  const env = { MAXQ_URL: server.url, MAXQ_API_KEY: server.key, MAXQ_NAMESPACE: 'memory/safety', MAXQ_MODE: 'write' };
  const { client, call } = await mcp(env);
  t.after(() => client.close());
  const secret = 'sk-' + 'live-' + '42'.repeat(12);
  for (const args of [
    { content: `The key is ${secret}` },
    { content: 'Safe content.', subject: secret },
    { content: 'Safe content.', tags: [secret] },
    { content: 'Safe content.', source_run: secret },
  ]) {
    const refused = await call('remember', args);
    assert.equal(refused.error, true, JSON.stringify(refused.data));
    assert.match(refused.data.message, /secret or credential/);
    assert.equal(refused.data.message.includes(secret), false);
  }
  const unclosed = await call('remember', { content: 'password="hunter2hunter2' });
  assert.equal(unclosed.error, true, JSON.stringify(unclosed.data));
  assert.match(unclosed.data.message, /secret or credential/);
  const started = Date.now();
  const longUnclosed = await call('remember', { content: 'password="C:' + '\\dir'.repeat(40) });
  assert.equal(longUnclosed.error, true, JSON.stringify(longUnclosed.data));
  assert.ok(Date.now() - started < 2000, 'secret check must not backtrack');
  assert.equal((await call('list', {})).data.count, 0);

  const concise = await call('remember', { content: 'The user prefers concise answers.', kind: 'preference' });
  assert.equal(concise.error, false, JSON.stringify(concise.data));
  const status = await call('query', { group: 'status', limit: 0 });
  assert.equal(status.error, false, JSON.stringify(status.data));
  assert.deepEqual(status.data.groups.map(group => [group.key, group.stats.runs]), [['Unknown', 1]]);

  const ttl = await call('remember', { content: 'Ticket context expires soon.', kind: 'observation', ttl_s: 60 });
  await new Promise(done => setTimeout(done, 20));
  const repeat = await call('remember', { content: 'Ticket context expires soon.', kind: 'observation', ttl_s: 60 });
  assert.equal(repeat.data.id, ttl.data.id);
  assert.equal(repeat.data.deduped, true);
  assert.equal((await call('list', {})).data.count, 2);

  const old = await call('remember', { content: 'Deploy target is staging.', kind: 'fact', subject: 'project.deploy' });
  const fresh = await call('remember', { content: 'Deploy target is production.', kind: 'fact', subject: 'project.deploy' });
  const forgot = await call('forget', { memory_id: fresh.data.id });
  assert.deepEqual(forgot.data.deleted_ids, [old.data.id, fresh.data.id]);
  const after = await call('list', { include_superseded: true });
  assert.deepEqual(after.data.memories.map(m => m.id).sort(), [concise.data.id, ttl.data.id].sort());
});

test('memory tools follow read and write profiles', { skip }, async t => {
  const server = await startServer(t);
  const readEnv = { MAXQ_URL: server.url, MAXQ_API_KEY: server.key, MAXQ_NAMESPACE: 'memory/read', MAXQ_MODE: 'read' };
  const read = await mcp(readEnv);
  t.after(() => read.client.close());
  const readNames = (await read.client.listTools()).tools.map(tool => tool.name);
  assert.deepEqual(readNames, ['stats', 'search', 'query', 'replay', 'model_input', 'prompt_before', 'recall', 'list']);
  assert.equal((await read.call('recall', { query: 'anything' })).error, false);
  const writeEnv = { ...readEnv, MAXQ_MODE: 'write' };
  const write = await mcp(writeEnv);
  t.after(() => write.client.close());
  const writeNames = (await write.client.listTools()).tools.map(tool => tool.name);
  assert.deepEqual(writeNames,
    ['stats', 'search', 'query', 'replay', 'model_input', 'prompt_before', 'fork', 'append', 'finish', 'remember', 'recall', 'forget', 'list']);
  const remembered = await write.call('remember', { content: 'Temporary note.', kind: 'observation', ttl_s: 0.05 });
  assert.equal(remembered.error, false, JSON.stringify(remembered.data));
  const huge = await write.call('remember', { content: 'Never expired by accident.', kind: 'observation', ttl_s: 1e308 });
  assert.equal(huge.error, true);
  assert.match(JSON.stringify(huge.data), /ttl_s is too large/);
  assert.ok(remembered.data.expires_at_ms > Date.now() - 1000);
  await new Promise(done => setTimeout(done, 120));
  assert.equal((await read.call('recall', { query: 'temporary' })).data.count, 0);
  assert.equal((await write.call('list', { include_expired: true })).data.count, 1);
});
