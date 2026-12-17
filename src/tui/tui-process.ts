import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { registerSessionResourceCleanup } from "@earendil-works/pi-ai";
import { guardUsageCredits } from "../shared/billing.ts";
import { scopedWeeklyLimitDetails } from "../shared/scoped-weekly-limit.ts";
import { claudeSettingsJson, processEnvironment } from "../claude/claude-spawn.ts";
import { readyClaudeCommand } from "../claude/claude-executable.ts";
import { resolveStatusLine, type ClaudeStatusLine } from "../claude/status-line.ts";
import type { RunClaudeInput, RunClaudeOutput } from "../request/run-types.ts";
import { envFlagEnabled } from "../shared/env.ts";
import type { AnthropicStreamEvent, NativeMessage, NativeResult } from "../shared/native-types.ts";
import { TuiSession } from "./pty-session.ts";
import { initialContext, replaceTranscript } from "./tui-transcript.ts";
import { capturedMessage, completeUsage } from "../relay/response-checks.ts";
import { TurnRelay } from "../relay/turn-relay.ts";
import { abortTuiRequests, trackTuiRequest } from "./tui-lifecycle.ts";
import { applyTurnBody, launchIdentity, turnBodyOf } from "./turn-body.ts";

export const TUI_MODE_ENV = "PI_CLAUDE_CODE_TUI";
export const TUI_TRUST_ENV = "PI_CLAUDE_CODE_TUI_TRUST";

// 貼る文は relay が Pi の会話に差し替えるので、1回分のリクエストを起こすきっかけでしかない
const TRIGGER = "continue";
const DEFAULT_TIMEOUT_MS = 180_000;
const CLEAR_TIMEOUT_MS = 15_000;
// 起動に2〜7秒かかるため、-p 版（5分）より長く残す
const IDLE_LIFETIME_MS = 15 * 60 * 1_000;
const MAX_CACHED = 2;
// 親が Claude Code や SDK だとこれらが引き継がれ、entrypoint が cli でなくなるか、セッションの記録が混ざる
const PARENT_SESSION_VARIABLES = ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_SESSION_ATTENDED", "CLAUDE_CODE_EXECPATH", "CLAUDE_PID"];
const INERT_MCP_PATH = fileURLToPath(new URL("../claude/inert-mcp.mjs", import.meta.url));

/** 既定は対話 TUI。PI_CLAUDE_CODE_TUI=0 で従来の claude -p に戻す */
export function tuiModeEnabled(env: Record<string, string | undefined>): boolean {
  return env[TUI_MODE_ENV] !== "0";
}

export function tuiArgs(input: { model: string; mcpConfig: string; settingsPath: string }): string[] {
  return [
    "--model", input.model,
    "--tools", "",
    "--settings", input.settingsPath,
    "--setting-sources", "",
    "--strict-mcp-config",
    "--mcp-config", input.mcpConfig,
    "--allowedTools", "mcp__pi",
    "--permission-mode", "default",
  ];
}

export function tuiEnvironment(env: Record<string, string | undefined>): Record<string, string> {
  const output: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && !PARENT_SESSION_VARIABLES.includes(key)) output[key] = value;
  }
  return output;
}

function fingerprint(input: RunClaudeInput, env: Record<string, string>, statusLine?: ClaudeStatusLine): string {
  const launch = launchIdentity(input.extraBody);
  const material = { cwd: resolve(input.cwd ?? process.cwd()), env, extraBody: launch.body, turnBodyKeys: launch.turnKeys, manifest: input.manifest, model: input.model, systemPrompt: input.systemPrompt, timeoutMs: input.timeoutMs, upstreamUrl: input.upstreamUrl, statusLine };
  return createHash("sha256").update(JSON.stringify(material)).digest("hex");
}

function assertCompleteCapture(relay: TurnRelay): NativeMessage {
  if (!relay.used) throw new Error("Claude Code's interactive mode sent no request for the turn");
  return capturedMessage(relay);
}

