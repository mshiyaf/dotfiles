import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const guardError = { block: true, reason: "push guard: could not check this command" } as const;
const execGuard = promisify(execFile);

export default function registerPushGuard(pi: ExtensionAPI) {
  if (process.env.AGENT_WORKER !== "1" && process.env.HC_TERMINAL_ID === undefined) return;

  // Herdr recovery can resume Pi without the template environment.
  if (process.env.GIT_CONFIG_COUNT === undefined) {
    process.env.GIT_CONFIG_COUNT = "1";
    process.env.GIT_CONFIG_KEY_0 = "url.workers-never-push:///.pushInsteadOf";
    process.env.GIT_CONFIG_VALUE_0 = "";
    process.env.AGENT_WORKER = "1";
  }

  const hook = join(process.env.HOME || homedir(), ".claude", "hooks", "push-guard.sh");
  pi.on("tool_call", async (event) => {
    if (event.toolName !== "bash" && event.toolName !== "powershell") return;
    const { command } = event.input;
    if (typeof command !== "string") return guardError;

    try {
      const payload = JSON.stringify({ tool_name: event.toolName, tool_input: { command } });
      const result = execGuard(hook, ["deny"], {
        encoding: "utf8",
        timeout: 5_000,
        killSignal: "SIGKILL",
      });
      const input = result.child.stdin;
      let inputFailed = false;
      input?.on("error", () => {
        inputFailed = true;
        result.child.kill("SIGKILL");
      });
      input?.end(payload);

      const { stdout, stderr } = await result;
      if (!input || inputFailed || stderr) return guardError;
      if (stdout === "") return;

      const decision = JSON.parse(stdout)?.hookSpecificOutput;
      if (decision?.permissionDecision !== "deny" || typeof decision.permissionDecisionReason !== "string") {
        return guardError;
      }
      return { block: true, reason: decision.permissionDecisionReason };
    } catch {
      return guardError;
    }
  });
}
