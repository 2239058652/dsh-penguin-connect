/**
 * pi-ai provider 装配。
 *
 * 结构参照 dsh-dumate-connect / dsh-teleagent-connect：
 * - `createProvider` 组装 pi-ai Provider（自定义 api = MMSP 实现）；
 * - `PiAiAdapter` 把 provider 暴露给宿主 LLM seam；
 * - 凭证走 `resolveApiKey` 每次请求现读，不缓存旧值。
 *
 * @module dsh-penguin-connect/adapter
 */

import { createProvider } from '@earendil-works/pi-ai'
import { LlmError, resolveImageAttachmentAccess, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import { createMmspApi } from './api.mjs'
import { credentialsFile } from './auth.mjs'
import { filterListedModels, readDisabledModels } from './model-store.mjs'
import {
  DEFAULT_BASE_URL,
  DEFAULT_MAX_TOKENS,
  MODELS,
  NO_COST,
  PROVIDER_DISPLAY_NAME,
  PROVIDER_ID,
  STREAM_IDLE_TIMEOUT_MS,
  THINKING_LEVEL_MAP,
} from './models.mjs'

/** 与 dsh-lingxi-connect / dsh-codearts-connect 一致的图片预算字段（缺了宿主算 NaN）。 */
const IMAGE_BUDGET = {
  maxRequestImageBytes: 20_971_520,
  requestImagePixelBudget: 4_194_304,
  requestImageMaxBytes: 1_048_576,
}

/** 没有 pi-ai 凭证生命周期：apiKey 一律由请求级解析注入。 */
const INERT_AUTH = {
  credentials: {
    async read() {
      return undefined
    },
    async list() {
      return []
    },
    async modify() {
      throw new Error('dsh-penguin-connect: no pi-ai credential lifecycle')
    },
    async delete() {},
  },
  authContext: {
    async env() {
      return undefined
    },
    async fileExists() {
      return false
    },
  },
}

/** pi-ai 模型描述（选择器、能力、预算都从这里读）。 */
function toPiModel(model, baseUrl) {
  return {
    id: model.id,
    name: model.name,
    api: 'mmsp',
    provider: PROVIDER_ID,
    baseUrl,
    input: ['text', 'image'],
    reasoning: model.reasoning === true,
    ...(model.reasoning === true ? { thinkingLevelMap: THINKING_LEVEL_MAP } : {}),
    cost: NO_COST,
    contextWindow: model.context,
    maxTokens: Math.min(model.output, DEFAULT_MAX_TOKENS),
  }
}

/**
 * 带模型开关过滤的 adapter。
 *
 * 禁用只从**选择器**里隐藏（`listModels`），provider 目录本身保持完整：已保存的会话
 * 仍能用被禁用的模型继续对话 —— 用户点「禁用」的意图是「别在列表里推荐它」，
 * 不是「让它手上的会话立刻不可用」。
 */
class PenguinPiAdapter extends PiAiAdapter {
  /**
   * @param {ConstructorParameters<typeof PiAiAdapter>[0]} options
   * @param {() => string[]} listDisabled - 同步返回禁用模型 id 列表。
   */
  constructor(options, listDisabled) {
    super(options)
    /** @type {() => string[]} */
    this.listDisabled = listDisabled
  }

  listModels(provider) {
    return super.listModels(provider).then(models => filterListedModels(models, this.listDisabled()))
  }
}

/**
 * @param {object} input
 * @param {(provider: string) => Promise<string | undefined>} input.resolveApiKey
 * @param {() => string} input.baseUrl - 每次装配时读取（配置重启后重建）
 * @param {() => import('@deepseek-ai/dsh-attachment').AttachmentStore | undefined} [input.resolveAttachments]
 * @param {() => string[]} [input.listDisabledModels] - 禁用模型清单（默认读 `$DSH_HOME/.penguin-models.json`）
 * @returns {{ adapter: PiAiAdapter, provider: object }}
 */
export function createPenguinAdapter({ resolveApiKey, baseUrl, resolveAttachments, listDisabledModels }) {
  const currentBaseUrl = () => baseUrl() || DEFAULT_BASE_URL
  const listDisabled = listDisabledModels ?? (() => readDisabledModels())
  const buildModels = () => MODELS.map(model => toPiModel(model, currentBaseUrl()))

  const provider = createProvider({
    id: PROVIDER_ID,
    name: PROVIDER_DISPLAY_NAME,
    baseUrl: currentBaseUrl(),
    auth: {
      apiKey: {
        name: 'Penguin Go API key',
        // pi-ai 只有在声明了 apiKey 方法时才接受请求级 key 覆盖；必须原样交回 credential。
        async resolve({ credential }) {
          return {
            auth: credential?.key === undefined ? {} : { apiKey: credential.key },
            source: PROVIDER_DISPLAY_NAME,
          }
        },
      },
    },
    models: buildModels(),
    api: createMmspApi({ baseUrl: currentBaseUrl, resolveApiKey }),
  })

  const buildProfile = () => ({
    provider: PROVIDER_ID,
    displayName: PROVIDER_DISPLAY_NAME,
    streamIdleTimeoutMs: STREAM_IDLE_TIMEOUT_MS,
    retryPolicy: resolveRetryPolicy({
      mode: 'normal',
      maxRetries: 1,
      retryableCodes: ['TRANSPORT', 'TIMEOUT', 'SERVER'],
      backoff: { initialDelayMs: 800, maxDelayMs: 4000, jitterRatio: 0.1 },
    }, 'dsh-penguin-connect retryPolicy'),
    configuredMaxTokens: new Map(),
    modelErrors: new Map(),
    ...IMAGE_BUDGET,
    piProvider: { ...provider, models: buildModels() },
  })

  /**
   * 目录与路由都是装配时固定的：一次 apply 构建一份，供 PiAiAdapter 长期快照。
   * 配置变更会重启插件、重建 adapter，因此这里不需要懒重建；唯一不重启的
   * volatile 字段（apiKeyEnv）由闭包每次请求现读，不经过这份快照。
   * `profiles` 必须是函数（PiAiAdapter 每次操作调用它取当前快照）。
   */
  const currentProfiles = new Map([[PROVIDER_ID, buildProfile()]])

  const adapter = new PenguinPiAdapter({
    profiles: () => currentProfiles,    auth: INERT_AUTH,
    resolveApiKey: async (route) => {
      const key = await resolveApiKey(route)
      if (key === undefined || key === '') {
        throw new LlmError(
          `Penguin Go 未配置 API key：在卡片里粘贴保存，或设置环境变量 PENGUINGO_API_KEY（也可写 ${credentialsFile()}）`,
          'MISSING_CREDENTIAL',
        )
      }
      return key
    },
    ...(resolveAttachments === undefined ? {} : { resolveAttachments }),
    // 图片附件路径映射：只内联 base64，恒等映射即可。
    resolveImageAccess: (attachments, ref) => resolveImageAttachmentAccess(attachments, (path) => path, ref),
  }, listDisabled)

  return { adapter, provider }
}
