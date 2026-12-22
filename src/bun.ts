import type OpenAI from "openai";
import { chownSync, existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { config } from "./config.js";
import { chatSandbox, kilobytes, runJob } from "./exec.js";
import { log } from "./log.js";
import { grantedPaths, inside, sandboxEnv, type Identity } from "./sandbox.js";
import { TRANSCRIPT_TOKENS, type Scratch } from "./scratch.js";

/**
 * The bun tool: a real script, run in the same sandbox as bash and in the same scratch directory. It is the code
 * interpreter for work that wants a program rather than a shell line: munging data, and reading and writing docx and
 * xlsx.
 *
 * The script is a file either way. Inline code is written into the chat's scratch directory first, so what ran is on
 * disk exactly as it ran and the model can edit it with bash and run it again. What the script prints is what comes
 * back: bun prints nothing for a script's value, so a script that wants to hand something back prints it.
 */

export const bunTool: OpenAI.Responses.FunctionTool = {
  type: "function",
  name: "bun",
  description:
    "Run a script with bun on the server that runs you, in the same sandbox as bash: this chat's own scratch " +
    "directory, which keeps its files between turns, and nothing of the app's within reach. Use it for real work in " +
    "code: reading and writing docx, xlsx and CSV, munging data, anything longer than a shell one-liner. Write the " +
    "script here, or give the path of one you already made with bash. It can import what the image ships (docx, xlsx " +
    "and mammoth are in there); another package needs the sandbox's network and a bun add in the scratch directory " +
    "first. " +
    (config.sandbox.network ? "It can reach the network. " : "It has no network access. ") +
    `Scripts are stopped after ${Math.round(config.sandbox.timeoutMs / 1000)} seconds or ${kilobytes(config.sandbox.outputBytes)} ` +
    `of output. You see the start and end of what the script printed (about ${TRANSCRIPT_TOKENS} tokens); the whole of it ` +
    "is saved to the file named in the result. What the script prints is what you get back: there is no separate " +
    "return value, so print what you want to see.",
  strict: true,
  parameters: {
    type: "object",
    properties: {
      code: { type: ["string", "null"], description: "The script to run. Null when giving a path." },
      path: {
        type: ["string", "null"],
        description: "A script file in this chat's scratch directory, e.g. one you wrote with bash. Null when giving code.",
      },
      timeout_seconds: {
        type: ["number", "null"],
        description: `How long to give it, up to ${Math.round(config.sandbox.maxTimeoutMs / 1000)} seconds. Null for the default.`,
      },
    },
    required: ["code", "path", "timeout_seconds"],
    additionalProperties: false,
  },
};

/**
 * Where bun is, as the sandbox will find it: a name on the sandbox's PATH, or a path it is allowed to run. Either way
 * it is checked before the run, because a program the sandbox can't reach fails as a bare "permission denied".
 */
function bunInSandbox(dirs: Scratch): { path: string } | { error: string } {
  const asked = config.sandbox.bun;
  if (asked.includes("/")) {
    const full = path.resolve(asked);
    if (!existsSync(full)) return { error: `bun isn't installed at "${full}" (install it, or point INKLING_SANDBOX_BUN at it)` };
    if (!grantedPaths().some((granted) => inside(full, granted))) {
      return { error: `The sandbox can't run "${full}": add the directory it is in to INKLING_SANDBOX_ROX` };
    }
    return { path: full };
  }
  const search = sandboxEnv(dirs).PATH ?? "";
  for (const dir of search.split(":")) {
    const candidate = path.join(dir, asked);
    if (existsSync(candidate)) return { path: candidate };
  }
  return {
    error: `bun isn't in the sandbox (looked for "${asked}" in ${search}): set INKLING_SANDBOX_BUN to where it is, and add that directory to INKLING_SANDBOX_ROX`,
  };
}

/** A script the model already has in this chat's scratch directory, resolved from what it gave. */
function scriptAt(dirs: Scratch, given: string): { path: string } | { error: string } {
  const full = path.resolve(dirs.work, given);
  if (!inside(full, dirs.work)) return { error: `Scripts run from this chat's scratch directory only: ${given} is outside it.` };
  if (!existsSync(full)) return { error: `There's no file at ${given} in this chat's scratch directory.` };
  return { path: full };
}

/** How many scripts each chat has been given, so the next one gets the next name. */
const written = new Map<string, number>();

/** Writes inline code into the chat's scratch directory as the sandbox user, and returns the file it went to. */
function writeScript(dirs: Scratch, identity: Identity, code: string): string {
  let n = written.get(dirs.root) ?? 0;
  let file: string;
  // A number that's free, so a restart doesn't write over a script an earlier turn left there.
  do {
    n += 1;
    file = path.join(dirs.work, `script-${n}.ts`);
  } while (existsSync(file));
  written.set(dirs.root, n);
  writeFileSync(file, code.endsWith("\n") ? code : `${code}\n`, { mode: 0o600 });
  // The sandbox user runs the script, so it has to be its file.
  try {
    chownSync(file, identity.uid, identity.gid);
  } catch (err) {
    log.warn({ err, file }, "couldn't hand a script to the sandbox user");
  }
  return file;
}

export async function runBun(chatId: string, args: Record<string, unknown>, turnStart: number): Promise<string> {
  const code = typeof args.code === "string" ? args.code : "";
  const given = typeof args.path === "string" ? args.path.trim() : "";
  if (code.trim() && given) return "Give either the script or the path of one, not both.";
  if (!code.trim() && !given) return "Give a script to run, or the path of one in the scratch directory.";

  const sandbox = chatSandbox(chatId);
  if ("error" in sandbox) return sandbox.error;
  const { identity, dirs } = sandbox;

  const bun = bunInSandbox(dirs);
  if ("error" in bun) return bun.error;

  let script: string;
  if (given) {
    const found = scriptAt(dirs, given);
    if ("error" in found) return found.error;
    script = found.path;
  } else {
    script = writeScript(dirs, identity, code);
  }
  const label = `bun run ${path.relative(dirs.work, script)}`;
  return runJob(sandbox, chatId, { argv: [bun.path, "run", script], label }, args.timeout_seconds, turnStart, "bun");
}
