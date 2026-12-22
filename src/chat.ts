import OpenAI from "openai";
import { createHash, randomUUID } from "node:crypto";
import type { ResponseParams, ResponseStream, Responses } from "./ai.js";
import { config } from "./config.js";
import { log } from "./log.js";

// A chat/completions adapter: the second way to reach a model, for providers that speak OpenAI's Chat Completions
// API instead of its Responses API (DeepSeek directly, Command Code). Everything above this file (agent.ts,
// memory.ts) only knows the Responses shapes from ai.ts, so requests and replies are translated both ways here.
// Deliberately conservative: no reasoning effort, encrypted reasoning or prompt cache key (see config.ts). Thinking
// itself is turned off on every request, with each provider's own switch (thinkingOff in config.ts).

type ChatMessage = OpenAI.Chat.ChatCompletionMessageParam;
type Tool = OpenAI.Chat.ChatCompletionTool;
type ContentPart = OpenAI.Chat.ChatCompletionContentPart;

/** The parts of a Responses input item this adapter reads. */
type InputItem = {
  type?: string;
  role?: string;
  content?: string | Part[];
  call_id?: string;
  name?: string;
  arguments?: string;
  output?: unknown;
};
type Part = { type?: string; text?: string; refusal?: string; image_url?: string; detail?: string };

/** A function call on its way back out, in the shape both the reply and the stream events use. */
type Call = { id: string; name: string; arguments: string };

const newId = (prefix: string) => `${prefix}_${randomUUID().replace(/-/g, "")}`;

/** The first thing the person said, for deriving a session id when no chat id was passed. */
function firstText(params: ResponseParams): string {
  if (typeof params.input === "string") return params.input;
  for (const item of params.input as unknown as InputItem[]) {
    const content = item.content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      const text = content.find((p) => typeof p.text === "string");
      if (text?.text) return text.text;
    }
  }
  return "";
}

/**
 * The session id Command Code wants on every request: one stable value per conversation (a 400 without one since
 * 2026-12-23 00:00 UTC). The chat id is used when the caller passes one; otherwise it is derived from the
 * instructions and the first message, which stay the same for every step of the same conversation.
 */
export function sessionId(params: ResponseParams): string {
  if (params.session) return params.session.slice(0, 256);
  return createHash("sha256").update(`${params.instructions ?? ""}\n${firstText(params)}`).digest("hex").slice(0, 32);
}

/** Per-request headers, for the providers that need one (Command Code's session id). */
function headersOf(params: ResponseParams): Record<string, string> | undefined {
  return config.sessionHeader ? { [config.sessionHeader]: sessionId(params) } : undefined;
}

/** Content parts, as chat/completions wants them. Text-only content goes as a plain string, which every server takes. */
function contentOf(content: string | Part[] | undefined): string | ContentPart[] | undefined {
  if (typeof content === "string") return content;
  if (!content?.length) return undefined;
  const parts: ContentPart[] = [];
  for (const part of content) {
    if (part.type === "input_text" || part.type === "output_text" || part.type === "text") {
      if (part.text) parts.push({ type: "text", text: part.text });
    } else if (part.type === "refusal" && part.refusal) {
      parts.push({ type: "text", text: part.refusal });
    } else if (part.type === "input_image" && part.image_url) {
      // Data URLs go straight through; "auto" is the default detail, so it is left off.
      const detail = part.detail && part.detail !== "auto" ? { detail: part.detail as "low" | "high" } : {};
      parts.push({ type: "image_url", image_url: { url: part.image_url, ...detail } });
    }
  }
  if (!parts.length) return undefined;
  if (parts.every((p) => p.type === "text")) return parts.map((p) => (p as { text: string }).text).join("\n");
  return parts;
}

/**
 * The Responses request as chat messages: instructions become a system message, input items become messages,
 * function calls become assistant tool_calls, function_call_output becomes a tool message. Consecutive calls from
 * one reply are grouped into a single assistant message, which is what every server expects.
 */
