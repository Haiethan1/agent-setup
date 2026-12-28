require('./test-home');
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const { parseStatus } = require('./ui');

// Reuse the status tests' fake GitHub and temporary state, while exercising the real report.
const fixture = fs.readFileSync(path.join(__dirname, 'status.test.js'), 'utf8').split('async function main()')[0];
const helpers = vm.runInNewContext(fixture + '\n({ makeWorld, makeIssue, addIssue, runStatus })', { require, __dirname, console, process, Buffer });
test('parses the real status report and preserves unknown lines', async () => {
  const world = helpers.makeWorld(w => {
    helpers.addIssue(w, 'ValorantApp', helpers.makeIssue(101, { title: 'Title  | detail' }), { listInRelease: 100 });
    helpers.addIssue(w, 'ValorantApp', helpers.makeIssue(102), { listInRelease: 100 });
  });
  const status = await helpers.runStatus(world, { state: { held: { 'ValorantApp#102': 'waiting' } } });
  assert.equal(status.ok, true);
  const p = parseStatus({ ...status, text: status.text + '\nextra warning' });
  assert.equal(p.focus, 'none'); assert.equal(p.fiveHour, '80%'); assert.equal(p.workers, 2);
  assert.equal(p.wouldRun[0].key, 'ValorantApp#101'); assert.equal(p.wouldRun[0].title, 'Title  | detail');
  assert.equal(p.notRunning[0].key, 'ValorantApp#102'); assert.deepEqual(p.messages, ['extra warning']);
  assert.equal(parseStatus({ ok: false, text: status.text }).error, status.text);
  assert.equal(parseStatus({ ok: true, text: 'oops' }).error, 'oops');
});

