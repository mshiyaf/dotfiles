pragma Singleton
import QtQuick
import Quickshell
import Quickshell.Io

// Data and every change to it. Reads and writes go through the `glance`
// backend (~/.local/bin/glance), one process per call. Changes show at once
// and are rolled back by a fresh sync when Google or Todoist refuses them.
Singleton {
  id: store

  readonly property string backend: Quickshell.env("HOME") + "/.local/bin/glance"
  readonly property string session: Date.now().toString(36)
  readonly property int dayMs: 86400000

  // Loaded data.
  property var events: []
  property var calendars: []
  property var tasks: []
  property var mail: []
  property string account: ""
  property bool mock: false
  property var configured: ({})
  property string loadedStart: ""
  property real fetchedAt: 0
  property int syncing: 0
  property int writing: 0
  property bool connecting: false

  // One short failure line for the header; cleared on the next good sync.
  property string errorLine: ""
  property bool authExpired: false

  // View state shared by the panel, the week view and IPC.
  property real selectedDay: startOfDay(Date.now())
  property real weekStart: mondayOf(Date.now())
  property real now: Date.now()

  // Undo: each entry is { label, run: function }.
  property var undoStack: []
  readonly property string undoLabel: undoStack.length ? undoStack[undoStack.length - 1].label : ""

  readonly property var writableCalendars: calendars.filter(c => c.writable)

  // ---------------------------------------------------------- dates --
  function startOfDay(t) { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime() }
  function addDays(t, n) { const d = new Date(t); d.setDate(d.getDate() + n); return d.getTime() }
  function mondayOf(t) { const d = new Date(startOfDay(t)); const wd = (d.getDay() + 6) % 7; return addDays(d.getTime(), -wd) }
  function iso(t) {
    const d = new Date(t)
    return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0")
  }
  function fromIso(s) { const p = s.split("-"); return new Date(+p[0], +p[1] - 1, +p[2]).getTime() }
  function hm(t) { return Qt.formatTime(new Date(t), "h:mm AP").replace(":00 ", " ") }
  function isToday(t) { return startOfDay(t) === startOfDay(now) }

  function eventsOn(day) {
    const s = startOfDay(day), e = addDays(s, 1)
    return events.filter(ev => ev.start < e && ev.end > s && !(ev.allDay && ev.end <= s))
  }
  function tasksOn(day) {
    const d = iso(day), today = iso(now)
    return tasks.filter(t => t.day === d || (d === today && !t.done && t.day < today))
  }

  // -------------------------------------------------------- process --
  Component {
    id: procComp
    Process {
      id: proc
      property var done: null
      property bool finished: false
      stdout: StdioCollector {
        onStreamFinished: proc.finish(text)
      }
      stderr: StdioCollector { id: errOut }
      function finish(text) {
        if (finished) return
        finished = true
        let r
        try { r = JSON.parse(text) } catch (e) {
          r = { ok: false, code: "backend", error: "glance backend failed: " + (errOut.text || text || "no output").trim().split("\n").pop().slice(0, 160) }
        }
        if (done) done(r)
        proc.destroy()
      }
      onExited: code => { if (code !== 0) Qt.callLater(() => finish("")) }
    }
  }

  function run(args, done) {
    const p = procComp.createObject(store, { command: [backend].concat(args), done: done })
    p.running = true
  }

  function writeArgs(args) {
    return args.concat(["--session", session, "--week", iso(weekStart)])
  }

  function fail(r) {
    errorLine = r.error || "Something went wrong"
    authExpired = r.code === "auth"
    refresh(true)
  }

  // ----------------------------------------------------------- sync --
  function rangeStart() { return mondayOf(selectedDay) }

  function refresh(force) {
    const start = iso(rangeStart())
    if (!force && syncing && start === loadedStart) return
    syncing++
    const todayInRange = startOfDay(now) >= fromIso(start) && startOfDay(now) < addDays(fromIso(start), 7)
    const args = ["sync", "--start", start, "--days", "7"]
    if (todayInRange) args.push("--cache")
    run(args, r => {
      syncing--
      if (!r.ok) { errorLine = r.error; return }
      if (r.start !== iso(rangeStart())) return  // the view moved on while this ran
      events = r.events; calendars = r.calendars; tasks = r.tasks; mail = r.mail
      account = r.account || ""; mock = !!r.mock; configured = r.configured || {}
      loadedStart = r.start; fetchedAt = r.fetchedAt
      const errs = r.errors || {}
      const lines = ["google", "todoist", "mail"].filter(k => errs[k]).map(k => errs[k])
      authExpired = !!errs.authExpired || (errs.google || "").indexOf("not connected") >= 0
      errorLine = lines.join(" · ")
    })
  }

  // Keep the loaded week in step with the day being looked at.
  onSelectedDayChanged: if (iso(rangeStart()) !== loadedStart) refresh(false)
  // The week view moves by weeks: follow it with today when it is in view,
  // else that week's Monday.
  onWeekStartChanged: {
    if (mondayOf(selectedDay) === weekStart) return
    selectedDay = mondayOf(now) === weekStart ? startOfDay(now) : weekStart
  }

  Timer {
    interval: 5 * 60 * 1000; running: true; repeat: true
    onTriggered: store.refresh(false)
  }
  Timer {
    interval: 30 * 1000; running: true; repeat: true; triggeredOnStart: true
    onTriggered: {
      const before = store.startOfDay(store.now)
      store.now = Date.now()
      if (store.startOfDay(store.now) !== before && store.startOfDay(store.selectedDay) === before)
        store.selectedDay = store.startOfDay(store.now)
    }
  }
  Component.onCompleted: refresh(true)

  function connectGoogle() {
    if (connecting) return
    connecting = true
    errorLine = "Finish signing in to Google in your browser…"
    run(["connect"], r => {
      connecting = false
      if (!r.ok) { errorLine = r.error; return }
      errorLine = ""
      authExpired = false
      refresh(true)
    })
  }

  function openSetup() {
    Quickshell.execDetached(["sh", "-c", 'exec "${TERMINAL:-kitty}" -e "$0" setup', backend])
  }

  // ---------------------------------------------------------- undo --
  function pushUndo(label, fn) {
    undoStack = undoStack.concat([{ label: label, run: fn }]).slice(-30)
  }
  function undo() {
    if (!undoStack.length) return
    const top = undoStack[undoStack.length - 1]
    undoStack = undoStack.slice(0, -1)
    top.run()
  }

  // --------------------------------------------------------- tasks --
  function replaceTask(id, patch) {
    tasks = tasks.map(t => t.id === id ? Object.assign({}, t, patch) : t)
  }

  function setTaskDone(task, done, record) {
    replaceTask(task.id, { done: done })
    writing++
    run(writeArgs([done ? "task-close" : "task-reopen", task.id]), r => {
      writing--
      if (!r.ok) return fail(r)
      if (task.recurring && done) refresh(true)  // Todoist moved it to its next date
      if (record !== false)
        pushUndo(done ? "Complete task" : "Reopen task", () => setTaskDone(task, !done, false))
    })
  }

  // The patch that puts back what `patch` changes on `before`.
  function inverseTaskPatch(before, patch) {
    const inv = {}
    if ("title" in patch) inv.title = before.title
    if ("description" in patch) inv.description = before.description || ""
    if ("priority" in patch) inv.priority = before.priority
    if ("due" in patch) {
      if (!before.due) inv.due = null
      else if (before.recurring || before.due.indexOf("T") >= 0) inv.due = { string: before.dueString }
      else inv.due = { date: before.due }
    }
    return inv
  }

  // Change a task's title, description, priority or due date.
  // patch.due: null (no date), { date }, or { string } in Todoist's own words.
  function updateTask(task, patch, record) {
    const local = {}
    if ("title" in patch) local.title = patch.title.trim()
    if ("description" in patch) local.description = patch.description
    if ("priority" in patch) local.priority = patch.priority
    if ("due" in patch && (!patch.due || patch.due.date)) {
      const d = patch.due ? patch.due.date : ""
      Object.assign(local, { day: d, due: d, dueString: "", recurring: false })
    }
    replaceTask(task.id, local)
    tasks = tasks.filter(t => t.day)
    writing++
    run(writeArgs(["task-update", task.id, JSON.stringify(patch)]), r => {
      writing--
      if (!r.ok) return fail(r)
      const exists = tasks.some(t => t.id === task.id)
      if (r.task.day === "") tasks = tasks.filter(t => t.id !== task.id)
      else if (exists) tasks = tasks.map(t => t.id === task.id ? (r.partial ? Object.assign({}, t, r.task) : Object.assign({}, r.task, { project: t.project })) : t)
      else tasks = tasks.concat([Object.assign({}, task, r.task)])
      if (record !== false) {
        const inv = inverseTaskPatch(task, patch)
        pushUndo("Edit task", () => updateTask(Object.assign({}, task, r.task), inv, false))
      }
    })
  }

  function addTask(text, day) {
    const clean = text.trim()
    if (!clean) return
    const tmp = { id: "tmp-" + Date.now(), title: clean.replace(/\b[pP][1-4]\b/, "").trim(), priority: 4,
                  day: iso(day), due: iso(day), recurring: false, done: false, link: "" }
    tasks = tasks.concat([tmp])
    writing++
    run(writeArgs(["task-add", clean, "--date", iso(day)]), r => {
      writing--
      if (!r.ok) return fail(r)
      tasks = tasks.map(t => t.id === tmp.id ? r.task : t)
      pushUndo("Add task", () => setTaskDone(r.task, true, false))
    })
  }

  // ---------------------------------------------------------- mail --
  function archiveMail(m, record) {
    mail = mail.filter(x => x.id !== m.id)
    writing++
    run(writeArgs(["mail-archive", m.id]), r => {
      writing--
      if (!r.ok) return fail(r)
      if (record !== false) pushUndo("Archive mail", () => unarchiveMail(m))
    })
  }
  function unarchiveMail(m) {
    mail = mail.concat([m]).sort((a, b) => b.date - a.date)
    writing++
    run(writeArgs(["mail-unarchive", m.id]), r => { writing--; if (!r.ok) fail(r) })
  }
  function mailBody(m, done) {
    run(["mail-body", m.id, "--account", account], done)
  }

  // -------------------------------------------------------- events --
  function prevOf(ev) {
    return { calendarId: ev.calendarId, allDay: ev.allDay, start: ev.start, end: ev.end, notes: ev.notes || "" }
  }

  // Save a new or changed event. `scope` is "this" or "series".
  function saveEvent(ev, before, scope, record) {
    const isNew = !ev.id
    const local = Object.assign({}, ev)
    if (isNew) local.id = "tmp-" + Date.now()
    if (local.allDay) {
      local.startDate = iso(local.start)
      local.endDate = iso(Math.max(addDays(startOfDay(local.start), 1), local.end))
      local.start = startOfDay(local.start)
      local.end = fromIso(local.endDate)
    }
    const cal = calendars.find(c => c.id === local.calendarId)
    if (cal) { local.calendarName = cal.name; if (!local.color || (before && before.calendarId !== cal.id)) local.color = cal.color }
    if (scope !== "series") {
      events = isNew ? events.concat([local]) : events.map(e => e.id === ev.id ? Object.assign({}, e, local) : e)
      events = events.slice().sort((a, b) => (b.allDay - a.allDay) || (a.start - b.start) || (a.end - b.end))
    }
    const payload = Object.assign({}, local, { scope: scope || "this" })
    if (isNew) delete payload.id
    if (before) payload.prev = prevOf(before)
    writing++
    run(writeArgs(["event-save", JSON.stringify(payload)]), r => {
      writing--
      if (!r.ok) return fail(r)
      if (scope === "series") refresh(true)
      else if (r.event) events = events.map(e => e.id === local.id ? Object.assign({}, local, r.event) : e)
      if (record === false) return
      if (isNew) {
        const created = r.event || local
        pushUndo("Create event", () => deleteEvent(created, "this", false))
      } else {
        const after = r.event || local
        pushUndo(scope === "series" ? "Edit series" : "Edit event",
                 () => saveEvent(Object.assign({}, after, before, { id: after.id }), after, scope, false))
      }
    })
  }

  function deleteEvent(ev, scope, record) {
    const series = scope === "series" && ev.seriesId
    events = events.filter(e => series ? e.seriesId !== ev.seriesId : e.id !== ev.id)
    const args = ["event-delete", "--calendar", ev.calendarId, "--id", ev.id]
    if (series) args.push("--scope", "series", "--series", ev.seriesId)
    writing++
    run(writeArgs(args), r => {
      writing--
      if (!r.ok) return fail(r)
      if (record === false || !r.deleted || !r.deleted.raw && !mock) return
      const raw = r.deleted.raw
      pushUndo(series ? "Delete series" : "Delete event", () => {
        if (mock) { events = events.concat([ev]); return }
        writing++
        run(writeArgs(["event-restore", "--calendar", ev.calendarId, JSON.stringify(raw)]), rr => {
          writing--
          if (!rr.ok) return fail(rr)
          refresh(true)
        })
      })
    })
  }

  function duplicateEvent(ev) {
    const cal = calendars.find(c => c.id === ev.calendarId && c.writable) || writableCalendars[0]
    const len = ev.end - ev.start
    const copy = { title: ev.title, allDay: ev.allDay, calendarId: cal ? cal.id : "primary",
                   start: ev.allDay ? ev.start : ev.end, end: ev.allDay ? ev.end : ev.end + len,
                   location: ev.location || "", notes: ev.notes || "", timeZone: ev.timeZone || "" }
    saveEvent(copy, null, "this", true)
  }

  function newEventAt(start, minutes) {
    const cal = writableCalendars.find(c => c.primary) || writableCalendars[0]
    return { id: "", title: "", allDay: false, calendarId: cal ? cal.id : "primary",
             start: start, end: start + (minutes || 60) * 60000, location: "", notes: "",
             timeZone: "", seriesId: "", readonly: false, color: cal ? cal.color : Theme.primary }
  }
}
