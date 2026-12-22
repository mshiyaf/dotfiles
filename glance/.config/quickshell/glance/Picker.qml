import QtQuick

// A drop-down list. options: [{ label, value, color? }].
Rectangle {
  id: picker
  property var options: []
  property var value: null
  property bool enabled2: true
  signal picked(var value)
  readonly property var current: options.find(o => o.value === value) || null

  implicitHeight: 32
  radius: 8
  color: Qt.alpha(Theme.fg, 0.05)
  border.width: 1
  border.color: list.visible ? Theme.primary : Theme.line
  opacity: enabled2 ? 1 : 0.5

  Row {
    anchors.fill: parent; anchors.leftMargin: 10; anchors.rightMargin: 10
    spacing: 8
    Rectangle { width: 10; height: 10; radius: 5; anchors.verticalCenter: parent.verticalCenter; visible: !!(picker.current && picker.current.color); color: picker.current && picker.current.color ? picker.current.color : "transparent" }
    Text {
      anchors.verticalCenter: parent.verticalCenter
      width: parent.width - 40
      text: picker.current ? picker.current.label : "-"
      elide: Text.ElideRight
      color: Theme.fg; font.family: Theme.font; font.pixelSize: Theme.body
    }
  }
  Text { anchors.right: parent.right; anchors.rightMargin: 10; anchors.verticalCenter: parent.verticalCenter; text: "▾"; color: Theme.muted }
  MouseArea { anchors.fill: parent; enabled: picker.enabled2; cursorShape: Qt.PointingHandCursor; onClicked: list.visible = !list.visible }

  Rectangle {
    id: list
    visible: false
    z: 50
    anchors.top: parent.bottom; anchors.topMargin: 4
    width: parent.width
    height: Math.min(col.implicitHeight + 8, 220)
    radius: 8
    color: Theme.surfaceVariant
    border.color: Theme.line
    Flickable {
      anchors.fill: parent; anchors.margins: 4
      contentHeight: col.implicitHeight; clip: true
      Column {
        id: col
        width: parent.width
        Repeater {
          model: picker.options
          Rectangle {
            required property var modelData
            width: col.width; height: 30; radius: 6
            color: ma.containsMouse ? Theme.hover : "transparent"
            Row {
              anchors.fill: parent; anchors.leftMargin: 8; spacing: 8
              Rectangle { width: 10; height: 10; radius: 5; anchors.verticalCenter: parent.verticalCenter; visible: !!modelData.color; color: modelData.color || "transparent" }
              Text { anchors.verticalCenter: parent.verticalCenter; text: modelData.label; color: Theme.fg; font.family: Theme.font; font.pixelSize: Theme.body; font.bold: modelData.value === picker.value }
            }
            MouseArea { id: ma; anchors.fill: parent; hoverEnabled: true; onClicked: { list.visible = false; picker.picked(modelData.value) } }
          }
        }
      }
    }
  }
}
