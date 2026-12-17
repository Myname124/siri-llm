import { USER_AGENT } from "./constants.mjs";
import { fetch, wait } from "./deps.mjs";
import { headerOf } from "./headers.mjs";
import { log } from "./log.mjs";
import { describeNow } from "./now.mjs";
import { reasoningParams } from "./providers.mjs";
import { DEFAULT_AZURE_VERSION } from "./urls.mjs";

export const ANTHROPIC_VERSION = "2023-06-01";
/** Claude 必须带 max_tokens；用户没填时用这个值。Sonnet 5.5 默认会先思考，思考也占这份额度，太小会把回答挤没 */
const ANTHROPIC_DEFAULT_MAX_TOKENS = 16000;

/** 模型服务返回的错误。message 是可以直接给用户看的中文，status 是 HTTP 状态码（网络层面的失败没有） */
export class UpstreamError extends Error {
	constructor(message, status) {
		super(message);
		this.name = "UpstreamError";
		this.status = status;
	}
}

/**
 * 判断这个错误是不是「模型 / 中转不支持工具调用」。是的话可以去掉工具再试一次（Claude 的管理员关了联网搜索时，400 里只说 web search is not enabled，也算）。
 * 正则里的「工具」用 Unicode 转义写，保证打包后的脚本全是 ASCII。
 * @param {unknown} error 捕获到的错误
 * @returns {boolean} 是否应该改用不带工具的请求重试
 */
export const toolsRejected = error => error instanceof UpstreamError && [400, 404, 422].includes(error.status) && /tool|function|web.?search|\u5de5\u5177/i.test(error.message);

/**
 * \u5224\u65ad\u8fd9\u4e2a\u9519\u8bef\u662f\u4e0d\u662f\u300c\u6a21\u578b\u4e0d\u63a5\u53d7\u56fe\u7247\u300d\uff08\u6587\u5b57\u6a21\u578b\u6536\u5230\u56fe\u7247\u65f6\uff0c\u670d\u52a1\u5546\u901a\u5e38\u56de 400 / 415 / 422 \u5e76\u63d0\u5230 image\uff09\u3002
 * \u7528\u6765\u5728\u5931\u8d25\u8bf4\u660e\u91cc\u63d0\u9192\u7528\u6237\uff1a\u8fd9\u4e2a\u6a21\u578b\u53ef\u80fd\u4e0d\u80fd\u8bc6\u56fe\u3002\u6b63\u5219\u91cc\u7684\u300c\u56fe\u300d\u7528 Unicode \u8f6c\u4e49\u5199\uff0c\u4fdd\u8bc1\u6253\u5305\u540e\u7684\u811a\u672c\u5168\u662f ASCII\u3002
 * @param {unknown} error \u6355\u83b7\u5230\u7684\u9519\u8bef
 * @returns {boolean} \u662f\u4e0d\u662f\u56fe\u7247\u88ab\u62d2\u7edd\u4e86
 */
export const imageRejected = error => error instanceof UpstreamError && [400, 415, 422].includes(error.status) && /image|vision|multimodal|multi-modal|input_image|\u56fe/i.test(error.message);

/**
 * 网络请求失败时，把错误变成一句话（Surge 的 $httpClient 回调给的错误可能是字符串）。
 * @param {unknown} error 捕获到的错误
 * @returns {string} 错误说明
 */
export const failureText = error => (typeof error === "string" ? error : (error?.message ?? String(error)));

/** 连接被对方断开一类的瞬时错误（不含超时）：多半是复用了已经失效的空闲连接，重发一次就能通 */
const DROPPED = /\bEOF\b|connection reset|broken pipe|socket hang up|stream closed|unexpected end/i;
/** 上游回 503 是模型太忙（Gemini 的「high demand」就是这样）：隔一会儿再发一次，多半就通了 */
const BUSY_STATUS = 503;
const BUSY_PAUSE_MS = 1000;
/** 剩下的时间不到这么多秒，就不重发了 */
const MIN_RETRY_SECONDS = 10;
/** 一次请求至少要留这么多秒，否则底层会把 0 当成「不超时」，或者直接当成超时立刻失败 */
const MIN_TIMEOUT_SECONDS = 1;

