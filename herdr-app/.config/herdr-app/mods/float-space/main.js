// Ctrl+Shift+Space: a floating scratch window with its own terminal tabs and shared notes.
// Hiding it keeps its shells running. Behaviour follows the "Float Space" recipe, without
// its agent alerts and custom border. A command can't focus a terminal in an overlay, so
// the header takes the keyboard on open and you click the terminal to type in it. While
// the header has it: c new, n/p switch, x end, z size, m notes, Esc hide.

import { View, div } from "gpui-kit";
import { h_flex, Textarea, TextareaState, v_flex } from "gpui-base";
import { closeOverlay, focused, hc, home, notify, openOverlay, panes, props, run, setShared, settings, shared, spaces, terminals, theme } from "herdr";

const KEY = "float-space.v1";
const MAX_TABS = 12;
const SIZES = [["S", 40, 50], ["M", 50, 60], ["L", 85, 88]];
const DEFAULTS = { tabs: [], active: null, page: "terminal", notes: "", size: 1, sequence: 0, started: false };

// Every copy of a mod shares globalThis: this is what the window is doing right now.
const live = (globalThis.__floatSpace ??= { window: null, generation: 0, returnPane: null, pending: 0 });
const freshAddresses = () => (live.freshAddresses ??= new Set());

const state = () => ({ ...DEFAULTS, ...(shared(KEY) ?? {}) });
const fail = (error) => notify({ title: "Float Space", body: String(error), level: "error" });

// Keep each read, change and write in one synchronous turn.
function updateState(change) {
  const current = state();
  const next = change(current);
  if (next === current) return;
  setShared(KEY, next);
  return next;
}

function startFolder() {
  const pane = panes().find((p) => p.pane === focused()?.pane);
  return pane?.cwd ?? focused()?.cwd ?? spaces().find((s) => s.active)?.folder ?? home();
}

async function startTerminal() {
  const r = await hc(["run", "--bg", "--keep", "--no-parent", "--json", "--cwd", startFolder(), "--label", "herdr.mod=float-space"]);
  if (r.code !== 0) throw new Error(r.stderr || `hc run exited ${r.code}`);
  const address = JSON.parse(r.stdout).address;
  if (typeof address !== "string" || !address) throw new Error("hc run returned no terminal address");
  return address;
}

function observeAddresses(addresses) {
  const fresh = freshAddresses();
  for (const address of addresses) {
    fresh.delete(address);
    live.seenDuringLaunch?.add(address);
  }
}

// Tabs that still hold a slot, for the limit check. Saved tabs count only while live in
// terminals(); a freshly launched address counts until that list first sees it.
function liveTabs() {
  const states = new Map(terminals().map((t) => [t.address, t.state]));
  observeAddresses(states.keys());
  const fresh = freshAddresses();
  return state().tabs.filter((tab) => states.get(tab.address) === "live" || fresh.has(tab.address)).length;
}

async function launchTab() {
  const pending = live.pending ?? 0;
  if (liveTabs() + pending >= MAX_TABS) throw new Error(`At most ${MAX_TABS} terminals.`);
  // A listing can see the new terminal before hc run returns its address.
  const seen = (live.seenDuringLaunch ??= new Set());
  live.pending = pending + 1;
  let address;
  try {
    address = await startTerminal();
    if (!seen.has(address)) freshAddresses().add(address);
  } finally {
    if (--live.pending === 0) live.seenDuringLaunch = null;
  }
  // A launch can outlast Esc. Reopening the hidden window must record where to return
  // focus, the same way show() does before it opens.
  if (!live.window) live.returnPane = focused()?.pane ?? live.returnPane ?? null;
  changeWindow((s) => {
    const sequence = s.sequence + 1;
    const tabs = [...s.tabs, { address, title: `Terminal ${sequence}` }];
    return { ...s, sequence, tabs, active: address, page: "terminal", started: true };
  });
}

