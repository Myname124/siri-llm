import assert from "node:assert/strict";
import { test } from "node:test";
import { surge } from "./surge-global.mjs";
import { buildRequest, parseResponse } from "../src/llm.mjs";
import { parseImageResponse } from "../src/image.mjs";
import { buildView } from "../src/web-api.mjs";
import { recallConversation, rememberConversation } from "../src/session.mjs";
import { stripImages } from "../src/siri.mjs";

/**
 * 上游返回「合法 JSON 但不是预期形状」时，过去会抛 TypeError，用户看到的是
 * 「原因：Cannot read properties of null (reading 'type')」这种技术报错。
 * 现在一律变成一句能看懂的 UpstreamError。
 */
test("上游返回 null / 数组里混 null 之类的形状，不再抛 TypeError", () => {
	// 整个响应不是对象：给出能看懂的报错
	assert.throws(() => parseResponse(200, "null", "application/json"), error => error.name === "UpstreamError");

	// 数组里混了 null：跳过坏元素，当「没有内容」处理（上层会显示「模型没有返回内容」），而不是崩掉
	for (const body of ['{"output":[null]}', '{"output":[{"type":"message","content":[null]}]}', '{"content":[null]}']) {
		assert.deepEqual(parseResponse(200, body, "application/json"), { text: "", toolCalls: [] }, `body=${body}`);
	}

	// 工具调用列表里混了 null：跳过它，当普通回答处理
	assert.deepEqual(parseResponse(200, '{"choices":[{"message":{"tool_calls":[null],"content":"好的"}}]}', "application/json"), { text: "好的", toolCalls: [] });

	assert.throws(() => parseImageResponse(200, "null", "application/json"), error => error.name === "UpstreamError");
	assert.throws(() => parseImageResponse(200, '{"candidates":[{"content":{"parts":[null]}}]}', "application/json"), error => error.name === "UpstreamError");
});

/**
 * 不少中转无视 stream:false 仍然回 SSE，中间还夹着心跳。过去只要有一行不是 JSON，
 * 整个回答就变成「Unexpected token 'p', "ping" is not valid JSON」。
 */
test("SSE 里的心跳行、多行 data: 不再让整次请求失败", () => {
	const withPing = parseResponse(200, 'data: {"choices":[{"delta":{"content":"你好"}}]}\n\ndata: ping\n\n', "text/event-stream");
	assert.equal(withPing.text, "你好");

	const multiline = parseResponse(200, 'data: {"choices":[{"message":\ndata: {"content":"你好"}}]}\n\n', "text/event-stream");
	assert.equal(multiline.text, "你好");

	// 全是非 JSON 的分片时，仍然要给出能看懂的报错
	assert.throws(() => parseResponse(200, "data: ping\n\n", "text/event-stream"), error => error.name === "UpstreamError");
});

/**
 * Claude 要求消息以 user 开头、role 交替。追问时取回的前文被裁剪过，或用户连发两次，
 * 过去会把不合规的消息原样发出去，上游回 400，用户看到「上游返回 400」。
 */
test("Claude 格式会把相邻同角色消息合并、去掉开头的 assistant，保证能通过上游校验", () => {
	const cfg = {
		ok: true, provider: "claude", label: "Claude", format: "anthropic",
		baseURL: "https://api.anthropic.com/v1", key: "k", model: "m", vision: true,
		site: "", thirdParty: false, maxTokens: undefined, timeout: 60,
	};
	const roles = messages => JSON.parse(buildRequest(cfg, "sys", messages).body).messages.map(m => m.role);

	assert.deepEqual(
		roles([
			{ role: "user", parts: [{ type: "text", text: "一" }] },
			{ role: "user", parts: [{ type: "text", text: "二" }] },
		]),
		["user"],
		"连续两条用户消息要合并成一条",
	);

	assert.deepEqual(
		roles([
			{ role: "assistant", parts: [{ type: "text", text: "之前的回答" }] },
			{ role: "user", parts: [{ type: "text", text: "继续" }] },
		]),
		["user"],
		"开头的 assistant 要去掉",
	);

	// 全空也要给一条，否则上游会因为 messages 为空直接 400
	assert.deepEqual(roles([]), ["user"]);
});

/** 存下来的会话可能是旧版本写的、写了一半的，过去会让追问直接抛错并退回千问 */
test("会话数据形状不对时，追问不会崩，只是丢掉坏消息", () => {
	surge.reset();
	globalThis.$argument = 'LogLevel="OFF"';
	surge.store.set(
		"SiriLLMSessions",
		JSON.stringify({ sess_a: { t: Date.now(), messages: [{ role: "user" }, { role: "assistant", parts: null }, { nope: 1 }, { role: "user", parts: [{ type: "text", text: "好的" }] }] } }),
	);

	const recalled = recallConversation("sess_a");
	assert.deepEqual(recalled, [{ role: "user", parts: [{ type: "text", text: "好的" }] }]);

	// 写入时也不该把坏数据带进去
	assert.equal(rememberConversation("sess_b", [{ role: "user" }, { role: "user", parts: [{ type: "text", text: "新的话" }] }]), true);
	assert.deepEqual(recallConversation("sess_b").at(-1), { role: "user", parts: [{ type: "text", text: "新的话" }] });
});

/** 状态里混进 null 时，设置面板过去会整页报错 */
test("状态记录里有坏数据时，面板照常打开", () => {
	surge.reset();
	globalThis.$argument = 'Provider="grok"&GrokKey="sk-1234567890ab"&LogLevel="OFF"';
	for (const state of [{ history: [null] }, { history: ["x"] }, { ok: "3" }, { last: null }, { images: [null] }, []]) {
		surge.store.set("SiriLLM", JSON.stringify(state));
		const view = buildView();
		assert.equal(typeof view.stats.total, "number");
		assert.ok(Array.isArray(view.history));
	}
});

/** 把图片换成文字说明时，坏消息不该让整次请求崩 */
test("stripImages 遇到坏消息时返回空列表而不是抛错", () => {
	assert.deepEqual(stripImages([{ role: "user", parts: null }]), [{ role: "user", parts: [] }]);
	assert.deepEqual(stripImages(null), []);
});
