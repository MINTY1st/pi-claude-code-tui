import assert from "node:assert/strict";
import test from "node:test";
import { bracketedPaste, clearFinished, createTerminalResponder, plainScreen, promptAfterBusy, screenState, terminalReplies, turnFinished } from "../src/tui/tui-screen.ts";

test("plainScreen は CSI・OSC のエスケープを空白に置き換える", () => {
  assert.equal(plainScreen("\x1b[2J\x1b[1;1H❯ \x1b]0;title\x07ok"), "  ❯  ok");
});

test("terminalReplies はカーソル位置と端末属性の問い合わせに答える", () => {
  assert.deepEqual(terminalReplies("abc\x1b[6n"), ["\x1b[1;1R"]);
  assert.deepEqual(terminalReplies("\x1b[c"), ["\x1b[?62;c"]);
  assert.deepEqual(terminalReplies("\x1b[0c\x1b[6n"), ["\x1b[1;1R", "\x1b[?62;c"]);
  assert.deepEqual(terminalReplies("plain"), []);
});

test("反例: 端末問い合わせの全分割位置と一文字ずつの配送でも、各問い合わせに一度だけ返信する", () => {
  for (const query of ["\x1b[6n", "\x1b[c", "\x1b[0c"]) {
    const expected = terminalReplies(query);
    for (let index = 0; index <= query.length; index++) {
      const respond = createTerminalResponder();
      assert.deepEqual([...respond(query.slice(0, index)), ...respond(query.slice(index))], expected);
      assert.deepEqual(respond("plain"), []);
    }
    const respond = createTerminalResponder();
    assert.deepEqual([...query].flatMap((character) => respond(character)), expected);
  }
});

test("同じ問い合わせが複数回続いても、省略せず受信順にそれぞれ返信する", () => {
  const respond = createTerminalResponder();
  assert.deepEqual(respond("\x1b[c\x1b[6n\x1b[0c\x1b[6n"), ["\x1b[?62;c", "\x1b[1;1R", "\x1b[?62;c", "\x1b[1;1R"]);
});

const trust = (selected: "No" | "Yes") =>
  "Quick safety check: Is this a project you created or one you trust? trust this folder " +
  (selected === "No" ? "❯ No, exit   Yes, I trust this folder" : "  No, exit ❯ Yes, I trust this folder");

test("screenState はフォルダ信頼確認で、どちらが選ばれているかを返す", () => {
  assert.equal(screenState(trust("No")), "trust-no");
  assert.equal(screenState(trust("No") + " " + trust("Yes")), "trust-yes");
  assert.equal(screenState(trust("Yes") + " " + trust("No")), "trust-no");
});

test("screenState は応答中を入力待ちより優先する", () => {
  assert.equal(screenState("✻ Thinking… (esc to interrupt) ❯ "), "busy");
  assert.equal(screenState("● ok ✻ Churned for 1s ❯ "), "prompt");
  assert.equal(screenState("Claude Code v2.1.316"), "starting");
});

test("screenState は ❯ の後ろが NBSP の入力欄も入力待ちとみなす（2.1.316 の実機の描画）", () => {
  assert.equal(screenState("──── ❯\u00a0 ──── ⏸ manual mode on · ? for shortcuts"), "prompt");
});

test("screenState はログインを求める画面を見分ける", () => {
  assert.equal(screenState("Select login method: ❯ 1. Claude account with subscription"), "sign-in");
});

test("turnFinished は、ターン終了の行の後ろに入力欄が描かれたときだけ真になる", () => {
  assert.equal(turnFinished("❯\u00a0continue"), false);
  assert.equal(turnFinished("❯\u00a0continue ✻ Thinking… (esc to interrupt)"), false);
  assert.equal(turnFinished("● ok ✻ Worked for 0s ❯\u00a0"), true);
  assert.equal(turnFinished("● API Error: 400 denied ✻ Worked for 0s ──── ❯\u00a0 ────"), true);
  assert.equal(turnFinished("✻ Worked for 0s"), false);
  // スピナーにも ✻ が使われるため、手前の ✻ からターン終了の行と一致させない
  assert.equal(turnFinished("✻ Thinking… (esc to interrupt) ● ok ✻ Worked for 0s ❯\u00a0"), true);
});

