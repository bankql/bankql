import {
  context,
  trace,
  type Context,
  type Span,
  type Tracer,
} from "@opentelemetry/api";
import { propagateAttributes, startObservation } from "@langfuse/tracing";
import { openInferenceMiddleware } from "@arizeai/openinference-tanstack-ai";
import type { ChatMiddleware, StreamChunk } from "@tanstack/ai";
import {
  langfuseSpanProcessor,
  OPENINFERENCE_TANSTACK_SCOPE,
} from "../instrumentation.js";

/**
 * Langfuse-native usage attribute; takes precedence over the OpenInference
 * `llm.token_count.*` the middleware sets. Keys match Langfuse's Claude price
 * definitions (`input`, `input_cache_read`, `input_cache_creation`, `output`).
 */
const LANGFUSE_USAGE_DETAILS_ATTRIBUTE = "langfuse.observation.usage_details";

export interface AnthropicUsageDetails {
  /** Uncached input tokens (Anthropic `input_tokens`). */
  input: number;
  input_cache_read: number;
  input_cache_creation: number;
  output: number;
}

export interface AnthropicUsageCapture {
  /** Pass to the Anthropic SDK client (`anthropicAzureFoundry({ fetch })`). */
  fetch: typeof fetch;
  /** Usage of the most recent completed Messages call, then cleared. */
  take(): AnthropicUsageDetails | undefined;
}

/**
 * Why: @tanstack/ai-anthropic only reports `input_tokens` / `output_tokens`,
 * dropping `cache_read_input_tokens` / `cache_creation_input_tokens`. With
 * prompt caching on, `input_tokens` is just the uncached remainder, so
 * Langfuse would undercount input and misprice the call. This fetch wrapper
 * reads the usage straight off Anthropic's SSE stream as the SDK consumes it
 * (a pass-through transform, so it has seen `message_delta` before the
 * adapter emits RUN_FINISHED). Create one per request; `undefined` when
 * tracing is off.
 */
export function createAnthropicUsageCapture(): AnthropicUsageCapture | undefined {
  if (!langfuseSpanProcessor) return undefined;

  let latest: AnthropicUsageDetails | undefined;

  const record = (usage: Record<string, unknown>) => {
    const num = (key: string, fallback: number) =>
      typeof usage[key] === "number" ? (usage[key] as number) : fallback;
    latest = {
      input: num("input_tokens", latest?.input ?? 0),
      input_cache_read: num("cache_read_input_tokens", latest?.input_cache_read ?? 0),
      input_cache_creation: num(
        "cache_creation_input_tokens",
        latest?.input_cache_creation ?? 0,
      ),
      output: num("output_tokens", latest?.output ?? 0),
    };
  };

  const onEvent = (data: string) => {
    let event: unknown;
    try {
      event = JSON.parse(data);
    } catch {
      return;
    }
    if (!isRecord(event)) return;
    if (event.type === "message_start" && isRecord(event.message)) {
      latest = undefined;
      if (isRecord(event.message.usage)) record(event.message.usage);
    } else if (event.type === "message_delta" && isRecord(event.usage)) {
      // message_delta usage is cumulative; null fields keep message_start's.
      record(event.usage);
    }
  };

  const wrappedFetch: typeof fetch = async (input, init) => {
    const response = await fetch(input, init);
    const type = response.headers.get("content-type") ?? "";
    if (!response.body || !type.includes("text/event-stream")) return response;

    const decoder = new TextDecoder();
    let buffered = "";
    const tap = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        controller.enqueue(chunk);
        buffered += decoder.decode(chunk, { stream: true });
        const lines = buffered.split("\n");
        buffered = lines.pop() ?? "";
        for (const line of lines) {
          if (line.startsWith("data:")) onEvent(line.slice(5).trim());
        }
      },
    });
    return new Response(response.body.pipeThrough(tap), {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };

  return {
    fetch: wrappedFetch,
    take() {
      const value = latest;
      latest = undefined;
      return value;
    },
  };
}

/**
 * TanStack AI middleware that emits OpenInference `ai.chat` (agent) and
 * `ai.llm N` (generation) spans with model, messages, tool definitions and
 * token usage. Returns `[]` when Langfuse is not configured.
 *
 * Create one per request.
 *
 * Why the wrapper: when the model calls a *client* tool (all of this app's
 * tools run in the browser), TanStack pauses the run (`toolPhase === "wait"`)
 * and deliberately skips `onFinish`. Upstream `openInferenceMiddleware` only
 * ends its `ai.chat` span in onFinish/onAbort/onError, so every tool-calling
 * request would leave `ai.chat` unended (never exported → its `ai.llm` child
 * is orphaned in Langfuse) and leak the middleware's per-request state. We
 * synthesize the terminal `onFinish` when the run pauses for client tools.
 */
