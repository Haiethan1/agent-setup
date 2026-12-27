require('./test-home');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), http = require('node:http'), os = require('node:os'), path = require('node:path'), vm = require('node:vm');
const { Readable } = require('node:stream');
const ui = require('./ui'), w = require('./workers');

// Exercise the HTTP handler without binding a socket.
function handler(options) {
  const create = http.createServer;
  try { http.createServer = fn => fn; return ui.server({ secret: 'test', dir: path.join(os.homedir(), 'empty'), run: async () => ({ text: '' }), rows: () => [], board: () => [], liveCount: () => 0, ...options }); }
  finally { http.createServer = create; }
}
async function call(handle, method = 'GET', body) {
  const req = Readable.from(body ? [JSON.stringify({ args: body })] : []);
  Object.assign(req, { method, url: method === 'GET' ? '/api/state' : '/api/command', headers: { authorization: 'Bearer test' }, socket: {} });
  let result;
  await handle(req, { writeHead() {}, end(data) { result = JSON.parse(data); } });
  return result;
}

test('commands invalidate the cached worker count', async () => {
  let count = 2;
  const handle = handler({ liveCount: () => count, limits: () => [{ name: 'Claude', window: '5-hour', used: 73, resetsAt: 2000000000000 }] });
  assert.match((await call(handle)).limitGate, /2 worker/);
  count = 0;
  await call(handle, 'POST', ['stop']);
  assert.equal((await call(handle)).limitGate, null);
});

test('a missing Claude reading explains why issues wait', async () => {
  const handle = handler({ limits: () => [{ name: 'Claude', error: 'no saved reading' }] });
  assert.equal((await call(handle)).limitGate, `New issues wait: ${w.UNKNOWN_USAGE}`);
});

test('a failed limits poll schedules another poll', async () => {
  const html = fs.readFileSync(path.join(__dirname, 'ui.html'), 'utf8');
  const script = html.match(/<script nonce="NONCE">([\s\S]*?)<\/script>/)[1];
  const elements = new Map();
  const element = id => { if (!elements.has(id)) elements.set(id, { hidden: false, options: [], replaceChildren() {}, append() {} }); return elements.get(id); };
  const timers = [];
  let calls = 0;
  const state = { local: true, settings: {}, status: { text: '' }, limits: null, board: null, reading: true, repos: [], workers: [] };
  const context = { document: { getElementById: element, createElement: () => ({}), querySelectorAll: () => [] },
    localStorage: { getItem: () => 'test', removeItem() {}, setItem() {} },
    fetch: async () => { if (++calls === 2) throw new Error('offline'); return { ok: true, json: async () => state }; },
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimeout() {}, setInterval() {}, console };
  vm.runInNewContext(script, context);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(timers.length, 1);
  await timers[0].fn();
  assert.equal(element('message').textContent, 'offline');
  assert.equal(timers.length, 2);
  assert.equal(timers[1].ms, 2000);
  await timers[1].fn();
  assert.equal(calls, 3);
});

test('the real limits subprocess returns JSON readings through the page', async () => {
  const home = os.homedir(), base = path.join(home, 'dashboard'), bin = path.join(home, 'bin');
  fs.mkdirSync(path.join(base, 'claude-limits'), { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  const reset = Math.floor(Date.now() / 1000) + 3600;
  fs.writeFileSync(path.join(base, 'claude-limits', 'sample.json'), JSON.stringify({ written_at: Date.now(), rate_limits: {
    five_hour: { used_percentage: 73, resets_at: reset }, seven_day: { used_percentage: 20, resets_at: reset + 86400 } } }));
  fs.writeFileSync(path.join(bin, 'agy'), '#!/bin/sh\nprintf "Gemini Models\\tWeekly Limit Remaining\\t10%%\\t2030-01-01T00:00:00Z\\n"\n', { mode: 0o755 });
  const previous = { PATH: process.env.PATH, AI_DASH_DATA: process.env.AI_DASH_DATA, QUEUE_WORKER: process.env.QUEUE_WORKER };
  process.env.PATH = `${bin}:${previous.PATH}`;
  process.env.AI_DASH_DATA = base;
  delete process.env.QUEUE_WORKER;
  try {
    const handle = handler({ liveCount: () => 2 });
    let state = await call(handle);
    for (let n = 0; n < 100 && state.reading; n++) {
      await new Promise(resolve => setTimeout(resolve, 50));
      state = await call(handle);
    }
    assert.equal(state.reading, false);
    assert.match(state.limitGate, /73% and 2 worker/);
    assert.equal(state.limits.find(r => r.name === 'Gemini').used, 90);
    assert.ok(state.limits.find(r => r.name === 'Codex').error);
  } finally {
    for (const [key, value] of Object.entries(previous)) value === undefined ? delete process.env[key] : process.env[key] = value;
  }
});
