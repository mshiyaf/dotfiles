import { expect, mock, test } from "bun:test";
import hcStatus, { createStatusReporter } from "../commandcode/.commandcode/mods/hc-status";

test("reports startup, work, permissions, questions, and completion as root OSC records", () => {
  const report = createStatusReporter();

  expect(report({ type: "session_start" })).toBe("\x1b]7501;state=idle:app=cmd\x1b\\");
  expect(report({ type: "run_start" })).toBe("\x1b]7501;state=working:app=cmd\x1b\\");
  expect(report({ type: "interaction_requested", kind: "permission" }))
    .toBe("\x1b]7501;state=blocked:kind=permission:app=cmd\x1b\\");
  expect(report({ type: "interaction_resolved", kind: "permission" }))
    .toBe("\x1b]7501;state=working:app=cmd\x1b\\");
  expect(report({ type: "interaction_requested", kind: "question" }))
    .toBe("\x1b]7501;state=blocked:kind=question:app=cmd\x1b\\");
  expect(report({ type: "interaction_resolved", kind: "question" }))
    .toBe("\x1b]7501;state=working:app=cmd\x1b\\");
  expect(report({ type: "run_end", result: { stopReason: "end_turn" } }))
    .toBe("\x1b]7501;state=done:app=cmd\x1b\\");
});

test("keeps reporting blocked until all nested prompts resolve", () => {
  const report = createStatusReporter();
  report({ type: "run_start" });
  report({ type: "interaction_requested", kind: "permission" });

  expect(report({ type: "interaction_requested", kind: "question" })).toBeUndefined();
  expect(report({ type: "interaction_requested", kind: "question" })).toBeUndefined();
  expect(report({ type: "interaction_resolved", kind: "permission" }))
    .toBe("\x1b]7501;state=blocked:kind=question:app=cmd\x1b\\");
  expect(report({ type: "interaction_resolved", kind: "question" })).toBeUndefined();
  expect(report({ type: "interaction_resolved", kind: "question" }))
    .toBe("\x1b]7501;state=working:app=cmd\x1b\\");
});

test("reports a failed run as error and resets pending prompts for the next run", () => {
  const report = createStatusReporter();
  report({ type: "run_start" });
  report({ type: "interaction_requested", kind: "question" });

  expect(report({ type: "run_end", result: { stopReason: "run_error" } }))
    .toBe("\x1b]7501;state=error:app=cmd\x1b\\");
  expect(report({ type: "run_start" })).toBe("\x1b]7501;state=working:app=cmd\x1b\\");
  expect(report({ type: "run_end", result: { stopReason: "interrupted" } }))
    .toBe("\x1b]7501;state=idle:app=cmd\x1b\\");
});

test.each([
  ["run_error", "error"],
  ["max_tokens", "error"],
  ["refusal", "error"],
  ["max_turns", "error"],
  ["permission_denied", "done"],
  ["terminate", "done"],
  ["stop_hook", "done"],
  ["unrecognized", "done"],
])("reports stop reason %s as %s", (stopReason, expected) => {
  const report = createStatusReporter();
  report({ type: "run_start" });

  expect(report({ type: "run_end", result: { stopReason } }))
    .toBe(`\x1b]7501;state=${expected}:app=cmd\x1b\\`);
});

test("reports compaction as working and restores idle or done after it finishes", () => {
  const report = createStatusReporter();
  report({ type: "session_start" });

  expect(report({ type: "compaction_start" })).toBe("\x1b]7501;state=working:app=cmd\x1b\\");
  expect(report({ type: "compaction_start" })).toBeUndefined();
  expect(report({ type: "compaction_done" })).toBeUndefined();
  expect(report({ type: "compaction_done" })).toBe("\x1b]7501;state=idle:app=cmd\x1b\\");

  report({ type: "run_start" });
  report({ type: "run_end", result: { stopReason: "end_turn" } });
  expect(report({ type: "compaction_start" })).toBe("\x1b]7501;state=working:app=cmd\x1b\\");
  expect(report({ type: "compaction_done" })).toBe("\x1b]7501;state=done:app=cmd\x1b\\");
});

test("reports run completion when automatic compaction emits no completion event", () => {
  const report = createStatusReporter();
  report({ type: "run_start" });

  expect(report({ type: "compaction_start" })).toBeUndefined();
  expect(report({ type: "run_end", result: { stopReason: "end_turn" } }))
    .toBe("\x1b]7501;state=done:app=cmd\x1b\\");
});

test("does not register a reporter outside hc", () => {
  const terminal = process.env.HC_TERMINAL_ID;
  const on = mock(() => {});
  try {
    delete process.env.HC_TERMINAL_ID;
    hcStatus({ on });
    expect(on).not.toHaveBeenCalled();
  } finally {
    if (terminal !== undefined) process.env.HC_TERMINAL_ID = terminal;
  }
});

test("writes no status to redirected stdout inside hc", () => {
  const mod = import.meta.resolve("../commandcode/.commandcode/mods/hc-status.ts");
  const script = `
    import assert from "node:assert/strict";
    import hcStatus from ${JSON.stringify(mod)};

    assert.equal(Boolean(process.stdout.isTTY), false);
    const listeners = new Map();
    hcStatus({ on: (type, listener) => listeners.set(type, listener) });
    for (const type of ["session_start", "compaction_start", "compaction_done"]) {
      listeners.get(type)({ type });
    }
  `;
  const result = Bun.spawnSync([process.execPath, "--eval", script], {
    env: { ...process.env, HC_TERMINAL_ID: "test-terminal" },
    stdout: "pipe",
    stderr: "pipe",
  });

  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(result.stdout.toString()).toBe("");
  expect(result.stderr.toString()).toBe("");
});
