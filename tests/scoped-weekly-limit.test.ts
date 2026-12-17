import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { scopedWeeklyLimitDetails } from "../src/shared/scoped-weekly-limit.ts";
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
