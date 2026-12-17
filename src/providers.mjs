import { customProviderId, parseProviderId } from "./custom.mjs";

/** DeepSeek 的联网搜索和读链接：由服务商自己执行，请求里只要声明（见 docs/DEVELOPMENT.md） */
export const DEEPSEEK_WEB_TOOLS = [{ type: "deepseek_web_search" }, { type: "deepseek_read_url" }];
/** OpenAI Responses 的原生联网搜索工具 */
export const RESPONSES_WEB_TOOLS = [{ type: "web_search" }];
/** Anthropic Messages 的原生联网搜索工具（部分兼容中转也可为 Gemini 映射 Google Search） */
export const ANTHROPIC_WEB_TOOLS = [{ type: "web_search_20250305", name: "web_search", max_uses: 5 }];

/**
 * 解析当前配置对应的服务端联网搜索工具。
 * - DeepSeek：仅 deepseek-flash 支持，且不能与客户端工具混用（exclusive: true）
 * - Responses 格式：原生 web_search，可与画图工具共存
 * - Claude（anthropic）格式：原生 web_search_20250305；Claude 模型可与画图共存，Gemini 模型走中转 Google Search 时不能混客户端工具（exclusive: true）
 * @param {{provider:string,format:string,model:string}} cfg 基础配置
 * @returns {{tools:object[],exclusive:boolean}|null} 服务端工具及是否与客户端工具互斥；不支持时返回 null
 */
export function resolveServerTools({ provider, format, model }) {
	if (provider === "deepseek") return /^deepseek-flash$/i.test(model) ? { tools: DEEPSEEK_WEB_TOOLS, exclusive: true } : null;
	if (format === "responses") return { tools: RESPONSES_WEB_TOOLS, exclusive: false };
	if (format === "anthropic") return { tools: ANTHROPIC_WEB_TOOLS, exclusive: /gemini/i.test(model) };
	return null;
}

/**
 * 内置服务商表。想再兼容一家，在这里加一行即可（OpenAI 兼容的也可以直接用 relay）。
 *
 * - format "openai"：OpenAI 兼容接口（/chat/completions），绝大多数服务商都是这种
 * - format "anthropic"：Claude 的 Messages 接口（/messages）
 * - arg：模块参数的前缀，如 Grok → GrokKey / GrokModel
 * - vision：模型能否看图。为 false 时，图片会先被换成一句文字说明，避免模型瞎编
 * - textOnly：能看图的服务商里，个别不能看图的型号（模型名匹配就当不能识图）
 * - body：对话请求里固定带的额外参数，参数是模型名，返回 {} 表示不带
 * - serverTools：服务商自己执行的工具（联网搜索之类），参数是模型名，返回要放进 tools 的数组；用户打开 WebSearch 才会带上
 * - site：响应里 continue_url 指向的网页（继续对话的入口）
 * - maxTokensField：设置「最多生成多少 token」时用的字段名，默认 max_tokens
 * - image：这家有画图接口，一般是 OpenAI 风格的 /images/generations（Gemini 例外，走原生接口，见 image.mjs）。
 *   model 是默认模型名，body(model) 返回各家需要额外带的参数。画图和对话共用同一家的密钥
 * - thirdParty：第三方中转（不是官方服务）。Claude 格式时认证头两种都带，见 llm.mjs 的 authHeaders
 *
 * 除了这里的内置服务商，还可以在设置面板里添加自定义服务商（见 custom.mjs），Provider 填 custom:<编号>。
 */
