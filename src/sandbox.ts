import { spawn } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { config } from "./config.js";
import { log } from "./log.js";

/**
 * The sandbox commands run in: landrun (Landlock) as a separate unix user.
 *
 * Landlock denies everything it is not given, so the app directory is out of reach simply by never listing it: the
 * repo checkout, `.env` and `data/` cannot be read from inside. The only writable grants are the chat's own scratch
 * directories, and the only readable ones are those plus the system.
 */

/**
 * Read-only with execute: the system itself, where every command and shared library lives, and the sandbox's own
 * tools from the image (bx and agent-browser, in /opt/inkling-tools). That path is deliberately not on the app's
 * PATH, so nothing outside the sandbox finds them by name.
 */
const SYSTEM_ROX = ["/usr", "/bin", "/sbin", "/opt/inkling-tools"];

/**
 * Read-only without execute: what the dynamic loader, the clock and TLS need, plus the devices a shell expects.
 * `/proc` is here for Chrome, which won't start without it. It is the one grant that shows the sandbox something
 * about the rest of the machine: the process list, and each process's cmdline and status. It does not show another
 * user's `environ` or `mem`, which the kernel keeps to their owner, and the sandbox runs as a different uid from
 * inkling, so inkling's own are out of reach. It also can't signal anything.
 */
const SYSTEM_RO = [
  "/lib",
  "/lib64",
  "/etc/ld.so.cache",
  "/etc/passwd",
  "/etc/group",
  "/etc/nsswitch.conf",
  "/etc/localtime",
  "/etc/ssl",
  "/etc/ca-certificates",
  "/etc/hosts",
  "/etc/resolv.conf",
  "/dev/null",
  "/dev/zero",
  "/dev/full",
  "/dev/random",
  "/dev/urandom",
  "/proc",
];

export type Identity = { uid: number; gid: number; user: string };

const currentUid = (): number | undefined => (typeof process.getuid === "function" ? process.getuid() : undefined);

/**
 * Who the sandbox runs as: a unix user of its own, looked up in /etc/passwd (or given as a number). It has to be
 * someone other than the user inkling runs as, and only root can switch to it: both are what make it separate.
 */
export function sandboxIdentity(): Identity | { error: string } {
  const { user, uid: wantUid, gid: wantGid } = config.sandbox;
  let uid = wantUid;
  let gid = wantGid;
  if (existsSync("/etc/passwd")) {
    const line = readFileSync("/etc/passwd", "utf8")
      .split("\n")
      .find((l) => l.split(":")[0] === user);
    const fields = line?.split(":");
    if (fields) {
      uid = Number(fields[2]);
      gid = Number(fields[3]);
    }
  }
  if (uid === undefined || !Number.isInteger(uid) || uid < 0) {
    return { error: `the unix user "${user}" doesn't exist (create it, or set INKLING_SANDBOX_UID and INKLING_SANDBOX_GID)` };
  }
  if (gid === undefined || !Number.isInteger(gid) || gid < 0) return { error: `no group for "${user}" (set INKLING_SANDBOX_GID)` };
  if (uid === 0) return { error: `"${user}" is root, so it wouldn't be a sandbox` };
  const me = currentUid();
  if (uid === me) {
    return { error: `"${user}" is the user inkling itself runs as, so it wouldn't be a separate user: give the sandbox one of its own` };
  }
  if (me !== 0) return { error: `inkling can't switch to "${user}" (uid ${uid}) because it isn't running as root` };
  return { uid, gid, user };
}

/** The system paths that exist on this machine; one that is missing would make landrun refuse to run at all. */
const baseRox = SYSTEM_ROX.filter((p) => existsSync(p));
const baseRo = SYSTEM_RO.filter((p) => existsSync(p));

