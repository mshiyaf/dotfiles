//@ pragma UseQApplication
import QtQuick
import Quickshell
import Quickshell.Io
import Quickshell.Wayland

// Glance: today's events, tasks and mail under the bar, plus a week view.
// Start with `qs -c glance`; drive it with `qs -c glance ipc call glance toggle`
// (also: open, close, week, toggleWeek, refresh). The Noctalia bar widget
// mshiyaf/glance calls these.
ShellRoot {
  id: root

  property string mode: "closed"     // closed | day | week
  property var formEvent: null
  property var formTask: null
  property var previewMail: null
  property bool previewPinned: false
  property var pending: null         // { kind: "save" | "delete", updated, before } awaiting a series choice
  property string screenName: ""

  function open(which) {
    if (mode === "closed") {
      Store.selectedDay = Store.startOfDay(Store.now)
      Store.weekStart = Store.mondayOf(Store.now)
      if (Date.now() - Store.fetchedAt > 60000) Store.refresh(false)
      focusedOutput.running = true
    }
    mode = which
    formEvent = null
    formTask = null
    hidePreview(true)
  }
  function close() {
    mode = "closed"
    formEvent = null
    formTask = null
    pending = null
    hidePreview(true)
  }
  function hidePreview(force) {
    if (!force && (previewPinned || preview.hovered)) return
    previewMail = null
    previewPinned = false
  }
  function editEvent(ev) {
    hidePreview(true)
    formTask = null
    formEvent = Object.assign({}, ev)
  }
  function editTask(t) {
    hidePreview(true)
    formEvent = null
    formTask = Object.assign({}, t)
  }

  // Saves and deletes of a recurring event ask "this one or all?" first.
  function commitSave(updated, before) {
    if (before && before.seriesId) { pending = { kind: "save", updated: updated, before: before }; return }
    Store.saveEvent(updated, before, "this")
  }
  function commitDelete(ev) {
    if (ev.seriesId) { pending = { kind: "delete", before: ev }; return }
    Store.deleteEvent(ev, "this")
  }
  function resolvePending(scope) {
    const p = pending
    pending = null
    if (!p || !scope) return
    if (p.kind === "save") Store.saveEvent(p.updated, p.before, scope)
    else Store.deleteEvent(p.before, scope)
  }

  // Open on the output niri has focused.
  Process {
    id: focusedOutput
    command: ["niri", "msg", "-j", "focused-output"]
    stdout: StdioCollector {
      onStreamFinished: { try { root.screenName = JSON.parse(text).name || "" } catch (e) {} }
    }
  }

  IpcHandler {
    target: "glance"
    function toggle(): void { root.mode === "day" ? root.close() : root.open("day") }
    function open(): void { root.open("day") }
    function close(): void { root.close() }
    function week(): void { root.open("week") }
    function toggleWeek(): void { root.mode === "week" ? root.close() : root.open("week") }
    function refresh(): void { Store.refresh(true) }
  }

  PanelWindow {
    id: win
    visible: root.mode !== "closed"
    screen: Quickshell.screens.find(s => s.name === root.screenName) || Quickshell.screens[0]
    anchors { top: true; bottom: true; left: true; right: true }
    exclusionMode: ExclusionMode.Normal
    color: "transparent"
    WlrLayershell.namespace: "glance"
    WlrLayershell.layer: WlrLayer.Top
    WlrLayershell.keyboardFocus: visible ? WlrKeyboardFocus.Exclusive : WlrKeyboardFocus.None

    Item {
      id: keys
      anchors.fill: parent
      focus: true
      onVisibleChanged: if (visible) forceActiveFocus()

      Keys.onPressed: e => {
        const ctrl = e.modifiers & Qt.ControlModifier
        if (root.pending) {
          if (e.key === Qt.Key_Escape) root.resolvePending(null)
          else if (e.key === Qt.Key_Return || e.key === Qt.Key_Enter) root.resolvePending("this")
          else if (e.key === Qt.Key_A) root.resolvePending("series")
          e.accepted = true
          return
        }
        if (ctrl && e.key === Qt.Key_Z) { Store.undo(); e.accepted = true; return }
        if (ctrl && e.key === Qt.Key_R) { Store.refresh(true); e.accepted = true; return }
        if (e.key === Qt.Key_Escape) {
          if (root.formEvent) root.formEvent = null
          else if (root.formTask) root.formTask = null
          else if (root.previewMail) root.hidePreview(true)
          else if (root.mode === "week" && weekView.handleKey(e)) {}
          else root.close()
          e.accepted = true
          keys.forceActiveFocus()
          return
        }
        if (root.formEvent || root.formTask) return
        if (root.mode === "week") { e.accepted = weekView.handleKey(e); return }
        switch (e.key) {
        case Qt.Key_Left: Store.selectedDay = Store.addDays(Store.selectedDay, -1); break
        case Qt.Key_Right: Store.selectedDay = Store.addDays(Store.selectedDay, 1); break
        case Qt.Key_T: Store.selectedDay = Store.startOfDay(Store.now); break
        case Qt.Key_W: root.open("week"); break
        case Qt.Key_N: dayPanel.newEvent(); break
        case Qt.Key_A: dayPanel.focusAddTask(); break
        default: return
        }
        e.accepted = true
      }

      // Click outside the panels to close.
      Rectangle {
        anchors.fill: parent
        color: root.mode === "week" ? Qt.alpha("#000000", 0.28) : "transparent"
        Behavior on color { ColorAnimation { duration: 150 } }
        MouseArea {
          anchors.fill: parent
          acceptedButtons: Qt.AllButtons
          onClicked: root.formEvent ? (root.formEvent = null) : root.formTask ? (root.formTask = null) : root.close()
        }
      }

      DayPanel {
        id: dayPanel
        visible: root.mode === "day"
        anchors.horizontalCenter: parent.horizontalCenter
        y: 8
        maxHeight: Math.round(parent.height * 0.8)
        activeEventId: root.formEvent ? (root.formEvent.id || "") : ""
        activeMailId: root.previewMail ? root.previewMail.id : ""
        activeTaskId: root.formTask ? root.formTask.id : ""
        onEditEvent: ev => root.editEvent(ev)
        onEditTask: t => root.editTask(t)
        onPreviewMail: (m, pinned) => {
          if (root.previewPinned && !pinned) return
          root.formEvent = null
          root.formTask = null
          root.previewMail = m
          root.previewPinned = pinned
        }
        onHideMailPreview: root.hidePreview(false)
        onOpenWeek: root.open("week")
        onCloseRequested: root.close()
        function newEvent() {
          const base = Store.isToday(Store.selectedDay) ? Math.ceil(Store.now / 1800000) * 1800000 : Store.selectedDay + 9 * 3600000
          root.editEvent(Store.newEventAt(base, 60))
        }
        MouseArea { anchors.fill: parent; z: -1; onClicked: keys.forceActiveFocus() }
      }

      MailPreview {
        id: preview
        visible: root.mode === "day" && !!root.previewMail
        mail: root.previewMail
        pinned: root.previewPinned
        x: dayPanel.x - width - 10
        y: dayPanel.y
        height: Math.min(560, dayPanel.maxHeight)
        onHoveredChanged: if (!hovered) root.hidePreview(false)
        onCloseRequested: root.hidePreview(true)
        MouseArea { anchors.fill: parent; z: -1 }
      }

      WeekView {
        id: weekView
        visible: root.mode === "week"
        width: Math.min(1500, parent.width - 48)
        height: parent.height - 32
        anchors.horizontalCenter: parent.horizontalCenter
        y: 12
        pendingChange: root.pending && root.pending.kind === "save" ? root.pending.updated : null
        onEditEvent: ev => root.editEvent(ev)
        onCommitSave: (u, b) => root.commitSave(u, b)
        onCommitDelete: ev => root.commitDelete(ev)
        onShowDay: root.open("day")
        onCloseRequested: root.close()
        MouseArea { anchors.fill: parent; z: -1; onClicked: keys.forceActiveFocus() }
      }

      EventForm {
        id: form
        visible: !!root.formEvent
        ev: root.formEvent
        z: 20
        x: root.mode === "day" ? dayPanel.x - width - 10 : (parent.width - width) / 2
        y: root.mode === "day" ? dayPanel.y : Math.max(20, (parent.height - height) / 3)
        onSave: (u, b) => { root.formEvent = null; keys.forceActiveFocus(); root.commitSave(u, b) }
        onRemove: ev => { root.formEvent = null; keys.forceActiveFocus(); root.commitDelete(ev) }
        onCloseRequested: { root.formEvent = null; keys.forceActiveFocus() }
        MouseArea { anchors.fill: parent; z: -1 }
      }

      TaskForm {
        visible: !!root.formTask && root.mode === "day"
        task: root.formTask
        z: 20
        x: dayPanel.x - width - 10
        y: dayPanel.y
        onCloseRequested: { root.formTask = null; keys.forceActiveFocus() }
        MouseArea { anchors.fill: parent; z: -1 }
      }

      // "This event or the whole series?"
      Rectangle {
        anchors.fill: parent
        visible: !!root.pending
        z: 40
        color: Qt.alpha("#000000", 0.35)
        MouseArea { anchors.fill: parent; onClicked: root.resolvePending(null) }
        Rectangle {
          anchors.centerIn: parent
          width: 340; height: scopeCol.implicitHeight + 32
          radius: Theme.radius; color: Theme.surface; border.color: Theme.line
          MouseArea { anchors.fill: parent }
          Column {
            id: scopeCol
            x: 16; y: 16; width: parent.width - 32; spacing: 12
            Text { text: root.pending && root.pending.kind === "delete" ? "Delete recurring event" : "Change recurring event"
                   color: Theme.fg; font.family: Theme.font; font.pixelSize: Theme.title; font.weight: Font.DemiBold }
            Text { width: parent.width; wrapMode: Text.WordWrap
                   text: root.pending ? "“" + root.pending.before.title + "” repeats. Apply this to:" : ""
                   color: Theme.muted; font.family: Theme.font; font.pixelSize: Theme.body }
            Row {
              anchors.right: parent.right; spacing: 6
              Btn { text: "Cancel"; onClicked: root.resolvePending(null) }
              Btn { text: "All events"; variant: "outline"; tip: "A"; onClicked: root.resolvePending("series") }
              Btn { text: "This event"; variant: "primary"; tip: "Enter"; onClicked: root.resolvePending("this") }
            }
          }
        }
      }
    }
  }
}