test("反例: 分・時を含む終了時間でも、入力待ちがあれば終了とみなす", () => {
  for (const duration of ["1m 2s", "2m", "1h 2m 3s", "1h 3s"]) {
    assert.equal(turnFinished(`✻ Worked for ${duration}\r\n❯\u00a0`), true, duration);
    assert.equal(turnFinished(`✻ Worked for ${duration}`), false, duration);
    assert.equal(turnFinished(`✻ Worked for ${duration}\r\n✻ Thinking… (esc to interrupt) ❯\u00a0`), false, duration);
  }
});

test("反例: 終了時刻つきの終了行で、所要時間が差分描画で抜けても、入力待ちがあれば終了とみなす", () => {
  // 2026-11-05 に 300 秒のタイムアウトで止まったときの画面。変わらないセルはカーソル移動で飛ばされ、空白に置き換わる
  const observed = "· Flu mmoxing… (12s · ↓ 601 tokens) ──── ❯\u00a0 ──── ⏸ manual mode on · esc to interrupt ✻ Crunched for done 12:12 AM ❯\u00a0? for shortcuts";
  assert.equal(turnFinished(observed), true);
  assert.equal(turnFinished("✻ Crunched for 5m 12s · done 12:12 AM\r\n❯\u00a0"), true);
  assert.equal(turnFinished("✻ Crunched for done 12:12 AM"), false);
  assert.equal(turnFinished("✻ Crunched for done 12:12 AM\r\n✻ Thinking… (esc to interrupt) ❯\u00a0"), false);
});

test("bracketedPaste は文字列を貼り付けの開始と終了で囲む", () => {
  assert.equal(bracketedPaste("continue"), "\x1b[200~continue\x1b[201~");
});

// tests/tui-screen.test.ts の末尾に追加する部分。先頭の import に promptAfterBusy を足す:
// import { bracketedPaste, createTerminalResponder, plainScreen, promptAfterBusy, screenState, terminalReplies, turnFinished } from "../src/tui/tui-screen.ts";

// 2026-11-05〜06 にタイムアウトした画面（Pi のセッション記録の errorMessage）から終了行だけを除いたもの。
// 応答中の欄の下には「esc to interrupt」が、終わったあとは「? for shortcuts」が描かれる
const BUSY_FRAME = "✶ Frosting… (14s · ↓ 799 tokens) ──── ❯ ──── ⏸ manual mode on · esc to interrupt";
const IDLE_REDRAW = "❯\u00a0? for shortcuts";

test("promptAfterBusy は、応答中の表示より後ろに入力欄が描き直されたときだけ真になる", () => {
  assert.equal(promptAfterBusy(`${BUSY_FRAME} ${IDLE_REDRAW}`), true);
  assert.equal(promptAfterBusy("● ok ──── ❯\u00a0 ────"), true);
});

test("反例: 応答中の画面（入力欄の後ろに esc to interrupt がある）では偽になる", () => {
  assert.equal(promptAfterBusy(BUSY_FRAME), false);
  assert.equal(promptAfterBusy("❯\u00a0continue ✻ Thinking… (esc to interrupt)"), false);
  // スピナーの描き直しは記号と経過秒だけで、入力欄もヒント行も描き直さない
  assert.equal(promptAfterBusy(`${BUSY_FRAME} ✶ e * ✢ n 7 ● · K ✢ * ✶ ✻ 8`), false);
});

test("反例: 入力欄が一度も描かれていない画面では偽になる", () => {
  assert.equal(promptAfterBusy(""), false);
  assert.equal(promptAfterBusy("● ok ✻ Thinking…"), false);
  assert.equal(promptAfterBusy("❯continue"), false);
});

test("境界値: esc to interrupt の直後の入力欄は真、直前の入力欄は偽になる", () => {
  assert.equal(promptAfterBusy("esc to interrupt❯\u00a0"), true);
  assert.equal(promptAfterBusy("❯\u00a0esc to interrupt"), false);
});

test("反例: 終了行がある画面の判定（turnFinished）は promptAfterBusy の追加で変わらない", () => {
  assert.equal(turnFinished(`${BUSY_FRAME} ✻ Brewed for done 1:27 AM ${IDLE_REDRAW}`), true);
  assert.equal(turnFinished(`${BUSY_FRAME} ${IDLE_REDRAW}`), false);
});