/**
 * 发请求。连接被对方断开、或上游回 503（太忙），剩下的时间又够用时，自动重发一次（重发的超时是剩下的时间）。
 * 断开的连接马上重发；503 隔 1 秒再发。只重发一次，重发之后仍然失败就把第二次的结果交出去。
 * 不加 Connection: close：上游走 HTTP/2 时这是非法的头，而断掉的连接本来就已经被连接池丢掉了。
 * @param {object} request 交给 fetch 的请求，timeout 单位是秒
 * @param {() => number} [now] 当前毫秒时间，供测试注入
 * @param {(ms:number) => Promise<void>} [pause] 等待一会儿，供测试注入
 * @returns {Promise<object>} 响应
 */
export async function fetchWithRetry(request, now = Date.now, pause = wait) {
	const started = now();
	const secondsLeft = () => Math.floor(((Number(request.timeout) || 0) * 1000 - (now() - started)) / 1000);
	let response;
	let left;
	try {
		response = await fetch(request);
	} catch (error) {
		left = secondsLeft();
		if (!DROPPED.test(failureText(error)) || left < MIN_RETRY_SECONDS) throw error;
		return fetch({ ...request, timeout: Math.max(MIN_TIMEOUT_SECONDS, left) });
	}
	if (response.status !== BUSY_STATUS) return response;
	left = secondsLeft();
	if (left < MIN_RETRY_SECONDS) return response;
	log.info(`上游回 ${BUSY_STATUS}（太忙），${BUSY_PAUSE_MS / 1000} 秒后重发一次`);
	await pause(BUSY_PAUSE_MS);
	return fetch({ ...request, timeout: Math.max(MIN_TIMEOUT_SECONDS, left - BUSY_PAUSE_MS / 1000) });
}

/**
 * 拼出接口地址。用户已经写到完整接口（以 path 结尾）时原样使用。
 * @param {string} baseURL 接口前缀，如 https://api.x.ai/v1
 * @param {string} path 接口路径，如 /chat/completions
 * @returns {string} 完整地址
 */
export function endpoint(baseURL, path) {
	const base = baseURL.trim().replace(/\/+$/, "");
	return base.endsWith(path) ? base : `${base}${path}`;
}

/**
 * 接口前缀。用户有时会把完整的接口地址（…/chat/completions、…/messages 或 …/responses）填进来，去掉末尾的接口路径，剩下的就是前缀。
 * @param {string} baseURL 用户填写的地址
 * @returns {string} 前缀，如 https://api.x.ai/v1
 */
export const apiRoot = baseURL => baseURL.trim().replace(/\/+$/, "").replace(/\/(?:chat\/completions|messages|responses)$/, "");

/**
 * 各家的认证请求头。Claude 格式用 x-api-key；第三方中转（中转和自定义服务商）对 Claude 格式的认证方式不一，两种都带上；
 * Azure OpenAI 用 api-key；其余用 Authorization: Bearer。
 * @param {{format:string,provider:string,key:string,thirdParty?:boolean}} cfg 配置
 * @returns {Record<string, string>} 请求头（没有密钥时只有版本头或为空）
 */
export function authHeaders(cfg) {
	if (cfg.format === "anthropic") {
		const headers = { "anthropic-version": ANTHROPIC_VERSION };
		if (cfg.key) {
			headers["x-api-key"] = cfg.key;
			if (cfg.thirdParty || cfg.provider === "relay") headers.Authorization = `Bearer ${cfg.key}`;
		}
		return headers;
	}
	if (cfg.format === "azure") return cfg.key ? { "api-key": cfg.key } : {};
	return cfg.key ? { Authorization: `Bearer ${cfg.key}` } : {};
}

