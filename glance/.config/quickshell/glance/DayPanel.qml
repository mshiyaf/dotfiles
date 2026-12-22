import QtQuick
import Quickshell

// The day view: events, tasks and inbox mail for Store.selectedDay.
Rectangle {
  id: panel
  property real maxHeight: 800
  property string activeEventId: ""
  property string activeMailId: ""
  property string activeTaskId: ""
  signal editEvent(var ev)
  signal editTask(var task)
  signal previewMail(var m, bool pinned)
  signal hideMailPreview()
  signal openWeek()
  signal closeRequested()

  width: 400
  height: Math.min(header.height + body.contentHeight + 14, maxHeight)
  radius: Theme.radius
  color: Theme.surface
  border.color: Theme.line
  border.width: 1
  clip: true

  readonly property real day: Store.selectedDay
  readonly property bool isToday: Store.isToday(day)
  readonly property var dayEvents: Store.eventsOn(day)
  readonly property var allDay: dayEvents.filter(e => e.allDay)
  readonly property var timed: dayEvents.filter(e => !e.allDay)
  readonly property var dayTasks: Store.tasksOn(day).slice().sort((a, b) => (a.done - b.done) || (a.priority - b.priority) || a.title.localeCompare(b.title))

  function focusAddTask() { addTask.focusField() }

  function dayTitle() {
    const diff = Math.round((Store.startOfDay(day) - Store.startOfDay(Store.now)) / Store.dayMs)
    if (diff === 0) return "Today"
    if (diff === 1) return "Tomorrow"
    if (diff === -1) return "Yesterday"
    return Qt.formatDate(new Date(day), "dddd")
  }
  function priorityColor(p) {
    return p === 1 ? Theme.error : p === 2 ? Theme.primary : p === 3 ? Theme.tertiary : Theme.outline
  }
  function mailTime(t) {
    return Store.isToday(t) ? Store.hm(t) : Qt.formatDate(new Date(t), "MMM d")
  }

  // ----------------------------------------------------------- header --
  Column {
    id: header
    width: parent.width
    topPadding: 14
    spacing: 6

    Item {
      width: parent.width - 28; x: 14; height: 40
      Column {
        anchors.verticalCenter: parent.verticalCenter
        Text { text: panel.dayTitle(); color: Theme.fg; font.family: Theme.font; font.pixelSize: 20; font.weight: Font.DemiBold }
        Text { text: Qt.formatDate(new Date(panel.day), "dddd, MMMM d"); visible: panel.dayTitle() !== Qt.formatDate(new Date(panel.day), "dddd") || true; color: Theme.muted; font.family: Theme.font; font.pixelSize: Theme.small }
      }
      Row {
        anchors.right: parent.right; anchors.verticalCenter: parent.verticalCenter
        spacing: 2
        Btn { text: "↶"; square: true; visible: Store.undoLabel !== ""; tip: "Undo: " + Store.undoLabel + " (Ctrl+Z)"; onClicked: Store.undo() }
        Btn { text: "‹"; square: true; fontSize: 18; tip: "Previous day (←)"; onClicked: Store.selectedDay = Store.addDays(Store.selectedDay, -1) }
        Btn { text: "Today"; visible: !panel.isToday; tip: "Back to today (T)"; onClicked: Store.selectedDay = Store.startOfDay(Store.now) }
        Btn { text: "›"; square: true; fontSize: 18; tip: "Next day (→)"; onClicked: Store.selectedDay = Store.addDays(Store.selectedDay, 1) }
        Btn { text: "▦"; square: true; tip: "Week view (W)"; onClicked: panel.openWeek() }
        Btn {
          text: Store.syncing ? "◌" : "⟳"; square: true; tip: "Refresh (Ctrl+R)"
          onClicked: Store.refresh(true)
          RotationAnimator on rotation { from: 0; to: 360; duration: 900; loops: Animation.Infinite; running: Store.syncing > 0 }
        }
        Btn { id: menuBtn; text: "⋯"; square: true; tip: "More"; onClicked: menu.visible = !menu.visible }
      }
    }

    // Status line: failures, sign-in, sample data.
    Rectangle {
      x: 14; width: parent.width - 28
      visible: statusText.text !== ""
      height: visible ? statusText.implicitHeight + 12 : 0
      radius: 8
      color: Store.errorLine ? Qt.alpha(Theme.error, 0.12) : Qt.alpha(Theme.primary, 0.1)
      Text {
        id: statusText
        x: 10; y: 6; width: parent.width - 16
        wrapMode: Text.WordWrap
        color: Store.errorLine ? Theme.error : Theme.fg
        font.family: Theme.font; font.pixelSize: Theme.small
        text: Store.errorLine
              ? Store.errorLine + (Store.authExpired ? "  ·  Click to connect Google" : "")
              : Store.mock ? "Sample data. Run “glance setup” to add Google and Todoist (⋯ menu)." : ""
      }
      MouseArea {
        anchors.fill: parent
        enabled: Store.authExpired || Store.mock
        cursorShape: Qt.PointingHandCursor
        onClicked: Store.authExpired ? Store.connectGoogle() : Store.openSetup()
      }
    }
    Item { width: 1; height: 2 }
  }

  // ------------------------------------------------------------- body --
  Flickable {
    id: body
    anchors.top: header.bottom
    anchors.bottom: parent.bottom
    anchors.bottomMargin: 6
    width: parent.width
    contentHeight: content.implicitHeight + 8
    clip: true
    boundsBehavior: Flickable.StopAtBounds

    Column {
      id: content
      x: 14
      width: parent.width - 28
      spacing: 4

      // ---------------- events
      SectionHead {
        text: "Events"
        count: panel.dayEvents.length
        Btn { text: "+"; square: true; height: 24; tip: "New event"; enabled2: Store.writableCalendars.length > 0 || Store.mock
              onClicked: {
                const base = panel.isToday ? Math.ceil(Store.now / 1800000) * 1800000 : Store.startOfDay(panel.day) + 9 * 3600000
                panel.editEvent(Store.newEventAt(base, 60))
              } }
      }
      Flow {
        width: parent.width; spacing: 6
        visible: panel.allDay.length > 0
        Repeater {
          model: panel.allDay
          Rectangle {
            required property var modelData
            height: 26; radius: 7
            width: Math.min(chip.implicitWidth + 20, content.width)
            color: Qt.alpha(modelData.color, ma.containsMouse ? 0.32 : 0.2)
            border.width: panel.activeEventId === modelData.id ? 1 : 0
            border.color: modelData.color
            Text { id: chip; anchors.centerIn: parent; width: parent.width - 20; elide: Text.ElideRight; horizontalAlignment: Text.AlignHCenter
                   text: modelData.title; color: Theme.fg; font.family: Theme.font; font.pixelSize: Theme.small }
            MouseArea { id: ma; anchors.fill: parent; hoverEnabled: true; cursorShape: Qt.PointingHandCursor; onClicked: panel.editEvent(modelData) }
          }
        }
      }
      Repeater {
        model: panel.timed
        Column {
          id: evRow
          required property var modelData
          required property int index
          width: content.width
          readonly property bool past: modelData.end <= Store.now
          readonly property bool live: modelData.start <= Store.now && modelData.end > Store.now
          // The "now" line sits before the first event that has not started.
          Rectangle {
            visible: panel.isToday && evRow.modelData.start > Store.now && (evRow.index === 0 || panel.timed[evRow.index - 1].start <= Store.now)
            width: parent.width; height: visible ? 10 : 0; color: "transparent"
            Rectangle { anchors.verticalCenter: parent.verticalCenter; width: 7; height: 7; radius: 4; color: Theme.error }
            Rectangle { anchors.verticalCenter: parent.verticalCenter; x: 4; width: parent.width - 4; height: 1.5; color: Theme.error }
          }
          Rectangle {
            width: parent.width; height: 48; radius: 9
            color: rowArea.containsMouse || panel.activeEventId === evRow.modelData.id ? Theme.hover : evRow.live ? Qt.alpha(evRow.modelData.color, 0.1) : "transparent"
            opacity: evRow.past ? 0.5 : 1
            Column {
              x: 8; width: 62; anchors.verticalCenter: parent.verticalCenter
              Text { text: Store.hm(Math.max(evRow.modelData.start, Store.startOfDay(panel.day))); color: Theme.fg; font.family: Theme.font; font.pixelSize: Theme.small; font.weight: Font.Medium }
              Text { text: Store.hm(evRow.modelData.end); color: Theme.muted; font.family: Theme.font; font.pixelSize: Theme.small }
            }
            Rectangle { x: 74; width: 3; radius: 2; height: parent.height - 16; anchors.verticalCenter: parent.verticalCenter; color: evRow.modelData.color }
            Column {
              x: 86; width: parent.width - 86 - (join.visible ? join.width + 12 : 8)
              anchors.verticalCenter: parent.verticalCenter
              Text { width: parent.width; elide: Text.ElideRight; text: evRow.modelData.title; color: Theme.fg; font.family: Theme.font; font.pixelSize: Theme.body; font.weight: Font.Medium
                     font.strikeout: evRow.modelData.responseStatus === "declined" }
              Text {
                width: parent.width; elide: Text.ElideRight
                text: [evRow.modelData.location, evRow.modelData.readonly && evRow.modelData.lockOwner ? "by " + evRow.modelData.lockOwner : "", evRow.modelData.seriesId ? "repeats" : ""].filter(s => s).join(" · ") || evRow.modelData.calendarName || ""
                color: Theme.muted; font.family: Theme.font; font.pixelSize: Theme.small
              }
            }
            MouseArea { id: rowArea; anchors.fill: parent; hoverEnabled: true; cursorShape: Qt.PointingHandCursor; onClicked: panel.editEvent(evRow.modelData) }
            Btn {
              id: join
              anchors.right: parent.right; anchors.rightMargin: 8; anchors.verticalCenter: parent.verticalCenter
              visible: !!evRow.modelData.meetUrl && !evRow.past && evRow.modelData.start - Store.now < 3600000 * 12
              text: "Join"; variant: evRow.live || evRow.modelData.start - Store.now < 600000 ? "primary" : "outline"; height: 26
              tip: evRow.modelData.meetUrl
              onClicked: Qt.openUrlExternally(evRow.modelData.meetUrl)
            }
          }
        }
      }
      Empty { visible: panel.dayEvents.length === 0; text: "Nothing scheduled." }

      // ---------------- tasks
      SectionHead { text: "Tasks"; count: panel.dayTasks.filter(t => !t.done).length; visible: Store.mock || Store.configured.todoist !== false }
      Repeater {
        model: panel.dayTasks
        Rectangle {
          id: taskRow
          required property var modelData
          width: content.width; height: 34; radius: 8
          color: tArea.containsMouse || panel.activeTaskId === modelData.id ? Theme.hover : "transparent"
          readonly property bool overdue: !modelData.done && modelData.day < Store.iso(Store.now)
          Rectangle {
            id: circle
            x: 8; width: 18; height: 18; radius: 9
            anchors.verticalCenter: parent.verticalCenter
            color: taskRow.modelData.done ? panel.priorityColor(taskRow.modelData.priority) : circleArea.containsMouse ? Qt.alpha(panel.priorityColor(taskRow.modelData.priority), 0.2) : "transparent"
            border.width: 1.6
            border.color: panel.priorityColor(taskRow.modelData.priority)
            Text { anchors.centerIn: parent; text: "✓"; font.pixelSize: 11; font.bold: true; visible: taskRow.modelData.done || circleArea.containsMouse
                   color: taskRow.modelData.done ? Theme.surface : panel.priorityColor(taskRow.modelData.priority) }
            MouseArea { id: circleArea; anchors.fill: parent; anchors.margins: -6; hoverEnabled: true; cursorShape: Qt.PointingHandCursor
                        onClicked: Store.setTaskDone(taskRow.modelData, !taskRow.modelData.done) }
          }
          Text {
            x: 36; width: parent.width - 36 - (od.visible ? od.width + 12 : 8)
            anchors.verticalCenter: parent.verticalCenter
            elide: Text.ElideRight
            text: taskRow.modelData.title
            color: taskRow.modelData.done ? Theme.muted : Theme.fg
            font.strikeout: taskRow.modelData.done
            font.family: Theme.font; font.pixelSize: Theme.body
            MouseArea { id: tArea; anchors.fill: parent; hoverEnabled: true; cursorShape: Qt.PointingHandCursor
                        onClicked: panel.editTask(taskRow.modelData)
                        onDoubleClicked: if (taskRow.modelData.link) Qt.openUrlExternally(taskRow.modelData.link) }
          }
          Text {
            id: od; visible: taskRow.overdue || taskRow.modelData.recurring
            anchors.right: parent.right; anchors.rightMargin: 8; anchors.verticalCenter: parent.verticalCenter
            text: taskRow.overdue ? Qt.formatDate(new Date(Store.fromIso(taskRow.modelData.day)), "MMM d") : "↻"
            color: taskRow.overdue ? Theme.error : Theme.muted; font.family: Theme.font; font.pixelSize: Theme.small
          }
        }
      }
      Empty {
        visible: panel.dayTasks.length === 0 || panel.dayTasks.every(t => t.done)
        text: panel.dayTasks.length && panel.isToday ? "All done for today." : panel.dayTasks.length ? "All done." : "No tasks."
      }
      Field {
        id: addTask
        width: content.width
        visible: Store.mock || Store.configured.todoist !== false
        placeholder: "Add task (A) · p1–p4 sets priority"
        onAccepted: { Store.addTask(text, panel.day); text = "" }
        // Esc leaves the field; the panel's keys (and a second Esc) take over.
        onEscaped: { text = ""; panel.forceActiveFocus() }
      }

      // ---------------- mail
      SectionHead { text: "Mail"; count: Store.mail.length; visible: Store.mock || Store.configured.google !== false }
      Repeater {
        model: Store.mail
        Rectangle {
          id: mailRow
          required property var modelData
          width: content.width; height: 58; radius: 8
          color: rowHover.hovered || panel.activeMailId === modelData.id ? Theme.hover : "transparent"
          // Passive, so it stays hovered over the row's own buttons.
          HoverHandler {
            id: rowHover
            onHoveredChanged: {
              if (hovered) hoverTimer.restart()
              else { hoverTimer.stop(); leaveTimer.restart() }
            }
          }
          Timer { id: hoverTimer; interval: 450; onTriggered: panel.previewMail(mailRow.modelData, false) }
          Timer { id: leaveTimer; interval: 250; onTriggered: if (!rowHover.hovered) panel.hideMailPreview() }
          Rectangle { x: 3; y: 12; width: 6; height: 6; radius: 3; color: Theme.primary; visible: mailRow.modelData.unread }
          Column {
            x: 14; y: 7; width: parent.width - 22
            spacing: 1
            Item {
              width: parent.width; height: fromT.implicitHeight
              Text { id: fromT; width: parent.width - when.width - 8; elide: Text.ElideRight; text: mailRow.modelData.from
                     color: Theme.fg; font.family: Theme.font; font.pixelSize: Theme.body; font.weight: mailRow.modelData.unread ? Font.DemiBold : Font.Normal }
              Text { id: when; anchors.right: parent.right; text: panel.mailTime(mailRow.modelData.date); color: Theme.muted; font.family: Theme.font; font.pixelSize: Theme.small; visible: !actions.visible }
            }
            Text { width: parent.width; elide: Text.ElideRight; text: mailRow.modelData.subject; color: Theme.fg; font.family: Theme.font; font.pixelSize: Theme.small }
            Text { width: parent.width; elide: Text.ElideRight; text: mailRow.modelData.snippet; color: Theme.muted; font.family: Theme.font; font.pixelSize: Theme.small }
          }
          MouseArea {
            id: mArea
            anchors.fill: parent; cursorShape: Qt.PointingHandCursor
            onClicked: panel.previewMail(mailRow.modelData, true)
            onDoubleClicked: Qt.openUrlExternally(mailRow.modelData.link)
          }
          Row {
            id: actions
            visible: rowHover.hovered
            anchors.right: parent.right; anchors.rightMargin: 6; y: 4
            spacing: 2
            Btn { text: "↗"; square: true; height: 22; tip: "Open in Gmail"; onClicked: Qt.openUrlExternally(mailRow.modelData.link) }
            Btn { text: "Archive"; height: 22; fontSize: Theme.small; onClicked: { panel.hideMailPreview(); Store.archiveMail(mailRow.modelData) } }
          }
        }
      }
      Empty { visible: Store.mail.length === 0 && (Store.mock || Store.configured.google !== false); text: "Inbox zero." }
    }
  }

  // --------------------------------------------------------------- menu --
  Rectangle {
    id: menu
    visible: false
    z: 20
    anchors.right: parent.right; anchors.rightMargin: 14
    y: 56
    width: 220
    height: menuCol.implicitHeight + 10
    radius: 10
    color: Theme.surfaceVariant
    border.color: Theme.line
    Column {
      id: menuCol
      x: 5; y: 5; width: parent.width - 10
      MenuItem { text: Store.account ? "Reconnect Google (" + Store.account + ")" : "Connect Google"; onClicked: Store.connectGoogle() }
      MenuItem { text: "Set up keys…"; onClicked: Store.openSetup() }
      MenuItem { text: "Open backups and write log"; onClicked: Qt.openUrlExternally("file://" + (Quickshell.env("XDG_STATE_HOME") || Quickshell.env("HOME") + "/.local/state") + "/glance") }
      MenuItem { text: "Quit Glance"; onClicked: Qt.quit() }
    }
  }

  component MenuItem: Rectangle {
    id: mi
    property string text
    signal clicked()
    width: parent.width; height: 30; radius: 6
    color: miArea.containsMouse ? Theme.hover : "transparent"
    Text { x: 10; anchors.verticalCenter: parent.verticalCenter; width: parent.width - 20; elide: Text.ElideRight; text: mi.text; color: Theme.fg; font.family: Theme.font; font.pixelSize: Theme.body }
    MouseArea { id: miArea; anchors.fill: parent; hoverEnabled: true; onClicked: { menu.visible = false; mi.clicked() } }
  }

  component SectionHead: Item {
    id: sh
    property string text
    property int count: 0
    default property alias extra: extraRow.data
    width: content.width; height: 32
    Text { anchors.bottom: parent.bottom; anchors.bottomMargin: 6; text: sh.text.toUpperCase(); color: Theme.muted; font.family: Theme.font; font.pixelSize: Theme.small; font.weight: Font.DemiBold; font.letterSpacing: 1 }
    Text { anchors.bottom: parent.bottom; anchors.bottomMargin: 6; x: 70; text: sh.count > 0 ? sh.count : ""; color: Theme.outline; font.family: Theme.font; font.pixelSize: Theme.small }
    Row { id: extraRow; anchors.right: parent.right; anchors.bottom: parent.bottom; anchors.bottomMargin: 2 }
  }

  component Empty: Text {
    width: content.width
    leftPadding: 8; topPadding: 2; bottomPadding: 4
    color: Theme.muted; font.family: Theme.font; font.pixelSize: Theme.small; font.italic: true
  }
}
