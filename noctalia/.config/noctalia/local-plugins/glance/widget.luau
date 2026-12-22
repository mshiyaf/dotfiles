--!nonstrict
-- Bar widget: the current or next event from Glance's cache, and a button for
-- the panel. All data comes from the panel's backend; this never calls Google.

local MAX_TITLE = 28
local STALE_MS = 15 * 60 * 1000

local snapshot = nil
local cacheMtime = -1

local function cachePath()
  local base = noctalia.getenv("XDG_RUNTIME_DIR")
  if not base or base == "" then
    return nil
  end
  return base .. "/glance/cache.json"
end

local function ctl(fn)
  noctalia.runAsync({ noctalia.expandPath("~/.local/bin/glance-ctl"), fn }, function(result)
    if result.exitCode ~= 0 then
      noctalia.log(`glance: glance-ctl {fn} failed ({result.exitCode}): {result.stderr or ""}`)
    end
  end, 15000)
end

local function load()
  local path = cachePath()
  local info = path and noctalia.fileInfo(path)
  if not info then
    snapshot = nil
    return
  end
  if info.mtime == cacheMtime then
    return
  end
  cacheMtime = info.mtime
  local decoded = noctalia.json.decode(noctalia.readFile(path) or "")
  if type(decoded) == "table" and decoded.ok then
    snapshot = decoded
  end
end

local function shorten(text)
  if #text <= MAX_TITLE then
    return text
  end
  return string.sub(text, 1, MAX_TITLE - 1) .. "…"
end

local function clock(ms)
  return noctalia.formatTime("{:%-I:%M %p}", math.floor(ms / 1000))
end

local function relative(ms)
  local mins = math.max(0, math.ceil(ms / 60000))
  if mins < 60 then
    return `{mins}m`
  end
  local h, m = math.floor(mins / 60), mins % 60
  return m == 0 and `{h}h` or `{h}h {m}m`
end

-- Today's timed events that are not declined and not over.
local function upcoming(now)
  local today = noctalia.formatTime("{:%Y%m%d}", math.floor(now / 1000))
  local out = {}
  for _, ev in ipairs(snapshot and snapshot.events or {}) do
    if not ev.allDay and ev.responseStatus ~= "declined" and ev["end"] > now
      and noctalia.formatTime("{:%Y%m%d}", math.floor(ev.start / 1000)) <= today
      and noctalia.formatTime("{:%Y%m%d}", math.floor(ev["end"] / 1000) - 1) >= today then
      table.insert(out, ev)
    end
  end
  table.sort(out, function(a, b)
    return a.start < b.start
  end)
  return out
end

local function render()
  load()
  local now = noctalia.nowMs()
  local events = upcoming(now)
  local current, nextEv = nil, nil
  for _, ev in ipairs(events) do
    if ev.start <= now and not current then
      current = ev
    elseif ev.start > now and not nextEv then
      nextEv = ev
    end
  end

  local glyphColor = "on_surface"
  local text = nil
  local lookahead = (tonumber(noctalia.getConfig("lookahead_minutes")) or 120) * 60000
  if current then
    text = `{shorten(current.title)} · until {clock(current["end"])}`
    glyphColor = "primary"
  elseif nextEv and nextEv.start - now <= lookahead then
    text = `{shorten(nextEv.title)} in {relative(nextEv.start - now)}`
    if nextEv.start - now <= 5 * 60000 then
      glyphColor = "error"
    end
  end

  local vertical = barWidget.isVertical()
  local children = { ui.glyph({ key = "icon", name = "calendar-event", size = 16, color = glyphColor }) }
  if text and noctalia.getConfig("show_next") ~= false and not vertical then
    table.insert(children, ui.label({ key = "next", text = text, maxLines = 1 }))
  end
  barWidget.render((vertical and ui.column or ui.row)({ gap = 6, align = "center" }, children))

  if not snapshot then
    barWidget.setTooltip("Glance: starting…\nClick for today · right-click for the week")
    return
  end
  local rows = {}
  for i, ev in ipairs(events) do
    if i > 6 then
      break
    end
    table.insert(rows, { key = clock(ev.start), value = shorten(ev.title) })
  end
  if #rows == 0 then
    table.insert(rows, { key = "Today", value = "nothing left" })
  end
  local todayIso = noctalia.formatTime("{:%Y-%m-%d}", math.floor(now / 1000))
  local open = 0
  for _, t in ipairs(snapshot.tasks or {}) do
    if not t.done and t.day <= todayIso then
      open += 1
    end
  end
  table.insert(rows, { key = "Tasks", value = `{open} open` })
  table.insert(rows, { key = "Mail", value = `{#(snapshot.mail or {})} in inbox` })
  if snapshot.mock then
    table.insert(rows, { key = "Data", value = "sample (run glance setup)" })
  elseif now - (snapshot.fetchedAt or 0) > STALE_MS then
    table.insert(rows, { key = "Synced", value = clock(snapshot.fetchedAt or 0) })
  end
  barWidget.setTooltip(rows)
end

noctalia.setUpdateInterval(20000)
ctl("start")
render()

function update()
  render()
end

function onConfigChanged()
  render()
end

function onClick()
  ctl("toggle")
end

function onRightClick()
  ctl("toggleWeek")
end
