import { writeSync } from "node:fs";

type PromptKind = "permission" | "question";
type State = "idle" | "working" | "done" | "error";
type LifecycleEvent =
  | { type: "session_start" }
  | { type: "run_start" }
  | { type: "compaction_start" }
  | { type: "compaction_done" }
  | { type: "interaction_requested"; kind: PromptKind }
  | { type: "interaction_resolved"; kind: PromptKind }
  | { type: "run_end"; result: { stopReason: string } };

type ModApi = {
  on(event: LifecycleEvent["type"], handler: (event: LifecycleEvent) => void): unknown;
};

const events = [
  "session_start",
  "run_start",
  "compaction_start",
  "compaction_done",
  "interaction_requested",
  "interaction_resolved",
  "run_end",
] as const;

export function createStatusReporter() {
  let state: State = "idle";
  let compacting = 0;
  let pending = { permission: 0, question: 0 };
  let previous: string | undefined;

  return (event: LifecycleEvent): string | undefined => {
    switch (event.type) {
      case "session_start":
        state = "idle";
        compacting = 0;
        pending = { permission: 0, question: 0 };
        break;
      case "run_start":
        state = "working";
        break;
      case "compaction_start":
        compacting += 1;
        break;
      case "compaction_done":
        compacting = Math.max(0, compacting - 1);
        break;
      case "interaction_requested":
        pending[event.kind] += 1;
        break;
      case "interaction_resolved":
        pending[event.kind] = Math.max(0, pending[event.kind] - 1);
        break;
      case "run_end":
        // Automatic compaction can end without a compaction_done event.
        compacting = 0;
        pending = { permission: 0, question: 0 };
        switch (event.result.stopReason) {
          case "run_error":
          case "max_tokens":
          case "refusal":
          case "max_turns":
            state = "error";
            break;
          case "interrupted":
            state = "idle";
            break;
          default:
            state = "done";
        }
        break;
    }

    let status: string = compacting > 0 ? "working" : state;
    if (pending.permission) status = "blocked:kind=permission";
    else if (pending.question) status = "blocked:kind=question";
    if (status === previous) return;

    previous = status;
    return `\x1b]7501;state=${status}:app=cmd\x1b\\`;
  };
}

export default function hcStatus(cmd: ModApi): void {
  if (!process.env.HC_TERMINAL_ID) return;

  const report = createStatusReporter();
  const publish = (event: LifecycleEvent) => {
    try {
      if (!process.stdout.isTTY) return;
      const sequence = report(event);
      if (sequence) writeSync(process.stdout.fd, sequence);
    } catch {
      // Status reporting must not interrupt the session.
    }
  };

  try {
    for (const event of events) cmd.on(event, publish);
  } catch {
    // A registration failure must not interrupt the session.
  }
}
