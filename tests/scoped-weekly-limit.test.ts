import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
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
}

async function loopback(context: TestContext, ...replies: Reply[]) {
  const requests: string[] = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const reply = replies[requests.length];
    requests.push(body);
    response.writeHead(reply?.status ?? 200, { "content-type": "text/event-stream", ...reply?.headers });
    response.end();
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
