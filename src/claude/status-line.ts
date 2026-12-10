/** Claude Code 2.1.337 の settings スキーマが statusLine に定める項目 */
export interface ClaudeStatusLine {
  type: "command";
  command: string;
  padding?: number;
  refreshInterval?: number;
  hideVimModeIndicator?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function finiteNumber(value: unknown, minimum = Number.NEGATIVE_INFINITY): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= minimum;
}

/** 既知の項目だけを写す。形が合わなければ undefined */
export function sanitizeStatusLine(value: unknown): ClaudeStatusLine | undefined {
  if (!isRecord(value) || value.type !== "command" || !nonEmptyString(value.command)) return undefined;
  const statusLine: ClaudeStatusLine = { type: "command", command: value.command };
  if (finiteNumber(value.padding)) statusLine.padding = value.padding;
  if (finiteNumber(value.refreshInterval, 1)) statusLine.refreshInterval = value.refreshInterval;
  if (typeof value.hideVimModeIndicator === "boolean") statusLine.hideVimModeIndicator = value.hideVimModeIndicator;
  return statusLine;
}