/**
 * 合并请求头：后面的覆盖前面的，名字不分大小写（HTTP 的头名不区分大小写，同一个头出现两次会出乱子）。
 * @param {Record<string, string>} base 原有的请求头
 * @param {Record<string, string>|undefined} extra 要加上、或者换掉的请求头
 * @returns {Record<string, string>} 合并后的请求头
 */
export function mergeHeaders(base, extra) {
	const result = { ...base };
	for (const [name, value] of Object.entries(extra ?? {})) {
		for (const existing of Object.keys(result)) if (existing.toLowerCase() === name.toLowerCase()) delete result[existing];
		result[name] = value;
	}
	return result;
}

/**
 * 发给服务商的请求头：默认的头 + 认证 + 用户在自定义服务商里加的头（User-Agent 用用户指定的）。
 * @param {object} cfg 配置（来自 resolveConfig，或画图 / 列模型用的同形配置）
 * @param {Record<string, string>} [defaults] 这类请求自己要带的头，如 Content-Type
 * @returns {Record<string, string>} 请求头
 */
export const requestHeaders = (cfg, defaults = {}) => mergeHeaders({ ...defaults, Accept: "application/json", "User-Agent": cfg.userAgent || USER_AGENT, ...authHeaders(cfg) }, cfg.headers);

/**
 * 内部 parts → OpenAI content。没有图片时压成字符串，兼容最广的 OpenAI 兼容服务。
 * @param {object[]} parts 内部消息片段
 * @returns {string|object[]} 字符串或 content 数组
 */
function openAIContent(parts) {
	if (parts.every(p => p.type === "text")) return parts.map(p => p.text).join("\n");
	return parts.map(p => (p.type === "text" ? { type: "text", text: p.text } : { type: "image_url", image_url: { url: `data:${p.mime};base64,${p.data}` } }));
}

/**
 * 内部 part → Anthropic content block。
 * @param {object} part 内部消息片段
 * @returns {object} text 或 image block
 */
const anthropicBlock = part => (part.type === "text" ? { type: "text", text: part.text } : { type: "image", source: { type: "base64", media_type: part.mime, data: part.data } });

/**
 * 内部 part → OpenAI Responses 的 content。用户的文字是 input_text、图片是 input_image，助手说过的话是 output_text。
 * @param {string} role 这条消息是谁说的
 * @param {object} part 内部消息片段
 * @returns {object} input_text / output_text / input_image
 */
const responsesPart = (role, part) => (part.type === "text" ? { type: role === "assistant" ? "output_text" : "input_text", text: part.text } : { type: "input_image", image_url: `data:${part.mime};base64,${part.data}` });

/**
 * Azure OpenAI 的接口地址：{资源地址}/openai/deployments/{部署名}{接口}?api-version=…
 * @param {{baseURL:string,model:string,apiVersion?:string}} cfg 配置（model 填的是部署名）
 * @param {string} path 接口路径，如 /chat/completions
 * @returns {string} 完整地址
 */
const azureEndpoint = (cfg, path) => `${cfg.baseURL.replace(/\/+$/, "")}/openai/deployments/${encodeURIComponent(cfg.model)}${path}?api-version=${encodeURIComponent(cfg.apiVersion ?? DEFAULT_AZURE_VERSION)}`;

/**
 * 把工具写进请求体：客户端工具（模型调用后由脚本执行）按各家的写法转一遍，后面接上服务商自己执行的工具；一个都没有就不写 tools。
 * @param {object} body 请求体（直接修改）
 * @param {{name:string,description:string,parameters:object}[]|undefined} tools 客户端工具
 * @param {object[]|undefined} serverTools 服务商自己执行的工具，原样放进去
 * @param {(tool:{name:string,description:string,parameters:object}) => object} shape 这一家的客户端工具写法
 */
function setTools(body, tools, serverTools, shape) {
	const list = [...(tools ?? []).map(shape), ...(serverTools ?? [])];
	if (list.length > 0) body.tools = list;
}

