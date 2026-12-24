// PreToolUse(Write): the first attempt to create a new code file is denied once, so delegating to agy is an explicit call.
const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
if (process.env.QUEUE_WORKER) process.exit(0); // nobody is there to tell
const { session_id, tool_input } = JSON.parse(fs.readFileSync(0, 'utf8'));
const file = path.resolve(tool_input.file_path);
const norm = p => path.resolve(p).replace(/\\/g, '/').toLowerCase() + '/';
// On macOS os.tmpdir() is under /var/folders (a link into /private), and the scratchpad is under /private/tmp.
const tmp = [os.tmpdir(), fs.realpathSync(os.tmpdir()), '/tmp', '/private/tmp'];
const skip = [...tmp, path.join(os.homedir(), '.claude')].some(d => norm(file).startsWith(norm(d)));
if (!skip && /\.(cs|py|js|ts|jsx|tsx|sh|ps1|sql|go|rs|service|timer)$/i.test(file) && !fs.existsSync(file)) {
  const mark = path.join(os.tmpdir(), 'agy-nudge-' + crypto.createHash('md5').update(session_id + file).digest('hex'));
  if (!fs.existsSync(mark)) {
    fs.writeFileSync(mark, '');
    console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
      permissionDecisionReason: 'New code file. Either delegate the draft to agy (antigravity skill), or tell the user "workers: none, <reason>" and retry this write; the retry will pass.' } }));
  }
}