// Drop tabs whose terminal ended while the window wasn't looking.
async function reconcile() {
  // A listing cannot rule out terminals whose tabs were saved after it started.
  const listedTabs = new Set(state().tabs.map((t) => t.address));
  const r = await hc(["ls", "--json"]);
  if (r.code !== 0) throw new Error(r.stderr || `hc ls exited ${r.code}`);
  const alive = new Set(JSON.parse(r.stdout).terminals.map((t) => t.address));
  observeAddresses(alive);
  return (s) => {
    const tabs = s.tabs.filter((t) => !listedTabs.has(t.address) || alive.has(t.address));
    const active = tabs.some((t) => t.address === s.active) ? s.active : tabs[0]?.address ?? null;
    const page = active ? s.page : "notes";
    // Filtering can only remove tabs. Compare with the state being filtered.
    if (tabs.length === s.tabs.length && active === s.active && page === s.page) return s;
    return { ...s, tabs, active, page };
  };
}

function openWindow(s) {
  const [, width, height] = SIZES[s.size];
  const generation = ++live.generation;
  const body = s.page === "terminal" && s.active
    ? { terminal: s.active }
    : { mod: "float-space", props: { role: "notes" } };
  const previous = live.window;
  const key = `float-space.${width}x${height}`;
  // One key per size, so each size remembers where it was dropped. Opening the same
  // key replaces that window, and only a size change leaves an old one to close.
  live.window = openOverlay({
    kind: "window", key, width: width / 100, height: height / 100,
    layout: { type: "column", children: [
      { type: "block", size: { px: 30 }, content: { mod: "float-space", props: { role: "bar", generation } } },
      { type: "block", content: body },
    ] },
  });
  if (previous && live.key && live.key !== key) closeOverlay(previous);
  live.key = key;
}

function changeWindow(change) {
  const s = updateState(change);
  if (s) openWindow(s);
}

const showNotes = (s) => ({ ...s, page: "notes" });
const cycleSize = (s) => ({ ...s, size: (s.size + 1) % SIZES.length });

function hide() {
  const open = live.window;
  live.window = null;
  live.generation++;
  if (open) closeOverlay(open);
  if (live.returnPane && panes().some((p) => p.pane === live.returnPane)) run("pane.focus", { pane: live.returnPane });
}

async function show() {
  live.returnPane = focused()?.pane ?? null;
  const reconcileTabs = await reconcile();
  const s = updateState(reconcileTabs) ?? state();
  if (s.tabs.length || s.started) openWindow(s);
  else if (!live.pending) await launchTab();
}

class Bar {
  static render(view, cx, t) {
    const s = state();
    const stop = (e, cx) => cx.stop_propagation();
    const tab = (id, selected, label, onClick, extra) => h_flex().id(id).h(22).px(8).gap(6).flex_none().items_center().rounded(6).text_size(12)
      .bg(selected ? t.raised : t.background).text_color(selected ? t.foreground : t.muted)
      .hover((e) => e.bg(t.hover)).on_mouse_down("left", stop).on_click(onClick)
      .child(div().max_w(135).truncate().child(label)).when(Boolean(extra), (e) => e.child(extra));
    const button = (id, label, onClick) => h_flex().id(id).size(22).flex_none().items_center().justify_center().rounded(6).text_size(14)
      .text_color(t.dim).hover((e) => e.bg(t.hover).text_color(t.foreground)).on_mouse_down("left", stop).on_click(onClick).child(label);

    return h_flex().id("float-bar").size_full().px(6).gap(6).items_center().bg(t.background).border_b(1).border_color(t.border)
      .track_focus(view.handle).on_key_down((e, cx) => view.key(e, cx))
      .child(tab("notes", s.page === "notes", "Notes", () => changeWindow(showNotes)))
      .when(s.tabs.length > 0, (e) => e.child(div().w(1).h(14).bg(t.border)))
      .child(h_flex().id("float-tabs").flex_1().min_w(0).gap(2).items_center().overflow_x_scroll().children(s.tabs.map((item) =>
        tab(`tab-${item.address}`, s.page === "terminal" && s.active === item.address, item.title,
          () => changeWindow((current) => current.tabs.some((t) => t.address === item.address)
            ? { ...current, active: item.address, page: "terminal" }
            : current),
          div().id(`end-${item.address}`).text_color(t.dim).hover((e) => e.text_color(t.foreground))
            .on_mouse_down("left", stop).on_click((_e, cx) => view.end(item.address, cx)).child("×")))))
      .child(button("float-new", "+", (_e, cx) => view.add(cx)))
      .child(button("float-size", SIZES[s.size][0], () => changeWindow(cycleSize)))
      .child(button("float-hide", "−", () => hide()));
  }
}

