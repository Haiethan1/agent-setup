#!/usr/bin/env node
// Prints the Claude, Codex and Gemini usage limits. A source that fails says so; the others still print.
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { claudeUsage } = require('../../../queue/workers');

const skill = file => path.join(__dirname, '../..', file);
const run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] });
const when = ms => new Date(ms).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const line = (name, window, used, reset) => `${name.padEnd(7)} ${window.padEnd(7)} ${String(Math.round(used)).padStart(3)}% used, resets ${when(reset)}`;

// shortcut: claudeUsage takes the highest reading in a window, so a usage reset that keeps the reset time shows the
// old figure until then. Fix in claudeUsage (the queue gates on it too) if resets become common.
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

if (require.main === module) main();
module.exports = { claude, codex, gemini };
