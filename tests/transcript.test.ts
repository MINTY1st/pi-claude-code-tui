import assert from "node:assert/strict";
import test from "node:test";
import type { AssistantMessage, Message, Tool } from "@earendil-works/pi-ai";
import {
  buildExtraBody,
  getInitialSystemMessages,
  getInitialUserPrefix,
  makeReplayDiagnostic,
  normalizeInputSchema,
  prepareFrames,
  prepareNativeTranscript,
  prepareTools,
  TOOL_PREFIX,
} from "../src/request/transcript.ts";
import { modelFromDiscovery } from "../src/shared/model-catalog.ts";

const usage = {
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

test("prepares replay frames and groups tool results", () => {
  const assistant: AssistantMessage = {
    role: "assistant",
    api: "test",
    provider: "claude-code",
    model: "sonnet",
    content: [
      { type: "thinking", thinking: "private", thinkingSignature: "signed" },
      { type: "text", text: "checking" },
      { type: "toolCall", id: "t1", name: "read", arguments: { path: "a" } },
      { type: "toolCall", id: "t2", name: "read", arguments: { path: "b" } },
    ],
    usage,
    stopReason: "toolUse",
    timestamp: 1,
  };
  const messages: Message[] = [
    { role: "system", content: "system", timestamp: 0 },
    { role: "user", content: "inspect", timestamp: 1 },
    assistant,
    {
      role: "toolResult",
      toolCallId: "t1",
      toolName: "read",
      content: [{ type: "text", text: "A" }],
      isError: false,
      timestamp: 2,
    },
    {
      role: "toolResult",
      toolCallId: "t2",
      toolName: "read",
      content: [{ type: "text", text: "B" }],
      isError: false,
      timestamp: 2,
    },
  ];

  const frames = prepareFrames(messages);
  assert.equal(frames.length, 3);
  assert.equal(frames[0]?.shouldQuery, false);
  assert.equal(frames[1]?.type, "assistant");
  assert.equal((frames[1]?.message.content[2] as { name: string }).name, `${TOOL_PREFIX}read`);
  assert.equal(frames[2]?.message.content.length, 2);
  assert.equal(frames[2]?.shouldQuery, undefined);
});

test("replays native signed blocks only while the visible projection is unchanged", () => {
  const assistant: AssistantMessage = {
    role: "assistant",
    api: "test",
    provider: "claude-code",
    model: "sonnet",
    content: [
      { type: "thinking", thinking: "private", thinkingSignature: "signed" },
      { type: "text", text: "visible" },
    ],
    usage,
    stopReason: "stop",
    timestamp: 1,
  };
  const native = {
    id: "m1",
    role: "assistant" as const,
    content: [
      { type: "thinking" as const, thinking: "private", signature: "signed", extra: "preserved" },
      { type: "text" as const, text: "visible" },
    ],
    stop_reason: "end_turn",
  };
  const nativePrefix = [{ type: "text", text: "<system-reminder>stable</system-reminder>" }];
  const nativeSystems = [{ role: "system", content: [{ type: "text", text: "environment" }] }];
  assistant.diagnostics = [makeReplayDiagnostic(native, assistant, nativePrefix, nativeSystems) as never];

  assert.deepEqual(getInitialUserPrefix([assistant]), nativePrefix);
  assert.deepEqual(getInitialSystemMessages([assistant]), nativeSystems);
  const original = prepareFrames([
    { role: "user", content: "go", timestamp: 0 },
    assistant,
    { role: "user", content: "again", timestamp: 2 },
  ]);
  assert.equal((original[1]?.message.content[0] as { extra?: string }).extra, "preserved");

  assistant.content[1] = { type: "text", text: "edited" };
  const edited = prepareFrames([
    { role: "user", content: "go", timestamp: 0 },
    assistant,
    { role: "user", content: "again", timestamp: 2 },
  ]);
  assert.deepEqual(edited[1]?.message.content, [{ type: "text", text: "edited" }]);
});

test("builds cache-stable native tool declarations and chronological system changes", () => {
  const alpha = {
    name: "alpha",
    description: "alpha",
    parameters: { type: "object", properties: {} },
  } as unknown as Tool;
  const beta = {
    name: "beta",
    description: "beta",
    parameters: { type: "object", properties: {} },
  } as unknown as Tool;
  const assistant: AssistantMessage = {
    role: "assistant",
    api: "test",
    provider: "claude-code",
    model: "opus",
    content: [{ type: "text", text: "one" }],
    usage,
    stopReason: "stop",
    timestamp: 3,
  };
  const messages: Message[] = [
    { role: "system", content: "base", toolsAdded: [alpha], timestamp: 0 },
    { role: "user", content: "first", timestamp: 1 },
    { role: "system", content: "beta is available", toolsAdded: [beta], timestamp: 2 },
    assistant,
    { role: "system", content: "alpha is gone", toolsRemoved: [{ name: "alpha" }], timestamp: 4 },
    { role: "user", content: "second", timestamp: 5 },
  ];

  const plan = prepareNativeTranscript(messages, true)!;
  assert.deepEqual(
    plan.requestTools.map((tool) => [tool.name, tool.defer_loading ?? false]),
    [
      [`${TOOL_PREFIX}alpha`, false],
      ["__pi_deferred_placeholder__", true],
      [`${TOOL_PREFIX}beta`, true],
    ],
  );
  assert.deepEqual(plan.requestTools[0]?.cache_control, { type: "ephemeral", ttl: "1h" });
  assert.equal(plan.systemInjections[0]?.beforeAssistant, 0);
  assert.deepEqual(plan.systemInjections[0]?.content, [
    { type: "text", text: "beta is available" },
    { type: "tool_addition", tool: { type: "tool_reference", name: `${TOOL_PREFIX}beta` } },
  ]);
  assert.equal(plan.systemInjections[1]?.beforeAssistant, null);
  assert.deepEqual(plan.systemInjections[1]?.content, [
    { type: "text", text: "alpha is gone" },
    { type: "tool_removal", tool: { type: "tool_reference", name: `${TOOL_PREFIX}alpha` } },
  ]);

  assert.equal(prepareNativeTranscript(messages, false), undefined);
  assert.equal(
    prepareNativeTranscript(
      [
        { role: "system", content: "base", timestamp: 0 },
        { role: "system", content: "late", toolsAdded: [alpha], timestamp: 1 },
        { role: "user", content: "go", timestamp: 2 },
      ],
      true,
    ),
    undefined,
  );
  assert.equal(
    prepareNativeTranscript(
      [
        ...messages,
        { role: "system", content: "", toolsAdded: [{ ...alpha, description: "changed" }], timestamp: 6 },
      ],
      true,
    ),
    undefined,
  );
});

test("normalizes tool schemas and builds native generation fields", () => {
  const tools = [
    {
      name: "probe",
      description: "probe",
      parameters: {
        type: "object",
        properties: { value: { anyOf: [{ type: "string" }, { type: "null" }] } },
        required: ["value"],
      },
    },
  ] as unknown as Tool[];
  const prepared = prepareTools(tools);
  assert.equal(prepared.manifest[0]?.name, "probe");
  assert.equal(prepared.nativeTools[0]?.name, `${TOOL_PREFIX}probe`);
  assert.deepEqual(
    normalizeInputSchema({ oneOf: [{ type: "object" }, { type: "string" }] }),
    { type: "object", properties: {} },
  );
  assert.deepEqual(buildExtraBody("claude-sonnet-5", prepared.nativeTools, { reasoning: "minimal" }), {
    tools: prepared.nativeTools,
    thinking: { type: "adaptive", display: "summarized" },
    output_config: { effort: "low" },
  });
  assert.deepEqual(buildExtraBody("claude-haiku-4-5-20251001", [], {}), {
    tools: [],
    thinking: { type: "disabled" },
    context_management: { edits: [] },
  });
});

test("T003 buildExtraBody summarizes adaptive thinking for every reasoning level and route", () => {
  assert.deepEqual(buildExtraBody("claude-opus-5-6", [], { reasoning: "high" }), {
    tools: [],
    thinking: { type: "adaptive", display: "summarized" },
    output_config: { effort: "high" },
  });
  for (const reasoning of ["low", "medium", "xhigh"] as const) {
    const body = buildExtraBody("claude-sonnet-5-6", [], { reasoning });
    assert.deepEqual(body.thinking, { type: "adaptive", display: "summarized" });
    assert.deepEqual(body.output_config, { effort: reasoning });
  }
  for (const modelId of ["claude-future-1", "claude-opus-5-6[1m]"]) {
    assert.deepEqual(buildExtraBody(modelId, [], { reasoning: "minimal" }).thinking, {
      type: "adaptive",
      display: "summarized",
    });
  }
});

test("buildExtraBody keeps thinking disabled without display when reasoning is absent", () => {
  const expected = {
    tools: [],
    thinking: { type: "disabled" },
    context_management: { edits: [] },
  };
  assert.deepEqual(buildExtraBody("claude-opus-5-5", [], {}), expected);
  assert.deepEqual(buildExtraBody("claude-opus-5-5", []), expected);
});

test("buildExtraBody turns thinking off with between_tools on claude-sonnet-5-5", () => {
  const expected = {
    tools: [],
    thinking: { type: "between_tools" },
    context_management: { edits: [] },
  };
  assert.deepEqual(buildExtraBody("claude-sonnet-5-5", [], {}), expected);
  assert.deepEqual(buildExtraBody("claude-sonnet-5-5", []), expected);
  assert.deepEqual(buildExtraBody("claude-sonnet-5-5[1m]", [], {}), expected);
});

test("T003 buildExtraBody sends disabled if a caller forces off outside the between_tools list", () => {
  for (const modelId of [
    "claude-sonnet-5-6",
    "claude-opus-5-6",
    "claude-fable-5-2",
    "claude-haiku-5-5",
    "claude-sonnet-5",
    "claude-haiku-4-5-20251001",
    "claude-opus-5-5",
    "claude-fable-5-1",
    "claude-future-1",
  ]) {
    assert.deepEqual(buildExtraBody(modelId, [], {}), {
      tools: [],
      thinking: { type: "disabled" },
      context_management: { edits: [] },
    }, modelId);
  }
});

test("buildExtraBody keeps adaptive thinking on claude-sonnet-5-5 when reasoning is set", () => {
  assert.deepEqual(buildExtraBody("claude-sonnet-5-5", [], { reasoning: "minimal", maxTokens: 256 }), {
    tools: [],
    max_tokens: 256,
    thinking: { type: "adaptive", display: "summarized" },
    output_config: { effort: "low" },
  });
  for (const reasoning of ["low", "medium", "high", "xhigh"] as const) {
    const body = buildExtraBody("claude-sonnet-5-5", [], { reasoning });
    assert.deepEqual(body.thinking, { type: "adaptive", display: "summarized" });
    assert.deepEqual(body.output_config, { effort: reasoning });
    assert.equal("context_management" in body, false);
  }
});

test("buildExtraBody returns an independent thinking-off object on every call", () => {
  const first = buildExtraBody("claude-sonnet-5-5", [], {});
  const second = buildExtraBody("claude-sonnet-5-5", [], {});
  assert.notEqual(first.thinking, second.thinking);
  assert.notEqual(first.context_management, second.context_management);
  (first.thinking as Record<string, unknown>).type = "tampered";
  assert.deepEqual(second.thinking, { type: "between_tools" });
});

test("buildExtraBody omits thinking for models without adaptive thinking when reasoning is set", () => {
  modelFromDiscovery({
    value: "claude-haiku-4-5-20251001",
    displayName: "Haiku 4.5",
    description: "Haiku 4.5 · Fastest for quick answers",
  });
  const body = buildExtraBody("claude-haiku-4-5-20251001", [], { reasoning: "low" });
  assert.equal("thinking" in body, false);
  assert.deepEqual(body.output_config, { effort: "low" });
});

test("buildExtraBody keeps max_tokens alongside summarized thinking", () => {
  const body = buildExtraBody("claude-sonnet-5", [], { reasoning: "high", maxTokens: 1024 });
  assert.equal(body.max_tokens, 1024);
  assert.deepEqual(body.thinking, { type: "adaptive", display: "summarized" });
});

test("buildExtraBody leaves inputs untouched and returns independent bodies", () => {
  const nativeTools = [{ name: "probe", input_schema: { type: "object" } }];
  const options = { reasoning: "low" as const, maxTokens: 512 };
  const clonedTools = structuredClone(nativeTools);
  const clonedOptions = structuredClone(options);
  const first = buildExtraBody("claude-sonnet-5", nativeTools, options);
  const second = buildExtraBody("claude-sonnet-5", nativeTools, options);
  assert.deepEqual(nativeTools, clonedTools);
  assert.deepEqual(options, clonedOptions);
  assert.notEqual(first.thinking, second.thinking);
  (first.thinking as Record<string, unknown>).display = "tampered";
  assert.deepEqual(second.thinking, { type: "adaptive", display: "summarized" });
});
