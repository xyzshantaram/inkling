import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  isLidUser,
  isPnUser,
  jidDecode,
  jidNormalizedUser,
  makeWASocket,
  normalizeMessageContent,
  useMultiFileAuthState,
  type proto,
  type WAMessage,
  type WAMessageKey,
  type WASocket,
} from "baileys";
import qrcode from "qrcode-terminal";
import { config, setUserLocationFromPin, type User } from "./config.js";
import type { Incoming } from "./agent.js";
import { baileysLog, log } from "./log.js";
import { locate } from "./location.js";
import { transcribe, transcriptionProblem } from "./voice.js";

// inkling links to WhatsApp as a "linked device", the same way WhatsApp Web does.

export type InboundMessage = Incoming & {
  chatJid: string;
  /** The sender's number, if WhatsApp tells us. Unknown senders are ignored. */
  phone: string | undefined;
  senderName: string;
  key: WAMessageKey;
};
export type OnMessage = (msg: InboundMessage) => void;
export type OnConnected = () => void;

const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);

/** A message that makes a pin where they are, rather than just a place they're sharing. Most don't. */
const ASKS_TO_UPDATE_LOCATION = /\b(update|set|save|change|make)\b[^.!?\n]{0,30}\b(my\s+)?(location|home|base|city)\b|\b(my\s+)?(location|home|base)\b[^.!?\n]{0,25}\b(here|this)\b|\b(i'?m here now|i am here now|this is where i (am|live|stay)|i (live|am based|stay) here|here'?s where i (am|live|stay))\b/i;
/** Messages older than this aren't answered after a restart: a reply that late would be odd. */
const REPLAY_WITHIN_MS = 30 * 60_000;

let sock: WASocket | undefined;
/** The current linking QR code (while not linked), shown on inkling's local-only /whatsapp page. */
export const link: { qr?: string; connected: boolean } = { connected: false };
// WhatsApp asks for recently sent messages again when a recipient's device fails to decrypt one.
const sent = new Map<string, proto.IMessage>();

export async function startWhatsApp(onMessage: OnMessage, onConnected?: OnConnected): Promise<void> {
  const { state, saveCreds } = await useMultiFileAuthState(path.join(config.dataDir, "auth"));
  const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }));

  const socket = makeWASocket({
    auth: state,
    version,
    logger: baileysLog,
    browser: Browsers.macOS("inkling"),
    markOnlineOnConnect: false,
    generateHighQualityLinkPreview: true, // links show a big preview card
    syncFullHistory: false,
    getMessage: async (key) => (key.id ? sent.get(key.id) : undefined),
  });
  sock = socket;

  socket.ev.on("creds.update", saveCreds);

  socket.ev.on("connection.update", ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      link.qr = qr;
      log.info(`Link WhatsApp: open http://localhost:${config.port}/whatsapp on this computer, or scan this`);
      qrcode.generate(qr, { small: true });
    }
    if (connection === "open") {
      Object.assign(link, { qr: undefined, connected: true });
      log.info({ as: socket.user?.id }, "WhatsApp connected");
      if (socket.user?.name !== config.name) {
        socket.updateProfileName(config.name).catch((err) => log.warn({ err }, "couldn't set the WhatsApp profile name"));
      }
      void setProfilePhoto(socket);
      onConnected?.();
    }
    if (connection === "close") {
      link.connected = false;
      const code = (lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        log.error(`WhatsApp logged this device out. Delete ${path.join(config.dataDir, "auth")} and restart to link again.`);
        process.exit(1);
      }
      // Another copy of inkling connected with the same session (e.g. the new container during a deploy).
      // The newest connection wins; this one stands down instead of fighting it, which WhatsApp dislikes.
      if (code === DisconnectReason.connectionReplaced) {
        log.warn("Another copy of inkling took over this WhatsApp session. This copy is standing down.");
        return;
      }
      log.warn({ code }, "WhatsApp connection closed, reconnecting");
      setTimeout(() => startWhatsApp(onMessage, onConnected).catch((err) => log.error({ err }, "reconnect failed")), 3000);
    }
  });

  socket.ev.on("messages.upsert", ({ messages, type }) => {
    // "notify" is a message arriving now. "append" is mostly history, but a recent one is a message that came while
    // no copy was connected (a restart), delivered on reconnect: answer those too.
    const recent = (m: WAMessage) => Number(m.messageTimestamp) * 1000 > Date.now() - REPLAY_WITHIN_MS;
    if (type !== "notify" && type !== "append") return;
    for (const m of messages) {
      if (type === "append" && !recent(m)) continue;
      parse(socket, m)
        .then((msg) => msg && onMessage(msg))
        .catch((err) => log.error({ err }, "failed to read incoming message"));
    }
  });
}

