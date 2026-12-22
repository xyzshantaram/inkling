import { config } from "./config.js";
import { log } from "./log.js";
import { grantedPaths, landrunArgs, refusedPaths, runInSandbox, sandboxIdentity, sandboxReady, type Identity, type Run } from "./sandbox.js";
import { clipForTranscript, pruneResults, saveResult, scratchFor, sweepIdle, type Scratch } from "./scratch.js";

/**
 * What the sandbox tools share, bash and bun alike: the checks before anything runs, how long a run gets, the chat's
 * own scratch directory, the run itself, the file its whole output goes to, and the line the model sees. A tool here
 * only says what to run.
 */

/** One run: a shell command, or a program with its arguments. `label` names the result file and its `$` line. */
export type Job = { command: string } | { argv: string[]; label: string };

export const sandboxOff = "The sandbox is turned off here.";

/** A size the model reads as a size, for saying what a limit is. */
export const kilobytes = (bytes: number): string =>
  bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.round(bytes / 1024)} KB`;

/**
 * This chat's sandbox, ready to run something: the unix user to run as and the directories to run in, or what's wrong
 * with it, in the words the model gets.
 */
export function chatSandbox(chatId: string): { identity: Identity; dirs: Scratch } | { error: string } {
  if (!config.sandbox.enabled) return { error: sandboxOff };
  const identity = sandboxIdentity();
  if ("error" in identity) return { error: `The sandbox isn't ready: ${identity.error}.` };
  const refused = refusedPaths(grantedPaths());
  if (refused.length) {
    log.warn({ paths: refused }, "sandbox paths refused: they would expose the app or its data");
    return {
      error: `The sandbox isn't ready: ${refused.join(", ")} would let a command read the app directory or the data directory. Take it out of INKLING_SANDBOX_RO and INKLING_SANDBOX_ROX, or move the app or its data.`,
    };
  }
  const dirs = scratchFor(chatId, identity);
  const notReady = sandboxReady(identity, dirs.work);
  if (notReady) return { error: `The sandbox isn't ready: ${notReady}.` };
  sweepIdle(chatId, config.sandbox.idleDays);
  return { identity, dirs };
}

/** How long a run gets: what it asked for, or the default, and never more than the maximum. */
export function timeoutFor(asked: unknown): number {
  const seconds = typeof asked === "number" && Number.isFinite(asked) ? asked : 0;
  return Math.min(Math.max(seconds > 0 ? seconds * 1000 : config.sandbox.timeoutMs, 1000), config.sandbox.maxTimeoutMs);
}

/** What the model sees in place of the whole output: how it ended, how long, where the rest is, and its start and end. */
function describe(run: Run, file: string): string {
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

/** Runs one job in this chat's sandbox: the limits, the result file and the line back are the same for both tools. */
export async function runJob(
  sandbox: { identity: Identity; dirs: Scratch },
  chatId: string,
  job: Job,
  asked: unknown,
  turnStart: number,
  tool: string,
): Promise<string> {
  const { identity, dirs } = sandbox;
  const network = config.sandbox.network;
  const call = "argv" in job ? { argv: job.argv, dirs, identity, network } : { command: job.command, dirs, identity, network };
  const run = await runInSandbox({
    args: landrunArgs(call),
    cwd: dirs.work,
    identity,
    timeoutMs: timeoutFor(asked),
    outputBytes: config.sandbox.outputBytes,
  });
  // Logged without the command itself, like every other tool call.
  log.info({ chat: chatId, tool, code: run.code, ms: run.ms, stopped: run.stopped }, tool);
  const file = saveResult(chatId, dirs, run, "argv" in job ? job.label : job.command, identity);
  // Only what this turn didn't write can be evicted; the file just made is part of this turn.
  pruneResults(dirs, config.sandbox.scratchBytes, turnStart);
  return describe(run, file.path);
}
