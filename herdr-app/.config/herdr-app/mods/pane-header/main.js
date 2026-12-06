import { View, div, svg, image } from "gpui-kit";
import { h_flex } from "gpui-base";
import { panes, props, run, theme, home } from "herdr";
// Local: Claude status cache host calls.
import { checking, exec, readTextFile, window } from "herdr";

function icon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}

function folder(cwd) {
  if (!cwd) return "";
  const h = home();
  return cwd === h ? "~" : cwd.startsWith(h + "/") ? "~" + cwd.slice(h.length) : cwd;
}

function programInk(theme, background) {
  const rgb = [1, 3, 5].map(i => parseInt(background.slice(i, i + 2), 16));
  const linear = channel => {
    const srgb = channel / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  };
  const light = 0.2126 * linear(rgb[0]) + 0.7152 * linear(rgb[1]) + 0.0722 * linear(rgb[2]);
  const black = (light + 0.05) / 0.05;
  const white = 1.05 / (light + 0.05);
  const ink = black >= white ? 0 : 255;
  const mix = weight => "#" + rgb.map(channel =>
    Math.round(channel + (ink - channel) * weight).toString(16).padStart(2, "0")
  ).join("");
  const foreground = mix(1);
  return {
    ...theme, foreground, muted: foreground, dim: mix(0.78), hover: mix(0.12),
    accent: foreground, working: foreground, blocked: foreground, done: foreground,
  };
}

// Local: Claude terminal selection and status cache parsing.
const CACHE_INTERVAL = 5_000;
const SESSION_INTERVAL = 60_000;
const MAX_AGE = 10 * 60_000;