async function parse(socket: WASocket, m: WAMessage): Promise<InboundMessage | undefined> {
  const chatJid = m.key.remoteJid;
  if (!m.message || m.key.fromMe || !chatJid) return;
  if (!isPnUser(chatJid) && !isLidUser(chatJid)) return; // broadcasts, channels, status updates

  const content = normalizeMessageContent(m.message);
  // Several photos at once come with an empty "album" message; the photos themselves arrive separately.
  if (content?.albumMessage) return;
  rememberMedia(chatJid, m, content);
  // Reactions, edits and deletions aren't messages to answer.
  if (content?.reactionMessage || content?.protocolMessage) return;
  const text = content?.conversation ?? content?.extendedTextMessage?.text ?? content?.imageMessage?.caption ?? "";
  const phone = await phoneFor(socket, m.key);
  const senderName = m.pushName ?? "someone";

  const ctx = content?.extendedTextMessage?.contextInfo ?? content?.imageMessage?.contextInfo ?? content?.audioMessage?.contextInfo;
  const spoken = content?.audioMessage ? await hear(socket, m, content.audioMessage.mimetype, phone, chatJid) : "";
  if (!phone) {
    log.warn({ chatJid }, "couldn't work out the sender's phone number");
    return;
  }

  const images: Incoming["images"] = [];
  // Photos, and photos sent "as a document", are seen; other media are described.
  const mime = (content?.imageMessage?.mimetype ?? content?.documentMessage?.mimetype)?.split(";")[0];
  if (mime && IMAGE_TYPES.has(mime)) {
    const buffer = await downloadMediaMessage(m, "buffer", {}, { logger: baileysLog, reuploadRequest: socket.updateMediaMessage });
    images.push({ mediaType: mime as Incoming["images"][number]["mediaType"], data: buffer.toString("base64") });
  }
  // Replying to media with a message for the assistant: remember exactly which one, for "resend this".
  const quotedKind = ctx?.quotedMessage ? mediaKind(normalizeMessageContent(ctx.quotedMessage)) : undefined;
  if (quotedKind && ctx?.stanzaId && ctx.quotedMessage) {
    repliedTo.set(chatJid, { key: { remoteJid: chatJid, id: ctx.stanzaId, participant: ctx.participant ?? undefined, fromMe: false }, message: ctx.quotedMessage } as WAMessage);
  }

  // Replying to a photo with a message for the assistant ("send this whenever…") brings that photo along.
  let quotedNote = "";
  const quoted = ctx?.quotedMessage?.imageMessage;
  const quotedType = quoted?.mimetype?.split(";")[0];
  if (!images.length && quoted && quotedType && IMAGE_TYPES.has(quotedType) && ctx?.stanzaId) {
    try {
      const original = { key: { remoteJid: chatJid, id: ctx.stanzaId, participant: ctx.participant ?? undefined, fromMe: false }, message: { imageMessage: quoted } };
      const buffer = await downloadMediaMessage(original as WAMessage, "buffer", {}, { logger: baileysLog, reuploadRequest: socket.updateMediaMessage });
      images.push({ mediaType: quotedType as Incoming["images"][number]["mediaType"], data: buffer.toString("base64") });
      quotedNote = "(replying to a photo, which is attached)";
    } catch (err) {
      log.warn({ err }, "couldn't download the photo they replied to");
    }
  }

  const media = images.length
    ? ""
    : content?.stickerMessage
      ? "(sent a sticker)"
      : content?.documentMessage
        ? `(sent a file: ${content.documentMessage.fileName ?? "untitled"}; you can't open files yet)`
        : content?.videoMessage
          ? "(sent a video; you can't watch videos yet)"
          : content?.contactMessage || content?.contactsArrayMessage
            ? "(shared a contact card)"
            : "";

  let place = "";
  const pin = content?.locationMessage ?? content?.liveLocationMessage;
  if (pin?.degreesLatitude != null && pin.degreesLongitude != null) {
    const lat = pin.degreesLatitude;
    const lon = pin.degreesLongitude;
    const named = "name" in pin && pin.name ? `${pin.name}${"address" in pin && pin.address ? `, ${pin.address}` : ""}` : "";
    const found = await locate(lat, lon);
    const who = person(phone);
    // A pin is usually just a place they're sharing. It's only where they are if they say so in the message.
    const here = who && ASKS_TO_UPDATE_LOCATION.test(text) ? (found ? `; ${setUserLocationFromPin(who.id, found)}` : "; couldn't look that place up, so ask them which city it is") : "";
    place = `(shared a location pin: ${[named, found?.label].filter(Boolean).join(", ")} [${lat.toFixed(5)}, ${lon.toFixed(5)}]${here})`;
  }

  const replyNote = quotedKind && !quotedNote ? `(replying to a ${quotedKind})` : "";
  const body = [spoken, place, media, quotedNote, replyNote, text].filter(Boolean).join("\n");
  return {
    chatJid,
    phone,
    senderName,
    key: m.key,
    at: new Date(Number(m.messageTimestamp ?? Date.now() / 1000) * 1000),
    text: body || (images.length ? "" : "(sent something I can't open yet, like a sticker or file)"),
    images,
  };
}

