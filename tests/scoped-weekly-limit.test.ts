import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { normalizeContext } from "@earendil-works/pi-ai";
import { CLAUDE_CODE_MODELS } from "../src/shared/model-catalog.ts";
import { streamClaudeCode } from "../src/stream.ts";
import { runTuiRequest } from "../src/tui/tui-process.ts";
import type { RunClaudeInput } from "../src/request/run-types.ts";
import { TurnRelay } from "../src/relay/turn-relay.ts";
import { scopedWeeklyDiagnostic, scopedWeeklyLimitDetails } from "../src/shared/scoped-weekly-limit.ts";
import { rateLimitFromHeaders, scopedWeeklyFromHeaders } from "../src/relay/rate-limit-headers.ts";

const fixture = readFileSync(new URL("./fixtures/scoped-weekly-limit.contract.json", import.meta.url));
const { observedAt, valid, producerCases, responseModelCases, synthetic } = JSON.parse(fixture.toString("utf8"));

test("T070 受け渡し用の合成フィクスチャは契約と同じバイト列である", () => {
  assert.equal(createHash("sha256").update(fixture).digest("hex"), "0274574e2e9192dfe1e181357d54801d977642db153b35fbaa3c0a32a0c73a19");
  assert.equal(synthetic, true);
});

test("T056 使用率とリセットの両方が有効な組だけを受け取る", () => {
  for (const { name, headers, expect } of producerCases) {
    assert.deepEqual(scopedWeeklyFromHeaders(headers, observedAt), expect ? { ...expect, observedAt } : undefined, name);
  }
});

test("T056 小数の丸めで上限を超えた使用率や期限切れのリセットを採らない", () => {
  const { headers } = valid;
  const usage = "anthropic-ratelimit-unified-7d_oi-utilization";
  const reset = "anthropic-ratelimit-unified-7d_oi-reset";
  const window = scopedWeeklyFromHeaders(headers, observedAt);
  assert.deepEqual(scopedWeeklyFromHeaders({ ...headers, [usage]: "2.00" }, observedAt), { ...window, usedFraction: 1 });
  for (const value of ["2.00000000000000001", "00", headers[usage] + ", " + headers[usage]]) {
    assert.equal(scopedWeeklyFromHeaders({ ...headers, [usage]: value }, observedAt), undefined, value);
  }
  const almostNextSecond = observedAt / 1_000 + ".99999999999";
  assert.equal(scopedWeeklyFromHeaders({ ...headers, [reset]: almostNextSecond }, observedAt), undefined);
  assert.equal(scopedWeeklyFromHeaders(headers, observedAt + 0.5), undefined);
  assert.equal(scopedWeeklyFromHeaders({ ...headers, [reset]: "0" }, -1), undefined);
});

test("T057 形式と長さが正しい Fable の応答だけに契約の 6 欄を付ける", () => {
  const window = scopedWeeklyFromHeaders(valid.headers, observedAt);
  assert.ok(window);
  for (const { name, responseModel, emitted } of responseModelCases) {
    const expected = emitted ? { ...valid.diagnostic.details, responseModel } : undefined;
    assert.deepEqual(scopedWeeklyLimitDetails(window, responseModel), expected, name);
  }
  const longest = valid.responseModel.padEnd(64, "a");
  assert.equal(scopedWeeklyLimitDetails(window, longest)?.responseModel, longest);
  assert.equal(scopedWeeklyLimitDetails(window, longest + "a"), undefined);
});

test("T058 Fable の応答でも窓がなければ値を作らない", () => {
  assert.equal(scopedWeeklyLimitDetails(undefined, valid.responseModel), undefined);
});

test("T069 課金ガード用の既存の 6 欄にモデル別の値を混ぜない", () => {
  const plan = { status: "allowed", isUsingOverage: false };
  assert.deepEqual(rateLimitFromHeaders(valid.headers), plan);
  const resetsAt = valid.headers["anthropic-ratelimit-unified-7d-reset"];
  assert.deepEqual(rateLimitFromHeaders({
    ...valid.headers,
    "anthropic-ratelimit-unified-reset": resetsAt,
    "anthropic-ratelimit-unified-representative-claim": "seven_day",
    "anthropic-ratelimit-unified-overage-status": "rejected",
    "anthropic-ratelimit-unified-overage-disabled-reason": "disabled",
  }), {
    ...plan, resetsAt: Number(resetsAt), rateLimitType: "seven_day", overageStatus: "rejected", overageDisabledReason: "disabled",
  });
});

