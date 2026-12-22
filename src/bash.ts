import type OpenAI from "openai";
import { config } from "./config.js";
import { log } from "./log.js";
import { grantedPaths, landrunArgs, refusedPaths, runInSandbox, sandboxIdentity, sandboxReady, type Identity } from "./sandbox.js";
import { clipForTranscript, pruneResults, saveResult, scratchFor, sweepIdle, TRANSCRIPT_TOKENS } from "./scratch.js";

/**
 * The bash tool: a shell in the sandbox, starting in this chat's own scratch directory. The transcript gets the
 * start and end of the output and the path of the file holding all of it; nothing here writes a summary of it.
 */

const kilobytes = (bytes: number): string =>
  bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.round(bytes / 1024)} KB`;

export const bashTool: OpenAI.Responses.FunctionTool = {
  type: "function",
  name: "bash",
  description:
    "Run a shell command on the server that runs you, and see its output. It starts in this chat's own scratch " +
    "directory, which keeps its files between turns (HOME and /tmp are in there too). Nothing outside it can be " +
    "read or written: not your own code, not .env, not the data directory. " +
    (config.sandbox.network ? "It can reach the network. " : "It has no network access. ") +
    `Commands are stopped after ${Math.round(config.sandbox.timeoutMs / 1000)} seconds or ${kilobytes(config.sandbox.outputBytes)} ` +
    `of output. You see the start and end of the output here (about ${TRANSCRIPT_TOKENS} tokens); the whole thing is ` +
    "saved to the file named in the result, so read it with cat, sed or grep when you need the middle.",
  strict: true,
  parameters: {
    type: "object",
    properties: {
      command: { type: "string", description: "The shell command to run." },
      timeout_seconds: {
        type: ["number", "null"],
        description: `How long to give it, up to ${Math.round(config.sandbox.maxTimeoutMs / 1000)} seconds. Null for the default.`,
      },
    },
    required: ["command", "timeout_seconds"],
    additionalProperties: false,
  },
};

/** What the model sees in place of the whole output. */
function describe(run: Awaited<ReturnType<typeof runInSandbox>>, file: string): string {
  const how =
    run.stopped === "timeout"
      ? "stopped: it ran too long"
      : run.stopped === "output"
        ? "stopped: it printed too much"
        : `exit ${run.code ?? "none"}`;
  const body = [run.stdout, run.stderr ? `--- stderr ---\n${run.stderr}` : ""].filter(Boolean).join("\n");
  const clipped = clipForTranscript(body);
  return [`${how} · ${run.ms}ms · whole output in ${file}`, clipped || "(no output)"].join("\n\n");
}

export async function runBash(chatId: string, args: Record<string, unknown>, turnStart: number): Promise<string> {
  if (!config.sandbox.enabled) return "The sandbox is turned off here.";
  const identity = sandboxIdentity();
  if ("error" in identity) return `The sandbox isn't ready: ${identity.error}.`;
  return runBashAs(identity, chatId, args, turnStart);
}

/** The same, with the sandbox user already worked out, so a check can run it as whoever is running the check. */
export async function runBashAs(identity: Identity, chatId: string, args: Record<string, unknown>, turnStart: number): Promise<string> {
  const command = typeof args.command === "string" ? args.command.trim() : "";
  if (!command) return "Give a command to run.";
  const refused = refusedPaths(grantedPaths());
  if (refused.length) {
    log.warn({ paths: refused }, "sandbox paths refused: they would expose the app or its data");
    return `The sandbox isn't ready: ${refused.join(", ")} would let a command read the app directory or the data directory. Take it out of INKLING_SANDBOX_RO and INKLING_SANDBOX_ROX, or move the app or its data.`;
  }
  const asked = typeof args.timeout_seconds === "number" && Number.isFinite(args.timeout_seconds) ? args.timeout_seconds : 0;
  const timeoutMs = Math.min(Math.max(asked > 0 ? asked * 1000 : config.sandbox.timeoutMs, 1000), config.sandbox.maxTimeoutMs);

  const dirs = scratchFor(chatId, identity);
  const notReady = sandboxReady(identity, dirs.work);
  if (notReady) return `The sandbox isn't ready: ${notReady}.`;
  sweepIdle(chatId, config.sandbox.idleDays);
  const run = await runInSandbox({
    args: landrunArgs({ command, dirs, identity, network: config.sandbox.network }),
    cwd: dirs.work,
    identity,
    timeoutMs,
    outputBytes: config.sandbox.outputBytes,
  });
  // Logged without the command itself, like every other tool call.
  log.info({ chat: chatId, tool: "bash", code: run.code, ms: run.ms, stopped: run.stopped }, "bash");

  const file = saveResult(chatId, dirs, run, command, identity);
  // Only what this turn didn't write can be evicted; the file just made is part of this turn.
  pruneResults(dirs, config.sandbox.scratchBytes, turnStart);
  return describe(run, file.path);
}