/** WhatsApp increasingly addresses people by a private "LID" instead of their number; map back to the number. */
async function phoneFor(socket: WASocket, key: WAMessageKey): Promise<string | undefined> {
  const candidates = [key.remoteJid, key.remoteJidAlt];
  for (const jid of candidates) {
    if (jid && isPnUser(jid)) return jidDecode(jid)?.user;
  }
  const lid = candidates.find((j) => j && isLidUser(j));
  if (lid) {
    const pn = await socket.signalRepository.lidMapping.getPNForLID(lid);
    if (pn) return jidDecode(pn)?.user;
  }
}

/** Voice notes already warned about (by message id), so a replayed message warns once, not once per delivery. */
const voiceWarnings = new Set<string>();

/** A voice note as text for the assistant: "(voice note) what they said". */
async function hear(socket: WASocket, m: WAMessage, mimetype: string | null | undefined, phone: string | undefined, chatJid: string): Promise<string> {
  // Without a key there is nothing to send the audio to: say what to set, in the chat, instead of only in the log.
  const problem = transcriptionProblem();
  if (problem) {
    log.warn({ chatJid }, "voice notes can't be transcribed: no key for the transcription provider");
    const id = m.key.id;
    if (!id || !voiceWarnings.has(id)) {
      if (id) {
        voiceWarnings.add(id);
        if (voiceWarnings.size > 500) voiceWarnings.delete(voiceWarnings.values().next().value!);
      }
      await sendText(chatJid, problem).catch((err) => log.warn({ err }, "couldn't send the voice note warning"));
    }
    return "(sent a voice note that couldn't be transcribed)";
  }
  try {
    const audio = await downloadMediaMessage(m, "buffer", {}, { logger: baileysLog, reuploadRequest: socket.updateMediaMessage });
    return `(voice note) ${await transcribe(audio, mimetype ?? "audio/ogg", person(phone)?.language)}`;
  } catch (err) {
    log.error({ err }, "couldn't transcribe voice note");
    return "(sent a voice note that couldn't be transcribed)";
  }
}

export async function react(chatJid: string, key: WAMessageKey, emoji: string): Promise<void> {
  await current().sendMessage(chatJid, { react: { text: emoji, key } });
}

export async function sendPoll(chatJid: string, question: string, options: string[], multiple: boolean): Promise<void> {
  const socket = current();
  const msg = await socket.sendMessage(chatJid, { poll: { name: question, values: options, selectableCount: multiple ? options.length : 1 } });
  if (msg?.key.id && msg.message) sent.set(msg.key.id, msg.message);
}

let person: (phone: string | undefined) => User | undefined = () => undefined;
/** Lets the WhatsApp layer know people (from users.json): languages for voice notes. */
export function setPersonLookup(lookup: typeof person): void {
  person = lookup;
}
/** The assistant's own number (digits), once connected. */
export const botPhone = () => (sock?.user?.id ? jidDecode(sock.user.id)?.user : undefined);

function current(): WASocket {
  if (!sock) throw new Error("WhatsApp isn't connected yet");
  return sock;
}

export async function sendText(chatJid: string, text: string): Promise<void> {
  const msg = await current().sendMessage(chatJid, { text });
  if (msg?.key.id && msg.message) {
    sent.set(msg.key.id, msg.message);
    if (sent.size > 500) sent.delete(sent.keys().next().value!);
  }
}

// The last few photos, GIFs, videos and stickers in each chat (in memory only), so they can be sent again.
type Kind = "photo" | "GIF" | "video" | "sticker";
const recentMedia = new Map<string, { m: WAMessage; kind: Kind; from: string; at: number }[]>();
/** The media a message for the assistant was replying to, per chat. */
const repliedTo = new Map<string, WAMessage>();

