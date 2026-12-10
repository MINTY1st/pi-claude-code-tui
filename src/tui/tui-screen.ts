// 対話 TUI の画面判定。VT エミュレータは持たず、PTY の出力からエスケープを除いた文字列で判定する（magpie と同じ方式）

const ANSI = /\x1b\[[0-9;?<>=]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[P^_][^\x1b]*\x1b\\|\x1b./g;
const TRUST_NO = /❯\s*No,\s*exit/g;
const TRUST_YES = /❯\s*Yes,\s*I trust/g;
// スピナーにも ✻ が使われるため、間に別の ✻ を挟まない最短の行だけを終了の行とみなす。
// 終了時刻つき（「… for 5m 12s · done 12:12 AM」）の行は、差分描画で所要時間のセルが飛ばされて
// 「for done 12:12 AM」としか残らないことがあるため、done の時刻でも終了の行とみなす
const TURN_DONE = /✻ [^❯✻\r\n]*? for (?:(?:\d+h(?: \d+m)?(?: \d+s)?|\d+m(?: \d+s)?|\d+s)(?=\s|$)|[^❯✻\r\n]*?done \d{1,2}:\d{2})/g;
const BUSY_MARK = "esc to interrupt";
// statusLine を設定した Claude Code 2.1.337 は、ヒント行に「? for shortcuts」を出さず「← for agents」だけを描き直す。
// 応答中のヒント行「esc to interrupt · ← for agents」の一部であるものは、入力待ちの合図にしない
const IDLE_HINT = /\? for shortcuts|(?<!esc to interrupt · )← for agents/g;
// 入力欄が空になったときの描画（反転表示のカーソル1セルの直後に行末まで消去）。「← for agents」はターンの終わりから
// 数秒で消え、そのあとの /clear ではヒント行に文字が描かれないため、文字に頼らないこの列でも判定する
const EMPTY_INPUT = /\x1b\[7m \x1b\[27m\x1b\[K/g;
// 入力欄の ❯ の後ろは NBSP で描かれる（tmux は画面に描くとき普通の空白に変えるため、tmux 越しでは見えない）
const PROMPT = /❯[ \u00a0]/;
// lastMatchIndex は matchAll を使うため g フラグ付きの正規表現が要る。PROMPT（g なし）は .test 用に残す
const PROMPT_ALL = /❯[ \u00a0]/g;
// /clear 入力中の候補欄（「❯ /clear …」）や履歴の吹き出しは空の入力欄ではないため、スラッシュで始まる行は除く
const CLEAR_PROMPT = /❯[ \u00a0](?!\s*\/)/g;

export type ScreenState = "starting" | "trust-no" | "trust-yes" | "sign-in" | "busy" | "prompt";

export function plainScreen(raw: string): string {
  return raw.replace(ANSI, " ");
}

// Claude Code は起動時にカーソル位置と端末属性を問い合わせ、答えが無いと描画を始めない
export function terminalReplies(chunk: string): string[] {
  const replies: string[] = [];
  if (chunk.includes("\x1b[6n")) replies.push("\x1b[1;1R");
  if (chunk.includes("\x1b[c") || chunk.includes("\x1b[0c")) replies.push("\x1b[?62;c");
  return replies;
}

export function createTerminalResponder(): (chunk: string) => string[] {
  let pending = "";
  return (chunk) => {
    const text = pending + chunk;
    const replies = [...text.matchAll(/\x1b\[(?:6n|0?c)/g)]
      .map(([query]) => query.endsWith("6n") ? "\x1b[1;1R" : "\x1b[?62;c");
    const tail = text.slice(text.lastIndexOf("\x1b"));
    pending = /^\x1b(?:\[(?:0|6)?)?$/.test(tail) ? tail : "";
    return replies;
  };
}

function lastMatchIndex(pattern: RegExp, text: string): number {
  return [...text.matchAll(pattern)].at(-1)?.index ?? -1;
}

// 画面のバッファには前の描画も残るため、どの選択肢が選ばれているかは最後に描かれた ❯ で決める
function trustState(plain: string): ScreenState {
  return lastMatchIndex(TRUST_YES, plain) > lastMatchIndex(TRUST_NO, plain) ? "trust-yes" : "trust-no";
}

// 応答中の表示もバッファに残るため、ターン終了の行（✻ … for Ns）より後ろにあるときだけ応答中とみなす
function isBusy(plain: string): boolean {
  return plain.lastIndexOf(BUSY_MARK) > lastMatchIndex(TURN_DONE, plain);
}

export function screenState(plain: string): ScreenState {
  if (plain.includes("trust this folder")) return trustState(plain);
  if (plain.includes("Select login method")) return "sign-in";
  if (isBusy(plain)) return "busy";
  return PROMPT.test(plain) ? "prompt" : "starting";
}

// 貼り付けた直後の画面にも ❯ が描かれるため、入力欄だけではターンの終わりと区別できない。
// TUI はターンの終わりに必ず「✻ … for Ns」を描くので、その後ろに入力欄が描かれたことで判定する
export function turnFinished(plain: string): boolean {
  const done = lastMatchIndex(TURN_DONE, plain);
  if (done < 0 || isBusy(plain)) return false;
  return PROMPT.test(plain.slice(done));
}

// 終了行を取りこぼした画面の補助判定。応答中は入力欄の下のヒント行に「esc to interrupt」が描かれるため、
// 最後に描かれた入力欄より後ろにその表示が無ければ、入力欄は応答が終わったあとに描き直されたとみなす。
// 貼り付け直後の画面もこの条件を満たすため、単独では使わず、呼び出し側で上流の完了と画面の静止を併せて確かめる
export function promptAfterBusy(plain: string): boolean {
  const prompt = lastMatchIndex(PROMPT_ALL, plain);
  return prompt >= 0 && prompt > plain.lastIndexOf(BUSY_MARK);
}

// Claude Code 2.1.337 以降の差分描画では、/clear 実行前から入力欄の左端に ❯ があるため ❯ が再送されず、
// 代わりに入力中だけ消えていた下のヒント行が描き直される。ヒント行の文言は statusLine の有無で変わり、
// 何も描かれないこともあるため、生の出力（raw）にある空の入力欄の描き直しも受け付ける。
// plain と raw の添字は別の文字列のものなので互いに比べず、それぞれの中で応答中の表示より後ろかを確かめる
export function clearFinished(plain: string, raw = ""): boolean {
  if (plain.includes("trust this folder") || plain.includes("Select login method")) return false;
  const readyAt = Math.max(lastMatchIndex(CLEAR_PROMPT, plain), lastMatchIndex(IDLE_HINT, plain));
  if (readyAt >= 0 && readyAt > plain.lastIndexOf(BUSY_MARK)) return true;
  const emptyAt = lastMatchIndex(EMPTY_INPUT, raw);
  return emptyAt >= 0 && emptyAt > raw.lastIndexOf(BUSY_MARK);
}

export function bracketedPaste(text: string): string {
  return `\x1b[200~${text}\x1b[201~`;
}
