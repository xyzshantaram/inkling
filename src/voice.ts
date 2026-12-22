import type OpenAI from "openai";
import { toFile } from "openai";
import { media, transcription } from "./ai.js";
import { config } from "./config.js";
import { log } from "./log.js";

// Voice notes in (transcription) and out (spoken urgent reminders). Transcription goes to OpenRouter's Qwen3 ASR by
// default, or to OpenAI's audio models with INKLING_TRANSCRIBE_PROVIDER=audio; spoken replies always use the audio
// path (ai.ts media()).

function audio(): OpenAI {
  return media().client;
}

// A hint in the speaker's own language steers the transcriber. Without one, spoken Cantonese tends to
// come back as Mandarin-style text, which can change the meaning ("搵呢邊…" → "她在这边…").
const hints: Record<string, string> = {
  cantonese: "以下係廣東話錄音，請用廣東話字寫出嚟，例如：搵、嘅、呢度、唔該、係咪、邊度。",
  mandarin: "以下是普通话录音。",
};

/**
 * Says the text out loud as Ogg/Opus (what WhatsApp voice notes use): with ElevenLabs when INKLING_ELEVENLABS_API_KEY
 * is set, otherwise (or if ElevenLabs fails) with the provider's speech model (gpt-4o-mini-tts by default).
 */
export async function speak(text: string): Promise<Buffer> {
  if (config.elevenLabsKey) {
    try {
      return await speakElevenLabs(text);
    } catch (err) {
      log.warn({ err }, "ElevenLabs couldn't speak; using the provider's voice");
    }
  }
  return speakModel(text);
}

async function speakElevenLabs(text: string): Promise<Buffer> {
  const res = await fetch(
    `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(config.elevenLabsVoice)}?output_format=opus_48000_64`,
    {
      method: "POST",
      headers: { "xi-api-key": config.elevenLabsKey!, "content-type": "application/json" },
      body: JSON.stringify({ text: text.slice(0, 1000), model_id: config.elevenLabsModel }),
      signal: AbortSignal.timeout(30_000),
    },
  );
  if (!res.ok) throw new Error(`ElevenLabs ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const sound = Buffer.from(await res.arrayBuffer());
  // WhatsApp only plays Opus inside an Ogg file; anything else would arrive as a broken voice note.
  if (sound.subarray(0, 4).toString("latin1") !== "OggS") throw new Error("ElevenLabs didn't return Ogg/Opus");
  return sound;
}

async function speakModel(text: string): Promise<Buffer> {
  const res = await audio().audio.speech.create({
    model: config.ttsModel,
    voice: "coral",
    input: text.slice(0, 1000),
    instructions: "Warm and clear, like a friend reminding you of something important. Not too fast.",
    response_format: "opus",
  });
  return Buffer.from(await res.arrayBuffer());
}

/**
 * What stops a voice note being transcribed, in plain words for the chat, or undefined when transcription can go
 * ahead. The same keys ai.ts checks before making a client: without this, the only sign is a stack trace in the log
 * and the person is left wondering why their voice note went unanswered.
 */
export function transcriptionProblem(): string | undefined {
  if (config.transcribeProvider === "openrouter") {
    if (config.openRouterKey) return undefined;
    return "Voice notes can't be transcribed: OpenRouter is where they go, but OPENROUTER_API_KEY isn't set. Add it to .env, or set INKLING_TRANSCRIBE_PROVIDER=audio with OPENAI_API_KEY, then restart inkling.";
  }
  if (config.audioProvider === "none") {
    return "Voice notes can't be transcribed: INKLING_AUDIO_PROVIDER is none. Set it to openai (with OPENAI_API_KEY) or compatible (with INKLING_AUDIO_BASE_URL), or set INKLING_TRANSCRIBE_PROVIDER=openrouter with OPENROUTER_API_KEY, then restart inkling.";
  }
  if (config.audioProvider === "openai" && !process.env.OPENAI_API_KEY && !config.audioKey) {
    return "Voice notes can't be transcribed: OPENAI_API_KEY isn't set. Add it to .env, or set INKLING_TRANSCRIBE_PROVIDER=openrouter with OPENROUTER_API_KEY, then restart inkling.";
  }
  if (config.audioProvider === "compatible" && !config.audioBaseUrl) {
    return "Voice notes can't be transcribed: INKLING_AUDIO_BASE_URL isn't set. Set it (and INKLING_AUDIO_API_KEY if the server needs one), or set INKLING_TRANSCRIBE_PROVIDER=openrouter with OPENROUTER_API_KEY, then restart inkling.";
  }
  return undefined;
}

/**
 * Turns a WhatsApp voice note (Ogg/Opus) into text: Qwen3 ASR on OpenRouter by default, or gpt-4o-transcribe with
 * INKLING_TRANSCRIBE_PROVIDER=audio (ai.ts transcription()).
 */
export async function transcribe(sound: Buffer, mimeType: string, language?: string): Promise<string> {
  const type = mimeType.split(";")[0] || "audio/ogg";
  const ext = type.split("/")[1]?.replace("mpeg", "mp3") ?? "ogg";
  const hint = language ? (hints[language.toLowerCase()] ?? `The speaker usually speaks ${language}.`) : undefined;
  const { client, model } = transcription();
  const result = await client.audio.transcriptions.create({
    model,
    file: await toFile(sound, `voice-note.${ext}`, { type }),
    prompt: hint,
  });
  return result.text.trim();
}
