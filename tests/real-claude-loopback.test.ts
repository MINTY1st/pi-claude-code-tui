// 本物の claude バイナリ（インストールかつログイン済みの環境のみ実行）に対し、
// ローカルの模擬 SSE サーバーだけを上流にして外部 API 通信ゼロで複数ターン + /clear の再利用を検証する
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getClaudeStatus } from "../src/claude/claude-executable.ts";
import type { NativeContentBlock, NativeFrame } from "../src/shared/native-types.ts";
import { closeTuiProcesses, runTuiRequest } from "../src/tui/tui-process.ts";

interface LoopbackUpstream {
  url: string;
  bodies: Array<Record<string, unknown>>;
  setReply: (content: NativeContentBlock) => void;
  close: () => Promise<void>;
}

async function startLoopbackUpstream(): Promise<LoopbackUpstream> {
  const bodies: Array<Record<string, unknown>> = [];
  let nextContent: NativeContentBlock | undefined;
  let seq = 0;
  const server = http.createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    bodies.push(parsed);
    seq += 1;
    const block: NativeContentBlock = nextContent ?? { type: "text", text: `loopback-${seq}` };
    const stopReason = block.type === "tool_use" ? "tool_use" : "end_turn";
    const usage = { input_tokens: 12, output_tokens: 4, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    const events = [
      {
        type: "message_start",
        message: {
          id: `msg_loopback_${seq}`,
          type: "message",
          role: "assistant",
          model: parsed.model ?? "claude-haiku-4-5-20251001",
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage,
        },
      },
      block.type === "tool_use"
        ? { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: block.id, name: block.name, input: {} } }
        : { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      block.type === "tool_use"
        ? { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } }
        : { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: block.type === "text" ? block.text : "" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 4 } },
      { type: "message_stop" },
    ];
    response.writeHead(200, { "content-type": "text/event-stream", "request-id": `req_loopback_${seq}` });
    response.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    bodies,
    setReply: (content) => {
      nextContent = content;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function descendantSettingsPaths(): string[] {
  if (process.platform === "win32") return [];
  const rows = execFileSync("ps", ["-eo", "pid=,ppid=,args="], { encoding: "utf8" })
    .split("\n")
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/u.exec(line))
    .filter((row): row is RegExpExecArray => !!row);
  const mine = new Set([process.pid]);
  for (let grew = true; grew;) {
    grew = false;
    for (const row of rows) {
      if (mine.has(Number(row[2])) && !mine.has(Number(row[1]))) {
        mine.add(Number(row[1]));
        grew = true;
      }
    }
  }
  const paths = rows
    .filter((row) => mine.has(Number(row[1])))
    .map((row) => /--settings\s+(\S*pi-claude-code-tui-[^/\s]+\/settings\.json)/u.exec(row[3]!)?.[1])
    .filter((path): path is string => !!path);
  return [...new Set(paths)].sort();
}

test("実機の claude とローカル模擬 SSE で、外部 API 通信なしに /clear を挟む連続3ターンと tool_use 往復が同じプロセスで通る", async (context) => {
  const status = await getClaudeStatus();
  if (!status.available || !status.loggedIn) {
    context.skip("claude is not installed or not logged in");
    return;
  }

  const upstream = await startLoopbackUpstream();
  const cwd = await mkdtemp(join(tmpdir(), "real-claude-loopback-"));
  const manifest = [{ name: "echo", description: "Echo text", inputSchema: { type: "object", properties: { value: { type: "string" } } } }];
  const extraBody = {
    tools: [{ name: "mcp__pi__echo", description: "Echo text", input_schema: { type: "object", properties: { value: { type: "string" } } } }],
  };

  try {
    const frames: NativeFrame[] = [];
    let initialUserPrefix: unknown[] | undefined;
    let initialSystemMessages: unknown[] | undefined;
    const settingsPerTurn: string[][] = [];

    for (const prompt of ["turn-1", "turn-2", "turn-3"]) {
      frames.push({ type: "user", message: { role: "user", content: [{ type: "text", text: prompt }] } });
      const output = await runTuiRequest({
        model: "claude-haiku-4-5-20251001",
        cwd,
        frames: structuredClone(frames),
        systemPrompt: "loopback system prompt",
        manifest,
        extraBody,
        upstreamUrl: upstream.url,
        sessionId: "real-loopback-session",
        timeoutMs: 20_000,
        initialUserPrefix,
        initialSystemMessages,
        env: { PI_CLAUDE_CODE_TUI_TRUST: "1" },
      });
      initialUserPrefix = output.initialUserPrefix;
      initialSystemMessages = output.initialSystemMessages;
      assert.equal(output.relay.clearError, undefined, `${prompt} should reuse worker without /clear timeout`);
      assert.equal(output.relay.upstreamRequests, 1);
      frames.push({ type: "assistant", message: { role: "assistant", content: output.message.content } });
      settingsPerTurn.push(descendantSettingsPaths());
    }

    assert.equal(upstream.bodies.length, 3);
    if (process.platform !== "win32") {
      assert.equal(settingsPerTurn[0]!.length, 1);
      assert.deepEqual(settingsPerTurn[1], settingsPerTurn[0], "turn 2 must reuse the same claude process");
      assert.deepEqual(settingsPerTurn[2], settingsPerTurn[0], "turn 3 must reuse the same claude process");
    }

    // 続けて tool_use → /clear → tool_result の往復も同じプロセスで通ることを確かめる
    upstream.setReply({ type: "tool_use", id: "toolu_loopback_1", name: "mcp__pi__echo", input: { value: "ping" } });
    frames.push({ type: "user", message: { role: "user", content: [{ type: "text", text: "use echo" }] } });
    const toolTurn = await runTuiRequest({
      model: "claude-haiku-4-5-20251001",
      cwd,
      frames: structuredClone(frames),
      systemPrompt: "loopback system prompt",
      manifest,
      extraBody,
      upstreamUrl: upstream.url,
      sessionId: "real-loopback-session",
      timeoutMs: 20_000,
      initialUserPrefix,
      initialSystemMessages,
      env: { PI_CLAUDE_CODE_TUI_TRUST: "1" },
    });
    assert.equal(toolTurn.message.stop_reason, "tool_use");
    assert.equal(toolTurn.relay.clearError, undefined);

    upstream.setReply({ type: "text", text: "after-tool-ok" });
    frames.push({ type: "assistant", message: { role: "assistant", content: toolTurn.message.content } });
    frames.push({
      type: "user",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_loopback_1", content: "pong" }] },
    });
    const afterTool = await runTuiRequest({
      model: "claude-haiku-4-5-20251001",
      cwd,
      frames: structuredClone(frames),
      systemPrompt: "loopback system prompt",
      manifest,
      extraBody,
      upstreamUrl: upstream.url,
      sessionId: "real-loopback-session",
      timeoutMs: 20_000,
      initialUserPrefix,
      initialSystemMessages,
      env: { PI_CLAUDE_CODE_TUI_TRUST: "1" },
    });
    assert.deepEqual(afterTool.message.content, [{ type: "text", text: "after-tool-ok" }]);
    assert.equal(afterTool.relay.clearError, undefined);
    if (process.platform !== "win32") {
      assert.deepEqual(descendantSettingsPaths(), settingsPerTurn[0], "tool_use 往復後も同じ claude プロセスを維持する");
    }
  } finally {
    await closeTuiProcesses();
    await upstream.close();
    await rm(cwd, { recursive: true, force: true });
  }
});