interface Reply {
  headers: Record<string, string>;
  status?: number;
  responseModel?: string;
  deltaModel?: string;
  streamError?: boolean;
  stopReason?: string;
}

const usage = { input_tokens: 1, output_tokens: 1 };
const content = [{ type: "text", text: "ok" }];

function eventStream(reply: Reply): string {
  const message = { role: "assistant", content, usage, model: reply.responseModel };
  const delta = { stop_reason: reply.stopReason ?? "end_turn", model: reply.deltaModel };
  return [
    { type: "message_start", message },
    { type: "message_delta", delta },
    ...(reply.streamError ? [{ type: "error", error: { message: "stream error" } }] : []),
    { type: "message_stop" },
  ].map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
}

async function loopback(context: TestContext, ...replies: Reply[]) {
  const requests: string[] = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const reply = replies[requests.length];
    requests.push(body);
    response.writeHead(reply?.status ?? 200, { "content-type": "text/event-stream", ...reply?.headers });
    response.end(reply && eventStream(reply));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => { server.close(); });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

async function testRelay(context: TestContext, ...replies: Reply[]) {
  const upstream = await loopback(context, ...replies);
  const relay = new TurnRelay(upstream.url);
  const base = await relay.start();
  context.after(() => relay.close());
  const now = Date.now;
  const start = now();
  context.mock.method(Date, "now", () => observedAt + (now() - start));
  const send = async () => {
    const response = await fetch(base + "/v1/messages", { method: "POST", body: "{}" });
    await response.text();
    await relay.settled();
    return response.status;
  };
  return { relay, send };
}

test("T059 中継は HTTP 200 の応答ヘッダーを受け取った時刻と値を記録する", async (context) => {
  const { relay, send } = await testRelay(context, valid);
  const before = Date.now();
  assert.equal(await send(), 200);
  const after = Date.now();
  assert.ok(relay.scopedWeekly);
  assert.ok(before <= relay.scopedWeekly.observedAt && relay.scopedWeekly.observedAt <= after);
  const { usedFraction, resetsAt } = valid.diagnostic.details;
  assert.deepEqual(relay.scopedWeekly, { usedFraction, resetsAt, observedAt: relay.scopedWeekly.observedAt });
});

test("T060 次のターンの開始時に消し、ヘッダーがなければ前回の値を使わない", async (context) => {
  const { relay, send } = await testRelay(context, valid, { headers: {} });
  assert.equal(await send(), 200);
  assert.ok(relay.scopedWeekly);
  relay.finishTurn();
  relay.beginTurn();
  assert.equal(relay.scopedWeekly, undefined);
  assert.equal(await send(), 200);
  assert.equal(relay.scopedWeekly, undefined);
});

test("T061 HTTP 429 ではヘッダーが揃っていても値を記録しない", async (context) => {
  const { relay, send } = await testRelay(context, { ...valid, status: 429 });
  assert.equal(await send(), 429);
  assert.equal(relay.scopedWeekly, undefined);
});

test("T062 診断は契約と一致し、時刻には応答ヘッダーの観測時刻を使う", () => {
  assert.deepEqual(scopedWeeklyDiagnostic(valid.diagnostic.details), valid.diagnostic);
});

const fakeEnvironment = {
  PI_CLAUDE_CODE_COMMAND: fileURLToPath(new URL("./fixtures/fake-claude.mjs", import.meta.url)),
  PI_CLAUDE_CODE_TUI: "1",
};
const timeoutMs = 10_000;

