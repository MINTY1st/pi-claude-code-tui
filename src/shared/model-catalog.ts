import type { Model } from "@earendil-works/pi-ai";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";

export const PROVIDER_ID = "claude-code";
export const API_ID = "claude-code-stream-json";

export type ClaudeCodeModel = Model<typeof API_ID>;

/** The wire value for a request with no reasoning, even if the model rejects off. */
export type ThinkingOffShape = "disabled" | "between_tools";

export interface DiscoveredClaudeModel {
  value: string;
  resolvedModel?: string;
  displayName: string;
  description: string;
  supportsEffort?: boolean;
  supportedEffortLevels?: Array<"low" | "medium" | "high" | "xhigh" | "max">;
  supportsAdaptiveThinking?: boolean;
  supportsFastMode?: boolean;
  supportsAutoMode?: boolean;
  supportsThinkingOff?: boolean;
}

// Pi exposes providers/all to extensions, but not individual generated model files.
const BUILTIN_ANTHROPIC_MODELS: Record<string, Model<"anthropic-messages">> = Object.fromEntries(
  getBuiltinModels("anthropic").map((model) => [model.id, model]),
);
const NATIVE_ROUTE_BY_ID = new Map<string, string>();
const NATIVE_TOOL_CHANGES_BY_ID = new Map<string, boolean>();
const ADAPTIVE_THINKING_BY_ID = new Map<string, boolean>();
const THINKING_OFF_SHAPE_BY_ID = new Map<string, ThinkingOffShape>();
// 2026-11-07 の実機確認で claude-sonnet-5-5 は {"type":"disabled"} を 400 で拒否し、between_tools を求めた。
// Claude Code のカタログの supportsThinkingOff は全モデル false でこの違いを表さないため、実測した ID を持つ
const BETWEEN_TOOLS_THINKING_OFF_IDS: ReadonlySet<string> = new Set(["claude-sonnet-5-5"]);
// Pi 1.11.0 より前で組み込み定義がない場合も、off を選択肢に出さない。
// Sonnet 5.6 は 5.5 と違い disabled と between_tools をともに 400 で拒否する（2026-12-22 実測）。
const ADAPTIVE_ONLY_IDS: ReadonlySet<string> = new Set(["claude-opus-5-6", "claude-sonnet-5-6", "claude-fable-5-2"]);

// Claude Code 2.1.354 が initialize で返したカタログの写し（2026-12-22 実測）。起動直後と探索に失敗したときに使う
const FALLBACK_DISCOVERY: DiscoveredClaudeModel[] = [
  {
    value: "default",
    resolvedModel: "claude-opus-5-6",
    displayName: "Default (recommended)",
    description: "Opus 5.6 · For complex work and everyday tasks",
    supportsEffort: true,
    supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
    supportsAdaptiveThinking: true,
    supportsAutoMode: true,
    supportsThinkingOff: false,
  },
  {
    value: "opus",
    resolvedModel: "claude-opus-5-6",
    displayName: "Opus",
    description: "Opus 5.6 · For complex work and everyday tasks",
    supportsEffort: true,
    supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
    supportsAdaptiveThinking: true,
    supportsAutoMode: true,
    supportsThinkingOff: false,
  },
  {
    value: "fable",
    resolvedModel: "claude-fable-5-2",
    displayName: "Fable",
    description: "Fable 5.2 · For your toughest challenges",
    supportsEffort: true,
    supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
    supportsAdaptiveThinking: true,
    supportsFastMode: true,
    supportsAutoMode: true,
    supportsThinkingOff: false,
  },
  {
    value: "sonnet",
    resolvedModel: "claude-sonnet-5-6",
    displayName: "Sonnet",
    description: "Sonnet 5.6 · Most efficient for simpler tasks",
    supportsEffort: true,
    supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
    supportsAdaptiveThinking: true,
    supportsAutoMode: true,
    supportsThinkingOff: false,
  },
  {
    value: "haiku",
    resolvedModel: "claude-haiku-5-5",
    displayName: "Haiku",
    description: "Haiku 5.5 · Fastest for quick answers",
    supportsEffort: true,
    supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
    supportsAdaptiveThinking: true,
    supportsAutoMode: true,
    supportsThinkingOff: false,
  },
];

const ALIASES: Record<string, string> = {
  sonnet: "claude-sonnet-5-6",
  haiku: "claude-haiku-5-5",
  "claude-haiku-4-5": "claude-haiku-4-5-20251001",
  opus: "claude-opus-5-6",
  fable: "claude-fable-5-2",
};

function withoutContextSuffix(model: string): string {
  return model.replace(/\[1m\]$/u, "");
}

function thinkingOffShapeOf(resolvedId: string): ThinkingOffShape {
  return BETWEEN_TOOLS_THINKING_OFF_IDS.has(resolvedId) ? "between_tools" : "disabled";
}

