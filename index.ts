import { isDeepStrictEqual } from "node:util";
import type { ExtensionAPI, ProviderStreamEvent } from "@earendil-works/pi-coding-agent";

const block = {
  message: "Request blocked.",
  type: "invalid_request_error",
  code: "invalid_request_error",
  param: null,
};

// Keep only the empty prefix, a terminal match, or the first failed check. Never buffer frames.
type Prefix = { model: string; sequence: number; responseId?: string };
type Stream = Prefix | { model: string; blockedId: string };
type Skip =
  | "model" | "event" | "status" | "sequence" | "snapshot"
  | "response-id" | "error-shape" | "missing-error" | "output";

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

function failure({ model, responseId }: Prefix, frame: Record<string, unknown>): Stream | Skip {
  const source = frame.type === "response.failed" ? frame.response : frame;
  if (!emptySnapshot(source, "failed")) return "snapshot";
  const error = source.error;
  if (error != null && !record(error)) return "error-shape";
  if (error && ("status" in error || "status_code" in error)) return "status";
  const code = frame.type === "error" && typeof frame.code === "string" ? frame.code : error?.code;
  if (error?.code !== undefined && error.code !== code) return "error-shape";

  // Pi can restart a WebSocket request within this turn. Require a fresh response.created.
  if (code === "previous_response_not_found" || (code === "websocket_connection_limit_reached" && !responseId)) {
    return { model, sequence: -1 };
  }
  if (frame.type !== "error") return "event";
  if (!responseId || frame.response_id !== responseId) return "response-id";
  if (frame.sequence_number === undefined) return "sequence";
  const expected = { type: "error", error: block, response_id: responseId, sequence_number: frame.sequence_number };
  return isDeepStrictEqual(frame, expected) ? { model, blockedId: responseId } : "error-shape";
}

function observe(stream: Stream, event: ProviderStreamEvent): Stream | Skip {
  const { model } = stream;
  const { data } = event;
  if (!codex(event) || event.model !== model) return "model";
  if ("blockedId" in stream || !record(data)) return "event";

  if ("status" in data || "status_code" in data) return "status";
  const n = data.sequence_number;
  if (n !== undefined && (typeof n !== "number" || !Number.isSafeInteger(n) || n <= stream.sequence)) return "sequence";
  if (data.type === "error" || data.type === "response.failed") return failure(stream, data);

  let { responseId } = stream;
  if (data.error != null) return "event";
  if (data.type === "response.created" || data.type === "response.in_progress") {
    if (!emptySnapshot(data.response, "in_progress") || data.response.error != null) return "snapshot";
    const { id } = data.response;
    if (typeof id !== "string" || !id) return "response-id";
    if (data.type === "response.created" ? responseId !== undefined : id !== responseId) return "response-id";
    responseId = id;
  } else if (data.type !== "codex.rate_limits") {
    return "event";
  }
  if ("response_id" in data && data.response_id !== responseId) return "response-id";
  return { model, responseId, sequence: n ?? stream.sequence };
}

export default function piRetry(pi: ExtensionAPI): void {
  let attempt: Stream | Skip | undefined;
  pi.on("turn_start", (_, { model }) => {
    // Virtual models could route the retry to another provider.
    attempt = model && codex(model) ? { model: model.id, sequence: -1 } : undefined;
  });
  pi.on("provider_stream_event", (event) => {
    if (attempt && typeof attempt !== "string") attempt = observe(attempt, event);
  });
  pi.on("message_end", ({ message }, ctx) => {
    if (message.role !== "assistant") return;
    const result = attempt;
    attempt = undefined;
    if (!result || !ctx.signal || ctx.signal.aborted || !codex(message)) return;
    if (message.stopReason !== "error" || message.errorMessage !== `Codex error: ${block.message}`) return;

    const skip = (reason: Skip) => {
      const diagnostic = { type: "pi-retry:skipped", timestamp: Date.now(), details: { reason } };
      return { message: { ...message, diagnostics: [...(message.diagnostics ?? []), diagnostic] } };
    };
    if (typeof result === "string") return skip(result);
    if (!("blockedId" in result)) return skip("missing-error");
    if (!ctx.model || !codex(ctx.model) || ctx.model.id !== result.model || message.model !== result.model) {
      return skip("model");
    }
    if (message.responseId !== result.blockedId) return skip("response-id");
    if (message.content.length !== 0) return skip("output");

    // Pi 1.12 classifies retries by error text. Describe the local attempt, not a server disconnect.
    return { message: { ...message, errorMessage: `${message.errorMessage} [Pi: ended without output]` } };
  });
}
