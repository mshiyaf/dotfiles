--!nonstrict
local KEY = "privacy_state"
local busy = false
local pending = nil
local completed = nil
local generation = 0
local deadline = 0
local nextCheck = 0
local initialized = false
local snapshot = { loading = true, enabled = false, protected = false, error = "" }
local configured = noctalia.getConfig("private_mode") == true
local invoke
local uv = noctalia.expandPath("~/.local/bin/uv")
if not noctalia.fileExists(uv) then uv = "uv" end

local function publish()
  noctalia.state.set(KEY, snapshot)
end

invoke = function(action)
  if busy then
    if action ~= "status" then pending = action end
    return
  end
  busy = true
  generation = generation + 1
  local request = generation
  local timeout = action == "status" and 10000 or 60000
  deadline = noctalia.nowMs() + timeout + 5000
  if action ~= "status" or not initialized then
    snapshot.loading = true
    publish()
  end
  local started = noctalia.runAsync({ uv, "run", "--script", noctalia.pluginDir() .. "/controller.py", action, "--tile" }, function(result)
    -- Keep this callback tiny. A CPU-budget exception here used to strand busy.
    if request == generation then completed = result end
  end, timeout)
  if not started then
    busy = false
    initialized = true
    snapshot.loading = false
    nextCheck = noctalia.nowMs() + 10000
    snapshot.error = "Could not start privacy controller"
    snapshot.protected = false
    publish()
  end
end

noctalia.state.watch("privacy_command", function(command)
  if type(command) == "table" and command.action then invoke(command.action) end
end)

function onConfigChanged()
  local desired = noctalia.getConfig("private_mode") == true
  if desired ~= configured then
    configured = desired
    if desired ~= snapshot.enabled then invoke(desired and "on" or "off") end
  end
end

function onIpc(event)
  if event == "toggle" or event == "on" or event == "off" or event == "status" then invoke(event) end
end

function update()
  if busy and (completed or noctalia.nowMs() >= deadline) then
    initialized = true
    local result = completed
    completed = nil
    -- Release busy before touching the result or publishing to the shortcut.
    busy = false
    snapshot.loading = false
    snapshot.protected = false
    snapshot.error = "Privacy check timed out; click to retry"
    if result then
      local enabled, protected, message = string.match(result.stdout or "", "^([01]) ([01]) ([^\r\n]*)[\r\n]*$")
      if enabled then
        snapshot.enabled = enabled == "1"
        snapshot.protected = protected == "1"
        snapshot.error = message
      else
        snapshot.error = "Could not read privacy state; click to retry"
        noctalia.log(result.stderr or "Privacy controller returned no output")
      end
    else
      generation = generation + 1 -- Ignore a callback arriving after the watchdog fired.
    end
    publish()
    if snapshot.error ~= "" then noctalia.log(snapshot.error) end
    nextCheck = noctalia.nowMs() + (snapshot.enabled and 2000 or 10000)
  elseif not busy and (pending or noctalia.nowMs() >= nextCheck) then
    local action = pending or "status"
    pending = nil
    invoke(action)
  end
end

noctalia.setUpdateInterval(250)
-- A shell/plugin restart must not silently turn off an existing private session.
invoke("status")
