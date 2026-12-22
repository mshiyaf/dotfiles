pragma Singleton
import QtQuick
import Quickshell
import Quickshell.Io

// Noctalia's palette, read from its generated colors.json and followed live,
// so the panel matches the bar after every wallpaper or scheme change.
Singleton {
  id: theme

  property var c: ({})
  readonly property color primary: c.mPrimary || "#e6b450"
  readonly property color fgOnPrimary: c.mOnPrimary || "#0b0e14"
  readonly property color secondary: c.mSecondary || "#aad94c"
  readonly property color tertiary: c.mTertiary || "#39bae6"
  readonly property color surface: c.mSurface || "#0b0e14"
  readonly property color surfaceVariant: c.mSurfaceVariant || "#1e222a"
  readonly property color fg: c.mOnSurface || "#d1d1c7"
  readonly property color muted: c.mOnSurfaceVariant || "#8e959e"
  readonly property color outline: c.mOutline || "#565b66"
  readonly property color error: c.mError || "#d95757"
  readonly property color hover: Qt.alpha(fg, 0.07)
  readonly property color line: Qt.alpha(outline, 0.45)

  readonly property string font: "Noto Sans"
  readonly property int radius: 14
  readonly property int small: 11
  readonly property int body: 13
  readonly property int title: 16

  function alpha(col, a) { return Qt.alpha(col, a) }

  FileView {
    path: (Quickshell.env("XDG_CONFIG_HOME") || (Quickshell.env("HOME") + "/.config")) + "/noctalia/colors.json"
    watchChanges: true
    printErrors: false
    onFileChanged: reload()
    onLoaded: {
      try { theme.c = JSON.parse(text()) } catch (e) { /* keep the last palette */ }
    }
  }
}
