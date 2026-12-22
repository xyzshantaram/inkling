import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

if (existsSync(".env")) process.loadEnvFile(".env");

const Effort = z.enum(["none", "minimal", "low", "medium", "high", "xhigh"]);
const Provider = z.enum(["openai", "compatible", "deepseek", "commandcode"]);

/**
 * What a provider accepts beyond plain messages. `extras` are the provider-only request fields tuned() may add, and
 * `jsonSchema` says whether the reply format can be a JSON schema; a provider that isn't sure says no and gets the
 * conservative path, because a rejected field fails the whole request.
 */
type ProviderInfo = {
  /** Which API it speaks: OpenAI's Responses API, or Chat Completions (src/chat.ts translates for those). */
  api: "responses" | "chat";
  /** Where it lives. Unset means the SDK's own default (OPENAI_BASE_URL for OpenAI). */
  baseUrl?: string;
  /** The environment variable its API key comes from. */
  key: string;
  /** The model used when INKLING_MODEL isn't set. */
  defaultModel: string;
  extras: { reasoning: boolean; encryptedReasoning: boolean; promptCacheKey: boolean; verbosity: boolean; jsonSchema: boolean };
  /** A header every request needs, carrying a stable id for the conversation (Command Code). */
  sessionHeader?: string;
  /**
   * The field this provider's own API takes to turn thinking off. Both chat providers think by default, and neither
   * honours the other's switch: DeepSeek has a toggle, Command Code ignores it and wants its own effort value
   * ("off"; it rejects "none" with a 400). Neither depends on the model, so it is always sent.
   */
  thinkingOff?: Record<string, unknown>;
};

/**
 * Where the models run. "openai": OpenAI directly. "compatible": any server that speaks OpenAI's Responses API, such
 * as a gateway (LiteLLM, OpenRouter) in front of other models, or a local server; provider extras are left out there.
 * "deepseek" and "commandcode" speak Chat Completions, so they take the conservative path too.
 */
const Providers: Record<z.infer<typeof Provider>, ProviderInfo> = {
  openai: {
    api: "responses",
    key: "OPENAI_API_KEY",
    defaultModel: "gpt-5-mini",
    extras: { reasoning: true, encryptedReasoning: true, promptCacheKey: true, verbosity: true, jsonSchema: true },
  },
  compatible: {
    api: "responses",
    baseUrl: process.env.INKLING_AI_BASE_URL,
    key: "INKLING_AI_API_KEY",
    defaultModel: "gpt-5-mini",
    extras: { reasoning: false, encryptedReasoning: false, promptCacheKey: false, verbosity: false, jsonSchema: true },
  },
  deepseek: {
    api: "chat",
    baseUrl: "https://api.deepseek.com",
    key: "DEEPSEEK_API_KEY",
    defaultModel: "deepseek-flash",
    extras: { reasoning: false, encryptedReasoning: false, promptCacheKey: false, verbosity: false, jsonSchema: false },
    // DeepSeek's own toggle (api-docs.deepseek.com/guides/thinking_mode): thinking is on unless it is turned off.
    thinkingOff: { thinking: { type: "disabled" } },
  },
  commandcode: {
    api: "chat",
    baseUrl: "https://api.commandcode.ai/provider/v1",
    key: "COMMANDCODE_API_KEY",
    // An open model from their catalogue, on the same deal as DeepSeek direct: fast, cheap, and multimodal.
    defaultModel: "deepseek/deepseek-v4.1-flash",
    extras: { reasoning: false, encryptedReasoning: false, promptCacheKey: false, verbosity: false, jsonSchema: false },
    // Command Code requires one per conversation and rejects requests without it (400 session_id_required).
    sessionHeader: "CommandCode-Session-Id",
    // Command Code's own off value. It ignores thinking.type (the model keeps reasoning) and rejects "none" with a
    // 400 that lists its effort values: off | low | medium | high | xhigh | max.
    thinkingOff: { reasoning_effort: "off" },
  },
};

const provider = Provider.parse(process.env.INKLING_AI_PROVIDER ?? "openai");
export const providerInfo = Providers[provider];

