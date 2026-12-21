import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

if (existsSync(".env")) process.loadEnvFile(".env");

const Effort = z.enum(["none", "minimal", "low", "medium", "high", "xhigh"]);
const Provider = z.enum(["openai", "compatible"]);

/**
 * Where the models run. "openai": OpenAI directly. "compatible": any server that speaks OpenAI's Responses API, such
 * as a gateway (LiteLLM, OpenRouter) in front of other models, or a local server; provider extras (reasoning effort)
 * are left out there.
 */
const provider = Provider.parse(process.env.INKLING_AI_PROVIDER ?? "openai");

export const config = {
  /** What the assistant is called. */
  name: process.env.INKLING_NAME ?? "inkling",
  dataDir: path.resolve(process.env.INKLING_DATA_DIR ?? "data"),
  provider,
  // Model names.
  model: process.env.INKLING_MODEL ?? "gpt-5-mini",
  transcribeModel: process.env.INKLING_TRANSCRIBE_MODEL ?? "gpt-4o-transcribe",
  ttsModel: process.env.INKLING_TTS_MODEL ?? "gpt-4o-mini-tts",
  // How hard the model reasons before replying. Which levels exist depends on the model.
  effort: Effort.parse(process.env.INKLING_EFFORT ?? "medium"),
  logLevel: process.env.LOG_LEVEL ?? "info",
  // Where people's browsers reach the Google sign-in callback. localhost works for whoever is on this computer;
  // friends on their own phones need a public HTTPS address (see README).
  publicUrl: (process.env.INKLING_PUBLIC_URL ?? "http://localhost:8787").replace(/\/$/, ""),
  // User id to text when inkling starts (e.g. after a deploy), so you know it's live. Empty for none.
  announceTo: process.env.INKLING_ANNOUNCE_TO || undefined,
  host: process.env.INKLING_HOST ?? "127.0.0.1",
  port: Number(process.env.INKLING_PORT ?? process.env.PORT ?? 8787), // App Service sets PORT
  /** The commit this copy runs: written into the deploy as version.json, so deploys can check what's live. */
  version: readVersion(),
  // Self-changes: the assistant asks GitHub Actions to run Claude Code on its own repo (see changes.ts).
  // Off unless both are set: the repo ("owner/name", your own copy of inkling) and a token scoped to it.
  githubRepo: process.env.INKLING_GITHUB_REPO || undefined,
  githubToken: process.env.INKLING_GITHUB_TOKEN || undefined,
  // ElevenLabs voices (voice.ts): spoken replies to voice notes and urgent reminders. Off without a key, and then
  // urgent reminders use the provider's own voice (INKLING_TTS_MODEL) and replies stay as text.
  elevenLabsKey: process.env.INKLING_ELEVENLABS_API_KEY || undefined,
  elevenLabsVoice: process.env.INKLING_ELEVENLABS_VOICE ?? "JBFqnCBsd6RMkjVDRZzb",
  elevenLabsModel: process.env.INKLING_ELEVENLABS_MODEL ?? "eleven_flash_v2_5",
};

function readVersion(): string {
  try {
    return (JSON.parse(readFileSync("version.json", "utf8")) as { sha?: string }).sha ?? "dev";
  } catch {
    return "dev";
  }
}

const User = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/, "lowercase letters, digits and dashes"),
  name: z.string(),
  phone: z.string().regex(/^\d{7,15}$/, "digits only, country code first, no + or spaces"),
  timezone: z.string().default(Intl.DateTimeFormat().resolvedOptions().timeZone),
  /** Extra numbers for the same person (e.g. a home and an overseas SIM). */
  otherPhones: z.array(z.string().regex(/^\d{7,15}$/)).default([]),
  /** Where they're based, e.g. "Didsbury, Manchester". Used for local search results. */
  city: z.string().optional(),
  postcode: z.string().optional(),
  /** Local time for the morning brief, "HH:MM". Unset means no brief. */
  briefTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
  /** The language they usually speak, e.g. "Spanish". Helps with voice notes and replies. */
  language: z.string().optional(),
  /** Admins can add and remove people by messaging the assistant. */
  admin: z.boolean().default(false),
  /** The one person who can make admins and ask the assistant to change its own code. Always an admin too. */
  owner: z.boolean().default(false),
});

export type User = z.infer<typeof User>;

const UsersFile = z.object({ users: z.array(User) });

const usersPath = path.join(config.dataDir, "users.json");
let cached: { mtimeMs: number; users: User[] } | undefined;

/** Re-reads data/users.json whenever it changes, so friends can be added without a restart. */
export function getUsers(): User[] {
  if (!existsSync(usersPath)) {
    throw new Error(`Missing ${usersPath}. Copy users.example.json there and fill it in.`);
  }
  const { mtimeMs } = statSync(usersPath);
  if (cached?.mtimeMs !== mtimeMs) {
    const { users } = UsersFile.parse(JSON.parse(readFileSync(usersPath, "utf8")));
    cached = { mtimeMs, users };
  }
  return cached.users;
}

/** Saves where someone is based: a city or area, or a postcode on its own. */
export function setUserLocation(userId: string, place: string): string {
  const users = getUsers();
  const user = users.find((u) => u.id === userId);
  if (!user) return "I can only save that for people on the list.";
  const trimmed = place.trim();
  const postcode = /^[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}$/i.test(trimmed) ? trimmed.toUpperCase() : undefined;
  const city = postcode ? user.city : trimmed;
  saveUsers(users.map((u) => (u.id === userId ? { ...u, city, ...(postcode ? { postcode } : {}) } : u)));
  return `Saved: ${postcode ? (city ? `${postcode} (${city})` : postcode) : city}.`;
}

export function saveUsers(users: User[]): void {
  writeFileSync(`${usersPath}.tmp`, `${JSON.stringify({ users }, null, 2)}\n`);
  renameSync(`${usersPath}.tmp`, usersPath);
  cached = undefined;
}

export const phonesOf = (u: User) => [u.phone, ...u.otherPhones];

export function findUserByPhone(phone: string): User | undefined {
  return getUsers().find((u) => phonesOf(u).includes(phone));
}
