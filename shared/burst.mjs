// An agent may send more calls at once than MaxQ takes. They wait here for their turn, in the order they came.
import { AsyncLocalStorage } from 'node:async_hooks';

const calls = new AsyncLocalStorage();
let tickets = 0;
const zlib = process.getBuiltinModule('node:zlib');

function probeZstd() {
  if (typeof zlib.zstdCompressSync !== 'function' || typeof zlib.zstdDecompressSync !== 'function' ||
      typeof zlib.createZstdDecompress !== 'function') return false;
  try {
    const payload = Buffer.from('maxq zstd capability check '.repeat(4));
    const frame = zlib.zstdCompressSync(payload);
    const both = Buffer.concat([payload, payload]);
    if (!zlib.zstdDecompressSync(Buffer.concat([frame, frame])).equals(both)) return false;
    let rejectsTruncated = false;
    try {
      zlib.zstdDecompressSync(frame.subarray(0, Math.max(1, frame.length >> 1)));
    } catch {
      rejectsTruncated = true;
    }
    return rejectsTruncated;
  } catch {
    return false;
  }
}

let zstdOk;
export function zstdUsable() {
  if (zstdOk === undefined) zstdOk = probeZstd();
  return zstdOk;
}

let acceptEncoding;
function wantedEncoding() {
  if (acceptEncoding === undefined) acceptEncoding = zstdUsable() ? 'zstd, gzip' : 'gzip';
  return acceptEncoding;
}

// The official TypeScript SDK gives up on a call after 60 s, so a call waits at most 45 s in all.
const thisCall = (signal, seconds = 45) => calls.getStore() ?? { ticket: tickets++, signal, waited: 0, patience: seconds * 1000 };

// All requests of `work` share one place in the order and one waiting time.
export const oneCall = (work, signal, seconds) => calls.run(thisCall(signal, seconds), work);

// For work that other calls wait for too: it keeps the place of this call, but does not end with it.
export const forOthers = (work, seconds = 45) =>
  calls.run({ ...thisCall(), signal: undefined, waited: 0, patience: seconds * 1000 }, work);

// A write is sent again only after a 429, which promises that nothing was done.
export const asWrite = work => calls.run({ ...thisCall(), write: true }, work);

export function tooBusy(others, wait = 5000) {
  const { waited, write, refusal } = thisCall();
  return Object.assign(new Error(`MaxQ takes no more calls right now. This one waited ${Math.round(waited / 1000)} s, with ${others} others in line` +
    (write ? ', and changed nothing.' : '.')), {
    ...refusal, code: 'busy', retryable: !write,
    next: `Call again in ${Math.ceil(wait / 1000)} s${refusal?.status === 503 ? '' : ', with fewer calls at once or a narrower question'}.`,
  });
}

// Resolves on go(). Leaves the line when the time is up or the client cancels.
export function standIn(line, more) {
  const call = thisCall(), { ticket, signal } = call, began = Date.now();
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const leave = settle => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      line.splice(line.indexOf(entry), 1);
      call.waited += Date.now() - began;
      settle();
    };
    const entry = { ...more, ticket, go: value => leave(() => resolve(value)) };
    const cancel = () => leave(() => reject(signal.reason));
    const timer = setTimeout(() => leave(() => reject(tooBusy(line.filter(({ grant }) => grant === entry.grant).length))), call.patience - call.waited);
    signal?.addEventListener('abort', cancel);
    line.push(entry);
    line.sort((a, b) => a.ticket - b.ticket);
  });
}

// By API key. There is no limit until MaxQ refuses a call. Then it is the number of calls that MaxQ had accepted.
const lines = new Map();

// Lets waiting calls go while there is room. When no answer came for a moment, one more goes than the limit allows,
// because the limit may be out of date while only slow calls are under way.
function move(line) {
  const now = Date.now();
  let room;
  for (;;) {
    room = line.active + 1 <= line.limit;
    const first = line.waiting.find(({ from }) => from <= now);
    if (!first || !room && now < line.probe) break;
    line.active++;
    if (!room) {
      line.limit = line.active;
      line.probe = now + line.pause;
    }
    first.go(!room);
  }
  clearTimeout(line.timer);
  const next = Math.min(...line.waiting.map(({ from }) => from));
  if (line.waiting.length) line.timer = setTimeout(move, Math.max(next, room ? 0 : line.probe) - now, line).unref();
}