async function tuiFixture(context: TestContext, ...replies: Reply[]) {
  const upstream = await loopback(context, ...replies);
  // 起動を待つ間は時計を進め、応答の観測中だけ合成時刻に固定する。応答が止まっても時間切れにはできるようにする。
  const now = Date.now;
  const start = now();
  context.mock.method(Date, "now", () => {
    const elapsed = now() - start;
    return observedAt + (upstream.requests.length ? Math.max(0, elapsed - timeoutMs) : elapsed);
  });
  const input: RunClaudeInput = {
    model: valid.responseModel,
    frames: [{ type: "user", message: { role: "user", content: [{ type: "text", text: "hello" }] } }],
    systemPrompt: "system",
    manifest: [],
    extraBody: {},
    env: fakeEnvironment,
    upstreamUrl: upstream.url,
    timeoutMs,
  };
  return { ...upstream, input };
}

test("T064 対話 TUI の 1 回の要求から Fable 応答の 6 欄を返す", async (context) => {
  const { input, requests } = await tuiFixture(context, valid);
  const output = await runTuiRequest({ ...input, model: "default" });
  assert.deepEqual(output.scopedWeeklyLimit, valid.diagnostic.details);
  assert.equal(output.relay.upstreamRequests, 1);
  assert.equal(requests.length, 1);
});

const planOnly = { "anthropic-ratelimit-unified-status": "allowed" };

test("T065 週枠ヘッダーがなければ本文・中継・課金情報を保ち、新しい欄を置かない", async (context) => {
  const { input } = await tuiFixture(context, { ...valid, headers: planOnly });
  const output = await runTuiRequest(input);
  assert.deepEqual(output.message.content, content);
  assert.deepEqual(output.relay, { upstreamRequests: 1, blockedRequests: 0, requestId: undefined });
  assert.deepEqual(output.rateLimit, { status: "allowed", isUsingOverage: false });
  assert.ok(!Object.hasOwn(output, "scopedWeeklyLimit"));
});

test("T066 要求が Fable でも応答モデルがなければ週枠の欄を置かない", async (context) => {
  const { input } = await tuiFixture(context, { headers: valid.headers });
  const output = await runTuiRequest(input);
  assert.ok(!Object.hasOwn(output.message, "model"));
  assert.ok(!Object.hasOwn(output, "scopedWeeklyLimit"));
});

test("T067 使用量クレジットで払った応答は週枠の欄を返す前に課金エラーになる", async (context) => {
  const headers = {
    ...valid.headers,
    "anthropic-ratelimit-unified-status": "rejected",
    "anthropic-ratelimit-unified-overage-status": "allowed",
  };
  const { input } = await tuiFixture(context, { ...valid, headers });
  await assert.rejects(runTuiRequest({
    ...input, env: { ...fakeEnvironment, PI_CLAUDE_CODE_ALLOW_USAGE_CREDITS: undefined },
  }), /^Error: Claude Code billing: .*usage credits/u);
});

for (const reply of [
  { ...valid, deltaModel: valid.responseModel + "-other" },
  { headers: valid.headers, deltaModel: valid.responseModel },
]) {
  const change = "responseModel" in reply ? "変更" : "追加";
  test(`T074 message_delta がモデルを${change}しても本文だけを従来どおり返す`, async (context) => {
    const { input } = await tuiFixture(context, reply);
    const output = await runTuiRequest(input);
    assert.deepEqual(output.message, { role: "assistant", content, usage, stop_reason: "end_turn", model: reply.deltaModel });
    assert.ok(!Object.hasOwn(output, "scopedWeeklyLimit"));
  });
}

test("T075 ストリームの error の後に完了しても成功応答に週枠を付けない", async (context) => {
  const { input } = await tuiFixture(context, { ...valid, streamError: true });
  const events: string[] = [];
  const output = await runTuiRequest({ ...input, onEvent: (event) => events.push(event.type) });
  assert.deepEqual(events.slice(-2), ["error", "message_stop"]);
  assert.equal(output.result.subtype, "success");
  assert.deepEqual(output.message.content, content);
  assert.ok(!Object.hasOwn(output, "scopedWeeklyLimit"));
});

