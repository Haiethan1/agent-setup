#!/usr/bin/env node
// The owner's web page for the queue (#60): status, settings, workers and their stages, and the queue's controls.
//   node claude/queue/ui.js          this Mac only
//   node claude/queue/ui.js --lan    also phones and computers on the local network
// Every read and command needs the token in ~/.claude/queue/ui-token. Workers cannot read that file or
// use the port (workers.js). It changes nothing itself: controls run the queue CLI.
const { execFile } = require('child_process');
const crypto = require('crypto'), fs = require('fs'), http = require('http'), os = require('os'), path = require('path');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const q = require('./queue');
const w = require('./workers');
const issueLog = require('./issue-log');
const { tokens } = require('./app-token');
const { BOT } = require('../skills/review-pr/review');
// Posted by this login or the workers' bot. "gh --json" does not say which logins are bots: this is for display only.
const agents = c => c.viewerDidAuthor || c.author?.login === BOT;
const rootName = path.basename(path.resolve(__dirname, '../..'));
const VERSION = /^[0-9a-f]{40}$/.test(rootName) ? rootName : null;

// SIGUSR1, which a worker can send, would otherwise open Node's debugger.
process.on('SIGUSR1', () => {});

// Created once; delete the file and restart to log every device out.
function token(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  try { fs.writeFileSync(file, crypto.randomBytes(32).toString('base64url') + '\n', { flag: 'wx', mode: 0o600 }); }
  catch (e) { if (e.code !== 'EEXIST') throw e; }
  const value = fs.readFileSync(file, 'utf8').trim();
  if (value.length < 32) throw new Error(`${file} is too short to be a token: delete it and start again`);
  return value;
}

const digest = text => crypto.createHash('sha256').update(text).digest();

// The only commands the page can run. "merge", "add", "undo" and "worker" are not among them.
function allowed(args) {
  if (!Array.isArray(args) || !args.every(a => typeof a === 'string')) return false;
  const [command, a, b, c] = args;
  const n = args.length;
  const repo = name => Object.hasOwn(q.REPOS, name);
  const issue = key => { const m = /^([\w.-]+)#[1-9]\d*$/.exec(key); return Boolean(m && repo(m[1])); };
  if (command === 'start' || command === 'stop') return n === 1 || (n === 2 && issue(a));
  if (command === 'pause' || command === 'resume') return n === 1;
  if (command !== 'set') return false;
  if (a === 'max_workers') return n === 3 && /^[1-4]$/.test(b);
  if (a === 'weekly_stop') return n === 4 && /^(9\d|100)$/.test(b) && c === '--until-reset';
  return n === 4 && repo(a) && b === 'permissions' && (c === 'auto' || c === 'skip');
}

// Never killed: "stop" can wait minutes for the lock, and a "start" cut short leaves half a start.
const cli = args => new Promise(done => execFile(process.execPath, [path.join(__dirname, 'queue.js'), ...args], { maxBuffer: 16 << 20 },
  (error, stdout, stderr) => done({ ok: !error, text: `${stdout}${stderr}`.trim() })));

// Limits may run synchronous quota commands; keep them out of the server process.
const readLimits = () => new Promise((resolve, reject) => execFile(process.execPath,
  [path.join(__dirname, '../skills/limits/scripts/limits.js'), '--json'], { timeout: 130000, maxBuffer: 1 << 20 },
  (error, stdout) => {
    if (error) return reject(error);
    try { resolve(JSON.parse(stdout)); } catch (e) { reject(e); }
  }));

// The branch in a worker's folder, read as plain files: git run there would obey what the worker planted.
function branchOf(key, trees) {
  const number = key.split('#')[1];
  // Checked on the open file, which cannot be swapped; NONBLOCK so a planted pipe does not hang the page.
  const small = file => {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const s = fs.fstatSync(fd);
      if (!s.isFile() || s.size > 4096) throw new Error('not a small file');
      return fs.readFileSync(fd, 'utf8');
    } finally { fs.closeSync(fd); }
  };
  try {
    trees ??= path.dirname(w.notePath(key));
    const dir = path.join(trees, `queue-${number}`);
    const records = small(path.join(dir, '.git')).match(/^gitdir: (.+)$/m)[1];
    return small(path.resolve(dir, records, 'HEAD')).match(/^ref: refs\/heads\/([\w./-]{1,100})\s*$/)?.[1] ?? null;
  } catch { return null; }
}

