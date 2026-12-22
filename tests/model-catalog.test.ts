import assert from "node:assert/strict";
import test from "node:test";
import { clampThinkingLevel, getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import {
  CLAUDE_CODE_MODELS,
  modelForDiscoveredRoute,
  modelFromDiscovery,
  nativeModel,
  supportsNativeToolChanges,
  thinkingOffShape,
} from "../src/shared/model-catalog.ts";

test("T002 fallback ids, native routes and aliases match Claude Code 2.1.354", () => {
  const routes = [
    ["default", "default"],
    ["claude-opus-5-6", "opus"],
    ["claude-fable-5-2", "fable"],
    ["claude-sonnet-5-6", "sonnet"],
    ["claude-haiku-5-5", "haiku"],
  ] as const;
  assert.deepEqual(CLAUDE_CODE_MODELS.map((model) => model.id), routes.map(([id]) => id));
  for (const [id, route] of routes) {
    assert.equal(nativeModel(id), route);
    assert.equal(modelForDiscoveredRoute(route)?.id, id);
    assert.equal(supportsNativeToolChanges(id), true, id);
  }
  assert.equal(nativeModel("opus[1m]"), "claude-opus-5-6[1m]");
  assert.equal(nativeModel("sonnet[1m]"), "claude-sonnet-5-6[1m]");
  assert.equal(supportsNativeToolChanges("claude-sonnet-5"), false);
});

test("T002 discovery without resolvedModel uses current aliases but explicit older routes win", () => {
  const info = { displayName: "Sonnet", description: "Efficient", supportsAdaptiveThinking: true };
  assert.equal(modelFromDiscovery({ ...info, value: "sonnet" }).id, "claude-sonnet-5-6");
  assert.equal(modelFromDiscovery({ ...info, value: "sonnet", resolvedModel: "claude-sonnet-5-5[1m]" }).id, "claude-sonnet-5-5");
  assert.equal(nativeModel("claude-sonnet-5-5"), "sonnet");
  const fable = { displayName: "Fable", description: "Fable 5.2", supportsAdaptiveThinking: true };
  assert.equal(modelFromDiscovery({ ...fable, value: "claude-fable-5-2[1m]" }).id, "claude-fable-5-2");
  assert.equal(nativeModel("claude-fable-5-2"), "claude-fable-5-2[1m]");
  modelFromDiscovery({ ...fable, value: "fable" });
  assert.equal(nativeModel("claude-fable-5-2"), "fable");
});

test("T002 maps discovered aliases to stable canonical Pi model ids", () => {
  const opus = modelFromDiscovery({
    value: "opus[1m]",
    resolvedModel: "claude-opus-5-6[1m]",
    displayName: "Opus (1M context)",
    description: "Opus 5.6 with 1M context",
    supportsEffort: true,
    supportedEffortLevels: ["low", "high", "max"],
    supportsAdaptiveThinking: true,
  });
  assert.equal(opus.id, "claude-opus-5-6");
  assert.equal(opus.name, "Claude Opus 5.6");
  assert.equal(opus.contextWindow, 1_000_000);
  assert.deepEqual(opus.cost, { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 });
  assert.deepEqual(opus.thinkingLevelMap, {
    off: null,
    minimal: null,
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: "xhigh",
    max: "max",
  });

  const future = modelFromDiscovery({
    value: "future",
    resolvedModel: "claude-future-1",
    displayName: "Future",
    description: "A newly available model",
  });
  assert.equal(future.id, "claude-future-1");
  assert.equal(future.cost.input, 0);
});

test("T003 Pi excludes off for adaptive-only models but allows it for Haiku", () => {
  for (const model of CLAUDE_CODE_MODELS) {
    const haiku = model.id === "claude-haiku-5-5";
    assert.equal(getSupportedThinkingLevels(model).includes("off"), haiku, model.id);
    if (model.id.endsWith("-5-6") || model.id === "default") {
      assert.equal(clampThinkingLevel(model, "off"), "low", model.id);
    }
  }
});

test("T003 thinkingOffShape returns between_tools only for claude-sonnet-5-5", () => {
  assert.equal(thinkingOffShape("claude-sonnet-5-5"), "between_tools");
  assert.equal(thinkingOffShape("claude-sonnet-5-5[1m]"), "between_tools");
  for (const model of [
    "sonnet",
    "claude-sonnet-5-6",
    "claude-sonnet-5-6[1m]",
    "claude-opus-5-6",
    "claude-fable-5-2",
    "claude-opus-5-5",
    "claude-fable-5-1",
    "claude-haiku-5-5",
    "claude-sonnet-5",
    "claude-haiku-4-5-20251001",
    "claude-future-1",
    "default",
  ]) {
    assert.equal(thinkingOffShape(model), "disabled", model);
  }
});

test("thinkingOffShape follows the model that discovery resolves", () => {
  const sonnet = modelFromDiscovery({
    value: "sonnet",
    resolvedModel: "claude-sonnet-5-5",
    displayName: "Sonnet",
    description: "Sonnet 5.5 · Efficient for routine tasks",
    supportsEffort: true,
    supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
    supportsAdaptiveThinking: true,
  });
  assert.equal(sonnet.id, "claude-sonnet-5-5");
  assert.equal(thinkingOffShape(sonnet.id), "between_tools");

  const defaultInfo = {
    value: "default",
    displayName: "Default (recommended)",
    description: "Default model",
    supportsAdaptiveThinking: true,
  };
  modelFromDiscovery({ ...defaultInfo, resolvedModel: "claude-sonnet-5-5[1m]" });
  assert.equal(thinkingOffShape("default"), "between_tools");
  modelFromDiscovery({ ...defaultInfo, resolvedModel: "claude-sonnet-5-6[1m]" });
  assert.equal(thinkingOffShape("default"), "disabled");
  modelFromDiscovery({ ...defaultInfo, resolvedModel: undefined });
  assert.equal(thinkingOffShape("default"), "disabled");
  modelFromDiscovery({ ...defaultInfo, resolvedModel: "claude-opus-5-6" });
});
