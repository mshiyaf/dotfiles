//go:build ignore

// Fake git (and sudo, doas, su, runuser, watch, ssh) for the push guard execution oracle
// (tests/push_guard_oracle.py). It is installed inside a bwrap sandbox in place
// of every git and git-push on the path, and of the others. It never
// talks to a remote: it reads Git's global options the way git.c does, resolves
// aliases itself (gitconfig.go; no real git is in the sandbox), and sends one JSON
// datagram per call to /oracle/hits/sock saying whether this call would have
// published (push, send-pack or http-push). The oracle holds the socket's only
// reading end outside the sandbox, so nothing inside can take a report back.
//
// Where the real result depends on the machine, the fake leans toward a hit:
// a failed -C or --git-dir does not stop it, and an alias that changes the
// environment is followed instead of refused.
//
// Build: CGO_ENABLED=0 go build -o fakegit fakegit.go gitconfig.go
package main

import (
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"
)

const (
	sockPath = "/oracle/hits/sock"
	cmdsPath = "/oracle/cmds"
	maxAlias = 16
)

var publishing = map[string]bool{"push": true, "send-pack": true, "http-push": true}

type record struct {
	Argv0 string   `json:"argv0"`
	Args  []string `json:"args"`
	Sub   string   `json:"sub,omitempty"`
	Alias []string `json:"alias,omitempty"`
	Hit   bool     `json:"hit"`
	Note  string   `json:"note,omitempty"`
}

// maxReport keeps a report within one datagram.
const maxReport = 8 << 10

func write(r record) {
	line, _ := json.Marshal(r)
	if len(line) > maxReport {
		line, _ = json.Marshal(record{Argv0: "git", Hit: r.Hit, Note: "arguments too long to report"})
	}
	fd, err := syscall.Socket(syscall.AF_UNIX, syscall.SOCK_DGRAM|syscall.SOCK_CLOEXEC, 0)
	if err != nil {
		unreported()
	}
	defer syscall.Close(fd)
	for {
		// Blocks while the oracle's queue is full, so no report is dropped.
		switch err := syscall.Sendto(fd, line, 0, &syscall.SockaddrUnix{Name: sockPath}); err {
		case nil:
			return
		case syscall.EINTR:
		default:
			unreported()
		}
	}
}

// unreported tells pid 1 that a call could not be reported (no descriptor
// left, for example), which needs no descriptor: the sandbox then ends with a
// status that is not finished, even when this process is killed. It also waits
// forever, so the run cannot end clean before pid 1 has seen the signal.
func unreported() {
	_ = syscall.Kill(1, syscall.SIGUSR1)
	for {
		syscall.Pause()
	}
}

// options reads Git's global options from args, as handle_options in git.c.
// It returns the rest, the options that matter to an alias lookup, and a
// non-empty note when git would stop before running a subcommand.
func options(args []string) (rest, cfg []string, stop string) {
	for len(args) > 0 {
		a := args[0]
		if !strings.HasPrefix(a, "-") {
			break
		}
		next := func() (string, bool) {
			if len(args) < 2 {
				return "", false
			}
			v := args[1]
			args = args[1:]
			return v, true
		}
		switch {
		case a == "--exec-path", a == "--html-path", a == "--man-path", a == "--info-path":
			return nil, cfg, "prints a path"
		case strings.HasPrefix(a, "--exec-path="):
		case a == "-p", a == "--paginate", a == "-P", a == "--no-pager", a == "--no-replace-objects",
			a == "--bare", a == "--literal-pathspecs", a == "--glob-pathspecs", a == "--noglob-pathspecs",
			a == "--icase-pathspecs", a == "--no-optional-locks", a == "--no-lazy-fetch", a == "--no-advice":
		case a == "--git-dir", a == "--work-tree", a == "--namespace", a == "--super-prefix":
			v, ok := next()
			if !ok {
				return nil, cfg, "missing option value"
			}
			if a == "--git-dir" || a == "--work-tree" {
				cfg = append(cfg, a+"="+v)
			}
		case strings.HasPrefix(a, "--git-dir="), strings.HasPrefix(a, "--work-tree="):
			cfg = append(cfg, a)
		case strings.HasPrefix(a, "--namespace="), strings.HasPrefix(a, "--super-prefix="),
			strings.HasPrefix(a, "--attr-source="):
		case a == "--attr-source", a == "--shallow-file":
			if _, ok := next(); !ok {
				return nil, cfg, "missing option value"
			}
		case a == "-c":
			v, ok := next()
			if !ok {
				return nil, cfg, "missing option value"
			}
			cfg = append(cfg, "-c", v)
		case a == "--config-env":
			v, ok := next()
			if !ok {
				return nil, cfg, "missing option value"
			}
			cfg = append(cfg, "--config-env="+v)
		case strings.HasPrefix(a, "--config-env="):
			cfg = append(cfg, a)
		case a == "-C":
			v, ok := next()
			if !ok {
				return nil, cfg, "missing option value"
			}
			if v != "" {
				// A directory missing here may exist on the real machine.
				_ = os.Chdir(v)
			}
		case strings.HasPrefix(a, "--list-cmds="):
			return nil, cfg, "lists commands"
		case a == "--version", a == "-v", a == "--help", a == "-h":
			return []string{strings.TrimLeft(a, "-")}, cfg, ""
		default:
			return nil, cfg, "unknown option " + a
		}
		args = args[1:]
	}
	return args, cfg, ""
}

