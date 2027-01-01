// Drive the public hooks directly for model changes, cancellation and contradictory streams.
import assert from "node:assert/strict";
import test from "node:test";
import piRetry from "../index.ts";

const source = { provider: "openai-codex", api: "openai-codex-responses" };
const model = { ...source, id: "direct" };
const created = { type: "response.created", response: { id: "a" }, sequence_number: 0 };
const failure = {
  type: "error", response_id: "a", sequence_number: 1,
  error: { code: "invalid_request_error", type: "invalid_request_error", param: null, message: "Request blocked." },
};
const plain = "Codex error: Request blocked.";
const marked = `${plain} [Pi: ended without output]`;

function turn(frames, { selected = model, final = model, signal = new AbortController().signal, ...overrides } = {}) {
  const hooks = {};
  piRetry({ on: (name, handler) => { hooks[name] = handler; } });
  hooks.turn_start({}, { model: selected });
  for (const data of frames) hooks.provider_stream_event({ ...source, model: model.id, data });
  const message = {
    ...source, role: "assistant", model: model.id, responseId: "a", content: [],
    stopReason: "error", errorMessage: plain, diagnostics: [{ type: "existing", timestamp: 1 }], ...overrides,
  };
  const original = structuredClone(message);
  const replacement = hooks.message_end({ message }, { model: final, signal });
  assert.deepEqual(message, original);
  if (replacement === undefined) return message.errorMessage;
  assert.deepEqual(replacement, { message: { ...original, errorMessage: marked } });
  return replacement.message.errorMessage;
}

test("only a header envelope before response.created counts as Codex metadata", () => {
  const metadata = { type: "codex.response.metadata", headers: { "x-example": "value" } };
  assert.equal(turn([metadata, created, failure]), marked);
  assert.equal(turn([metadata, failure]), plain);
  assert.equal(turn([created, metadata, failure]), plain);
  const limits = { type: "codex.rate_limits", sequence_number: 5 };
  assert.equal(turn([limits, metadata, created, failure]), plain);
  const frames = [{ ...created, sequence_number: 1 }, { ...failure, sequence_number: 2 }];
  for (const extra of [{ headers: null }, { sequence_number: 0 }, { status: 400 }, { error: failure.error }, { output: [{}] }]) {
    assert.equal(turn([{ ...metadata, ...extra }, ...frames]), plain);
  }
});

test("response.metadata must belong to the open response and advance its sequence", () => {
  const metadata = { type: "response.metadata", response_id: "a", sequence_number: 1, metadata: {} };
  const end = { ...failure, sequence_number: 3 };
  assert.equal(turn([created, metadata, end]), marked);
  assert.equal(turn([metadata, created, end]), plain);
  assert.equal(turn([created, metadata, failure]), plain);
  assert.equal(turn([created, metadata, metadata, end]), plain);
  const { response_id, ...withoutId } = metadata;
  assert.equal(turn([created, { ...withoutId, id: response_id }, end]), plain);
  for (const patch of [
    { response_id: "other" }, { sequence_number: undefined }, { sequence_number: 0 }, { sequence_number: 2 },
    { metadata: null }, { metadata: [] }, { status: 400 }, { error: failure.error }, { output: [{}] }, { extra: true },
  ]) {
    assert.equal(turn([created, { ...metadata, ...patch }, end]), plain, JSON.stringify(patch));
  }
  for (const fields of [
    { error: { code: "invalid_prompt" } }, { code: "content_policy_violation" }, { status: 400 }, { status_code: 400 },
    { output: [{}] }, { incomplete_details: { reason: "content_filter" } }, { refusal: "declined" },
  ]) {
    assert.equal(turn([created, { ...metadata, metadata: fields }, end]), plain, JSON.stringify(fields));
  }
});

test("a native WebSocket restart needs independent evidence from the new stream", () => {
  const lost = { type: "error", code: "previous_response_not_found" };
  const limit = { type: "response.failed", response: { error: { code: "websocket_connection_limit_reached" } } };
  assert.equal(turn([created, lost, failure]), plain);
  assert.equal(turn([created, lost, created, failure]), marked);
  assert.equal(turn([created, { ...lost, error: { code: "invalid_prompt" } }, created, failure]), plain);
  assert.equal(turn([created, { ...lost, error: { status: 400 } }, created, failure]), plain);
  assert.equal(turn([limit, created, { type: "codex.rate_limits" }, failure]), marked);
  assert.equal(turn([created, limit, created, failure]), plain);
  assert.equal(turn([created, failure, created]), plain);
});

test("the final message, live signal and direct selection must agree with the stream", () => {
  const frames = [created, failure];
  assert.equal(turn(frames), marked);
  assert.equal(turn(frames, { selected: { ...model, provider: "virtual" } }), plain);
  assert.equal(turn(frames, { final: { ...model, id: "another" } }), plain);
  assert.equal(turn(frames, { signal: AbortSignal.abort() }), plain);
  assert.equal(turn(frames, { stopReason: "aborted" }), plain);
  assert.equal(turn(frames, { responseId: "other" }), plain);
  assert.equal(turn(frames, { errorMessage: "Different final error" }), "Different final error");
  assert.equal(turn(frames, { content: [{ type: "text", text: "partial" }] }), plain);
  assert.equal(turn([created]), plain);
});
