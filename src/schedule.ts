import path from "node:path";
import { config, getUsers, type User } from "./config.js";
import { datesDueToday } from "./dates.js";
import { log } from "./log.js";
import { toWallTime } from "./time.js";
import { readSealedJson, writeSealedJson } from "./vault.js";
import { takeDueWatches, type Watch } from "./watches.js";

// Things the assistant does on its own: the morning brief, date reminders and watches. Each job is a prompt run in a
// person's private chat; the model uses its tools and replies NOTHING when there's nothing worth saying. Runs once a
// minute; state survives restarts.

export type Target = { kind: "person"; user: User };
export type RunJob = (target: Target, prompt: string) => Promise<void>;

type State = { brief: Record<string, string>; dates: Record<string, string> };

const file = () => path.join(config.dataDir, "schedule.json");

export function startScheduler(run: RunJob): void {
  let busy = false;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      await tick(run);
    } catch (err) {
      log.warn({ err }, "scheduler tick failed");
    } finally {
      busy = false;
    }
  }, 60_000);
}

async function tick(run: RunJob): Promise<void> {
  const state = readSealedJson<State>(file(), { brief: {}, dates: {} });
  const save = () => writeSealedJson(file(), state);
  const users = getUsers();

  for (const user of users) {
    const [today, hm] = toWallTime(new Date(), user.timezone).split("T");
    const person: Target = { kind: "person", user };

    if (user.briefTime && hm >= user.briefTime && hm < addHours(user.briefTime, 3) && state.brief[user.id] !== today) {
      state.brief[user.id] = today;
      save();
      await run(person, briefPrompt(user));
    }

    if (hm >= "09:00" && state.dates[user.id] !== today) {
      state.dates[user.id] = today;
      save();
      const due = datesDueToday(user.id, today);
      if (due.length) await run(person, datesPrompt(due, "them"));
    }

    for (const w of takeDueWatches(user.id)) await run(person, watchPrompt(w));
  }
}

const addHours = (hm: string, h: number) => `${String(Math.min(Number(hm.slice(0, 2)) + h, 23)).padStart(2, "0")}:${hm.slice(3)}`;

function briefPrompt(user: User): string {
  const parts = [
    "their calendar for today (calendar_upcoming, 1 day)",
    "the weather today where they're based",
    "reminders due today (list_reminders)",
    "emails from real people in the last day that look like they need a reply (skip newsletters and notifications)",
    "birthdays or dates coming up this week (date_list)",
  ];
  return `(automatic: morning brief) Write ${user.name}'s morning brief. Check with your tools: ${parts.join("; ")}. Leave out anything with nothing in it, and anything you can't check. Start with a short good-morning line. Short lines, no headings, about 12 lines at most.`;
}

function datesPrompt(due: { what: string; date: string; inDays: number }[], who: string): string {
  const list = due.map((d) => `${d.what} ${d.inDays === 0 ? "is today" : `is in ${d.inDays} days (${d.date.slice(-5)})`}`).join("; ");
  return `(automatic: dates) Coming up: ${list}. Remind ${who} warmly in a line or two each. For a birthday a few days away, suggest one thoughtful gift idea.`;
}

function watchPrompt(w: Watch): string {
  return `(automatic: watch check ${w.id}) Check: ${w.what}${w.url ? ` (${w.url})` : ""}. Last time: ${w.state ?? "not checked yet"}. Search or open the page, then call watch_update with id ${w.id} and a short factual summary of what you found. If it changed in a way they'd care about (on sale, price dropped, back in stock, date announced), tell them in one or two lines with the link. On the first check, only tell them if it has already happened; otherwise reply NOTHING.`;
}
