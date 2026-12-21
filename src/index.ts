import { config, findUserByPhone, getUsers, setUserLocation, type User } from "./config.js";
import { respond, type Chat, type ChatActions, type Incoming } from "./agent.js";
import { disconnectGoogle, googleAccounts, googleConfigured, googleConnectLink, serviceNames } from "./google.js";
import { log } from "./log.js";
import { addReminder, cancelReminder, listReminders, startReminders } from "./reminders.js";
import { clearHistory, encryptStoredChats, loadMemory } from "./store.js";
import { bubbles } from "./text.js";
import { startWeb } from "./web.js";
import { link, markRead, react, resendMedia, sendDocument, sendImage, sendPoll, sendText, sendVoiceNote, setPersonLookup, showTyping, startWhatsApp, type InboundMessage } from "./whatsapp.js";
import { speak } from "./voice.js";
import { startScheduler, type RunJob } from "./schedule.js";
import { startChanges } from "./changes.js";
import { startMemoryUpkeep } from "./memory.js";
import type { WAMessageKey } from "baileys";

type Queued = { msg: InboundMessage; user: User };

// Messages that arrive while the assistant is still working on a chat's last one get answered together.
const queues = new Map<string, { busy: boolean; pending: Queued[] }>();

/** Message ids already handled, since one can come twice around a restart (kept for later, and redelivered). */
const seenIds = new Set<string>();

function onMessage(msg: InboundMessage): void {
  if (msg.key.id) {
    if (seenIds.has(msg.key.id)) return;
    seenIds.add(msg.key.id);
    if (seenIds.size > 5000) seenIds.delete(seenIds.values().next().value!);
  }
  const user = msg.phone ? findUserByPhone(msg.phone) : undefined;
  if (!user) {
    log.info({ phone: msg.phone, name: msg.senderName }, "ignoring a message from a number not in users.json");
    return;
  }
  enqueue(msg, user);
}

