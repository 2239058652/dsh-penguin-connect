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
import { createCatalog } from './catalog.mjs'
import { filterListedModels, readDisabledModels } from './model-store.mjs'
import {
  DEFAULT_BASE_URL,
  DEFAULT_MAX_TOKENS,
  MODELS,
  NO_COST,
  PROVIDER_DISPLAY_NAME,
  PROVIDER_ID,
  STREAM_IDLE_TIMEOUT_MS,
  REASONING_EFFORTS,
  THINKING_LEVEL_MAP,
} from './models.mjs'

/** 与 dsh-lingxi-connect / dsh-codearts-connect 一致的图片预算字段（缺了宿主算 NaN）。 */
const IMAGE_BUDGET = {
  maxRequestImageBytes: 20_971_520,
  requestImagePixelBudget: 4_194_304,
  // DSH 0.2.3+ 读的是 resolved profile 上的 maxImageBytes 与 requestImageBudgetCount
  // （旧名 requestImageMaxBytes 只是配置输入名，这里手工构造 profile、不走 resolveProfiles()）。
  // 缺 requestImageBudgetCount 会让单图上限算成 NaN，带图请求报
  // `Image request maxImageBytes must be a positive integer.`（INVALID_ATTACHMENT_REF）。
  // 取 4：20 MiB 均摊 3,932,160 ≥ 1 MiB，单图上限仍 1 MiB（宿主默认 20 会压到 768 KiB）。
  requestImageMaxBytes: 1_048_576,
  maxImageBytes: 1_048_576,
  requestImageBudgetCount: 4,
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
  const vision = model.vision !== false
  return {
    id: model.id,
    name: model.name,
    api: 'mmsp',
    provider: PROVIDER_ID,
    baseUrl,
    // 只有目录说该模型吃图时才声明图片输入：`deepseek-v4-pro` 官方标记为不支持，
    // 声明成支持会让宿主把图片塞进一个必然 400 的请求。
    input: vision ? ['text', 'image'] : ['text'],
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
   * @param {{ snapshot: () => { models: readonly { id: string, name: string, context: number, output: number, reasoning: boolean }[] } }} catalog
   */
  constructor(options, listDisabled, catalog) {
    super(options)
    /** @type {() => string[]} */
    this.listDisabled = listDisabled
    this.catalog = catalog
  }

  /**
   * 当前目录里「可见」的模型（目录快照 + 禁用清单过滤）。
   *
   * 目录是唯一事实来源：`listModels` 与 `resolveModel` 都从这里取，
   * 不再依赖 PiAiAdapter 按 profiles Map 身份缓存的旧快照 —— 否则目录刷新后
   * listModels 已经给出新 id，而 resolveModel 还在旧快照里找，整组模型会被
   * 宿主的 `resolveModelInfo` 判成 INVALID_MODEL_INFO、从选择器里整组消失。
   *
   * @returns {{ id: string, name: string, context: number, output: number, reasoning: boolean }[]}
   */
  visibleModels() {
    try {
      return filterListedModels(this.catalog.snapshot().models, this.listDisabled())
    } catch {
      return []
    }
  }

  listModels(provider) {
    const visible = this.visibleModels()
    if (visible.length === 0) return super.listModels(provider).catch(() => [])
    return Promise.resolve(visible.map(model => ({
      provider,
      id: model.id,
      name: model.name,
      inputModalities: model.vision === false ? ['text'] : ['text', 'image'],
    })))
  }

  /**
   * 模型元数据：目录字段（名称/上下文/输出上限）以目录为准，
   * 思考档位从 PiAiAdapter 的解析结果继承；快照里没有该模型时用一份等价的最小
   * reasoning 描述兜底 —— 否则选择器的思考等级下拉会整项消失。
   */
  async resolveModel(provider, model) {
    let base
    try {
      base = await Promise.resolve(super.resolveModel(provider, model))
    } catch {
      base = undefined
    }
    const visible = this.visibleModels()
    const found = visible.find(entry => entry.id === model)
      ?? (() => {
        try {
          return this.catalog.snapshot().models.find(entry => entry.id === model)
        } catch {
          return undefined
        }
      })()
    if (found === undefined) {
      if (base !== undefined) return base
      return {
        provider,
        id: model,
        name: model,
        inputModalities: ['text'],
        context: { contextWindow: 262_144 },
        defaultMaxTokens: DEFAULT_MAX_TOKENS,
      }
    }
    return {
      ...(base ?? {}),
      provider,
      id: model,
      name: base?.name ?? found.name,
      inputModalities: found.vision === false
        ? ['text']
        : (base?.inputModalities ?? ['text', 'image']),
      context: { contextWindow: found.context },
      defaultMaxTokens: Math.min(found.output, DEFAULT_MAX_TOKENS),
      ...(found.reasoning
        ? { reasoning: base?.reasoning ?? REASONING_EFFORTS }
        : {}),
    }
  }
}



/**
 * @param {object} input
 * @param {(provider: string) => Promise<string | undefined>} input.resolveApiKey
 * @param {() => string} input.baseUrl - 每次装配时读取（配置重启后重建）
 * @param {() => import('@deepseek-ai/dsh-attachment').AttachmentStore | undefined} [input.resolveAttachments]
 * @param {() => string[]} [input.listDisabledModels] - 禁用模型清单（默认读 `$DSH_HOME/.penguin-models.json`）
 * @param {object} [input.catalog] - 由入口持有的目录（见 `lib/catalog.mjs`）；缺省时用兜底清单的懒目录。
 * @returns {{ adapter: PiAiAdapter, provider: object, catalog: object, invalidate: () => void }}
 */
export function createPenguinAdapter({ resolveApiKey, baseUrl, resolveAttachments, listDisabledModels, catalog }) {
  const currentBaseUrl = () => baseUrl() || DEFAULT_BASE_URL
  const listDisabled = listDisabledModels ?? (() => readDisabledModels())
  // 目录的刷新由调用方驱动（入口在启动/保存 key 后刷新，卡片按钮 force 刷新）：
  // 这里只读快照，绝不因为一次列目录去发上游请求。
  const store = catalog ?? createCatalog({
    fallbackModels: MODELS,
    resolveApiKey: () => resolveApiKey(PROVIDER_ID),
    baseUrl: currentBaseUrl,
  })
  const buildModels = () => store.snapshot().models.map(model => toPiModel(model, currentBaseUrl()))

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
    piProvider: { ...provider, models: buildModels(), getModels: () => buildModels() },
  })

  /**
   * PiAiAdapter 按 `profiles` 的**身份**记忆快照（`this.snapshot?.profiles === profiles`），
   * 所以目录变化时必须换一个新的 Map 实例，否则新模型永远不会出现在选择器里。
   * 目录内容变化会让 `version` +1，这里的 `profiles()` 发现版本变了就重建；
   * `invalidate()` 是入口在刷新后显式调用的一步（同版本也强制重建，语义直白）。
   *
   * `apiKeyEnv` 之类的 volatile 字段仍然由闭包每次请求现读，不经过这份快照。
   */
  let currentProfiles = new Map([[PROVIDER_ID, buildProfile()]])
  let builtVersion = store.snapshot().version

  const profiles = () => {
    const version = store.snapshot().version
    if (version !== builtVersion) {
      builtVersion = version
      currentProfiles = new Map([[PROVIDER_ID, buildProfile()]])
    }
    return currentProfiles
  }

  /** 立即重建目录快照（目录刷新/凭证变化后由入口调用）。 */
  const invalidate = () => {
    builtVersion = store.snapshot().version
    currentProfiles = new Map([[PROVIDER_ID, buildProfile()]])
  }

  const adapter = new PenguinPiAdapter({
    profiles,
    auth: INERT_AUTH,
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
  }, listDisabled, store)

  return { adapter, provider, catalog: store, invalidate }
}