export function messagesOf(params: ResponseParams): ChatMessage[] {
  const messages: ChatMessage[] = [];
  if (params.instructions) messages.push({ role: "system", content: params.instructions });
  const items: InputItem[] =
    typeof params.input === "string" ? [{ role: "user", content: params.input }] : (params.input as unknown as InputItem[]);
  let pending: OpenAI.Chat.ChatCompletionMessageToolCall[] = [];
  const flush = () => {
    if (!pending.length) return;
    messages.push({ role: "assistant", content: null, tool_calls: pending });
    pending = [];
  };
  for (const item of items) {
    if (item.type === "function_call") {
      pending.push({
        id: item.call_id || newId("call"),
        type: "function",
        function: { name: item.name ?? "", arguments: item.arguments || "{}" },
      });
      continue;
    }
    flush();
    if (item.type === "function_call_output") {
      messages.push({
        role: "tool",
        tool_call_id: item.call_id ?? "",
        content: typeof item.output === "string" ? item.output : JSON.stringify(item.output ?? ""),
      });
      continue;
    }
    // A message item is an earlier reply of ours; anything else with a role is a plain message.
    const role = item.role;
    if (!role) continue;
    const content = contentOf(item.content);
    if (content === undefined) continue;
    // "developer" is OpenAI's name for a system message; other servers only know "system".
    messages.push({ role: role === "developer" ? "system" : role, content } as ChatMessage);
  }
  flush();
  return messages;
}

/** Function tools, in chat/completions shape. Hosted tools have no equivalent here and are left out. */
export function toolsOf(params: ResponseParams): Tool[] | undefined {
  const tools = (params.tools ?? []).flatMap((tool): Tool[] =>
    tool.type === "function"
      ? [
          {
            type: "function",
            // `strict` is left off on purpose: only some servers honour it, and a rejected request is worse than
            // a schema the model is merely asked to follow.
            function: {
              name: tool.name,
              ...(tool.description && { description: tool.description }),
              parameters: tool.parameters as Record<string, unknown>,
            },
          },
        ]
      : [],
  );
  return tools.length ? tools : undefined;
}

export function toolChoiceOf(params: ResponseParams): OpenAI.Chat.ChatCompletionToolChoiceOption | undefined {
  const choice = params.tool_choice;
  if (!choice) return undefined;
  if (typeof choice === "string") return choice as OpenAI.Chat.ChatCompletionToolChoiceOption;
  if (choice.type === "function") return { type: "function", function: { name: choice.name } };
  return undefined;
}

/**
 * The app asks for JSON with a schema (the quick-ack check, the note tidy). OpenAI and gateways get that schema;
 * open models behind DeepSeek and Command Code don't all honour json_schema, so they get JSON mode and the schema
 * in the prompt instead, which is enough for a small object.
 */
function outputFormat(params: ResponseParams): {
  response_format?: OpenAI.Chat.ChatCompletionCreateParams["response_format"];
  hint?: string;
} {
  const format = params.text?.format;
  if (!format || format.type === "text") return {};
  if (format.type === "json_object") return { response_format: { type: "json_object" } };
  if (format.type !== "json_schema") return {};
  if (config.providerInfo.extras.jsonSchema) {
    return {
      response_format: { type: "json_schema", json_schema: { name: format.name, strict: format.strict, schema: format.schema } },
    };
  }
  return {
    response_format: { type: "json_object" },
    hint: `Reply with one JSON object and nothing else, matching this JSON Schema:\n${JSON.stringify(format.schema)}`,
  };
}

/** A whole chat/completions request, from a Responses one. */
export function bodyOf(params: ResponseParams): OpenAI.Chat.ChatCompletionCreateParamsNonStreaming {
  const messages = messagesOf(params);
  const { response_format, hint } = outputFormat(params);
  if (hint) {
    const system = messages[0];
    if (system?.role === "system" && typeof system.content === "string") {
      messages[0] = { role: "system", content: `${system.content}\n\n${hint}` };
    } else {
      messages.unshift({ role: "system", content: hint });
    }
  }
  const tools = toolsOf(params);
  const toolChoice = tools && toolChoiceOf(params);
  return {
    model: params.model ?? config.model,
    messages,
    ...(tools && { tools }),
    ...(toolChoice && { tool_choice: toolChoice }),
    ...(response_format && { response_format }),
    ...(params.temperature !== undefined && { temperature: params.temperature }),
    ...(params.top_p !== undefined && { top_p: params.top_p }),
    // Both providers think by default, and the switch is not the same one: DeepSeek's thinking toggle, Command
    // Code's reasoning_effort "off". Neither depends on the model, so it goes on every request.
    ...config.providerInfo.thinkingOff,
  };
}

/** One function call as a Responses output item, the shape agent.ts and the stream listener read. */
function callItem(call: Call): OpenAI.Responses.ResponseFunctionToolCall {
  return { type: "function_call", id: newId("fc"), call_id: call.id, name: call.name, arguments: call.arguments || "{}", status: "completed" };
}