// Claude Code 2.1.337 の実機で /clear の Enter 直後に届いた差分描画（入力欄左端の ❯ は変わらず再送されない）
const CLEAR_DIFF_TURN1 = "\x1b[H\r\x1b[1C\x1b[6B\x1b[48;5;237m \x1b[38;5;231m/clear\x1b[39m  \r\x1b[2B\x1b[49m\x1b[K\r\x1b[2B\x1b[K\r\x1b[2C\x1b[35B\x1b[K\r\x1b[2C\x1b[2B\x1b[7m \x1b[27m\x1b[K\r\x1b[18C\x1b[2B\x1b[38;5;246m · ? for shortcuts · ← for agents\x1b[39m\x1b[50;1H\x1b[48;3H";
const CLEAR_DIFF_TURN2 = "\x1b[H\r\x1b[8B\x1b[K\r\x1b[2B\x1b[K\r\x1b[2B\x1b[K\r\x1b[2C\x1b[33B\x1b[K\r\x1b[2C\x1b[2B\x1b[7m \x1b[27m\x1b[K\r\x1b[18C\x1b[2B\x1b[38;5;246m · ? for shortcuts\x1b[39m\x1b[50;1H\x1b[48;3H";
const CLEAR_DIFF_INITIAL = "\x1b[H\r\x1b[6B\x1b[48;5;237m\x1b[38;5;246m❯\x1b[39m \x1b[38;5;231m/clear\x1b[39m  \r\x1b[2C\x1b[39B\x1b[49m\x1b[K\r\x1b[2C\x1b[2B\x1b[7m \x1b[27m\x1b[K\r\x1b[18C\x1b[2B\x1b[38;5;246m · ? for shortcuts · ← for agents\x1b[39m\x1b[50;1H\x1b[48;3H";
const CLEAR_SLASH_MENU = "\x1b[H\r\x1b[2C\x1b[45B\x1b[38;5;153m❯ /\x1b[1mclear\x1b[22m  Start a new session with empty context\r\x1b[2C\x1b[2B/clear\x1b[39m\x1b[7m \r\x1b[18C\x1b[2B\x1b[27m\x1b[K\x1b[50;1H\x1b[48;9H";

test("clearFinished は ❯ が再送されない 2.1.337 の差分描画と、従来の ❯ 再描画の両方で真になる", () => {
  // T043
  assert.equal(clearFinished(plainScreen(CLEAR_DIFF_TURN1)), true);
  assert.equal(clearFinished(plainScreen(CLEAR_DIFF_TURN2)), true);
  assert.equal(clearFinished(plainScreen(CLEAR_DIFF_INITIAL)), true);
  assert.equal(clearFinished("✻ Worked for 0s\r\n────\r\n❯\u00a0 \r\n────\r\n"), true);
  assert.equal(clearFinished("✻ Thinking… (esc to interrupt)\r\n❯\u00a0"), true);
  assert.equal(clearFinished("✻ Thinking… (esc to interrupt)\r\n · ? for shortcuts"), true);
});

test("反例: clearFinished はスラッシュ候補欄・履歴吹き出し単体・応答中・信頼確認・空出力では偽になる", () => {
  // T043
  assert.equal(clearFinished(""), false);
  assert.equal(clearFinished(plainScreen(CLEAR_SLASH_MENU)), false);
  assert.equal(clearFinished(" ❯   /clear "), false);
  assert.equal(clearFinished("❯\u00a0 · esc to interrupt"), false);
  assert.equal(clearFinished("? for shortcuts · esc to interrupt"), false);
  assert.equal(clearFinished(trust("No")), false);
  assert.equal(clearFinished("Select login method: ❯ 1. Claude account"), false);
});

