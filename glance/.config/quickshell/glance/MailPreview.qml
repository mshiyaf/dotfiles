import QtQuick

// Subject, sender, date, body and links of one message, beside the panel.
// Hover shows it; a click pins it until closed.
Rectangle {
  id: preview
  property var mail: null
  property var detail: null
  property bool pinned: false
  property string loadError: ""
  readonly property bool hovered: hover.hovered
  signal closeRequested()

  width: 420
  radius: Theme.radius
  color: Theme.surface
  border.color: pinned ? Qt.alpha(Theme.primary, 0.6) : Theme.line
  HoverHandler { id: hover }

  // Fetch the body whenever another message is shown.
  onMailChanged: {
    detail = null
    loadError = ""
    if (!mail) return
    const id = mail.id
    Store.mailBody(mail, r => {
      if (!preview.mail || preview.mail.id !== id) return
      if (r.ok) preview.detail = r.mail
      else preview.loadError = r.error
    })
  }

  Column {
    id: head
    x: 16; y: 14; width: parent.width - 32
    spacing: 4
    Item {
      width: parent.width; height: subj.implicitHeight
      Text { id: subj; width: parent.width - 34; wrapMode: Text.WordWrap; maximumLineCount: 3; elide: Text.ElideRight
             text: preview.mail ? preview.mail.subject : ""; color: Theme.fg; font.family: Theme.font; font.pixelSize: Theme.title; font.weight: Font.DemiBold }
      Btn { anchors.right: parent.right; text: "✕"; square: true; visible: preview.pinned; onClicked: preview.closeRequested() }
    }
    Text { width: parent.width; elide: Text.ElideRight
           text: preview.mail ? preview.mail.from + (preview.mail.fromEmail && preview.mail.fromEmail !== preview.mail.from ? "  <" + preview.mail.fromEmail + ">" : "") : ""
           color: Theme.fg; font.family: Theme.font; font.pixelSize: Theme.small }
    Text { text: preview.mail ? Qt.formatDateTime(new Date(preview.mail.date), "ddd, MMM d yyyy · h:mm AP") : ""
           color: Theme.muted; font.family: Theme.font; font.pixelSize: Theme.small }
    Row {
      topPadding: 4; spacing: 6
      Btn { text: "Open in Gmail"; variant: "outline"; onClicked: Qt.openUrlExternally(preview.mail.link) }
      Btn { text: "Archive"; variant: "outline"; onClicked: { const m = preview.mail; preview.closeRequested(); Store.archiveMail(m) } }
    }
    Rectangle { width: parent.width; height: 1; color: Theme.line }
  }

  Flickable {
    anchors.top: head.bottom; anchors.topMargin: 8
    anchors.bottom: parent.bottom; anchors.bottomMargin: 12
    x: 16; width: parent.width - 32
    contentHeight: bodyCol.implicitHeight
    clip: true
    boundsBehavior: Flickable.StopAtBounds
    Column {
      id: bodyCol
      width: parent.width
      spacing: 10
      Text {
        width: parent.width
        wrapMode: Text.Wrap
        textFormat: Text.PlainText
        text: preview.loadError ? preview.loadError : preview.detail ? preview.detail.body : (preview.mail ? preview.mail.snippet + "\n\nLoading…" : "")
        color: preview.loadError ? Theme.error : Theme.fg
        font.family: Theme.font; font.pixelSize: Theme.body
        lineHeight: 1.15
      }
      Column {
        width: parent.width
        spacing: 2
        visible: !!(preview.detail && preview.detail.links.length)
        Text { text: "LINKS"; color: Theme.muted; font.family: Theme.font; font.pixelSize: Theme.small; font.weight: Font.DemiBold; font.letterSpacing: 1 }
        Repeater {
          model: preview.detail ? preview.detail.links : []
          Text {
            required property string modelData
            width: bodyCol.width; elide: Text.ElideMiddle
            text: modelData; color: linkArea.containsMouse ? Theme.primary : Theme.tertiary
            font.family: Theme.font; font.pixelSize: Theme.small; font.underline: linkArea.containsMouse
            MouseArea { id: linkArea; anchors.fill: parent; hoverEnabled: true; cursorShape: Qt.PointingHandCursor; onClicked: Qt.openUrlExternally(modelData) }
          }
        }
      }
    }
  }
}