export function chatTracingMiddleware(
  usage?: AnthropicUsageCapture,
): ChatMiddleware[] {
  if (!langfuseSpanProcessor) return [];

  // Hand OpenInference a tracer that remembers the current `ai.llm N` span,
  // so we can attach Anthropic's cache token counts to it (see onChunk).
  const baseTracer = trace.getTracer(OPENINFERENCE_TANSTACK_SCOPE);
  let currentLLMSpan: Span | undefined;
  const tracer: Tracer = {
    startSpan(name, options, ctx) {
      const span = baseTracer.startSpan(name, options, ctx);
      if (name.startsWith("ai.llm")) currentLLMSpan = span;
      return span;
    },
    startActiveSpan: baseTracer.startActiveSpan.bind(
      baseTracer,
    ) as Tracer["startActiveSpan"],
  };

  const oi = openInferenceMiddleware({ tracer });
  const startedAt = new Map<string, number>();
  const text = new Map<string, string>();

  return [
    {
      ...oi,
      name: oi.name,
      onStart(ctx) {
        startedAt.set(ctx.requestId, Date.now());
        text.set(ctx.requestId, "");
        return oi.onStart?.(ctx);
      },
      onChunk(ctx, chunk) {
        if (chunk.type === "TEXT_MESSAGE_CONTENT") {
          text.set(ctx.requestId, (text.get(ctx.requestId) ?? "") + (chunk.delta ?? ""));
        }
        if (chunk.type === "RUN_FINISHED") {
          // Must run before oi.onChunk, which ends the ai.llm span here.
          const details = usage?.take();
          if (details && currentLLMSpan) {
            currentLLMSpan.setAttribute(
              LANGFUSE_USAGE_DETAILS_ATTRIBUTE,
              JSON.stringify(details),
            );
          }
        }
        return oi.onChunk?.(ctx, chunk);
      },
      async onToolPhaseComplete(ctx, info) {
        await oi.onToolPhaseComplete?.(ctx, info);
        if (info.needsClientExecution.length > 0 || info.needsApproval.length > 0) {
          await oi.onFinish?.(ctx, {
            finishReason: "tool_calls",
            duration: Date.now() - (startedAt.get(ctx.requestId) ?? Date.now()),
            content: text.get(ctx.requestId) ?? "",
          });
          cleanup(ctx.requestId);
        }
      },
      onFinish(ctx, info) {
        cleanup(ctx.requestId);
        return oi.onFinish?.(ctx, info);
      },
      onAbort(ctx, info) {
        cleanup(ctx.requestId);
        return oi.onAbort?.(ctx, info);
      },
      onError(ctx, info) {
        cleanup(ctx.requestId);
        return oi.onError?.(ctx, info);
      },
    },
  ];

  function cleanup(requestId: string) {
    startedAt.delete(requestId);
    text.delete(requestId);
  }
}

/**
 * Root observation name for one POST /api/chat. Treat it like an API:
 * Langfuse evaluators, dashboards and saved views filter on it.
 */
export const CHAT_TRACE_NAME = "handle-chat-request";

/** Max characters of a single tool result echoed into the trace input. */
const TOOL_RESULT_PREVIEW_CHARS = 4_000;

export interface ChatTraceAttributes {
  /** Groups every request of one conversation into a Langfuse session. */
  sessionId?: string;
  /** Anonymous FingerprintJS visitor id from the `x-visitor-id` header. */
  userId?: string;
  /** Full message list sent by the browser (used to derive the trace input). */
  messages: ReadonlyArray<unknown>;
  /** Extra low-cardinality request context, e.g. Azure invocation id. */
  metadata?: Record<string, string>;
}

/**
 * Runs `run` (which must call TanStack AI `chat()`) inside a Langfuse trace
 * and returns the chunk stream, instrumented.
 *
 * Why this wrapper exists rather than `startActiveObservation(...)`:
 * `chat()` is lazy and its stream is drained by the Functions host *after*
 * `chatHandler` returns, so a callback-scoped observation would end before
 * the model call even starts, and the OpenInference spans (created inside
 * middleware hooks during iteration) would lose their parent and the
 * propagated session/user attributes. Instead we capture the trace context
 * once and re-enter it on every `next()`, then end the root observation and
 * flush when the stream finishes.
 *
 * Resulting tree per request:
 *   handle-chat-request (span: input = new user message / tool results,
 *                              output = assistant text + tool calls)
 *     └ ai.chat           (agent, OpenInference middleware)
 *         └ ai.llm 1      (generation: model, messages, tools, tokens)
 */
