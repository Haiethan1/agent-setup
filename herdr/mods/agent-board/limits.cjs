// Run by the agent-board mod: node limits.cjs [geminiUsed5h geminiReset5hSec]
// Prints {claude, pace} as JSON. Claude limits use the AI dashboard's "freshest reading" rule
// (C:/Users/ethan/Coding/ai-dashboard/src/claude.js): newest window first, then highest usage.
const fs = require("fs"), path = require("path"), os = require("os");
const base = process.env.AI_DASH_DATA || path.join(os.homedir(), ".ai-dashboard");
const now = Date.now();
const MAX_AGE = 8 * 86400e3;
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return null; } };

// Candidates: each status line's file, plus the dashboard's account-wide usage-API cache.
const cands = [];
try {
  for (const f of fs.readdirSync(path.join(base, "claude-limits"))) {
    if (!f.endsWith(".json")) continue;
    const j = readJson(path.join(base, "claude-limits", f));
    if (j && j.rate_limits && now - j.written_at <= MAX_AGE) cands.push({ at: j.written_at, w: j.rate_limits });
  }
} catch {}
// On Windows, sessions on the Mac mini count too: it writes the same files, and limits are account-wide.
// shortcut: one hardcoded machine, loop over `hc machine ls` if another one runs Claude.
if (process.platform === "win32") try {
  const out = require("child_process").execFileSync("hc", ["exec", "--on", "macmini",
    'cd ~/.ai-dashboard/claude-limits && for f in $(ls -t | grep "json$" | head -20); do cat "$f"; echo; done'],
    { encoding: "utf8", timeout: 5000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
  for (const line of out.split("\n")) {
    let j = null;
    try { j = JSON.parse(line); } catch {}
    if (j && j.rate_limits && now - j.written_at <= MAX_AGE) cands.push({ at: j.written_at, w: j.rate_limits });
  }
} catch {} // Mac asleep or unreachable: local readings only
const api = readJson(path.join(base, "state", "claude-api-limits.json"));
if (api && api.windows && now - api.fetched_at <= MAX_AGE) cands.push({ at: api.fetched_at, w: api.windows });

const claude = {};
for (const name of ["five_hour", "seven_day"]) {
  let cur = null;
  for (const c of cands) {
    const w = c.w[name];
    if (!w || typeof w.used_percentage !== "number" || w.resets_at * 1000 <= now) continue;
    const rm = Math.round(w.resets_at / 60), cm = cur && Math.round(cur.resets_at / 60);
    if (!cur || rm > cm || (rm === cm && w.used_percentage > cur.used) || (rm === cm && w.used_percentage === cur.used && c.at > cur.at))
      cur = { used: w.used_percentage, resets_at: w.resets_at, at: c.at };
  }
  if (cur) claude[name] = cur;
}

// Pace: from the last 90 minutes of samples in the current 5-hour window, when will it reach 100%?
let samples = [];
try {
  const txt = fs.readFileSync(path.join(base, "limit-samples.jsonl"), "utf8");
  for (const line of txt.slice(-400000).split("\n")) {
    if (!line) continue;
    try { const s = JSON.parse(line); if (s.window === "five_hour" && now - s.ts <= 90 * 60e3) samples.push(s); } catch {}
  }
} catch {}
function pace(provider, cur) {
  if (!cur) return null;
  const pts = samples.filter((s) => s.provider === provider && Math.abs(s.resets_at - cur.resets_at) <= 120 && typeof s.used === "number");
  pts.push({ ts: now, used: cur.used });
  let old = pts[0];
  for (const p of pts) if (p.ts < old.ts) old = p;
  const span = now - old.ts, delta = cur.used - old.used;
  if (span < 15 * 60e3 || delta < 2) return null;
  const eta = now + ((100 - cur.used) / delta) * span;
  return eta < cur.resets_at * 1000 ? Math.round(eta) : null;
}
const gUsed = Number(process.argv[2]), gReset = Number(process.argv[3]);
const gem = Number.isFinite(gUsed) && Number.isFinite(gReset) && gReset > 0 ? { used: gUsed, resets_at: gReset } : null;
process.stdout.write(JSON.stringify({ claude: Object.keys(claude).length ? claude : null, pace: { claude: pace("claude", claude.five_hour), gemini: pace("gemini", gem) } }));