test("T075 message_stop の処理中に中継が失敗しても成功応答に週枠を付けない", async (context) => {
  const { input } = await tuiFixture(context, valid);
  let failure: TurnRelay["failure"];
  const settled = TurnRelay.prototype.settled;
  context.mock.method(TurnRelay.prototype, "settled", async function (this: TurnRelay) {
    await settled.call(this);
    failure = this.failure;
  });
  const output = await runTuiRequest({
    ...input,
    onEvent: (event) => {
      if (event.type === "message_stop") throw new Error("fixture event failure");
    },
  });
  assert.equal(failure?.kind, "capture");
  assert.equal(output.result.subtype, "success");
  assert.deepEqual(output.message.content, content);
  assert.ok(!Object.hasOwn(output, "scopedWeeklyLimit"));
});

async function streamReply(context: TestContext, reply: Reply) {
  const { url } = await tuiFixture(context, reply);
  // streamClaudeCode は upstreamUrl を受け取らないため、中継の起動前にループバックに固定する。
  const start = TurnRelay.prototype.start;
  context.mock.method(TurnRelay.prototype, "start", function (this: TurnRelay) {
    this["upstream"].href = url;
    return start.call(this);
  });
  const model = CLAUDE_CODE_MODELS.find((item) => item.id === valid.responseModel);
  assert.ok(model);
  const transcript = normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: observedAt }] });
  const stream = streamClaudeCode(model, transcript, { env: fakeEnvironment, timeoutMs });
  for await (const event of stream) {
    if (event.type === "done" || event.type === "error") return event;
  }
  assert.fail("missing terminal event");
}

const replayAndRelay = ["claude-code.native-assistant.v1", "claude-code.turn-relay"];
const withPlan = [...replayAndRelay, "claude-code.rate-limit"];
const turnDetails = [
  { upstreamRequests: 1, blockedRequests: 0, requestId: undefined },
  { status: "allowed", isUsingOverage: false },
];

test("T062 正常な done には既存の診断の後ろに週枠を 1 つだけ付ける", async (context) => {
  const event = await streamReply(context, valid);
  assert.equal(event.type, "done");
  const diagnostics = event.message.diagnostics;
  assert.deepEqual(diagnostics?.map((item) => item.type), [...withPlan, valid.diagnostic.type]);
  assert.deepEqual(diagnostics?.slice(1, -1).map((item) => item.details), turnDetails);
  assert.deepEqual(diagnostics?.at(-1), valid.diagnostic);
});

for (const { headers, types } of [{ headers: planOnly, types: withPlan }, { headers: {}, types: replayAndRelay }]) {
  test(`T063 週枠のない done には既存の診断 ${types.length} 件だけを順に残す`, async (context) => {
    const event = await streamReply(context, { ...valid, headers });
    assert.equal(event.type, "done");
    const diagnostics = event.message.diagnostics;
    assert.deepEqual(diagnostics?.map((item) => item.type), types);
    assert.deepEqual(diagnostics?.slice(1).map((item) => item.details), turnDetails.slice(0, types.length - 1));
  });
}

test("T073 HTTP 200 でも拒否の error には既存の 3 診断だけを順に残す", async (context) => {
  const event = await streamReply(context, { ...valid, stopReason: "refusal" });
  assert.equal(event.type, "error");
  assert.equal(event.reason, "error");
  assert.equal(event.error.rawStopReason, "refusal");
  assert.deepEqual(event.error.diagnostics?.map((item) => item.type), withPlan);
});

test("T072 README は推定の根拠と限界、保存・共有範囲を説明し、構成図に実装を載せる", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const heading = "### Model-scoped weekly limit (estimate)";
  assert.ok(readme.includes(heading));
  const section = readme.split(heading)[1].split(/\n##/u)[0];
  for (const phrase of [
    /claude-code\.scoped-weekly-limit/u, /only successful Fable responses/iu, /estimate/iu,
    /one comparison/iu, /not independent/iu, /may change/iu, /omit[^.]+missing or invalid/iu,
    /Pi stores[^.]+session record/iu, /sharing or exporting[^.]+includes/iu, /not[^.]+`claude -p`/iu,
  ]) assert.match(section, phrase);
  const architecture = readFileSync(new URL("../docs/architecture.md", import.meta.url), "utf8");
  assert.match(architecture.split("## Source map")[1], /shared\/.*scoped-weekly-limit\.ts/u);
  assert.match(architecture.split("## The relay")[1].split("\n##")[0], /7d_oi/u);
});
