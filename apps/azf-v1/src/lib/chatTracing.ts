import { context, trace, type Context } from "@opentelemetry/api";
import { propagateAttributes, startObservation } from "@langfuse/tracing";
import { openInferenceMiddleware } from "@arizeai/openinference-tanstack-ai";
import type { ChatMiddleware, StreamChunk } from "@tanstack/ai";
import { langfuseSpanProcessor } from "../instrumentation.js";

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
export function chatTracingMiddleware(): ChatMiddleware[] {
  if (!langfuseSpanProcessor) return [];

  const oi = openInferenceMiddleware();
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
