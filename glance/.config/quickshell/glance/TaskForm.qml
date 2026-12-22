import QtQuick

// Details of one Todoist task: title, description, due date, priority,
// project and labels. Saves only what changed.
Rectangle {
  id: form
  property var task: null           // the task as it was when the form opened
  signal closeRequested()

  // Working copy.
  property int priority: 4
  property var due: "keep"          // "keep", null (no date) or { date }
  property string dueError: ""

  width: 360
  height: col.implicitHeight + 28
  radius: Theme.radius
  color: Theme.surface
  border.color: Theme.line

  onTaskChanged: load()
  function load() {
    if (!task) return
    titleField.text = task.title || ""
    descField.text = task.description || ""
    dueField.text = ""
    priority = task.priority || 4
    due = "keep"
    dueError = ""
    focusTimer.restart()
  }
  Timer { id: focusTimer; interval: 30; onTriggered: if (form.visible) titleField.focusField() }
  onVisibleChanged: if (visible) focusTimer.restart()

  function priorityColor(p) {
    return p === 1 ? Theme.error : p === 2 ? Theme.primary : p === 3 ? Theme.tertiary : Theme.outline
  }
  function nextMonday() {
    const today = Store.startOfDay(Store.now)
    return Store.addDays(Store.mondayOf(today), 7)
  }
  // What the due line says for the working copy.
  function dueLabel() {
    if (due === null) return "No date"
    const d = due === "keep" ? task && task.due : due.date
    if (!d) return "No date"
    const t = Store.fromIso(d.slice(0, 10))
    const diff = Math.round((t - Store.startOfDay(Store.now)) / Store.dayMs)
    let s = diff === 0 ? "Today" : diff === 1 ? "Tomorrow" : diff === -1 ? "Yesterday" : Qt.formatDate(new Date(t), "ddd, MMM d")
    if (due === "keep" && d.indexOf("T") >= 0) s += " · " + Store.hm(new Date(d).getTime())
    return s
  }
  function isOn(iso) { return due !== "keep" && due !== null && due.date === iso }

  function submit() {
    if (!task) return
    const patch = {}
    const title = titleField.text.trim()
    if (!title) { titleField.focusField(); return }
    if (title !== task.title) patch.title = title
    if (descField.text !== (task.description || "")) patch.description = descField.text
    if (priority !== task.priority) patch.priority = priority
    const typed = dueField.text.trim()
    if (typed) patch.due = { string: typed }
    else if (due !== "keep") patch.due = due
    if (Object.keys(patch).length) Store.updateTask(task, patch)
    closeRequested()
  }
  function complete() {
    const t = task
    closeRequested()
    Store.setTaskDone(t, !t.done)
  }

  Column {
    id: col
    x: 14; y: 14
    width: parent.width - 28
    spacing: 10

    Item {
      width: parent.width; height: 26
      Text { anchors.verticalCenter: parent.verticalCenter; text: "Task"
             color: Theme.fg; font.family: Theme.font; font.pixelSize: Theme.title; font.weight: Font.DemiBold }
      Btn { anchors.right: parent.right; text: "✕"; square: true; tip: "Close (Esc)"; onClicked: form.closeRequested() }
    }

    Field { id: titleField; width: parent.width; placeholder: "Task name"; fontSize: 15
            onAccepted: form.submit(); onEscaped: form.closeRequested() }
    Field { id: descField; width: parent.width; multiline: true; placeholder: "Description (Ctrl+Enter saves)"
            onAccepted: form.submit(); onEscaped: form.closeRequested() }

    // Due date
    Column {
      width: parent.width; spacing: 6
      Row {
        spacing: 8
        Text { text: "Due"; width: 62; color: Theme.muted; font.family: Theme.font; font.pixelSize: Theme.small; anchors.verticalCenter: parent.verticalCenter }
        Text { text: form.dueLabel(); color: Theme.fg; font.family: Theme.font; font.pixelSize: Theme.body; font.weight: Font.Medium; anchors.verticalCenter: parent.verticalCenter }
        Text { visible: !!(form.task && form.task.recurring) && form.due === "keep"; text: "↻ " + (form.task ? form.task.dueString : "")
               color: Theme.muted; font.family: Theme.font; font.pixelSize: Theme.small; anchors.verticalCenter: parent.verticalCenter }
      }
      Row {
        spacing: 4
        Chip { text: "Today"; on: form.isOn(Store.iso(Store.now)); onClicked: { form.due = { date: Store.iso(Store.now) }; dueField.text = "" } }
        Chip { text: "Tomorrow"; on: form.isOn(Store.iso(Store.addDays(Store.now, 1))); onClicked: { form.due = { date: Store.iso(Store.addDays(Store.now, 1)) }; dueField.text = "" } }
        Chip { text: "Next week"; tipText: Qt.formatDate(new Date(form.nextMonday()), "ddd, MMM d"); on: form.isOn(Store.iso(form.nextMonday()))
               onClicked: { form.due = { date: Store.iso(form.nextMonday()) }; dueField.text = "" } }
        Chip { text: "No date"; on: form.due === null; onClicked: { form.due = null; dueField.text = "" } }
      }
      Row {
        spacing: 4
        Btn { text: "‹"; square: true; fontSize: 16; tip: "A day earlier"; onClicked: form.shiftDue(-1) }
        Btn { text: "›"; square: true; fontSize: 16; tip: "A day later"; onClicked: form.shiftDue(1) }
        Field { id: dueField; width: col.width - 2 * 32 - 8; placeholder: "Or type: fri 3pm, every mon, in 3 days"
                onAccepted: form.submit(); onEscaped: form.closeRequested() }
      }
      Text {
        width: parent.width; wrapMode: Text.WordWrap
        visible: !!(form.task && form.task.recurring) && (form.due !== "keep" || dueField.text.trim() !== "")
        text: "This replaces the repeat (" + (form.task ? form.task.dueString : "") + "). To keep it, type a new rule such as “every mon starting dec 29”."
        color: Theme.tertiary; font.family: Theme.font; font.pixelSize: Theme.small
      }
    }

    // Priority
    Row {
      spacing: 8
      Text { text: "Priority"; width: 62; color: Theme.muted; font.family: Theme.font; font.pixelSize: Theme.small; anchors.verticalCenter: parent.verticalCenter }
      Repeater {
        model: [1, 2, 3, 4]
        Rectangle {
          required property int modelData
          width: 44; height: 26; radius: 7
          color: form.priority === modelData ? Qt.alpha(form.priorityColor(modelData), 0.25) : pArea.containsMouse ? Theme.hover : "transparent"
          border.width: 1
          border.color: form.priority === modelData ? form.priorityColor(modelData) : Theme.line
          Text { anchors.centerIn: parent; text: "P" + modelData; color: form.priorityColor(modelData) === Theme.outline ? Theme.fg : form.priorityColor(modelData)
                 font.family: Theme.font; font.pixelSize: Theme.small; font.weight: Font.DemiBold }
          MouseArea { id: pArea; anchors.fill: parent; hoverEnabled: true; cursorShape: Qt.PointingHandCursor; onClicked: form.priority = modelData }
        }
      }
    }

    Text {
      width: parent.width; elide: Text.ElideRight
      visible: text !== ""
      text: form.task ? [form.task.project ? "# " + form.task.project : "", (form.task.labels || []).map(l => "@" + l).join(" ")].filter(s => s).join("   ") : ""
      color: Theme.muted; font.family: Theme.font; font.pixelSize: Theme.small
    }

    Item {
      width: parent.width; height: 30
      Row {
        spacing: 6
        Btn { text: form.task && form.task.done ? "Reopen" : "Complete"; variant: "outline"; onClicked: form.complete() }
        Btn { visible: !!(form.task && form.task.link); text: "↗ Todoist"; tip: "Open in Todoist"; onClicked: Qt.openUrlExternally(form.task.link) }
      }
      Row {
        anchors.right: parent.right; spacing: 6
        Btn { text: "Cancel"; onClicked: form.closeRequested() }
        Btn { text: "Save"; variant: "primary"; tip: "Enter"; onClicked: form.submit() }
      }
    }
  }

  // Move the working due date by n days (from today when there is none).
  function shiftDue(n) {
    const cur = due === "keep" ? (task && task.due ? task.due.slice(0, 10) : "") : due ? due.date : ""
    const base = cur ? Store.fromIso(cur) : Store.startOfDay(Store.now)
    due = { date: Store.iso(Store.addDays(base, cur ? n : Math.max(0, n))) }
    dueField.text = ""
  }

  component Chip: Rectangle {
    id: chip
    property string text
    property string tipText: ""
    property bool on: false
    signal clicked()
    width: chipText.implicitWidth + 20; height: 26; radius: 7
    color: on ? Qt.alpha(Theme.primary, 0.22) : chipArea.containsMouse ? Theme.hover : "transparent"
    border.width: 1
    border.color: on ? Theme.primary : Theme.line
    Text { id: chipText; anchors.centerIn: parent; text: chip.text; color: Theme.fg; font.family: Theme.font; font.pixelSize: Theme.small }
    MouseArea { id: chipArea; anchors.fill: parent; hoverEnabled: true; cursorShape: Qt.PointingHandCursor; onClicked: chip.clicked() }
    Tip { text: chip.tipText; shown: chipArea.containsMouse && chip.tipText !== "" }
  }
}
