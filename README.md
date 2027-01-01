# pi-retry

Let Pi retry one empty `openai-codex` failure without asking the user to type “continue”. Pi keeps the previous tool results and shows its usual countdown:

```text
Error: Codex error: Request blocked. [Pi: ended without output]
Retrying (1/3) in 2s... (escape to cancel)
```

The text `Request blocked.` alone is **not** enough. The extension requires the [specific generic stream error](docs/decisions/0001-native-retry.md), a matching response ID and no output. It does not mark explicit policy codes, error statuses, partial answers or virtual model selections. A match does not establish why the server rejected the request or guarantee that another attempt will work.

## Install

Tested with Pi 1.12.0 and Node.js 24. No build or runtime dependencies.

```sh
pi install git:github.com/mountain-afloat/pi-retry
```

Alternatively, run `pi install .` from a local checkout. Use one installation, not both. Start a new Pi process. To uninstall, use `pi remove` with the same source.

## Controls

- Pi's `retry` settings apply. The defaults are three retries after 2, 4 and 8 seconds, shared with other transient errors. The annotation means the attempt matched, not that Pi sent a retry.
- Escape cancels the **countdown**. It does not discard queued work. A follow-up or a subagent reply can start another request. Pi also honors steering and model changes during the wait.
- If a direct Codex turn ends with the same error text but fails a check, look for `pi-retry:skipped` in the assistant message's `diagnostics` in the Pi session file. It records a local check name, not a server explanation. The extension keeps no separate log.

## Verify

```sh
npm ci --ignore-scripts
npm run check
npm test
```

`npm test` uses the pinned Pi development dependency. After installing the dev dependencies, run `node --test` directly to check the `pi` on your `PATH` instead. Tests use synthetic events and a loopback Responses server (WebSocket and SSE), not a model account.
