import QtQuick

// Create or edit one event: title, day, start, duration, all-day, calendar,
// location and notes. Read-only events open with every field locked.
Rectangle {
  id: form
  property var ev: null            // the event as it was when the form opened
  readonly property bool creating: !!ev && !ev.id
  readonly property bool locked: !!ev && !!ev.readonly
  signal save(var updated, var before)
  signal remove(var ev)
  signal closeRequested()

  // Working copy.
  property real day: 0
  property int startMin: 540
  property int duration: 60
  property bool allDay: false
  property int spanDays: 1
  property string calendarId: ""
  property bool confirmDelete: false
  property string timeError: ""

  width: 360
  height: col.implicitHeight + 28
  radius: Theme.radius
  color: Theme.surface
  border.color: Theme.line

  onEvChanged: load()
  function load() {
    if (!ev) return
    confirmDelete = false
    timeError = ""
    titleField.text = ev.title || ""
    locField.text = ev.location || ""
    notesField.text = ev.notes || ""
    allDay = !!ev.allDay
    day = Store.startOfDay(ev.start)
    const s = new Date(ev.start)
    startMin = allDay ? 540 : s.getHours() * 60 + s.getMinutes()
    duration = allDay ? 60 : Math.max(5, Math.round((ev.end - ev.start) / 60000))
    spanDays = allDay ? Math.max(1, Math.round((Store.startOfDay(ev.end) - day) / Store.dayMs)) : 1
    calendarId = ev.calendarId || ""
    timeField.text = fmtMin(startMin)
    focusTimer.restart()
  }
  // Focus the title once the form is on screen (focus on a hidden item is lost).
  Timer { id: focusTimer; interval: 30; onTriggered: if (form.visible && !form.locked) titleField.focusField() }
  onVisibleChanged: if (visible) focusTimer.restart()

  function fmtMin(m) {
    const h = Math.floor(m / 60), mm = m % 60
    return (h % 12 || 12) + ":" + String(mm).padStart(2, "0") + (h < 12 ? " AM" : " PM")
  }
  // Accepts 9, 930, 9:30, 9.30, 9:30pm, 21:30.
  function parseTime(s) {
    const m = /^\s*(\d{1,2})(?:[:.]?(\d{2}))?\s*([aApP])?\.?[mM]?\.?\s*$/.exec(s)
    if (!m) return -1
    let h = +m[1]; const mm = m[2] ? +m[2] : 0
    if (mm > 59) return -1
    if (m[3]) { if (h < 1 || h > 12) return -1; h = (h % 12) + (/[pP]/.test(m[3]) ? 12 : 0) }
    if (h > 23) return -1
    return h * 60 + mm
  }
  function durLabel(m) {
    if (m < 60) return m + " min"
    const h = Math.floor(m / 60), r = m % 60
    return h + " h" + (r ? " " + r + " min" : "")
  }

  function build() {
    const t = parseTime(timeField.text)
    if (!allDay && t < 0) { timeError = "Use a time like 9:30 AM or 21:30"; return null }
    timeError = ""
    const start = allDay ? day : day + t * 60000
    const end = allDay ? Store.addDays(day, spanDays) : start + duration * 60000
    return Object.assign({}, ev, {
      title: titleField.text.trim() || "(No title)",
      allDay: allDay, start: start, end: end,
      calendarId: calendarId, location: locField.text.trim(), notes: notesField.text
    })
  }
  function submit() {
    if (locked) return
    const updated = build()
    if (updated) save(updated, creating ? null : ev)
  }

  readonly property var durations: {
    const base = [15, 30, 45, 60, 90, 120, 180, 240, 480]
    if (base.indexOf(duration) < 0) base.push(duration)
    return base.sort((a, b) => a - b).map(m => ({ label: durLabel(m), value: m }))
  }
  readonly property var calendarOptions: {
    const list = locked ? Store.calendars : Store.writableCalendars
    const opts = list.map(c => ({ label: c.name, value: c.id, color: c.color }))
    if (ev && !opts.find(o => o.value === ev.calendarId)) opts.push({ label: ev.calendarName || ev.calendarId, value: ev.calendarId, color: ev.color })
    return opts
  }

  Column {
    id: col
    x: 14; y: 14
    width: parent.width - 28
    spacing: 10

    Item {
      width: parent.width; height: 26
      Text { anchors.verticalCenter: parent.verticalCenter; text: form.creating ? "New event" : form.locked ? "Event details" : "Edit event"
             color: Theme.fg; font.family: Theme.font; font.pixelSize: Theme.title; font.weight: Font.DemiBold }
      Btn { anchors.right: parent.right; text: "✕"; square: true; tip: "Close (Esc)"; onClicked: form.closeRequested() }
    }

    Rectangle {
      visible: form.locked
      width: parent.width; height: lockText.implicitHeight + 12; radius: 8
      color: Qt.alpha(Theme.tertiary, 0.12)
      Text { id: lockText; anchors.fill: parent; anchors.margins: 6; anchors.leftMargin: 10; wrapMode: Text.WordWrap
             text: form.ev && form.ev.lockOwner ? "Read-only: owned by " + form.ev.lockOwner + "." : "Read-only."
             color: Theme.fg; font.family: Theme.font; font.pixelSize: Theme.small }
    }

    Field { id: titleField; width: parent.width; placeholder: "Title"; readOnly: form.locked; fontSize: 15
            onAccepted: form.submit(); onEscaped: form.closeRequested() }

    // Day
    Row {
      spacing: 4
      Btn { text: "‹"; square: true; fontSize: 16; enabled2: !form.locked; onClicked: form.day = Store.addDays(form.day, -1) }
      Rectangle {
        width: col.width - 2 * 32 - 8 - todayBtn.width - 4; height: 28; radius: 8; color: Qt.alpha(Theme.fg, 0.05)
        Text { anchors.centerIn: parent; text: Qt.formatDate(new Date(form.day), "ddd, MMM d yyyy"); color: Theme.fg; font.family: Theme.font; font.pixelSize: Theme.body }
      }
      Btn { text: "›"; square: true; fontSize: 16; enabled2: !form.locked; onClicked: form.day = Store.addDays(form.day, 1) }
      Btn { id: todayBtn; text: "Today"; variant: "outline"; enabled2: !form.locked; onClicked: form.day = Store.startOfDay(Store.now) }
    }

    // Time
    Row {
      z: 7
      spacing: 8
      visible: !form.allDay
      Column {
        spacing: 3
        Text { text: "Starts"; color: Theme.muted; font.family: Theme.font; font.pixelSize: Theme.small }
        Field { id: timeField; width: 120; readOnly: form.locked; onAccepted: form.submit(); onEscaped: form.closeRequested()
                inputItem.onActiveFocusChanged: if (!inputItem.activeFocus) { const t = form.parseTime(text); if (t >= 0) { form.startMin = t; text = form.fmtMin(t) } } }
      }
      Column {
        spacing: 3
        Text { text: "Duration"; color: Theme.muted; font.family: Theme.font; font.pixelSize: Theme.small }
        Picker { width: col.width - 128; options: form.durations; value: form.duration; enabled2: !form.locked; onPicked: v => form.duration = v }
      }
    }
    Text { visible: form.timeError !== ""; text: form.timeError; color: Theme.error; font.family: Theme.font; font.pixelSize: Theme.small }
    Text {
      visible: !form.allDay && form.parseTime(timeField.text) >= 0
      text: "Ends " + form.fmtMin((form.parseTime(timeField.text) + form.duration) % 1440) + ((form.parseTime(timeField.text) + form.duration) >= 1440 ? " the next day" : "")
      color: Theme.muted; font.family: Theme.font; font.pixelSize: Theme.small
    }

    Row {
      z: 6
      spacing: 16
      Check { text: "All day"; checked: form.allDay; enabled2: !form.locked; onToggled: v => form.allDay = v }
      Row {
        visible: form.allDay; spacing: 6
        Text { anchors.verticalCenter: parent.verticalCenter; text: "Days"; color: Theme.muted; font.family: Theme.font; font.pixelSize: Theme.small }
        Picker { width: 80; enabled2: !form.locked; value: form.spanDays; onPicked: v => form.spanDays = v
                 options: [1, 2, 3, 4, 5, 6, 7, 14].map(n => ({ label: String(n), value: n })) }
      }
    }

    Picker { width: parent.width; z: 5; options: form.calendarOptions; value: form.calendarId; enabled2: !form.locked && !(form.ev && form.ev.seriesId)
             onPicked: v => form.calendarId = v }
    Field { id: locField; width: parent.width; placeholder: "Location"; readOnly: form.locked; onAccepted: form.submit(); onEscaped: form.closeRequested() }
    Field { id: notesField; width: parent.width; multiline: true; placeholder: "Notes (Ctrl+Enter saves)"; readOnly: form.locked
            onAccepted: form.submit(); onEscaped: form.closeRequested() }

    Text {
      visible: !!(form.ev && form.ev.meetUrl)
      text: "<a href=\"" + (form.ev ? form.ev.meetUrl : "") + "\">Join video call</a>"
      textFormat: Text.StyledText; linkColor: Theme.primary
      font.family: Theme.font; font.pixelSize: Theme.body
      onLinkActivated: url => Qt.openUrlExternally(url)
      MouseArea { anchors.fill: parent; acceptedButtons: Qt.NoButton; cursorShape: Qt.PointingHandCursor }
    }

    Item {
      width: parent.width; height: 30
      Row {
        spacing: 6
        Btn { visible: !form.creating && !form.locked && !form.confirmDelete; text: "Delete"; variant: "danger"; onClicked: form.confirmDelete = true }
        Btn { visible: form.confirmDelete; text: "Really delete?"; variant: "danger"; onClicked: form.remove(form.ev) }
        Btn { visible: form.confirmDelete; text: "Keep"; onClicked: form.confirmDelete = false }
        Btn { visible: !form.creating && !form.confirmDelete && !!(form.ev && form.ev.htmlLink); text: "↗ Google"; tip: "Open in Google Calendar"
              onClicked: Qt.openUrlExternally(form.ev.htmlLink) }
      }
      Row {
        anchors.right: parent.right; spacing: 6
        Btn { text: form.locked ? "Close" : "Cancel"; onClicked: form.closeRequested() }
        Btn { visible: !form.locked; text: form.creating ? "Create" : "Save"; variant: "primary"; onClicked: form.submit() }
      }
    }
  }
}
