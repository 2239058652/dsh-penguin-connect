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
import { DEFAULT_BASE_URL, PROVIDER_DISPLAY_NAME, PROVIDER_ID } from './lib/models.mjs'
import { registerPenguinRoutes } from './lib/web.mjs'

/** Cordis 插件名（与 cordis.patch.yml 的 entry id 对齐）。 */
export const name = 'llm-penguin'

/** 注册 adapter 之前必须先有 llm 服务。 */
export const inject = ['llm']

export const Config = Schema.object({
  apiKeyEnv: Schema.string()
    .default('PENGUINGO_API_KEY')
    .description('凭证引用名：先读环境变量，再读 ~/.dsh/.credentials.yaml 的 refs 段'),
  baseUrl: Schema.string()
    .default(DEFAULT_BASE_URL)
    .description('MMSP 服务端地址（必须包含 /api/v1）'),
})

export function apply(ctx, config) {
  const baseUrl = () => config?.baseUrl || DEFAULT_BASE_URL
  const apiKeyEnv = () => config?.apiKeyEnv || 'PENGUINGO_API_KEY'
  const resolveKey = async () => resolveApiKey({ apiKeyEnv: apiKeyEnv() })

  const { adapter } = createPenguinAdapter({
    resolveApiKey: async () => resolveKey(),
    baseUrl,
    resolveAttachments: () => ctx.get('attachments'),
  })

  const releaseAdapter = ctx.llm.registerAdapter([PROVIDER_ID], adapter)
  const releaseDirectory = ctx.llm.registerConfigurableProviders([
    {
      provider: PROVIDER_ID,
      displayName: PROVIDER_DISPLAY_NAME,
      settingsNs: 'penguin',
      settingsPath: [],
      declared: false,
    },
  ])

  ctx.effect(() => () => {
    releaseAdapter()
    releaseDirectory()
  })

  ctx.inject(['webServer'], (webCtx) => {
    registerPenguinRoutes(webCtx, { baseUrl, resolveApiKey: resolveKey, apiKeyEnv })
  })

  ctx.logger.info(
    `dsh-penguin-connect: 已注册 ${PROVIDER_ID} 路由（MMSP → ${baseUrl()}）`,
  )
}
