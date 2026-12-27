// Messages to the owner (#11). They hold only a repo, issue number and status.
const { execFileSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');

// A secret: workers can neither read nor write it (see guarded() in workers.js).
const webhookFile = (home = os.homedir()) => path.join(home, '.claude', 'queue', 'discord-webhook');

function mac(text, run = execFileSync) {
  try { run('/usr/bin/osascript', ['-e', 'on run argv', '-e', 'display notification (item 1 of argv) with title "Queue"', '-e', 'end run', text], { stdio: 'ignore', timeout: 10000 }); }
  catch { /* a notification is never worth failing over */ }
}

const refused = file => console.error(`Discord did not accept the address in ${file}: phone messages are not arriving`);

// Do not trust an error response to fit in memory, or to describe a message error.
async function badMessage(reply) {
  try {
    const reader = reply.body.getReader(), chunks = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 65536) { reader.cancel().catch(() => {}); return false; }
      chunks.push(value);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    // Newer API versions put the same field names under "errors".
    return body !== null && typeof body === 'object' && !Array.isArray(body) &&
      (body.code === 50006 || ['content', 'embeds'].some(key => Object.hasOwn(body, key) || Object.hasOwn(body.errors ?? {}, key)));
  } catch { return false; }
}

// Returns the messages still to send, so they survive an outage. With no webhook set up there is only the Mac.
async function discord(texts, { file = webhookFile(), post = fetch, log = () => {} } = {}) {
  let url;
  try { url = fs.readFileSync(file, 'utf8').trim(); }
  catch (e) { return e.code === 'ENOENT' ? [] : texts; } // there but unreadable: keep them
  if (!url.startsWith('https://discord.com/api/webhooks/')) { refused(file); return texts; }
  for (let i = 0; i < texts.length; i++) {
    try {
      const reply = await post(url, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: texts[i], allowed_mentions: { parse: [] } }), signal: AbortSignal.timeout(10000) });
      if (!reply.ok) {
        if (reply.status === 400) {
          if (await badMessage(reply)) {
            const reason = `Discord rejected a message (HTTP 400); dropped: ${texts[i].split(/\r?\n/, 1)[0].slice(0, 300)}`;
            console.error(reason);
            try { log({ result: 'dropped', reason }); } catch { /* still dropped: keeping it would block the rest */ }
            continue;
          }
          refused(file);
        }
        if ([401, 403, 404].includes(reply.status)) refused(file);
        return texts.slice(i);
      }
    } catch { return texts.slice(i); }
  }
  return [];
}

module.exports = { webhookFile, mac, discord };