/**
 * The reply, back in Responses shape: output items (a message with its text, one item per function call),
 * output_text, status and incomplete_details. agent.ts reads exactly these, so a missing item means a tool call
 * that silently does nothing.
 */
export function buildResponse(o: { id: string; model: string; text: string; calls: Call[]; finish: string | null }): OpenAI.Responses.Response {
  const incomplete =
    o.finish === "length"
      ? { reason: "max_output_tokens" as const }
      : o.finish === "content_filter"
        ? { reason: "content_filter" as const }
        : null;
  const output: OpenAI.Responses.ResponseOutputItem[] = [
    ...(o.text
      ? [
          {
            type: "message" as const,
            id: newId("msg"),
            role: "assistant" as const,
            status: "completed" as const,
            content: [{ type: "output_text" as const, text: o.text, annotations: [] }],
          },
        ]
      : []),
    ...o.calls.map(callItem),
  ];
  return {
    id: o.id,
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    status: incomplete ? "incomplete" : "completed",
    incomplete_details: incomplete,
    model: o.model,
    output,
    output_text: o.text,
    error: null,
    instructions: null,
    metadata: {},
    parallel_tool_calls: true,
    tool_choice: "auto",
    tools: [],
    temperature: 1,
    top_p: 1,
    max_output_tokens: null,
    previous_response_id: null,
    reasoning: null,
    store: false,
    user: null,
    usage: null,
  } as unknown as OpenAI.Responses.Response;
}

/** A chat/completions reply as a Responses response. */
export function responseOf(completion: OpenAI.Chat.ChatCompletion, model: string): OpenAI.Responses.Response {
  const choice = completion.choices?.[0];
  const message = choice?.message;
  const text = typeof message?.content === "string" ? message.content : "";
  const calls = (message?.tool_calls ?? [])
    .filter((call): call is OpenAI.Chat.ChatCompletionMessageFunctionToolCall => call.type === "function")
    .map((call) => ({ id: call.id, name: call.function.name, arguments: call.function.arguments }));
  return buildResponse({
    id: completion.id || newId("resp"),
    model: completion.model || model,
    text: text ?? "",
    calls,
    finish: choice?.finish_reason ?? null,
  });
}

/** Streams the reply, announcing each function call as soon as its name arrives (the early-ack reaction uses that). */
async function read(
  client: OpenAI,
  params: ResponseParams,
  emit: (call: Call) => void,
): Promise<OpenAI.Responses.Response> {
  const stream = await client.chat.completions.create(
    { ...bodyOf(params), stream: true },
    { headers: headersOf(params) },
  );
  let text = "";
  let finish: string | null = null;
  const calls: Call[] = [];
  const announced = new Set<number>();
  for await (const chunk of stream) {
    const choice = chunk.choices?.[0];
    if (!choice) continue;
    if (choice.finish_reason) finish = choice.finish_reason;
    if (typeof choice.delta?.content === "string") text += choice.delta.content;
    for (const part of choice.delta?.tool_calls ?? []) {
      const index = part.index ?? calls.length;
      calls[index] ??= { id: part.id || newId("call"), name: "", arguments: "" };
      if (part.id) calls[index].id = part.id;
      if (part.function?.name) calls[index].name += part.function.name;
      if (part.function?.arguments) calls[index].arguments += part.function.arguments;
      if (calls[index].name && !announced.has(index)) {
        announced.add(index);
        emit(calls[index]);
      }
    }
  }
  return buildResponse({ id: newId("resp"), model: params.model ?? config.model, text, calls, finish });
}

/** The Responses interface from ai.ts, over chat/completions. */
export function chatCompletions(client: OpenAI): Responses {
  return {
    create: async (params) =>
      responseOf(await client.chat.completions.create(bodyOf(params), { headers: headersOf(params) }), params.model ?? config.model),
    stream: (params): ResponseStream => {
      const listeners: ((event: { item: OpenAI.Responses.ResponseOutputItem }) => void)[] = [];
      const done = read(client, params, (call) => {
        for (const listener of listeners) {
          try {
            listener({ item: callItem(call) });
          } catch (err) {
            log.warn({ err }, "a stream listener failed");
          }
        }
      });
      return {
        on: (event, listener) => {
          if (event === "response.output_item.added") listeners.push(listener);
          return undefined;
        },
        finalResponse: () => done,
      };
    },
  };
}
