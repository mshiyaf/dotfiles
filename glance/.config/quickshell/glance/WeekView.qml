import QtQuick

// The week grid. Drag an event to move it, drag its top or bottom edge to
// resize it, drag on empty space to create one, double-click to edit or
// create, right-click for Edit / Duplicate / Delete. Everything snaps to
// 15 minutes. Read-only events can be opened but not changed.
Rectangle {
  id: week
  signal editEvent(var ev)
  signal commitSave(var updated, var before)
  signal commitDelete(var ev)
  signal showDay()
  signal closeRequested()

  radius: Theme.radius
  color: Theme.surface
  border.color: Theme.line

  readonly property real start: Store.weekStart
  readonly property int gutter: 56
  readonly property real hourH: 52
  readonly property real pxPerMin: hourH / 60
  readonly property int snapMin: 15
  readonly property real colW: (grid.width - gutter) / 7
  readonly property var days: [0, 1, 2, 3, 4, 5, 6].map(i => Store.addDays(start, i))

  property string selectedId: ""
  property string flash: ""
  readonly property var selected: Store.events.find(e => e.id === selectedId) || null
  // Store.events with an unsaved keyboard nudge applied.
  // Also shows a move that waits for the "this event or the series?" choice.
  property var pendingChange: null
  readonly property var shownEvents: {
    const swap = nudged || pendingChange
    return swap ? Store.events.map(e => e.id === swap.id ? swap : e) : Store.events
  }

  // ------------------------------------------------------------ layout --
  // Timed events become one block per day they touch, side by side when
  // they overlap. Block geometry is in grid-content coordinates.
  readonly property var blocks: {
    const out = []
    for (let d = 0; d < 7; d++) {
      const ds = days[d], de = Store.addDays(ds, 1)
      const segs = shownEvents.filter(e => !e.allDay && e.start < de && e.end > ds)
        .map(e => ({ ev: e, s: Math.max(e.start, ds), e: Math.max(Math.min(e.end, de), Math.max(e.start, ds) + 15 * 60000), day: d,
                     clipTop: e.start < ds, clipBottom: e.end > de }))
        .sort((a, b) => (a.s - b.s) || (b.e - a.e))
      // Clusters of transitively overlapping events share a lane count.
      let cluster = [], clusterEnd = -1
      const flush = () => {
        const laneEnds = []
        for (const seg of cluster) {
          let lane = laneEnds.findIndex(end => end <= seg.s)
          if (lane < 0) { lane = laneEnds.length; laneEnds.push(0) }
          laneEnds[lane] = seg.e
          seg.lane = lane
        }
        for (const seg of cluster) seg.lanes = laneEnds.length
        cluster = []
      }
      for (const seg of segs) {
        if (cluster.length && seg.s >= clusterEnd) flush()
        cluster.push(seg)
        clusterEnd = Math.max(clusterEnd, seg.e)
      }
      flush()
      for (const seg of segs) {
        const laneW = colW / seg.lanes
        out.push({
          ev: seg.ev, day: d, clipTop: seg.clipTop, clipBottom: seg.clipBottom,
          x: gutter + d * colW + seg.lane * laneW + 1,
          y: (seg.s - ds) / 60000 * pxPerMin,
          w: Math.max(8, laneW - 3),
          h: Math.max(18, (seg.e - seg.s) / 60000 * pxPerMin - 2)
        })
      }
    }
    return out
  }

  // All-day events as bars across the days they cover.
  readonly property var allDayBars: {
    const evs = shownEvents.filter(e => e.allDay && e.start < Store.addDays(start, 7) && e.end > start)
      .sort((a, b) => (a.start - b.start) || (b.end - a.end))
    const laneEnds = [], out = []
    for (const e of evs) {
      const c0 = Math.max(0, Math.round((Store.startOfDay(e.start) - start) / Store.dayMs))
      const c1 = Math.min(6, Math.round((Store.startOfDay(e.end) - start) / Store.dayMs) - 1)
      let lane = laneEnds.findIndex(end => end < c0)
      if (lane < 0) { lane = laneEnds.length; laneEnds.push(-1) }
      laneEnds[lane] = c1
      out.push({ ev: e, c0: c0, c1: Math.max(c0, c1), lane: lane })
    }
    return out
  }
  readonly property int allDayLanes: allDayBars.reduce((m, b) => Math.max(m, b.lane + 1), 0)

  // ---------------------------------------------------------- helpers --
  function snap(t) {
    const d = Store.startOfDay(t)
    return d + Math.round((t - d) / (snapMin * 60000)) * snapMin * 60000
  }
  function dayAt(x) { return Math.max(0, Math.min(6, Math.floor((x - gutter) / colW))) }
  function timeAt(x, y) {
    const mins = Math.max(0, Math.min(24 * 60, y / pxPerMin))
    return days[dayAt(x)] + mins * 60000
  }
  function blockAt(x, y) {
    for (let i = blocks.length - 1; i >= 0; i--) {
      const b = blocks[i]
      if (x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h) return b
    }
    return null
  }
  function edgeOf(b, y) {
    if (b.h < 22) return b.clipBottom ? "body" : (y > b.y + b.h - 5 ? "end" : "body")
    if (!b.clipTop && y < b.y + 6) return "start"
    if (!b.clipBottom && y > b.y + b.h - 6) return "end"
    return "body"
  }
  function lockedMessage(ev) {
    return "Read-only: " + (ev.lockOwner ? "owned by " + ev.lockOwner : "you cannot change this event")
  }
  function showFlash(text) { flash = text; flashTimer.restart() }
  Timer { id: flashTimer; interval: 3500; onTriggered: week.flash = "" }

  function scrollToNow() {
    const target = Store.mondayOf(Store.now) === start ? (Store.now - Store.startOfDay(Store.now)) / 60000 * pxPerMin - grid.height / 3
                                                        : 7.5 * hourH
    grid.contentY = Math.max(0, Math.min(grid.contentHeight - grid.height, target))
  }
  onVisibleChanged: if (visible) Qt.callLater(scrollToNow)

  // ------------------------------------------------- keyboard (from shell) --
  function sortedEvents() {
    return Store.events.filter(e => e.start < Store.addDays(start, 7) && e.end > start)
      .slice().sort((a, b) => (a.start - b.start) || (a.end - b.end))
  }
  function selectStep(step) {
    const list = sortedEvents()
    if (!list.length) return
    const i = list.findIndex(e => e.id === selectedId)
    const next = i < 0 ? (step > 0 ? 0 : list.length - 1) : Math.max(0, Math.min(list.length - 1, i + step))
    selectedId = list[next].id
    const b = blocks.find(x => x.ev.id === selectedId)
    if (b && (b.y < grid.contentY || b.y + b.h > grid.contentY + grid.height))
      grid.contentY = Math.max(0, Math.min(grid.contentHeight - grid.height, b.y - grid.height / 3))
  }
  // Alt+arrows nudge the selection; the write waits until the keys settle.
  property var nudgeBase: null
  property var nudged: null
  function nudge(minutes, days) {
    const ev = nudged || selected
    if (!ev) return
    if (ev.readonly) { showFlash(lockedMessage(ev)); return }
    if (!nudgeBase) nudgeBase = selected
    const len = ev.end - ev.start
    const s = Store.addDays(ev.start, days) + minutes * 60000
    nudged = Object.assign({}, ev, { start: s, end: s + len })
    nudgeTimer.restart()
  }
  Timer {
    id: nudgeTimer; interval: 700
    onTriggered: { const a = week.nudged, b = week.nudgeBase; week.nudged = null; week.nudgeBase = null; if (a && b) week.commitSave(a, b) }
  }
  function handleKey(e) {
    const ctrl = e.modifiers & Qt.ControlModifier, alt = e.modifiers & Qt.AltModifier
    if (menu.visible && e.key === Qt.Key_Escape) { menu.visible = false; return true }
    if (alt && selected) {
      if (e.key === Qt.Key_Up) { nudge(-snapMin, 0); return true }
      if (e.key === Qt.Key_Down) { nudge(snapMin, 0); return true }
      if (e.key === Qt.Key_Left) { nudge(0, -1); return true }
      if (e.key === Qt.Key_Right) { nudge(0, 1); return true }
    }
    switch (e.key) {
    case Qt.Key_Left: Store.weekStart = Store.addDays(start, -7); return true
    case Qt.Key_Right: Store.weekStart = Store.addDays(start, 7); return true
    case Qt.Key_Up: selectStep(-1); return true
    case Qt.Key_Down: case Qt.Key_Tab: selectStep(1); return true
    case Qt.Key_Backtab: selectStep(-1); return true
    case Qt.Key_T: Store.weekStart = Store.mondayOf(Store.now); Qt.callLater(scrollToNow); return true
    case Qt.Key_N: week.editEvent(Store.newEventAt(snap(Math.max(Store.now, days[0] + 9 * 3600000)), 60)); return true
    case Qt.Key_Return: case Qt.Key_Enter: if (selected) week.editEvent(selected); return true
    case Qt.Key_Delete: case Qt.Key_Backspace:
      if (selected) { if (selected.readonly) showFlash(lockedMessage(selected)); else week.commitDelete(selected) }
      return true
    case Qt.Key_D: if (ctrl && selected) { Store.duplicateEvent(selected); return true } return false
    case Qt.Key_Escape: if (selectedId) { selectedId = ""; return true } return false
    }
    return false
  }

  // ------------------------------------------------------------ header --
  Item {
    id: header
    x: 16; y: 12; width: parent.width - 32; height: 36
    Row {
      anchors.verticalCenter: parent.verticalCenter
      spacing: 10
      Text {
        anchors.verticalCenter: parent.verticalCenter
        text: {
          const a = new Date(week.start), b = new Date(Store.addDays(week.start, 6))
          return a.getMonth() === b.getMonth() ? Qt.formatDate(a, "MMMM d") + " – " + b.getDate() + ", " + b.getFullYear()
                                               : Qt.formatDate(a, "MMM d") + " – " + Qt.formatDate(b, "MMM d, yyyy")
        }
        color: Theme.fg; font.family: Theme.font; font.pixelSize: 18; font.weight: Font.DemiBold
      }
      Text {
        anchors.verticalCenter: parent.verticalCenter
        text: week.flash || Store.errorLine || (Store.writing ? "Saving…" : Store.mock ? "Sample data" : "")
        color: week.flash || Store.errorLine ? Theme.error : Theme.muted
        font.family: Theme.font; font.pixelSize: Theme.small
        width: Math.min(implicitWidth, header.width - 620); elide: Text.ElideRight
      }
    }
    Row {
      anchors.right: parent.right; anchors.verticalCenter: parent.verticalCenter
      spacing: 2
      Btn { text: "↶ " + Store.undoLabel; visible: Store.undoLabel !== ""; tip: "Undo (Ctrl+Z)"; onClicked: Store.undo() }
      Btn { text: "+ New"; tip: "New event (N)"; onClicked: week.editEvent(Store.newEventAt(week.snap(Math.max(Store.now, week.days[0] + 9 * 3600000)), 60)) }
      Btn { text: "‹"; square: true; fontSize: 18; tip: "Previous week (←)"; onClicked: Store.weekStart = Store.addDays(week.start, -7) }
      Btn { text: "Today"; tip: "This week (T)"; onClicked: { Store.weekStart = Store.mondayOf(Store.now); Qt.callLater(week.scrollToNow) } }
      Btn { text: "›"; square: true; fontSize: 18; tip: "Next week (→)"; onClicked: Store.weekStart = Store.addDays(week.start, 7) }
      Btn { text: Store.syncing ? "◌" : "⟳"; square: true; tip: "Refresh (Ctrl+R)"; onClicked: Store.refresh(true) }
      Btn { text: "Day"; tip: "Day panel"; onClicked: week.showDay() }
      Btn { text: "✕"; square: true; tip: "Close (Esc)"; onClicked: week.closeRequested() }
    }
  }

  // ------------------------------------------------------- day headers --
  Item {
    id: dayHeads
    anchors.top: header.bottom; anchors.topMargin: 6
    x: 8; width: grid.width; height: 40
    Repeater {
      model: week.days
      Item {
        required property real modelData
        required property int index
        x: week.gutter + index * week.colW; width: week.colW; height: parent.height
        readonly property bool today: Store.isToday(modelData)
        Column {
          anchors.centerIn: parent
          Text { anchors.horizontalCenter: parent.horizontalCenter; text: Qt.formatDate(new Date(parent.parent.modelData), "ddd").toUpperCase()
                 color: parent.parent.today ? Theme.primary : Theme.muted; font.family: Theme.font; font.pixelSize: Theme.small; font.weight: Font.DemiBold; font.letterSpacing: 1 }
          Rectangle {
            anchors.horizontalCenter: parent.horizontalCenter
            width: 26; height: 22; radius: 11
            color: parent.parent.today ? Theme.primary : "transparent"
            Text { anchors.centerIn: parent; text: new Date(parent.parent.parent.modelData).getDate()
                   color: parent.parent.parent.today ? Theme.fgOnPrimary : Theme.fg; font.family: Theme.font; font.pixelSize: Theme.body; font.weight: Font.DemiBold }
          }
        }
        MouseArea { anchors.fill: parent; cursorShape: Qt.PointingHandCursor; onClicked: { Store.selectedDay = parent.modelData; week.showDay() } }
      }
    }
  }

  // ------------------------------------------------------- all-day row --
  Item {
    id: allDayRow
    anchors.top: dayHeads.bottom
    x: 8; width: grid.width
    height: Math.max(26, week.allDayLanes * 24 + 4)
    Text { y: 4; width: week.gutter - 8; horizontalAlignment: Text.AlignRight; text: "all-day"; color: Theme.muted; font.family: Theme.font; font.pixelSize: 10 }
    Rectangle { anchors.bottom: parent.bottom; width: parent.width; height: 1; color: Theme.line }
    property var drag: null
    Repeater {
      model: week.allDayBars
      Rectangle {
        required property var modelData
        readonly property int shift: allDayRow.drag && allDayRow.drag.ev.id === modelData.ev.id ? allDayRow.drag.delta : 0
        x: week.gutter + (modelData.c0 + shift) * week.colW + 2
        y: 2 + modelData.lane * 24
        width: (modelData.c1 - modelData.c0 + 1) * week.colW - 4
        height: 21; radius: 6
        color: Qt.alpha(modelData.ev.color, 0.3)
        border.width: week.selectedId === modelData.ev.id ? 1.5 : 0
        border.color: Theme.primary
        opacity: modelData.ev.readonly ? 0.75 : 1
        Text { x: 8; width: parent.width - 12; anchors.verticalCenter: parent.verticalCenter; elide: Text.ElideRight
               text: modelData.ev.title; color: Theme.fg; font.family: Theme.font; font.pixelSize: Theme.small; font.weight: Font.Medium }
      }
    }
    MouseArea {
      anchors.fill: parent
      anchors.leftMargin: week.gutter
      acceptedButtons: Qt.LeftButton | Qt.RightButton
      property real pressX: 0
      function barAt(x, y) {
        return week.allDayBars.find(b => y >= 2 + b.lane * 24 && y <= 23 + b.lane * 24 && x >= b.c0 * week.colW && x <= (b.c1 + 1) * week.colW) || null
      }
      onPressed: m => {
        const b = barAt(m.x, m.y)
        if (!b) { week.selectedId = ""; return }
        week.selectedId = b.ev.id
        if (m.button === Qt.RightButton) { menu.openAt(b.ev, mapToItem(week, m.x, m.y)); return }
        pressX = m.x
        allDayRow.drag = { ev: b.ev, delta: 0 }
      }
      onPositionChanged: m => {
        if (!allDayRow.drag) return
        const delta = Math.round((m.x - pressX) / week.colW)
        if (delta !== allDayRow.drag.delta) {
          if (allDayRow.drag.ev.readonly) { week.showFlash(week.lockedMessage(allDayRow.drag.ev)); return }
          allDayRow.drag = { ev: allDayRow.drag.ev, delta: delta }
        }
      }
      onReleased: {
        const d = allDayRow.drag
        allDayRow.drag = null
        if (!d || !d.delta || d.ev.readonly) return
        week.commitSave(Object.assign({}, d.ev, { start: Store.addDays(d.ev.start, d.delta), end: Store.addDays(d.ev.end, d.delta) }), d.ev)
      }
      onDoubleClicked: m => {
        const b = barAt(m.x, m.y)
        if (b) { week.editEvent(b.ev); return }
        const ev = Store.newEventAt(week.days[week.dayAt(m.x + week.gutter)], 60)
        ev.allDay = true; ev.end = Store.addDays(ev.start, 1)
        week.editEvent(ev)
      }
    }
  }

  // ------------------------------------------------------------- grid --
  Flickable {
    id: grid
    anchors.top: allDayRow.bottom
    anchors.bottom: parent.bottom; anchors.bottomMargin: 10
    x: 8; width: parent.width - 16
    contentHeight: 24 * week.hourH + 12
    clip: true
    boundsBehavior: Flickable.StopAtBounds

    Item {
      id: canvas
      width: grid.width; height: grid.contentHeight

      // Hour lines and labels.
      Repeater {
        model: 24
        Item {
          required property int index
          y: index * week.hourH; width: canvas.width; height: week.hourH
          Rectangle { x: week.gutter; width: parent.width - week.gutter; height: 1; color: Theme.line; opacity: index === 0 ? 0 : 1 }
          Rectangle { x: week.gutter; y: week.hourH / 2; width: parent.width - week.gutter; height: 1; color: Theme.line; opacity: 0.35 }
          Text { visible: index > 0; y: -7; width: week.gutter - 10; horizontalAlignment: Text.AlignRight
                 text: index === 12 ? "12 PM" : (index % 12) + (index < 12 ? " AM" : " PM")
                 color: Theme.muted; font.family: Theme.font; font.pixelSize: 10 }
        }
      }
      // Day columns: separators and today's tint.
      Repeater {
        model: week.days
        Rectangle {
          required property real modelData
          required property int index
          x: week.gutter + index * week.colW; width: week.colW; height: canvas.height
          color: Store.isToday(modelData) ? Qt.alpha(Theme.primary, 0.04) : "transparent"
          Rectangle { width: 1; height: parent.height; color: Theme.line }
        }
      }

      // Events.
      Repeater {
        model: week.blocks
        Rectangle {
          id: block
          required property var modelData
          readonly property var ev: modelData.ev
          readonly property bool dragging: dragger.active && dragger.ev && dragger.ev.id === ev.id
          readonly property bool past: ev.end <= Store.now
          x: modelData.x; y: modelData.y; width: modelData.w; height: modelData.h
          radius: 6
          color: Qt.alpha(ev.color, past ? 0.16 : 0.3)
          opacity: dragging ? 0.35 : 1
          border.width: week.selectedId === ev.id ? 1.5 : 0
          border.color: Theme.primary
          clip: true
          Rectangle { width: 3; height: parent.height; color: block.ev.color; visible: !block.ev.readonly }
          Column {
            x: 7; y: 2; width: parent.width - 10
            Text { width: parent.width; elide: Text.ElideRight; maximumLineCount: block.height > 44 ? 2 : 1; wrapMode: Text.Wrap
                   text: block.ev.title; color: block.past ? Theme.muted : Theme.fg; font.family: Theme.font; font.pixelSize: 11; font.weight: Font.DemiBold
                   font.strikeout: block.ev.responseStatus === "declined" }
            Text { visible: block.height > 30; width: parent.width; elide: Text.ElideRight
                   text: Store.hm(block.ev.start) + " – " + Store.hm(block.ev.end) + (block.ev.location ? " · " + block.ev.location : "")
                   color: Theme.muted; font.family: Theme.font; font.pixelSize: 10 }
          }
        }
      }

      // The event being dragged, resized or created.
      Rectangle {
        id: ghost
        visible: dragger.active && dragger.moved
        readonly property real gs: dragger.gStart
        readonly property real ge: dragger.gEnd
        readonly property int gd: Math.max(0, Math.min(6, Math.round((Store.startOfDay(gs) - week.start) / Store.dayMs)))
        x: week.gutter + gd * week.colW + 2
        y: (gs - Store.startOfDay(gs)) / 60000 * week.pxPerMin
        width: week.colW - 5
        height: Math.max(16, (Math.min(ge, Store.addDays(Store.startOfDay(gs), 1)) - gs) / 60000 * week.pxPerMin - 2)
        radius: 6
        color: Qt.alpha(dragger.ev ? dragger.ev.color : Theme.primary, 0.55)
        border.width: 1.5; border.color: Theme.primary
        z: 10
        Text { x: 7; y: 3; width: parent.width - 10; elide: Text.ElideRight
               text: (dragger.ev && dragger.mode !== "create" ? dragger.ev.title + "\n" : "") + Store.hm(ghost.gs) + " – " + Store.hm(ghost.ge)
               color: Theme.fg; font.family: Theme.font; font.pixelSize: 11; font.weight: Font.DemiBold }
      }

      // Now line.
      Rectangle {
        readonly property int col: Math.round((Store.startOfDay(Store.now) - week.start) / Store.dayMs)
        visible: col >= 0 && col < 7
        x: week.gutter + col * week.colW - 4
        y: (Store.now - Store.startOfDay(Store.now)) / 60000 * week.pxPerMin - 1
        width: week.colW + 4; height: 2; color: Theme.error; z: 11
        Rectangle { width: 8; height: 8; radius: 4; y: -3; color: Theme.error }
      }

      // One pointer handler for the whole grid, so drags can cross days.
      MouseArea {
        id: dragger
        anchors.fill: parent
        anchors.leftMargin: week.gutter
        hoverEnabled: true
        preventStealing: true
        acceptedButtons: Qt.LeftButton | Qt.RightButton
        z: 12

        property bool active: false
        property bool moved: false
        property string mode: ""      // move | start | end | create
        property var ev: null
        property real pressX: 0
        property real pressY: 0
        property real pressT: 0
        property real gStart: 0
        property real gEnd: 0

        function cx(m) { return m.x + week.gutter }

        function update(m) {
          const x = cx(m), t = week.timeAt(x, m.y)
          if (mode === "move") {
            const len = ev.end - ev.start
            const dd = week.dayAt(x) - week.dayAt(pressX)
            const s = week.snap(Store.addDays(ev.start, dd) + (m.y - pressY) / week.pxPerMin * 60000)
            gStart = s; gEnd = s + len
          } else if (mode === "end") {
            gStart = ev.start; gEnd = Math.max(ev.start + week.snapMin * 60000, week.snap(t))
          } else if (mode === "start") {
            gEnd = ev.end; gStart = Math.min(ev.end - week.snapMin * 60000, week.snap(t))
          } else if (mode === "create") {
            const a = week.snap(Math.min(pressT, t)), b = week.snap(Math.max(pressT, t))
            gStart = a; gEnd = Math.max(a + week.snapMin * 60000, b)
          }
        }

        onPositionChanged: m => {
          if (!active) {
            const b = week.blockAt(cx(m), m.y)
            const edge = b ? week.edgeOf(b, m.y) : ""
            cursorShape = !b ? Qt.ArrowCursor : b.ev.readonly ? Qt.PointingHandCursor : edge === "body" ? Qt.OpenHandCursor : Qt.SizeVerCursor
            return
          }
          if (!moved && Math.abs(cx(m) - pressX) + Math.abs(m.y - pressY) < 5) return
          if (!moved && ev && ev.readonly) { week.showFlash(week.lockedMessage(ev)); active = false; return }
          moved = true
          if (mode === "move") cursorShape = Qt.ClosedHandCursor
          update(m)
          // Scroll when dragging near the top or bottom edge.
          const vy = m.y - grid.contentY
          autoScroll.step = vy < 30 ? -12 : vy > grid.height - 30 ? 12 : 0
        }

        onPressed: m => {
          menu.visible = false
          const x = cx(m), b = week.blockAt(x, m.y)
          if (m.button === Qt.RightButton) {
            if (b) { week.selectedId = b.ev.id; menu.openAt(b.ev, mapToItem(week, m.x, m.y)) }
            return
          }
          pressX = x; pressY = m.y; pressT = week.timeAt(x, m.y)
          moved = false
          active = true
          if (b) {
            week.selectedId = b.ev.id
            ev = b.ev
            mode = week.edgeOf(b, m.y) === "body" ? "move" : week.edgeOf(b, m.y)
            gStart = ev.start; gEnd = ev.end
          } else {
            week.selectedId = ""
            ev = null
            mode = "create"
            gStart = week.snap(pressT); gEnd = gStart + week.snapMin * 60000
          }
        }

        onReleased: m => {
          autoScroll.step = 0
          if (!active) return
          active = false
          if (!moved) return
          const s = gStart, e = gEnd
          if (mode === "create") {
            const n = Store.newEventAt(s, (e - s) / 60000)
            week.editEvent(n)
          } else if (ev && (s !== ev.start || e !== ev.end)) {
            week.commitSave(Object.assign({}, ev, { start: s, end: e }), ev)
          }
          moved = false
        }
        onCanceled: { active = false; moved = false; autoScroll.step = 0 }

        onDoubleClicked: m => {
          const b = week.blockAt(cx(m), m.y)
          if (b) week.editEvent(b.ev)
          else week.editEvent(Store.newEventAt(Math.floor(week.timeAt(cx(m), m.y) / 1800000) * 1800000, 60))
        }

        Timer {
          id: autoScroll
          property int step: 0
          interval: 16; repeat: true; running: step !== 0 && dragger.active
          onTriggered: grid.contentY = Math.max(0, Math.min(grid.contentHeight - grid.height, grid.contentY + step))
        }
      }
    }
  }

  // ------------------------------------------------------ context menu --
  Rectangle {
    id: menu
    visible: false
    z: 50
    width: 170; height: menuCol.implicitHeight + 10
    radius: 10
    color: Theme.surfaceVariant
    border.color: Theme.line
    property var ev: null
    function openAt(e, p) {
      ev = e
      x = Math.min(p.x, week.width - width - 8)
      y = Math.min(p.y, week.height - height - 8)
      visible = true
    }
    Column {
      id: menuCol
      x: 5; y: 5; width: parent.width - 10
      Repeater {
        model: [
          { id: "edit", label: menu.ev && menu.ev.readonly ? "Details" : "Edit", enabled: true },
          { id: "dup", label: "Duplicate", enabled: Store.writableCalendars.length > 0 || Store.mock },
          { id: "join", label: "Join call", enabled: !!(menu.ev && menu.ev.meetUrl) },
          { id: "open", label: "Open in Google", enabled: !!(menu.ev && menu.ev.htmlLink) },
          { id: "del", label: "Delete", enabled: !!(menu.ev && !menu.ev.readonly) }
        ]
        Rectangle {
          required property var modelData
          width: menuCol.width; height: 30; radius: 6
          visible: modelData.id !== "join" || modelData.enabled
          color: mi.containsMouse && modelData.enabled ? Theme.hover : "transparent"
          Text { x: 10; anchors.verticalCenter: parent.verticalCenter; text: modelData.label
                 color: !modelData.enabled ? Theme.outline : modelData.id === "del" ? Theme.error : Theme.fg
                 font.family: Theme.font; font.pixelSize: Theme.body }
          MouseArea {
            id: mi; anchors.fill: parent; hoverEnabled: true; enabled: modelData.enabled
            onClicked: {
              const e = menu.ev
              menu.visible = false
              if (modelData.id === "edit") week.editEvent(e)
              else if (modelData.id === "dup") Store.duplicateEvent(e)
              else if (modelData.id === "join") Qt.openUrlExternally(e.meetUrl)
              else if (modelData.id === "open") Qt.openUrlExternally(e.htmlLink)
              else if (modelData.id === "del") week.commitDelete(e)
            }
          }
        }
      }
    }
  }
}
