//go:build ignore

// Pid 1 of the push guard oracle's sandbox (tests/push_guard_oracle.py). It
// starts the target shell, waits until no process is left in the sandbox, and
// only then exits with finished (77); bwrap reports that status outside the
// sandbox. A push left in the background is therefore waited for, or runs into
// the oracle's timeout.
//
// The command cannot fake this: the kernel drops SIGKILL and SIGSTOP sent to
// pid 1 from inside its namespace, every other signal is caught and ignored,
// the process is not dumpable (no ptrace, no /proc/1/mem or /proc/1/fd), and a
// crash of the Go runtime exits with 2, which is not finished.
//
// A fake program that cannot send its report sends SIGUSR1 here instead, and
// the exit status is then unreported (78). The command can send that signal
// too, but only makes its own run unchecked.
//
// Build: CGO_ENABLED=0 go build -o init init.go
package main

import (
	"os"
	"os/signal"
	"syscall"
)

const (
	finished    = 77
	unreported  = 78
	cannotStart = 3
	prDumpable  = 4 // PR_SET_DUMPABLE
)

func main() {
	if os.Getpid() != 1 || len(os.Args) < 2 {
		os.Exit(cannotStart)
	}
	// Notify, not Ignore: the shell must start with default dispositions,
	// and an ignored signal stays ignored across exec.
	caught := make(chan os.Signal, 1)
	signal.Notify(caught)
	go func() {
		for range caught {
		}
	}()
	failed := make(chan os.Signal, 1)
	signal.Notify(failed, syscall.SIGUSR1)
	last := make(chan os.Signal, 1)
	signal.Notify(last, syscall.SIGUSR2)
	if _, _, errno := syscall.RawSyscall(syscall.SYS_PRCTL, prDumpable, 0, 0); errno != 0 {
		os.Exit(cannotStart)
	}
	for _, name := range []string{"push", "git"} {
		if err := os.WriteFile(name, nil, 0o644); err != nil {
			os.Exit(cannotStart)
		}
	}
	// ForkExec fails when the shell, or its loader, is missing.
	if _, err := syscall.ForkExec(os.Args[1], os.Args[1:], &syscall.ProcAttr{
		Env: os.Environ(), Files: []uintptr{0, 1, 2},
	}); err != nil {
		os.Exit(cannotStart)
	}
	for {
		_, err := syscall.Wait4(-1, nil, 0, nil)
		switch err {
		case nil, syscall.EINTR:
		case syscall.ECHILD:
			// Signals arrive in number order, so once this SIGUSR2 is
			// through, so is any SIGUSR1 sent before the last exit.
			select {
			case <-last: // One the command sent.
			default:
			}
			if syscall.Kill(1, syscall.SIGUSR2) != nil {
				os.Exit(cannotStart)
			}
			<-last
			select {
			case <-failed:
				os.Exit(unreported)
			default:
				os.Exit(finished)
			}
		default:
			os.Exit(cannotStart)
		}
	}
}
