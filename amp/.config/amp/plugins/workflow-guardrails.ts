import type { PluginAPI } from "@ampcode/plugin";
import { execFile } from "node:child_process";
import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execGuard = promisify(execFile);

type PushCheck = { reason: string; canConfirm: boolean } | "missing" | null;

function pushCheckFailure(detail: string) {
  return { reason: `push guard: could not check this command (${detail})`, canConfirm: false };
}

async function checkSharedPush(hook: string, toolName: string, command: string, isOrb: boolean): Promise<PushCheck> {
  let inputFailed = false;
  let stdout: string;
  let stderr: string;
  try {
    // Amp does not say which shell runs its commands, so both dialects are read.
    const result = execGuard(hook, ["deny", "--dialect", "both"], {
      encoding: "utf8",
      timeout: 5_000,
      killSignal: "SIGKILL",
    });
    const input = result.child.stdin;
    input?.on("error", () => {
      inputFailed = true;
      result.child.kill("SIGKILL");
    });
    // No cwd on purpose: without one the guard rejects every unknown git
    // subcommand, so sending the tool's folder could only allow more.
    input?.end(JSON.stringify({ tool_name: toolName, tool_input: { command } }));
    ({ stdout, stderr } = await result);
    if (!input || inputFailed) return pushCheckFailure("hook input failed");
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { killed?: boolean };
    if (failure.code === "ENOENT") {
      // ENOENT from exec can also mean the hook exists but its interpreter is missing.
      const missing = await lstat(hook).then(() => false, (err: NodeJS.ErrnoException) => err.code === "ENOENT");
      // Orbs do not receive the hook, so they keep the plugin's own push check.
      if (missing) return isOrb ? "missing" : pushCheckFailure("hook missing");
      return pushCheckFailure("hook could not start");
    }
    if (inputFailed) return pushCheckFailure("hook input failed");
    if (failure.killed) return pushCheckFailure("hook timed out");
    return pushCheckFailure("hook exited unsuccessfully");
  }

  if (stderr) return pushCheckFailure("hook wrote to stderr");
  if (stdout === "") return null;

  try {
    const decision = JSON.parse(stdout)?.hookSpecificOutput;
    const reason = decision?.permissionDecisionReason;
    if (decision?.permissionDecision === "deny" && typeof reason === "string" && reason.trim()) {
      // push-guard.py uses the same deny decision for pushes and check failures.
      // Match its push reason exactly, including the first 100 Unicode code points.
      const shownCommand = Array.from(command).slice(0, 100).join("");
      const pushReason = `push guard: this command publishes commits to a remote: ${shownCommand}`;
      return { reason, canConfirm: reason === pushReason };
    }
  } catch {
    // Invalid JSON is a guard failure.
  }
  return pushCheckFailure("invalid hook output");
}

function commandSegments(command: string): string[][] {
  const segments: string[][] = [];
  let tokens: string[] = [];
  let token = "";
  let quote = "";

  const flushToken = () => {
    if (token) tokens.push(token);
    token = "";
  };
  const flushSegment = () => {
    flushToken();
    if (tokens.length) segments.push(tokens);
    tokens = [];
  };

  for (let index = 0; index < command.length; index += 1) {
    const character = command[index];
    if (quote) {
      if (character === quote) quote = "";
      else if (character === "\\" && quote === '"' && index + 1 < command.length) token += command[++index];
      else token += character;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === "\\" && index + 1 < command.length) {
      if (command[index + 1] === "\n") index += 1;
      else token += command[++index];
      continue;
    }
    if (/\s/.test(character)) {
      if (character === "\n") flushSegment();
      else flushToken();
      continue;
    }
    if (character === ";" || character === "|" || character === "&") {
      flushSegment();
      if (command[index + 1] === character) index += 1;
      continue;
    }
    token += character;
  }
  flushSegment();
  return segments;
}

