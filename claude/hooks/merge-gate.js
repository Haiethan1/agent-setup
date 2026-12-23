// PreToolUse(Bash): blocks every direct "gh pr merge" (agents merge with queue merge, which checks first),
// and blocks any "git push" that would change the remote branch main.
// Guards against slips, not tampering.
// shortcut: misses commands held in variables, aliases, base64, scripts on disk and remote.*.push / push.default=matching config;
// use server-side branch protection if that matters.
// Also misses commands typed into a running terminal with "hc send" or "hc keys".
const { execFileSync } = require('child_process');
const path = require('path');

// Splits shell text into simple commands { words, stdin, pipe }, with '(' ')' around subshells and substitutions.
function scan(s, i = 0, close) {
  const out = [], pending = [];
  let words = [], stdin = [], word = null, redirect = null, quoted = false;
  const add = t => { word = (word ?? '') + t; };
  const nest = (from, end) => { const r = scan(s, from, end); out.push('(', ...r.out, ')'); return r.i; };
  const arithmetic = from => { // skipped, so "<<" in it is not read as a heredoc
    for (let j = from, depth = 0; j < s.length; j++) {
      if (s[j] === '(') depth++;
      else if (s[j] === ')' && !--depth) return j;
    }
    throw new Error('unbalanced "(("');
  };
  const substitution = () => { // at "$(" or a backtick; returns the index of its last character
    if (s.startsWith('$((', i)) return arithmetic(i + 1);
    add('$()');
    return (s[i] === '$' ? nest(i + 2, ')') : nest(i + 1, '`')) - 1;
  };
  const flush = () => {
    if (word === null) return;
    if (redirect === '<<' || redirect === '<<-') pending.push({ delim: word, tabs: redirect === '<<-', quoted, stdin });
    else if (redirect === '<<<') stdin.push(word);
    else if (!redirect) words.push(word);
    word = redirect = null;
    quoted = false;
  };
  const end = pipe => {
    flush();
    if (words.length) out.push({ words, stdin, pipe });
    words = []; stdin = [];
  };
  const heredocs = () => { // at a newline; returns the index of the last character consumed
    let j = i + 1;
    for (const h of pending.splice(0)) {
      const body = [];
      while (j < s.length) {
        const nl = s.indexOf('\n', j), stop = nl < 0 ? s.length : nl;
        const raw = s.slice(j, stop), line = h.tabs ? raw.replace(/^\t+/, '') : raw;
        if (line === h.delim) { j = stop + 1; break; }
        if (close === ')' && line.startsWith(h.delim + ')')) { j += raw.indexOf(')'); break; }
        body.push(line);
        j = stop + 1;
      }
      const text = body.join('\n');
      h.stdin.push(text);
      if (!h.quoted) for (const m of text.matchAll(/(?<!\\)\$\((?!\()/g)) out.push('(', ...scan(text, m.index + 2, ')').out, ')');
    }
    return j - 1;
  };

  for (; i < s.length; i++) {
    const c = s[i];
    if (c === close) { end(); return { out, i: i + 1 }; }
    if (c === '\\') { if (s[++i] !== '\n') { add(s[i] ?? ''); quoted = true; } }
    else if (c === "'") {
      const j = s.indexOf("'", i + 1);
      if (j < 0) throw new Error('unterminated quote');
      add(s.slice(i + 1, j)); quoted = true; i = j;
    } else if (c === '"') {
      add(''); quoted = true;
      for (i++; s[i] !== '"'; i++) {
        if (i >= s.length) throw new Error('unterminated quote');
        if (s[i] === '\\' && '$`"\\\n'.includes(s[i + 1])) { if (s[++i] !== '\n') add(s[i]); }
        else if (s.startsWith('$(', i) || s[i] === '`') i = substitution();
        else add(s[i]);
      }
    } else if (s.startsWith('$(', i) || c === '`') i = substitution();
    else if (c === '$' && s[i + 1] === "'") { // $'...' allows \' inside
      const m = /^\$'((?:[^'\\]|\\[^])*)'/.exec(s.slice(i));
      if (!m) throw new Error('unterminated quote');
      add(m[1].replace(/\\([^])/g, '$1')); quoted = true; i += m[0].length - 1;
    }
    else if (c === '#' && word === null) { while (i + 1 < s.length && s[i + 1] !== '\n') i++; }
    else if (c === ' ' || c === '\t') flush();
    else if (c === '<' || c === '>' || (c === '&' && s[i + 1] === '>')) {
      if (/^\d+$/.test(word)) word = null;
      flush();
      if (s[i + 1] === '(') { add('$()'); i = nest(i + 2, ')') - 1; continue; }
      redirect = s.slice(i).match(/^(<<<|<<-|<<|<&|<>|<|&>>|&>|>>|>&|>\||>)/)[0];
      i += redirect.length - 1;
    } else if (c === '(') {
      const math = s[i + 1] === '(' && word === null;
      end();
      i = math ? arithmetic(i) : nest(i + 1, ')') - 1;
    } else if (';&|\n)'.includes(c)) {
      const pipe = c === '|' && s[i + 1] !== '|' && s[i - 1] !== '|';
      end(pipe);
      if (c === '\n') i = heredocs();
      else if (pipe && s[i + 1] === '&') i++;
    } else add(c);
  }
  if (close) throw new Error('unterminated substitution or subshell');
  end();
  return { out, i };
}

