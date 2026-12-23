// PreToolUse(Bash) for queue workers only: no queue commands, no reviews or review requests,
// no status-label or urgent changes, no issue edits or closes (that covers the roadmaps).
// shortcut: guards against slips, like merge-gate; a script file or curl gets past it.
const path = require('path');
const { scan, unwrap } = require('../hooks/merge-gate');

const STATUS = /^(agent:|urgent$)/i;

function ghProblem(args, stdin) {
  const a = args.filter((x, i) => !/^(-R|--repo)/.test(x) && !/^(-R|--repo)$/.test(args[i - 1] ?? ''));
  const [group, action] = a;
  // Values of a flag: "--label x", "--label=x", "-l x", "-l=x" or "-lx".
  const values = flags => a.flatMap((x, i) => {
    const m = x.match(new RegExp(`^(?:(${flags})(?:=(.*))?$|(-[a-z])=?(.+))`));
    if (!m || (m[3] && !flags.split('|').includes(m[3]))) return [];
    return (m[2] ?? m[4] ?? a[i + 1] ?? '').split(',').map(v => v.trim());
  });
  const writing = /^(create|new|edit)$/.test(action);
  if (group === 'label' && /^(create|edit|delete|clone)$/.test(action)) return 'changing labels';
  if (group === 'issue' && /^(edit|close|reopen|delete|transfer|lock|unlock|pin|unpin|develop)$/.test(action)) return `gh issue ${action}`;
  if (group === 'pr' && action === 'review') return 'posting a review';
  if (group === 'pr' && writing && values('--add-reviewer|--reviewer|-r').length) return 'requesting a review';
  if (writing && values('--remove-label').length) return 'removing a label';
  if (writing && values('--add-label|--label|-l').some(v => STATUS.test(v))) return 'setting a status label';
  if (group !== 'api') return null;
  const text = [...a, ...stdin].join(' ');
  const writes = a.some(x => /^(-f|-F|--field|--raw-field|--input)/.test(x)) || /(^| )(-X|--method)[ =]?(POST|PATCH|PUT|DELETE)\b/i.test(text);
  if (!writes) return null;
  // For REST only the endpoint says what is written; a comment body may quote any URL.
  const url = endpoint(a.slice(1));
  const rest = url && !/graphql|\$/.test(url);
  const where = rest ? url.split('?')[0].replace(/(\/\.?)+(?=\/|$)/g, '') : text;
  if (/requested_reviewers|requestReviews|pulls\/\d+\/reviews|PullRequestReview/i.test(where)) return 'posting or requesting a review';
  if (/\/labels\b|LabelsToLabelable|LabelsFromLabelable|(create|update|delete)Label\b|(update|close|delete|reopen|transfer)Issue\b/i.test(where)) return 'changing labels or issues';
  if (/\/issues\/\d+(?!\d|\/(?![\s"']|$))/.test(where)) return 'editing an issue';
  const comment = rest && /\/comments(\/\d+)?\/?$/.test(where); // its body may talk about labels
  if (!comment && /(^| |\{|,)"?labels(\[\d*\])?"?\s*[=:]\s*(\[[^\]]*?)?["']?(agent:|urgent)/i.test(text) || /createIssue\b.*labelIds/is.test(text)) return 'setting a status label';
  if (rest && /\/issues\/?$/.test(where) && a.some(x => /^--input(=|$)/.test(x))) return 'creating an issue from a file, which could set labels';
  return null;
}

// The path "gh api" was given: its first argument that is neither a flag nor a flag's value.
function endpoint(args) {
  for (let i = 0; i < args.length; i++) {
    if (/^(-[fFHXqtp]|--(field|raw-field|header|method|jq|template|input|hostname|cache|preview))$/.test(args[i])) i++;
    else if (!args[i].startsWith('-')) return args[i];
  }
  return null;
}

// What this command does that a worker may not, or null.
function problem(command) {
  let piped = [];
  for (const item of scan(command).out) {
    if (item === '(' || item === ')') continue;
    const a = unwrap(item.words);
    const name = path.basename(a.shift() ?? '');
    const input = [...piped, ...item.stdin];
    piped = item.pipe ? input : [];
    let why = null;
    if (name === 'queue' || name === 'queue.js' || (/^(node|bun)$/.test(name) && a.some(x => path.basename(x) === 'queue.js'))) why = 'queue commands';
    else if (/^(ba|z|da)?sh$/.test(name)) {
      const c = a.findIndex(x => /^-[A-Za-z]*c/.test(x));
      for (const text of c >= 0 ? [a[c + 1] ?? ''] : a.every(x => x.startsWith('-')) ? input : []) why ||= problem(text);
    } else if (name === 'eval') why = problem(a.join(' '));
    else if (name === 'gh') why = ghProblem(a, input);
    if (why) return why;
  }
  return null;
}

module.exports = { problem };

if (require.main === module) {
  let why;
  try { why = problem(JSON.parse(require('fs').readFileSync(0, 'utf8')).tool_input.command); }
  catch (e) { why = `a command this check cannot read (${e.message.split('\n')[0]})`; }
  if (why) {
    console.error(`Blocked for queue workers: ${why}. That is the owner's or the queue script's job.`);
    process.exit(2);
  }
}
