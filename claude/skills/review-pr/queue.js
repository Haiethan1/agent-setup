#!/usr/bin/env node
// Review requests: asked for from the Mac or the phone, run in their own Herdr tab with Remote Control.
//   queue review <repo>#<n>   record the head commit and open the review
//   queue drafts              list waiting drafts (their text only in a real terminal)
//   queue post <repo>#<n>     owner only, in a real terminal: show the draft, ask, post it
//   queue serve               start each repo's "claude remote-control" server if it is not running
//   queue hook | show-draft   Claude Code hooks, for the sessions started above
// Repos: ~/.config/agent-queue.json  {"repos": {"<name>": "<folder of the clone>"}}
const { execFileSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path'), readline = require('readline');
const { classify, post, hash } = require('./review');

const REQUEST = /^queue review ([\w.-]+)#([1-9]\d*)$/; // the only command a phone session may run

const run = (cmd, args, opts) => execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 32 << 20, stdio: ['ignore', 'pipe', 'pipe'], ...opts });
const gh = (...args) => run('gh', args);
const home = (...p) => path.join(os.homedir(), ...p);
const state = (...p) => home('.claude', 'review-drafts', ...p);
const readOr = (file, fallback) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return fallback; throw e; }
};
const save = (file, data) => {
  fs.mkdirSync(state(), { recursive: true, mode: 0o700 });
  fs.writeFileSync(state(file), JSON.stringify(data));
  return state(file);
};

const repos = () => readOr(home('.config', 'agent-queue.json'), {}).repos || {};

function folderOf(name) {
  const [key, folder] = Object.entries(repos()).find(([k]) => k.toLowerCase() === name.toLowerCase()) || [];
  if (!key) throw new Error(`unknown repo "${name}": add it to ~/.config/agent-queue.json`);
  return { name: key, folder };
}

// hc names: a-z 0-9 - _, at most 32.
const termName = (...parts) => parts.join('-').toLowerCase().replace(/[^a-z0-9_-]/g, '-').slice(0, 32);

// live terminals: name -> the agent running in it
const liveTerms = sh => {
  const list = JSON.parse(sh('hc', ['ls', '--json']));
  return new Map((Array.isArray(list) ? list : list.terminals).map(t => [t.name, t.agent]));
};

// The id of the Herdr space named after the repo. It can only be asked while the window is open,
// so the last answer is kept for requests made with nobody at the Mac.
function spaceOf(name, sh) {
  const known = readOr(state('spaces.json'), {});
  try {
    const space = JSON.parse(sh('herdr-app', ['ls'])).spaces.find(s => !s.machine && s.name === name);
    if (space && known[name] !== space.id) save('spaces.json', { ...known, [name]: space.id });
    return space?.id;
  } catch { return known[name]; }
}

// Its own terminal and, with a space, its own tab. No parent, so it outlives the session that asked.
function open(term, repo, folder, argv, sh) {
  const space = spaceOf(repo, sh);
  if (!space) console.error(`No Herdr space named "${repo}": ${term} runs without a tab.`);
  sh('hc', ['run', '--bg', '--rm', '--no-notify', '--no-parent', '--outlive-parent', '--name', term, '--cwd', folder,
    ...(space ? ['--label', `herdr.space=${space}`] : []), '--', ...argv]);
}

// Settings for the sessions we start, kept outside the checkout: a server refuses new sessions once its file changes.
function settings(file, events, extra = {}) {
  const hooks = Object.fromEntries(Object.entries(events).map(([event, sub]) => [event,
    [{ matcher: '*', hooks: [{ type: 'command', command: `node "${__filename}" ${sub}`, onFailure: 'block' }] }]]));
  // --settings outranks the clone's own settings files, so they can't switch the hooks off.
  return save(file, { ...extra, disableAllHooks: false, hooks });
}