export const PROVIDERS = {
	grok: {
		label: "Grok",
		arg: "Grok",
		format: "openai",
		baseURL: "https://api.x.ai/v1",
		model: "grok-4.7",
		vision: true,
		// 默认强度 high 很慢（官方示例 15 到 47 秒，low 只要 2 到 9 秒）；grok-4.3 到 4.7 都认 reasoning_effort
		// 用户可以在「思考强度」里改，这里的 low 只是没选时的默认值
		body: model => (/^grok-4\.[3-7]$/i.test(model) ? { reasoning_effort: "low" } : {}),
		site: "https://grok.com",
		// max_tokens 已弃用；max_completion_tokens 只限可见的回答，不把推理算进去
		maxTokensField: "max_completion_tokens",
		image: { model: "grok-imagine-image-2.0" },
	},
	claude: { label: "Claude", arg: "Claude", format: "anthropic", baseURL: "https://api.anthropic.com/v1", model: "claude-sonnet-5-5", vision: true, site: "https://claude.ai" },
	openai: {
		label: "ChatGPT",
		arg: "OpenAI",
		format: "openai",
		baseURL: "https://api.openai.com/v1",
		model: "gpt-6-luna",
		vision: true,
		// Chat Completions 里 GPT-6 系列只有 reasoning_effort 为 none 才能带工具（画图要用）；gpt-6.2-sol 等拒收 none，所以只给 luna 带
		// 用户可以在「思考强度」里改；选了非 none 的值时画图可能不可用，面板里会提示
		body: model => (/^gpt-6-luna$/i.test(model) ? { reasoning_effort: "none" } : {}),
		site: "https://chatgpt.com",
		maxTokensField: "max_completion_tokens",
		// gpt-image 系列默认返回很大的 PNG，改成 JPEG 才放得进 Surge 的本地存储
		image: { model: "gpt-image-2.6-flare", body: model => (model.startsWith("gpt-image") ? { output_format: "jpeg" } : {}) },
	},
	gemini: {
		label: "Gemini",
		arg: "Gemini",
		format: "openai",
		baseURL: "https://generativelanguage.googleapis.com/v1beta/openai",
		model: "gemini-3.5-flash-lite",
		vision: true,
		site: "https://gemini.google.com",
		image: { model: "gemini-nano-banana-3" },
	},
	deepseek: {
		label: "DeepSeek",
		arg: "DeepSeek",
		format: "openai",
		baseURL: "https://api.deepseek.com/v1",
		model: "deepseek-flash",
		vision: true,
		textOnly: /^deepseek-v4-pro/i,
		// 默认开思考，而带工具的请求要回传全部历史思考内容，否则 400；关掉思考，和原来的 deepseek-chat 一样
		body: () => ({ thinking: { type: "disabled" } }),
		// 官方文档只列了 deepseek-flash；关思考时是普通联网搜索，回答带引用
		serverTools: model => (/^deepseek-flash$/i.test(model) ? DEEPSEEK_WEB_TOOLS : []),
		site: "https://chat.deepseek.com",
	},
	// 地址、格式、模型名都由用户在模块参数里填
	relay: { label: "中转", arg: "Relay", format: "openai", baseURL: "", model: "", vision: true, site: "", image: { model: "" }, thirdParty: true },
};

/** 没填 Provider 时用哪一家 */
export const DEFAULT_PROVIDER = "grok";

/**
 * 思考强度的快捷选项（面板里做成提示，模块参数里也列出来）。
 * 这个值本身是自由填写的：OpenAI 兼容的会原样当成 reasoning_effort 发出去，
 * Claude 格式的可以填档位名或直接填预算 token 数。
 */
export const REASONING_LEVELS = ["none", "low", "medium", "high"];

/** Claude 的思考预算（token）：填档位名时换算成这个数 */
const ANTHROPIC_BUDGET = { minimal: 1024, low: 1024, medium: 4096, high: 16000 };

/** 表示「关掉思考」的各种写法 */
const REASONING_OFF = /^(none|off|disabled|false|no|0)$/i;

/**
 * 把用户填的思考强度翻译成各家的请求参数。留空表示不改，和以前一样。
 * - OpenAI 兼容（含 Grok、Gemini 兼容层、中转、自定义）：原样当 reasoning_effort
 * - Claude：填数字就是 budget_tokens，填档位名按 ANTHROPIC_BUDGET 换算（必须同时调大 max_tokens，见 llm.mjs）
 * - DeepSeek：只区分开 / 关，非「关」的写法都当开启
 * @param {string} effort 用户填的思考强度
 * @param {{format:string,provider:string}} cfg 服务商信息
 * @returns {{body:object,maxTokens?:number}} 要合并进请求体的参数，以及需要顺带调大的 max_tokens
 */
export function reasoningParams(effort, { format, provider }) {
	// 只认 ASCII：模块参数里可能混进中文（比如「很高」），发出去上游只会报 400
	const value = String(effort ?? "").trim().replace(/[^\x20-\x7e]/g, "");
	if (!value) return { body: {} };
	const off = REASONING_OFF.test(value);
	if (provider === "deepseek") return { body: { thinking: { type: off ? "disabled" : "enabled" } } };
	if (format === "anthropic") {
		if (off) return { body: { thinking: { type: "disabled" } } };
		// 填数字就直接当预算；填档位名按表换算；认不出来时给一个能用的中等预算
		const budget = /^\d+$/.test(value) ? Number(value) : (ANTHROPIC_BUDGET[value.toLowerCase()] ?? ANTHROPIC_BUDGET.medium);
		return { body: { thinking: { type: "enabled", budget_tokens: budget } }, maxTokens: budget + 1024 };
	}
	return { body: { reasoning_effort: off ? "none" : value } };
}

/** 常见的别名 */
const ALIASES = { xai: "grok", anthropic: "claude", gpt: "openai", chatgpt: "openai", google: "gemini", custom: "relay", 中转: "relay" };

/**
 * 把用户填的服务商名字规范成内置名称，或者 custom:<编号>（自定义服务商，在不在由 resolveConfig 再查）。
 * @param {string} value 用户填写的值，不区分大小写
 * @returns {string|null} 内置名称或 custom:<编号>；不认识时返回 null
 */
export function resolveProviderName(value) {
	const name = String(value ?? "")
		.trim()
		.toLowerCase();
	const custom = parseProviderId(name);
	if (custom) return customProviderId(custom);
	const resolved = Object.hasOwn(ALIASES, name) ? ALIASES[name] : name;
	return Object.hasOwn(PROVIDERS, resolved) ? resolved : null;
}