function mediaKind(c: proto.IMessage | undefined): Kind | undefined {
  if (c?.videoMessage) return c.videoMessage.gifPlayback ? "GIF" : "video";
  if (c?.imageMessage) return "photo";
  if (c?.stickerMessage) return "sticker";
}

function rememberMedia(chatJid: string, m: WAMessage, content: proto.IMessage | undefined): void {
  const kind = mediaKind(content);
  if (!kind) return;
  const list = [...(recentMedia.get(chatJid) ?? []), { m, kind, from: m.pushName ?? "someone", at: Date.now() }].slice(-15);
  recentMedia.set(chatJid, list);
}

/**
 * Sends a photo, GIF, video or sticker from this chat again, as a fresh message: the one they replied to, or the
 * latest one (of a kind, or from someone).
 */
export async function resendMedia(chatJid: string, which: { replied: boolean; kind?: string; from?: string }): Promise<string> {
  let target = which.replied ? repliedTo.get(chatJid) : undefined;
  let label = "the one they replied to";
  if (!target) {
    const kind = which.kind?.toLowerCase();
    const from = which.from?.toLowerCase();
    const found = (recentMedia.get(chatJid) ?? [])
      .filter((x) => (!kind || kind === "any" || x.kind.toLowerCase() === kind) && (!from || x.from.toLowerCase().includes(from)))
      .at(-1);
    if (!found) return "I don't have that one: I only keep the last few photos, GIFs, videos and stickers since I last restarted. Ask them to reply to it with the request.";
    target = found.m;
    label = `the latest ${found.kind} (from ${found.from})`;
  }
  // Downloaded and sent as a new message, so it doesn't show as "Forwarded".
  const socket = current();
  const media = await downloadMediaMessage(target, "buffer", {}, { logger: baileysLog, reuploadRequest: socket.updateMediaMessage });
  const content = normalizeMessageContent(target.message);
  const kind = mediaKind(content);
  await socket.sendMessage(
    chatJid,
    kind === "GIF"
      ? { video: media, gifPlayback: true }
      : kind === "video"
        ? { video: media, mimetype: content?.videoMessage?.mimetype ?? "video/mp4" }
        : kind === "sticker"
          ? { sticker: media }
          : { image: media },
  );
  return `Sent again: ${label}.`;
}

/** Sets the profile photo to the inkling mark, once per image (remembered in data/, so restarts don't redo it). */
async function setProfilePhoto(socket: WASocket): Promise<void> {
  try {
    const image = readFileSync(new URL("../assets/inkling-avatar.jpg", import.meta.url));
    const hash = createHash("sha256").update(image).digest("hex");
    const marker = path.join(config.dataDir, "profile-photo.txt");
    if (existsSync(marker) && readFileSync(marker, "utf8") === hash) return;
    await socket.updateProfilePicture(jidNormalizedUser(socket.user!.id), image);
    writeFileSync(marker, hash);
    log.info("set the WhatsApp profile photo");
  } catch (err) {
    log.warn({ err }, "couldn't set the WhatsApp profile photo");
  }
}

/** Sends audio as a voice note (it shows and plays like one recorded on a phone). */
export async function sendVoiceNote(chatJid: string, audio: Buffer): Promise<void> {
  await current().sendMessage(chatJid, { audio, mimetype: "audio/ogg; codecs=opus", ptt: true });
}

export async function sendImage(chatJid: string, image: Buffer, caption?: string): Promise<void> {
  const msg = await current().sendMessage(chatJid, { image, ...(caption ? { caption } : {}) });
  if (msg?.key.id && msg.message) sent.set(msg.key.id, msg.message);
}

/** Sends text as a file (a transcript or write-up too long for a few messages). */
export async function sendDocument(chatJid: string, document: Buffer, fileName: string, mimetype: string, caption?: string): Promise<void> {
  await current().sendMessage(chatJid, { document, fileName, mimetype, ...(caption ? { caption } : {}) });
}

export async function markRead(key: WAMessageKey): Promise<void> {
  await current().readMessages([key]);
}

/** Shows "typing…" until the returned function is called. WhatsApp drops the indicator after ~25s, so refresh it. */
export function showTyping(chatJid: string): () => void {
  const ping = () => current().sendPresenceUpdate("composing", chatJid).catch(() => {});
  void ping();
  const timer = setInterval(ping, 10_000);
  return () => {
    clearInterval(timer);
    current().sendPresenceUpdate("paused", chatJid).catch(() => {});
  };
}