function review(spec, sh = run, api = gh) {
  const m = `queue review ${spec}`.match(REQUEST);
  if (!m) throw new Error('usage: queue review <repo>#<number>');
  const { name, folder } = folderOf(m[1]);
  const number = Number(m[2]);
  const full = JSON.parse(sh('gh', ['repo', 'view', '--json', 'nameWithOwner'], { cwd: folder })).nameWithOwner;
  const { head } = classify(api, full, number); // throws the refusal before anything is opened
  const pr = `${full}#${number}`;
  const title = `Review ${name} #${number}`;
  open(termName('rv', number, head.slice(0, 7), name), name, folder, [
    'env', `REVIEW_PIN=${pr}@${head}`,
    'claude', '--remote-control', title, '--settings', settings('review-settings.json', { UserPromptSubmit: 'show-draft' }),
    `Use the review-pr skill on ${pr}, at commit ${head} only. The owner asked for this review with "queue review": post nothing, show the reviews here and wait until the owner approves them in this session.`,
  ], sh);
  return `${title} opened at commit ${head.slice(0, 7)}. Follow it in Herdr or Remote Control.`;
}

function serve(sh = run) {
  const live = liveTerms(sh);
  const started = [];
  for (const [name, folder] of Object.entries(repos())) {
    try {
      const term = termName('rc', name);
      spaceOf(name, sh); // keeps the cached id fresh
      if (live.get(term) === 'claude') continue;
      // hc keeps a tabbed terminal across a restart and may bring it back as a bare shell: replace it.
      // kill reports "removed" as an error for an --rm terminal; if it really is still there, run fails on the name
      if (live.has(term)) try { sh('hc', ['kill', term]); } catch {}
      // Code mode off: the hook below only lets a plain Bash call through.
      const file = settings(`server-${term}.json`, { PreToolUse: 'hook', SessionStart: 'hook' },
        { env: { CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: '0' } });
      open(term, name, folder, ['claude', 'remote-control', '--name', `${name} reviews`, '--spawn', 'same-dir', '--settings', file], sh);
      started.push(name);
    } catch (e) { // one bad repo must not stop the other servers
      console.error(`${name}: ${(e.stderr || e.message).trim()}`);
    }
  }
  return started;
}

// The phone session only passes the request on: every tool but that one command is refused.
function hook({ hook_event_name: event, tool_name: tool, tool_input: input, cwd }) {
  if (event === 'SessionStart') {
    const name = Object.entries(repos()).find(([, folder]) => path.resolve(folder) === path.resolve(cwd))?.[0] || '<repo>';
    return { hookSpecificOutput: { hookEventName: event, additionalContext:
      `This session only passes PR review requests on. For "review #123", run exactly "queue review ${name}#123" with the Bash tool and report what it prints. ` +
      'Never read, fetch or review the PR yourself. Every other tool call is refused.' } };
  }
  const ok = event === 'PreToolUse' && tool === 'Bash' && REQUEST.test(input?.command);
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: ok ? 'allow' : 'deny',
    permissionDecisionReason: ok ? 'a review request' : 'this session only runs "queue review <repo>#<number>"' } };
}