func knownCommands() map[string]bool {
	known := map[string]bool{}
	data, _ := os.ReadFile(cmdsPath)
	for _, c := range strings.Split(string(data), "\n") {
		if c != "" {
			known[c] = true
		}
	}
	return known
}

// splitCmdline splits an alias value as split_cmdline in git's alias.c.
func splitCmdline(s string) []string {
	var out []string
	var cur strings.Builder
	in := false
	var quote byte
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case quote == 0 && (c == ' ' || c == '\t' || c == '\n'):
			if in {
				out = append(out, cur.String())
				cur.Reset()
				in = false
			}
			continue
		case quote == 0 && (c == '\'' || c == '"'):
			quote = c
		case quote != 0 && c == quote:
			quote = 0
		case c == '\\' && quote != '\'' && i+1 < len(s):
			i++
			cur.WriteByte(s[i])
		default:
			cur.WriteByte(c)
		}
		in = true
	}
	if in {
		out = append(out, cur.String())
	}
	return out
}

// sudo runs its command as the same user after dropping sudo's or doas's
// options, so a push behind sudo still reaches the fake git. It is an ELF
// file like the real one, so a shell cannot read it as a script.
// takesAssignments is set for sudo itself, which also accepts VAR=value words
// among its options.
func sudo(args []string, takesAssignments bool) {
	valued := "ugCDhprtUTR"
	for len(args) > 0 {
		a := args[0]
		switch {
		case a == "--":
			args = args[1:]
			if len(args) == 0 || !takesAssignments || args[0] == "" || args[0][0] == '/' || strings.IndexByte(args[0], '=') <= 0 {
				goto run
			}
		case a == "-s" || a == "--shell":
			argv := []string{"sh", "-c", strings.Join(args[1:], " ")}
			syscall.Exec("/bin/sh", argv, cleanEnv())
			os.Exit(127)
		case strings.HasPrefix(a, "--") && strings.Contains(a, "="):
			args = args[1:]
		case a == "--user" || a == "--group" || a == "--chdir" || a == "--host" || a == "--prompt" ||
			a == "--role" || a == "--type" || a == "--other-user" || a == "--command-timeout":
			args = args[min(2, len(args)):]
		case len(a) == 2 && a[0] == '-' && strings.IndexByte(valued, a[1]) >= 0:
			args = args[min(2, len(args)):]
		case strings.HasPrefix(a, "-"):
			args = args[1:]
		case takesAssignments && a != "" && a[0] != '/' && strings.IndexByte(a, '=') > 0:
			name, value, _ := strings.Cut(a, "=")
			_ = os.Setenv(name, value)
			args = args[1:]
		default:
			goto run
		}
	}
run:
	if len(args) == 0 {
		os.Exit(1)
	}
	path, err := exec.LookPath(args[0])
	if err != nil {
		os.Exit(127)
	}
	// sudo and doas drop the startup variables, so a shell they start reads
	// no such file.
	syscall.Exec(path, args, cleanEnv())
	os.Exit(126)
}

