require('../../../queue/test-home');
const test = require('node:test');
const assert = require('node:assert');
const { claude, codex, gemini, jsonRows } = require('./limits');

test('formats each source', () => {
  assert.match(gemini('Gemini Models\tWeekly Limit Remaining\t10%\t2026-12-29T03:06:05Z\n')[0], /Gemini +weekly +90% used, resets .*Dec 2[89]/);
  assert.match(codex('{"windows":[{"label":"5-hour","usedPercent":35,"resetsAt":1798156901}]}')[0], /Codex +5-hour +35% used/);
  assert.match(claude({ fresh: false, five_hour: { used: 39, resets_at: 1798156901 }, seven_day: { used: 0, resets_at: 0 } }).join('\n'), /39% used.*may be old[\s\S]*weekly +no reading/);
  assert.match(claude(null)[0], /no saved reading/);
});


test('JSON readings isolate failures and preserve old readings', () => {
  const rows = jsonRows({
    claude: () => ({ fresh: false, five_hour: { used: 39, resets_at: 1798156901 }, seven_day: { used: 0, resets_at: 0 } }),
    codex: () => { throw new Error('offline'); },
    gemini: () => 'Gemini Models\tWeekly Limit Remaining\t10%\t2026-12-29T03:06:05Z\n',
  });
  assert.deepStrictEqual(rows[0], { name: 'Claude', window: '5-hour', used: 39, resetsAt: 1798156901000, old: true });
  assert.match(rows[1].error, /no reading/);
  assert.deepStrictEqual(rows[2], { name: 'Codex', error: 'offline' });
  assert.strictEqual(rows[3].used, 90);
});

test('JSON validates Codex values and reports malformed sources and blank stderr', () => {
  const read = (codex, gemini = () => 'bad') => jsonRows({ claude: () => null, codex, gemini });
  const rows = read(() => JSON.stringify({ windows: [
    { label: '5-hour', usedPercent: 35, resetsAt: 1798156901 },
    { label: 'weekly', usedPercent: null, resetsAt: null },
    { label: 'missing', usedPercent: 'bad' },
  ] }));
  assert.deepStrictEqual(rows[1], { name: 'Codex', window: '5-hour', used: 35, resetsAt: 1798156901000, old: false });
  assert.strictEqual(rows[2].used, null);
  assert.strictEqual(rows[2].resetsAt, null);
  assert.strictEqual(rows[3].used, null);
  assert.strictEqual(rows[3].resetsAt, null);
  assert.match(rows[4].error, /invalid/);
  assert.ok(read(() => 'not json')[1].error);
  assert.strictEqual(read(() => { const e = new Error('offline'); e.stderr = '  \n'; throw e; })[1].error, 'offline');
});
