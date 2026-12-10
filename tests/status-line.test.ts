import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveStatusLine, sanitizeStatusLine, userSettingsPath } from "../src/claude/status-line.ts";
import { createClaudeCodeProvider } from "../src/provider.ts";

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

test("T013 userSettingsPath は PI_CLAUDE_CODE_CONFIG_DIR・CLAUDE_CONFIG_DIR・~/.claude の順に settings.json を探す", () => {
  const both = { PI_CLAUDE_CODE_CONFIG_DIR: "/home/user/pi-claude", CLAUDE_CONFIG_DIR: "/home/user/claude" };
  assert.equal(userSettingsPath(both), join("/home/user/pi-claude", "settings.json"));
  assert.equal(userSettingsPath({ CLAUDE_CONFIG_DIR: "/home/user/claude" }), join("/home/user/claude", "settings.json"));
  assert.equal(userSettingsPath({ PI_CLAUDE_CODE_CONFIG_DIR: "", CLAUDE_CONFIG_DIR: "" }), join(homedir(), ".claude", "settings.json"));
  assert.equal(userSettingsPath({}), join(homedir(), ".claude", "settings.json"));
});

const VALID_SETTINGS = { statusLine: { type: "command", command: "node inherited.mjs", padding: 3 }, theme: "dark" };

