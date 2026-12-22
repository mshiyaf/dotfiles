import QtQuick

// A labelled checkbox.
Item {
  id: check
  property bool checked: false
  property string text: ""
  property bool enabled2: true
  signal toggled(bool value)
  implicitWidth: row.implicitWidth
  implicitHeight: 24
  opacity: enabled2 ? 1 : 0.5
  Row {
    id: row
    anchors.verticalCenter: parent.verticalCenter
    spacing: 8
    Rectangle {
      width: 18; height: 18; radius: 5
      color: check.checked ? Theme.primary : "transparent"
      border.width: check.checked ? 0 : 1.5
      border.color: Theme.outline
      Text { anchors.centerIn: parent; text: "✓"; visible: check.checked; color: Theme.fgOnPrimary; font.pixelSize: 12; font.bold: true }
    }
    Text { text: check.text; color: Theme.fg; font.family: Theme.font; font.pixelSize: Theme.body; anchors.verticalCenter: parent.verticalCenter }
  }
  MouseArea {
    anchors.fill: parent
    cursorShape: Qt.PointingHandCursor
    enabled: check.enabled2
    onClicked: check.toggled(!check.checked)
  }
}
