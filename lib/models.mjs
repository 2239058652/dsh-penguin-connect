/**
 * Provider 常量与内置兜底模型目录。
 *
 * 真实目录是动态的：`lib/catalog.mjs` 拉 `GET https://go.penguin.ooo/api/v1/models`
 * （OpenAI 风格，实测 2026-12-11 共 21 个 id），过滤掉语音/检索/图片/embedding 后
 * 得到约 10 个对话模型（deepseek 系 + gemini 3.1–4 系），缓存 5 分钟。
 * 这里的 `MODELS` 只在「没有 key」或「远端目录从来没拉成功」时兜底。
 *
 * @module dsh-penguin-connect/models
 */

/** Provider route（与 cordis.patch.yml 的 row id 不是一回事）。 */
export const PROVIDER_ID = 'penguin'

/** 路由显示名。 */
export const PROVIDER_DISPLAY_NAME = 'Penguin Go'

/** MMSP 端点。SDK 约定 baseURL 以 /v1 结尾，请求路径为 /stream 与 /models。 */
export const DEFAULT_BASE_URL = 'https://go.penguin.ooo/api/v1'

/** 流静默超时：深度思考档首包可能偏慢。 */
export const STREAM_IDLE_TIMEOUT_MS = 180_000

/** 请求体默认输出预算（模型 maxTokens 会被宿主当上限使用）。 */
export const DEFAULT_MAX_TOKENS = 32_768

/** 成本未知：中转站按套餐/额度计费，没有可读单价。 */
export const NO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }

/** 网页端同款 UA（relay 对异常 UA 是否敏感未验证，照抄最省事）。 */
export const PAGE_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/161.0.0.0 Safari/537.36'

/**
 * 内置兜底模型清单（远端目录不可用时使用）。
 *
 * 上下文与输出是保守估计：relay 的 /models 不返回规格，数值放小会触发过早压缩，
 * 放大会把超长请求直接推给上游。取 DeepSeek 官方 Flash 的常见档位中偏保守的值。
 * 远端模型按厂商公开规格填（Gemini 1M / DeepSeek 256K），见 `lib/catalog.mjs` 的
 * `modelSpecFor() / CATALOG_MODEL_SPEC`。
 *
 * @typedef {object} PenguinModel
 * @property {string} id
 * @property {string} name
 * @property {number} context
 * @property {number} output
 * @property {boolean} reasoning
 * @property {boolean} vision - 是否接受图片输入（DeepSeek V4 Pro 不接受）。
 */

/** @type {readonly PenguinModel[]} */
export const MODELS = [
  { id: 'deepseek-flash', name: 'DeepSeek V4.1 Flash', context: 1_000_000, output: 393_216, reasoning: true, vision: true },
  { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro 0813', context: 1_000_000, output: 393_216, reasoning: true, vision: false },
]

/**
 * pi-ai 思考档位 → MMSP thinking_level。
 *
 * MMSP 的 `ThinkingLevel` 是六档（`none / low / medium / high / xhigh / max`，
 * PenguinHarness 的 `THINKING_LEVEL_NAMES` 同名同序）；pi-ai 多一个 `minimal`，
 * 落在 none 与 low 之间，取最近的 low。每档都映射，不再把 medium/xhigh 置 null。
 */
export const THINKING_LEVEL_MAP = {
  off: 'none',
  minimal: 'low',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'max',
}

/**
 * 思考档位兜底描述：与 `THINKING_LEVEL_MAP` 一致（七个 pi-ai 档位全覆盖）。
 *
 * PiAiAdapter 快照里查不到某个动态模型时，`resolveModel` 用这份描述兜底；
 * 没有它，选择器的思考等级下拉会整项消失（宿主对缺失 `reasoning` 的模型不显示档位）。
 *
 * @type {{ efforts: { id: string, name: string }[], defaultEffort: string }}
 */
export const REASONING_EFFORTS = {
  efforts: [
    { id: 'off', name: 'Off' },
    { id: 'minimal', name: 'Minimal' },
    { id: 'low', name: 'Low' },
    { id: 'medium', name: 'Medium' },
    { id: 'high', name: 'High' },
    { id: 'xhigh', name: 'Extra high' },
    { id: 'max', name: 'Max' },
  ],
  defaultEffort: 'high',
}
