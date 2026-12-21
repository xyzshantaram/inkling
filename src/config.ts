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
  /** Where they're based, e.g. "Didsbury, Manchester". Used for anything local ("near me"). */
  city: z.string().optional(),
  postcode: z.string().optional(),
  /** ISO-3166 alpha-2, e.g. "RW", when it's known. */
  country: z.string().regex(/^[A-Z]{2}$/).optional(),
  /** From a shared location pin. */
  lat: z.number().optional(),
  lon: z.number().optional(),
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

type Place = { city?: string; postcode?: string; country?: string };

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

/** Where someone is, in a few words: the city, postcode and country, or just the pin. */
export function describePlace(user: User): string {
  const country = user.country ? regionName(user.country) : undefined;
  const parts = [user.city, user.postcode, country].filter(Boolean);
  if (parts.length) return parts.join(", ");
  if (user.lat != null && user.lon != null) return `${user.lat.toFixed(4)}, ${user.lon.toFixed(4)}`;
  return "nowhere yet";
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
    ? { ...user, city: found.city, postcode: found.postcode, country: found.country, lat: undefined, lon: undefined, locationAt: new Date().toISOString() }
    : { ...user, country: found.country, locationAt: new Date().toISOString() };
  saveUsers(users.map((u) => (u.id === userId ? next : u)));
  return `Saved: ${describePlace(next)}.`;
}

/** Saves a shared location pin: the coordinates, plus whatever the pin's own name or address says about the place. */
export function setUserPin(userId: string, pin: { lat: number; lon: number; label?: string }): string {
  const users = getUsers();
  const user = users.find((u) => u.id === userId);
  if (!user) return "not saved (they're not on the list)";
  const named = pin.label ? readPlace(pin.label) : {};
  const next: User = {
    ...user,
    lat: pin.lat,
    lon: pin.lon,
    // A pin is a new place: its coordinates, and the place its own name or address names, if it has one.
    city: named.city,
    postcode: named.postcode,
    country: named.country,
    locationAt: new Date().toISOString(),
  };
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
