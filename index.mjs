/**
 * dsh-penguin-connect 入口。
 *
 * 把 Penguin Go（go.penguin.ooo）接进 DSH：宿主侧的 pi-ai provider 直接说 MMSP 协议，
 * 不依赖该站未对非 VIP 开放的 OpenAI 兼容 / Responses 协议。
 *
 * @module dsh-penguin-connect
 */

import Schema from '@deepseek-ai/schemastery'
import { createPenguinAdapter } from './lib/adapter.mjs'
import { resolveApiKey } from './lib/auth.mjs'
import { createCatalog } from './lib/catalog.mjs'
import { readDisabledModels } from './lib/model-store.mjs'
import { DEFAULT_BASE_URL, MODELS, PROVIDER_DISPLAY_NAME, PROVIDER_ID } from './lib/models.mjs'
import { registerPenguinRoutes } from './lib/web.mjs'

/** Cordis 插件名（与 cordis.patch.yml 的 entry id 对齐）。 */
export const name = 'llm-penguin'

/** 注册 adapter 之前必须先有 llm 服务。 */
export const inject = ['llm']

export const Config = Schema.object({
  apiKeyEnv: Schema.string()
    .default('PENGUINGO_API_KEY')
    .description('凭证引用名：卡片保存的 key 优先，其后读该环境变量，最后读 DSH home 下 .credentials.yaml 的 refs 段')
    // DSH 0.2.x 只把标了 .volatile() 的字段放进 settings 表单；没有这样的字段，
    // 本 entry 就不会成为 settings 命名空间，Models 页也就不会渲染这一行。
    .volatile(),
  baseUrl: Schema.string()
    .default(DEFAULT_BASE_URL)
    .description('MMSP 服务端地址（必须包含 /api/v1）'),
})

/**
 * 读一个 Config 字段：普通值，或 DSH 0.2.x 把 volatile 编辑提交进来的引用。
 * @template T
 * @param {T | { get(): T } | undefined} value
 * @returns {T | undefined}
 */
function readField(value) {
  return typeof value?.get === 'function' ? value.get() : value
}

/**
 * 本插件在 profile 里的 entry id，也就是 DSH 0.2.x 的 settings 命名空间。
 *
 * Models 设置页只渲染「声明的 settingsNs 命中一个已挂载命名空间」的行，而命名空间是
 * `cordis.patch.yml` 里这条 entry 的 id（本仓库是 `llm-penguin`），不是 provider 名。
 * 读运行中 fiber 上由 loader 打上的 id，改 patch id 时不必同步改常量。
 *
 * @param {object} ctx - cordis 上下文
 * @param {string} fallback - 取不到时回落的名字
 * @returns {string}
 */
function settingsNamespace(ctx, fallback) {
  const entry = ctx?.fiber?.entry
  for (const candidate of [entry?.options?.id, entry?.id]) {
    if (typeof candidate === 'string' && candidate !== '') return candidate
  }
  return fallback
}

export function apply(ctx, config) {
  const baseUrl = () => config?.baseUrl || DEFAULT_BASE_URL
  const apiKeyEnv = () => readField(config?.apiKeyEnv) || 'PENGUINGO_API_KEY'
  const resolveKey = async () => resolveApiKey({ apiKeyEnv: apiKeyEnv() })

  // 模型目录：远端 `/models`（5 分钟 TTL）+ 内置兜底清单。入口持有它，
  // 适配器和卡片路由读同一份快照。
  const catalog = createCatalog({
    fallbackModels: MODELS,
    resolveApiKey: resolveKey,
    baseUrl,
    logger: ctx.logger,
  })

  /**
   * 按当前目录装配一个新的 adapter。
   *
   * PiAiAdapter 把 provider 的模型表冻结在注册时的那份 profiles 里（快照按 Map 身份记忆），
   * 目录刷新后只改 profiles 返回值并不足以让请求路由看到新模型 —— 实测会以
   * `pi-ai provider "penguin" has no configured model "gemini-…"` 报 UNKNOWN_MODEL。
   * 所以目录变化时重建 adapter 并重新注册 provider：注册那一刻的模型表才是请求路由用的。
   */
  const buildAdapter = () => createPenguinAdapter({
    resolveApiKey: async () => resolveKey(),
    baseUrl,
    resolveAttachments: () => ctx.get('attachments'),
    // 模型开关只隐藏选择器里的条目：清单每次现读，卡片改完下一次列目录就生效。
    listDisabledModels: () => readDisabledModels(),
    catalog,
  })

  let penguin = buildAdapter()
  let releaseAdapter = ctx.llm.registerAdapter([PROVIDER_ID], penguin.adapter)

  /**
   * 目录或开关变化后让宿主重读模型目录：先换 adapter（请求路由），再发
   * `llm/models-updated`（选择器）。
   */
  const notifyModelsChanged = () => {
    const next = buildAdapter()
    const previousRelease = releaseAdapter
    // 先注销再注册：宿主不允许同一路由重复注册；中间的空窗只在目录刷新的一瞬间。
    try {
      previousRelease()
    } catch (error) {
      ctx.logger?.warn?.('dsh-penguin-connect: 旧 adapter 注销失败', error)
    }
    penguin = next
    releaseAdapter = ctx.llm.registerAdapter([PROVIDER_ID], next.adapter)
    ctx.emit?.('llm/models-updated', PROVIDER_ID)
  }

  const releaseDirectory = ctx.llm.registerConfigurableProviders([
    {
      provider: PROVIDER_ID,
      displayName: PROVIDER_DISPLAY_NAME,
      settingsNs: settingsNamespace(ctx, name),
      settingsPath: [],
      declared: false,
    },
  ])

  ctx.effect(() => () => {
    try {
      releaseAdapter()
    } catch {
      // 已经注销过
    }
    releaseDirectory()
  })

  // 启动时（有 key 时）拉一次远端目录；没 key 或失败就留在兜底清单，不阻塞启动。
  void catalog.refresh({ force: true }).then((snapshot) => {
    if (snapshot.source === 'remote') notifyModelsChanged()
  }, () => undefined)

  ctx.inject(['webServer'], (webCtx) => {
    registerPenguinRoutes(webCtx, {
      baseUrl,
      resolveApiKey: resolveKey,
      apiKeyEnv,
      catalog,
      onModelsChanged: notifyModelsChanged,
    })
  })

  ctx.logger.info(
    `dsh-penguin-connect: 已注册 ${PROVIDER_ID} 路由（MMSP → ${baseUrl()}）`,
  )
}
