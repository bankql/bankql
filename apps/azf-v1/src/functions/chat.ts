import {
  app,
  HttpRequest,
  HttpResponseInit,
  InvocationContext,
} from "@azure/functions";
import {
  chat,
  toolDefinition,
  toServerSentEventsStream,
} from "@tanstack/ai";
import { queryDataToolSpec, renderTileToolSpec } from "@bankql/schema";
import { anthropicAzureFoundry } from "../lib/anthropicAzureFoundry.js";
import { buildSystemPrompt } from "../lib/systemPrompt.js";
import {
  chatTracingMiddleware,
  createAnthropicUsageCapture,
  traceChatRequest,
} from "../lib/chatTracing.js";

const queryDataDef = toolDefinition(queryDataToolSpec);
const renderTileDef = toolDefinition(renderTileToolSpec);

// Static per deploy, so it is built once and every request sends identical
// bytes: any change in the tools or system prompt would miss the cache.
const SYSTEM_PROMPT = buildSystemPrompt();

type ChatAdapter = ReturnType<typeof anthropicAzureFoundry>;
type ChatModelOptions = NonNullable<
  Parameters<typeof chat<ChatAdapter>>[0]["modelOptions"]
>;
type ChatMessages = NonNullable<
  Parameters<typeof chat<ChatAdapter>>[0]["messages"]
>;

// @tanstack/ai-anthropic 0.8 forwards `modelOptions.system` to the Messages
// API verbatim (it is in the adapter's allow-list and spread after its own
// `system: systemPrompts.join("\n")`), but its types omit the key — hence
// the cast.
const CACHED_SYSTEM_PROMPT = {
  system: [
    {
      type: "text",
      text: SYSTEM_PROMPT,
      cache_control: { type: "ephemeral" },
    },
  ],
} as ChatModelOptions;

interface ChatRequestBody {
  messages: ChatMessages;
  /** Sent by @tanstack/ai-client: `{ conversationId }` from useChat's `id`. */
  data?: { conversationId?: unknown };
}

export async function chatHandler(
  request: HttpRequest,
  invocation: InvocationContext,
): Promise<HttpResponseInit> {
  if (request.method === "OPTIONS") {
    return { status: 204, headers: corsHeaders() };
  }

  const body = (await request.json()) as ChatRequestBody;
  const usage = createAnthropicUsageCapture();
  const adapter = anthropicAzureFoundry({ fetch: usage?.fetch });
  const conversationId = body.data?.conversationId;

  const stream = traceChatRequest(
    {
      messages: body.messages,
      sessionId:
        typeof conversationId === "string" ? conversationId : undefined,
      userId: request.headers.get("x-visitor-id") ?? undefined,
      metadata: {
        azureInvocationId: invocation.invocationId,
        modelDeployment: adapter.model,
      },
    },
    () =>
      chat({
        adapter,
        messages: body.messages,
        tools: [queryDataDef, renderTileDef],
        // `systemPrompts` is what tracing records; `modelOptions.system`
        // overrides what is actually sent, adding a prompt-cache breakpoint.
        // The breakpoint caches the tools + system prefix (~10k tokens, sent
        // on every step of the agent loop); reads cost 0.1x input price.
        systemPrompts: [SYSTEM_PROMPT],
        modelOptions: CACHED_SYSTEM_PROMPT,
        middleware: chatTracingMiddleware(usage),
      }),
  );

  return {
    status: 200,
    headers: {
      ...corsHeaders(),
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
    },
    body: toServerSentEventsStream(stream),
  };
}

function corsHeaders() {
  return {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "POST, OPTIONS",
    "access-control-allow-headers": "content-type, x-visitor-id",
  };
}

app.http("chat", {
  route: "chat",
  methods: ["POST", "OPTIONS"],
  authLevel: "anonymous",
  handler: chatHandler,
});
