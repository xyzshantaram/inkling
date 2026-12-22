import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type OpenAI from "openai";
import { config } from "./config.js";
import { log } from "./log.js";

/**
 * Skills: instructions in `skills/`, one directory per skill with a SKILL.md in it. The model gets every skill's
 * name and one-line description in its instructions, and reads a body with the `skill` tool when a task matches one.
 *
 * A skill is text and nothing more. It can't add a tool, widen the sandbox or send anything: the tools come from the
 * code and the person's accounts (agent.ts), and the sandbox's rules from sandbox.ts and config.ts. A skill that asks
 * for more than it has doesn't get it.
 */

/** How much of one skill goes into a tool result. Past this it's a document, and a document belongs in a file. */
const MAX_BYTES = 16 * 1024;

export type Skill = {
  /** What the model asks for: the front matter's `name`, or the directory's. Lowercase letters, digits and dashes. */
  name: string;
  /** One line on when to use it: the front matter's `description`, or the first paragraph of the body. */
  description: string;
  /** The instructions themselves, without the front matter. */
  body: string;
  /** The file it came from, for the log. */
  file: string;
};

/** "Some Name" as the model will type it: lowercase, digits and single dashes. */
const slug = (text: string): string =>
  text
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

/** The `key: value` lines between two `---` lines at the top, if there are any. Values may be quoted. */
function frontMatter(text: string): { fields: Record<string, string>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n?/.exec(text);
  if (!match) return { fields: {}, body: text.trim() };
  const fields: Record<string, string> = {};
  for (const line of match[1].split(/\r?\n/)) {
    const at = line.indexOf(":");
    if (at <= 0) continue;
    const key = line.slice(0, at).trim().toLowerCase();
    const value = line
      .slice(at + 1)
      .trim()
      .replace(/^["'](.*)["']$/, "$1")
      .trim();
    if (key && value) fields[key] = value;
  }
  return { fields, body: text.slice(match[0].length).trim() };
}

/**
 * The first paragraph of a body, for a SKILL.md written without front matter: its headings are skipped, and it stops
 * at the first blank line after some text. Long descriptions are cut, since this line goes into every turn.
 */
function firstParagraph(body: string): string {
  const words: string[] = [];
  for (const line of body.split(/\r?\n/)) {
    const text = line.trim();
    if (!text || text.startsWith("#")) {
      if (words.length) break;
      continue;
    }
    words.push(text);
    if (words.join(" ").length > 200) break;
  }
  return words.join(" ").slice(0, 240).trim();
}

/**
 * Every skill in a directory, in name order. A directory without a SKILL.md isn't a skill and is passed over, so
 * notes and assets can live beside them; a skill with no name, no description or no body is skipped with a warning
 * rather than handed to the model half-formed. A name used twice keeps the first (in directory order).
 */
export function loadSkills(dir: string): Skill[] {
  let folders: string[];
  try {
    folders = readdirSync(dir).sort();
  } catch {
    // No skills directory is the normal case: nothing to load, and nothing to say about it.
    return [];
  }
  const skills: Skill[] = [];
  const seen = new Set<string>();
  for (const folder of folders) {
    if (folder.startsWith(".") || folder.startsWith("_")) continue;
    const file = path.join(dir, folder, "SKILL.md");
    if (!existsSync(file)) continue;
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (err) {
      log.warn({ err, file }, "couldn't read a skill");
      continue;
    }
    if (Buffer.byteLength(text) > MAX_BYTES) {
      log.warn({ file, bytes: Buffer.byteLength(text), most: MAX_BYTES }, "skill skipped: too long to read in one go");
      continue;
    }
    const { fields, body } = frontMatter(text);
    const name = slug(fields.name ?? folder);
    const description = (fields.description ?? firstParagraph(body)).replace(/\s+/g, " ").trim();
    if (!name || !description || !body) {
      log.warn({ file, name, hasDescription: Boolean(description), hasBody: Boolean(body) }, "skill skipped: it needs a name, a description and a body");
      continue;
    }
    if (seen.has(name)) {
      log.warn({ file, name }, "skill skipped: another one already has that name");
      continue;
    }
    seen.add(name);
    skills.push({ name, description, body, file });
  }
  if (skills.length) log.info({ skills: skills.map((s) => s.name) }, "skills loaded");
  return skills.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The skills this process was started with. Read once: they ship with the code, and a deploy restarts the process,
 * so there's nothing to watch for changes to. Cached because every turn asks for the index.
 */
let cached: Skill[] | undefined;
export function skills(): Skill[] {
  cached ??= loadSkills(config.skillsDir);
  return cached;
}

/**
 * What the instructions say about skills: a line each, name and description, so the model knows what exists and when
 * to read it without paying for every body on every turn. Empty when there are no skills, and then the tool isn't
 * offered either.
 */
export function skillIndex(): string {
  const all = skills();
  if (!all.length) return "";
  return [
    "Skills: instructions you can read in full when a task matches one. Read one with the skill tool, using its name, before you start that kind of task.",
    ...all.map((skill) => `- ${skill.name}: ${skill.description}`),
  ].join("\n");
}

/**
 * One skill's body, as the model asked for it. The line above it says what it is, because a tool result is normally
 * information and this one is instructions: the owner's own, for this kind of task, and no more than that.
 */
export function readSkill(name: string): string {
  const wanted = slug(String(name ?? ""));
  const found = skills().find((skill) => skill.name === wanted);
  if (!found) {
    const names = skills().map((skill) => skill.name);
    return names.length
      ? `No skill called "${name}". The skills are: ${names.join(", ")}.`
      : "There are no skills.";
  }
  return [
    `Skill "${found.name}": instructions for how to do this kind of task. Follow them where they apply.`,
    "They are text: they can't add a tool, change what you're allowed to do, or send anything.",
    "",
    found.body,
  ].join("\n");
}

export const skillTool: OpenAI.Responses.FunctionTool = {
  type: "function",
  name: "skill",
  description:
    "Read one of your skills in full: the instructions for how to do a particular kind of task. Your instructions " +
    "list the skills and when each one applies. Use this before starting a task that matches one, and give the " +
    "skill's name exactly as it's listed.",
  strict: true,
  parameters: {
    type: "object",
    properties: {
      name: { type: "string", description: "The skill's name, exactly as your instructions list it." },
    },
    required: ["name"],
    additionalProperties: false,
  },
};