/**
 * Voice notes and spoken reminders use OpenAI's audio models. With a chat provider that has no audio API, this says
 * which account they go to instead: "openai" (its own key), "compatible" (a gateway that serves the audio models),
 * or "none" (voice off). Defaults to the chat provider's own account where that works.
 */
const Audio = z.enum(["openai", "compatible", "none"]);
const audioProvider = Audio.parse(process.env.INKLING_AUDIO_PROVIDER ?? (provider === "compatible" ? "compatible" : "openai"));

/**
 * Where voice notes are transcribed. "openrouter" sends them to OpenRouter's speech-to-text API, the default and the
 * only route to Qwen3 ASR. "audio" is the OpenAI-style audio path above (gpt-4o-transcribe by default), kept for
 * anyone who would rather use that account; spoken replies always go to the audio path, since OpenRouter is used
 * here for transcription only.
 */
const Transcribe = z.enum(["audio", "openrouter"]);
const transcribeProvider = Transcribe.parse(process.env.INKLING_TRANSCRIBE_PROVIDER ?? "openrouter");

const dataDir = path.resolve(process.env.INKLING_DATA_DIR ?? "data");

/** A yes/no setting: "1", "true", "yes" or "on". Anything else is off. */
const flag = (name: string): boolean => /^(1|true|yes|on)$/i.test(process.env[name] ?? "");
/** A whole number of at least `least`, or the fallback when the setting is missing or nonsense. */
const count = (name: string, fallback: number, least = 1): number => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= least ? Math.floor(value) : fallback;
};
/** A comma-separated list, trimmed, without the empties. */
const list = (name: string): string[] => (process.env[name] ?? "").split(",").map((v) => v.trim()).filter(Boolean);