// The reviewer's last review comment, if any.
const latestReview = (comments, who) => comments.filter(c => agents(c) && c.body.startsWith(`## Automated review (${who}`)).pop();

// Why the posted reviews of this head are not all ok, or null. For the stage shown only: queue merge does not read comments.
function problem(comments, head, required = ['Claude', 'Gemini']) {
  // Others with write access can edit the owner's comments, even a review's heading away, so any edit counts.
  if (comments.some(c => agents(c) && c.includesCreatedEdit)) return 'a comment of yours on this PR was edited: read it, delete it, and review again';
  const bad = required.filter(who => {
    const last = latestReview(comments, who);
    const verdicts = last ? last.body.match(/^VERDICT: .*$/gm) : null;
    return !(last && last.body.includes(head.slice(0, 7)) && verdicts && verdicts.every(v => v.trim() === 'VERDICT: ok'));
  });
  return bad.length ? `no "VERDICT: ok" review of head ${head.slice(0, 7)} from: ${bad.join(', ')}` : null;
}

// Where a worker is in the ship-issue steps. The queue records no stages, and workers cannot write its folder,
// so this is read from what they leave behind: the branch, the PR and its reviews.
// shortcut: developing and verifying look the same; record stages if that starts to matter.
function stage(record, { live, status, branch, pr }) {
  if (record.finished) return 'finished: ready or blocked, see the issue';
  if (record.handedOff) return 'handed off';
  if (record.failed) return record.overtime ? 'held: over 2 hours' : 'held: its worker failed twice';
  if (record.stopped) return 'stopped';
  if (!live) return 'no terminal';
  if (status === 'blocked') return 'waiting on a question';
  if (pr?.state === 'MERGED') return 'merged';
  if (pr?.state === 'OPEN') {
    // A worker posts one review; `queue merge` records its own.
    const who = ['Claude', 'Gemini', 'Codex'].filter(name => latestReview(pr.comments, name)?.body.includes(pr.headRefOid.slice(0, 7)));
    if (who.some(name => /^VERDICT: changes needed/m.test(latestReview(pr.comments, name).body))) return 'fixing review findings';
    return !who.length || problem(pr.comments, pr.headRefOid, who) ? 'PR open, in review' : 'PR open, review ok';
  }
  return branch ? 'developing' : 'reading the issue';
}

// The issue's PR: the open one, else the newest.
function prOf(run, key) {
  const [repo, number] = key.split('#');
  const nodes = q.api(run, 'graphql', '-f', `query=query { repository(owner: "${q.OWNER}", name: "${repo}") { issue(number: ${Number(number)}) {
    closedByPullRequestsReferences(last: 20, includeClosedPrs: true) { nodes { number url state } } } } }`)
    .data.repository.issue.closedByPullRequestsReferences.nodes;
  const pr = nodes.find(p => p.state === 'OPEN') ?? nodes.sort((a, b) => b.number - a.number)[0];
  if (!pr) return null;
  return { ...pr, ...JSON.parse(run('pr', 'view', String(pr.number), '-R', `${q.OWNER}/${repo}`, '--json', 'headRefOid,comments')) };
}

function workerRows(state, { live = () => w.statuses(), login = q.DEPS.login, branch = branchOf } = {}) {
  let agents, run, liveError;
  try { agents = live(); } catch (e) { agents = new Map(); liveError = q.firstLine(e); }
  return Object.entries(state.workers)
    // Old records are history (#64), not workers.
    .filter(([, r]) => agents.has(r.name) || (!r.finished && !r.stopped))
    .map(([key, r]) => {
      let pr = null, error = liveError;
      try { pr = prOf(run ||= login(), key); } catch (e) { error = q.firstLine(e); }
      const facts = { live: agents.has(r.name) || Boolean(liveError), status: agents.get(r.name), branch: branch(key), pr };
      return { key, branch: facts.branch, stage: stage(r, facts), liveStatus: facts.status, pr: pr && { number: pr.number, url: pr.url }, ...(error && { error }) };
    });
}

