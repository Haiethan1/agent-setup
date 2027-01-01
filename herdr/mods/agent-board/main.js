import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { home, hc, exec, layout, placement, theme, window, checking, appHome } from "herdr";

// Below this sidebar width herdr's sidebar is a folded rail (sheet-side uses the same number).
const RAIL_BELOW = 160;

const TICK_MS = 60 * 1000;

function fmtClock(ms) {
  const d = new Date(ms);
  const h = d.getHours() % 12 || 12;
  return `${h}:${String(d.getMinutes()).padStart(2, "0")} ${d.getHours() >= 12 ? "PM" : "AM"}`;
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

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function duration(ms) {
  const m = Math.floor(Math.max(0, ms) / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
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

export default class AgentBoard extends View {
  init(_props, cx) {
    this.quota = null;
    this.claude = null;
    this.claudeFetching = false;
    this.pace = {};
    this.quotaTask = null;
    this.quotaFetching = false;
    this.codex = null;
    this.codexAt = null;
    this.codexFetching = false;

    if (!checking() && window()?.visible) {
      this.ensureQuotaPoll(cx);
    }
  }

  // The timer keeps running while the window is hidden (fetchClaude skips then): nothing else here
  // re-renders often enough to start it again.
  ensureQuotaPoll(cx) {
    if (checking() || !window()?.visible) return;
    if (!this.quotaTask || this.quotaTask.is_done()) {
      this.fetchClaude(cx);
      this.quotaTask = cx.timer.every(TICK_MS, (tickCx) => this.fetchClaude(tickCx));
    }
  }

  refreshNow(cx) {
    this.fetchClaude(cx);
    this.fetchQuota(cx);
    this.fetchCodex(cx);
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

  quotaColor(t, pct) {
    if (pct <= 15) return t.blocked;
    if (pct <= 35) return t.working;
    return t.done;
  }

  isNarrow() {
    const find = (node) => node?.id === "sidebar" ? node : (node?.children ?? []).map(find).find(Boolean);
    const width = find(layout())?.size?.px;
    return typeof width === "number" && width < RAIL_BELOW;
  }

  refreshButton(t) {
    const icon = svg("mods/agent-board/refresh.svg").size(13).flex_none();
    return div()
      .id("refresh-limits")
      .w(22)
      .h(20)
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
      .child(this.claudeFetching || this.quotaFetching || this.codexFetching ? icon.spin(900) : icon);
  }

  // One line per provider: percent left for 5 hours and the week. Everything else is in the tooltip.
  providerRow(t, narrow, name, info, checkedAt, ageWord) {
    const now = Date.now();
    const eta = this.pace?.[name.toLowerCase()];
    const running = eta && eta > now;
    const tip = [name];
    for (const [label, w] of [["5 hours", info?.fiveHour], ["week", info?.week]]) {
      if (w) tip.push([`${label}: ${w.pct}% left`, w.resetText].filter(Boolean).join(", "));
    }
    if (checkedAt) tip.push(`${ageWord} ${duration(now - checkedAt)} ago`);
    if (running) tip.push(`at this pace the 5-hour limit runs out ~${fmtClock(eta)}`);
    if (!info) tip.push("not checked, press refresh");
    const cell = (w, warn) =>
      div()
        .w(narrow ? 30 : 44)
        .flex_none()
        .flex()
        .justify_end()
        .font_semibold()
        .text_color(!w ? t.dim : warn ? t.working : this.quotaColor(t, w.pct))
        .child(w ? `${w.pct}%` : "–");
    const row = h_flex().id(`usage-${name}`).h(20).flex_none().items_center().text_size(11.5).tooltip(tip.join(" · "));
    // The rail has room for one number: the 5-hour one, or the week if that is all there is.
    if (narrow) return row.justify_center().child(cell(info?.fiveHour ?? info?.week, running));
    return row
      .px(8)
      .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(name))
      .child(cell(info?.fiveHour, running))
      .child(cell(info?.week, false));
  }

  render(cx) {
    const t = theme();
    if (!checking() && window()?.visible) {
      this.ensureQuotaPoll(cx);
    }
    // Docked in the sidebar there is no placement; a layout may still float it.
    const floating = Boolean(placement());
    const narrow = !floating && this.isNarrow();
    const column = (label) => div().w(44).flex_none().flex().justify_end().child(label);
    const header = narrow
      ? h_flex().h(20).flex_none().justify_center().child(this.refreshButton(t))
      : h_flex()
          .h(20)
          .flex_none()
          .px(8)
          .items_center()
          .text_size(11.5)
          .text_color(t.dim)
          .child(h_flex().flex_1().min_w(0).gap(4).items_center().child("Usage left").child(this.refreshButton(t)))
          .child(column("5h"))
          .child(column("week"));

    return v_flex()
      .id("agent-board-root")
      .when(floating, (el) => el.w(240))
      .when(!floating, (el) => el.size_full().border_t(1).border_color(t.border))
      .px(narrow ? 0 : 8)
      .py(6)
      .text_color(t.foreground)
      .child(header)
      .child(this.providerRow(t, narrow, "Claude", this.claude, this.claude && this.claudeAt, "read"))
      .child(this.providerRow(t, narrow, "Gemini", this.quota, this.quota && this.geminiAt, "checked"))
      .child(this.providerRow(t, narrow, "Codex", this.codex, this.codex && this.codexAt, "checked"));
  }
}
