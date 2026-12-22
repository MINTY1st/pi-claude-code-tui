# pi-claude-code-tui

[![npm](https://img.shields.io/npm/v/@minty1st/pi-claude-code-tui)](https://www.npmjs.com/package/@minty1st/pi-claude-code-tui)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
![Node.js](https://img.shields.io/badge/Node.js-%3E%3D24.21-339933)
![Status: Experimental](https://img.shields.io/badge/status-experimental-orange)

An experimental [Pi](https://pi.dev) provider that runs Claude Code's interactive terminal UI in a pseudo-terminal (PTY), rather than `claude -p`.

**Why:** Headless `claude -p` has been [reported](https://github.com/anthropics/claude-code/issues/97074) to use roughly 1.8× more of the five-hour usage window per token than the interactive UI. This provider drives the interactive UI instead. It has not been measured here, and usage behavior is not guaranteed.

Pi manages conversation history, approvals, and tool execution. Claude Code handles model communication. Compatible processes are reused, with Pi's conversation restored for each model call.

## Requirements

- Node.js 24.21 or later, Pi, and Claude Code.
- On Linux and macOS: Python 3.9 or later as `python3`, with `os.forkpty`, `os.waitid`, and `os.WNOWAIT`.
- On Windows 10 1809 or later: no Python. The TUI runs in a ConPTY pseudo-console through [`@lydell/node-pty`](https://www.npmjs.com/package/@lydell/node-pty), installed as an optional dependency with prebuilt binaries.
- Tested on WSL2 with Claude Code 2.1.316 and Haiku 5.5. macOS is untested. Native Windows support is experimental: tested once on Windows 11 with Node.js 26.13.1, Claude Code 2.1.318 (winget) and Haiku 5.5, and CI checks the ConPTY path against a fake Claude Code.

## Install

```sh
pi install npm:@minty1st/pi-claude-code-tui
```

Or install the latest source from GitHub with `pi install git:github.com/MINTY1st/pi-claude-code-tui`. Use the scoped name above: the unscoped npm name `pi-claude-code-tui` belongs to an unrelated package.

Restart Pi after installation. Disable any other extension registering the same Claude Code provider.

## Usage

Authenticate Claude Code:

```sh
claude auth login
```

Run `claude` once in your working directory, complete folder trust, and exit. This extension does not approve folder trust automatically by default.

Start Pi and select **Claude Code Subscription (Experimental)** in the model picker. Use `/claude-code-status` inside Pi to check detection and authentication.

The picker uses the models available to your Claude Code account. Before discovery finishes or if it fails, the extension uses a fallback list from Claude Code 2.1.354: Default (Opus 5.6), Opus 5.6, Fable 5.2 (`fable`), Sonnet 5.6 and Haiku 5.5. Pi 1.11.0 includes pricing, context limits and tool-change support for these models. Older Pi versions may show zero cost and conservative limits for models missing from their catalog.

To try a source checkout without other extensions:

```sh
pi -ne -e /absolute/path/to/pi-claude-code-tui/src/index.ts \
  --provider claude-code --model haiku
```

## Configuration

| Environment variable | Default | Description |
|---|---|---|
| `PI_CLAUDE_CODE_TUI` | TUI enabled | `0` selects `claude -p`; errors never trigger an automatic fallback. |
| `PI_CLAUDE_CODE_TUI_TRUST` | No automatic approval | `1` approves folder trust automatically. Use only for directories you trust. |
| `PI_CLAUDE_CODE_COMMAND` | `claude` | Claude Code executable name or path. |
| `PI_CLAUDE_CODE_CONFIG_DIR` | Unset | Passed to Claude Code as `CLAUDE_CONFIG_DIR`. |
| `PI_CLAUDE_CODE_STATUS_LINE_COMMAND` | Unset | Shell command that Claude Code runs as its status line in TUI mode. Takes precedence over `PI_CLAUDE_CODE_STATUS_LINE_INHERIT`. |
| `PI_CLAUDE_CODE_STATUS_LINE_INHERIT` | Off | `1` copies the `statusLine` entry, and nothing else, from your Claude Code user `settings.json`. |
| `PI_CLAUDE_CODE_ALLOW_USAGE_CREDITS` | Not allowed | `1` accepts responses that use usage credits. |

Claude Code manages authentication. The extension does not read or copy credential files; authenticated request headers pass through a local relay.

Pi's request timeout (`retry.provider.timeoutMs`, defaulting to `httpIdleTimeoutMs`, 300 seconds) is an idle timeout: a turn fails only when nothing arrives from upstream for that long. A turn that keeps streaming, such as a long review, can run past it. The screen is not used as a sign of progress, because Claude Code's spinner redraws it every second even when the turn is stuck.

Connection failures, dropped connections and idle timeouts are reported with wording that Pi's automatic retry recognizes (`connection error`, `connection lost`, `timed out`), so Pi retries the turn even though Claude Code's own retries stay disabled (`CLAUDE_CODE_MAX_RETRIES=0`). 4xx responses, billing errors and malformed streams are reported without that wording and are not retried. A tool call outside Pi's current tool list is passed to Pi as is, and Pi answers the model with a "Tool ... not found" tool result instead of failing the turn.

### Status line (opt-in)

By default this extension starts Claude Code without your settings, so a `statusLine` command configured there does not run. Set one of the two variables above to run a status line command in the Claude Code process that this extension drives. Claude Code sends the command a JSON document on stdin, including the five-hour and seven-day plan usage (`rate_limits`), so a script can record them.

- `PI_CLAUDE_CODE_STATUS_LINE_COMMAND` runs the given command. `PI_CLAUDE_CODE_STATUS_LINE_INHERIT=1` reads `statusLine` from `settings.json` in `PI_CLAUDE_CODE_CONFIG_DIR`, `CLAUDE_CONFIG_DIR` or `~/.claude`, in that order. Only `type`, `command`, `padding`, `refreshInterval` and `hideVimModeIndicator` are copied; no other setting is read. Project and managed settings are not consulted.
- If the file is missing, is not valid JSON, or has no valid `statusLine`, the extension runs without a status line and reports no error.
- The terminal is never shown, and the extension reads it to detect the end of a turn. Use a command that prints nothing. Output containing `❯`, `esc to interrupt`, `? for shortcuts`, `← for agents` or a line like `✻ Worked for 5s` breaks that detection.
- Claude Code runs the command once after startup and about once per call, within about a second of the response. Because each call follows `/clear`, `session_id` changes on every call. `rate_limits` appears after the first response. A process that is closed right after its call (a disposable worker, or Pi exiting) may not run the command for that call.
- Claude Code runs the command only after folder trust is accepted, and only in TUI mode: `claude -p` (`PI_CLAUDE_CODE_TUI=0`) does not run status line commands.
- Changing either variable, or the inherited `statusLine`, restarts the cached Claude Code process on the next call.
- Checked with Claude Code 2.1.337 on WSL2. Not tested on Windows.

### Model-scoped weekly limit (estimate)

Only successful Fable responses in the interactive TUI can include the `claude-code.scoped-weekly-limit` diagnostic. The relay reads `anthropic-ratelimit-unified-7d_oi-utilization` and `anthropic-ratelimit-unified-7d_oi-reset` from the existing HTTP 200 response. The provider omits the diagnostic if either value is missing or invalid; it never substitutes zero. It does not attach the diagnostic to failed, refused or interrupted turns, other models, or `claude -p` responses.

The estimate is based on one comparison on one account at one point in time with Claude Code 2.1.337. Both values matched the Fable row in `/usage` within preset tolerances and were distinct from the overall weekly limit. This was not independent confirmation: the display may have used a cached value rather than a fresh server response. The headers are undocumented. Their availability, units and the models they cover may change.

The diagnostic's `timestamp` equals `details.observedAt`. Its `details` object contains:

- `v`: `1`; `window`: `7d_oi`.
- `usedFraction`: fraction used, from 0 to 1. Values over 1 through 2 are capped at 1; larger values are rejected.
- `resetsAt`: reset time in Unix seconds, rounded down, after the observation and at most eight days later.
- `observedAt`: time the relay received the headers, in Unix milliseconds.
- `responseModel`: the model from `message_start`, matching `^claude-fable-[a-z0-9.-]+$` and at most 64 characters long. It must agree with the final response model.

Pi stores this diagnostic in the session record alongside `claude-code.rate-limit`. Sharing or exporting a session includes the usage fraction, reset and observation times, and model name. There is no separate switch to disable it. This feature adds no requests, `/usage` commands, background processes or reads of credentials, settings or caches.

## Limitations

- Claude Code updates may break terminal-output detection. One live test timed out; retries passed, but the cause remains unknown.
- Pi's prompt is carried in a user message, not as system-level instructions. Complex tool schemas may be simplified; mid-conversation tool changes work only on supported models.
- Cross-provider tool-call IDs are normalized for Anthropic on outgoing replay only; saved history is unchanged.
- [Sonnet 5.6](https://platform.claude.com/docs/en/models/sonnet-5-6/migration-guide#turn-off-up-front-thinking), Opus 5.6 and Fable 5.2 require adaptive thinking. Choose `low` to reduce thinking. Forcing reasoning off returns HTTP 400, as on Opus 5.5 and Fable 5.1. Only Sonnet 5.5 uses `between_tools` for off; Sonnet 5.6 rejects both `between_tools` and `disabled`.
- Thinking text shown in Pi is an API-generated summary and may be in English regardless of the conversation language.
- Each call replays Pi's history after `/clear`, rather than resuming a native Claude Code conversation. Only the first upstream request is forwarded; additional requests in that call are rejected.
- One process is cached per session, two across the extension, with a 15-minute idle expiry. When the cache is full, a new session closes the least recently used idle process to take its place; if every cached process is busy, the new session uses a disposable worker. Concurrent requests and requests without a session ID use disposable workers.
- Cleanup covers the same process group only, not descendants escaping with `setsid`/`setpgid` or SIGKILL of the PTY helper itself.

## Documentation

- [Architecture](docs/architecture.md): request paths, the relay, and a source map
- [Turn lifecycle](docs/turn-lifecycle.md): how the end of a TUI turn is detected, timeouts, and aborts
- [Errors and retries](docs/errors-and-retries.md): response checks and which failures Pi retries
- [Worker reuse](docs/worker-reuse.md): when a Claude Code process is reused and how per-turn values are applied

## Development

From a source checkout:

```sh
npm ci
npm test
npm run check
npm pack --dry-run
```

Tests use a fake Claude Code and local upstream, not the real model service. PTY tests start real child processes and require `python3`. `tests/pty-backend.test.ts` covers the node-pty path and is the only test file run on Windows in CI.

`scripts/verify-turn-body.mts` and `scripts/verify-thinking-summaries.mts` send a few real requests through Claude Code to check behavior that the fake cannot reproduce (request bodies, beta headers, cache reads, thinking text). They use your Claude plan; run them only when changing those areas.

[The CI workflow](.github/workflows/ci.yml) runs `npm ci --ignore-scripts`, `npm test`, and `npm run check` on Node 24.22.2 for every pull request and every push to `main`.

## Publishing

An owner-pushed `vX.Y.Z` tag triggers [the publishing workflow](.github/workflows/publish.yml).
The tagged commit must be in `main`, and the tag, manifest, and lockfile versions must match.
Tests and type checks run without publishing credentials; a separate job publishes the verified tarball.
After the package is published, a third job creates the GitHub Release for the tag with generated notes; only that job has `contents: write`.
The notes list every merged pull request by title in a single section, as defined in [.github/release.yml](.github/release.yml); no labels are needed.

One-time npm setup: in this package's **Settings → Trusted Publisher**, select GitHub Actions,
set the owner and repository to this repository, and enter `publish.yml` as the workflow filename.
Allow direct publishing; leave the environment name empty. No npm token or GitHub secret is needed.
Keep repository write access limited to the owner. The workflow also checks the triggering actor,
but cannot distinguish the owner's terminal from an agent using the owner's credentials.

After merging a version update, explicitly request a release or push its tag:

```sh
git switch main
git pull --ff-only origin main
git tag vX.Y.Z
git push origin vX.Y.Z
```

Only stable versions are supported. Existing npm versions cannot be overwritten.
Do not create a release tag until the trusted publisher is configured.

## Credits and license

- [earendil-works/pi-claude-code](https://github.com/earendil-works/pi-claude-code), by Armin Ronacher — the upstream provider, conversation conversion, and relay implementation.
- [yetone/magpie](https://github.com/yetone/magpie), by yetone — reference for PTY operation, terminal queries, input settling, and readiness detection. This package uses relay-based response capture rather than magpie's JSONL/tap approach.

An unofficial fork, licensed under [MIT](LICENSE). Original copyright notices are preserved; see [third-party notices](THIRD_PARTY_NOTICES.md) for magpie's full MIT notice.