export default class FloatSpace extends View {
  init(_props, cx) {
    this.role = props()?.role ?? "toggle";
    if (this.role === "bar") {
      this.handle = cx.focus_handle();
      this.handle.focus();
    } else if (this.role === "notes") {
      this.notes = TextareaState.new({ value: state().notes, placeholder: "Notes shared across your spaces…", rows: 8 });
      this.notes.on("change", (_e, cx) => this.queueSave(cx));
      if (live.typeInNotes) {
        const end = state().notes.length;
        this.notes.set_selected_range({ start: end, end });
        this.notes.focus();
      }
      live.typeInNotes = false;
    } else {
      const overlay = props()?.overlay;
      cx.spawn(async () => {
        try {
          if (live.window) hide();
          else await show();
        } catch (error) {
          fail(error);
        }
        if (overlay) closeOverlay(overlay);
      });
    }
  }

  add(cx) {
    cx.spawn(async () => {
      try {
        await launchTab();
      } catch (error) {
        fail(error);
      }
    });
  }

  end(address, cx) {
    // Move off the terminal first: Herdr closes a window whose terminal ends.
    const s = updateState((current) => {
      const at = current.tabs.findIndex((t) => t.address === address);
      if (at === -1) return current;
      const tabs = current.tabs.filter((t) => t.address !== address);
      const active = current.active === address ? tabs[Math.min(at, tabs.length - 1)]?.address ?? null : current.active;
      return { ...current, tabs, active, page: active ? current.page : "notes" };
    });
    if (!s) return;
    freshAddresses().delete(address);
    openWindow(s);
    const ended = hc(["kill", address]);
    cx.spawn(async () => { await ended; });
  }

  // The header has the keyboard when the window opens, so its controls have keys too.
  key(e, cx) {
    const go = (by) => changeWindow((s) => {
      const at = s.tabs.findIndex((t) => t.address === s.active);
      const tab = s.tabs[(at + by + s.tabs.length) % s.tabs.length];
      return tab ? { ...s, active: tab.address, page: "terminal" } : s;
    });
    const keys = {
      escape: () => hide(),
      c: () => this.add(cx),
      n: () => go(1),
      p: () => go(-1),
      x: () => {
        const s = state();
        if (s.page === "terminal" && s.active) this.end(s.active, cx);
      },
      z: () => changeWindow(cycleSize),
      m: () => {
        live.typeInNotes = true;
        changeWindow(showNotes);
      },
    };
    if (!keys[e.key] || e.modifiers.control || e.modifiers.alt) return;
    cx.stop_propagation();
    keys[e.key]();
  }

  queueSave(cx) {
    const generation = (this.saveGeneration = (this.saveGeneration ?? 0) + 1);
    cx.timer.after(400, () => {
      if (generation === this.saveGeneration) this.saveNotes();
    });
  }

  saveNotes() {
    if (this.notes) updateState((s) => ({ ...s, notes: this.notes.value() }));
  }

  // A window closes by itself when its terminal ends. Show the next tab if that's why.
  async close() {
    if (this.role === "notes") return this.saveNotes();
    const generation = live.generation;
    if (this.role !== "bar" || props()?.generation !== generation || !live.window) return;
    live.window = null;
    const reconcileTabs = await reconcile();
    const s = updateState(reconcileTabs);
    if (s && (live.window || live.generation === generation)) openWindow(s);
  }

  render(cx) {
    const t = theme();
    if (this.role === "bar") return Bar.render(this, cx, t);
    if (this.role === "notes") {
      return v_flex().size_full().px(16).py(14).bg(t.background).text_color(t.foreground)
        .font_family(settings().font ?? "JetBrains Mono").text_size(settings().font_size ?? 14)
        .child(Textarea.new(this.notes).size_full());
    }
    return div();
  }
}