function page() {
  const html = fs.readFileSync(path.join(__dirname, 'ui.html'), 'utf8');
  class Element {
    constructor(tag = 'div') { this.tagName = tag.toUpperCase(); this.children = []; this.options = []; this.dataset = {}; this.hidden = false; this.value = ''; this.className = ''; const set = new Set(); this.classList = { add: x => set.add(x), remove: x => set.delete(x), toggle: (x,on) => on ? set.add(x) : set.delete(x), contains: x => set.has(x) }; }
    append(...items) { this.children.push(...items); }
    replaceChildren(...items) { this.children = items; if(this.tagName === 'SELECT') { this.options = items; this.value = items[0]?.textContent || ''; } }
    setAttribute() {} removeAttribute() {} contains() { return false; }
  }
  const nodes = new Map(), element = id => { if(!nodes.has(id)) nodes.set(id, new Element(id === 'repo' ? 'select' : 'div')); return nodes.get(id); };
  const listeners = {}, location = { hash: '' };
  const context = { document: { getElementById: element, createElement: tag => new Element(tag), querySelectorAll: () => [] }, location, window: { addEventListener: (e,fn) => listeners[e]=fn }, localStorage: { getItem: () => null }, setTimeout() {}, clearTimeout() {}, setInterval() {}, console };
  vm.runInNewContext(html.match(/<script nonce="NONCE">([\s\S]*?)<\/script>/)[1], context);
  const text = node => [node.textContent || '', ...node.children.map(text)].join(' ');
  return { html, context, element, location, listeners, text };
}
test('usage, settings, edits and navigation', () => {
  const { html, context, element, location, listeners, text } = page();
  const s = { version:'123456789', repos:['repo'], settings:{ max_workers:2, focus:'repo', five_hour_stop:80, weekly_limit:90, weekly_stop:{percent:95,resets_at:1}, permissions:{repo:'skip'}, extra_key:'hello' }, mergeEnabled:{repo:false}, workers:[], board:[], status:{text:'raw report'}, statusReport:{ focus:'repo', pausedRepos:'none', fiveHour:'80%', weekly:'90% (override until reset)', releases:['repo: release fallback'], wouldRun:[{key:'repo#1',reason:'ready',title:'Title'}], notRunning:[], messages:['warning'] }, limits:null };
  context.render(s);
  assert.match(text(element('usage-detail')), /Still loading/);
  assert.match(text(element('settings-rows')), /95%.*expired/); assert.match(text(element('settings-rows')), /cannot merge/); assert.match(text(element('settings-rows')), /extra key: hello/);
  assert.match(text(element('status-plan')), /repo#1/); assert.match(text(element('status-plan')), /warning/);
  assert.match(html, /<ul id="settings-rows"><\/ul>/); assert.match(html, /<h2>What would run<\/h2>/);
  assert.doesNotMatch(html, /id="(?:max|mode|stop)-now"/);
  assert.ok(element('settings-rows').children.every(row => row.tagName === 'LI'));
  assert.match(text(element('status-plan')), /Weekly stop in effect:.*override until reset/);
  assert.doesNotMatch(text(element('status-plan')), /release fallback|Focus:|5-hour stop:|Workers at a time:/);
  s.board=null; context.render(s); assert.match(text(element('status-plan')), /release fallback/);
  s.board=[{name:'repo',error:'offline'}]; context.render(s); assert.match(text(element('status-plan')), /release fallback/);
  s.board=[];
  assert.doesNotMatch(html, /<pre id="(?:status|settings)"|\binnerHTML\b|\sstyle=/);
  element('max').value='3'; element('stop').value='99'; element('mode').value='auto';
  s.limits=[{name:'Claude',window:'5-hour',used:33,resetsAt:1,old:true},{name:'Codex',used:null,error:'offline'},{name:'Claude',window:'weekly',used:null},{name:'Limits',error:'failed'}];
  context.render(s);
  assert.equal(element('max').value,'3'); assert.equal(element('stop').value,'99'); assert.equal(element('mode').value,'auto');
  assert.match(text(element('usage-detail')), /Old reading/); assert.match(text(element('usage-detail')), /already past/); assert.match(text(element('usage-detail')), /offline/); assert.match(text(element('usage-detail')), /Reset time missing/); assert.match(text(element('usage-detail')), /No readings for Gemini/); assert.match(text(element('usage-detail')), /Limits: failed/);
  const [claude,codex] = element('usage-detail').children;
  assert.match(text(claude), new RegExp('Reset: '+vm.runInContext('when(1)', context).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(text(codex), /No reading: offline/); assert.doesNotMatch(text(codex), /Usage percentage unavailable|Reset time missing|Usage/);
  s.limits=[{name:'Claude',window:'weekly',error:'failed',old:true}]; context.render(s);
  assert.match(text(element('usage-detail').children[0]), /weekly.*No reading: failed/);
  assert.doesNotMatch(text(element('usage-detail').children[0]), /Old reading|percentage unavailable|Reset time missing/);
  element('nav-usage').onclick(); location.hash='#issue/repo/1'; listeners.hashchange(); location.hash=''; listeners.hashchange(); assert.equal(element('usage-view').hidden,false);
});

function state(overrides = {}) {
  return { version:'', repos:['repo'], settings:{ focus:'', weekly_stop:null }, workers:[], board:[], statusReport:null, limits:[], ...overrides };
}

test('empty focus displays none', () => {
  const { context, element, text } = page();
  context.render(state());
  assert.match(text(element('settings-rows')), /Focus: none/);
});

test('temporary stop describes expiry without claiming it is in effect', () => {
  const { context, element, text } = page();
  const s = state();
  s.settings.weekly_stop = { percent:95, resets_at:Math.floor(Date.now()/1000)+3600 };
  context.render(s);
  assert.match(text(element('settings-rows')), /95%.*\(not expired\)/);
  s.settings.weekly_stop.resets_at = 1;
  context.render(s);
  assert.match(text(element('settings-rows')), /95%.*\(expired\)/);
});

test('stop input defaults to 90 for expired overrides and uses unexpired overrides', () => {
  for (const [resets_at, expected] of [[1,90],[Math.floor(Date.now()/1000)+3600,95]]) {
    const { context, element } = page();
    const s = state(); s.settings.weekly_stop = { percent:95, resets_at };
    context.render(s);
    assert.equal(Number(element('stop').value), expected);
  }
});

test('usage detail rounds percentages like the sidebar', () => {
  const { context, element, text } = page();
  context.render(state({ limits:[{ name:'Claude', used:33.6 }] }));
  assert.match(text(element('usage-detail')), /34% used/);
  assert.match(text(element('limits')), /34%/);
});

test('status and usage errors preserve whitespace and wrap long words', () => {
  const { html, context, element, text } = page();
  const error = 'first line\n' + 'x'.repeat(100);
  context.render(state({ statusReport:{ error }, limits:[{ name:'Claude', error },{ name:'Limits', error }] }));
  assert.match(html, /\.error-text\s*\{\s*white-space\s*:\s*pre-wrap\s*;\s*overflow-wrap\s*:\s*anywhere\s*;?\s*\}/);
  const status = element('status-plan').children[0];
  const usage = element('usage-detail');
  const errors = [status, usage.children[0].children[1].children[0], usage.children[3]];
  for (const node of errors) {
    assert.ok(node.className.split(/\s+/).includes('error-text'));
    assert.ok(text(node).includes(error));
  }
});