function executableTokens(tokens: string[]): string[] {
  let index = 0;
  while (index < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=.*/.test(tokens[index])) index += 1;
  if (tokens[index] === "command") index += 1;
  if (tokens[index] === "env") {
    index += 1;
    while (index < tokens.length && (/^[A-Za-z_][A-Za-z0-9_]*=.*/.test(tokens[index]) || tokens[index].startsWith("-"))) index += 1;
  }
  return tokens.slice(index);
}

function gitSubcommand(tokens: string[]): { name: string; args: string[] } | null {
  if (tokens[0] !== "git") return null;
  let index = 1;
  while (index < tokens.length && tokens[index].startsWith("-")) {
    const option = tokens[index++];
    if (["-C", "-c", "--git-dir", "--work-tree", "--namespace"].includes(option)) index += 1;
  }
  return index < tokens.length ? { name: tokens[index], args: tokens.slice(index + 1) } : null;
}

// The string a shell runs for `-c`, skipping options that take a value (`--rcfile <file>`, `-o <name>`).
function shellCommandString(args: string[]): string | null {
  let wantsCommand = false;
  let index = 0;
  while (index < args.length) {
    const arg = args[index];
    if (arg === "--") {
      index += 1;
      break;
    }
    if (arg.startsWith("--")) {
      index += arg === "--rcfile" || arg === "--init-file" ? 2 : 1;
    } else if ((arg.startsWith("-") || arg.startsWith("+")) && arg.length > 1) {
      if (arg.startsWith("-") && arg.slice(1).includes("c")) wantsCommand = true;
      index += 1 + [...arg.slice(1)].filter((flag) => flag === "o" || flag === "O").length;
    } else {
      break;
    }
  }
  return wantsCommand && index < args.length ? args[index] : null;
}

function hasShortFlag(args: string[], flag: string) {
  return args.some((arg) => arg.startsWith("-") && !arg.startsWith("--") && arg.slice(1).includes(flag));
}

type CommandPolicy = {
  allowSandboxElevation?: boolean;
  legacyPushCheck?: boolean;
};

function directCommandReason(tokens: string[], policy: CommandPolicy): string | null {
  const executable = executableTokens(tokens);
  if (!executable.length) return null;

  const [programPath, ...args] = executable;
  const program = programPath.split("/").at(-1) || programPath;
  executable[0] = program;
  if (program === "sudo" && !policy.allowSandboxElevation) return "runs with elevated privileges";

  if (["bash", "sh", "zsh", "dash", "ksh"].includes(program)) {
    const command = shellCommandString(args);
    if (command) return blockedCommandReason(command, policy);
  }

  const subcommand = gitSubcommand(executable);
  if (policy.legacyPushCheck && subcommand?.name === "push") return "publishes commits to a remote";
  if (subcommand?.name === "reset" && subcommand.args.includes("--hard")) return "can discard local work";
  if (subcommand?.name === "branch") {
    const deletes = subcommand.args.includes("-D") || subcommand.args.includes("--delete") || hasShortFlag(subcommand.args, "d");
    const forces = subcommand.args.includes("-D") || subcommand.args.includes("--force") || hasShortFlag(subcommand.args, "f");
    if (deletes && forces) return "force-deletes a branch";
  }
  if (subcommand?.name === "clean") {
    const dryRun = subcommand.args.includes("--dry-run") || hasShortFlag(subcommand.args, "n");
    const force = subcommand.args.includes("--force") || hasShortFlag(subcommand.args, "f");
    if (force && !dryRun) return "can delete untracked files";
  }

  if (program === "rm") {
    const recursive = args.includes("--recursive") || hasShortFlag(args, "r") || hasShortFlag(args, "R");
    const force = args.includes("--force") || hasShortFlag(args, "f");
    const targets = args.filter((arg) => !arg.startsWith("-"));
    const targetsRoot = targets.some((target) =>
      target === "/" || target === "~" || target.startsWith("~/") || target === "$HOME" ||
      target.startsWith("$HOME/") || target === "${HOME}" || target.startsWith("${HOME}/")
    );
    if (recursive && force && targetsRoot) return "recursively deletes files from a root or home path";
  }

  return null;
}

