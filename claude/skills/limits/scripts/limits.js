#!/usr/bin/env node
// Prints the Claude, Codex and Gemini usage limits. A source that fails says so; the others still print.
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { claudeUsage } = require('../../../queue/workers');

const skill = file => path.join(__dirname, '../..', file);
const run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] });
const when = ms => new Date(ms).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const line = (name, window, used, reset) => `${name.padEnd(7)} ${window.padEnd(7)} ${String(Math.round(used)).padStart(3)}% used, resets ${when(reset)}`;

function claude(u) {
  if (!u) return ['Claude  no saved reading'];
  return [['5-hour', u.five_hour], ['weekly', u.seven_day]].map(([label, w]) => !w.resets_at ? `Claude  ${label.padEnd(7)} no reading since the last reset`
    : line('Claude', label, w.used, w.resets_at * 1000) + (u.fresh ? '' : ' (may be old)'));
}

const codex = json => JSON.parse(json).windows.map(w => line('Codex', w.label, w.usedPercent, w.resetsAt * 1000));

// agy prints: group <tab> "<window> Limit Remaining" <tab> "<n>%" <tab> reset time
const gemini = text => text.trim().split('\n').map(row => {
  const [, window, left, reset] = row.split('\t');
  return line('Gemini', /week/i.test(window) ? 'weekly' : '5-hour', 100 - parseFloat(left), Date.parse(reset));
});

// Machine-readable readings retain reset timestamps in milliseconds.
function jsonRows(reads = {}) {
  const sources = [
    ['Claude', () => {
      const u = (reads.claude || claudeUsage)();
      if (!u) return [{ name: 'Claude', error: 'no saved reading' }];
      return [['5-hour', u.five_hour], ['weekly', u.seven_day]].map(([window, w]) =>
        w.resets_at ? { name: 'Claude', window, used: w.used, resetsAt: w.resets_at * 1000, old: !u.fresh }
          : { name: 'Claude', window, error: 'no reading since the last reset' });
    }],
    ['Codex', () => JSON.parse((reads.codex || (() => run(process.execPath, [skill('codex/scripts/codex-run.js'), 'quota', '--json'])))()).windows
      .map(w => ({ name: 'Codex', window: w.label, used: Number.isFinite(w.usedPercent) ? w.usedPercent : null, resetsAt: Number.isFinite(w.resetsAt) && Number.isFinite(w.resetsAt * 1000) && Number.isFinite(new Date(w.resetsAt * 1000).getTime()) ? w.resetsAt * 1000 : null, old: false }))],
    ['Gemini', () => (reads.gemini || (() => run('bash', [skill('antigravity/scripts/agy-run.sh'), 'quota'])))().trim().split('\n').map(row => {
      const [, window, left, reset] = row.split('\t');
      const used = 100 - parseFloat(left), resetsAt = Date.parse(reset);
      if (!window || !Number.isFinite(used) || !Number.isFinite(resetsAt)) throw new Error('invalid quota reading');
      return { name: 'Gemini', window: /week/i.test(window) ? 'weekly' : '5-hour', used, resetsAt, old: false };
    })],
  ];
  return sources.flatMap(([name, read]) => {
    try { return read(); } catch (e) { return [{ name, error: [e.stderr, e.message, e].map(x => String(x ?? '').trim().split('\n')[0]).find(Boolean) || 'reading failed' }]; }
  });
}

function main() {
  for (const [name, read] of [
    ['Claude', () => claude(claudeUsage())],
    ['Codex', () => codex(run(process.execPath, [skill('codex/scripts/codex-run.js'), 'quota', '--json']))],
    ['Gemini', () => gemini(run('bash', [skill('antigravity/scripts/agy-run.sh'), 'quota']))],
  ]) {
    try { console.log(read().join('\n')); }
    catch (e) { console.log(`${name.padEnd(7)} unavailable: ${String(e.stderr || e.message).trim().split('\n')[0]}`); }
  }
}

if (require.main === module) {
  if (process.argv.includes('--json')) console.log(JSON.stringify(jsonRows()));
  else main();
}
module.exports = { claude, codex, gemini, jsonRows };
