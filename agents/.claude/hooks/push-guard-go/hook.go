package main

import (
	"bytes"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unicode/utf8"
)

// The hook: push-guard.sh execs this binary with its own arguments and stdin.
// It reads the payload's exact bytes, gives them to the Python guard (a child
// process, through a pipe) and to the Go reading, and prints one decision: the
// union of the two (either denying is enough). Every failure prints the chosen
// decision with the same "could not check" reason as push-guard.sh.
//
// Time: the whole hook is bounded by hookBudget (3 s) from start, well under the
// smallest agent deadline (Pi kills the hook at 5 s). When it runs out, the
// decision is printed, Python's process group is killed, and the binary exits.
// Python's denial is printed as soon as Python exits, without waiting for the
// Go reading. The shadow log is written after the decision is out, within the
// same budget.
const (
	hookBudget = 3 * time.Second
	// outputGrace is how long Python's stdout may stay open after Python exits
	// and its process group is killed; only a child that left the group (setsid)
	// can still hold it, and that denies.
	outputGrace = 200 * time.Millisecond
	// maxPayload bounds what is read from stdin; a larger payload denies.
	maxPayload = 16 << 20
	// maxPythonOutput bounds what is read from Python; more denies.
	maxPythonOutput = 64 << 10
)

type options struct {
	helper  string // push-guard.py beside the invoked push-guard.sh
	mode    string // ask or deny
	dialect string
	client  string // "" or commandcode: also read that agent's args and key aliases
	goOnly  bool   // print the Go reading alone (test build only, item 8 of the brief)
	bad     string // non-empty: the arguments are not understood, deny
}

// parseArgs reads the arguments push-guard.sh execs the binary with:
// --helper=PATH, then the hook's own [ask|deny] [--dialect bash|zsh|both]
// [--client commandcode].
// PATH is the Python guard beside the invoked push-guard.sh, the one the
// pre-Phase-1 wrapper ran. No hook arguments means ask. The mode comes only
// from the first hook argument; any other first argument, an unknown argument
// or dialect, or a missing --helper denies, in deny mode.
// --go-only prints the Go reading alone, without Python and without the log; it
// is accepted only by the test build (goOnlyBuild) and denies in the hook.
func parseArgs(args []string) options {
	o := options{mode: "ask", dialect: "both"}
	if len(args) > 0 && strings.HasPrefix(args[0], "--helper=") {
		o.helper, args = strings.TrimPrefix(args[0], "--helper="), args[1:]
	}
	if len(args) > 0 {
		o.mode, args = args[0], args[1:]
		if o.mode != "ask" && o.mode != "deny" {
			o.mode, o.bad = "deny", "unknown arguments"
		}
	}
	for i := 0; i < len(args); i++ {
		switch a := args[i]; {
		case a == "--dialect" && i+1 < len(args):
			o.dialect = args[i+1]
			i++
		case strings.HasPrefix(a, "--dialect="):
			o.dialect = strings.TrimPrefix(a, "--dialect=")
		case a == "--client" && i+1 < len(args) && args[i+1] == commandCode:
			o.client = commandCode
			i++
		case a == "--client="+commandCode:
			o.client = commandCode
		case a == "--go-only" && goOnlyBuild:
			o.goOnly = true
		default:
			o.bad = "unknown arguments"
		}
	}
	if _, err := readingsFor(o.dialect); err != nil {
		o.bad = "unknown arguments"
	}
	if o.helper == "" && !o.goOnly {
		o.bad = "unknown arguments"
	}
	if o.bad != "" {
		o.mode = "deny"
	}
	return o
}

func failJSON(mode, why string) string {
	return hookJSON(mode, "push guard: could not check this command ("+why+") - stopping to stay safe")
}

// printer writes the one decision. The first call wins; later ones are ignored.
type printer struct {
	mu   sync.Mutex
	done bool
}

func (p *printer) print(line string) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.done {
		return false
	}
	p.done = true
	if line != "" {
		_, _ = os.Stdout.WriteString(line + "\n")
	}
	// The agent reads to EOF; it gets it now, not when logging is done.
	_ = os.Stdout.Close()
	return true
}

// pythonGroup is the Python child's process group, 0 when there is none.
var pythonGroup atomic.Int64

func killPython() {
	if pg := pythonGroup.Load(); pg > 0 {
		_ = syscall.Kill(-int(pg), syscall.SIGKILL)
	}
}

func runHook(args []string, stdin io.Reader) {
	start := time.Now()
	o := parseArgs(args)
	out := &printer{}
	// The budget covers everything, logging included.
	time.AfterFunc(hookBudget, func() {
		out.print(failJSON(o.mode, "timed out"))
		killPython()
		os.Exit(0)
	})
	if o.bad != "" {
		out.print(failJSON(o.mode, o.bad))
		return
	}
	readings, _ := readingsFor(o.dialect)
	raw, err := io.ReadAll(io.LimitReader(stdin, maxPayload+1))
	if err != nil {
		out.print(failJSON(o.mode, "could not read the payload"))
		return
	}
	if len(raw) > maxPayload {
		out.print(failJSON(o.mode, "payload too large"))
		return
	}

	type goResult struct {
		shown string
		f     *finding
	}
	goCh := make(chan goResult, 1)
	go func() {
		shown, f := decideClient(raw, readings, o.client)
		goCh <- goResult{shown, f}
	}()
	goLine := func(r goResult) string {
		if r.f == nil {
			return ""
		}
		reason := "push guard (go reading, " + r.f.Rule + "): " + r.f.Detail
		if r.f.Rule == "push" {
			reason = "push guard: " + r.f.Detail + ": " + truncate(r.shown, 100)
		}
		return hookJSON(o.mode, reason)
	}
	if o.goOnly {
		out.print(goLine(<-goCh))
		return
	}

	py := runPython(o.mode, o.client, o.helper, raw, start.Add(hookBudget))
	if py.verdict != "allow" {
		// Python's denial is final: out at once, never waiting on Go.
		out.print(py.line)
		select {
		case r := <-goCh:
			shadowLog(r.shown, py.verdict, r.f)
		default:
		}
		return
	}
	r := <-goCh
	line := goLine(r)
	if r.f == nil && o.client != "" {
		line = clientAllow
	}
	out.print(line)
	shadowLog(r.shown, "allow", r.f)
}