function parseJson(text) {
  if (typeof text !== "string") return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function claudeTerminal(pane) {
  return pane?.program?.key === "claude" ? pane.terminal ?? null : null;
}

export function sessionFromDetail(text) {
  const label = parseJson(text)?.labels?.["agent-resume"];
  const session = parseJson(label)?.session;
  return typeof session === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(session) ? session : null;
}

export function formatClaudeDetails(status, now = Date.now()) {
  if (!Number.isFinite(status?.at) || status.at > now || now - status.at >= MAX_AGE) return "";
  const text = (value) => typeof value === "string" ? value.trim() : "";
  const percent = (label, value) => Number.isFinite(value) ? label + " " + Math.round(value) + "%" : "";
  return [
    text(status.model),
    text(status.account),
    percent("5h", status.fiveHour),
    percent("7d", status.sevenDay),
    percent("ctx", status.context),
  ].filter(Boolean).join(" · ");
}

function readClaudeStatus(terminal, session) {
  const path = ".cache/claude-statusline/" + session + ".json";
  const slash = terminal.lastIndexOf("/");
  return slash < 0 ? readTextFile(home() + "/" + path)
    : readTextFile(path, { on: terminal.slice(0, slash) });
}

export default class Pane extends View {
  // Local: track polling separately for each pane header.
  init() {
    this.hovered = false;
    this.claude = null;
    this.claudeTimer = null;
  }

  stopClaudeTimer() {
    this.claudeTimer?.cancel();
    this.claudeTimer = null;
  }

  close() {
    this.stopClaudeTimer();
    this.claude = null;
  }

  claudeDetails(pane, cx) {
    const terminal = claudeTerminal(pane);
    if (terminal !== (this.claude?.terminal ?? null)) {
      this.stopClaudeTimer();
      this.claude = terminal ? {
        terminal, session: null, snapshot: null, details: "",
        nextSession: 0, nextRead: 0, pending: false,
      } : null;
    }
    if (!terminal || checking() || !window()?.visible) {
      this.stopClaudeTimer();
      return "";
    }
    if (!this.claudeTimer) {
      this.claudeTimer = cx.timer.every(CACHE_INTERVAL, (cx) => {
        if (window()?.visible) this.pollClaude(cx);
        else this.stopClaudeTimer();
      });
      this.pollClaude(cx);
    }
    this.claude.details = formatClaudeDetails(this.claude.snapshot);
    return this.claude.details;
  }

  pollClaude(cx) {
    const state = this.claude;
    if (!state || state.pending) return;
    const current = () => this.claude === state && window()?.visible;
    state.pending = true;
    cx.spawn(async (cx) => {
      try {
        if (!current()) return;
        if (Date.now() >= state.nextSession) {
          state.nextSession = Date.now() + SESSION_INTERVAL;
          const result = await exec("hc", ["get", state.terminal], { timeout: 2_500 }).catch(() => null);
          if (!current()) return;
          if (result?.code === 0) {
            const session = sessionFromDetail(result.stdout);
            if (session !== state.session) {
              state.session = session;
              state.snapshot = null;
            }
          }
        }
        if (state.session && Date.now() >= state.nextRead) {
          state.nextRead = Date.now() + CACHE_INTERVAL;
          const content = await readClaudeStatus(state.terminal, state.session).catch(() => null);
          if (!current()) return;
          state.snapshot = parseJson(content);
        }
        const details = formatClaudeDetails(state.snapshot);
        if (details !== state.details) {
          state.details = details;
          cx.notify();
        }
      } finally {
        state.pending = false;
      }
    });
  }

  button(t, id, icon, command, args) {
    return div()
      .id(id)
      .p(3)
      .rounded(4)
      .text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => {
        cx.stop_propagation();
        run(command, args);
      })
      .child(svg(`mods/pane/${icon}.svg`).size(14));
  }

  render(cx) { // Local: use the current render context for polling and the mono font.
    const pane = props()?.pane;
    const all = panes();
    const p = all.find(p => p.pane === pane);
    const details = this.claudeDetails(p, cx); // Local: only Claude panes get details.
    if (!p) return div();
    const base = theme();
    const background = p.program_background;
    const t = background ? programInk(base, background) : base;
    // A program that sets no title leaves the terminal's address ("t16"): that isn't a name.
    const title = p.title && p.title !== p.terminal && !/^t\d+$/.test(p.title) ? p.title : null;
    const name = p.name || ((p.program?.agent || p.program?.shell) && p.program.name) || title || p.program?.name || "terminal";
    const pic = icon(p.program, 14, p.focused ? t.foreground : t.dim);
    const st = p.status;
    return h_flex()
      .id(`pane-head-${pane}`)
      .size_full()
      .px(14)
      .gap(8)
      .items_center()
      .when(!background, el => el.bg(t.background))
      .text_size(12.5)
      .on_hover((hovered, cx) => { this.hovered = hovered; cx.notify(); })
      .on_click(() => run("pane.focus", { pane }))
      .when(Boolean(pic), (el) => el.child(div().flex_none().opacity(p.focused || background ? 1 : 0.6).child(pic)))
      .child(div().flex_none().truncate().max_w(260).font_medium().text_color(p.focused ? t.foreground : t.muted).child(name))
      .when(p.zoomed, el => el.child(h_flex().id(`ph-zoomed-${pane}`).flex_none().h(20).px(7).gap(5).items_center().rounded(6)
        .bg(t.accent + "24").text_size(11).font_medium().text_color(t.accent).cursor_pointer()
        .hover(s => s.bg(t.accent + "38")).tooltip("Show all panes")
        .on_click((_e, cx) => { cx.stop_propagation(); run("pane.zoom", { pane }); })
        .child(svg("mods/pane/unzoom.svg").size(12))
        .child(`Zoomed · ${all.filter(o => o.tab === p.tab).length} panes`)))
      .child(div().flex_1().truncate().text_color(t.dim).child(p.branch ? `${folder(p.cwd)} · ${p.branch}` : folder(p.cwd)))
      // Local: add Claude details between the path and the pane controls.
      .when(details, el => el.child(div().flex_none().max_w("60%").truncate().text_size(11.5)
        .font_family(cx.theme().typography.mono).text_color(t.dim).child(details)))
      .when(st === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
      .when(st === "blocked", el => el.child(div().flex_none().px(6).h(18).flex().items_center().rounded(5).bg(t.blocked + "26").text_size(10.5).font_semibold().text_color(t.blocked).child("Needs you")))
      .when(st === "done", el => el.child(div().size(7).flex_none().rounded(4).bg(t.done)))
      .when(this.hovered, el => el
        .child(this.button(t, `ph-r-${pane}`, "split-right", "pane.split", { direction: "right", pane }))
        .child(this.button(t, `ph-d-${pane}`, "split-down", "pane.split", { direction: "down", pane }))
        .child(this.button(t, `ph-z-${pane}`, p.zoomed ? "unzoom" : "zoom", "pane.zoom", { pane }))
        .child(this.button(t, `ph-x-${pane}`, "close", "pane.close", { pane })));
  }
}
