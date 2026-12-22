import QtQuick

// A compact text or symbol button. variant: "ghost" (default), "primary", "danger", "outline".
Rectangle {
  id: btn
  property string text: ""
  property string variant: "ghost"
  property string tip: ""
  property bool enabled2: true
  property int fontSize: Theme.body
  property bool square: false
  signal clicked()
  signal rightClicked()

  implicitHeight: 28
  implicitWidth: square ? implicitHeight : label.implicitWidth + 20
  radius: 8
  opacity: enabled2 ? 1 : 0.4
  color: variant === "primary" ? (area.containsMouse ? Qt.lighter(Theme.primary, 1.1) : Theme.primary)
       : variant === "danger" ? (area.containsMouse ? Qt.alpha(Theme.error, 0.3) : Qt.alpha(Theme.error, 0.18))
       : area.containsMouse ? Theme.hover : "transparent"
  border.width: variant === "outline" ? 1 : 0
  border.color: Theme.line

  Text {
    id: label
    anchors.centerIn: parent
    text: btn.text
    font.family: Theme.font
    font.pixelSize: btn.fontSize
    font.weight: btn.variant === "primary" ? Font.DemiBold : Font.Normal
    color: btn.variant === "primary" ? Theme.fgOnPrimary : btn.variant === "danger" ? Theme.error : Theme.fg
  }
  MouseArea {
    id: area
    anchors.fill: parent
    hoverEnabled: true
    acceptedButtons: Qt.LeftButton | Qt.RightButton
    cursorShape: btn.enabled2 ? Qt.PointingHandCursor : Qt.ArrowCursor
    onClicked: m => { if (!btn.enabled2) return; if (m.button === Qt.RightButton) btn.rightClicked(); else btn.clicked() }
  }
  Tip { text: btn.tip; shown: area.containsMouse && btn.tip !== "" }
}