// Typing "draft" in a review session shows it to the owner. The blocked prompt never reaches the model.
function showDraft({ prompt }, pin = process.env.REVIEW_PIN || '') {
  const m = pin.match(/^([\w.-]+)\/([\w.-]+)#(\d+)@([0-9a-f]{40})$/);
  if (!m || !/^\s*draft\s*$/i.test(prompt)) return null;
  let text = 'No draft yet.';
  try { text = printable(fs.readFileSync(state(`${m[1]}-${m[2]}-${m[3]}-${m[4].slice(0, 7)}`, 'draft.md'), 'utf8')); }
  catch (e) { if (e.code !== 'ENOENT') throw e; }
  return { decision: 'block', reason: text, hookSpecificOutput: { hookEventName: 'UserPromptSubmit', suppressOriginalPrompt: true } };
}

// Drafts not posted yet, newest first. An owner's PR has none: its reviews are shown in the review session.
function drafts() {
  let dirs = [];
  try { dirs = fs.readdirSync(state()); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  return dirs.map(d => state(d))
    .filter(dir => fs.existsSync(path.join(dir, 'draft.md')) && !fs.existsSync(path.join(dir, 'posted')))
    .map(dir => ({ ...readOr(path.join(dir, 'meta.json')), dir, at: fs.statSync(path.join(dir, 'draft.md')).mtimeMs }))
    .sort((a, b) => b.at - a.at);
}

// compose already strips C0; this covers a hand-edited file and the C1 range.
const printable = text => text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');

function list(tty = process.stdout.isTTY) {
  const out = drafts().map(d => {
    const line = `${d.repo}#${d.number} at ${d.head.slice(0, 7)}: ${path.join(d.dir, 'draft.md')}`;
    // A draft comes from the author's material, so a session (no terminal) gets the facts only.
    return tty ? `=== ${line}\n\n${printable(fs.readFileSync(path.join(d.dir, 'draft.md'), 'utf8'))}` : line;
  });
  return out.join('\n') || 'No waiting drafts.';
}

const ask = question => new Promise(resolve => {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  rl.on('close', () => resolve('')); // Ctrl+D means no
  rl.question(question, answer => { resolve(answer); rl.close(); });
});

async function publish(spec, { api = gh, tty = process.stdin.isTTY && process.stdout.isTTY, confirm = ask } = {}) {
  if (!tty) throw new Error('queue post is for the owner, in a terminal. A session posts with "review.js post <dir> <hash>" after approval.');
  const m = String(spec).match(/^([\w.-]+\/)?([\w.-]+)#(\d+)$/);
  if (!m) throw new Error('usage: queue post <repo>#<number>');
  const [, owner, name, number] = m;
  const found = drafts().filter(d => d.number === Number(number)
    && (owner ? d.repo.toLowerCase() === (owner + name).toLowerCase() : d.repo.split('/')[1].toLowerCase() === name.toLowerCase()));
  if (!found.length) throw new Error(`no waiting draft for ${spec}`);
  const { repo } = found[0];
  if (found.some(d => d.repo !== repo)) throw new Error('more than one owner has that repo name: write owner/repo#number');
  const current = JSON.parse(api('api', `repos/${repo}/pulls/${number}`)).head.sha;
  const draft = found.find(d => d.head === current);
  if (!draft) throw new Error(`not posted: the draft is for an older commit. Run: queue review ${spec}`);
  const body = fs.readFileSync(path.join(draft.dir, 'draft.md'), 'utf8');
  if (printable(body) !== body) throw new Error(`not posted: the draft has hidden control characters: ${path.join(draft.dir, 'draft.md')}`);
  console.log(body);
  if (!/^y(es)?$/i.test((await confirm(`Post this on ${repo}#${number}? [y/N] `)).trim())) return 'Not posted.';
  return post(api, draft.dir, hash(body)); // refuses if the file or the head changed while it was on screen
}

module.exports = { review, serve, hook, showDraft, list, publish, termName };

if (require.main === module) {
  const [command, arg] = process.argv.slice(2);
  const stdin = () => JSON.parse(fs.readFileSync(0, 'utf8'));
  (async () => {
    if (command === 'review') console.log(review(arg));
    else if (command === 'drafts') console.log(list());
    else if (command === 'post') console.log(await publish(arg));
    else if (command === 'serve') { for (const name of serve()) console.log(`started the server for ${name}`); }
    else if (command === 'hook') console.log(JSON.stringify(hook(stdin())));
    else if (command === 'show-draft') { const out = showDraft(stdin()); if (out) console.log(JSON.stringify(out)); }
    else throw new Error('usage: queue review <repo>#<n> | drafts | post <repo>#<n> | serve');
  })().catch(e => {
    console.error((e.stderr || e.message).trim());
    process.exit(command === 'hook' ? 2 : 1); // 2 blocks the tool call
  });
}