// The part of fetch's Response that callers here use, over one keep-alive HTTP/1.1 socket.
function readResponse(res) {
  let error, data, rawEnded = false, stream = null, decoder = null, collecting = false;
  const encoding = String(res.headers['content-encoding'] ?? '').toLowerCase().trim();
  const decoderOf = sync => encoding === 'gzip' || encoding === 'x-gzip'
    ? (sync ? zlib.gunzipSync : zlib.createGunzip)
    : encoding === 'deflate' ? (sync ? zlib.unzipSync : zlib.createUnzip)
      : encoding === 'br' ? (sync ? zlib.brotliDecompressSync : zlib.createBrotliDecompress)
        : encoding === 'zstd' && zstdUsable()
          ? (sync ? zlib.zstdDecompressSync : zlib.createZstdDecompress) : null;
  const sync = encoding && encoding !== 'identity' ? decoderOf(true) : null;
  const create = encoding && encoding !== 'identity' ? decoderOf(false) : null;
  res.on('error', e => { error ??= e; });
  res.on('aborted', () => { error ??= new Error('aborted'); });
  res.once('end', () => { rawEnded = true; });
  if (encoding && encoding !== 'identity' && !sync && !create) {
    res.resume();
    error = new Error('unsupported content encoding ' + encoding);
  }
  const failed = () => res.abortReason ?? error ?? ((res.destroyed && !res.complete && !rawEnded) || (stream?.destroyed && !rawEnded) ? new Error('aborted') : null);
  const decode = raw => {
    if (!encoding || encoding === 'identity') return raw;
    if (!sync) throw new Error('unsupported content encoding ' + encoding);
    return sync(raw);
  };
  const onDone = fn => {
    res.once('end', fn);
    res.once('close', fn);
    res.once('error', fn);
  };
  const cancel = () => { res.destroy(); decoder?.destroy(); if (stream && stream !== res) stream.destroy(); return Promise.resolve(); };
  const collectStream = () => new Promise((resolve, reject) => {
    const startFailed = failed();
    if (startFailed) return reject(startFailed);
    const chunks = [];
    const cleanup = () => { stream.off('data', onData); stream.off('end', onEnd); stream.off('error', onErr); stream.off('close', onClose); };
    const onData = chunk => chunks.push(chunk);
    const onEnd = () => { cleanup(); resolve(chunks.length === 1 ? chunks[0] : Buffer.concat(chunks)); };
    const onErr = e => { error ??= e; cleanup(); reject(res.abortReason ?? error); };
    const onClose = () => { if (rawEnded) return; cleanup(); reject(failed() ?? new Error('aborted')); };
    stream.on('data', onData);
    stream.once('end', onEnd);
    stream.once('error', onErr);
    stream.once('close', onClose);
  });
  const startStream = () => {
    if (stream) return stream;
    if (collecting) {
      const { Readable } = process.getBuiltinModule('node:stream');
      const source = data;
      stream = Readable.from((async function* () { yield await source; })());
      stream.cancel = cancel;
      return stream;
    }
    if (create) {
      decoder = create();
      decoder.on('error', e => { error ??= e; });
      res.on('error', e => decoder.destroy(e));
      res.pipe(decoder);
      stream = decoder;
    } else if (error) {
      const { Readable } = process.getBuiltinModule('node:stream');
      stream = new Readable({ read() { this.destroy(error); } });
      stream.cancel = cancel;
      return stream;
    } else stream = res;
    stream.cancel = cancel;
    return stream;
  };
  const collect = () => {
    if (data) return data;
    if (collecting) return data;
    collecting = true;
    if (stream || (!sync && create)) {
      const body = startStream();
      if (body === res && error) { data = Promise.reject(error); return data; }
      data = collectStream();
      return data;
    }
    data = new Promise((resolve, reject) => {
      const startFailed = failed();
      if (startFailed) return reject(startFailed);
      const chunks = [];
      const cleanup = () => { res.off('data', onData); res.off('end', onEnd); res.off('error', onErr); res.off('close', onClose); };
      const onData = chunk => chunks.push(chunk);
      const onEnd = () => {
        rawEnded = true;
        cleanup();
        try { resolve(decode(chunks.length === 1 ? chunks[0] : Buffer.concat(chunks))); } catch (e) { reject(e); }
      };
      const onErr = e => { error ??= e; cleanup(); reject(res.abortReason ?? error); };
      const onClose = () => { if (rawEnded) return; cleanup(); reject(failed() ?? new Error('aborted')); };
      res.on('data', onData);
      res.once('end', onEnd);
      res.once('error', onErr);
      res.once('close', onClose);
    });
    return data;
  };
  res.cancel = cancel;
  return {
    status: res.statusCode,
    ok: res.statusCode >= 200 && res.statusCode < 300,
    headers: { get: name => res.headers[name.toLowerCase()] ?? null },
    get body() { return startStream(); },
    onDone,
    text: () => collect().then(buf => buf.toString('utf8')),
    arrayBuffer: () => collect().then(buf => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)),
  };
}