/**
 * Claude（Anthropic）对消息的要求比 OpenAI 严：必须以 user 开头、role 必须交替、每条 content 不能为空。
 * 追问时取回的前文被裁剪过，或用户连发两次，都可能违反这些要求，上游会直接回 400。
 * 这里合并相邻的同角色消息、丢掉开头的 assistant、去掉空消息；全空了就补一句占位。
 * @param {{role:string,parts:object[]}[]} messages 内部消息
 * @returns {{role:string,content:object[]}[]} 符合 Claude 要求的消息
 */
function anthropicMessages(messages) {
	const merged = [];
	for (const message of messages) {
		const content = message.parts.map(anthropicBlock).filter(block => !(block.type === "text" && !block.text.trim()));
		if (content.length === 0) continue;
		const role = message.role === "assistant" ? "assistant" : "user";
		const last = merged.at(-1);
		if (last?.role === role) last.content.push(...content);
		else merged.push({ role, content });
	}
	// 第一条必须是 user；前面的 assistant（前文被裁掉后可能出现）Claude 不接受
	while (merged.length > 0 && merged[0].role !== "user") merged.shift();
	return merged.length > 0 ? merged : [{ role: "user", content: [{ type: "text", text: "（空）" }] }];
}

/**
 * 按配置构造发给模型的请求（非流式：Surge 脚本只能等完整结果再一次性返回给 Siri）。
 * 接口格式有四种：openai（/chat/completions）、responses（/responses）、anthropic（/messages）、azure（Azure OpenAI 的部署地址）。
 * 自定义服务商里填的「额外请求头」「额外请求体参数」最后合并进去，同名的以用户填的为准。
 * @param {object} cfg resolveConfig 的成功结果
 * @param {string} system 系统提示词
 * @param {{role:string,parts:object[]}[]} messages 内部消息
 * @param {{maxTokens?:number,tools?:{name:string,description:string,parameters:object}[],serverTools?:object[]}} [options] maxTokens 覆盖 cfg.maxTokens；tools 是可以让模型调用的工具；serverTools 是服务商自己执行的工具（如 DeepSeek 联网搜索），原样放进 tools
 * @returns {{url:string,headers:Record<string,string>,body:string}} 请求
 */
export function buildRequest(cfg, system, messages, { maxTokens = cfg.maxTokens, tools, serverTools } = {}) {
	const headers = requestHeaders(cfg, { "Content-Type": "application/json" });
	// 思考强度：用户在设置里选了就覆盖预设的默认值（预设里 Grok 默认 low、luna 强制 none、DeepSeek 关思考）
	const reasoning = reasoningParams(cfg.reasoning, cfg);
	const finish = (url, body) => ({ url, headers, body: JSON.stringify({ ...body, ...cfg.body, ...reasoning.body }) });
	if (cfg.format === "anthropic") {
		// Claude 开了思考时必须把 max_tokens 调到比 budget_tokens 大，否则上游直接 400
		const limit = reasoning.maxTokens && (!maxTokens || maxTokens < reasoning.maxTokens) ? reasoning.maxTokens : maxTokens;
		const body = {
			model: cfg.model,
			max_tokens: limit || ANTHROPIC_DEFAULT_MAX_TOKENS,
			system,
			messages: anthropicMessages(messages),
		};
		setTools(body, tools, serverTools, t => ({ name: t.name, description: t.description, input_schema: t.parameters }));
		return finish(endpoint(cfg.baseURL, "/messages"), body);
	}
	if (cfg.format === "responses") {
		// store: false —— 不让服务商替你保存这次对话
		const body = { model: cfg.model, stream: false, store: false, instructions: system, input: messages.map(m => ({ role: m.role, content: m.parts.map(part => responsesPart(m.role, part)) })) };
		if (maxTokens) body.max_output_tokens = maxTokens;
		setTools(body, tools, serverTools, t => ({ type: "function", name: t.name, description: t.description, parameters: t.parameters }));
		return finish(endpoint(cfg.baseURL, "/responses"), body);
	}
	const body = {
		model: cfg.model,
		stream: false,
		messages: [{ role: "system", content: system }, ...messages.map(m => ({ role: m.role, content: openAIContent(m.parts) }))],
	};
	// 不默认限制长度：GPT-5 / o 系列等推理模型不接受 max_tokens，且会把额度花在思考上
	if (maxTokens) body[cfg.maxTokensField ?? "max_tokens"] = maxTokens;
	setTools(body, tools, serverTools, t => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } }));
	return finish(cfg.format === "azure" ? azureEndpoint(cfg, "/chat/completions") : endpoint(cfg.baseURL, "/chat/completions"), body);
}

