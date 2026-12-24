import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import {
  home,
  agents,
  terminals,
  spaces,
  focused,
  run,
  hc,
  exec,
  placement,
  theme,
  window,
  checking,
  appHome,
  notify,
} from "herdr";

const QUOTA_POLL_MS = 5 * 60 * 1000;
const TICK_MS = 60 * 1000;

function fmtClock(ms) {
  const d = new Date(ms);
  const h = d.getHours() % 12 || 12;
  return `${h}:${String(d.getMinutes()).padStart(2, "0")} ${d.getHours() >= 12 ? "PM" : "AM"}`;
}

function fmtTokens(n) {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${Math.round(n / 1e3)}K`;
  return String(n);
}

// Today's line from the AI dashboard's /api/summary (same cost formula as its tiles).
function parseSpend(summary) {
  const d = new Date();
  const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const day = summary?.history?.[key];
  if (!day) return { claudeCost: 0, geminiTokens: 0, geminiCost: 0 };
  const costOf = (u) => ["input", "cacheWrite", "cacheRead", "output"].reduce((s, k) => s + (u[`cost_${k}`] || 0), 0);
  let claudeCost = 0, geminiTokens = 0, geminiCost = 0;
  for (const u of Object.values(day.claude ?? {})) claudeCost += costOf(u);
  for (const u of Object.values(day.agy ?? {})) {
    geminiTokens += (u.input || 0) + (u.output || 0) + (u.thinking || 0);
    geminiCost += costOf(u);
  }
  return { claudeCost, geminiTokens, geminiCost };
}

function parseLimitsOut(stdout) {
  let j = null;
  try { j = JSON.parse(stdout); } catch { return null; }
  const one = (w, weekly) =>
    w ? { pct: Math.max(0, Math.min(100, Math.round(100 - w.used))), resetText: formatResetTime(new Date(w.resets_at * 1000).toISOString(), weekly) } : null;
  const c = j?.claude;
  const claude = c ? { fiveHour: one(c.five_hour, false), week: one(c.seven_day, true) } : null;
  return {
    claude: claude && (claude.fiveHour || claude.week) ? claude : null,
    claudeAt: c?.five_hour?.at ?? c?.seven_day?.at ?? null,
    pace: j?.pace ?? {},
  };
}


function parseCodexOutput(stdout) {
  let j = null;
  try { j = JSON.parse(stdout); } catch { return null; }
  const one = (mins, weekly) => {
    const w = j?.windows?.find((x) => x.windowDurationMins === mins);
    if (!w || typeof w.remaining !== "number") return null;
    const resetText = w.resetsAt ? formatResetTime(new Date(w.resetsAt * 1000).toISOString(), weekly) : "";
    return { pct: Math.max(0, Math.min(100, Math.round(w.remaining))), resetText };
  };
  const fiveHour = one(300, false);
  const week = one(10080, true);
  return fiveHour || week ? { fiveHour, week } : null;
}

const GROUPS = [
  { key: "blocked", label: "Needs you" },
  { key: "working", label: "Working" },
  { key: "done", label: "Done" },
  { key: "idle", label: "Idle" },
];

const GROUP_RANK = { blocked: 4, working: 3, done: 2, idle: 1 };
const STATUS_WORD = { blocked: "Needs you", working: "Working", done: "Done", idle: "Idle" };
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// Drops status glyphs, spinners, and separators an agent prepends to its terminal title.
const clean = (s) =>
  (s ?? "")
    .replace(
      /^(?:\[ [!.] \] |[✋⏳]\uFE0F?(?=\s)|(?!(?:\p{Emoji}\uFE0F|[#*]\u20E3))[^\p{L}\p{N}\p{Ps}\p{Pi}\p{Emoji_Presentation}])+/u,
      "",
    )
    .trim();

function withAlpha(color, aa) {
  if (typeof color !== "string" || !color.startsWith("#")) return color;
  if (color.length === 4) {
    const [, r, g, b] = color;
    return `#${r}${r}${g}${g}${b}${b}${aa}`;
  }
  if (color.length === 7) return `${color}${aa}`;
  if (color.length === 9) return `${color.slice(0, 7)}${aa}`;
  return color;
}

