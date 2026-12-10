import assert from "node:assert/strict";
import test from "node:test";
import { sanitizeStatusLine } from "../src/claude/status-line.ts";

test("T004 sanitizeStatusLine は type と command だけの statusLine を同じ内容で返す", () => {
  assert.deepEqual(sanitizeStatusLine({ type: "command", command: "node sl.mjs" }), { type: "command", command: "node sl.mjs" });
});

test("T005 sanitizeStatusLine は既知の 5 項目をすべて写す", () => {
  const full = { type: "command", command: "bash ~/sl.sh", padding: 2, refreshInterval: 5, hideVimModeIndicator: true };
  assert.deepEqual(sanitizeStatusLine(full), full);
});

test("T006 sanitizeStatusLine の戻り値は入力と別のオブジェクトで、入力を書き換えない", () => {
  const input = { type: "command", command: "node sl.mjs", padding: 1, extra: "kept-in-input" };
  const before = structuredClone(input);
  const output = sanitizeStatusLine(input);
  assert.notEqual(output, input);
  assert.deepEqual(input, before);
});

test("T007 反例: sanitizeStatusLine は未知の項目を写さない", () => {
  const input = { type: "command", command: "node sl.mjs", foo: 1, env: { SECRET_LIKE: "x" }, hooks: {}, permissions: { allow: [] } };
  assert.deepEqual(Object.keys(sanitizeStatusLine(input) ?? {}), ["type", "command"]);
});

test("T008 反例: オブジェクトでない値と配列には undefined を返す", () => {
  for (const value of ["node sl.mjs", 42, [{ type: "command", command: "x" }], undefined, null]) {
    assert.equal(sanitizeStatusLine(value), undefined, JSON.stringify(value));
  }
});

test("T009 反例: type が無い・command 以外の statusLine には undefined を返す", () => {
  for (const type of ["static", "Command", undefined]) {
    assert.equal(sanitizeStatusLine({ type, command: "node sl.mjs" }), undefined, String(type));
  }
});

test("T010 反例: command が無い・文字列でない・空白だけの statusLine には undefined を返す", () => {
  for (const command of [42, "", "  ", undefined]) {
    assert.equal(sanitizeStatusLine({ type: "command", command }), undefined, JSON.stringify(command));
  }
});

test("T011 境界値: padding は有限の数値のときだけ写す", () => {
  for (const padding of [0, -1]) {
    assert.deepEqual(sanitizeStatusLine({ type: "command", command: "node sl.mjs", padding }), { type: "command", command: "node sl.mjs", padding });
  }
  for (const padding of ["2", Number.NaN, Number.POSITIVE_INFINITY]) {
    const input = { type: "command", command: "node sl.mjs", padding, refreshInterval: 2 };
    assert.deepEqual(sanitizeStatusLine(input), { type: "command", command: "node sl.mjs", refreshInterval: 2 }, String(padding));
  }
});

test("T012 境界値: refreshInterval は 1 以上の数値、hideVimModeIndicator は真偽値のときだけ写す", () => {
  const base = { type: "command", command: "node sl.mjs" } as const;
  for (const refreshInterval of [1, 1.5]) assert.deepEqual(sanitizeStatusLine({ ...base, refreshInterval }), { ...base, refreshInterval });
  for (const refreshInterval of [0, 0.5, -1, "5", Number.NaN]) {
    assert.deepEqual(sanitizeStatusLine({ ...base, refreshInterval, padding: 1 }), { ...base, padding: 1 }, String(refreshInterval));
  }
  assert.deepEqual(sanitizeStatusLine({ ...base, hideVimModeIndicator: false }), { ...base, hideVimModeIndicator: false });
  for (const hideVimModeIndicator of ["true", 1]) {
    assert.deepEqual(sanitizeStatusLine({ ...base, hideVimModeIndicator }), base, String(hideVimModeIndicator));
  }
});
