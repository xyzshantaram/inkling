import type OpenAI from "openai";
import { config } from "./config.js";
import { chatSandbox, kilobytes, runJob } from "./exec.js";
import type { Identity } from "./sandbox.js";
import { TRANSCRIPT_TOKENS } from "./scratch.js";

/**
 * The bash tool: a shell in the sandbox, starting in this chat's own scratch directory. The transcript gets the
 * start and end of the output and the path of the file holding all of it; nothing here writes a summary of it.
 */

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

/** The command in a call, trimmed, or "" when there isn't one. */
const commandOf = (args: Record<string, unknown>): string => (typeof args.command === "string" ? args.command.trim() : "");

export async function runBash(chatId: string, args: Record<string, unknown>, turnStart: number): Promise<string> {
  const command = commandOf(args);
  if (!command) return "Give a command to run.";
  const sandbox = chatSandbox(chatId);
  if ("error" in sandbox) return sandbox.error;
  return runJob(sandbox, chatId, { command }, args.timeout_seconds, turnStart, "bash");
}

/** The same, with the sandbox user already worked out, so a check can run it as whoever is running the check. */
export async function runBashAs(identity: Identity, chatId: string, args: Record<string, unknown>, turnStart: number): Promise<string> {
  const command = commandOf(args);
  if (!command) return "Give a command to run.";
  const sandbox = chatSandbox(chatId);
  if ("error" in sandbox) return sandbox.error;
  return runJob({ identity, dirs: sandbox.dirs }, chatId, { command }, args.timeout_seconds, turnStart, "bash");
}