const KEYWORD = /^(if|then|elif|else|do|while|until|!|\{|\})$/;
// Wrapper commands, each with the options that take a separate value.
const WRAPPERS = {
  rtk: /^$/, command: /^$/, nohup: /^$/, exec: /^-a$/, time: /^(-[of]|--output|--format)$/,
  timeout: /^(-[ks]|--kill-after|--signal)$/, gtimeout: /^(-[ks]|--kill-after|--signal)$/,
  nice: /^(-n|--adjustment)$/, caffeinate: /^-[tw]$/, env: /^(-[uCPS]|--unset|--chdir)$/,
  xargs: /^(-[nIPsELda]|--max-args|--max-procs|--arg-file|--delimiter)$/,
  sudo: /^(-[A-Za-z]*[ugpCDhrtUT]|--user|--group|--prompt|--chdir|--host|--role|--type)$/,
};

// "hc run"/"hc exec" options that take a separate value.
const HC_VALUE = /^--(cwd|env|on|timeout|name|label|parent)$/;

// Strips "hc [globals] run|exec [options]" from a, noting on it the folder the command runs in.
function unwrapHc(a) {
  let k = 1;
  while (a[k]?.startsWith('-')) k++;
  if (!/^(run|exec)$/.test(a[k])) return false;
  a.splice(0, k + 1);
  a.hc = true;
  while (a[0]?.startsWith('-')) {
    const flag = a.shift();
    if (flag === '--') break;
    const eq = flag.indexOf('='), key = eq < 0 ? flag : flag.slice(0, eq);
    if (!HC_VALUE.test(key)) continue;
    const value = eq < 0 ? a.shift() : flag.slice(eq + 1);
    if (key === '--cwd') a.dir = a.dir === undefined ? value : into(a.dir, value); // a nested hc starts in the outer one's folder
    if (key === '--on') a.remote = true;
  }
  // A lone plain word ("sh") stays as it is, so it still reads what is piped in.
  if (a.length === 1 && /[^\w./-]/.test(a[0])) a.splice(0, 1, 'sh', '-c', a[0]); // hc runs a lone argument as shell text
  return true;
}

function unwrap(words) {
  const a = [...words];
  while (a.length) {
    const name = path.basename(a[0]);
    if (/^\w+\+?=/.test(a[0]) || KEYWORD.test(a[0])) a.shift();
    else if (name === 'hc' && unwrapHc(a)) continue;
    else if (Object.hasOwn(WRAPPERS, name)) {
      a.shift();
      if (name === 'rtk' && /^(bypass|proxy)$/.test(a[0])) a.shift();
      while (a[0]?.startsWith('-')) {
        const flag = a.shift();
        if (flag === '--') break;
        if (WRAPPERS[name].test(flag)) a.shift();
      }
      if (/^g?timeout$/.test(name)) a.shift();
    } else break;
  }
  return a;
}

const home = p => p.replace(/^~(?=\/|$)/, () => require('os').homedir());

// The folder "to" names, seen from the folder "from".
const into = (from, to) => path.isAbsolute(home(to)) ? home(to) : path.join(from ?? '.', home(to));

