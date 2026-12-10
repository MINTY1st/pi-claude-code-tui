#!/usr/bin/env node
// テスト用の偽 claude。対話 TUI が PTY に描くものを最小限まねる（2.1.316 の実機の描画から）
// 環境変数: FAKE_SCREEN=trust|sign-in（起動時の画面）、FAKE_LOG（受け取った入力を書き出すファイル）、FAKE_TURN_MS（上流なしのターンが終わるまでの時間）
// FAKE_TURN_LINE=0（貼り付けたターンの終わりに終了行を描かない）、FAKE_SPIN_MS（応答中にスピナーの記号を描く間隔）、
// FAKE_PROMPT_WHILE_BUSY=1（応答中の表示の後ろに入力欄を描く。差分描画でヒント行が描き直されない画面をまねる）
// FAKE_SETTINGS_LOG（起動時に --settings の CLAUDE_CODE_EXTRA_BODY を1行ずつ書き出すファイル）、
// FAKE_SETTINGS_DOC_LOG（起動時に読んだ --settings のファイル全体を JSON で1行ずつ書き出すファイル）、
// FAKE_DROP_BODY_KEYS（CLAUDE_CODE_EXTRA_BODY を混ぜた後に本文から消すキー。カンマ区切り）、
// FAKE_CLEAR_MODE=prompt|hang|diff|status-line|status-line-bare（/clear のあとの描画。status-line の 2 つは
// statusLine を設定した Claude Code 2.1.337 の実機の差分）
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

if (process.argv[2] === "auth") {
  process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "pro" }));
  process.exit(0);
}

// 本物は inert MCP を起動して tools/list を取る。偽物は、その印のファイルを自分で作る
const mcpIndex = process.argv.indexOf("--mcp-config");
if (mcpIndex > 0) {
  const marker = JSON.parse(process.argv[mcpIndex + 1]).mcpServers?.pi?.args?.[2];
  if (marker) writeFileSync(marker, "");
}
appendFileSync(process.env.FAKE_LOG ?? "/dev/null", JSON.stringify("started") + "\n");
// 本物は起動時に読んだ CLAUDE_CODE_EXTRA_BODY を本文の最上位へ浅く混ぜる（2.1.317 の静的読解）
const settingsIndex = process.argv.indexOf("--settings");
const settings = settingsIndex > 0 ? JSON.parse(readFileSync(process.argv[settingsIndex + 1], "utf8")) : undefined;
const extraBodyText = settings?.env?.CLAUDE_CODE_EXTRA_BODY;
const extraBody = extraBodyText ? JSON.parse(extraBodyText) : {};
if (process.env.FAKE_SETTINGS_LOG) appendFileSync(process.env.FAKE_SETTINGS_LOG, JSON.stringify(extraBodyText ?? null) + "\n");
if (process.env.FAKE_SETTINGS_DOC_LOG) appendFileSync(process.env.FAKE_SETTINGS_DOC_LOG, JSON.stringify(settings ?? null) + "\n");

// /clear 直後の本物が送る本文の形（2.1.316 の実測）。中身は relay が Pi の会話に差し替える
async function requestUpstream(pasted) {
  const body = {
    model: "claude-test",
    system: [{ type: "text", text: "x-anthropic-billing-header: cc_version=test; cc_entrypoint=cli;" }],
    messages: [
      { role: "user", content: [{ type: "text", text: "<system-reminder>\nfake\n</system-reminder>" }, { type: "text", text: pasted }] },
      { role: "system", content: [{ type: "text", text: "# Environment" }] },
    ],
    stream: true,
    ...extraBody,
  };
  for (const key of (process.env.FAKE_DROP_BODY_KEYS ?? "").split(",").filter(Boolean)) delete body[key];
  const response = await fetch(`${process.env.ANTHROPIC_BASE_URL}/v1/messages`, { method: "POST", body: JSON.stringify(body) });
  await response.text();
  for (let index = 0; index < Number(process.env.FAKE_RECOVERY_REQUESTS ?? 0); index++) {
    const recovery = await fetch(`${process.env.ANTHROPIC_BASE_URL}/v1/messages`, { method: "POST", body: JSON.stringify(body) });
    await recovery.text();
  }
  return response.status;
}