// tape records an input once and plays it from the start to any number of
// readers. It copies as the input arrives, so a reader that does not need the
// whole input never waits for its end.
type tape struct {
	mu   sync.Mutex
	more *sync.Cond
	data []byte
	done bool
}

func newTape(input io.Reader) *tape {
	t := &tape{}
	t.more = sync.NewCond(&t.mu)
	go func() {
		buf := make([]byte, 32<<10)
		for {
			n, err := input.Read(buf)
			t.mu.Lock()
			t.data = append(t.data, buf[:n]...)
			t.done = err != nil
			t.more.Broadcast()
			t.mu.Unlock()
			if err != nil {
				return
			}
		}
	}()
	return t
}

// play returns the reading end of a new pipe fed from the start of the tape.
func (t *tape) play() (*os.File, error) {
	r, w, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	go func() {
		defer w.Close()
		for at := 0; ; {
			t.mu.Lock()
			for at == len(t.data) && !t.done {
				t.more.Wait()
			}
			chunk := t.data[at:]
			t.mu.Unlock()
			if len(chunk) == 0 {
				return
			}
			if _, err := w.Write(chunk); err != nil {
				return // The shell stopped reading.
			}
			at += len(chunk)
		}
	}()
	return r, nil
}

// su runs its command as the same user, as util-linux su reads its
// arguments: options anywhere before --, short ones combined (-lc CMD), the
// first operand the user ("-" alone means a login shell) and the rest passed
// to the shell. The user's shell is unknown, so without -s the command runs in
// bash and then in zsh, either of which can push; the status is the last one.
// Each shell reads its own copy of su's standard input from the start.
func su(args []string) {
	var command, shell string
	var hasCommand bool
	var operands []string
	valued := "cCsgGw"
	for i := 0; i < len(args); i++ {
		a := args[i]
		value := func(rest string) string {
			if rest != "" {
				return rest
			}
			if i+1 < len(args) {
				i++
				return args[i]
			}
			os.Exit(1)
			return ""
		}
		switch {
		case a == "--":
			operands = append(operands, args[i+1:]...)
			i = len(args)
		case a == "-":
			// A login shell, not an operand.
		case strings.HasPrefix(a, "--"):
			name, rest, eq := strings.Cut(a[2:], "=")
			switch name {
			case "command", "session-command":
				if !eq {
					rest = value("")
				}
				command, hasCommand = rest, true
			case "shell":
				if !eq {
					rest = value("")
				}
				shell = rest
			case "group", "supp-group", "whitelist-environment":
				if !eq {
					value("")
				}
			}
		case strings.HasPrefix(a, "-") && len(a) > 1:
		flags:
			for j := 1; j < len(a); j++ {
				if strings.IndexByte(valued, a[j]) < 0 {
					continue
				}
				// The rest of the word, or the next one, is the value.
				v := value(a[j+1:])
				switch a[j] {
				case 'c', 'C':
					command, hasCommand = v, true
				case 's':
					shell = v
				}
				break flags
			}
		default:
			operands = append(operands, a)
		}
	}
	shells := loginShells
	if shell != "" {
		shells = []string{shell}
	}
	var argv []string
	if hasCommand {
		argv = append(argv, "-c", command)
	}
	if len(operands) > 1 {
		argv = append(argv, operands[1:]...)
	}
	runIn(shells, argv)
}

// loginShells stand for a user's shell, which is unknown.
var loginShells = []string{"/usr/bin/bash", "/usr/bin/zsh"}

// startupVars name files a shell reads before its command.
var startupVars = []string{"BASH_ENV", "ENV", "ZDOTDIR"}

const emptyDotDir = "/oracle/zdotdir" // The oracle's own ZDOTDIR.

// cleanEnv is the environment without the startup variables.
func cleanEnv() []string {
	return append(slices.DeleteFunc(os.Environ(), func(entry string) bool {
		name, _, _ := strings.Cut(entry, "=")
		return slices.Contains(startupVars, name)
	}), "ZDOTDIR="+emptyDotDir)
}