/** Short, single-part, no links or code: fine to say out loud instead of typing. */
const speakable = (reply: string) => !!reply && reply.length <= 400 && bubbles(reply).length === 1 && !/https?:\/\/|`/.test(reply);

function enqueue(msg: InboundMessage, user: User): void {
  const key = user.id;
  const queue = queues.get(key) ?? { busy: false, pending: [] };
  queues.set(key, queue);
  queue.pending.push({ msg, user });
  if (!queue.busy) void drain(key, queue);
}

async function drain(key: string, queue: { busy: boolean; pending: Queued[] }): Promise<void> {
  queue.busy = true;
  while (queue.pending.length) {
    const batch = queue.pending.splice(0);
    const { msg: last, user } = batch.at(-1)!;
    const { chatJid } = last;
    await markRead(last.key).catch(() => {});

    const chat: Chat = { id: key, user };

    const command = batch.length === 1 ? last.text.trim().toLowerCase().replace(/\s+/g, " ") : "";
    const answer = await runCommand(chat, chatJid, command);
    if (answer !== undefined) {
      if (answer) await sendText(chatJid, answer);
      continue;
    }

    const stopTyping = showTyping(chatJid);
    try {
      const incoming: Incoming[] = batch.map(({ msg }) => msg);
      const reply = await respond(chat, incoming, chatActions(chat, chatJid, last.key));
      stopTyping();
      // Spoken to, it speaks back: with ElevenLabs set up, a short reply to a voice note comes as a voice note. Replies
      // with links or several parts stay as text, since those don't work out loud.
      let spoken = false;
      if (config.elevenLabsKey && last.text.startsWith("(voice note)") && speakable(reply)) {
        const sound = await speak(reply).catch((err) => log.warn({ err }, "couldn't speak the reply"));
        if (sound) {
          await sendVoiceNote(chatJid, sound);
          spoken = true;
        }
      }
      if (!spoken) await sendReply(chatJid, reply);
    } catch (err) {
      stopTyping();
      log.error({ chat: chat.id, err }, "failed to respond");
      await sendText(chatJid, "Something went wrong on my end. Try again in a minute?").catch(() => {});
    }
  }
  queue.busy = false;
}

async function sendReply(chatJid: string, reply: string): Promise<void> {
  for (const [i, part] of bubbles(reply).entries()) {
    if (i) await new Promise((r) => setTimeout(r, 800));
    await sendText(chatJid, part);
  }
}

/** What the assistant can do in a chat. `key` is the message to react to; scheduled jobs have none. */
function chatActions(chat: Chat, chatJid: string, key?: WAMessageKey): ChatActions {
  const { user } = chat;
  return {
    react: async (emoji) => {
      if (key?.id) await react(chatJid, key, emoji);
    },
    poll: (question, options, multiple) => sendPoll(chatJid, question, options, multiple),
    sendGoogleLink: async () => {
      await sendGoogleLink(user, chatJid);
    },
    setLocation: async (place) => setUserLocation(user.id, place),
    send: (text) => sendText(chatJid, text),
    sendImage: (image, caption) => sendImage(chatJid, image, caption),
    sendFile: (data, fileName, caption) => sendDocument(chatJid, data, fileName, "text/plain", caption),
    resendMedia: (which) => resendMedia(chatJid, which),
    reminders: {
      add: (text, when, repeat, urgent) => addReminder(chatJid, user.name, text, when, repeat, user.timezone, urgent),
      list: () => listReminders(chatJid),
      cancel: (id) => cancelReminder(chatJid, id),
    },
  };
}

/** Messages about their linked WhatsApp go to their private chat with the assistant. */
const notifyPerson = (user: User) => (text: string) => sendText(`${user.phone}@s.whatsapp.net`, text);

/** Runs a scheduled job (morning brief, dates, watches) in a person's private chat. */
const runJob: RunJob = async (target, prompt) => {
  if (!link.connected) return;
  const chatJid = `${target.user.phone}@s.whatsapp.net`;
  const key = target.user.id;
  // Don't talk over a conversation that's in progress; the job runs again next time.
  if (queues.get(key)?.busy) return;
  const queue = queues.get(key) ?? { busy: false, pending: [] };
  queues.set(key, queue);
  queue.busy = true;
  try {
    const chat: Chat = { id: key, user: target.user };
    log.info({ chat: key, job: prompt.slice(0, 40) }, "scheduled job");
    const reply = await respond(chat, [{ text: prompt, images: [], at: new Date() }], chatActions(chat, chatJid));
    if (reply) await sendReply(chatJid, reply);
  } catch (err) {
    log.error({ chat: key, err }, "scheduled job failed");
  } finally {
    queue.busy = false;
    if (queue.pending.length) void drain(key, queue);
  }
};

/** Commands are handled here, never by the model, so sign-in links and account changes don't go through the model. */
async function runCommand(chat: Chat, chatJid: string, command: string): Promise<string | undefined> {
  const { user } = chat;
  switch (command) {
    case "/help":
      return [
        "Just text me like you'd text a friend. A few commands:",
        "/connect google: link Gmail, Calendar, Drive and Tasks (you can add several accounts)",
        "/google: see which accounts are connected",
        "/disconnect google: remove my access (add an email to remove just one)",
        "/memory: see what I remember about you",
        "/reset: start a fresh conversation",
      ].join("\n");
    case "/reset":
      clearHistory(chat.id);
      return "Fresh start. I still remember the saved notes (/memory shows them).";
    case "/memory": {
      const notes = loadMemory(chat.id);
      return notes.length ? `What I remember:\n${notes.map((n) => `- ${n}`).join("\n")}` : "Nothing saved yet.";
    }
    case "/connect google":
    case "/connect gmail":
    case "/connect calendar":
      if (!googleConfigured()) return "Google isn't set up yet.";
      await sendGoogleLink(user, chatJid);
      return "";
    case "/disconnect google":
    case "/disconnect gmail":
    case "/disconnect calendar":
      return disconnectMessage(await disconnectGoogle(user.id), user);
    case "/google": {
      const list = googleAccounts(user.id);
      return list.length
        ? `Connected:\n${list.map((a) => `- ${a.email} (${serviceNames(a)})`).join("\n")}\n\n/connect google adds another. /disconnect google <email> removes one.`
        : "No Google accounts connected. Send /connect google to add one.";
    }
  }
  // "/disconnect google someone@example.com" removes just that account.
  const one = /^\/disconnect (?:google|gmail|calendar)\s+(\S+@\S+)$/.exec(command);
  if (one) return disconnectMessage(await disconnectGoogle(user.id, one[1]), user);
}

function disconnectMessage(removed: string[], user: User): string {
  if (!removed.length) return "That account isn't connected. /google shows what is.";
  const left = googleAccounts(user.id).map((a) => a.email);
  return `Done, removed ${removed.join(", ")} and revoked my access.${left.length ? ` Still connected: ${left.join(", ")}.` : ""}`;
}

/** The sign-in link on its own (so WhatsApp shows it as a card), then a short note underneath. */
async function sendGoogleLink(user: User, chatJid: string): Promise<void> {
  const current = googleAccounts(user.id).map((a) => a.email);
  await sendText(chatJid, googleConnectLink(user, chatJid));
  await sendText(
    chatJid,
    [
      `Works once, for 10 minutes. It lets me read your Gmail and send email only after you say yes, see and add to your Calendar, find and read your Drive, make and add to Docs and Sheets, and manage Google Tasks. Untick anything you'd rather I didn't have.${current.length ? ` Sign in with a different account to add it alongside ${current.join(", ")}.` : ""}`,
      `If Google warns you that the app isn't verified, that's because ${config.name} hasn't been through Google's review. If you're happy to go ahead at your own risk, tap Advanced, then Go to ${config.name}.`,
    ].join("\n\n"),
  );
}

setPersonLookup((phone) => (phone ? findUserByPhone(phone) : undefined));
startScheduler(runJob);
startMemoryUpkeep();
// Self-changes report to the owner in their private chat.
const owner = getUsers().find((u) => u.owner);
if (owner) startChanges((text) => notifyPerson(owner)(text), owner.id, () => link.connected);
startReminders(async (chatJid, text, urgent) => {
  if (!link.connected) throw new Error("WhatsApp isn't connected yet");
  // Urgent ones also arrive as a voice note, which is harder to miss than a text. If speech fails, the text still goes.
  if (urgent) {
    await speak(text.replace(/^⏰\s*/, "Reminder: "))
      .then((audio) => sendVoiceNote(chatJid, audio))
      .catch((err) => log.warn({ err }, "couldn't send a voice reminder"));
  }
  await sendText(chatJid, text);
});

const encrypted = encryptStoredChats();
if (encrypted) log.info({ files: encrypted }, "encrypted stored chats");

const users = getUsers();
log.info({ users: users.map((u) => u.id), model: config.model, voice: config.transcribeModel }, "starting inkling");
startWeb();

// Text the owner once per start (not on every reconnect), so a finished deploy announces itself.
let announced = false;
await startWhatsApp(onMessage, () => {
  const owner = config.announceTo && getUsers().find((u) => u.id === config.announceTo);
  if (announced || !owner) return;
  announced = true;
  const when = new Date().toLocaleTimeString("en-GB", { timeZone: owner.timezone, timeStyle: "short" });
  sendText(`${owner.phone}@s.whatsapp.net`, `I'm back up (${when}), running ${config.model}.`).catch((err) =>
    log.warn({ err }, "couldn't send the startup message"),
  );
});