function duration(ms) {
  const m = Math.floor(Math.max(0, ms) / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

function normalizeStatus(raw, state) {
  if (raw === "blocked" || raw === "error") return "blocked";
  if (raw === "working") return "working";
  if (raw === "done") return "done";
  if (state && state !== "live") return "done";
  return "idle";
}

function formatResetTime(iso, isWeekly) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const h24 = d.getHours();
  const min = String(d.getMinutes()).padStart(2, "0");
  const ampm = h24 >= 12 ? "PM" : "AM";
  const h12 = h24 % 12 || 12;
  const timeStr = `${h12}:${min} ${ampm}`;
  const diffMs = d.getTime() - Date.now();
  if (!isWeekly || diffMs < 24 * 3600 * 1000) {
    return `resets ${timeStr}`;
  }
  if (diffMs < 7 * 24 * 3600 * 1000) {
    return `resets ${DAYS[d.getDay()]}`;
  }
  return `resets ${MONTHS[d.getMonth()]} ${d.getDate()}`;
}

function parseQuotaOutput(stdout) {
  const lines = (stdout ?? "")
    .split(/\r?\n/)
    .map((line) => line.split("\t").map((part) => part.trim()))
    .filter((parts) => parts.length >= 3);
  if (lines.length === 0) return null;

  const geminiLines = lines.filter((parts) => parts[0].toLowerCase().includes("gemini"));
  const pool = geminiLines.length > 0 ? geminiLines : lines;

  let fiveHour = null;
  let week = null;

  for (const parts of pool) {
    const label = parts[1].toLowerCase();
    const pctMatch = parts[2].match(/(\d+(?:\.\d+)?)\s*%/);
    if (!pctMatch) continue;
    const pct = Math.max(0, Math.min(100, Math.round(Number(pctMatch[1]))));
    const iso = parts[3] ?? "";

    if (!fiveHour && (label.includes("five hour") || label.includes("5 hour") || label.includes("5-hour"))) {
      fiveHour = { pct, resetText: formatResetTime(iso, false), resetSec: Math.round((Date.parse(iso) || 0) / 1000) };
    } else if (!week && label.includes("weekly")) {
      week = { pct, resetText: formatResetTime(iso, true) };
    }
  }

  if (!fiveHour && !week) return null;
  return { fiveHour, week };
}

function isSubAgentTerminal(t, agentByAddr, termByAddr) {
  if (!t?.parent) return false;
  if (agentByAddr.has(t.parent)) return true;
  const parentTerm = termByAddr.get(t.parent);
  if (parentTerm && (parentTerm.program?.agent || parentTerm.status != null)) return true;
  return Boolean(t.program?.agent || t.status != null || !parentTerm);
}

function meaningfulTitle(rawTitle, programName, address, programKey) {
  const live = clean(rawTitle);
  const withoutGlyph = (rawTitle ?? "").replace(/^[^\p{L}\p{N}~/]+/u, "");
  const isPath = /^[~/]|^[A-Za-z]:\\/.test(withoutGlyph);
  if (!live || live === address || live === programName || isPath || live.includes("@")) return "";
  if (programKey && live.toLowerCase() === programKey.toLowerCase()) return "";
  return live;
}

function terminalReportText(report) {
  if (!report) return "";
  if (typeof report === "string") return clean(report);
  if (typeof report === "object") return clean(report.message ?? report.text ?? report.title ?? "");
  return "";
}

function tileIcon(program, fallbackName, t) {
  const tileBg = program?.tile ?? t.raised;
  const glyphColor = program?.tile ? (program?.color ?? "#ffffff") : (program?.color ?? t.foreground);
  let inner = null;
  if (program?.icon) {
    inner = program.tint
      ? svg(program.icon).size(15).flex_none().text_color(glyphColor)
      : image(program.icon).w(16).h(16).flex_none();
  } else {
    const ch = (fallbackName || "A").slice(0, 1).toUpperCase();
    inner = div().text_size(12).font_bold().text_color(glyphColor).child(ch);
  }
  return div()
    .w(28)
    .h(28)
    .flex_none()
    .rounded(8)
    .bg(tileBg)
    .flex()
    .items_center()
    .justify_center()
    .child(inner);
}

export default class AgentBoard extends View {
  init(_props, cx) {
    this.quota = null;
    this.claude = null;
    this.claudeFetching = false;
    this.pace = {};
    this.spend = null;
    this.spendFetching = false;
    this.lastSpend = 0;
    this.quotaTask = null;
    this.quotaFetching = false;
    this.lastQuotaFetch = 0;
    this.codex = null;
    this.codexAt = null;
    this.codexFetching = false;
    this.spawningWorker = false;
    this.clearingFinished = false;

    try {
      this.changed = JSON.parse(localStorage.getItem("changed") ?? "{}");
    } catch {
      this.changed = {};
    }
    if (!this.changed || typeof this.changed !== "object" || Array.isArray(this.changed)) {
      this.changed = {};
    }

    if (!checking() && window()?.visible) {
      this.ensureQuotaPoll(cx);
    }
  }

  stopQuotaPoll() {
    if (this.quotaTask) {
      this.quotaTask.cancel();
      this.quotaTask = null;
    }
  }

  ensureQuotaPoll(cx) {
    if (checking() || !window()?.visible) return;
    if (!this.quotaTask || this.quotaTask.is_done()) {
      this.fetchClaude(cx);
      this.fetchSpend(cx);
      this.quotaTask = cx.timer.every(TICK_MS, (tickCx) => {
        if (!window()?.visible) {
          this.stopQuotaPoll();
          return;
        }
        this.fetchClaude(tickCx);
        if (Date.now() - (this.lastSpend ?? 0) >= QUOTA_POLL_MS) this.fetchSpend(tickCx);
      });
    }
  }

  fetchSpend(cx) {
    if (this.spendFetching || checking() || !window()?.visible) return;
    this.spendFetching = true;
    this.lastSpend = Date.now();
    cx.spawn(async (asyncCx) => {
      try {
        const res = await fetch("http://127.0.0.1:4317/api/summary");
        this.spend = res.ok ? parseSpend(await res.json()) : null;
      } catch {
        this.spend = null; // dashboard server not running: hide the line
      } finally {
        this.spendFetching = false;
        asyncCx.notify();
      }
    });
  }

  refreshNow(cx) {
    this.fetchClaude(cx);
    this.fetchQuota(cx);
    this.fetchCodex(cx);
    this.fetchSpend(cx);
    cx.notify();
  }

  fetchClaude(cx) {
    if (this.claudeFetching || checking() || !window()?.visible) return;
    this.claudeFetching = true;
    cx.spawn(async (asyncCx) => {
      try {
        const args = [`${appHome()}/mods/agent-board/limits.cjs`];
        const g = this.quota?.fiveHour;
        if (g && g.resetSec) args.push(String(100 - g.pct), String(g.resetSec));
        const res = await exec("node", args);
        const out = res.code === 0 ? parseLimitsOut(res.stdout) : null;
        this.claude = out?.claude ?? null;
        this.claudeAt = out?.claudeAt ?? null;
        this.pace = out?.pace ?? {};
      } catch {
        this.claude = null;
      } finally {
        this.claudeFetching = false;
        asyncCx.notify();
      }
    });
  }

  fetchQuota(cx) {
    if (this.quotaFetching || checking() || !window()?.visible) return;
    this.quotaFetching = true;
    this.lastQuotaFetch = Date.now();
    cx.spawn(async (asyncCx) => {
      try {
        const res = await exec("agy", ["usage"]);
        if (res.code === 0) {
          this.quota = parseQuotaOutput(res.stdout);
          this.geminiAt = this.quota ? Date.now() : null;
        } else {
          this.quota = null;
        }
      } catch {
        this.quota = null;
      } finally {
        this.quotaFetching = false;
        asyncCx.notify();
      }
    });
  }

  fetchCodex(cx) {
    if (this.codexFetching || checking() || !window()?.visible) return;
    this.codexFetching = true;
    cx.spawn(async (asyncCx) => {
      try {
        // Codex is only signed in on the Mac mini, so Windows asks it.
        // shortcut: one hardcoded machine, change it here and in limits.cjs if the Mac is replaced.
        const res = /^[A-Za-z]:/.test(home())
          ? await hc(["exec", "--on", "macmini", "node ~/.claude/skills/codex/scripts/codex-run.js quota --json"])
          : await exec("node", [`${home()}/.claude/skills/codex/scripts/codex-run.js`, "quota", "--json"]);
        this.codex = res.code === 0 ? parseCodexOutput(res.stdout) : null;
        this.codexAt = this.codex ? Date.now() : null;
      } catch {
        this.codex = null;
      } finally {
        this.codexFetching = false;
        asyncCx.notify();
      }
    });
  }

  trackSince(entries, now) {
    let dirty = false;
    for (const item of entries) {
      if (item.since != null) continue;
      const key = item.status === "done" ? "idle" : item.status;
      if (this.changed[item.address]?.s === key) continue;
      this.changed[item.address] = { s: key, at: now };
      dirty = true;
    }
    if (!dirty) return;
    const activeAddrs = new Set(entries.map((e) => e.address));
    for (const [k, v] of Object.entries(this.changed)) {
      if (!activeAddrs.has(k) && now - v.at > 30 * 86400000) delete this.changed[k];
    }
    localStorage.setItem("changed", JSON.stringify(this.changed));
  }

  effectiveSince(address, hostSince) {
    if (hostSince != null) return hostSince;
    return this.changed[address]?.at ?? null;
  }

  focusedCwd(allTerminals, allSpaces) {
    const focus = focused();
    if (focus?.cwd) return focus.cwd;
    if (focus?.terminal) {
      const term = allTerminals.find((t) => t.address === focus.terminal);
      if (term?.cwd) return term.cwd;
    }
    const activeSpace = allSpaces.find((s) => s.active);
    return activeSpace?.folder || null;
  }

  statusDot(t, status) {
    if (status === "working") {
      return svg("mods/agent-board/spinner.svg").size(11).flex_none().text_color(t.working).spin(900);
    }
    if (status === "blocked") {
      return div()
        .size(8)
        .flex_none()
        .rounded_full()
        .bg(t.blocked)
        .loop("opacity", { from: 0.4, to: 1, period: 1200 });
    }
    if (status === "done") {
      return div().size(8).flex_none().rounded_full().bg(t.done);
    }
    return div().size(8).flex_none().rounded_full().border(1.5).border_color(t.idle ?? t.dim);
  }

  iconButton(t, id, iconFile, label, onClick) {
    return div()
      .id(id)
      .w(26)
      .h(26)
      .flex_none()
      .rounded(7)
      .border(1)
      .border_color(t.border)
      .bg(t.surface)
      .flex()
      .items_center()
      .justify_center()
      .text_color(t.foreground)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .accessibility_label(label)
      .tooltip(label)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        onClick(cx);
      })
      .child(svg(`mods/agent-board/${iconFile}`).size(14).flex_none());
  }

  quotaColor(t, pct) {
    if (pct <= 15) return t.blocked;
    if (pct <= 35) return t.working;
    return t.done;
  }

  renderQuotaBar(t, title, info) {
    const color = this.quotaColor(t, info.pct);
    return v_flex()
      .flex_1()
      .min_w(0)
      .gap(4)
      .child(
        h_flex()
          .justify_between()
          .items_center()
          .gap(4)
          .text_size(11)
          .child(div().text_color(t.muted).truncate().child(title))
          .child(div().font_semibold().text_color(t.foreground).flex_none().child(`${info.pct}% left`)),
      )
      .child(
        h_flex()
          .w_full()
          .h(5)
          .rounded(3)
          .bg(t.border)
          .overflow_hidden()
          .when(info.pct > 0, (el) => el.child(div().h_full().w(`${info.pct}%`).rounded(3).bg(color))),
      )
      .when(Boolean(info.resetText), (el) =>
        el.child(div().text_size(10.5).text_color(t.dim).truncate().child(info.resetText)),
      );
  }

  // Every row is [content | 52px rail]. Only the rail shows while the drawer is collapsed,
  // so it holds icons and usage only; nothing in the content reaches into it.
  railRow(onRight, content, railEl) {
    const rail = div().w(52).flex_none().flex().items_center().justify_center().when(Boolean(railEl), (el) => el.child(railEl));
    const body = div().flex_1().min_w(0).child(content);
    return h_flex().w_full().items_center().children(onRight ? [body, rail] : [rail, body]);
  }

  renderProviderRow(t, onRight, name, info) {
    const { fiveHour, week } = info;
    const bars = h_flex()
      .min_w(0)
      .gap(12)
      .px(10)
      .py(8)
      .rounded(9)
      .bg(t.canvas)
      .when(Boolean(fiveHour), (el) => el.child(this.renderQuotaBar(t, `${name} · 5 hours`, fiveHour)))
      .when(Boolean(week), (el) => el.child(this.renderQuotaBar(t, `${name} · week`, week)));
    const lead = fiveHour ?? week;
    const color = this.quotaColor(t, lead.pct);
    const railUsage = v_flex()
      .items_center()
      .gap(2)
      .child(div().text_size(11).font_semibold().text_color(color).child(`${lead.pct}%`))
      .child(div().text_size(8.5).text_color(t.dim).child(name.toLowerCase()))
      .child(
        h_flex()
          .w(24)
          .h(3)
          .rounded(2)
          .bg(t.border)
          .overflow_hidden()
          .when(lead.pct > 0, (el) => el.child(div().h_full().w(`${lead.pct}%`).rounded(2).bg(color))),
      );
    const content = onRight ? div().pl(10).child(bars) : div().pr(10).child(bars);
    return this.railRow(onRight, content, railUsage);
  }

  renderQuotaSection(t, onRight) {
    const rows = [];
    if (this.claude) rows.push(this.renderProviderRow(t, onRight, "Claude", this.claude));
    if (this.quota) rows.push(this.renderProviderRow(t, onRight, "Gemini", this.quota));
    else rows.push(this.railRow(onRight, div().px(12).text_size(11).text_color(t.dim).child(this.quotaFetching ? "Gemini: checking…" : "Gemini: press refresh to check"), null));
    if (this.codex) rows.push(this.renderProviderRow(t, onRight, "Codex", this.codex));
    const now = Date.now();
    const ages = [];
    if (this.claude && this.claudeAt) ages.push(`Claude reading ${duration(now - this.claudeAt)} old`);
    if (this.quota && this.geminiAt) ages.push(`Gemini checked ${duration(now - this.geminiAt)} ago`);
    if (this.codex && this.codexAt) ages.push(`Codex checked ${duration(now - this.codexAt)} ago`);
    const notes = [];
    for (const [key, label] of [["claude", "Claude"], ["gemini", "Gemini"]]) {
      const eta = this.pace?.[key];
      if (eta && eta > now) notes.push(`At this pace, ${label}'s 5-hour limit runs out ~${fmtClock(eta)}`);
    }
    let spendText = null;
    if (this.spend && (this.spend.claudeCost > 0 || this.spend.geminiTokens > 0)) {
      const parts = [];
      if (this.spend.claudeCost > 0) parts.push(`Claude ≈ $${this.spend.claudeCost.toFixed(2)}`);
      if (this.spend.geminiCost > 0) parts.push(`Gemini ≈ $${this.spend.geminiCost.toFixed(2)}`);
      else if (this.spend.geminiTokens > 0) parts.push(`Gemini ${fmtTokens(this.spend.geminiTokens)} tokens`);
      spendText = `Today · ${parts.join(" · ")}`;
    }
    return v_flex()
      .pb(8)
      .gap(6)
      .children(rows)
      .children(notes.map((n) => this.railRow(onRight, div().px(12).text_size(11).font_semibold().text_color(t.working).child(n), null)))
      .when(Boolean(spendText), (el) =>
        el.child(this.railRow(onRight, div().px(12).text_size(11).text_color(t.muted).child(spendText), null)),
      )
      .when(ages.length > 0, (el) =>
        el.child(this.railRow(onRight, div().px(12).text_size(10.5).text_color(t.dim).child(ages.join(" · ")), null)),
      );
  }

  renderRow(t, item, onRight, now) {
    const { address, status, program, programName, where, what, since, isSub, live, focused: isFocused } = item;
    const isBlocked = status === "blocked";
    const statusColor = t[status] ?? t.dim;
    const when = this.effectiveSince(address, since);
    const elapsedText =
      when != null ? `${duration(now - when)}${status === "done" ? " ago" : ""}` : null;

    const buttons = h_flex()
      .flex_none()
      .gap(4)
      .items_center()
      .child(
        isSub && status === "done"
          ? this.iconButton(t, `read-${address}`, "read.svg", "Read its result", () =>
              run("terminal.peek", { terminal: address }),
            )
          : this.iconButton(t, `peek-${address}`, "peek.svg", "Peek at its screen", () =>
              run("terminal.peek", { terminal: address }),
            ),
      )
      .when(live, (el) =>
        el.child(
          this.iconButton(t, `goto-${address}`, "goto.svg", "Go to it", () =>
            run("agent.focus", { terminal: address }),
          ),
        ),
      )
      .when(isSub && live, (el) =>
        el.child(
          this.iconButton(t, `stop-${address}`, "stop.svg", "Stop sub-agent", () =>
            run("terminal.kill", { terminal: address }),
          ),
        ),
      )
      .when(isSub && !live, (el) =>
        el.child(
          this.iconButton(t, `clear-${address}`, "clear.svg", "Remove finished sub-agent", (btnCx) => {
            btnCx.spawn(async (asyncCx) => {
              await hc(["rm", address]);
              asyncCx.notify();
            });
          }),
        ),
      );

    const textBlock = v_flex()
      .flex_1()
      .min_w(0)
      .gap(2)
      .child(
        h_flex()
          .gap(6)
          .items_baseline()
          .child(div().text_size(13).font_semibold().text_color(t.foreground).flex_none().child(programName))
          .when(Boolean(where), (el) =>
            el.child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.muted).child(where)),
          ),
      )
      .when(Boolean(what), (el) =>
        el.child(div().text_size(12).text_color(t.foreground).truncate().child(what)),
      )
      .child(
        h_flex()
          .gap(8)
          .items_center()
          .text_size(11)
          .child(
            h_flex()
              .gap(5)
              .items_center()
              .font_semibold()
              .text_color(statusColor)
              .child(div().size(6).rounded_full().bg(statusColor))
              .child(STATUS_WORD[status] ?? status),
          )
          .when(Boolean(elapsedText), (el) => el.child(div().text_color(t.dim).child(elapsedText))),
      );

    // Status indicator + program tile sit on the edge side so they stay visible in the 52px peek strip.
    const edgeCluster = h_flex()
      .flex_none()
      .gap(6)
      .items_center()
      .children(
        onRight
          ? [div().w(12).flex().items_center().justify_center().child(this.statusDot(t, status)), tileIcon(program, programName, t)]
          : [tileIcon(program, programName, t), div().w(12).flex().items_center().justify_center().child(this.statusDot(t, status))],
      );

    const rowBg = isBlocked
      ? withAlpha(t.blocked, "18")
      : isFocused
        ? t.selected
        : null;
    const rowHoverBg = isBlocked ? withAlpha(t.blocked, "26") : t.hover;

    const content = h_flex()
      .id(`row-${address}`)
      .py(8)
      .px(10)
      .gap(8)
      .items_center()
      .rounded(10)
      .when(onRight, (el) => el.ml(4))
      .when(!onRight, (el) => el.mr(4))
      .when(isSub && onRight, (el) => el.ml(22).border_l(2).border_color(t.border).rounded_l(0))
      .when(isSub && !onRight, (el) => el.mr(22).border_r(2).border_color(t.border).rounded_r(0))
      .when(Boolean(rowBg), (el) => el.bg(rowBg))
      .cursor_pointer()
      .hover((s) => s.bg(rowHoverBg))
      .on_click(() => {
        if (live) {
          run("agent.focus", { terminal: address });
        } else {
          run("terminal.peek", { terminal: address });
        }
      })
      .children(onRight ? [textBlock, buttons] : [buttons, textBlock]);
    return this.railRow(onRight, content, edgeCluster);
  }

  collectTree(allTerminals, parentAddr, agentByAddr, termByAddr, depth = 1) {
    const kids = allTerminals.filter((k) => k.parent === parentAddr);
    const out = [];
    for (const k of kids) {
      if (!isSubAgentTerminal(k, agentByAddr, termByAddr)) continue;
      out.push({ terminal: k, depth });
      out.push(...this.collectTree(allTerminals, k.address, agentByAddr, termByAddr, depth + 1));
    }
    return out;
  }

  buildItemFromAgent(a, termByAddr) {
    const t = termByAddr.get(a.address);
    const status = normalizeStatus(a.status, t?.state ?? "live");
    const programName = a.program?.name || a.app || "Agent";
    const machine = a.address.includes("/") ? a.address.split("/")[0] : null;
    const where = a.space_name || machine || "";
    const what =
      meaningfulTitle(a.title, programName, a.address, a.program?.key) ||
      (a.pane_name ?? "") ||
      (!/^\d+$/.test(a.tab_name ?? "") ? a.tab_name : "") ||
      "";
    return {
      address: a.address,
      status,
      program: a.program,
      programName,
      where,
      what,
      since: a.since ?? t?.since ?? null,
      seq: a.seq ?? 0,
      focused: Boolean(a.focused),
      live: (t?.state ?? "live") === "live",
      isSub: false,
    };
  }

  buildItemFromTerminal(k, agentByAddr, spaceById) {
    const listed = agentByAddr.get(k.address);
    const live = (k.state ?? "live") === "live";
    const status = normalizeStatus(listed?.status ?? k.status, k.state);
    const program = listed?.program ?? k.program;
    const programName = program?.name || listed?.app || k.template || "Agent";
    const where = k.name || k.template || k.address;
    const parentAgent = k.parent ? agentByAddr.get(k.parent) : null;
    const spaceName = listed?.space_name ?? parentAgent?.space_name ?? (listed?.space ? spaceById.get(listed.space)?.name : null);
    const whereFull = spaceName && where !== spaceName ? `${where} · ${spaceName}` : where;
    const what =
      meaningfulTitle(listed?.title ?? k.title, programName, k.address, program?.key) ||
      terminalReportText(k.report) ||
      listed?.pane_name ||
      "";
    return {
      address: k.address,
      status,
      program,
      programName,
      where: whereFull,
      what,
      since: listed?.since ?? k.since ?? null,
      seq: listed?.seq ?? 0,
      focused: Boolean(listed?.focused),
      live,
      isSub: true,
    };
  }

  render(cx) {
    const t = theme();
    const place = placement();
    const edge = place?.edge ?? "right";
    const onRight = edge === "right";

    if (!checking() && window()?.visible) {
      this.ensureQuotaPoll(cx);
    }

    const allAgents = agents();
    const allTerminals = terminals();
    const allSpaces = spaces();
    const now = Date.now();

    const agentByAddr = new Map(allAgents.map((a) => [a.address, a]));
    const termByAddr = new Map(allTerminals.map((term) => [term.address, term]));
    const spaceById = new Map(allSpaces.map((s) => [s.id, s]));

    // Track nested sub-agents under top-level agents so kept sub-agents aren't duplicated.
    const nestedAddrs = new Set();
    const subTrees = new Map();
    for (const a of allAgents) {
      const tree = this.collectTree(allTerminals, a.address, agentByAddr, termByAddr);
      if (tree.length > 0) {
        subTrees.set(a.address, tree);
        for (const node of tree) nestedAddrs.add(node.terminal.address);
      }
    }

    const topAgents = allAgents.filter((a) => !nestedAddrs.has(a.address));

    // Orphan sub-agents: terminals with a parent agent whose parent is not in topAgents/allAgents.
    const coveredSubAddrs = new Set(nestedAddrs);
    for (const a of topAgents) coveredSubAddrs.add(a.address);
    const orphanSubs = allTerminals.filter(
      (k) => !coveredSubAddrs.has(k.address) && isSubAgentTerminal(k, agentByAddr, termByAddr),
    );

    const allTrackedItems = [];
    const groupedEntries = [];

    for (const a of topAgents) {
      const parentItem = this.buildItemFromAgent(a, termByAddr);
      allTrackedItems.push(parentItem);
      const tree = subTrees.get(a.address) ?? [];
      const childItems = tree.map((node) => {
        const sub = this.buildItemFromTerminal(node.terminal, agentByAddr, spaceById);
        allTrackedItems.push(sub);
        return sub;
      });

      const childUrgency = childItems.map((c) =>
        c.status === "blocked" ? GROUP_RANK.blocked : c.status === "working" ? GROUP_RANK.working : GROUP_RANK.idle,
      );
      const rank = Math.max(GROUP_RANK[parentItem.status] ?? GROUP_RANK.idle, ...childUrgency);
      const groupKey =
        rank === GROUP_RANK.blocked
          ? "blocked"
          : rank === GROUP_RANK.working
            ? "working"
            : rank === GROUP_RANK.done
              ? "done"
              : "idle";

      groupedEntries.push({ groupKey, parent: parentItem, children: childItems });
    }

    for (const k of orphanSubs) {
      const subItem = this.buildItemFromTerminal(k, agentByAddr, spaceById);
      allTrackedItems.push(subItem);
      groupedEntries.push({ groupKey: subItem.status, parent: subItem, children: [] });
    }

    this.trackSince(allTrackedItems, now);

    // Order within each group: newest state change first, then seq.
    const entrySort = (x, y) => {
      const sx = this.effectiveSince(x.parent.address, x.parent.since) ?? 0;
      const sy = this.effectiveSince(y.parent.address, y.parent.since) ?? 0;
      return sy - sx || (y.parent.seq ?? 0) - (x.parent.seq ?? 0);
    };

    const orderedAgentAddresses = [];
    const groupSections = [];

    for (const grp of GROUPS) {
      const entries = groupedEntries.filter((e) => e.groupKey === grp.key).sort(entrySort);
      if (entries.length === 0) continue;

      const rowElements = [];
      for (const entry of entries) {
        if (!entry.parent.isSub) orderedAgentAddresses.push(entry.parent.address);
        rowElements.push(this.renderRow(t, entry.parent, onRight, now));
        for (const child of entry.children) {
          rowElements.push(this.renderRow(t, child, onRight, now));
        }
      }

      groupSections.push(
        v_flex()
          .gap(2)
          .child(
            this.railRow(
              onRight,
              div()
                .px(14)
                .pt(6)
                .pb(2)
                .text_size(11)
                .font_semibold()
                .text_color(grp.key === "blocked" ? t.blocked : t.muted)
                .child(`${grp.label.toUpperCase()} · ${entries.length}`),
              null,
            ),
          )
          .children(rowElements),
      );
    }

    const liveItems = allTrackedItems.filter((item) => item.live);
    const liveCount = liveItems.length;
    const needsYouCount = allTrackedItems.filter((item) => item.status === "blocked").length;
    const summaryText =
      allTrackedItems.length === 0
        ? ""
        : needsYouCount > 0
          ? `${liveCount} running · ${needsYouCount} needs you`
          : `${liveCount} running`;

    const finishedSubAddrs = allTerminals
      .filter((term) => term.state !== "live" && Boolean(term.parent))
      .map((term) => term.address);

    const headerTitle = h_flex()
      .flex_1()
      .min_w(0)
      .items_center()
      .justify_between()
      .gap(8)
      .child(div().text_size(15).font_semibold().text_color(t.foreground).child("Agents"))
      .child(
        h_flex()
          .min_w(0)
          .gap(6)
          .items_center()
          .when(Boolean(summaryText), (el) =>
            el.child(div().text_size(11.5).text_color(t.muted).truncate().child(summaryText)),
          )
          .child(
            div()
              .id("refresh-limits")
              .w(24)
              .h(24)
              .flex_none()
              .rounded(6)
              .flex()
              .items_center()
              .justify_center()
              .text_color(t.muted)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover))
              .accessibility_label("Refresh usage limits")
              .tooltip("Refresh usage limits")
              .on_click((_e, clickCx) => this.refreshNow(clickCx))
              .child(
                this.claudeFetching || this.quotaFetching || this.codexFetching
                  ? svg("mods/agent-board/refresh.svg").size(13).flex_none().spin(900)
                  : svg("mods/agent-board/refresh.svg").size(13).flex_none(),
              ),
          ),
      );

    const headerPeekBadge = div()
      .w(36)
      .flex_none()
      .flex()
      .items_center()
      .justify_center()
      .child(
        div()
          .px(7)
          .py(2)
          .rounded(6)
          .bg(needsYouCount > 0 ? withAlpha(t.blocked, "26") : t.canvas)
          .text_size(11)
          .font_semibold()
          .text_color(needsYouCount > 0 ? t.blocked : t.muted)
          .child(needsYouCount > 0 ? `!${needsYouCount}` : String(liveCount)),
      );

    const header = v_flex()
      .child(this.railRow(onRight, h_flex().px(12).pt(10).pb(8).child(headerTitle), needsYouCount > 0 ? headerPeekBadge : null))
      .when(Boolean(this.quota || this.claude || this.codex), (el) => el.child(this.renderQuotaSection(t, onRight)))
      .child(this.railRow(onRight, div().h(1).mx(10).bg(t.border), null));

    const listArea = v_flex()
      .id("agent-board-list")
      .max_h(520)
      .overflow_y_scrollbar()
      .py(8)
      .gap(8)
      .when(groupSections.length === 0, (el) =>
        el.child(
          this.railRow(
            onRight,
            div().py(24).px(16).flex().items_center().justify_center().text_size(12.5).text_color(t.muted).child("No agents running"),
            null,
          ),
        ),
      )
      .when(groupSections.length > 0, (el) => el.children(groupSections));

    const canClear = finishedSubAddrs.length > 0 && !this.clearingFinished;

    const footer = h_flex()
      .pl(onRight ? 12 : 4)
      .pr(onRight ? 4 : 12)
      .py(10)
      .gap(8)
      .child(
        div()
          .id("spawn-gemini-worker")
          .flex_1()
          .h(34)
          .px(12)
          .rounded(8)
          .bg(this.spawningWorker ? t.raised : t.solid)
          .text_color(this.spawningWorker ? t.muted : t.solid_foreground)
          .text_size(12.5)
          .font_semibold()
          .flex()
          .items_center()
          .justify_center()
          .cursor_pointer()
          .hover((s) => s.opacity(0.9))
          .accessibility_label("Spawn Gemini worker in focused folder")
          .on_click((_e, clickCx) => {
            if (this.spawningWorker) return;
            const cwd = this.focusedCwd(terminals(), spaces());
            const activeSpace = spaces().find((s) => s.active);
            const machine = activeSpace?.machine ?? null;
            const args = ["run", "--bg", "--json"];
            if (machine) args.push("--on", machine);
            if (cwd) args.push("--cwd", cwd);
            args.push("gemini");

            this.spawningWorker = true;
            clickCx.notify();
            clickCx.spawn(async (asyncCx) => {
              try {
                const res = await hc(args);
                if (res.code === 0) {
                  let terminal = null;
                  try {
                    const parsed = JSON.parse(res.stdout);
                    terminal = parsed?.address ?? parsed?.id ?? parsed?.terminal ?? null;
                  } catch {
                    terminal = null;
                  }
                  if (terminal) {
                    run("terminal.keep", { terminal, place: "right" });
                  } else {
                    notify({
                      title: "Gemini worker started",
                      body: "Could not read terminal address from hc output.",
                      level: "warning",
                    });
                  }
                } else {
                  notify({
                    title: "Could not start Gemini worker",
                    body: (res.stderr || res.stdout || "").trim() || `hc exited ${res.code}`,
                    level: "error",
                  });
                }
              } catch (err) {
                notify({
                  title: "Could not start Gemini worker",
                  body: String(err?.message ?? err),
                  level: "error",
                });
              } finally {
                this.spawningWorker = false;
                asyncCx.notify();
              }
            });
          })
          .child(this.spawningWorker ? "Starting Gemini…" : "+ Gemini worker"),
      )
      .child(
        div()
          .id("clear-finished")
          .h(34)
          .px(12)
          .rounded(8)
          .border(1)
          .border_color(t.border)
          .bg(t.surface)
          .text_size(12.5)
          .font_medium()
          .text_color(canClear ? t.foreground : t.dim)
          .flex()
          .items_center()
          .justify_center()
          .when(canClear, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)))
          .accessibility_label("Clear finished sub-agents")
          .on_click((_e, clickCx) => {
            const addrs = terminals()
              .filter((term) => term.state !== "live" && Boolean(term.parent))
              .map((term) => term.address);
            if (addrs.length === 0 || this.clearingFinished) return;

            this.clearingFinished = true;
            clickCx.notify();
            clickCx.spawn(async (asyncCx) => {
              try {
                for (const addr of addrs) {
                  await hc(["rm", addr]);
                }
              } finally {
                this.clearingFinished = false;
                asyncCx.notify();
              }
            });
          })
          .child(
            this.clearingFinished
              ? "Clearing…"
              : finishedSubAddrs.length > 0
                ? `Clear finished (${finishedSubAddrs.length})`
                : "Clear finished",
          ),
      );

    return v_flex()
      .id("agent-board-root")
      .w(400)
      .text_size(13)
      .text_color(t.foreground)
      .child(header)
      .child(listArea)
      .child(this.railRow(onRight, v_flex().child(div().h(1).mx(10).bg(t.border)).child(footer), null));
  }
}