// Claude Code 2.1.337 に statusLine を設定して採った PTY の生出力（200 桁 × 50 行）。
// BUSY・SLASH_MENU・STARTUP は桁埋めの空白と罫線を縮めてある
// /clear 完了（2 回目以降。ヒント行に「← for agents」だけを描き直す）
const STATUS_LINE_CLEAR = "\x1b[H\r\x1b[8B\x1b[K\r\x1b[2B\x1b[K\r\x1b[2B\x1b[K\r\x1b[2C\x1b[32B\x1b[K\r\x1b[2C\x1b[2B\x1b[7m \x1b[27m\x1b[K\r\x1b[18C\x1b[3B\x1b[38;5;246m · ← for agents\x1b[39m\x1b[50;1H\x1b[47;3H";
// /clear 完了（1 回目。履歴に /clear の吹き出しが描かれる）
const STATUS_LINE_CLEAR_FIRST = "\x1b[H\r\x1b[1C\x1b[6B\x1b[48;5;237m \x1b[38;5;231m/clear\x1b[39m  \r\x1b[2B\x1b[49m\x1b[K\r\x1b[2B\x1b[K\r\x1b[2C\x1b[34B\x1b[K\r\x1b[2C\x1b[2B\x1b[7m \x1b[27m\x1b[K\r\x1b[18C\x1b[3B\x1b[38;5;246m · ← for agents\x1b[39m\x1b[50;1H\x1b[47;3H";
// /clear 完了（「← for agents」が消えたあと。文字が 1 つも描かれない）
const STATUS_LINE_BARE_CLEAR = "\x1b[H\r\x1b[1C\x1b[6B\x1b[48;5;237m \x1b[38;5;231m/clear\x1b[39m  \r\x1b[2B\x1b[49m\x1b[K\r\x1b[2B\x1b[K\r\x1b[2C\x1b[34B\x1b[K\r\x1b[2C\x1b[2B\x1b[7m \x1b[27m\x1b[K\x1b[50;1H\x1b[47;3H";
// /clear を打っている最中（候補欄。ヒント行を消す）
const STATUS_LINE_SLASH_MENU = "\x1b[H\r\x1b[2C\x1b[44B\x1b[38;5;153m❯ /\x1b[1mclear\x1b[22m  Start a new session with empty context\r\x1b[2C\x1b[2B/clear\x1b[39m\x1b[7m \r\x1b[18C\x1b[3B\x1b[27m\x1b[K\x1b[50;1H\x1b[47;9H";
// /clear を打っている最中（ヒント行がすでに消えていて、消すものが無い）
const STATUS_LINE_SLASH_MENU_BARE = "\x1b[H\r\x1b[2C\x1b[44B\x1b[38;5;153m❯ /\x1b[1mclear\x1b[22m  Start a new session with empty context\r\x1b[2C\x1b[2B/clear\x1b[39m\x1b[7m \x1b[27m\x1b[50;1H\x1b[47;9H";
// 応答中
const STATUS_LINE_BUSY = "\x1b[H\r\x1b[6B\x1b[48;5;237m\x1b[38;5;246m❯ \x1b[38;5;231mcontinue\x1b[39m   \r\x1b[37B\x1b[49m\x1b[38;5;174m✽\x1b[3GMustering… \r\x1b[3B\x1b[38;5;246m❯\xa0\x1b[39m\x1b[7m \x1b[27m\x1b[K\r\x1b[18C\x1b[3B\x1b[38;5;246m · esc to interrupt · ← for agents\x1b[39m\x1b[50;1H\x1b[47;3H";
// ターンの終わり
const STATUS_LINE_TURN_DONE = "\x1b[H\r\x1b[8B\x1b[38;5;231m●\x1b[3G\x1b[39mloopback-1\r\x1b[2B\x1b[38;5;246m✻\x1b[3GBaked for 0s · done 5:45 PM\r\x1b[33B\x1b[39m\x1b[K\r\x1b[3B❯\xa0\r\x1b[21C\x1b[3B\x1b[38;5;246m← for agents\x1b[39m\x1b[K\x1b[50;1H\x1b[47;3H";
// statusLine のスクリプトが出力した 1 行の描画
const STATUS_LINE_OUTPUT = "\x1b[H\r\x1b[2C\x1b[48B\x1b[38;5;246m[probe-status] 5h 12% | 7d 34%\x1b[39m\x1b[50;1H\x1b[47;3H";
// 起動直後（入力欄、モードの表示、ヒント行）
const STATUS_LINE_STARTUP = "\x1b[39m❯\xa0\x1b[7m \r\x1b[1B\x1b[27m\x1b[38;5;244m────\r\x1b[2C\x1b[2B\x1b[38;5;246m⏸ manual mode on\x1b[39m\x1b[50;1H\x1b[47;3H\x1b[H\r\x1b[18C\x1b[49B\x1b[38;5;246m · ← for agents\x1b[39m\x1b[50;1H\x1b[47;3H";