const PROMPT = "\r\n────\r\n❯\u00a0\x1b[7m \x1b[27m\r\n────\r\n";
// Claude Code 2.1.337 の差分描画。入力欄の ❯ は描き直さず、/clear の消去とヒント行「? for shortcuts」だけを送る
const DIFF_CLEAR = "\x1b[H\r\x1b[8B\x1b[K\r\x1b[2C\x1b[37B\x1b[K\r\x1b[2C\x1b[2B\x1b[7m \x1b[27m\x1b[K\r\x1b[18C\x1b[2B\x1b[38;5;246m · ? for shortcuts · ← for agents\x1b[39m\x1b[50;1H\x1b[48;3H";
// statusLine を設定した Claude Code 2.1.337 の差分描画。ヒント行は「← for agents」だけを描き直す
const STATUS_LINE_CLEAR = "\x1b[H\r\x1b[8B\x1b[K\r\x1b[2B\x1b[K\r\x1b[2B\x1b[K\r\x1b[2C\x1b[32B\x1b[K\r\x1b[2C\x1b[2B\x1b[7m \x1b[27m\x1b[K\r\x1b[18C\x1b[3B\x1b[38;5;246m · ← for agents\x1b[39m\x1b[50;1H\x1b[47;3H";
// 同じ状況で「← for agents」が消えたあとの差分描画。文字は1つも描かれない
const STATUS_LINE_BARE_CLEAR = "\x1b[H\r\x1b[1C\x1b[6B\x1b[48;5;237m \x1b[38;5;231m/clear\x1b[39m  \r\x1b[2B\x1b[49m\x1b[K\r\x1b[2B\x1b[K\r\x1b[2C\x1b[34B\x1b[K\r\x1b[2C\x1b[2B\x1b[7m \x1b[27m\x1b[K\x1b[50;1H\x1b[47;3H";
const CLEAR_DIFFS = { diff: DIFF_CLEAR, "status-line": STATUS_LINE_CLEAR, "status-line-bare": STATUS_LINE_BARE_CLEAR };
const log = (text) => process.env.FAKE_LOG && appendFileSync(process.env.FAKE_LOG, JSON.stringify(text) + "\n");
let screen = process.env.FAKE_SCREEN ?? "prompt";
let trustChoice = "No";
let pasted = "";
// 本物のスピナーは記号と経過秒だけを描き直し、入力欄もヒント行も描き直さない
const SPINNER = ["✶", "✢", "*", "✻"];
const spin = () => {
  const interval = Number(process.env.FAKE_SPIN_MS ?? 0);
  if (!interval) return undefined;
  let tick = 0;
  return setInterval(() => process.stdout.write(`\x1b[1G${SPINNER[tick % SPINNER.length]} ${tick++}`), interval);
};

const draw = {
  trust: () => process.stdout.write(`\x1b[2J trust this folder\r\n ${trustChoice === "No" ? "❯ No, exit\r\n   Yes, I trust this folder" : "  No, exit\r\n ❯ Yes, I trust this folder"}\r\n`),
  "sign-in": () => process.stdout.write("Select login method:\r\n ❯ 1. Claude account with subscription\r\n"),
  prompt: () => process.stdout.write(PROMPT),
};

process.stdin.setRawMode(true);
process.stdout.write("\x1b[6n\x1b[c");
let answered = "";
process.stdin.on("data", (chunk) => {
  const text = chunk.toString("utf8");
  log(text);
  if (answered.length < 2 && (text.includes("\x1b[1;1R") || text.includes("\x1b[?62;c"))) {
    answered += text.includes("\x1b[1;1R") ? "R" : "c";
    if (answered.length >= 1) draw[screen]();
    return;
  }
  if (screen === "trust") {
    if (text === "\x1b[B") { trustChoice = "Yes"; draw.trust(); }
    else if (text === "\r" && trustChoice === "Yes") { screen = "prompt"; draw.prompt(); }
    else if (text === "\r") process.exit(1);
    return;
  }
  if (screen !== "prompt") return;
  if (text.startsWith("\x1b[200~")) { pasted = text; process.stdout.write(`\r❯ ${text.slice(6, -6)}\r\n`); return; }
  if (text === "/clear") { pasted = "/clear"; return; }
  if (text === "\r" && pasted) {
    const command = pasted === "/clear";
    const clearMode = process.env.FAKE_CLEAR_MODE ?? "prompt";
    const words = pasted.slice(6, -6);
    pasted = "";
    if (command && clearMode === "hang") {
      process.stdout.write("\x1b[H\r\x1b[1C\x1b[6B /clear \r");
      return;
    }
    if (command && CLEAR_DIFFS[clearMode]) {
      setTimeout(() => process.stdout.write(CLEAR_DIFFS[clearMode]), 30);
      return;
    }
    process.stdout.write("✻ Thinking… (esc to interrupt)\r\n");
    if (!command && process.env.FAKE_PROMPT_WHILE_BUSY === "1") process.stdout.write(PROMPT);
    const spinner = command ? undefined : spin();
    const turnLine = command || process.env.FAKE_TURN_LINE !== "0" ? "✻ Worked for 0s\r\n" : "";
    const finish = (line) => {
      clearInterval(spinner);
      process.stdout.write(`${line}${turnLine}${PROMPT}`);
    };
    if (command || !process.env.ANTHROPIC_BASE_URL) setTimeout(() => finish(command ? "" : "● ok\r\n"), command ? 200 : Number(process.env.FAKE_TURN_MS ?? 200));
    else void requestUpstream(words).then((status) => finish(status === 200 ? "● ok\r\n" : `● API Error: ${status}\r\n`), () => finish("● API Error\r\n"));
  }
});
