#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { run } from '../shared/profile.mjs';
import { serve } from './server.mjs';

const args = process.argv.slice(2);
const memory = args.includes('--memory') || /^(1|true|yes|on)$/i.test((process.env.MAXQ_MEMORY || '').trim());
process.argv = [...process.argv.slice(0, 2), ...args.filter(arg => arg !== '--memory')];

await run('maxq-mcp', '<profile> [--memory]', (config, command, args, help, reload) => {
  if (command !== undefined) throw new Error(help.invoke);
  return serve(config, reload, { memory });
}, fileURLToPath(import.meta.url), {}, undefined, { memory });
