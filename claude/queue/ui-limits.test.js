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
  const element = id => { if (!elements.has(id)) elements.set(id, { hidden: false, options: [], dataset: {}, classList: { toggle() {}, add() {}, remove() {}, contains() { return false; } }, setAttribute() {}, removeAttribute() {}, replaceChildren() {}, append() {} }); return elements.get(id); };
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
  assert.equal(element('message').textContent, "The queue page's server can't be reached. Showing the last reading. Retrying. offline");
  assert.equal(timers.length, 2);
  assert.equal(timers[1].ms, 2000);
  await timers[1].fn();
  assert.equal(calls, 3);
});

test('board rendering shows unreadable repos and blocked worker actions safely', () => {
  const html = fs.readFileSync(path.join(__dirname, 'ui.html'), 'utf8');
  const script = html.match(/<script nonce="NONCE">([\s\S]*?)<\/script>/)[1];
  class Element {
    constructor(tag = 'div') { this.tagName = tag.toUpperCase(); this.children = []; this.options = []; this.dataset = {}; this.classList = { add() {}, remove() {}, toggle() {}, contains() { return false; } }; }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; if (this.tagName === 'SELECT') this.options = children; }
    setAttribute() {}
    removeAttribute() {}
  }
  const nodes = new Map();
  const element = id => { if (!nodes.has(id)) nodes.set(id, new Element(id === 'repo' ? 'select' : 'div')); return nodes.get(id); };
  const context = { document: { getElementById: element, createElement: tag => new Element(tag), querySelectorAll: () => [] },
    localStorage: { getItem: () => null }, setTimeout() {}, clearTimeout() {}, setInterval() {}, console };
  vm.runInNewContext(script, context);
  context.render({ on: true, paused: false, repos: ['bad', 'good'], workers: [], settings: {}, status: { text: '' }, limits: [],
    board: [{ name: 'bad', error: 'offline' }, { name: 'good', items: [{ key: 'good#1', title: '<script>unsafe</script>', column: 'waiting on the owner', reason: 'Waiting at its terminal on the Mac', action: 'start' }] }] });
  assert.equal(element('headline').textContent, '1 thing needs you');
  assert.equal(element('running').textContent, 'Queue is on. 0 workers running.');
  assert.match(element('errors').children[0].children[0].textContent, /Couldn't read bad/);
  const needs = element('board').children[1];
  assert.equal(needs.children[1].children[1].textContent, '<script>unsafe</script>');
  assert.equal(needs.children[1].children.at(-1).textContent, 'Start again');
  context.render({ on: true, paused: false, repos: ['good'], workers: [], settings: {}, status: { text: '' }, limits: [],
    board: [{ name: 'good', items: [{ key: 'good#2', title: 'Pending', column: 'waiting on the owner', notStarted: true, pr: { url: 'https://github.com/a/b/pull/1', number: 1 } }] }] });
  const pendingLane = element('board').children[1];
  assert.equal(pendingLane.children.some(child => child.textContent === 'Nothing here'), false);
  const pendingCard = pendingLane.children[1].children[2];
  assert.equal(pendingCard.children.at(-1).children[0].textContent, 'PR #1');
  const agedCard = context.card({ key: 'good#3', title: 'Aged', column: 'working', since: Date.now() - 3600000 });
  assert.equal(agedCard.children.at(-1).children[0].className, 'card-age');
  assert.match(html, /\.card-bottom\s+\.card-age\s*\{\s*margin-left:auto/);
  assert.match(html, /\.filters button,\.mobile-filters button,\.card-top a,\.panel \.nowrap\s*\{[^}]*max-width:100%[^}]*overflow:hidden[^}]*text-overflow:ellipsis/);
  assert.doesNotMatch(html, /\binnerHTML\b|\sstyle=/);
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

test('usage reset controls survive refresh and support click and Escape', () => {
  const html = fs.readFileSync(path.join(__dirname, 'ui.html'), 'utf8');
  const script = html.match(/<script nonce="NONCE">([\s\S]*?)<\/script>/)[1];
  const document = { activeElement: null, querySelectorAll: () => [] };
  class Element {
    constructor(tag = 'div') { this.tagName = tag.toUpperCase(); this.children = []; this.dataset = {}; this.attributes = {}; this.options = []; }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { if (this.children.some(row => row.children[0] === document.activeElement)) { const active = document.activeElement; document.activeElement = null; active.onblur?.(); } this.children = children; }
    setAttribute(name, value) { this.attributes[name] = value; }
    focus(options) { this.focusOptions = options; document.activeElement = this; }
    get classList() {
      const classes = () => new Set((this.className || '').split(' ').filter(Boolean));
      return {
        add: name => { const c = classes(); c.add(name); this.className = [...c].join(' '); },
        remove: (...names) => { const c = classes(); names.forEach(name => c.delete(name)); this.className = [...c].join(' '); },
        toggle: (name, force) => { const c = classes(), on = force === undefined ? !c.has(name) : force; on ? c.add(name) : c.delete(name); this.className = [...c].join(' '); return on; }
      };
    }
  }
  const nodes = new Map();
  document.createElement = tag => new Element(tag);
  document.getElementById = id => { if (!nodes.has(id)) nodes.set(id, new Element()); return nodes.get(id); };
  const context = { document, localStorage: { getItem: () => null }, setTimeout() {}, clearTimeout() {}, setInterval() {}, console };
  vm.runInNewContext(script, context);
  const target = new Element();
  const limits = [{ name: 'Claude', window: '5 hours', used: 5, resetsAt: 1798477200000, old: true }];
  context.usage(target, limits);
  let row = target.children[0], button = row.children[0];
  assert.equal(button.tagName, 'BUTTON');
  assert.equal(button.children[0].textContent, 'Claude, 5 hours');
  assert.equal(button.children[1].textContent, '5%');
  assert.match(row.children[2].textContent, /may be old/);
  assert.match(row.children[3].textContent, /^Resets \w{3}, \w{3} \d{1,2}, /);
  button.focus();
  button.onclick();
  assert.equal(button.attributes['aria-expanded'], 'true');
  context.usage(target, limits);
  assert.equal(target.children[0].children[0], button);
  context.usage(target, [{ ...limits[0], used: 6 }]);
  row = target.children[0]; button = row.children[0];
  assert.equal(document.activeElement, button);
  assert.equal(button.focusOptions.preventScroll, true);
  assert.equal(button.attributes['aria-expanded'], 'true');
  assert.match(row.className, /\bopen\b/);
  button.onblur();
  assert.doesNotMatch(row.className, /\b(?:open|dismissed)\b/);
  assert.equal(button.attributes['aria-expanded'], 'false');
  button.onclick();
  button.onkeydown({ key: 'Escape' });
  assert.equal(button.attributes['aria-expanded'], 'false');
  assert.match(row.className, /dismissed/);
  button.onblur();
  assert.doesNotMatch(row.className, /\b(?:open|dismissed)\b/);
  button.onclick();
  assert.equal(button.attributes['aria-expanded'], 'true');
  context.usage(target, [{ name: 'Codex', error: 'no reading since the last reset' }, { name: 'Gemini' }]);
  assert.match(target.children[0].children[1].textContent, /no reading since the last reset/);
  assert.equal(target.children[1].children[0].children[1].textContent, 'unknown');
});

test('refresh, filters, sign-out, command concurrency and error announcements', async () => {
  const html = fs.readFileSync(path.join(__dirname, 'ui.html'), 'utf8');
  const script = html.match(/<script nonce="NONCE">([\s\S]*?)<\/script>/)[1];
  const document = { activeElement: null, querySelectorAll: () => [] };
  class Element {
    constructor(tag = 'div') { this.tagName = tag.toUpperCase(); this.children = []; this.dataset = {}; this.attributes = {}; this.options = []; this.hidden = false; this.className = ''; this.isConnected = true; }
    append(...children) { for (const child of children) { child.parent = this; this.children.push(child); } }
    replaceChildren(...children) { this.children = []; this.append(...children); if (this.tagName === 'SELECT') this.options = children; }
    setAttribute(k, v) { this.attributes[k] = v; }
    removeAttribute(k) { delete this.attributes[k]; }
    focus(options) { document.activeElement = this; this.focusOptions = options; }
    contains(node) { for (let n = node; n; n = n.parent) if (n === this) return true; return false; }
    closest(selector) { const key = selector.includes('scope') ? 'focusScope' : 'focusKey'; for (let n = this; n; n = n.parent) if (n.dataset[key] !== undefined) return n; return null; }
    querySelectorAll(selector) { const key = selector.includes('focus-key') ? 'focusKey' : 'focusControl'; return this.children.flatMap(c => [...(c.dataset[key] !== undefined ? [c] : []), ...c.querySelectorAll(selector)]); }
    get classList() { return { add: n => { this.className += ' ' + n; }, remove: n => { this.className = this.className.split(' ').filter(c => c !== n).join(' '); }, toggle: () => {}, contains: n => this.className.split(' ').includes(n) }; }
  }
  const nodes = new Map();
  document.getElementById = id => { if (!nodes.has(id)) nodes.set(id, new Element(id === 'repo' ? 'select' : 'div')); return nodes.get(id); };
  document.createElement = tag => new Element(tag);
  document.body = new Element();
  const state = { local: true, settings: {}, status: { text: '' }, limits: [], repos: ['repo'], workers: [], board: [{ name: 'repo', items: [{ key: 'repo#1', title: 'Issue', column: 'working', issueUrl: 'https://github.com/a/b/issues/1' }] }] };
  let fail = false, commandCalls = 0;
  const pending = [];
  const context = { document, localStorage: { getItem: () => 'test', setItem() {}, removeItem() {} }, setTimeout() {}, clearTimeout() {}, setInterval() {}, console,
    fetch: async (url) => { if (url === '/api/command') { commandCalls++; return new Promise(resolve => pending.push(() => resolve({ ok: true, json: async () => ({ text: 'done' }) }))); } if (fail) throw Error('offline'); return { ok: true, json: async () => state }; } };
  vm.runInNewContext(script, context);
  await new Promise(resolve => setImmediate(resolve));
  const filters = document.getElementById('filters');
  assert.equal(filters.children[0].attributes['aria-pressed'], 'true');
  assert.equal(filters.children[1].attributes['aria-pressed'], 'false');
  filters.children[1].focus(); filters.children[1].onclick();
  assert.equal(document.activeElement, filters.children[1]);
  assert.equal(filters.children[1].attributes['aria-pressed'], 'true');
  assert.match(filters.children[1].className, /selected/);
  const board = document.getElementById('board');
  const oldLink = board.children[0].children[1].children[0].children[0];
  oldLink.focus(); state.board[0].items[0].column = 'in review'; context.render(state);
  assert.equal(document.activeElement, board.children[2].children[1].children[0].children[0]);
  assert.equal(document.activeElement.focusOptions.preventScroll, true);
  const result = document.getElementById('result'), dismiss = document.getElementById('dismiss-output');
  result.append(dismiss);
  const origin = document.getElementById('pause'); origin.focus();
  const a = context.run(['start']);
  dismiss.focus(); document.onkeydown({ key: 'Escape' });
  assert.equal(document.activeElement, origin);
  const b = context.run(['start']);
  assert.equal(result.classList.contains('active'), true);
  assert.equal(dismiss.hidden, false);
  assert.equal(document.getElementById('output').textContent, 'This command is already running.');
  const elsewhere = document.getElementById('issue'); elsewhere.focus();
  document.onkeydown({ key: 'Escape' });
  assert.equal(document.activeElement, elsewhere);
  assert.equal(result.classList.contains('active'), false);
  const c = context.run(['stop']);
  assert.equal(commandCalls, 2); assert.match(document.getElementById('output').textContent, /running/);
  pending.forEach(done => done()); await Promise.all([a, b, c]);
  fail = true; await context.load();
  const announcement = document.getElementById('announcement');
  let writes = 0, value = announcement.textContent;
  Object.defineProperty(announcement, 'textContent', { get: () => value, set: v => { writes++; value = v; } });
  await context.load(); assert.equal(writes, 0);
  document.getElementById('forget').onclick();
  assert.equal(document.getElementById('message').textContent, '');
  assert.equal(announcement.textContent, '');
  assert.equal(document.getElementById('sidebar').hidden, true);
  assert.equal(document.getElementById('main').hidden, true);
});

test('issue card routes in the same page and displays hostile issue text as text', async () => {
  const html = fs.readFileSync(path.join(__dirname, 'ui.html'), 'utf8');
  const script = html.match(/<script nonce="NONCE">([\s\S]*?)<\/script>/)[1];
  class Element {
    constructor(tag) { this.tagName = tag.toUpperCase(); this.children = []; this.options = []; this.dataset = {}; const classes = new Set(); this.classList = { add: n => classes.add(n), remove: n => classes.delete(n), toggle: (n, on) => on ? classes.add(n) : classes.delete(n), contains: n => classes.has(n) }; }
    append(...items) { this.children.push(...items); }
    replaceChildren(...items) { this.children = items; }
    setAttribute() {} removeAttribute() {} contains() { return false; }
  }
  const nodes = new Map(), element = id => { if (!nodes.has(id)) nodes.set(id, new Element('div')); return nodes.get(id); };
  const location = { hash: '' }, headers = [], listeners = {};
  const data = { key: 'party-games#1', title: '<img src=x onerror=alert(1)>', state: 'OPEN', url: '', errors: [], events: [], prs: [] };
  const context = { document: { getElementById: element, createElement: tag => new Element(tag), querySelectorAll: () => [], hidden: false },
    location, window: { addEventListener: (event, fn) => { listeners[event] = fn; } },
    localStorage: { getItem: () => 'the-token', setItem() {}, removeItem() {} },
    fetch: async (url, options) => { headers.push(options.headers.authorization); if (url.startsWith('/api/issue?')) return { ok: true, json: async () => data }; if (url.startsWith('/api/log?')) return { ok: true, json: async () => ({ lines: [], cut: false }) }; return { ok: false, status: 500, json: async () => ({ error: 'offline' }) }; },
    setTimeout() {}, clearTimeout() {}, setInterval() {}, console };
  vm.runInNewContext(script, context);
  const card = context.card({ key: 'party-games#1', title: 'title', column: 'working' });
  assert.equal(card.children[0].children[0].href, '#issue/party-games/1');
  card.onclick({ target: { closest: () => null } });
  assert.equal(location.hash, '#issue/party-games/1');
  listeners.hashchange();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(element('issue-title').textContent, data.title);
  assert.equal(element('issue-title').children.length, 0);
  assert.ok(headers.every(h => h === 'Bearer the-token'));
  assert.equal(element('board-view').hidden, true);
  let kept = false, focused = false;
  element('content').focus = () => { focused = true; };
  element('skip').onclick({ preventDefault() { kept = true; } });
  assert.ok(kept && focused, 'the skip link moves focus and leaves the hash, so the issue stays open');
  location.hash = ''; listeners.hashchange();
  assert.equal(element('board-view').hidden, false);
  // From Settings: Back returns to Settings, "← Board" to the board; never a blank page.
  for (const [leave, shown] of [[() => { location.hash = ''; }, 'settings-view'], [() => element('issue-back').onclick(), 'board-view']]) {
    element('nav-settings').onclick();
    location.hash = '#issue/party-games/1'; listeners.hashchange();
    leave(); listeners.hashchange();
    assert.equal(element(shown).hidden, false);
  }
});