// gh and hc run synchronously: in a thread of their own, so "Stop all" never waits for GitHub.
const inThread = workerData => new Promise((done, fail) => new Worker(__filename, { workerData }).once('message', done).once('error', fail)
  .once('exit', () => fail(new Error('the reading stopped without an answer'))));
const rowsInThread = state => inThread({ rows: state });
const boardInThread = state => inThread({ board: state });
const countInThread = () => inThread({ count: true });
const logInThread = log => inThread({ log });

// One run at a time, and the answer is kept for a while: each one asks GitHub.
function cached(ms, read) {
  let at = 0, value;
  const get = (fresh, now = Date.now()) => {
    if (!value || now - at > (fresh ? 10000 : ms)) { at = now; const next = value = Promise.resolve().then(read); next.catch(() => { if (value === next) value = null; }); }
    return value;
  };
  get.drop = () => { value = null; };
  return get;
}

// Never waited for: answers with the last rows (null at first) while a new read runs. Rows with an error are read again sooner.
function background(read, broken) {
  let rows = null, at = 0, busy = false, failed = false, again = false;
  const get = fresh => {
    if (fresh && busy) again = true; // a command may have changed what the running read has already passed
    if (!busy && (fresh || !rows || Date.now() - at > (failed ? 2 : 5) * 60000)) {
      busy = true;
      Promise.resolve().then(read).then(value => { failed = value.some(r => Object.hasOwn(r, 'error') || r.partial); rows = value; })
        .catch(e => { failed = true; rows = broken(q.firstLine(e) || 'reading failed'); })
        .finally(() => { at = Date.now(); busy = false; if (again) { again = false; get(true); } });
    }
    return rows;
  };
  get.busy = () => busy;
  return get;
}

// "?repo=party-games&number=12", for a queue repo only; anything else is null.
function issueQuery(query) {
  const params = new URLSearchParams(query), repo = params.get('repo'), number = params.get('number');
  return Object.hasOwn(q.REPOS, repo) && /^[1-9]\d{0,8}$/.test(number) ? { repo, number: Number(number), key: repo + '#' + number } : null;
}

