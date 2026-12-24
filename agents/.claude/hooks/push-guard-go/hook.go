package main

import (
	"io"
	"os"
	"strings"
	"sync"
	"time"
)

// The hook: push-guard.sh execs this binary with its own arguments and stdin.
// It reads the payload's exact bytes and prints one decision, that of the Go
// reading alone. Every failure prints the chosen decision with the same "could
// not check" reason as push-guard.sh. push-guard.py is not run: it is the
// fallback of push-guard.sh for a machine where this binary is not built.
//
// Time: the whole hook is bounded by hookBudget (3 s) from start, well under the
// smallest agent deadline (Pi kills the hook at 5 s). When it runs out, the
// decision is printed and the binary exits.
const (
	hookBudget = 3 * time.Second
	// maxPayload bounds what is read from stdin; a larger payload denies.
	maxPayload = 16 << 20
)

type options struct {
	mode    string // ask or deny
	dialect string
	client  string // "" or commandcode: also read that agent's args and key aliases
	bad     string // non-empty: the arguments are not understood, deny
}

// parseArgs reads the arguments push-guard.sh execs the binary with:
// --helper=PATH, then the hook's own [ask|deny] [--dialect bash|zsh|both]
// [--client commandcode].
// --helper named the Python guard while the hook ran both. It is ignored, and
// push-guard.sh still passes it, because a binary built before that needs it.
// No hook arguments means ask. The mode comes only from the first hook
// argument; any other first argument, an unknown argument or dialect denies, in
// deny mode.
func parseArgs(args []string) options {
	o := options{mode: "ask", dialect: "both"}
	if len(args) > 0 && strings.HasPrefix(args[0], "--helper=") {
		args = args[1:]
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
		default:
			o.bad = "unknown arguments"
		}
	}
	if _, err := readingsFor(o.dialect); err != nil {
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

func (p *printer) print(line string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.done {
		return
	}
	p.done = true
	if line != "" {
		_, _ = os.Stdout.WriteString(line + "\n")
	}
}

func runHook(args []string, stdin io.Reader) {
	o := parseArgs(args)
	out := &printer{}
	time.AfterFunc(hookBudget, func() {
		out.print(failJSON(o.mode, "timed out"))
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
	defer func() {
		if recover() != nil {
			out.print(failJSON(o.mode, "the go reading crashed"))
		}
	}()
	shown, f := decideClient(raw, readings, o.client)
	switch {
	case f != nil:
		out.print(hookJSON(o.mode, findingReason(shown, f)))
	case o.client != "":
		out.print(clientAllow)
	default:
		out.print("")
	}
}

// findingReason is the reason the agent shows. For a push it is the text
// push-guard.py prints, to the letter: Amp's plugin offers to approve only that.
func findingReason(shown string, f *finding) string {
	if f.Rule != "push" {
		return "push guard (go reading, " + f.Rule + "): " + f.Detail
	}
	detail := f.Detail
	if strings.HasPrefix(detail, publishes) {
		detail = publishes
	}
	return "push guard: " + detail + ": " + truncate(shown, 100)
}
