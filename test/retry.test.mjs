// Real Pi, isolated home, synthetic credentials and a loopback Responses endpoint.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { zstdDecompressSync } from "node:zlib";
import { WebSocketServer } from "ws";

const pkg = join(import.meta.dirname, "..");
const error = { type: "invalid_request_error", code: "invalid_request_error", param: null, message: "Request blocked." };
const metadata = id => ({ type: "response.metadata", response_id: id, sequence_number: 2, metadata: { example: "value" } });
const fail = id => ({ type: "error", response_id: id, sequence_number: 3, error });
const plain = "Codex error: Request blocked.";
const marked = `${plain} [Pi: ended without output]`;
const read = { type: "function_call", id: "fc_1", call_id: "call_1", name: "read", arguments: '{"path":"numbers.txt"}' };
const answer = { type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text: "4" }] };
const jsonl = text => text.trim().split("\n").map(line => JSON.parse(line));

async function run(t, steps, { transport = "sse", ...retry } = {}) {
  const home = mkdtempSync(join(tmpdir(), "pi-retry-"));
  const requests = [];
  function respond(body, emit) {
    requests.push(JSON.parse(body));
    const id = `resp_${requests.length}`;
    const step = steps.shift() ?? answer;
    const response = { id, status: "in_progress", error: null, output: [] };
    emit({ type: "response.created", sequence_number: 0, response });
    emit({ type: "response.in_progress", sequence_number: 1, response });
    if (typeof step === "function") {
      for (const frame of [step(id)].flat()) emit(frame);
    } else {
      emit({ type: "response.output_item.done", output_index: 0, item: step });
      emit({ type: "response.completed", response: { id, status: "completed", output: [step] } });
    }
  }
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    res.writeHead(200, { "content-type": "text/event-stream" });
    respond(req.headers["content-encoding"] === "zstd" ? zstdDecompressSync(body) : body,
      frame => res.write(`data: ${JSON.stringify(frame)}\n\n`));
    res.end();
  });
  const ws = new WebSocketServer({ server });
  ws.on("connection", client => {
    client.on("message", body => {
      const send = frame => client.send(JSON.stringify(frame));
      send({ type: "codex.rate_limits" });
      send({ type: "codex.response.metadata", headers: { "x-example": "value" } });
      respond(body, send);
    });
  });
  t.after(() => {
    for (const client of ws.clients) client.terminate();
    ws.close();
    server.close();
    server.closeAllConnections();
    rmSync(home, { recursive: true, force: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  const save = (file, value) => writeFileSync(join(home, file), JSON.stringify(value));
  const claims = { "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } };
  const access = `fixture.${Buffer.from(JSON.stringify(claims)).toString("base64")}.local`;
  save("auth.json", { "openai-codex": { type: "oauth", access, refresh: "unused", expires: Date.now() + 3600000 } });
  save("models.json", { providers: { "openai-codex": { baseUrl: `http://127.0.0.1:${server.address().port}` } } });
  save("settings.json", { packages: [pkg], transport, retry: { baseDelayMs: 10, ...retry } });
  writeFileSync(join(home, "numbers.txt"), "2, 4, 6");
  const journal = join(home, "session.jsonl");
  const result = promisify(execFile)("pi", [
    "--offline", "--agent-dir", home, "--no-approve", "--no-context-files", "--no-skills", "--no-prompt-templates",
    "--no-mcp", "--tools", "read", "--session", journal, "--mode", "json",
    "--model", "openai-codex/gpt-6.3-astra", "Read numbers.txt and calculate the mean.",
  ], { env: { HOME: home, PATH: process.env.PATH }, cwd: home, timeout: 15000 });
  result.child.stdin.end();
  const { stdout } = await result;
  const events = jsonl(stdout);
  const attempts = events.filter(e => e.type === "auto_retry_start").map(e => e.attempt);
  const entries = jsonl(readFileSync(journal, "utf8"));
  assert.equal(entries.some(e => e.type === "custom"), false);
  const messages = entries.filter(e => e.type === "message" && e.message.role === "assistant");
  const edits = entries.filter(e => e.type === "context_edit");
  assert.deepEqual(edits.map(e => [e.targetId, e.replacement]),
    messages.filter(e => e.message.stopReason === "error").slice(0, attempts.length).map(e => [e.id, null]));
  return { requests, events, attempts, messages: messages.map(e => e.message), last: messages.at(-1).message };
}

test("reuses the tool result without repeating the tool or injecting a prompt", async t => {
  const { requests, events, attempts, messages, last } = await run(t, [read, fail, answer]);
  assert.deepEqual(attempts, [1]);
  assert.equal(requests.length, 3);
  assert.equal(requests[1].input.at(-1).output, "2, 4, 6");
  assert.deepEqual(requests[2], requests[1]);
  assert.equal(events.filter(e => e.type === "tool_execution_start").length, 1);
  assert.equal(messages[1].errorMessage, marked);
  assert.equal(last.content[0].text, "4");
});

test("retries a WebSocket tool continuation with both Codex headers and numbered response metadata", async t => {
  const blocked = id => [metadata(id), fail(id)];
  const { requests, attempts, events, messages, last } = await run(t, [read, blocked, answer], { transport: "auto" });
  assert.deepEqual(attempts, [1]);
  assert.deepEqual(requests.map(r => r.type), Array(3).fill("response.create"));
  assert.equal(requests[1].previous_response_id, "resp_1");
  assert.equal(requests[2].input.at(-1).output, "2, 4, 6");
  assert.equal(events.filter(e => e.type === "tool_execution_start").length, 1);
  assert.equal(messages[1].errorMessage, marked);
  assert.equal(last.content[0].text, "4");
});

test("stops at Pi's budget even though the last failure still matches", async t => {
  const { requests, attempts, last } = await run(t, [fail, fail, fail, fail]);
  assert.deepEqual(attempts, [1, 2, 3]);
  assert.equal(requests.length, 4);
  assert.equal(last.errorMessage, marked);
});

test("shares the configured budget with Pi's ordinary retries", async t => {
  const busy = id => ({ ...fail(id), error: { message: "server_busy" } });
  const { requests, attempts, last } = await run(t, [busy, fail, fail], { maxRetries: 2 });
  assert.deepEqual(attempts, [1, 2]);
  assert.equal(requests.length, 3);
  assert.equal(last.errorMessage, marked);
});

test("does not retry when Pi retries are disabled", async t => {
  const { requests, attempts, last } = await run(t, [fail], { enabled: false });
  assert.deepEqual(attempts, []);
  assert.equal(requests.length, 1);
  assert.equal(last.errorMessage, marked);
});

function assertUnmarked(message) {
  assert.equal(message.errorMessage, plain);
  assert.equal(message.diagnostics, undefined);
}

// Pi reconnects internally, without starting another agent turn or spending its retry budget.
const missing = { code: "previous_response_not_found" };
const lostResponse = (id, fields = {}) => ({
  type: "response.failed",
  response: { id, status: "failed", error: missing, output: [], ...fields },
});
for (const [label, lost, expectedAttempts] of [
  ["empty snapshot", lostResponse, [1]],
  ["status", id => ({ ...lostResponse(id), status_code: 400 }), []],
  ["snapshot status", id => lostResponse(id, { status_code: 400 }), []],
  ["output", id => lostResponse(id, { output: [answer] }), []],
  ["conflicting snapshot ID", () => lostResponse("resp_other"), []],
  ["conflicting error ID", () => ({ type: "error", response_id: "resp_other", ...missing }), []],
  ["conflicting envelope ID", id => ({ ...lostResponse(id), response_id: "resp_other" }), []],
  ["extra rejection", id => ({ ...lostResponse(id), error: { code: "content_policy_violation" } }), []],
]) {
  test(`WebSocket restart after previous_response_not_found: ${label}`, async t => {
    const { requests, attempts, last } = await run(t, [lost, fail, answer], { transport: "auto" });
    assert.deepEqual(attempts, expectedAttempts);
    assert.deepEqual(requests.map(r => r.type), Array(2 + attempts.length).fill("response.create"));
    if (attempts.length) assert.equal(last.content[0].text, "4");
    else assertUnmarked(last);
  });
}

const policy = id => ({ ...fail(id), error: { ...error, code: "content_policy_violation" } });
for (const [label, step] of [
  ["policy code", policy],
  ["policy code after metadata", id => [metadata(id), policy(id)]],
  ["invalid prompt", id => ({ ...fail(id), error: { ...error, code: "invalid_prompt" } })],
  ["extra error details", id => ({ ...fail(id), error: { ...error, detail: "private" } })],
  ["top-level override", id => ({ ...fail(id), code: "other" })],
  ["explicit status", id => ({ ...fail(id), status: 400 })],
  ["different response", id => ({ ...fail(id), response_id: "resp_other" })],
  ["out-of-order event", id => ({ ...fail(id), sequence_number: 1 })],
  ["refusal", id => [{ type: "response.in_progress", response: { id, output: [{ type: "refusal" }] } }, fail(id)]],
  ["content filter", id => [{ type: "response.in_progress", response: { id, incomplete_details: { reason: "content_filter" } } }, fail(id)]],
  ["conflicting ID", id => [{ type: "response.in_progress", response: { id }, response_id: "other" }, fail(id)]],
  ["conflicting sequence", id => [{ type: "codex.rate_limits", sequence_number: 100 }, fail(id)]],
  ["unknown frame", id => [{ type: "unknown" }, fail(id)]],
  ["partial answer", id => [{ type: "response.output_item.done", item: answer, output_index: 0 }, fail(id)]],
]) {
  test(`stops on ${label} even after an eligible failure`, async t => {
    const { requests, attempts, last } = await run(t, [fail, step]);
    assert.deepEqual(attempts, [1]);
    assert.equal(requests.length, 2);
    assertUnmarked(last);
  });
}
