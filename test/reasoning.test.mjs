import assert from "node:assert/strict";
import { test } from "node:test";
import { surge } from "./surge-global.mjs";
import { resolveConfig } from "../src/config.mjs";
import { buildRequest } from "../src/llm.mjs";
import { reasoningParams } from "../src/providers.mjs";

/**
 * 思考强度是自由填写的，各家写法不一样。这里锁住「留空跟随预设、填了就覆盖」这条规则。
 */

const messages = [{ role: "user", parts: [{ type: "text", text: "你好" }] }];

/** 走完整的 resolveConfig + buildRequest，拿到真正会发出去的请求体 */
function bodyOf(args) {
	const cfg = resolveConfig(args);
	assert.equal(cfg.ok, true, `配置应该成功：${cfg.error}`);
	return JSON.parse(buildRequest(cfg, "sys", messages).body);
}

test("思考强度留空时，沿用各家原来的默认值", () => {
	assert.equal(bodyOf({ Provider: "grok", GrokKey: "k" }).reasoning_effort, "low");
	assert.equal(bodyOf({ Provider: "openai", OpenAIKey: "k" }).reasoning_effort, "none");
	assert.deepEqual(bodyOf({ Provider: "deepseek", DeepSeekKey: "k" }).thinking, { type: "disabled" });
});

test("思考强度填了之后，覆盖预设的默认值", () => {
	assert.equal(bodyOf({ Provider: "grok", GrokKey: "k", Reasoning: "high" }).reasoning_effort, "high");
	// 预设给 luna 带的是 none，用户选了 high 就要以用户为准
	assert.equal(bodyOf({ Provider: "openai", OpenAIKey: "k", Reasoning: "high" }).reasoning_effort, "high");
	// DeepSeek 预设关着思考，用户填 high 就要打开
	assert.deepEqual(bodyOf({ Provider: "deepseek", DeepSeekKey: "k", Reasoning: "high" }).thinking, { type: "enabled" });
	assert.deepEqual(bodyOf({ Provider: "deepseek", DeepSeekKey: "k", Reasoning: "none" }).thinking, { type: "disabled" });
});

test("思考强度可以填各家自己的值，原样发给 OpenAI 兼容接口", () => {
	assert.equal(bodyOf({ Provider: "grok", GrokKey: "k", Reasoning: "minimal" }).reasoning_effort, "minimal");
	assert.equal(bodyOf({ Provider: "relay", RelayURL: "https://x.test/v1", RelayModel: "m", Reasoning: "custom-level" }).reasoning_effort, "custom-level");
	// off / disabled 这类写法统一成 none
	assert.equal(bodyOf({ Provider: "grok", GrokKey: "k", Reasoning: "off" }).reasoning_effort, "none");
});

test("Claude 格式：填数字当预算 token，填档位名按表换算，并自动调大 max_tokens", () => {
	const byNumber = bodyOf({ Provider: "claude", ClaudeKey: "k", Reasoning: "8000" });
	assert.deepEqual(byNumber.thinking, { type: "enabled", budget_tokens: 8000 });
	assert.ok(byNumber.max_tokens > 8000, "max_tokens 必须大于 budget_tokens，否则上游直接 400");

	const byLevel = bodyOf({ Provider: "claude", ClaudeKey: "k", Reasoning: "low" });
	assert.deepEqual(byLevel.thinking, { type: "enabled", budget_tokens: 1024 });

	// 用户自己设了更小的 MaxTokens 时，也要被顶上去
	const small = bodyOf({ Provider: "claude", ClaudeKey: "k", Reasoning: "high", MaxTokens: "500" });
	assert.ok(small.max_tokens > small.thinking.budget_tokens);

	assert.deepEqual(bodyOf({ Provider: "claude", ClaudeKey: "k", Reasoning: "none" }).thinking, { type: "disabled" });
});

test("思考强度里混进中文时不会发给上游（模块参数里可能写中文）", () => {
	assert.deepEqual(reasoningParams("很高", { format: "openai", provider: "grok" }), { body: {} });
	assert.deepEqual(reasoningParams("  ", { format: "openai", provider: "grok" }), { body: {} });
	assert.deepEqual(reasoningParams("high", { format: "openai", provider: "grok" }), { body: { reasoning_effort: "high" } });
});

test("面板能保存思考强度，非 ASCII 的值会被拒绝", async () => {
	surge.reset();
	const { normalizeValues } = await import("../src/settings-rules.mjs");

	assert.deepEqual(normalizeValues({ Reasoning: "high" }), { values: { Reasoning: "high" }, errors: [] });
	assert.deepEqual(normalizeValues({ Reasoning: "" }), { values: { Reasoning: "" }, errors: [] });
	assert.deepEqual(normalizeValues({ Reasoning: "4096" }), { values: { Reasoning: "4096" }, errors: [] });

	const bad = normalizeValues({ Reasoning: "很高" });
	assert.equal(bad.errors.length, 1);
	assert.match(bad.errors[0].error, /只能填英文/);
});
