import { chmodSync, chownSync, mkdirSync, readdirSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { config } from "./config.js";
import { log } from "./log.js";
import type { Identity, Run } from "./sandbox.js";

/**
 * A chat's own corner of the disk: the directory commands run in, and the file each command's whole output is
 * written to. Nothing here is shared between chats, and nothing outside it is writable from the sandbox.
 */

export type Scratch = { root: string; work: string; tmp: string; out: string };

/** The transcript sees this much of a command's output; the rest stays in the file. */
export const TRANSCRIPT_TOKENS = 600;

/** Directories already handed to the sandbox user, so the usual case costs nothing. */
const prepared = new Set<string>();

const currentUid = (): number | undefined => (typeof process.getuid === "function" ? process.getuid() : undefined);

function own(dir: string, uid: number, gid: number, mode: number): void {
  try {
    const stats = statSync(dir);
    if (stats.uid !== uid || stats.gid !== gid) chownSync(dir, uid, gid);
    if ((stats.mode & 0o777) !== mode) chmodSync(dir, mode);
  } catch (err) {
    log.warn({ err, dir }, "couldn't set up a sandbox directory");
  }
}

/** This chat's scratch directories, created and handed to the sandbox user the first time a turn needs them. */
export function scratchFor(chatId: string, identity: Identity): Scratch {
  const root = path.join(config.sandbox.dir, chatId.replace(/[^a-z0-9-]+/g, "_"));
  const dirs: Scratch = { root, work: path.join(root, "work"), tmp: path.join(root, "tmp"), out: path.join(root, "out") };
  if (!prepared.has(root)) {
    mkdirSync(config.sandbox.dir, { recursive: true });
    for (const dir of [dirs.work, dirs.tmp, dirs.out]) mkdirSync(dir, { recursive: true });
    // The chat's folder itself stays ours: the sandbox may walk into it, not list it.
    const meUid = currentUid();
    const meGid = typeof process.getgid === "function" ? process.getgid() : identity.gid;
    own(root, meUid ?? identity.uid, meGid, 0o711);
    for (const dir of [dirs.work, dirs.tmp, dirs.out]) own(dir, identity.uid, identity.gid, 0o700);
    prepared.add(root);
  }
  // Marked as used, so a chat that works inside its own directory isn't mistaken for an abandoned one.
  try {
    const now = new Date();
    utimesSync(root, now, now);
  } catch (err) {
    log.warn({ err, dir: root }, "couldn't mark a sandbox directory as used");
  }
  return dirs;
}

/**
 * The part of a command's output that goes into the transcript. A token is counted as four characters: there is no
 * tokenizer here, and the cap only has to be close. Long output keeps its start and its end, where the
 * errors are, and says what it left out in the middle; the whole thing is in the file either way.
 */
export function clipForTranscript(text: string, tokens = TRANSCRIPT_TOKENS): string {
  const room = tokens * 4;
  if (text.length <= room) return text;
  // Space for the line that says what was left out, then the rest split unevenly towards the end.
  const budget = Math.max(80, room - 80);
  const head = text.slice(0, Math.floor(budget * 0.35));
  const cut = head.lastIndexOf("\n");
  const top = cut > 0 ? head.slice(0, cut + 1) : head;
  const tail = text.slice(text.length - (budget - top.length));
  const firstLine = tail.indexOf("\n");
  const bottom = firstLine >= 0 ? tail.slice(firstLine + 1) : tail;
  const left = text.length - top.length - bottom.length;
  return `${top}[... ${left} characters left out here; the whole output is in the file ...]\n${bottom}`;
}

export type Saved = { path: string; bytes: number };

/** One result file per command, numbered within the chat so two in the same second don't collide. */
const counters = new Map<string, number>();

const pad = (n: number): string => String(n).padStart(2, "0");

/**
 * Writes a command's whole output to a file in the chat's scratch directory and returns its path: that path is what
 * the model is told, and what its next command can read.
 */
export function saveResult(chatId: string, dirs: Scratch, run: Run, command: string, identity: Identity): Saved {
  const at = new Date();
  const stamp = `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}-${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}`;
  const seq = (counters.get(chatId) ?? 0) + 1;
  counters.set(chatId, seq);
  const slug = command.split("\n")[0].replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24).toLowerCase() || "command";
  const file = path.join(dirs.out, `${stamp}-${seq}-${slug}.log`);
  const ended = run.code === null ? `killed by ${run.signal ?? "a signal"}` : `exit ${run.code}`;
  const stopped = run.stopped ? ` (stopped: ${run.stopped})` : "";
  const body = [
    `$ ${command}`,
    `${dirs.work} · ${ended}${stopped} · ${run.ms}ms`,
    "",
    "--- stdout ---",
    run.stdout.endsWith("\n") || !run.stdout ? run.stdout : `${run.stdout}\n`,
    "--- stderr ---",
    run.stderr.endsWith("\n") || !run.stderr ? run.stderr : `${run.stderr}\n`,
  ].join("\n");
  writeFileSync(file, body, { mode: 0o600 });
  // The sandbox user reads its own output files back, so they have to be its files.
  try {
    chownSync(file, identity.uid, identity.gid);
  } catch (err) {
    log.warn({ err, file }, "couldn't hand a result file to the sandbox user");
  }
  return { path: file, bytes: Buffer.byteLength(body) };
}

/**
 * Keeps the result files under a total size per chat, oldest first. Files written since `since` are this turn's and
 * are never removed: the model may still be reading them, and one of them is the file it was just told about.
 */
export function pruneResults(dirs: Scratch, capBytes: number, since: number): string[] {
  let files: { path: string; size: number; at: number }[];
  try {
    files = readdirSync(dirs.out).map((name) => {
      const file = path.join(dirs.out, name);
      const stats = statSync(file);
      return { path: file, size: stats.size, at: stats.mtimeMs };
    });
  } catch {
    return [];
  }
  let total = files.reduce((sum, f) => sum + f.size, 0);
  const removed: string[] = [];
  for (const file of files.sort((a, b) => a.at - b.at)) {
    if (total <= capBytes) break;
    if (file.at >= since) continue;
    try {
      unlinkSync(file.path);
      total -= file.size;
      removed.push(file.path);
    } catch (err) {
      log.warn({ err, file: file.path }, "couldn't remove an old result file");
    }
  }
  return removed;
}

/**
 * Forgets chats nobody has used for a while, so the sandbox directory doesn't grow one folder per conversation
 * forever. The chat in use, and anything inside it, is never touched.
 */
export function sweepIdle(chatId: string, days: number): string[] {
  if (!(days > 0)) return [];
  const mine = path.join(config.sandbox.dir, chatId.replace(/[^a-z0-9-]+/g, "_"));
  const cutoff = Date.now() - days * 24 * 60 * 60_000;
  let names: string[];
  try {
    names = readdirSync(config.sandbox.dir);
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const name of names) {
    const dir = path.join(config.sandbox.dir, name);
    if (dir === mine) continue;
    try {
      if (statSync(dir).mtimeMs > cutoff) continue;
      rmSync(dir, { recursive: true, force: true });
      prepared.delete(dir);
      removed.push(dir);
    } catch (err) {
      log.warn({ err, dir }, "couldn't remove an idle sandbox directory");
    }
  }
  return removed;
}
