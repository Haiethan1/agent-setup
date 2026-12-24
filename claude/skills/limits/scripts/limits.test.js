require('../../../queue/test-home');
const test = require('node:test');
const assert = require('node:assert');
const { claude, codex, gemini } = require('./limits');

test('formats each source', () => {
  assert.match(gemini('Gemini Models\tWeekly Limit Remaining\t10%\t2026-12-29T03:06:05Z\n')[0], /Gemini +weekly +90% used, resets .*Dec 2[89]/);
  assert.match(codex('{"windows":[{"label":"5-hour","usedPercent":35,"resetsAt":1798156901}]}')[0], /Codex +5-hour +35% used/);
  assert.match(claude({ fresh: false, five_hour: { used: 39, resets_at: 1798156901 }, seven_day: { used: 0, resets_at: 0 } }).join('\n'), /39% used.*may be old[\s\S]*weekly +no reading/);
  assert.match(claude(null)[0], /no saved reading/);
});