/**
 * 从错误响应体里挑出人能看懂的一句话。
 * @param {string} body 响应体
 * @returns {string} 错误信息（最多 200 字）
 */
export function errorMessage(body) {
	let message = body.trim();
	try {
		const json = JSON.parse(body);
		const error = json.error ?? json.message ?? json.detail ?? json;
		message = typeof error === "string" ? error : (error.message ?? JSON.stringify(error));
	} catch {
		// 不是 JSON（比如中转站返回的网页），直接用原文
	}
	return message.replace(/\s+/g, " ").slice(0, 200) || "（没有内容）";
}

/** 「内容不是 JSON」的报错；内容是空的时单独说明，多半是入口没开放这个接口，或被它前面的防护拦了 */
export function notJsonError(status, body, contentType = "") {
	if (body.trim()) return new UpstreamError(`上游返回的不是 JSON：${errorMessage(body)}`);
	return new UpstreamError(`上游返回 ${status}，但内容是空的${contentType ? `（Content-Type: ${contentType}）` : ""}。可能是这个入口没开放这个接口，或被它前面的防护拦了。`);
}

/**
 * 工具调用的参数：OpenAI 给的是 JSON 字符串，Claude 给的是对象。
 * @param {unknown} raw 原始参数
 * @returns {object} 参数对象，解析不了时为空对象
 */
function toolArguments(raw) {
	if (raw && typeof raw === "object") return raw;
	try {
		return JSON.parse(String(raw));
	} catch {
		return {};
	}
}

/**
 * 从 OpenAI Responses 的返回里取出回答和工具调用。output 是一串条目：
 * message（里面的 output_text 是回答）、function_call（工具调用）、reasoning（思考，不要）。
 * @param {{output:object[],output_text?:string}} json 解析后的响应
 * @returns {{text:string,toolCalls:{name:string,arguments:object}[]}} 回答文本与工具调用
 */
function extractResponses(json) {
	const output = Array.isArray(json.output) ? json.output.filter(item => item && typeof item === "object") : [];
	const parts = output
		.filter(item => item.type === "message")
		.flatMap(item => (typeof item.content === "string" ? [{ type: "output_text", text: item.content }] : Array.isArray(item.content) ? item.content.filter(part => part && typeof part === "object") : []));
	const text = parts
		.filter(part => part.type === "output_text" || part.type === "text")
		.map(part => part.text ?? "")
		.join("");
	const refusal = parts
		.filter(part => part.type === "refusal")
		.map(part => part.refusal ?? "")
		.join("");
	return {
		text: text || refusal || (typeof json.output_text === "string" ? json.output_text : ""),
		toolCalls: output.filter(item => item.type === "function_call").map(item => ({ name: item.name, arguments: toolArguments(item.arguments) })),
	};
}

/** 最多保留多少条网址引用，免得一个响应事件太大 */
export const MAX_CITATIONS = 20;

/**
 * 从响应里取出网址引用，统一成 Siri 认的 { type: "url_citation", url_citation: { index, title, url } }，按网址去重，只收 http(s)。
 * 各家放的位置不一样：Chat 的 message.annotations（流式是 delta.annotations）、Responses 的 output[].content[].annotations 和
 * annotation.added 事件、Anthropic 的 content[].citations 和 citations_delta、顶层的 citations（网址字符串数组）。
 * @param {object} json 解析后的响应，或流式的一个分片
 * @param {object[]} [out] 收集到这个数组里（流式时各分片共用一个，编号接着往下排）
 * @param {Set<string>} [seen] 已经收过的网址（和 out 一起共用）
 * @returns {object[]} out
 */
