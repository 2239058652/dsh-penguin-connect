/**
 * Provider 常量与模型目录。
 *
 * 模型 id 来自 `GET https://go.penguin.ooo/api/v1/models`（实测 2026-12-11）：
 * deepseek-flash、deepseek-v4-pro、gemini-4-argon、gemini-4-hydrogen 等 20 个。
 * 目录只列 DeepSeek 系列；gemini 系列留作后续，避免能力未知的模型出现在选择器里。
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
 * 模型清单。
 *
 * 上下文与输出是保守估计：relay 的 /models 不返回规格，数值放小会触发过早压缩，
 * 放大会把超长请求直接推给上游。取 DeepSeek 官方 Flash 的常见档位中偏保守的值。
 *
 * @typedef {object} PenguinModel
 * @property {string} id
 * @property {string} name
 * @property {number} context
 * @property {number} output
 * @property {boolean} reasoning
 */

/** @type {readonly PenguinModel[]} */
export const MODELS = [
  { id: 'deepseek-flash', name: 'DeepSeek Flash', context: 262_144, output: 65_536, reasoning: true },
  { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', context: 262_144, output: 65_536, reasoning: true },
]

/**
 * pi-ai 思考档位 → MMSP thinking_level。
 * 网页端配置只暴露 off/low/high/max；其余置 null（不提供），不假装有更细的预算。
 */
export const THINKING_LEVEL_MAP = { off: 'none', low: 'low', high: 'high', max: 'max', medium: null, xhigh: null }