export const config = {
  /** What the assistant is called. */
  name: process.env.INKLING_NAME ?? "inkling",
  dataDir,
  provider,
  providerInfo,
  /** Where voice notes go (see Audio above). */
  audioProvider,
  /** Where voice notes are transcribed (see Transcribe above), and the OpenRouter account when that's OpenRouter. */
  transcribeProvider,
  openRouterKey: process.env.OPENROUTER_API_KEY || undefined,
  openRouterBaseUrl: process.env.INKLING_OPENROUTER_BASE_URL || "https://openrouter.ai/api/v1",
  audioBaseUrl: process.env.INKLING_AUDIO_BASE_URL || (audioProvider === "compatible" ? process.env.INKLING_AI_BASE_URL : undefined),
  audioKey: process.env.INKLING_AUDIO_API_KEY || (audioProvider === "compatible" ? process.env.INKLING_AI_API_KEY : undefined),
  /** Set to override the session header a provider needs (INKLING_SESSION_HEADER). */
  sessionHeader: process.env.INKLING_SESSION_HEADER || providerInfo.sessionHeader,
  // Model names.
  model: process.env.INKLING_MODEL ?? providerInfo.defaultModel,
  transcribeModel: process.env.INKLING_TRANSCRIBE_MODEL ?? (transcribeProvider === "openrouter" ? "qwen/qwen3-asr-1.7b" : "gpt-4o-transcribe"),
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
  // Brave Search, for the brave-search skill: bx runs inside the sandbox, so the key goes to the sandbox as
  // BRAVE_SEARCH_API_KEY (sandbox.ts). Search also needs INKLING_SANDBOX_NETWORK=1 to reach the API.
  braveSearchKey: process.env.INKLING_BRAVE_SEARCH_KEY || undefined,
  // The bash tool's sandbox: landrun (Landlock) as a unix user of its own, one scratch directory per chat.
  // Off unless INKLING_SANDBOX is set, and only the owner can use it.
  sandbox: {
    enabled: flag("INKLING_SANDBOX"),
    /** The landrun binary, and the unix user (or its numbers) that commands run as. */
    landrun: process.env.INKLING_SANDBOX_LANDRUN || "landrun",
    user: process.env.INKLING_SANDBOX_USER || "inkling-sandbox",
    uid: process.env.INKLING_SANDBOX_UID ? Number(process.env.INKLING_SANDBOX_UID) : undefined,
    gid: process.env.INKLING_SANDBOX_GID ? Number(process.env.INKLING_SANDBOX_GID) : undefined,
    shell: process.env.INKLING_SANDBOX_SHELL || "/bin/bash",
    /** The bun the bun tool runs scripts with: a name on the sandbox's PATH, or a path the sandbox may execute. */
    bun: process.env.INKLING_SANDBOX_BUN || "bun",
    /** Where each chat's scratch directory lives. In data/ by default, so it survives a restart. */
    dir: path.resolve(process.env.INKLING_SANDBOX_DIR || path.join(dataDir, "sandbox")),
    /** No network unless this is set. With it, a command can reach out (and DNS needs it). */
    network: flag("INKLING_SANDBOX_NETWORK"),
    /** How long a command gets before it's killed, and the most it can ask for. */
    timeoutMs: count("INKLING_SANDBOX_TIMEOUT_MS", 60_000, 1_000),
    maxTimeoutMs: count("INKLING_SANDBOX_MAX_TIMEOUT_MS", 300_000, 1_000),
    /** Output stops being captured, and the command stops, at this many bytes: a runaway can't fill the disk. */
    outputBytes: count("INKLING_SANDBOX_OUTPUT_BYTES", 1024 * 1024, 1024),
    /** Total size of one chat's saved results; the oldest go first. */
    scratchBytes: count("INKLING_SANDBOX_SCRATCH_BYTES", 64 * 1024 * 1024, 1024),
    /** A chat's scratch directory is forgotten after this many days unused. 0 keeps them forever. */
    idleDays: count("INKLING_SANDBOX_IDLE_DAYS", 30, 0),
    /** Extra read-only and read-only-executable paths, and extra environment variables (KEY=VALUE or KEY). */
    ro: list("INKLING_SANDBOX_RO"),
    rox: list("INKLING_SANDBOX_ROX"),
    env: list("INKLING_SANDBOX_ENV"),
  },
  /**
   * Where skills live: one directory per skill, each with a SKILL.md in it (see src/skills.ts). Defaults to `skills/`
   * next to the code, which is where a deploy puts them; point it elsewhere to edit them without rebuilding.
   */
  skillsDir: path.resolve(process.env.INKLING_SKILLS_DIR ?? fileURLToPath(new URL("../skills", import.meta.url))),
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
  /** Where they're based, e.g. "12 KG 7 Ave", "Kigali". Used for anything local ("near me"). */
  address: z.string().optional(),
  city: z.string().optional(),
  postcode: z.string().optional(),
  /** ISO-3166 alpha-2, e.g. "RW", when it's known. */
  country: z.string().regex(/^[A-Z]{2}$/).optional(),
  /** When the location was last saved (ISO 8601). */
  locationAt: z.string().optional(),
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

type Place = { address?: string; city?: string; postcode?: string; country?: string };

/** Intl's own region list, as codes and as lowercase names, made once on first use. No country table to keep. */
let regions: { codes: Set<string>; byName: Map<string, string> } | undefined;
function regionData(): { codes: Set<string>; byName: Map<string, string> } {
  if (regions) return regions;
  const names = new Intl.DisplayNames(["en"], { type: "region" });
  const codes = new Set<string>();
  const byName = new Map<string, string>();
  for (const a of "ABCDEFGHIJKLMNOPQRSTUVWXYZ") {
    for (const b of "ABCDEFGHIJKLMNOPQRSTUVWXYZ") {
      const code = a + b;
      let name: string | undefined;
      try {
        name = names.of(code);
      } catch {
        continue;
      }
      if (!name || name === code || name === "Unknown Region") continue;
      codes.add(code);
      byName.set(name.toLowerCase(), code);
    }
  }
  // Everyday names Intl doesn't use.
  for (const [alias, code] of Object.entries({ uk: "GB", britain: "GB", "great britain": "GB", usa: "US", america: "US", uae: "AE", holland: "NL", "czech republic": "CZ", "ivory coast": "CI", russia: "RU", vietnam: "VN" })) byName.set(alias, code);
  regions = { codes, byName };
  return regions;
}

/** A postcode as people write them: all digits ("560087"), or letters and digits ("M20 2AB", "K1A 0B1"). */
const looksLikePostcode = (word: string) => /^\d{3,10}$/.test(word) || /^[A-Za-z]{1,2}\d[\dA-Za-z]?\s?\d[A-Za-z]{2}$/.test(word);

/** The country a word names or abbreviates, if it names one. Never inferred from a postcode. */
function countryCode(word: string): string | undefined {
  const { codes, byName } = regionData();
  const upper = word.toUpperCase();
  if (/^[A-Z]{2}$/.test(upper) && codes.has(upper)) return upper;
  return byName.get(word.trim().toLowerCase());
}

/**
 * What a bit of free text says about where someone is: "Kigali", "Rwanda" or "RW", "560087 Bengaluru",
 * "M20 2AB", "Kigali, Rwanda". No lookup service: it only reads what was written.
 */
function readPlace(text: string): Place {
  const place: Place = {};
  for (const raw of text.split(/[,\n]+/)) {
    const part = raw.trim().replace(/[.;]+$/, "");
    if (!part) continue;
    // "560087 Bengaluru" and "Bengaluru 560087": a postcode next to the city it belongs to.
    const leading = /^(\d{3,10})\s+(.+)$/.exec(part);
    if (leading) {
      place.postcode = leading[1];
      place.city = leading[2].trim();
      continue;
    }
    const trailing = /^(.+?)\s+(\d{3,10})$/.exec(part);
    if (trailing) {
      place.city = trailing[1].trim();
      place.postcode = trailing[2];
      continue;
    }
    if (looksLikePostcode(part)) {
      place.postcode = part.toUpperCase();
      continue;
    }
    const country = countryCode(part);
    if (country) {
      place.country = country;
      continue;
    }
    place.city = part;
  }
  return place;
}

/** Where someone is, in a few words: the address, city, postcode and country. */
export function describePlace(place: Place & { country?: string }): string {
  const country = place.country ? regionName(place.country) : undefined;
  const parts = [place.address, place.city, place.postcode, country].filter(Boolean);
  return parts.length ? parts.join(", ") : "nowhere yet";
}

/** "RW" as "Rwanda", for saying back what was saved. */
function regionName(code: string): string {
  try {
    return new Intl.DisplayNames(["en"], { type: "region" }).of(code) ?? code;
  } catch {
    return code;
  }
}

/**
 * Saves where someone is based, from what they said: a city, a postcode, a country, or several. A city or postcode
 * is a new place, so it replaces the old one and its coordinates; a country on its own replaces the country, and
 * takes the city with it when it's a different one from before.
 */
export function setUserLocation(userId: string, place: string): string {
  const users = getUsers();
  const user = users.find((u) => u.id === userId);
  if (!user) return "I can only save that for people on the list.";
  const found = readPlace(place);
  const moved = Boolean(found.city || found.postcode);
  if (!moved && !found.country) return `Couldn't make a place out of "${place.trim()}". Ask them for a city, a postcode or a country.`;
  const elsewhere = Boolean(found.country && user.country && found.country !== user.country);
  const next: User = moved || elsewhere
    ? { ...user, address: undefined, city: found.city, postcode: found.postcode, country: found.country, locationAt: new Date().toISOString() }
    : { ...user, country: found.country, locationAt: new Date().toISOString() };
  saveUsers(users.map((u) => (u.id === userId ? next : u)));
  return `Saved: ${describePlace(next)}.`;
}

/** Saves a shared location pin as where they are, from what the pin was looked up as. */
export function setUserLocationFromPin(userId: string, place: Omit<Place, "label">): string {
  const users = getUsers();
  const user = users.find((u) => u.id === userId);
  if (!user) return "not saved (they're not on the list)";
  const { address, city, postcode, country } = place;
  const next: User = { ...user, address, city, postcode, country, locationAt: new Date().toISOString() };
  saveUsers(users.map((u) => (u.id === userId ? next : u)));
  return `saved as their base: ${describePlace(next)}`;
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
