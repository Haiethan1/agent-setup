// Read, summarize, and prune <dir>/queue.log (one JSON object per line).
const fs = require('fs'), path = require('path');
const { REPOS } = require('./queue');

const DAY = 86400e3;
const DUP_WINDOW = 10 * 60e3; // closed lines are logged once in closeFinished() and again in locked()'s array
const REPO_BY_LOWER = Object.fromEntries(Object.keys(REPOS).map(r => [r.toLowerCase(), r]));
const canonRepo = name => REPO_BY_LOWER[String(name).toLowerCase()] || name;
const clean = text => String(text).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ');
const pad = n => String(n).padStart(2, '0');
const logFile = dir => path.join(dir, 'queue.log');

function localTime(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function parseLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return null;
  let entry;
  try { entry = JSON.parse(trimmed); } catch { return null; }
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const ms = Date.parse(entry.time);
  if (!Number.isFinite(ms)) return null;
  return { entry, ms };
}

function readEntries(dir) {
  let text;
  try { text = fs.readFileSync(logFile(dir), 'utf8'); }
  catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  return text.split(/\r?\n/).map(parseLine).filter(Boolean).sort((a, b) => a.ms - b.ms);
}

const isMerge = entry => !entry.command && (entry.pr != null || entry.spec != null || ['merging', 'merged', 'refused', 'unknown'].includes(entry.result));

function formatEntry({ entry, ms }) {
  const cmd = entry.command || (isMerge(entry) ? 'merge' : 'unknown');
  let what = '';
  if (cmd === 'merge') {
    const target = entry.repo && entry.pr != null ? `${canonRepo(entry.repo.split('/').pop())}#${entry.pr}` : entry.spec || '';
    what = [target, entry.result, entry.reason].filter(Boolean).join(' ');
  } else if (Array.isArray(entry.result)) {
    what = entry.result.join('; ');
  } else if (entry.result != null) {
    what = entry.reason ? `${entry.result}: ${entry.reason}` : String(entry.result);
  } else if (entry.reason) {
    what = String(entry.reason);
  }
  return clean([localTime(ms), cmd, what].filter(Boolean).join('  '));
}

// Array of readable one-line strings, newest last. 'status' entries are omitted.
function logs(dir, { limit = 50, repo } = {}) {
  if (limit <= 0) return [];
  // "repo" matches all of a repo; "repo#12" also its worker's lines, and never #123.
  const [name, number] = repo ? String(repo).split('/').pop().toLowerCase().split('#') : [];
  const literal = name?.replaceAll('.', '\\.');
  const needle = name && new RegExp(number ? `\\b${literal}(#|-)${Number(number)}\\b` : `\\b${literal}\\b`);
  const lines = readEntries(dir)
    .filter(({ entry }) => entry.command !== 'status')
    .map(formatEntry)
    .filter(line => !needle || needle.test(line.toLowerCase()));
  return lines.slice(-limit);
}

function median(values) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function formatDuration(ms) {
  if (ms < 60000) return `${Math.round(ms / 1000)}s`;
  const mins = Math.round(ms / 60000);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60), rem = mins % 60;
  return rem ? `${hours}h ${rem}m` : `${hours}h`;
}

const emptyCounts = () => ({ started: 0, finished: 0, handedOff: 0, failed: 0, merged: 0, durations: [] });

// Array of readable summary lines per repo and in total over the last <days> days.
function stats(dir, { days = 7, now = Date.now() } = {}) {
  const cutoff = now - days * DAY;
  const byRepo = new Map();
  const total = emptyCounts();
  const openStart = new Map();
  const recentClosed = new Map();

  const failedKeys = new Set(); // "did not start" repeats for one issue, which is one failure

  const bucket = repo => {
    if (!byRepo.has(repo)) byRepo.set(repo, emptyCounts());
    return byRepo.get(repo);
  };
  const bump = (repo, field, ms) => {
    if (ms < cutoff || ms > now) return;
    bucket(repo)[field]++;
    total[field]++;
  };

  const handleWorkerLine = (line, ms, fromArray) => {
    if (typeof line !== 'string') return;
    if (line.startsWith('closed q-')) {
      if (fromArray) {
        const seen = recentClosed.get(line);
        if (seen !== undefined && ms - seen >= 0 && ms - seen <= DUP_WINDOW) {
          recentClosed.delete(line);
          return;
        }
      } else {
        recentClosed.set(line, ms);
      }
      const m = line.match(/^closed q-(.+)-(\d+): (it reported (?:ready or blocked|ready|blocked)|it handed off)/);
      if (!m) return;
      const repo = canonRepo(m[1]), key = `${repo}#${m[2]}`;
      if (m[3] === 'it handed off') {
        bump(repo, 'handedOff', ms);
      } else {
        bump(repo, 'finished', ms);
        const start = openStart.get(key);
        if (start !== undefined && ms >= start && ms >= cutoff && ms <= now) {
          const dur = ms - start;
          bucket(repo).durations.push(dur);
          total.durations.push(dur);
        }
        openStart.delete(key);
      }
      return;
    }
    let m;
    if ((m = line.match(/^started ([\w.-]+)#(\d+) in q-/))) {
      const repo = canonRepo(m[1]), key = `${repo}#${m[2]}`;
      if (!openStart.has(key)) openStart.set(key, ms);
      failedKeys.delete(key); // it ran again, so a later failure is a new one
      bump(repo, 'started', ms);
    } else if ((m = line.match(/^([\w.-]+)#(\d+) (?:is held|did not start):/))) {
      const repo = canonRepo(m[1]), key = `${repo}#${m[2]}`;
      if (line.includes(' is held:')) openStart.delete(key); // time spent held is not time per issue
      if (ms >= cutoff && !failedKeys.has(key)) { failedKeys.add(key); bump(repo, 'failed', ms); }
    }
  };

  for (const { entry, ms } of readEntries(dir)) {
    if (ms > now) continue;
    if (entry.command === 'workers') {
      if (Array.isArray(entry.result)) for (const line of entry.result) handleWorkerLine(line, ms, true);
      else handleWorkerLine(entry.result, ms, false);
    } else if (isMerge(entry) && entry.result === 'merged' && entry.repo && !/already merged/.test(entry.reason || '')) {
      bump(canonRepo(entry.repo.split('/').pop()), 'merged', ms);
    }
  }

  const formatRow = (label, c) => {
    const med = median(c.durations);
    const tail = med !== null ? `, median ${formatDuration(med)}` : '';
    return `${label}: started ${c.started}, finished ${c.finished}, handed off ${c.handedOff}, failed/held ${c.failed}, merged ${c.merged}${tail}`;
  };
  return [
    `Last ${days} days:`,
    ...[...byRepo.keys()].sort().map(r => formatRow(r, byRepo.get(r))),
    formatRow('total', total),
  ];
}

// shortcut: "queue merge" and "status" append without the script lock, so a line written during this rewrite is
// lost. It runs once a day; lock the log if that ever matters.
// Rewrites queue.log without valid entries older than <days>. Keeps mode 0600. Returns number removed.
function prune(dir, { days = 90, now = Date.now() } = {}) {
  const file = logFile(dir);
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (e) { if (e.code === 'ENOENT') return 0; throw e; }
  const cutoff = now - days * DAY;
  const kept = [];
  let removed = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line) continue;
    const parsed = parseLine(line);
    if (parsed && parsed.ms < cutoff) removed++;
    else kept.push(line);
  }
  if (!removed) return 0;
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, kept.length ? kept.join('\n') + '\n' : '', { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
  return removed;
}

module.exports = { logs, stats, prune };