function canonicalModelId(info: DiscoveredClaudeModel): string {
  if (info.value === "default") return "default";
  return withoutContextSuffix(info.resolvedModel || ALIASES[withoutContextSuffix(info.value)] || info.value);
}

function fallbackModel(info: DiscoveredClaudeModel, id: string, builtinId: string): ClaudeCodeModel {
  const adaptiveOnly = ADAPTIVE_ONLY_IDS.has(builtinId);
  const supported = info.supportedEffortLevels ?? [];
  const thinkingLevelMap = {
    ...(adaptiveOnly ? { off: null, minimal: null } : {}),
    ...Object.fromEntries(supported.map((level) => [level, level])),
  };
  return {
    id,
    name: `${info.displayName} (Claude Code)`,
    api: API_ID,
    provider: PROVIDER_ID,
    baseUrl: "process://claude-code",
    reasoning: adaptiveOnly || info.supportsAdaptiveThinking === true || info.supportsEffort === true,
    ...(adaptiveOnly || supported.length ? { thinkingLevelMap } : {}),
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: /\b1M context\b/iu.test(info.description) ? 1_000_000 : 200_000,
    maxTokens: 64_000,
  };
}

function fromBuiltin(info: DiscoveredClaudeModel, id: string, builtin: Model<"anthropic-messages">): ClaudeCodeModel {
  const {
    api: _api,
    provider: _provider,
    baseUrl: _baseUrl,
    compat: _compat,
    ...metadata
  } = builtin;
  return {
    ...metadata,
    id,
    name: id === "default" ? `Default (${builtin.name})` : builtin.name,
    api: API_ID,
    provider: PROVIDER_ID,
    baseUrl: "process://claude-code",
  };
}

/** Convert a Claude Code catalog row into Pi's built-in Anthropic naming and pricing. */
export function modelFromDiscovery(info: DiscoveredClaudeModel): ClaudeCodeModel {
  const id = canonicalModelId(info);
  const builtinId = id === "default" ? withoutContextSuffix(info.resolvedModel || "") : id;
  const builtin = BUILTIN_ANTHROPIC_MODELS[builtinId];
  NATIVE_ROUTE_BY_ID.set(id, info.value);
  NATIVE_TOOL_CHANGES_BY_ID.set(id, builtin?.compat?.supportsMidConvoToolChanges === true);
  ADAPTIVE_THINKING_BY_ID.set(id, info.supportsAdaptiveThinking === true);
  THINKING_OFF_SHAPE_BY_ID.set(id, thinkingOffShapeOf(builtinId));
  return builtin ? fromBuiltin(info, id, builtin) : fallbackModel(info, id, builtinId);
}

export const CLAUDE_CODE_MODELS: ClaudeCodeModel[] = FALLBACK_DISCOVERY.map(modelFromDiscovery);

export function nativeModel(model: string): string {
  const direct = NATIVE_ROUTE_BY_ID.get(model);
  if (direct) return direct;
  if (model === "default") return model;
  const canonical = canonicalRoute(model);
  return model.endsWith("[1m]") ? `${canonical}[1m]` : canonical;
}

function canonicalRoute(model: string): string {
  const withoutSuffix = withoutContextSuffix(model);
  return ALIASES[withoutSuffix] ?? withoutSuffix;
}

/** Whether Claude Code reports adaptive thinking for this model. Unknown models are assumed to support it. */
export function supportsAdaptiveThinking(model: string): boolean {
  const canonical = canonicalRoute(model);
  return ADAPTIVE_THINKING_BY_ID.get(model) ?? ADAPTIVE_THINKING_BY_ID.get(canonical) ?? true;
}

/** Wire shape for off, not a capability check. Unknown models keep "disabled". */
export function thinkingOffShape(model: string): ThinkingOffShape {
  const canonical = canonicalRoute(model);
  return THINKING_OFF_SHAPE_BY_ID.get(model) ?? THINKING_OFF_SHAPE_BY_ID.get(canonical) ?? thinkingOffShapeOf(canonical);
}

/** Whether Anthropic currently accepts native mid-conversation tool blocks for this route. */
export function supportsNativeToolChanges(model: string): boolean {
  const canonical = canonicalRoute(model);
  return (
    NATIVE_TOOL_CHANGES_BY_ID.get(model) ??
    NATIVE_TOOL_CHANGES_BY_ID.get(canonical) ??
    BUILTIN_ANTHROPIC_MODELS[canonical]?.compat?.supportsMidConvoToolChanges === true
  );
}

export function modelForDiscoveredRoute(route: string, label?: string): ClaudeCodeModel | undefined {
  const canonical = withoutContextSuffix(ALIASES[withoutContextSuffix(route)] ?? route);
  const known = CLAUDE_CODE_MODELS.find((model) => model.id === canonical);
  return known ? { ...known, name: label ? `${label} (Claude Code)` : known.name } : undefined;
}