export function extractAnnotations(json, out = [], seen = new Set()) {
	const push = item => {
		if (out.length >= MAX_CITATIONS) return;
		const cite = item?.url_citation ?? item;
		const url = typeof item === "string" ? item.trim() : typeof cite?.url === "string" ? cite.url.trim() : "";
		if (!/^https?:\/\/\S+$/i.test(url) || seen.has(url)) return;
		seen.add(url);
		const title = typeof cite?.title === "string" ? cite.title.replace(/\s+/g, " ").trim() : "";
		out.push({ type: "url_citation", url_citation: { index: out.length, title: title || url, url } });
	};
	const collect = list => {
		if (Array.isArray(list)) for (const item of list) push(item);
	};
	const collectOutput = output => {
		if (!Array.isArray(output)) return;
		for (const item of output) if (Array.isArray(item?.content)) for (const part of item.content) collect(part?.annotations);
	};

	const choice = json?.choices?.[0];
	collect(choice?.message?.annotations);
	collect(choice?.delta?.annotations);
	collectOutput(json?.output);
	if (json?.type === "response.output_text.annotation.added") push(json.annotation);
	if (json?.type === "response.completed") collectOutput(json.response?.output);
	if (Array.isArray(json?.content)) {
		for (const block of json.content) {
			collect(block?.citations);
			if (block?.type === "web_search_tool_result") collect(block?.content);
		}
	}
	if (json?.type === "content_block_delta" && json.delta?.type === "citations_delta") push(json.delta.citation);
	collect(json?.citations);
	return out;
}

/**
 * 从一个 JSON 对象里取出回答和工具调用（OpenAI / OpenAI Responses / Anthropic 三种格式，含流式分片）。
 * @param {object} json 解析后的响应
 * @returns {{text:string,toolCalls:{name:string,arguments:object}[]}} 回答文本与工具调用
 */
function extractAnswer(json) {
	if (!json || typeof json !== "object") throw new UpstreamError("上游返回的内容看不懂（不是 JSON 对象）。");
	if (json.type === "error" || json.error) throw new UpstreamError(`上游报错：${errorMessage(JSON.stringify(json))}`);
	// OpenAI Responses：整段返回的是 output 数组；流式分片的事件名都以 response. 开头，只有 output_text.delta 里有文字
	if (json.type === "response.output_text.delta") return { text: String(json.delta ?? ""), toolCalls: [] };
	if (json.type === "response.failed") throw new UpstreamError(`上游报错：${errorMessage(JSON.stringify(json.response?.error ?? json))}`);
	if (Array.isArray(json.output)) return extractResponses(json);
	if (typeof json.type === "string" && json.type.startsWith("response.")) return { text: "", toolCalls: [] };
	// Anthropic：content 是 block 数组；流式分片是 content_block_delta
	if (json.type === "content_block_delta") return { text: json.delta?.type === "text_delta" ? json.delta.text : "", toolCalls: [] };
	if (Array.isArray(json.content)) {
		const blocks = json.content.filter(block => block && typeof block === "object");
		return {
			text: blocks
				.filter(block => block.type === "text")
				.map(block => block.text ?? "")
				.join(""),
			toolCalls: blocks.filter(block => block.type === "tool_use").map(block => ({ name: block.name, arguments: toolArguments(block.input) })),
		};
	}
	// OpenAI：message.content 可能是字符串或分段数组；流式分片是 delta.content
	const choice = json.choices?.[0];
	const message = choice?.message;
	const content = message?.content ?? choice?.delta?.content ?? message?.refusal;
	const calls = Array.isArray(message?.tool_calls) ? message.tool_calls.filter(call => call && typeof call === "object") : [];
	return {
		text: Array.isArray(content) ? content.filter(part => part && typeof part === "object").map(part => part.text ?? "").join("") : typeof content === "string" ? content : "",
		toolCalls: calls.map(call => ({ name: call.function?.name, arguments: toolArguments(call.function?.arguments) })),
	};
}