function parseStatus(status) {
  const text = typeof status?.text === 'string' ? status.text : '';
  if (status?.ok === false || !/^Focus: .*; paused repos: .*$/m.test(text) || !/^Limits: 5-hour .*; weekly .*$/m.test(text) || !/^(?:Would run, in this order, .*|Nothing would run\.)$/m.test(text)) return { error: text || 'Status report unavailable.' };
  const result = { releases: [], wouldRun: [], notRunning: [], messages: [] };
  let section = '';
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let m;
    if ((m = /^Focus: (.*); paused repos: (.*)$/.exec(line))) { result.focus = m[1]; result.pausedRepos = m[2]; }
    else if ((m = /^Limits: 5-hour (.*); weekly (.*)$/.exec(line))) { result.fiveHour = m[1]; result.weekly = m[2]; }
    else if ((m = /^Would run, in this order, (\d+) at a time \(nothing is started\):$/.exec(line))) { result.workers = Number(m[1]); section = 'wouldRun'; }
    else if (line === 'Nothing would run.') { result.nothing = true; section = ''; }
    else if (line === 'Not running:') section = 'notRunning';
    else if ((m = /^  (?:\d+\. )?([\w.-]+#[1-9]\d*)  (.*?)  \| (.*)$/.exec(line)) && section) result[section].push({ key: m[1], reason: m[2], title: m[3] });
    else if (/^[\w.-]+: (?:active release #\d+ .*|no open release)$/.test(line)) result.releases.push(line);
    else result.messages.push(line);
  }
  return result;
}

function server({ secret, dir = q.STATE_DIR, home = os.homedir(), run = cli, rows = rowsInThread, limits = readLimits, liveCount = countInThread, board = boardInThread, logThread = logInThread, page = path.join(__dirname, 'ui.html') }) {
  const expected = digest(`Bearer ${secret}`);
  const issueCache = new Map(), logReads = new Map();
  const status = cached(5 * 60000, () => run(['status']));
  const workers = cached(60000, () => rows(q.readState(dir)));
  const usage = background(limits, error => [{ name: 'Limits', error }]);
  const lastGood = new Map();
  const releases = background(async () => {
    const result = await board(q.readState(dir));
    return result.map(row => { if (!row.error) lastGood.set(row.name, Date.now()); return { ...row, lastGood: lastGood.get(row.name) || null }; });
  }, error => Object.keys(q.REPOS).map(name => ({ name, error, lastGood: lastGood.get(name) || null })));
  const running = cached(10000, liveCount); // the page asks every 2 seconds while something is read
  const send = (res, code, body, type = 'application/json', extra = {}) => {
    res.writeHead(code, { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', ...extra });
    res.end(type === 'application/json' ? JSON.stringify(body) : body);
  };
  return http.createServer(async (req, res) => {
    try {
      const [url, query] = req.url.split('?');
      // The page holds no data: everything it shows comes from the checked calls below.
      if (req.method === 'GET' && url === '/') {
        const nonce = crypto.randomBytes(16).toString('base64');
        return send(res, 200, fs.readFileSync(page, 'utf8').replaceAll('NONCE', nonce), 'text/html',
          { 'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'` });
      }
      // A header, not a cookie: browsers send cookies to every port of a host, a worker's test server included.
      if (!crypto.timingSafeEqual(digest(req.headers.authorization ?? ''), expected)) return send(res, 401, { error: 'wrong or missing token' });
      if (req.method === 'GET' && url === '/api/version') return send(res, 200, { version: VERSION });
      if (req.method === 'GET' && url === '/api/state') {
        const fresh = query === 'fresh';
        const state = q.readState(dir);
        usage(fresh);
        releases(fresh);
        const [plan, list, count] = await Promise.all([status(fresh), workers(fresh), running().catch(() => null)]);
        const readings = usage(), releaseRows = releases();
        const boardRows = releaseRows && require('./board').mergeWorkers(releaseRows, list, state);
        const settings = q.readSettings(dir);
        // A limit whose reset has passed no longer holds anything back.
        const claude = window => { const r = readings?.find(x => x.name === 'Claude' && x.window === window && !Object.hasOwn(x, 'error') && Number.isFinite(x.used) && x.resetsAt > Date.now()); return r && { used: r.used, resets_at: r.resetsAt / 1000 }; };
        const week = claude('weekly'), five = claude('5-hour');
        const waits = five && count != null && w.fiveGate(five, count, settings);
        const unknownUsage = readings?.some(r => r.name === 'Claude' && r.error === 'no saved reading');
        const gate = [unknownUsage ? `New issues wait: ${w.UNKNOWN_USAGE}` : (week && w.weekGate(week, settings)) || (waits && `New issues wait: Claude ${waits}`) || (week && w.weekPriorityGate(week, settings)),
          count == null && 'Limit state unknown: could not read running workers'].filter(Boolean).join('. ') || null;
        // A browser on this Mac must not keep the token: workers can read its files.
        const local = req.socket.remoteAddress === req.socket.localAddress;
        return send(res, 200, { version: VERSION, local, on: Boolean(state.on), paused: Boolean(state.paused), settings, repos: Object.keys(q.REPOS), workers: list, status: plan, statusReport: parseStatus(plan), mergeEnabled: Object.fromEntries(Object.entries(q.REPOS).map(([name, repo]) => [name, repo.merge !== false])), limits: readings, limitGate: gate, board: boardRows, reading: usage.busy() || releases.busy() });
      }
      if (req.method === 'GET' && url === '/api/issue') {
        const issue = issueQuery(query);
        if (!issue) return send(res, 400, { error: 'not an issue of a queue repo' });
        const fresh = new URLSearchParams(query).has('fresh');
        let cachedIssue = issueCache.get(issue.key);
        if (!cachedIssue || Date.now() - cachedIssue.at > (fresh ? 10000 : 60000)) {
          const value = inThread({ issue, state: q.readState(dir), dir, known: [secret, ...tokens(dir)] });
          cachedIssue = { at: Date.now(), value };
          issueCache.delete(issue.key); issueCache.set(issue.key, cachedIssue);
          if (issueCache.size > 100) issueCache.delete(issueCache.keys().next().value);
          value.catch(() => { if (issueCache.get(issue.key) === cachedIssue) issueCache.delete(issue.key); });
        }
        return send(res, 200, await cachedIssue.value);
      }
      if (req.method === 'GET' && url === '/api/log') {
        if (!issueLog.isLoopback(req)) return send(res, 403, { error: 'Logs open only on the Mac, at http://127.0.0.1:47620/' });
        const issue = issueQuery(query);
        if (!issue) return send(res, 400, { error: 'not an issue of a queue repo' });
        // In a thread like the rest, so a huge log never delays "Stop all". Polls share a read that is still running.
        let read = logReads.get(issue.key);
        if (!read) {
          read = logThread({ ...issue, repos: w.reposDir(dir), home, known: [secret, ...tokens(dir)] }).finally(() => logReads.delete(issue.key));
          logReads.set(issue.key, read);
        }
        return send(res, 200, await read);
      }
      if (req.method === 'POST' && url === '/api/command') {
        let body = '';
        for await (const chunk of req) if ((body += chunk).length > 1000) return send(res, 413, { error: 'too large' });
        let args;
        try { args = JSON.parse(body).args; } catch { /* refused below */ }
        if (!allowed(args)) return send(res, 400, { error: 'not a command this page runs' });
        const result = await run(args);
        status.drop(); workers.drop(); running.drop();
        return send(res, 200, result);
      }
      send(res, 404, { error: 'not found' });
    } catch (e) {
      if (!res.headersSent) send(res, 500, { error: q.firstLine(e) });
    }
  });
}

// A worker started before this page existed has a sandbox that lets it reach it.
function oldWorkers(names, dir = q.STATE_DIR, port = w.UI_PORT) {
  return [...names].filter(n => n.startsWith('q-')).filter(n => {
    try { return !fs.readFileSync(path.join(dir, 'workers', `${n}.sb`), 'utf8').includes(`"*:${port}"`); }
    catch { return true; }
  });
}

module.exports = { token, stage, workerRows, branchOf, server, oldWorkers, problem, parseStatus };

if (!isMainThread && workerData?.issue) parentPort.postMessage(require('./issue').readIssue(workerData.state, workerData.issue, { dir: workerData.dir, known: workerData.known }));
if (!isMainThread && workerData?.log) parentPort.postMessage(issueLog.readLog(workerData.log));
if (!isMainThread && workerData?.rows) parentPort.postMessage(workerRows(workerData.rows));
if (!isMainThread && workerData?.board) parentPort.postMessage(require('./board').readBoard(workerData.board));
if (!isMainThread && workerData?.count) parentPort.postMessage(w.slotNames(w.liveNames()).length);

if (isMainThread && require.main === module) {
  const args = process.argv.slice(2);
  if (args.some(a => a !== '--lan')) { console.error('usage: node claude/queue/ui.js [--lan]'); process.exit(1); }
  const old = oldWorkers(w.liveNames());
  if (old.length) { console.error(`not started: ${old.join(', ')} could reach the page. Start it when they have finished.`); process.exit(1); }
  const file = w.uiToken(os.homedir());
  // The token itself is never printed: terminal logs can be read by workers.
  const secret = token(file);
  // IPv4 only when open to the network.
  const host = args.length ? '0.0.0.0' : '127.0.0.1';
  server({ secret }).listen(w.UI_PORT, host, () => {
    const addresses = args.length ? Object.values(os.networkInterfaces()).flat().filter(i => i.family === 'IPv4' && !i.internal).map(i => i.address) : ['127.0.0.1'];
    console.log([...addresses.map(a => `queue page: http://${a}:${w.UI_PORT}/`), `the token is in ${file}`].join('\n'));
  });
}
