// OpenTelemetry + Langfuse bootstrap. Must be the first import in
// src/index.ts so the tracer provider and async context manager are
// registered before any TanStack AI middleware asks for a tracer.
//
// Tracing is opt-in: when LANGFUSE_PUBLIC_KEY / LANGFUSE_SECRET_KEY are not
// set (e.g. a fresh local checkout) nothing is registered and the chat
// endpoint behaves exactly as before.
//
// The LangfuseSpanProcessor reads its config from env:
//   LANGFUSE_PUBLIC_KEY, LANGFUSE_SECRET_KEY, LANGFUSE_BASE_URL,
//   LANGFUSE_TRACING_ENVIRONMENT (production | staging | development).
import { LangfuseSpanProcessor, isDefaultExportSpan } from "@langfuse/otel";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";

export const OPENINFERENCE_TANSTACK_SCOPE = "@arizeai/openinference-tanstack-ai";

function createLangfuseSpanProcessor(): LangfuseSpanProcessor | undefined {
  if (!process.env.LANGFUSE_PUBLIC_KEY || !process.env.LANGFUSE_SECRET_KEY) {
    return undefined;
  }

  const processor = new LangfuseSpanProcessor({
    // Default filter keeps Langfuse SDK + GenAI spans; additionally keep the
    // OpenInference TanStack AI middleware spans (ai.chat / ai.llm N / ai.tool).
    // Anything else (HTTP, Azure SDK internals) stays out of Langfuse.
    shouldExportSpan: ({ otelSpan }) =>
      isDefaultExportSpan(otelSpan) ||
      otelSpan.instrumentationScope.name === OPENINFERENCE_TANSTACK_SCOPE,
  });

  const provider = new NodeTracerProvider({ spanProcessors: [processor] });
  // Registers the global tracer provider and the AsyncLocalStorage context
  // manager that span nesting / propagateAttributes rely on.
  provider.register();

  return processor;
}

/**
 * The active Langfuse span processor, or `undefined` when tracing is
 * disabled. Flex Consumption instances can be frozen or recycled once a
 * response completes, so callers must `forceFlush()` at the end of each
 * request instead of relying on the batch timer.
 */
export const langfuseSpanProcessor = createLangfuseSpanProcessor();
