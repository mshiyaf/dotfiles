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