export function blockedCommandReason(command: string, policy: CommandPolicy = {}): string | null {
  for (const segment of commandSegments(command)) {
    const reason = directCommandReason(segment, policy);
    if (reason) return reason;
  }
  return null;
}

export function orbSandboxEnabled(env: Record<string, string | undefined> = process.env) {
  return Boolean(env.AMP_ORB);
}

async function reportHerdr(state: "idle" | "working" | "blocked") {
  if (!herdrReportingEnabled()) return;

  const binary = process.env.HERDR_BIN_PATH || "herdr";
  try {
    const processHandle = Bun.spawn(
      [
        binary,
        "pane",
        "report-agent",
        process.env.HERDR_PANE_ID,
        "--source",
        "custom:amp-plugin",
        "--agent",
        "amp",
        "--state",
        state,
      ],
      { stdout: "ignore", stderr: "ignore" },
    );
    await processHandle.exited;
  } catch {
    // Agent-state reporting is observability only and must never block Amp.
  }
}

type HerdrState = "idle" | "working" | "blocked";

export function herdrReportingEnabled(env: Record<string, string | undefined> = process.env) {
  return env.AGENT_WORKER !== "1" && env.HERDR_ENV === "1" && Boolean(env.HERDR_PANE_ID);
}

export function createLifecycleReporter(report: (state: HerdrState) => Promise<void> = reportHerdr) {
  const activeTurns = new Set<string>();
  let reportChain = Promise.resolve();
  const queueReport = (state: HerdrState) => {
    reportChain = reportChain.then(() => report(state));
    return reportChain;
  };

  return {
    start(threadID: string, turnID: string) {
      activeTurns.add(`${threadID}:${turnID}`);
      return queueReport("working");
    },
    end(threadID: string, turnID: string, status: "done" | "error" | "cancelled") {
      activeTurns.delete(`${threadID}:${turnID}`);
      if (status !== "done") return queueReport("blocked");
      return queueReport(activeTurns.size ? "working" : "idle");
    },
  };
}

export default function workflowGuardrails(amp: PluginAPI) {
  const lifecycle = createLifecycleReporter();
  const isOrb = orbSandboxEnabled();
  const hook = join(process.env.HOME || homedir(), ".claude", "hooks", "push-guard.sh");

  amp.on("agent.start", async (event) => {
    await lifecycle.start(event.thread.id, event.id);
  });

  amp.on("agent.end", async (event) => {
    await lifecycle.end(event.thread.id, event.id, event.status);
  });

  amp.on("tool.call", async (event, ctx) => {
    const shell = amp.helpers.shellCommandFromToolCall(event);
    if (!shell?.command) return { action: "allow" };

    const pushCheck = await checkSharedPush(hook, event.tool, shell.command, isOrb);
    const push = pushCheck === "missing" ? null : pushCheck;
    const localReason = blockedCommandReason(shell.command, {
      allowSandboxElevation: isOrb,
      legacyPushCheck: pushCheck === "missing",
    });
    if (!push && !localReason) return { action: "allow" };

    const reasons = [push?.reason, localReason && `This command ${localReason}.`].filter(Boolean).join("\n\n");

    // Ask in every interactive thread, including ones driven from another device or a parent
    // thread. Managed worker runs always reject these commands without prompting.
    if (process.env.AGENT_WORKER !== "1" && (push?.canConfirm ?? true)) {
      try {
        const confirmed = await ctx.ui.confirm({
          title: "Potentially destructive or outward-facing command",
          message: `${shell.command}\n\n${reasons}`,
          confirmButtonText: "Allow once",
        });
        if (confirmed) return { action: "allow" };
      } catch {
        // Execute-mode and background threads have no interactive approval surface.
      }
    }

    return {
      action: "reject-and-continue",
      message: push
        ? `${reasons}\n\nBlocked command: ${shell.command}`
        : `Blocked command because it ${localReason}: ${shell.command}`,
    };
  });
}
