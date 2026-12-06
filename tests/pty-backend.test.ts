// Windows の CI はこのファイルだけを動かす。Python や ps に頼る検査はここに置かない
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { cmdCommandLine } from "../src/claude/claude-spawn.ts";
import { resolveClaudeExecutable } from "../src/claude/claude-executable.ts";
import { environmentValue } from "../src/shared/env.ts";
import { startNodePty, windowsPtyCommand } from "../src/tui/node-pty-process.ts";
import { defaultPtyBackend } from "../src/tui/pty-process.ts";
import { TuiSession, type TuiSessionOptions } from "../src/tui/pty-session.ts";

const fakeClaude = fileURLToPath(new URL("./fixtures/fake-claude.mjs", import.meta.url));

test("Windows では node-pty（ConPTY）、それ以外では Python の補助スクリプトを既定にする", () => {
  assert.equal(defaultPtyBackend("win32"), "node-pty");
  assert.equal(defaultPtyBackend("linux"), "python");
  assert.equal(defaultPtyBackend("darwin"), "python");
});

test("cmdCommandLine は各引数を二重引用符で囲み、中の二重引用符を重ねる", () => {
  assert.equal(cmdCommandLine("C:\\npm\\claude.cmd", ["--tools", "", '{"a":1}']), '"C:\\npm\\claude.cmd" "--tools" "" "{""a"":1}"');
});

test("Windows の .exe はそのまま起動し、引数の引用は node-pty に任せる", () => {
  assert.deepEqual(windowsPtyCommand("C:\\bin\\claude.exe", ["--model", "haiku"], "C:\\Windows\\cmd.exe"), {
    file: "C:\\bin\\claude.exe",
    commandLine: ["--model", "haiku"],
  });
});

test("Windows の .cmd と .bat は cmd.exe /d /s /c で起動し、組み立てたコマンド行をそのまま渡す", () => {
  for (const command of ["C:\\npm\\claude.cmd", "C:\\npm\\CLAUDE.BAT"]) {
    assert.deepEqual(windowsPtyCommand(command, ["--tools", ""], "C:\\Windows\\cmd.exe"), {
      file: "C:\\Windows\\cmd.exe",
      commandLine: `/d /s /c "${cmdCommandLine(command, ["--tools", ""])}"`,
    });
  }
});

test("node-pty を読み込めなければ、起動の失敗として終了を知らせる", async () => {
  const pty = startNodePty({ command: "claude", commandArguments: [], cwd: tmpdir(), environment: {}, columns: 80, rows: 24 }, () => {
    throw new Error("Cannot find module '@lydell/node-pty'");
  });
  const failure = await new Promise<Error | undefined>((resolve) => pty.onExit(resolve));
  assert.match(failure?.message ?? "", /node-pty.*Cannot find module/);
  assert.doesNotThrow(() => pty.write("x"));
  assert.doesNotThrow(() => pty.close());
});

test("Windows では環境変数の名前の大文字小文字を区別せずに引く（Windows の PATH は Path という名前で写される）", () => {
  assert.equal(environmentValue({ Path: "C:\\bin" }, "PATH", "win32"), "C:\\bin");
  assert.equal(environmentValue({ PATH: "C:\\bin" }, "PATH", "win32"), "C:\\bin");
  assert.equal(environmentValue({ Path: "/bin" }, "PATH", "linux"), undefined);
  assert.equal(environmentValue({ PATH: "/usr/bin" }, "PATH", "linux"), "/usr/bin");
  assert.equal(environmentValue({}, "PATH", "win32"), undefined);
});

test("process.env を写したオブジェクトからでも、PATH 上の claude を見つける", async () => {
  const root = await mkdtemp(join(tmpdir(), "claude-path-"));
  try {
    const name = process.platform === "win32" ? "claude.cmd" : "claude";
    await writeFile(join(root, name), process.platform === "win32" ? "@echo off\r\n" : "#!/bin/sh\n", { mode: 0o755 });
    // Windows の process.env は写すと Path という名前になる。その形をどの OS でも再現する
    const pathKey = process.platform === "win32" ? "Path" : "PATH";
    // Windows のファイル名は大文字小文字を区別しないため、PATHEXT の綴り（.CMD）のまま見つかる
    const found = await resolveClaudeExecutable({ [pathKey]: root, PATHEXT: ".EXE;.CMD" });
    const normalize = (path?: string) => (process.platform === "win32" ? path?.toLowerCase() : path);
    assert.equal(normalize(found), normalize(join(root, name)));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function withNodePtySession(
  overrides: Partial<TuiSessionOptions> & { screen?: string },
  body: (session: TuiSession, root: string) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "pty-backend-"));
  const listedMarker = join(root, "listed");
  await writeFile(listedMarker, "");
  const { env: extraEnv, screen, ...rest } = overrides;
  const session = TuiSession.start({
    command: process.execPath,
    args: [fakeClaude],
    cwd: root,
    env: { ...process.env, FAKE_SCREEN: screen ?? "prompt", FAKE_LOG: join(root, "input.log"), ...extraEnv },
    listedMarker,
    trustFolder: true,
    readyTimeoutMs: 10_000,
    backend: "node-pty",
    ...rest,
  });
  try {
    await body(session, root);
  } finally {
    await session.close();
    await rm(root, { recursive: true, force: true });
  }
}

const inputs = async (root: string) => (await readFile(join(root, "input.log"), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as string);

test("node-pty 経由でも、入力欄が描かれれば ready が終わり、貼り付けたターンの終わりを検知できる", async () => {
  await withNodePtySession({}, async (session, root) => {
    await session.ready();
    await session.submit("continue");
    await session.waitIdle(10_000);
    const received = await inputs(root);
    assert.ok(received.includes("\x1b[200~continue\x1b[201~"), JSON.stringify(received));
    assert.ok(received.lastIndexOf("\r") > received.indexOf("\x1b[200~continue\x1b[201~"));
  });
});

test("node-pty 経由でも、フォルダ信頼確認に ↓ と Enter で答えられる", async () => {
  await withNodePtySession({ screen: "trust" }, async (session, root) => {
    await session.ready();
    const received = await inputs(root);
    assert.ok(received.indexOf("\x1b[B") < received.indexOf("\r"));
  });
});

test("node-pty 経由でも、clear で /clear を送って入力待ちに戻るまで待つ", async () => {
  await withNodePtySession({}, async (session, root) => {
    await session.ready();
    await session.clear(10_000);
    assert.ok((await inputs(root)).includes("/clear"));
  });
});

test("node-pty 経由でも、❯ を再送しない 2.1.337 の差分描画で clear が完了する", async () => {
  await withNodePtySession({ env: { FAKE_CLEAR_MODE: "diff" } }, async (session, root) => {
    await session.ready();
    await session.clear(10_000);
    assert.ok((await inputs(root)).includes("/clear"));
  });
});

test("node-pty 経由の close で子プロセスを終わらせる", async () => {
  await withNodePtySession({}, async (session) => {
    await session.ready();
    await session.close();
    assert.equal(session.isAlive(), false);
  });
});

test("node-pty 経由で起動できないコマンドは、ready のエラーとして返す", async () => {
  await withNodePtySession({ command: join(tmpdir(), "no-such-claude-command"), args: [] }, async (session) => {
    await assert.rejects(session.ready(), /Claude Code ended|Unable to start/);
  });
});