/** PTY の生出力から、TuiSession.clear と同じ引数で clearFinished を呼ぶ */
const check = (raw: string) => clearFinished(plainScreen(raw), raw);

test("T036 statusLine ありの /clear 完了（「← for agents」だけを描き直す差分）で真になる", () => {
  assert.equal(check(STATUS_LINE_CLEAR), true);
  assert.equal(check(STATUS_LINE_CLEAR_FIRST), true);
  assert.equal(clearFinished(plainScreen(STATUS_LINE_CLEAR)), true);
  assert.equal(clearFinished(plainScreen(STATUS_LINE_CLEAR_FIRST)), true);
});

test("T037 ヒントが消えたあとの /clear 完了（文字を描かない差分）でも、生の出力の空の入力欄で真になる", () => {
  assert.equal(check(STATUS_LINE_BARE_CLEAR), true);
  assert.equal(clearFinished(plainScreen(STATUS_LINE_BARE_CLEAR)), false);
});

test("T038 反例: /clear を打っている最中の描画では偽になる", () => {
  assert.equal(check(STATUS_LINE_SLASH_MENU), false);
  assert.equal(check(STATUS_LINE_SLASH_MENU_BARE), false);
});

test("T039 反例: 応答中の描画（空の入力欄の後ろに esc to interrupt · ← for agents が続く）では偽になる", () => {
  assert.equal(clearFinished(" · esc to interrupt · ← for agents"), false);
  assert.equal(check(STATUS_LINE_BUSY), false);
});

test("T040 境界値: 空の入力欄の描き直しは、応答中の表示より後ろにあるときだけ真になる", () => {
  assert.equal(check(STATUS_LINE_BUSY + STATUS_LINE_BARE_CLEAR), true);
  assert.equal(check(STATUS_LINE_BARE_CLEAR + STATUS_LINE_BUSY), false);
});

test("T041 statusLine の出力の描き直しだけでは真にならず、前の描画の判定も変えない", () => {
  assert.equal(check(STATUS_LINE_OUTPUT), false);
  assert.equal(check(STATUS_LINE_BARE_CLEAR + STATUS_LINE_OUTPUT), true);
  assert.equal(check(STATUS_LINE_SLASH_MENU + STATUS_LINE_OUTPUT), false);
});

test("T042 反例: 信頼確認とログインの画面は、生の出力に空の入力欄の描き直しがあっても偽になる", () => {
  const emptyInput = "\x1b[7m \x1b[27m\x1b[K";
  assert.equal(clearFinished(trust("Yes"), emptyInput), false);
  assert.equal(clearFinished("Select login method: ❯ 1. Claude account", emptyInput), false);
});

test("T043 回帰: 引数 1 つの clearFinished は従来の固定値で同じ結果を返し、空の入力では偽になる", () => {
  for (const raw of [CLEAR_DIFF_TURN1, CLEAR_DIFF_TURN2, CLEAR_DIFF_INITIAL]) assert.equal(clearFinished(plainScreen(raw)), true);
  assert.equal(clearFinished(plainScreen(CLEAR_SLASH_MENU)), false);
  assert.equal(clearFinished("", ""), false);
});

test("T044 回帰: statusLine ありの描画でも turnFinished と screenState の結果は変わらない", () => {
  assert.equal(turnFinished(plainScreen(STATUS_LINE_BUSY + STATUS_LINE_TURN_DONE + STATUS_LINE_OUTPUT)), true);
  assert.equal(turnFinished(plainScreen(STATUS_LINE_BUSY + STATUS_LINE_OUTPUT)), false);
  assert.equal(screenState(plainScreen(STATUS_LINE_BUSY + STATUS_LINE_OUTPUT)), "busy");
  assert.equal(screenState(plainScreen(STATUS_LINE_STARTUP + STATUS_LINE_OUTPUT)), "prompt");
});
