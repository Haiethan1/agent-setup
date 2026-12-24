// node claude/queue/report.test.js
require('./test-home');
const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path');
const { logs, stats, prune } = require('./report');

const DAY = 86400e3;
const NOW = Date.parse('2026-12-23T12:00:00Z');
const at = deltaMs => new Date(NOW + deltaMs).toISOString();

function withLog(lines, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-report-test-'));
  try {
    if (lines !== null) fs.writeFileSync(path.join(dir, 'queue.log'), lines.join('\n') + (lines.length ? '\n' : ''));
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const j = obj => JSON.stringify(obj);

function main() {
  // One issue's history: its own lines and its worker's, never a longer number's.
  withLog(['started ValorantApp#10 in q-valorantapp-10', 'closed q-valorantapp-10: it handed off', 'started ValorantApp#101 in q-valorantapp-101']
    .map(result => j({ time: at(-DAY), command: 'workers', result })), dir => {
    assert.strictEqual(logs(dir, { repo: 'ValorantApp#10' }).length, 2);
    assert.strictEqual(logs(dir, { repo: 'ValorantApp' }).length, 3);
  });

  // 1. Missing log file never crashes.
  withLog(null, dir => {
    assert.deepStrictEqual(logs(dir), []);
    assert.deepStrictEqual(stats(dir, { now: NOW }), [
      'Last 7 days:',
      'total: started 0, finished 0, handed off 0, failed/held 0, merged 0',
    ]);
    assert.strictEqual(prune(dir, { now: NOW }), 0);
    assert.strictEqual(fs.existsSync(path.join(dir, 'queue.log')), false);
  });

  // 2. logs(): omits status, skips corrupt/half-written lines, formats local time/command/what, newest last, limit, repo filter, strips control chars.
  withLog([
    '{half written',
    '',
    '123',
    JSON.stringify({ time: 'not-a-date', command: 'workers', result: 'bad time' }),
    j({ time: at(-3 * DAY), command: 'status', next: ['ValorantApp#1'], skipped: {} }),
    j({ time: at(-2 * DAY), command: 'workers', result: ['started ValorantApp#10 in q-valorantapp-10'] }),
    j({ time: at(-2 * DAY + 1000), command: 'status', result: 'refused', reason: 'noise' }),
    j({ time: at(-1 * DAY), command: 'workers', result: 'closed q-party-games-5: it handed off, and a new worker continues it when usage allows' }),
    j({ time: at(-3600e3), repo: 'Haiethan1/ValorantApp', pr: 20, result: 'merged', reason: 'at abc\nline2' }),
    j({ time: at(-60e3), command: 'workers', result: 'refused', reason: 'paused' }),
  ], dir => {
    const all = logs(dir);
    assert.strictEqual(all.length, 4);
    assert.ok(all.every(l => !l.includes('status')));
    assert.ok(all.every(l => !/[\x00-\x1f\x7f-\x9f]/.test(l)));
    // Local time prefix, command, message, newest last.
    assert.match(all[0], /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}  workers  started ValorantApp#10 in q-valorantapp-10$/);
    assert.match(all[1], /workers  closed q-party-games-5: it handed off/);
    assert.match(all[2], /merge  ValorantApp#20 merged at abc line2$/);
    assert.match(all[3], /workers  refused: paused$/);

    // Limit returns the newest entries, newest last.
    assert.deepStrictEqual(logs(dir, { limit: 2 }), all.slice(-2));
    assert.deepStrictEqual(logs(dir, { limit: 0 }), []);

    // Repo filter matches canonical, lowercased worker name, and owner/repo forms.
    const val = logs(dir, { repo: 'ValorantApp' });
    assert.strictEqual(val.length, 2);
    assert.ok(val[0].includes('ValorantApp#10'));
    assert.ok(val[1].includes('ValorantApp#20'));
    assert.deepStrictEqual(logs(dir, { repo: 'Haiethan1/ValorantApp' }), val);
    const pg = logs(dir, { repo: 'party-games' });
    assert.strictEqual(pg.length, 1);
    assert.ok(pg[0].includes('q-party-games-5'));
  });

  // 3. stats(): counts per repo and total in window, deduplicates closed lines, handles pre-window starts and handoff-resume durations, skips old/future events.
  withLog([
    // Corrupt line ignored.
    '{corrupt',
    // Outside 7-day window (8d ago): counted start only for duration of ValorantApp#1.
    j({ time: at(-8 * DAY), command: 'workers', result: ['started ValorantApp#1 in q-valorantapp-1'] }),
    // Outside window closed + merged should not be counted.
    j({ time: at(-9 * DAY), command: 'workers', result: ['started party-games#99 in q-party-games-99', 'closed q-party-games-99: it reported ready or blocked on the issue (claude --resume "party-games #99")'] }),
    j({ time: at(-9 * DAY), repo: 'Haiethan1/party-games', pr: 99, result: 'merged', reason: 'at old' }),
    // ValorantApp#1 finishes inside window (duration = 8d - 6d = 2d = 48h), logged standalone AND in locked() array.
    j({ time: at(-6 * DAY), command: 'workers', result: 'closed q-valorantapp-1: it reported ready or blocked on the issue (to ask it something: cd to its worktree, then claude --resume "ValorantApp #1")' }),
    j({ time: at(-6 * DAY + 5000), command: 'workers', result: ['closed q-valorantapp-1: it reported ready or blocked on the issue (to ask it something: cd to its worktree, then claude --resume "ValorantApp #1")'] }),
    // ValorantApp#2 starts, hands off (deduped), restarts, finishes (duration = 2h).
    j({ time: at(-5 * DAY), command: 'workers', result: ['started ValorantApp#2 in q-valorantapp-2'] }),
    j({ time: at(-5 * DAY + 3600e3), command: 'workers', result: 'closed q-valorantapp-2: it handed off, and a new worker continues it when usage allows' }),
    j({ time: at(-5 * DAY + 3605e3), command: 'workers', result: ['closed q-valorantapp-2: it handed off, and a new worker continues it when usage allows', 'ValorantApp#2 was handed off and waits: blocked'] }),
    j({ time: at(-5 * DAY + 5400e3), command: 'workers', result: ['started ValorantApp#2 in q-valorantapp-2'] }),
    j({ time: at(-5 * DAY + 7200e3), command: 'workers', result: ['closed q-valorantapp-2: it reported ready or blocked on the issue (to ask it something: cd to its worktree, then claude --resume "ValorantApp #2")'] }),
    // ValorantApp#3 held, #4 did not start.
    j({ time: at(-4 * DAY), command: 'workers', result: ['ValorantApp#3 is held: its worker crashed or failed to start twice. "queue retry ValorantApp#3" continues it, --fresh starts over.', 'ValorantApp#4 did not start: HTTP 500. The next "queue start" tries once more.'] }),
    // Merges: only 'merged' counts.
    j({ time: at(-3 * DAY), repo: 'Haiethan1/ValorantApp', pr: 11, result: 'merging', reason: 'ok' }),
    j({ time: at(-3 * DAY + 1000), repo: 'Haiethan1/ValorantApp', pr: 11, result: 'merged', reason: 'at sha' }),
    j({ time: at(-3 * DAY + 2000), repo: 'Haiethan1/ValorantApp', pr: 12, result: 'refused', reason: 'ci red' }),
    // party-games#5 starts and finishes in 30m.
    j({ time: at(-2 * DAY), command: 'workers', result: ['started party-games#5 in q-party-games-5'] }),
    j({ time: at(-2 * DAY + 1800e3), command: 'workers', result: ['closed q-party-games-5: it reported ready on the issue (to ask it something: cd to its worktree, then claude --resume "party-games #5")'] }),
    // party-games#6 starts and reports blocked in 10m.
    j({ time: at(-1 * DAY), command: 'workers', result: ['started party-games#6 in q-party-games-6'] }),
    j({ time: at(-1 * DAY + 600e3), command: 'workers', result: ['closed q-party-games-6: it reported blocked on the issue (to ask it something: cd to its worktree, then claude --resume "party-games #6")'] }),
    // Future event ignored.
    j({ time: at(1 * DAY), repo: 'Haiethan1/ValorantApp', pr: 999, result: 'merged', reason: 'future' }),
  ], dir => {
    const out = stats(dir, { days: 7, now: NOW });
    assert.deepStrictEqual(out, [
      'Last 7 days:',
      'ValorantApp: started 2, finished 2, handed off 1, failed/held 2, merged 1, median 25h',
      'party-games: started 2, finished 2, handed off 0, failed/held 0, merged 0, median 20m',
      'total: started 4, finished 4, handed off 1, failed/held 2, merged 1, median 1h 15m',
    ]);
  });

  // 4. Same issue handed off twice (far apart) counts both handoffs.
  withLog([
    j({ time: at(-4 * DAY), command: 'workers', result: 'closed q-valorantapp-7: it handed off, and a new worker continues it when usage allows' }),
    j({ time: at(-3 * DAY), command: 'workers', result: ['closed q-valorantapp-7: it handed off, and a new worker continues it when usage allows'] }),
  ], dir => {
    assert.deepStrictEqual(stats(dir, { days: 7, now: NOW }), [
      'Last 7 days:',
      'ValorantApp: started 0, finished 0, handed off 2, failed/held 0, merged 0',
      'total: started 0, finished 0, handed off 2, failed/held 0, merged 0',
    ]);
  });

  // 5. prune(): does nothing when nothing is old; removes old entries, keeps corrupt lines, sets mode 0600.
  withLog([
    j({ time: at(-10 * DAY), command: 'workers', result: 'recent1' }),
    j({ time: at(-1 * DAY), command: 'workers', result: 'recent2' }),
  ], dir => {
    const file = path.join(dir, 'queue.log');
    fs.chmodSync(file, 0o644);
    assert.strictEqual(prune(dir, { days: 90, now: NOW }), 0);
    assert.strictEqual(fs.statSync(file).mode & 0o777, 0o644); // untouched
  });

  withLog([
    j({ time: at(-120 * DAY), command: 'workers', result: 'old1' }),
    '{half written',
    j({ time: at(-91 * DAY), command: 'status', next: [] }),
    j({ time: at(-90 * DAY), command: 'workers', result: 'boundary' }),
    j({ time: at(-1 * DAY), command: 'workers', result: 'fresh' }),
  ], dir => {
    const file = path.join(dir, 'queue.log');
    fs.chmodSync(file, 0o644);
    assert.strictEqual(prune(dir, { days: 90, now: NOW }), 2);
    assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
    assert.strictEqual(fs.existsSync(`${file}.tmp`), false);
    const kept = fs.readFileSync(file, 'utf8').trim().split('\n');
    assert.strictEqual(kept.length, 3);
    assert.strictEqual(kept[0], '{half written');
    assert.ok(kept[1].includes('boundary'));
    assert.ok(kept[2].includes('fresh'));
  });

  console.log('ok');
}

main();