let httpModule, httpsModule;

function open(url, { method = 'GET', headers = {}, body, signal, redirect } = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const payload = body == null ? null : Buffer.isBuffer(body) || body instanceof Uint8Array ? body : String(body);
    const head = {};
    for (const [name, value] of Object.entries({ 'accept-encoding': wantedEncoding(), 'user-agent': 'maxq-agent', ...headers }))
      head[name.toLowerCase()] = value;
    if (payload !== null && head['content-length'] === undefined) head['content-length'] = Buffer.byteLength(payload);
    const transport = target.protocol === 'https:'
      ? httpsModule ??= process.getBuiltinModule('node:https')
      : httpModule ??= process.getBuiltinModule('node:http');
    const req = transport.request(target, { method, headers: head });
    let res;
    const done = () => signal?.removeEventListener('abort', abort);
    const abort = () => {
      const error = signal.reason ?? new Error('This operation was aborted');
      if (res) res.abortReason = error;
      req.destroy(error);
      res?.destroy(error);
      reject(error);
    };
    if (signal) {
      if (signal.aborted) { reject(signal.reason ?? new Error('This operation was aborted')); return; }
      signal.addEventListener('abort', abort, { once: true });
    }
    req.on('error', error => { done(); reject(signal?.aborted ? signal.reason ?? error : error); });
    req.on('response', response => {
      res = response;
      response.once('close', done);
      if (response.statusCode > 299 && response.statusCode < 400) {
        response.resume();
        done();
        reject(new TypeError('unexpected redirect'));
        return;
      }
      resolve(readResponse(response));
    });
    req.end(payload ?? undefined);
  });
}

// fetch in turn. A call keeps its place until its answer is read, because the server counts it until then.
// `park` runs a wait, during which the call gives up what others may need.
export async function fetchInTurn(url, { park = wait => wait(), seconds = 90, ...init }) {
  if (!calls.getStore()) return oneCall(() => fetchInTurn(url, { park, seconds, ...init }));
  const call = thisCall(), { signal, write } = call;
  const key = init.headers.authorization;
  const line = lines.get(key) ?? { limit: Infinity, active: 0, waiting: [], probe: 0, pause: 100, down: 0 };
  let placed, probing, from = 0, down = 0;
  const leave = () => {
    if (placed) {
      placed = false;
      line.active--;
      move(line);
    }
    if (!line.active && !line.waiting.length && lines.size > 1) lines.delete(key);
  };
  const enter = async () => {
    lines.set(key, line);
    call.refusal = line.refusal;
    const turn = standIn(line.waiting, { from });
    move(line);
    probing = await turn;
    placed = true;
  };
  try {
    for (;;) {
      await (from || line.active + 1 > line.limit ? park(enter) : enter());
      // The time for the answer starts here, after the wait.
      const signals = [seconds && AbortSignal.timeout(seconds * 1000), !write && signal].filter(Boolean);
      const response = await open(url, { ...init, signal: signals.length > 1 ? AbortSignal.any(signals) : signals[0] });
      const { status } = response, now = Date.now();
      if (response.ok) {
        line.limit += 1 / line.limit;
        line.pause = 100;
        line.probe = now + 100;
        line.down = 0;
        call.refusal = null;
        let released = false;
        const settle = () => { if (!released) { released = true; leave(); } };
        response.onDone(settle);
        return response;
      }
      if (status !== 429 && status !== 503) {
        leave();
        return response;
      }
      const text = await response.text();
      let body;
      try { body = JSON.parse(text); } catch {}
      // INDEXING is an answer that tells how far the server is.
      if (status === 503 && (write || body?.code === 'INDEXING')) {
        leave();
        return response;
      }
      line.limit = line.active - 1;
      if (probing) line.pause = Math.min(1000, line.pause * 2);
      line.probe = now + line.pause;
      if (status === 503) {
        down++;
        if (probing || !line.down) line.down++;
        // A server that is down says so itself to all who wait.
        if (line.down > 3) line.limit = Infinity;
        if (down > 3 || line.down > 3) {
          leave();
          return response;
        }
      }
      call.refusal = line.refusal = { status, text };
      const wait = (Number(body?.retry_after_ms ?? response.headers.get('retry-after') * 1000) || 0) * (1 + Math.random() / 4);
      if (wait > call.patience - call.waited) throw tooBusy(line.waiting.length, wait);
      // After a 429 others may still have room. After a 503 nobody has.
      if (status === 503) line.probe = now + Math.max(line.pause, wait);
      from = now + wait;
      leave();
    }
  } catch (error) {
    leave();
    throw error;
  }
}
