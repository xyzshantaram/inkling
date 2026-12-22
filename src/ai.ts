import OpenAI from "openai";
import { chatCompletions } from "./chat.js";
import { config } from "./config.js";

// The models: OpenAI directly, any server that speaks OpenAI's Responses API, or one that speaks Chat Completions
// (DeepSeek, Command Code: see chat.ts). Clients are made on first use, so inkling can start (and link WhatsApp)
// before the models are set up.

let client: OpenAI | undefined;
let audioClient: OpenAI | undefined;
let openRouterClient: OpenAI | undefined;

/** A key from the environment, or a plain error saying which one is missing. */
function key(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name} in .env`);
  return value;
}

/** The OpenAI SDK client for the chat models, pointed at whichever provider is set up. */
export function ai(): OpenAI {
  if (client) return client;
  const info = config.providerInfo;
  if (config.provider === "openai") {
    client = new OpenAI(); // reads OPENAI_API_KEY, and OPENAI_BASE_URL if set
  } else if (config.provider === "compatible") {
    if (!info.baseUrl) throw new Error("Set INKLING_AI_BASE_URL (and INKLING_AI_API_KEY if it needs one) in .env");
    client = new OpenAI({ baseURL: info.baseUrl, apiKey: process.env.INKLING_AI_API_KEY || "none" });
  } else {
    client = new OpenAI({ baseURL: info.baseUrl, apiKey: key(info.key) });
  }
  return client;
}

/** The slice of OpenAI's Responses API inkling uses: one response, or a streamed one with tool-start events. */
export type ResponseParams = Omit<OpenAI.Responses.ResponseCreateParamsNonStreaming, "stream"> & {
  /** A stable id for the conversation, for providers that require one on every request (Command Code). */
  session?: string;
};
export interface ResponseStream {
  on(event: "response.output_item.added", listener: (event: { item: OpenAI.Responses.ResponseOutputItem }) => void): unknown;
  finalResponse(): Promise<OpenAI.Responses.Response>;
}
export interface Responses {
  create(params: ResponseParams): Promise<OpenAI.Responses.Response>;
  stream(params: ResponseParams): ResponseStream;
}

/** Model responses from whichever provider is set up, in the shape the rest of inkling expects. */
export function responses(): Responses {
  if (config.providerInfo.api === "chat") return chatCompletions(ai());
  return {
    create: (params) => ai().responses.create({ ...withoutSession(params), stream: false }),
    stream: (params) => {
      const stream = ai().responses.stream(withoutSession(params) as OpenAI.Responses.ResponseCreateParamsStreaming);
      return {
        on: (event, listener) => stream.on(event, listener),
        finalResponse: () => stream.finalResponse(),
      };
    },
  };
}

/** `session` is ours, not OpenAI's: sending it as a request field would be rejected. */
function withoutSession(params: ResponseParams): Omit<ResponseParams, "session"> {
  const { session: _session, ...rest } = params;
  return rest;
}

/**
 * The provider-specific parts of a request, where supported: reasoning effort, encrypted reasoning carried between
 * tool steps (`carry`, needed with store: false), a prompt cache key and short replies. A provider that doesn't say
 * it takes them gets none of them (config.ts), so a field it doesn't know can't fail the request.
 */
export function tuned(
  effort: OpenAI.ReasoningEffort,
  o: { carry?: boolean; cacheKey?: string; terse?: boolean } = {},
): Partial<Pick<ResponseParams, "reasoning" | "include" | "prompt_cache_key" | "text">> {
  const extras = config.providerInfo.extras;
  if (!extras.reasoning) return {};
  const include: OpenAI.Responses.ResponseIncludable[] = [
    ...(o.carry && extras.encryptedReasoning ? (["reasoning.encrypted_content"] as const) : []),
  ];
  return {
    reasoning: { effort },
    ...(include.length && { include }),
    ...(o.cacheKey && extras.promptCacheKey && { prompt_cache_key: o.cacheKey }),
    ...(o.terse && extras.verbosity && { text: { verbosity: "low" as const } }),
  };
}

/**
 * Voice notes use OpenAI-style audio APIs, on their own account: a chat provider such as DeepSeek has no audio API.
 * INKLING_AUDIO_PROVIDER picks where they go (config.ts); the audio models stay INKLING_TRANSCRIBE_MODEL and
 * INKLING_TTS_MODEL, and ElevenLabs still handles spoken replies when its key is set (voice.ts).
 */
export function media(): { kind: "openai"; client: OpenAI } {
  if (audioClient) return { kind: "openai", client: audioClient };
  const provider = config.audioProvider;
  if (provider === "none") {
    throw new Error(
      "Voice notes need an audio provider: set INKLING_AUDIO_PROVIDER=openai (with OPENAI_API_KEY) or =compatible (with INKLING_AUDIO_BASE_URL) in .env",
    );
  }
  if (provider === "openai") {
    if (!process.env.OPENAI_API_KEY && !config.audioKey) throw new Error("Set OPENAI_API_KEY in .env (voice notes use OpenAI's audio models)");
    audioClient = new OpenAI({
      ...(config.audioKey && { apiKey: config.audioKey }),
      ...(config.audioBaseUrl && { baseURL: config.audioBaseUrl }),
    });
  } else {
    if (!config.audioBaseUrl) throw new Error("Set INKLING_AUDIO_BASE_URL (or INKLING_AI_BASE_URL) in .env for voice notes");
    audioClient = new OpenAI({ baseURL: config.audioBaseUrl, apiKey: config.audioKey || "none" });
  }
  return { kind: "openai", client: audioClient };
}

/**
 * Where voice notes are transcribed, and with which model: the audio path above (OpenAI's gpt-4o-transcribe by
 * default), or OpenRouter's speech-to-text API for Qwen3 ASR (voice.ts). OpenRouter takes OpenAI-style multipart
 * uploads there, so the same call works with only a different base URL, key and model. Spoken replies never come
 * from here: they stay on media(), since OpenRouter is used for transcription only.
 */
export function transcription(): { client: OpenAI; model: string } {
  if (config.transcribeProvider === "openrouter") {
    if (!config.openRouterKey) {
      throw new Error("Set OPENROUTER_API_KEY in .env (voice notes go to OpenRouter's Qwen3 ASR)");
    }
    openRouterClient ??= new OpenAI({ baseURL: config.openRouterBaseUrl, apiKey: config.openRouterKey });
    return { client: openRouterClient, model: config.transcribeModel };
  }
  return { client: media().client, model: config.transcribeModel };
}