async function waitWithSignal(promise: Promise<void> | undefined, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  if (!promise) return;
  if (!signal) {
    await promise;
    return;
  }
  const { promise: aborted, reject } = Promise.withResolvers<never>();
  const onAbort = () => reject(signal.reason ?? new DOMException("The operation was aborted", "AbortError"));
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    await Promise.race([promise, aborted]);
    signal.throwIfAborted();
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

class TuiWorker {
  busy = false;
  lastUsed = Date.now();
  private pendingClear?: Promise<void>;
  private clearFailure?: Error;
  private broken = false;
  private expiryTimer?: NodeJS.Timeout;
  private closing?: Promise<void>;

  private constructor(readonly fingerprint: string, private readonly root: string, private readonly relay: TurnRelay, private readonly session: TuiSession) {}

  static async create(input: RunClaudeInput, env: Record<string, string>, print: string, statusLine?: ClaudeStatusLine): Promise<TuiWorker> {
    const command = await readyClaudeCommand({ ...process.env, ...input.env }, input.signal);
    const root = await mkdtemp(join(tmpdir(), "pi-claude-code-tui-"));
    const relay = new TurnRelay(input.upstreamUrl ?? "https://api.anthropic.com");
    let session: TuiSession | undefined;
    try {
      const paths = { tools: join(root, "tools.json"), settings: join(root, "settings.json"), listed: join(root, "listed") };
      // output_config と context_management も起動したターンの値で残す。effort が無いと Claude Code が anthropic-beta に
      // effort-2025-11-24 を足すため。以降のターンの値は relay が本文に書き直す（turn-body.ts）
      await Promise.all([
        writeFile(paths.tools, JSON.stringify(input.manifest), "utf8"),
        writeFile(paths.settings, claudeSettingsJson(input.extraBody, statusLine), "utf8"),
      ]);
      const mcpConfig = JSON.stringify({ mcpServers: { pi: { command: process.execPath, args: [INERT_MCP_PATH, paths.tools, paths.listed] } } });
      session = TuiSession.start({
        command,
        args: tuiArgs({ model: input.model, mcpConfig, settingsPath: paths.settings }),
        cwd: input.cwd ?? process.cwd(),
        env: tuiEnvironment({ ...env, ANTHROPIC_BASE_URL: await relay.start() }),
        listedMarker: paths.listed,
        trustFolder: envFlagEnabled(env[TUI_TRUST_ENV]),
        readyTimeoutMs: input.timeoutMs,
      });
      await session.ready(input.signal);
      return new TuiWorker(print, root, relay, session);
    } catch (error) {
      await session?.close();
      await relay.close();
      await rm(root, { recursive: true, force: true });
      throw error;
    }
  }

  release(sessionId: string): void {
    this.busy = false;
    if (this.closing || this.broken) return;
    // 次のターンまでに TUI 側の履歴を空にしておく（Pi がツールを実行している間に済ませる）
    this.pendingClear = this.session.clear(CLEAR_TIMEOUT_MS).catch((error: unknown) => {
      this.clearFailure = error instanceof Error ? error : new Error(String(error));
      this.broken = true;
    });
    this.expiryTimer = setTimeout(() => {
      if (workers.get(sessionId) === this) workers.delete(sessionId);
      void this.close().catch(() => undefined);
    }, IDLE_LIFETIME_MS);
    this.expiryTimer.unref();
  }

  reserve(): void {
    clearTimeout(this.expiryTimer);
    this.busy = true;
  }

  matches(print: string): boolean {
    return this.fingerprint === print && Date.now() - this.lastUsed < IDLE_LIFETIME_MS;
  }

  usable(print: string): boolean {
    return !this.busy && !this.broken && this.session.isAlive() && this.matches(print);
  }

  lastClearFailure(): Error | undefined {
    return this.clearFailure;
  }

  async finishClear(signal?: AbortSignal): Promise<boolean> {
    await waitWithSignal(this.pendingClear, signal);
    return !this.broken && this.session.isAlive();
  }

  async run(input: RunClaudeInput): Promise<RunClaudeOutput> {
    input.signal?.throwIfAborted();
    await waitWithSignal(this.pendingClear, input.signal);
    if (this.clearFailure) throw this.clearFailure;
    if (this.broken) throw new Error("Claude Code's interactive mode did not come back from /clear");
    const deliver = (event: AnthropicStreamEvent) => input.onEvent?.(event);
    const pinned = { userPrefix: input.initialUserPrefix, systemMessages: input.initialSystemMessages };
    const turnBody = turnBodyOf(input.extraBody);
    this.relay.beginTurn(deliver, (body) => applyTurnBody(replaceTranscript(body, input.frames, input.systemPrompt, input.nativeSystemInjections, pinned), turnBody), input.betas);
    const abort = () => void this.close();
    input.signal?.addEventListener("abort", abort, { once: true });
    try {
      await this.session.submit(TRIGGER);
      await this.session.waitIdle(input.timeoutMs ?? DEFAULT_TIMEOUT_MS, () => this.relay.lastActivityAt, () => this.relay.capture.complete);
      await this.relay.settled();
      input.signal?.throwIfAborted();
      return this.output(input);
    } finally {
      input.signal?.removeEventListener("abort", abort);
      this.relay.finishTurn();
      this.lastUsed = Date.now();
    }
  }

  private output(input: RunClaudeInput): RunClaudeOutput {
    const message = assertCompleteCapture(this.relay);
    const usage = completeUsage(message.usage);
    const rateLimit = this.relay.rateLimit;
    guardUsageCredits(rateLimit, { ...process.env, ...input.env });
    const { startModel, error } = this.relay.capture;
    const scopedWeeklyLimit = !error && !this.relay.failure && startModel === message.model
      ? scopedWeeklyLimitDetails(this.relay.scopedWeekly, startModel)
      : undefined;
    const result: NativeResult = { type: "result", subtype: "success", is_error: false, num_turns: 1, usage };
    const initial = this.relay.originalRequestBody ? initialContext(this.relay.originalRequestBody) : undefined;
    return {
      message,
      result,
      usage,
      exitCode: 0,
      relay: { upstreamRequests: Number(this.relay.used), blockedRequests: this.relay.denied, requestId: this.relay.requestId },
      initialUserPrefix: input.initialUserPrefix ?? initial?.userPrefix,
      initialSystemMessages: input.initialSystemMessages ?? initial?.systemMessages,
      rateLimit,
      ...(scopedWeeklyLimit ? { scopedWeeklyLimit } : {}),
    };
  }

  close(): Promise<void> {
    return this.closing ??= this.dispose();
  }

  private async dispose(): Promise<void> {
    clearTimeout(this.expiryTimer);
    this.broken = true;
    this.relay.abort();
    await this.session.close();
    await this.relay.close();
    await rm(this.root, { recursive: true, force: true });
  }
}

const workers = new Map<string, TuiWorker>();

/** 使用中でない worker のうち最後に使ったのが最も古いもののセッション ID。同じ時刻なら Map に先に入ったもの */
export function oldestIdleSession(entries: Iterable<[string, { busy: boolean; lastUsed: number }]>): string | undefined {
  let oldest: { sessionId: string; lastUsed: number } | undefined;
  for (const [sessionId, worker] of entries) {
    if (!worker.busy && (!oldest || worker.lastUsed < oldest.lastUsed)) oldest = { sessionId, lastUsed: worker.lastUsed };
  }
  return oldest?.sessionId;
}

/** 空きが無ければ使用中でない古い worker から Map を外す。閉じるのは呼び出し側に任せる */
function makeRoom(): { room: boolean; evicted: TuiWorker[] } {
  const evicted: TuiWorker[] = [];
  while (workers.size >= MAX_CACHED) {
    const victim = oldestIdleSession(workers);
    if (victim === undefined) break;
    evicted.push(workers.get(victim)!);
    workers.delete(victim);
  }
  return { room: workers.size < MAX_CACHED, evicted };
}

async function acquire(
  input: RunClaudeInput,
  env: Record<string, string>,
  statusLine?: ClaudeStatusLine,
): Promise<{ worker: TuiWorker; retained: boolean; clearFailure?: Error }> {
  const print = fingerprint(input, env, statusLine);
  let clearFailure: Error | undefined;
  const cached = input.sessionId ? workers.get(input.sessionId) : undefined;
  if (cached && !cached.busy) {
    if (cached.usable(print)) {
      cached.reserve();
      try {
        if (await cached.finishClear(input.signal)) return { worker: cached, retained: true };
      } catch (error) {
        if (workers.get(input.sessionId!) === cached) workers.delete(input.sessionId!);
        await cached.close();
        throw error;
      }
    }
    if (cached.matches(print)) clearFailure = cached.lastClearFailure();
    if (workers.get(input.sessionId!) === cached) workers.delete(input.sessionId!);
    await cached.close();
  }
  let worker: TuiWorker;
  try {
    worker = await TuiWorker.create(input, env, print, statusLine);
  } catch (error) {
    if (clearFailure && !input.signal?.aborted && !(error instanceof Error && error.name === "AbortError")) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`${detail} (previous worker /clear failed: ${clearFailure.message})`, { cause: error });
    }
    throw error;
  }
  worker.reserve();
  // 並行したリクエストや Pi のセッション ID が無いリクエストは、使い捨てのプロセスで受ける
  if (!input.sessionId || workers.has(input.sessionId)) return { worker, retained: false, clearFailure };
  // 空きの判定と登録は create の後に await を挟まず行う。前に行うと、起動を待つ間に並行した acquire が同じ空きを数える
  const { room, evicted } = makeRoom();
  if (room) workers.set(input.sessionId, worker);
  await Promise.all(evicted.map((old) => old.close().catch(() => undefined)));
  return { worker, retained: room, clearFailure };
}

