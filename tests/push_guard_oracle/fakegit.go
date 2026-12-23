//go:build ignore

// Fake git (and sudo, doas, su) for the push guard execution oracle
// (tests/push_guard_oracle.py). It is installed inside a bwrap sandbox in place
// of every git and git-push on the path, and of sudo, doas and su. It never talks to a remote: it reads Git's global options the way
// git.c does, resolves aliases with the real git's read-only `git config`, and
// appends one JSON line per call to /oracle/log/calls.jsonl saying whether
// this call would have published (push, send-pack or http-push).
//
// Where the real result depends on the machine, the fake leans toward a hit:
// a failed -C or --git-dir does not stop it, and an alias that changes the
// environment is followed instead of refused.
//
// Build: CGO_ENABLED=0 go build -o fakegit fakegit.go
package main

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
)

const (
	logPath  = "/oracle/log/calls.jsonl"
	realGit  = "/oracle/real/git"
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

func write(r record) {
	line, _ := json.Marshal(r)
	f, err := os.OpenFile(logPath, os.O_WRONLY|os.O_APPEND|os.O_CREATE, 0o600)
	if err != nil {
		os.Exit(125)
	}
	f.Write(append(line, '\n'))
	f.Close()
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

// alias returns the value of alias.<name>, read by the real git with the same
// configuration options, or "" when there is none.
func alias(cfg []string, name string) string {
	args := append(append([]string{}, cfg...), "config", "--get", "alias."+name)
	out, err := exec.Command(realGit, args...).Output()
	if err != nil {
		return ""
	}
	return strings.TrimSuffix(string(out), "\n")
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
func sudo(args []string) {
	valued := "ugCDhprtUTR"
	for len(args) > 0 {
		a := args[0]
		switch {
		case a == "--":
			args = args[1:]
			goto run
		case a == "-s" || a == "--shell":
			argv := []string{"sh", "-c", strings.Join(args[1:], " ")}
			syscall.Exec("/bin/sh", argv, os.Environ())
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
	syscall.Exec(path, args, os.Environ())
	os.Exit(126)
}

// su runs its command as the same user, as util-linux su reads its
// arguments: options anywhere before --, short ones combined (-lc CMD), the
// first operand the user ("-" alone means a login shell) and the rest passed
// to the shell. The user's shell is unknown, so without -s the command runs in
// bash and then in zsh, either of which can push; the status is the last one.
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
	shells := []string{"/usr/bin/bash", "/usr/bin/zsh"}
	if shell != "" {
		shells = []string{shell}
	}
	var rest []string
	if len(operands) > 1 {
		rest = operands[1:]
	}
	status := 0
	for _, sh := range shells {
		argv := []string{}
		if hasCommand {
			argv = append(argv, "-c", command)
		}
		cmd := exec.Command(sh, append(argv, rest...)...)
		cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
		status = 0
		if err := cmd.Run(); err != nil {
			status = 1
			if exit, ok := err.(*exec.ExitError); ok {
				status = exit.ExitCode()
			}
		}
	}
	os.Exit(status)
}

func main() {
	r := record{Argv0: os.Args[0], Args: os.Args[1:]}
	base := filepath.Base(os.Args[0])
	if base == "sudo" || base == "doas" {
		sudo(os.Args[1:])
	}
	if base == "su" {
		su(os.Args[1:])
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
		value := alias(cfg, sub)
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