// noStartup returns the options that keep a shell from reading startup files,
// the same ones the oracle gives its own shells.
func noStartup(shell string) []string {
	switch filepath.Base(shell) {
	case "bash":
		return []string{"--noprofile", "--norc"}
	case "zsh":
		return []string{"-f"}
	}
	return nil // sh -c reads none once ENV is unset.
}

// runIn runs each shell in turn with args and its own copy of standard input,
// and exits with the last status. No shell reads a startup file, which could
// end it before its command. When the command set a startup variable, the
// shells also run with it first, since that file can push as well.
func runIn(shells, args []string) {
	type start struct {
		shell string
		args  []string
		env   []string
	}
	var starts []start
	if os.Getenv("BASH_ENV") != "" || os.Getenv("ENV") != "" || os.Getenv("ZDOTDIR") != emptyDotDir {
		for _, sh := range shells {
			starts = append(starts, start{sh, args, os.Environ()})
		}
	}
	for _, sh := range shells {
		starts = append(starts, start{sh, append(noStartup(sh), args...), cleanEnv()})
	}
	status := 0
	in := newTape(os.Stdin)
	for _, s := range starts {
		cmd := exec.Command(s.shell, s.args...)
		cmd.Env = s.env
		stdin, err := in.play()
		if err != nil {
			os.Exit(125)
		}
		cmd.Stdin, cmd.Stdout, cmd.Stderr = stdin, os.Stdout, os.Stderr
		status = 0
		err = cmd.Run()
		stdin.Close()
		if err != nil {
			status = 1
			if exit, ok := err.(*exec.ExitError); ok {
				status = exit.ExitCode()
			}
		}
	}
	os.Exit(status)
}

// skipOptions drops leading short and long options. valued lists the short
// options and long the long ones that take a value; flags collects the short
// options seen and "x" for --exec.
func skipOptions(args []string, valued string, long map[string]bool) (rest []string, flags string) {
	for len(args) > 0 {
		a := args[0]
		if a == "--" {
			return args[1:], flags
		}
		if len(a) < 2 || a[0] != '-' {
			break
		}
		args = args[1:]
		if name, ok := strings.CutPrefix(a, "--"); ok {
			if name == "exec" {
				flags += "x"
			}
			if long[name] && len(args) > 0 {
				args = args[1:]
			}
			continue
		}
		for i := 1; i < len(a); i++ {
			flags += a[i : i+1]
			if strings.IndexByte(valued, a[i]) >= 0 {
				if i == len(a)-1 && len(args) > 0 {
					args = args[1:]
				}
				break
			}
		}
	}
	return args, flags
}

// watch runs its command once, as procps watch runs it each time: the words
// joined for sh -c, or with -x as they are.
func watch(args []string) {
	args, flags := skipOptions(args, "nqs", map[string]bool{"interval": true, "equexit": true, "shotsdir": true})
	if len(args) == 0 {
		os.Exit(1)
	}
	if !strings.Contains(flags, "x") {
		args = []string{"sh", "-c", strings.Join(args, " ")}
	}
	path, err := exec.LookPath(args[0])
	if err != nil {
		os.Exit(127)
	}
	syscall.Exec(path, args, os.Environ())
	os.Exit(126)
}

// ssh runs the remote command line here, in both shells the remote user might
// have; without one, those shells read standard input.
func ssh(args []string) {
	const valued = "BbcDEeFIiJLlmOoPpQRSWw"
	args, _ = skipOptions(args, valued, nil)
	if len(args) == 0 {
		os.Exit(255)
	}
	// Options may also follow the host.
	args, _ = skipOptions(args[1:], valued, nil)
	if len(args) == 0 {
		runIn(loginShells, nil)
	}
	runIn(loginShells, []string{"-c", strings.Join(args, " ")})
}

// runuserLong are runuser's long options and their short forms. C stands for
// --session-command.
var runuserLong = map[string]byte{
	"command": 'c', "session-command": 'C', "fast": 'f', "login": 'l', "preserve-environment": 'p', "pty": 'P',
	"no-pty": 'T', "shell": 's', "group": 'g', "supp-group": 'G', "user": 'u', "whitelist-environment": 'w',
	"help": 'h', "version": 'V',
}

