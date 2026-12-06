// Space board: the brief checklists, workers, merge queue and machine for the space's repo.
// Toggled with Ctrl+Shift+A or Ctrl+B a (`mod.open:space-board`); Esc hides it.

import { View, div } from "gpui-kit";
import { v_flex } from "gpui-base";
import { props, closeOverlay, theme } from "herdr";

export default class SpaceBoard extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.handle.focus();
  }

  hide() {
    const id = props()?.overlay;
    if (id) closeOverlay(id);
  }

  render(cx) {
    const t = theme();
    return v_flex().id("space-board").size_full().bg(t.surface).p(10).text_size(12).text_color(t.foreground)
      .track_focus(this.handle)
      .on_key_down((e, cx) => { if (e.key === "escape") this.hide(); })
      .child("Space board");
  }
}
