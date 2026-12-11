/**
 * 同源路由：插件配置卡片的数据入口。
 *
 * GET  /api/penguin/status   —— 端点、凭证状态（不泄露值）、当前模型清单
 * POST /api/penguin/models   —— 调 relay 的 /models 列出远端模型（只读）
 * POST /api/penguin/test     —— 发一条最小 MMSP 请求验证连通性（会消耗极少量额度）
 *
 * @module dsh-penguin-connect/web
 */

import { credentialsFile, describeCredential } from './auth.mjs'
import { PAGE_UA, PROVIDER_ID, PROVIDER_DISPLAY_NAME, MODELS } from './models.mjs'

const STATUS_PATH = '/api/penguin/status'
const MODELS_PATH = '/api/penguin/models'
const TEST_PATH = '/api/penguin/test'
const BODY_LIMIT = 64 * 1024

function sendJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  })
  res.end(payload)
}

async function readJsonBody(req, limit = BODY_LIMIT) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error('请求体过大')
    chunks.push(chunk)
  }
  const raw = Buffer.concat(chunks).toString('utf8')
  return raw === '' ? {} : JSON.parse(raw)
}

/** 拉一次远端模型目录（只读 GET，不消耗模型额度）。 */
async function listUpstreamModels(baseUrl, apiKey) {
  const endpoint = `${baseUrl.replace(/\/+$/, '')}/models`
  const response = await fetch(endpoint, {
    headers: {
      accept: 'application/json',
      'user-agent': PAGE_UA,
      ...(apiKey === undefined ? {} : { authorization: `Bearer ${apiKey}` }),
    },
    signal: AbortSignal.timeout(15_000),
  })
  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new Error(`HTTP ${response.status}${detail === '' ? '' : `: ${detail.slice(0, 300)}`}`)
  }
  const body = await response.json()
  const data = Array.isArray(body?.data) ? body.data : []
  return data
    .filter(item => typeof item?.id === 'string')
    .map(item => ({ id: item.id, ownedBy: item.owned_by ?? '' }))
}

/**
 * 发一条最小 MMSP 请求验证通路（stream:false 语义，但 MMSP 只有流式接口）。
 * 只取首段文本，收到就中止，不等待 token 结束。
 */
async function testStream(baseUrl, apiKey, model) {
  const endpoint = `${baseUrl.replace(/\/+$/, '')}/stream`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('timeout')), 20_000)
  const startedAt = Date.now()
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'text/event-stream',
        'user-agent': PAGE_UA,
        origin: 'https://go.penguin.ooo',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content_items: [{ type: 'text.done', text: 'ping' }] }],
        config: { max_tokens: 8 },
      }),
      signal: controller.signal,
    })
    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      throw new Error(`HTTP ${response.status}${detail === '' ? '' : `: ${detail.slice(0, 500)}`}`)
    }
    const decoder = new TextDecoder()
    let text = ''
    let ttftMs
    let usage
    for await (const chunk of response.body ?? []) {
      const buffer = decoder.decode(chunk, { stream: true })
      for (const line of buffer.split(/\r?\n/)) {
        if (!line.startsWith('data:')) continue
        const payload = line.slice(5).trim()
        if (payload === '') continue
        try {
          const event = JSON.parse(payload)
          for (const item of event.content_items ?? []) {
            if (item?.type === 'text.done' && typeof item.text === 'string') text = item.text
            if (ttftMs === undefined && (item?.type === 'text.delta' || item?.type === 'text.done')) {
              ttftMs = Date.now() - startedAt
            }
          }
          if (event.usage_metadata !== undefined && event.usage_metadata !== null) usage = event.usage_metadata
        } catch {
          // 忽略非 JSON 事件
        }
      }
      if (text.length > 0) break
    }
    return { ok: true, model, text, ttftMs, usage, totalMs: Date.now() - startedAt }
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
}

/**
 * 注册配置卡片的路由。
 *
 * @param {object} ctx - 注入了 webServer 的 cordis 上下文
 * @param {object} deps
 * @param {() => string} deps.baseUrl
 * @param {() => string | undefined} deps.currentApiKey
 * @param {() => Promise<string | undefined>} deps.resolveApiKey
 */
export function registerPenguinRoutes(ctx, { baseUrl, resolveApiKey, apiKeyEnv }) {
  const keyName = () => apiKeyEnv?.() || 'PENGUINGO_API_KEY'
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: STATUS_PATH,
    handler: async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method !== 'GET') {
        sendJson(res, 405, { ok: false, error: 'method not allowed' })
        return
      }
      const credential = describeCredential({ apiKeyEnv: keyName() })
      const models = MODELS.map(model => ({
        id: model.id,
        name: model.name,
        contextWindow: model.context,
        maxTokens: model.output,
        reasoning: model.reasoning,
      }))
      sendJson(res, 200, {
        ok: true,
        provider: PROVIDER_ID,
        displayName: PROVIDER_DISPLAY_NAME,
        baseUrl: baseUrl(),
        apiKeyEnv: keyName(),
        credentialsFile: credentialsFile(),
        credential,
        models,
        protocols: { mmsp: true, openai: false, anthropic: false },
        hint: credential.configured
          ? ''
          : `写入 ${credentialsFile()} 的 ${keyName()}，或设置同名环境变量`,
        ...(url.searchParams.get('remote') === '1' ? {} : {}),
      })
    },
  }))

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: MODELS_PATH,
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'method not allowed' })
        return
      }
      try {
        const apiKey = await resolveApiKey()
        if (apiKey === undefined) throw new Error('未配置 API key')
        const remote = await listUpstreamModels(baseUrl(), apiKey)
        sendJson(res, 200, { ok: true, count: remote.length, models: remote })
      } catch (error) {
        sendJson(res, 200, { ok: false, error: error?.message ?? String(error) })
      }
    },
  }))

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: TEST_PATH,
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'method not allowed' })
        return
      }
      const parsed = await readJsonBody(req).catch(() => ({}))
      const requested = typeof parsed?.model === 'string' && parsed.model !== '' ? parsed.model : MODELS[0].id
      try {
        const apiKey = await resolveApiKey()
        if (apiKey === undefined) throw new Error('未配置 API key')
        const result = await testStream(baseUrl(), apiKey, requested)
        sendJson(res, 200, result)
      } catch (error) {
        sendJson(res, 200, { ok: false, error: error?.message ?? String(error) })
      }
    },
  }))
}