/**
 * 回答和工具调用之外，再带上网址引用（没有引用就不带 annotations）。
 * 顺便记下「为什么没有内容」：思考模型把额度花在思考上、内容被审核拦掉时，
 * 上游回的是 200 但正文为空，直接说「模型没有返回内容」用户完全不知道该怎么办。
 * @param {object} json 解析后的响应
 * @returns {{text:string,toolCalls:{name:string,arguments:object}[],annotations?:object[],emptyReason?:string}} 回答、工具调用和引用
 */
function extractReply(json) {
	const reply = extractAnswer(json);
	const annotations = extractAnnotations(json);
	const reason = reply.text.trim() ? undefined : emptyReason(json);
	return {
		...reply,
		...(annotations.length > 0 && { annotations }),
		...(reason && { emptyReason: reason }),
	};
}

/**
 * 上游回了 200 但正文是空的，多半是这几种情况。给用户一句能照着做的说明。
 * @param {object} json 解析后的响应
 * @returns {string} 原因说明；看不出原因时是空字符串
 */
function emptyReason(json) {
	const choice = json?.choices?.[0];
	const finish = String(choice?.finish_reason ?? "");
	const message = choice?.message ?? {};
	const thinking = typeof message.reasoning_content === "string" || typeof message.reasoning === "string" || Array.isArray(message.reasoning);
	if (finish === "content_filter") return "回答被服务商的内容审核拦下了，换个说法再试一次。";
	if (finish === "length") {
		return thinking
			? "模型把这次的长度额度都用在了思考上，还没开始写回答就到头了。请在设置面板的「通用」里把「回答长度上限」调大，或者换一个不带思考的模型。"
			: "回答还没写完就到了长度上限。请在设置面板的「通用」里把「回答长度上限」调大。";
	}
	if (thinking) return "模型只返回了思考过程，没有写回答。可以换一个不带思考的模型，或者把「回答长度上限」调大。";
	const reason = String(json?.error?.message ?? "");
	if (/content|safety|policy|\u5ba1\u6838/i.test(reason)) return "回答被服务商的内容审核拦下了，换个说法再试一次。";
	return "";
}

/**
 * 解析模型返回的内容。个别中转站无视 stream:false 仍返回 SSE，这里一并兼容（这种情况下拿不到工具调用）。
 * @param {number} status HTTP 状态码
 * @param {string} body 响应体文本
 * @param {string} [contentType] 响应的 Content-Type（只用在「内容是空的」的报错里）
 * @returns {{text:string,toolCalls:{name:string,arguments:object}[],annotations?:object[]}} 回答文本、工具调用和网址引用
 * @throws {UpstreamError} 状态码不是 2xx、内容不是 JSON、或上游返回了错误信息时
 */
export function parseResponse(status, body, contentType) {
	if (status < 200 || status >= 300) throw new UpstreamError(`上游返回 ${status}：${errorMessage(body)}`, status);
	const reply = parseReplyBody(body, status, contentType);
	return { ...reply, text: stripThinking(reply.text) };
}

/**
 * 把响应体解析成回答、工具调用和网址引用（还没去掉思考过程）。
 * @param {string} body 响应体文本
 * @param {number} status HTTP 状态码
 * @param {string} [contentType] 响应的 Content-Type
 * @returns {{text:string,toolCalls:{name:string,arguments:object}[],annotations?:object[]}} 回答文本、工具调用和网址引用
 */
