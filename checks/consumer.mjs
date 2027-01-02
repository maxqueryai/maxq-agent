// Exercise the documented CLI commands and stdio configuration from installed archives.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const home = resolve(process.argv[2]);
const modules = join(home, 'node_modules');
const load = name => readFileSync(join(modules, '@maxqdb', name, 'README.md'), 'utf8');
const bin = name => join(modules, '.bin', name);
const run = { run_id: '42', status: 'Failed' };
const BULK = '01950000-0000-7000-8000-000000000011';
const mqtv = steps => {
  const codes = { System: 0, Developer: 1, User: 2, Assistant: 3, Thinking: 4, ToolCall: 5, ToolResult: 6, Environment: 7 };
  const tokenCount = steps.reduce((n, step) => n + step.tokens.length, 0);
  const size = 16 + 96 + steps.length * 8;
  const out = Buffer.alloc(size + 32 + tokenCount * 4);
  out.write('MQTV', 0, 'ascii');
  out.writeUInt16LE(1, 4);
  out.writeUInt16LE(1, 6);
  out.writeBigUInt64LE(BigInt(size), 8);
  Buffer.from(BULK.replace(/-/g, ''), 'hex').reverse().copy(out, 16);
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
};
const bulk = mqtv([
  { role: 'System', tokens: [...Buffer.from('be brief', 'utf8')] },
  { role: 'User', tokens: [...Buffer.from('fix the build', 'utf8')] },
  { role: 'Assistant', tokens: [...Buffer.from('Error: disk is full', 'utf8')] },
]);
const server = createServer((req, res) => {
  assert.equal(req.headers.authorization, 'Bearer example');
  req.resume();
  const url = new URL(req.url, 'http://api');
  const route = url.pathname.split('/').pop();
  if (route === 'trajectories') {
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    return res.end(bulk);
  }
  if (route === 'record' && url.searchParams.get('run_id') === BULK) {
    res.writeHead(404, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ code: 'NOT_FOUND', message: 'no such run' }));
  }
  if (route === 'ask') return res.writeHead(404).end();
  const data = {
    stats: { namespace: 'training', run_count: 1 },
    search: { hits: [run] },
    query: { run_ids: [], count: 1 },
    record: { run, steps: [{ role: 'Assistant', tokens: [65], tool_calls: [] }] },
    history: { part: 0 }, // No imported runs.
  };
  assert.ok(Object.hasOwn(data, route));
  res.end(JSON.stringify(data[route]));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const env = { HOME: home, PATH: process.env.PATH };