/** 一時ディレクトリを設定ディレクトリにして本体を走らせる。実際の ~/.claude には触れない */
async function withConfigDirectory(settings: unknown, body: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "pi-claude-code-status-line-"));
  try {
    if (settings !== undefined) {
      const text = typeof settings === "string" ? settings : JSON.stringify(settings);
      await writeFile(join(directory, "settings.json"), text, "utf8");
    }
    await body(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("T014 resolveStatusLine は 2 つの変数がどちらも無ければ、有効な settings.json があっても undefined を返す", async () => {
  assert.equal(await resolveStatusLine({}), undefined);
  await withConfigDirectory(VALID_SETTINGS, async (directory) => {
    assert.equal(await resolveStatusLine({ PI_CLAUDE_CODE_CONFIG_DIR: directory }), undefined);
  });
});

test("T015 PI_CLAUDE_CODE_STATUS_LINE_COMMAND の値を type と command だけの statusLine にする", async () => {
  const statusLine = await resolveStatusLine({ PI_CLAUDE_CODE_STATUS_LINE_COMMAND: "node sl.mjs --flag" });
  assert.deepEqual(statusLine, { type: "command", command: "node sl.mjs --flag" });
});

test("T016 COMMAND と INHERIT の両方があれば、COMMAND の値だけを使いファイルの項目を混ぜない", async () => {
  await withConfigDirectory(VALID_SETTINGS, async (directory) => {
    const statusLine = await resolveStatusLine({
      PI_CLAUDE_CODE_CONFIG_DIR: directory,
      PI_CLAUDE_CODE_STATUS_LINE_COMMAND: "node explicit.mjs",
      PI_CLAUDE_CODE_STATUS_LINE_INHERIT: "1",
    });
    assert.deepEqual(statusLine, { type: "command", command: "node explicit.mjs" });
  });
});

test("T017 INHERIT=1 だけなら、設定ディレクトリの statusLine の既知の項目だけを返す", async () => {
  const settings = { ...VALID_SETTINGS, env: { SECRET_LIKE: "do-not-copy" }, hooks: { Stop: [] }, model: "opus" };
  await withConfigDirectory(settings, async (directory) => {
    const expected = { type: "command", command: "node inherited.mjs", padding: 3 };
    const viaPi = await resolveStatusLine({ PI_CLAUDE_CODE_CONFIG_DIR: directory, PI_CLAUDE_CODE_STATUS_LINE_INHERIT: "1" });
    const viaClaude = await resolveStatusLine({ CLAUDE_CONFIG_DIR: directory, PI_CLAUDE_CODE_STATUS_LINE_INHERIT: "1" });
    assert.deepEqual(viaPi, expected);
    assert.deepEqual(viaClaude, expected);
  });
});

test("T018 INHERIT は true でも有効で、0・false・off・no・空文字列では無効になる", async () => {
  await withConfigDirectory(VALID_SETTINGS, async (directory) => {
    const inherit = (value: string) => resolveStatusLine({ PI_CLAUDE_CODE_CONFIG_DIR: directory, PI_CLAUDE_CODE_STATUS_LINE_INHERIT: value });
    assert.equal((await inherit("true"))?.command, "node inherited.mjs");
    for (const value of ["0", "false", "off", "no", ""]) assert.equal(await inherit(value), undefined, value);
  });
});

test("T019 反例: INHERIT=1 で設定ディレクトリや settings.json が無い・ディレクトリであるときは undefined で解決する", async () => {
  await withConfigDirectory(undefined, async (directory) => {
    const inherit = (configDirectory: string) =>
      resolveStatusLine({ PI_CLAUDE_CODE_CONFIG_DIR: configDirectory, PI_CLAUDE_CODE_STATUS_LINE_INHERIT: "1" });
    assert.equal(await inherit(join(directory, "missing")), undefined);
    assert.equal(await inherit(directory), undefined);
    await mkdir(join(directory, "settings.json"));
    assert.equal(await inherit(directory), undefined);
  });
});

test("T020 反例: INHERIT=1 で settings.json の中身が壊れている・形が合わないときは undefined で解決する", async () => {
  const documents = ['{ "statusLine": ', "[]", "null", '"text"', JSON.stringify({ theme: "dark" }), JSON.stringify({ statusLine: { type: "command" } })];
  for (const text of documents) {
    await withConfigDirectory(text, async (directory) => {
      const statusLine = await resolveStatusLine({ PI_CLAUDE_CODE_CONFIG_DIR: directory, PI_CLAUDE_CODE_STATUS_LINE_INHERIT: "1" });
      assert.equal(statusLine, undefined, text);
    });
  }
});

test("T021 境界値: 先頭に BOM のある settings.json からも statusLine を引き継ぐ", async () => {
  await withConfigDirectory(`\uFEFF${JSON.stringify(VALID_SETTINGS)}`, async (directory) => {
    const statusLine = await resolveStatusLine({ PI_CLAUDE_CODE_CONFIG_DIR: directory, PI_CLAUDE_CODE_STATUS_LINE_INHERIT: "1" });
    assert.deepEqual(statusLine, { type: "command", command: "node inherited.mjs", padding: 3 });
  });
});

test("T022 境界値: COMMAND が空文字列・空白だけなら未設定として扱う", async () => {
  await withConfigDirectory(VALID_SETTINGS, async (directory) => {
    for (const command of ["", "   "]) {
      const inherited = await resolveStatusLine({
        PI_CLAUDE_CODE_CONFIG_DIR: directory,
        PI_CLAUDE_CODE_STATUS_LINE_COMMAND: command,
        PI_CLAUDE_CODE_STATUS_LINE_INHERIT: "1",
      });
      assert.equal(inherited?.command, "node inherited.mjs", JSON.stringify(command));
      const alone = await resolveStatusLine({ PI_CLAUDE_CODE_CONFIG_DIR: directory, PI_CLAUDE_CODE_STATUS_LINE_COMMAND: command });
      assert.equal(alone, undefined, JSON.stringify(command));
    }
  });
});

/** Pi の provider 単位の設定を values で返す AuthContext で resolve を呼ぶ */
async function resolvedProviderEnvironment(values: Record<string, string | undefined>) {
  const resolved = await createClaudeCodeProvider().auth.apiKey!.resolve!({
    ctx: { env: async (name: string) => values[name], fileExists: async () => false },
    signal: new AbortController().signal,
  } as never);
  return (resolved as { env?: Record<string, string> } | undefined)?.env;
}

test("T033 provider の resolve は Pi の設定にある statusLine の 2 つの変数を env に含める", async () => {
  const values = { PI_CLAUDE_CODE_STATUS_LINE_COMMAND: "node sl.mjs", PI_CLAUDE_CODE_STATUS_LINE_INHERIT: "1" };
  assert.deepEqual(await resolvedProviderEnvironment(values), values);
});

test("T034 反例: statusLine の 2 つの変数が undefined なら env にキーを作らず、どの変数も無ければ env は undefined", async () => {
  assert.equal(await resolvedProviderEnvironment({}), undefined);
  const command = { PI_CLAUDE_CODE_COMMAND: "/usr/local/bin/claude" };
  assert.deepEqual(await resolvedProviderEnvironment(command), command);
});
