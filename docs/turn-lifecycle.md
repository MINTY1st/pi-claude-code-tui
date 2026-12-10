# Turn lifecycle (interactive TUI)

This describes how one Pi call runs through the interactive TUI path (`src/tui/tui-process.ts`, `src/tui/pty-session.ts`, `src/tui/tui-screen.ts`).

## Steps

1. **Acquire a worker** — reuse the session's cached Claude Code process if it is compatible, otherwise start one (see [Worker reuse](worker-reuse.md)).
2. **Begin the turn** — the relay is told how to rewrite the next request: replace the transcript with Pi's frames and write the per-turn values.
3. **Submit** — `continue` is pasted into the TUI. Its only purpose is to make Claude Code send one request.
4. **Wait for the end of the turn** — `waitIdle` watches the screen (see below).
5. **Collect the result** — the response captured by the relay is checked and returned to Pi (see [Errors and retries](errors-and-retries.md)).
6. **Clear** — when the worker is retained, `/clear` is sent in the background so the TUI's own history is empty before the next turn. `clearFinished` accepts any of four signals drawn after the last busy hint: a redrawn empty prompt (`❯`), the footer hint `? for shortcuts`, the footer hint `← for agents` (not as part of `esc to interrupt · ← for agents`), or, in the raw PTY output, the redraw of an empty input field (`ESC[7m`, a space, `ESC[27m`, `ESC[K`). Claude Code 2.1.337's Ink differential renderer keeps the existing `❯` cell and only redraws the cleared input tail and the footer. With a `statusLine` configured, the footer drops `? for shortcuts` and shows only `← for agents`, which disappears a few seconds after a turn ends; a later `/clear` then redraws no text at all, so the raw empty-input redraw is the signal that remains. When the next turn acquires the cached worker, it waits for the pending `/clear`; if `/clear` failed, the broken worker is closed and replaced with a fresh one, and the `/clear` failure message is recorded in `relay.clearError` (or appended if starting the replacement also fails).

## Detecting the end of a turn

The screen is read without a terminal emulator: ANSI escapes are removed from the PTY output and the remaining text is matched.

### Primary: the turn-done line

`turnFinished` succeeds when a turn-done line such as the following is followed by the input prompt (`❯`), with no busy indicator after it:

- `✻ Worked for 12s` (minutes and hours too)
- `✻ Crunched for 5m 12s · done 12:12 AM`
- `✻ Crunched for done 12:12 AM` (observed when incremental redraw dropped the duration)

### Fallback: response complete and prompt idle

Sometimes the turn-done line is never seen even though the prompt is drawn. In that case the turn also ends when both of these hold continuously for 3,000 ms (`promptFallbackMs`):

- the relay has received the complete upstream response (`relay.capture.complete`: HTTP 200, `message_stop`, a `stop_reason`, and no unfinished tool arguments), and
- the last prompt on screen is drawn after the last `esc to interrupt` hint (`promptAfterBusy`).

The screen condition alone is not enough: a freshly pasted prompt, or a prompt redrawn below a busy line, also matches it. Combining it with the relay state avoids ending a turn that is still streaming.

```mermaid
flowchart TD
    A[Strip ANSI from PTY output] --> B{turnFinished}
    B -->|yes| E[Turn finished]
    B -->|no| C{capture complete and promptAfterBusy}
    C -->|no| R[Reset the hold timer] --> T{Past the deadline}
    C -->|yes| D{Held for 3,000 ms}
    D -->|yes| E
    D -->|no| T
    T -->|yes| X[Fail: timed out]
    T -->|no| W[Wait 50 ms] --> A
```

## Timeouts

The deadline is `max(turn start, last upstream activity) + timeoutMs`. `timeoutMs` comes from Pi (`retry.provider.timeoutMs`, which defaults to `httpIdleTimeoutMs`, 300 seconds). Because the deadline moves with upstream activity, a long turn that keeps streaming is not cut off. Screen redraws do not count as activity, since the spinner redraws every second even when a turn is stuck. The fallback never extends the deadline.

A timeout is reported as a transient failure that Pi can retry.

## Aborts

When Pi aborts a call, or the session is cleaned up while a call is running, the worker is closed and the call is recorded with `stopReason: "aborted"` rather than `"error"`. An error is treated as an abort when the call's signal is aborted or the error's name is `AbortError`.

## Known gaps

- The time pattern in the turn-done line has no end boundary, so `done 12:123` also matches.
- A spinner message that looks like a turn-done line, combined with a busy hint lost to incremental redraw, could be misread as the end of a turn.
- Claude Code updates may change what the screen looks like.
