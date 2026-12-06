import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";

const guardError = { block: true, reason: "push guard: could not check this command" } as const;

export default function registerPushGuard(pi: ExtensionAPI) {
  if (process.env.GATE_MANAGED !== "1" && process.env.HC_TERMINAL_ID === undefined) return;

  // Herdr recovery can resume Pi without the template environment.
  if (process.env.GIT_CONFIG_COUNT === undefined) {
    process.env.GIT_CONFIG_COUNT = "1";
    process.env.GIT_CONFIG_KEY_0 = "url.workers-never-push:///.pushInsteadOf";
    process.env.GIT_CONFIG_VALUE_0 = "";
    process.env.GATE_MANAGED = "1";
  }

  const hook = join(process.env.HOME || homedir(), ".claude", "hooks", "push-guard.sh");
  pi.on("tool_call", (event) => {
    if (event.toolName !== "bash" && event.toolName !== "powershell") return;
    const { command } = event.input;
    if (typeof command !== "string") return guardError;

    try {
      const result = spawnSync(hook, ["deny"], {
        encoding: "utf8",
        input: JSON.stringify({ tool_name: event.toolName, tool_input: { command } }),
        timeout: 5_000,
        killSignal: "SIGKILL",
      });
      if (result.error || result.status !== 0 || result.stderr) return guardError;
      if (result.stdout === "") return;

      const decision = JSON.parse(result.stdout)?.hookSpecificOutput;
      if (decision?.permissionDecision !== "deny" || typeof decision.permissionDecisionReason !== "string") {
        return guardError;
      }
      return { block: true, reason: decision.permissionDecisionReason };
    } catch {
      return guardError;
    }
  });
}