/** Whether a path is a directory itself, or inside it. */
export const inside = (child: string, parent: string): boolean => {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

/** Every path a command may be given: the system, then whatever the operator added. */
export const grantedPaths = (): string[] => [...baseRox, ...baseRo, ...config.sandbox.rox, ...config.sandbox.ro];

/**
 * Paths that would undo the point of the sandbox: the app directory and its `.env`, anything under the data
 * directory other than the scratch root itself, and any parent of either, which would reach them just as well.
 * Returned rather than silently dropped, so a mistake shows up instead of quietly widening the sandbox.
 */
export function refusedPaths(paths: string[], appDir = process.cwd(), dataDir = config.dataDir, scratchDir = config.sandbox.dir): string[] {
  const app = path.resolve(appDir);
  const data = path.resolve(dataDir);
  const scratch = path.resolve(scratchDir);
  return paths.filter((raw) => {
    const p = path.resolve(raw);
    if (p === "/") return true;
    // A grant on a parent of either directory reaches what's in it.
    if (inside(app, p) || inside(data, p)) return true;
    // The data directory may sit inside the app directory (a bare `bun start` in the checkout); the scratch root
    // inside it is the one thing that is allowed.
    if (inside(p, data)) return !inside(p, scratch);
    return inside(p, app);
  });
}

/** Whether the sandbox user may walk into a directory, the way the kernel will decide it. */
function mayWalk(dir: string, identity: Identity): boolean {
  try {
    const stats = statSync(dir);
    if (stats.uid === identity.uid) return (stats.mode & 0o100) !== 0;
    if (stats.gid === identity.gid) return (stats.mode & 0o010) !== 0;
    return (stats.mode & 0o001) !== 0;
  } catch {
    return false;
  }
}

/**
 * What has to be true before a command can run, said plainly: landrun installed, and the sandbox user able to walk
 * down to its own directory. Both fail as a bare "permission denied" otherwise.
 */
export function sandboxReady(identity: Identity, work: string): string | undefined {
  if (!existsSync(config.sandbox.landrun)) {
    return `landrun isn't installed at "${config.sandbox.landrun}" (install it, or point INKLING_SANDBOX_LANDRUN at it)`;
  }
  for (let dir = work; dir !== "/" && dir !== "."; dir = path.dirname(dir)) {
    if (!mayWalk(dir, identity)) return `${dir} isn't reachable by the sandbox user (chmod o+x ${dir})`;
  }
  return undefined;
}

export type SandboxCall = {
  dirs: { work: string; tmp: string; out: string };
  identity: Identity;
  network: boolean;
} & (
  /** A shell command, run by the sandbox's shell. */
  | { command: string }
  /** Or a program with its arguments, run as it is, with no shell in between. */
  | { argv: string[] }
);

/**
 * The environment the command gets. landrun passes nothing on its own, so inkling's secrets don't leak in. The one
 * exception is deliberate: the Brave Search key, which the search skill's `bx` reads from BRAVE_SEARCH_API_KEY. It
 * is passed in memory, never written to the scratch directory, and only commands the owner runs can see it.
 */
export function sandboxEnv(dirs: SandboxCall["dirs"]): Record<string, string> {
  const env: Record<string, string> = {
    HOME: dirs.work,
    TMPDIR: dirs.tmp,
    PATH: "/opt/inkling-tools/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
    LANG: "C.UTF-8",
    TERM: "dumb",
    // The packages a script may import: the image installs docx, xlsx and mammoth in here, outside the app's own
    // node_modules, which the sandbox can't read. A bun add in the chat's own directory still wins over these.
    NODE_PATH: "/opt/inkling-tools/lib/node_modules",
  };
  for (const pair of config.sandbox.env) {
    const at = pair.indexOf("=");
    if (at > 0) env[pair.slice(0, at)] = pair.slice(at + 1);
    else if (pair) env[pair] = process.env[pair] ?? "";
  }
  // The search skill's key, under the name bx looks for.
  if (config.braveSearchKey) env.BRAVE_SEARCH_API_KEY = config.braveSearchKey;
  // agent-browser's Chrome lives in the image, not under the command's own HOME, so it's named for it.
  if (existsSync("/opt/inkling-tools/bin/chrome")) env.AGENT_BROWSER_EXECUTABLE_PATH = "/opt/inkling-tools/bin/chrome";
  return env;
}

/** landrun's arguments for one command: the system, this chat's scratch directories, then the command itself. */
export function landrunArgs(call: SandboxCall): string[] {
  const args: string[] = [];
  for (const p of [...baseRox, ...config.sandbox.rox]) args.push("--rox", p);
  for (const p of [...baseRo, ...config.sandbox.ro]) args.push("--ro", p);
  // Reading an earlier result file is how the model gets at output that didn't fit in the transcript.
  args.push("--ro", call.dirs.out);
  args.push("--rw", call.dirs.work, "--rw", call.dirs.tmp);
  if (call.network) args.push("--unrestricted-network");
  for (const [key, value] of Object.entries(sandboxEnv(call.dirs))) args.push("--env", `${key}=${value}`);
  args.push("--", ...("argv" in call ? call.argv : [config.sandbox.shell, "-c", call.command]));
  return args;
}

/**
 * landrun talks about the sandbox itself on stderr ("UDP can't be restricted on this kernel", and so on). That is for
 * the log, not for the model: what a command's own stderr says is what it needs to see. Errors are kept, since those
 * are how it says it refused to run.
 */
let toldAboutLandrun = false;
function withoutLandrunNotes(stderr: string): string {
  const lines = stderr.split("\n");
  const kept = lines.filter((line) => !/^\[landrun:(warn|debug)\]|^\[landrun\] /.test(line));
  if (kept.length !== lines.length && !toldAboutLandrun) {
    toldAboutLandrun = true;
    log.info({ landrun: stderr.trim().slice(0, 400) }, "landrun's own notes (logged once)");
  }
  return kept.join("\n");
}

export type Run = {
  stdout: string;
  stderr: string;
  code: number | null;
  signal: NodeJS.Signals | null;
  ms: number;
  /** Set when the command was killed rather than finishing on its own. */
  stopped: "timeout" | "output" | null;
  /** Bytes captured before it stopped, for saying how much there was. */
  bytes: number;
};

/**
 * Runs one command and collects its output, killing the whole process group when it runs too long or prints too
 * much: a runaway command can neither hang a turn nor fill the disk.
 */
export function runInSandbox(opts: {
  args: string[];
  cwd: string;
  identity: Identity;
  timeoutMs: number;
  outputBytes: number;
}): Promise<Run> {
  const { args, cwd, identity, timeoutMs, outputBytes } = opts;
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let bytes = 0;
    let stopped: Run["stopped"] = null;
    // The sandbox user is only set when it differs from ours: spawn refuses a uid it can't switch to, and when it
    // is ours there is nothing to switch.
    const me = currentUid();
    const child = spawn(config.sandbox.landrun, args, {
      cwd,
      // Its own process group, so a timeout takes down what the command started too, not just the shell.
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      // landrun needs its own environment to run; the command itself only ever sees what --env lists.
      env: process.env,
      ...(me !== undefined && identity.uid !== me ? { uid: identity.uid, gid: identity.gid } : {}),
    });
    const stop = (why: "timeout" | "output"): void => {
      if (stopped) return;
      stopped = why;
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    };
    const timer = setTimeout(() => stop("timeout"), timeoutMs);
    const collect = (into: Buffer[]) => (chunk: Buffer) => {
      const before = bytes;
      bytes += chunk.length;
      // Keep only what fits: a pipe can hand over far more than the cap in one go, and none of it is wanted.
      if (before < outputBytes) into.push(chunk);
      if (bytes > outputBytes) stop("output");
    };
    child.stdout?.on("data", collect(out));
    child.stderr?.on("data", collect(err));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      const take = (chunks: Buffer[]): string => {
        const all = Buffer.concat(chunks);
        return (all.length > outputBytes ? all.subarray(0, outputBytes) : all).toString("utf8");
      };
      resolve({
        stdout: take(out),
        stderr: withoutLandrunNotes(take(err)),
        code,
        signal,
        ms: Date.now() - started,
        stopped,
        bytes,
      });
    });
  });
}