function ghEvent(args, stdin) {
  const rest = [];
  for (let k = 0; k < args.length; k++) {
    const m = args[k].match(/^(?:-R|--repo)(?:=?(.+))?$/);
    if (m) { if (!m[1]) k++; }
    else rest.push(args[k]);
  }
  if (rest[0] === 'pr' && rest[1] === 'merge') return { type: 'merge' };
  if (rest[0] !== 'api') return null;
  const text = [...rest, ...stdin].join(' ');
  const put = /(^| )(-X|--method)[ =]?PUT\b/i.test(text) && /pulls\/[^/ ]+\/merge\b/.test(text);
  return put || text.includes('mergePullRequest') ? { type: 'api' } : null;
}

// What the command would do: merges, API merges and pushes, in order.
function walk(command, state = {}, events = []) {
  const stack = [];
  let piped = [];
  for (const item of scan(command).out) {
    if (item === '(') { stack.push(state); state = { ...state }; continue; }
    if (item === ')') { state = stack.pop(); continue; }
    const a = unwrap(item.words);
    const outer = a.hc && { dir: state.dir, remote: state.remote }; // what hc changes ends with its command
    if (a.dir !== undefined) state.dir = into(state.dir, a.dir);
    if (a.remote) state.remote = true;
    const name = path.basename(a.shift() ?? '');
    const input = [...piped, ...item.stdin];
    piped = item.pipe ? input : [];
    if (name === 'popd' || (name === 'cd' && a[0] === '-')) {
      [state.dir, state.prev] = [state.prev, state.dir];
    } else if (name === 'cd' || name === 'pushd') {
      state.prev = state.dir;
      state.dir = into(state.dir, a.filter(x => !/^-./.test(x))[0] ?? '~');
    } else if (/^(ba|z|da)?sh$/.test(name)) {
      let inline = false;
      while (/^[-+]./.test(a[0])) {
        const flag = a.shift();
        if (/^-[A-Za-z]*c/.test(flag)) inline = true;
        if (/^[-+][A-Za-z]*[oO]$/.test(flag)) a.shift();
      }
      if (inline) walk(a[0] ?? '', { ...state }, events);
      else if (!a.length) for (const text of input) walk(text, { ...state }, events);
    } else if (name === 'eval') {
      walk(a.join(' '), state, events);
    } else if (name === 'gh') {
      const event = ghEvent(a, input);
      if (event) events.push(event);
    } else if (name === 'git') {
      const opts = [];
      while (a[0]?.startsWith('-')) {
        const flag = a.shift();
        if (/^(-C|-c|--git-dir|--work-tree|--namespace)$/.test(flag)) opts.push(flag, home(a.shift() ?? ''));
        else if (/^--(git-dir|work-tree)=/.test(flag)) opts.push(flag);
      }
      // Another machine's branch cannot be looked up: a folder that does not exist makes an implicit push blocked.
      const dir = state.remote ? '/dev/null/remote' : state.dir;
      const sub = a.shift(), where = { dir, opts };
      if (sub === 'push') {
        events.push({ type: 'push', args: a, opts, dir, switched: state.remote ? null : state.switched });
      } else if (sub === 'checkout' || sub === 'switch') {
        const create = a.findIndex(x => /^(-[bBcC]|--create|--force-create|--orphan)$/.test(x));
        const rest = a.filter(x => x === '-' || !x.startsWith('-'));
        const track = a.some(x => /^(-t|--track)$/.test(x));
        if (create >= 0) state.switched = { where, branch: a[create + 1] };
        else if (track && rest.length === 1) state.switched = { where, branch: rest[0].replace(/^[^/]*\//, '') };
        else if (rest.length === 1 && !a.includes('--'))
          state.switched = { where, branch: rest[0], unsure: sub === 'checkout' && rest[0] !== 'main' };
      } else if (sub === 'branch' && /^-[mM]$/.test(a[0]) && a.length === 2) {
        state.switched = { where, branch: a[1] };
      }
    }
    if (outer) Object.assign(state, outer);
  }
  return events;
}

const merges = command => walk(command).filter(e => e.type === 'merge');

// True if this push would create, update or delete the remote branch main. Throws if that cannot be told.
function pushesMain({ args, opts, dir, switched }, cwd) {
  const positional = [];
  let tags = false;
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (/^--(all|branches|mirror)$/.test(a)) return true;
    if (a === '--tags') tags = true;
    if (/^(-[A-Za-z]*o|--push-option|--repo|--receive-pack|--exec)$/.test(a)) k++;
    else if (!a.startsWith('-')) positional.push(a);
  }
  const gitAt = (at, ...rest) => {
    try {
      return execFileSync('git', [...at.opts, ...rest], { cwd: path.resolve(cwd, at.dir || '.'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch { return ''; }
  };
  const git = (...rest) => gitAt({ dir, opts }, ...rest);
  const top = at => gitAt(at, 'rev-parse', '--show-toplevel');
  if (switched && top(switched.where) !== top({ dir, opts })) switched = null; // that checkout was in another folder
  // Where the current branch goes: its name and its @{push} branch.
  const current = () => {
    let name = switched?.branch;
    if (name && /^-$|[$`]/.test(name)) throw new Error('cannot tell which branch it would push');
    if (name && switched.unsure && !git('rev-parse', '--verify', '-q', `refs/heads/${name}`)) name = null; // "git checkout <file>"
    name ||= git('symbolic-ref', '--short', '-q', 'HEAD');
    if (!name) throw new Error('cannot tell which branch it would push');
    return { name, push: git('rev-parse', '--abbrev-ref', `${name}@{push}`).replace(/^[^/]*\//, '') };
  };
  const specs = positional.slice(1);
  if (!specs.length) {
    if (tags) return false;
    const { name, push } = current();
    return (push || name) === 'main';
  }
  for (let k = 0; k < specs.length; k++) {
    if (specs[k] === 'tag') { k++; continue; }
    const spec = specs[k].replace(/^\+/, '');
    if (spec === ':') return true;
    const dst = spec.slice(spec.lastIndexOf(':') + 1);
    if (dst === 'HEAD' || dst === '@') {
      const { name, push } = current();
      if (name === 'main' || push === 'main') return true;
    } else if (/[$`]/.test(dst)) {
      throw new Error(`cannot tell where "${dst}" points; write the branch name out`);
    } else if (dst.includes('*')) {
      const glob = new RegExp(`^${dst.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
      if (glob.test('refs/heads/main') || glob.test('main')) return true;
    } else if (/^((refs\/)?heads\/)?main$/.test(dst)) return true;
  }
  return false;
}

// The reviewer's last review comment, if any.
const latestReview = (comments, who) => comments.filter(c => c.viewerDidAuthor && c.body.startsWith(`## Automated review (${who}`)).pop();

// Why this head has not passed review, or null. The latest review per reviewer wins, and all its verdict lines must be ok. Used by queue merge.
function problem(comments, head, required = ['Claude', 'Gemini']) {
  // Others with write access can edit the owner's comments, even a review's heading away, so any edit counts.
  if (comments.some(c => c.viewerDidAuthor && c.includesCreatedEdit)) return 'a comment of yours on this PR was edited: read it, delete it, and review again';
  const bad = required.filter(who => {
    const last = latestReview(comments, who);
    const verdicts = last ? last.body.match(/^VERDICT: .*$/gm) : null;
    return !(last && last.body.includes(head.slice(0, 7)) && verdicts && verdicts.every(v => v.trim() === 'VERDICT: ok'));
  });
  return bad.length ? `no "VERDICT: ok" review of head ${head.slice(0, 7)} from: ${bad.join(', ')}` : null;
}

const mergeBlocked = 'Merge blocked: agents merge only with "queue merge <repo>#<number>" (ValorantApp and party-games). If it refuses, or the repo is not one of those, leave the PR open for the owner.';
const pushBlocked = why => `Push blocked: ${why}. Pushing to main is the owner's action; push a branch and open a PR instead.`;

// The message to block with, or null.
function check(command, cwd) {
  if (!/\bgh\b[^]*merge|\bgit\b[^]*push/.test(command.replace(/\\\n/g, ''))) return null;
  for (const event of walk(command)) {
    if (event.type !== 'push') return mergeBlocked;
    try {
      if (pushesMain(event, cwd)) return pushBlocked('this would change the remote branch main');
    } catch (e) {
      return pushBlocked(e.message.split('\n')[0]);
    }
  }
  return null;
}

module.exports = { merges, problem, latestReview, check, scan, unwrap };

if (require.main === module) {
  let why;
  try {
    const { tool_input, cwd } = JSON.parse(require('fs').readFileSync(0, 'utf8'));
    why = check(tool_input.command, cwd);
  } catch (e) {
    why = `Blocked: merge-gate could not check this command (${e.message.split('\n')[0]}).`;
  }
  if (why) {
    console.error(why);
    process.exit(2);
  }
}
