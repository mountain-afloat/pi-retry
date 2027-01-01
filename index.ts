import { isDeepStrictEqual } from "node:util";
import type { ExtensionAPI, ProviderStreamEvent } from "@earendil-works/pi-coding-agent";

const block = {
  message: "Request blocked.",
  type: "invalid_request_error",
  code: "invalid_request_error",
  param: null,
};

const metadataConflicts = ["error", "code", "status", "status_code", "output", "incomplete_details", "refusal"];

// Track only an empty prefix or a terminal match. Any mismatch ends tracking for this turn.
type Prefix = { model: string; sequence: number; responseId?: string };
type Stream = Prefix | { model: string; blockedId: string };

function codex(source: { provider: string; api: string }): boolean {
  return source.provider === "openai-codex" && source.api === "openai-codex-responses";
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Pi may not copy snapshot output to the assistant message, even on response.failed.
function emptySnapshot(value: unknown, status: "in_progress" | "failed"): value is Record<string, unknown> {
  return record(value) && !("status_code" in value) && value.incomplete_details == null
    && (value.status === undefined || value.status === status)
    && (value.output === undefined || (Array.isArray(value.output) && value.output.length === 0));
}

function failure({ model, responseId }: Prefix, frame: Record<string, unknown>): Stream | undefined {
  const source = frame.type === "response.failed" ? frame.response : frame;
  if (!emptySnapshot(source, "failed")) return;
  if (frame.type === "response.failed") {
    if (frame.error != null || frame.code != null) return;
    if (responseId && "id" in source && source.id !== responseId) return;
    if ("id" in source && "response_id" in frame && source.id !== frame.response_id) return;
  }
  if (responseId && "response_id" in frame && frame.response_id !== responseId) return;
  const error = source.error;
  if (error != null && (!record(error) || "status" in error || "status_code" in error)) return;
  const code = frame.type === "error" && typeof frame.code === "string" ? frame.code : error?.code;
  if (error?.code !== undefined && error.code !== code) return;

  // Pi can restart a WebSocket request within this turn. Require a fresh response.created.
  if (code === "previous_response_not_found" || (code === "websocket_connection_limit_reached" && !responseId)) {
    return { model, sequence: -1 };
  }
  if (frame.type !== "error" || !responseId || frame.sequence_number === undefined) return;
  const expected = { type: "error", error: block, response_id: responseId, sequence_number: frame.sequence_number };
  if (isDeepStrictEqual(frame, expected)) return { model, blockedId: responseId };
}

function observe(stream: Stream, event: ProviderStreamEvent): Stream | undefined {
  const { model } = stream;
  const { data } = event;
  if (!codex(event) || event.model !== model || "blockedId" in stream) return;
  if (!record(data) || "status" in data || "status_code" in data) return;
  // Codex can send a header-only envelope before the numbered response events.
  if (data.type === "codex.response.metadata") {
    if (stream.responseId || !record(data.headers) || Object.keys(data).length !== 2) return;
    return stream;
  }
  const n = data.sequence_number;
  if (n !== undefined && (typeof n !== "number" || !Number.isSafeInteger(n) || n <= stream.sequence)) return;
  if (data.type === "error" || data.type === "response.failed") return failure(stream, data);

  let { responseId } = stream;
  if (data.error != null) return;
  if (data.type === "response.created" || data.type === "response.in_progress") {
    if (!emptySnapshot(data.response, "in_progress") || data.response.error != null) return;
    const { id } = data.response;
    if (typeof id !== "string" || !id) return;
    if (data.type === "response.created" ? responseId !== undefined : id !== responseId) return;
    responseId = id;
  } else if (data.type === "response.metadata") {
    // Unlike the pre-response headers, this envelope consumes a sequence number.
    if (!responseId || !("response_id" in data) || n !== stream.sequence + 1) return;
    const { metadata } = data;
    if (!record(metadata) || Object.keys(data).length !== 4) return;
    if (metadataConflicts.some(key => key in metadata)) return;
  } else if (data.type !== "codex.rate_limits") {
    return;
  }
  if ("response_id" in data && data.response_id !== responseId) return;
  return { model, responseId, sequence: n ?? stream.sequence };
}

export default function piRetry(pi: ExtensionAPI): void {
  let attempt: Stream | undefined;
  pi.on("turn_start", (_, { model }) => {
    // Virtual models could route the retry to another provider.
    attempt = model && codex(model) ? { model: model.id, sequence: -1 } : undefined;
  });
  pi.on("provider_stream_event", (event) => {
    if (attempt) attempt = observe(attempt, event);
  });
  pi.on("message_end", ({ message }, ctx) => {
    if (message.role !== "assistant") return;
    const result = attempt;
    attempt = undefined;
    if (!result || !("blockedId" in result) || !ctx.signal || ctx.signal.aborted) return;
    if (!ctx.model || !codex(ctx.model) || ctx.model.id !== result.model) return;
    if (!codex(message) || message.model !== result.model || message.responseId !== result.blockedId) return;
    if (message.stopReason !== "error" || message.content.length !== 0) return;
    if (message.errorMessage !== `Codex error: ${block.message}`) return;

    // Pi 1.12 classifies retries by error text. Describe the local attempt, not a server disconnect.
    return { message: { ...message, errorMessage: `${message.errorMessage} [Pi: ended without output]` } };
  });
}
