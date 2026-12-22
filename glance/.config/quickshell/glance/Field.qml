import QtQuick

// A single-line (or multi-line) text field in the panel's style.
Rectangle {
  id: field
  property alias text: input.text
  property string placeholder: ""
  property bool multiline: false
  property bool readOnly: false
  property alias inputItem: input
  property int fontSize: Theme.body
  signal accepted()
  signal escaped()
  function focusField() { input.forceActiveFocus() }

  implicitHeight: multiline ? 84 : 32
  radius: 8
  color: Qt.alpha(Theme.fg, readOnly ? 0.02 : 0.05)
  border.width: 1
  border.color: input.activeFocus ? Theme.primary : Theme.line

  Flickable {
    id: flick
    anchors.fill: parent
    anchors.margins: 8
    contentHeight: input.contentHeight
    clip: true
    interactive: field.multiline
    TextEdit {
      id: input
      width: flick.width
      height: field.multiline ? Math.max(contentHeight, flick.height) : flick.height
      readOnly: field.readOnly
      wrapMode: field.multiline ? TextEdit.Wrap : TextEdit.NoWrap
      verticalAlignment: field.multiline ? TextEdit.AlignTop : TextEdit.AlignVCenter
      color: Theme.fg
      selectionColor: Qt.alpha(Theme.primary, 0.4)
      selectedTextColor: Theme.fg
      font.family: Theme.font
      font.pixelSize: field.fontSize
      selectByMouse: true
      onCursorRectangleChanged: if (field.multiline) {
        if (cursorRectangle.y < flick.contentY) flick.contentY = cursorRectangle.y
        else if (cursorRectangle.y + cursorRectangle.height > flick.contentY + flick.height)
          flick.contentY = cursorRectangle.y + cursorRectangle.height - flick.height
      }
      Keys.onPressed: e => {
        if (e.key === Qt.Key_Escape) { field.escaped(); e.accepted = true }
        else if ((e.key === Qt.Key_Return || e.key === Qt.Key_Enter) && (!field.multiline || (e.modifiers & Qt.ControlModifier))) {
          field.accepted(); e.accepted = true
        } else if (!field.multiline && e.key === Qt.Key_Tab) {
          const next = input.nextItemInFocusChain(true); if (next) next.forceActiveFocus(); e.accepted = true
        }
      }
      Text {
        visible: input.text.length === 0
        text: field.placeholder
        color: Theme.muted
        font: input.font
        anchors.verticalCenter: field.multiline ? undefined : parent.verticalCenter
      }
    }
  }
}