export function traceChatRequest<TChunk extends StreamChunk>(
  attrs: ChatTraceAttributes,
  run: () => AsyncIterable<TChunk>,
): AsyncIterable<TChunk> {
  if (!langfuseSpanProcessor) {
    return run();
  }
  const processor = langfuseSpanProcessor;

  const root = startObservation(CHAT_TRACE_NAME, {
    input: summarizeNewInput(attrs.messages),
    metadata: { messageCount: String(attrs.messages.length) },
  });

  const traceCtx: Context = context.with(
    trace.setSpan(context.active(), root.otelSpan),
    () =>
      propagateAttributes(
        {
          traceName: CHAT_TRACE_NAME,
          sessionId: attrs.sessionId,
          userId: attrs.userId,
          metadata: attrs.metadata,
        },
        () => context.active(),
      ),
  );

  const inner = context.with(traceCtx, run);

  return {
    [Symbol.asyncIterator]() {
      const it = context.with(traceCtx, () => inner[Symbol.asyncIterator]());
      const output = new AssistantOutputCollector();
      let finished = false;

      const finish = async (error?: unknown) => {
        if (finished) return;
        finished = true;
        if (error !== undefined) {
          root.update({
            level: "ERROR",
            statusMessage: error instanceof Error ? error.message : String(error),
          });
        } else if (output.errorMessage) {
          root.update({ level: "ERROR", statusMessage: output.errorMessage });
        }
        root.update({ output: output.toMessage() }).end();
        try {
          await processor.forceFlush();
        } catch {
          // Never fail a user request because telemetry export failed.
        }
      };

      return {
        async next() {
          try {
            const result = await context.with(traceCtx, () => it.next());
            if (result.done) {
              await finish();
            } else {
              output.add(result.value);
            }
            return result;
          } catch (error) {
            await finish(error);
            throw error;
          }
        },
        async return(value?: unknown) {
          // Client disconnected / stream cancelled.
          root.update({ statusMessage: "stream closed before completion" });
          await finish();
          return (
            (await context.with(traceCtx, () => it.return?.(value))) ?? {
              done: true,
              value: undefined,
            }
          );
        },
      };
    },
  };
}

/** Accumulates what the assistant streamed back, for the trace output. */
class AssistantOutputCollector {
  private text = "";
  private toolCalls = new Map<string, { name: string; arguments: string }>();
  errorMessage: string | undefined;

  add(chunk: StreamChunk): void {
    switch (chunk.type) {
      case "TEXT_MESSAGE_CONTENT":
        this.text += chunk.delta ?? "";
        break;
      case "TOOL_CALL_START":
        this.toolCalls.set(chunk.toolCallId, {
          name: chunk.toolName,
          arguments: "",
        });
        break;
      case "TOOL_CALL_ARGS": {
        const call = this.toolCalls.get(chunk.toolCallId);
        if (call) call.arguments += chunk.delta ?? "";
        break;
      }
      case "RUN_ERROR":
        this.errorMessage = chunk.error?.message ?? chunk.message;
        break;
    }
  }

  /** OpenAI-style assistant message, which Langfuse renders as a chat bubble. */
  toMessage() {
    const toolCalls = [...this.toolCalls].map(([id, call]) => ({
      id,
      type: "function" as const,
      function: call,
    }));
    return {
      role: "assistant" as const,
      content: this.text,
      ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
    };
  }
}

/**
 * The trace input should show what is *new* in this request, not the whole
 * history (the `ai.llm` generation already carries the full prompt):
 * - a fresh user turn  -> the user's message
 * - an agent-loop step -> the client-side tool results being posted back
 */
function summarizeNewInput(messages: ReadonlyArray<unknown>) {
  const last = messages.at(-1);
  if (!isRecord(last)) return [];

  // UIMessage shape (what @tanstack/ai-client sends): { role, parts: [...] }
  if (Array.isArray(last.parts)) {
    if (last.role === "user") {
      return [{ role: "user", content: textOfParts(last.parts) }];
    }
    const toolMessages = toolResultsOfParts(last.parts);
    if (toolMessages.length > 0) return toolMessages;
    return [{ role: String(last.role), content: textOfParts(last.parts) }];
  }

  // ModelMessage shape: { role, content, toolCallId? } — trailing tool msgs.
  if (last.role === "tool") {
    const trailing: unknown[] = [];
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (!isRecord(m) || m.role !== "tool") break;
      trailing.unshift({
        role: "tool",
        tool_call_id: m.toolCallId,
        content: preview(m.content),
      });
    }
    return trailing;
  }
  return [{ role: String(last.role), content: preview(last.content) }];
}

function textOfParts(parts: unknown[]): string {
  return parts
    .filter(isRecord)
    .filter((p) => p.type === "text" && typeof p.content === "string")
    .map((p) => p.content as string)
    .join("\n");
}

function toolResultsOfParts(parts: unknown[]) {
  const records = parts.filter(isRecord);
  const results = records
    .filter((p) => p.type === "tool-result")
    .map((p) => ({
      role: "tool",
      tool_call_id: p.toolCallId,
      content: preview(p.error ?? p.content),
    }));
  if (results.length > 0) return results;

  // Client tools may only set `output` on the tool-call part.
  return records
    .filter((p) => p.type === "tool-call" && p.output !== undefined)
    .map((p) => ({
      role: "tool",
      tool_call_id: p.id,
      name: p.name,
      content: preview(p.output),
    }));
}

function preview(value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value) ?? "";
  return text.length > TOOL_RESULT_PREVIEW_CHARS
    ? `${text.slice(0, TOOL_RESULT_PREVIEW_CHARS)}… [truncated ${text.length - TOOL_RESULT_PREVIEW_CHARS} chars]`
    : text;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