export function runTuiRequest(input: RunClaudeInput): Promise<RunClaudeOutput> {
  return trackTuiRequest(input.sessionId, input.signal, (signal) => runTrackedRequest({ ...input, signal }));
}

async function runTrackedRequest(input: RunClaudeInput): Promise<RunClaudeOutput> {
  input.signal?.throwIfAborted();
  const env = processEnvironment(input.env, input.extraBody);
  const statusLine = await resolveStatusLine(env);
  const { worker, retained, clearFailure } = await acquire(input, env, statusLine);
  try {
    const output = await worker.run(input);
    if (clearFailure) output.relay.clearError = clearFailure.message;
    if (retained) worker.release(input.sessionId!);
    else await worker.close();
    return output;
  } catch (error) {
    if (input.sessionId && workers.get(input.sessionId) === worker) workers.delete(input.sessionId);
    await worker.close();
    throw error;
  }
}

export async function closeTuiProcesses(sessionId?: string): Promise<void> {
  const pending = abortTuiRequests(sessionId);
  const targets = sessionId ? [workers.get(sessionId)].filter((worker): worker is TuiWorker => !!worker) : [...workers.values()];
  if (sessionId) workers.delete(sessionId);
  else workers.clear();
  await Promise.allSettled(targets.map((worker) => worker.close()));
  await pending;
}

registerSessionResourceCleanup((sessionId) => {
  void closeTuiProcesses(sessionId);
});
