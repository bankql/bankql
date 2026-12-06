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
  traceChatRequest,
} from "../lib/chatTracing.js";

const queryDataDef = toolDefinition(queryDataToolSpec);
const renderTileDef = toolDefinition(renderTileToolSpec);

type ChatAdapter = ReturnType<typeof anthropicAzureFoundry>;
type ChatMessages = NonNullable<
  Parameters<typeof chat<ChatAdapter>>[0]["messages"]
>;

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
  const adapter = anthropicAzureFoundry();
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
        systemPrompts: [buildSystemPrompt()],
        middleware: chatTracingMiddleware(),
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
