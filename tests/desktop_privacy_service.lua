-- Run from the repository root with lua tests/desktop_privacy_service.lua.
local now = 0
local callback, snapshot, command, action
noctalia = {
  expandPath = function(path) return path end,
  fileExists = function() return false end,
  getConfig = function() return false end,
  pluginDir = function() return "." end,
  state = {
    set = function(_, value) snapshot = value end,
    watch = function(_, handler) command = handler end,
  },
  nowMs = function() return now end,
  setUpdateInterval = function() end,
  log = function() end,
  runAsync = function(args, handler)
    action = args[5]
    callback = handler
    return true
  end,
}

dofile("noctalia/.config/noctalia/local-plugins/privacy/service.luau")
assert(snapshot.loading and action == "status")
callback({stdout = "0 0 "}) -- Noctalia strips the final newline.
update()
assert(not snapshot.loading and snapshot.error == "")

now = 11000
update()
assert(not snapshot.loading)
local stale = callback
command({action = "toggle"})
now = 27000
update()
assert(not snapshot.loading and snapshot.error:find("timed out"))
update()
assert(snapshot.loading and action == "toggle")
stale({stdout = "0 0 "})
update()
assert(snapshot.loading)
callback({stdout = "1 1 "})
update()
assert(not snapshot.loading and snapshot.protected)

onIpc("status")
callback({stdout = "invalid"})
update()
assert(not snapshot.loading and not snapshot.protected and snapshot.error:find("retry"))
