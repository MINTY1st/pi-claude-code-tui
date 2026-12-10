import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { envFlagEnabled } from "../shared/env.ts";

export const STATUS_LINE_COMMAND_ENV = "PI_CLAUDE_CODE_STATUS_LINE_COMMAND";
export const STATUS_LINE_INHERIT_ENV = "PI_CLAUDE_CODE_STATUS_LINE_INHERIT";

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

/** 引き継ぎ元の settings.json のパス */
export function userSettingsPath(environment: Record<string, string | undefined>): string {
  const directory = environment.PI_CLAUDE_CODE_CONFIG_DIR || environment.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  return join(directory, "settings.json");
}

async function inheritedStatusLine(environment: Record<string, string | undefined>): Promise<ClaudeStatusLine | undefined> {
  try {
    const document: unknown = JSON.parse((await readFile(userSettingsPath(environment), "utf8")).replace(/^\uFEFF/u, ""));
    return isRecord(document) ? sanitizeStatusLine(document.statusLine) : undefined;
  } catch {
    // 無い・読めない・JSON として壊れている settings.json は、statusLine なしとして扱う
    return undefined;
  }
}

/** 明示のコマンド、無ければ引き継ぎ、どちらも無ければ undefined。例外は投げない */
export async function resolveStatusLine(environment: Record<string, string | undefined>): Promise<ClaudeStatusLine | undefined> {
  const command = environment[STATUS_LINE_COMMAND_ENV];
  if (command?.trim()) return { type: "command", command };
  return envFlagEnabled(environment[STATUS_LINE_INHERIT_ENV]) ? inheritedStatusLine(environment) : undefined;
}
