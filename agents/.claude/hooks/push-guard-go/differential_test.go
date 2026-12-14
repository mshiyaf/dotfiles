package main

import (
	"bufio"
	"encoding/json"
	"os"
	"testing"
)

type differentialCase struct {
	Payload []byte            `json:"payload"`
	Env     map[string]string `json:"env,omitempty"`
}

func recordDifferentialPayload(t *testing.T, payload []byte) {
	t.Helper()
	path := os.Getenv("PUSH_GUARD_DIFF_FIXTURES")
	if path == "" {
		return
	}
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.NewEncoder(file).Encode(differentialCase{Payload: payload}); err != nil {
		t.Error(err)
	}
	if err := file.Close(); err != nil {
		t.Error(err)
	}
}

func recordDifferentialCommand(t *testing.T, cmd any, cwd string) {
	t.Helper()
	if os.Getenv("PUSH_GUARD_DIFF_FIXTURES") == "" {
		return
	}
	payload, err := json.Marshal(map[string]any{
		"tool_name": "Bash", "cwd": cwd, "tool_input": map[string]any{"command": cmd},
	})
	if err != nil {
		t.Fatal(err)
	}
	recordDifferentialPayload(t, payload)
}

func decideFixture(t *testing.T, raw []byte, readings []reading) (string, *finding) {
	t.Helper()
	recordDifferentialPayload(t, raw)
	return decide(raw, readings)
}

var differentialDecision = decide

// TestPushGuardDifferential is the batch entry point for the opt-in main/branch
// comparison. It calls the same decision function as the Go-only CLI.
func TestPushGuardDifferential(t *testing.T) {
	if os.Getenv("PUSH_GUARD_DIFF_BATCH") != "1" {
		t.Skip("run tests/push_guard_differential.py")
	}
	var modes [][]reading
	for _, dialect := range []string{"zsh", "bash", "both"} {
		readings, err := readingsFor(dialect)
		if err != nil {
			t.Fatal(err)
		}
		modes = append(modes, readings)
	}
	input := bufio.NewScanner(os.Stdin)
	input.Buffer(make([]byte, 64<<10), 2*maxPayload)
	output := bufio.NewWriter(os.Stdout)
	for row := 1; input.Scan(); row++ {
		var c differentialCase
		if err := json.Unmarshal(input.Bytes(), &c); err != nil {
			t.Fatalf("invalid differential input at row %d", row)
		}
		os.Clearenv()
		for name, value := range c.Env {
			if err := os.Setenv(name, value); err != nil {
				t.Fatalf("invalid fixture environment at row %d", row)
			}
		}
		var denied byte
		for i, readings := range modes {
			if len(c.Payload) > maxPayload {
				denied |= 1 << i
				continue
			}
			if _, f := differentialDecision(c.Payload, readings); f != nil {
				denied |= 1 << i
			}
		}
		if err := output.WriteByte('0' + denied); err != nil {
			t.Fatal("could not return differential decisions")
		}
	}
	if input.Err() != nil {
		t.Fatal("could not read differential input")
	}
	if err := output.WriteByte('\n'); err != nil || output.Flush() != nil {
		t.Fatal("could not return differential decisions")
	}
}