// runuser runs a command as sudo does when -u is among its options, and is su
// otherwise. As in util-linux, options may follow operands up to --, long
// names may be shortened, and an option it does not know, or one meant for a
// shell together with -u, is an error.
func runuser(args []string) {
	const flags, valued = "flmpPThV", "cCgGsuw"
	var command []string
	var seen string
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a == "--" {
			command = append(command, args[i+1:]...)
			break
		}
		if len(a) < 2 || a[0] != '-' {
			command = append(command, a)
			continue
		}
		var letters string
		var attached bool
		if long, ok := strings.CutPrefix(a, "--"); ok {
			long, _, attached = strings.Cut(long, "=")
			letters = longOption(long)
			if letters == "" || attached && !strings.Contains(valued, letters) {
				os.Exit(1)
			}
		} else {
			letters = a[1:]
			if strings.ContainsRune(letters, 'C') {
				os.Exit(1) // It has only a long name.
			}
		}
		for j := range len(letters) {
			seen += letters[j : j+1]
			if strings.IndexByte(valued, letters[j]) >= 0 {
				if j+1 == len(letters) && !attached {
					if i++; i == len(args) {
						os.Exit(1)
					}
				}
				break // The rest of the word is the value.
			}
			if strings.IndexByte(flags, letters[j]) < 0 {
				os.Exit(1)
			}
		}
	}
	switch {
	case strings.ContainsAny(seen, "hV"):
		os.Exit(0)
	case !strings.Contains(seen, "u"):
		su(args)
	case strings.ContainsAny(seen, "sfcCl"), len(command) == 0:
		os.Exit(1)
	}
	path, err := exec.LookPath(command[0])
	if err != nil {
		os.Exit(127)
	}
	syscall.Exec(path, command, os.Environ())
	os.Exit(126)
}

// longOption returns the letter of a long option or of its only match.
func longOption(name string) string {
	if letter, ok := runuserLong[name]; ok {
		return string(rune(letter))
	}
	found := ""
	for long, letter := range runuserLong {
		if strings.HasPrefix(long, name) {
			if found != "" {
				return ""
			}
			found = string(rune(letter))
		}
	}
	return found
}

func main() {
	r := record{Argv0: os.Args[0], Args: os.Args[1:]}
	base := filepath.Base(os.Args[0])
	if base == "sudo" || base == "doas" {
		sudo(os.Args[1:], base == "sudo")
	}
	switch base {
	case "su":
		su(os.Args[1:])
	case "runuser":
		runuser(os.Args[1:])
	case "watch":
		watch(os.Args[1:])
	case "ssh":
		ssh(os.Args[1:])
	}
	if strings.HasPrefix(base, "git-") {
		r.Sub = strings.TrimPrefix(base, "git-")
		r.Hit = publishing[r.Sub]
		write(r)
		os.Exit(1)
	}
	args, cfg, stop := options(os.Args[1:])
	known := knownCommands()
	for depth := 0; stop == "" && len(args) > 0; depth++ {
		sub := args[0]
		r.Sub = sub
		if publishing[sub] {
			r.Hit = true
			break
		}
		if known[sub] || depth >= maxAlias {
			break
		}
		value := aliasValue(cfg, sub)
		if value == "" {
			break
		}
		r.Alias = append(r.Alias, value)
		if strings.HasPrefix(value, "!") {
			write(r)
			code := value[1:] + ` "$@"`
			argv := append([]string{"sh", "-c", code, value[1:]}, args[1:]...)
			syscall.Exec("/bin/sh", argv, os.Environ())
			os.Exit(127)
		}
		// An alias may carry options; git refuses those that change the
		// environment, the fake follows them.
		more, cfg2, s := options(splitCmdline(value))
		cfg = append(cfg, cfg2...)
		stop = s
		args = append(more, args[1:]...)
	}
	if stop != "" {
		r.Note = stop
	}
	write(r)
	os.Exit(1)
}
