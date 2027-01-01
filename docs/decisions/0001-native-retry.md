# 0001 — Classify one empty failure; let Pi own recovery

Status: Accepted

## Premises

Pi 1.12.0 stops reading the Codex stream at an `error` event. Its final error text discards distinctions between a generic error and explicit rejections. In loopback tests Codex CLI 0.180.0 reconnected when the following [reported event](https://github.com/openai/codex/issues/67815#issuecomment-7941694987) was followed by an incomplete stream:

```json
{"type":"error","error":{"message":"Request blocked.","type":"invalid_request_error","param":null,"code":"invalid_request_error"},"response_id":"resp_test","sequence_number":3}
```

The CLI retried the incomplete stream, not the message. Pi cannot see what followed the event. We approximate that outcome for one narrow case; we cannot infer a backend cause.

## Decision

Observe `provider_stream_event` read-only. Track one direct Codex turn from `turn_start` to the assistant's `message_end`. Require an empty `response.created`, matching optional `response.in_progress` snapshots, and the exact event above with the same ID and an increasing sequence number. Unknown events, output, conflicting IDs or explicit error details disqualify the attempt.

Permit `codex.rate_limits` and distinguish two metadata events observed in live Codex streams:

- `codex.response.metadata` precedes `response.created`. Require exactly `type` and a `headers` object. It neither starts a response nor advances the sequence.
- `response.metadata` belongs to an open response. Require exactly `type`, the matching `response_id`, the next `sequence_number` and a `metadata` object. Advance the sequence so a subsequent error cannot reuse that number. Reject direct error, status, output, refusal or incomplete fields in the object. Only the envelope was observed; the metadata values are not evidence of a transient failure.

Pi can restart a WebSocket request inside the same turn after `previous_response_not_found` or a pre-response `websocket_connection_limit_reached`. An empty, statusless control error resets the expected ID and sequence; it cannot qualify on its own. Check for error status and snapshot output **before** resetting: Pi may reconnect even when a failed snapshot contains output that never reached the assistant message.

Require the same selected model, an active signal and an empty assistant error with that ID and text. If any check fails, stop tracking the turn and leave the message untouched. Do not log stream events or exclusion reasons.

Pi 1.12 has no public retry-classification hook. Its [classifier](https://github.com/earendil-works/pi/blob/v1.12.0/packages/ai/src/utils/retry.ts) recognizes `ended without` in the finalized error text. Append `[Pi: ended without output]` to describe the local attempt, not a transport failure. Use a typed classification hook instead if Pi gains one.

## Constraints

No second timer, counter, model call, user message or tool replay. Pi owns backoff, cancellation, routing and context edits. It removes the failed attempt from subsequent model context before waiting, retaining it in raw history. Neither that edit nor the annotation proves a retry was sent. Test actual request counts, tool executions and journal edits with the real CLI. Recheck the text classifier on Pi upgrades.