// pyResult is the Python reading: verdict allow (line empty), push (its
// decision) or error (its own "could not check" decision, or ours when it
// crashed, timed out or printed anything unexpected).
type pyResult struct {
	verdict string
	line    string
}

// findPython checks the helper (a regular file, symlinks followed, as the old
// wrapper's [ -f ]) and returns the interpreter, or why not.
func findPython(helper string) (python, why string) {
	if st, err := os.Stat(helper); err != nil || !st.Mode().IsRegular() {
		return "", "helper missing"
	}
	var err error
	// The system Python first: a python3 on PATH may be a version-manager shim
	// (mise) that costs about 35 ms. No environment variable names another one.
	python = "/usr/bin/python3"
	if syscall.Access(python, 1 /* X_OK */) != nil {
		if python, err = exec.LookPath("python3"); err != nil {
			return "", "python3 missing"
		}
	}
	return python, ""
}

func runPython(mode, client, helper string, raw []byte, deadline time.Time) pyResult {
	fail := func(why string) pyResult { return pyResult{"error", failJSON(mode, why)} }
	python, why := findPython(helper)
	if why != "" {
		return fail(why)
	}
	inR, inW, err := os.Pipe()
	if err != nil {
		return fail("helper crashed")
	}
	outR, outW, err := os.Pipe()
	if err != nil {
		inR.Close()
		inW.Close()
		return fail("helper crashed")
	}
	argv := []string{"-I", helper, mode}
	if client != "" {
		argv = append(argv, "--client="+client)
	}
	cmd := exec.Command(python, argv...)
	cmd.Stdin, cmd.Stdout = inR, outW // stderr: /dev/null
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	err = cmd.Start()
	inR.Close()
	outW.Close()
	if err != nil {
		inW.Close()
		outR.Close()
		return fail("helper crashed")
	}
	pythonGroup.Store(int64(cmd.Process.Pid))
	go func() {
		_, _ = inW.Write(raw)
		inW.Close()
	}()
	type readResult struct {
		b   []byte
		err error
	}
	readCh := make(chan readResult, 1)
	go func() {
		b, err := io.ReadAll(io.LimitReader(outR, maxPythonOutput+1))
		readCh <- readResult{b, err}
	}()
	waitCh := make(chan error, 1)
	go func() { waitCh <- cmd.Wait() }()

	var waitErr error
	select {
	case waitErr = <-waitCh:
	case <-time.After(time.Until(deadline)):
		killPython()
		return fail("timed out")
	}
	// Python is done: anything left in its group goes too, so nothing it
	// started can hold its stdout open.
	killPython()
	grace := min(time.Until(deadline), outputGrace)
	var got readResult
	select {
	case got = <-readCh:
	case <-time.After(grace):
		return fail("helper left its output open")
	}
	if waitErr != nil || got.err != nil {
		return fail("helper crashed")
	}
	if len(got.b) > maxPythonOutput {
		return fail("helper printed invalid output")
	}
	// With a client Python says when it allows; silence is then invalid.
	if client != "" {
		if string(got.b) == clientAllow+"\n" {
			return pyResult{"allow", ""}
		}
		if len(got.b) == 0 {
			return fail("helper printed invalid output")
		}
	}
	verdict, line, ok := parsePythonOutput(got.b, mode)
	if !ok {
		return fail("helper printed invalid output")
	}
	return pyResult{verdict, line}
}

// parsePythonOutput accepts exactly empty output (allow) or exactly one line,
// a JSON object in emit()'s shape with the mode asked for and nothing else. The
// decision is returned re-encoded, so what the agent sees is always well formed.
func parsePythonOutput(b []byte, mode string) (verdict, line string, ok bool) {
	if len(b) == 0 {
		return "allow", "", true
	}
	body, found := bytes.CutSuffix(b, []byte("\n"))
	if !found || len(body) == 0 || body[0] != '{' || body[len(body)-1] != '}' ||
		bytes.ContainsAny(body, "\n\r\x00") || !utf8.Valid(body) {
		return "", "", false
	}
	var top map[string]json.RawMessage
	if json.Unmarshal(body, &top) != nil || len(top) != 1 || top["hookSpecificOutput"] == nil {
		return "", "", false
	}
	var inner map[string]any
	if json.Unmarshal(top["hookSpecificOutput"], &inner) != nil || len(inner) != 3 {
		return "", "", false
	}
	event, _ := inner["hookEventName"].(string)
	decision, _ := inner["permissionDecision"].(string)
	reason, isString := inner["permissionDecisionReason"].(string)
	if event != "PreToolUse" || decision != mode || !isString || reason == "" {
		return "", "", false
	}
	verdict = "push"
	if strings.Contains(reason, "could not check") {
		verdict = "error"
	}
	return verdict, hookJSON(mode, reason), true
}
