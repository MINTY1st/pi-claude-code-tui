/** Claude Code 2.1.337 の settings スキーマが statusLine に定める項目 */
export interface ClaudeStatusLine {
  type: "command";
  command: string;
  padding?: number;
  refreshInterval?: number;
  hideVimModeIndicator?: boolean;
}
