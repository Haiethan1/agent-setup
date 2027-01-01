// The worker log for the queue page (#155): Claude Code's transcripts of the issue's worktree, which outlive it.
// Security: workers can write ~/.claude/projects, so every file in it is hostile, and transcripts hold whatever a
// worker read. Only what the worker said and which tool it ran are shown, with secrets removed, on this Mac only.
const fs = require('fs'), os = require('os'), path = require('path');

const GONE = '[secret removed]';
// Name of a setting or flag whose value is secret.
const NAME = '[\\w.-]{0,60}(?:token|secret|passw(?:or)?d|passwd|pwd|passphrase|api[_-]?key|access[_-]?key|private[_-]?key|credential|cookie|webhook|authorization)[\\w.-]{0,60}';
// Where it cannot be told where a value ends, the rest of the line goes: after an escaped quote, for one. A quoted
// value may hold escaped quotes, run over lines or lack its end.
const QUOTED = '"(?:\\\\[\\s\\S]|[^"\\\\])*"?|\'(?:\\\\[\\s\\S]|[^\'\\\\])*\'?';
const VALUE = '(?:\\\\{1,8}["\'][^\\n]*|' + QUOTED + '|[^\\s"\',;&|]+)';
const PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g,
  // The bot's tokens can hold dots.
  /\bghs_[\w.-]{8,}/g,
  /\b(?:gh[pousr]_|github_pat_|sk-|sk_live_|sk_test_|rk_live_|glpat-|npm_|hf_|xox[abposr]-)[\w-]{8,}/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bAIza[\w-]{30,}|\bya29\.[\w.-]+/g,
  /\beyJ[\w-]{5,2000}\.[\w-]{5,4000}\.[\w-]*/g,
  /https:\/\/(?:[\w-]+\.)?(?:discord(?:app)?\.com\/api\/webhooks|hooks\.slack\.com\/services)\/[^\s"'<>]+/gi,
];
// The first group is kept.
const KEPT = [
  // These headers hold several values and schemes.
  new RegExp('(\\b(?:proxy-)?(?:authorization|(?:set-)?cookie)(?:\\\\{0,8}["\'])?\\s*[:=][ \\t]*)(?!\\n)(?:' + QUOTED + ')?[^\\n]*', 'gi'),
  /\b((?:bearer|basic)\s+)[\w.+\/=~-]{8,}/gi,
  /(\b[a-z][a-z0-9+.-]{0,30}:\/\/)[^\s\/"'[]+(?=@)/gi,
  new RegExp('(' + NAME + '(?:\\\\{0,8}["\'])?\\*{0,3}\\s*(?::=|=>|[:=]|,(?=\\s*["\']))\\**\\s*)(?!\\[secret)' + VALUE, 'gi'),
  new RegExp('(--?' + NAME + '\\s+)' + VALUE, 'gi'),
  new RegExp('(\\s(?:-b|--cookie)\\s+)' + VALUE, 'g'),
  /(\b[A-Z0-9_]{0,60}PASS=)[^\s"']+/g,
  /(\s(?:-u|--user)[\s=]+(["'])[^\n:"']+:)(?:\\.|(?!\2)[^\\\n])+/g,
  /(\s(?:-u|--user)[\s=]+[^\s:"']+:)[^\s"']+/g,
];
// A long run of mixed letters and digits is a key more often than not. Commit ids have no capitals and are kept.
const RANDOM = /[A-Za-z0-9_+=-]{32,}/g;

// A worker can write the log, and a huge one must not hang the page. Cut at a space, so no secret is halved.
const MOST = 20000;
function capped(text) {
  if (text.length <= MOST) return text;
  let end = MOST;
  while (end && !/\s/.test(text[end - 1])) end--;
  return text.slice(0, end);
}

// Control and invisible characters first: one inside a token would hide it from the patterns.
function redact(text, known = []) {
  let out = capped(String(text ?? '')).replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, '').replace(/\r\n?/g, '\n').replace(/(?![\n\t])[\p{Cc}\p{Cf}]/gu, '');
  for (const value of known) if (value) out = out.split(value).join(GONE);
  for (const pattern of PATTERNS) out = out.replace(pattern, GONE);
  for (const pattern of KEPT) out = out.replace(pattern, '$1' + GONE);
  return out.replace(RANDOM, run => /[a-z]/.test(run) && /[A-Z]/.test(run) && /\d/.test(run) ? GONE : run);
}

// Claude Code's folder name for a working folder.
const slug = folder => folder.replace(/[^A-Za-z0-9]/g, '-');
const SESSION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl$/;
const PER_FILE = 8 << 20, TOTAL = 24 << 20, LINES = 500, LENGTH = 1000, TIME = 3000;

// The end of a plain file, without its cut first line. Null for a link, a pipe or anything else.
function tail(file, max) {
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); }
  catch { return null; }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) return null;
    const data = Buffer.alloc(Math.min(stat.size, max));
    const from = stat.size - data.length;
    let size = 0, got;
    while (size < data.length && (got = fs.readSync(fd, data, size, data.length - size, from + size)) > 0) size += got;
    const text = data.toString('utf8', 0, size);
    return { text: from ? text.slice(text.indexOf('\n') + 1 || text.length) : text, size, cut: from > 0 };
  } finally { fs.closeSync(fd); }
}

// What a tool was asked: never what it wrote or what came back.
function asked(name, input) {
  const text = key => typeof input?.[key] === 'string' ? input[key] : '';
  if (name === 'Bash') return [text('description'), text('command')];
  if (['Read', 'Write', 'Edit', 'NotebookEdit'].includes(name)) return [text('file_path') || text('notebook_path')];
  if (name === 'Grep' || name === 'Glob') return [text('pattern'), text('path')];
  if (name === 'Agent') return [text('description')];
  if (name === 'Skill') return [text('skill')];
  return [];
}

// { lines: [{ time, kind, text }], cut }, newest first. No lines when there is no log (any more).
function readLog({ repo, number, repos, home = os.homedir(), known = [] }) {
  const none = { lines: [], cut: false };
  const folder = path.join(fs.realpathSync(repos), repo + '-wt', 'queue-' + number);
  const projects = path.join(home, '.claude', 'projects'), dir = path.join(projects, slug(folder));
  let names;
  try {
    // A linked project folder would read another folder's sessions.
    if (fs.realpathSync(dir) !== path.join(fs.realpathSync(projects), slug(folder))) return none;
    names = fs.readdirSync(dir).filter(n => SESSION.test(n));
  } catch (e) { if (e.code === 'ENOENT') return none; throw e; }
  const files = names.map(n => path.join(dir, n)).map(file => { try { return { file, at: fs.lstatSync(file).mtimeMs }; } catch { return null; } })
    .filter(Boolean).sort((a, b) => b.at - a.at);
  // A folder swapped for a link after the check above gains nothing: only entries that ran in this worktree are shown.
  const lines = [];
  let left = TOTAL, cut = false;
  // Text made to be slow to clean ends the read, with the newest lines shown.
  const until = Date.now() + TIME;
  for (const { file } of files) {
    if (left <= 0 || lines.length >= LINES || Date.now() > until) { cut = true; break; }
    const read = tail(file, Math.min(PER_FILE, left));
    if (!read) continue;
    left -= read.size;
    cut ||= read.cut;
    // Newest first, and no further than the page shows.
    const enough = lines.length + LINES;
    for (const raw of read.text.split('\n').reverse()) {
      if (lines.length >= enough) { cut = true; break; }
      if (!raw.includes('"assistant"')) continue;
      let entry;
      try { entry = JSON.parse(raw); } catch { continue; }
      // The folder name is lossy (queue.1 and queue-1 share one), so each entry says where it ran.
      try {
        if (entry?.type !== 'assistant' || (entry.cwd !== folder && !String(entry.cwd).startsWith(folder + '/'))) continue;
      const time = Date.parse(entry.timestamp) || 0;
      for (const block of Array.isArray(entry.message?.content) ? [...entry.message.content].reverse() : []) {
        if (Date.now() > until) { cut = true; break; }
        // Removed before anything is cut: half a secret would not match.
        if (block?.type === 'text') {
          const text = redact(block.text, known).trim();
          if (text) lines.push({ time, kind: 'Said', text });
        } else if (block?.type === 'tool_use') {
          const name = String(block.name);
          // Only a command's first line: the rest is often a file it writes.
          const text = asked(name, block.input).map(part => redact(part, known).trim().split('\n')[0]).filter(Boolean).join(': ');
          lines.push({ time, kind: redact(name, known).slice(0, 60), text });
        }
      }
      } catch { /* one odd entry does not hide the rest */ }
    }
  }
  lines.sort((a, b) => b.time - a.time);
  return { lines: lines.slice(0, LINES).map(l => ({ ...l, text: l.text.length > LENGTH ? l.text.slice(0, LENGTH) + '…' : l.text })), cut: cut || lines.length > LINES };
}

// This Mac by its loopback address only: not its network address, and not through a forwarder.
const isLoopback = req => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)
  && /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(req.headers.host ?? '')
  && !req.headers['x-forwarded-for'] && !req.headers.forwarded;

module.exports = { redact, readLog, isLoopback, slug };