const client = new Client({ name: 'readme', version: '1' });
try {
  const dir = join(home, '.config', 'maxq');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'lab.json'), JSON.stringify({
    mode: 'read', key: 'example', namespace: 'training', url: 'http://127.0.0.1:' + server.address().port,
  }), { mode: 0o600 });
  const docs = readFileSync(new URL('../README.md', import.meta.url), 'utf8') + '\n' + load('cli');
  const commands = docs.match(/^maxq-agent lab .*$/gm);
  assert.ok(commands.length >= 12);
  for (const line of commands) {
    const [, args, json] = /^maxq-agent ([a-z_ ]+?)(?: '([^']+)')?$/.exec(line);
    const argv = args.split(' ');
    if (json) argv.push(json.replaceAll('RUN_ID', run.run_id));
    const { stdout } = await promisify(execFile)(bin('maxq-agent'), argv, { env, timeout: 10000 });
    if (argv[1] === 'skill') assert.match(stdout, /## search/);
    else assert.ok(JSON.parse(stdout));
  }
  const url = 'http://127.0.0.1:' + server.address().port;
  const readEnv = { ...env, MAXQ_URL: url, MAXQ_API_KEY: 'example', MAXQ_NAMESPACE: 'training', MAXQ_MODE: 'read' };
  const writeEnv = { ...readEnv, MAXQ_MODE: 'write' };
  const schemaFor = async profileEnv => Object.keys(JSON.parse((await promisify(execFile)(
    bin('maxq-agent'), ['env', 'schema'], { env: profileEnv, timeout: 10000 })).stdout));
  const readOperations = await schemaFor(readEnv);
  for (const name of ['stats', 'search', 'query', 'replay', 'model_input', 'prompt_before', 'recall', 'list'])
    assert.ok(readOperations.includes(name), `built CLI package is missing read tool ${name}`);
  for (const name of ['fork', 'append', 'finish', 'remember', 'forget'])
    assert.ok(!readOperations.includes(name), `built CLI package exposed write tool ${name} to a read profile`);
  const builtOperations = await schemaFor(writeEnv);
  for (const name of ['prompt_before', 'fork', 'append', 'finish', 'remember', 'recall', 'forget', 'list'])
    assert.ok(builtOperations.includes(name), `built CLI package is missing memory or branch tool ${name}`);
  const { stdout: beforeOut } = await promisify(execFile)(bin('maxq-agent'),
    ['env', 'prompt_before', JSON.stringify({ run: run.run_id, step: 0 })], { env: readEnv, timeout: 10000 });
  const before = JSON.parse(beforeOut);
  assert.equal(before.run_id, run.run_id);
  assert.equal(before.engine_step, 0);
  const { stdout: bulkOut } = await promisify(execFile)(bin('maxq-agent'),
    ['env', 'replay', JSON.stringify({ run: BULK, decode: 'utf8-bytes' })], { env: readEnv, timeout: 10000 });
  const bulkReplay = JSON.parse(bulkOut);
  assert.equal(bulkReplay.token_batch, true);
  assert.equal(bulkReplay.atif, false);
  assert.equal(bulkReplay.run.status, 'Unknown');
  assert.deepEqual(bulkReplay.steps.map(step => step.preview), ['be brief', 'fix the build', 'Error: disk is full']);
  const config = JSON.parse(load('mcp').split('```json\n')[1].split('```')[0]).mcpServers.maxq;
  await client.connect(new StdioClientTransport({
    command: bin(config.command.split('/').pop()), args: config.args, env,
  }));
  assert.match((await client.readResource({ uri: 'maxq://operations' })).contents[0].text, /## search/);
  const readTools = (await client.listTools()).tools.map(({ name }) => name);
  for (const name of ['prompt_before', 'recall', 'list'])
    assert.ok(readTools.includes(name), `built MCP package is missing read tool ${name}`);
  for (const name of ['remember', 'forget', 'fork', 'append', 'finish'])
    assert.ok(!readTools.includes(name), `built MCP package exposed write tool ${name} to a read profile`);
  const beforeReply = await client.callTool({ name: 'prompt_before', arguments: { run: run.run_id, step: 0 } });
  const beforeData = JSON.parse(beforeReply.content[0].text.replace(/\n\ntokens remaining: .*$/s, ''));
  assert.equal(beforeData.run_id, run.run_id);
  assert.equal(beforeData.engine_step, 0);
  const writeClient = new Client({ name: 'writecheck', version: '1' });
  try {
    await writeClient.connect(new StdioClientTransport({
      command: bin(config.command.split('/').pop()), args: ['env'], env: writeEnv,
    }));
    const writeTools = (await writeClient.listTools()).tools.map(({ name }) => name);
    for (const name of ['prompt_before', 'fork', 'append', 'finish', 'recall', 'list'])
      assert.ok(writeTools.includes(name), `built MCP package is missing branch or memory read tool ${name}`);
    for (const name of ['remember', 'forget'])
      assert.ok(!writeTools.includes(name), `built MCP package exposed memory write tool ${name} without --memory`);
  } finally {
    await writeClient.close();
  }
  const memoryClient = new Client({ name: 'memorycheck', version: '1' });
  try {
    await memoryClient.connect(new StdioClientTransport({
      command: bin(config.command.split('/').pop()), args: ['env', '--memory'], env: writeEnv,
    }));
    const memoryTools = (await memoryClient.listTools()).tools.map(({ name }) => name);
    for (const name of ['prompt_before', 'fork', 'append', 'finish', 'remember', 'recall', 'forget', 'list'])
      assert.ok(memoryTools.includes(name), `built MCP package is missing memory write tool ${name} with --memory`);
  } finally {
    await memoryClient.close();
  }
  const stats = await client.callTool({ name: 'stats', arguments: {} });
  assert.equal(JSON.parse(stats.content[0].text).run_count, 1);
} finally {
  await client.close();
  server.close();
}