function parseReplyBody(body, status, contentType) {
	// 有的中转会在最前面加 BOM 或几个空行，判断和切分之前先去掉
	const text = body.replace(/^\uFEFF/, "");
	// SSE 的分片以 data: 开头；只有注释行（如 ": ping" 心跳）时也算 SSE，交给下面按「没有内容」处理
	if (/^\s*(data|event|:)/.test(text)) {
		const annotations = [];
		const seen = new Set();
		// 按 SSE 规范把同一个事件里的多行 data: 拼起来；解不开的行（心跳、注释、非标准分片）跳过，不能让整次请求失败
		const payloads = text
			.split(/\r?\n\r?\n/)
			.map(block =>
				block
					.split(/\r?\n/)
					.filter(line => line.startsWith("data:"))
					.map(line => line.slice(5).trim())
					.join("\n")
					.trim(),
			)
			.filter(data => data && data !== "[DONE]");
		const chunks = [];
		for (const data of payloads) {
			try {
				chunks.push(JSON.parse(data));
			} catch {
				// 不是 JSON 的分片（心跳、keep-alive、网关注释）直接忽略
			}
		}
		if (chunks.length === 0 && payloads.length > 0) throw notJsonError(status, payloads.join("\n").slice(0, 500), contentType);
		const answer = chunks
			.map(chunk => {
				extractAnnotations(chunk, annotations, seen);
				return extractAnswer(chunk).text;
			})
			.join("");
		return { text: answer, toolCalls: [], ...(annotations.length > 0 && { annotations }) };
	}
	let json;
	try {
		json = JSON.parse(text);
	} catch {
		throw notJsonError(status, text, contentType);
	}
	return extractReply(json);
}

/** 回答开头一整段思考：<think>…</think>（也认 thinking、thought、reasoning），前后的空白一起去掉 */
const THINK_BLOCK = /^\s*<(think|thinking|thought|reasoning)>[\s\S]*?<\/\1>\s*/i;

/**
 * 去掉回答开头的思考过程。有的模型（或中转）把推理写在正文开头的 <think>…</think> 里，不去掉的话 Siri 会把它念出来。
 * 只认开头：正文里讲到 <think> 标签的句子不动；开头的标签没有收尾（被截断了）时也不动，免得把内容吞掉。
 * @param {string} text 模型的回答
 * @returns {string} 去掉开头思考之后的回答
 */
export function stripThinking(text) {
	let rest = text;
	while (THINK_BLOCK.test(rest)) rest = rest.replace(THINK_BLOCK, "");
	return rest;
}

/**
 * 调用模型并返回完整回答。连接被对方断开、或上游回 503（太忙）且时间够用时，会自动重发一次（见 fetchWithRetry）。
 * @param {object} cfg resolveConfig 的成功结果
 * @param {{role:string,parts:object[]}[]} messages 内部消息
 * @param {{maxTokens?:number,timeout?:number,tools?:object[],serverTools?:object[],now?:Date,system?:string}} [options] 覆盖 cfg 里的 maxTokens / timeout（秒）、系统提示词（默认用 cfg.system，写作工具用自己的），可调用的工具、服务商自己执行的工具（见 buildRequest），以及写进系统提示词的「当前时间」（默认取现在，测试时可以传入）
 * @returns {Promise<{text:string,toolCalls:{name:string,arguments:object}[],annotations?:object[]}>} 回答文本、工具调用和网址引用
 * @throws {UpstreamError} 网络失败、非 2xx、上游报错时，message 是可直接给用户看的中文
 */
export async function callModel(cfg, messages, { maxTokens, timeout = cfg.timeout, tools, serverTools, now = new Date(), system = cfg.system } = {}) {
	// 每次请求都在系统提示词最后附上手机上的当前时间（见 src/now.mjs）
	const request = buildRequest(cfg, `${system}\n\n${describeNow(now)}`, messages, { ...(maxTokens !== undefined && { maxTokens }), tools, serverTools });
	let response;
	try {
		response = await fetchWithRetry({ url: request.url, method: "POST", headers: request.headers, body: request.body, timeout, ...(cfg.policy && { policy: cfg.policy }) });
	} catch (error) {
		throw new UpstreamError(`连不上模型服务：${failureText(error)}`);
	}
	return parseResponse(response.status, typeof response.body === "string" ? response.body : "", headerOf(response.headers, "content-type"));
}
