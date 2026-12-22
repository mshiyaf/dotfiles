import QtQuick

// A small tooltip under its parent, shown after a short hover.
Rectangle {
  id: tip
  property string text: ""
  property bool shown: false
  visible: opacity > 0
  opacity: shown && timer.ready ? 1 : 0
  Behavior on opacity { NumberAnimation { duration: 120 } }
  z: 100
  anchors.top: parent.bottom
  anchors.topMargin: 4
  anchors.horizontalCenter: parent.horizontalCenter
  width: t.implicitWidth + 14
  height: t.implicitHeight + 8
  radius: 6
  color: Theme.surfaceVariant
  border.color: Theme.line
  Text { id: t; anchors.centerIn: parent; text: tip.text; color: Theme.fg; font.family: Theme.font; font.pixelSize: Theme.small }
  Timer { id: timer; property bool ready: false; interval: 450; running: tip.shown; onTriggered: ready = true }
  onShownChanged: if (!shown) timer.ready = false
}
