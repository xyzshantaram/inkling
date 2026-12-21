import OpenAI from "openai";
import { config } from "./config.js";

// The models: OpenAI directly, or any server that speaks OpenAI's Responses API (INKLING_AI_PROVIDER). Clients are
// made on first use, so inkling can start (and link WhatsApp) before the models are set up.

let client: OpenAI | undefined;

/** The OpenAI SDK client for the chat models. */
export function ai(): OpenAI {
  if (client) return client;
  if (config.provider === "openai") {
    if (!process.env.OPENAI_API_KEY) throw new Error("Set OPENAI_API_KEY in .env");
    client = new OpenAI(); // reads OPENAI_API_KEY, and OPENAI_BASE_URL if set
  } else {
    const baseURL = process.env.INKLING_AI_BASE_URL;
    if (!baseURL) throw new Error("Set INKLING_AI_BASE_URL (and INKLING_AI_API_KEY if it needs one) in .env");
    client = new OpenAI({ baseURL, apiKey: process.env.INKLING_AI_API_KEY || "none" });
  }
  return client;
}

/** The slice of OpenAI's Responses API inkling uses: one response, or a streamed one with tool-start events. */
export type ResponseParams = Omit<OpenAI.Responses.ResponseCreateParamsNonStreaming, "stream">;
export interface ResponseStream {
  on(event: "response.output_item.added", listener: (event: { item: OpenAI.Responses.ResponseOutputItem }) => void): unknown;
  finalResponse(): Promise<OpenAI.Responses.Response>;
}
export interface Responses {
  create(params: ResponseParams): Promise<OpenAI.Responses.Response>;
  stream(params: ResponseParams): ResponseStream;
}

/** Model responses from whichever provider is set up. */
export function responses(): Responses {
  return {
    create: (params) => ai().responses.create({ ...params, stream: false }),
    stream: (params) => {
      const stream = ai().responses.stream(params as OpenAI.Responses.ResponseCreateParamsStreaming);
      return {
        on: (event, listener) => stream.on(event, listener),
        finalResponse: () => stream.finalResponse(),
      };
    },
  };
}

/** OpenAI understands the whole request (reasoning effort); other servers get plain ones. */
export const fullApi = () => config.provider !== "compatible";

/**
 * The provider-specific parts of a request, where supported: reasoning effort, encrypted reasoning carried between
 * tool steps (`carry`, needed with store: false), a prompt cache key and short replies.
 */
export function tuned(
  effort: OpenAI.ReasoningEffort,
  o: { carry?: boolean; cacheKey?: string; terse?: boolean } = {},
): Partial<Pick<ResponseParams, "reasoning" | "include" | "prompt_cache_key" | "text">> {
  if (!fullApi()) return {};
  const include: OpenAI.Responses.ResponseIncludable[] = [
    ...(o.carry ? (["reasoning.encrypted_content"] as const) : []),
  ];
  return {
    reasoning: { effort },
    ...(include.length && { include }),
    ...(o.cacheKey && { prompt_cache_key: o.cacheKey }),
    ...(o.terse && { text: { verbosity: "low" as const } }),
  };
}

/**
 * Voice notes use OpenAI-style audio APIs, on the same account as the chat models.
 */
export function media(): { kind: "openai"; client: OpenAI } {
  return { kind: "openai", client: ai() };
}
